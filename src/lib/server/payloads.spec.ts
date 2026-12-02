import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { JudgeConfig, ProviderKind } from '#lib/types';
import { DEFAULT_PERSONA } from '#lib/personas';
import { closeDb, db } from './db';
import * as repo from './repo';
import {
	clearRequests,
	flushPayloadWrites,
	getRequest,
	judgeContext,
	listRequests,
	parseActivityQuery,
	requestBundle,
	summarizeRequests,
	trackRequest,
	withRequestLog
} from './requestLog';
import {
	listPayloads,
	payloadStats,
	prunePayloads,
	purgePayloads,
	shouldKeep,
	storePayloads
} from './payloads';
import {
	captureFetch,
	MAX_BODY_BYTES,
	newCaptureScope,
	redactHeaders,
	redactUrl,
	runWithCapture,
	settleScope,
	type CapturedExchange
} from './llm/capture';
import { openaiClient } from './llm/openai';
import { anthropicClient } from './llm/anthropic';
import { geminiClient } from './llm/gemini';

// ---------------------------------------------------------------- fake provider server

type Handler = (req: IncomingMessage, body: string, res: ServerResponse) => void | Promise<void>;
let server: Server;
let base: string;
let handler: Handler = (_q, _b, res) => {
	res.end();
};
const seen: { url: string; headers: IncomingMessage['headers']; body: string }[] = [];

let dir: string;
beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), 'evalbot-payloads-'));
	process.env.EVALBOT_DATA_DIR = dir;
	closeDb();
	server = createServer((req, res) => {
		let body = '';
		req.on('data', (c: Buffer) => (body += c.toString()));
		req.on('end', () => {
			seen.push({ url: req.url ?? '', headers: req.headers, body });
			void handler(req, body, res);
		});
	});
	await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
	const addr = server.address();
	base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});
afterAll(async () => {
	await new Promise((r) => server.close(r));
	closeDb();
	rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
	clearRequests();
	seen.length = 0;
	repo.updateSettings({ diagnostics: { capturePayloads: 'all', maxPayloadMB: 500 } });
});

function sendJson(res: ServerResponse, status: number, body: unknown, headers = {}) {
	res.writeHead(status, { 'content-type': 'application/json', ...headers });
	res.end(JSON.stringify(body));
}

function completion(content: string) {
	return {
		id: 'c1',
		object: 'chat.completion',
		created: 1,
		model: 'm',
		choices: [
			{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content, refusal: null } }
		],
		usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }
	};
}

function judge(provider: ProviderKind, apiKey: string | null, baseUrl: string | null): JudgeConfig {
	return {
		id: `j-${provider}`,
		label: 'J',
		providerId: 'none',
		model: 'm',
		enabled: true,
		temperature: 0,
		persona: DEFAULT_PERSONA,
		configHash: '',
		createdAt: '',
		provider,
		baseUrl,
		apiKey
	};
}

const schema = z.object({ answer: z.string() });
const ask = {
	system: 'sys',
	messages: [{ role: 'user' as const, content: 'hi' }],
	schema,
	schemaName: 'A'
};

function rawDbStrings(): string {
	const rows = db().prepare('SELECT * FROM llm_payloads').all() as Record<string, unknown>[];
	return rows
		.map((r) =>
			Object.values(r)
				.map((v) => (v instanceof Uint8Array ? gunzipSync(v).toString() : String(v)))
				.join('\n')
		)
		.join('\n');
}

// ---------------------------------------------------------------- tests

