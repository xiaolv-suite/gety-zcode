/** 会话 → 可检索 Markdown 文档：元信息头 + 用户/助手对话全文。 */

import type { WireDoc } from '@gety-ai/connector-sdk';
import { contentHash } from './state.ts';

/** 会话正文截断上限（字符）：超大会话保留头部即可检索，完整内容仍在 ZCode 里。 */
export const MAX_DOC_CHARS = 120_000;

export const DOC_ID_PREFIX = 'xiaolv-zcode:session:';
export const STATUS_DOC_ID = 'xiaolv-zcode:sync-status';

export function docId(sessionId: string): string {
	return `${DOC_ID_PREFIX}${sessionId}`;
}

/** epoch ms → RFC3339（一律 UTC，杜绝本地时区偏移——siyuan-gety 的 toRfc3339 教训）。 */
export function toRfc3339(ms: number | null): string | null {
	if (!Number.isFinite(ms ?? NaN) || (ms ?? 0) <= 0) return null;
	return new Date(ms as number).toISOString();
}

export interface RenderedSession {
	id: string;
	title: string;
	content: string;
	hash: number;
	metadata: Record<string, string | number | null>;
	docUpdatedAt: string | null;
}

export interface TranscriptLine {
	role: string;
	text: string;
}

export function renderSessionDoc(
	sessionId: string,
	title: string,
	directory: string | null,
	createdMs: number,
	updatedMs: number,
	messageCount: number,
	lines: TranscriptLine[],
): RenderedDoc {
	const roleLabel = (role: string): string =>
		role === 'user' ? '用户' : role === 'assistant' ? '助手' : role;
	const parts: string[] = [`# ${title}`, ''];
	parts.push(
		`- 项目目录：${directory ?? '未知'}`,
		`- 会话 id：${sessionId}`,
		`- 消息数：${messageCount}`,
		`- 创建：${(toRfc3339(createdMs) ?? '未知').slice(0, 10)} · 最近更新：${
			(toRfc3339(updatedMs) ?? '未知').slice(0, 10)
		}`,
	);
	if (lines.length === 0) {
		parts.push('', '（该会话没有可检索的对话文本）');
	} else {
		parts.push('', '## 对话记录');
		for (const line of lines) {
			parts.push('', `### ${roleLabel(line.role)}`, '', line.text);
		}
	}
	let content = parts.join('\n');
	if (content.length > MAX_DOC_CHARS) {
		content = `${
			content.slice(0, MAX_DOC_CHARS)
		}\n\n> （会话过长，已截断；完整内容见 ZCode。）`;
	}
	return {
		id: docId(sessionId),
		title,
		content,
		hash: contentHash(content),
		metadata: {
			session_id: sessionId,
			project: directory,
		},
		docUpdatedAt: toRfc3339(updatedMs),
	};
}

interface RenderedDoc {
	id: string;
	title: string;
	content: string;
	hash: number;
	metadata: Record<string, string | number | null>;
	docUpdatedAt: string | null;
}

export interface StatusCounts {
	added: number;
	updated: number;
	deleted: number;
	unchanged: number;
}

export function renderStatusDoc(
	state: import('./state.ts').ZcodeState,
	fallbackNow: string,
): { doc: WireDoc; signature: number } {
	const diag = state.diag;
	const latest = diag.lastSuccessAt ?? diag.updatedAt ?? fallbackNow;
	const lines: string[] = [
		'# ZCode 会话同步状态',
		'',
		`更新：${latest}`,
		'',
		`- 已收录会话：${Object.keys(state.repos).length}`,
	];
	if (diag.lastCounts) {
		const c = diag.lastCounts;
		lines.push(
			`- 最近一轮：新增 ${c.added} · 更新 ${c.updated} · 删除 ${c.deleted} · 无变化 ${c.unchanged}`,
		);
	}
	if (diag.lastError) {
		lines.push('', `> 最近错误：${diag.lastError}`);
	}
	const content = lines.join('\n');
	return {
		doc: {
			id: STATUS_DOC_ID,
			title: 'ZCode 会话同步状态',
			content,
			content_format: 'markdown',
			doc_type: 'zcode:sync-status',
		},
		signature: contentHash(content),
	};
}
