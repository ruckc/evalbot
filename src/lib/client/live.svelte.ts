// Live workspace state for one rubric: loads everything once, then keeps it current from the
// SSE stream at /api/rubrics/[id]/events (with reconnect + resync on reconnect).
//
// Grade events patch the affected matrix cell immediately (cheap client recompute of the mean /
// pending / disagreement flags) and schedule a debounced refetch of /results, which stays the
// source of truth for stale flags and document totals.

import { getContext, setContext } from 'svelte';
import { api, errorMessage } from './api';
import { integrityOf } from './integrity';
import type {
	CellAggregate,
	ChatMessage,
	Criterion,
	EditProposal,
	EvalDocument,
	Grade,
	IntegritySettings,
	IntegritySummary,
	LiveEvent,
	PublicJudgeConfig,
	ResultsMatrix,
	Rubric
} from '#lib/types';

export type QueueState = { queued: number; running: number; done: number; failed: number };

const RESULTS_DEBOUNCE_MS = 800;
const CRITERIA_DEBOUNCE_MS = 300;

function upsert<T extends { id: string }>(arr: T[], item: T): T[] {
	const i = arr.findIndex((x) => x.id === item.id);
	if (i === -1) return [...arr, item];
	const next = arr.slice();
	next[i] = item;
	return next;
}

function recomputeCell(
	cell: CellAggregate,
	criterion: Criterion | undefined,
	disagreementThreshold: number
): CellAggregate {
	const done = cell.grades.filter((g) => g.status === 'done' && g.score !== null);
	const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
	const meanScore = mean(done.map((g) => g.score as number));
	const norms = done.filter((g) => g.normalized !== null).map((g) => g.normalized as number);
	const meanNormalized = mean(norms);
	let std: number | null = null;
	if (norms.length >= 2 && meanNormalized !== null) {
		std = Math.sqrt(norms.reduce((a, x) => a + (x - meanNormalized) ** 2, 0) / norms.length);
	}
	return {
		...cell,
		meanScore,
		meanNormalized,
		stdDevNormalized: std,
		disagreement: std !== null && std > disagreementThreshold,
		pending: cell.grades.some((g) => g.status === 'queued' || g.status === 'running'),
		stale: criterion ? done.some((g) => g.criterionHash !== criterion.hash) : cell.stale
	};
}

export class RubricLive {
	readonly id: string;

	rubric = $state<Rubric | null>(null);
	criteria = $state<Criterion[]>([]);
	documents = $state<EvalDocument[]>([]);
	judges = $state<PublicJudgeConfig[]>([]);
	matrix = $state<ResultsMatrix | null>(null);
	queue = $state<QueueState>({ queued: 0, running: 0, done: 0, failed: 0 });
	disagreementThreshold = $state(0.15);
	/** The chat assistant has a provider and model (Settings → Assistant). */
	assistantConfigured = $state(false);
	/** Document-integrity settings (hidden-text policy, AI screening); null until loaded. */
	integrity = $state<IntegritySettings | null>(null);

	messages = $state<ChatMessage[]>([]);
	proposals = $state<Record<string, EditProposal>>({});
	/** Streaming assistant text keyed by messageId (until the final chat-message arrives). */
	streaming = $state<Record<string, string>>({});
	/** A chat turn is in flight. */
	chatBusy = $state(false);

	loading = $state(true);
	error = $state<string | null>(null);
	connected = $state(false);

	#es: EventSource | null = null;
	#stopped = false;
	#retry = 0;
	#retryTimer: ReturnType<typeof setTimeout> | null = null;
	#resultsTimer: ReturnType<typeof setTimeout> | null = null;
	#criteriaTimer: ReturnType<typeof setTimeout> | null = null;
	#hadConnection = false;

	constructor(id: string) {
		this.id = id;
	}

	start() {
		this.#stopped = false;
		void this.loadAll();
		this.#connect();
	}

