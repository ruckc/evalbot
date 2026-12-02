import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ActivityEvent, JudgeConfig } from '#lib/types';
import { DEFAULT_PERSONA } from '#lib/personas';
import { closeDb, db } from './db';
import * as repo from './repo';
import { subscribeGlobal } from './events';
import type { LlmClient } from './llm/types';
import { addUsage } from './llm/types';
import {
	clearRequests,
	failInterruptedRequests,
	judgeContext,
	listRequests,
	parseActivityQuery,
	pruneRequests,
	startRequest,
	summarizeRequests,
	trackProviderTest,
	withRequestLog
} from './requestLog';

let dir: string;
beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), 'evalbot-reqlog-'));
	process.env.EVALBOT_DATA_DIR = dir;
	closeDb();
});
afterAll(() => {
	closeDb();
	rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
	clearRequests();
});

function judgeOf(providerId: string, id = 'j1'): JudgeConfig {
	return {
		id,
		label: 'Judge One',
		providerId,
		model: 'm-1',
		enabled: true,
		temperature: 0,
		persona: DEFAULT_PERSONA,
		configHash: '',
		createdAt: '',
		provider: 'openai-compatible',
		baseUrl: 'http://x',
		apiKey: null
	};
}

const fake = (fail?: Error): LlmClient => ({
	structured(req) {
		addUsage(req.meta, { inputTokens: 100, outputTokens: 20, cachedInputTokens: 40 });
		if (req.meta) {
			req.meta.retries = 1;
			req.meta.retryWaitMs = 2000;
			req.meta.httpStatus = fail ? 429 : 200;
		}
		if (fail) return Promise.reject(fail);
		return Promise.resolve(req.schema.parse({}));
	},
	chat(req) {
		addUsage(req.meta, { inputTokens: 10, outputTokens: 5 });
		return Promise.resolve({ text: 'hi', toolCalls: [] });
	}
});