describe('redaction', () => {
	it('drops credential headers and secret query params', () => {
		expect(
			redactHeaders({
				Authorization: 'Bearer x',
				'x-api-key': 'k',
				'X-Goog-Api-Key': 'k',
				'api-key': 'k',
				cookie: 'c',
				'proxy-authorization': 'p',
				'x-custom-token': 't',
				'x-client-secret': 's',
				'content-type': 'application/json'
			})
		).toEqual({ 'content-type': 'application/json' });
		// response headers keep rate-limit info, lose cookies
		expect(
			redactHeaders({ 'set-cookie': 'a=b', 'x-ratelimit-remaining-tokens': '5' }, 'response')
		).toEqual({ 'x-ratelimit-remaining-tokens': '5' });
		const u = redactUrl(
			'https://user:pw@h.example/v1/x?key=SECRET1&api_key=S2&access_token=S3&alt=sse'
		);
		expect(u).not.toMatch(/SECRET1|S2|S3|user|pw@/);
		expect(u).toContain('alt=sse');
	});

	it('never stores an API key, for every provider header style and ?key=', async () => {
		const SECRET = 'sk-test-SECRET-0123456789';
		handler = (req, _b, res) => {
			if (req.url!.includes('generateContent'))
				return sendJson(res, 200, {
					candidates: [{ content: { role: 'model', parts: [{ text: '{"answer":"g"}' }] } }],
					usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 }
				});
			if (req.url!.endsWith('/messages'))
				return sendJson(res, 200, {
					id: 'm',
					type: 'message',
					role: 'assistant',
					model: 'm',
					content: [{ type: 'text', text: '{"answer":"a"}' }],
					stop_reason: 'end_turn',
					usage: { input_tokens: 1, output_tokens: 1 }
				});
			// echo the key back in a header + body to prove response-side scrubbing too
			return sendJson(res, 200, completion(`{"answer":"o"}`), { 'x-echo': SECRET });
		};
		const ctx = judgeContext(judge('openai', SECRET, `${base}/v1`), 'grade');
		await withRequestLog(openaiClient(judge('openai', SECRET, `${base}/v1`)), ctx).structured(ask);
		await withRequestLog(anthropicClient(judge('anthropic', SECRET, base)), {
			...ctx,
			providerKind: 'anthropic'
		}).structured(ask);
		await withRequestLog(geminiClient(judge('gemini', SECRET, base)), {
			...ctx,
			providerKind: 'gemini'
		}).structured(ask);
		// a raw call with ?key= and an api-key header (Azure style)
		const f = captureFetch({ secrets: [SECRET] });
		await trackRequest(ctx, () =>
			f(`${base}/v1/chat/completions?key=${SECRET}`, {
				method: 'POST',
				headers: { 'api-key': SECRET, 'content-type': 'application/json' },
				body: '{}'
			}).then((r) => r.text())
		);
		await flushPayloadWrites();
		// the server did receive the keys in each style…
		expect(seen).toHaveLength(4);
		for (const r of seen) expect(JSON.stringify([r.url, r.headers])).toContain(SECRET);
		expect(seen[2].headers['x-goog-api-key']).toBe(SECRET);
		expect(seen[3].headers['api-key']).toBe(SECRET);
		// …but nothing stored contains them
		const stored = rawDbStrings();
		expect(listRequests().requests.every((r) => r.payloadCount === 1)).toBe(true);
		expect(stored).toContain('chat/completions');
		expect(stored).not.toContain('SECRET');
		const keyUrl = listPayloads(
			listRequests().requests.find(
				(r) => r.payloadCount && listPayloads(r.id)[0].url.includes('key=')
			)!.id
		)[0];
		expect(keyUrl.url).toContain('key=REDACTED');
		const bundle = requestBundle(listRequests().requests[0].id)!;
		expect(JSON.stringify(bundle)).not.toContain('SECRET');
		expect(bundle.app.version).toMatch(/\d+\.\d+/);
	});
});

describe('attempt attribution', () => {
	it('records the invalid first answer with its parse error, then the repair attempt', async () => {
		let n = 0;
		handler = (_q, _b, res) =>
			sendJson(res, 200, completion(n++ === 0 ? 'Sure! {"answer": oops' : '{"answer":"ok"}'));
		repo.updateSettings({ diagnostics: { capturePayloads: 'failures' } });
		const j = judge('openai-compatible', null, `${base}/v1`);
		const out = await withRequestLog(openaiClient(j), judgeContext(j, 'grade')).structured(ask);
		expect(out).toEqual({ answer: 'ok' });
		await flushPayloadWrites();
		const [req] = listRequests().requests;
		expect(req.status).toBe('ok');
		expect(req.payloadCount).toBe(2);
		const p = listPayloads(req.id);
		expect(p.map((x) => [x.attempt, x.reason])).toEqual([
			[1, 'initial'],
			[2, 'repair']
		]);
		expect(p[0].error).toMatch(/^Invalid JSON/);
		expect(p[0].error).toContain('Sure! {"answer": oops'); // raw model text excerpt
		expect(p[0].responseBody).toContain('oops');
		expect(p[1].error).toBeNull();
		const sent = JSON.parse(p[1].requestBody!) as { messages: { content: string }[] };
		expect(sent.messages.at(-1)!.content).toContain('did not match');
	});

	it('puts the raw model text in the request log error when the repair fails too', async () => {
		handler = (_q, _b, res) => sendJson(res, 200, completion('{"answer": 42}'));
		const j = judge('openai-compatible', null, `${base}/v1`);
		await expect(
			withRequestLog(openaiClient(j), judgeContext(j, 'grade')).structured(ask)
		).rejects.toThrow(/after repair/);
		await flushPayloadWrites();
		const [req] = listRequests().requests;
		expect(req.error).toContain('Model output (first 2 KB):\n{"answer": 42}');
		const p = listPayloads(req.id);
		expect(p.map((x) => x.reason)).toEqual(['initial', 'repair']);
		expect(p.every((x) => /answer/.test(x.error ?? ''))).toBe(true);
	});

	it('tags json-mode fallbacks and retries', async () => {
		let n = 0;
		handler = (_q, body, res) => {
			n++;
			if (
				(JSON.parse(body) as { response_format?: { type?: string } }).response_format?.type ===
				'json_schema'
			)
				return sendJson(res, 400, { error: { message: 'json_schema unsupported' } });
			if (n === 2)
				return sendJson(res, 429, { error: { message: 'slow down' } }, { 'retry-after-ms': '5' });
			return sendJson(res, 200, completion('{"answer":"x"}'));
		};
		const j = judge('openai-compatible', null, `${base}/v1`);
		await withRequestLog(openaiClient(j), judgeContext(j, 'grade')).structured(ask);
		await flushPayloadWrites();
		const [req] = listRequests().requests;
		expect(req.retries).toBe(1);
		const p = listPayloads(req.id);
		expect(p.map((x) => `${x.reason}:${x.responseStatus}`)).toEqual([
			'initial:400',
			'fallback:429',
			'retry:200'
		]);
		expect(p[1].error).toMatch(/slow down|429/);
		expect(p[1].responseHeaders['retry-after-ms']).toBe('5');
	});
});

