// Wires the generic queue to the repo, grader, live events and the persisted queue (queue_items).
import type { Criterion, Grade } from '#lib/types';
import * as repo from '#lib/server/repo';
import { tx } from '#lib/server/db';
import { publish } from '#lib/server/events';
import { isGradeStale, leafCriteria } from '#lib/server/scoring';
import { clientFor } from '#lib/server/llm';
import { judgeContext, withRequestLog } from '#lib/server/requestLog';
import { errorMessage } from './common';
import { gradeCells, newGrade } from './grade';
import { submissionFit, type SubmissionFit } from './documentText';
import { providerSlots } from './slots';
import {
	GradingQueue,
	isShutdownAbort,
	type Cell,
	type CellOutcome,
	type QueueStatus
} from './queue';
import { notifyQueueChanged, registerQueueSource } from './queueEvents';
import * as store from './queueStore';

export const gradeItemKey = (c: Pick<Cell, 'documentId' | 'criterionId' | 'judgeId'>) =>
	`grade:${c.documentId}:${c.criterionId}:${c.judgeId}`;

function save(g: Grade): Grade {
	repo.upsertGrade(g);
	publish(g.rubricId, { type: 'grade', grade: g });
	return g;
}

/** A cancelled cell gets its previous done grade back (from its item's snapshot), else 'error' "Cancelled". */
function restoreOrCancel(cell: Cell): void {
	const prev = store.getQueueItem(gradeItemKey(cell))?.prevGrade;
	const cur = repo.getGrade(cell.documentId, cell.criterionId, cell.judgeId);
	if (!cur) return; // criterion/document deleted meanwhile
	if (prev && prev.status === 'done') {
		save({ ...prev, updatedAt: new Date().toISOString() });
	} else {
		save({ ...cur, status: 'error', error: 'Cancelled', updatedAt: new Date().toISOString() });
	}
}

/**
 * Grade one cell and record the result on its grade row. The queue item itself is handled by the
 * queue callbacks (onSettled). Aborted by a server shutdown → 'interrupted': nothing is recorded, the
 * item stays persisted and startup recovery runs it again.
 */
export async function runCellPersisted(
	cell: Cell,
	signal: AbortSignal,
	onRequest?: (requestId: string) => void
): Promise<CellOutcome> {
	return (await runCellsPersisted([{ cell, signal }], signal, onRequest))[0];
}

/** Records "no longer exists" on the grade row of a cell whose judge, document or criterion is gone. */
function gone(cell: Cell): void {
	const cur = repo.getGrade(cell.documentId, cell.criterionId, cell.judgeId);
	if (cur)
		save({
			...cur,
			status: 'error',
			error: 'Judge, document or criterion no longer exists',
			updatedAt: new Date().toISOString()
		});
}

/**
 * Grade cells of one rubric, document and judge together (gradeCells: one request for all their
 * criteria) and record each result on its grade row, like runCellPersisted. An item's `signal` cancels
 * that cell only (its result is dropped); `signal` aborts the request itself.
 */
