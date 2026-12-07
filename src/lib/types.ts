// Shared domain types used by both server and client code.
// This file is the contract between the server, engine and UI layers — change it deliberately.
import type { HiddenTextPolicy, IntegritySummary } from '@evalbot/integrity';

export type ProviderKind = 'anthropic' | 'openai' | 'gemini' | 'openai-compatible';

/** Metadata for one model a provider reports. */
export interface ModelInfo {
	id: string;
	displayName: string | null;
	/** Context window in tokens when the provider reports it. */
	contextWindow: number | null;
}

/**
 * A connection to an LLM service (API endpoint + credentials). The user connects it, the app lists the
 * models it offers, and the user chooses which of those models to expose for judges.
 */
export interface ProviderConfig {
	id: string;
	label: string; // e.g. "Anthropic", "Ollama on Windows host"
	kind: ProviderKind;
	baseUrl: string | null; // required for openai-compatible, optional override otherwise
	/** API key stored locally. Never sent to the client. */
	apiKey: string | null;
	/** Last model listing fetched from the provider (cached; refreshed on Connect / Refresh). */
	availableModels: ModelInfo[];
	/** Model ids the user chose to make selectable for judges. Subset of availableModels ids (may include ids added manually). */
	exposedModels: string[];
	/**
	 * How structured (JSON) output is requested. Only meaningful for 'openai-compatible' (hosted
	 * providers always use their native strict schema support).
	 * - 'auto': json_schema+strict first, stepping down to json_object, then schema-in-prompt, only when
	 *   the server clearly rejects the mode (never on 429/5xx/timeouts); step-downs expire after a while.
	 * - 'json_schema': always response_format json_schema with strict=true; never degrade.
	 * - 'json_object': response_format json_object + schema in the prompt.
	 * - 'prompt': no response_format; schema in the prompt only.
	 */
	structuredOutput: 'auto' | 'json_schema' | 'json_object' | 'prompt';
	/**
	 * Max parallel LLM calls to this provider, shared by ALL judges (and compile/chat calls) that use it.
	 * Default 4 for hosted APIs, 1 for openai-compatible (local GPU).
	 */
	maxConcurrency: number;
	/**
	 * Largest submission text sent to this provider's judges, in characters (~4 per token); longer
	 * submissions are cut at the end. null: EVALBOT_MAX_DOC_CHARS_<KIND> if set, else the kind's default
	 * (90,000 for openai-compatible). Set it from the model's context window, minus output and prompts.
	 */
	maxDocChars: number | null;
	status: 'unknown' | 'connected' | 'error';
	lastError: string | null;
	modelsFetchedAt: string | null;
	createdAt: string;
}

export type PublicProviderConfig = Omit<ProviderConfig, 'apiKey'> & {
	hasApiKey: boolean;
	/** true when no key is stored but the provider's env var is set. */
	usesEnvKey: boolean;
	/** Number of judges using this provider. */
	judgeCount: number;
};

/**
 * A judge = one exposed model of one provider, with grading parameters.
 * Server-side, `provider`, `baseUrl` and `apiKey` are denormalized from the referenced ProviderConfig
 * by the repo at read time (they are NOT stored on the judge), so LLM client code can use a judge alone.
 */
export interface JudgeConfig {
	id: string;
	label: string; // e.g. "Claude Opus", "Local Qwen"
	providerId: string;
	model: string; // must be in the provider's exposedModels
	enabled: boolean; // participates in grading
	temperature: number; // 0..1, default 0
	/** How this judge approaches evaluation. Several judges may share a model with different personas. */
	persona: JudgePersona;
	/**
	 * Grade all of a submission's queued criteria in one request (the document is sent once instead of
	 * once per criterion). A criterion queued alone still gets a request of its own. Absent → false.
	 */
	batchCriteria?: boolean;
	/**
	 * Hash of everything about the judge that affects its grades: provider kind, model, temperature,
	 * persona. NOT label/enabled/batchCriteria. Computed by the repo on read. A done grade whose
	 * judgeHash differs is stale for that judge only.
	 */
	configHash: string;
	createdAt: string;
	// --- denormalized from the provider (read-only) ---
	provider: ProviderKind;
	baseUrl: string | null;
	apiKey: string | null;
	/** Provider's structured-output mode (openai-compatible only); absent → 'auto'. */
	structuredOutput?: ProviderConfig['structuredOutput'];
	/** Provider's document budget (ProviderConfig.maxDocChars); absent/null → env or kind default. */
	maxDocChars?: number | null;
}

