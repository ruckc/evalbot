import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ActivityEvent, Criterion, EvalDocument, JudgeConfig, Rubric } from '#lib/types';
import type { LlmClient } from '#lib/server/llm';

// Every LLM call hangs until its signal aborts (then rejects like the SDKs do).
const calls: { purpose: string; signal?: AbortSignal }[] = [];
const hangingClient: LlmClient = {
	structured: (req) =>
		new Promise((_resolve, reject) => {
			calls.push({ purpose: req.schemaName, signal: req.signal });
			const abort = () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
			if (req.signal?.aborted) return abort();
			req.signal?.addEventListener('abort', abort, { once: true });
		}),
	chat: () => Promise.reject(new Error('not used'))
};
vi.mock('#lib/server/llm', async (orig) => ({
	...(await orig<typeof import('#lib/server/llm')>()),
	clientFor: () => hangingClient
}));

const { closeDb } = await import('#lib/server/db');
const repo = await import('#lib/server/repo');
const { subscribeGlobal } = await import('#lib/server/events');
const { listRequests, clearRequests } = await import('#lib/server/requestLog');
const { enqueueGrading, gradingQueue } = await import('./grading');
const { startCompileJobs, compileJobs } = await import('./compileJobs');
const { cancelQueueItems, gradeItemKey, listQueueItems, queueItemCounts } =
	await import('./pending');
const { QUEUE_EVENT_DELAY_MS } = await import('./queueEvents');

let dir: string;
let rubric: Rubric;
let crits: Criterion[];
let docs: EvalDocument[];
let j1: JudgeConfig;
let j2: JudgeConfig;
let providerId: string;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeDoc(name: string): EvalDocument {
	const d = repo.createDocument({
		rubricId: rubric.id,
		filename: name,
		sizeBytes: 1,
		sha256: name
	});
	const f = repo.addDocumentFile({
		documentId: d.id,
		filename: name,
		order: 0,
		sizeBytes: 1,
		sha256: name
	});
	repo.setFilePages(d.id, f.id, [{ page: 1, text: `Text of ${name}` }]);
	repo.updateDocument(d.id, { status: 'ready', pageCount: 1 });
	return repo.getDocument(d.id)!;
}

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), 'evalbot-pending-'));
	process.env.EVALBOT_DATA_DIR = dir;
	closeDb();
	const p = repo.createProvider({
		label: 'Local box',
		kind: 'openai-compatible',
		baseUrl: 'http://127.0.0.1:9',
		exposedModels: ['m1'],
		maxConcurrency: 1
	});
	providerId = p.id;
	j1 = repo.createJudge({ label: 'Judge A', providerId: p.id, model: 'm1' });
	j2 = repo.createJudge({ label: 'Judge B', providerId: p.id, model: 'm1' });
	repo.updateSettings({
		globalConcurrency: 4,
		assistant: { providerId: p.id, model: 'm1' },
		diagnostics: { capturePayloads: 'off' }
	});
	rubric = repo.createRubric({ name: 'Rubric One' });
	const res = repo.applyEdits(
		rubric.id,
		[
			{ op: 'add_criterion', criterion: { title: 'Clarity' } },
			{ op: 'add_criterion', criterion: { title: 'Feasibility' } }
		],
		{ summary: 'setup', source: 'editor' }
	);
	crits = res.criteria;
	docs = [makeDoc('alpha.pdf'), makeDoc('beta.pdf')];
});

afterEach(async () => {
	cancelQueueItems({ all: true });
	await gradingQueue().idle();
	await vi.waitFor(() => expect(compileJobs().list()).toHaveLength(0));
	repo.updateProvider(providerId, { maxConcurrency: 1 });
	repo.updateSettings({ globalConcurrency: 4 });
	await sleep(QUEUE_EVENT_DELAY_MS + 20); // let pending queue-changed events fire before the next test
	clearRequests();
	calls.length = 0;
});

afterAll(() => {
	closeDb();
	rmSync(dir, { recursive: true, force: true });
});

const runningRequestId = async () => {
	await vi.waitFor(() => expect(listRequests({ status: 'running' }).requests).toHaveLength(1));
	return listRequests({ status: 'running' }).requests[0].id;
};

