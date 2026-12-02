import type { JudgeConfig, ProviderKind } from '#lib/types';
import { anthropicClient } from './anthropic';
import { geminiClient } from './gemini';
import { openaiClient } from './openai';
import type { LlmClient } from './types';

export type {
	ChatRequest,
	ChatResult,
	Connection,
	LlmClient,
	LlmMessage,
	ProviderRaw,
	StructuredRequest,
	ToolCall,
	ToolDef
} from './types';
export { StructuredOutputError } from './types';
export { isRetryable, withRetry } from './retry';
export { ENV_KEYS, envKey } from './env';
export {
	filterOpenAiModels,
	isOpenAiChatModel,
	listProviderModels,
	readableError,
	testProvider,
	type ProviderDraft
} from './models';

/**
 * Suggested model per provider kind (a hint only: judges pick from the provider's exposed models). Chosen from the SDKs installed at build time:
 * - anthropic: claude-opus-5-5 (current Opus; Anthropic SDK v1.16 `Model` union + claude-api reference)
 * - openai: gpt-6.2-sol (the model used throughout the openai v7.68 README examples)
 * - gemini: gemini-pro-latest (alias in @google/genai v3.6 model list; tracks the current Pro model)
 * - openai-compatible: no universal id; a common Ollama tag as a placeholder.
 */
export const DEFAULT_MODELS: Record<ProviderKind, string> = {
	anthropic: 'claude-opus-5-5',
	openai: 'gpt-6.2-sol',
	gemini: 'gemini-pro-latest',
	'openai-compatible': 'qwen3:32b'
};

const cache = new Map<string, { fingerprint: string; client: LlmClient }>();

function fingerprint(j: JudgeConfig): string {
	return JSON.stringify([
		j.providerId,
		j.provider,
		j.model,
		j.baseUrl,
		j.apiKey,
		j.temperature,
		j.structuredOutput ?? 'auto'
	]);
}

export function clientFor(judge: JudgeConfig): LlmClient {
	const fp = fingerprint(judge);
	const hit = cache.get(judge.id);
	if (hit && hit.fingerprint === fp) return hit.client;
	let client: LlmClient;
	switch (judge.provider) {
		case 'anthropic':
			client = anthropicClient(judge);
			break;
		case 'gemini':
			client = geminiClient(judge);
			break;
		case 'openai':
		case 'openai-compatible':
			if (judge.provider === 'openai-compatible' && !judge.baseUrl) {
				throw new Error(`Judge "${judge.label}" is OpenAI-compatible but has no base URL`);
			}
			client = openaiClient(judge);
			break;
		default:
			throw new Error(`Unknown provider: ${JSON.stringify(judge.provider)}`);
	}
	cache.set(judge.id, { fingerprint: fp, client });
	return client;
}

/** Test client injection for engine unit tests. */
export function __setClientForTests(judgeId: string, client: LlmClient | null): void {
	if (client) cache.set(judgeId, { fingerprint: '*', client });
	else cache.delete(judgeId);
}