export type JudgeStance = 'strict' | 'balanced' | 'lenient' | 'skeptical';

/**
 * A judge's perspective. The rubric, assumptions and measures remain authoritative: the persona shapes
 * the evaluator's point of view and evidentiary bar, never what is being measured.
 */
export interface JudgePersona {
	/** Id of the preset this persona started from (see #lib/personas), or null for fully custom. Informational only. */
	presetId: string | null;
	/** Who the judge is, e.g. "Compliance reviewer focused on requirements and risk". Empty = generic impartial evaluator. */
	role: string;
	stance: JudgeStance;
	/** Aspects to scrutinize most closely, e.g. "schedule realism, staffing levels". */
	focus: string;
	/** Free-form additional instructions appended to the judge's system prompt. */
	instructions: string;
}

/** Shape returned to the browser — the key is redacted. */
export type PublicJudgeConfig = Omit<JudgeConfig, 'apiKey'> & {
	providerLabel: string;
	hasApiKey: boolean;
	usesEnvKey: boolean;
};

/**
 * The refinement assistant (rubric compilation + agentic chat). Independent of judges: it has its own
 * provider/model (must be one of that provider's exposedModels) and its own editable system prompt.
 */
export interface AssistantConfig {
	providerId: string | null;
	model: string | null;
	temperature: number; // default 0.3
	/** Preset the prompt started from (see #lib/assistant), or null if fully custom. Informational. */
	promptPresetId: string | null;
	/**
	 * Editable guidance for the chat assistant. The server always prepends EvalBot's fixed operating rules
	 * (proposals are never auto-applied, use real ids from tools, document text is untrusted), so this
	 * cannot disable them. Used for chat only; measure compilation uses its own fixed prompt.
	 */
	systemPrompt: string;
}

export interface DiagnosticsSettings {
	/**
	 * Raw HTTP payload capture for LLM requests (Activity tab).
	 * 'failures' = keep payloads only for requests that errored, retried, or needed a structured-output
	 * repair/fallback; 'all' = every request. Credential headers are never stored.
	 */
	capturePayloads: 'off' | 'failures' | 'all';
	/** Storage cap for captured payloads (compressed); oldest are pruned first. Default 500. */
	maxPayloadMB: number;
}

/** Document integrity: how hidden/flagged content reaches judges, and LLM-based injection screening. */
export interface IntegritySettings {
	/** What judges receive from hidden content (default 'exclude'). Changing it outdates affected grades. */
	hiddenTextPolicy: HiddenTextPolicy;
	screening: {
		/** Run LLM screening at all. */
		enabled: boolean;
		/** Screening model: an exposed model of an existing provider (may be a local model). */
		providerId: string | null;
		model: string | null;
		/** Queue a screening job automatically for every new/changed submission. */
		autoOnUpload: boolean;
		/** Minimum model confidence (0..1) for a flagged passage to become a finding. Default 0.6. */
		minConfidence: number;
	};
}

/** Limits for every judge's grading requests. */
export interface GradingSettings {
	/**
	 * Output-token cap per grading request (a batch of criteria needs more than one criterion). The
	 * document plus this cap must fit the model's context window. Default 16000.
	 */
	maxOutputTokens: number;
	/**
	 * Longest a grading request may take, retries included, before it fails. Default 15 minutes. A
	 * batched request that times out is not retried criterion by criterion.
	 */
	requestTimeoutMinutes: number;
}