describe('pending work', () => {
	it('lists queued items in order with positions and slot reasons, then the running one', async () => {
		expect(enqueueGrading(rubric.id)).toEqual({ queued: 8, tooLarge: [] });
		const reqId = await runningRequestId();
		const items = listQueueItems();
		expect(items).toHaveLength(8);
		const queued = items.filter((i) => i.status === 'queued');
		expect(queued.map((i) => i.position)).toEqual([1, 2, 3, 4, 5, 6, 7]);
		const running = items.at(-1)!;
		// The running cell's judge waits on that submission (chain); everything else on the slot.
		const sameChain = (i: (typeof items)[number]) =>
			i.documentId === running.documentId && i.judgeId === running.judgeId;
		expect(new Set(queued.filter(sameChain).map((i) => i.waitingReason))).toEqual(
			new Set([
				'waiting for this judge’s previous criterion on this submission (run one after another)'
			])
		);
		expect(new Set(queued.filter((i) => !sameChain(i)).map((i) => i.waitingReason))).toEqual(
			new Set(['waiting for a slot on Local box (1 of 1 in use)'])
		);
		expect(running).toMatchObject({
			kind: 'grade',
			status: 'running',
			position: null,
			rubricName: 'Rubric One',
			documentName: 'alpha.pdf',
			criterionTitle: 'Clarity',
			judgeLabel: 'Judge A',
			providerLabel: 'Local box',
			model: 'm1',
			waitingReason: null,
			requestId: reqId
		});
		expect(running.key).toBe(
			gradeItemKey({ documentId: docs[0].id, criterionId: crits[0].id, judgeId: j1.id })
		);
		expect(queueItemCounts()).toEqual({ queued: 7, running: 1, paused: false });
	});

	it('reports the global limit when it is the blocker', async () => {
		repo.updateProvider(providerId, { maxConcurrency: 4 });
		repo.updateSettings({ globalConcurrency: 2 });
		enqueueGrading(rubric.id, { documentIds: [docs[0].id] });
		await vi.waitFor(() => expect(listRequests({ status: 'running' }).requests).toHaveLength(2));
		const queued = listQueueItems().filter((i) => i.status === 'queued');
		expect(queued).toHaveLength(2);
		expect(queued[0].waitingReason).toBe('waiting for the global limit (2 of 2 in use)');
	});

	it('cancels by key, by document, by rubric and all; cancelled cells end "Cancelled"', async () => {
		enqueueGrading(rubric.id);
		await runningRequestId();
		const last = listQueueItems().find((i) => i.position === 7)!;
		expect(cancelQueueItems({ keys: [last.key] })).toBe(1);
		const g = repo.getGrade(last.documentId!, last.criterionId, last.judgeId!)!;
		expect(g).toMatchObject({ status: 'error', error: 'Cancelled' });
		expect(listQueueItems()).toHaveLength(7);

		// beta.pdf: 4 queued cells, minus the one cancelled above
		expect(cancelQueueItems({ documentId: docs[1].id })).toBe(3);
		expect(listQueueItems().every((i) => i.documentId === docs[0].id)).toBe(true);
		expect(cancelQueueItems({ judgeId: j2.id, rubricId: 'nope' })).toBe(0);
		expect(cancelQueueItems({})).toBe(0); // no selector → nothing
		expect(cancelQueueItems({ rubricId: rubric.id })).toBe(4); // 3 queued + 1 running
		await gradingQueue().idle();
		expect(listQueueItems()).toEqual([]);

		enqueueGrading(rubric.id);
		expect(cancelQueueItems({ all: true })).toBe(8);
	});

	it('aborting a running cell cancels its request and restores the previous done grade', async () => {
		const cell = {
			rubricId: rubric.id,
			documentId: docs[0].id,
			criterionId: crits[0].id,
			judgeId: j1.id
		};
		const t = new Date().toISOString();
		repo.upsertGrade({
			id: 'prev',
			...cell,
			criterionHash: 'old',
			judgeHash: j1.configHash,
			documentHash: docs[0].contentHash,
			rubricVersion: 1,
			status: 'done',
			measureResults: [],
			score: 3,
			normalized: 0.75,
			confidence: 0.9,
			summary: 'earlier',
			error: null,
			durationMs: 5,
			createdAt: t,
			updatedAt: t
		});
		enqueueGrading(rubric.id, {
			documentIds: [docs[0].id],
			criterionIds: [crits[0].id],
			judgeIds: [j1.id]
		});
		const reqId = await runningRequestId();
		expect(repo.getGrade(docs[0].id, crits[0].id, j1.id)?.status).toBe('running');
		expect(cancelQueueItems({ keys: [gradeItemKey(cell)] })).toBe(1);
		await gradingQueue().idle();
		expect(calls[0].signal?.aborted).toBe(true);
		expect(listRequests({}).requests.find((r) => r.id === reqId)).toMatchObject({
			status: 'cancelled',
			error: 'Cancelled'
		});
		expect(repo.getGrade(docs[0].id, crits[0].id, j1.id)).toMatchObject({
			status: 'done',
			score: 3,
			summary: 'earlier'
		});
	});

	it('shows background compiles and cancels them without touching compileStatus', async () => {
		const [c1, c2] = crits;
		expect(startCompileJobs(rubric.id, [c1.id, c2.id], 1).accepted).toEqual([c1.id, c2.id]);
		expect(startCompileJobs(rubric.id, [c1.id], 1).accepted).toEqual([]); // deduped
		const reqId = await runningRequestId();
		const items = listQueueItems();
		expect(items.map((i) => [i.key, i.status, i.position])).toEqual([
			[`compile:${c2.id}`, 'queued', 1],
			[`compile:${c1.id}`, 'running', null]
		]);
		expect(items[0].waitingReason).toBe('queued behind 1 earlier compile item');
		expect(items[1]).toMatchObject({
			kind: 'compile',
			criterionTitle: 'Clarity',
			providerLabel: 'Local box',
			model: 'm1',
			requestId: reqId
		});
		// compiles don't match document/judge selectors
		expect(cancelQueueItems({ documentId: docs[0].id })).toBe(0);
		expect(cancelQueueItems({ keys: [`compile:${c2.id}`] })).toBe(1);
		expect(cancelQueueItems({ kind: 'compile', rubricId: rubric.id })).toBe(1);
		await vi.waitFor(() => expect(compileJobs().list()).toHaveLength(0));
		await vi.waitFor(() =>
			expect(listRequests({}).requests.find((r) => r.id === reqId)?.status).toBe('cancelled')
		);
		expect(calls.filter((c) => c.purpose === 'compiled_measures')).toHaveLength(1); // c2 never ran
		expect(repo.getCriterion(c1.id)?.compileStatus).toBe('uncompiled');
		expect(repo.getCriterion(c2.id)?.compileStatus).toBe('uncompiled');
	});

	it('coalesces queue-changed events on the global channel', async () => {
		const events: ActivityEvent[] = [];
		const off = subscribeGlobal((e) => events.push(e));
		try {
			enqueueGrading(rubric.id);
			await runningRequestId();
			cancelQueueItems({ documentId: docs[1].id });
			await sleep(QUEUE_EVENT_DELAY_MS + 50);
			const changed = events.filter((e) => e.type === 'queue-changed');
			expect(changed).toEqual([
				{ type: 'queue-changed', counts: { queued: 3, running: 1, paused: false } }
			]);
		} finally {
			off();
		}
	});

	it('grades one submission: onlyStale queues missing/outdated cells, otherwise all of them', async () => {
		const d = docs[1];
		// Done, current grades for every cell of beta.pdf except (Feasibility, Judge B).
		for (const c of crits)
			for (const j of [j1, j2]) {
				if (c.id === crits[1].id && j.id === j2.id) continue;
				const t = new Date().toISOString();
				repo.upsertGrade({
					id: `${c.id}-${j.id}`,
					rubricId: rubric.id,
					documentId: d.id,
					criterionId: c.id,
					judgeId: j.id,
					criterionHash: repo.getCriterion(c.id)!.hash,
					judgeHash: j.configHash,
					documentHash: d.contentHash,
					rubricVersion: 1,
					status: 'done',
					measureResults: [],
					score: 2,
					normalized: 0.5,
					confidence: 1,
					summary: '',
					error: null,
					durationMs: 1,
					createdAt: t,
					updatedAt: t
				});
			}
		expect(enqueueGrading(rubric.id, { documentIds: [d.id], onlyStale: true })).toEqual({
			queued: 1,
			tooLarge: []
		});
		cancelQueueItems({ all: true });
		await gradingQueue().idle();
		repo.updateJudge(j2.id, { enabled: false });
		try {
			expect(enqueueGrading(rubric.id, { documentIds: [d.id], onlyStale: true })).toEqual({
				queued: 0,
				tooLarge: []
			});
			expect(enqueueGrading(rubric.id, { documentIds: [d.id], onlyStale: false })).toEqual({
				queued: 2,
				tooLarge: []
			});
		} finally {
			repo.updateJudge(j2.id, { enabled: true });
		}
	});
});
