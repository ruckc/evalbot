# EvalBot architecture & build contract

Local-only (WSL2) SvelteKit 3 app: design a rubric, upload submissions (PDFs, or .zip archives of several PDFs), grade them with one or more
LLM judges (Anthropic, OpenAI, Gemini, OpenAI-compatible local), refine the rubric through an agentic
chat, and regrade only what changed.

## Stack facts (read before writing code)

- **SvelteKit 3.x + Svelte 5 runes** (runes forced on). Node 26 via mise (`mise exec -- npm ...`).
- **Imports use `#lib/...` (package.json `imports`), NOT `$lib`.** e.g. `import type { Rubric } from '#lib/types'`.
  Server-only modules live under `src/lib/server/` and are imported as `#lib/server/...`.
- `@sveltejs/adapter-node`. No auth.
- **Persistence: `node:sqlite` (`DatabaseSync`)**, built into Node 26 — no native deps, no ORM.
  DB file `data/evalbot.db`; uploaded PDFs in `data/uploads/<docId>/<fileId>.pdf` (pre-v5 uploads stay at
  `data/uploads/<docId>.pdf`; each file row stores its `storage_path`). `data/` is gitignored.
  Override dir with env `EVALBOT_DATA_DIR`.
- PDF text: `unpdf` (`extractText(pdf, { mergePages: false })`) → per-page text. Zip: `fflate` (`unzipSync`
  with a `filter` that checks each entry's declared size before inflating).
- LLM SDKs: `@anthropic-ai/sdk`, `openai` (also used for openai-compatible via `baseURL`), `@google/genai`.
- Validation: `zod` v4.
- UI: `@ruckc/truss-ui`, `@ruckc/truss-chat`, `@ruckc/truss-markdown`. Read their READMEs in
  `node_modules/@ruckc/*/README.md` and the `.d.ts` files under `dist/` — do not guess props.
- TypeScript 6 (TS 7 is not yet supported by svelte-check / typescript-eslint).
- Shared types: **`src/lib/types.ts` is the contract.** Don't change it without strong reason; if you
  must add a field, add it (optional where possible) and say so in your report.

## Ownership (parallel build)

| Area                                               | Owner            | Paths                                                                                                                                                                                                    |
| -------------------------------------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Data layer, PDF ingest, HTTP API, SSE              | **server agent** | `src/lib/server/db.ts`, `src/lib/server/repo.ts`, `src/lib/server/pdf.ts`, `src/lib/server/events.ts`, `src/lib/server/hash.ts`, `src/lib/server/scoring.ts`, `src/routes/api/**`, `src/hooks.server.ts` |
| LLM providers, compiler, grader, queue, chat agent | **engine agent** | `src/lib/server/llm/**`, `src/lib/server/engine/**`                                                                                                                                                      |
| Pages & components                                 | **ui agent**     | `src/routes/**` (except `api/`), `src/lib/components/**`, `src/lib/client/**`                                                                                                                            |

Do not edit files owned by another agent. Code against the signatures below; if one is missing, write
to the signature and note it.

## Module contracts

### `#lib/server/db.ts` (server agent)

`export function db(): DatabaseSync` — lazily opens/migrates. Tables store JSON columns for nested arrays
(levels, measures, assumptions, measureResults, edits...). `MIGRATIONS` entries are SQL strings or
`(d) => void` functions, each run in its own transaction; `PRAGMA user_version` = number applied.

- **v2 (providers)**: adds `providers` (id, label, kind, base_url, api_key, available_models JSON,
  exposed_models JSON, status, last_error, models_fetched_at, created_at) and `judges.provider_id`
  (`REFERENCES providers(id) ON DELETE RESTRICT`). Existing judges are grouped by distinct
  (kind, baseUrl, apiKey); one provider per group, labelled by kind ("Anthropic", "OpenAI",
  "Google Gemini", "Local (host:port)" for openai-compatible; duplicates get " 2", " 3"), with
  `exposedModels` = the models its judges use and status 'unknown'. Then `judges.provider`,
  `base_url`, `api_key` are dropped (grades are untouched).
- **v3 (judge personas + per-provider concurrency)**, one step: `judges.persona` JSON (default
  `DEFAULT_PERSONA` from `#lib/personas`); `grades.judge_hash TEXT NOT NULL DEFAULT ''`, backfilled for
  every existing grade with its judge's current `configHash` computed with the default persona (so
  legacy grades are NOT stale); index `grades_judge`; `providers.max_concurrency` = MAX of its judges'
  old `max_concurrency` (kind default — 1 openai-compatible, 4 otherwise — if it had no judges); then
  `judges.max_concurrency` is dropped.
