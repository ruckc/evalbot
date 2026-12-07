// Typed fetch wrappers for the EvalBot HTTP API (see docs/ARCHITECTURE.md → HTTP API).
// Every function throws an `ApiError` with a readable message on failure.
// Response shapes are normalised defensively (bare arrays or `{ key: [...] }` wrappers both work).

import type {
	AppSettings,
	AssistantConfig,
	CaptureDecision,
	CaptureSelfTestReport,
	ChatMessage,
	Criterion,
	DiagnosticsSettings,
	GradingSettings,
	ReportSettings,
	SubmissionFit,
	DocumentFile,
	IntegritySettings,
	IntegritySummary,
	DocumentPage,
	EditProposal,
	EvalDocument,
	JudgePersona,
	LlmPayload,
	LlmPurpose,
	LlmRequestLog,
	ModelInfo,
	ProviderConfig,
	ProviderKind,
	PublicJudgeConfig,
	QueueCounts,
	QueueItem,
	PublicProviderConfig,
	ResultsMatrix,
	Rubric,
	RubricChange,
	RubricEdit,
	ReviewedFinding,
	UsageTotals
} from '#lib/types';

/** Review status sent to `POST /api/documents/[id]/findings/review` ('open' reopens). */
export type FindingReviewStatus = 'dismissed' | 'accepted' | 'open';

export class ApiError extends Error {
	status: number;
	constructor(message: string, status: number) {
		super(message);
		this.name = 'ApiError';
		this.status = status;
	}
}

type Fetch = typeof fetch;

async function readError(res: Response): Promise<string> {
	const text = await res.text().catch(() => '');
	if (text) {
		try {
			const j = JSON.parse(text) as { message?: string; error?: string };
			if (j.message || j.error) return String(j.message ?? j.error);
		} catch {
			/* not JSON */
		}
		if (text.length < 400) return text;
	}
	return `${res.status} ${res.statusText || 'Request failed'}`;
}

/** How an uploaded .zip becomes submissions: one submission for the whole archive, or one per file inside it. */
export type ZipMode = 'single' | 'split';

/** Fill in `QueueCounts` defensively (older servers omit `paused`). */
function normalizeCounts(
	c: Partial<QueueCounts> | undefined,
	items: QueueItem[],
	paused = false
): QueueCounts {
	return {
		queued: c?.queued ?? items.filter((i) => i.status === 'queued').length,
		running: c?.running ?? items.filter((i) => i.status === 'running').length,
		paused: c?.paused ?? paused
	};
}

/** `POST /api/queue/cancel` body. */
export type QueueCancelSelector = {
	keys?: string[];
	rubricId?: string;
	documentId?: string;
	criterionId?: string;
	judgeId?: string;
	kind?: QueueItem['kind'];
	all?: boolean;
};

/** `PATCH /api/settings` integrity part: fields merged; `screening` merged field by field. */
export type IntegrityPatch = Partial<Omit<IntegritySettings, 'screening'>> & {
	screening?: Partial<IntegritySettings['screening']>;
};

/** `PATCH /api/settings` body: `assistant` is merged field by field; `providerId: null` clears provider + model. */
export type SettingsPatch = {
	integrity?: IntegrityPatch;
	assistant?: Partial<AssistantConfig>;
	globalConcurrency?: number;
	disagreementThreshold?: number;
	diagnostics?: Partial<DiagnosticsSettings>;
	grading?: Partial<GradingSettings>;
	/** providerId: null clears the report model. */
	report?: Partial<ReportSettings>;
};

/** Multipart POST with upload progress (XHR); resolves to the parsed JSON body. */
function uploadForm(
	url: string,
	fd: FormData,
	onProgress?: (pct: number) => void,
	signal?: AbortSignal
): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const xhr = new XMLHttpRequest();
		xhr.open('POST', url);
		xhr.upload.onprogress = (e) => {
			if (e.lengthComputable) onProgress?.(Math.round((e.loaded / e.total) * 100));
		};
		xhr.onload = () => {
			if (xhr.status >= 200 && xhr.status < 300) {
				try {
					resolve(xhr.responseText ? JSON.parse(xhr.responseText) : undefined);
				} catch {
					resolve(undefined);
				}
			} else {
				let msg = `${xhr.status} ${xhr.statusText || 'Upload failed'}`;
				try {
					const j = JSON.parse(xhr.responseText) as { message?: string; error?: string };
					msg = j.message ?? j.error ?? msg;
				} catch {
					/* keep status text */
				}
				reject(new ApiError(msg, xhr.status));
			}
		};
		xhr.onerror = () => reject(new ApiError('Network error during upload', 0));
		xhr.onabort = () => reject(new ApiError('Upload cancelled', 0));
		signal?.addEventListener('abort', () => xhr.abort());
		xhr.send(fd);
	});
}

