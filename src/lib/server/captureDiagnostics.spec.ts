import { createServer, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
	type MockInstance
} from 'vitest';
import { z } from 'zod';
import type { JudgeConfig } from '#lib/types';
import { DEFAULT_PERSONA } from '#lib/personas';
import { closeDb, db } from './db';
import * as repo from './repo';
import {
	clearRequests,
	flushPayloadWrites,
	getRequest,
	judgeContext,
	trackRequest,
	withRequestLog
} from './requestLog';
import {
	CAPTURE_LOG_SIZE,
	captureDecisionFor,
	clearCaptureDecisions,
	listCaptureDecisions,
	recordCaptureDecision
} from './captureDiagnostics';
import { captureStorage, newCaptureScope, runWithCapture } from './llm/capture';
import { openaiClient } from './llm/openai';
import { runCaptureSelfTest } from './captureSelfTest';

// ---------------------------------------------------------------- fake OpenAI-compatible server

let server: Server;
let base: string;
let chatStatus = 200;

function sendJson(res: ServerResponse, status: number, body: unknown) {
	res.writeHead(status, { 'content-type': 'application/json' });
	res.end(JSON.stringify(body));
}

const completion = (content: string) => ({
	id: 'c1',
	object: 'chat.completion',
	created: 1,
	model: 'm',
	choices: [
		{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content, refusal: null } }
	],
	usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }
});