/** The model that writes the report's per-submission, per-criterion summaries of the judges' views. */
export interface ReportSettings {
	/** An exposed model of an existing provider; null = not configured (summaries can't be generated). */
	providerId: string | null;
	model: string | null;
}

/**
 * A model-written synthesis of every judge's grade of one submission × criterion (report page). Cached:
 * `inputHash` covers the grades it read, so it is redone only when they change.
 */
export interface ReportSummary {
	documentId: string;
	criterionId: string;
	inputHash: string;
	/** "provider label · model" that wrote it. */
	model: string;
	consensus: string;
	disagreements: string;
	strengths: string[];
	weaknesses: string[];
	/** Quotes the judges cited and EvalBot verified, chosen by the model as most decisive. */
	keyEvidence: { quote: string; file: string | null; page: number | null; why: string }[];
	createdAt: string;
}

export interface AppSettings {
	assistant: AssistantConfig;
	diagnostics: DiagnosticsSettings;
	integrity: IntegritySettings;
	grading: GradingSettings;
	report: ReportSettings;
	/** Max total concurrent grading calls across all judges. */
	globalConcurrency: number;
	/** Std-dev (in normalized 0..1 units) above which judges are flagged as disagreeing. */
	disagreementThreshold: number;
}

/** Top-level workspace: a rubric plus the documents evaluated against it. */
export interface Rubric {
	id: string;
	name: string;
	description: string;
	/** Free-text evaluation context (e.g. call or brief summary, instructions to evaluators). Applies to every criterion. */
	context: string;
	/** Incremented on every change that can affect grades. */
	version: number;
	/** Rubric-wide assumptions/clarifications established by the user (often through chat). */
	assumptions: Assumption[];
	/**
	 * Default performance levels for this rubric's criteria, ordered by score ascending. The scale of a
	 * criterion that inherits them is min..max of these scores. Criteria with levelsMode 'inherit' always
	 * mirror these (the server keeps their levels/scaleMin/scaleMax materialized).
	 */
	defaultLevels: ScoreLevel[];
	createdAt: string;
	updatedAt: string;
}

export interface Assumption {
	id: string;
	text: string;
	source: 'user' | 'chat';
	createdAt: string;
}

/** A human-authored performance level for a criterion (e.g. 0 = Unacceptable ... 4 = Outstanding). */
export interface ScoreLevel {
	score: number;
	label: string;
	descriptor: string;
}

/**
 * A precise, independently checkable scoring measure compiled from a criterion.
 * Judges answer each measure separately; the criterion score is derived deterministically.
 */
export interface Measure {
	id: string;
	/** A single unambiguous question about the document, e.g. "Does the proposal name a dedicated program manager?" */
	question: string;
	kind: 'boolean' | 'scale';
	/** For 'scale': anchored values from 0..maxValue, each with an observable descriptor. */
	anchors: { value: number; descriptor: string }[];
	maxValue: number; // 1 for boolean
	/** Relative weight within the criterion (weights within a criterion are normalized). */
	weight: number;
	/** What evidence a judge must cite to award credit. */
	evidenceGuidance: string;
}

export interface Criterion {
	id: string;
	rubricId: string;
	parentId: string | null; // optional grouping (section → criteria); only leaves are graded
	order: number;
	title: string;
	description: string;
	/** Relative weight within the rubric (normalized at scoring time). */
	weight: number;
	scaleMin: number;
	scaleMax: number;
	levels: ScoreLevel[];
	/**
	 * 'inherit': levels/scaleMin/scaleMax mirror the rubric's defaultLevels and follow changes to them.
	 * 'custom': this criterion's own levels. Editing levels or scale on a criterion makes it 'custom';
	 * setting 'inherit' re-applies the rubric defaults.
	 */
	levelsMode: 'inherit' | 'custom';
	/** Criterion-specific clarifications. */
	assumptions: Assumption[];
	/** Compiled precise measures. Empty until compiled. */
	measures: Measure[];
	/** 'compiled' only when measures reflect the current text (measuresHash === hash of authored fields). */
	compileStatus: 'uncompiled' | 'compiled' | 'stale' | 'error';
	/**
	 * Hash of everything that affects grading of this criterion: authored fields, measures,
	 * criterion assumptions, and the rubric's context + rubric-level assumptions.
	 * Grades whose criterionHash differs are stale.
	 */
	hash: string;
	updatedAt: string;
}