describe('streaming', () => {
	it('tees SSE: the caller gets every chunk and the payload holds the full stream', async () => {
		const words = ['Hel', 'lo ', 'wor', 'ld'];
		handler = async (_q, _b, res) => {
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			for (const w of words) {
				res.write(
					`data: ${JSON.stringify({ id: 's', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { content: w }, finish_reason: null }] })}\n\n`
				);
				await new Promise((r) => setTimeout(r, 5));
			}
			res.end('data: [DONE]\n\n');
		};
		const j = judge('openai-compatible', null, `${base}/v1`);
		const deltas: string[] = [];
		const r = await withRequestLog(openaiClient(j), judgeContext(j, 'chat')).chat({
			system: 's',
			messages: [{ role: 'user', content: 'hi' }],
			tools: [],
			onDelta: (t) => deltas.push(t)
		});
		expect(deltas).toEqual(words);
		expect(r.text).toBe('Hello world');
		await flushPayloadWrites();
		const [p] = listPayloads(listRequests().requests[0].id);
		for (const w of words) expect(p.responseBody).toContain(`"content":"${w}"`);
		expect(p.responseBody!.trim().endsWith('data: [DONE]')).toBe(true);
		expect(p.responseBytes).toBe(Buffer.byteLength(p.responseBody!));
		expect(p.responseHeaders['content-type']).toBe('text/event-stream');
	});
});

