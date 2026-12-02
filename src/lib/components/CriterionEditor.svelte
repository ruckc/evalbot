<script lang="ts">
	import {
		Button,
		Callout,
		Input,
		NumberInput,
		Panel,
		Table,
		Tag,
		Text,
		Textarea,
		toasts
	} from '@ruckc/truss-ui';
	import { untrack } from 'svelte';
	import AssumptionsEditor from './AssumptionsEditor.svelte';
	import MeasuresView from './MeasuresView.svelte';
	import { api, errorMessage } from '#lib/client/api';
	import { defaultLevels, saveEdits, type DraftAssumption } from '#lib/client/edits';
	import type { RubricLive } from '#lib/client/live.svelte';
	import type { Criterion, RubricEdit, ScoreLevel } from '#lib/types';

	let {
		criterion,
		live,
		isLeaf,
		path,
		ondelete
	}: {
		criterion: Criterion;
		live: RubricLive;
		isLeaf: boolean;
		path: string[];
		ondelete: () => void;
	} = $props();

	type Draft = {
		title: string;
		description: string;
		weight: number | null;
		scaleMin: number | null;
		scaleMax: number | null;
		levels: ScoreLevel[];
		assumptions: DraftAssumption[];
	};

	function fromCriterion(c: Criterion): Draft {
		return {
			title: c.title,
			description: c.description,
			weight: c.weight,
			scaleMin: c.scaleMin,
			scaleMax: c.scaleMax,
			levels: c.levels.map((l) => ({ ...l })),
			assumptions: c.assumptions.map((a) => ({ id: a.id, text: a.text, source: a.source }))
		};
	}

	let draft = $state<Draft>(untrack(() => fromCriterion(criterion)));
	let baseline = $state(untrack(() => JSON.stringify(fromCriterion(criterion))));
	let saving = $state(false);
	let compiling = $state(false);

	const dirty = $derived(JSON.stringify(draft) !== baseline);

	// Reload the draft when another criterion is selected, or when this one changes on the
	// server (chat edit, compile) while there are no local edits.
	let lastId = untrack(() => criterion.id);
	$effect(() => {
		const c = criterion;
		const snap = JSON.stringify(fromCriterion(c));
		untrack(() => {
			if (c.id !== lastId || !dirty) {
				draft = fromCriterion(c);
				baseline = snap;
				lastId = c.id;
			} else {
				baseline = snap;
			}
		});
	});

	function buildEdits(): RubricEdit[] {
		const c = criterion;
		const d = draft;
		const patch: Extract<RubricEdit, { op: 'update_criterion' }>['patch'] = {};
		if (d.title.trim() !== c.title) patch.title = d.title.trim();
		if (d.description !== c.description) patch.description = d.description;
		if ((d.weight ?? 0) !== c.weight) patch.weight = d.weight ?? 0;
		if ((d.scaleMin ?? 0) !== c.scaleMin) patch.scaleMin = d.scaleMin ?? 0;
		if ((d.scaleMax ?? 0) !== c.scaleMax) patch.scaleMax = d.scaleMax ?? 0;
		const levels = d.levels
			.map((l) => ({
				score: Number(l.score),
				label: l.label.trim(),
				descriptor: l.descriptor.trim()
			}))
			.sort((a, b) => a.score - b.score);
		if (JSON.stringify(levels) !== JSON.stringify(c.levels)) patch.levels = levels;

		const edits: RubricEdit[] = [];
		if (Object.keys(patch).length) edits.push({ op: 'update_criterion', criterionId: c.id, patch });
		const keep = new Set(d.assumptions.map((a) => a.id).filter(Boolean));
		for (const a of c.assumptions) {
			if (!keep.has(a.id))
				edits.push({ op: 'remove_criterion_assumption', criterionId: c.id, assumptionId: a.id });
		}
		for (const a of d.assumptions) {
			if (a.id === null)
				edits.push({ op: 'add_criterion_assumption', criterionId: c.id, text: a.text });
		}
		return edits;
	}

	async function save() {
		if (!draft.title.trim()) {
			toasts.warning('A criterion needs a title.');
			return;
		}
		if ((draft.scaleMax ?? 0) <= (draft.scaleMin ?? 0)) {
			toasts.warning('Scale max must be greater than scale min.');
			return;
		}
		saving = true;
		const r = await saveEdits(live, buildEdits(), `Edited “${draft.title.trim()}”`);
		saving = false;
		if (r) {
			const fresh = live.criteria.find((c) => c.id === criterion.id);
			if (fresh) {
				draft = fromCriterion(fresh);
				baseline = JSON.stringify(draft);
			}
		}
	}

	function revert() {
		draft = fromCriterion(criterion);
	}

	// Compilation is asynchronous (202): the result arrives as a `criterion` event.
	let compileStamp = '';
	let compileTimer: ReturnType<typeof setTimeout> | undefined;
	async function compile() {
		compiling = true;
		compileStamp = `${criterion.updatedAt}|${criterion.compileStatus}|${criterion.hash}`;
		clearTimeout(compileTimer);
		compileTimer = setTimeout(() => (compiling = false), 180_000);
		try {
			await api.compile(live.id, [criterion.id]);
		} catch (e) {
			compiling = false;
			toasts.danger(`Compile failed: ${errorMessage(e)}`);
		}
	}
	$effect(() => {
		const stamp = `${criterion.updatedAt}|${criterion.compileStatus}|${criterion.hash}`;
		if (untrack(() => compiling) && stamp !== compileStamp) {
			compiling = false;
			clearTimeout(compileTimer);
			if (criterion.compileStatus === 'error')
				toasts.danger(`Compile failed for “${criterion.title}”`);
		}
	});
	$effect(() => () => clearTimeout(compileTimer));

	function addLevel() {
		const max = draft.levels.reduce((m, l) => Math.max(m, l.score), (draft.scaleMin ?? 0) - 1);
		draft.levels = [...draft.levels, { score: max + 1, label: '', descriptor: '' }];
	}

	function generateLevels() {
		draft.levels = defaultLevels(draft.scaleMin ?? 0, draft.scaleMax ?? 4);
	}

	const scaleError = $derived(
		(draft.scaleMax ?? 0) <= (draft.scaleMin ?? 0) ? 'Max must exceed min' : undefined
	);
	const levelsOutOfRange = $derived(
		draft.levels.some((l) => l.score < (draft.scaleMin ?? 0) || l.score > (draft.scaleMax ?? 0))
	);