describe('request log', () => {
	it('logs a structured call with usage, retries and resolved names; publishes events', async () => {
		const p = repo.createProvider({
			label: 'Local',
			kind: 'openai-compatible',
			baseUrl: 'http://x'
		});
		const rubric = repo.createRubric({ name: 'Rubric A' });
		const events: ActivityEvent[] = [];
		const off = subscribeGlobal((e) => events.push(e));
		const { z } = await import('zod');
		const client = withRequestLog(
			fake(),
			judgeContext(judgeOf(p.id), 'grade', { rubricId: rubric.id, documentId: 'gone' })
		);
		await client.structured({ system: '', messages: [], schema: z.object({}), schemaName: 's' });
		off();
		const { requests, nextCursor } = listRequests();
		expect(nextCursor).toBeNull();
		expect(requests).toHaveLength(1);
		expect(requests[0]).toMatchObject({
			purpose: 'grade',
			status: 'ok',
			providerId: p.id,
			providerLabel: 'Local',
			providerKind: 'openai-compatible',
			model: 'm-1',
			judgeId: 'j1',
			judgeLabel: 'Judge One',
			rubricName: 'Rubric A',
			documentName: null,
			retries: 1,
			retryWaitMs: 2000,
			httpStatus: 200,
			usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 40, reasoningTokens: null }
		});
		expect(requests[0].durationMs).toBeGreaterThanOrEqual(0);
		expect(events.flatMap((e) => (e.type === 'request' ? [e.request.status] : []))).toEqual([
			'running',
			'ok'
		]);
	});

	it('records errors, cancellations, the assistant as no judge, and provider tests', async () => {
		const { z } = await import('zod');
		const p = repo.createProvider({ label: 'P2', kind: 'openai-compatible', baseUrl: 'http://y' });
		const failing = withRequestLog(
			fake(Object.assign(new Error('Too many'), { status: 429 })),
			judgeContext({ ...judgeOf(p.id), id: 'assistant' }, 'compile', { rubricId: 'r' })
		);
		await expect(
			failing.structured({ system: '', messages: [], schema: z.object({}), schemaName: 's' })
		).rejects.toThrow('Too many');
		const ac = new AbortController();
		ac.abort();
		const abortErr = Object.assign(new Error('Aborted'), { name: 'AbortError' });
		const cancelled = withRequestLog(fake(abortErr), judgeContext(judgeOf(p.id), 'grade'));
		await expect(
			cancelled.structured({
				system: '',
				messages: [],
				schema: z.object({}),
				schemaName: 's',
				signal: ac.signal
			})
		).rejects.toThrow();
		await trackProviderTest(
			{ providerId: p.id, providerLabel: 'P2', providerKind: 'openai-compatible' },
			() => Promise.resolve({ ok: false, error: 'unreachable' })
		);
		// (rows started in the same millisecond have no defined order)
		const rows = listRequests().requests;
		const by = (p: string) => rows.find((r) => r.purpose === p)!;
		expect(rows.map((r) => `${r.purpose}:${r.status}`).sort()).toEqual([
			'compile:error',
			'grade:cancelled',
			'provider-test:error'
		]);
		const compile = by('compile');
		expect(compile).toMatchObject({ judgeId: null, judgeLabel: null, httpStatus: 429 });
		expect(compile.error).toBe('Too many');
		expect(by('provider-test')).toMatchObject({
			error: 'unreachable',
			usage: { inputTokens: null }
		});

		const s = summarizeRequests();
		expect(s.totals).toMatchObject({ requests: 3, errors: 2, cancelled: 1, inputTokens: 200 });
		expect(s.byPurpose.map((b) => b.purpose)).toEqual(['compile', 'grade', 'provider-test']);
		expect(s.byJudge).toEqual([expect.objectContaining({ judgeId: 'j1', requests: 1 })]);
		expect(s.byProvider).toHaveLength(2); // (p, m-1) and (p, '') for the provider test
		expect(s.byDay).toHaveLength(1);
		expect(s.byDay[0].day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
		expect(summarizeRequests({ purpose: 'grade' }).totals.requests).toBe(1);
	});

	it('paginates newest first with a cursor and filters', async () => {
		const ctx = judgeContext(judgeOf('none'), 'chat', { rubricId: 'r1' });
		const client = withRequestLog(fake(), ctx);
		for (let i = 0; i < 5; i++) await client.chat({ system: '', messages: [], tools: [] });
		const p1 = listRequests({ limit: 2 });
		expect(p1.requests).toHaveLength(2);
		expect(p1.nextCursor).toBeTruthy();
		const p2 = listRequests({ limit: 2, before: p1.nextCursor! });
		const p3 = listRequests({ limit: 2, before: p2.nextCursor! });
		expect(p3.nextCursor).toBeNull();
		const ids = [...p1.requests, ...p2.requests, ...p3.requests].map((r) => r.id);
		expect(new Set(ids).size).toBe(5);
		expect(listRequests({ rubricId: 'r2' }).requests).toHaveLength(0);
		expect(listRequests({ purpose: 'chat', status: 'ok' }).requests).toHaveLength(5);
		expect(summarizeRequests({ rubricId: 'r1' }).totals).toMatchObject({
			requests: 5,
			inputTokens: 50,
			outputTokens: 25,
			cachedInputTokens: 0
		});
	});

	it('marks interrupted rows and prunes to the newest N', () => {
		const ctx = judgeContext(judgeOf('none'), 'grade');
		for (let i = 0; i < 4; i++) startRequest(ctx);
		expect(failInterruptedRequests()).toBe(4);
		expect(listRequests({ status: 'error' }).requests[0].error).toBe('Interrupted');
		expect(pruneRequests(2)).toBe(2);
		expect(
			Number((db().prepare('SELECT COUNT(*) AS n FROM llm_requests').get() as { n: number }).n)
		).toBe(2);
	});

	it('validates query params', () => {
		const u = new URL(
			'http://x/api/activity?limit=10&purpose=grade&since=2026-01-01&status=&tzOffset=-300'
		);
		expect(parseActivityQuery(u)).toEqual({
			limit: 10,
			purpose: 'grade',
			since: '2026-01-01T00:00:00.000Z',
			tzOffset: -300
		});
		expect(() => parseActivityQuery(new URL('http://x/?purpose=nope'))).toThrow();
		expect(() => parseActivityQuery(new URL('http://x/?limit=0'))).toThrow();
		expect(() => parseActivityQuery(new URL('http://x/?since=yesterday'))).toThrow();
	});
});
