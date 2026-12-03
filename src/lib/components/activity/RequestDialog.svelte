<script lang="ts">
	// Every field of one logged LLM request, plus its captured raw HTTP exchanges, in a large modal.
	// Wide screens: metadata + attempt list on the left, the selected attempt's tabs filling the right.
	// Narrow screens: full-screen and stacked.
	import {
		Button,
		Callout,
		CopyButton,
		DescriptionDetail,
		DescriptionList,
		DescriptionTerm,
		Dialog,
		RelativeTime,
		Spinner,
		Tag,
		Text,
		Tooltip
	} from '@ruckc/truss-ui';
	import { untrack } from 'svelte';
	import { MediaQuery } from 'svelte/reactivity';
	import { resolve } from '$app/paths';
	import {
		duration,
		exact,
		percent,
		purposeIntent,
		purposeLabel,
		retriesText,
		statusIntent,
		statusLabel
	} from '#lib/client/activity-format';
	import { api, errorMessage, type ActivityRequest } from '#lib/client/api';
	import {
		REASONS,
		bytes,
		exchangeFailed,
		modelOutput,
		reasonIntent,
		reasonLabel
	} from '#lib/client/payloads';
	import AttemptDetail from './AttemptDetail.svelte';
	import type { CaptureDecision, LlmPayload } from '#lib/types';

	let {
		open = $bindable(false),
		request,
		rubricName,
		position,
		onprev,
		onnext
	}: {
		open?: boolean;
		request: ActivityRequest | null;
		/** Fallback rubric name when the row has none. */
		rubricName: (id: string) => string | undefined;
		/** e.g. "3 of 50" among the loaded rows; omitted when the request isn't in the list. */
		position?: string;
		/** Step to the previous / next loaded row; undefined at the ends. */
		onprev?: () => void;
		onnext?: () => void;
	} = $props();

	const KIND_LABEL: Record<string, string> = {
		anthropic: 'Anthropic',
		openai: 'OpenAI',
		gemini: 'Google Gemini',
		'openai-compatible': 'OpenAI-compatible'
	};

	const wide = new MediaQuery('min-width: 1000px');

	// ---------- captured exchanges (loaded when the dialog shows a request that has them) ----------

	let payloads = $state<LlmPayload[]>([]);
	let loading = $state(false);
	let loadError = $state<string | null>(null);
	let selectedAttempt = $state<number | null>(null);
	let tab = $state('response');
	let loadedFor: string | null = null;

	async function loadPayloads(id: string) {
		const fresh = loadedFor !== id;
		loadedFor = id;
		if (fresh) {
			payloads = [];
			selectedAttempt = null;
		}
		loading = payloads.length === 0;
		loadError = null;
		try {
			const list = await api.listPayloads(id);
			if (request?.id !== id) return;
			payloads = list;
			if (selectedAttempt === null || !list.some((p) => p.attempt === selectedAttempt)) {
				// Start on the last failed attempt (what you are usually debugging), else the last one.
				const pick = list.findLast(exchangeFailed) ?? list.at(-1);
				selectedAttempt = pick?.attempt ?? null;
				tab = pick && modelOutput(pick) ? 'output' : 'response';
			}
		} catch (e) {
			if (request?.id === id) loadError = errorMessage(e);
		} finally {
			if (request?.id === id) loading = false;
		}
	}

	$effect(() => {
		const id = request?.id;
		const count = request?.payloadCount ?? 0;
		const isOpen = open;
		untrack(() => {
			if (!isOpen || !id) return;
			if (count > 0) void loadPayloads(id);
			else if (loadedFor !== id) {
				loadedFor = id;
				payloads = [];
				selectedAttempt = null;
				loadError = null;
			}
		});
	});

	// ---------- capture decision (why nothing was captured; in-memory on the server) ----------

	let decision = $state<CaptureDecision | null>(null);
	let decisionFor: string | null = null;

	$effect(() => {
		const id = request?.id;
		const finished = !!request && request.status !== 'running' && request.payloadCount === 0;
		const isOpen = open;
		untrack(() => {
			if (!isOpen || !id || !finished) return;
			if (request?.captureDecision) {
				decision = request.captureDecision;
				decisionFor = id;
				return;
			}
			if (decisionFor === id && decision) return;
			decisionFor = id;
			decision = null;
			// The decision is recorded a moment after the request finishes (bodies settle first).
			void api
				.getActivityRequest(id)
				.then((full) => {
					if (request?.id === id) decision = full.captureDecision ?? null;
				})
				.catch(() => {
					/* the generic note stays */
				});
		});
	});

	const DECISION_LABEL: Record<CaptureDecision['decision'], string> = {
		stored: 'Stored',
		'dropped-off': 'Capture off',
		'dropped-rule': 'Not kept',
		'no-exchanges': 'No HTTP exchange seen',
		error: 'Capture error'
	};

	const selected = $derived(payloads.find((p) => p.attempt === selectedAttempt) ?? null);

	function selectAttempt(p: LlmPayload) {
		selectedAttempt = p.attempt;
		if (tab === 'output' && !modelOutput(p)) tab = 'response';
	}

	// ---------- prev / next with ← / → ----------

	function onkeydown(e: KeyboardEvent) {
		if (!open || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
		if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
		const t = e.target as HTMLElement | null;
		// Arrow keys belong to editors, text, and composite widgets (tabs, segmented controls, lists).
		if (
			t?.closest(
				'input, textarea, select, [contenteditable], [role="tablist"], [role="radiogroup"], [role="listbox"], [role="menu"], [role="slider"], [role="region"], pre'
			)
		)
			return;
		if (window.getSelection()?.toString()) return;
		const go = e.key === 'ArrowLeft' ? onprev : onnext;
		if (go) {
			e.preventDefault();
			go();
		}
	}

	function attempts(n: number) {
		return `${n} attempt${n === 1 ? '' : 's'}`;
	}
	function abs(iso: string | null) {
		if (!iso) return '—';
		const d = new Date(iso);
		return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
	}
</script>

<svelte:window {onkeydown} />

{#snippet attemptsBlock(r: ActivityRequest)}
	{#if r.payloadCount > 0}
		<section>
			<h3>Attempts</h3>
			{#if loading}
				<div class="center"><Spinner size={20} label="Loading captured exchanges" /></div>
			{:else if loadError}
				<Callout intent="danger" title="Could not load the captured exchanges">
					{loadError}
					<div class="retry">
						<Button size="sm" variant="outlined" icon="refresh" onclick={() => loadPayloads(r.id)}>
							Retry
						</Button>
					</div>
				</Callout>
			{:else if payloads.length === 0}
				<Text tone="muted" size="sm">
					No exchanges are stored for this request any more (purged, or pruned by the storage cap).
				</Text>
			{:else}
				<ol class="attempts" aria-label="Attempts">
					{#each payloads as p (p.attempt)}
						<li>
							<button
								type="button"
								class="attempt"
								class:active={p.attempt === selectedAttempt}
								class:failed={exchangeFailed(p)}
								aria-pressed={p.attempt === selectedAttempt}
								onclick={() => selectAttempt(p)}
							>
								<span class="line">
									<span class="num">#{p.attempt}</span>
									<Tooltip text={REASONS[p.reason]?.hint ?? p.reason}>
										<Tag size="sm" intent={reasonIntent(p.reason)}>
											{reasonLabel(p.reason)}
										</Tag>
									</Tooltip>
									<Tag
										size="sm"
										variant="outlined"
										intent={p.responseStatus === null || p.responseStatus >= 400
											? 'danger'
											: 'success'}
									>
										{p.responseStatus === null ? 'No response' : `HTTP ${p.responseStatus}`}
									</Tag>
									<span class="meta">{duration(p.durationMs)}</span>
									<span class="meta" title="Request size · response size">
										↑ {bytes(p.requestBytes)} · ↓ {bytes(p.responseBytes)}
									</span>
									{#if p.truncated}
										<Tooltip text="A body was longer than the capture limit and was cut">
											<Tag size="sm" intent="warning" variant="outlined">Truncated</Tag>
										</Tooltip>
									{/if}
								</span>
								{#if p.error}<span class="err">{p.error}</span>{/if}
							</button>
						</li>
					{/each}
				</ol>
			{/if}
			<Text tone="muted" size="xs">
				Credential headers are never stored. Bodies include the submission text sent to the model
				and stay in EvalBot's local database.
			</Text>
		</section>
	{/if}
{/snippet}

{#snippet detail(r: ActivityRequest)}
	{#if selected}
		<AttemptDetail payload={selected} requestId={r.id} bind:tab fill={wide.current} />
	{:else if r.payloadCount === 0}
		<div class="none">
			<Text tone="muted" size="sm">
				{#if r.status === 'running'}
					The request is still running.
				{:else if decision && decision.requestId === r.id}
					<Tag
						size="sm"
						variant="outlined"
						intent={decision.decision === 'no-exchanges' || decision.decision === 'error'
							? 'warning'
							: 'neutral'}
					>
						{DECISION_LABEL[decision.decision]}
					</Tag>
					Nothing was captured: {decision.reason}
					<Text as="span" size="xs" tone="muted">
						(mode {decision.modeAtStart} at start, {decision.modeAtFinish} at finish; {decision.exchangesObserved}
						HTTP exchange{decision.exchangesObserved === 1 ? '' : 's'} seen)
					</Text>
					<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- resolved path + fragment -->
					<a href={`${resolve('/settings')}#diagnostics`}>Settings → Diagnostics</a>
					has a capture self-test.
				{:else}
					The raw request and response were not captured for this request.
					<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- resolved path + fragment -->
					<a href={`${resolve('/settings')}#diagnostics`}>Settings → Diagnostics</a>
					controls which requests are captured.
				{/if}
			</Text>
		</div>
	{/if}
{/snippet}

<Dialog bind:open title="Request details" size="full" class="request-dialog">
	{#if request}
		{@const r = request}
		{@const u = r.usage}
		<div class="rq" class:wide={wide.current}>
			<header class="head">
				<div class="head-main">
					<div class="tags">
						<Tag intent={purposeIntent(r.purpose)}>{purposeLabel(r.purpose)}</Tag>
						{#if r.status === 'running'}
							<Tag intent="primary">
								{#snippet iconSnippet()}<Spinner size={12} />{/snippet}
								Running
							</Tag>
						{:else}
							<Tag intent={statusIntent(r.status)}>{statusLabel(r.status)}</Tag>
						{/if}
						{#if r.httpStatus !== null}
							<Tag variant="outlined">HTTP {r.httpStatus}</Tag>
						{/if}
						{#if r.payloadCount > 0}
							<Tag variant="outlined" intent="primary" icon="code">
								Raw exchanges · {attempts(r.payloadCount)}
							</Tag>
						{/if}
					</div>
					<div class="who">
						<span class="strong">{r.providerLabel || '—'}</span>
						{#if r.model}<span class="muted">· {r.model}</span>{/if}
						{#if r.judgeLabel}<span class="muted">· {r.judgeLabel}</span>{/if}
						<span class="muted when">
							· {abs(r.startedAt)} (<RelativeTime value={r.startedAt} live />) · {duration(
								r.durationMs
							)}
						</span>
					</div>
				</div>
				<div class="nav">
					{#if position}<Text size="sm" tone="muted">{position}</Text>{/if}
					<Button
						size="sm"
						variant="outlined"
						icon="chevron-left"
						aria-label="Previous request"
						tooltip="Previous request (←)"
						disabled={!onprev}
						onclick={() => onprev?.()}
					/>
					<Button
						size="sm"
						variant="outlined"
						icon="chevron-right"
						aria-label="Next request"
						tooltip="Next request (→)"
						disabled={!onnext}
						onclick={() => onnext?.()}
					/>
					{#if r.payloadCount > 0}
						<Button
							size="sm"
							variant="outlined"
							icon="download"
							href={api.bundleUrl(r.id)}
							download
							collapseLabelBelow={640}
						>
							Download debug bundle
						</Button>
					{/if}
				</div>
			</header>

			{#if r.error}
				<pre class="error" aria-label="Error">{r.error}</pre>
			{/if}

			<div class="panes">
				{#if !wide.current && r.payloadCount > 0}
					{@render attemptsBlock(r)}
				{/if}
				<div class="right">
					{@render detail(r)}
				</div>
				<div class="left">
					{#if wide.current}{@render attemptsBlock(r)}{/if}

					{#if r.rubricId || r.documentId || r.criterionId}
						<section>
							<h3>Context</h3>
							<DescriptionList layout="grid">
								{#if r.rubricId}
									<DescriptionTerm>Rubric</DescriptionTerm>
									<DescriptionDetail>
										<a href={resolve('/rubrics/[id]/submissions', { id: r.rubricId })}>
											{r.rubricName ?? rubricName(r.rubricId) ?? 'Rubric'}
										</a>
									</DescriptionDetail>
								{/if}
								{#if r.documentId}
									<DescriptionTerm>Submission</DescriptionTerm>
									<DescriptionDetail>
										<bdi>{r.documentName ?? 'Submission'}</bdi> <code>{r.documentId}</code>
									</DescriptionDetail>
								{/if}
								{#if r.criterionId}
									<DescriptionTerm>Criterion</DescriptionTerm>
									<DescriptionDetail>
										{r.criterionTitle ?? 'Criterion'} <code>{r.criterionId}</code>
									</DescriptionDetail>
								{/if}
							</DescriptionList>
						</section>
					{/if}

					<section>
						<h3>Model</h3>
						<DescriptionList
							layout="grid"
							items={[
								{ term: 'Provider', description: r.providerLabel || '—' },
								{
									term: 'Provider type',
									description: KIND_LABEL[r.providerKind] ?? r.providerKind
								},
								{ term: 'Model', description: r.model || '—' },
								{ term: 'Judge', description: r.judgeLabel ?? 'None (assistant or provider call)' }
							]}
						/>
					</section>

					<section>
						<h3>Timing</h3>
						<DescriptionList layout="grid">
							<DescriptionTerm>Started</DescriptionTerm>
							<DescriptionDetail>{abs(r.startedAt)}</DescriptionDetail>
							<DescriptionTerm>Finished</DescriptionTerm>
							<DescriptionDetail>
								{r.finishedAt ? abs(r.finishedAt) : 'Still running'}
							</DescriptionDetail>
							<DescriptionTerm>Duration</DescriptionTerm>
							<DescriptionDetail>{duration(r.durationMs)}</DescriptionDetail>
							<DescriptionTerm>Retries</DescriptionTerm>
							<DescriptionDetail>{r.retries ? retriesText(r) : 'None'}</DescriptionDetail>
						</DescriptionList>
					</section>

					<section>
						<h3>Token usage</h3>
						<DescriptionList layout="grid">
							<DescriptionTerm>Input</DescriptionTerm>
							<DescriptionDetail>
								{u.inputTokens === null ? 'not reported' : exact(u.inputTokens)}
							</DescriptionDetail>
							<DescriptionTerm>Cached input</DescriptionTerm>
							<DescriptionDetail>
								{#if u.cachedInputTokens === null}
									not reported
								{:else}
									{exact(u.cachedInputTokens)}
									{#if u.inputTokens}
										<Text tone="muted" size="sm">
											({percent(u.cachedInputTokens, u.inputTokens)} of input)
										</Text>
									{/if}
								{/if}
							</DescriptionDetail>
							<DescriptionTerm>Cache writes</DescriptionTerm>
							<DescriptionDetail>
								{u.cacheWriteTokens === null ? 'not reported' : exact(u.cacheWriteTokens)}
							</DescriptionDetail>
							<DescriptionTerm>Output</DescriptionTerm>
							<DescriptionDetail>
								{u.outputTokens === null ? 'not reported' : exact(u.outputTokens)}
							</DescriptionDetail>
							<DescriptionTerm>Reasoning</DescriptionTerm>
							<DescriptionDetail>
								{u.reasoningTokens === null ? 'not reported' : exact(u.reasoningTokens)}
							</DescriptionDetail>
						</DescriptionList>
						<Text tone="muted" size="sm">
							Input includes cached tokens; output includes reasoning tokens.
						</Text>
					</section>

					<section>
						<h3>Identifiers</h3>
						<div class="id">
							<code>{r.id}</code>
							<CopyButton
								text={r.id}
								label="Copy request id"
								iconOnly
								size="sm"
								variant="minimal"
							/>
						</div>
					</section>
				</div>
			</div>
		</div>
	{/if}
</Dialog>

<style>
	/* ~90vw × 90vh on desktop; full-screen on phones. Beats the Dialog's own `full` sizing. */
	:global(dialog.tr-dialog.request-dialog[data-size]) {
		width: min(90vw, 2200px);
		height: 90vh;
		--tr-max-h: 90vh;
	}
	@media (max-width: 640px) {
		:global(dialog.tr-dialog.request-dialog[data-size]) {
			width: 100vw;
			height: 100dvh;
			max-height: 100dvh;
			--tr-max-h: 100dvh;
			inset: 0;
			margin: 0;
			border: 0;
			border-radius: 0;
		}
	}

	.rq {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-3);
		min-width: 0;
	}
	.rq.wide {
		height: 100%;
		min-height: 0;
	}
	.head {
		display: flex;
		flex-wrap: wrap;
		align-items: flex-start;
		justify-content: space-between;
		gap: var(--tr-space-2) var(--tr-space-4);
	}
	.head-main {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
		min-width: 0;
	}
	.tags {
		display: flex;
		flex-wrap: wrap;
		gap: var(--tr-space-2);
	}
	.who {
		overflow-wrap: anywhere;
	}
	.nav {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: var(--tr-space-2);
	}
	.strong {
		font-weight: 600;
	}
	.muted {
		color: var(--tr-on-surface-variant);
	}
	.when {
		font-size: var(--tr-text-sm);
	}
	.error {
		margin: 0;
		padding: var(--tr-space-3);
		border-radius: var(--tr-radius-md);
		background: var(--tr-danger-container);
		color: var(--tr-on-surface);
		font-family: var(--tr-font-mono);
		font-size: var(--tr-text-sm);
		white-space: pre-wrap;
		overflow-wrap: anywhere;
		max-height: 8rem;
		overflow: auto;
		flex-shrink: 0;
	}
	.panes {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-5);
		min-width: 0;
	}
	.wide .panes {
		display: grid;
		grid-template-columns: minmax(20rem, 28rem) minmax(0, 1fr);
		gap: var(--tr-space-4);
		flex: 1;
		min-height: 0;
	}
	.left {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-5);
		min-width: 0;
	}
	.wide .left {
		grid-column: 1;
		grid-row: 1;
		overflow: auto;
		padding-inline-end: var(--tr-space-2);
		min-height: 0;
	}
	.right {
		min-width: 0;
	}
	.wide .right {
		grid-column: 2;
		grid-row: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
		border-inline-start: 1px solid var(--tr-outline-variant);
		padding-inline-start: var(--tr-space-4);
	}
	.none {
		padding: var(--tr-space-4) 0;
	}
	section {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
	}
	h3 {
		margin: 0;
		font-size: var(--tr-text-sm);
		font-weight: 600;
		color: var(--tr-on-surface-variant);
		text-transform: uppercase;
		letter-spacing: 0.04em;
	}
	.center {
		display: flex;
		justify-content: center;
		padding: var(--tr-space-4);
	}
	.retry {
		margin-top: var(--tr-space-2);
	}
	.attempts {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-1);
	}
	.attempt {
		all: unset;
		box-sizing: border-box;
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-1);
		width: 100%;
		padding: var(--tr-space-2) var(--tr-space-3);
		border: 1px solid var(--tr-outline-variant);
		border-inline-start: 3px solid var(--tr-success);
		border-radius: var(--tr-radius-md);
		cursor: pointer;
		background: var(--tr-surface-container-low);
	}
	.attempt.failed {
		border-inline-start-color: var(--tr-danger);
	}
	.attempt:hover {
		background: var(--tr-surface-container);
	}
	.attempt.active {
		background: var(--tr-primary-container);
		border-color: var(--tr-primary);
	}
	.attempt:focus-visible {
		outline: 2px solid var(--tr-primary);
		outline-offset: 2px;
	}
	.line {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--tr-space-2);
	}
	.num {
		font-weight: 600;
		font-variant-numeric: tabular-nums;
	}
	.meta {
		font-size: var(--tr-text-sm);
		color: var(--tr-on-surface-variant);
		font-variant-numeric: tabular-nums;
	}
	.err {
		font-size: var(--tr-text-sm);
		color: var(--tr-danger-text);
		overflow-wrap: anywhere;
		display: -webkit-box;
		-webkit-box-orient: vertical;
		-webkit-line-clamp: 3;
		line-clamp: 3;
		overflow: hidden;
	}
	code {
		font-family: var(--tr-font-mono);
		font-size: var(--tr-text-xs);
		color: var(--tr-on-surface-variant);
		overflow-wrap: anywhere;
	}
	.id {
		display: flex;
		align-items: center;
		gap: var(--tr-space-2);
	}
	a {
		color: var(--tr-primary-text);
	}
</style>
