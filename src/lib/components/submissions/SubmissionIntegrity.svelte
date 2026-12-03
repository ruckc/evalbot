<script lang="ts">
	// Integrity tab of an expanded submission: findings grouped by severity (then file and page), with
	// rescan and AI-screening actions, and review (accept / dismiss / reopen, one by one or in bulk).
	// Excerpts and active-content code are shown verbatim as monospace text (the server already made
	// invisible/control characters visible); nothing here is rendered as HTML or Markdown.
	import {
		Button,
		Callout,
		Checkbox,
		Dialog,
		Icon,
		Input,
		MenuButton,
		RelativeTime,
		SegmentedControl,
		Spinner,
		Tag,
		Text,
		Tooltip,
		toasts,
		type MenuEntry
	} from '@ruckc/truss-ui';
	import { SvelteSet } from 'svelte/reactivity';
	import { api, errorMessage, type FindingReviewStatus } from '#lib/client/api';
	import { isolate } from '#lib/client/bidi';
	import { filesOf, plural } from '#lib/client/documents';
	import {
		REVIEW_LABEL,
		SEVERITY,
		applyReview,
		filterFindings,
		findingLabel,
		groupFindings,
		integrityTooltip,
		reviewCounts,
		reviewState,
		reviewedCount,
		worstSeverity,
		type ReviewFilter,
		type ReviewState,
		type ReviewedSummary
	} from '#lib/client/integrity';
	import { viewer } from '#lib/client/viewer.svelte';
	import type { EvalDocument, IntegritySummary, ReviewedFinding } from '#lib/types';
	import ActiveContentPanel from './ActiveContentPanel.svelte';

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

	let findings = $state<ReviewedFinding[] | null>(null);
	let loadError = $state<string | null>(null);
	let loading = $state(false);
	/** Bumped by every review request: a findings load that started earlier must not overwrite it. */
	let mutation = 0;
	let reviewing = $state(0);

	const summary: ReviewedSummary | null = $derived(d.integrity);
	const reviewed = $derived(summary?.reviewed);

	// Reload whenever the scan, screening result or reviews change (server events update `d`).
	const version = $derived(
		`${d.id}|${d.integrity?.scannedAt ?? ''}|${d.integrity?.findings ?? ''}|${reviewed?.accepted ?? ''}|${reviewed?.dismissed ?? ''}|${d.screening?.status}|${d.screening?.at ?? ''}|${d.contentHash}`
	);
	$effect(() => {
		void version;
		const id = d.id;
		if (!d.integrity) {
			findings = [];
			return;
		}
		let cancelled = false;
		const started = mutation;
		loading = true;
		api
			.documentFindings(id)
			.then((f) => {
				if (cancelled || started !== mutation) return;
				findings = f;
				loadError = null;
			})
			.catch((e: unknown) => {
				if (!cancelled) loadError = errorMessage(e);
			})
			.finally(() => {
				if (!cancelled) loading = false;
			});
		return () => {
			cancelled = true;
		};
	});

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

	// ---------- reviews ----------

	const fps = (list: ReviewedFinding[]) =>
		list.flatMap((f) => (f.fingerprint ? [f.fingerprint] : []));

	const ACCEPT_HELP = 'Judges will read this text as ordinary text; grades need re-running';
	const DISMISS_HELP = "Hides the alert only; judges still won't see hidden text";
	const REOPEN_HELP = 'Back to the hidden-text policy and the open list';

	const VERB: Record<FindingReviewStatus, string> = {
		accepted: 'Accepted',
		dismissed: 'Dismissed',
		open: 'Reopened'
	};

	/**
	 * Sends one review request: applies it optimistically, then takes the server's findings and summary.
	 * Rolls back on failure. Resolves to null on failure, else whether the judge-facing text changed.
	 */
	async function send(
		fingerprints: string[],
		status: FindingReviewStatus,
		note?: string
	): Promise<{ judgeTextChanged: boolean } | null> {
		if (!fingerprints.length || !findings) return null;
		const before = findings;
		const id = d.id;
		mutation++;
		reviewing++;
		findings = applyReview(findings, fingerprints, status, note ?? '');
		try {
			const r = await api.reviewFindings(id, {
				fingerprints,
				status,
				...(note !== undefined ? { note } : {})
			});
			if (id === d.id && r.findings) findings = r.findings;
			if (r.summary) onreviewed?.(r.summary);
			if (r.judgeTextChanged && id === d.id) staleNotice = true;
			return { judgeTextChanged: r.judgeTextChanged };
		} catch (e) {
			if (id === d.id) findings = before;
			toasts.danger(`Couldn't update the review: ${errorMessage(e)}`);
			return null;
		} finally {
			reviewing--;
		}
	}

	/** Accepting these needs a confirmation: their text reaches the judges and grades go stale. */
	const needsConfirm = (f: ReviewedFinding) =>
		reviewState(f) !== 'accepted' && (f.hidden || f.severity === 'high');

	/** Pending "send to judges?" confirmation (one at a time). */
	let acceptAsk = $state<{ list: ReviewedFinding[]; resolve: (ok: boolean) => void } | null>(null);

	function askAccept(list: ReviewedFinding[]): Promise<boolean> {
		acceptAsk?.resolve(false);
		return new Promise((resolve) => (acceptAsk = { list, resolve }));
	}

	function answerAccept(ok: boolean) {
		const a = acceptAsk;
		acceptAsk = null;
		a?.resolve(ok);
	}

	/** Reviews findings and offers Undo, which restores each one's previous state and note. */
	async function review(list: ReviewedFinding[], status: FindingReviewStatus, note?: string) {
		const targets = list.filter((f) => !!f.fingerprint);
		if (!targets.length) return;
		if (status === 'accepted') {
			const risky = targets.filter(needsConfirm);
			if (risky.length && !(await askAccept(risky))) return;
		}
		const prior = targets.map((f) => ({ fp: f.fingerprint!, review: f.review }));
		const r = await send(fps(targets), status, note);
		if (!r) return;
		for (const f of targets) selected.delete(f.fingerprint!);
		const what =
			targets.length === 1 ? findingLabel(targets[0].kind) : plural(targets.length, 'finding');
		toasts.push(
			r.judgeTextChanged
				? `${VERB[status]}: ${what} · Judge text updated: grades for this submission are now stale`
				: `${VERB[status]}: ${what}`,
			{
				intent: r.judgeTextChanged ? 'warning' : 'success',
				timeout: 8000,
				action: { label: 'Undo', run: () => restore(prior) }
			}
		);
	}

	/** Shown after a review changed the judge-facing text, until closed. */
	let staleNotice = $state(false);
	$effect(() => {
		void d.id;
		staleNotice = false;
	});

	async function restore(prior: { fp: string; review: ReviewedFinding['review'] }[]) {
		// One request per distinct previous (status, note).
		const batches: { status: FindingReviewStatus; note?: string; fps: string[] }[] = [];
		for (const p of prior) {
			const status: FindingReviewStatus = p.review?.status ?? 'open';
			const note = p.review ? p.review.note : undefined;
			const g = batches.find((b) => b.status === status && b.note === note);
			if (g) g.fps.push(p.fp);
			else batches.push({ status, note, fps: [p.fp] });
		}
		for (const g of batches) await send(g.fps, g.status, g.note);
	}

	// Inline note editor (one at a time).
	let noteFor = $state<{ fp: string; status: Exclude<ReviewState, 'open'> } | null>(null);
	let noteText = $state('');

	function startNote(f: ReviewedFinding, status: Exclude<ReviewState, 'open'>) {
		if (!f.fingerprint) return;
		noteFor = { fp: f.fingerprint, status };
		noteText = f.review?.note ?? '';
	}

	async function saveNote(f: ReviewedFinding) {
		if (!noteFor) return;
		const { status } = noteFor;
		const note = noteText.trim();
		noteFor = null;
		await review([f], status, note);
	}

	function menu(f: ReviewedFinding): MenuEntry[] {
		const s = reviewState(f);
		const items: MenuEntry[] = [];
		if (s !== 'accepted') {
			items.push(
				{
					label: 'Accept',
					icon: 'tick',
					description: ACCEPT_HELP,
					onselect: () => void review([f], 'accepted')
				},
				{
					label: 'Accept with note…',
					icon: 'edit',
					tooltip: ACCEPT_HELP,
					onselect: () => startNote(f, 'accepted')
				}
			);
		}
		if (s !== 'dismissed') {
			items.push(
				{
					label: 'Dismiss',
					icon: 'ban',
					description: DISMISS_HELP,
					onselect: () => void review([f], 'dismissed')
				},
				{
					label: 'Dismiss with note…',
					icon: 'edit',
					tooltip: DISMISS_HELP,
					onselect: () => startNote(f, 'dismissed')
				}
			);
		}
		if (s !== 'open') {
			items.push(
				{ divider: true },
				{
					label: f.review?.note ? 'Edit note…' : 'Add note…',
					icon: 'edit',
					onselect: () => startNote(f, s)
				},
				{
					label: 'Reopen',
					icon: 'undo',
					description: REOPEN_HELP,
					onselect: () => void review([f], 'open')
				}
			);
		}
		return items;
	}

	// ---------- locations ----------

	function where(f: ReviewedFinding): string {
		const file = fileById.get(f.fileId);
		const name = file?.filename ?? 'Unknown file';
		if (f.page === null) return files.length > 1 ? name : 'Document-level';
		const p = `${file?.pageBasis === 'estimated' ? 'p. ~' : 'p. '}${f.page}`;
		return files.length > 1 ? `${name} · ${p}` : p;
	}

	function canOpen(f: ReviewedFinding): boolean {
		const file = fileById.get(f.fileId);
		return !!file && file.status === 'ready' && f.page !== null;
	}

	function open(f: ReviewedFinding) {
		if (!canOpen(f)) return;
		viewer.show({
			doc: d,
			fileId: f.fileId,
			page: f.page,
			bbox: f.bbox,
			// Without a location, highlight the text itself when the excerpt is plain (no escapes).
			quote: !f.bbox && f.excerpt && !f.excerpt.includes('⟨') ? f.excerpt.slice(0, 300) : null,
			bboxLabel: findingLabel(f.kind)
		});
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
	const NO_FP = "Can't be reviewed: rescan the submission to enable reviews";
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

	{#if staleNotice}
		<Callout intent="warning" title="Judge text updated: grades for this submission are now stale">
			<div class="stale">
				<span>
					Accepted findings are now part of the text judges read (reopening one takes it out again).
				</span>
				{#if onregrade}
					<Button
						size="sm"
						variant="tonal"
						intent="primary"
						icon="play"
						loading={regrading}
						disabled={!!regradeBlock}
						disabledReason={regradeBlock}
						onclick={onregrade}
					>
						Grade stale cells
					</Button>
				{/if}
				<Button size="sm" variant="minimal" onclick={() => (staleNotice = false)}>Close</Button>
			</div>
		</Callout>
	{/if}

	{#if loadError}
		<Callout intent="danger" title="Couldn't load the findings">{loadError}</Callout>
	{:else if loading && findings === null}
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
			{#if reviewing}<Spinner size={12} label="Saving review" />{/if}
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
										title="Show this place in the document viewer"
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
														disabled: reviewing > 0,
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
									disabled={!f.fingerprint}
									items={menu(f)}
								/>
							</div>
							{#if f.review}
								<div class="rev">
									<span>
										{REVIEW_LABEL[rs]}
										<RelativeTime value={f.review.reviewedAt} />
									</span>
									{#if f.review.note}
										<span class="rnote">— <bdi>{f.review.note}</bdi></span>
									{/if}
								</div>
							{/if}
							{#if noteFor && noteFor.fp === f.fingerprint}
								<form
									class="noteform"
									onsubmit={(e) => {
										e.preventDefault();
										void saveNote(f);
									}}
								>
									<Input
										size="sm"
										bind:value={noteText}
										placeholder="Note (optional)"
										aria-label={`Note for ${noteFor.status === 'accepted' ? 'accepting' : 'dismissing'} ${label}`}
										maxlength={500}
										onkeydown={(e: KeyboardEvent) => {
											if (e.key === 'Escape') noteFor = null;
										}}
									/>
									<Button size="sm" variant="tonal" intent="primary" type="submit">
										{f.review?.status === noteFor.status
											? 'Save note'
											: noteFor.status === 'accepted'
												? 'Accept'
												: 'Dismiss'}
									</Button>
									<Button size="sm" variant="minimal" onclick={() => (noteFor = null)}>
										Cancel
									</Button>
									<Text as="span" size="xs" tone="muted" class="notehelp">
										{noteFor.status === 'accepted' ? ACCEPT_HELP : DISMISS_HELP}
									</Text>
								</form>
							{/if}
							{#if f.detail}<Text as="p" size="xs" class="detail">{f.detail}</Text>{/if}
							{#if f.excerpt}
								<pre class="excerpt" dir="ltr">{f.excerpt}</pre>
							{/if}
							{#if f.activeContent}
								<ActiveContentPanel detail={f.activeContent} />
							{/if}
						</li>
					{/each}
				</ul>
			</section>
		{/each}
	{/if}
</div>

<Dialog
	open={!!acceptAsk}
	title="Send this text to the judges?"
	size="md"
	onclose={() => answerAccept(false)}
>
	{#if acceptAsk}
		{@const n = acceptAsk.list.length}
		<div class="askbody">
			<Text size="sm">
				Accepting {n === 1 ? 'this finding' : `these ${n} findings`} sends {n === 1
					? 'its'
					: 'their'} text to the judges as ordinary text: no exclusion and no hidden-text markers. The
				submission's text changes, so its grades become stale and need re-running.
			</Text>
			<ul class="asklist">
				{#each acceptAsk.list.slice(0, 5) as f (f.id)}
					<li>
						<div class="askhead">
							<span class="kind">{findingLabel(f.kind)}</span>
							<Tag size="sm" intent={SEVERITY[f.severity].intent}>{SEVERITY[f.severity].label}</Tag>
							{#if f.hidden}
								<Tag size="sm" variant="outlined" intent="danger" icon="eye-off">Hidden</Tag>
							{/if}
							<span class="where"><bdi>{where(f)}</bdi></span>
						</div>
						{#if f.excerpt}<pre class="excerpt" dir="ltr">{f.excerpt}</pre>{/if}
					</li>
				{/each}
			</ul>
			{#if n > 5}
				<Text size="xs" tone="muted">…and {n - 5} more.</Text>
			{/if}
		</div>
	{/if}
	{#snippet footer()}
		<Button variant="minimal" onclick={() => answerAccept(false)}>Cancel</Button>
		<Button variant="filled" intent="warning" icon="send" onclick={() => answerAccept(true)}>
			Accept and send to judges
		</Button>
	{/snippet}
</Dialog>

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
	/* Reviewed findings no longer need attention: muted, neutral edge. */
	.finding[data-review='accepted'],
	.finding[data-review='dismissed'] {
		border-left-color: var(--tr-outline-variant);
	}
	.finding[data-review='accepted'] > :not(.fhead, .noteform),
	.finding[data-review='dismissed'] > :not(.fhead, .noteform),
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
	.rev {
		display: flex;
		flex-wrap: wrap;
		gap: 0 4px;
		font-size: var(--tr-text-xs);
		color: var(--tr-on-surface-variant);
		min-width: 0;
	}
	.rnote {
		font-style: italic;
		overflow-wrap: anywhere;
		min-width: 0;
	}
	.noteform {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--tr-space-1);
		max-width: 36rem;
	}
	.noteform :global(.tr-field) {
		flex: 1 1 14rem;
		min-width: 0;
	}
	.stale {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--tr-space-1) var(--tr-space-2);
	}
	.noteform :global(.notehelp) {
		flex-basis: 100%;
	}
	.askbody {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
		min-width: 0;
	}
	.asklist {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
		min-width: 0;
	}
	.askhead {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 2px var(--tr-space-1);
	}
	.integ :global(.detail) {
		margin: 0;
		overflow-wrap: anywhere;
	}
	.excerpt {
		margin: 2px 0 0;
		padding: var(--tr-space-1) var(--tr-space-2);
		max-height: 8rem;
		overflow: auto;
		background: var(--tr-surface-container);
		border-radius: var(--tr-radius-sm);
		font-family: var(--tr-font-mono, ui-monospace, monospace);
		font-size: var(--tr-text-xs);
		white-space: pre-wrap;
		overflow-wrap: anywhere;
		unicode-bidi: isolate;
	}
</style>
