// Synchronous data-access layer. All rubric-structure mutations go through applyEdits().
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import type { SQLInputValue, SQLOutputValue } from 'node:sqlite';
import type {
	DiagnosticsSettings,
	AppSettings,
	AssistantConfig,
	Assumption,
	ChatMessage,
	Criterion,
	DocumentFile,
	DocumentPage,
	EditProposal,
	EvalDocument,
	Grade,
	GradingSettings,
	ReportSettings,
	HiddenTextPolicy,
	IntegritySettings,
	JudgeConfig,
	JudgePersona,
	Measure,
	MeasureResult,
	ModelInfo,
	ProviderConfig,
	ProviderKind,
	PublicJudgeConfig,
	PublicProviderConfig,
	Rubric,
	RubricChange,
	RubricEdit,
	ScoreLevel
} from '#lib/types';
import {
	db,
	documentUploadDir,
	fileStoragePath,
	resolveStoragePath,
	sourceStoragePath,
	tx,
	uploadPath
} from './db';
import {
	authoredHash,
	criterionHash,
	documentContentHash,
	judgeConfigHash,
	measureId
} from './hash';
import { DEFAULT_PERSONA, STANCES } from '#lib/personas';
import { DEFAULT_ASSISTANT } from '#lib/assistant';
import { publish } from './events';
import {
	DEFAULT_DIAGNOSTICS,
	normalizeDiagnostics,
	PAYLOAD_MB_MAX,
	PAYLOAD_MB_MIN
} from './payloads';
import { ENV_KEYS } from './llm/env';
import {
	integritySummaries,
	judgeTextDigest,
	judgeView,
	screeningOf,
	type JudgeView
} from './integrity';
import {
	copyLevels,
	defaultLevels,
	genericLevels,
	levelsScale,
	matchesDefaults,
	normalizeDefaultLevels
} from './levels';

export { DEFAULT_LEVELS, defaultLevels } from './levels';

/** Error carrying an HTTP-ish status; API routes map it to a response. */
export class RepoError extends Error {
	constructor(
		message: string,
		public status = 400
	) {
		super(message);
		this.name = 'RepoError';
	}
}

const now = () => new Date().toISOString();
type Row = Record<string, SQLOutputValue>;
const j = <T>(s: unknown, fallback: T): T => {
	if (typeof s !== 'string') return fallback;
	try {
		return JSON.parse(s) as T;
	} catch {
		return fallback;
	}
};
/** Text column → string ('' for NULL). */
const txt = (v: unknown): string =>
	typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? v.toString() : '';
const str = (v: unknown): string | null => (v == null ? null : txt(v));

function all(sql: string, ...params: SQLInputValue[]): Row[] {
	return db()
		.prepare(sql)
		.all(...params);
}
function one(sql: string, ...params: SQLInputValue[]): Row | undefined {
	return db()
		.prepare(sql)
		.get(...params);
}
function run(sql: string, ...params: SQLInputValue[]) {
	return db()
		.prepare(sql)
		.run(...params);
}

// ---------------------------------------------------------------- providers

function rowToProvider(r: Row): ProviderConfig {
	return {
		id: txt(r.id),
		label: txt(r.label),
		kind: r.kind as ProviderKind,
		baseUrl: str(r.base_url),
		apiKey: str(r.api_key),
		availableModels: j<ModelInfo[]>(r.available_models, []),
		exposedModels: j<string[]>(r.exposed_models, []),
		maxConcurrency: Number(r.max_concurrency) || defaultProviderConcurrency(r.kind as ProviderKind),
		structuredOutput: structuredOutputOf(r.structured_output),
		maxDocChars: r.max_doc_chars == null ? null : Number(r.max_doc_chars),
		status: (str(r.status) ?? 'unknown') as ProviderConfig['status'],
		lastError: str(r.last_error),
		modelsFetchedAt: str(r.models_fetched_at),
		createdAt: txt(r.created_at)
	};
}

export const STRUCTURED_OUTPUT_MODES = ['auto', 'json_schema', 'json_object', 'prompt'] as const;

function structuredOutputOf(v: unknown): ProviderConfig['structuredOutput'] {
	return (STRUCTURED_OUTPUT_MODES as readonly unknown[]).includes(v)
		? (v as ProviderConfig['structuredOutput'])
		: 'auto';
}

/** Default ProviderConfig.maxConcurrency: 1 for local (openai-compatible) servers, 4 for hosted APIs. */
export function defaultProviderConcurrency(kind: ProviderKind): number {
	return kind === 'openai-compatible' ? 1 : 4;
}

function writeProvider(p: ProviderConfig): void {
	run(
		`INSERT INTO providers (id,label,kind,base_url,api_key,available_models,exposed_models,max_concurrency,structured_output,max_doc_chars,status,last_error,models_fetched_at,created_at)
		 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
		 ON CONFLICT(id) DO UPDATE SET label=excluded.label, kind=excluded.kind, base_url=excluded.base_url,
		   api_key=excluded.api_key, available_models=excluded.available_models, exposed_models=excluded.exposed_models,
		   max_concurrency=excluded.max_concurrency, structured_output=excluded.structured_output, max_doc_chars=excluded.max_doc_chars, status=excluded.status, last_error=excluded.last_error, models_fetched_at=excluded.models_fetched_at`,
		p.id,
		p.label,
		p.kind,
		p.baseUrl,
		p.apiKey,
		JSON.stringify(p.availableModels),
		JSON.stringify(p.exposedModels),
		p.maxConcurrency,
		p.structuredOutput,
		p.maxDocChars,
		p.status,
		p.lastError,
		p.modelsFetchedAt,
		p.createdAt
	);
}

export function listProviders(): ProviderConfig[] {
	return all('SELECT * FROM providers ORDER BY created_at').map(rowToProvider);
}

export function getProvider(id: string): ProviderConfig | undefined {
	const r = one('SELECT * FROM providers WHERE id = ?', id);
	return r ? rowToProvider(r) : undefined;
}

function requireProvider(id: string): ProviderConfig {
	const p = getProvider(id);
	if (!p) throw new RepoError('Provider not found', 404);
	return p;
}

/** Judges (id + label + model) that reference the provider. */
function judgesOfProvider(providerId: string): { id: string; label: string; model: string }[] {
	return all(
		'SELECT id, label, model FROM judges WHERE provider_id = ? ORDER BY created_at',
		providerId
	).map((r) => ({ id: txt(r.id), label: txt(r.label), model: txt(r.model) }));
}

const ASSISTANT_USAGE = 'the assistant (Settings → Assistant)';

/** Usage note if the assistant uses this provider, else null. */
function assistantUsage(providerId: string): string | null {
	return getSettings().assistant.providerId === providerId ? ASSISTANT_USAGE : null;
}

const quoteList = (xs: string[]) => xs.map((x) => `"${x}"`).join(', ');
const dedupe = (xs: string[]) => [...new Set(xs.map((x) => x.trim()).filter(Boolean))];

export interface ProviderInput {
	label: string;
	kind: ProviderKind;
	baseUrl?: string | null;
	apiKey?: string | null;
	exposedModels?: string[];
	/** Default: defaultProviderConcurrency(kind). */
	maxConcurrency?: number;
	/** Default 'auto'. */
	structuredOutput?: ProviderConfig['structuredOutput'];
	/** Default null (env / kind default). */
	maxDocChars?: number | null;
}

export const MAX_DOC_CHARS_MIN = 10_000;
export const MAX_DOC_CHARS_MAX = 20_000_000;

function checkMaxDocChars(v: number | null | undefined): number | null {
	if (v == null) return null;
	if (!Number.isInteger(v) || v < MAX_DOC_CHARS_MIN || v > MAX_DOC_CHARS_MAX)
		throw new RepoError(
			`Max document size must be a whole number of characters between ${MAX_DOC_CHARS_MIN.toLocaleString('en-US')} and ${MAX_DOC_CHARS_MAX.toLocaleString('en-US')}`,
			400
		);
	return v;
}

export function createProvider(input: ProviderInput): ProviderConfig {
	const baseUrl = input.baseUrl?.trim() || null;
	if (input.kind === 'openai-compatible' && !baseUrl)
		throw new RepoError('baseUrl is required for openai-compatible providers', 400);
	const p: ProviderConfig = {
		id: randomUUID(),
		label: input.label.trim(),
		kind: input.kind,
		baseUrl,
		apiKey: input.apiKey || null,
		availableModels: [],
		exposedModels: dedupe(input.exposedModels ?? []),
		maxConcurrency: input.maxConcurrency ?? defaultProviderConcurrency(input.kind),
		structuredOutput: input.structuredOutput ?? 'auto',
		maxDocChars: checkMaxDocChars(input.maxDocChars),
		status: 'unknown',
		lastError: null,
		modelsFetchedAt: null,
		createdAt: now()
	};
	writeProvider(p);
	return p;
}

export interface ProviderPatch {
	label?: string;
	kind?: ProviderKind;
	baseUrl?: string | null;
	/** undefined = keep, null or '' = clear, string = replace */
	apiKey?: string | null;
	exposedModels?: string[];
	maxConcurrency?: number;
	structuredOutput?: ProviderConfig['structuredOutput'];
	/** undefined = keep, null = clear (env / kind default). */
	maxDocChars?: number | null;
}

/**
 * Patch a provider. Rejects (400) a kind change while judges use it, and (409) un-exposing a model
 * that a judge still uses. Changing kind/baseUrl/apiKey resets status to 'unknown'.
 */
export function updateProvider(id: string, patch: ProviderPatch): ProviderConfig {
	return tx(() => {
		const cur = requireProvider(id);
		const next: ProviderConfig = { ...cur };
		const users = judgesOfProvider(id);
		if (patch.label !== undefined) next.label = patch.label.trim();
		if (patch.kind !== undefined && patch.kind !== cur.kind) {
			const usedBy = [
				...(users.length ? [`judges ${quoteList(users.map((u) => u.label))}`] : []),
				...[assistantUsage(id)].filter((x): x is string => x !== null)
			];
			if (usedBy.length)
				throw new RepoError(
					`Cannot change the kind of a provider used by ${usedBy.join(' and ')}`,
					400
				);
			next.kind = patch.kind;
			next.availableModels = [];
			next.modelsFetchedAt = null;
		}
		if (patch.baseUrl !== undefined) next.baseUrl = patch.baseUrl?.trim() || null;
		if (patch.maxConcurrency !== undefined) next.maxConcurrency = patch.maxConcurrency;
		if (patch.structuredOutput !== undefined) next.structuredOutput = patch.structuredOutput;
		if (patch.maxDocChars !== undefined) next.maxDocChars = checkMaxDocChars(patch.maxDocChars);
		if (patch.apiKey !== undefined) next.apiKey = patch.apiKey || null;
		if (next.kind === 'openai-compatible' && !next.baseUrl)
			throw new RepoError('baseUrl is required for openai-compatible providers', 400);
		if (patch.exposedModels !== undefined) {
			const exposed = dedupe(patch.exposedModels);
			const byModel = new Map<string, string[]>();
			for (const u of users.filter((u) => !exposed.includes(u.model)))
				byModel.set(u.model, [...(byModel.get(u.model) ?? []), `judge "${u.label}"`]);
			const a = getSettings().assistant;
			if (a.providerId === id && a.model && !exposed.includes(a.model))
				byModel.set(a.model, [...(byModel.get(a.model) ?? []), ASSISTANT_USAGE]);
			if (byModel.size) {
				const detail = [...byModel].map(([m, ls]) => `"${m}" (used by ${ls.join(', ')})`);
				throw new RepoError(
					`Cannot un-expose model${byModel.size > 1 ? 's' : ''} still in use: ${detail.join('; ')}`,
					409
				);
			}
			next.exposedModels = exposed;
		}
		if (next.kind !== cur.kind || next.baseUrl !== cur.baseUrl || next.apiKey !== cur.apiKey) {
			next.status = 'unknown';
			next.lastError = null;
		}
		writeProvider(next);
		return next;
	});
}