async function request<T>(
	method: string,
	url: string,
	body?: unknown,
	f: Fetch = fetch
): Promise<T> {
	let res: Response;
	try {
		res = await f(url, {
			method,
			headers: body === undefined ? undefined : { 'content-type': 'application/json' },
			body: body === undefined ? undefined : JSON.stringify(body)
		});
	} catch (e) {
		throw new ApiError(`Network error: ${e instanceof Error ? e.message : String(e)}`, 0);
	}
	if (!res.ok) throw new ApiError(await readError(res), res.status);
	if (res.status === 204) return undefined as T;
	const text = await res.text();
	return (text ? JSON.parse(text) : undefined) as T;
}

/** Accepts `[...]` or `{ [key]: [...] }`. */
function list<T>(json: unknown, key: string): T[] {
	if (Array.isArray(json)) return json as T[];
	if (json && typeof json === 'object' && Array.isArray((json as Record<string, unknown>)[key]))
		return (json as Record<string, T[]>)[key];
	return [];
}

/** Accepts `obj` or `{ [key]: obj }`. */
function one<T>(json: unknown, key: string): T {
	if (json && typeof json === 'object' && key in json) return (json as Record<string, T>)[key];
	return json as T;
}

/** A submission in `{document}` or bare form (has `id` + `files`), else null. */
function docOf(json: unknown): EvalDocument | null {
	const d = one<unknown>(json, 'document');
	return d && typeof d === 'object' && 'id' in d && 'files' in d ? (d as EvalDocument) : null;
}

/** `{queued: n}` or `{queued: ids[]}` → count; otherwise the fallback. */
function queuedOf(json: unknown, fallback: number): number {
	if (json && typeof json === 'object' && 'queued' in json) {
		if (Array.isArray(json.queued)) return json.queued.length;
		const n = Number(json.queued);
		return Number.isFinite(n) ? n : fallback;
	}
	return fallback;
}

// ---------- activity (LLM request log) ----------

/** Filters shared by `GET /api/activity` and `/api/activity/summary`. Empty values are omitted. */
export interface ActivityFilters {
	/** Includes 'screen' (prompt-injection screening). */
	purpose?: LlmPurpose | '';
	providerId?: string;
	judgeId?: string;
	rubricId?: string;
	status?: LlmRequestLog['status'] | '';
	documentId?: string;
	criterionId?: string;
	/** ISO timestamps. */
	since?: string;
	until?: string;
	/** Only requests with captured raw HTTP exchanges (`payloadCount > 0`). Sent as `hasPayloads=1`. */
	hasPayloads?: boolean;
}

/** A request row; the server may resolve names for its ids. */
export type ActivityRequest = LlmRequestLog & {
	rubricName?: string | null;
	documentName?: string | null;
	criterionTitle?: string | null;
};

/** `GET /api/activity/stats/payloads`: storage used by captured raw exchanges. */
export type PayloadStats = {
	/** Captured exchanges (attempts). */
	count: number;
	compressedBytes: number;
	/** Distinct requests with at least one captured exchange. */
	requests: number;
};

export type ActivityPage = { requests: ActivityRequest[]; nextCursor: string | null };

export type ActivitySummary = {
	totals: UsageTotals;
	byProvider: ({ providerId: string | null; providerLabel: string; model: string } & UsageTotals)[];
	byJudge: ({ judgeId: string | null; judgeLabel: string | null } & UsageTotals)[];
	byPurpose: ({ purpose: LlmPurpose } & UsageTotals)[];
	byDay: ({ day: string } & UsageTotals)[];
};

const EMPTY_TOTALS: UsageTotals = {
	requests: 0,
	errors: 0,
	inputTokens: 0,
	outputTokens: 0,
	cachedInputTokens: 0,
	reasoningTokens: 0,
	durationMs: 0
};

