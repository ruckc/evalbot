// Client-side metadata and formatting helpers for LLM providers.

import type { ModelInfo, ProviderKind, PublicProviderConfig } from '#lib/types';

export const providerKinds: { value: ProviderKind; label: string; description: string }[] = [
	{ value: 'anthropic', label: 'Anthropic', description: 'Claude models' },
	{ value: 'openai', label: 'OpenAI', description: 'GPT models' },
	{ value: 'gemini', label: 'Google Gemini', description: 'Gemini models' },
	{
		value: 'openai-compatible',
		label: 'OpenAI-compatible (local)',
		description: 'Ollama, vLLM, LM Studio, llama.cpp'
	}
];

export const kindLabel: Record<ProviderKind, string> = {
	anthropic: 'Anthropic',
	openai: 'OpenAI',
	gemini: 'Gemini',
	'openai-compatible': 'OpenAI-compatible'
};

/** Suggested label for a new provider of this kind. */
export const defaultProviderLabel: Record<ProviderKind, string> = {
	anthropic: 'Anthropic',
	openai: 'OpenAI',
	gemini: 'Google Gemini',
	'openai-compatible': 'Local (Ollama)'
};

export const envVar: Record<ProviderKind, string | null> = {
	anthropic: 'ANTHROPIC_API_KEY',
	openai: 'OPENAI_API_KEY',
	gemini: 'GEMINI_API_KEY',
	'openai-compatible': null
};

export const LOCAL_BASE_URL = 'http://localhost:11434/v1';

/** 200000 → "200K", 1048576 → "1M". */
export function formatContext(n: number | null | undefined): string {
	if (!n || n <= 0) return '—';
	if (n >= 1_000_000) return `${Math.round(n / 100_000) / 10}M`.replace('.0M', 'M');
	if (n >= 1000) return `${Math.round(n / 1000)}K`;
	return String(n);
}

export function findModel(p: PublicProviderConfig, id: string): ModelInfo | undefined {
	return p.availableModels.find((m) => m.id === id);
}

/** Human name for a model id, falling back to the id. */
export function modelName(p: PublicProviderConfig | undefined, id: string): string {
	return (p && findModel(p, id)?.displayName) || id;
}
