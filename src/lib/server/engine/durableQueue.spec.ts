import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Criterion, EvalDocument, Grade, JudgeConfig, Rubric } from '#lib/types';
import type { LlmClient } from '#lib/server/llm';

// Every LLM call waits until the test finishes it (direct-score answer) or its signal aborts.
interface Call {
	purpose: string;
	signal?: AbortSignal;
	finished: boolean;
	finish: () => void;
}
const calls: Call[] = [];
const client: LlmClient = {
	structured: <T>(req: { schemaName: string; signal?: AbortSignal }) =>
		new Promise<T>((resolve, reject) => {
			const abort = () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
			if (req.signal?.aborted) return abort();
			req.signal?.addEventListener('abort', abort, { once: true });
			const call: Call = {
				purpose: req.schemaName,
				signal: req.signal,
				finished: false,
				finish: () => {
					call.finished = true;
					resolve({
						evidence: [],
						rationale: 'r',
						directScore: 3,
						confidence: 0.8,
						summary: 'fresh'
					} as T);
				}
			};
			calls.push(call);
		}),
	chat: () => Promise.reject(new Error('not used'))
};
vi.mock('#lib/server/llm', async (orig) => ({
	...(await orig<typeof import('#lib/server/llm')>()),
	clientFor: () => client
}));

const { closeDb, db } = await import('#lib/server/db');
const repo = await import('#lib/server/repo');
const { enqueueGrading, gradingQueue, gradeItemKey, resetGradingQueueForTests } =
	await import('./grading');
const { startCompileJobs, compileJobs, resetCompileJobsForTests } = await import('./compileJobs');
const { cancelQueueItems, listQueueItems, queueItemCounts } = await import('./pending');
const { pauseQueue, resumeQueue, recoverQueue, shutdownQueue } = await import('./queueControl');
const store = await import('./queueStore');

let dir: string;
let rubric: Rubric;
let crits: Criterion[];
let docs: EvalDocument[];
let j1: JudgeConfig;
let j2: JudgeConfig;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const open = () => calls.filter((c) => !c.finished && !c.signal?.aborted);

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

function doneGrade(documentId: string, criterionId: string, judgeId: string): Grade {
	const t = new Date().toISOString();
	return repo.upsertGrade({
		id: `prev-${documentId}-${criterionId}-${judgeId}`,
		rubricId: rubric.id,
		documentId,
		criterionId,
		judgeId,
		criterionHash: 'old',
		judgeHash: 'old',
		documentHash: 'old',
		rubricVersion: 1,
		status: 'done',
		measureResults: [],
		score: 1,
		normalized: 0.25,
		confidence: 0.5,
		summary: 'earlier result',
		error: null,
		durationMs: 7,
		createdAt: t,
		updatedAt: t
	});
}

/**
 * Simulated restart: in-flight work is cut off by the shutdown hook (nothing is recorded, as in a crash
 * where rows stay 'running'), the in-memory schedulers are dropped, the DB re-opened and recovered.
 */
async function restart() {
	shutdownQueue();
	await gradingQueue().settled();
	await compileJobs().settled();
	resetGradingQueueForTests();
	resetCompileJobsForTests();
	closeDb();
	calls.length = 0;
	return recoverQueue();
}

const waitOpen = (n: number) => vi.waitFor(() => expect(open()).toHaveLength(n));

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), 'evalbot-durable-'));
	process.env.EVALBOT_DATA_DIR = dir;
	closeDb();
	const p = repo.createProvider({
		label: 'Local box',
		kind: 'openai-compatible',
		baseUrl: 'http://127.0.0.1:9',
		exposedModels: ['m1'],
		maxConcurrency: 1
	});
	j1 = repo.createJudge({ label: 'Judge A', providerId: p.id, model: 'm1' });
	j2 = repo.createJudge({ label: 'Judge B', providerId: p.id, model: 'm1' });
	repo.updateSettings({
		globalConcurrency: 4,
		assistant: { providerId: p.id, model: 'm1' },
		diagnostics: { capturePayloads: 'off' }
	});
	rubric = repo.createRubric({ name: 'Rubric One' });
	crits = repo.applyEdits(
		rubric.id,
		[
			{ op: 'add_criterion', criterion: { title: 'Clarity' } },
			{ op: 'add_criterion', criterion: { title: 'Feasibility' } }
		],
		{ summary: 'setup', source: 'editor' }
	).criteria;
	docs = [makeDoc('alpha.pdf'), makeDoc('beta.pdf')];
});

