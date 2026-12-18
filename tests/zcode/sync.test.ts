import assert from 'node:assert/strict';
import type { PollResult } from '@gety-ai/connector-sdk';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { normalizeConfig } from '../../src/zcode/config.ts';
import { normalizeState, type ZcodeState } from '../../src/zcode/state.ts';
import { runSync } from '../../src/zcode/sync.ts';
import {
	clampLine,
	MAX_DOC_CHARS,
	stripNoise,
	toRfc3339,
} from '../../src/zcode/render.ts';

/** 造一个最小可用的 ZCode 会话库（表结构按线上库的列裁剪）。 */
/** 显式临时基目录：Deno 2.8 对 makeTempDir 有独立权限门；mkdirSync + 正斜杠路径在测试权限下可用。 */
const tmpBase = (import.meta.dirname ?? '.').replaceAll('\\', '/');

function makeTempDir(): string {
	const dir = `${tmpBase}/.zcode-db-${crypto.randomUUID()}`;
	Deno.mkdirSync(dir, { recursive: true });
	return dir;
}

function makeDb(dir: string): DatabaseSync {
	const db = new DatabaseSync(join(dir, 'db.sqlite'));
	db.exec(`
		CREATE TABLE session (
			id TEXT PRIMARY KEY, slug TEXT, title TEXT, directory TEXT,
			time_created INTEGER, time_updated INTEGER
		);
		CREATE TABLE message (
			id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER,
			time_updated INTEGER, data TEXT, sequence INTEGER
		);
		CREATE TABLE part (
			id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT,
			time_created INTEGER, time_updated INTEGER, data TEXT, sequence INTEGER
		);
		CREATE INDEX message_session_sequence_idx ON message(session_id, sequence, time_created, id);
		CREATE INDEX part_session_message_sequence_idx ON part(session_id, message_id, sequence);
	`);
	return db;
}

function addSession(
	db: DatabaseSync,
	id: string,
	title: string,
	directory: string,
	created: number,
	updated: number,
	lines: Array<{ role: string; text: string }> = [],
): void {
	db.prepare(
		'INSERT INTO session (id, slug, title, directory, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)',
	).run(id, id, title, directory, created, updated);
	let seq = 0;
	for (const line of lines) {
		seq += 1;
		const mid = `${id}-m${seq}`;
		db.prepare(
			'INSERT INTO message (id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?)',
		).run(
			mid,
			id,
			created + seq,
			created + seq,
			JSON.stringify({ role: line.role }),
			seq,
		);
		db.prepare(
			'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?, ?)',
		).run(
			`${mid}-p1`,
			mid,
			id,
			created + seq,
			created + seq,
			JSON.stringify({ type: 'text', text: line.text }),
			1,
		);
		db.prepare(
			'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?, ?)',
		).run(
			`${mid}-p2`,
			mid,
			id,
			created + seq,
			created + seq,
			JSON.stringify({ type: 'step-finish', tokens: 5 }),
			2,
		);
	}
}

function ctx(
	dbDir: string,
	state: unknown,
	overrides: Record<string, unknown> = {},
): {
	config: ReturnType<typeof normalizeConfig>;
	state: ZcodeState;
	signal: AbortSignal;
} {
	const config = normalizeConfig({ db_dir: dbDir, ...overrides });
	return {
		config,
		state: normalizeState(state),
		signal: new AbortController().signal,
	};
}

async function collect(
	generator: AsyncGenerator<PollResult, void, unknown>,
): Promise<{ batches: PollResult[]; final: ZcodeState }> {
	const batches: PollResult[] = [];
	for await (const batch of generator) batches.push(batch);
	const last = batches[batches.length - 1];
	assert.ok(last?.state, '最后一批必须携带 state');
	return { batches, final: last.state as ZcodeState };
}

function repoUpserts(batches: PollResult[]): number {
	return batches.flatMap((b) => b.updates).filter((u) =>
		u.kind === 'upsert' && u.doc.id.startsWith('xiaolv-zcode:session:')
	).length;
}

