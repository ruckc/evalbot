<script lang="ts">
	import {
		Button,
		Callout,
		Input,
		NumberInput,
		Panel,
		Tag,
		Text,
		Textarea,
		dialogs,
		toasts
	} from '@ruckc/truss-ui';
	import { untrack } from 'svelte';
	import AssumptionsEditor from './AssumptionsEditor.svelte';
	import LevelsTable from './LevelsTable.svelte';
	import RescaleLevelsDialog from './RescaleLevelsDialog.svelte';
	import { isLeaf } from '#lib/client/criteria';
	import { saveEdits, type DraftAssumption } from '#lib/client/edits';
	import {
		MAX_LEVELS,
		fillLevels,
		levelsRange,
		normalizeLevels,
		toDraftLevels,
		validateLevels,
		type DraftLevel
	} from '#lib/client/levels';
	import type { RubricLive } from '#lib/client/live.svelte';
	import type { Rubric, RubricEdit } from '#lib/types';

	let { rubric, live }: { rubric: Rubric; live: RubricLive } = $props();

	type Draft = {
		name: string;
		description: string;
		context: string;
		assumptions: DraftAssumption[];
	};

	function fromRubric(r: Rubric): Draft {
		return {
			name: r.name,
			description: r.description,
			context: r.context,
			assumptions: r.assumptions.map((a) => ({ id: a.id, text: a.text, source: a.source }))
		};
	}

	let draft = $state<Draft>(untrack(() => fromRubric(rubric)));
	let baseline = $state(untrack(() => JSON.stringify(fromRubric(rubric))));
	let saving = $state(false);
	const dirty = $derived(JSON.stringify(draft) !== baseline);

	$effect(() => {
		const snap = JSON.stringify(fromRubric(rubric));
		const r = rubric;
		untrack(() => {
			if (!dirty) draft = fromRubric(r);
			baseline = snap;
		});
	});

	async function save() {
		if (!draft.name.trim()) {
			toasts.warning('The rubric needs a name.');
			return;
		}
		const r = rubric;
		const patch: Extract<RubricEdit, { op: 'update_rubric' }>['patch'] = {};
		if (draft.name.trim() !== r.name) patch.name = draft.name.trim();
		if (draft.description !== r.description) patch.description = draft.description;
		if (draft.context !== r.context) patch.context = draft.context;
		const edits: RubricEdit[] = [];
		if (Object.keys(patch).length) edits.push({ op: 'update_rubric', patch });
		const keep = new Set(draft.assumptions.map((a) => a.id).filter(Boolean));
		for (const a of r.assumptions)
			if (!keep.has(a.id)) edits.push({ op: 'remove_rubric_assumption', assumptionId: a.id });
		for (const a of draft.assumptions)
			if (a.id === null) edits.push({ op: 'add_rubric_assumption', text: a.text });
		saving = true;
		const res = await saveEdits(live, edits, 'Edited rubric context');
		saving = false;
		if (res && live.rubric) {
			draft = fromRubric(live.rubric);
			baseline = JSON.stringify(draft);
		}
	}

	// ---------- Default performance levels (saved separately: they outdate inheriting criteria) ----------

	const levelsOf = (r: Rubric) => toDraftLevels(r.defaultLevels ?? []);
	let levels = $state<DraftLevel[]>(untrack(() => levelsOf(rubric)));
	let levelsBaseline = $state(untrack(() => JSON.stringify(levelsOf(rubric))));
	let savingLevels = $state(false);
	/** "Rescale levels without regrading" dialog for the default levels. */
	let rescaleOpen = $state(false);
	let showLevelIssues = $state(false);
	const levelsDirty = $derived(JSON.stringify(levels) !== levelsBaseline);
	const levelIssues = $derived(validateLevels(levels));

	$effect(() => {
		const snap = JSON.stringify(levelsOf(rubric));
		const r = rubric;
		untrack(() => {
			if (!levelsDirty) levels = levelsOf(r);
			levelsBaseline = snap;
		});
	});

	const leafCriteria = $derived(live.criteria.filter((c) => isLeaf(live.criteria, c.id)));
	const inheriting = $derived(leafCriteria.filter((c) => c.levelsMode === 'inherit'));

	let fillMin = $state<number | null>(untrack(() => levelsRange(levelsOf(rubric)).min));
	let fillMax = $state<number | null>(untrack(() => levelsRange(levelsOf(rubric)).max));
	const fillError = $derived.by(() => {
		if (fillMin === null || fillMax === null) return 'Enter both scores';
		if (!Number.isInteger(fillMin) || !Number.isInteger(fillMax)) return 'Whole numbers only';
		if (fillMax <= fillMin) return 'Must exceed “From”';
		if (fillMax - fillMin + 1 > MAX_LEVELS) return `At most ${MAX_LEVELS} levels`;
		return undefined;
	});

	async function fillFromScale() {
		if (fillError || fillMin === null || fillMax === null) return;
		const hasText = levels.some((l) => l.descriptor.trim());
		if (
			hasText &&
			!(await dialogs.confirm('Replace the current levels? Their descriptors are discarded.', {
				title: 'Fill from scale',
				okLabel: 'Replace'
			}))
		)
			return;
		levels = fillLevels(fillMin, fillMax);
	}

	function addLevel() {
		const { max } = levelsRange(levels);
		levels = [...levels, { score: levels.length ? max + 1 : 0, label: '', descriptor: '' }];
	}

	async function saveLevels() {
		showLevelIssues = true;
		if (!levelIssues.ok) {
			toasts.warning('Fix the highlighted levels before saving.');
			return;
		}
		const n = inheriting.length;
		if (
			n > 0 &&
			!(await dialogs.confirm(
				`${n} ${n === 1 ? 'criterion uses' : 'criteria use'} the default levels and will update. Any existing grades for ${n === 1 ? 'it' : 'them'} become outdated.`,
				{ title: 'Save default levels', okLabel: 'Save' }
			))
		)
			return;
		savingLevels = true;
		const res = await saveEdits(
			live,
			[{ op: 'update_rubric', patch: { defaultLevels: normalizeLevels(levels) } }],
			'Edited default performance levels'
		);
		savingLevels = false;
		if (res && live.rubric) {
			levels = levelsOf(live.rubric);
			levelsBaseline = JSON.stringify(levels);
			showLevelIssues = false;
		}
	}

	function revertLevels() {
		levels = levelsOf(rubric);
		showLevelIssues = false;
	}
