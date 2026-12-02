import OpenAI from 'openai';
import type {
	ChatCompletionCreateParamsNonStreaming,
	ChatCompletionCreateParamsStreaming,
	ChatCompletionFunctionTool,
	ChatCompletionMessageParam
} from 'openai/resources/chat/completions';
import type { CompletionUsage } from 'openai/resources/completions';
import type { JudgeConfig, TokenUsage } from '#lib/types';
import { runStructured, schemaInstruction, strictify, toJsonSchema } from './json';
import { errorStatus, withRetry } from './retry';
import { addUsage, type CallMeta } from './types';
import type {
	ChatRequest,
	ChatResult,
	LlmClient,
	LlmMessage,
	StructuredRequest,
	ToolCall,
	Connection
} from './types';

/** How structured output is requested. Local servers vary in what they support. */
export type JsonMode = 'json_schema' | 'json_object' | 'prompt';

export function openaiSdk(judge: Connection): OpenAI {
	const compatible = judge.provider === 'openai-compatible';
	return new OpenAI({
		// Local servers usually ignore the key but the SDK requires a non-empty value.
		apiKey:
			judge.apiKey ||
			(compatible
				? process.env.OPENAI_COMPATIBLE_API_KEY || 'not-needed'
				: process.env.OPENAI_API_KEY),
		baseURL: judge.baseUrl || undefined,
		maxRetries: 0
	});
}

export function toOpenAiMessages(
	system: string,
	messages: LlmMessage[],
	cacheablePrefix?: string,
	extraSystem?: string
): ChatCompletionMessageParam[] {
	const out: ChatCompletionMessageParam[] = [
		{ role: 'system', content: extraSystem ? `${system}\n\n${extraSystem}` : system }
	];
	let prefixUsed = !cacheablePrefix;
	for (const m of messages) {
		if (m.role === 'user') {
			let content = m.content;
			if (!prefixUsed && cacheablePrefix) {
				// Stable prefix first → OpenAI automatic prompt caching / local KV-cache reuse.
				content = `${cacheablePrefix}\n\n${content}`;
				prefixUsed = true;
			}
			out.push({ role: 'user', content });
		} else if (m.role === 'assistant') {
			out.push({
				role: 'assistant',
				content: m.content || null,
				...(m.toolCalls?.length
					? {
							tool_calls: m.toolCalls.map((tc) => ({
								id: tc.id,
								type: 'function' as const,
								function: { name: tc.name, arguments: JSON.stringify(tc.input ?? {}) }
							}))
						}
					: {})
			});
		} else {
			out.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.content });
		}
	}
	return out;
}

const count = (v: unknown): number | null =>
	typeof v === 'number' && Number.isFinite(v) ? v : null;

/** Chat Completions usage → TokenUsage (prompt_tokens includes cached; completion includes reasoning). */
export function openaiUsage(u: Partial<CompletionUsage> | null | undefined): TokenUsage | null {
	if (!u) return null;
	return {
		inputTokens: count(u.prompt_tokens),
		outputTokens: count(u.completion_tokens),
		cachedInputTokens: count(u.prompt_tokens_details?.cached_tokens),
		cacheWriteTokens: null,
		reasoningTokens: count(u.completion_tokens_details?.reasoning_tokens)
	};
}

/** A server that does not understand `stream_options` typically answers 400/422 (or 404/415/501). */
function isStreamOptionsRejected(err: unknown): boolean {
	const s = errorStatus(err);
	return s === 400 || s === 404 || s === 415 || s === 422 || s === 501;
}

function isSchemaUnsupported(err: unknown): boolean {
	const s = errorStatus(err);
	return s === 400 || s === 404 || s === 415 || s === 422 || s === 500 || s === 501;
}

function isTemperatureRejected(err: unknown): boolean {
	return errorStatus(err) === 400 && /temperature/i.test((err as Error)?.message ?? '');
}

