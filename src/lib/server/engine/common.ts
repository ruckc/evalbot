import type { JudgeConfig } from '#lib/types';
import * as repo from '#lib/server/repo';
import { clientFor, type LlmClient } from '#lib/server/llm';
import { DEFAULT_PERSONA } from '#lib/personas';

export const ASSISTANT_NOT_CONFIGURED =
	'No assistant model configured. Choose a provider and model under Settings → Assistant.';

/** Stable client-cache id of the assistant (its fingerprint covers provider/model/key/baseUrl/temperature). */
export const ASSISTANT_CLIENT_ID = 'assistant';

/**
 * The assistant (compile + chat) resolved from settings.assistant into the JudgeConfig shape that
 * clientFor/withJudgeSlot need. No fallback to judges: throws ASSISTANT_NOT_CONFIGURED when the
 * provider/model is unset, the provider is gone, or the model is no longer exposed.
 */
export function resolveAssistant(): JudgeConfig {
	const a = repo.getSettings().assistant;
	const p = a.providerId ? repo.getProvider(a.providerId) : undefined;
	if (!p || !a.model || !p.exposedModels.includes(a.model))
		throw new Error(ASSISTANT_NOT_CONFIGURED);
	return {
		id: ASSISTANT_CLIENT_ID,
		label: 'Assistant',
		providerId: p.id,
		model: a.model,
		enabled: true,
		temperature: a.temperature,
		persona: DEFAULT_PERSONA,
		configHash: '',
		createdAt: '',
		provider: p.kind,
		baseUrl: p.baseUrl,
		apiKey: p.apiKey,
		structuredOutput: p.structuredOutput
	};
}

/** The assistant plus its (cached) LLM client. Throws like resolveAssistant. */
export function assistantClient(): { assistant: JudgeConfig; client: LlmClient } {
	const assistant = resolveAssistant();
	return { assistant, client: clientFor(assistant) };
}

export function errorMessage(err: unknown): string {
	if (err instanceof Error) return err.message;
	return typeof err === 'string' ? err : JSON.stringify(err);
}

/** Neutralise attempts by untrusted text to close our XML-ish wrapper tags. */
export function sanitizeUntrusted(text: string): string {
	return text.replace(
		/<\/?\s*(document|rubric_context|rubric_assumptions|untrusted)[^>]*>/gi,
		(m) => m.replace(/</g, '‹').replace(/>/g, '›')
	);
}
