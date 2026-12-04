// Review state and actions for one submission's integrity findings, shared by the Integrity tab and
// the document viewer: loading (reloaded when the scan, screening or reviews change), accept / dismiss /
// reopen with an optional note, the "send this text to the judges?" confirmation, optimistic updates
// with rollback, the Undo toast and the stale-grades notice.

import { toasts, type MenuEntry } from '@ruckc/truss-ui';
import { untrack } from 'svelte';
import { api, errorMessage, type FindingReviewStatus } from './api';
import { plural } from './documents';
import {
	applyReview,
	findingLabel,
	reviewState,
	type ReviewState,
	type ReviewedSummary
} from './integrity';
import type { EvalDocument, IntegritySummary, ReviewedFinding } from '#lib/types';

export const ACCEPT_HELP = 'Judges will read this text as ordinary text; grades need re-running';
export const DISMISS_HELP = "Hides the alert only; judges still won't see hidden text";
export const REOPEN_HELP = 'Back to the hidden-text policy and the open list';
export const NO_FP = "Can't be reviewed: rescan the submission to enable reviews";

const VERB: Record<FindingReviewStatus, string> = {
	accepted: 'Accepted',
	dismissed: 'Dismissed',
	open: 'Reopened'
};

/** Accepting these needs a confirmation: their text reaches the judges and grades go stale. */
export const needsAcceptConfirm = (f: ReviewedFinding) =>
	reviewState(f) !== 'accepted' && (f.hidden || f.severity === 'high');

/** The "send this text to the judges?" explanation for accepting `n` findings. */
export const acceptConfirmText = (n: number) =>
	`Accepting ${n === 1 ? 'this finding' : `these ${n} findings`} sends ${n === 1 ? 'its' : 'their'} text to the judges as ordinary text: no exclusion and no hidden-text markers. The submission's text changes, so its grades become stale and need re-running.`;

/** What the findings list depends on: the scan, screening results, reviews and the content hash. */
function findingsVersion(d: EvalDocument): string {
	const i: ReviewedSummary | null | undefined = d.integrity;
	return `${d.id}|${i ? 1 : 0}|${i?.scannedAt ?? ''}|${i?.findings ?? ''}|${i?.reviewed?.accepted ?? ''}|${i?.reviewed?.dismissed ?? ''}|${d.screening?.status}|${d.screening?.at ?? ''}|${d.contentHash}`;
}

export interface FindingReviewOptions {
	/** The submission (read reactively by `watch`). */
	doc: () => EvalDocument | null | undefined;
	/** Called with the submission's new integrity summary (open findings only) after a review. */
	onreviewed?: (docId: string, summary: IntegritySummary) => void;
}

export interface ReviewHooks {
	/** Runs once the review is confirmed, right before it is applied (optimistically). */
	onconfirmed?: (targets: ReviewedFinding[]) => void;
	/** The caller already asked before accepting (the viewer's review panel): don't ask again. */
	confirmed?: boolean;
}

export class FindingReviews {
	findings = $state<ReviewedFinding[] | null>(null);
	loadError = $state<string | null>(null);
	loading = $state(false);
	/** Review requests in flight. */
	reviewing = $state(0);
	/** Shown after a review changed the judge-facing text, until closed. */
	staleNotice = $state(false);
	/** Pending "send to judges?" confirmation (one at a time). */
	acceptAsk = $state<{ list: ReviewedFinding[]; resolve: (ok: boolean) => void } | null>(null);
	/** Inline note editor (one at a time). */
	noteFor = $state<{ fp: string; status: Exclude<ReviewState, 'open'> } | null>(null);
	noteText = $state('');

