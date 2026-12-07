// Persistence of the work queue (migration v11): `queue_items` rows are the source of truth for what is
// queued/running; the in-memory schedulers (GradingQueue, compile jobs) mirror them. `queue_state` holds
// the pause flag and the global FIFO sequence counter.
import type { Grade } from '#lib/types';
import { db } from '#lib/server/db';

export type StoredKind = 'grade' | 'compile' | 'screen' | 'summary';

export interface StoredQueueItem {
	key: string;
	kind: StoredKind;
	/** Global FIFO order (only increases). */
	seq: number;
	status: 'queued' | 'running';
	rubricId: string;
	documentId: string | null;
	/** Grade and compile items; null for screen items. */
	criterionId: string | null;
	judgeId: string | null;
	enqueuedAt: string;
	startedAt: string | null;
	/** Times the item was interrupted by a server restart and re-queued. */
	interruptions: number;
	/** The cell's previous done grade (restored when the item is cancelled). */
	prevGrade: Grade | null;
	options: QueueItemOptions;
}

export interface QueueItemOptions {
	/** Grade: queued again while it runs; runs once more after the current run settles. */
	requeued?: boolean;
	/** Grade: enqueued by an onlyStale request. */
	onlyStale?: boolean;
	/** Compile: batch the job was started with (jobs of one batch share `concurrency` workers). */
	batch?: string;
	concurrency?: number;
	/** Screen: the document's screening state before it was queued (restored when cancelled). */
	prevScreening?: {
		status: 'none' | 'queued' | 'running' | 'done' | 'error';
		at: string | null;
		error: string | null;
	};
}

type Row = Record<string, unknown>;

function parse<T>(v: unknown, fallback: T): T {
	if (typeof v !== 'string' || !v) return fallback;
	try {
		return JSON.parse(v) as T;
	} catch {
		return fallback;
	}
}

const s = (v: unknown) => (typeof v === 'string' ? v : null);

function rowToItem(r: Row): StoredQueueItem {
	return {
		key: String(r.key),
		kind: r.kind as StoredKind,
		seq: Number(r.seq),
		status: r.status as StoredQueueItem['status'],
		rubricId: String(r.rubric_id),
		documentId: s(r.document_id),
		criterionId: s(r.criterion_id),
		judgeId: s(r.judge_id),
		enqueuedAt: String(r.enqueued_at),
		startedAt: s(r.started_at),
		interruptions: Number(r.interruptions ?? 0),
		prevGrade: parse<Grade | null>(r.prev_grade, null),
		options: parse<QueueItemOptions>(r.options, {})
	};
}

/** Take the next global sequence number. */
export function nextSeq(): number {
	const r = db()
		.prepare('UPDATE queue_state SET next_seq = next_seq + 1 WHERE id = 1 RETURNING next_seq')
		.get() as { next_seq: number } | undefined;
	if (!r) throw new Error('queue_state row missing');
	return Number(r.next_seq) - 1;
}

export function isQueuePaused(): boolean {
	const r = db().prepare('SELECT paused FROM queue_state WHERE id = 1').get() as
		{ paused: number } | undefined;
	return Number(r?.paused ?? 0) === 1;
}

export function setQueuePaused(paused: boolean): void {
	db()
		.prepare('UPDATE queue_state SET paused = ? WHERE id = 1')
		.run(paused ? 1 : 0);
}

export interface NewQueueItem {
	key: string;
	kind: StoredKind;
	rubricId: string;
	documentId?: string | null;
	criterionId?: string | null;
	judgeId?: string | null;
	enqueuedAt: string;
	prevGrade?: Grade | null;
	options?: QueueItemOptions;
}

