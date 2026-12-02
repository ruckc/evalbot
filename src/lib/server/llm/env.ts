import type { ProviderKind } from '#lib/types';

/** Environment variables consulted (in order) when a provider has no stored API key. */
export const ENV_KEYS: Record<ProviderKind, string[]> = {
	anthropic: ['ANTHROPIC_API_KEY'],
	openai: ['OPENAI_API_KEY'],
	gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
	'openai-compatible': ['OPENAI_COMPATIBLE_API_KEY']
};

/** First non-empty env var for the provider kind, if any. */
export function envKey(kind: ProviderKind): string | undefined {
	for (const k of ENV_KEYS[kind]) if (process.env[k]) return process.env[k];
	return undefined;
}