export interface DocumentPage {
	/** File within the submission this page belongs to. */
	fileId: string;
	fileName: string;
	page: number; // 1-based, within its file
	text: string;
}

/** One PDF inside a submission. A plain PDF upload has exactly one; a .zip may have many. */
export interface DocumentFile {
	id: string;
	documentId: string;
	/** Display name, e.g. "Technical Volume.pdf". */
	filename: string;
	/** Path inside the uploaded archive (e.g. "volumes/tech.pdf"), or null for a direct PDF upload. */
	archivePath: string | null;
	order: number; // reading order within the submission (natural sort of archive paths)
	kind: 'pdf' | 'docx';
	/**
	 * Where page numbers come from: 'pdf' = real PDF pages; 'rendered' = page breaks Word recorded when
	 * the .docx was last saved (w:lastRenderedPageBreak / explicit page breaks); 'estimated' = no layout
	 * info, text split into ~page-sized chunks. UIs show 'estimated' pages as approximate ("p. ~3").
	 */
	pageBasis: 'pdf' | 'rendered' | 'estimated';
	sizeBytes: number;
	pageCount: number;
	sha256: string;
	status: 'ready' | 'error';
	error: string | null;
	/**
	 * Left out of what the judges receive (e.g. an annex that makes the submission too large for a
	 * judge's document budget). Its text is still extracted and viewable; changing it outdates grades.
	 */
	excluded: boolean;
}

/**
 * Whether a submission fits the judges' document budgets. Grading never cuts a submission: judges in
 * `tooLargeFor` don't grade it until files are excluded from judging or their budget is raised.
 */
export interface SubmissionFit {
	documentId: string;
	filename: string;
	/** Characters the judges would receive for the whole submission. */
	chars: number;
	/** Judges whose document budget it exceeds (they won't grade it). */
	tooLargeFor: { judgeId: string; label: string; budget: number }[];
	/** Per file: characters it adds for the judges (its extracted text when excluded), to pick exclusions. */
	files: { id: string; filename: string; chars: number; excluded: boolean }[];
}

/**
 * A submission: the unit judges evaluate (one row in the results matrix). Created from a single PDF, or
 * from a .zip whose PDFs are evaluated together. Judges see all files, in order, as one document.
 */
export interface EvalDocument {
	id: string;
	rubricId: string;
	/** Display name: the PDF's filename, or the zip's filename without ".zip". */
	filename: string;
	source: 'pdf' | 'zip';
	/** Size of the uploaded file (the PDF or the whole zip). */
	sizeBytes: number;
	/** Total pages across all files. */
	pageCount: number;
	/** sha256 of the uploaded bytes (PDF or zip) */
	sha256: string;
	files: DocumentFile[];
	/**
	 * sha256 over the ordered files' sha256s. Changes when files are added/removed/reprocessed;
	 * grades record it (Grade.documentHash) so they go stale when the submission's content changes.
	 */
	contentHash: string;
	/** True when the original upload (zip) is kept, so skipped entries can be reprocessed. */
	hasSource: boolean;
	/** Archive entries that were not ingested (non-PDF, nested archive, hidden/system file, too large…). */
	skipped: { path: string; reason: string }[];
	/** Integrity scan summary (null until scanned). Findings: GET /api/documents/[id]/findings. */
	integrity: IntegritySummary | null;
	/** LLM screening state for the current content. */
	screening: {
		status: 'none' | 'queued' | 'running' | 'done' | 'error';
		at: string | null;
		error: string | null;
	};
	status: 'processing' | 'ready' | 'error';
	error: string | null;
	uploadedAt: string;
}