/** Store the result of a live model listing. models=null keeps the previous listing (e.g. on error). */
export function setProviderModels(
	id: string,
	models: ModelInfo[] | null,
	status: ProviderConfig['status'],
	error: string | null
): ProviderConfig {
	const cur = requireProvider(id);
	const next: ProviderConfig = {
		...cur,
		status,
		lastError: error,
		...(models ? { availableModels: models, modelsFetchedAt: now() } : {})
	};
	writeProvider(next);
	return next;
}

/** Deletes a provider; 409 if any judge or the assistant still uses it. */
export function deleteProvider(id: string): void {
	const users = judgesOfProvider(id);
	const usedBy = [
		...(users.length
			? [`judge${users.length > 1 ? 's' : ''} ${quoteList(users.map((u) => u.label))}`]
			: []),
		...[assistantUsage(id)].filter((x): x is string => x !== null)
	];
	if (usedBy.length)
		throw new RepoError(
			`Provider is used by ${usedBy.join(' and ')}; reassign or remove ${usedBy.length > 1 || users.length > 1 ? 'them' : 'it'} first`,
			409
		);
	run('DELETE FROM providers WHERE id = ?', id);
}

function keyFlags(kind: ProviderKind, apiKey: string | null) {
	const hasApiKey = !!apiKey;
	return { hasApiKey, usesEnvKey: !hasApiKey && ENV_KEYS[kind].some((k) => !!process.env[k]) };
}

export function toPublicProvider(p: ProviderConfig): PublicProviderConfig {
	const { apiKey, ...rest } = p;
	const n = one('SELECT COUNT(*) AS n FROM judges WHERE provider_id = ?', p.id);
	return { ...rest, ...keyFlags(p.kind, apiKey), judgeCount: Number(n?.n ?? 0) };
}

// ---------------------------------------------------------------- judges

const JUDGE_SELECT = `SELECT j.*, p.kind AS p_kind, p.base_url AS p_base_url, p.api_key AS p_api_key,
	p.structured_output AS p_structured_output, p.max_doc_chars AS p_max_doc_chars
	FROM judges j JOIN providers p ON p.id = j.provider_id`;

const STANCE_VALUES = new Set<string>(STANCES.map((x) => x.value));

/** Parse a stored persona, filling any missing/invalid field from DEFAULT_PERSONA. */
export function normalizePersona(raw: unknown): JudgePersona {
	const p = (raw && typeof raw === 'object' ? raw : {}) as Partial<
		Record<keyof JudgePersona, unknown>
	>;
	const s = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
	return {
		presetId: typeof p.presetId === 'string' && p.presetId ? p.presetId : null,
		role: s(p.role),
		stance:
			typeof p.stance === 'string' && STANCE_VALUES.has(p.stance)
				? (p.stance as JudgePersona['stance'])
				: DEFAULT_PERSONA.stance,
		focus: s(p.focus),
		instructions: s(p.instructions)
	};
}

function rowToJudge(r: Row): JudgeConfig {
	const base = {
		id: txt(r.id),
		label: txt(r.label),
		providerId: txt(r.provider_id),
		model: txt(r.model),
		enabled: Number(r.enabled) === 1,
		temperature: Number(r.temperature),
		persona: normalizePersona(j<unknown>(r.persona, DEFAULT_PERSONA)),
		batchCriteria: Number(r.batch_criteria) === 1,
		createdAt: txt(r.created_at),
		provider: r.p_kind as ProviderKind,
		baseUrl: str(r.p_base_url),
		apiKey: str(r.p_api_key),
		maxDocChars: r.p_max_doc_chars == null ? null : Number(r.p_max_doc_chars),
		structuredOutput: structuredOutputOf(r.p_structured_output)
	};
	return { ...base, configHash: judgeConfigHash(base) };
}

export function listJudges(): JudgeConfig[] {
	return all(`${JUDGE_SELECT} ORDER BY j.created_at`).map(rowToJudge);
}

export function getJudge(id: string): JudgeConfig | undefined {
	const r = one(`${JUDGE_SELECT} WHERE j.id = ?`, id);
	return r ? rowToJudge(r) : undefined;
}

export type JudgeInput = Pick<JudgeConfig, 'label' | 'providerId' | 'model'> &
	Partial<Pick<JudgeConfig, 'enabled' | 'temperature' | 'persona' | 'batchCriteria'>>;
export type JudgePatch = Partial<JudgeInput>;

/** 400 unless the provider exists and exposes the model. */
function checkProviderModel(providerId: string, model: string): ProviderConfig {
	const p = getProvider(providerId);
	if (!p) throw new RepoError('providerId does not refer to a configured provider', 400);
	if (!p.exposedModels.includes(model))
		throw new RepoError(
			`Model "${model}" is not exposed by provider "${p.label}"` +
				(p.exposedModels.length
					? ` (exposed: ${quoteList(p.exposedModels)})`
					: ' (no models exposed yet: connect the provider and choose models)'),
			400
		);
	return p;
}

export function createJudge(input: JudgeInput): JudgeConfig {
	const p = checkProviderModel(input.providerId, input.model);
	const id = randomUUID();
	run(
		`INSERT INTO judges (id,label,provider_id,model,enabled,temperature,persona,batch_criteria,created_at)
		 VALUES (?,?,?,?,?,?,?,?,?)`,
		id,
		input.label.trim(),
		p.id,
		input.model,
		(input.enabled ?? true) ? 1 : 0,
		input.temperature ?? 0,
		JSON.stringify(normalizePersona(input.persona ?? DEFAULT_PERSONA)),
		input.batchCriteria ? 1 : 0,
		now()
	);
	return getJudge(id)!;
}

export function updateJudge(id: string, patch: JudgePatch): JudgeConfig {
	const cur = getJudge(id);
	if (!cur) throw new RepoError('Judge not found', 404);
	const next = {
		label: patch.label?.trim() ?? cur.label,
		providerId: patch.providerId ?? cur.providerId,
		model: patch.model ?? cur.model,
		enabled: patch.enabled ?? cur.enabled,
		temperature: patch.temperature ?? cur.temperature,
		persona: normalizePersona(patch.persona ?? cur.persona),
		batchCriteria: patch.batchCriteria ?? cur.batchCriteria ?? false
	};
	if (patch.providerId !== undefined || patch.model !== undefined)
		checkProviderModel(next.providerId, next.model);
	run(
		`UPDATE judges SET label=?,provider_id=?,model=?,enabled=?,temperature=?,persona=?,batch_criteria=?
		 WHERE id=?`,
		next.label,
		next.providerId,
		next.model,
		next.enabled ? 1 : 0,
		next.temperature,
		JSON.stringify(next.persona),
		next.batchCriteria ? 1 : 0,
		id
	);
	return getJudge(id)!;
}

/** Copy of a judge (label + " (copy)", same provider/model/temperature/persona), enabled. */
export function duplicateJudge(id: string): JudgeConfig {
	const cur = getJudge(id);
	if (!cur) throw new RepoError('Judge not found', 404);
	return createJudge({
		label: `${cur.label} (copy)`,
		providerId: cur.providerId,
		model: cur.model,
		temperature: cur.temperature,
		persona: cur.persona,
		batchCriteria: cur.batchCriteria,
		enabled: true
	});
}

/**
 * Number of done grades (cells) of this judge, across all rubrics, that are stale because their
 * judgeHash differs from the judge's current configHash.
 */
export function countJudgeStaleGrades(judgeId: string): number {
	const jc = getJudge(judgeId);
	if (!jc) return 0;
	const r = one(
		"SELECT COUNT(*) AS n FROM grades WHERE judge_id = ? AND status = 'done' AND judge_hash != ?",
		judgeId,
		jc.configHash
	);
	return Number(r?.n ?? 0);
}

export function deleteJudge(id: string): void {
	run('DELETE FROM judges WHERE id = ?', id);
}

/** Redacted judge for the browser. Pass the provider to avoid a lookup. */
export function toPublicJudge(jc: JudgeConfig, provider?: ProviderConfig): PublicJudgeConfig {
	const { apiKey, ...rest } = jc;
	const p = provider && provider.id === jc.providerId ? provider : getProvider(jc.providerId);
	return {
		...rest,
		providerLabel: p?.label ?? jc.provider,
		...keyFlags(jc.provider, apiKey)
	};
}

// ---------------------------------------------------------------- settings

export const DEFAULT_INTEGRITY: IntegritySettings = {
	hiddenTextPolicy: 'exclude',
	screening: {
		enabled: false,
		providerId: null,
		model: null,
		autoOnUpload: false,
		minConfidence: 0.6
	}
};

export const DEFAULT_GRADING: GradingSettings = {
	maxOutputTokens: 16000,
	requestTimeoutMinutes: 15
};
export const GRADING_LIMITS = {
	maxOutputTokens: { min: 256, max: 1_000_000 },
	requestTimeoutMinutes: { min: 1, max: 1440 }
} as const;

export const DEFAULT_REPORT: ReportSettings = { providerId: null, model: null };

function normalizeReport(raw: unknown): ReportSettings {
	const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<
		Record<keyof ReportSettings, unknown>
	>;
	const id = (v: unknown) => (typeof v === 'string' && v ? v : null);
	return { providerId: id(r.providerId), model: id(r.providerId) ? id(r.model) : null };
}

export const DEFAULT_SETTINGS: AppSettings = {
	assistant: DEFAULT_ASSISTANT,
	diagnostics: DEFAULT_DIAGNOSTICS,
	integrity: DEFAULT_INTEGRITY,
	grading: DEFAULT_GRADING,
	report: DEFAULT_REPORT,
	globalConcurrency: 4,
	disagreementThreshold: 0.2
};