export async function runCellsPersisted(
	items: { cell: Cell; signal: AbortSignal }[],
	signal: AbortSignal,
	onRequest?: (requestId: string) => void
): Promise<CellOutcome[]> {
	const outcomes: CellOutcome[] = items.map(() => 'cancelled');
	if (!items.length) return outcomes;
	const { rubricId, documentId, judgeId } = items[0].cell;
	const rubric = repo.getRubric(rubricId);
	const document = repo.getDocument(documentId);
	const judge = repo.getJudge(judgeId);
	const live: { i: number; cell: Cell; criterion: Criterion; signal: AbortSignal }[] = [];
	items.forEach(({ cell, signal: s }, i) => {
		if (isShutdownAbort(s)) {
			outcomes[i] = 'interrupted';
			return;
		}
		const criterion = repo.getCriterion(cell.criterionId);
		if (!rubric || !criterion || !document || !judge) return gone(cell);
		if (s.aborted) return restoreOrCancel(cell);
		live.push({ i, cell, criterion, signal: s });
	});
	if (!live.length || !rubric || !document || !judge) return outcomes;

	for (const { cell, criterion } of live) {
		const existing = repo.getGrade(cell.documentId, cell.criterionId, cell.judgeId);
		save({
			...(existing ??
				newGrade(cell, criterion, rubric, 'running', judge.configHash, document.contentHash)),
			status: 'running',
			error: null,
			updatedAt: new Date().toISOString()
		});
	}
	const t0 = Date.now();
	/** A cell whose result can't be recorded: interrupted, cancelled, or failed with `err`. */
	const notDone = (it: (typeof live)[number], err: unknown) => {
		if (isShutdownAbort(it.signal) || isShutdownAbort(signal)) {
			outcomes[it.i] = 'interrupted';
		} else if (it.signal.aborted) {
			restoreOrCancel(it.cell);
			outcomes[it.i] = 'cancelled';
		} else {
			save({
				...newGrade(it.cell, it.criterion, rubric, 'error', judge.configHash, document.contentHash),
				error: errorMessage(err),
				durationMs: Date.now() - t0
			});
			outcomes[it.i] = 'failed';
		}
	};
	try {
		// Judge-facing text: hidden-text policy + screening flags applied (part of document.contentHash).
		const { pages, scans, flagged, accepted } = repo.getJudgeView(document.id);
		if (!pages.some((p) => p.text?.trim()))
			throw new Error('Document has no extractable text (scanned PDF?)');
		const client = withRequestLog(
			clientFor(judge),
			judgeContext(judge, 'grade', {
				rubricId: rubric.id,
				documentId: document.id,
				// A batched request grades several criteria: it belongs to none of them alone.
				criterionId: live.length === 1 ? live[0].criterion.id : null
			}),
			{ onStart: onRequest }
		);
		const limits = repo.getSettings().grading;
		const results = await gradeCells({
			rubric,
			criteria: live.map((it) => it.criterion),
			document,
			pages,
			integrity: { scans, flagged, accepted },
			judge,
			signal,
			client,
			maxOutputTokens: limits.maxOutputTokens,
			timeoutMs: limits.requestTimeoutMinutes * 60_000
		});
		live.forEach((it, k) => {
			const out = results[k];
			if (out instanceof Error || it.signal.aborted) return notDone(it, out);
			save({
				// The hash of the content as read at the start: a file change meanwhile leaves this stale.
				...newGrade(it.cell, it.criterion, rubric, 'done', judge.configHash, document.contentHash),
				measureResults: out.measureResults,
				score: out.score,
				normalized: out.normalized,
				confidence: out.confidence,
				summary: out.summary,
				durationMs: Date.now() - t0
			});
			outcomes[it.i] = 'done';
		});
	} catch (err) {
		for (const it of live) notDone(it, err);
	}
	return outcomes;
}

/** Cells of one judge (with batchCriteria on) for one document and rubric are graded together. */
function batchKeyOf(cell: Cell): string | null {
	return repo.getJudge(cell.judgeId)?.batchCriteria
		? `${cell.rubricId}|${cell.documentId}|${cell.judgeId}`
		: null;
}

/** Queue callback: a run settled → drop its item, or (queued again meanwhile) put it back to 'queued'. */
function onSettled(cell: Cell, outcome: CellOutcome, requeued: boolean): void {
	if (outcome === 'interrupted') return; // shutdown: the item stays for startup recovery
	const key = gradeItemKey(cell);
	if (!requeued) {
		store.deleteQueueItem(key);
		return;
	}
	const cur = repo.getGrade(cell.documentId, cell.criterionId, cell.judgeId);
	tx(() => {
		// The run that just finished is now the grade to restore if the next run is cancelled.
		store.markQueueItemQueued(key, cur?.status === 'done' ? cur : undefined);
		if (cur) repo.upsertGrade({ ...cur, status: 'queued', error: null });
	});
	if (cur)
		publish(cur.rubricId, { type: 'grade', grade: { ...cur, status: 'queued', error: null } });
}

const KEY = Symbol.for('evalbot.gradingQueue.v2');
type G = typeof globalThis & { [KEY]?: GradingQueue };

export function gradingQueue(): GradingQueue {
	const g = globalThis as G;
	if (!g[KEY]) {
		const q: GradingQueue = new GradingQueue({
			run: runCellPersisted,
			runBatch: runCellsPersisted,
			batchKey: batchKeyOf,
			// One judge's cells of one submission run one after another (prefix cache reuse).
			chainKey: (c) => `${c.rubricId}|${c.documentId}|${c.judgeId}`,
			globalConcurrency: () => repo.getSettings().globalConcurrency,
			providerOf: (id) => repo.getJudge(id)?.providerId,
			providerConcurrency: (id) => repo.getProvider(id)?.maxConcurrency ?? 1,
			slots: providerSlots(),
			onStatus: (rubricId, s) => publish(rubricId, { type: 'queue', ...s }),
			onDropped: (cell) => {
				const key = gradeItemKey(cell);
				// Queued again while running: the running item keeps its row (it is aborted too).
				if (q.isRunning(cell)) return store.markQueueItemRequeued(key, false);
				restoreOrCancel(cell);
				store.deleteQueueItem(key);
			},
			onChange: notifyQueueChanged,
			isPaused: store.isQueuePaused,
			onStarted: (cell) => store.markQueueItemRunning(gradeItemKey(cell)),
			onSettled
		});
		g[KEY] = q;
		registerQueueSource('grade', () => q.counts());
	}
	return g[KEY];
}