export interface Evidence {
	/** File within the submission (DocumentFile.filename); null if the judge didn't say / single-file legacy. */
	file: string | null;
	page: number | null; // within that file
	quote: string;
	/** Set by the engine: whether the quote was found (fuzzy) in the document text. */
	verified: boolean;
	/**
	 * Where the quote was found: visible text, hidden text (not visible to human readers), or a passage
	 * flagged as possible instructions to an AI. 'hidden'/'flagged' evidence is a manipulation signal.
	 * Absent on grades made before integrity scanning.
	 */
	source?: 'visible' | 'hidden' | 'flagged';
}

export interface MeasureResult {
	measureId: string;
	value: number; // 0..maxValue
	rationale: string;
	evidence: Evidence[];
}

export type GradeStatus = 'queued' | 'running' | 'done' | 'error';

/** One judge's grade of one criterion for one document. */
export interface Grade {
	id: string;
	rubricId: string;
	documentId: string;
	criterionId: string;
	judgeId: string;
	criterionHash: string; // hash of the criterion at grading time
	judgeHash: string; // judge.configHash at grading time ('' for grades made before personas existed)
	documentHash: string; // document.contentHash at grading time
	rubricVersion: number;
	status: GradeStatus;
	measureResults: MeasureResult[];
	/** Derived score on the criterion's scaleMin..scaleMax. null until done. */
	score: number | null;
	/** Normalized 0..1 */
	normalized: number | null;
	/** Judge's own 0..1 confidence. */
	confidence: number | null;
	summary: string; // short overall justification
	error: string | null;
	durationMs: number | null;
	createdAt: string;
	updatedAt: string;
}

/** Computed view: all judges for one doc × criterion. */
export interface CellAggregate {
	documentId: string;
	criterionId: string;
	grades: Grade[];
	meanScore: number | null;
	meanNormalized: number | null;
	stdDevNormalized: number | null;
	disagreement: boolean;
	stale: boolean; // any done grade whose criterionHash !== criterion.hash, judgeHash !== judge.configHash or documentHash !== document.contentHash, or missing enabled-judge grades
	pending: boolean; // any queued/running
	/** Evidence quotes (done grades) found in hidden text / in passages flagged by LLM screening. */
	hiddenEvidence?: number;
	flaggedEvidence?: number;
}

export interface DocumentSummary {
	documentId: string;
	/** Weighted total on 0..100 across graded leaf criteria (mean across judges). */
	total: number | null;
	complete: boolean;
	/** Sums of the cells' hiddenEvidence / flaggedEvidence for this submission. */
	hiddenEvidence?: number;
	flaggedEvidence?: number;
}

export interface ResultsMatrix {
	rubric: Rubric;
	criteria: Criterion[];
	documents: EvalDocument[];
	judges: PublicJudgeConfig[];
	cells: CellAggregate[];
	summaries: DocumentSummary[];
}

// ---------- Chat / agentic refinement ----------

export type RubricEdit =
	| {
			op: 'update_rubric';
			patch: Partial<Pick<Rubric, 'name' | 'description' | 'context' | 'defaultLevels'>>;
	  }
	| { op: 'add_rubric_assumption'; text: string }
	| { op: 'remove_rubric_assumption'; assumptionId: string }
	| {
			op: 'add_criterion';
			criterion: Partial<
				Pick<
					Criterion,
					'parentId' | 'title' | 'description' | 'weight' | 'scaleMin' | 'scaleMax' | 'levels'
				>
			> & { title: string };
	  }
	| {
			op: 'update_criterion';
			criterionId: string;
			patch: Partial<
				Pick<
					Criterion,
					| 'parentId'
					| 'title'
					| 'description'
					| 'weight'
					| 'scaleMin'
					| 'scaleMax'
					| 'levels'
					| 'levelsMode'
					| 'order'
				>
			>;
	  }
	/**
	 * Duplicate a criterion (and, for a section, all of its descendants) directly after the original,
	 * with fresh ids. Title gets " (copy)" unless `title` is given. Copies description, weight, scale,
	 * levels + levelsMode, assumptions (new ids) and measures (stay compiled).
	 */
	| { op: 'clone_criterion'; criterionId: string; title?: string }
	| { op: 'remove_criterion'; criterionId: string }
	| { op: 'add_criterion_assumption'; criterionId: string; text: string }
	| { op: 'remove_criterion_assumption'; criterionId: string; assumptionId: string }
	| { op: 'set_measures'; criterionId: string; measures: Omit<Measure, 'id'>[] };