/** Fill missing/out-of-range grading limits from DEFAULT_GRADING. */
function normalizeGrading(raw: unknown): GradingSettings {
	const g = (raw && typeof raw === 'object' ? raw : {}) as Partial<
		Record<keyof GradingSettings, unknown>
	>;
	const pick = (k: keyof GradingSettings) => {
		const v = Number(g[k]);
		const { min, max } = GRADING_LIMITS[k];
		return Number.isInteger(v) && v >= min && v <= max ? v : DEFAULT_GRADING[k];
	};
	return {
		maxOutputTokens: pick('maxOutputTokens'),
		requestTimeoutMinutes: pick('requestTimeoutMinutes')
	};
}

const POLICIES = new Set<string>(['exclude', 'annotate', 'include']);

/** Fill missing/invalid integrity fields from DEFAULT_INTEGRITY. */
function normalizeIntegrity(raw: unknown): IntegritySettings {
	const i = (raw && typeof raw === 'object' ? raw : {}) as Partial<IntegritySettings>;
	const s = (i.screening && typeof i.screening === 'object' ? i.screening : {}) as Partial<
		IntegritySettings['screening']
	>;
	const d = DEFAULT_INTEGRITY.screening;
	const mc = Number(s.minConfidence);
	const id = (v: unknown) => (typeof v === 'string' && v ? v : null);
	return {
		hiddenTextPolicy: POLICIES.has(String(i.hiddenTextPolicy))
			? (i.hiddenTextPolicy as HiddenTextPolicy)
			: DEFAULT_INTEGRITY.hiddenTextPolicy,
		screening: {
			enabled: typeof s.enabled === 'boolean' ? s.enabled : d.enabled,
			providerId: id(s.providerId),
			model: id(s.providerId) ? id(s.model) : null,
			autoOnUpload: typeof s.autoOnUpload === 'boolean' ? s.autoOnUpload : d.autoOnUpload,
			minConfidence: Number.isFinite(mc) ? Math.min(1, Math.max(0, mc)) : d.minConfidence
		}
	};
}

export const ASSISTANT_PROMPT_MAX = 20_000;

/** Fill missing/invalid assistant fields from DEFAULT_ASSISTANT. */
function normalizeAssistant(raw: unknown): AssistantConfig {
	const a = (raw && typeof raw === 'object' ? raw : {}) as Partial<
		Record<keyof AssistantConfig, unknown>
	>;
	const s = (v: unknown) => (typeof v === 'string' && v ? v : null);
	const t = Number(a.temperature);
	return {
		providerId: s(a.providerId),
		model: s(a.providerId) ? s(a.model) : null,
		temperature: Number.isFinite(t) ? Math.min(1, Math.max(0, t)) : DEFAULT_ASSISTANT.temperature,
		promptPresetId:
			a.promptPresetId === undefined ? DEFAULT_ASSISTANT.promptPresetId : s(a.promptPresetId),
		systemPrompt:
			typeof a.systemPrompt === 'string' ? a.systemPrompt : DEFAULT_ASSISTANT.systemPrompt
	};
}

export function getSettings(): AppSettings {
	const r = one("SELECT value FROM settings WHERE key = 'app'");
	const stored = j<Partial<AppSettings>>(r?.value, {});
	return {
		assistant: normalizeAssistant(stored.assistant),
		diagnostics: normalizeDiagnostics(stored.diagnostics), // absent before diagnostics existed
		integrity: normalizeIntegrity(stored.integrity), // absent before v12
		grading: normalizeGrading(stored.grading),
		report: normalizeReport(stored.report),
		globalConcurrency: stored.globalConcurrency ?? DEFAULT_SETTINGS.globalConcurrency,
		disagreementThreshold: stored.disagreementThreshold ?? DEFAULT_SETTINGS.disagreementThreshold
	};
}

export interface SettingsPatch {
	assistant?: Partial<AssistantConfig>;
	diagnostics?: Partial<DiagnosticsSettings>;
	integrity?: {
		hiddenTextPolicy?: HiddenTextPolicy;
		screening?: Partial<IntegritySettings['screening']>;
	};
	grading?: Partial<GradingSettings>;
	/** providerId: null clears both; a model must be exposed by the provider (400). */
	report?: Partial<ReportSettings>;
	globalConcurrency?: number;
	disagreementThreshold?: number;
}

/** Message for a model a provider does not expose (assistant / screening validation). */
function notExposed(model: string, p: ProviderConfig): string {
	return (
		`Model "${model}" is not exposed by provider "${p.label}"` +
		(p.exposedModels.length
			? ` (exposed: ${quoteList(p.exposedModels)})`
			: ' (no models exposed yet: connect the provider and choose models)')
	);
}

/** Merge + validate the integrity part of a settings patch (400 on bad provider/model/values). */
function applyIntegrityPatch(
	cur: IntegritySettings,
	ip: NonNullable<SettingsPatch['integrity']>
): IntegritySettings {
	const next: IntegritySettings = { ...cur, screening: { ...cur.screening } };
	if (ip.hiddenTextPolicy !== undefined) {
		if (!POLICIES.has(ip.hiddenTextPolicy))
			throw new RepoError("hiddenTextPolicy must be 'exclude', 'annotate' or 'include'", 400);
		next.hiddenTextPolicy = ip.hiddenTextPolicy;
	}
	const sp = ip.screening;
	if (!sp) return next;
	const s = next.screening;
	if (sp.enabled !== undefined) s.enabled = sp.enabled;
	if (sp.autoOnUpload !== undefined) s.autoOnUpload = sp.autoOnUpload;
	if (sp.minConfidence !== undefined) {
		if (!(sp.minConfidence >= 0 && sp.minConfidence <= 1))
			throw new RepoError('Screening minConfidence must be between 0 and 1', 400);
		s.minConfidence = sp.minConfidence;
	}
	if (sp.providerId !== undefined || sp.model !== undefined) {
		if (sp.providerId === null) {
			if (sp.model) throw new RepoError('Choose a provider for the screening model', 400);
			s.providerId = null;
			s.model = null;
		} else {
			const providerId = sp.providerId ?? s.providerId;
			if (!providerId) throw new RepoError('Choose a provider for the screening model', 400);
			const p = getProvider(providerId);
			if (!p)
				throw new RepoError('Screening providerId does not refer to a configured provider', 400);
			let model = sp.model !== undefined ? sp.model || null : s.model;
			if (sp.model === undefined && model && !p.exposedModels.includes(model)) model = null;
			if (model && !p.exposedModels.includes(model)) throw new RepoError(notExposed(model, p), 400);
			s.providerId = p.id;
			s.model = model;
		}
	}
	return next;
}

/**
 * Patch settings; `assistant` fields are merged. Validates (400) that the assistant's provider exists
 * and exposes its model, temperature is 0..1 and the prompt fits. `providerId: null` clears provider
 * and model; changing the provider without a model keeps the model only if the new provider exposes it.
 */
export function updateSettings(patch: SettingsPatch): AppSettings {
	const cur = getSettings();
	const next: AppSettings = {
		...cur,
		assistant: { ...cur.assistant },
		diagnostics: { ...cur.diagnostics }
	};
	const dp = patch.diagnostics;
	if (dp?.capturePayloads !== undefined) {
		if (!['off', 'failures', 'all'].includes(dp.capturePayloads))
			throw new RepoError("capturePayloads must be 'off', 'failures' or 'all'", 400);
		next.diagnostics.capturePayloads = dp.capturePayloads;
	}
	if (dp?.maxPayloadMB !== undefined) {
		if (
			!Number.isInteger(dp.maxPayloadMB) ||
			dp.maxPayloadMB < PAYLOAD_MB_MIN ||
			dp.maxPayloadMB > PAYLOAD_MB_MAX
		)
			throw new RepoError(
				`maxPayloadMB must be a whole number between ${PAYLOAD_MB_MIN} and ${PAYLOAD_MB_MAX}`,
				400
			);
		next.diagnostics.maxPayloadMB = dp.maxPayloadMB;
	}
	if (patch.grading) {
		next.grading = { ...cur.grading };
		for (const k of ['maxOutputTokens', 'requestTimeoutMinutes'] as const) {
			const v = patch.grading[k];
			if (v === undefined) continue;
			const { min, max } = GRADING_LIMITS[k];
			if (!Number.isInteger(v) || v < min || v > max)
				throw new RepoError(`${k} must be a whole number between ${min} and ${max}`, 400);
			next.grading[k] = v;
		}
	}
	const rp = patch.report;
	if (rp && (rp.providerId !== undefined || rp.model !== undefined)) {
		if (rp.providerId === null) {
			if (rp.model) throw new RepoError('Choose a provider for the report model', 400);
			next.report = { providerId: null, model: null };
		} else {
			const providerId = rp.providerId ?? cur.report.providerId;
			if (!providerId) throw new RepoError('Choose a provider for the report model', 400);
			const p = getProvider(providerId);
			if (!p) throw new RepoError('Report providerId does not refer to a configured provider', 400);
			let model = rp.model !== undefined ? rp.model || null : cur.report.model;
			if (rp.model === undefined && model && !p.exposedModels.includes(model)) model = null;
			if (model && !p.exposedModels.includes(model)) throw new RepoError(notExposed(model, p), 400);
			next.report = { providerId: p.id, model };
		}
	}
	if (patch.globalConcurrency !== undefined) next.globalConcurrency = patch.globalConcurrency;
	if (patch.disagreementThreshold !== undefined)
		next.disagreementThreshold = patch.disagreementThreshold;
	if (patch.integrity) next.integrity = applyIntegrityPatch(cur.integrity, patch.integrity);
	const ap = patch.assistant;
	if (ap) {
		const a = next.assistant;
		if (ap.temperature !== undefined) {
			if (!(ap.temperature >= 0 && ap.temperature <= 1))
				throw new RepoError('Assistant temperature must be between 0 and 1', 400);
			a.temperature = ap.temperature;
		}
		if (ap.systemPrompt !== undefined) {
			if (ap.systemPrompt.length > ASSISTANT_PROMPT_MAX)
				throw new RepoError(
					`Assistant system prompt is too long (max ${ASSISTANT_PROMPT_MAX} characters)`,
					400
				);
			a.systemPrompt = ap.systemPrompt;
		}
		if (ap.promptPresetId !== undefined) a.promptPresetId = ap.promptPresetId || null;
		if (ap.providerId !== undefined || ap.model !== undefined) {
			if (ap.providerId === null) {
				if (ap.model) throw new RepoError('Choose a provider for the assistant model', 400);
				a.providerId = null;
				a.model = null;
			} else {
				const providerId = ap.providerId ?? a.providerId;
				if (!providerId) throw new RepoError('Choose a provider for the assistant model', 400);
				const p = getProvider(providerId);
				if (!p)
					throw new RepoError('Assistant providerId does not refer to a configured provider', 400);
				let model = ap.model !== undefined ? ap.model || null : a.model;
				if (ap.model === undefined && model && !p.exposedModels.includes(model)) model = null;
				if (model && !p.exposedModels.includes(model))
					throw new RepoError(notExposed(model, p), 400);
				a.providerId = p.id;
				a.model = model;
			}
		}
	}
	run(
		"INSERT INTO settings (key, value) VALUES ('app', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
		JSON.stringify(next)
	);
	// The judge-facing text depends on the policy and on which screening flags count.
	if (
		next.integrity.hiddenTextPolicy !== cur.integrity.hiddenTextPolicy ||
		next.integrity.screening.minConfidence !== cur.integrity.screening.minConfidence
	)
		refreshAllContentHashes();
	return next;
}

