<script lang="ts">
	import { Button, Callout, Panel, Tag, Text } from '@ruckc/truss-ui';
	import CompileBadge from './CompileBadge.svelte';
	import type { Criterion } from '#lib/types';

	let {
		criterion,
		compiling = false,
		oncompile
	}: { criterion: Criterion; compiling?: boolean; oncompile: () => void } = $props();

	const totalWeight = $derived(criterion.measures.reduce((a, m) => a + m.weight, 0) || 1);
</script>

<Panel
	title="Compiled measures"
	subtitle="Precise, independently checkable questions judges answer for this criterion"
>
	{#snippet actions()}
		<CompileBadge status={criterion.compileStatus} />
		<Button size="sm" variant="tonal" icon="sparkles" loading={compiling} onclick={oncompile}>
			{criterion.measures.length ? 'Recompile' : 'Compile'}
		</Button>
	{/snippet}
	<div class="wrap">
		{#if criterion.compileStatus === 'stale'}
			<Callout intent="warning">
				The criterion changed since these measures were compiled. Recompile so grading reflects the
				current wording.
			</Callout>
		{:else if criterion.compileStatus === 'error'}
			<Callout intent="danger">
				The last compile failed. Check the assistant model in Settings and retry.
			</Callout>
		{/if}
		{#if criterion.measures.length === 0}
			<Text tone="muted" size="sm">
				No measures yet. Without measures, judges score the criterion directly against its levels.
				Compiling breaks it into precise yes/no and anchored-scale questions, which makes grades
				more consistent across judges.
			</Text>
		{:else}
			<ol class="measures">
				{#each criterion.measures as m (m.id)}
					<li>
						<div class="q">
							<span>{m.question}</span>
							<span class="tags">
								<Tag size="sm" variant="outlined">
									{m.kind === 'boolean' ? 'Yes / no' : `0–${m.maxValue}`}
								</Tag>
								<Tag size="sm" variant="outlined">
									{Math.round((m.weight / totalWeight) * 100)}%
								</Tag>
							</span>
						</div>
						{#if m.kind === 'scale' && m.anchors.length}
							<ul class="anchors">
								{#each m.anchors as a (a.value)}
									<li><strong>{a.value}</strong> — {a.descriptor}</li>
								{/each}
							</ul>
						{/if}
						{#if m.evidenceGuidance}
							<Text as="div" size="xs" tone="muted">Evidence: {m.evidenceGuidance}</Text>
						{/if}
					</li>
				{/each}
			</ol>
		{/if}
	</div>
</Panel>

<style>
	.wrap {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
	}
	.measures {
		margin: 0;
		padding-left: var(--tr-space-5);
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-3);
		font-size: var(--tr-text-sm);
	}
	.q {
		display: flex;
		justify-content: space-between;
		gap: var(--tr-space-2);
		font-weight: 500;
	}
	.tags {
		display: flex;
		gap: var(--tr-space-1);
		flex-shrink: 0;
	}
	.anchors {
		margin: var(--tr-space-1) 0;
		padding-left: var(--tr-space-4);
		color: var(--tr-on-surface-variant);
	}
</style>
