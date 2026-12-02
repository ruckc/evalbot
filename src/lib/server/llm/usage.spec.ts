import { describe, expect, it } from 'vitest';
import { anthropicUsage } from './anthropic';
import { geminiUsage } from './gemini';
import { openaiUsage } from './openai';
import { addUsage, newCallMeta } from './types';

describe('provider usage mapping', () => {
	it('anthropic: input total includes cache reads + writes', () => {
		expect(
			anthropicUsage({
				input_tokens: 10,
				cache_read_input_tokens: 1000,
				cache_creation_input_tokens: 200,
				output_tokens: 50,
				output_tokens_details: { thinking_tokens: 20 }
			})
		).toEqual({
			inputTokens: 1210,
			outputTokens: 50,
			cachedInputTokens: 1000,
			cacheWriteTokens: 200,
			reasoningTokens: 20
		});
		expect(anthropicUsage({ input_tokens: 5, output_tokens: 1 })).toMatchObject({
			inputTokens: 5,
			cachedInputTokens: null,
			cacheWriteTokens: null,
			reasoningTokens: null
		});
		expect(anthropicUsage(null)).toBeNull();
	});
	it('openai: maps prompt/completion and details; missing → null', () => {
		expect(
			openaiUsage({
				prompt_tokens: 100,
				completion_tokens: 30,
				total_tokens: 130,
				prompt_tokens_details: { cached_tokens: 64 },
				completion_tokens_details: { reasoning_tokens: 12 }
			})
		).toEqual({
			inputTokens: 100,
			outputTokens: 30,
			cachedInputTokens: 64,
			cacheWriteTokens: null,
			reasoningTokens: 12
		});
		expect(openaiUsage({ prompt_tokens: 7, completion_tokens: 3 })).toMatchObject({
			cachedInputTokens: null,
			reasoningTokens: null
		});
	});
	it('gemini: output includes thoughts', () => {
		expect(
			geminiUsage({
				promptTokenCount: 500,
				candidatesTokenCount: 40,
				thoughtsTokenCount: 60,
				cachedContentTokenCount: 300
			})
		).toEqual({
			inputTokens: 500,
			outputTokens: 100,
			cachedInputTokens: 300,
			cacheWriteTokens: null,
			reasoningTokens: 60
		});
		expect(geminiUsage({ promptTokenCount: 5 })).toMatchObject({
			outputTokens: null,
			cachedInputTokens: null
		});
	});
	it('addUsage sums calls and keeps unknown figures null', () => {
		const m = newCallMeta();
		addUsage(m, { inputTokens: 10, outputTokens: 2, cachedInputTokens: null });
		addUsage(m, { inputTokens: 5, outputTokens: null, cachedInputTokens: null });
		addUsage(m, null);
		expect(m.usage).toEqual({
			inputTokens: 15,
			outputTokens: 2,
			cachedInputTokens: null,
			cacheWriteTokens: null,
			reasoningTokens: null
		});
	});
});