// ---------------------------------------------------------------- rubrics

/** Stored default levels; anything invalid/missing reads as the generic 0–4 set. */
function readDefaultLevels(raw: unknown): ScoreLevel[] {
	const parsed = j<ScoreLevel[]>(raw, []);
	try {
		return normalizeDefaultLevels(parsed);
	} catch {
		return genericLevels();
	}
}

/** normalizeDefaultLevels as a 400 RepoError. */
function checkDefaultLevels(levels: ScoreLevel[]): ScoreLevel[] {
	try {
		return normalizeDefaultLevels(levels);
	} catch (e) {
		throw new RepoError(e instanceof Error ? e.message : 'Invalid default levels');
	}
}

function rowToRubric(r: Row): Rubric {
	return {
		id: txt(r.id),
		name: txt(r.name),
		description: txt(r.description),
		context: txt(r.context),
		version: Number(r.version),
		assumptions: j<Assumption[]>(r.assumptions, []),
		defaultLevels: readDefaultLevels(r.default_levels),
		createdAt: txt(r.created_at),
		updatedAt: txt(r.updated_at)
	};
}

export function listRubrics(): Rubric[] {
	return all('SELECT * FROM rubrics ORDER BY updated_at DESC').map(rowToRubric);
}

export function getRubric(id: string): Rubric | undefined {
	const r = one('SELECT * FROM rubrics WHERE id = ?', id);
	return r ? rowToRubric(r) : undefined;
}

function requireRubric(id: string): Rubric {
	const r = getRubric(id);
	if (!r) throw new RepoError('Rubric not found', 404);
	return r;
}

function writeRubric(r: Rubric): void {
	run(
		`INSERT INTO rubrics (id,name,description,context,version,assumptions,default_levels,created_at,updated_at)
		 VALUES (?,?,?,?,?,?,?,?,?)
		 ON CONFLICT(id) DO UPDATE SET name=excluded.name, description=excluded.description, context=excluded.context,
		   version=excluded.version, assumptions=excluded.assumptions, default_levels=excluded.default_levels,
		   updated_at=excluded.updated_at`,
		r.id,
		r.name,
		r.description,
		r.context,
		r.version,
		JSON.stringify(r.assumptions),
		JSON.stringify(r.defaultLevels),
		r.createdAt,
		r.updatedAt
	);
}

export function createRubric(input: {
	name: string;
	description?: string;
	context?: string;
	assumptions?: Assumption[];
	/** Validated (2..11 levels, unique integer scores, labels); defaults to the generic 0–4 set. */
	defaultLevels?: ScoreLevel[];
}): Rubric {
	const t = now();
	const levels = input.defaultLevels ? checkDefaultLevels(input.defaultLevels) : genericLevels();
	const r: Rubric = {
		id: randomUUID(),
		name: input.name,
		description: input.description ?? '',
		context: input.context ?? '',
		version: 1,
		assumptions: input.assumptions ?? [],
		defaultLevels: levels,
		createdAt: t,
		updatedAt: t
	};
	writeRubric(r);
	return r;
}

/** Deletes the rubric and (via FK cascade) its criteria, documents, grades, chat; removes uploaded files. */
export function deleteRubric(id: string): void {
	const docs = listDocuments(id);
	run('DELETE FROM rubrics WHERE id = ?', id);
	for (const d of docs) removeUploads(d.id);
}

// ---------------------------------------------------------------- criteria

type StoredCriterion = Criterion & { measuresAuthoredHash: string | null };

function rowToCriterion(r: Row): StoredCriterion {
	return {
		id: txt(r.id),
		rubricId: txt(r.rubric_id),
		parentId: str(r.parent_id),
		order: Number(r.ord),
		title: txt(r.title),
		description: txt(r.description),
		weight: Number(r.weight),
		scaleMin: Number(r.scale_min),
		scaleMax: Number(r.scale_max),
		levels: j<ScoreLevel[]>(r.levels, []),
		levelsMode: r.levels_mode === 'inherit' ? 'inherit' : 'custom',
		assumptions: j<Assumption[]>(r.assumptions, []),
		measures: j<Measure[]>(r.measures, []),
		compileStatus: r.compile_status as Criterion['compileStatus'],
		hash: txt(r.hash),
		updatedAt: txt(r.updated_at),
		measuresAuthoredHash: str(r.measures_authored_hash)
	};
}

function strip(c: StoredCriterion): Criterion {
	const out: Partial<StoredCriterion> = { ...c };
	delete out.measuresAuthoredHash;
	return out as Criterion;
}

function listStoredCriteria(rubricId: string): StoredCriterion[] {
	return all('SELECT * FROM criteria WHERE rubric_id = ? ORDER BY ord, title', rubricId).map(
		rowToCriterion
	);
}

/** Criteria of a rubric, ordered by `order` (tree structure via parentId). */
export function listCriteria(rubricId: string): Criterion[] {
	return listStoredCriteria(rubricId).map(strip);
}

export function getCriterion(id: string): Criterion | undefined {
	const r = one('SELECT * FROM criteria WHERE id = ?', id);
	return r ? strip(rowToCriterion(r)) : undefined;
}

/**
 * Whether the criterion's measures were compiled from its current authored fields (title,
 * description, scale, levels, assumptions); false without measures.
 */
export function measuresCurrent(id: string): boolean {
	const r = one('SELECT * FROM criteria WHERE id = ?', id);
	if (!r) return false;
	const c = rowToCriterion(r);
	return c.measures.length > 0 && c.measuresAuthoredHash === authoredHash(c);
}

/**
 * After an edit that keeps the measures' meaning (renumbering the levels' scores, see rescale): mark
 * the measures compiled for the criterion's current authored fields, so they don't count as stale.
 */
export function keepMeasuresCompiled(id: string): Criterion | undefined {
	const r = one('SELECT * FROM criteria WHERE id = ?', id);
	if (!r) return undefined;
	const c = rowToCriterion(r);
	if (!c.measures.length) return strip(c);
	c.measuresAuthoredHash = authoredHash(c);
	c.compileStatus = 'compiled';
	writeCriterion(c);
	const out = strip(c);
	publish(c.rubricId, { type: 'criterion', criterion: out });
	return out;
}

function writeCriterion(c: StoredCriterion): void {
	run(
		`INSERT INTO criteria (id,rubric_id,parent_id,ord,title,description,weight,scale_min,scale_max,levels,levels_mode,assumptions,measures,compile_status,hash,measures_authored_hash,updated_at)
		 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
		 ON CONFLICT(id) DO UPDATE SET parent_id=excluded.parent_id, ord=excluded.ord, title=excluded.title,
		   description=excluded.description, weight=excluded.weight, scale_min=excluded.scale_min, scale_max=excluded.scale_max,
		   levels=excluded.levels, levels_mode=excluded.levels_mode, assumptions=excluded.assumptions, measures=excluded.measures,
		   compile_status=excluded.compile_status, hash=excluded.hash, measures_authored_hash=excluded.measures_authored_hash,
		   updated_at=excluded.updated_at`,
		c.id,
		c.rubricId,
		c.parentId,
		c.order,
		c.title,
		c.description,
		c.weight,
		c.scaleMin,
		c.scaleMax,
		JSON.stringify(c.levels),
		c.levelsMode,
		JSON.stringify(c.assumptions),
		JSON.stringify(c.measures),
		c.compileStatus,
		c.hash,
		c.measuresAuthoredHash,
		c.updatedAt
	);
}

/**
 * Mark a criterion's compile status without changing its content (e.g. engine sets 'error' when
 * compilation fails). Publishes a `criterion` event. Not a structural edit: no version bump.
 */
export function setCompileStatus(
	criterionId: string,
	status: Criterion['compileStatus']
): Criterion {
	const r = one('SELECT * FROM criteria WHERE id = ?', criterionId);
	if (!r) throw new RepoError('Criterion not found', 404);
	const c = rowToCriterion(r);
	c.compileStatus = status;
	c.updatedAt = now();
	writeCriterion(c);
	const out = strip(c);
	publish(c.rubricId, { type: 'criterion', criterion: out });
	return out;
}

// ---------------------------------------------------------------- documents

function rowToFile(r: Row): DocumentFile {
	return {
		id: txt(r.id),
		documentId: txt(r.document_id),
		filename: txt(r.filename),
		archivePath: str(r.archive_path),
		order: Number(r.ord),
		kind: r.kind === 'docx' ? 'docx' : 'pdf',
		pageBasis: r.page_basis === 'rendered' || r.page_basis === 'estimated' ? r.page_basis : 'pdf',
		sizeBytes: Number(r.size_bytes),
		pageCount: Number(r.page_count),
		sha256: txt(r.sha256),
		status: r.status === 'ready' ? 'ready' : 'error',
		error: str(r.error),
		excluded: Number(r.excluded) === 1
	};
}

function sourceExists(sourcePath: string | null): boolean {
	if (!sourcePath) return false;
	try {
		return existsSync(resolveStoragePath(sourcePath));
	} catch {
		return false;
	}
}

function rowToDocument(
	r: Row,
	files: DocumentFile[],
	integrity: EvalDocument['integrity'] = null
): EvalDocument {
	return {
		id: txt(r.id),
		rubricId: txt(r.rubric_id),
		filename: txt(r.filename),
		source: r.source === 'zip' ? 'zip' : 'pdf',
		sizeBytes: Number(r.size_bytes),
		pageCount: Number(r.page_count),
		sha256: txt(r.sha256),
		files,
		contentHash: txt(r.content_hash),
		hasSource: sourceExists(str(r.source_path)),
		skipped: j<EvalDocument['skipped']>(r.skipped, []),
		integrity,
		screening: screeningOf(r),
		status: r.status as EvalDocument['status'],
		error: str(r.error),
		uploadedAt: txt(r.uploaded_at)
	};
}

const minConfidence = () => getSettings().integrity.screening.minConfidence;

export function listDocuments(rubricId: string): EvalDocument[] {
	const byDoc = new Map<string, DocumentFile[]>();
	for (const f of all(
		`SELECT f.* FROM document_files f JOIN documents d ON d.id = f.document_id
		 WHERE d.rubric_id = ? ORDER BY f.ord, f.id`,
		rubricId
	).map(rowToFile)) {
		const list = byDoc.get(f.documentId);
		if (list) list.push(f);
		else byDoc.set(f.documentId, [f]);
	}
	const rows = all(
		'SELECT * FROM documents WHERE rubric_id = ? ORDER BY uploaded_at, filename',
		rubricId
	);
	const summaries = integritySummaries(
		rows.map((r) => txt(r.id)),
		minConfidence()
	);
	return rows.map((r) =>
		rowToDocument(r, byDoc.get(txt(r.id)) ?? [], summaries.get(txt(r.id)) ?? null)
	);
}

