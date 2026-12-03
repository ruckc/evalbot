<script lang="ts">
	// Integrity tab of an expanded submission: findings grouped by severity (then file and page), with
	// rescan and AI-screening actions, and review (accept / dismiss / reopen, one by one or in bulk).
	// Excerpts and active-content code are shown verbatim as monospace text (the server already made
	// invisible/control characters visible); nothing here is rendered as HTML or Markdown.
	// The review state and actions live in FindingReviews (shared with the document viewer's panel).
	import {
		Button,
		Callout,
		Checkbox,
		Icon,
		MenuButton,
		SegmentedControl,
		Spinner,
		Tag,
		Text,
		Tooltip
	} from '@ruckc/truss-ui';
	import { SvelteSet } from 'svelte/reactivity';
	import { isolate } from '#lib/client/bidi';
	import { filesOf, plural } from '#lib/client/documents';
	import {
		ACCEPT_HELP,
		DISMISS_HELP,
		FindingReviews,
		NO_FP,
		REOPEN_HELP
	} from '#lib/client/finding-review.svelte';
	import type { FindingReviewStatus } from '#lib/client/api';
	import {
		REVIEW_LABEL,
		SEVERITY,
		filterFindings,
		findingLabel,
		groupFindings,
		integrityTooltip,
		reviewCounts,
		reviewState,
		reviewedCount,
		worstSeverity,
		type ReviewFilter
	} from '#lib/client/integrity';
	import { showFindings } from '#lib/client/viewer.svelte';
	import type { EvalDocument, IntegritySummary, ReviewedFinding } from '#lib/types';
	import FindingAcceptDialog from './FindingAcceptDialog.svelte';
	import FindingDetails from './FindingDetails.svelte';
	import StaleGradesNotice from './StaleGradesNotice.svelte';

	let {
		doc: d,
		screenBlock = undefined,
		rescanning = false,
		screening = false,
		onrescan,
		onscreen,
		onreviewed,
		onregrade,
		regradeBlock = undefined,
		regrading = false
	}: {
		doc: EvalDocument;
		/** Why "Screen with AI" is unavailable (undefined when screening is configured). */
		screenBlock?: string;
		rescanning?: boolean;
		screening?: boolean;
		onrescan: () => void;
		onscreen: () => void;
		/** Called with the submission's new integrity summary (open findings only) after a review. */
		onreviewed?: (summary: IntegritySummary) => void;
		/** Grades this submission's missing and outdated cells (offered once accepting changed the judge text). */
		onregrade?: () => void;
		/** Why grading this submission is unavailable. */
		regradeBlock?: string;
		regrading?: boolean;
	} = $props();

	const files = $derived(filesOf(d));
	const fileById = $derived(new Map(files.map((f) => [f.id, f])));

	const reviews = new FindingReviews({
		doc: () => d,
		onreviewed: (_id, summary) => onreviewed?.(summary)
	});
	// Reload whenever the scan, screening result or reviews change (server events update `d`).
	$effect(() => reviews.watch());

	const findings = $derived(reviews.findings);

	// ---------- filter & selection ----------

	let filter = $state<ReviewFilter>('open');
	const counts = $derived(reviewCounts(findings ?? []));
	const visible = $derived(filterFindings(findings ?? [], filter));
	const groups = $derived(
		groupFindings(
			visible,
			files.map((f) => f.id)
		)
	);
	const worst = $derived(worstSeverity(d.integrity));
	const hint = $derived(reviewedCount(d.integrity));

	/** Selected fingerprints (only findings that have one can be reviewed). */
	const selected = new SvelteSet<string>();
	const selectable = $derived(visible.filter((f) => !!f.fingerprint));
	const chosen = $derived(selectable.filter((f) => selected.has(f.fingerprint!)));
	const allChosen = $derived(selectable.length > 0 && chosen.length === selectable.length);

	function setFilter(v: string) {
		filter = v === 'accepted' || v === 'dismissed' || v === 'all' ? v : 'open';
		selected.clear();
	}

	function toggleAll(on: boolean) {
		selected.clear();
		if (on) for (const f of selectable) selected.add(f.fingerprint!);
	}

	function toggleOne(f: ReviewedFinding, on: boolean) {
		if (!f.fingerprint) return;
		if (on) selected.add(f.fingerprint);
		else selected.delete(f.fingerprint);
	}

	const openInfo = $derived(
		(findings ?? []).filter(
			(f) => f.severity === 'info' && reviewState(f) === 'open' && !!f.fingerprint
		)
	);

	/** Reviews findings; reviewed ones leave the selection. */
	async function review(list: ReviewedFinding[], status: FindingReviewStatus) {
		const done = await reviews.review(list, status);
		for (const f of done ?? []) selected.delete(f.fingerprint!);
	}

	// ---------- locations ----------

	function where(f: ReviewedFinding): string {
		const file = fileById.get(f.fileId);
		const name = file?.filename ?? 'Unknown file';
		if (f.page === null) return files.length > 1 ? name : 'Document-level';
		const p = `${file?.pageBasis === 'estimated' ? 'p. ~' : 'p. '}${f.page}`;
		return files.length > 1 ? `${name} · ${p}` : p;
	}

	/** Whether the finding's file can be shown in the viewer. */
	function canOpen(f: ReviewedFinding): boolean {
		return fileById.get(f.fileId)?.status === 'ready';
	}

	/** Opens the viewer in review mode on this finding. */
	function open(f: ReviewedFinding) {
		if (canOpen(f)) showFindings(d, f);
	}

	const canReview = $derived(files.some((f) => f.status === 'ready'));

	function menu(f: ReviewedFinding) {
		const show = { label: 'Show in document', icon: 'eye', onselect: () => open(f) };
		return f.fingerprint ? reviews.menu(f, canOpen(f) ? [show] : []) : [show];
	}

	const screenStatus = $derived.by(() => {
		const s = d.screening;
		switch (s?.status) {
			case 'queued':
				return { text: 'AI screening queued…', intent: 'primary' as const, busy: true };
			case 'running':
				return { text: 'AI screening in progress…', intent: 'primary' as const, busy: true };
			case 'done':
				return {
					text: `Screened with AI${s.at ? ` ${new Date(s.at).toLocaleString()}` : ''}`,
					intent: 'success' as const,
					busy: false
				};
			case 'error':
				return {
					text: `AI screening failed${s.error ? `: ${s.error}` : ''}`,
					intent: 'danger' as const,
					busy: false
				};
			default:
				return { text: 'Not screened with AI', intent: 'neutral' as const, busy: false };
		}
	});

	const EMPTY: Record<ReviewFilter, string> = {
		open: 'No open findings — everything has been reviewed.',
		accepted: 'No accepted findings.',
		dismissed: 'No dismissed findings.',
		all: 'No findings.'
	};
