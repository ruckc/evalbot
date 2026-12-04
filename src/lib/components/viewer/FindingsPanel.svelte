<!--
	Integrity findings of the file shown in the document viewer: truss-pdf's ReviewPanel (filters with
	counts, page groups, Previous / Next with "n of m", auto-advance) with EvalBot's review actions mapped
	onto its host-defined actions. FindingReviews stays the source of truth (optimistic update, rollback,
	Undo, stale-grades notice); the panel's own confirmation dialog asks before text goes to the judges
	and takes the notes. Everything from the submitted file is plain text (no {@html}), bidi-isolated.
-->
<script lang="ts">
	import { Button, Callout, Kbd, Spinner, Text } from '@ruckc/truss-ui';
	import {
		ReviewPanel,
		type PdfGoToResult,
		type ReviewAction,
		type ReviewConfirm,
		type ReviewFilter as PanelFilter,
		type ReviewViewer
	} from '@ruckc/truss-pdf';
	import type { FindingReviewStatus } from '#lib/client/api';
	import {
		ACCEPT_HELP,
		DISMISS_HELP,
		NO_FP,
		REOPEN_HELP,
		acceptConfirmText,
		needsAcceptConfirm,
		type FindingReviews
	} from '#lib/client/finding-review.svelte';
	import { SEVERITY, findingLabel, reviewState, type ReviewFilter } from '#lib/client/integrity';
	import type { ReviewedFinding } from '#lib/types';
	import FindingDetails from '../submissions/FindingDetails.svelte';
	import StaleGradesNotice from '../submissions/StaleGradesNotice.svelte';
	import type { FindingItem } from './finding-items';

	let {
		reviews,
		items,
		filter = $bindable('open'),
		current = $bindable(null),
		selected = $bindable(null),
		viewer,
		page,
		textOnly = false,
		otherFiles = [],
		pageLabel,
		where,
		locNote,
		onnavigate,
		onfile,
		onclose,
		onregrade = undefined,
		regradeBlock = undefined,
		regrading = false
	}: {
		reviews: FindingReviews;
		/** This file's findings in page order (the Previous / Next order). */
		items: FindingItem[];
		filter?: ReviewFilter;
		/** The selected finding (its item id). */
		current?: string | null;
		/** The selected annotation (shared with the PDF viewer). */
		selected?: string | null;
		viewer: ReviewViewer | undefined;
		/** The page on screen: Next / Previous with nothing selected start there. */
		page: number;
		/** The file is shown as extracted text (Word): no outlines on the page. */
		textOnly?: boolean;
		/** Other files of the submission with findings under the filter. */
		otherFiles?: { id: string; name: string; count: number }[];
		pageLabel: (page: number) => string;
		/** Where a finding is (file / page), for the confirmation. */
		where: (f: ReviewedFinding) => string;
		/** Where the selected finding is shown on the page (or why it isn't). */
		locNote: (f: ReviewedFinding) => { text: string; tone?: 'muted' | 'warning' } | null;
		onnavigate: (item: FindingItem, result: PdfGoToResult) => void;
		onfile: (fileId: string) => void;
		onclose: () => void;
		onregrade?: () => void;
		regradeBlock?: string;
		regrading?: boolean;
	} = $props();

	let panel = $state<ReturnType<typeof ReviewPanel<FindingItem>>>();

	const FILTERS: PanelFilter<FindingItem>[] = [
		{ id: 'open', label: 'Open', match: (it) => it.status === 'open' },
		{ id: 'accepted', label: 'Accepted', match: (it) => it.status === 'accepted' },
		{ id: 'dismissed', label: 'Dismissed', match: (it) => it.status === 'dismissed' },
		{ id: 'all', label: 'All', match: () => true }
	];
	const EMPTY: Record<ReviewFilter, string> = {
		open: 'No open findings in this file — everything has been reviewed.',
		accepted: 'No accepted findings in this file.',
		dismissed: 'No dismissed findings in this file.',
		all: 'No findings in this file.'
	};

	const reviewable = (it: FindingItem) => !!it.finding.fingerprint;

	/** The confirmation before accepting: the judges warning for risky findings, and the note field. */
	function acceptConfirm(f: ReviewedFinding, note: boolean): ReviewConfirm | null {
		const risky = needsAcceptConfirm(f);
		if (!risky && !note) return null;
		const what = `${findingLabel(f.kind)} · ${SEVERITY[f.severity].label}${f.hidden ? ' · hidden' : ''} · ${where(f)}`;
		return risky
			? {
					title: 'Send this text to the judges?',
					message: `${what}. ${acceptConfirmText(1)}`,
					excerpt: f.excerpt || undefined,
					confirmLabel: 'Accept and send to judges',
					tone: 'warning',
					note: note ? { value: f.review?.note ?? '' } : false
				}
			: {
					title: 'Accept with a note',
					message: `${what}. ${ACCEPT_HELP}.`,
					note: { value: f.review?.note ?? '' }
				};
	}

	const ACTIONS: ReviewAction<FindingItem>[] = [
		{
			id: 'accepted',
			label: 'Accept',
			shortcut: 'a',
			tone: 'primary',
			applies: (it) => reviewable(it) && it.status !== 'accepted',
			confirm: (it) => acceptConfirm(it.finding, false)
		},
		{
			id: 'accepted+note',
			label: 'Accept with note…',
			shortcut: 'shift+a',
			tone: 'neutral',
			applies: (it) => reviewable(it) && it.status === 'open',
			confirm: (it) => acceptConfirm(it.finding, true)
		},
		{
			id: 'dismissed',
			label: 'Dismiss',
			shortcut: 'd',
			tone: 'neutral',
			applies: (it) => reviewable(it) && it.status !== 'dismissed'
		},
		{
			id: 'dismissed+note',
			label: 'Dismiss with note…',
			shortcut: 'shift+d',
			tone: 'neutral',
			applies: (it) => reviewable(it) && it.status === 'open',
			confirm: (it) => ({
				title: 'Dismiss with a note',
				message: `${findingLabel(it.finding.kind)} · ${where(it.finding)}. ${DISMISS_HELP}.`,
				note: { value: it.finding.review?.note ?? '' }
			})
		},
		{
			id: 'open',
			label: 'Reopen',
			shortcut: 'o',
			tone: 'neutral',
			applies: (it) => reviewable(it) && it.status !== 'open'
		},
		{
			id: 'note',
			label: 'Note',
			shortcut: 'e',
			tone: 'neutral',
			applies: (it) => reviewable(it) && it.status !== 'open',
			confirm: (it) => ({
				title: it.finding.review?.note ? 'Edit the note' : 'Add a note',
				message: `${findingLabel(it.finding.kind)} · ${where(it.finding)}`,
				confirmLabel: 'Save note',
				note: { value: it.finding.review?.note ?? '' }
			})
		}
	];

	/** Runs a review action through FindingReviews (the panel has already asked, when it had to). */
	async function onaction(action: string, it: FindingItem, { note }: { note?: string }) {
		const f = it.finding;
		const status: FindingReviewStatus =
			action === 'note' ? reviewState(f) : (action.split('+')[0] as FindingReviewStatus);
		await reviews.review([f], status, note?.trim(), { confirmed: true });
	}

	/** Next / previous finding; with none selected, from the page on screen. */
	export function step(dir: 1 | -1) {
		const list = items.filter(FILTERS.find((x) => x.id === filter)!.match);
		if (!list.length || !panel) return;
		if (current && list.some((it) => it.id === current)) {
			if (dir > 0) panel.next();
			else panel.previous();
			return;
		}
		const pg = (it: FindingItem) => it.page ?? 0;
		const i =
			dir > 0 ? list.findIndex((it) => pg(it) >= page) : list.findLastIndex((it) => pg(it) <= page);
		current = list[i >= 0 ? i : dir > 0 ? list.length - 1 : 0].id;
	}

	/** Runs the action bound to this key on the selected finding (opening its confirmation when it has one). */
	export function actionKey(e: KeyboardEvent): boolean {
		// A detached copy: ReviewPanel.handleKey ignores keys from inside a <dialog>, and this viewer is one.
		const copy = new KeyboardEvent('keydown', { key: e.key, shiftKey: e.shiftKey });
		return panel?.handleKey(copy) ?? false;
	}
