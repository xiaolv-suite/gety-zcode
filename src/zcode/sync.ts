/** 同步主流程：全量会话清单 → diff → 预算内逐会话转录 → 统计与诊断。 */

import type { PollResult } from '@gety-ai/connector-sdk';
import { del, upsert } from '@gety-ai/connector-sdk';
import type { NormalizedConfig } from './config.ts';
import {
	DbError,
	listSessions,
	messageCount,
	openDb,
	type SessionMeta,
	sessionTexts,
} from './db.ts';
import {
	estimateStateBytes,
	type SessionEntry,
	type ZcodeState,
} from './state.ts';
import {
	docId,
	renderSessionDoc,
	renderStatusDoc,
	type TranscriptLine,
} from './render.ts';

const BATCH_SIZE = 50;
export interface SyncContext {
	config: NormalizedConfig;
	state: ZcodeState;
	signal: AbortSignal;
}

interface RoundStats {
	added: number;
	updated: number;
	deleted: number;
	unchanged: number;
}

export async function* runSync(
	ctx: SyncContext,
): AsyncGenerator<PollResult, void, unknown> {
	const nowIso = new Date().toISOString();
	try {
		yield* runSyncInner(ctx, nowIso);
	} catch (error) {
		ctx.state.diag.lastError = String(
			error instanceof Error ? error.message : error,
		).slice(0, 240);
		const { doc, signature } = renderStatusDoc(ctx.state, nowIso);
		ctx.state.diag.signature = signature;
		ctx.state.diag.updatedAt = nowIso;
		yield { updates: [upsert(doc)] };
		throw error;
	}
}

async function* runSyncInner(
	ctx: SyncContext,
	nowIso: string,
): AsyncGenerator<PollResult, void, unknown> {
	const { config, state, signal } = ctx;
	const updates: PollResult['updates'] = [];
	const stats: RoundStats = {
		added: 0,
		updated: 0,
		deleted: 0,
		unchanged: 0,
	};

	// 1. 打开只读连接并列出全部会话元信息（数百行级别，瞬时）。
	const db = openDb(config.dbDir);
	try {
		const sessions = listSessions(db);
		const byId = new Map(sessions.map((s) => [s.id, s]));
		// since_days 范围下界：0 = 全部历史。
		const minUpdated = config.sinceDays > 0
			? Date.now() - config.sinceDays * 24 * 60 * 60 * 1000
			: 0;

		// 2. diff：库里已删除的会话 → 删文档并移除条目。
		let removed = 0;
		for (const id of Object.keys(state.repos)) {
			const meta = byId.get(id);
			const outOfRange = meta != null && minUpdated > 0 &&
				meta.timeUpdated < minUpdated;
			if (!byId.has(id) || outOfRange) {
				updates.push(del(docId(id)));
				delete state.repos[id];
				removed += 1;
			}
		}
		stats.deleted += removed;
		if (updates.length >= BATCH_SIZE) yield* flush(updates, state);

		// 3. 找出脏会话：新会话、或 time_updated 晚于上次同步；since_days 范围外剔除。
		const dirty: SessionMeta[] = sessions.filter((session) => {
			if (minUpdated > 0 && session.timeUpdated < minUpdated) return false;
			const entry = state.repos[session.id];
			if (!entry) return true;
			return session.timeUpdated > entry.at;
		});
		// 从新到旧：日常使用最可能检索最近的会话。
		dirty.sort((a, b) => b.timeUpdated - a.timeUpdated);

		// 4. 预算内逐会话转录（每轮 maxSessionsPerPoll 个；时间戳未变的走 unchanged）。
		const untouched = sessions.length - dirty.length;
		stats.unchanged += untouched;
		const budget = dirty.slice(0, config.maxSessionsPerPoll);
		for (const session of budget) {
			if (signal.aborted) break;
			syncSession(db, ctx, session, updates, stats);
			if (updates.length >= BATCH_SIZE) yield* flush(updates, state);
		}

		// 5. 收尾：诊断 + 最后一批（必须带 state）。
		state.diag.lastCounts = {
			added: stats.added,
			updated: stats.updated,
			deleted: stats.deleted,
			unchanged: stats.unchanged,
		};
		state.diag.lastError = null;
		state.diag.lastSuccessAt = nowIso;
		const { doc, signature } = renderStatusDoc(state, nowIso);
		if (state.diag.signature !== signature) {
			state.diag.signature = signature;
			state.diag.updatedAt = nowIso;
			updates.push(upsert(doc));
		}
		yield* flush(updates, state, true);
		console.log(
			`ZCode: poll done; sessions=${sessions.length}; +${stats.added} ~${stats.updated} -${stats.deleted} =${stats.unchanged}; state ${
				estimateStateBytes(state)
			} bytes`,
		);
	} finally {
		// 及时关闭连接：释放文件锁，测试/宿主才能清理目录。
		db.close();
	}
}

/** 同步单个会话：取文本流 → 渲染 → hash 变了才 upsert。 */
function syncSession(
	db: import('node:sqlite').DatabaseSync,
	ctx: SyncContext,
	session: SessionMeta,
	updates: PollResult['updates'],
	stats: RoundStats,
): void {
	const { state } = ctx;
	if (ctx.signal.aborted) return;
	const entry: SessionEntry = state.repos[session.id] ?? {
		n: session.title ?? session.slug,
		at: 0,
		rc: null,
		lr: 0,
	};
	entry.lr = Date.now();

	const texts: TranscriptLine[] = sessionTexts(db, session.id, {
		includeReasoning: ctx.config.includeReasoning,
	});
	const count = messageCount(db, session.id);
	const title = session.title ?? session.slug ?? session.id;
	const rendered = renderSessionDoc(
		session.id,
		title,
		session.directory,
		session.timeCreated,
		session.timeUpdated,
		count,
		texts,
	);
	const isNew = state.repos[session.id] == null;
	if (!isNew && entry.rc != null && rendered.hash === entry.rc) {
		entry.at = session.timeUpdated;
		stats.unchanged += 1;
		return;
	}
	entry.n = title;
	entry.at = session.timeUpdated;
	entry.rc = rendered.hash;
	state.repos[session.id] = entry;
	if (isNew) stats.added += 1;
	else stats.updated += 1;
	updates.push(
		upsert({
			id: rendered.id,
			title: rendered.title,
			content: rendered.content,
			content_format: 'markdown',
			metadata: rendered.metadata,
			doc_updated_at: rendered.docUpdatedAt,
			doc_type: 'zcode:session',
		}),
	);
}

async function* flush(
	updates: PollResult['updates'],
	state: ZcodeState,
	force = false,
): AsyncGenerator<PollResult, void, unknown> {
	if (updates.length > 0 || force) {
		// 必须让渡副本：宿主持有这批 updates 期间我们不能清空原数组。
		yield { updates: [...updates], state };
		updates.length = 0;
	}
}

export type { DbError };
