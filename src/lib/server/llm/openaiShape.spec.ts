import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { JudgeConfig } from '#lib/types';
import { DEFAULT_PERSONA } from '#lib/personas';
import { openaiClient } from './openai';
import { choiceText, deltaText, describeResponseShape, responseText } from './openaiShape';

const fenced = '```json\n{\n  "answer": "x"\n}\n```';

describe('response shape readers', () => {
	it.each([
		['standard', { choices: [{ message: { role: 'assistant', content: fenced } }] }],
		['message as an array', { choices: [{ message: [{ role: 'assistant', content: fenced }] }] }],
		[
			'message array with a non-assistant item first',
			{
				choices: [
					{
						message: [
							{ role: 'user', content: 'q' },
							{ role: 'assistant', content: fenced }
						]
					}
				]
			}
		],
		['content parts', { choices: [{ message: { content: [{ type: 'text', text: fenced }] } }] }],
		['legacy text', { choices: [{ text: fenced }] }],
		['Responses API output_text', { output_text: fenced }],
		[
			'Responses API output[]',
			{ output: [{ type: 'message', content: [{ type: 'output_text', text: fenced }] }] }
		],
		['Ollama /api/chat', { message: { role: 'assistant', content: fenced } }]
	])('reads %s', (_name, body) => {
		expect(responseText(body)).toBe(fenced);
	});

	it('reads choice and delta variants', () => {
		expect(choiceText({ message: [{ content: 'a' }, { content: 'b' }] })).toBe('ab');
		expect(deltaText({ content: 'x' })).toBe('x');
		expect(deltaText([{ content: 'x' }, { content: [{ type: 'text', text: 'y' }] }])).toBe('xy');
	});

	it('describes shapes without content', () => {
		const d = describeResponseShape({
			id: 'x',
			choices: [{ index: 0, message: [{ content: 'secret' }] }]
		});
		expect(d).toContain('message is an array of 1');
		expect(d).not.toContain('secret');
	});
});

describe('OpenAI-compatible client with a non-standard server', () => {
	let server: Server;
	let base = '';
	let body: unknown;
	beforeAll(async () => {
		server = createServer((req, res) => {
			req.resume();
			req.on('end', () => {
				res.writeHead(200, { 'content-type': 'application/json' });
				res.end(JSON.stringify(body));
			});
		});
		await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
		const a = server.address();
		base = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}/v1`;
	});
	afterAll(() => new Promise((r) => server.close(r)));

	const judge = (): JudgeConfig => ({
		id: 'j',
		label: 'J',
		providerId: 'p',
		model: 'm',
		enabled: true,
		temperature: 0,
		persona: DEFAULT_PERSONA,
		configHash: '',
		createdAt: '',
		provider: 'openai-compatible',
		baseUrl: base,
		apiKey: 'k',
		structuredOutput: 'json_schema'
	});
	const ask = {
		system: 's',
		messages: [{ role: 'user' as const, content: 'q' }],
		schema: z.object({ answer: z.string() }),
		schemaName: 'A'
	};

	it('parses fenced JSON inside choices[0].message[0].content (strict json_schema mode)', async () => {
		body = {
			id: 'c',
			object: 'chat.completion',
			created: 1,
			model: 'm',
			choices: [
				{ index: 0, finish_reason: 'stop', message: [{ role: 'assistant', content: fenced }] }
			]
		};
		await expect(openaiClient(judge()).structured(ask)).resolves.toEqual({ answer: 'x' });
	});

	it('explains an unreadable response by its shape', async () => {
		body = {
			id: 'c',
			choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: null } }]
		};
		await expect(openaiClient(judge()).structured(ask)).rejects.toThrow(
			/no answer text.*content is null/
		);
	});
});