function activityQuery(
	filters: ActivityFilters,
	extra: Record<string, string | number | null | undefined> = {}
) {
	const q = new URLSearchParams();
	for (const [k, v] of Object.entries({ ...filters, ...extra })) {
		if (v === true) q.set(k, '1');
		else if (v !== undefined && v !== null && v !== '' && v !== false) q.set(k, String(v));
	}
	const s = q.toString();
	return s ? `?${s}` : '';
}

export function errorMessage(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

// ---------- providers, judges & settings ----------

export interface ProviderInput {
	label: string;
	kind: ProviderKind;
	baseUrl?: string | null;
	apiKey?: string | null;
	/** Max parallel calls shared by every judge using the provider. */
	maxConcurrency?: number;
	/** openai-compatible only: how structured (JSON) output is requested. */
	structuredOutput?: StructuredOutputMode;
	/** Document budget in characters; null = env / kind default. */
	maxDocChars?: number | null;
}

export type StructuredOutputMode = ProviderConfig['structuredOutput'];

export interface ProviderPatch {
	structuredOutput?: StructuredOutputMode;
	label?: string;
	baseUrl?: string | null;
	maxConcurrency?: number;
	/** null clears it (env / kind default). */
	maxDocChars?: number | null;
	/** `null` clears the stored key; omitted keeps it. */
	apiKey?: string | null;
	exposedModels?: string[];
}

export interface JudgeInput {
	label: string;
	providerId: string;
	model: string;
	enabled?: boolean;
	temperature?: number;
	persona?: JudgePersona;
}

export type JudgePatch = Partial<JudgeInput>;

export interface JudgeUpdateResult {
	judge: PublicJudgeConfig;
	/** Already-graded cells this change made outdated. */
	staleCells: number;
}

export interface ConnectResult {
	ok: boolean;
	latencyMs: number;
	provider: PublicProviderConfig;
	error?: string;
}

export interface ProviderTestResult {
	ok: boolean;
	latencyMs: number;
	models?: ModelInfo[];
	error?: string;
}

const pid = (id: string) => `/api/providers/${encodeURIComponent(id)}`;

export const api = {
	// providers
	async listProviders(f?: Fetch) {
		return list<PublicProviderConfig>(
			await request('GET', '/api/providers', undefined, f),
			'providers'
		);
	},
	async getProvider(id: string, f?: Fetch) {
		return one<PublicProviderConfig>(await request('GET', pid(id), undefined, f), 'provider');
	},
	async createProvider(input: ProviderInput) {
		return one<PublicProviderConfig>(await request('POST', '/api/providers', input), 'provider');
	},
	async updateProvider(id: string, patch: ProviderPatch) {
		return one<PublicProviderConfig>(await request('PATCH', pid(id), patch), 'provider');
	},
	async deleteProvider(id: string) {
		await request('DELETE', pid(id));
	},
	/** Connects, fetches and stores the provider's model list. */
	async connectProvider(id: string) {
		return request<ConnectResult>('POST', `${pid(id)}/connect`);
	},
	/** Checks an unsaved draft provider without storing anything. */
	async testProviderDraft(input: { kind: ProviderKind; baseUrl?: string | null; apiKey?: string }) {
		return request<ProviderTestResult>('POST', '/api/providers/test', input);
	},

	// judges
	async listJudges(f?: Fetch) {
		return list<PublicJudgeConfig>(await request('GET', '/api/judges', undefined, f), 'judges');
	},
	async createJudge(input: JudgeInput) {
		return one<PublicJudgeConfig>(await request('POST', '/api/judges', input), 'judge');
	},
	async updateJudge(id: string, patch: JudgePatch): Promise<JudgeUpdateResult> {
		const json = await request<unknown>('PATCH', `/api/judges/${encodeURIComponent(id)}`, patch);
		const staleCells =
			json && typeof json === 'object' && 'staleCells' in json ? Number(json.staleCells) || 0 : 0;
		return { judge: one<PublicJudgeConfig>(json, 'judge'), staleCells };
	},
	/** Copies a judge (label "… (copy)"). */
	async duplicateJudge(id: string) {
		return one<PublicJudgeConfig>(
			await request('POST', `/api/judges/${encodeURIComponent(id)}/duplicate`),
			'judge'
		);
	},
	async deleteJudge(id: string) {
		await request('DELETE', `/api/judges/${encodeURIComponent(id)}`);
	},
	async getSettings(f?: Fetch) {
		return one<AppSettings>(await request('GET', '/api/settings', undefined, f), 'settings');
	},
	async updateSettings(patch: SettingsPatch) {
		return one<AppSettings>(await request('PATCH', '/api/settings', patch), 'settings');
	},

	// rubrics
	async listRubrics(f?: Fetch) {
		return list<Rubric>(await request('GET', '/api/rubrics', undefined, f), 'rubrics');
	},
	async createRubric(input: { name: string; description?: string; context?: string }) {
		return one<Rubric>(await request('POST', '/api/rubrics', input), 'rubric');
	},
	/** GET /api/rubrics/[id]: normalised to `{ rubric, criteria }`. */
	async getRubric(id: string, f?: Fetch): Promise<{ rubric: Rubric; criteria: Criterion[] }> {
		const json = await request<Record<string, unknown>>(
			'GET',
			`/api/rubrics/${encodeURIComponent(id)}`,
			undefined,
			f
		);
		const rubric = (json.rubric ?? json) as Rubric;
		const criteria = (json.criteria ?? (rubric as unknown as Record<string, unknown>).criteria) as
			Criterion[] | undefined;
		if (criteria) return { rubric, criteria };
		// Fallback: the results matrix always carries the criteria.
		const matrix = await api.results(id, f);
		return { rubric, criteria: matrix.criteria };
	},
	async deleteRubric(id: string) {
		await request('DELETE', `/api/rubrics/${encodeURIComponent(id)}`);
	},
	async importRubric(json: unknown) {
		return one<Rubric>(await request('POST', '/api/rubrics/import', json), 'rubric');
	},
	async applyEdits(rubricId: string, edits: RubricEdit[], summary: string) {
		return request<{
			rubric?: Rubric;
			criteria?: Criterion[];
			change?: RubricChange;
			affectedCriterionIds: string[];
			/** Ids of criteria created by add_criterion / clone_criterion edits, in order. */
			createdCriterionIds?: string[];
		}>('POST', `/api/rubrics/${encodeURIComponent(rubricId)}/edits`, { edits, summary });
	},
	async compile(rubricId: string, criterionIds?: string[]) {
		return request<unknown>(
			'POST',
			`/api/rubrics/${encodeURIComponent(rubricId)}/compile`,
			criterionIds ? { criterionIds } : {}
		);
	},
	async listChanges(rubricId: string, f?: Fetch) {
		return list<RubricChange>(
			await request('GET', `/api/rubrics/${encodeURIComponent(rubricId)}/changes`, undefined, f),
			'changes'
		);
	},

	// documents
	async listDocuments(rubricId: string, f?: Fetch) {
		return list<EvalDocument>(
			await request('GET', `/api/rubrics/${encodeURIComponent(rubricId)}/documents`, undefined, f),
			'documents'
		);
	},
	/**
	 * Multipart upload (field "files": PDFs, Word .docx files and/or .zip archives) with upload progress.
	 * Resolves to the submissions created: one per PDF/DOCX, and per zip one (`zipMode: 'single'`,
	 * default) or one per file inside it (`'split'`).
	 */
	async uploadDocuments(
		rubricId: string,
		files: File[],
		onProgress?: (pct: number) => void,
		signal?: AbortSignal,
		zipMode: ZipMode = 'single'
	): Promise<EvalDocument[]> {
		const fd = new FormData();
		for (const file of files) fd.append('files', file, file.name);
		fd.append('zipMode', zipMode);
		const json = await uploadForm(
			`/api/rubrics/${encodeURIComponent(rubricId)}/documents`,
			fd,
			onProgress,
			signal
		);
		return list<EvalDocument>(json ?? [], 'documents');
	},
	/**
	 * `POST /api/documents/[id]/files`: adds PDF/DOCX files (or the files inside a .zip) to an existing
	 * submission. Duplicates and unsupported entries come back in `document.skipped`.
	 */
	async addDocumentFiles(
		id: string,
		files: File[],
		onProgress?: (pct: number) => void,
		signal?: AbortSignal
	): Promise<{
		document: EvalDocument;
		added: DocumentFile[];
		/** Entries of this upload that were skipped (duplicates, unsupported…), when the server reports them. */
		skipped?: { path: string; reason: string }[];
	}> {
		const fd = new FormData();
		for (const file of files) fd.append('files', file, file.name);
		const json = (await uploadForm(
			`/api/documents/${encodeURIComponent(id)}/files`,
			fd,
			onProgress,
			signal
		)) as {
			document: EvalDocument;
			added?: DocumentFile[];
			skipped?: { path: string; reason: string }[];
		};
		return { document: json.document, added: json.added ?? [], skipped: json.skipped };
	},
	/** Re-runs ingest of the skipped entries of the kept original archive (409 when it wasn't kept). */
	async reprocessDocument(id: string) {
		const r = await request<{
			document: EvalDocument;
			added?: DocumentFile[];
			stillSkipped?: number;
		}>('POST', `/api/documents/${encodeURIComponent(id)}/reprocess`);
		return {
			document: r.document,
			added: r.added ?? [],
			stillSkipped: r.stillSkipped ?? r.document.skipped?.length ?? 0
		};
	},
	/** Removes one file from a submission (409 if it's the last one). */
	async deleteDocumentFile(id: string, fileId: string) {
		return one<EvalDocument>(
			await request(
				'DELETE',
				`/api/documents/${encodeURIComponent(id)}/files/${encodeURIComponent(fileId)}`
			),
			'document'
		);
	},
	async deleteDocument(id: string) {
		await request('DELETE', `/api/documents/${encodeURIComponent(id)}`);
	},
	async documentPages(id: string) {
		return list<DocumentPage>(
			await request('GET', `/api/documents/${encodeURIComponent(id)}/pages`),
			'pages'
		);
	},
	/** First file of a submission (legacy single-PDF URL). */
	documentFileUrl(id: string) {
		return `/api/documents/${encodeURIComponent(id)}/file`;
	},
	/**
	 * One file of a submission: PDFs are served inline (`page`, 1-based within the file, adds
	 * `#page=N`); DOCX files are served as a download (no page anchor).
	 */
	documentFilePageUrl(id: string, fileId: string, page?: number | null) {
		const base = `/api/documents/${encodeURIComponent(id)}/files/${encodeURIComponent(fileId)}`;
		return page ? `${base}#page=${page}` : base;
	},

	// document integrity
	/** GET /api/documents/[id]/findings (optionally one file's); each finding carries its review (null = open). */
	async documentFindings(id: string, fileId?: string, f?: Fetch): Promise<ReviewedFinding[]> {
		const qs = fileId ? `?fileId=${encodeURIComponent(fileId)}` : '';
		return list<ReviewedFinding>(
			await request('GET', `/api/documents/${encodeURIComponent(id)}/findings${qs}`, undefined, f),
			'findings'
		).map((x) => ({ ...x, review: x.review ?? null }));
	},
	/**
	 * POST /api/documents/[id]/findings/review — accepts, dismisses or reopens ('open') findings by
	 * fingerprint. Accepting sends the finding's text to the judges as ordinary text; dismissing only
	 * hides the alert. Resolves to all of the submission's findings and its summary (counts open findings only).
	 */
	async reviewFindings(
		id: string,
		body: { fingerprints: string[]; status: FindingReviewStatus; note?: string }
	): Promise<{
		findings: ReviewedFinding[] | null;
		summary: IntegritySummary | null;
		/** True when the judge-facing text changed (accepting includes the text; grades become stale). */
		judgeTextChanged: boolean;
	}> {
		const json = await request<unknown>(
			'POST',
			`/api/documents/${encodeURIComponent(id)}/findings/review`,
			body
		);
		const o = json && typeof json === 'object' ? (json as Record<string, unknown>) : {};
		const findings = Array.isArray(o.findings)
			? (o.findings as ReviewedFinding[]).map((x) => ({ ...x, review: x.review ?? null }))
			: null;
		const summary =
			o.summary && typeof o.summary === 'object' ? (o.summary as IntegritySummary) : null;
		return { findings, summary, judgeTextChanged: o.judgeTextChanged === true };
	},
	/** POST /api/documents/[id]/rescan — re-runs the integrity scan; resolves to the updated submission when returned. */
	async rescanDocument(id: string): Promise<EvalDocument | null> {
		const json = await request<unknown>('POST', `/api/documents/${encodeURIComponent(id)}/rescan`);
		return docOf(json);
	},
	/** POST /api/documents/[id]/screen — queues LLM prompt-injection screening of one submission. */
	async screenDocument(id: string): Promise<{ queued: number; document: EvalDocument | null }> {
		const json = await request<unknown>('POST', `/api/documents/${encodeURIComponent(id)}/screen`);
		return { queued: queuedOf(json, 1), document: docOf(json) };
	},
	/** POST /api/rubrics/[id]/screen — queues screening of every submission of a rubric. */
	async screenRubric(rubricId: string): Promise<{ queued: number }> {
		const json = await request<unknown>(
			'POST',
			`/api/rubrics/${encodeURIComponent(rubricId)}/screen`
		);
		return { queued: queuedOf(json, 0) };
	},

	// results & grading
	async results(rubricId: string, f?: Fetch) {
		return request<ResultsMatrix>(
			'GET',
			`/api/rubrics/${encodeURIComponent(rubricId)}/results`,
			undefined,
			f
		);
	},
	async grade(
		rubricId: string,
		opts: {
			documentIds?: string[];
			criterionIds?: string[];
			judgeIds?: string[];
			onlyStale?: boolean;
		} = {}
	) {
		// tooLarge: submissions over some judges' document budget, not queued for those judges.
		return request<{ queued: number; tooLarge: SubmissionFit[] }>(
			'POST',
			`/api/rubrics/${encodeURIComponent(rubricId)}/grade`,
			opts
		);
	},
	async cancelGrading(rubricId: string) {
		await request('POST', `/api/rubrics/${encodeURIComponent(rubricId)}/grade/cancel`);
	},
	/**
	 * Download URL. PDF: `report` 'summary' (default, one page per submission × criterion) or
	 * 'detailed'; `documentId` limits it to that submission.
	 */
	exportUrl(
		rubricId: string,
		format: 'csv' | 'json' | 'pdf',
		opts: { documentId?: string; report?: 'summary' | 'detailed' } = {}
	) {
		const q = new URLSearchParams({ format });
		if (opts.report) q.set('report', opts.report);
		if (opts.documentId) q.set('documentId', opts.documentId);
		return `/api/rubrics/${encodeURIComponent(rubricId)}/export?${q}`;
	},
	eventsUrl(rubricId: string) {
		return `/api/rubrics/${encodeURIComponent(rubricId)}/events`;
	},

	// chat
	/** GET /api/rubrics/[id]/chat: normalised to `{ messages, proposals }`. */
	async chatHistory(
		rubricId: string,
		f?: Fetch
	): Promise<{ messages: ChatMessage[]; proposals: EditProposal[] }> {
		const json = await request<unknown>(
			'GET',
			`/api/rubrics/${encodeURIComponent(rubricId)}/chat`,
			undefined,
			f
		);
		return {
			messages: list<ChatMessage>(json, 'messages'),
			proposals: list<EditProposal>(json, 'proposals')
		};
	},
	async sendChat(rubricId: string, text: string) {
		return request<{ ok?: boolean; messageId?: string }>(
			'POST',
			`/api/rubrics/${encodeURIComponent(rubricId)}/chat`,
			{ text }
		);
	},
	async applyProposal(id: string) {
		return request<{ affectedCriterionIds: string[]; regradeQueued: number }>(
			'POST',
			`/api/proposals/${encodeURIComponent(id)}/apply`
		);
	},
	async rejectProposal(id: string) {
		await request('POST', `/api/proposals/${encodeURIComponent(id)}/reject`);
	},

	// activity
	/** GET /api/activity — newest first; pass `nextCursor` back as `before` for the next page. */
	async listActivity(
		filters: ActivityFilters,
		opts: { limit?: number; before?: string | null } = {},
		f?: Fetch
	): Promise<ActivityPage> {
		const json = await request<unknown>(
			'GET',
			`/api/activity${activityQuery(filters, { limit: opts.limit, before: opts.before })}`,
			undefined,
			f
		);
		const next =
			json && typeof json === 'object' && 'nextCursor' in json
				? ((json as { nextCursor: string | null }).nextCursor ?? null)
				: null;
		return { requests: list<ActivityRequest>(json, 'requests'), nextCursor: next };
	},
	async activitySummary(filters: ActivityFilters, f?: Fetch): Promise<ActivitySummary> {
		const json = await request<Partial<ActivitySummary> | undefined>(
			'GET',
			`/api/activity/summary${activityQuery(filters, { tzOffset: -new Date().getTimezoneOffset() })}`,
			undefined,
			f
		);
		return {
			totals: { ...EMPTY_TOTALS, ...(json?.totals ?? {}) },
			byProvider: json?.byProvider ?? [],
			byJudge: json?.byJudge ?? [],
			byPurpose: json?.byPurpose ?? [],
			byDay: json?.byDay ?? []
		};
	},
	async clearActivity() {
		await request('DELETE', '/api/activity');
	},
	activityEventsUrl() {
		return '/api/activity/events';
	},
	// pending work (Activity → Pending)
	/** GET /api/queue — queued + running grading/compile work. */
	async queue(f?: Fetch): Promise<{ items: QueueItem[]; counts: QueueCounts }> {
		const json = await request<{ items?: QueueItem[]; counts?: QueueCounts }>(
			'GET',
			'/api/queue',
			undefined,
			f
		);
		const items = list<QueueItem>(json, 'items').map((i) => ({
			...i,
			interruptions: i.interruptions ?? 0
		}));
		return {
			items,
			counts: normalizeCounts(json?.counts, items)
		};
	},
	/** POST /api/queue/pause — no new work starts; running work finishes. Persisted across restarts. */
	async pauseQueue(): Promise<{ counts: QueueCounts }> {
		const r = await request<{ counts?: QueueCounts }>('POST', '/api/queue/pause', {});
		return { counts: normalizeCounts(r?.counts, [], true) };
	},
	/** POST /api/queue/resume — queued work starts again. */
	async resumeQueue(): Promise<{ counts: QueueCounts }> {
		const r = await request<{ counts?: QueueCounts }>('POST', '/api/queue/resume', {});
		return { counts: normalizeCounts(r?.counts, [], false) };
	},
	/** POST /api/queue/cancel — every given filter narrows the selection; `all: true` cancels everything. */
	async cancelQueue(sel: QueueCancelSelector) {
		const r = await request<{ cancelled?: number }>('POST', '/api/queue/cancel', sel);
		return { cancelled: r?.cancelled ?? 0 };
	},
	/** GET /api/activity/[id] */
	async getActivityRequest(id: string, f?: Fetch) {
		return one<ActivityRequest>(
			await request('GET', `/api/activity/${encodeURIComponent(id)}`, undefined, f),
			'request'
		);
	},
	/** GET /api/activity/[id]/payloads — captured HTTP exchanges, in attempt order. */
	async listPayloads(id: string, f?: Fetch) {
		const json = await request<unknown>(
			'GET',
			`/api/activity/${encodeURIComponent(id)}/payloads`,
			undefined,
			f
		);
		return list<LlmPayload>(json, 'payloads').toSorted((a, b) => a.attempt - b.attempt);
	},
	/** JSON debug bundle (request row + every captured exchange), served as an attachment. */
	bundleUrl(id: string) {
		return `/api/activity/${encodeURIComponent(id)}/bundle`;
	},
	async payloadStats(f?: Fetch): Promise<PayloadStats> {
		const json = await request<Partial<PayloadStats> | undefined>(
			'GET',
			'/api/activity/stats/payloads',
			undefined,
			f
		);
		return {
			count: json?.count ?? 0,
			compressedBytes: json?.compressedBytes ?? 0,
			requests: json?.requests ?? 0
		};
	},
	/** DELETE /api/activity/payloads — drops every captured exchange (the request log stays). */
	async purgePayloads() {
		await request('DELETE', '/api/activity/payloads');
	},
	/** GET /api/activity/capture-log — in-memory capture decisions (last 200), newest first. */
	async captureLog(f?: Fetch): Promise<CaptureDecision[]> {
		return list<CaptureDecision>(
			await request('GET', '/api/activity/capture-log', undefined, f),
			'decisions'
		);
	},
	/** POST /api/diagnostics/capture-test — one real call with capture forced on; step report. */
	async captureSelfTest(providerId: string): Promise<CaptureSelfTestReport> {
		const json = await request<Partial<CaptureSelfTestReport> | undefined>(
			'POST',
			'/api/diagnostics/capture-test',
			{ providerId }
		);
		return { ok: !!json?.ok, requestId: json?.requestId ?? null, steps: json?.steps ?? [] };
	}
};