export function openaiClient(judge: JudgeConfig): LlmClient {
	const sdk = openaiSdk(judge);
	const compatible = judge.provider === 'openai-compatible';
	// Learned per client instance (clients are cached per judge in index.ts).
	let jsonMode: JsonMode = 'json_schema';
	let sendTemperature = true;
	// stream_options.include_usage; an OpenAI-compatible server that rejects it is retried without (remembered).
	let streamUsage = true;

	async function create(
		params: ChatCompletionCreateParamsNonStreaming,
		signal?: AbortSignal,
		meta?: CallMeta
	): Promise<OpenAI.Chat.Completions.ChatCompletion> {
		const res = await withRetry(
			async () => {
				const p = { ...params };
				if (!sendTemperature) delete p.temperature;
				try {
					return await sdk.chat.completions.create(p, { signal });
				} catch (err) {
					if (p.temperature !== undefined && isTemperatureRejected(err)) {
						sendTemperature = false; // reasoning models reject sampling params
						delete p.temperature;
						return await sdk.chat.completions.create(p, { signal });
					}
					throw err;
				}
			},
			{ signal, meta }
		);
		addUsage(meta, openaiUsage(res.usage));
		return res;
	}

	async function openStream(params: ChatCompletionCreateParamsStreaming, signal?: AbortSignal) {
		if (!streamUsage) return sdk.chat.completions.create(params, { signal });
		const withUsage = { ...params, stream_options: { include_usage: true } };
		try {
			return await sdk.chat.completions.create(withUsage, { signal });
		} catch (err) {
			if (!compatible || !isStreamOptionsRejected(err)) throw err;
			const stream = await sdk.chat.completions.create(params, { signal });
			streamUsage = false; // only once the request without stream_options succeeded
			return stream;
		}
	}

	return {
		async structured<T>(req: StructuredRequest<T>): Promise<T> {
			const schema = toJsonSchema(req.schema);
			const strictSchema = strictify(schema) as Record<string, unknown>;
			const name = req.schemaName.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
			const maxTok = req.maxTokens ?? 16000;

			return runStructured(req.messages, req.schema, async (messages) => {
				for (;;) {
					const mode = jsonMode;
					const params: ChatCompletionCreateParamsNonStreaming = {
						model: judge.model,
						messages: toOpenAiMessages(
							req.system,
							messages,
							req.cacheablePrefix,
							mode === 'json_schema' && !compatible ? undefined : schemaInstruction(name, schema)
						),
						temperature: req.temperature ?? judge.temperature,
						...(compatible ? { max_tokens: maxTok } : { max_completion_tokens: maxTok }),
						...(mode === 'json_schema'
							? {
									response_format: {
										type: 'json_schema',
										json_schema: { name, schema: strictSchema, strict: true }
									}
								}
							: mode === 'json_object'
								? { response_format: { type: 'json_object' } }
								: {})
					};
					try {
						const res = await create(params, req.signal, req.meta);
						const choice = res.choices[0];
						if (choice?.message?.refusal)
							throw new Error(`Model refused: ${choice.message.refusal}`);
						const text = choice?.message?.content ?? '';
						if (!text.trim() && compatible && mode !== 'prompt') {
							jsonMode = mode === 'json_schema' ? 'json_object' : 'prompt';
							continue;
						}
						return text;
					} catch (err) {
						// OpenAI-compatible servers: degrade json_schema → json_object → schema-in-prompt.
						if (compatible && mode !== 'prompt' && isSchemaUnsupported(err)) {
							jsonMode = mode === 'json_schema' ? 'json_object' : 'prompt';
							continue;
						}
						throw err;
					}
				}
			});
		},

		async chat(req: ChatRequest): Promise<ChatResult> {
			const tools: ChatCompletionFunctionTool[] = req.tools.map((t) => ({
				type: 'function',
				function: { name: t.name, description: t.description, parameters: t.parameters }
			}));
			let emitted = false;
			return withRetry(
				async () => {
					const stream = await openStream(
						{
							model: judge.model,
							messages: toOpenAiMessages(req.system, req.messages),
							...(tools.length ? { tools } : {}),
							...(sendTemperature ? { temperature: judge.temperature } : {}),
							stream: true
						},
						req.signal
					);
					let text = '';
					let usage: CompletionUsage | null | undefined;
					const calls = new Map<number, { id: string; name: string; args: string }>();
					for await (const chunk of stream) {
						if (chunk.usage) usage = chunk.usage; // final chunk (choices: []) with include_usage
						const delta = chunk.choices[0]?.delta;
						if (!delta) continue;
						if (delta.content) {
							emitted = true;
							text += delta.content;
							req.onDelta?.(delta.content);
						}
						for (const tc of delta.tool_calls ?? []) {
							const cur = calls.get(tc.index) ?? { id: '', name: '', args: '' };
							if (tc.id) cur.id = tc.id;
							if (tc.function?.name) cur.name += tc.function.name;
							if (tc.function?.arguments) cur.args += tc.function.arguments;
							calls.set(tc.index, cur);
						}
					}
					const toolCalls: ToolCall[] = [...calls.entries()]
						.sort(([a], [b]) => a - b)
						.map(([i, c]) => {
							let input: unknown;
							try {
								input = c.args ? JSON.parse(c.args) : {};
							} catch {
								input = { __invalid_json: c.args };
							}
							return { id: c.id || `call_${i}_${Date.now()}`, name: c.name, input };
						});
					addUsage(req.meta, openaiUsage(usage));
					return { text, toolCalls };
				},
				{
					signal: req.signal,
					canRetry: () => !emitted,
					meta: req.meta
				}
			).catch(async (err) => {
				if (sendTemperature && isTemperatureRejected(err) && !emitted) {
					sendTemperature = false;
					return this.chat(req);
				}
				throw err;
			});
		}
	};
}