Deno.test('首同步：两个会话 → 两条文档 + 状态文档，转录含角色与元信息', async () => {
	const dir = makeTempDir();
	const db = makeDb(dir);
	addSession(
		db,
		's1',
		'修 IMAP 解析',
		'D:\\proj\\imap',
		1700000000000,
		1700000100000,
		[
			{ role: 'user', text: '解析为什么挂了' },
			{ role: 'assistant', text: '原因在 boundary 分支。' },
		],
	);
	addSession(db, 's2', '写周报', 'C:\\notes', 1700000200000, 1700000300000, [
		{ role: 'user', text: '帮我写周报' },
	]);
	db.close();
	try {
		const { batches, final } = await collect(runSync(ctx(dir, {})));
		assert.equal(repoUpserts(batches), 2);
		const updates = batches.flatMap((b) => b.updates);
		const doc = updates.find((u) =>
			u.kind === 'upsert' && u.doc.id === 'xiaolv-zcode:session:s1'
		);
		assert.ok(doc && doc.kind === 'upsert');
		assert.equal(doc.doc.title, '修 IMAP 解析');
		assert.ok(doc.doc.content?.includes('### 用户'));
		assert.ok(doc.doc.content?.includes('解析为什么挂了'));
		assert.ok(doc.doc.content?.includes('### 助手'));
		assert.ok(doc.doc.content?.includes('D:\\proj\\imap'));
		assert.ok(doc.doc.metadata);
		const meta = doc.doc.metadata as Record<string, unknown>;
		assert.equal(meta.project, 'D:\\proj\\imap');
		assert.ok(
			updates.some((u) =>
				u.kind === 'upsert' && u.doc.id === 'xiaolv-zcode:sync-status'
			),
		);
		assert.equal(Object.keys(final.repos).length, 2);
		assert.equal(final.repos['s1'].at, 1700000100000);
	} finally {
		await Deno.remove(dir, { recursive: true });
	}
});

Deno.test('第二轮：库无变化 → 仓库档零更新，状态文档一次过渡后安静', async () => {
	const dir = makeTempDir();
	const db = makeDb(dir);
	addSession(
		db,
		's1',
		'修 IMAP 解析',
		'D:\\proj',
		1700000000000,
		1700000100000,
		[
			{ role: 'user', text: 'hi' },
		],
	);
	db.close();
	const first = ctx(dir, {});
	let state: ZcodeState;
	try {
		({ final: state } = await collect(runSync(first)));
	} catch (e) {
		await Deno.remove(dir, { recursive: true });
		throw e;
	}
	const run = async (): Promise<PollResult['updates']> => {
		const { batches } = await collect(runSync(ctx(dir, state)));
		return batches.flatMap((b) => b.updates);
	};
	try {
		await run(); // 过渡轮：统计变化 → 状态文档更新一次
		const updates2 = await run(); // 稳定轮
		assert.equal(updates2.length, 1);
		assert.ok(
			updates2[0].kind === 'upsert' &&
				updates2[0].doc.id === 'xiaolv-zcode:sync-status',
		);
	} finally {
		await Deno.remove(dir, { recursive: true });
	}
});

