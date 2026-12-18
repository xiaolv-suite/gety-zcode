/** 配置归一化：manifest 字段 → poll 使用的强类型配置。 */

export interface NormalizedConfig {
	/** ZCode 会话库目录（包含 db.sqlite）。 */
	dbDir: string;
	maxSessionsPerPoll: number;
	/** 只同步最近 N 天的会话；0 = 全部。 */
	sinceDays: number;
	/** 是否把助手推理（reasoning）文本编入转录。 */
	includeReasoning: boolean;
}

function clampInt(
	value: unknown,
	fallback: number,
	min: number,
	max: number,
): number {
	const parsed = typeof value === 'number'
		? value
		: Number.parseInt(String(value ?? ''), 10);
	if (!Number.isFinite(parsed)) return fallback;
	return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

export function normalizeConfig(raw: unknown): NormalizedConfig {
	const config = (raw ?? {}) as Record<string, unknown>;
	const dbDir = String(config.db_dir ?? '').trim();
	if (!dbDir) {
		throw new Error(
			'未配置 ZCode 会话库目录：请在连接器设置里填写包含 db.sqlite 的目录（ZCode 主目录下 cli\\db）后重试。',
		);
	}
	return {
		dbDir,
		maxSessionsPerPoll: clampInt(config.max_sessions_per_poll, 30, 1, 200),
		sinceDays: clampInt(config.since_days, 0, 0, 36500),
		includeReasoning: config.include_reasoning === true,
	};
}
