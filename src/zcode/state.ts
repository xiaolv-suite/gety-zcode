/** 持久化状态：会话条目以会话 id 为键，存上次同步时的时间与内容签名。 */

export interface SessionEntry {
	/** 上次同步时的会话标题（doc 标题随它变）。 */
	n: string;
	/** 上次同步时会话的 time_updated（ms）。 */
	at: number;
	/** 上次渲染内容的 hash，相同则跳过 upsert。 */
	rc: number | null;
	/** 上次内容刷新时间（epoch ms，round-robin 排序用）。 */
	lr: number;
}

export interface SyncDiag {
	/** 诊断文档内容的签名：内容没变就不换 doc_updated_at（防 churn）。 */
	signature: number | null;
	updatedAt: string | null;
	lastSuccessAt: string | null;
	lastError: string | null;
	lastCounts: {
		added: number;
		updated: number;
		deleted: number;
		unchanged: number;
	} | null;
}

export interface ZcodeState {
	version: 1;
	repos: Record<string, SessionEntry>;
	diag: SyncDiag;
}

/** 状态条目上限（会话数量级保护）。 */
export const MAX_STATE_SESSIONS = 20000;

export function emptyState(): ZcodeState {
	return {
		version: 1,
		repos: {},
		diag: {
			signature: null,
			updatedAt: null,
			lastSuccessAt: null,
			lastError: null,
			lastCounts: null,
		},
	};
}

/** 归一化；未知结构一律回退空状态（未发布过版本，重建零成本）。 */
export function normalizeState(raw: unknown): ZcodeState {
	const base = emptyState();
	if (raw == null || typeof raw !== 'object') return base;
	const state = raw as Partial<ZcodeState>;
	if (
		state.version !== 1 || typeof state.repos !== 'object' ||
		state.repos == null
	) {
		return base;
	}
	const repos: Record<string, SessionEntry> = {};
	for (const [id, entry] of Object.entries(state.repos)) {
		const normalized = normalizeEntry(entry);
		if (normalized) repos[id] = normalized;
	}
	return { version: 1, repos, diag: normalizeDiag(state.diag) };
}

function normalizeEntry(raw: unknown): SessionEntry | null {
	if (raw == null || typeof raw !== 'object') return null;
	const entry = raw as Partial<SessionEntry>;
	if (typeof entry.n !== 'string' || !entry.n) return null;
	return {
		n: entry.n,
		at: typeof entry.at === 'number' ? entry.at : 0,
		rc: typeof entry.rc === 'number' ? entry.rc : null,
		lr: typeof entry.lr === 'number' ? entry.lr : 0,
	};
}

function normalizeDiag(raw: unknown): SyncDiag {
	const empty = emptyState().diag;
	if (raw == null || typeof raw !== 'object') return empty;
	const diag = raw as Partial<SyncDiag>;
	const counts = diag.lastCounts;
	return {
		signature: typeof diag.signature === 'number' ? diag.signature : null,
		updatedAt: typeof diag.updatedAt === 'string' ? diag.updatedAt : null,
		lastSuccessAt: typeof diag.lastSuccessAt === 'string'
			? diag.lastSuccessAt
			: null,
		lastError: typeof diag.lastError === 'string' ? diag.lastError : null,
		lastCounts: counts != null && typeof counts === 'object'
			? {
				added: Number((counts as Record<string, unknown>).added ?? 0) || 0,
				updated: Number((counts as Record<string, unknown>).updated ?? 0) || 0,
				deleted: Number((counts as Record<string, unknown>).deleted ?? 0) || 0,
				unchanged: Number((counts as Record<string, unknown>).unchanged ?? 0) ||
					0,
			}
			: null,
	};
}

/** state 必须保持精简：整体远低于宿主 16 MiB 预算。 */
export function estimateStateBytes(state: ZcodeState): number {
	return new TextEncoder().encode(JSON.stringify(state)).byteLength;
}

/** djb2：内容变化检测用的轻量 hash（不追求密码学强度）。 */
export function contentHash(content: string): number {
	let hash = 5381;
	for (let i = 0; i < content.length; i++) {
		hash = ((hash << 5) + hash + content.charCodeAt(i)) | 0;
	}
	return hash;
}
