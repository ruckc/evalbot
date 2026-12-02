<script lang="ts">
	import { Button, Input, NumberInput, Table, Text, Textarea } from '@ruckc/truss-ui';
	import type { DraftLevel, LevelIssues } from '#lib/client/levels';

	let {
		levels = $bindable(),
		readonly = false,
		issues,
		label = 'Level'
	}: {
		levels: DraftLevel[];
		readonly?: boolean;
		issues?: LevelIssues;
		/** Prefix for accessible names of the row inputs. */
		label?: string;
	} = $props();

	const sorted = $derived(levels.toSorted((a, b) => (a.score ?? 0) - (b.score ?? 0)));
</script>

{#if readonly}
	<Table
		dense
		style="table-layout: fixed"
		columns={[
			{ header: 'Score', width: '5rem' },
			{ header: 'Label', width: '11rem' },
			'Descriptor'
		]}
	>
		{#each sorted as level, i (i)}
			<tr>
				<td class="num">{level.score}</td>
				<td>{level.label}</td>
				<td class="desc">
					{#if level.descriptor}{level.descriptor}{:else}<Text size="sm" tone="muted">—</Text>{/if}
				</td>
			</tr>
		{/each}
	</Table>
{:else}
	<Table
		dense
		style="table-layout: fixed"
		columns={[
			{ header: 'Score', width: '8.5rem' },
			{ header: 'Label', width: '10rem' },
			'Descriptor',
			{ header: '', width: '2.75rem' }
		]}
	>
		{#each levels as level, i (i)}
			<tr>
				<td>
					<NumberInput
						bind:value={level.score}
						step={1}
						ariaLabel={`${label} ${i + 1} score`}
						error={issues?.rows[i]?.score}
					/>
				</td>
				<td>
					<Input
						size="sm"
						bind:value={level.label}
						aria-label={`${label} ${i + 1} label`}
						error={issues?.rows[i]?.label}
					/>
				</td>
				<td>
					<Textarea
						bind:value={level.descriptor}
						rows={1}
						autosize
						maxRows={6}
						aria-label={`${label} ${i + 1} descriptor`}
					/>
				</td>
				<td>
					<Button
						size="sm"
						variant="minimal"
						icon="cross"
						aria-label={`Remove ${label.toLowerCase()} ${i + 1}`}
						onclick={() => (levels = levels.filter((_, j) => j !== i))}
					/>
				</td>
			</tr>
		{/each}
	</Table>
{/if}

<style>
	.num {
		font-variant-numeric: tabular-nums;
	}
	.desc {
		white-space: pre-wrap;
	}
</style>