</script>

<aside class="panel" aria-label="Integrity findings">
	<header class="head">
		<h3>Findings</h3>
		{#if reviews.reviewing}<Spinner size={12} label="Saving review" />{/if}
		<span class="grow"></span>
		<Button
			size="sm"
			variant="minimal"
			icon="cross"
			aria-label="Hide findings"
			tooltip="Hide the findings panel"
			onclick={onclose}
		/>
	</header>
	{#if textOnly}
		<Text size="xs" tone="muted" class="note">
			Word files are shown as extracted text, so findings can't be outlined on the page. Each
			finding's excerpt is shown here and highlighted in the text when it can be found.
		</Text>
	{/if}
	{#if reviews.staleNotice}
		<div class="notice">
			<StaleGradesNotice {reviews} {onregrade} {regradeBlock} {regrading} />
		</div>
	{/if}

	{#if reviews.loadError}
		<div class="notice">
			<Callout intent="danger" title="Couldn't load the findings">{reviews.loadError}</Callout>
		</div>
	{:else if reviews.findings === null}
		<div class="notice"><Spinner size={16} label="Loading findings" /></div>
	{:else}
		<ReviewPanel
			bind:this={panel}
			class="ev-review"
			{items}
			filters={FILTERS}
			bind:filter={() => filter, (v) => (filter = v ?? 'open')}
			bind:current
			bind:selected
			{viewer}
			actions={ACTIONS}
			{onaction}
			{onnavigate}
			keys={false}
			statuses={{
				open: { label: 'Open', tone: 'neutral' },
				accepted: { label: 'Accepted', tone: 'success' },
				dismissed: { label: 'Dismissed', tone: 'neutral' }
			}}
			labels={{
				panel: 'Review findings',
				filters: 'Show findings',
				list: 'Findings',
				page: pageLabel,
				navigation: 'Step through findings',
				previous: 'Previous finding',
				next: 'Next finding',
				count: (n: number) => `${n} finding${n === 1 ? '' : 's'}`,
				actions: 'Review the finding',
				empty: EMPTY.all,
				emptyFilter: EMPTY[filter]
			}}
		>
			{#snippet detail(it: FindingItem)}
				{@const f = it.finding}
				{@const loc = locNote(f)}
				<div class="selbody">
					{#if loc}
						<Text as="p" size="xs" tone={loc.tone ?? 'muted'} class="loc">{loc.text}</Text>
					{/if}
					{#if !f.fingerprint}
						<Text as="p" size="xs" tone="muted">{NO_FP}</Text>
					{/if}
					<FindingDetails {reviews} finding={f} excerptLines={12} />
				</div>
			{/snippet}
		</ReviewPanel>
	{/if}

	{#if otherFiles.length}
		<section class="files">
			<h4>Other files</h4>
			<ul>
				{#each otherFiles as o (o.id)}
					<li>
						<Button size="sm" variant="minimal" icon="file" onclick={() => onfile(o.id)}>
							<bdi>{o.name}</bdi>
							<span class="n">({o.count})</span>
						</Button>
					</li>
				{/each}
			</ul>
		</section>
	{/if}

	<footer class="keys" aria-label="Keyboard shortcuts">
		<span>
			<Kbd keys="j" />/<Kbd keys="k" />, <Kbd keys="n" />/<Kbd keys="p" /> or <Kbd keys="]" />/<Kbd
				keys="["
			/> next / previous
		</span>
		<span title={ACCEPT_HELP}><Kbd keys="a" /> accept</span>
		<span title={DISMISS_HELP}><Kbd keys="d" /> dismiss</span>
		<span title={REOPEN_HELP}><Kbd keys="o" /> reopen</span>
		<span><Kbd keys="e" /> note</span>
		<span><Kbd keys="shift+a" />/<Kbd keys="shift+d" /> with a note</span>
	</footer>
</aside>

<style>
	.panel {
		display: flex;
		flex-direction: column;
		min-height: 0;
		min-width: 0;
		background: var(--tr-surface);
		border-left: 1px solid var(--tr-outline-variant);
	}
	.head {
		display: flex;
		align-items: center;
		gap: var(--tr-space-1);
		padding: var(--tr-space-1) var(--tr-space-3);
		border-bottom: 1px solid var(--tr-outline-variant);
	}
	.head h3 {
		margin: 0;
		font-size: var(--tr-text-sm);
		font-weight: 600;
	}
	.grow {
		flex: 1;
	}
	.panel :global(.note) {
		padding: var(--tr-space-1) var(--tr-space-3) 0;
	}
	.notice {
		padding: var(--tr-space-2) var(--tr-space-3) 0;
	}
	.panel :global(.ev-review) {
		flex: 1;
		min-height: 0;
		height: auto;
	}
	/* The selected finding's details get the room the list doesn't need. */
	.panel :global(.ev-review .current) {
		max-height: 60%;
	}
	.selbody {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-1);
		min-width: 0;
	}
	.selbody :global(.loc) {
		margin: 0;
	}
	.files {
		padding: var(--tr-space-1) var(--tr-space-3);
		border-top: 1px solid var(--tr-outline-variant);
	}
	.files h4 {
		margin: 0;
		font-size: var(--tr-text-xs);
		font-weight: 600;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		color: var(--tr-on-surface-variant);
	}
	.files ul {
		list-style: none;
		margin: 0;
		padding: 0;
	}
	.n {
		color: var(--tr-on-surface-variant);
		margin-left: 0.25em;
	}
	.keys {
		display: flex;
		flex-wrap: wrap;
		gap: 2px var(--tr-space-3);
		padding: var(--tr-space-1) var(--tr-space-3);
		border-top: 1px solid var(--tr-outline-variant);
		font-size: var(--tr-text-xs);
		color: var(--tr-on-surface-variant);
	}
</style>
