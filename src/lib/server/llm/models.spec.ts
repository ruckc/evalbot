import { describe, expect, it } from 'vitest';
import { filterOpenAiModels, isOpenAiChatModel, listProviderModels, readableError } from './models';

describe('OpenAI model filtering', () => {
	it('keeps chat/text models and drops embeddings, audio, image, moderation, search, legacy', () => {
		const keep = [
			'gpt-6.2-sol',
			'gpt-4o-mini',
			'o3',
			'o4-mini',
			'chatgpt-4o-latest',
			'ft:gpt-4o:example::x1'
		];
		const drop = [
			'text-embedding-3-large',
			'tts-1',
			'gpt-4o-mini-tts',
			'whisper-1',
			'gpt-4o-transcribe',
			'dall-e-3',
			'gpt-image-1',
			'omni-moderation-latest',
			'gpt-4o-realtime-preview',
			'gpt-4o-audio-preview',
			'gpt-4o-search-preview',
			'babbage-002',
			'davinci-002',
			'sora-2',
			'computer-use-preview',
			'o3-deep-research'
		];
		for (const id of keep) expect(isOpenAiChatModel(id), id).toBe(true);
		for (const id of drop) expect(isOpenAiChatModel(id), id).toBe(false);
	});

	it('sorts newest first, then by id', () => {
		const out = filterOpenAiModels([
			{ id: 'gpt-a', created: 1 },
			{ id: 'whisper-1', created: 9 },
			{ id: 'gpt-c', created: 5 },
			{ id: 'gpt-b', created: 5 }
		]);
		expect(out.map((m) => m.id)).toEqual(['gpt-b', 'gpt-c', 'gpt-a']);
		expect(out[0]).toEqual({ id: 'gpt-b', displayName: null, contextWindow: null });
	});
});

describe('listProviderModels errors', () => {
	it('reports a missing API key without calling out', async () => {
		const saved = process.env.OPENAI_API_KEY;
		delete process.env.OPENAI_API_KEY;
		await expect(
			listProviderModels({ kind: 'openai', baseUrl: null, apiKey: null })
		).rejects.toThrow(/No API key.*OPENAI_API_KEY/);
		if (saved !== undefined) process.env.OPENAI_API_KEY = saved;
	});

	it('maps HTTP status and connection errors to readable text', () => {
		const p = { kind: 'openai-compatible' as const, baseUrl: 'http://h:1/v1', apiKey: null };
		expect(readableError(Object.assign(new Error('x'), { status: 401 }), p)).toMatch(
			/Authentication failed/
		);
		expect(readableError(Object.assign(new Error('x'), { status: 404 }), p)).toMatch(/\/v1/);
		const refused = new Error('Connection error.', {
			cause: Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
		});
		expect(readableError(refused, p)).toMatch(/Connection refused at http:\/\/h:1\/v1/);
	});

	it('fails readably on an unreachable openai-compatible server', async () => {
		await expect(
			listProviderModels({
				kind: 'openai-compatible',
				baseUrl: 'http://127.0.0.1:9/v1',
				apiKey: null
			})
		).rejects.toThrow(/127\.0\.0\.1:9/);
	});
});