export function getDocument(id: string): EvalDocument | undefined {
	const r = one('SELECT * FROM documents WHERE id = ?', id);
	return r
		? rowToDocument(
				r,
				listDocumentFiles(id),
				integritySummaries([id], minConfidence()).get(id) ?? null
			)
		: undefined;
}

/** A submission's files in reading order. */
export function listDocumentFiles(documentId: string): DocumentFile[] {
	return all('SELECT * FROM document_files WHERE document_id = ? ORDER BY ord, id', documentId).map(
		rowToFile
	);
}

/** A file of a submission plus the absolute path of its stored PDF/.docx. */
export function getDocumentFile(
	documentId: string,
	fileId: string
): { file: DocumentFile; path: string } | undefined {
	const r = one(
		'SELECT * FROM document_files WHERE document_id = ? AND id = ?',
		documentId,
		fileId
	);
	return r ? { file: rowToFile(r), path: resolveStoragePath(txt(r.storage_path)) } : undefined;
}

/** All pages of a submission, ordered by file order then page (page numbers are per file). */
export function getDocumentPages(id: string): DocumentPage[] {
	return all(
		`SELECT p.file_id, f.filename, p.page, p.text FROM document_pages p
		 JOIN document_files f ON f.id = p.file_id
		 WHERE p.document_id = ? ORDER BY f.ord, f.id, p.page`,
		id
	).map((r) => ({
		fileId: txt(r.file_id),
		fileName: txt(r.filename),
		page: Number(r.page),
		text: txt(r.text)
	}));
}

export function createDocument(input: {
	id?: string;
	rubricId: string;
	filename: string;
	sizeBytes: number;
	sha256: string;
	source?: EvalDocument['source'];
	skipped?: EvalDocument['skipped'];
	status?: EvalDocument['status'];
	/** Retained original archive, relative to the data dir (see setDocumentSource). */
	sourcePath?: string | null;
}): EvalDocument {
	requireRubric(input.rubricId);
	const d: EvalDocument = {
		id: input.id ?? randomUUID(),
		rubricId: input.rubricId,
		filename: input.filename,
		source: input.source ?? 'pdf',
		sizeBytes: input.sizeBytes,
		pageCount: 0,
		sha256: input.sha256,
		files: [],
		contentHash: documentContentHash([]),
		hasSource: sourceExists(input.sourcePath ?? null),
		skipped: input.skipped ?? [],
		integrity: null,
		screening: { status: 'none', at: null, error: null },
		status: input.status ?? 'processing',
		error: null,
		uploadedAt: now()
	};
	run(
		`INSERT INTO documents (id,rubric_id,filename,source,size_bytes,page_count,sha256,skipped,status,error,uploaded_at,content_hash,source_path)
		 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		d.id,
		d.rubricId,
		d.filename,
		d.source,
		d.sizeBytes,
		d.pageCount,
		d.sha256,
		JSON.stringify(d.skipped),
		d.status,
		d.error,
		d.uploadedAt,
		d.contentHash,
		input.sourcePath ?? null
	);
	return d;
}

export function updateDocument(
	id: string,
	patch: Partial<Pick<EvalDocument, 'filename' | 'pageCount' | 'status' | 'error' | 'skipped'>>
): EvalDocument {
	const cur = getDocument(id);
	if (!cur) throw new RepoError('Document not found', 404);
	const d: EvalDocument = { ...cur };
	for (const [k, v] of Object.entries(patch)) {
		if (v !== undefined) (d as unknown as Record<string, unknown>)[k] = v;
	}
	run(
		'UPDATE documents SET filename=?, page_count=?, status=?, error=?, skipped=? WHERE id=?',
		d.filename,
		d.pageCount,
		d.status,
		d.error,
		JSON.stringify(d.skipped),
		id
	);
	return d;
}

/**
 * The judge-facing pages of a submission under the current integrity settings (hidden-text policy,
 * screening flags ≥ minConfidence), plus the scans/flags they were built from. See integrity.judgeView.
 */
export function getJudgeView(documentId: string): JudgeView {
	const s = getSettings().integrity;
	return judgeView(
		documentId,
		judgedPages(documentId),
		s.hiddenTextPolicy,
		s.screening.minConfidence
	);
}

/** The pages of a submission's files that are not excluded from judging. */
function judgedPages(documentId: string): DocumentPage[] {
	const excluded = new Set(
		all('SELECT id FROM document_files WHERE document_id = ? AND excluded = 1', documentId).map(
			(r) => txt(r.id)
		)
	);
	const pages = getDocumentPages(documentId);
	return excluded.size ? pages.filter((p) => !excluded.has(p.fileId)) : pages;
}

/**
 * Include or exclude one file of a submission from what the judges receive. Refreshes the content
 * hash (grades made with the other choice become outdated) and publishes the document.
 */
export function setFileExcluded(
	documentId: string,
	fileId: string,
	excluded: boolean
): EvalDocument {
	const r = run(
		'UPDATE document_files SET excluded = ? WHERE id = ? AND document_id = ?',
		excluded ? 1 : 0,
		fileId,
		documentId
	);
	if (!Number(r.changes)) throw new RepoError('File not found in this submission', 404);
	refreshContentHash(documentId);
	const d = getDocument(documentId)!;
	publish(d.rubricId, { type: 'document', document: d });
	return d;
}

/**
 * Recompute and store a submission's contentHash: sha256 over its files' sha256s in file order, plus
 * the digest of the judge-facing text when that differs from the raw text (hash.documentContentHash).
 * Called whenever files are added/removed/scanned, screening results change, or the hidden-text policy /
 * screening minConfidence change; grades whose documentHash differs become stale.
 */
export function refreshContentHash(documentId: string): string {
	// Excluded files are left out: excluding or re-including one outdates the grades.
	const shas = all(
		'SELECT sha256 FROM document_files WHERE document_id = ? AND excluded = 0 ORDER BY ord, id',
		documentId
	).map((r) => txt(r.sha256));
	const s = getSettings().integrity;
	const digest = judgeTextDigest(
		documentId,
		judgedPages(documentId),
		s.hiddenTextPolicy,
		s.screening.minConfidence
	);
	const hash = documentContentHash(shas, digest);
	run('UPDATE documents SET content_hash = ? WHERE id = ?', hash, documentId);
	return hash;
}

/**
 * Recompute every submission's contentHash (after an integrity-settings change). Publishes a
 * `document` event for each submission whose hash changed. Returns their ids.
 */
export function refreshAllContentHashes(): string[] {
	const changed: string[] = [];
	for (const r of all('SELECT id, content_hash FROM documents')) {
		const id = txt(r.id);
		if (refreshContentHash(id) !== txt(r.content_hash)) changed.push(id);
	}
	for (const id of changed) {
		const d = getDocument(id);
		if (d) publish(d.rubricId, { type: 'document', document: d });
	}
	return changed;
}

/** Total non-blank characters of a submission's page text (0 → no text layer). */
export function documentTextChars(documentId: string): number {
	const r = one(
		'SELECT COALESCE(SUM(LENGTH(TRIM(text))), 0) AS n FROM document_pages WHERE document_id = ?',
		documentId
	);
	return Number(r?.n ?? 0);
}

/** Absolute path of the retained original archive, if one is recorded and still on disk. */
export function getDocumentSourcePath(documentId: string): string | undefined {
	const r = one('SELECT source_path FROM documents WHERE id = ?', documentId);
	const sp = str(r?.source_path);
	return sp && sourceExists(sp) ? resolveStoragePath(sp) : undefined;
}

/** Record the retained original archive (relative to the data dir; null forgets it). */
export function setDocumentSource(documentId: string, sourcePath: string | null): void {
	run('UPDATE documents SET source_path = ? WHERE id = ?', sourcePath, documentId);
}

/** Other submissions that reference the same retained archive (zip uploaded in 'split' mode). */
export function documentsSharingSource(documentId: string): string[] {
	const r = one('SELECT source_path FROM documents WHERE id = ?', documentId);
	const sp = str(r?.source_path);
	if (!sp) return [];
	return all(
		'SELECT id FROM documents WHERE source_path = ? AND id != ? ORDER BY uploaded_at, id',
		sp,
		documentId
	).map((x) => txt(x.id));
}

/**
 * Add a file to a submission. `storagePath` is relative to the data dir (default
 * `uploads/<docId>/<fileId>.pdf`, see db.fileStoragePath).
 */
export function addDocumentFile(input: {
	id?: string;
	documentId: string;
	filename: string;
	archivePath?: string | null;
	order: number;
	kind?: DocumentFile['kind'];
	pageBasis?: DocumentFile['pageBasis'];
	sizeBytes: number;
	sha256: string;
	storagePath?: string;
	status?: DocumentFile['status'];
	error?: string | null;
}): DocumentFile {
	const id = input.id ?? randomUUID();
	const f: DocumentFile = {
		id,
		documentId: input.documentId,
		filename: input.filename,
		archivePath: input.archivePath ?? null,
		order: input.order,
		kind: input.kind ?? 'pdf',
		pageBasis: input.pageBasis ?? (input.kind === 'docx' ? 'estimated' : 'pdf'),
		sizeBytes: input.sizeBytes,
		pageCount: 0,
		sha256: input.sha256,
		status: input.status ?? 'ready',
		error: input.error ?? null,
		excluded: false
	};
	run(
		`INSERT INTO document_files (id,document_id,filename,archive_path,ord,size_bytes,page_count,sha256,status,error,storage_path,kind,page_basis)
		 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		f.id,
		f.documentId,
		f.filename,
		f.archivePath,
		f.order,
		f.sizeBytes,
		f.pageCount,
		f.sha256,
		f.status,
		f.error,
		input.storagePath ?? fileStoragePath(input.documentId, id, f.kind),
		f.kind,
		f.pageBasis
	);
	refreshContentHash(f.documentId);
	return f;
}

/**
 * Remove one file of a submission: its row (pages cascade) and its stored upload. Refuses (409) to
 * remove the last file. Recomputes the content hash; grades are kept (they become stale by hash).
 */
export function deleteDocumentFile(documentId: string, fileId: string): void {
	const r = one(
		'SELECT storage_path FROM document_files WHERE document_id = ? AND id = ?',
		documentId,
		fileId
	);
	if (!r) throw new RepoError('File not found', 404);
	const n = Number(
		one('SELECT COUNT(*) AS n FROM document_files WHERE document_id = ?', documentId)?.n ?? 0
	);
	if (n <= 1)
		throw new RepoError(
			'A submission needs at least one file; delete the submission instead of its last file',
			409
		);
	tx(() => {
		run('DELETE FROM document_files WHERE id = ?', fileId);
		refreshContentHash(documentId);
	});
	const sp = txt(r.storage_path);
	// Only files inside this submission's own upload dir (never a legacy path shared with nothing else).
	if (
		(sp.startsWith(`uploads/${documentId}/`) && sp !== sourceStoragePath(documentId)) ||
		sp === `uploads/${documentId}.pdf`
	)
		rmSync(resolveStoragePath(sp), { force: true });
}

