<script lang="ts">
	// Judge-spread strip: a fixed-width track for the criterion's scale with one dot per judge score
	// (filled = graded, outlined amber = outdated) and a tick at the mean. Its size never depends on
	// the number of judges.
	import { layoutDots, type JudgeCell } from '#lib/client/cells';

	let {
		rows,
		scaleMin,
		scaleMax,
		mean,
		label,
		width = 84
	}: {
		rows: JudgeCell[];
		scaleMin: number;
		scaleMax: number;
		mean: number | null;
		/** Accessible description, e.g. "6 judges: scores 2, 3, 3, 3, 4, 4; mean 3.2". */
		label: string;
		width?: number;
	} = $props();

	const H = 16;
	const R = 3;
	const range = $derived(scaleMax - scaleMin || 1);
	const posOf = (score: number) => (score - scaleMin) / range;

	const scored = $derived(
		rows.filter(
			(r) => (r.state === 'done' || r.state === 'outdated') && r.grade && r.grade.score !== null
		)
	);
	const dots = $derived.by(() => {
		const byKey = new Map(scored.map((r) => [r.judgeId, r]));
		return layoutDots(
			scored.map((r) => ({
				key: r.judgeId,
				pos: r.grade!.normalized ?? posOf(r.grade!.score as number)
			})),
			width,
			R
		).map((d) => ({ ...d, outdated: byKey.get(d.key)?.state === 'outdated' }));
	});
	const pad = R + 1;
	const meanX = $derived(
		mean === null ? null : pad + Math.min(1, Math.max(0, posOf(mean))) * (width - 2 * pad)
	);
</script>

<svg
	class="strip"
	{width}
	height={H}
	viewBox={`0 0 ${width} ${H}`}
	role="img"
	aria-label={label}
	data-testid="judge-strip"
>
	<line class="track" x1={pad} x2={width - pad} y1={H / 2} y2={H / 2} />
	<line class="cap" x1={pad} x2={pad} y1={H / 2 - 2} y2={H / 2 + 2} />
	<line class="cap" x1={width - pad} x2={width - pad} y1={H / 2 - 2} y2={H / 2 + 2} />
	{#each dots as d (d.key)}
		<circle
			class="dot"
			class:outdated={d.outdated}
			cx={d.x}
			cy={H / 2 + d.row * 3.5}
			r={d.outdated ? R - 0.5 : R}
		/>
	{/each}
	{#if meanX !== null}
		<line class="mean" x1={meanX} x2={meanX} y1={0.5} y2={H - 0.5} />
	{/if}
</svg>

<style>
	.strip {
		display: block;
		flex: none;
		overflow: visible;
	}
	.track,
	.cap {
		stroke: currentColor;
		stroke-opacity: 0.35;
		stroke-width: 1;
	}
	.dot {
		fill: currentColor;
		fill-opacity: 0.8;
		stroke: var(--tr-surface);
		stroke-width: 0.75;
	}
	.dot.outdated {
		fill: var(--tr-surface);
		fill-opacity: 1;
		stroke: var(--tr-warning-text, var(--tr-warning));
		stroke-width: 1.5;
	}
	.mean {
		stroke: var(--tr-primary);
		stroke-width: 2;
		stroke-linecap: round;
	}
</style>