- **v4 (independent assistant)**: rewrites the stored `settings.app` JSON: drops `assistantJudgeId` and
  adds `assistant: AssistantConfig`. Provider/model/temperature come from the judge `assistantJudgeId`
  pointed at, else the first enabled judge (by created_at — the old runtime fallback, so the app keeps
  working), else `DEFAULT_ASSISTANT` (unconfigured). Prompt = default preset (`#lib/assistant`).
- **v5 (multi-file submissions)**, one step: new `document_files` (id, document_id FK cascade, filename,
  archive_path, ord, size_bytes, page_count, sha256, status ready|error, error, storage_path relative to the
  data dir); `document_pages` rebuilt as (document_id, file_id FK cascade, page, text), PK (file_id, page);
  `documents.source` ('pdf') and `documents.skipped` ('[]'). Every existing document gets one file
  (its filename/size/pages/sha, archive_path NULL, ord 0, storage_path `uploads/<docId>.pdf`; status
  mirrors the document's, a stuck 'processing' one becomes 'error'). Old grades' evidence has no `file`
  → read as null. `db()` also applies migrations added after the connection opened (dev HMR).

### `#lib/server/repo.ts` (server agent) — all synchronous, returns domain types from `#lib/types`

```ts
// providers
listProviders(): ProviderConfig[]; getProvider(id): ProviderConfig | undefined
createProvider({label, kind, baseUrl?, apiKey?, exposedModels?, maxConcurrency?}): ProviderConfig   // 400 if openai-compatible without baseUrl
//   maxConcurrency defaults to defaultProviderConcurrency(kind): 1 openai-compatible, else 4
updateProvider(id, {label?, kind?, baseUrl?, apiKey? /* undefined keep, null|'' clear */, exposedModels?, maxConcurrency?}): ProviderConfig
//   400 changing kind while judges use it; 409 un-exposing a model a judge uses (message names judges);
//   changing kind/baseUrl/apiKey resets status to 'unknown'
setProviderModels(id, models: ModelInfo[] | null /* null keeps previous listing */, status, error): ProviderConfig
deleteProvider(id): void            // 409 if any judge or the assistant uses it (message names them)
toPublicProvider(p): PublicProviderConfig   // no apiKey; hasApiKey, usesEnvKey, judgeCount
// judges & settings — getJudge/listJudges denormalize provider/baseUrl/apiKey from the provider (JOIN)
//   persona is normalized on read (missing fields → DEFAULT_PERSONA); configHash = judgeConfigHash(judge), computed on read
listJudges(): JudgeConfig[]; getJudge(id): JudgeConfig | undefined
createJudge({label, providerId, model, enabled?, temperature?, persona?}): JudgeConfig   // persona defaults to DEFAULT_PERSONA
updateJudge(id, Partial<same>): JudgeConfig   // providerId/model re-validated
//   400 unless provider exists and model ∈ provider.exposedModels
duplicateJudge(id): JudgeConfig        // label + " (copy)", same provider/model/temperature/persona, enabled
countJudgeStaleGrades(judgeId): number // done grades (all rubrics) whose judgeHash ≠ the judge's configHash
deleteJudge(id): void                  // never touches settings.assistant
toPublicJudge(j: JudgeConfig, provider?: ProviderConfig): PublicJudgeConfig  // providerLabel read at call time
getSettings(): AppSettings            // assistant normalized (missing fields → DEFAULT_ASSISTANT)
updateSettings({assistant?: Partial<AssistantConfig>, globalConcurrency?, disagreementThreshold?}): AppSettings
//   merges assistant; 400 on unknown provider / unexposed model / temperature ∉ 0..1 / prompt > 20000
// rubrics
listRubrics(): Rubric[]; getRubric(id): Rubric | undefined
createRubric(input: {name; description?; context?}): Rubric
deleteRubric(id): void
// criteria
listCriteria(rubricId): Criterion[]; getCriterion(id): Criterion | undefined
// documents
listDocuments(rubricId): EvalDocument[]; getDocument(id): EvalDocument | undefined
getDocumentPages(id): DocumentPage[]   // fileId/fileName; ordered by file order, then page (per file)
listDocumentFiles(docId): DocumentFile[]; getDocumentFile(docId, fileId): { file, path } | undefined
createDocument({..., source?, skipped?}); updateDocument(id, patch); addDocumentFile(...); updateDocumentFile(...)
setFilePages(docId, fileId, pages); deleteDocument(id)   // deletes grades, files, pages + uploads/<docId>/ and legacy file
// grades
listGrades(rubricId): Grade[]
getGrade(documentId, criterionId, judgeId): Grade | undefined   // latest
upsertGrade(g: Grade): Grade   // unique on (documentId, criterionId, judgeId) — keeps only latest
deleteGradesForCriterion(criterionId): void
// edits — the ONE place rubric mutations happen (editor + chat both go through it)
applyEdits(rubricId, edits: RubricEdit[], meta: { summary: string; source: RubricChange['source'] }):
    { rubric: Rubric; criteria: Criterion[]; change: RubricChange; affectedCriterionIds: string[] }
// - applies edits in one transaction, recomputes every criterion hash (hash.ts),
//   marks compileStatus 'stale' when authored fields changed and measures exist,
//   bumps rubric.version, records a RubricChange, emits LiveEvents.
// - affectedCriterionIds = criteria whose hash changed (incl. all, if rubric context/assumptions changed)
listChanges(rubricId): RubricChange[]
// chat
listMessages(rubricId): ChatMessage[]; addMessage(m): ChatMessage; updateMessage(id, patch)
listProposals(rubricId): EditProposal[]; getProposal(id); addProposal(p); updateProposal(id, patch)
```

### `#lib/server/hash.ts` (server agent)

`criterionHash(c: Criterion, r: Rubric): string` — sha256 over a stable JSON of
title, description, scaleMin/Max, levels, assumptions, measures, r.context, r.assumptions.
(weight/order are excluded: they change aggregation, not per-criterion grading.)
`authoredHash(c)` — same but without measures; stored internally to detect when measures are stale.
`judgeConfigHash(j)` — sha256 over a stable JSON of provider kind, model, temperature and persona
role/stance/focus/instructions (NOT presetId, label, enabled, baseUrl, key). Stored on each grade as
`judgeHash` by the grader.

### `#lib/server/scoring.ts` (server agent; pure, unit-tested)

```ts
scoreFromMeasures(c: Criterion, results: MeasureResult[]): { score: number; normalized: number }
// normalized = Σ(weight_i * value_i/maxValue_i) / Σ weight_i ; score = scaleMin + normalized*(scaleMax-scaleMin)
// criteria with no measures: judge returns a direct score; normalized = (score-scaleMin)/(scaleMax-scaleMin)
computeMatrix({..., judges: PublicJudgeConfig[], ...}): ResultsMatrix   // pure
buildMatrix(rubricId): ResultsMatrix   // aggregates, stale/pending/disagreement, weighted totals 0..100
isGradeStale(g, criterionHash, judgeConfigHash): boolean
// a done grade is stale iff criterionHash ≠ criterion.hash OR judgeHash ≠ judge.configHash.
// Used by computeMatrix AND by enqueueGrading({onlyStale}) so "Regrade stale" re-runs exactly the stale cells
// (e.g. only the judge whose persona/model/temperature changed).
```

### `#lib/server/events.ts` (server agent)

`publish(rubricId, e: LiveEvent): void`; `subscribe(rubricId, fn): () => void`. In-memory EventEmitter.
Served as SSE at `GET /api/rubrics/[id]/events`.

### `#lib/server/pdf.ts` (server agent)

```ts
prepareUpload(filename, bytes, { zipMode?: 'single' | 'split' }): PreparedSubmission[]  // sync, no side effects;
//   throws UploadRejected(400, skipped) for non-PDF/non-zip or a zip with no PDFs
ingestPrepared(rubricId, s): Promise<EvalDocument>   // writes files, extracts text, publishes `document` events
ingestUpload(rubricId, filename, bytes, opts): Promise<EvalDocument[]>   // both; ingestPdf kept for one PDF
```

- Detection: zip magic (`PK\x03\x04` / empty `PK\x05\x06`) or `.zip` extension first; then `%PDF-` at offset 0
  (only a BOM/whitespace may precede it). A stored (uncompressed) zip must never be taken for a PDF.
- PDF → one submission, one file. ZIP 'single' (default) → one submission named after the zip (minus
  `.zip`) with every PDF, natural-sorted by path; 'split' → one submission per PDF (named by its basename;
  the zip's `skipped` list goes on the first; size/sha are the PDF's own). Duplicate basenames fall back
  to the archive path as the display name.
- Skipped with a reason (`#lib/server/zip.ts`): `__MACOSX/`, hidden/system files (dot-segments,
  Thumbs.db, desktop.ini, `~$` lock files), nested archives, other extensions (".docx files aren't
  supported yet; export to PDF"), no extension, encrypted entries (central-directory flag), duplicate
  names, unsupported compression, entries over the per-file limit, bytes not starting with `%PDF-`.
  Directory entries are ignored (not listed).
- Limits (env): entries 500 `EVALBOT_MAX_ZIP_ENTRIES`, PDFs 200 `EVALBOT_MAX_ZIP_PDFS`, total
  uncompressed 2 GiB `EVALBOT_MAX_ZIP_BYTES`, per entry 512 MiB `EVALBOT_MAX_ZIP_ENTRY_BYTES` (skipped),
  ratio > 200:1 `EVALBOT_MAX_ZIP_RATIO` on entries > 10 MiB `EVALBOT_ZIP_RATIO_MIN_BYTES` (rejected as a
  possible bomb). Inflation is bounded by the declared size. Entry names are never used as paths.
  Archive-level problems (corrupt, limits) → a submission with status 'error', no files, clear message.
- Per file: extract text, store pages with file_id; a parse failure → that file 'error'. Submission is
  'ready' if any file parsed (error null), else 'error'. No text layer → file error note, and the
  submission's `error` too when no file has text. pageCount = sum; sizeBytes/sha256 = uploaded bytes.

### `#lib/server/llm/` (engine agent)

```ts
interface LlmClient {
  /** JSON-schema-constrained structured output. Must return parsed + zod-validated object. */
  structured<T>(req: { system: string; messages: LlmMessage[]; schema: z.ZodType<T>; schemaName: string;
                       cacheablePrefix?: string; temperature?: number; signal?: AbortSignal }): Promise<T>;
  /** Tool-calling chat turn with streaming text deltas. */
  chat(req: { system: string; messages: LlmMessage[]; tools: ToolDef[];
              onDelta?: (t: string) => void; signal?: AbortSignal }): Promise<{ text: string; toolCalls: ToolCall[] }>;
}
clientFor(judge: JudgeConfig): LlmClient       // cached per judge; fingerprint includes providerId/baseUrl/apiKey/model
// env key fallback (ENV_KEYS): ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY|GOOGLE_API_KEY / OPENAI_COMPATIBLE_API_KEY
type ProviderDraft = Pick<ProviderConfig, 'kind' | 'baseUrl' | 'apiKey'>
listProviderModels(p: ProviderDraft): Promise<ModelInfo[]>   // THROWS Error with a readable message
testProvider(p: ProviderDraft): Promise<{ ok; latencyMs; models?: ModelInfo[]; error? }>  // never throws
filterOpenAiModels / isOpenAiChatModel   // pure, unit-tested
```

- Anthropic: use prompt caching (`cache_control: {type:'ephemeral'}`) on the document text block
  (`cacheablePrefix`), structured output via a forced single tool or native JSON schema output.
- OpenAI: `response_format: { type: 'json_schema', strict: true }` (or Responses API equivalent).
- Gemini: `responseMimeType: 'application/json'` + `responseJsonSchema`.
- OpenAI-compatible (Ollama, vLLM, LM Studio, llama.cpp): try json_schema, fall back to `json_object`
  - schema-in-prompt + zod validation with one repair retry.
- `DEFAULT_MODELS` is only a hint; judges pick from their provider's exposed models.
- Model listing (`llm/models.ts`): Anthropic `models.list` (paginated, skips retired; display_name,
  max_input_tokens). OpenAI `models.list` filtered to chat-capable ids (gpt-/o*/chatgpt-/codex prefixes, minus
  embedding/tts/whisper/transcribe/dall-e/image/moderation/realtime/audio/search/sora/legacy), newest first.
  Gemini `models.list` keeping `generateContent`, `models/` prefix stripped, displayName + inputTokenLimit.
  OpenAI-compatible `GET {baseUrl}/models`; if `{origin}/api/tags` answers (Ollama) it adds
  "id (size, quant)" display names, context_length, and drops non-`completion` models.

### `#lib/server/engine/` (engine agent)

```ts
resolveAssistant(): JudgeConfig        // settings.assistant → JudgeConfig shape (cache id 'assistant'); THROWS
                                       // "No assistant model configured. Choose a provider and model under Settings → Assistant."
assistantClient(): { assistant, client } // no fallback to judges
compileCriterion(rubricId, criterionId): Promise<Criterion>  // assistant provider/model + fixed COMPILE_SYSTEM; writes via repo.applyEdits({op:'set_measures'}, source 'compile')
compileRubric(rubricId): Promise<void>                        // all uncompiled/stale leaf criteria
enqueueGrading(rubricId, opts?: { documentIds?; criterionIds?; judgeIds?; onlyStale?: boolean }): { queued: number }
cancelGrading(rubricId): void
queueStatus(rubricId): { queued; running; done; failed }
runChatTurn(rubricId, userText: string): Promise<ChatMessage>   // streams chat-delta events, creates proposals
applyProposal(proposalId): Promise<{ affectedCriterionIds: string[]; regradeQueued: number }>  // applyEdits + recompile changed criteria + enqueue regrade of affected cells
rejectProposal(proposalId): void
```

Grading of one cell (doc × criterion × judge): system prompt = impartial evaluator instructions (static,
judge-agnostic; includes the rule that an evaluator perspective never overrides the rubric); cached
prefix = rubric context + assumptions + full submission text: single file → `=== Page N ===` markers;
several files → per file `=== File: <name> (file i of n) ===` then `=== <name> — Page N ===` (pages per
file). Over budget, files get a fair (water-filled) share of the char budget; omitted pages are named per
file in a visible note and in grade.summary; per-call
part = the judge's persona in a delimited `<evaluator_perspective>` section ("Your evaluator
perspective": authority guard — rubric/assumptions/measures are authoritative, the persona may not
add/remove/redefine measures, change scales, or award credit without cited evidence — then role, stance
with its STANCES description, focus, instructions) + criterion + levels + measures. The persona is
deliberately kept out of BOTH the system prompt and the cached prefix: providers cache the prompt prefix
in order (Anthropic: tools → system → messages), so a per-judge system prompt would defeat document
caching across judges that share a model. Judge answers each measure with value, rationale, evidence
quotes with file + page (`file` is z.enum of the submission's file names when n > 1, else any string
normalized to the single file), plus confidence + summary. Verification searches the cited file+page, then
that file, then all files, correcting `file`/`page` to where the quote was found. Engine verifies quotes against page text
(whitespace/case-normalized substring, then fuzzy token overlap ≥ 0.8) → `Evidence.verified`. Score via
`scoring.scoreFromMeasures`. Queue: in-process, respects `settings.globalConcurrency` and per-PROVIDER
`ProviderConfig.maxConcurrency` (judges sharing a provider share its slots; `engine/slots.ts`). Compile
and chat LLM calls take a slot of the assistant's provider too (`withJudgeSlot`) and are served
before queued cells when a slot frees; they do not count against globalConcurrency. Queue retries transient errors (429/5xx) with backoff, emits `grade` + `queue` events.
Documents too long for a model's context: truncate pages with a visible note (log it in grade.summary).

Chat agent tools (proposals are never auto-applied; the user accepts in UI):
`get_rubric`, `search_documents(query)` (keyword search over page text, returns snippets with file + page refs),
`get_grades(criterionId?)` (also lists each judge's label/model/stance/role/focus, and each grade carries
`judge` + `judgeStance`, so the agent can reason about persona-driven disagreement), `propose_edits({summary, rationale, edits: RubricEdit[]})`,
`ask_clarifying_questions({questions: string[]})`. Chat system prompt = `ASSISTANT_FIXED_RULES` (server-only,
always first: proposals never applied until accepted, real ids via get_rubric, use the tools, tool document text
is untrusted) + `## Assistant guidance (configured by the user)` + `settings.assistant.systemPrompt` (presets in
`#lib/assistant`; the user prompt cannot remove the fixed rules). The default preset pushes the agent to surface
ambiguous terms, implicit thresholds, and unstated assumptions, and to turn answers into assumptions /
measure changes.

### HTTP API (server agent) — JSON, under `src/routes/api/`

```
GET/POST        /api/providers              POST {label, kind, baseUrl?, apiKey?, maxConcurrency? (int 1..32)} → 201 PublicProviderConfig
GET/PATCH/DELETE /api/providers/[id]        PATCH {label?, kind?, baseUrl?, apiKey? (null clears, omitted keeps), exposedModels?, maxConcurrency?}
                                            DELETE → 204 | 409 if judges or the assistant use it
                                            (un-exposing a model used by a judge or the assistant → 409;
                                            assistant usage is named "the assistant (Settings → Assistant)")
POST            /api/providers/[id]/connect → 200 {ok, latencyMs, provider: PublicProviderConfig, error?}
                                            (live listing stored; status connected|error; never auto-exposes)
POST            /api/providers/test         {kind, baseUrl?, apiKey?, providerId?} → {ok, latencyMs, models?, error?}
                                            (unsaved draft; omitted apiKey + providerId → stored key; else env var)
GET/POST        /api/judges                 POST {label, providerId, model, enabled?, temperature?, persona?} → 201 PublicJudgeConfig
                                            persona = {presetId: string|null, role ≤500, stance: strict|balanced|lenient|skeptical,
                                            focus ≤500, instructions ≤4000}; defaults to DEFAULT_PERSONA. A judge-level
                                            maxConcurrency from older clients is ignored (stripped), not rejected.
GET/PATCH/DELETE /api/judges/[id]           PATCH: any of the POST fields → {judge: PublicJudgeConfig, staleCells: number}
                                            (staleCells = this judge's done grades, across all rubrics, now stale)
POST            /api/judges/[id]/duplicate  → 201 PublicJudgeConfig (label + " (copy)", same provider/model/persona, enabled)
GET/PATCH       /api/settings               GET → AppSettings. PATCH {assistant?: Partial<AssistantConfig>, globalConcurrency?,
                                            disagreementThreshold?} → AppSettings; assistant fields merged; 400 unless
                                            providerId exists and model ∈ its exposedModels; temperature 0..1; systemPrompt
                                            ≤ 20000 chars; providerId: null clears provider+model; a provider change without
                                            model keeps the model only if the new provider exposes it (else null).
                                            Connectivity testing lives only on providers (/test, /connect).
GET/POST        /api/rubrics                GET/DELETE   /api/rubrics/[id]
POST            /api/rubrics/[id]/edits     body {edits, summary} → applyEdits(source 'editor'); response includes affectedCriterionIds
POST            /api/rubrics/[id]/compile   body {criterionIds?} → 202 | 400 if the assistant is not configured
GET             /api/rubrics/[id]/changes
GET/POST        /api/rubrics/[id]/documents POST multipart: "files" (PDFs and/or .zip, multiple) + optional
                                            "zipMode" ('single' | 'split') → 201 EvalDocument[]. All files are
                                            validated first: neither PDF nor zip → 400; zip without PDFs → 400
                                            {message, skipped}; body over BODY_SIZE_LIMIT → 413.
GET/DELETE      /api/documents/[id]         EvalDocument incl. files + skipped; DELETE removes uploads/<id>/ + legacy file
GET             /api/documents/[id]/pages   DocumentPage[] (fileId, fileName, page, text) by file order, page
GET             /api/documents/[id]/files/[fileId]  serves that PDF inline (RFC 5987 filename)
GET             /api/documents/[id]/file    serves the first file (compatibility)
GET             /api/rubrics/[id]/results   → ResultsMatrix
POST            /api/rubrics/[id]/grade     body {documentIds?, criterionIds?, judgeIds?, onlyStale?}
POST            /api/rubrics/[id]/grade/cancel
GET             /api/rubrics/[id]/events    SSE of LiveEvent (JSON per `data:` line, heartbeat every 15s)
GET/POST        /api/rubrics/[id]/chat      POST {text} → starts turn, returns {messageId} (400 if the assistant is not configured); content streams over SSE
POST            /api/proposals/[id]/apply   POST /api/proposals/[id]/reject
GET             /api/rubrics/[id]/export?format=csv|json
POST            /api/rubrics/import         (JSON rubric)
```

Judges are always returned as `PublicJudgeConfig`, providers as `PublicProviderConfig` (never keys).
Errors are `{message}` with 400 (validation), 404, 409 (in-use conflicts).

### UI (ui agent)

Routes: `/` (rubric list + create), `/rubrics/[id]` with tabs/sub-routes:
**Rubric** (criteria tree editor, levels, weights, assumptions, compiled measures view + compile button,
stale badges), **Documents** (FileUpload drag-drop, list, page preview), **Results** (matrix doc ×
criterion with per-judge scores, disagreement + stale indicators, drill-down drawer showing measure
results, rationale, evidence quotes with page & verified badge, regrade buttons), **Chat** side panel
(truss-chat; streaming; proposals rendered as diff cards with Accept/Reject; clarifying questions as
quick replies). `/settings`: providers CRUD (kind, base URL, key, test/connect, choose exposed models), judges CRUD
(provider + exposed model, persona, enable, duplicate), per-provider max concurrency,
assistant (provider + exposed model, temperature, system prompt with presets), concurrency. Live updates via `EventSource` to `/api/rubrics/[id]/events`.
Client helpers in `src/lib/client/` (`api.ts` typed fetch wrappers, `live.svelte.ts` SSE store).