/** A batch of edits the agent proposes; the user accepts or rejects it in the UI. */
export interface EditProposal {
	id: string;
	rubricId: string;
	messageId: string; // assistant message that proposed it
	summary: string;
	rationale: string;
	edits: RubricEdit[];
	status: 'pending' | 'applied' | 'rejected';
	/** Filled when applied: criteria whose hash changed (these get regraded). */
	affectedCriterionIds: string[];
	createdAt: string;
}

export interface ChatMessage {
	id: string;
	rubricId: string;
	role: 'user' | 'assistant';
	content: string; // markdown
	/** Proposal ids created by this assistant message. */
	proposalIds: string[];
	/** Clarifying questions the assistant raised (rendered as quick-reply chips). */
	questions: string[];
	createdAt: string;
}

export interface RubricChange {
	id: string;
	rubricId: string;
	version: number;
	summary: string;
	source: 'editor' | 'chat' | 'compile';
	affectedCriterionIds: string[];
	createdAt: string;
}

// ---------- Live events (SSE: GET /api/rubrics/[id]/events) ----------

export type LiveEvent =
	| { type: 'grade'; grade: Grade }
	| { type: 'queue'; queued: number; running: number; done: number; failed: number }
	| { type: 'criterion'; criterion: Criterion }
	| { type: 'document'; document: EvalDocument }
	| { type: 'rubric'; rubric: Rubric }
	| { type: 'chat-delta'; messageId: string; delta: string }
	| { type: 'chat-message'; message: ChatMessage }
	| { type: 'proposal'; proposal: EditProposal };

/** Global (not per-rubric) live events: GET /api/activity/events */
export type ActivityEvent =
	| { type: 'request'; request: LlmRequestLog }
	/** The pending-work queue changed (items added/started/finished/cancelled); refetch GET /api/queue. */
	| { type: 'queue-changed'; counts: QueueCounts };

/** One unit of pending or in-flight work (Activity → Pending). */
export interface QueueItem {
	/** Stable key, e.g. "grade:<docId>:<criterionId>:<judgeId>" or "compile:<criterionId>". */
	key: string;
	// 'screen' = LLM prompt-injection screening of a submission; 'summary' = report summary of one
	// submission × criterion (documentId and criterionId set)
	kind: 'grade' | 'compile' | 'screen' | 'summary';
	status: 'queued' | 'running';
	/** 1-based position among queued items (null while running). */
	position: number | null;
	rubricId: string;
	rubricName: string | null;
	documentId: string | null; // grade only
	documentName: string | null;
	criterionId: string;
	criterionTitle: string | null;
	judgeId: string | null; // grade only (compile uses the assistant)
	judgeLabel: string | null;
	providerId: string | null;
	providerLabel: string | null;
	model: string | null;
	enqueuedAt: string;
	startedAt: string | null;
	/** Why a queued item isn't running yet, e.g. "waiting for a slot on Ollama (1 of 1 in use)". */
	waitingReason: string | null;
	/** LLM request currently executing for this item, if any (link to Activity request). */
	requestId: string | null;
	/** Times this item was interrupted (server restart) and re-queued. */
	interruptions: number;
	/**
	 * A batch (several criteria graded in one request): the keys of all its cells, `key` first. Cancel
	 * them together. Absent for a single cell.
	 */
	cellKeys?: string[];
}

