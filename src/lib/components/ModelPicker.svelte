<script lang="ts">
	import {
		Button,
		Callout,
		Checkbox,
		Dialog,
		EmptyState,
		Input,
		SearchField,
		Table,
		Tag,
		Text,
		Tooltip,
		toasts
	} from '@ruckc/truss-ui';
	import { untrack } from 'svelte';
	import { api, errorMessage } from '#lib/client/api';
	import { formatContext } from '#lib/client/providers';
	import type { ModelInfo, PublicJudgeConfig, PublicProviderConfig } from '#lib/types';

	let {
		open = $bindable(false),
		provider,
		judges = [],
		onsaved
	}: {
		open?: boolean;
		provider?: PublicProviderConfig;
		/** All judges; used to lock models in use. */
		judges?: PublicJudgeConfig[];
		/** Called whenever the provider changes (saved exposed models, or a refreshed model list). */
		onsaved?: (p: PublicProviderConfig) => void;
	} = $props();

	/** Local copy so "Refresh list" can update it without closing. */
	let current = $state<PublicProviderConfig | undefined>(undefined);
	let selected = $state<string[]>([]);
	let manual = $state<string[]>([]);
	let query = $state('');
	let manualId = $state('');
	let refreshing = $state(false);
	let saving = $state(false);
	let error = $state<string | null>(null);

	let wasOpen = false;
	$effect(() => {
		if (open && !wasOpen) untrack(reset);
		wasOpen = open;
	});

	function reset() {
		current = provider;
		selected = [...(provider?.exposedModels ?? [])];
		manual = [];
		query = '';
		manualId = '';
		error = null;
	}

	/** Models in use by judges of this provider → count. */
	const usage = $derived.by(() => {
		const m: Record<string, number> = {};
		for (const j of judges)
			if (current && j.providerId === current.id) m[j.model] = (m[j.model] ?? 0) + 1;
		return m;
	});

	/** Listed models plus exposed/manual ids the provider doesn't list. */
	const allModels = $derived.by<ModelInfo[]>(() => {
		const listed = current?.availableModels ?? [];
		const seen: Record<string, true> = {};
		for (const m of listed) seen[m.id] = true;
		const extra: ModelInfo[] = [];
		for (const id of [...(current?.exposedModels ?? []), ...manual, ...Object.keys(usage)]) {
			if (seen[id]) continue;
			seen[id] = true;
			extra.push({ id, displayName: null, contextWindow: null });
		}
		return [...extra, ...listed];
	});
	const listedIds = $derived(new Set((current?.availableModels ?? []).map((m) => m.id)));

	const visible = $derived.by(() => {
		const q = query.trim().toLowerCase();
		if (!q) return allModels;
		return allModels.filter(
			(m) => m.id.toLowerCase().includes(q) || (m.displayName ?? '').toLowerCase().includes(q)
		);
	});

	const selectedSet = $derived(new Set(selected));
	const dirty = $derived.by(() => {
		const before = new Set(current?.exposedModels ?? []);
		return before.size !== selectedSet.size || [...before].some((id) => !selectedSet.has(id));
	});

	function toggle(id: string, on: boolean) {
		if (on) {
			if (!selectedSet.has(id)) selected = [...selected, id];
		} else if (!usage[id]) {
			selected = selected.filter((x) => x !== id);
		}
	}

	function selectVisible() {
		const add = visible.map((m) => m.id).filter((id) => !selectedSet.has(id));
		selected = [...selected, ...add];
	}

	function clearVisible() {
		const vis = new Set(visible.map((m) => m.id));
		selected = selected.filter((id) => !vis.has(id) || !!usage[id]);
	}

	function addManual(e?: Event) {
		e?.preventDefault();
		const id = manualId.trim();
		if (!id) return;
		if (!allModels.some((m) => m.id === id)) manual = [...manual, id];
		if (!selectedSet.has(id)) selected = [...selected, id];
		manualId = '';
	}

	async function refresh() {
		if (!current) return;
		refreshing = true;
		error = null;
		try {
			const r = await api.connectProvider(current.id);
			if (r.provider) {
				current = r.provider;
				onsaved?.(r.provider);
			}
			if (r.ok) toasts.success(`${r.provider?.availableModels.length ?? 0} models listed`);
			else error = r.error ?? 'Could not list models.';
		} catch (e) {
			error = errorMessage(e);
		} finally {
			refreshing = false;
		}
	}

	async function save() {
		if (!current) return;
		saving = true;
		error = null;
		try {
			// Keep the display order: listed order, manual ids first.
			const exposed = allModels.map((m) => m.id).filter((id) => selectedSet.has(id));
			const saved = await api.updateProvider(current.id, { exposedModels: exposed });
			toasts.success(`${saved.exposedModels.length} models exposed for ${saved.label}`);
			onsaved?.(saved);
			open = false;
		} catch (e) {
			error = errorMessage(e);
		} finally {
			saving = false;
		}
	}
