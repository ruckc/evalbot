<script lang="ts">
	import type { DraftAssumption } from '#lib/client/edits';
	import { Button, Input, Tag, Text } from '@ruckc/truss-ui';

	let {
		items = $bindable([]),
		label = 'Assumptions',
		hint
	}: { items?: DraftAssumption[]; label?: string; hint?: string } = $props();

	let text = $state('');

	function add() {
		const t = text.trim();
		if (!t) return;
		items = [...items, { id: null, text: t, source: 'user' }];
		text = '';
	}
</script>

<div class="as">
	<div class="lbl">{label}</div>
	{#if hint}<Text as="div" size="xs" tone="muted">{hint}</Text>{/if}
	{#if items.length}
		<ul>
			{#each items as a, i (a.id ?? `new-${i}`)}
				<li>
					<span class="t">{a.text}</span>
					{#if a.id === null}<Tag size="sm" intent="primary">new</Tag>{/if}
					{#if a.source === 'chat'}<Tag size="sm" variant="outlined" icon="chat">chat</Tag>{/if}
					<Button
						size="sm"
						variant="minimal"
						icon="cross"
						aria-label={`Remove assumption: ${a.text}`}
						onclick={() => (items = items.filter((_, j) => j !== i))}
					/>
				</li>
			{/each}
		</ul>
	{/if}
	<form
		class="add"
		onsubmit={(e) => {
			e.preventDefault();
			add();
		}}
	>
		<Input
			size="sm"
			bind:value={text}
			placeholder="Add an assumption, e.g. “Key personnel means named PM and lead engineer”"
			aria-label={`New ${label.toLowerCase()} entry`}
		/>
		<Button size="sm" variant="outlined" icon="plus" type="submit" disabled={!text.trim()}>
			Add
		</Button>
	</form>
</div>

<style>
	.as {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
	}
	.lbl {
		font-size: var(--tr-text-sm);
		font-weight: 600;
	}
	ul {
		margin: 0;
		padding: 0;
		list-style: none;
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-1);
	}
	li {
		display: flex;
		align-items: center;
		gap: var(--tr-space-2);
		padding: var(--tr-space-1) var(--tr-space-2);
		background: var(--tr-surface-container-low);
		border-radius: var(--tr-radius-sm);
		font-size: var(--tr-text-sm);
	}
	.t {
		flex: 1;
		overflow-wrap: anywhere;
	}
	.add {
		display: flex;
		gap: var(--tr-space-2);
	}
	.add > :global(:first-child) {
		flex: 1;
	}
</style>
