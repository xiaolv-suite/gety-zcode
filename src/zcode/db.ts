/** ZCode 会话库（SQLite）只读访问：node:sqlite，WAL 活库直读，永不写入。 */

import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

export interface SessionRow {
	id: string;
	slug: string;
	title: string | null;
	directory: string | null;
	timeCreated: number;
	timeUpdated: number;
}

export interface MessageTextRow {
	sequence: number;
	role: string;
	text: string;
}

export class DbError extends Error {}

/** 打开只读连接；文件不存在/不可读 → 可操作文案。 */
export function openDb(dbDir: string): DatabaseSync {
	const path = join(dbDir, 'db.sqlite');
	try {
		const db = new DatabaseSync(path, { readOnly: true });
		db.exec('PRAGMA query_only = 1');
		return db;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (
			/Could not open|unable to open|SQLITE_CANTOPEN|no such/i.test(message)
		) {
			throw new DbError(
				`无法打开会话库 ${path}：请确认目录里有 db.sqlite（ZCode 主目录下 cli\\db），且路径拼写正确。`,
			);
		}
		if (/locked|busy/i.test(message)) {
			throw new Error(
				'会话库暂时被占用（ZCode 正在写入），本轮同步中止；下个调度周期会自动重试。',
			);
		}
		throw error instanceof Error ? error : new Error(String(error));
	}
}

export interface SessionMeta {
	id: string;
	slug: string;
	title: string | null;
	directory: string | null;
	timeCreated: number;
	timeUpdated: number;
}

/** 全量会话元信息（695 行级别，瞬时）。 */
export function listSessions(db: DatabaseSync): SessionMeta[] {
	const rows = db.prepare(
		'SELECT id, slug, title, directory, time_created, time_updated FROM session',
	).all() as Array<Record<string, unknown>>;
	return rows.map((row) => ({
		id: String(row.id),
		slug: String(row.slug ?? row.id),
		title: row.title == null ? null : String(row.title),
		directory: row.directory == null ? null : String(row.directory),
		timeCreated: Number(row.time_created ?? 0),
		timeUpdated: Number(row.time_updated ?? 0),
	}));
}

/**
 * 一个会话的用户/助手文本流（走 session_id 组合索引；part 只取 type=text）。
 * 返回按顺序的 {role, text} 行；空文本与系统噪音已过滤。
 */
export function sessionTexts(
	db: DatabaseSync,
	sessionId: string,
	options: { includeReasoning: boolean },
): MessageTextRow[] {
	const rows = db.prepare(
		`SELECT m.sequence AS sequence,
			json_extract(m.data, '$.role') AS role,
			p.data AS pdata
		FROM message m
		JOIN part p ON p.message_id = m.id
		WHERE m.session_id = ?
		ORDER BY m.sequence, p.sequence`,
	).all(sessionId) as Array<Record<string, unknown>>;
	const out: MessageTextRow[] = [];
	for (const row of rows) {
		if (row.role !== 'user' && row.role !== 'assistant') continue;
		let part: { type?: string; text?: unknown } | null = null;
		try {
			part = JSON.parse(String(row.pdata));
		} catch {
			continue;
		}
		const isReasoning = part?.type === 'reasoning';
		if (part == null) continue;
		if (part.type !== 'text' && !(isReasoning && options.includeReasoning)) {
			continue;
		}
		const text = typeof part.text === 'string' ? part.text.trim() : '';
		if (!text) continue;
		out.push({
			sequence: Number(row.sequence ?? 0),
			role: String(row.role),
			text: isReasoning ? `💭（推理）${text}` : text,
		});
	}
	return out;
}

export function messageCount(db: DatabaseSync, sessionId: string): number {
	return Number(
		db.prepare('SELECT COUNT(*) AS n FROM message WHERE session_id = ?').get(
			sessionId,
		)?.n ?? 0,
	);
}
