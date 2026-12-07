<script lang="ts">
	// Rescale performance levels without regrading: give each existing level a new score (lowest first),
	// for chosen criteria or the rubric defaults, preview the effect on existing grades, then apply.
	// Criteria with measures are recomputed from the judges' measure answers; criteria without measures
	// map each score level to level (beyond the top level → the top). Remote functions: #lib/rescale.remote.
	import { Button, Callout, Checkbox, Dialog, NumberInput, Text, toasts } from '@ruckc/truss-ui';
	import { SvelteSet } from 'svelte/reactivity';
	import { untrack } from 'svelte';
	import { errorMessage } from '#lib/client/api';
	import { leaves } from '#lib/client/criteria';
	import type { RubricLive } from '#lib/client/live.svelte';
	import type { ScoreLevel } from '#lib/types';
	import { rescaleLevels, rescalePreview } from '#lib/rescale.remote';

	let {
		open = $bindable(false),
		live,
		/** A criterion id to start from, or 'defaults' for the rubric's default levels. */
		start
	}: { open?: boolean; live: RubricLive; start: string } = $props();

	const selected = new SvelteSet<string>();
	let scores = $state<(number | null)[]>([]);
	let applying = $state(false);

	const defaults = $derived(start === 'defaults');
	const leafList = $derived(leaves(live.criteria).map((x) => x.criterion));
	const sortedLevels = (ls: readonly ScoreLevel[]) => [...ls].sort((a, b) => a.score - b.score);
	/** The levels being renumbered: the rubric defaults, or the starting criterion's. */
	const base = $derived(
		sortedLevels(
			defaults
				? (live.rubric?.defaultLevels ?? [])
				: (live.criteria.find((c) => c.id === start)?.levels ?? [])
		)
	);
	/** Criteria that can be rescaled together with the starting one: same number of levels. */
	const eligible = $derived(leafList.filter((c) => c.levels.length === base.length));
	const inheriting = $derived(leafList.filter((c) => c.levelsMode === 'inherit'));

	// Reset whenever the dialog opens.
	$effect(() => {
		if (!open) return;
		untrack(() => {
			selected.clear();
			if (!defaults) selected.add(start);
			scores = base.map((l) => l.score);
		});
	});

	const fmt = (n: number) => String(Math.round(n * 100) / 100);
	const ready = $derived(
		scores.length === base.length &&
			scores.every((s) => typeof s === 'number' && Number.isFinite(s)) &&
			(defaults || selected.size > 0)
	);
	const args = $derived(
		ready
			? {
					rubricId: live.id,
					target: defaults
						? ({ rubricDefaults: true } as const)
						: { criterionIds: eligible.filter((c) => selected.has(c.id)).map((c) => c.id) },
					newScores: scores as number[]
				}
			: null
	);
	const preview = $derived(args ? rescalePreview(args) : null);
	const unchanged = $derived(base.every((l, i) => l.score === scores[i]));

	function remoteMessage(e: unknown): string {
		const body =
			e && typeof e === 'object' && 'body' in e ? (e.body as { message?: unknown }) : null;
		return typeof body?.message === 'string' ? body.message : errorMessage(e);
	}

	async function apply() {
		if (!args) return;
		applying = true;
		try {
			const r = await rescaleLevels(args);
			toasts.success(
				`Rescaled ${r.criteria.length === 1 ? '1 criterion' : `${r.criteria.length} criteria`} and ${r.grades === 1 ? '1 grade' : `${r.grades} grades`} (no regrading)`
			);
			open = false;
			void live.refreshCriteria();
			void live.refreshResults();
		} catch (e) {
			toasts.danger(remoteMessage(e));
		} finally {
			applying = false;
		}
	}
</script>

<Dialog bind:open title="Rescale levels without regrading" size="lg">
	<div class="body">
		<Text size="sm">
			Give each level a new score, lowest first. The scale becomes the new scores' range, labels and
			descriptions stay, and existing grades are rewritten instead of regraded: criteria with
			measures are recomputed from the judges' measure answers, criteria without measures map each
			score level to level (a score above the top level becomes the top level).
		</Text>

		{#if defaults}
			<Text size="sm" tone="muted">
				Rubric default levels: also applies to the {inheriting.length === 1
					? 'criterion that inherits them'
					: `${inheriting.length} criteria that inherit them`}.
			</Text>
		{/if}

		<div class="levels">
			{#each base as level, i (i)}
				<NumberInput
					label={`${level.label || `Level ${i + 1}`} (now ${fmt(level.score)})`}
					bind:value={() => scores[i] ?? null, (v) => (scores[i] = v)}
					step={1}
				/>
			{/each}
		</div>

		{#if !defaults}
			<div class="crit">
				<Text size="sm"><strong>Criteria</strong> (all with {base.length} levels)</Text>
				{#each eligible as c (c.id)}
					<Checkbox
						label={c.title}
						description={`Levels ${sortedLevels(c.levels)
							.map((l) => fmt(l.score))
							.join(
								', '
							)} · scale ${fmt(c.scaleMin)}–${fmt(c.scaleMax)}${c.measures.length ? ' · measures' : ' · direct score'}${c.levelsMode === 'inherit' ? ' · inherits defaults (becomes custom)' : ''}`}
						checked={selected.has(c.id)}
						oncheckedchange={(v) => (v ? selected.add(c.id) : selected.delete(c.id))}
					/>
				{/each}
			</div>
		{/if}

		{#if preview?.error}
			<Callout intent="warning">{remoteMessage(preview.error)}</Callout>
		{:else if preview?.current && !unchanged}
			{@const p = preview.current}
			<div class="preview">
				<Text size="sm"><strong>What changes</strong></Text>
				<ul>
					{#each p.criteria as c (c.id)}
						<li>
							<strong>{c.title}</strong>: levels {c.from.map(fmt).join(', ')} → {c.to
								.map(fmt)
								.join(', ')}; scale {fmt(c.fromScale[0])}–{fmt(c.fromScale[1])} → {fmt(
								c.toScale[0]
							)}–{fmt(c.toScale[1])}; {c.grades}
							{c.grades === 1 ? 'grade' : 'grades'}
							{c.method === 'measures'
								? 'recomputed from measure answers'
								: 'mapped level to level'}
						</li>
					{/each}
				</ul>
				<Text size="xs" tone="muted">
					Grades that were up to date stay up to date; nothing is sent to the judges. Report
					summaries of these criteria become out of date (run Summarize for report again).
				</Text>
			</div>
		{/if}
	</div>
	{#snippet footer()}
		<Button variant="minimal" onclick={() => (open = false)}>Cancel</Button>
		<Button
			variant="filled"
			intent="primary"
			icon="tick"
			loading={applying}
			disabled={!ready || unchanged || !preview?.current}
			onclick={apply}
		>
			Rescale
		</Button>
	{/snippet}
</Dialog>

<style>
	.body {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-3);
		min-width: 0;
	}
	.levels {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(10rem, 1fr));
		gap: var(--tr-space-2);
	}
	.crit {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-1);
	}
	.preview ul {
		margin: var(--tr-space-1) 0;
		padding-left: 1.2rem;
		font-size: var(--tr-text-sm);
	}
</style>
