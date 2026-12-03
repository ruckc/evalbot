<!--
	Integrity findings of the file shown in the document viewer, in page order, with Previous / Next and
	review actions on the selected finding. The selected finding expands to show its excerpt (hidden
	text is otherwise invisible on the page), explanation and active-content details. Everything from
	the submitted file is plain text (no {@html}) and bidi-isolated.
-->
<script lang="ts">
	import {
		Button,
		Callout,
		Kbd,
		MenuButton,
		SegmentedControl,
		Spinner,
		Tag,
		Text
	} from '@ruckc/truss-ui';
	import { tick } from 'svelte';
	import type { FindingReviewStatus } from '#lib/client/api';
	import {
		ACCEPT_HELP,
		DISMISS_HELP,
		NO_FP,
		REOPEN_HELP,
		type FindingReviews,
		type ReviewHooks
	} from '#lib/client/finding-review.svelte';
	import {
		REVIEW_LABEL,
		SEVERITY,
		findingKey,
		findingLabel,
		pageGroups,
		reviewState,
		type ReviewFilter
	} from '#lib/client/integrity';
	import type { ReviewedFinding } from '#lib/types';
	import FindingDetails from '../submissions/FindingDetails.svelte';
	import StaleGradesNotice from '../submissions/StaleGradesNotice.svelte';

	let {
		reviews,
		list,
		counts,
		filter,
		selectedKey,
		textOnly = false,
		otherFiles = [],
		pageLabel,
		locNote,
		noteHooks = () => ({}),
		onfilter,
		onselect,
		onstep,
		onreview,
		onnote,
		onfile,
		onclose,
		onregrade = undefined,
		regradeBlock = undefined,
		regrading = false
	}: {
		reviews: FindingReviews;
		/** This file's findings under the filter, in page order (the Previous / Next order). */
		list: ReviewedFinding[];
		/** This file's counts per filter. */
		counts: Record<ReviewFilter, number>;
		filter: ReviewFilter;
		selectedKey: string | null;
		/** The file is shown as extracted text (Word): no outlines on the page. */
		textOnly?: boolean;
		/** Other files of the submission with findings under the filter. */
		otherFiles?: { id: string; name: string; count: number }[];
		pageLabel: (page: number) => string;
		/** Where the selected finding is shown on the page (or why it isn't). */
		locNote: (f: ReviewedFinding) => { text: string; tone?: 'muted' | 'warning' } | null;
		/** Passed to the review made by saving a note. */
		noteHooks?: (f: ReviewedFinding) => ReviewHooks;
		onfilter: (f: ReviewFilter) => void;
		onselect: (f: ReviewedFinding) => void;
		onstep: (dir: 1 | -1) => void;
		onreview: (f: ReviewedFinding, status: FindingReviewStatus) => void;
		onnote: (f: ReviewedFinding, status: 'accepted' | 'dismissed') => void;
		onfile: (fileId: string) => void;
		onclose: () => void;
		onregrade?: () => void;
		regradeBlock?: string;
		regrading?: boolean;
	} = $props();

	const index = $derived(selectedKey ? list.findIndex((f) => findingKey(f) === selectedKey) : -1);
	const groups = $derived(pageGroups(list));
	const position = $derived(
		list.length ? `${index >= 0 ? index + 1 : '–'} of ${list.length}` : '0 of 0'
	);

	const EMPTY: Record<ReviewFilter, string> = {
		open: 'No open findings in this file — everything has been reviewed.',
		accepted: 'No accepted findings in this file.',
		dismissed: 'No dismissed findings in this file.',
		all: 'No findings in this file.'
	};

	/** First line of an excerpt, for the collapsed rows. */
	const snippet = (s: string) => s.split('\n', 1)[0].slice(0, 160);

	// Keep the selected finding in view in the list.
	let listEl = $state<HTMLElement>();
	$effect(() => {
		const key = selectedKey;
		const el = listEl;
		if (!key || !el) return;
		void tick().then(() => {
			const item = el.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`);
			item?.scrollIntoView({ block: 'nearest' });
		});
	});
</script>

<aside class="panel" aria-label="Integrity findings">
	<header class="head">
		<div class="title">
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
		</div>
		<div class="nav" role="group" aria-label="Step through findings">
			<Button
				size="sm"
				variant="outlined"
				icon="chevron-up"
				shortcut="k"
				disabled={!list.length}
				onclick={() => onstep(-1)}
			>
				Previous
			</Button>
			<span class="pos" aria-live="polite" aria-atomic="true">{position}</span>
			<Button
				size="sm"
				variant="outlined"
				rightIcon="chevron-down"
				shortcut="j"
				disabled={!list.length}
				onclick={() => onstep(1)}
			>
				Next
			</Button>
		</div>
		<SegmentedControl
			size="sm"
			label="Show findings"
			value={filter}
			onchange={(v: string) =>
				onfilter(v === 'accepted' || v === 'dismissed' || v === 'all' ? v : 'open')}
			options={[
				{ value: 'open', label: `Open (${counts.open})` },
				{ value: 'accepted', label: `Accepted (${counts.accepted})` },
				{ value: 'dismissed', label: `Dismissed (${counts.dismissed})` },
				{ value: 'all', label: `All (${counts.all})` }
			]}
		/>
		{#if textOnly}
			<Text size="xs" tone="muted">
				Word files are shown as extracted text, so findings can't be outlined on the page. Each
				finding's excerpt is shown here and highlighted in the text when it can be found.
			</Text>
		{/if}
	</header>

	{#if reviews.staleNotice}
		<div class="notice">
			<StaleGradesNotice {reviews} {onregrade} {regradeBlock} {regrading} />
		</div>
	{/if}

	<div class="flist" bind:this={listEl}>
		{#if reviews.loadError}
			<Callout intent="danger" title="Couldn't load the findings">{reviews.loadError}</Callout>
		{:else if reviews.findings === null}
			<Spinner size={16} label="Loading findings" />
		{:else if !list.length}
			<Text size="sm" tone="muted">{EMPTY[filter]}</Text>
		{/if}
		{#each groups as g (g.page ?? 'doc')}
			<section class="group">
				<h4 class="ghead">{g.page === null ? 'Document' : pageLabel(g.page)}</h4>
				<ul class="list">
					{#each g.findings as f (f.id)}
						{@const key = findingKey(f)}
						{@const sel = key === selectedKey}
						{@const rs = reviewState(f)}
						{@const label = findingLabel(f.kind)}
						<li class="item" data-key={key} data-sev={f.severity} data-review={rs} class:sel>
							<button
								type="button"
								class="row"
								aria-current={sel ? 'true' : undefined}
								onclick={() => onselect(f)}
							>
								<span class="dot" aria-hidden="true"></span>
								<span class="kind">{label}</span>
								<span class="tags">
									<Tag size="sm" intent={rs === 'open' ? SEVERITY[f.severity].intent : 'neutral'}>
										{SEVERITY[f.severity].label}
									</Tag>
									{#if f.hidden}
										<Tag size="sm" variant="outlined" intent="danger" icon="eye-off">Hidden</Tag>
									{/if}
									{#if rs !== 'open'}
										<Tag
											size="sm"
											variant="outlined"
											intent={rs === 'accepted' ? 'success' : 'neutral'}
											icon={rs === 'accepted' ? 'tick' : 'ban'}
										>
											{REVIEW_LABEL[rs]}
										</Tag>
									{/if}
								</span>
								{#if !sel && f.excerpt}
									<span class="snip" dir="ltr"><bdi>{snippet(f.excerpt)}</bdi></span>
								{/if}
							</button>
							{#if sel}
								{@const loc = locNote(f)}
								<div class="selbody">
									{#if loc}
										<Text as="p" size="xs" tone={loc.tone ?? 'muted'} class="loc">{loc.text}</Text>
									{/if}
									{#if f.fingerprint}
										<div class="acts" role="group" aria-label={`Review ${label}`}>
											{#if rs !== 'accepted'}
												<Button
													size="sm"
													variant="tonal"
													intent="primary"
													icon="tick"
													shortcut="a"
													tooltip={ACCEPT_HELP}
													disabled={reviews.reviewing > 0}
													onclick={() => onreview(f, 'accepted')}
												>
													Accept
												</Button>
											{/if}
											{#if rs !== 'dismissed'}
												<Button
													size="sm"
													variant="tonal"
													icon="ban"
													shortcut="d"
													tooltip={DISMISS_HELP}
													disabled={reviews.reviewing > 0}
													onclick={() => onreview(f, 'dismissed')}
												>
													Dismiss
												</Button>
											{/if}
											{#if rs !== 'open'}
												<Button
													size="sm"
													variant="tonal"
													icon="undo"
													shortcut="o"
													tooltip={REOPEN_HELP}
													disabled={reviews.reviewing > 0}
													onclick={() => onreview(f, 'open')}
												>
													Reopen
												</Button>
												<Button
													size="sm"
													variant="minimal"
													icon="edit"
													shortcut="e"
													tooltip={f.review?.note ? 'Edit the note' : 'Add a note'}
													onclick={() => onnote(f, rs)}
												>
													Note
												</Button>
											{:else}
												<MenuButton
													label="With a note"
													icon="edit"
													size="sm"
													variant="minimal"
													align="end"
													items={[
														{
															label: 'Accept with note…',
															icon: 'tick',
															shortcut: 'shift+a',
															description: ACCEPT_HELP,
															onselect: () => onnote(f, 'accepted')
														},
														{
															label: 'Dismiss with note…',
															icon: 'ban',
															shortcut: 'shift+d',
															description: DISMISS_HELP,
															onselect: () => onnote(f, 'dismissed')
														}
													]}
												/>
											{/if}
										</div>
									{:else}
										<Text as="p" size="xs" tone="muted">{NO_FP}</Text>
									{/if}
									<FindingDetails {reviews} finding={f} excerptLines={12} hooks={noteHooks(f)} />
								</div>
							{/if}
						</li>
					{/each}
				</ul>
			</section>
		{/each}
		{#if otherFiles.length}
			<section class="group">
				<h4 class="ghead">Other files</h4>
				<ul class="files">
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
	</div>

	<footer class="keys" aria-label="Keyboard shortcuts">
		<span>
			<Kbd keys="j" />/<Kbd keys="k" /> or <Kbd keys="]" />/<Kbd keys="[" /> next / previous
		</span>
		<span><Kbd keys="a" /> accept</span>
		<span><Kbd keys="d" /> dismiss</span>
		<span><Kbd keys="o" /> reopen</span>
		<span><Kbd keys="e" /> note</span>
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
		flex-direction: column;
		gap: var(--tr-space-1);
		padding: var(--tr-space-2) var(--tr-space-3);
		border-bottom: 1px solid var(--tr-outline-variant);
	}
	.title {
		display: flex;
		align-items: center;
		gap: var(--tr-space-1);
	}
	.title h3 {
		margin: 0;
		font-size: var(--tr-text-sm);
		font-weight: 600;
	}
	.grow {
		flex: 1;
	}
	.nav {
		display: flex;
		align-items: center;
		gap: var(--tr-space-2);
	}
	.pos {
		flex: 1;
		text-align: center;
		font-size: var(--tr-text-sm);
		font-variant-numeric: tabular-nums;
		white-space: nowrap;
	}
	.notice {
		padding: var(--tr-space-2) var(--tr-space-3) 0;
	}
	.flist {
		flex: 1;
		min-height: 0;
		overflow-y: auto;
		padding: var(--tr-space-2) var(--tr-space-3);
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
	}
	.group {
		display: flex;
		flex-direction: column;
		gap: 2px;
	}
	.ghead {
		margin: 0;
		font-size: var(--tr-text-xs);
		font-weight: 600;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		color: var(--tr-on-surface-variant);
	}
	.list,
	.files {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 2px;
	}
	.item {
		--sev: var(--tr-outline);
		border-left: 3px solid var(--sev);
		border-radius: var(--tr-radius-sm);
		background: var(--tr-surface-container-low);
		min-width: 0;
	}
	.item[data-sev='high'] {
		--sev: var(--tr-danger);
	}
	.item[data-sev='warning'] {
		--sev: var(--tr-warning);
	}
	.item[data-sev='info'] {
		--sev: var(--tr-info, var(--tr-primary));
	}
	.item[data-review='accepted'],
	.item[data-review='dismissed'] {
		--sev: var(--tr-outline-variant);
	}
	.item.sel {
		background: var(--tr-surface-container);
		box-shadow: inset 0 0 0 2px var(--tr-primary);
	}
	.row {
		all: unset;
		box-sizing: border-box;
		width: 100%;
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 2px var(--tr-space-1);
		padding: var(--tr-space-1) var(--tr-space-2);
		cursor: pointer;
		min-width: 0;
	}
	.row:hover .kind {
		text-decoration: underline;
	}
	.row:focus-visible {
		box-shadow: var(--tr-focus-ring);
		border-radius: var(--tr-radius-sm);
	}
	.dot {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		background: var(--sev);
		flex: none;
	}
	.kind {
		font-weight: 600;
		font-size: var(--tr-text-sm);
	}
	.item[data-review='accepted'] .kind,
	.item[data-review='dismissed'] .kind {
		opacity: 0.7;
	}
	.tags {
		display: inline-flex;
		flex-wrap: wrap;
		gap: 2px;
	}
	.snip {
		flex-basis: 100%;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-family: var(--tr-font-mono, ui-monospace, monospace);
		font-size: var(--tr-text-xs);
		color: var(--tr-on-surface-variant);
		unicode-bidi: isolate;
	}
	.selbody {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-1);
		padding: 0 var(--tr-space-2) var(--tr-space-2);
		min-width: 0;
	}
	.selbody :global(.loc) {
		margin: 0;
	}
	.acts {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--tr-space-1);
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