</script>

<div class="stack">
	<Panel
		title="Rubric context & assumptions"
		subtitle="Applies to every criterion. Changing it outdates all grades."
	>
		{#snippet actions()}
			{#if dirty}<Tag size="sm" intent="warning">Unsaved</Tag>{/if}
			<Button
				size="sm"
				variant="minimal"
				disabled={!dirty}
				onclick={() => (draft = fromRubric(rubric))}
			>
				Revert
			</Button>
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
		{/snippet}
		<div class="form">
			<Input label="Name" bind:value={draft.name} required />
			<Input label="Description" bind:value={draft.description} />
			<Textarea
				label="Evaluation context"
				hint="Summary of the call or brief, evaluator instructions, definitions — given to judges with every criterion."
				bind:value={draft.context}
				rows={6}
				autosize
				maxRows={24}
			/>
			<AssumptionsEditor
				bind:items={draft.assumptions}
				label="Rubric-wide assumptions"
				hint="Clarifications established for the whole evaluation (often agreed through the assistant)."
			/>
		</div>
	</Panel>

	<Panel
		title="Default performance levels"
		subtitle={`Used by ${inheriting.length} of ${leafCriteria.length} ${leafCriteria.length === 1 ? 'criterion' : 'criteria'}`}
	>
		{#snippet actions()}
			{#if levelsDirty}<Tag size="sm" intent="warning">Unsaved</Tag>{/if}
			{#if (rubric.defaultLevels ?? []).length >= 2}
				<Button
					size="sm"
					variant="minimal"
					icon="chart"
					disabled={levelsDirty}
					tooltip="Give the default levels new scores and rescale existing grades of the criteria that use them, without regrading"
					onclick={() => (rescaleOpen = true)}
				>
					Rescale…
				</Button>
			{/if}
			<Button size="sm" variant="minimal" disabled={!levelsDirty} onclick={revertLevels}>
				Revert
			</Button>
			<Button
				size="sm"
				variant="filled"
				intent="primary"
				icon="save"
				loading={savingLevels}
				disabled={!levelsDirty}
				onclick={saveLevels}
			>
				Save levels
			</Button>
		{/snippet}
		<div class="form">
			<Callout intent="neutral" icon="info">
				New criteria start with these levels. Criteria that use the defaults update automatically;
				their existing grades become outdated.
			</Callout>
			<div class="ltools">
				<div class="fill">
					<NumberInput label="From" bind:value={fillMin} step={1} />
					<NumberInput label="To" bind:value={fillMax} step={1} error={fillError} />
					<Button
						size="sm"
						variant="outlined"
						icon="refresh"
						disabled={!!fillError}
						onclick={fillFromScale}
					>
						Fill from scale
					</Button>
				</div>
				<Button
					size="sm"
					variant="outlined"
					icon="plus"
					disabled={levels.length >= MAX_LEVELS}
					onclick={addLevel}
				>
					Add level
				</Button>
			</div>
			{#if levels.length === 0}
				<Text as="div" size="sm" tone="muted">
					No default levels. Fill them from a scale or add them one by one.
				</Text>
			{:else}
				<LevelsTable
					bind:levels
					label="Default level"
					issues={showLevelIssues || levelsDirty ? levelIssues : undefined}
				/>
			{/if}
			{#if (showLevelIssues || levelsDirty) && levelIssues.list}
				<Text as="div" size="sm" tone="danger">{levelIssues.list}</Text>
			{/if}
			<Text as="div" size="xs" tone="muted">Levels are sorted by score when saved.</Text>
		</div>
	</Panel>
</div>

<RescaleLevelsDialog bind:open={rescaleOpen} {live} start="defaults" />

<style>
	.stack {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-3);
	}
	.ltools {
		display: flex;
		flex-wrap: wrap;
		justify-content: space-between;
		align-items: flex-end;
		gap: var(--tr-space-2);
	}
	.fill {
		display: flex;
		flex-wrap: wrap;
		align-items: flex-end;
		gap: var(--tr-space-2);
	}
	.fill :global(.tr-field) {
		width: 7rem;
	}
	.form {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-3);
	}
</style>
