/** 会话 → 可检索 Markdown 文档：元信息头 + 用户/助手对话全文。 */

import type { WireDoc } from '@gety-ai/connector-sdk';
import { contentHash } from './state.ts';

/** 会话正文截断上限（字符）：超大会话保留头部即可检索，完整内容仍在 ZCode 里。 */
export const MAX_DOC_CHARS = 120_000;
/** 单条发言截断上限：防止一条注入长文把整篇文档刷屏（Codex 连接器的教训）。 */
export const MAX_LINE_CHARS = 4_000;

/**
 * 内容降噪：剥离注入的脚手架文本（system-reminder 块、# Environment 环境注入段等）。
 * 剥完为空的发言整段跳过——「exec 刷屏」类问题的防线。
 */
export function stripNoise(text: string): string {
	// 注入的 system-reminder 块（可能多段）。
	let cleaned = text.replace(
		/<system-reminder>[\s\S]*?<\/system-reminder>/g,
		'',
	);
	// 开头的 # Environment 环境注入段（到下一个空行+非标题行为止）。
	cleaned = cleaned.replace(
		/^# Environment[\s\S]*?(?=\n\n[^#\n]|\n\n# (?!Environment)|$)/,
		'',
	);
	// 残留的半个 system-reminder（只有开头标记的截断块）。
	cleaned = cleaned.replace(/\n?<system-reminder>[\s\S]*/, '');
	// ZCode 的 token 记账伪消息：元数据标签连同内部值整段删除。
	cleaned = cleaned.replace(
		/<(?:total_tokens|token_count|usage|cost)[\w-]*>[^<]*<\/[\w-]+>/gi,
		'',
	);
	// 剩下只剩零散标签、没有任何正文 → 整条是噪音。
	const withoutTags = cleaned.replace(/<[^>]{1,80}>/g, '').trim();
	if (!withoutTags) return '';
	return cleaned.trim();
}

/** 单条发言超长截断。 */
export function clampLine(text: string): string {
	if (text.length <= MAX_LINE_CHARS) return text;
	return `${text.slice(0, MAX_LINE_CHARS)}\n\n> （本条过长，已截断）`;
}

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
	// 降噪后仍留下正文的发言才算轮次；纯标签/注入文本整条剔除。
	const visible = lines
		.map((line) => ({
			role: line.role,
			text: clampLine(stripNoise(line.text)),
		}))
		.filter((line) => line.text.length > 0);
	const userCount = visible.filter((line) => line.role === 'user').length;
	const assistantCount =
		visible.filter((line) => line.role === 'assistant').length;
	const parts: string[] = [`# ${title}`, ''];
	parts.push(
		`- 项目目录：${directory ?? '未知'}`,
		`- 会话 id：${sessionId}`,
		`- 消息数：${messageCount}（用户 ${userCount} 条 · 助手 ${assistantCount} 条）`,
		`- 创建：${(toRfc3339(createdMs) ?? '未知').slice(0, 10)} · 最近更新：${
			(toRfc3339(updatedMs) ?? '未知').slice(0, 10)
		}`,
	);
	if (visible.length === 0) {
		parts.push('', '（该会话没有可检索的对话文本）');
	} else {
		parts.push('', '## 对话记录');
		for (const line of visible) {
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
