<script lang="ts">
	// Activity → Pending: queued and running grading/compile work, live, with cancel controls.
	import {
		Button,
		Callout,
		Checkbox,
		MenuButton,
		Panel,
		Spinner,
		Table,
		Tag,
		Text,
		Tooltip,
		dialogs,
		toasts,
		type MenuEntry
	} from '@ruckc/truss-ui';
	import { onDestroy, onMount } from 'svelte';
	import { SvelteSet } from 'svelte/reactivity';
	import { resolve } from '$app/paths';
	import { api, errorMessage, type QueueCancelSelector } from '#lib/client/api';
	import { queue } from '#lib/client/queue.svelte';
	import { isolate } from '#lib/client/bidi';
	import type { QueueItem } from '#lib/types';

	let {
		rubricId = '',
		rubricName,
		onopenrequest
	}: {
		/** The page's rubric filter ('' = all rubrics): only that rubric's items are shown. */
		rubricId?: string;
		rubricName?: (id: string) => string | undefined;
		onopenrequest: (requestId: string) => void;
	} = $props();

	let release: (() => void) | null = null;
	onMount(() => {
		release = queue.acquire();
	});
	onDestroy(() => release?.());

	const items = $derived(
		(rubricId ? queue.items.filter((i) => i.rubricId === rubricId) : queue.items).toSorted(
			(a, b) =>
				a.status === b.status
					? (a.position ?? 0) - (b.position ?? 0) || a.enqueuedAt.localeCompare(b.enqueuedAt)
					: a.status === 'running'
						? -1
						: 1
		)
	);
	const running = $derived(items.filter((i) => i.status === 'running').length);
	const queued = $derived(items.length - running);
	const filterName = $derived(
		rubricId
			? (rubricName?.(rubricId) ?? queue.items.find((i) => i.rubricId === rubricId)?.rubricName)
			: undefined
	);

	let open = $state(true);
	const hasItems = $derived(items.length > 0);
	$effect(() => {
		// Re-expand whenever work shows up again after the list emptied.
		if (hasItems) open = true;
	});

	// ---------- live clock (waiting / running time) ----------
	let now = $state(Date.now());
	$effect(() => {
		if (items.length === 0) return;
		const t = setInterval(() => (now = Date.now()), 1000);
		return () => clearInterval(t);
	});

	function elapsed(iso: string | null): string {
		if (!iso) return '—';
		const ms = Math.max(0, now - Date.parse(iso));
		const s = Math.floor(ms / 1000);
		if (s < 60) return `${s}s`;
		const m = Math.floor(s / 60);
		if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
		const h = Math.floor(m / 60);
		return `${h}h ${String(m % 60).padStart(2, '0')}m`;
	}

	// ---------- selection ----------
	const selected = new SvelteSet<string>();
	const visibleKeys = $derived(new Set(items.map((i) => i.key)));
	const selectedVisible = $derived([...selected].filter((k) => visibleKeys.has(k)));
	const allChecked = $derived(items.length > 0 && selectedVisible.length === items.length);
	const someChecked = $derived(selectedVisible.length > 0 && !allChecked);

	function toggle(key: string, on: boolean) {
		if (on) selected.add(key);
		else selected.delete(key);
	}
	function toggleAll(on: boolean) {
		selected.clear();
		if (on) for (const i of items) selected.add(i.key);
	}

	// ---------- cancel ----------
	let busy = $state(false);

	async function cancel(sel: QueueCancelSelector, localKeys?: string[]) {
		busy = true;
		try {
			const r = await api.cancelQueue(sel);
			if (localKeys) queue.remove(localKeys);
			for (const k of localKeys ?? []) selected.delete(k);
			toasts.success(
				r.cancelled ? `Cancelled ${r.cancelled}` : 'Nothing to cancel — it already finished'
			);
		} catch (e) {
			toasts.danger(`Could not cancel: ${errorMessage(e)}`);
		} finally {
			busy = false;
			queue.schedule(0);
		}
	}

	/** A batch row stands for all of its cells (one request): cancel them together. */
	const keysOf = (i: QueueItem) => i.cellKeys ?? [i.key];
	const cancelOne = (i: QueueItem) => cancel({ keys: keysOf(i) }, keysOf(i));
	const cancelSelected = () => {
		const keys = items.filter((i) => selected.has(i.key)).flatMap(keysOf);
		return cancel({ keys }, keys);
	};

	async function cancelRubric() {
		if (!rubricId) return;
		const keys = items.map((i) => i.key);
		const ok = await dialogs.confirm(
			`Cancel ${count(queued, 'queued item')} and ${count(running, 'running item')} for “${filterName ?? 'this rubric'}”?`,
			{
				title: 'Cancel pending work',
				intent: 'danger',
				okLabel: 'Cancel work',
				cancelLabel: 'Keep'
			}
		);
		if (ok) await cancel({ rubricId }, keys);
	}

	async function cancelEverything() {
		const { queued: q, running: r } = queue.counts;
		const ok = await dialogs.confirm(
			`Cancel everything pending: ${count(q, 'queued item')} and ${count(r, 'running item')}, across all rubrics? Running requests are stopped; finished grades are kept.`,
			{
				title: 'Cancel everything',
				intent: 'danger',
				okLabel: 'Cancel everything',
				cancelLabel: 'Keep'
			}
		);
		if (ok)
			await cancel(
				{ all: true },
				queue.items.map((i) => i.key)
			);
	}

	const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

	// ---------- pause / resume (global: affects every rubric) ----------
	const pausedText = $derived(
		queue.counts.running > 0
			? `Paused — ${queue.counts.running} running will finish; ${queue.counts.queued} waiting. Nothing new will start until you resume.`
			: queue.counts.queued > 0
				? `Paused — safe to restart the server; ${count(queue.counts.queued, 'item')} will resume when you click Resume.`
				: 'Paused — safe to restart the server. Nothing is waiting; work you queue now will start when you click Resume.'
	);

	const bulkItems = $derived<MenuEntry[]>([
		...(rubricId
			? [
					{
						label: 'All pending for this rubric',
						icon: 'filter',
						meta: String(items.length),
						disabled: items.length === 0,
						onselect: cancelRubric
					}
				]
			: []),
		{
			label: 'Everything',
			icon: 'stop',
			danger: true,
			meta: String(queue.total),
			disabled: queue.total === 0,
			onselect: cancelEverything
		}
	]);

	function context(i: QueueItem): string {
		const parts = [i.rubricName ?? rubricName?.(i.rubricId) ?? 'Rubric'];
		if (i.kind === 'screen') {
			parts.push(`Screening ${i.documentName ? isolate(i.documentName) : 'submission'}`);
			return parts.join(' › ');
		}
		if (i.kind === 'grade') parts.push(i.documentName ? isolate(i.documentName) : 'Submission');
		parts.push(i.criterionTitle ?? 'Criterion');
		return parts.join(' › ');
	}

	const KIND_TAG: Record<
		QueueItem['kind'],
		{ label: string; intent: 'accent' | 'secondary' | 'warning' }
	> = {
		grade: { label: 'Grading', intent: 'accent' },
		compile: { label: 'Compile', intent: 'secondary' },
		screen: { label: 'Screening', intent: 'warning' },
		summary: { label: 'Summary', intent: 'secondary' }
	};