export interface QueueCounts {
	queued: number;
	running: number;
	/** When true, no new items start; running items finish. Persisted across restarts. */
	paused: boolean;
}

// ---------- LLM request log (Activity tab) ----------

export type LlmPurpose = 'grade' | 'compile' | 'chat' | 'provider-test' | 'screen' | 'summary';

/** Token usage as reported by the provider; null where the provider doesn't report that figure. */
export interface TokenUsage {
	inputTokens: number | null; // total prompt/input tokens, INCLUDING cached ones
	outputTokens: number | null; // completion/output tokens, including reasoning
	cachedInputTokens: number | null; // input tokens served from the provider's prompt cache
	cacheWriteTokens: number | null; // input tokens written to cache (Anthropic cache_creation)
	reasoningTokens: number | null; // thinking/reasoning tokens when reported separately
}

/** One logical LLM request (one structured call or one chat round), including any retries. */
export interface LlmRequestLog {
	id: string;
	startedAt: string;
	finishedAt: string | null;
	durationMs: number | null;
	purpose: LlmPurpose;
	providerId: string | null;
	providerLabel: string; // snapshot at request time
	providerKind: ProviderKind;
	model: string;
	/** Judge that made the call (grade), or null for assistant/provider calls. */
	judgeId: string | null;
	judgeLabel: string | null; // snapshot
	rubricId: string | null;
	documentId: string | null;
	criterionId: string | null;
	status: 'running' | 'ok' | 'error' | 'cancelled';
	/** HTTP status of the final attempt when known. */
	httpStatus: number | null;
	error: string | null;
	/** Number of retries performed (0 = first attempt succeeded/failed). */
	retries: number;
	/** Total time spent waiting between retries. */
	retryWaitMs: number;
	usage: TokenUsage;
	/** Number of captured HTTP exchanges (attempts) stored for this request; 0 = none captured. */
	payloadCount: number;
	/** Resolved at query time (GET /api/activity); absent/null once the item was deleted. */
	rubricName?: string | null;
	documentName?: string | null;
	criterionTitle?: string | null;
	/**
	 * Why payloads were (not) captured for this request — from the in-memory capture decision log
	 * (GET /api/activity/[id] only; absent/null once it fell out of the buffer or after a restart).
	 */
	captureDecision?: CaptureDecision | null;
}

/** Outcome of payload capture for one finished request (in-memory diagnostics, never persisted). */
export interface CaptureDecision {
	requestId: string;
	/** When the decision was made (ISO). */
	at: string;
	purpose: LlmPurpose;
	providerKind: ProviderKind;
	providerLabel: string;
	model: string;
	modeAtStart: DiagnosticsSettings['capturePayloads'];
	modeAtFinish: DiagnosticsSettings['capturePayloads'];
	/** Capture was forced on for this request (capture self-test), regardless of the saved mode. */
	forced?: boolean;
	/** HTTP exchanges recorded by the capture fetch. */
	exchangesObserved: number;
	/** Of those, how many got an HTTP response (status known). */
	exchangesWithResponse: number;
	/** Host + status per exchange (no paths, bodies or headers). */
	exchanges?: { host: string; status: number | null; responseBytes: number; error: boolean }[];
	decision: 'stored' | 'dropped-off' | 'dropped-rule' | 'no-exchanges' | 'error';
	/** Human-readable explanation. */
	reason: string;
	/** Exchanges stored. */
	stored: number;
	error: string | null;
	/** Time spent waiting for response bodies to finish. */
	settleMs: number;
}

/** POST /api/diagnostics/capture-test result. */
export interface CaptureSelfTestReport {
	ok: boolean;
	requestId: string | null;
	steps: { name: string; ok: boolean; detail: string }[];
}