</script>

<Dialog bind:open title={`Choose models: ${current?.label ?? ''}`} size="lg">
	<div class="body">
		<Text size="sm" tone="muted">
			Exposed models can be picked when creating judges. Models used by a judge can't be removed.
		</Text>
		{#if error}<Callout intent="danger">{error}</Callout>{/if}
		{#if current?.status === 'error' && current.lastError && !error}
			<Callout intent="warning" title="Last connection failed">{current.lastError}</Callout>
		{/if}

		<div class="toolbar">
			<div class="search">
				<SearchField
					bind:value={query}
					onsearch={(v) => (query = v)}
					debounce={150}
					placeholder="Filter models"
					size="sm"
				/>
			</div>
			<Button size="sm" variant="minimal" icon="tick" onclick={selectVisible}>
				Select {query ? 'visible' : 'all'}
			</Button>
			<Button size="sm" variant="minimal" icon="cross" onclick={clearVisible}>Clear</Button>
			<Button size="sm" variant="outlined" icon="refresh" loading={refreshing} onclick={refresh}>
				Refresh list
			</Button>
		</div>

		{#if allModels.length === 0}
			<EmptyState
				icon="search"
				title="No models listed"
				description="The provider didn't list any models. Refresh the list, or add a model id manually below."
			/>
		{:else if visible.length === 0}
			<Text size="sm" tone="muted">No models match “{query}”.</Text>
		{:else}
			<Table
				dense
				hover
				stickyHeader
				maxHeight="45vh"
				columns={[
					{ header: '', width: '2.5rem' },
					'Model',
					{ header: 'Context', align: 'end', width: '5.5rem' },
					{ header: '', width: '9rem' }
				]}
			>
				{#each visible as m (m.id)}
					{@const used = usage[m.id] ?? 0}
					<tr>
						<td>
							{#if used > 0}
								<Tooltip
									text={`Used by ${used} judge${used === 1 ? '' : 's'} — change or delete them first`}
								>
									<Checkbox checked disabled aria-label={`${m.id} (in use)`} />
								</Tooltip>
							{:else}
								<Checkbox
									checked={selectedSet.has(m.id)}
									aria-label={`Expose ${m.id}`}
									oncheckedchange={(v) => toggle(m.id, v)}
								/>
							{/if}
						</td>
						<td>
							{#if m.displayName && m.displayName !== m.id}
								<Text as="div" size="sm">{m.displayName}</Text>
							{/if}
							<Text as="div" size="xs" mono tone="muted">{m.id}</Text>
						</td>
						<td class="num">{formatContext(m.contextWindow)}</td>
						<td>
							{#if used > 0}
								<Tag size="sm" intent="accent" icon="users">
									Used by {used} judge{used === 1 ? '' : 's'}
								</Tag>
							{:else if !listedIds.has(m.id)}
								<Tag size="sm" variant="outlined">Manual</Tag>
							{/if}
						</td>
					</tr>
				{/each}
			</Table>
		{/if}

		<form class="manual" onsubmit={addManual}>
			<div class="grow">
				<Input
					label="Add a model id manually"
					bind:value={manualId}
					placeholder="e.g. qwen2.5:32b-instruct"
					size="sm"
					mono
				/>
			</div>
			<Button size="sm" variant="outlined" icon="plus" type="submit" disabled={!manualId.trim()}>
				Add
			</Button>
		</form>
		<Text size="xs" tone="muted">For servers that don't list every model they can serve.</Text>
	</div>
	{#snippet footer()}
		<Text size="sm" tone="muted">
			{selected.length} of {allModels.length} selected
		</Text>
		<span class="spacer"></span>
		<Button variant="minimal" onclick={() => (open = false)}>Cancel</Button>
		<Button variant="filled" intent="primary" icon="save" loading={saving} onclick={save}>
			{dirty ? 'Save' : 'Done'}
		</Button>
	{/snippet}
</Dialog>

<style>
	.body {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-3);
	}
	.toolbar {
		display: flex;
		align-items: center;
		gap: var(--tr-space-2);
		flex-wrap: wrap;
	}
	.search {
		flex: 1 1 14rem;
	}
	.manual {
		display: flex;
		align-items: flex-end;
		gap: var(--tr-space-2);
	}
	.grow {
		flex: 1;
	}
	.num {
		text-align: end;
		font-variant-numeric: tabular-nums;
	}
	.spacer {
		flex: 1;
	}
</style>