export function updateDocumentFile(
	id: string,
	patch: Partial<Pick<DocumentFile, 'pageCount' | 'status' | 'error' | 'pageBasis'>>
): void {
	const r = one('SELECT * FROM document_files WHERE id = ?', id);
	if (!r) throw new RepoError('File not found', 404);
	const f = {
		...rowToFile(r),
		...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined))
	};
	run(
		'UPDATE document_files SET page_count=?, status=?, error=?, page_basis=? WHERE id=?',
		f.pageCount,
		f.status,
		f.error,
		f.pageBasis,
		id
	);
}

/** Replace one file's per-page text (1-based pages within the file). */
export function setFilePages(
	documentId: string,
	fileId: string,
	pages: { page: number; text: string }[]
): void {
	tx(() => {
		run('DELETE FROM document_pages WHERE file_id = ?', fileId);
		const ins = db().prepare(
			'INSERT INTO document_pages (document_id, file_id, page, text) VALUES (?,?,?,?)'
		);
		for (const p of pages) ins.run(documentId, fileId, p.page, p.text);
	});
}

/** Remove a submission's stored PDFs: `uploads/<docId>/` and the legacy `uploads/<docId>.pdf`. */
function removeUploads(documentId: string): void {
	rmSync(documentUploadDir(documentId), { recursive: true, force: true });
	rmSync(uploadPath(documentId), { force: true });
}

/**
 * Deletes the document, its files, pages and grades (FK cascade) and its uploaded files. A retained
 * archive stored in this submission's directory but still referenced by other submissions (zip split
 * mode) is moved to the first of those (`uploads/<otherId>/source.zip`) instead of being deleted.
 */
export function deleteDocument(id: string): void {
	const sp = str(one('SELECT source_path FROM documents WHERE id = ?', id)?.source_path);
	const others = documentsSharingSource(id);
	if (sp && others.length && sp.startsWith(`uploads/${id}/`)) {
		const target = sourceStoragePath(others[0]);
		try {
			const from = resolveStoragePath(sp);
			if (existsSync(from)) {
				const to = resolveStoragePath(target);
				mkdirSync(dirname(to), { recursive: true });
				renameSync(from, to);
			}
			run('UPDATE documents SET source_path = ? WHERE source_path = ?', target, sp);
		} catch (e) {
			console.error('[repo] could not keep a shared source archive', e);
		}
	}
	run('DELETE FROM documents WHERE id = ?', id);
	removeUploads(id);
}

// ---------------------------------------------------------------- grades

/** Grades stored before v5 have evidence without `file` → null. */
function normalizeMeasureResults(list: MeasureResult[]): MeasureResult[] {
	return list.map((m) => ({
		...m,
		evidence: (m.evidence ?? []).map((e) => ({ ...e, file: e.file ?? null }))
	}));
}

function rowToGrade(r: Row): Grade {
	const num = (v: unknown) => (v == null ? null : Number(v));
	return {
		id: txt(r.id),
		rubricId: txt(r.rubric_id),
		documentId: txt(r.document_id),
		criterionId: txt(r.criterion_id),
		judgeId: txt(r.judge_id),
		criterionHash: txt(r.criterion_hash),
		judgeHash: txt(r.judge_hash),
		documentHash: txt(r.document_hash),
		rubricVersion: Number(r.rubric_version),
		status: r.status as Grade['status'],
		measureResults: normalizeMeasureResults(j<MeasureResult[]>(r.measure_results, [])),
		score: num(r.score),
		normalized: num(r.normalized),
		confidence: num(r.confidence),
		summary: txt(r.summary),
		error: str(r.error),
		durationMs: num(r.duration_ms),
		createdAt: txt(r.created_at),
		updatedAt: txt(r.updated_at)
	};
}

export function listGrades(rubricId: string): Grade[] {
	return all('SELECT * FROM grades WHERE rubric_id = ?', rubricId).map(rowToGrade);
}

export function getGrade(
	documentId: string,
	criterionId: string,
	judgeId: string
): Grade | undefined {
	const r = one(
		'SELECT * FROM grades WHERE document_id = ? AND criterion_id = ? AND judge_id = ?',
		documentId,
		criterionId,
		judgeId
	);
	return r ? rowToGrade(r) : undefined;
}

/**
 * Insert or replace the grade for (documentId, criterionId, judgeId). Only the latest is kept;
 * the stored row takes g.id. Does NOT publish events (the engine publishes `grade`).
 */
export function upsertGrade(g: Grade): Grade {
	run(
		`INSERT INTO grades (id,rubric_id,document_id,criterion_id,judge_id,criterion_hash,judge_hash,rubric_version,status,measure_results,score,normalized,confidence,summary,error,duration_ms,created_at,updated_at,document_hash)
		 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
		 ON CONFLICT(document_id, criterion_id, judge_id) DO UPDATE SET id=excluded.id, rubric_id=excluded.rubric_id,
		   criterion_hash=excluded.criterion_hash, judge_hash=excluded.judge_hash, document_hash=excluded.document_hash,
		   rubric_version=excluded.rubric_version, status=excluded.status,
		   measure_results=excluded.measure_results, score=excluded.score, normalized=excluded.normalized,
		   confidence=excluded.confidence, summary=excluded.summary, error=excluded.error, duration_ms=excluded.duration_ms,
		   created_at=excluded.created_at, updated_at=excluded.updated_at`,
		g.id,
		g.rubricId,
		g.documentId,
		g.criterionId,
		g.judgeId,
		g.criterionHash,
		g.judgeHash ?? '',
		g.rubricVersion,
		g.status,
		JSON.stringify(g.measureResults ?? []),
		g.score,
		g.normalized,
		g.confidence,
		g.summary ?? '',
		g.error,
		g.durationMs,
		g.createdAt,
		g.updatedAt,
		g.documentHash ?? ''
	);
	return g;
}

export function deleteGradesForCriterion(criterionId: string): void {
	run('DELETE FROM grades WHERE criterion_id = ?', criterionId);
}

/** SQL: a queue item exists for this grade's cell. */
const HAS_QUEUE_ITEM = `EXISTS (SELECT 1 FROM queue_items q WHERE q.kind = 'grade'
	AND q.document_id = grades.document_id AND q.criterion_id = grades.criterion_id AND q.judge_id = grades.judge_id)`;

/**
 * Startup housekeeping (the same rule as migration v11) for grades left 'queued'/'running' with NO queue
 * item: one that still carries a previous completed result (score or measure results) goes back to
 * 'done'; any other becomes 'error' "Interrupted (server restarted)". Cells with a queue item are left
 * to queue recovery.
 */
export function settleOrphanGrades(): { restored: number; failed: number } {
	const t = now();
	return tx(() => {
		const restored = run(
			`UPDATE grades SET status = 'done', error = NULL, updated_at = ?
			 WHERE status IN ('queued', 'running') AND NOT ${HAS_QUEUE_ITEM}
			   AND (score IS NOT NULL OR COALESCE(measure_results, '[]') NOT IN ('', '[]'))`,
			t
		);
		const failed = run(
			`UPDATE grades SET status = 'error', error = 'Interrupted (server restarted)', updated_at = ?
			 WHERE status IN ('queued', 'running') AND NOT ${HAS_QUEUE_ITEM}`,
			t
		);
		return { restored: Number(restored.changes), failed: Number(failed.changes) };
	});
}

/** Startup recovery: grades of queued cells that were 'running' go back to 'queued' (data kept). */
export function requeueRunningGrades(): number {
	return Number(
		run(
			`UPDATE grades SET status = 'queued', error = NULL, updated_at = ? WHERE status = 'running' AND ${HAS_QUEUE_ITEM}`,
			now()
		).changes
	);
}

// ---------------------------------------------------------------- changes

function rowToChange(r: Row): RubricChange {
	return {
		id: txt(r.id),
		rubricId: txt(r.rubric_id),
		version: Number(r.version),
		summary: txt(r.summary),
		source: r.source as RubricChange['source'],
		affectedCriterionIds: j<string[]>(r.affected_criterion_ids, []),
		createdAt: txt(r.created_at)
	};
}

/** Newest first. */
export function listChanges(rubricId: string): RubricChange[] {
	return all(
		'SELECT * FROM rubric_changes WHERE rubric_id = ? ORDER BY version DESC, created_at DESC',
		rubricId
	).map(rowToChange);
}

// ---------------------------------------------------------------- applyEdits

function wouldCycle(
	byId: Map<string, StoredCriterion>,
	id: string,
	newParent: string | null
): boolean {
	let p = newParent;
	const seen = new Set<string>();
	while (p) {
		if (p === id || seen.has(p)) return true;
		seen.add(p);
		p = byId.get(p)?.parentId ?? null;
	}
	return false;
}

function cleanLevels(levels: ScoreLevel[]): ScoreLevel[] {
	return [...levels]
		.map((l) => ({ score: Number(l.score), label: l.label ?? '', descriptor: l.descriptor ?? '' }))
		.sort((a, b) => a.score - b.score);
}

/**
 * The single mutation path for rubric structure (editor, chat proposals and the compiler).
 * Applies all edits in one transaction; recomputes hashes; maintains compileStatus; bumps version;
 * records a RubricChange; publishes `rubric` + `criterion` events after commit.
 * affectedCriterionIds = surviving criteria whose grading hash changed (new criteria included).
 */
