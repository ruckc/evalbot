import type { ProviderKind, TokenUsage } from '#lib/types';
import type { z } from 'zod';

/** A tool invocation requested by the model. */
export interface ToolCall {
	id: string;
	name: string;
	input: unknown;
}

/** A tool the model may call. `parameters` is a JSON Schema object. */
export interface ToolDef {
	name: string;
	description: string;
	parameters: Record<string, unknown>;
}

/**
 * Provider-neutral conversation message.
 * `raw` on assistant messages carries the provider-native content (e.g. Anthropic thinking blocks,
 * Gemini thought signatures) so tool loops can be replayed losslessly to the same provider.
 */
export type LlmMessage =
	| { role: 'user'; content: string }
	| { role: 'assistant'; content: string; toolCalls?: ToolCall[]; raw?: ProviderRaw }
	| { role: 'tool'; toolCallId: string; name: string; content: string; isError?: boolean };

export interface ProviderRaw {
	provider: string;
	data: unknown;
}

export interface StructuredRequest<T> {
	system: string;
	messages: LlmMessage[];
	schema: z.ZodType<T>;
	schemaName: string;
	/** Large stable content (e.g. document text) placed first in the first user turn and cached where supported. */
	cacheablePrefix?: string;
	temperature?: number;
	signal?: AbortSignal;
	maxTokens?: number;
	/**
	 * Per-HTTP-call timeout handed to the SDK, replacing its default (10 min for OpenAI / Anthropic) so
	 * a caller's longer deadline isn't cut short. The caller's signal still bounds the whole request.
	 */
	timeoutMs?: number;
	/** Optional accumulator: the client adds token usage / retries / HTTP status of every call it makes. */
	meta?: CallMeta;
}

export interface ChatRequest {
	system: string;
	messages: LlmMessage[];
	tools: ToolDef[];
	onDelta?: (t: string) => void;
	signal?: AbortSignal;
	maxTokens?: number;
	/** Optional accumulator, see StructuredRequest.meta. */
	meta?: CallMeta;
}

export interface ChatResult {
	text: string;
	toolCalls: ToolCall[];
	/** Provider-native assistant content to replay in the next round (see LlmMessage.raw). */
	raw?: ProviderRaw;
}

export interface LlmClient {
	/** JSON-schema-constrained structured output. Returns a parsed + zod-validated object. */
	structured<T>(req: StructuredRequest<T>): Promise<T>;
	/** Tool-calling chat turn with streaming text deltas. */
	chat(req: ChatRequest): Promise<ChatResult>;
}

/** Thrown when the model output could not be parsed/validated even after the repair retry. */
export class StructuredOutputError extends Error {
	constructor(
		message: string,
		readonly rawText: string
	) {
		super(message);
		this.name = 'StructuredOutputError';
	}
}

/** What an SDK client needs to reach a provider (a JudgeConfig satisfies this). */
export interface Connection {
	provider: ProviderKind;
	baseUrl: string | null;
	apiKey: string | null;
}

/**
 * Per-logical-request accounting, filled in by the provider clients while a `structured` or `chat`
 * call runs (also when it fails). One logical request may make several HTTP calls (retries, the
 * structured-output repair call, JSON-mode fallbacks): usage is summed over all of them; `retries` /
 * `retryWaitMs` count only waits of the retry loop; `httpStatus` is the last call's status.
 */
export interface CallMeta {
	usage: TokenUsage;
	retries: number;
	retryWaitMs: number;
	httpStatus: number | null;
}

export const EMPTY_USAGE: Readonly<TokenUsage> = Object.freeze({
	inputTokens: null,
	outputTokens: null,
	cachedInputTokens: null,
	cacheWriteTokens: null,
	reasoningTokens: null
});

export function newCallMeta(): CallMeta {
	return { usage: { ...EMPTY_USAGE }, retries: 0, retryWaitMs: 0, httpStatus: null };
}

const add = (a: number | null, b: number | null | undefined): number | null =>
	b === null || b === undefined || !Number.isFinite(b) ? a : (a ?? 0) + b;

/** Adds `u` into `meta.usage`; unknown (null) figures stay null unless some call reported them. */
export function addUsage(
	meta: CallMeta | undefined,
	u: Partial<TokenUsage> | null | undefined
): void {
	if (!meta || !u) return;
	const m = meta.usage;
	m.inputTokens = add(m.inputTokens, u.inputTokens);
	m.outputTokens = add(m.outputTokens, u.outputTokens);
	m.cachedInputTokens = add(m.cachedInputTokens, u.cachedInputTokens);
	m.cacheWriteTokens = add(m.cacheWriteTokens, u.cacheWriteTokens);
	m.reasoningTokens = add(m.reasoningTokens, u.reasoningTokens);
}