/** Insert (or replace) an item at the back of the queue. Returns its seq. */
export function insertQueueItem(it: NewQueueItem): number {
	const seq = nextSeq();
	db()
		.prepare(
			`INSERT OR REPLACE INTO queue_items
			 (key, kind, seq, status, rubric_id, document_id, criterion_id, judge_id, enqueued_at, started_at,
			  interruptions, prev_grade, options)
			 VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?, NULL, 0, ?, ?)`
		)
		.run(
			it.key,
			it.kind,
			seq,
			it.rubricId,
			it.documentId ?? null,
			it.criterionId ?? null,
			it.judgeId ?? null,
			it.enqueuedAt,
			it.prevGrade ? JSON.stringify(it.prevGrade) : null,
			JSON.stringify(it.options ?? {})
		);
	return seq;
}

export function getQueueItem(key: string): StoredQueueItem | undefined {
	const r = db().prepare('SELECT * FROM queue_items WHERE key = ?').get(key) as Row | undefined;
	return r ? rowToItem(r) : undefined;
}

/** Items in seq order (optionally one kind). */
export function listStoredQueueItems(kind?: StoredKind): StoredQueueItem[] {
	const rows = (
		kind
			? db().prepare('SELECT * FROM queue_items WHERE kind = ? ORDER BY seq').all(kind)
			: db().prepare('SELECT * FROM queue_items ORDER BY seq').all()
	) as Row[];
	return rows.map(rowToItem);
}

/** key → interruptions, for items interrupted at least once. */
export function interruptionsByKey(): Map<string, number> {
	const rows = db()
		.prepare('SELECT key, interruptions FROM queue_items WHERE interruptions > 0')
		.all() as Row[];
	return new Map(rows.map((r) => [String(r.key), Number(r.interruptions)]));
}

export function markQueueItemRunning(key: string, startedAt = new Date().toISOString()): void {
	db()
		.prepare("UPDATE queue_items SET status = 'running', started_at = ? WHERE key = ?")
		.run(startedAt, key);
}

/**
 * Back to 'queued' (the item runs again). `prevGrade` replaces the previous-grade snapshot; undefined
 * keeps it.
 */
export function markQueueItemQueued(key: string, prevGrade?: Grade | null): void {
	const it = getQueueItem(key);
	if (!it) return;
	const options = { ...it.options };
	delete options.requeued;
	const prev = prevGrade === undefined ? it.prevGrade : prevGrade;
	db()
		.prepare(
			"UPDATE queue_items SET status = 'queued', started_at = NULL, options = ?, prev_grade = ? WHERE key = ?"
		)
		.run(JSON.stringify(options), prev ? JSON.stringify(prev) : null, key);
}

/**
 * A running item was queued again (or that extra run was dropped): only the `requeued` flag changes.
 * Its seq is kept, so after a restart the interrupted item still resumes first.
 */
export function markQueueItemRequeued(key: string, requeued: boolean): void {
	const it = getQueueItem(key);
	if (!it) return;
	const options = { ...it.options };
	if (requeued) options.requeued = true;
	else delete options.requeued;
	db()
		.prepare('UPDATE queue_items SET options = ? WHERE key = ?')
		.run(JSON.stringify(options), key);
}

/** Delete an item; with `seq`, only if the row is still that item (not a newer one with the same key). */
export function deleteQueueItem(key: string, seq?: number): void {
	if (seq === undefined) db().prepare('DELETE FROM queue_items WHERE key = ?').run(key);
	else db().prepare('DELETE FROM queue_items WHERE key = ? AND seq = ?').run(key, seq);
}

/**
 * Startup recovery: every 'running' item goes back to 'queued' with `interruptions + 1`, keeping its
 * seq (it was started before anything queued after it). Returns the recovered keys.
 */
export function requeueInterruptedItems(): string[] {
	const rows = db()
		.prepare(
			`UPDATE queue_items SET status = 'queued', started_at = NULL, interruptions = interruptions + 1,
			   options = json_remove(options, '$.requeued')
			 WHERE status = 'running' RETURNING key`
		)
		.all() as Row[];
	return rows.map((r) => String(r.key));
}
