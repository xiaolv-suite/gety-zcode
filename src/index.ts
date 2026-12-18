import { Connector, type PollResult } from '@gety-ai/connector-sdk';
import type { ManifestConfig } from './gen/manifest.d.ts';
import { normalizeConfig } from './zcode/config.ts';
import { normalizeState, type ZcodeState } from './zcode/state.ts';
import { runSync } from './zcode/sync.ts';

/** ZCode 会话连接器：只读同步会话历史为可检索 Markdown。 */
export default class ZcodeConnector
	extends Connector<ManifestConfig, ZcodeState> {
	async *poll(): AsyncGenerator<PollResult, void, unknown> {
		const config = normalizeConfig(this.config);
		const state = normalizeState(this.lastState);
		yield* runSync({ config, state, signal: this.signal });
	}
}
