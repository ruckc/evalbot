// Queue lifecycle: pause/resume (persisted), startup recovery from queue_items, graceful shutdown.
import type { QueueCounts } from '#lib/types';
import * as repo from '#lib/server/repo';
import { tx } from '#lib/server/db';
import { compileJobs, restoreCompileJobs } from './compileJobs';
import { gradingQueue, restoreGrading } from './grading';
import { queueItemCounts } from './pending';
import { notifyQueueChanged } from './queueEvents';
import * as store from './queueStore';
import { restoreScreenJobs, screenJobs } from './screening';
import { restoreSummaryJobs, summaryJobs } from './reportSummary';

/** Pause: nothing new starts (grading, compiles, screening; chat is not affected); running items finish. */
export function pauseQueue(): QueueCounts {
	store.setQueuePaused(true);
	gradingQueue().kick();
	compileJobs().kick();
	screenJobs().kick();
	summaryJobs().kick();
	notifyQueueChanged();
	return queueItemCounts();
}

/** Resume: queued items start again in order. */
export function resumeQueue(): QueueCounts {
	store.setQueuePaused(false);
	gradingQueue().kick();
	compileJobs().kick();
	screenJobs().kick();
	summaryJobs().kick();
	notifyQueueChanged();
	return queueItemCounts();
}

export function isQueuePaused(): boolean {
	return store.isQueuePaused();
}

export interface RecoveryResult {
	/** Items loaded back into the schedulers. */
	resumed: number;
	/** Of those, items that were running when the server stopped. */
	interrupted: number;
	/** Grades queued/running without an item: back to their previous done result / marked as errors. */
	orphans: { restored: number; failed: number };
	paused: boolean;
}

/**
 * Startup recovery. Items left 'running' go back to 'queued' with `interruptions + 1` (keeping their
 * seq, so they stay ahead of what was queued after them) and their grade rows go back to 'queued'
 * (previous data kept). Grades queued/running without an item get the v11 legacy rule. Then every
 * persisted item is loaded into its scheduler in seq order; processing starts unless the queue is paused.
 */
export function recoverQueue(): RecoveryResult {
	const interrupted = tx(() => {
		const keys = store.requeueInterruptedItems();
		repo.requeueRunningGrades();
		return keys.length;
	});
	const orphans = repo.settleOrphanGrades();
	const resumed =
		restoreCompileJobs() + restoreScreenJobs() + restoreSummaryJobs() + restoreGrading();
	return { resumed, interrupted, orphans, paused: store.isQueuePaused() };
}

const INIT = Symbol.for('evalbot.queueInit');
type G = typeof globalThis & { [INIT]?: boolean };

/** Once per process (hooks init): recover the queue, log it and install the shutdown hook. */
export function initQueue(): RecoveryResult | null {
	const g = globalThis as G;
	if (g[INIT]) return null;
	g[INIT] = true;
	const r = recoverQueue();
	console.log(
		`[queue] resumed ${r.resumed} queued items (${r.interrupted} interrupted)` +
			(r.paused ? ' — queue is paused' : '')
	);
	const o = r.orphans;
	if (o.restored || o.failed)
		console.log(
			`[queue] ${o.failed} interrupted grades without a queue item marked as errors; ${o.restored} restored to their previous result`
		);
	// adapter-node emits this after the HTTP server closed (SIGINT/SIGTERM). Vite dev has no equivalent:
	// a dev restart leaves running items 'running' and recovery re-queues them.
	process.once('sveltekit:shutdown', () => {
		const n = shutdownQueue();
		if (n) console.log(`[queue] shutting down: ${n} running items left queued for the next start`);
	});
	return r;
}

/**
 * Stop scheduling and abort in-flight grading/compile work with a shutdown reason: nothing is recorded
 * as cancelled or failed and the items stay persisted (recovery counts them as interrupted).
 */
export function shutdownQueue(): number {
	return (
		gradingQueue().shutdown() +
		compileJobs().shutdown() +
		screenJobs().shutdown() +
		summaryJobs().shutdown()
	);
}
