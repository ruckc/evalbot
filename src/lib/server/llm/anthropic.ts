import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import type { JudgeConfig, TokenUsage } from '#lib/types';
import { runStructured } from './json';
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

const PROVIDER = 'anthropic';

export function anthropicSdk(judge: Connection): Anthropic {
	const apiKey = judge.apiKey || process.env.ANTHROPIC_API_KEY || undefined;
	return new Anthropic({
		apiKey,
		baseURL: judge.baseUrl || undefined,
		maxRetries: 0, // we retry ourselves (withRetry) so behaviour is uniform across providers
		fetch: captureFetch({ secrets: [apiKey] }) // raw payload capture (diagnostics)
	});
}

/** Convert neutral messages; tool results are grouped into one user turn as the API requires. */
export function toAnthropicMessages(
	messages: LlmMessage[],
	cacheablePrefix?: string
): Anthropic.MessageParam[] {
	const out: Anthropic.MessageParam[] = [];
	let prefixUsed = !cacheablePrefix;
	for (const m of messages) {
		if (m.role === 'user') {
			const blocks: Anthropic.ContentBlockParam[] = [];
			if (!prefixUsed && cacheablePrefix) {
				blocks.push({ type: 'text', text: cacheablePrefix, cache_control: { type: 'ephemeral' } });
				prefixUsed = true;
			}
			blocks.push({ type: 'text', text: m.content || '(empty)' });
			out.push({ role: 'user', content: blocks });
		} else if (m.role === 'assistant') {
			if (m.raw?.provider === PROVIDER && Array.isArray(m.raw.data)) {
				out.push({ role: 'assistant', content: m.raw.data as Anthropic.ContentBlockParam[] });
				continue;
			}
			const blocks: Anthropic.ContentBlockParam[] = [];
			if (m.content) blocks.push({ type: 'text', text: m.content });
			for (const tc of m.toolCalls ?? []) {
				blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input ?? {} });
			}
			if (blocks.length === 0) blocks.push({ type: 'text', text: '(no content)' });
			out.push({ role: 'assistant', content: blocks });
		} else {
			const block: Anthropic.ToolResultBlockParam = {
				type: 'tool_result',
				tool_use_id: m.toolCallId,
				content: m.content,
				...(m.isError ? { is_error: true } : {})
			};
			const prev = out.at(-1);
			if (
				prev?.role === 'user' &&
				Array.isArray(prev.content) &&
				prev.content.every((b) => b.type === 'tool_result')
			) {
				(prev.content as Anthropic.ContentBlockParam[]).push(block);
			} else {
				out.push({ role: 'user', content: [block] });
			}
		}
	}
	return out;
}

function textOf(content: Anthropic.ContentBlock[]): string {
	return content
		.filter((b): b is Anthropic.TextBlock => b.type === 'text')
		.map((b) => b.text)
		.join('');
}

/**
 * Anthropic reports uncached input separately from cache reads/writes; our inputTokens is the
 * total (input + cache_read + cache_creation). output_tokens already includes thinking tokens.
 */
export function anthropicUsage(u: Partial<Anthropic.Usage> | null | undefined): TokenUsage | null {
	if (!u) return null;
	const read = u.cache_read_input_tokens ?? null;
	const write = u.cache_creation_input_tokens ?? null;
	return {
		inputTokens:
			typeof u.input_tokens === 'number' ? u.input_tokens + (read ?? 0) + (write ?? 0) : null,
		outputTokens: typeof u.output_tokens === 'number' ? u.output_tokens : null,
		cachedInputTokens: read,
		cacheWriteTokens: write,
		reasoningTokens: u.output_tokens_details?.thinking_tokens ?? null
	};
}

function checkStop(msg: Anthropic.Message): void {
	if (msg.stop_reason === 'refusal') {
		const d = msg.stop_details as
			{ category?: string | null; explanation?: string | null } | null | undefined;
		throw new Error(`Model declined the request (refusal${d?.category ? `: ${d.category}` : ''})`);
	}
}

export function anthropicClient(judge: JudgeConfig): LlmClient {
	const sdk = anthropicSdk(judge);
	return {
		async structured<T>(req: StructuredRequest<T>): Promise<T> {
			// Note: temperature is not sent — API version 2026-10-21 (SDK v1) rejects sampling params.
			const format = zodOutputFormat(req.schema as never);
			return runStructured(req.messages, req.schema, async (messages) => {
				const msg = await withRetry(
					() =>
						sdk.messages.create(
							{
								model: judge.model,
								max_tokens: req.maxTokens ?? 16000,
								system: req.system,
								messages: toAnthropicMessages(messages, req.cacheablePrefix),
								output_config: { format: { type: 'json_schema', schema: format.schema } }
							},
							{ signal: req.signal, ...(req.timeoutMs ? { timeout: req.timeoutMs } : {}) }
						),
					{ signal: req.signal, meta: req.meta }
				);
				addUsage(req.meta, anthropicUsage(msg.usage));
				checkStop(msg);
				if (msg.stop_reason === 'max_tokens')
					throw new Error('Model output hit max_tokens before completing JSON');
				return textOf(msg.content);
			});
		},

		async chat(req: ChatRequest): Promise<ChatResult> {
			let emitted = false;
			const msg = await withRetry(
				async () => {
					const stream = sdk.messages.stream(
						{
							model: judge.model,
							max_tokens: req.maxTokens ?? 32000,
							system: [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }],
							messages: toAnthropicMessages(req.messages),
							tools: req.tools.map((t): Anthropic.Tool => ({
								name: t.name,
								description: t.description,
								input_schema: t.parameters as Anthropic.Tool.InputSchema
							}))
						},
						{ signal: req.signal }
					);
					stream.on('text', (delta) => {
						emitted = true;
						req.onDelta?.(delta);
					});
					return stream.finalMessage();
				},
				{ signal: req.signal, canRetry: () => !emitted, meta: req.meta }
			);
			addUsage(req.meta, anthropicUsage(msg.usage)); // finalMessage() carries the accumulated usage
			checkStop(msg);
			const toolCalls: ToolCall[] = msg.content
				.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use')
				.map((b) => ({ id: b.id, name: b.name, input: b.input }));
			return {
				text: textOf(msg.content),
				toolCalls,
				raw: { provider: PROVIDER, data: msg.content }
			};
		}
	};
}