</script>

{#if queue.available && queue.loaded && items.length === 0}
	{#if queue.paused}
		{@render pausedBanner()}
	{/if}
	<div class="none">
		<Text tone="muted" size="sm">
			{#if rubricId && queue.total}Nothing pending for this rubric ({queue.total} pending elsewhere).{:else}Nothing
				pending.{/if}
		</Text>
		{@render pauseButton()}
	</div>
{:else if queue.available && items.length > 0}
	<Panel
		title="Pending"
		subtitle={items.length
			? `${running} running · ${queued} queued${filterName ? ` · ${filterName}` : ''}${queue.paused ? ' · paused' : ''}`
			: undefined}
		collapsible
		bind:open
	>
		{#snippet actions()}
			<span class="actions">
				{#if items.length}
					<Tag size="sm" intent="primary" aria-label={`${items.length} pending`}>
						{items.length}
					</Tag>
				{/if}
				{#if selectedVisible.length}
					<Button
						size="sm"
						variant="outlined"
						intent="danger"
						icon="cross"
						loading={busy}
						onclick={cancelSelected}
					>
						Cancel selected ({selectedVisible.length})
					</Button>
				{/if}
				{@render pauseButton()}
				{#if queue.total > 0}
					<MenuButton
						label="Cancel…"
						icon="stop"
						size="sm"
						variant="minimal"
						intent="danger"
						align="end"
						collapseLabelBelow={640}
						items={bulkItems}
					/>
				{/if}
			</span>
		{/snippet}

		{#if queue.paused}
			{@render pausedBanner()}
		{/if}

		<Table
			dense
			hover
			stickyHeader
			maxHeight="min(40vh, 24rem)"
			aria-label="Pending work"
			columns={[
				{ header: selectAll, width: '2.25rem' },
				{ header: 'Status', width: '7.5rem' },
				'Kind',
				'Rubric › submission › criterion',
				'Judge',
				'Provider · model',
				{ header: 'Time', align: 'end' },
				'Waiting on',
				{ header: '', width: '2.5rem', align: 'end' }
			]}
		>
			{#each items as i (i.key)}
				<tr class:checked={selected.has(i.key)}>
					<td>
						<Checkbox
							aria-label={`Select ${context(i)}`}
							checked={selected.has(i.key)}
							oncheckedchange={(v) => toggle(i.key, v)}
						/>
					</td>
					<td class="nowrap">
						{#if i.status === 'running'}
							<Tag size="sm" intent="primary">
								{#snippet iconSnippet()}<Spinner size={10} />{/snippet}
								Running
							</Tag>
						{:else}
							<Tag size="sm" variant="outlined" intent={queue.paused ? 'warning' : undefined}>
								Queued{i.position ? ` #${i.position}` : ''}
							</Tag>
						{/if}
						{#if i.interruptions > 0}
							<Tooltip text="Re-queued after a server restart">
								<Tag size="sm" intent="warning" class="interrupted" tabindex={0}>
									interrupted ×{i.interruptions}
								</Tag>
							</Tooltip>
						{/if}
					</td>
					<td>
						<Tag size="sm" intent={(KIND_TAG[i.kind] ?? KIND_TAG.compile).intent}>
							{(KIND_TAG[i.kind] ?? KIND_TAG.compile).label}
						</Tag>
					</td>
					<td>
						<a
							class="clip ctx"
							title={context(i)}
							href={resolve('/rubrics/[id]/submissions', { id: i.rubricId })}
						>
							{context(i)}
						</a>
					</td>
					<td>
						<span class="clip" title={i.judgeLabel ?? undefined}>
							{i.judgeLabel ??
								(i.kind === 'compile'
									? 'Assistant'
									: i.kind === 'screen'
										? 'Screening model'
										: '—')}
						</span>
					</td>
					<td>
						<span
							class="clip wide"
							title={[i.providerLabel, i.model].filter(Boolean).join(' · ') || undefined}
						>
							{#if i.providerLabel}<span class="strong">{i.providerLabel}</span>{/if}
							{#if i.model}<span class="muted">· {i.model}</span>{/if}
							{#if !i.providerLabel && !i.model}<span class="muted">—</span>{/if}
						</span>
					</td>
					<td class="n">
						{#if i.status === 'running'}
							<span title="Running for">{elapsed(i.startedAt ?? i.enqueuedAt)}</span>
						{:else}
							<span class="muted" title="Waiting for">{elapsed(i.enqueuedAt)}</span>
						{/if}
					</td>
					<td>
						{#if i.status === 'running' && i.requestId}
							<button
								type="button"
								class="link"
								onclick={() => i.requestId && onopenrequest(i.requestId)}
							>
								View request
							</button>
						{:else if i.status === 'queued' && (queue.paused || i.waitingReason === 'paused')}
							<span
								class="paused-reason"
								title="Work queue paused — resumes in order when you click Resume"
							>
								Paused
							</span>
						{:else if i.waitingReason}
							<Tooltip text={i.waitingReason}>
								<span class="clip wide muted reason">{i.waitingReason}</span>
							</Tooltip>
						{:else}
							<span class="muted">—</span>
						{/if}
					</td>
					<td class="end">
						<Button
							size="sm"
							variant="minimal"
							icon="cross"
							tooltip="Cancel"
							disabled={busy}
							aria-label={`Cancel ${context(i)}`}
							onclick={() => cancelOne(i)}
						/>
					</td>
				</tr>
			{/each}
		</Table>
	</Panel>
{/if}

{#snippet pauseButton()}
	{#if queue.paused}
		<Button
			size="sm"
			variant="tonal"
			intent="primary"
			icon="play"
			loading={queue.toggling}
			tooltip="Start queued work again"
			onclick={() => queue.setPaused(false)}
		>
			Resume
		</Button>
	{:else}
		<Button
			size="sm"
			variant="outlined"
			icon="pause"
			loading={queue.toggling}
			tooltip="Stop starting new work; running work finishes"
			onclick={() => queue.setPaused(true)}
		>
			Pause
		</Button>
	{/if}
{/snippet}

{#snippet pausedBanner()}
	<div class="banner">
		<Callout intent="warning" icon="pause" role="status" title="Work queue paused">
			{pausedText}
			{#snippet actions()}
				<Button
					size="sm"
					variant="tonal"
					icon="play"
					loading={queue.toggling}
					onclick={() => queue.setPaused(false)}
				>
					Resume
				</Button>
			{/snippet}
		</Callout>
	</div>
{/snippet}

{#snippet selectAll()}
	<Checkbox
		aria-label="Select all pending"
		checked={allChecked}
		indeterminate={someChecked}
		oncheckedchange={toggleAll}
	/>
{/snippet}

<style>
	.none {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--tr-space-2);
		flex-wrap: wrap;
	}
	.banner {
		margin-block-end: var(--tr-space-2);
	}
	.paused-reason {
		color: var(--tr-warning-text, var(--tr-on-surface-variant));
		font-weight: 600;
		white-space: nowrap;
	}
	.nowrap :global(.interrupted) {
		margin-inline-start: var(--tr-space-1);
		cursor: help;
	}
	.actions {
		display: inline-flex;
		align-items: center;
		gap: var(--tr-space-2);
		flex-wrap: wrap;
		justify-content: flex-end;
	}
	tr.checked {
		background: var(--tr-primary-container);
	}
	.nowrap {
		white-space: nowrap;
	}
	.n {
		text-align: end;
		font-variant-numeric: tabular-nums;
		white-space: nowrap;
	}
	.end {
		text-align: end;
	}
	.clip {
		display: block;
		max-width: 9rem;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.clip.wide {
		max-width: 13rem;
	}
	a.ctx {
		max-width: 26rem;
		color: var(--tr-primary-text);
		text-decoration: none;
	}
	a.ctx:hover {
		text-decoration: underline;
	}
	.reason {
		cursor: help;
	}
	.link {
		all: unset;
		cursor: pointer;
		color: var(--tr-primary-text);
		white-space: nowrap;
	}
	.link:hover {
		text-decoration: underline;
	}
	.link:focus-visible {
		outline: 2px solid var(--tr-primary);
		outline-offset: 2px;
		border-radius: var(--tr-radius-sm);
	}
	.strong {
		font-weight: 600;
	}
	.muted {
		color: var(--tr-on-surface-variant);
	}
</style>