Deno.test('会话有新消息（time_updated 前进）→ 文档更新', async () => {
	const dir = makeTempDir();
	const db = makeDb(dir);
	addSession(db, 's1', '会话一', 'D:\\p', 1700000000000, 1700000100000, [
		{ role: 'user', text: '第一问' },
	]);
	db.close();
	const first = ctx(dir, {});
	let state: ZcodeState;
	try {
		({ final: state } = await collect(runSync(first)));
	} finally {
		// 库在 finally 外还要继续用：保留
	}
	const db2 = new DatabaseSync(join(dir, 'db.sqlite'));
	db2.prepare('UPDATE session SET time_updated = 1700000500000 WHERE id = ?')
		.run('s1');
	addSessionLines(db2, 's1', 1700000400000, [{
		role: 'assistant',
		text: '这是新的回答',
	}]);
	db2.close();
	const second = ctx(dir, state);
	// 第二轮用同一库

	try {
		const { batches, final } = await collect(runSync(second));
		assert.equal(repoUpserts(batches), 1);
		const up = batches.flatMap((b) => b.updates).find((u) =>
			u.kind === 'upsert' && u.doc.id === 'xiaolv-zcode:session:s1'
		);
		assert.ok(up && up.kind === 'upsert');
		assert.ok(up.doc.content?.includes('这是新的回答'));
		assert.equal(final.repos['s1'].at, 1700000500000);
	} finally {
		await Deno.remove(dir, { recursive: true });
	}
});

/** 测试辅助：给既有会话追加文本消息。 */
function addSessionLines(
	db: DatabaseSync,
	sessionId: string,
	created: number,
	lines: Array<{ role: string; text: string }>,
): void {
	let seq = Number(
		db.prepare(
			'SELECT COALESCE(MAX(sequence), 0) AS s FROM message WHERE session_id = ?',
		).get(
			sessionId,
		)?.s ?? 0,
	);
	for (const line of lines) {
		seq += 1;
		const mid = `${sessionId}-n${seq}`;
		db.prepare(
			'INSERT INTO message (id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?)',
		).run(
			mid,
			sessionId,
			created,
			created,
			JSON.stringify({ role: line.role }),
			seq,
		);
		db.prepare(
			'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data, sequence) VALUES (?, ?, ?, ?, ?, ?, ?)',
		).run(
			`${mid}-p1`,
			mid,
			sessionId,
			created,
			created,
			JSON.stringify({ type: 'text', text: line.text }),
			1,
		);
	}
}

Deno.test('会话从库里删除 → 删文档并移除条目', async () => {
	const dir = makeTempDir();
	const db = makeDb(dir);
	addSession(db, 's1', '会话一', 'D:\\p', 1700000000000, 1700000100000, [
		{ role: 'user', text: 'hi' },
	]);
	db.close();
	const first = ctx(dir, {});
	let state: ZcodeState;
	try {
		({ final: state } = await collect(runSync(first)));
	} finally {
		// keep
	}
	Deno.removeSync(join(dir, 'db.sqlite'));
	const db2 = makeDb(dir);
	addSession(db2, 's2', '会话二', 'D:\\p', 1700000000000, 1700000200000, [
		{ role: 'user', text: '还在' },
	]);
	db2.close();
	const second = ctx(dir, state);
	// 第二轮用同一库

	try {
		const { batches, final } = await collect(runSync(second));
		const dels = batches.flatMap((b) => b.updates).filter((u) =>
			u.kind === 'delete'
		);
		assert.equal(dels.length, 1);
		assert.ok(dels[0].id === 'xiaolv-zcode:session:s1');
		assert.deepEqual(Object.keys(final.repos), ['s2']);
	} finally {
		await Deno.remove(dir, { recursive: true });
	}
});

Deno.test('预算：max_sessions_per_poll=1 时两轮同步完两个脏会话', async () => {
	const dir = makeTempDir();
	const db = makeDb(dir);
	addSession(db, 's1', '会话一', 'D:\\p', 1700000000000, 1700000300000, [
		{ role: 'user', text: 'a' },
	]);
	addSession(db, 's2', '会话二', 'D:\\p', 1700000000000, 1700000200000, [
		{ role: 'user', text: 'b' },
	]);
	db.close();
	let round = ctx(dir, {}, { max_sessions_per_poll: 1 });
	let state: ZcodeState;
	try {
		({ final: state } = await collect(runSync(round)));
	} finally {
		// 库文件保留给第二轮
	}
	assert.equal(
		Object.keys(state.repos).length,
		1,
		'首轮只同步 1 个（最新更新优先）',
	);
	assert.equal(state.repos['s1'].n, '会话一');
	round = ctx(dir, state, { max_sessions_per_poll: 1 });
	try {
		const { final } = await collect(runSync(round));
		assert.equal(Object.keys(final.repos).length, 2, '下轮补齐');
	} finally {
		await Deno.remove(dir, { recursive: true });
	}
});

