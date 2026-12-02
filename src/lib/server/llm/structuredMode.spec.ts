import { createServer, type Server, type ServerResponse } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { JudgeConfig, ProviderConfig } from '#lib/types';
import { DEFAULT_PERSONA } from '#lib/personas';
import { isModeRejected, openaiClient, STEP_DOWN_MS } from './openai';

// Fake OpenAI-compatible server: `reply` decides per request; `formats` records response_format.type.
type Reply = (n: number, format: string) => { status: number; body: unknown };
let server: Server;
let base: string;
let reply: Reply;
let formats: string[] = [];

beforeAll(async () => {
	process.env.EVALBOT_MAX_RETRIES = '0'; // keep 5xx tests fast: no retry waits
	server = createServer((req, res: ServerResponse) => {
		let body = '';
		req.on('data', (c: Buffer) => (body += c.toString()));
		req.on('end', () => {
			const parsed = JSON.parse(body) as { response_format?: { type?: string } };
			const format = parsed.response_format?.type ?? 'prompt';
			formats.push(format);
			const r = reply(formats.length, format);
			res.writeHead(r.status, { 'content-type': 'application/json' });
			res.end(JSON.stringify(r.body));
		});
	});
	await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
	const a = server.address();
	base = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}/v1`;
});
afterAll(async () => {
	delete process.env.EVALBOT_MAX_RETRIES;
	vi.useRealTimers();
	await new Promise((r) => server.close(r));
});
beforeEach(() => {
	formats = [];
});

const ok = (content = '{"answer":"x"}', extra: Record<string, unknown> = {}) => ({
	status: 200,
	body: {
		id: 'c',
		object: 'chat.completion',
		created: 1,
		model: 'm',
		choices: [
			{
				index: 0,
				finish_reason: 'stop',
				message: { role: 'assistant', content, refusal: null, ...extra }
			}
		]
	}
});
const err = (status: number, message: string) => ({ status, body: { error: { message } } });
const rejectSchema: Reply = (_n, f) =>
	f === 'json_schema' ? err(400, "response_format 'json_schema' is not supported") : ok();

function judge(
	structuredOutput: ProviderConfig['structuredOutput'] | undefined,
	provider: JudgeConfig['provider'] = 'openai-compatible'
): JudgeConfig {
	return {
		id: 'j',
		label: 'J',
		providerId: 'p',
		model: 'm',
		enabled: true,
		temperature: 0,
		persona: DEFAULT_PERSONA,
		configHash: '',
		createdAt: '',
		provider,
		baseUrl: base,
		apiKey: 'k',
		structuredOutput
	};
}
const ask = {
	system: 's',
	messages: [{ role: 'user' as const, content: 'q' }],
	schema: z.object({ answer: z.string() }),
	schemaName: 'A'
};

describe('structured-output modes (openai-compatible)', () => {
	it('auto steps down only on a clear rejection, and remembers it', async () => {
		reply = rejectSchema;
		const c = openaiClient(judge('auto'));
		await expect(c.structured(ask)).resolves.toEqual({ answer: 'x' });
		await c.structured(ask);
		expect(formats).toEqual(['json_schema', 'json_object', 'json_object']);
	});

	it('auto step-downs expire after 15 minutes', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		try {
			reply = rejectSchema;
			const c = openaiClient(judge('auto'));
			await c.structured(ask);
			vi.setSystemTime(Date.now() + STEP_DOWN_MS + 1000);
			reply = () => ok();
			await c.structured(ask);
			expect(formats).toEqual(['json_schema', 'json_object', 'json_schema']);
		} finally {
			vi.useRealTimers();
		}
	});

	it('auto does not step down on 429/5xx or an unrelated 400', async () => {
		for (const r of [
			err(429, 'busy'),
			err(500, 'boom'),
			err(503, 'x'),
			err(400, 'bad temperature')
		]) {
			formats = [];
			reply = () => r;
			await expect(openaiClient(judge('auto')).structured(ask)).rejects.toThrow();
			expect(formats.every((f) => f === 'json_schema')).toBe(true);
		}
	});

	it('auto does not step down on empty content cut by length or with reasoning only', async () => {
		reply = () => ({
			status: 200,
			body: {
				...ok('').body,
				choices: [
					{ index: 0, finish_reason: 'length', message: { role: 'assistant', content: '' } }
				]
			}
		});
		await expect(openaiClient(judge('auto')).structured(ask)).rejects.toThrow(
			/output token limit.*json_schema.*larger max output/
		);
		expect(formats).toEqual(['json_schema']);
		formats = [];
		reply = () => ok('', { reasoning_content: 'thinking…' });
		await expect(openaiClient(judge('auto')).structured(ask)).rejects.toThrow(/only reasoning/);
		expect(formats).toEqual(['json_schema']);
	});

	it('json_schema never degrades and surfaces the server message', async () => {
		reply = rejectSchema;
		await expect(openaiClient(judge('json_schema')).structured(ask)).rejects.toThrow(
			/not supported/
		);
		expect(formats).toEqual(['json_schema']);
		// strict schema is sent, with the schema also in the prompt
		reply = () => ok();
		await openaiClient(judge('json_schema')).structured(ask);
	});

	it('fixed json_object / prompt modes use only that mode', async () => {
		reply = (_n, f) => (f === 'json_object' ? err(400, 'json_object unsupported') : ok());
		await expect(openaiClient(judge('json_object')).structured(ask)).rejects.toThrow();
		expect(formats).toEqual(['json_object']);
		formats = [];
		await openaiClient(judge('prompt')).structured(ask);
		expect(formats).toEqual(['prompt']);
	});

	it('a missing setting means auto; hosted openai ignores the field (strict json_schema)', async () => {
		reply = rejectSchema;
		await openaiClient(judge(undefined)).structured(ask);
		expect(formats).toEqual(['json_schema', 'json_object']);
		formats = [];
		await expect(openaiClient(judge('prompt', 'openai')).structured(ask)).rejects.toThrow();
		expect(formats).toEqual(['json_schema']);
	});

	it('names the mode in a final validation error', async () => {
		reply = () => ok('{"answer": 1}');
		await expect(openaiClient(judge('json_object')).structured(ask)).rejects.toThrow(
			/structured-output mode: json_object/
		);
	});

	it('isModeRejected', () => {
		expect(isModeRejected({ status: 422, message: 'strict mode unsupported' })).toBe(true);
		expect(
			isModeRejected({ status: 400, error: { error: { message: 'Unknown response_format' } } })
		).toBe(true);
		expect(isModeRejected({ status: 400, message: 'context too long' })).toBe(false);
		expect(isModeRejected({ status: 500, message: 'json_schema crashed' })).toBe(false);
	});
});