afterEach(async () => {
	resumeQueue();
	cancelQueueItems({ all: true });
	await gradingQueue().idle();
	await vi.waitFor(() => expect(compileJobs().list()).toHaveLength(0));
	await compileJobs().settled();
	calls.length = 0;
});

afterAll(() => {
	closeDb();
	rmSync(dir, { recursive: true, force: true });
});

describe('durable queue', () => {
	it('persists items; a restart re-queues the running one first with interruptions', async () => {
		expect(enqueueGrading(rubric.id)).toEqual({ queued: 8, tooLarge: [] });
		await waitOpen(1);
		const before = listQueueItems();
		const running = before.find((i) => i.status === 'running')!;
		const order = [running.key, ...before.filter((i) => i.status === 'queued').map((i) => i.key)];
		const stored = store.listStoredQueueItems();
		expect(stored.map((s) => s.key)).toEqual(order);
		expect(stored[0]).toMatchObject({ status: 'running', kind: 'grade', interruptions: 0 });
		expect(stored.slice(1).every((s) => s.status === 'queued')).toBe(true);

		pauseQueue(); // so nothing restarts and the recovered state can be inspected
		const r = await restart();
		expect(r).toMatchObject({ resumed: 8, interrupted: 1, paused: true });
		const after = listQueueItems();
		expect(after.map((i) => i.key)).toEqual(order);
		expect(after.every((i) => i.status === 'queued' && i.waitingReason === 'paused')).toBe(true);
		expect(after.map((i) => i.interruptions)).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
		const first = after[0];
		expect(repo.getGrade(first.documentId!, first.criterionId, first.judgeId!)?.status).toBe(
			'queued'
		);
		expect(queueItemCounts()).toEqual({ queued: 8, running: 0, paused: true });

		resumeQueue();
		await waitOpen(1);
		const now = listQueueItems().find((i) => i.status === 'running')!;
		expect(now).toMatchObject({ key: first.key, interruptions: 1 });
		open()[0].finish();
		await vi.waitFor(() =>
			expect(repo.getGrade(first.documentId!, first.criterionId, first.judgeId!)).toMatchObject({
				status: 'done',
				summary: 'fresh'
			})
		);
		await waitOpen(1); // the next one in order started
		expect(store.getQueueItem(first.key)).toBeUndefined();
		expect(listQueueItems().find((i) => i.status === 'running')!.key).toBe(order[1]);
	});

	it('re-queuing a running cell keeps its seq: after a crash it resumes first', async () => {
		expect(enqueueGrading(rubric.id)).toEqual({ queued: 8, tooLarge: [] });
		await waitOpen(1);
		const runningKey = listQueueItems().find((i) => i.status === 'running')!.key;
		const seq = store.getQueueItem(runningKey)!.seq;
		pauseQueue();
		// "Grade all" again: only the running cell is accepted (the others are already queued)
		expect(enqueueGrading(rubric.id)).toEqual({ queued: 1, tooLarge: [] });
		expect(store.getQueueItem(runningKey)).toMatchObject({ seq, options: { requeued: true } });
		const r = await restart();
		expect(r).toMatchObject({ resumed: 8, interrupted: 1, paused: true });
		const after = listQueueItems();
		expect(after).toHaveLength(8);
		expect(after[0]).toMatchObject({ key: runningKey, position: 1, interruptions: 1 });
		expect(store.getQueueItem(runningKey)).toMatchObject({ seq, status: 'queued', options: {} });
	});

	it('a graceful shutdown leaves the running item queued (not cancelled/failed)', async () => {
		enqueueGrading(rubric.id, { documentIds: [docs[0].id], judgeIds: [j1.id] });
		await waitOpen(1);
		const key = listQueueItems().find((i) => i.status === 'running')!.key;
		pauseQueue();
		await restart();
		const g = store.getQueueItem(key)!;
		expect(g).toMatchObject({ status: 'queued', interruptions: 1 });
		const [, docId, critId, judgeId] = key.split(':');
		expect(repo.getGrade(docId, critId, judgeId)).toMatchObject({ status: 'queued', error: null });
	});

	it('cancelling a queued item after a restart restores its previous done grade', async () => {
		const prev = doneGrade(docs[1].id, crits[1].id, j2.id);
		pauseQueue();
		enqueueGrading(rubric.id);
		const key = gradeItemKey(prev);
		expect(store.getQueueItem(key)?.prevGrade).toMatchObject({ score: 1, status: 'done' });
		expect(repo.getGrade(docs[1].id, crits[1].id, j2.id)?.status).toBe('queued');
		await restart();
		expect(cancelQueueItems({ keys: [key] })).toBe(1);
		expect(repo.getGrade(docs[1].id, crits[1].id, j2.id)).toMatchObject({
			status: 'done',
			score: 1,
			summary: 'earlier result'
		});
		expect(store.getQueueItem(key)).toBeUndefined();
		// one without a previous grade ends "Cancelled"
		const other = listQueueItems().find((i) => !store.getQueueItem(i.key)?.prevGrade)!;
		cancelQueueItems({ keys: [other.key] });
		expect(repo.getGrade(other.documentId!, other.criterionId, other.judgeId!)).toMatchObject({
			status: 'error',
			error: 'Cancelled'
		});
	});

	it('pause: running items finish, nothing new starts; resume continues in order', async () => {
		enqueueGrading(rubric.id, { documentIds: [docs[0].id] });
		await waitOpen(1);
		expect(pauseQueue()).toEqual({ queued: 3, running: 1, paused: true });
		open()[0].finish();
		await vi.waitFor(() =>
			expect(queueItemCounts()).toEqual({ queued: 3, running: 0, paused: true })
		);
		await sleep(30);
		expect(open()).toHaveLength(0);
		const items = listQueueItems();
		expect(items.map((i) => [i.position, i.waitingReason])).toEqual([
			[1, 'paused'],
			[2, 'paused'],
			[3, 'paused']
		]);
		// grading requests are still accepted (and persisted) while paused
		expect(enqueueGrading(rubric.id, { documentIds: [docs[1].id] }).queued).toBe(4);
		expect(store.listStoredQueueItems('grade')).toHaveLength(7);
		expect(resumeQueue()).toMatchObject({ paused: false });
		await waitOpen(1);
		expect(listQueueItems().find((i) => i.status === 'running')!.key).toBe(items[0].key);
	});

	it('the paused state persists across a restart', async () => {
		pauseQueue();
		enqueueGrading(rubric.id, { documentIds: [docs[0].id], judgeIds: [j1.id] });
		const r = await restart();
		expect(r.paused).toBe(true);
		expect(queueItemCounts()).toEqual({ queued: 2, running: 0, paused: true });
		await sleep(20);
		expect(open()).toHaveLength(0);
		resumeQueue();
		await waitOpen(1);
	});

	it('persists compile jobs, keeps them paused across a restart and runs them on resume', async () => {
		pauseQueue();
		const [c1, c2] = crits;
		expect(startCompileJobs(rubric.id, [c1.id, c2.id], 1).accepted).toEqual([c1.id, c2.id]);
		expect(store.listStoredQueueItems('compile').map((s) => [s.key, s.status])).toEqual([
			[`compile:${c1.id}`, 'queued'],
			[`compile:${c2.id}`, 'queued']
		]);
		await sleep(20);
		expect(open()).toHaveLength(0);
		expect(listQueueItems().map((i) => i.waitingReason)).toEqual(['paused', 'paused']);
		const r = await restart();
		expect(r.resumed).toBe(2);
		expect(listQueueItems().map((i) => [i.kind, i.key])).toEqual([
			['compile', `compile:${c1.id}`],
			['compile', `compile:${c2.id}`]
		]);
		resumeQueue();
		await waitOpen(1);
		expect(open()[0].purpose).toBe('compiled_measures');
		expect(store.getQueueItem(`compile:${c1.id}`)?.status).toBe('running');
		// interrupted while running → recovered with interruptions 1
		pauseQueue();
		await restart();
		expect(store.getQueueItem(`compile:${c1.id}`)).toMatchObject({
			status: 'queued',
			interruptions: 1
		});
		expect(listQueueItems()[0]).toMatchObject({ key: `compile:${c1.id}`, interruptions: 1 });
	});

	it('items disappear with their document / rubric (FK cascade)', () => {
		pauseQueue();
		const r2 = repo.createRubric({ name: 'Doomed' });
		const [c] = repo.applyEdits(r2.id, [{ op: 'add_criterion', criterion: { title: 'Only' } }], {
			summary: 'setup',
			source: 'editor'
		}).criteria;
		const save = rubric;
		rubric = r2;
		const [da, db2] = [makeDoc('one.pdf'), makeDoc('two.pdf')];
		rubric = save;
		enqueueGrading(r2.id);
		startCompileJobs(r2.id, [c.id], 1);
		const of = () => store.listStoredQueueItems().filter((s) => s.rubricId === r2.id);
		expect(of()).toHaveLength(5); // 2 docs × 1 criterion × 2 judges + 1 compile
		repo.deleteDocument(da.id);
		expect(of().map((s) => s.documentId)).toEqual([db2.id, db2.id, null]);
		repo.deleteRubric(r2.id);
		expect(of()).toEqual([]);
		expect(db().prepare('PRAGMA foreign_key_check').all()).toEqual([]);
	});

	it('startup settles grades left queued/running without an item (legacy rule)', async () => {
		const keep = doneGrade(docs[0].id, crits[0].id, j1.id);
		repo.upsertGrade({ ...keep, status: 'running' });
		const lost = doneGrade(docs[0].id, crits[0].id, j2.id);
		repo.upsertGrade({ ...lost, status: 'queued', score: null, measureResults: [] });
		const r = await restart();
		expect(r.orphans).toEqual({ restored: 1, failed: 1 });
		expect(repo.getGrade(docs[0].id, crits[0].id, j1.id)).toMatchObject({
			status: 'done',
			score: 1,
			error: null
		});
		expect(repo.getGrade(docs[0].id, crits[0].id, j2.id)).toMatchObject({
			status: 'error',
			error: 'Interrupted (server restarted)'
		});
	});

	it('a cell queued again while it runs runs once more; its item survives the first run', async () => {
		const sel = { documentIds: [docs[0].id], criterionIds: [crits[0].id], judgeIds: [j1.id] };
		enqueueGrading(rubric.id, sel);
		await waitOpen(1);
		expect(enqueueGrading(rubric.id, sel).queued).toBe(1);
		const key = gradeItemKey({ documentId: docs[0].id, criterionId: crits[0].id, judgeId: j1.id });
		expect(store.getQueueItem(key)).toMatchObject({
			status: 'running',
			options: { requeued: true }
		});
		open()[0].finish();
		await waitOpen(1); // second run
		expect(store.getQueueItem(key)).toMatchObject({ status: 'running' });
		expect(store.getQueueItem(key)?.prevGrade).toMatchObject({ status: 'done', summary: 'fresh' });
		open()[0].finish();
		await vi.waitFor(() => expect(store.getQueueItem(key)).toBeUndefined());
	});

	it('holds back submissions over a judge budget (never cut) until files are excluded', () => {
		const p = repo.getJudge(j1.id)!.providerId;
		const d = repo.createDocument({
			rubricId: rubric.id,
			filename: 'big.zip',
			sizeBytes: 1,
			sha256: 'b'
		});
		const main = repo.addDocumentFile({
			documentId: d.id,
			filename: 'main.pdf',
			order: 0,
			sizeBytes: 1,
			sha256: 'm'
		});
		const annex = repo.addDocumentFile({
			documentId: d.id,
			filename: 'annex.pdf',
			order: 1,
			sizeBytes: 1,
			sha256: 'a'
		});
		repo.setFilePages(d.id, main.id, [{ page: 1, text: 'Main text. '.repeat(300) }]);
		repo.setFilePages(d.id, annex.id, [{ page: 1, text: 'Annex text. '.repeat(1500) }]);
		repo.updateDocument(d.id, { status: 'ready', pageCount: 2 });
		repo.updateProvider(p, { maxDocChars: 10_000 });
		try {
			const r = enqueueGrading(rubric.id, { documentIds: [d.id] });
			expect(r.queued).toBe(0);
			expect(r.tooLarge.map((f) => [f.filename, f.tooLargeFor.length])).toEqual([['big.zip', 2]]);
			repo.setFileExcluded(d.id, annex.id, true);
			expect(enqueueGrading(rubric.id, { documentIds: [d.id] })).toEqual({
				queued: 4, // 2 criteria × 2 judges
				tooLarge: []
			});
		} finally {
			repo.updateProvider(p, { maxDocChars: null });
			cancelQueueItems({ all: true });
			repo.deleteDocument(d.id);
		}
	});

	it('a batching judge grades all of a submission’s criteria in one request', async () => {
		repo.updateJudge(j1.id, { batchCriteria: true });
		try {
			enqueueGrading(rubric.id, { documentIds: [docs[0].id], judgeIds: [j1.id] });
			await waitOpen(1);
			await sleep(20);
			expect(open().map((c) => c.purpose)).toEqual(['criteria_grades']);
			// The live list shows the batch as one running item that cancels both cells.
			const running = listQueueItems().filter((i) => i.status === 'running');
			expect(running).toHaveLength(1);
			expect(running[0].criterionTitle).toBe('2 criteria in one request: Clarity, Feasibility');
			expect(running[0].cellKeys).toHaveLength(2);
			expect(queueItemCounts().running).toBe(1);
		} finally {
			repo.updateJudge(j1.id, { batchCriteria: false });
		}
	});
});