	stop() {
		this.#stopped = true;
		this.#es?.close();
		this.#es = null;
		for (const t of [this.#retryTimer, this.#resultsTimer, this.#criteriaTimer]) {
			if (t) clearTimeout(t);
		}
		this.connected = false;
	}

	// ---------- loading ----------

	async loadAll() {
		this.error = null;
		try {
			const [r, docs, judges, settings] = await Promise.all([
				api.getRubric(this.id),
				api.listDocuments(this.id),
				api.listJudges(),
				api.getSettings().catch(() => null)
			]);
			this.rubric = r.rubric;
			this.criteria = r.criteria;
			this.documents = docs;
			this.judges = judges;
			if (settings) {
				this.disagreementThreshold = settings.disagreementThreshold;
				this.assistantConfigured = !!(settings.assistant?.providerId && settings.assistant?.model);
				this.integrity = integrityOf(settings);
			}
		} catch (e) {
			this.error = errorMessage(e);
		} finally {
			this.loading = false;
		}
		await Promise.all([this.refreshResults(), this.refreshChat()]);
	}

	/** Re-reads the app settings this workspace depends on (they can change on the Settings page). */
	async refreshSettings() {
		try {
			const s = await api.getSettings();
			this.disagreementThreshold = s.disagreementThreshold;
			this.assistantConfigured = !!(s.assistant?.providerId && s.assistant?.model);
			this.integrity = integrityOf(s);
		} catch (e) {
			console.warn('settings refresh failed', e);
		}
	}

	async refreshCriteria() {
		try {
			const r = await api.getRubric(this.id);
			this.rubric = r.rubric;
			this.criteria = r.criteria;
		} catch (e) {
			console.warn('criteria refresh failed', e);
		}
	}

	async refreshDocuments() {
		try {
			this.documents = await api.listDocuments(this.id);
		} catch (e) {
			console.warn('documents refresh failed', e);
		}
	}

	/**
	 * Updates a submission's integrity summary after a finding review (counts cover open findings), from
	 * the Integrity tab or the document viewer; the `document` event that follows brings the rest.
	 */
	putIntegrity(id: string, integrity: IntegritySummary) {
		this.documents = this.documents.map((x) => (x.id === id ? { ...x, integrity } : x));
	}

	async refreshResults() {
		try {
			const m = await api.results(this.id);
			this.matrix = m;
			this.judges = m.judges;
		} catch (e) {
			console.warn('results refresh failed', e);
		}
	}

	async refreshChat() {
		try {
			const h = await api.chatHistory(this.id);
			this.messages = h.messages;
			const props: Record<string, EditProposal> = { ...this.proposals };
			for (const p of h.proposals) props[p.id] = p;
			this.proposals = props;
			const last = h.messages.at(-1);
			if (last?.role === 'assistant') this.chatBusy = false;
		} catch (e) {
			console.warn('chat refresh failed', e);
		}
	}

	scheduleResults(ms = RESULTS_DEBOUNCE_MS) {
		if (this.#resultsTimer) clearTimeout(this.#resultsTimer);
		this.#resultsTimer = setTimeout(() => {
			this.#resultsTimer = null;
			void this.refreshResults();
		}, ms);
	}

