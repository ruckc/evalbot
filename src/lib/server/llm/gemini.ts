import {
	GoogleGenAI,
	type Content,
	type GenerateContentConfig,
	type GenerateContentResponseUsageMetadata,
	type Part
} from '@google/genai';
import type { JudgeConfig, TokenUsage } from '#lib/types';
import { runStructured, toJsonSchema } from './json';
import { withRetry } from './retry';
import { captureFetch } from './capture';
import { addUsage } from './types';
import type {
	ChatRequest,
	ChatResult,
	LlmClient,
	LlmMessage,
	StructuredRequest,
	ToolCall,
	Connection
} from './types';

const PROVIDER = 'gemini';

export function geminiSdk(judge: Connection): GoogleGenAI {
	const apiKey =
		judge.apiKey || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || undefined;
	return new GoogleGenAI({
		apiKey,
		httpOptions: {
			...(judge.baseUrl ? { baseUrl: judge.baseUrl } : {}),
			// Raw payload capture (diagnostics). The SDK skips its no-timeout undici dispatcher when a
			// custom fetch is given, so the wrapper re-adds the same one.
			fetch: captureFetch({ secrets: [apiKey], noTimeoutDispatcher: true })
		}
	});
}

export function toGeminiContents(messages: LlmMessage[], cacheablePrefix?: string): Content[] {
	const out: Content[] = [];
	let prefixUsed = !cacheablePrefix;
	for (const m of messages) {
		if (m.role === 'user') {
			const parts: Part[] = [];
			if (!prefixUsed && cacheablePrefix) {
				parts.push({ text: cacheablePrefix }); // first → eligible for implicit prefix caching
				prefixUsed = true;
			}
			parts.push({ text: m.content || '(empty)' });
			out.push({ role: 'user', parts });
		} else if (m.role === 'assistant') {
			if (m.raw?.provider === PROVIDER && Array.isArray(m.raw.data)) {
				// Replay native parts so thought signatures accompany function calls.
				out.push({ role: 'model', parts: m.raw.data as Part[] });
				continue;
			}
			const parts: Part[] = [];
			if (m.content) parts.push({ text: m.content });
			for (const tc of m.toolCalls ?? []) {
				parts.push({
					functionCall: {
						id: tc.id,
						name: tc.name,
						args: (tc.input ?? {}) as Record<string, unknown>
					}
				});
			}
			if (parts.length === 0) parts.push({ text: '(no content)' });
			out.push({ role: 'model', parts });
		} else {
			const part: Part = {
				functionResponse: {
					id: m.toolCallId,
					name: m.name,
					response: m.isError ? { error: m.content } : { output: m.content }
				}
			};
			const prev = out.at(-1);
			if (prev?.role === 'user' && prev.parts?.every((p) => p.functionResponse))
				prev.parts.push(part);
			else out.push({ role: 'user', parts: [part] });
		}
	}
	return out;
}

/**
 * Gemini usageMetadata → TokenUsage. promptTokenCount already includes cachedContentTokenCount.
 * candidatesTokenCount EXCLUDES thinking, so outputTokens = candidates + thoughts (billed as output,
 * and our contract's outputTokens includes reasoning); reasoningTokens = thoughtsTokenCount.
 */
export function geminiUsage(
	m: GenerateContentResponseUsageMetadata | null | undefined
): TokenUsage | null {
	if (!m) return null;
	const cand = m.candidatesTokenCount ?? null;
	const thoughts = m.thoughtsTokenCount ?? null;
	return {
		inputTokens: m.promptTokenCount ?? null,
		outputTokens: cand === null && thoughts === null ? null : (cand ?? 0) + (thoughts ?? 0),
		cachedInputTokens: m.cachedContentTokenCount ?? null,
		cacheWriteTokens: null,
		reasoningTokens: thoughts
	};
}

/** Gemini 3+ recommends the default temperature; only send an explicit non-zero value. */
function temperatureOf(t: number | undefined): Partial<GenerateContentConfig> {
	return t && t > 0 ? { temperature: t } : {};
}

export function geminiClient(judge: JudgeConfig): LlmClient {
	const ai = geminiSdk(judge);
	return {
		async structured<T>(req: StructuredRequest<T>): Promise<T> {
			const schema = toJsonSchema(req.schema);
			return runStructured(req.messages, req.schema, async (messages) => {
				const res = await withRetry(
					() =>
						ai.models.generateContent({
							model: judge.model,
							contents: toGeminiContents(messages, req.cacheablePrefix),
							config: {
								systemInstruction: req.system,
								responseMimeType: 'application/json',
								responseJsonSchema: schema,
								maxOutputTokens: req.maxTokens ?? 16000,
								abortSignal: req.signal,
								...temperatureOf(req.temperature ?? judge.temperature)
							}
						}),
					{ signal: req.signal, meta: req.meta }
				);
				addUsage(req.meta, geminiUsage(res.usageMetadata));
				const fr = res.candidates?.[0]?.finishReason;
				if (fr && /SAFETY|PROHIBITED|BLOCKLIST|RECITATION/.test(String(fr))) {
					throw new Error(`Gemini blocked the response (${fr})`);
				}
				return res.text ?? '';
			});
		},

		async chat(req: ChatRequest): Promise<ChatResult> {
			let emitted = false;
			return withRetry(
				async () => {
					const stream = await ai.models.generateContentStream({
						model: judge.model,
						contents: toGeminiContents(req.messages),
						config: {
							systemInstruction: req.system,
							abortSignal: req.signal,
							maxOutputTokens: req.maxTokens ?? 32000,
							...temperatureOf(judge.temperature),
							...(req.tools.length
								? {
										tools: [
											{
												functionDeclarations: req.tools.map((t) => ({
													name: t.name,
													description: t.description,
													parametersJsonSchema: t.parameters
												}))
											}
										]
									}
								: {})
						}
					});
					let text = '';
					const parts: Part[] = [];
					const toolCalls: ToolCall[] = [];
					let usage: GenerateContentResponseUsageMetadata | undefined;
					for await (const chunk of stream) {
						if (chunk.usageMetadata) usage = chunk.usageMetadata; // cumulative; last one wins
						for (const p of chunk.candidates?.[0]?.content?.parts ?? []) {
							parts.push(p);
							if (p.text && !p.thought) {
								emitted = true;
								text += p.text;
								req.onDelta?.(p.text);
							}
							if (p.functionCall?.name) {
								const id = p.functionCall.id || `call_${toolCalls.length}_${Date.now()}`;
								p.functionCall.id = id;
								toolCalls.push({ id, name: p.functionCall.name, input: p.functionCall.args ?? {} });
							}
						}
					}
					addUsage(req.meta, geminiUsage(usage));
					return { text, toolCalls, raw: { provider: PROVIDER, data: parts } };
				},
				{ signal: req.signal, canRetry: () => !emitted, meta: req.meta }
			);
		}
	};
}