</script>

<div class="integ">
	<div class="head">
		<div class="summary">
			{#if !d.integrity}
				<Text size="sm" tone="muted">
					{d.status === 'processing'
						? 'Scanned once processing finishes.'
						: 'This submission has not been scanned for hidden or AI-targeted content yet.'}
				</Text>
			{:else if d.integrity.findings === 0}
				<Tag size="sm" intent="success" icon="shield">
					{hint ? 'No open findings' : 'No hidden or AI-targeted content found'}
				</Tag>
			{:else}
				<Tag
					size="sm"
					intent={worst ? SEVERITY[worst].intent : 'neutral'}
					icon="shield"
					title={integrityTooltip(d)}
				>
					{plural(d.integrity.findings, hint ? 'open finding' : 'finding')}
				</Tag>
				{#if d.integrity.hiddenChars}
					<Text as="span" size="xs" tone="muted">
						{d.integrity.hiddenChars.toLocaleString('en')} characters of hidden text
					</Text>
				{/if}
			{/if}
			{#if hint}
				<Text as="span" size="xs" tone="muted" title={integrityTooltip(d)}>
					{hint} reviewed
				</Text>
			{/if}
			<span class="screen" data-intent={screenStatus.intent}>
				{#if screenStatus.busy}<Spinner size={10} />{:else}<Icon name="sparkles" size={12} />{/if}
				{screenStatus.text}
			</span>
		</div>
		<div class="acts">
			{#if findings?.length}
				<Button
					size="sm"
					variant="outlined"
					icon="eye"
					disabled={!canReview}
					disabledReason="No file of this submission can be shown yet"
					tooltip="Step through the findings in the document viewer, with hidden text outlined on the page"
					onclick={() => showFindings(d)}
				>
					Review in document
				</Button>
			{/if}
			<Button
				size="sm"
				variant="outlined"
				icon="refresh"
				loading={rescanning}
				disabled={d.status === 'processing'}
				disabledReason="Wait until processing finishes"
				onclick={onrescan}
			>
				Rescan
			</Button>
			<Button
				size="sm"
				variant="tonal"
				intent="primary"
				icon="sparkles"
				loading={screening}
				disabled={!!screenBlock || d.status !== 'ready' || screenStatus.busy}
				disabledReason={screenBlock ??
					(d.status !== 'ready'
						? 'This submission is not ready yet'
						: 'Screening is already queued')}
				onclick={onscreen}
			>
				Screen with AI
			</Button>
		</div>
	</div>

	<StaleGradesNotice {reviews} {onregrade} {regradeBlock} {regrading} />

	{#if reviews.loadError}
		<Callout intent="danger" title="Couldn't load the findings">{reviews.loadError}</Callout>
	{:else if reviews.loading && findings === null}
		<Spinner size={16} label="Loading findings" />
	{:else if findings?.length}
		<div class="toolbar">
			<SegmentedControl
				size="sm"
				label="Show findings"
				value={filter}
				onchange={setFilter}
				options={[
					{ value: 'open', label: `Open (${counts.open})` },
					{ value: 'accepted', label: `Accepted (${counts.accepted})` },
					{ value: 'dismissed', label: `Dismissed (${counts.dismissed})` },
					{ value: 'all', label: `All (${counts.all})` }
				]}
			/>
			{#if reviews.reviewing}<Spinner size={12} label="Saving review" />{/if}
			{#if openInfo.length && (filter === 'open' || filter === 'all')}
				<Button
					size="sm"
					variant="minimal"
					icon="ban"
					tooltip={DISMISS_HELP}
					onclick={() => review(openInfo, 'dismissed')}
				>
					Dismiss all info ({openInfo.length})
				</Button>
			{/if}
		</div>

		{#if selectable.length}
			<div class="bulk" role="group" aria-label="Review selected findings">
				<Checkbox
					checked={allChosen}
					indeterminate={chosen.length > 0 && !allChosen}
					oncheckedchange={toggleAll}
					label={chosen.length ? `${chosen.length} selected` : 'Select all'}
				/>
				{#if chosen.length}
					<Button
						size="sm"
						variant="tonal"
						icon="tick"
						disabled={!chosen.some((f) => reviewState(f) !== 'accepted')}
						disabledReason="All selected findings are already accepted"
						tooltip={ACCEPT_HELP}
						onclick={() => review(chosen, 'accepted')}
					>
						Accept
					</Button>
					<Button
						size="sm"
						variant="tonal"
						icon="ban"
						disabled={!chosen.some((f) => reviewState(f) !== 'dismissed')}
						disabledReason="All selected findings are already dismissed"
						tooltip={DISMISS_HELP}
						onclick={() => review(chosen, 'dismissed')}
					>
						Dismiss
					</Button>
					<Button
						size="sm"
						variant="tonal"
						icon="undo"
						disabled={!chosen.some((f) => reviewState(f) !== 'open')}
						disabledReason="All selected findings are already open"
						tooltip={REOPEN_HELP}
						onclick={() => review(chosen, 'open')}
					>
						Reopen
					</Button>
				{/if}
			</div>
		{/if}

		{#if !groups.length}
			<Text size="sm" tone="muted">{EMPTY[filter]}</Text>
		{/if}
		{#each groups as g (g.severity)}
			<section class="group" aria-label={SEVERITY[g.severity].plural}>
				<h4 class="ghead" data-sev={g.severity}>
					{SEVERITY[g.severity].plural} <span class="count">{g.findings.length}</span>
				</h4>
				<ul class="list">
					{#each g.findings as f (f.id)}
						{@const clickable = canOpen(f)}
						{@const rs = reviewState(f)}
						{@const label = findingLabel(f.kind)}
						<li class="finding" data-sev={f.severity} data-review={rs}>
							<div class="fhead">
								{#if f.fingerprint}
									<Checkbox
										checked={selected.has(f.fingerprint)}
										oncheckedchange={(on: boolean) => toggleOne(f, on)}
										aria-label={`Select ${label} (${isolate(where(f))})`}
									/>
								{:else}
									<Tooltip text={NO_FP}>
										<Checkbox disabled aria-label={`${label}: ${NO_FP}`} />
									</Tooltip>
								{/if}
								{#if clickable}
									<button
										type="button"
										class="kind link"
										title="Show this finding in the document viewer"
										onclick={() => open(f)}
									>
										{label}
									</button>
								{:else}
									<span class="kind">{label}</span>
								{/if}
								<Tag size="sm" intent={rs === 'open' ? SEVERITY[f.severity].intent : 'neutral'}>
									{SEVERITY[f.severity].label}
								</Tag>
								{#if f.hidden}
									<Tooltip text="Not visible to a human reader">
										<Tag size="sm" variant="outlined" intent="danger" icon="eye-off" tabindex={0}>
											Hidden
										</Tag>
									</Tooltip>
								{/if}
								{#if clickable}
									<button type="button" class="where link" onclick={() => open(f)}>
										<Icon name="eye" size={12} />
										<bdi>{where(f)}</bdi>
									</button>
								{:else}
									<span class="where"><bdi>{where(f)}</bdi></span>
								{/if}
								<span class="spacer"></span>
								{#if rs !== 'open'}
									<Tag
										size="sm"
										variant="outlined"
										intent={rs === 'accepted' ? 'success' : 'neutral'}
										icon={rs === 'accepted' ? 'tick' : 'ban'}
										actions={f.fingerprint
											? [
													{
														icon: 'undo',
														label: 'Reopen',
														disabled: reviews.reviewing > 0,
														onselect: () => void review([f], 'open')
													}
												]
											: []}
									>
										{REVIEW_LABEL[rs]}
									</Tag>
									{#if rs === 'accepted'}
										<Tooltip text="This text is included in what judges read, as ordinary text">
											<Tag size="sm" intent="primary" icon="send" tabindex={0}>sent to judges</Tag>
										</Tooltip>
									{/if}
								{/if}
								<MenuButton
									label={`Review ${label}`}
									icon="more"
									iconOnly
									size="sm"
									variant="minimal"
									align="end"
									tooltip={f.fingerprint ? 'Review' : NO_FP}
									disabled={!f.fingerprint && !clickable}
									items={menu(f)}
								/>
							</div>
							<FindingDetails {reviews} finding={f} />
						</li>
					{/each}
				</ul>
			</section>
		{/each}
	{/if}
</div>

<FindingAcceptDialog {reviews} {where} />

<style>
	.integ {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
		padding-block: var(--tr-space-1);
		min-width: 0;
	}
	.head {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--tr-space-2);
	}
	.summary {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--tr-space-1) var(--tr-space-2);
		min-width: 0;
	}
	.screen {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		font-size: var(--tr-text-xs);
		color: var(--tr-on-surface-variant);
		overflow-wrap: anywhere;
	}
	.screen[data-intent='success'] {
		color: var(--tr-success-text, var(--tr-success));
	}
	.screen[data-intent='danger'] {
		color: var(--tr-danger-text, var(--tr-danger));
	}
	.acts,
	.toolbar,
	.bulk {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--tr-space-1);
	}
	.bulk {
		gap: var(--tr-space-1) var(--tr-space-2);
		min-height: 28px;
	}
	.group {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-1);
	}
	.ghead {
		margin: 0;
		font-size: var(--tr-text-xs);
		font-weight: 600;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		color: var(--tr-on-surface-variant);
	}
	.ghead[data-sev='high'] {
		color: var(--tr-danger-text, var(--tr-danger));
	}
	.ghead[data-sev='warning'] {
		color: var(--tr-warning-text, var(--tr-warning));
	}
	.count {
		font-variant-numeric: tabular-nums;
		opacity: 0.8;
	}
	.list {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
	}
	.finding {
		display: flex;
		flex-direction: column;
		gap: 2px;
		padding: var(--tr-space-1) 0 var(--tr-space-1) var(--tr-space-2);
		border-left: 3px solid var(--tr-outline-variant);
		border-top: 1px solid var(--tr-outline-variant);
		min-width: 0;
	}
	.finding[data-sev='high'] {
		border-left-color: var(--tr-danger);
	}
	.finding[data-sev='warning'] {
		border-left-color: var(--tr-warning);
	}
	/* Reviewed findings no longer need attention: muted, neutral edge (FindingDetails mutes the body). */
	.finding[data-review='accepted'],
	.finding[data-review='dismissed'] {
		border-left-color: var(--tr-outline-variant);
	}
	.finding[data-review='accepted'] .kind,
	.finding[data-review='dismissed'] .kind {
		opacity: 0.7;
	}
	.fhead {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 2px var(--tr-space-1);
		min-width: 0;
	}
	.spacer {
		flex: 1 1 0;
	}
	.kind {
		font-weight: 600;
		font-size: var(--tr-text-sm);
	}
	.where {
		display: inline-flex;
		align-items: center;
		gap: 3px;
		font-size: var(--tr-text-xs);
		color: var(--tr-on-surface-variant);
		overflow-wrap: anywhere;
		min-width: 0;
	}
	.link {
		all: unset;
		cursor: pointer;
		color: var(--tr-primary);
	}
	.kind.link {
		font-weight: 600;
		font-size: var(--tr-text-sm);
	}
	.where.link {
		display: inline-flex;
		align-items: center;
		gap: 3px;
		font-size: var(--tr-text-xs);
	}
	.link:hover {
		text-decoration: underline;
	}
	.link:focus-visible {
		box-shadow: var(--tr-focus-ring);
		border-radius: 2px;
	}
</style>