	readonly #opts: FindingReviewOptions;
	/** Bumped by every review request: a findings load that started earlier must not overwrite it. */
	#mutation = 0;
	#docId: string | null = null;
	readonly #version = $derived.by(() => {
		const d = this.#opts.doc();
		return d ? findingsVersion(d) : '';
	});

	constructor(opts: FindingReviewOptions) {
		this.#opts = opts;
	}

	#doc() {
		return untrack(() => this.#opts.doc());
	}

	/**
	 * Loads the findings, again whenever they may have changed (server events update the submission).
	 * Call inside an `$effect` and return its result (the cleanup).
	 */
	watch(): (() => void) | undefined {
		const version = this.#version;
		if (!version) return;
		return untrack(() => {
			const d = this.#opts.doc();
			if (!d) return;
			if (this.#docId !== d.id) {
				this.#docId = d.id;
				this.findings = null;
				this.loadError = null;
				this.staleNotice = false;
				this.noteFor = null;
			}
			if (!d.integrity) {
				this.findings = [];
				return;
			}
			let cancelled = false;
			const started = this.#mutation;
			const id = d.id;
			this.loading = true;
			api
				.documentFindings(id)
				.then((f) => {
					if (cancelled || started !== this.#mutation || id !== this.#docId) return;
					this.findings = f;
					this.loadError = null;
				})
				.catch((e: unknown) => {
					if (!cancelled) this.loadError = errorMessage(e);
				})
				.finally(() => {
					if (!cancelled) this.loading = false;
				});
			return () => {
				cancelled = true;
			};
		});
	}

	/**
	 * Sends one review request: applies it optimistically, then takes the server's findings and summary.
	 * Rolls back on failure. Resolves to null on failure, else whether the judge-facing text changed.
	 */
	async send(
		fingerprints: string[],
		status: FindingReviewStatus,
		note?: string
	): Promise<{ judgeTextChanged: boolean } | null> {
		const d = this.#doc();
		if (!fingerprints.length || !this.findings || !d) return null;
		const before = this.findings;
		const id = d.id;
		this.#mutation++;
		this.reviewing++;
		this.findings = applyReview(this.findings, fingerprints, status, note ?? '');
		try {
			const r = await api.reviewFindings(id, {
				fingerprints,
				status,
				...(note !== undefined ? { note } : {})
			});
			if (id === this.#docId && r.findings) this.findings = r.findings;
			if (r.summary) this.#opts.onreviewed?.(id, r.summary);
			if (r.judgeTextChanged && id === this.#docId) this.staleNotice = true;
			return { judgeTextChanged: r.judgeTextChanged };
		} catch (e) {
			if (id === this.#docId) this.findings = before;
			toasts.danger(`Couldn't update the review: ${errorMessage(e)}`);
			return null;
		} finally {
			this.reviewing--;
		}
	}

	askAccept(list: ReviewedFinding[]): Promise<boolean> {
		this.acceptAsk?.resolve(false);
		return new Promise((resolve) => (this.acceptAsk = { list, resolve }));
	}

	answerAccept(ok: boolean) {
		const a = this.acceptAsk;
		this.acceptAsk = null;
		a?.resolve(ok);
	}

	/**
	 * Reviews findings (asking first before hidden or high-severity text goes to the judges) and offers
	 * Undo, which restores each one's previous state and note. Resolves to the reviewed findings, or
	 * null when cancelled or failed.
	 */
	async review(
		list: ReviewedFinding[],
		status: FindingReviewStatus,
		note?: string,
		hooks: ReviewHooks = {}
	): Promise<ReviewedFinding[] | null> {
		const targets = list.filter((f) => !!f.fingerprint);
		if (!targets.length) return null;
		if (status === 'accepted' && !hooks.confirmed) {
			const risky = targets.filter(needsAcceptConfirm);
			if (risky.length && !(await this.askAccept(risky))) return null;
		}
		hooks.onconfirmed?.(targets);
		const prior = targets.map((f) => ({ fp: f.fingerprint!, review: f.review }));
		const r = await this.send(
			targets.map((f) => f.fingerprint!),
			status,
			note
		);
		if (!r) return null;
		const what =
			targets.length === 1 ? findingLabel(targets[0].kind) : plural(targets.length, 'finding');
		toasts.push(
			r.judgeTextChanged
				? `${VERB[status]}: ${what} · Judge text updated: grades for this submission are now stale`
				: `${VERB[status]}: ${what}`,
			{
				intent: r.judgeTextChanged ? 'warning' : 'success',
				timeout: 8000,
				action: { label: 'Undo', run: () => this.restore(prior) }
			}
		);
		return targets;
	}

	async restore(prior: { fp: string; review: ReviewedFinding['review'] }[]) {
		// One request per distinct previous (status, note).
		const batches: { status: FindingReviewStatus; note?: string; fps: string[] }[] = [];
		for (const p of prior) {
			const status: FindingReviewStatus = p.review?.status ?? 'open';
			const note = p.review ? p.review.note : undefined;
			const g = batches.find((b) => b.status === status && b.note === note);
			if (g) g.fps.push(p.fp);
			else batches.push({ status, note, fps: [p.fp] });
		}
		for (const g of batches) await this.send(g.fps, g.status, g.note);
	}

	startNote(f: ReviewedFinding, status: Exclude<ReviewState, 'open'>) {
		if (!f.fingerprint) return;
		this.noteFor = { fp: f.fingerprint, status };
		this.noteText = f.review?.note ?? '';
	}

	cancelNote() {
		this.noteFor = null;
	}

	async saveNote(f: ReviewedFinding, hooks: ReviewHooks = {}) {
		if (!this.noteFor) return null;
		const { status } = this.noteFor;
		const note = this.noteText.trim();
		this.noteFor = null;
		return this.review([f], status, note, hooks);
	}

	/** Review menu of one finding; `extra` entries go first. */
	menu(f: ReviewedFinding, extra: MenuEntry[] = []): MenuEntry[] {
		const s = reviewState(f);
		const items: MenuEntry[] = [...extra];
		if (extra.length) items.push({ divider: true });
		if (s !== 'accepted') {
			items.push(
				{
					label: 'Accept',
					icon: 'tick',
					description: ACCEPT_HELP,
					onselect: () => void this.review([f], 'accepted')
				},
				{
					label: 'Accept with note…',
					icon: 'edit',
					tooltip: ACCEPT_HELP,
					onselect: () => this.startNote(f, 'accepted')
				}
			);
		}
		if (s !== 'dismissed') {
			items.push(
				{
					label: 'Dismiss',
					icon: 'ban',
					description: DISMISS_HELP,
					onselect: () => void this.review([f], 'dismissed')
				},
				{
					label: 'Dismiss with note…',
					icon: 'edit',
					tooltip: DISMISS_HELP,
					onselect: () => this.startNote(f, 'dismissed')
				}
			);
		}
		if (s !== 'open') {
			items.push(
				{ divider: true },
				{
					label: f.review?.note ? 'Edit note…' : 'Add note…',
					icon: 'edit',
					onselect: () => this.startNote(f, s)
				},
				{
					label: 'Reopen',
					icon: 'undo',
					description: REOPEN_HELP,
					onselect: () => void this.review([f], 'open')
				}
			);
		}
		return items;
	}
}
