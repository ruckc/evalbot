// Pending work across all rubrics (Activity → Pending): grading cells and background compiles.
import type { QueueCounts, QueueItem } from '#lib/types';
import * as repo from '#lib/server/repo';
import { compileJobs, type CompileJob } from './compileJobs';
import { gradeItemKey, gradingQueue } from './grading';
import { providerSlots } from './slots';
import type { Cell, QueueBlocker } from './queue';
import { queueCounts } from './queueEvents';
import { interruptionsByKey, isQueuePaused } from './queueStore';
import { screenJobs, type ScreenJob } from './screening';
import { summaryJobs, type SummaryJob } from './reportSummary';

export { gradeItemKey };

export interface QueueCancelFilter {
	/** Item keys ("grade:<doc>:<criterion>:<judge>" / "compile:<criterion>" / "screen:<doc>"). */
	keys?: string[];
	rubricId?: string;
	documentId?: string;
	criterionId?: string;
	judgeId?: string;
	kind?: QueueItem['kind'];
	/** Required to cancel everything when no other selector is given. */
	all?: boolean;
}

/** Repo lookups memoized for one listing. */
function lookups() {
	const memo = <T>(fn: (id: string) => T) => {
		const m = new Map<string, T>();
		return (id: string): T => {
			if (!m.has(id)) m.set(id, fn(id));
			return m.get(id)!;
		};
	};
	return {
		rubric: memo((id) => repo.getRubric(id)?.name ?? null),
		document: memo((id) => repo.getDocument(id)?.filename ?? null),
		criterion: memo((id) => repo.getCriterion(id)?.title ?? null),
		judge: memo((id) => repo.getJudge(id)),
		provider: memo((id) => repo.getProvider(id))
	};
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Human-readable reason a queued grading cell has not started. */
export function describeBlocker(
	b: QueueBlocker | null,
	providerLabel: (providerId: string) => string,
	position: number
): string {
	if (!b)
		return position > 1 ? `queued behind ${plural(position - 1, 'earlier item')}` : 'starting';
	if (b.kind === 'paused') return 'paused';
	if (b.kind === 'global') return `waiting for the global limit (${b.used} of ${b.limit} in use)`;
	if (b.kind === 'same-cell') return 'waiting for the current run of this cell to finish';
	if (b.kind === 'chain')
		return 'waiting for this judge’s previous criterion on this submission (run one after another)';
	const label = providerLabel(b.providerId);
	if (b.used < b.limit && b.waiting > 0)
		return `waiting for a slot on ${label} (${plural(b.waiting, 'interactive request')} first)`;
	return `waiting for a slot on ${label} (${b.used} of ${b.limit} in use)`;
}

/**
 * Every queued item in (approximate) execution order with a 1-based position, then running items.
 * Compile jobs come first among queued items: their slot waits are served before the grading queue's.
 */
export function listQueueItems(): QueueItem[] {
	const L = lookups();
	const q = gradingQueue();
	const slots = providerSlots();
	const providerLabel = (pid: string) => {
		if (pid.startsWith('judge:')) return L.judge(pid.slice(6))?.label ?? 'an unknown provider';
		return L.provider(pid)?.label ?? 'an unknown provider';
	};
	const assistant = repo.getSettings().assistant;
	const paused = isQueuePaused();
	const interruptions = interruptionsByKey();
	const assistantProvider = assistant.providerId ? L.provider(assistant.providerId) : undefined;

	const gradeItem = (
		c: Cell,
		extra: Pick<
			QueueItem,
			'status' | 'position' | 'enqueuedAt' | 'startedAt' | 'waitingReason' | 'requestId'
		>
	): QueueItem => {
		const judge = L.judge(c.judgeId);
		const provider = judge ? L.provider(judge.providerId) : undefined;
		const key = gradeItemKey(c);
		return {
			key,
			interruptions: interruptions.get(key) ?? 0,
			kind: 'grade',
			rubricId: c.rubricId,
			rubricName: L.rubric(c.rubricId),
			documentId: c.documentId,
			documentName: L.document(c.documentId),
			criterionId: c.criterionId,
			criterionTitle: L.criterion(c.criterionId),
			judgeId: c.judgeId,
			judgeLabel: judge?.label ?? null,
			providerId: judge?.providerId ?? null,
			providerLabel: provider?.label ?? null,
			model: judge?.model ?? null,
			...extra
		};
	};
	const compileItem = (
		j: CompileJob,
		extra: Pick<QueueItem, 'position' | 'waitingReason'>
	): QueueItem => ({
		key: j.key,
		interruptions: interruptions.get(j.key) ?? 0,
		kind: 'compile',
		status: j.status,
		rubricId: j.rubricId,
		rubricName: L.rubric(j.rubricId),
		documentId: null,
		documentName: null,
		criterionId: j.criterionId,
		criterionTitle: L.criterion(j.criterionId),
		judgeId: null,
		judgeLabel: null,
		providerId: assistantProvider?.id ?? null,
		providerLabel: assistantProvider?.label ?? null,
		model: assistant.model,
		enqueuedAt: j.enqueuedAt,
		startedAt: j.startedAt,
		requestId: j.requestId,
		...extra
	});

	const screening = repo.getSettings().integrity.screening;
	const screenProvider = screening.providerId ? L.provider(screening.providerId) : undefined;
	const screenItem = (
		j: ScreenJob,
		extra: Pick<QueueItem, 'position' | 'waitingReason'>
	): QueueItem => ({
		key: j.key,
		interruptions: interruptions.get(j.key) ?? 0,
		kind: 'screen',
		status: j.status,
		rubricId: j.rubricId,
		rubricName: L.rubric(j.rubricId),
		documentId: j.documentId,
		documentName: L.document(j.documentId),
		criterionId: '', // screening is per submission
		criterionTitle: null,
		judgeId: null,
		judgeLabel: null,
		providerId: screenProvider?.id ?? null,
		providerLabel: screenProvider?.label ?? null,
		model: screening.model,
		enqueuedAt: j.enqueuedAt,
		startedAt: j.startedAt,
		requestId: j.requestId,
		...extra
	});

	const report = repo.getSettings().report;
	const reportProvider = report.providerId ? L.provider(report.providerId) : undefined;
	const summaryItem = (
		j: SummaryJob,
		extra: Pick<QueueItem, 'position' | 'waitingReason'>
	): QueueItem => ({
		key: j.key,
		interruptions: interruptions.get(j.key) ?? 0,
		kind: 'summary',
		status: j.status,
		rubricId: j.rubricId,
		rubricName: L.rubric(j.rubricId),
		documentId: j.documentId,
		documentName: L.document(j.documentId),
		criterionId: j.criterionId,
		criterionTitle: L.criterion(j.criterionId),
		judgeId: null,
		judgeLabel: null,
		providerId: reportProvider?.id ?? null,
		providerLabel: reportProvider?.label ?? null,
		model: report.model,
		enqueuedAt: j.enqueuedAt,
		startedAt: j.startedAt,
		requestId: j.requestId,
		...extra
	});

	const queued: QueueItem[] = [];
	const jobs = compileJobs().list();
	const waitingCompiles = jobs.filter((j) => j.status === 'queued');
	// Picked jobs (waiting for the assistant provider's slot) go before the not-yet-picked ones.
	const ordered = [
		...waitingCompiles.filter((j) => j.picked),
		...waitingCompiles.filter((j) => !j.picked)
	];
	const indexOf = new Map(jobs.map((j, i) => [j, i]));
	for (const j of ordered) {
		const position = queued.length + 1;
		let reason: string;
		if (paused && !j.picked) {
			reason = 'paused';
		} else if (j.picked) {
			const pid = assistantProvider?.id;
			reason = pid
				? `waiting for a slot on ${assistantProvider.label} (${slots.used(pid)} of ${assistantProvider.maxConcurrency} in use)`
				: 'starting';
		} else {
			// Jobs of one batch run in order with a fixed number of workers.
			const ahead = jobs.filter(
				(o) => o.batch === j.batch && indexOf.get(o)! < indexOf.get(j)!
			).length;
			reason = ahead
				? `queued behind ${plural(ahead, 'earlier compile item')}`
				: 'waiting for a compile worker';
		}
		queued.push(compileItem(j, { position, waitingReason: reason }));
	}
	const screens = screenJobs().list();
	const waitingScreens = screens.filter((j) => j.status === 'queued');
	for (const j of [
		...waitingScreens.filter((x) => x.picked),
		...waitingScreens.filter((x) => !x.picked)
	]) {
		const position = queued.length + 1;
		const pid = screenProvider?.id;
		const reason =
			paused && !j.picked
				? 'paused'
				: j.picked
					? pid
						? `waiting for a slot on ${screenProvider.label} (${slots.used(pid)} of ${screenProvider.maxConcurrency} in use)`
						: 'starting'
					: 'waiting for a screening worker';
		queued.push(screenItem(j, { position, waitingReason: reason }));
	}
	const summaries = summaryJobs().list();
	const waitingSummaries = summaries.filter((j) => j.status === 'queued');
	for (const j of [
		...waitingSummaries.filter((x) => x.picked),
		...waitingSummaries.filter((x) => !x.picked)
	]) {
		const position = queued.length + 1;
		const pid = reportProvider?.id;
		const reason =
			paused && !j.picked
				? 'paused'
				: j.picked
					? pid
						? `waiting for a slot on ${reportProvider.label} (${slots.used(pid)} of ${reportProvider.maxConcurrency} in use)`
						: 'starting'
					: 'waiting for a summary worker';
		queued.push(summaryItem(j, { position, waitingReason: reason }));
	}
	for (const p of q.pendingCells()) {
		const position = queued.length + 1;
		queued.push(
			gradeItem(p.cell, {
				status: 'queued',
				position,
				enqueuedAt: p.enqueuedAt,
				startedAt: null,
				waitingReason: describeBlocker(p.blocker, providerLabel, position),
				requestId: null
			})
		);
	}
	const running: QueueItem[] = [
		...jobs
			.filter((j) => j.status === 'running')
			.map((j) => compileItem(j, { position: null, waitingReason: null })),
		...screens
			.filter((j) => j.status === 'running')
			.map((j) => screenItem(j, { position: null, waitingReason: null })),
		...summaries
			.filter((j) => j.status === 'running')
			.map((j) => summaryItem(j, { position: null, waitingReason: null })),
		...Map.groupBy(q.runningCells(), (r) => r.runId)
			.values()
			.map((run) => {
				const [r] = run;
				const item = gradeItem(r.cell, {
					status: 'running',
					position: null,
					enqueuedAt: r.enqueuedAt,
					startedAt: r.startedAt,
					waitingReason: null,
					requestId: r.requestId
				});
				if (run.length === 1) return item;
				// A batch: one item for its one request, naming every criterion it grades.
				const titles = run.map((x) => L.criterion(x.cell.criterionId) ?? 'Criterion');
				return {
					...item,
					criterionTitle: `${run.length} criteria in one request: ${titles.join(', ')}`,
					cellKeys: run.map((x) => gradeItemKey(x.cell))
				};
			})
	];
	return [...queued, ...running];
}

/** Total queued/running items (grading + compile + screening). */
export function queueItemCounts(): QueueCounts {
	// Make sure every source is registered even before anything was queued.
	gradingQueue();
	compileJobs();
	screenJobs();
	return queueCounts();
}

function hasSelector(f: QueueCancelFilter): boolean {
	return Boolean(
		f.keys?.length || f.rubricId || f.documentId || f.criterionId || f.judgeId || f.kind
	);
}

/**
 * Cancel matching items. Every given field must match (an item lacking the field — e.g. a compile item
 * for documentId/judgeId — does not match); `keys` limits to those keys. With no selector, nothing is
 * cancelled unless `all` is true. Queued grading cells are dropped and running ones aborted; cancelled
 * cells get their previous done grade back, else end 'error' "Cancelled". Compiles are aborted and keep
 * their compileStatus. Returns the number of items cancelled.
 */
export function cancelQueueItems(f: QueueCancelFilter): number {
	if (!hasSelector(f) && !f.all) return 0;
	const keys = f.keys?.length ? new Set(f.keys) : null;
	let n = 0;
	if (!f.kind || f.kind === 'grade') {
		n += gradingQueue().cancelWhere(
			(c) =>
				(!keys || keys.has(gradeItemKey(c))) &&
				(!f.rubricId || c.rubricId === f.rubricId) &&
				(!f.documentId || c.documentId === f.documentId) &&
				(!f.criterionId || c.criterionId === f.criterionId) &&
				(!f.judgeId || c.judgeId === f.judgeId)
		);
	}
	if ((!f.kind || f.kind === 'compile') && !f.documentId && !f.judgeId) {
		n += compileJobs().cancelWhere(
			(j) =>
				(!keys || keys.has(j.key)) &&
				(!f.rubricId || j.rubricId === f.rubricId) &&
				(!f.criterionId || j.criterionId === f.criterionId)
		);
	}
	if ((!f.kind || f.kind === 'screen') && !f.criterionId && !f.judgeId) {
		n += screenJobs().cancelWhere(
			(j) =>
				(!keys || keys.has(j.key)) &&
				(!f.rubricId || j.rubricId === f.rubricId) &&
				(!f.documentId || j.documentId === f.documentId)
		);
	}
	if ((!f.kind || f.kind === 'summary') && !f.judgeId) {
		n += summaryJobs().cancelWhere(
			(j) =>
				(!keys || keys.has(j.key)) &&
				(!f.rubricId || j.rubricId === f.rubricId) &&
				(!f.documentId || j.documentId === f.documentId) &&
				(!f.criterionId || j.criterionId === f.criterionId)
		);
	}
	return n;
}