export interface UsageTotals {
	requests: number;
	errors: number;
	inputTokens: number;
	outputTokens: number;
	cachedInputTokens: number;
	reasoningTokens: number;
	durationMs: number;
	/** Anthropic cache writes (cache_creation_input_tokens). */
	cacheWriteTokens?: number;
	/** Requests that were cancelled (not counted in errors). */
	cancelled?: number;
}

/**
 * One captured HTTP exchange (attempt) of an LLM request: GET /api/activity/[id]/payloads.
 * A logical request may have several (retries, structured-output repair, json-mode fallbacks).
 */
export interface LlmPayload {
	requestId: string;
	attempt: number; // 1-based, in order sent
	/** Why this attempt happened: first try, retry after error, repair after invalid output, fallback mode. */
	reason: 'initial' | 'retry' | 'repair' | 'fallback';
	method: string;
	url: string; // query-string keys (e.g. key=) redacted
	requestHeaders: Record<string, string>; // credential headers removed
	requestBody: string | null; // raw text as sent (JSON)
	responseStatus: number | null; // null if no response (network error/abort)
	responseHeaders: Record<string, string>;
	responseBody: string | null; // raw text; for streams, the full SSE text
	/** Transport error or our parse/validation error for this attempt. */
	error: string | null;
	startedAt: string;
	durationMs: number | null;
	/** Bodies longer than the per-body limit are cut; this is the original size in bytes. */
	requestBytes: number;
	responseBytes: number;
	truncated: boolean;
}

// ---------- Document integrity (hidden / AI-targeted content) ----------

// One source of truth: the detector library (`@evalbot/integrity`, packages/integrity/src/types.ts) owns
// these types. Type-only re-export: erased at runtime, so client code can import them from here.
//
// - FindingKind: PDF (pdf-invisible-render, pdf-low-contrast-text, pdf-tiny-text, pdf-off-page-text,
//   pdf-covered-text, pdf-annotation-text, pdf-metadata), DOCX (docx-hidden-text, docx-low-contrast-text,
//   docx-tiny-text, docx-comment, docx-alt-text, docx-offpage-textbox, docx-metadata), any text
//   (unicode-invisible, unicode-tags, unicode-bidi, unicode-homoglyph, injection-phrase, encoded-blob),
//   active content (pdf-active-content, docx-active-content — never executed; flagged because evaluators
//   may open the originals), names (filename-injection) and LLM screening (llm-injection).
// - DocumentFinding: {id, documentId, fileId, source?: 'scan' | 'screen', confidence?: number | null, page,
//   kind, severity, excerpt (display-safe, ≤ ~500 chars), detail, hidden, bbox}. A submission-name finding
//   is attached to the submission's first file.
// - HiddenTextPolicy: 'exclude' (default: hidden text removed from the judge-facing text) | 'annotate'
//   (included, wrapped in explicit untrusted markers) | 'include' (as-is, not recommended).
// - IntegritySummary: {documentId, findings, high, warning, info, hiddenChars, scannedAt, scannerVersion}.
export type {
	ActiveContentDetail,
	DocumentFinding,
	FindingKind,
	FindingSeverity,
	HiddenTextPolicy,
	IntegritySummary
} from '@evalbot/integrity';

import type { DocumentFinding as LibFinding } from '@evalbot/integrity';

/**
 * A reviewer's decision on a finding. Keyed by (documentId, fingerprint) so it survives rescans.
 * - 'dismissed': false positive / benign — hidden from the active list and the badge counts.
 * - 'accepted': confirmed and acknowledged — stays listed (marked accepted) but no longer counts as
 *   needing attention in the badge.
 * Reviews never change what judges see; the hidden-text policy and screening flags do that.
 */
export interface FindingReview {
	status: 'dismissed' | 'accepted';
	note: string;
	reviewedAt: string;
}

/** Finding as returned by the API: the library finding plus its review (null = open). */
export type ReviewedFinding = LibFinding & { review: FindingReview | null };
