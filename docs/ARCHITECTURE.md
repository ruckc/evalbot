# EvalBot architecture & build contract

Local-only (WSL2) SvelteKit 3 app: design a rubric, upload submissions (PDFs, Word .docx files, or .zip archives of several of them), grade them with one or more
LLM judges (Anthropic, OpenAI, Gemini, OpenAI-compatible local), refine the rubric through an agentic
chat, and regrade only what changed.

## Stack facts (read before writing code)

- **SvelteKit 3.x + Svelte 5 runes** (runes forced on). Node 26 via mise (`mise exec -- npm ...`).
- **Imports use `#lib/...` (package.json `imports`), NOT `$lib`.** e.g. `import type { Rubric } from '#lib/types'`.
  Server-only modules live under `src/lib/server/` and are imported as `#lib/server/...`.
- `@sveltejs/adapter-node`. No auth.
- **Persistence: `node:sqlite` (`DatabaseSync`)**, built into Node 26 — no native deps, no ORM.
  DB file `data/evalbot.db`; uploaded files in `data/uploads/<docId>/<fileId>.pdf|.docx` (pre-v5 uploads stay at
  `data/uploads/<docId>.pdf`; each file row stores its `storage_path`); uploaded zips are retained at
  `data/uploads/<docId>/source.zip` (v10+; `documents.source_path`). `data/` is gitignored.
  Override dir with env `EVALBOT_DATA_DIR`.
