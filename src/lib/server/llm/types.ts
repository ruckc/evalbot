import type { ProviderKind } from '#lib/types';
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
}

export interface ChatRequest {
	system: string;
	messages: LlmMessage[];
	tools: ToolDef[];
	onDelta?: (t: string) => void;
	signal?: AbortSignal;
	maxTokens?: number;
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