let dir: string;
beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), 'evalbot-capdiag-'));
	process.env.EVALBOT_DATA_DIR = dir;
	closeDb();
	server = createServer((req, res) => {
		req.resume();
		req.on('end', () => {
			const url = req.url ?? '';
			if (url.endsWith('/chat/completions')) {
				if (chatStatus !== 200) return sendJson(res, chatStatus, { error: { message: 'bad' } });
				return sendJson(res, 200, completion('{"ok":true,"answer":"x"}'));
			}
			if (url.endsWith('/models'))
				return sendJson(res, 200, {
					object: 'list',
					data: [{ id: 'm', object: 'model', created: 1, owned_by: 'x' }]
				});
			sendJson(res, 404, {});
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

let warn: MockInstance<typeof console.warn>;
beforeEach(() => {
	clearRequests();
	clearCaptureDecisions();
	chatStatus = 200;
	warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
	warn.mockRestore();
});

function judge(): JudgeConfig {
	return {
		id: 'j-capdiag',
		label: 'J',
		providerId: 'none',
		model: 'm',
		enabled: true,
		temperature: 0,
		persona: DEFAULT_PERSONA,
		configHash: '',
		createdAt: '',
		provider: 'openai-compatible',
		baseUrl: `${base}/v1`,
		apiKey: 'sk-capdiag-secret-123456'
	};
}

const ask = {
	system: 'sys',
	messages: [{ role: 'user' as const, content: 'hi' }],
	schema: z.object({ answer: z.string() }),
	schemaName: 'A'
};

const setMode = (capturePayloads: 'off' | 'failures' | 'all') =>
	repo.updateSettings({ diagnostics: { capturePayloads } });

async function callOnce(): Promise<string> {
	const j = judge();
	await withRequestLog(openaiClient(j), judgeContext(j, 'grade')).structured(ask);
	await flushPayloadWrites();
	return listCaptureDecisions()[0].requestId;
}

describe('capture decision log', () => {
	it('records dropped-off when capture is off at the start (no warning)', async () => {
		setMode('off');
		const id = await callOnce();
		const d = captureDecisionFor(id)!;
		expect(d).toMatchObject({
			decision: 'dropped-off',
			reason: 'capture was off when the request started',
			modeAtStart: 'off',
			modeAtFinish: 'off',
			purpose: 'grade',
			providerKind: 'openai-compatible',
			model: 'm',
			stored: 0,
			exchangesObserved: 0
		});
		expect(getRequest(id)!.payloadCount).toBe(0);
		expect(warn).not.toHaveBeenCalled();
	});

	it('records dropped-rule for a clean request in failures mode', async () => {
		setMode('failures');
		const id = await callOnce();
		const d = captureDecisionFor(id)!;
		expect(d.decision).toBe('dropped-rule');
		expect(d.reason).toMatch(/^failures-only: request succeeded/);
		expect(d.exchangesObserved).toBe(1);
		expect(d.exchangesWithResponse).toBe(1);
		expect(d.exchanges?.[0]).toMatchObject({ host: new URL(base).host, status: 200 });
		expect(warn).not.toHaveBeenCalled();
	});

	it('records stored with the count, and never stores bodies or keys in the decision', async () => {
		setMode('all');
		const id = await callOnce();
		const d = captureDecisionFor(id)!;
		expect(d).toMatchObject({ decision: 'stored', stored: 1, error: null, modeAtFinish: 'all' });
		expect(d.reason).toMatch(/stored 1 exchange/);
		expect(getRequest(id)!.payloadCount).toBe(1);
		const text = JSON.stringify(d);
		expect(text).not.toContain('sk-capdiag');
		expect(text).not.toContain('/v1/chat');
		expect(text).not.toContain('answer');
	});

	it('explains why failures mode kept a request', async () => {
		setMode('failures');
		chatStatus = 400;
		const j = judge();
		await expect(
			withRequestLog(openaiClient(j), judgeContext(j, 'grade')).structured(ask)
		).rejects.toThrow();
		await flushPayloadWrites();
		const d = listCaptureDecisions()[0];
		expect(d.decision).toBe('stored');
		expect(d.reason).toMatch(/failures-only: request ended with status error/);
	});

	it('records no-exchanges and warns when the call never went through the capture fetch', async () => {
		setMode('all');
		const j = judge();
		await trackRequest(judgeContext(j, 'compile'), () => Promise.resolve('no http'));
		await flushPayloadWrites();
		const d = listCaptureDecisions()[0];
		expect(d.decision).toBe('no-exchanges');
		expect(d.reason).toMatch(/no HTTP exchanges were observed/);
		expect(warn).toHaveBeenCalledTimes(1);
		const line = String(warn.mock.calls[0][0]);
		expect(line).toContain('[capture] no-exchanges');
		expect(line).toContain('purpose=compile');
		expect(line).toContain('provider=openai-compatible');
		expect(line).toContain(d.requestId);
	});

	it('records error (and warns) when storing fails', async () => {
		setMode('all');
		const j = judge();
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			await trackRequest(judgeContext(j, 'grade'), async (meta) => {
				await openaiClient(j).structured({ ...ask, meta });
				// The HTTP exchange is captured; the payload table vanishes before the background store.
				db().exec('ALTER TABLE llm_payloads RENAME TO llm_payloads_gone');
				return null;
			});
			await flushPayloadWrites();
		} finally {
			db().exec('ALTER TABLE llm_payloads_gone RENAME TO llm_payloads');
			errSpy.mockRestore();
		}
		const d = listCaptureDecisions()[0];
		expect(d.decision).toBe('error');
		expect(d.reason).toMatch(/^storing failed: /);
		expect(d.error).toMatch(/llm_payloads/);
		expect(warn.mock.calls.some((c) => String(c[0]).startsWith('[capture] error'))).toBe(true);
	});

	it('keeps only the newest entries', () => {
		const base = listCaptureDecisions()[0];
		for (let i = 0; i < CAPTURE_LOG_SIZE + 5; i++)
			recordCaptureDecision({
				...(base ?? {
					purpose: 'grade',
					providerKind: 'openai',
					providerLabel: 'x',
					model: 'm',
					modeAtStart: 'all',
					modeAtFinish: 'all',
					exchangesObserved: 0,
					exchangesWithResponse: 0,
					decision: 'stored',
					reason: '',
					stored: 0,
					error: null,
					settleMs: 0
				}),
				requestId: `r${i}`,
				at: new Date().toISOString()
			});
		const all = listCaptureDecisions();
		expect(all).toHaveLength(CAPTURE_LOG_SIZE);
		expect(all[0].requestId).toBe(`r${CAPTURE_LOG_SIZE + 4}`);
		expect(captureDecisionFor('r0')).toBeNull();
	});
});

describe('capture self-test', () => {
	it('forces capture on for its own request even when the saved mode is off', async () => {
		setMode('off');
		const p = repo.createProvider({
			label: 'Local',
			kind: 'openai-compatible',
			baseUrl: `${base}/v1`,
			exposedModels: ['m']
		});
		const r = (await runCaptureSelfTest(p.id))!;
		expect(r.ok).toBe(true);
		expect(r.requestId).toBeTruthy();
		expect(r.steps.map((s) => s.name)).toEqual([
			'saved capture mode',
			'client created',
			'HTTP exchange observed by capture fetch',
			'response body captured',
			'payloads stored',
			'model call result'
		]);
		expect(r.steps.every((s) => s.ok)).toBe(true);
		expect(r.steps[2].detail).toContain(new URL(base).host);
		expect(getRequest(r.requestId!)).toMatchObject({ purpose: 'provider-test', payloadCount: 1 });
		expect(captureDecisionFor(r.requestId!)).toMatchObject({
			decision: 'stored',
			forced: true,
			modeAtStart: 'off'
		});
		expect(repo.getSettings().diagnostics.capturePayloads).toBe('off');
		// The next ordinary request is not captured.
		const id = await callOnce();
		expect(captureDecisionFor(id)!.decision).toBe('dropped-off');
	});

	it('falls back to the model listing when no model is exposed; unknown provider → null', async () => {
		setMode('off');
		const p = repo.createProvider({
			label: 'Bare',
			kind: 'openai-compatible',
			baseUrl: `${base}/v1`
		});
		const r = (await runCaptureSelfTest(p.id))!;
		expect(r.ok).toBe(true);
		expect(r.steps.find((s) => s.name === 'model call result')!.detail).toMatch(/1 models listed/);
		expect(await runCaptureSelfTest('nope')).toBeNull();
	});
});

describe('AsyncLocalStorage singleton', () => {
	it('is shared through globalThis, so a second module instance sees the same scope', async () => {
		const g = globalThis as unknown as Record<symbol, unknown>;
		expect(g[Symbol.for('evalbot.capture.als')]).toBe(captureStorage());
		vi.resetModules();
		const other = await import('./llm/capture');
		expect(other.captureStorage()).toBe(captureStorage());
		const scope = newCaptureScope();
		await runWithCapture(scope, () =>
			other
				.captureFetch()(`${base}/v1/models`)
				.then((r) => r.text())
		);
		expect(scope.exchanges).toHaveLength(1);
	});
});