Deno.test('超长会话 → 截断并留提示', async () => {
	const dir = makeTempDir();
	const db = makeDb(dir);
	addSession(db, 's1', '超长会话', 'D:\\p', 1700000000000, 1700000100000, [
		{ role: 'user', text: 'x'.repeat(MAX_DOC_CHARS + 1000) },
	]);
	db.close();
	try {
		const { batches } = await collect(runSync(ctx(dir, {})));
		const up = batches.flatMap((b) => b.updates).find((u) =>
			u.kind === 'upsert' && u.doc.id === 'xiaolv-zcode:session:s1'
		);
		assert.ok(up && up.kind === 'upsert');
		assert.ok(String(up.doc.content).length <= MAX_DOC_CHARS + 200);
		assert.ok(String(up.doc.content).includes('已截断'));
	} finally {
		await Deno.remove(dir, { recursive: true });
	}
});

Deno.test('库文件不存在 → 可操作文案', async () => {
	const dir = makeTempDir();
	try {
		await assert.rejects(
			() => collect(runSync(ctx(dir, {}))),
			/db\.sqlite|无法打开/,
		);
	} finally {
		await Deno.remove(dir, { recursive: true });
	}
});

Deno.test('toRfc3339：一律 UTC，无时区漂移；非法输入返回 null', () => {
	assert.equal(toRfc3339(0), null);
	assert.equal(toRfc3339(-5), null);
	assert.equal(toRfc3339(Number.NaN), null);
	assert.equal(toRfc3339(1700000000000), '2023-11-14T22:13:20.000Z');
});

Deno.test('stripNoise：剥 system-reminder 与 # Environment 注入段', () => {
	const noisy = [
		'<system-reminder>环境注入内容 xx</system-reminder>真实问题继续',
		'# Environment\nYou have been invoked in the following environment:\nagent 段落',
		'前半段<system-reminder>提醒</system-reminder>后半段',
	].map(stripNoise);
	assert.equal(noisy[0], '真实问题继续');
	assert.equal(noisy[1], '');
	assert.ok(noisy[2].includes('前半段') && noisy[2].includes('后半段'));
});

Deno.test('clampLine：单条超长截断留提示', () => {
	assert.equal(clampLine('short'), 'short');
	const clamped = clampLine('x'.repeat(5000));
	assert.ok(clamped.length < 4500);
	assert.ok(clamped.includes('已截断'));
});

Deno.test('纯 XML 标签记账伪消息被整条剔除', async () => {
	const dir = makeTempDir();
	const db = makeDb(dir);
	addSession(db, 's1', '发任务', 'D:\p', 1700000000000, 1700000100000, [
		{ role: 'user', text: '<total_tokens>14978746 tokens left</total_tokens>' },
		{ role: 'user', text: '真实的问题' },
		{ role: 'assistant', text: '<total_tokens>7 tokens left</total_tokens>' },
		{ role: 'assistant', text: '真实的回答' },
	]);
	db.close();
	try {
		const { batches } = await collect(runSync(ctx(dir, {})));
		const up = batches.flatMap((b) => b.updates).find((u) =>
			u.kind === 'upsert' && u.doc.id === 'xiaolv-zcode:session:s1'
		);
		assert.ok(up && up.kind === 'upsert');
		const content = String(up.doc.content);
		assert.ok(!content.includes('total_tokens'), '记账标签不应出现');
		assert.ok(content.includes('真实的问题'));
		assert.ok(content.includes('真实的回答'));
	} finally {
		await Deno.remove(dir, { recursive: true });
	}
});
