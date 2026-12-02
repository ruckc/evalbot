<script lang="ts">
	import { Button, EmptyState, Panel, RelativeTime, Spinner, Table, Tag } from '@ruckc/truss-ui';
	import { api, errorMessage } from '#lib/client/api';
	import { getRubricLive } from '#lib/client/live.svelte';
	import type { RubricChange } from '#lib/types';

	const getLive = getRubricLive();
	const live = $derived(getLive());

	let changes = $state<RubricChange[]>([]);
	let loading = $state(true);
	let error = $state<string | null>(null);

	async function load() {
		error = null;
		try {
			changes = await api.listChanges(live.id);
		} catch (e) {
			error = errorMessage(e);
		} finally {
			loading = false;
		}
	}

	// Reload whenever the rubric version changes (editor, chat or compile).
	$effect(() => {
		void live.rubric?.version;
		void load();
	});

	const sorted = $derived(
		changes.toSorted((a, b) => b.version - a.version || b.createdAt.localeCompare(a.createdAt))
	);
	const sourceIntent = { editor: 'primary', chat: 'accent', compile: 'neutral' } as const;
	const sourceIcon = { editor: 'edit', chat: 'chat', compile: 'sparkles' } as const;
</script>

<Panel
	title="Change history"
	subtitle="Every change that can affect grades bumps the rubric version"
>
	{#if loading}
		<div class="center"><Spinner label="Loading history" /></div>
	{:else if error}
		<EmptyState intent="danger" icon="error" title="Could not load history" description={error}>
			{#snippet actions()}<Button icon="refresh" onclick={load}>Retry</Button>{/snippet}
		</EmptyState>
	{:else if sorted.length === 0}
		<EmptyState
			icon="history"
			title="No changes yet"
			description="Edits from the editor, the assistant and compilation appear here."
		/>
	{:else}
		<Table
			dense
			hover
			columns={[
				{ header: 'Version', width: '5rem' },
				'Summary',
				{ header: 'Source', width: '7rem' },
				'Affected criteria',
				{ header: 'When', width: '9rem' }
			]}
		>
			{#each sorted as c (c.id)}
				<tr>
					<td><Tag size="sm" variant="outlined">v{c.version}</Tag></td>
					<td>{c.summary}</td>
					<td>
						<Tag size="sm" intent={sourceIntent[c.source]} icon={sourceIcon[c.source]}>
							{c.source}
						</Tag>
					</td>
					<td class="aff">
						{#if c.affectedCriterionIds.length === 0}
							<span class="muted">none</span>
						{:else}
							{c.affectedCriterionIds.map((id) => live.criterionTitle(id)).join(', ')}
						{/if}
					</td>
					<td><RelativeTime value={c.createdAt} /></td>
				</tr>
			{/each}
		</Table>
	{/if}
</Panel>

<style>
	.center {
		display: flex;
		justify-content: center;
		padding: var(--tr-space-6);
	}
	.aff {
		font-size: var(--tr-text-sm);
	}
	.muted {
		color: var(--tr-on-surface-variant);
	}
</style>