export function applyEdits(
	rubricId: string,
	edits: RubricEdit[],
	meta: { summary: string; source: RubricChange['source'] }
): {
	rubric: Rubric;
	criteria: Criterion[];
	change: RubricChange;
	affectedCriterionIds: string[];
	/** Criteria created by add_criterion / clone_criterion (clone roots before their descendants). */
	createdCriterionIds: string[];
} {
	const result = tx(() => {
		const rubric = requireRubric(rubricId);
		const existing = listStoredCriteria(rubricId);
		const before = new Map(existing.map((c) => [c.id, JSON.stringify(c)]));
		const oldHash = new Map(existing.map((c) => [c.id, c.hash]));
		const byId = new Map(existing.map((c) => [c.id, structuredClone(c)]));
		const removed = new Set<string>();
		const compiledNow = new Set<string>();
		const t = now();
		const assumptionSource: Assumption['source'] = meta.source === 'chat' ? 'chat' : 'user';
		const created: string[] = [];
		/** Invariant for levelsMode 'inherit': levels/scale mirror the rubric defaults. */
		const materialize = (c: StoredCriterion) => {
			c.levels = copyLevels(rubric.defaultLevels);
			const s = levelsScale(rubric.defaultLevels);
			c.scaleMin = s.scaleMin;
			c.scaleMax = s.scaleMax;
		};

		const need = (id: string) => {
			const c = byId.get(id);
			if (!c) throw new RepoError(`Criterion not found: ${id}`, 404);
			return c;
		};
		const checkParent = (parentId: string | null | undefined) => {
			if (parentId && !byId.has(parentId))
				throw new RepoError(`Parent criterion not found: ${parentId}`, 400);
		};
		const nextOrder = (parentId: string | null) => {
			let max = -1;
			for (const c of byId.values()) if (c.parentId === parentId) max = Math.max(max, c.order);
			return max + 1;
		};

		for (const e of edits) {
			switch (e.op) {
				case 'update_rubric': {
					if (e.patch.name !== undefined) rubric.name = e.patch.name;
					if (e.patch.description !== undefined) rubric.description = e.patch.description;
					if (e.patch.context !== undefined) rubric.context = e.patch.context;
					if (e.patch.defaultLevels !== undefined) {
						rubric.defaultLevels = checkDefaultLevels(e.patch.defaultLevels);
						for (const c of byId.values()) if (c.levelsMode === 'inherit') materialize(c);
					}
					break;
				}
				case 'add_rubric_assumption':
					rubric.assumptions.push({
						id: randomUUID(),
						text: e.text,
						source: assumptionSource,
						createdAt: t
					});
					break;
				case 'remove_rubric_assumption': {
					const n = rubric.assumptions.length;
					rubric.assumptions = rubric.assumptions.filter((a) => a.id !== e.assumptionId);
					if (rubric.assumptions.length === n)
						throw new RepoError(`Assumption not found: ${e.assumptionId}`, 404);
					break;
				}
				case 'add_criterion': {
					const parentId = e.criterion.parentId ?? null;
					checkParent(parentId);
					// No levels/scale given → inherit the rubric defaults; otherwise custom.
					const custom =
						!!e.criterion.levels?.length ||
						e.criterion.scaleMin !== undefined ||
						e.criterion.scaleMax !== undefined;
					const scaleMin = e.criterion.scaleMin ?? 0;
					const scaleMax = e.criterion.scaleMax ?? 4;
					if (custom && scaleMax <= scaleMin)
						throw new RepoError('scaleMax must be greater than scaleMin');
					const c: StoredCriterion = {
						id: randomUUID(),
						rubricId,
						parentId,
						order: nextOrder(parentId),
						title: e.criterion.title,
						description: e.criterion.description ?? '',
						weight: e.criterion.weight ?? 1,
						scaleMin,
						scaleMax,
						levels: e.criterion.levels?.length
							? cleanLevels(e.criterion.levels)
							: defaultLevels(scaleMin, scaleMax),
						levelsMode: custom ? 'custom' : 'inherit',
						assumptions: [],
						measures: [],
						compileStatus: 'uncompiled',
						hash: '',
						updatedAt: t,
						measuresAuthoredHash: null
					};
					if (!custom) materialize(c);
					byId.set(c.id, c);
					created.push(c.id);
					break;
				}
				case 'clone_criterion': {
					const orig = need(e.criterionId);
					// Subtree in parent-before-child order (BFS), including criteria added earlier in this batch.
					const subtree: StoredCriterion[] = [orig];
					for (let i = 0; i < subtree.length; i++)
						for (const c of byId.values()) if (c.parentId === subtree[i].id) subtree.push(c);
					const idMap = new Map(subtree.map((c) => [c.id, randomUUID()]));
					// Make room directly after the original among its siblings.
					for (const c of byId.values())
						if (c.parentId === orig.parentId && c.id !== orig.id && c.order > orig.order)
							c.order += 1;
					for (const src of subtree) {
						const isRoot = src.id === orig.id;
						const copy: StoredCriterion = {
							...structuredClone(src),
							id: idMap.get(src.id)!,
							parentId: isRoot ? src.parentId : idMap.get(src.parentId!)!,
							order: isRoot ? src.order + 1 : src.order,
							title: isRoot ? e.title?.trim() || `${src.title} (copy)` : src.title,
							assumptions: src.assumptions.map((a) => ({
								id: randomUUID(),
								text: a.text,
								source: a.source,
								createdAt: t
							})),
							hash: '',
							updatedAt: t
						};
						// Keep the compile status: measures that were current for the original are current
						// for the copy (a new title alone does not make them stale).
						if (src.measuresAuthoredHash && src.measuresAuthoredHash === authoredHash(src))
							copy.measuresAuthoredHash = authoredHash(copy);
						byId.set(copy.id, copy);
						created.push(copy.id);
					}
					break;
				}
				case 'update_criterion': {
					const c = need(e.criterionId);
					const p = e.patch;
					if (p.parentId !== undefined) {
						checkParent(p.parentId);
						if (wouldCycle(byId, c.id, p.parentId))
							throw new RepoError('Cannot move a criterion under itself');
						if (p.parentId !== c.parentId && p.order === undefined) c.order = nextOrder(p.parentId);
						c.parentId = p.parentId;
					}
					if (p.title !== undefined) c.title = p.title;
					if (p.description !== undefined) c.description = p.description;
					if (p.weight !== undefined) c.weight = p.weight;
					if (p.levelsMode === 'inherit') {
						// Re-apply the rubric defaults; levels/scale in the same patch are ignored.
						c.levelsMode = 'inherit';
						materialize(c);
					} else {
						const touchesLevels =
							p.levels !== undefined || p.scaleMin !== undefined || p.scaleMax !== undefined;
						if (touchesLevels || p.levelsMode === 'custom') c.levelsMode = 'custom';
						if (p.scaleMin !== undefined) c.scaleMin = p.scaleMin;
						if (p.scaleMax !== undefined) c.scaleMax = p.scaleMax;
						if (c.scaleMax <= c.scaleMin)
							throw new RepoError('scaleMax must be greater than scaleMin');
						if (p.levels !== undefined) c.levels = cleanLevels(p.levels);
					}
					if (p.order !== undefined) c.order = p.order;
					break;
				}
				case 'remove_criterion': {
					need(e.criterionId);
					const stack = [e.criterionId];
					while (stack.length) {
						const id = stack.pop()!;
						removed.add(id);
						byId.delete(id);
						for (const c of byId.values()) if (c.parentId === id) stack.push(c.id);
					}
					break;
				}
				case 'add_criterion_assumption':
					need(e.criterionId).assumptions.push({
						id: randomUUID(),
						text: e.text,
						source: assumptionSource,
						createdAt: t
					});
					break;
				case 'remove_criterion_assumption': {
					const c = need(e.criterionId);
					const n = c.assumptions.length;
					c.assumptions = c.assumptions.filter((a) => a.id !== e.assumptionId);
					if (c.assumptions.length === n)
						throw new RepoError(`Assumption not found: ${e.assumptionId}`, 404);
					break;
				}
				case 'set_measures': {
					const c = need(e.criterionId);
					c.measures = e.measures.map((m, i) => {
						const clean: Omit<Measure, 'id'> = {
							question: m.question,
							kind: m.kind,
							anchors: (m.anchors ?? []).map((a) => ({
								value: Number(a.value),
								descriptor: a.descriptor
							})),
							maxValue: m.kind === 'boolean' ? 1 : Math.max(1, Number(m.maxValue) || 1),
							weight: Number.isFinite(m.weight) && m.weight > 0 ? m.weight : 1,
							evidenceGuidance: m.evidenceGuidance ?? ''
						};
						return { id: measureId(clean, i), ...clean };
					});
					compiledNow.add(c.id);
					break;
				}
				default: {
					const never: never = e;
					throw new RepoError(`Unknown edit op: ${JSON.stringify(never)}`);
				}
			}
		}

		// Recompute compile status + hashes (inheriting criteria re-materialized first).
		const affected: string[] = [];
		const changedCriteria: StoredCriterion[] = [];
		for (const c of byId.values()) {
			if (c.levelsMode === 'inherit') materialize(c);
			const ah = authoredHash(c);
			if (compiledNow.has(c.id)) {
				c.measuresAuthoredHash = ah;
				c.compileStatus = c.measures.length ? 'compiled' : 'uncompiled';
			} else if (c.measures.length) {
				c.compileStatus = c.measuresAuthoredHash === ah ? 'compiled' : 'stale';
			} else if (!(c.compileStatus === 'error' && c.measuresAuthoredHash === ah)) {
				c.compileStatus = 'uncompiled';
			}
			c.hash = criterionHash(c, rubric);
			if (oldHash.get(c.id) !== c.hash) affected.push(c.id);
			const prev = before.get(c.id);
			const prevCmp = prev
				? JSON.stringify({ ...(JSON.parse(prev) as StoredCriterion), updatedAt: '' })
				: null;
			if (prevCmp !== JSON.stringify({ ...c, updatedAt: '' })) {
				c.updatedAt = t;
				changedCriteria.push(c);
			}
		}

		// Write parents before children (FK on parent_id), then delete removed subtrees
		// (FK cascade would also remove descendants and grades; done explicitly for clarity).
		const depth = (c: StoredCriterion) => {
			let d = 0;
			for (let p = c.parentId; p && d < 1000; p = byId.get(p)?.parentId ?? null) d++;
			return d;
		};
		for (const c of [...changedCriteria].sort((a, b) => depth(a) - depth(b))) writeCriterion(c);
		if (removed.size) {
			const del = db().prepare('DELETE FROM criteria WHERE id = ?');
			const delGrades = db().prepare('DELETE FROM grades WHERE criterion_id = ?');
			for (const id of removed) {
				if (!before.has(id)) continue;
				delGrades.run(id);
				del.run(id);
			}
		}

		// The version tracks changes that can affect grades. Renaming / re-describing the rubric is
		// recorded in history but does not bump it.
		const cosmeticOnly = edits.every(
			(e) =>
				e.op === 'update_rubric' &&
				Object.keys(e.patch).every((k) => k === 'name' || k === 'description')
		);
		if (edits.length) {
			if (!cosmeticOnly) rubric.version += 1;
			rubric.updatedAt = t;
		}
		writeRubric(rubric);

		const change: RubricChange = {
			id: randomUUID(),
			rubricId,
			version: rubric.version,
			summary: meta.summary,
			source: meta.source,
			affectedCriterionIds: affected,
			createdAt: t
		};
		if (edits.length) {
			run(
				`INSERT INTO rubric_changes (id,rubric_id,version,summary,source,affected_criterion_ids,created_at) VALUES (?,?,?,?,?,?,?)`,
				change.id,
				change.rubricId,
				change.version,
				change.summary,
				change.source,
				JSON.stringify(change.affectedCriterionIds),
				change.createdAt
			);
		}
		return {
			rubric,
			changedCriteria: changedCriteria.map(strip),
			change,
			affected,
			created: created.filter((id) => byId.has(id))
		};
	});

	// Publish after commit.
	publish(rubricId, { type: 'rubric', rubric: result.rubric });
	for (const c of result.changedCriteria) publish(rubricId, { type: 'criterion', criterion: c });

	return {
		rubric: result.rubric,
		criteria: listCriteria(rubricId),
		change: result.change,
		affectedCriterionIds: result.affected,
		createdCriterionIds: result.created
	};
}