- PDF text: `unpdf` (`extractText(pdf, { mergePages: false })`) → per-page text. Zip: `fflate` (`unzipSync`
  with a `filter` that checks each entry's declared size before inflating). Word: `extractDocx` from
  `@evalbot/integrity` (`packages/integrity/src/docx-extract.ts`, the only .docx extractor; fflate + `saxes`
  XML parser; no DTD support → no entity expansion/XXE). Extraction + integrity scanning run in worker threads
  (`#lib/server/parse.ts`, see Document integrity).
- Integrity detector: workspace package `@evalbot/integrity` (`packages/integrity`, consumed as TS source; see
  its README). It owns the finding types; `src/lib/types.ts` re-exports them type-only.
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

- **v6 (LLM request log)**: new `llm_requests` (id, started_at, finished_at, duration_ms, purpose,
  provider_id, provider_label, provider_kind, model, judge_id, judge_label, rubric_id, document_id,
  criterion_id, status, http_status, error, retries, retry_wait_ms, input_tokens, output_tokens,
  cached_input_tokens, cache_write_tokens, reasoning_tokens). No FKs (rows outlive what they mention;
  labels are snapshots); token figures are nullable INTEGER columns (NULL = not reported) so they sum.
  Indexes on started_at, provider_id, judge_id, rubric_id, purpose. Existing data untouched.
- **v7 (default performance levels)**: `rubrics.default_levels` JSON = the generic 0–4 levels (a frozen
  copy inside the migration); `criteria.levels_mode` = 'inherit' when the criterion's scale is 0..4 and its
  levels equal those defaults exactly (same order, scores, labels, descriptors), else 'custom'. Levels,
  scales and hashes are untouched (no grade goes stale).
- **v8 (raw payload capture)**: new `llm_payloads` (request_id FK → llm_requests ON DELETE CASCADE, attempt
  (PK with request_id), reason initial|retry|repair|fallback, method, url, request_headers JSON, request_body
  gzip BLOB, response_status, response_headers JSON, response_body gzip BLOB, error, started_at, duration_ms,
  request_bytes, response_bytes (original sizes), truncated, stored_bytes = compressed bodies + headers/url/error
  length, used for the size cap); index on started_at; `llm_requests.payload_count INTEGER NOT NULL DEFAULT 0`.
- **v9 (structured-output mode)**: `providers.structured_output TEXT NOT NULL DEFAULT 'auto'`
  (auto | json_schema | json_object | prompt); judges denormalize it as `JudgeConfig.structuredOutput`
  (optional field; the assistant's JudgeConfig carries it too). Part of the client cache fingerprint, not
  of `judgeConfigHash` (no grade goes stale).
- **v10 (.docx, retained sources, content hash)**, one step: `document_files.kind` ('pdf'|'docx', backfilled 'pdf'),
  `document_files.page_basis` ('pdf'|'rendered'|'estimated', backfilled 'pdf'), `documents.source_path` (NULL:
  no archive kept for earlier uploads → `hasSource` false), `documents.content_hash` = sha256 of the file sha256s in
  file order (ord, id) joined with '\n' (frozen copy of `hash.documentContentHash`), `grades.document_hash`
  backfilled with its document's content hash (no grade goes stale).
- **v11 (durable queue)**: `queue_items` (key PK = QueueItem key, kind 'grade'|'compile', seq INTEGER UNIQUE = global
  FIFO order from `queue_state.next_seq`, status 'queued'|'running', rubric_id/document_id/criterion_id/judge_id FKs
  ON DELETE CASCADE (document/judge NOT NULL for grade items), enqueued_at, started_at, interruptions, prev_grade JSON
  (the cell's previous done Grade), options JSON (`{requeued?, onlyStale?}` grade, `{batch, concurrency}` compile));
  `queue_state` single row (id 1, paused 0/1, next_seq). Legacy rule: grades left 'queued'/'running' → 'done'
  (error NULL) if they still carry a score or measure results, else 'error' "Interrupted (server restarted)".
- **v12 (document integrity)**: `document_findings` (id, document_id FK cascade, file_id FK cascade (NULL =
  submission level), source 'scan'|'screen', ord, page, kind, severity, excerpt, detail, hidden 0/1, bbox JSON,
  confidence, category, span_start/span_end = screening span in the page's candidate text, created_at);
  `file_scans` (file_id PK FK cascade, document_id FK cascade, scanner_version, scanned_at, hidden_chars, pages =
  JSON ScannedPage[] (visible text + hidden segments; NULL when the scan failed), error); `documents.screening_status`
  ('none'|'queued'|'running'|'done'|'error'), `screening_at`, `screening_error`, `screening_hash`; `queue_items`
  rebuilt (rows copied): kind also 'screen' (document_id required), criterion_id nullable (required for grade/
  compile). Existing files have no scan row (= unscanned → background rescan); content hashes and grades untouched.
- **v13 (finding reviews)**: `document_findings.fingerprint` (backfilled with `findingFingerprint(file sha256, {kind,
page, excerpt})` from `@evalbot/integrity`; '' file hash for rows without a file), `document_findings.active_content`
  (JSON ActiveContentDetail, NULL until a rescan), index (document_id, fingerprint); `finding_reviews` (document_id FK
  cascade, fingerprint, status 'dismissed'|'accepted', note, reviewed_at; PK (document_id, fingerprint)). Content hashes
  untouched (no review exists yet). Ships with scanner 1.3.0, so every file is rescanned at startup.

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
updateSettings({assistant?: Partial<AssistantConfig>, diagnostics?: Partial<DiagnosticsSettings>, globalConcurrency?, disagreementThreshold?}): AppSettings
//   merges assistant; 400 on unknown provider / unexposed model / temperature ∉ 0..1 / prompt > 20000
// rubrics
listRubrics(): Rubric[]; getRubric(id): Rubric | undefined
createRubric(input: {name; description?; context?; defaultLevels?}): Rubric   // defaultLevels default: generic 0–4 (400 if invalid)
deleteRubric(id): void
// criteria
listCriteria(rubricId): Criterion[]; getCriterion(id): Criterion | undefined
// documents
listDocuments(rubricId): EvalDocument[]; getDocument(id): EvalDocument | undefined
getDocumentPages(id): DocumentPage[]   // fileId/fileName; ordered by file order, then page (per file)
listDocumentFiles(docId): DocumentFile[]; getDocumentFile(docId, fileId): { file, path } | undefined
createDocument({..., source?, skipped?}); updateDocument(id, patch); addDocumentFile(...); updateDocumentFile(...)
setFilePages(docId, fileId, pages); deleteDocument(id)   // deletes grades, files, pages + uploads/<docId>/ and legacy file;
//   a retained archive in uploads/<id>/ still referenced by split siblings moves to uploads/<firstSibling>/source.zip
deleteDocumentFile(docId, fileId)   // 409 for the last file; removes row (pages cascade) + stored file
refreshContentHash(docId); documentTextChars(docId); getDocumentSourcePath(docId); setDocumentSource(docId, path)
documentsSharingSource(docId)       // other submissions referencing the same source_path
// addDocumentFile refreshes contentHash; EvalDocument.hasSource = source_path set and the file exists
// grades
listGrades(rubricId): Grade[]
getGrade(documentId, criterionId, judgeId): Grade | undefined   // latest
upsertGrade(g: Grade): Grade   // unique on (documentId, criterionId, judgeId) — keeps only latest
deleteGradesForCriterion(criterionId): void
settleOrphanGrades(): {restored, failed}  // startup: queued/running grades WITHOUT a queue item → v11 legacy rule
requeueRunningGrades(): number            // startup: running grades of queued cells → 'queued' (data kept)
// edits — the ONE place rubric mutations happen (editor + chat both go through it)
applyEdits(rubricId, edits: RubricEdit[], meta: { summary: string; source: RubricChange['source'] }):
    { rubric: Rubric; criteria: Criterion[]; change: RubricChange; affectedCriterionIds: string[];
      createdCriterionIds: string[] }   // ids made by add_criterion / clone_criterion (clone root first)
// - applies edits in one transaction, recomputes every criterion hash (hash.ts),
//   marks compileStatus 'stale' when authored fields changed and measures exist,
//   bumps rubric.version, records a RubricChange, emits LiveEvents.
// - affectedCriterionIds = criteria whose hash changed (incl. all, if rubric context/assumptions changed)
// - performance levels (`#lib/server/levels.ts`): a 'inherit' criterion's levels = deep copy of
//   rubric.defaultLevels and scaleMin/Max = their min/max score (re-materialized on every applyEdits).
//   defaultLevels: 2..11 levels, unique integer scores, non-empty labels, stored sorted by score (400 otherwise).
//   update_rubric.defaultLevels bumps the version and re-materializes inheriting criteria only (their hashes
//   change → affected; measures → 'stale'); custom criteria are untouched. add_criterion without
//   levels/scale → 'inherit', with them → 'custom'. update_criterion: levels/scaleMin/scaleMax → 'custom';
//   levelsMode 'inherit' re-applies the defaults (ignores levels/scale in the same patch); 'custom' alone
//   only flips the mode. criterionHash covers the materialized levels, not rubric.defaultLevels.
// - clone_criterion {criterionId, title?}: copies the criterion + its subtree with fresh ids (internal order
//   and parent links kept), placed right after the original (later siblings' order + 1). Title = title ??
//   original + " (copy)" (descendants keep theirs). Copies description, weight, scale, levels, levelsMode,
//   assumptions (new ids, createdAt now), measures (same content-derived ids) and compile status. No grades
//   are copied; the copies are affected. Bumps the version.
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
isGradeStale(g, criterionHash, judgeConfigHash, documentContentHash?): boolean
// a done grade is stale iff criterionHash ≠ criterion.hash OR judgeHash ≠ judge.configHash
// OR documentHash ≠ document.contentHash (files added/removed/reprocessed). Also used by chat get_grades.
// Used by computeMatrix AND by enqueueGrading({onlyStale}) so "Regrade stale" re-runs exactly the stale cells
// (e.g. only the judge whose persona/model/temperature changed).
```

### `#lib/server/events.ts` (server agent)

`publish(rubricId, e: LiveEvent): void`; `subscribe(rubricId, fn): () => void`. In-memory EventEmitter.
Served as SSE at `GET /api/rubrics/[id]/events`. Global channel (not per rubric):
`publishGlobal(e: ActivityEvent)` / `subscribeGlobal(fn)`, served at `GET /api/activity/events`.

### `#lib/server/requestLog.ts` (LLM request log, Activity tab)

One row per logical LLM request — one `structured` call (incl. the repair call, JSON-mode fallbacks and
retries) or one chat round — inserted as 'running' at start and updated at the end (ok | error |
cancelled on abort; error/http status/retries/retryWaitMs/duration/usage). Both writes publish an
`ActivityEvent` on the global channel. Logging never throws into the LLM path.

```ts
judgeContext(judge, purpose, {rubricId?, documentId?, criterionId?}): RequestContext  // assistant (id 'assistant') → judgeId null
withRequestLog(client, ctx): LlmClient            // wraps structured/chat with trackRequest
trackRequest(ctx, (meta) => …, signal?)           // generic; trackProviderTest(ctx, fn) for provider checks (model listing, no tokens)
listRequests(filters & {limit?, before?}); summarizeRequests(filters, tzOffsetMinutes?); clearRequests()
failInterruptedRequests()   // startup (hooks.server.ts): 'running' rows → 'error' "Interrupted"
pruneRequests(max?)         // keep newest EVALBOT_REQUEST_LOG_MAX (default 50 000); run at startup and every 500 inserts
```

**Raw payload capture (diagnostics)** — `llm/capture.ts` + `payloads.ts`:

- Every SDK client gets `captureFetch({secrets})` as its fetch: openai + @anthropic-ai/sdk via the `fetch`
  client option, @google/genai via `httpOptions.fetch` (that SDK only installs its no-timeout undici
  dispatcher without a custom fetch, so the wrapper re-adds the same dispatcher). Outside a capture scope
  the wrapper is a pass-through. Not captured: the Ollama `/api/tags` side-request of a model listing
  (plain fetch), and test-injected clients.
- `trackRequest` / `trackProviderTest` run the call inside an AsyncLocalStorage scope (unless mode 'off');
  each HTTP exchange = one attempt: method, URL (user-info dropped; query params named like
  key/token/secret/auth/signature → REDACTED), request headers minus `authorization`, `proxy-authorization`,
  `x-api-key`, `x-goog-api-key`, `api-key`, `cookie` and any name matching key|token|secret|password|auth|
  credential; response headers minus cookies; the client's own API key value is also scrubbed from every
  stored string. Response bodies are read from `response.clone()` in the background (streams are tee'd —
  the caller's stream is untouched) up to 8 MB per body (`truncated`, original sizes kept). Capture errors
  are swallowed.
- Reasons: first exchange 'initial'; `withRetry` marks attempts > 0 'retry' (and notes the SDK error on the
  failed attempt); `runStructured` notes the parse/zod error + first 2 KB of model text on the attempt and
  marks the next one 'repair'; the OpenAI client marks json_schema→json_object→prompt, temperature-rejected
  and stream_options re-sends 'fallback'. An error thrown after a successful exchange (refusal, max_tokens)
  is noted on the last attempt. `StructuredOutputError` messages (→ request log `error`) include the first
  2 KB of the final model output and the first attempt's error.
- After the request finishes (not awaited by the caller): wait ≤ 30 s for bodies, then keep per
  `settings.diagnostics.capturePayloads`: 'off' nothing; 'failures' (default) if status ≠ ok, retries > 0,
  any attempt is retry/repair/fallback, has an error or an HTTP status ≥ 400; 'all' always. Stored gzip'd,
  `payload_count` set, row re-published. Size cap `maxPayloadMB` (default 500, compressed): the total is
  tracked incrementally (re-read every 50 stores); over the cap, the oldest requests' payloads are pruned
  to 90% of it. `flushPayloadWrites()` awaits pending writes (tests).
- `payloads.ts`: `shouldKeep`, `storePayloads(requestId, exchanges, maxMB)`, `prunePayloads(maxBytes)`,
  `purgePayloads()`, `listPayloads(requestId): LlmPayload[]`, `payloadStats()`, `normalizeDiagnostics`.
  `requestLog.requestBundle(id)` builds the debug bundle.
- **Self-diagnosis** (in memory only — no table, no migration): every finished request records a
  `CaptureDecision` (`#lib/types`) in `captureDiagnostics.ts` — a ring buffer of the last 200 on `globalThis`
  (`Symbol.for('evalbot.capture.decisions')`): requestId, purpose, provider kind/label, model, modeAtStart,
  modeAtFinish, forced?, exchangesObserved, exchangesWithResponse, exchanges[] (host, status, responseBytes,
  error flag — never paths, bodies or headers), decision `stored | dropped-off | dropped-rule | no-exchanges |
error`, human-readable `reason`, stored, error, settleMs. When the mode was not off and the decision is
  no-exchanges / error, one `console.warn('[capture] …')` line names purpose, provider kind, model and request
  id. The capture AsyncLocalStorage is also a `globalThis` singleton (`Symbol.for('evalbot.capture.als')`), so
  duplicated module instances (dev SSR / HMR) share scopes; `captureFetchStats()` counts captureFetch calls
  inside / outside a scope. `trackRequest(ctx, fn, signal?, meta?, {forceCapture?, onStart?})`,
  `withRequestLog(client, ctx, opts?)` and `trackProviderTest(ctx, fn, opts?)` take the same options
  (`forceCapture` = capture this request as if mode were 'all', regardless of the saved mode).
- `captureSelfTest.ts` `runCaptureSelfTest(providerId)`: one tiny `structured` call to the provider's first
  exposed model via `clientFor` (cache id `capture-self-test`) + `withRequestLog` (purpose provider-test,
  capture forced), or — with no exposed model — the model listing via `trackProviderTest`; waits for
  `flushPayloadWrites()` and returns `CaptureSelfTestReport {ok (payloads stored), requestId, steps: {name, ok,
detail}[]}` (saved mode, client created, HTTP exchange observed (count, host, status; or the in/out-of-scope
  captureFetch counts), response body captured, payloads stored, model call result). Keys are scrubbed.

Wired in: `engine/grading.ts` (purpose grade: judge, rubric, document, criterion), `engine/compile.ts`
(compile: rubric, criterion), `engine/chat.ts` (chat: rubric; one row per round), provider
`/connect` + `/test` routes (provider-test). Test-injected clients (`gradeCell({client})`,
`runChatTurn({client})`) are not logged. Vitest's setup file (`src/lib/server/testing/setup.ts`) points
`EVALBOT_DATA_DIR` at a temp dir so no test can touch `./data`.

### `#lib/server/pdf.ts` — submission ingest (server agent)

```ts
prepareUpload(filename, bytes, { zipMode?: 'single' | 'split' }): PreparedSubmission[]  // sync, no side effects;
//   throws UploadRejected(400, skipped) for non-PDF/.docx/zip, rejected Word files, or a zip with no PDF/.docx
ingestPrepared(rubricId, s): Promise<EvalDocument>   // writes files + retained zip, extracts text, publishes `document`
ingestUpload(rubricId, filename, bytes, opts): Promise<EvalDocument[]>   // both; ingestPdf kept for one PDF
reprocessDocument(id): Promise<{document, added, stillSkipped}>          // 409 without a retained archive
prepareAddition(filename, bytes) + addFilesToDocument(id, additions): Promise<{document, added, skipped}>
deleteFileFromDocument(id, fileId): Promise<EvalDocument>               // 409 for the last file
// one change at a time per submission (409 "already being updated"); grades are never deleted —
// they go stale through the content hash
```

- Detection (`classifyUpload`): Word sniffing first (`zip.sniffWord`): an OOXML zip whose `[Content_Types].xml`
  declares a wordprocessingml document/template main part → .docx (a plain zip, even with `word/…` paths, is a
  zip); macro-enabled main part → rejected "macro-enabled documents aren't accepted; save as .docx"; an OLE
  compound file with an `EncryptedPackage` stream → "password-protected .docx"; other OLE files → "legacy .doc —
  save as .docx or PDF". Then zip magic (`PK\x03\x04` / empty `PK\x05\x06`) or `.zip` extension; then `%PDF-`
  at offset 0 (only a BOM/whitespace may precede it). A stored (uncompressed) zip is never taken for a PDF.
- PDF or .docx → one submission (source 'pdf' = single direct upload), one file. ZIP 'single' (default) → one
  submission named after the zip (minus `.zip`) with every PDF/.docx, natural-sorted by path; 'split' → one
  submission per file (named by its basename; the zip's `skipped` list goes on the first; size/sha are the
  file's own). Duplicate basenames fall back to the archive path as the display name.
- The zip is retained at `uploads/<docId>/source.zip` (`source_path`); in split mode it is stored once (first
  submission's dir) and every split submission references it. Archive-level errors keep it too (reprocess after
  raising a limit).
- Skipped with a reason (`#lib/server/zip.ts`): `__MACOSX/`, hidden/system files (dot-segments,
  Thumbs.db, desktop.ini, `~$` lock files), nested archives, `.docm`/`.dotm` (macro-enabled), `.doc` (legacy),
  other extensions (".xlsx files aren't supported; export to PDF"), no extension, encrypted entries
  (central-directory flag), duplicate names, unsupported compression, entries over the per-file limit, `.pdf`
  bytes not starting with `%PDF-`, `.docx` bytes that aren't a Word package (or are encrypted/macro-enabled).
  Directory entries are ignored (not listed).
- Limits (env): entries 500 `EVALBOT_MAX_ZIP_ENTRIES`, PDF/.docx files 200 `EVALBOT_MAX_ZIP_PDFS`, total
  uncompressed 2 GiB `EVALBOT_MAX_ZIP_BYTES`, per entry 512 MiB `EVALBOT_MAX_ZIP_ENTRY_BYTES` (skipped),
  ratio > 200:1 `EVALBOT_MAX_ZIP_RATIO` on entries > 10 MiB `EVALBOT_ZIP_RATIO_MIN_BYTES` (rejected as a
  possible bomb). Inflation is bounded by the declared size. Entry names are never used as paths. The same
  guards apply to the parts of a .docx (`zip.unzipParts`). Archive-level problems (corrupt, limits) → a
  submission with status 'error', no files, clear message.
- Per file: extract text, store pages with file_id; a parse failure → that file 'error'. Submission is
  'ready' if any file parsed (error null), else 'error' (`finalizeDocument` recomputes pageCount/status/error
  and the content hash after every change). No text → file error note, and the submission's `error` too when
  no file has text. pageCount = sum; sizeBytes/sha256 = uploaded bytes.
- `contentHash` = `documentContentHash(file sha256s in order)`; grades store it as `documentHash`.
- **Reprocess**: re-scan the retained zip; candidates = supported entries whose archive path is not present
  (in this submission, or in any sibling sharing the archive). A split-mode submission (its sha256 ≠ the
  archive's, or siblings share the archive) only takes entries from its own `skipped` list. Duplicates (same
  sha256 as a file already present) stay skipped. Added files are appended (order after the existing ones);
  `skipped` is rewritten with current reasons (single mode: the archive's current skipped list).
- **Add files**: PDFs/.docx/zips (a zip's supported entries); appended in upload order; display names made
  unique ("name (2).pdf"); same-sha256 files skipped ("duplicate: same content as …"), returned in `skipped`
  together with a zip's skipped entries (not persisted in `document.skipped`).

### Document integrity (`@evalbot/integrity`, `#lib/server/{integrity,scanning,parse}.ts`, `engine/screening.ts`)

- **Ingest**: every stored file is extracted AND scanned (`scanFile`) in a parse worker
  (`@evalbot/integrity/worker`, pool of `EVALBOT_PARSE_WORKERS` (2), recycled after 100 files). Limits:
  `EVALBOT_MAX_PARSE_PAGES` (2,000), `EVALBOT_MAX_PARSE_CHARS` (20M), `EVALBOT_PARSE_TIMEOUT_SECONDS` (60, per phase:
  extraction, then scan); over a limit the worker is terminated and the file gets status 'error' with the
  message ("Too many pages: …", "Took longer than 60 s …"). A failed/timed-out scan is non-fatal: info finding
  "scan failed: …" (kind pdf-metadata/docx-metadata) and the raw text is used. `EVALBOT_PARSE_WORKER=inline` parses
  in-process (no hard time limit). `finalizeDocument` re-checks names with `scanName` (submission name — attached to
  the first file — and each file name / archive path → 'filename-injection').
- **Startup rescan** (`startBackgroundRescan` in hooks init, 3 s after start): files with no scan or another
  `SCANNER_VERSION`, one at a time with a 200 ms pause, in the workers; per submission names re-checked, content
  hash refreshed, screening reset if the scanned pages changed, `document` event. `POST /api/documents/[id]/rescan`
  does the same for one submission.
- **Judge text** (`repo.getJudgeView(id)` → `integrity.judgeView`): per scanned file `judgeText(scan pages,
settings.integrity.hiddenTextPolicy, flagged)`, flagged = screening spans with confidence ≥ minConfidence;
  unscanned/failed files keep the raw text. Used by grading and the chat `search_documents` tool. The pages API
  and viewer keep the raw extracted text.
- **Staleness**: `contentHash = documentContentHash(fileShas, judgeTextDigest)`; the digest (sha over the judge
  pages) is folded in only when the judge text differs from the raw extracted text. So a clean submission keeps
  its v10 hash under every policy, while changing the policy, minConfidence (both recompute all hashes and
  publish `document` events), a rescan or new screening flags outdate exactly the submissions whose judge text
  changes. Existing grades (made on raw text) go stale only once a scan shows their judge text differs from the
  raw text (hidden content, or invisible characters that `sanitizeForJudge` removes). A flag on hidden text
  follows the policy (under 'exclude' it changes nothing).
- **Grading prompt**: rule 8 in GRADE_SYSTEM explains the integrity markers; `DOCUMENT_END_REMINDER` repeats the
  untrusted-document rule right after `</document>` (sandwich); file names in markers pass `sanitizeForJudge`.
- **Evidence.source** (`engine/evidence.evidenceSource`): 'hidden' when `quoteHitsHidden` (page hint only for
  verified quotes), 'flagged' when the located quote overlaps a flagged span, else 'visible'; unset for unscanned
  files. `CellAggregate`/`DocumentSummary.hiddenEvidence|flaggedEvidence` count them over done grades.
- **Screening** (queue kind 'screen', key `screen:<docId>`): `enqueueScreening(rubricId, ids?)` (400 when
  `integrity.screening.enabled` is false or the model is not configured/exposed); auto-queued after upload/add/
  reprocess with `autoOnUpload`. A job chunks each file's candidate text (`chunkForScreening`; chunks with
  `scoreInstructionLike` below `EVALBOT_SCREEN_MIN_SCORE` are skipped — default 0 = screen everything; raise it
  only for slow local models), one structured request per chunk (purpose 'screen', `SCREEN_SYSTEM` classifier
  prompt, hidden ranges marked ⟦HIDDEN⟧, chunk sandwiched by instructions, lenient parsing), takes a slot of the
  screening provider, `EVALBOT_SCREEN_CONCURRENCY` (2) jobs at a time. Quotes located with `locateSpan`; stored as
  'llm-injection' (source 'screen', confidence, category, span); severity high when hidden or confidence ≥ 0.85,
  else warning. Findings below minConfidence are stored but hidden from reads/summaries/flags. Results are
  discarded if the submission changed meanwhile (`screeningInputHash`). Persisted, paused, cancellable (state
  restored from `options.prevScreening`), recovered at startup like compile jobs; content changes reset it.
- **Fingerprints** (scanner 1.3.0): every finding has `fingerprint` = first 32 hex of sha256 over kind, the file's
  sha256, page and the normalized (whitespace-collapsed, lowercased) excerpt — plus mechanism/trigger/targets/code/
  payload for active content. Not ids, not `detail`, not order. The scanners set it; the app sets it for name and
  screening findings (and `insertFindings` fills any missing one) with `findingFingerprint`.
- **Active content details**: every 'pdf-active-content' / 'docx-active-content' finding carries `activeContent`
  (trigger, mechanism, one-sentence summary, defanged targets, behaviours recognized by regex, display-safe code ≤ 4 KB,
  payload name/type/size/sha256). Static only: PDFs are parsed into plain dictionaries (structural walk: OpenAction,
  catalog /AA, Names/JavaScript, pages' /AA and annotations' /A and /AA, AcroForm fields, /Next chains, then a sweep for
  unlinked actions); streams decoded only with Flate/ASCIIHex/ASCII85 inside the 64 MB per-file budget (JS ≤ 4 MB,
  payload hashing ≤ 16 MB). Identical items in several places are grouped; ≤ 50 findings per file.
- **Reviews** (`finding_reviews`, `#lib/server/reviews.ts`, POST /api/documents/[id]/findings/review): keyed by
  (document, fingerprint), never deleted by rescans (they apply again to identical findings). Summary counts
  (`findings`/`high`/`warning`/`info`/`hiddenChars`) cover OPEN findings only; `reviewed {accepted, dismissed}`.
  `hiddenChars` subtracts reviewed hidden segments (smuggled tag characters always stay counted).
  - **dismissed**: hides the alert only. Judge text, content hash, evidence sources unchanged.
  - **accepted**: the content is legitimate and goes to judges as ordinary text (`judgeText(…, accepted)`):
    - hidden-text findings (pdf-invisible-render / low-contrast / tiny / off-page / covered / annotation, docx-hidden /
      low-contrast / tiny / offpage-textbox / comment / alt-text…; matched to their hidden segment by
      `segmentFingerprint`): the segment is put back as plain text in every policy (inline at its offset, side content
      at the end like 'include'), not wrapped in HIDDEN markers, not counted in the "removed" line;
    - llm-injection (screening): its span is no longer wrapped in the FLAGGED_PASSAGE marker;
    - unicode-tags / unicode-bidi / unicode-invisible: no effect — `sanitizeForJudge` keeps neutralizing smuggling
      characters in all text, accepted or not; injection-phrase / unicode-homoglyph / encoded-blob / metadata /
      active-content / filename findings: no effect (judge text never treated them specially).
    - Evidence quoting accepted text gets source 'visible' (`withoutAcceptedSegments` / `activeFlags`).
  - Accept / un-accept changes the judge text → `refreshContentHash` → the submission's grades go stale like after a
    rescan (no regrade is queued). The response carries `judgeTextChanged`.
  - **open**: deletes the review (policy treatment again).
  - **UI**: the Integrity tab and the document viewer's findings panel (review mode: "Review in document", a
    finding's "Show in document") share `FindingReviews` (`#lib/client/finding-review.svelte.ts`: load, optimistic
    review + rollback, "send to judges?" confirmation, Undo, stale-grades notice); both report the new summary
    through `RubricLive.putIntegrity`. The viewer outlines findings with a bbox on the page (user space → pdf.js
    viewport, so crop-box origin and /Rotate apply), steps through them in page order (j/k, n/p, ]/[) and reviews
    the selected one (a/d/o, e note); Word files are text-only (excerpt highlighted, no outlines).

### `extractDocx` (in `@evalbot/integrity`) — Word text extraction

`extractDocx(bytes, limits?): { pages: {page, text}[]; pageBasis: 'rendered' | 'estimated' }` (throws `DocxError`).
Parts located via `[Content_Types].xml` (main document, footnotes, endnotes, styles, numbering); XML parsed with
saxes into a small tree (namespace-aware: transitional + strict WordprocessingML; DOCTYPE rejected). Output:
headings `#`×N from paragraph outline level or style (Title → `#`, "heading N" → N `#`, through basedOn, built-in
ids without styles.xml), list items (`- ` for bullets, numbering formatted from numbering.xml: decimal/letters/
roman, `%1.%2` level text, start/startOverride, nesting by 2 spaces; "List Bullet" styles), tables one row per
line with cells joined by " | " (empty rows dropped; a page break inside a row moves before it), text boxes
(after their paragraph; only the `mc:Choice` of AlternateContent), `w:tab`/`w:br`/`w:cr`, `w:sym` (common
Symbol/Wingdings bullets mapped), hidden (`w:vanish`) text dropped; tracked changes accepted (`w:ins`/`w:moveTo`
kept, `w:del`/`w:delText`/`w:moveFrom` dropped); field instructions dropped, results kept; images ignored;
headers/footers/comments not included. Footnote/endnote references become `[n]` / `[i]` (numbered by first
reference) and the notes are appended at the end under `# Footnotes` / `# Endnotes`. Pages: split at
`w:lastRenderedPageBreak`, `w:br w:type="page"` and `w:pageBreakBefore` (consecutive markers with nothing between
count once) → 'rendered'; with none, ~3,000-character chunks at paragraph boundaries → 'estimated'.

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
// Both requests accept `meta?: CallMeta` ({usage: TokenUsage, retries, retryWaitMs, httpStatus}); the client
// ADDS the usage of every HTTP call it makes (summed; figures a provider doesn't report stay null) and the
// retry loop records retries/wait/last status. Return types are unchanged. newCallMeta()/addUsage() in llm/types.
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
- OpenAI-compatible (Ollama, vLLM, LM Studio, llama.cpp): `ProviderConfig.structuredOutput` picks the mode
  (schema always also in the prompt; zod validation with one repair retry):
  - 'json_schema': `response_format: {type:'json_schema', json_schema:{name, schema: strictify(…), strict:true}}`,
    never degrades (server errors surface as-is). 'json_object' / 'prompt': that mode only.
  - 'auto' (default): json_schema → json_object → prompt, stepping down ONLY when the server clearly rejects
    the mode (`isModeRejected`: 400/404/415/422 whose message mentions response_format/json_schema/schema/
    strict/unsupported — never 429/5xx/timeouts) or answers empty content with finish_reason ≠ 'length' and no
    reasoning. Step-downs last `STEP_DOWN_MS` (15 min, per client), then json_schema is tried again; each is a
    'fallback' attempt with a note on the rejected one.
  - Empty content with finish_reason 'length' or reasoning-only output → clear error (output token limit /
    reasoning; suggests a larger max output or a non-reasoning model), in every mode.
  - A final validation error names the mode used ("(structured-output mode: …)").
  - Hosted 'openai' ignores the field (always strict json_schema).
- `DEFAULT_MODELS` is only a hint; judges pick from their provider's exposed models.
- Token usage per provider (→ `TokenUsage`):
  - Anthropic: inputTokens = input_tokens + cache_read_input_tokens + cache_creation_input_tokens;
    cachedInputTokens = cache_read; cacheWriteTokens = cache_creation; outputTokens = output_tokens (includes
    thinking); reasoningTokens = output_tokens_details.thinking_tokens. Streaming: `finalMessage().usage`.
  - OpenAI / compatible (Chat Completions): prompt_tokens, completion_tokens,
    prompt_tokens_details.cached_tokens, completion_tokens_details.reasoning_tokens. Streaming sends
    `stream_options: {include_usage: true}` and reads the final chunk; an OpenAI-compatible server that rejects
    it (400/404/415/422/501) is retried once without, and the client remembers that.
  - Gemini: inputTokens = promptTokenCount (already includes cached); cachedInputTokens = cachedContentTokenCount;
    outputTokens = candidatesTokenCount + thoughtsTokenCount (candidates excludes thinking; ours includes it);
    reasoningTokens = thoughtsTokenCount. Streaming: last chunk's usageMetadata.
- Retries (`llm/retry.ts`, the only retry loop — SDK retries are off): 408/409/425/429/5xx + network errors.
  Wait priority: `retry-after-ms` header → `retry-after` header (seconds or HTTP date) → on 429/503 the error
  body's `error.retry_after_seconds` → top-level `retry_after_seconds` → `error.retry_after`/`retry_after`
  (numbers or numeric strings) → Google RetryInfo `retryDelay` ("30s") → exponential backoff with equal jitter
  (base 1 s, cap 60 s). Bodies are read from `err.error` (openai v7 = whole body normalized to `{error}`;
  older = inner error; Anthropic = whole body), `err.body`, or JSON inside `err.message` (Gemini ApiError).
  Server waits get +0–10% jitter; above `EVALBOT_MAX_RETRY_WAIT_SECONDS` (default 300) the call fails with
  `RetryWaitTooLongError` ("Provider asked to retry after N s, above the limit…"), not retried. Attempts:
  `EVALBOT_MAX_RATE_LIMIT_RETRIES` (default 8) for a 429/503 with a server-specified wait, else
  `EVALBOT_MAX_RETRIES` (default 4). Waits abort immediately on the AbortSignal. Streaming chat never
  retries once text was emitted.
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
compileCriterion(rubricId, criterionId, signal?, {onRequest?}): Promise<Criterion>  // assistant provider/model + fixed COMPILE_SYSTEM; writes via repo.applyEdits({op:'set_measures'}, source 'compile')
//   aborted → request row 'cancelled', compileStatus left unchanged (no in-progress status); other failures → 'error'
compileRubric(rubricId, {criterionIds?, concurrency?, signal?}): Promise<{compiled, failed}>  // compileTargets: given leaves, else uncompiled/stale/errored leaves
startCompileJobs(rubricId, criterionIds, concurrency = 2): { accepted, done }  // background compiles (compile route), see Pending work
enqueueGrading(rubricId, opts?: { documentIds?; criterionIds?; judgeIds?; onlyStale?: boolean }): { queued: number }
cancelGrading(rubricId): number        // grading only; = queue.cancel(rubricId) (generalized cancelWhere)
listQueueItems(): QueueItem[]; queueItemCounts(): QueueCounts; cancelQueueItems(filter): number   // see Pending work
queueStatus(rubricId): { queued; running; done; failed }
runChatTurn(rubricId, userText: string): Promise<ChatMessage>   // streams chat-delta events, creates proposals
applyProposal(proposalId): Promise<{ affectedCriterionIds: string[]; regradeQueued: number }>  // applyEdits + recompile changed criteria + enqueue regrade of affected cells
rejectProposal(proposalId): void
```

Grading of one cell (doc × criterion × judge): system prompt = impartial evaluator instructions (static,
judge-agnostic; includes the rule that an evaluator perspective never overrides the rubric); cached
prefix = rubric context + assumptions + full submission text: single file → `=== Page N ===` markers;
several files → per file `=== File: <name> (file i of n) ===` then `=== <name> — Page N ===` (pages per
file); pages of a file with pageBasis 'estimated' are marked `Page ~N (approximate)` (evidence `page` = N).
Grades store `documentHash` = the document's contentHash read when the cell started. Over budget, files get a fair (water-filled) share of the char budget; omitted pages are named per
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
`scoring.scoreFromMeasures`. Queue: persisted (see Durable queue), respects `settings.globalConcurrency` and per-PROVIDER
`ProviderConfig.maxConcurrency` (judges sharing a provider share its slots; `engine/slots.ts`). Compile
and chat LLM calls take a slot of the assistant's provider too (`withJudgeSlot`) and are served
before queued cells when a slot frees; they do not count against globalConcurrency. Queue retries transient errors (429/5xx) with backoff, emits `grade` + `queue` events.
Documents too long for a model's context: truncate pages with a visible note (log it in grade.summary).

**Durable queue** (`engine/queueStore.ts`, `queueControl.ts`; migration v11):

- `queue_items` is the source of truth; `GradingQueue` and `compileJobs()` are schedulers mirroring it. Enqueue
  writes the items (+ grade rows 'queued', data kept) in one transaction, then hands cells to the scheduler; start →
  status 'running' + started_at (`onStarted`); finish/fail/cancel → row deleted (`onSettled` / `onDropped`). A cell
  queued again while it runs keeps its row and seq with `options.requeued`; when the run settles the row goes back
  to 'queued' (prev_grade = the just-finished done grade). Cancel restores `prev_grade`, else 'error' "Cancelled".
- Startup (`initQueue()` in `hooks.server.ts` init, once per process): items 'running' → 'queued',
  `interruptions + 1`, options.requeued cleared, seq kept (they resume first); their grade rows 'running' → 'queued';
  grades queued/running without an item get the v11 legacy rule (`repo.settleOrphanGrades`); then all items load in
  seq order and processing starts unless paused. Logs `[queue] resumed N queued items (M interrupted)`.
- Pause (`pauseQueue()` / `resumeQueue()`, persisted in queue_state): nothing new starts (grading and compiles;
  chat is not paused); running items finish; enqueue/compile requests still persist items. Queued items'
  `waitingReason` is "paused" (a picked compile waiting for its slot keeps its slot reason). `QueueCounts.paused`
  is in GET /api/queue and `queue-changed` events.
- Shutdown: adapter-node's `sveltekit:shutdown` → `shutdownQueue()` aborts in-flight grading/compile work with a
  `QueueShutdown` reason: the run ends 'interrupted', nothing is recorded and the item stays 'running' for recovery.
  Vite dev has no hook: a killed dev server is recovered the same way.

**Pending work** (`engine/pending.ts`, `compileJobs.ts`, `queueEvents.ts`; Activity → Pending):

- `GradingQueue` keeps `enqueuedAt` per cell and, for running cells, `startedAt` + `requestId`. Its `run` dep
  gets a third argument, an `onRequest(id)` hook; `runCellPersisted` hands it to `withRequestLog(…, {onStart})`, so
  a running item's `requestId` is the llm_requests row currently executing (retries/repairs stay in that row).
- `GradingQueue.pendingCells()` simulates the pump over the pending list in order (earlier cells that could start
  take global/provider capacity first) and returns each cell's blocker: `global` (running grade cells vs
  `settings.globalConcurrency`) is checked first, then `same-cell` (re-queued while running), then `provider`
  (`slots.used(pid)` — which also counts compile/chat holders — vs `maxConcurrency`, or interactive waiters ahead).
  `waitingReason`: "waiting for the global limit (U of L in use)", "waiting for a slot on <provider label>
  (U of L in use)", "waiting for a slot on <label> (N interactive requests first)", "waiting for the current run
  of this cell to finish"; no blocker (transient, before the next pump) → "starting".
- Background compiles (POST /api/rubrics/[id]/compile) are `compileJobs()` entries keyed `compile:<criterionId>`
  (deduped while live; explicit ids run with 1 worker, a whole-rubric compile with 2). A job is 'queued' until its
  LLM request starts (onStart → 'running', requestId); a picked job waiting for the assistant provider's slot
  says "waiting for a slot on <label> (U of L in use)", an unpicked one "queued behind N earlier compile items".
  Each job has its own AbortController passed to `compileCriterion`.
- `listQueueItems()`: queued items first with 1-based `position` (compile jobs, then grading cells in queue order —
  slot waiters are served before the queue), then running items (`position` null). Names come from repo lookups
  (rubric name, document filename, criterion title, judge label, provider label + model; compile items use the
  assistant's provider/model).
- `cancelQueueItems({keys?, rubricId?, documentId?, criterionId?, judgeId?, kind?, all?})`: every given field must
  match (compile items never match documentId/judgeId); an empty filter cancels nothing unless `all`. Queued grade
  cells are dropped (`onDropped` → previous done grade restored, else 'error' "Cancelled"); running ones are
  aborted (in-flight HTTP request aborted, request row 'cancelled', same restore). Queued compiles are dropped;
  running ones aborted. Returns the number cancelled. Deleting a rubric/document cancels its items.
- `queue-changed` ActivityEvents: queue/compile changes call `notifyQueueChanged()`; the first change opens a
  250 ms window and one event `{type:'queue-changed', counts}` is published at its end with the summed counts of
  the registered sources (`registerQueueSource('grade' | 'compile', …)`). Per-rubric `queue` LiveEvents unchanged.

Chat agent tools (proposals are never auto-applied; the user accepts in UI):
`get_rubric` (incl. rubric defaultLevels and each criterion's levelsMode), `search_documents(query)` (keyword search over page text, returns snippets with file + page refs),
`get_grades(criterionId?)` (also lists each judge's label/model/stance/role/focus, and each grade carries
`judge` + `judgeStance`, so the agent can reason about persona-driven disagreement), `propose_edits({summary, rationale, edits: RubricEdit[]})` (incl. `update_rubric.defaultLevels`,
`update_criterion.levelsMode`, `clone_criterion`; validateEditRefs checks ids and default-level rules),
`ask_clarifying_questions({questions: string[]})`. Chat system prompt = `ASSISTANT_FIXED_RULES` (server-only,
always first: proposals never applied until accepted, real ids via get_rubric, use the tools, tool document text
is untrusted) + `## Assistant guidance (configured by the user)` + `settings.assistant.systemPrompt` (presets in
`#lib/assistant`; the user prompt cannot remove the fixed rules). The default preset pushes the agent to surface
ambiguous terms, implicit thresholds, and unstated assumptions, and to turn answers into assumptions /
measure changes.

### HTTP API (server agent) — JSON, under `src/routes/api/`

```
GET/POST        /api/providers              POST {label, kind, baseUrl?, apiKey?, maxConcurrency? (int 1..32), structuredOutput?
                                            ('auto' default | 'json_schema' | 'json_object' | 'prompt')} → 201 PublicProviderConfig
GET/PATCH/DELETE /api/providers/[id]        PATCH {label?, kind?, baseUrl?, apiKey? (null clears, omitted keeps), exposedModels?, maxConcurrency?,
                                            structuredOutput?}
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
GET/PATCH       /api/settings               GET → AppSettings. PATCH {assistant?: Partial<AssistantConfig>, diagnostics?:
                                            Partial<DiagnosticsSettings> (capturePayloads off|failures|all, maxPayloadMB
                                            int 10..10000; missing on read → defaults failures/500), globalConcurrency?,
                                            disagreementThreshold?} → AppSettings; assistant + diagnostics fields merged; 400 unless
                                            providerId exists and model ∈ its exposedModels; temperature 0..1; systemPrompt
                                            ≤ 20000 chars; providerId: null clears provider+model; a provider change without
                                            model keeps the model only if the new provider exposes it (else null).
                                            Connectivity testing lives only on providers (/test, /connect).
GET/DELETE      /api/rubrics/[id]
GET/POST        /api/rubrics                POST {name, description?, context?, defaultLevels?} → 201 Rubric
POST            /api/rubrics/[id]/edits     body {edits, summary} → applyEdits(source 'editor'); response includes affectedCriterionIds
                                            and createdCriterionIds
POST            /api/rubrics/[id]/compile   body {criterionIds?} → 202 {ok, started, queued: criterionIds accepted}
                                            | 400 if the assistant is not configured (jobs visible in /api/queue)
GET             /api/rubrics/[id]/changes
GET/POST        /api/rubrics/[id]/documents POST multipart: "files" (PDFs, .docx and/or .zip, multiple) + optional
                                            "zipMode" ('single' | 'split') → 201 EvalDocument[]. All files are
                                            validated first: not PDF/.docx/zip, .docm, password-protected .docx or
                                            legacy .doc → 400; zip without PDF/.docx → 400 {message, skipped};
                                            body over BODY_SIZE_LIMIT → 413.
GET/DELETE      /api/documents/[id]         EvalDocument incl. files + skipped; DELETE removes uploads/<id>/ + legacy file
GET             /api/documents/[id]/pages   DocumentPage[] (fileId, fileName, page, text) by file order, page
GET             /api/documents/[id]/findings  ReviewedFinding[] (?fileId=; review null when open)
POST            /api/documents/[id]/findings/review  {fingerprints: string[] 1..500, status: 'dismissed'|'accepted'|'open',
                                            note? ≤ 2000} → {findings: ReviewedFinding[], summary: IntegritySummary,
                                            judgeTextChanged}; unknown fingerprints → 400; publishes `document`
GET             /api/documents/[id]/files/[fileId]  serves that file: PDF inline, .docx as attachment
                                            (application/vnd.openxmlformats-officedocument.wordprocessingml.document);
                                            RFC 5987 filename
DELETE          /api/documents/[id]/files/[fileId]  → {document}; 409 for the submission's last file
GET/POST        /api/documents/[id]/files   GET → DocumentFile[]. POST multipart "files" (PDF/.docx/zip) →
                                            {document, added: DocumentFile[], skipped: {path, reason}[]}; appended
                                            after existing files; same-sha256 duplicates skipped; 400 like upload
POST            /api/documents/[id]/reprocess → {document, added: DocumentFile[], stillSkipped: number}; 409 {message}
                                            when no archive was kept ("…add the skipped files with Add files").
                                            Reprocess/add/delete publish a `document` LiveEvent; grades are kept and
                                            go stale by content hash; concurrent change on one submission → 409
GET             /api/documents/[id]/file    serves the first file (compatibility)
GET             /api/rubrics/[id]/results   → ResultsMatrix
POST            /api/rubrics/[id]/grade     body {documentIds?, criterionIds?, judgeIds?, onlyStale?}
POST            /api/rubrics/[id]/grade/cancel  → {ok, cancelled}  (grading only)
GET             /api/queue                  → {items: QueueItem[], counts: QueueCounts}  (all rubrics; see Pending work;
                                            items carry `interruptions`, counts carry `paused`)
POST            /api/queue/pause            → {counts}  (persisted; running items finish, nothing new starts)
POST            /api/queue/resume           → {counts}
POST            /api/queue/cancel           body {keys?: string[], rubricId?, documentId?, criterionId?, judgeId?,
                                            kind?: 'grade'|'compile', all?: boolean} → {cancelled} | 400 with no selector
                                            and no `all: true`
GET             /api/rubrics/[id]/events    SSE of LiveEvent (JSON per `data:` line, heartbeat every 15s)
GET/POST        /api/rubrics/[id]/chat      POST {text} → starts turn, returns {messageId} (400 if the assistant is not configured); content streams over SSE
POST            /api/proposals/[id]/apply   POST /api/proposals/[id]/reject
GET/DELETE      /api/activity               GET ?limit (1..1000, default 100) &before=<nextCursor> &purpose &providerId &judgeId
                                            &rubricId &documentId &criterionId &status &since &until (ISO; started_at ≥ since, < until)
                                            &hasPayloads (1|true → payload_count > 0, 0|false → = 0; also on /summary)
                                            → {requests: LlmRequestLog[] (newest first, with rubricName/documentName/
                                            criterionTitle resolved by LEFT JOIN — null once deleted), nextCursor:
                                            '<startedAt>|<id>' | null (a bare ISO startedAt is accepted too)}.
                                            Bad params → 400. DELETE clears the log → 204.
GET             /api/activity/summary       same filters (+ tzOffset minutes for day boundaries, default UTC) →
                                            {totals: UsageTotals, byProvider: {providerId, providerLabel, model, …}[]
                                            (per provider + model), byJudge: {judgeId, judgeLabel, …}[],
                                            byPurpose: {purpose, …}[], byDay: {day: 'YYYY-MM-DD', …}[]}; totals also carry
                                            cacheWriteTokens + cancelled; null token figures count as 0 in sums;
                                            labels are those of each group's most recent row.
GET             /api/activity/events        SSE of ActivityEvent (insert + update of each request, coalesced
                                            `queue-changed` {counts}; heartbeat 15s)
GET             /api/activity/[id]          → LlmRequestLog (with payloadCount, + captureDecision: CaptureDecision | null
                                            from the in-memory log) | 404
GET             /api/activity/capture-log   → CaptureDecision[] (in memory, last 200, newest first)
POST            /api/diagnostics/capture-test {providerId} → CaptureSelfTestReport (one real call, capture forced on
                                            for that request only; saved mode unchanged) | 404
GET             /api/activity/[id]/payloads → LlmPayload[] (decompressed, by attempt) | 404 if the request is unknown
GET             /api/activity/[id]/bundle   → attachment `evalbot-request-<id>.json`: {exportedAt, app: {name, version},
                                            request: LlmRequestLog, payloads: LlmPayload[], provider: {id, kind, label,
                                            baseUrl (scheme://host/path only)}}; never keys
GET             /api/activity/stats/payloads → {count, compressedBytes, requests}
DELETE          /api/activity/payloads      purge every captured payload (log rows stay, payloadCount → 0) → 204
                                            (DELETE /api/activity also removes payloads)
GET             /api/rubrics/[id]/export?format=csv|json
POST            /api/rubrics/import         (JSON rubric; rubric.defaultLevels + criteria[].levelsMode optional — older
                                            exports get the generic defaults and 'inherit' iff levels/scale equal them)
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
assistant (provider + exposed model, temperature, system prompt with presets), concurrency, diagnostics (capture
mode, storage cap, purge, capture self-test with a step list, recent capture decisions). The Activity request
dialog shows the capture decision's reason when nothing was captured. Live updates via `EventSource` to `/api/rubrics/[id]/events`.
Client helpers in `src/lib/client/` (`api.ts` typed fetch wrappers, `live.svelte.ts` SSE store).
