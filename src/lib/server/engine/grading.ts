// Wires the generic queue to the repo, grader and live events.
import type { Grade } from '#lib/types';
import * as repo from '#lib/server/repo';
import { publish } from '#lib/server/events';
import { isGradeStale, leafCriteria } from '#lib/server/scoring';
import { clientFor } from '#lib/server/llm';
import { judgeContext, withRequestLog } from '#lib/server/requestLog';
import { errorMessage } from './common';
import { gradeCell, newGrade } from './grade';
import { providerSlots } from './slots';
import { GradingQueue, cellKey, type Cell, type CellOutcome, type QueueStatus } from './queue';
import { notifyQueueChanged, registerQueueSource } from './queueEvents';

/** Grade rows as they were before being re-queued; restored if the cell is cancelled. */
const previous = new Map<string, Grade | undefined>();

function save(g: Grade): Grade {
	repo.upsertGrade(g);
	publish(g.rubricId, { type: 'grade', grade: g });
	return g;
}

function restoreOrCancel(cell: Cell): void {
	const key = cellKey(cell);
	const prev = previous.get(key);
	previous.delete(key);
	const cur = repo.getGrade(cell.documentId, cell.criterionId, cell.judgeId);
	if (!cur) return; // criterion/document deleted meanwhile
	if (prev && prev.status === 'done') {
		save({ ...prev, updatedAt: new Date().toISOString() });
	} else {
		save({ ...cur, status: 'error', error: 'Cancelled', updatedAt: new Date().toISOString() });
	}
}

export async function runCellPersisted(
	cell: Cell,
	signal: AbortSignal,
	onRequest?: (requestId: string) => void
): Promise<CellOutcome> {
	const key = cellKey(cell);
	const rubric = repo.getRubric(cell.rubricId);
	const criterion = repo.getCriterion(cell.criterionId);
	const document = repo.getDocument(cell.documentId);
	const judge = repo.getJudge(cell.judgeId);
	if (!rubric || !criterion || !document || !judge) {
		previous.delete(key);
		const cur = repo.getGrade(cell.documentId, cell.criterionId, cell.judgeId);
		if (cur)
			save({
				...cur,
				status: 'error',
				error: 'Judge, document or criterion no longer exists',
				updatedAt: new Date().toISOString()
			});
		return 'cancelled';
	}
	if (signal.aborted) {
		restoreOrCancel(cell);
		return 'cancelled';
	}
	const existing = repo.getGrade(cell.documentId, cell.criterionId, cell.judgeId);
	save({
		...(existing ??
			newGrade(cell, criterion, rubric, 'running', judge.configHash, document.contentHash)),
		status: 'running',
		error: null,
		updatedAt: new Date().toISOString()
	});
	const t0 = Date.now();
	try {
		const pages = repo.getDocumentPages(document.id);
		if (!pages.some((p) => p.text?.trim()))
			throw new Error('Document has no extractable text (scanned PDF?)');
		const client = withRequestLog(
			clientFor(judge),
			judgeContext(judge, 'grade', {
				rubricId: rubric.id,
				documentId: document.id,
				criterionId: criterion.id
			}),
			{ onStart: onRequest }
		);
		const out = await gradeCell({ rubric, criterion, document, pages, judge, signal, client });
		previous.delete(key);
		save({
			// The hash of the content as read at the start: a file change meanwhile leaves this stale.
			...newGrade(cell, criterion, rubric, 'done', judge.configHash, document.contentHash),
			measureResults: out.measureResults,
			score: out.score,
			normalized: out.normalized,
			confidence: out.confidence,
			summary: out.summary,
			durationMs: Date.now() - t0
		});
		return 'done';
	} catch (err) {
		if (signal.aborted) {
			restoreOrCancel(cell);
			return 'cancelled';
		}
		previous.delete(key);
		save({
			...newGrade(cell, criterion, rubric, 'error', judge.configHash, document.contentHash),
			error: errorMessage(err),
			durationMs: Date.now() - t0
		});
		return 'failed';
	}
}

const KEY = Symbol.for('evalbot.gradingQueue');
type G = typeof globalThis & { [KEY]?: GradingQueue };

export function gradingQueue(): GradingQueue {
	const g = globalThis as G;
	if (!g[KEY]) {
		const q = new GradingQueue({
			run: runCellPersisted,
			globalConcurrency: () => repo.getSettings().globalConcurrency,
			providerOf: (id) => repo.getJudge(id)?.providerId,
			providerConcurrency: (id) => repo.getProvider(id)?.maxConcurrency ?? 1,
			slots: providerSlots(),
			onStatus: (rubricId, s) => publish(rubricId, { type: 'queue', ...s }),
			onDropped: restoreOrCancel,
			onChange: notifyQueueChanged
		});
		g[KEY] = q;
		registerQueueSource('grade', () => q.counts());
	}
	return g[KEY];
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

export function enqueueGrading(rubricId: string, opts: EnqueueOptions = {}): { queued: number } {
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

	const q = gradingQueue();
	const cells: Cell[] = [];
	for (const d of docs) {
		for (const c of criteria) {
			for (const j of judges) {
				const cell: Cell = { rubricId, documentId: d.id, criterionId: c.id, judgeId: j.id };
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
	const accepted = q.enqueue(cells); // work starts on a microtask, after the rows below are written
	const critById = new Map(criteria.map((c) => [c.id, c]));
	for (const cell of accepted) {
		const prev = repo.getGrade(cell.documentId, cell.criterionId, cell.judgeId);
		previous.set(cellKey(cell), prev);
		const base = prev ?? newGrade(cell, critById.get(cell.criterionId)!, rubric, 'queued');
		save({ ...base, status: 'queued', error: null, updatedAt: new Date().toISOString() });
	}
	return { queued: accepted.length };
}

/** Cancel a rubric's grading: pending cells are dropped, running ones aborted (see cancelQueueItems). */
export function cancelGrading(rubricId: string): number {
	return gradingQueue().cancel(rubricId);
}

export function queueStatus(rubricId: string): QueueStatus {
	return gradingQueue().status(rubricId);
}