// ---------------------------------------------------------------- chat

function rowToMessage(r: Row): ChatMessage {
	return {
		id: txt(r.id),
		rubricId: txt(r.rubric_id),
		role: r.role as ChatMessage['role'],
		content: txt(r.content),
		proposalIds: j<string[]>(r.proposal_ids, []),
		questions: j<string[]>(r.questions, []),
		createdAt: txt(r.created_at)
	};
}

export function listMessages(rubricId: string): ChatMessage[] {
	return all(
		'SELECT * FROM chat_messages WHERE rubric_id = ? ORDER BY created_at, rowid',
		rubricId
	).map(rowToMessage);
}

export function getMessage(id: string): ChatMessage | undefined {
	const r = one('SELECT * FROM chat_messages WHERE id = ?', id);
	return r ? rowToMessage(r) : undefined;
}

/** Fields omitted get defaults (id, proposalIds, questions, createdAt). Does not publish. */
export function addMessage(
	m: Pick<ChatMessage, 'rubricId' | 'role' | 'content'> & Partial<ChatMessage>
): ChatMessage {
	const msg: ChatMessage = {
		id: m.id ?? randomUUID(),
		rubricId: m.rubricId,
		role: m.role,
		content: m.content ?? '',
		proposalIds: m.proposalIds ?? [],
		questions: m.questions ?? [],
		createdAt: m.createdAt ?? now()
	};
	run(
		'INSERT INTO chat_messages (id,rubric_id,role,content,proposal_ids,questions,created_at) VALUES (?,?,?,?,?,?,?)',
		msg.id,
		msg.rubricId,
		msg.role,
		msg.content,
		JSON.stringify(msg.proposalIds),
		JSON.stringify(msg.questions),
		msg.createdAt
	);
	return msg;
}

export function updateMessage(
	id: string,
	patch: Partial<Pick<ChatMessage, 'content' | 'proposalIds' | 'questions'>>
): ChatMessage {
	const cur = getMessage(id);
	if (!cur) throw new RepoError('Message not found', 404);
	const m: ChatMessage = {
		...cur,
		content: patch.content ?? cur.content,
		proposalIds: patch.proposalIds ?? cur.proposalIds,
		questions: patch.questions ?? cur.questions
	};
	run(
		'UPDATE chat_messages SET content=?, proposal_ids=?, questions=? WHERE id=?',
		m.content,
		JSON.stringify(m.proposalIds),
		JSON.stringify(m.questions),
		id
	);
	return m;
}

// ---------------------------------------------------------------- proposals

function rowToProposal(r: Row): EditProposal {
	return {
		id: txt(r.id),
		rubricId: txt(r.rubric_id),
		messageId: txt(r.message_id),
		summary: txt(r.summary),
		rationale: txt(r.rationale),
		edits: j<RubricEdit[]>(r.edits, []),
		status: r.status as EditProposal['status'],
		affectedCriterionIds: j<string[]>(r.affected_criterion_ids, []),
		createdAt: txt(r.created_at)
	};
}

export function listProposals(rubricId: string): EditProposal[] {
	return all(
		'SELECT * FROM proposals WHERE rubric_id = ? ORDER BY created_at, rowid',
		rubricId
	).map(rowToProposal);
}

export function getProposal(id: string): EditProposal | undefined {
	const r = one('SELECT * FROM proposals WHERE id = ?', id);
	return r ? rowToProposal(r) : undefined;
}

/** Fields omitted get defaults (id, status 'pending', affectedCriterionIds [], createdAt). Does not publish. */
export function addProposal(
	p: Pick<EditProposal, 'rubricId' | 'messageId' | 'summary' | 'edits'> & Partial<EditProposal>
): EditProposal {
	const prop: EditProposal = {
		id: p.id ?? randomUUID(),
		rubricId: p.rubricId,
		messageId: p.messageId,
		summary: p.summary,
		rationale: p.rationale ?? '',
		edits: p.edits,
		status: p.status ?? 'pending',
		affectedCriterionIds: p.affectedCriterionIds ?? [],
		createdAt: p.createdAt ?? now()
	};
	run(
		'INSERT INTO proposals (id,rubric_id,message_id,summary,rationale,edits,status,affected_criterion_ids,created_at) VALUES (?,?,?,?,?,?,?,?,?)',
		prop.id,
		prop.rubricId,
		prop.messageId,
		prop.summary,
		prop.rationale,
		JSON.stringify(prop.edits),
		prop.status,
		JSON.stringify(prop.affectedCriterionIds),
		prop.createdAt
	);
	return prop;
}

export function updateProposal(
	id: string,
	patch: Partial<
		Pick<EditProposal, 'status' | 'affectedCriterionIds' | 'summary' | 'rationale' | 'edits'>
	>
): EditProposal {
	const cur = getProposal(id);
	if (!cur) throw new RepoError('Proposal not found', 404);
	const p: EditProposal = { ...cur };
	for (const [k, v] of Object.entries(patch)) {
		if (v !== undefined) (p as unknown as Record<string, unknown>)[k] = v;
	}
	run(
		'UPDATE proposals SET status=?, affected_criterion_ids=?, summary=?, rationale=?, edits=? WHERE id=?',
		p.status,
		JSON.stringify(p.affectedCriterionIds),
		p.summary,
		p.rationale,
		JSON.stringify(p.edits),
		id
	);
	return p;
}

// ---------------------------------------------------------------- export / import

/** Portable rubric JSON (GET /api/rubrics/[id]/export?format=json, POST /api/rubrics/import). */
export interface RubricExport {
	format: 'evalbot-rubric';
	formatVersion: 1;
	exportedAt: string;
	rubric: Pick<Rubric, 'name' | 'description' | 'context' | 'assumptions'> &
		Partial<Pick<Rubric, 'defaultLevels'>>;
	/** levelsMode is optional on import (exports made before inheritance existed lack it). */
	criteria: (Pick<
		Criterion,
		| 'id'
		| 'parentId'
		| 'order'
		| 'title'
		| 'description'
		| 'weight'
		| 'scaleMin'
		| 'scaleMax'
		| 'levels'
		| 'assumptions'
		| 'measures'
	> &
		Partial<Pick<Criterion, 'levelsMode'>>)[];
}

export function exportRubric(rubricId: string): RubricExport {
	const r = requireRubric(rubricId);
	return {
		format: 'evalbot-rubric',
		formatVersion: 1,
		exportedAt: now(),
		rubric: {
			name: r.name,
			description: r.description,
			context: r.context,
			assumptions: r.assumptions,
			defaultLevels: r.defaultLevels
		},
		criteria: listCriteria(rubricId).map((c) => ({
			id: c.id,
			parentId: c.parentId,
			order: c.order,
			title: c.title,
			description: c.description,
			weight: c.weight,
			scaleMin: c.scaleMin,
			scaleMax: c.scaleMax,
			levels: c.levels,
			levelsMode: c.levelsMode,
			assumptions: c.assumptions,
			measures: c.measures
		}))
	};
}

/**
 * Create a new rubric from an export. Criterion ids are re-generated (parent links remapped).
 * Imported measures are kept and treated as compiled for the imported text.
 */
export function importRubric(data: Omit<RubricExport, 'exportedAt'> & { exportedAt?: string }): {
	rubric: Rubric;
	criteria: Criterion[];
} {
	const rubricId = tx(() => {
		const t = now();
		const fresh = (as: Assumption[] | undefined) =>
			(as ?? []).map((a) => ({ ...a, id: randomUUID(), createdAt: a.createdAt || t }));
		const rubric = createRubric({
			name: data.rubric.name,
			description: data.rubric.description,
			context: data.rubric.context,
			assumptions: fresh(data.rubric.assumptions),
			defaultLevels: data.rubric.defaultLevels?.length ? data.rubric.defaultLevels : undefined
		});
		const defaults = rubric.defaultLevels;
		const defaultScale = levelsScale(defaults);
		const idMap = new Map(data.criteria.map((c) => [c.id, randomUUID()]));
		const byOld = new Map(data.criteria.map((c) => [c.id, c]));
		const depth = (id: string) => {
			let d = 0;
			for (let p = byOld.get(id)?.parentId; p && d < 1000; p = byOld.get(p)?.parentId) d++;
			return d;
		};
		const sorted = [...data.criteria].sort((a, b) => depth(a.id) - depth(b.id));
		for (const src of sorted) {
			const parentId = src.parentId && idMap.has(src.parentId) ? idMap.get(src.parentId)! : null;
			const measures = (src.measures ?? []).map((m, i) => {
				const rest: Omit<Measure, 'id'> = {
					question: m.question,
					kind: m.kind,
					anchors: m.anchors ?? [],
					maxValue: m.maxValue,
					weight: m.weight,
					evidenceGuidance: m.evidenceGuidance ?? ''
				};
				return { id: measureId(rest, i), ...rest };
			});
			const c: StoredCriterion = {
				id: idMap.get(src.id)!,
				rubricId: rubric.id,
				parentId,
				order: src.order ?? 0,
				title: src.title,
				description: src.description ?? '',
				weight: src.weight ?? 1,
				scaleMin: src.scaleMin ?? 0,
				scaleMax: src.scaleMax ?? 4,
				levels: src.levels?.length
					? cleanLevels(src.levels)
					: defaultLevels(src.scaleMin ?? 0, src.scaleMax ?? 4),
				// Exports without levelsMode: inherit iff the levels/scale equal the rubric defaults.
				levelsMode:
					src.levelsMode ??
					(matchesDefaults(src.levels, src.scaleMin ?? 0, src.scaleMax ?? 4, defaults)
						? 'inherit'
						: 'custom'),
				assumptions: fresh(src.assumptions),
				measures,
				compileStatus: measures.length ? 'compiled' : 'uncompiled',
				hash: '',
				updatedAt: t,
				measuresAuthoredHash: null
			};
			if (c.levelsMode === 'inherit') {
				c.levels = copyLevels(defaults);
				c.scaleMin = defaultScale.scaleMin;
				c.scaleMax = defaultScale.scaleMax;
			}
			if (measures.length) c.measuresAuthoredHash = authoredHash(c);
			c.hash = criterionHash(c, rubric);
			writeCriterion(c);
		}
		run(
			`INSERT INTO rubric_changes (id,rubric_id,version,summary,source,affected_criterion_ids,created_at) VALUES (?,?,?,?,?,?,?)`,
			randomUUID(),
			rubric.id,
			rubric.version,
			'Imported rubric',
			'editor',
			'[]',
			t
		);
		return rubric.id;
	});
	return { rubric: requireRubric(rubricId), criteria: listCriteria(rubricId) };
}