	scheduleCriteria() {
		if (this.#criteriaTimer) clearTimeout(this.#criteriaTimer);
		this.#criteriaTimer = setTimeout(() => {
			this.#criteriaTimer = null;
			void this.refreshCriteria();
		}, CRITERIA_DEBOUNCE_MS);
	}

	// ---------- SSE ----------

	#connect() {
		if (this.#stopped) return;
		const es = new EventSource(api.eventsUrl(this.id));
		this.#es = es;
		es.onopen = () => {
			this.connected = true;
			this.#retry = 0;
			// Anything may have happened while we were away: resync.
			if (this.#hadConnection) void this.loadAll();
			this.#hadConnection = true;
		};
		es.onmessage = (msg: MessageEvent<string>) => {
			if (!msg.data) return;
			try {
				this.apply(JSON.parse(msg.data) as LiveEvent);
			} catch (e) {
				console.warn('bad live event', e, msg.data);
			}
		};
		es.onerror = () => {
			this.connected = false;
			// The browser retries by itself unless the stream is CLOSED (e.g. non-200 response).
			if (es.readyState === EventSource.CLOSED) {
				es.close();
				if (this.#stopped) return;
				const delay = Math.min(30_000, 1000 * 2 ** this.#retry++);
				this.#retryTimer = setTimeout(() => this.#connect(), delay);
			}
		};
	}

	apply(e: LiveEvent) {
		switch (e.type) {
			case 'grade':
				this.#applyGrade(e.grade);
				break;
			case 'queue':
				this.queue = { queued: e.queued, running: e.running, done: e.done, failed: e.failed };
				if (e.queued === 0 && e.running === 0) this.scheduleResults(200);
				break;
			case 'criterion':
				this.criteria = upsert(this.criteria, e.criterion);
				if (this.matrix) {
					this.matrix = { ...this.matrix, criteria: upsert(this.matrix.criteria, e.criterion) };
				}
				this.scheduleResults();
				break;
			case 'document':
				this.documents = upsert(this.documents, e.document);
				this.scheduleResults();
				break;
			case 'rubric':
				this.rubric = e.rubric;
				// Criteria may have been added/removed in the same change.
				this.scheduleCriteria();
				this.scheduleResults();
				break;
			case 'chat-delta':
				this.chatBusy = true;
				this.streaming = {
					...this.streaming,
					[e.messageId]: (this.streaming[e.messageId] ?? '') + e.delta
				};
				break;
			case 'chat-message':
				this.#applyMessage(e.message);
				break;
			case 'proposal':
				this.proposals = { ...this.proposals, [e.proposal.id]: e.proposal };
				break;
		}
	}

	#applyMessage(m: ChatMessage) {
		let msgs = this.messages;
		if (m.role === 'user') {
			// Replace the optimistic copy.
			const tmp = msgs.findIndex((x) => x.id.startsWith('tmp-') && x.content === m.content);
			if (tmp !== -1) msgs = msgs.filter((_, i) => i !== tmp);
		}
		this.messages = upsert(msgs, m);
		if (m.role === 'assistant') {
			const s = { ...this.streaming };
			delete s[m.id];
			this.streaming = s;
			this.chatBusy = false;
		}
	}

	#applyGrade(g: Grade) {
		const m = this.matrix;
		if (!m) {
			this.scheduleResults();
			return;
		}
		const criterion = m.criteria.find((c) => c.id === g.criterionId);
		const idx = m.cells.findIndex(
			(c) => c.documentId === g.documentId && c.criterionId === g.criterionId
		);
		const base: CellAggregate =
			idx === -1
				? {
						documentId: g.documentId,
						criterionId: g.criterionId,
						grades: [],
						meanScore: null,
						meanNormalized: null,
						stdDevNormalized: null,
						disagreement: false,
						stale: false,
						pending: false
					}
				: m.cells[idx];
		const grades = base.grades.filter((x) => x.judgeId !== g.judgeId);
		grades.push(g);
		const cell = recomputeCell({ ...base, grades }, criterion, this.disagreementThreshold);
		const cells = m.cells.slice();
		if (idx === -1) cells.push(cell);
		else cells[idx] = cell;
		this.matrix = { ...m, cells };
		if (g.status === 'done' || g.status === 'error') this.scheduleResults();
	}

	// ---------- chat ----------

	async sendChat(text: string) {
		const tmp: ChatMessage = {
			id: `tmp-${Date.now()}`,
			rubricId: this.id,
			role: 'user',
			content: text,
			proposalIds: [],
			questions: [],
			// eslint-disable-next-line svelte/prefer-svelte-reactivity -- not reactive, formatted once
			createdAt: new Date().toISOString()
		};
		this.messages = [...this.messages, tmp];
		this.chatBusy = true;
		try {
			await api.sendChat(this.id, text);
		} catch (e) {
			this.chatBusy = false;
			this.messages = this.messages.filter((m) => m.id !== tmp.id);
			throw e;
		}
	}

	// ---------- derived helpers ----------

	cell(documentId: string, criterionId: string): CellAggregate | undefined {
		return this.matrix?.cells.find(
			(c) => c.documentId === documentId && c.criterionId === criterionId
		);
	}

	judgeLabel(id: string): string {
		return this.judges.find((j) => j.id === id)?.label ?? 'Unknown judge';
	}

	criterionTitle(id: string): string {
		return this.criteria.find((c) => c.id === id)?.title ?? 'Removed criterion';
	}
}

const KEY = Symbol('rubric-live');

export function setRubricLive(live: () => RubricLive) {
	setContext(KEY, live);
}

/** Returns a getter (the instance is replaced when the route's rubric id changes). */
export function getRubricLive(): () => RubricLive {
	return getContext<() => RubricLive>(KEY);
}