</script>

<div class="editor">
	<Panel
		title={criterion.title || 'Untitled criterion'}
		subtitle={path.length ? path.join(' › ') : undefined}
	>
		{#snippet actions()}
			{#if dirty}<Tag size="sm" intent="warning">Unsaved</Tag>{/if}
			<Button size="sm" variant="minimal" onclick={revert} disabled={!dirty}>Revert</Button>
			<Button
				size="sm"
				variant="filled"
				intent="primary"
				icon="save"
				loading={saving}
				disabled={!dirty}
				onclick={save}
			>
				Save
			</Button>
			<Button
				size="sm"
				variant="minimal"
				intent="danger"
				icon="trash"
				aria-label="Delete criterion"
				onclick={ondelete}
			/>
		{/snippet}
		<div class="form">
			{#if !isLeaf}
				<Callout intent="neutral" icon="folder">
					This is a section: its sub-criteria are graded, and its weight scales their share of the
					total.
				</Callout>
			{/if}
			<Input label="Title" bind:value={draft.title} required />
			<Textarea
				label="Description"
				hint="What the evaluator is looking for. Be specific: judges see exactly this text."
				bind:value={draft.description}
				rows={3}
				autosize
				maxRows={14}
			/>
			<div class="nums">
				<NumberInput
					label="Weight"
					bind:value={draft.weight}
					min={0}
					step={0.5}
					hint="Relative to siblings"
				/>
				{#if isLeaf}
					<NumberInput label="Scale min" bind:value={draft.scaleMin} step={1} />
					<NumberInput label="Scale max" bind:value={draft.scaleMax} step={1} error={scaleError} />
				{/if}
			</div>

			{#if isLeaf}
				<div class="levels">
					<div class="lhead">
						<span class="lbl">Performance levels</span>
						<span class="lact">
							<Button size="sm" variant="minimal" icon="refresh" onclick={generateLevels}>
								Fill from scale
							</Button>
							<Button size="sm" variant="outlined" icon="plus" onclick={addLevel}>Add level</Button>
						</span>
					</div>
					{#if levelsOutOfRange}
						<Text as="div" size="xs" tone="warning">Some level scores fall outside the scale.</Text>
					{/if}
					{#if draft.levels.length === 0}
						<Text as="div" size="sm" tone="muted">
							No levels. Add anchored descriptions of what each score means — it is the single
							biggest lever on grading consistency.
						</Text>
					{:else}
						<Table
							dense
							columns={[
								{ header: 'Score', width: '6.5rem' },
								{ header: 'Label', width: '11rem' },
								'Descriptor',
								{ header: '', width: '2.5rem' }
							]}
						>
							{#each draft.levels as level, i (i)}
								<tr>
									<td>
										<NumberInput
											bind:value={level.score}
											step={1}
											ariaLabel={`Level ${i + 1} score`}
										/>
									</td>
									<td>
										<Input size="sm" bind:value={level.label} aria-label={`Level ${i + 1} label`} />
									</td>
									<td>
										<Textarea
											bind:value={level.descriptor}
											rows={1}
											autosize
											maxRows={6}
											aria-label={`Level ${i + 1} descriptor`}
										/>
									</td>
									<td>
										<Button
											size="sm"
											variant="minimal"
											icon="cross"
											aria-label={`Remove level ${i + 1}`}
											onclick={() => (draft.levels = draft.levels.filter((_, j) => j !== i))}
										/>
									</td>
								</tr>
							{/each}
						</Table>
					{/if}
				</div>
			{/if}

			<AssumptionsEditor
				bind:items={draft.assumptions}
				label="Criterion assumptions"
				hint="Clarifications that apply to this criterion only."
			/>
		</div>
	</Panel>

	{#if isLeaf}
		<MeasuresView {criterion} {compiling} oncompile={compile} />
	{/if}
</div>

<style>
	.editor {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-3);
	}
	.form {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-3);
	}
	.nums {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(9rem, 1fr));
		gap: var(--tr-space-3);
	}
	.levels {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
	}
	.lhead {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: var(--tr-space-2);
	}
	.lact {
		display: flex;
		gap: var(--tr-space-2);
	}
	.lbl {
		font-size: var(--tr-text-sm);
		font-weight: 600;
	}
</style>