/** Startup: load persisted grading items (seq order) into the scheduler. Returns how many. */
export function restoreGrading(): number {
	const items = store.listStoredQueueItems('grade').map((it) => ({
		cell: {
			rubricId: it.rubricId,
			documentId: it.documentId!,
			criterionId: it.criterionId!,
			judgeId: it.judgeId!
		},
		enqueuedAt: it.enqueuedAt
	}));
	return gradingQueue().restore(items);
}

/** Test helper: forget the in-memory scheduler (a "restart" re-creates it from the database). */
export function resetGradingQueueForTests(): void {
	delete (globalThis as G)[KEY];
}

export interface EnqueueOptions {
	documentIds?: string[];
	criterionIds?: string[];
	judgeIds?: string[];
	/**
	 * Only cells with no grade, an errored grade, or a done grade that is stale: its criterionHash differs
	 * from the criterion's, its judgeHash differs from the judge's configHash or its documentHash differs
	 * from the document's contentHash (same rule as buildMatrix).
	 */
	onlyStale?: boolean;
}

export interface EnqueueResult {
	queued: number;
	/**
	 * Submissions too large for some of the judges (over their document budget): those submission ×
	 * judge cells were not queued. A submission is never cut: exclude files or raise Max document size.
	 */
	tooLarge: SubmissionFit[];
}

export function enqueueGrading(rubricId: string, opts: EnqueueOptions = {}): EnqueueResult {
	const rubric = repo.getRubric(rubricId);
	if (!rubric) throw new Error(`Rubric not found: ${rubricId}`);
	const docIds = opts.documentIds?.length ? new Set(opts.documentIds) : null;
	const critIds = opts.criterionIds ? new Set(opts.criterionIds) : null;
	const judgeIds = opts.judgeIds?.length ? new Set(opts.judgeIds) : null;

	const docs = repo
		.listDocuments(rubricId)
		.filter((d) => d.status === 'ready' && (!docIds || docIds.has(d.id)));
	const criteria = leafCriteria(repo.listCriteria(rubricId)).filter(
		(c) => !critIds || critIds.has(c.id)
	);
	// Explicitly requested judges run even if disabled; otherwise only enabled judges.
	const judges = repo.listJudges().filter((j) => (judgeIds ? judgeIds.has(j.id) : j.enabled));

	// Submissions over a judge's document budget are not queued for that judge (never cut).
	const tooLarge =
		criteria.length && judges.length ? docs.map((d) => submissionFit(d, judges)) : [];
	const oversized = new Set(
		tooLarge.flatMap((f) => f.tooLargeFor.map((t) => `${f.documentId}|${t.judgeId}`))
	);

	const q = gradingQueue();
	const cells: Cell[] = [];
	for (const d of docs) {
		for (const c of criteria) {
			for (const j of judges) {
				const cell: Cell = { rubricId, documentId: d.id, criterionId: c.id, judgeId: j.id };
				if (oversized.has(`${d.id}|${j.id}`)) continue;
				if (q.isPending(cell)) continue;
				if (opts.onlyStale) {
					if (q.isRunning(cell)) continue;
					const g = repo.getGrade(d.id, c.id, j.id);
					if (g && g.status === 'done' && !isGradeStale(g, c.hash, j.configHash, d.contentHash))
						continue;
				}
				cells.push(cell);
			}
		}
	}
	// Persist first (items + grade rows in one transaction), then hand the cells to the scheduler.
	const critById = new Map(criteria.map((c) => [c.id, c]));
	const t = new Date().toISOString();
	const queuedGrades = tx(() =>
		cells.map((cell) => {
			const key = gradeItemKey(cell);
			const cur = repo.getGrade(cell.documentId, cell.criterionId, cell.judgeId);
			if (q.isRunning(cell) && store.getQueueItem(key)) {
				store.markQueueItemRequeued(key, true);
			} else {
				store.insertQueueItem({
					key,
					kind: 'grade',
					rubricId,
					documentId: cell.documentId,
					criterionId: cell.criterionId,
					judgeId: cell.judgeId,
					enqueuedAt: t,
					prevGrade: cur?.status === 'done' ? cur : null,
					options: opts.onlyStale ? { onlyStale: true } : {}
				});
			}
			const base = cur ?? newGrade(cell, critById.get(cell.criterionId)!, rubric, 'queued');
			return repo.upsertGrade({ ...base, status: 'queued', error: null, updatedAt: t });
		})
	);
	for (const g of queuedGrades) publish(g.rubricId, { type: 'grade', grade: g });
	const accepted = q.enqueue(cells); // work starts on a microtask (unless paused)
	return { queued: accepted.length, tooLarge: tooLarge.filter((f) => f.tooLargeFor.length) };
}

/** Cancel a rubric's grading: pending cells are dropped, running ones aborted (see cancelQueueItems). */
export function cancelGrading(rubricId: string): number {
	return gradingQueue().cancel(rubricId);
}

export function queueStatus(rubricId: string): QueueStatus {
	return gradingQueue().status(rubricId);
}