describe('keep rules, truncation, pruning', () => {
	const ex = (over: Partial<CapturedExchange> = {}) =>
		({ reason: 'initial', error: null, responseStatus: 200, ...over }) as CapturedExchange;

	it('failures mode keeps only troubled requests', () => {
		const ok = { status: 'ok' as const, retries: 0 };
		expect(shouldKeep('failures', ok, [ex()])).toBe(false);
		expect(shouldKeep('all', ok, [ex()])).toBe(true);
		expect(shouldKeep('off', { status: 'error', retries: 3 }, [ex()])).toBe(false);
		expect(shouldKeep('all', ok, [])).toBe(false);
		expect(shouldKeep('failures', { status: 'error', retries: 0 }, [ex()])).toBe(true);
		expect(shouldKeep('failures', { status: 'cancelled', retries: 0 }, [ex()])).toBe(true);
		expect(shouldKeep('failures', { status: 'ok', retries: 1 }, [ex()])).toBe(true);
		expect(shouldKeep('failures', ok, [ex(), ex({ reason: 'repair' })])).toBe(true);
		expect(shouldKeep('failures', ok, [ex(), ex({ reason: 'fallback' })])).toBe(true);
		expect(shouldKeep('failures', ok, [ex({ error: 'Invalid JSON' })])).toBe(true);
		expect(shouldKeep('failures', ok, [ex({ responseStatus: 400 })])).toBe(true);
	});

	it('failures mode drops a clean request; off captures nothing', async () => {
		handler = (_q, _b, res) => sendJson(res, 200, completion('{"answer":"x"}'));
		const j = judge('openai-compatible', null, `${base}/v1`);
		repo.updateSettings({ diagnostics: { capturePayloads: 'failures' } });
		await withRequestLog(openaiClient(j), judgeContext(j, 'grade')).structured(ask);
		repo.updateSettings({ diagnostics: { capturePayloads: 'off' } });
		await withRequestLog(openaiClient(j), judgeContext(j, 'grade')).structured(ask);
		await flushPayloadWrites();
		expect(listRequests().requests.map((r) => r.payloadCount)).toEqual([0, 0]);
		expect(payloadStats().count).toBe(0);
	});

	it('cuts bodies over 8 MB and records the original size', async () => {
		const big = 'x'.repeat(MAX_BODY_BYTES + 1000);
		handler = (_q, _b, res) => {
			res.writeHead(200, { 'content-type': 'text/plain' });
			res.end(big);
		};
		const scope = newCaptureScope();
		const f = captureFetch();
		const text = await runWithCapture(scope, () =>
			f(`${base}/big`, { method: 'POST', body: big }).then((r) => r.text())
		);
		expect(text.length).toBe(big.length); // caller unaffected
		await settleScope(scope);
		const id = (
			await trackRequest(judgeContext(judge('openai', null, base), 'grade'), () =>
				Promise.resolve('x')
			)
		).length; // just to have a row; store under a real request id below
		expect(id).toBe(1);
		const [req] = listRequests().requests;
		storePayloads(req.id, scope.exchanges);
		const [p] = listPayloads(req.id);
		expect(p.truncated).toBe(true);
		expect(p.requestBytes).toBe(big.length);
		expect(p.responseBytes).toBe(big.length);
		expect(p.requestBody!.length).toBe(MAX_BODY_BYTES);
		expect(p.responseBody!.length).toBe(MAX_BODY_BYTES);
	});

	it('prunes the oldest requests over the size cap; purge and log clear remove payloads', async () => {
		const ctx = judgeContext(judge('openai', null, base), 'grade');
		const noise = (n: number) =>
			Array.from({ length: n }, () => Math.random().toString(36).slice(2)).join('');
		const ids: string[] = [];
		for (let i = 0; i < 4; i++) {
			await trackRequest(ctx, () => Promise.resolve(null));
			const id = listRequests({ limit: 1 }).requests[0].id;
			ids.push(id);
			const e: CapturedExchange = {
				...newExchange(),
				requestBody: noise(3000), // ~30 KB, incompressible-ish
				startedAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString()
			};
			storePayloads(id, [e]);
		}
		const total = payloadStats().compressedBytes;
		expect(payloadStats()).toMatchObject({ count: 4, requests: 4 });
		const pruned = prunePayloads(Math.floor(total * 0.6));
		expect(pruned).toBe(2);
		expect(ids.map((id) => getRequest(id)!.payloadCount)).toEqual([0, 0, 1, 1]);
		const withP = parseActivityQuery(new URL('http://x/?hasPayloads=1'));
		expect(withP.hasPayloads).toBe(true);
		expect(
			listRequests(withP)
				.requests.map((r) => r.id)
				.sort()
		).toEqual(ids.slice(2).sort());
		expect(summarizeRequests(withP).totals.requests).toBe(2);
		expect(listRequests({ hasPayloads: false }).requests).toHaveLength(2);
		expect(() => parseActivityQuery(new URL('http://x/?hasPayloads=yes'))).toThrow();
		expect(payloadStats().requests).toBe(2);
		expect(purgePayloads()).toBe(2);
		expect(payloadStats()).toEqual({ count: 0, compressedBytes: 0, requests: 0 });
		storePayloads(ids[3], [newExchange()]);
		clearRequests();
		expect(payloadStats().count).toBe(0);
	});
});

describe('settings', () => {
	it('defaults diagnostics and validates patches', () => {
		db().prepare("DELETE FROM settings WHERE key = 'app'").run();
		expect(repo.getSettings().diagnostics).toEqual({
			capturePayloads: 'failures',
			maxPayloadMB: 500
		});
		expect(repo.updateSettings({ diagnostics: { maxPayloadMB: 50 } }).diagnostics).toEqual({
			capturePayloads: 'failures',
			maxPayloadMB: 50
		});
		expect(() => repo.updateSettings({ diagnostics: { maxPayloadMB: 5 } })).toThrow(/between 10/);
		expect(() => repo.updateSettings({ diagnostics: { maxPayloadMB: 20000 } })).toThrow();
		expect(repo.getSettings().diagnostics.maxPayloadMB).toBe(50);
	});
});

function newExchange(): CapturedExchange {
	return {
		attempt: 1,
		reason: 'initial',
		method: 'POST',
		url: 'http://x/v1',
		requestHeaders: {},
		requestBody: '{}',
		requestBytes: 2,
		responseStatus: 200,
		responseHeaders: {},
		responseChunks: [],
		responseKeptBytes: 0,
		responseBytes: 0,
		responseRead: true,
		error: null,
		startedAt: new Date().toISOString(),
		durationMs: 1,
		truncated: false,
		secrets: [],
		done: Promise.resolve()
	};
}
