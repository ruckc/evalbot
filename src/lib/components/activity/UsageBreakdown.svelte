<script lang="ts">
	// A compact usage breakdown table (one row per provider/model, judge, purpose...).
	import { Table, Text } from '@ruckc/truss-ui';
	import type { Snippet } from 'svelte';
	import TokenCount from './TokenCount.svelte';
	import { percent } from '#lib/client/activity-format';
	import type { UsageTotals } from '#lib/types';

	type Row = UsageTotals & { key: string };

	let {
		rows,
		heading,
		caption,
		name
	}: {
		rows: Row[];
		heading: string;
		/** Accessible name of the table. */
		caption: string;
		/** Renders the first cell of a row. */
		name: Snippet<[Row]>;
	} = $props();

	const sorted = $derived(
		rows.toSorted(
			(a, b) =>
				b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens) || b.requests - a.requests
		)
	);
</script>

{#if sorted.length === 0}
	<Text tone="muted" size="sm">No requests in this range.</Text>
{:else}
	<Table
		dense
		aria-label={caption}
		columns={[
			heading,
			{ header: 'Requests', align: 'end' },
			{ header: 'Input', align: 'end' },
			{ header: 'Cached', align: 'end' },
			{ header: 'Output', align: 'end' },
			{ header: 'Errors', align: 'end' }
		]}
	>
		{#each sorted as r (r.key)}
			<tr>
				<td class="name">{@render name(r)}</td>
				<td class="n"><TokenCount value={r.requests} unit="requests" /></td>
				<td class="n"><TokenCount value={r.inputTokens} unit="tokens" /></td>
				<td class="n">
					<span title={`${percent(r.cachedInputTokens, r.inputTokens)} of input served from cache`}>
						<TokenCount value={r.cachedInputTokens} unit="tokens" />
					</span>
				</td>
				<td class="n"><TokenCount value={r.outputTokens} unit="tokens" /></td>
				<td class="n" class:err={r.errors > 0}>
					{r.errors}
				</td>
			</tr>
		{/each}
	</Table>
{/if}

<style>
	.n {
		text-align: end;
		font-variant-numeric: tabular-nums;
		white-space: nowrap;
	}
	.name {
		min-width: 8rem;
		overflow-wrap: anywhere;
	}
	.err {
		color: var(--tr-danger-text);
		font-weight: 600;
	}
</style>
