<script lang="ts">
	import {
		Button,
		Callout,
		Input,
		NumberInput,
		Panel,
		SegmentedControl,
		Tag,
		Text,
		Textarea,
		dialogs,
		toasts
	} from '@ruckc/truss-ui';
	import { untrack } from 'svelte';
	import AssumptionsEditor from './AssumptionsEditor.svelte';
	import LevelsTable from './LevelsTable.svelte';
	import MeasuresView from './MeasuresView.svelte';
	import RescaleLevelsDialog from './RescaleLevelsDialog.svelte';
	import { api, errorMessage } from '#lib/client/api';
	import { saveEdits, type DraftAssumption } from '#lib/client/edits';
	import {
		fillLevels,
		levelsRange,
		normalizeLevels,
		toDraftLevels,
		validateLevels,
		type DraftLevel
	} from '#lib/client/levels';
	import type { RubricLive } from '#lib/client/live.svelte';
	import type { Criterion, RubricEdit } from '#lib/types';

	let {
		criterion,
		live,
		isLeaf,
		path,
		ondelete,
		onduplicate
	}: {
		criterion: Criterion;
		live: RubricLive;
		isLeaf: boolean;
		path: string[];
		ondelete: () => void;
		onduplicate: () => void;
	} = $props();

	type Draft = {
		title: string;
		description: string;
		weight: number | null;
		scaleMin: number | null;
		scaleMax: number | null;
		levelsMode: 'inherit' | 'custom';
		levels: DraftLevel[];
		assumptions: DraftAssumption[];
	};

	// Criteria saved before default levels existed have no mode: treat them as custom.
	const modeOf = (c: Criterion): 'inherit' | 'custom' => c.levelsMode ?? 'custom';

	function fromCriterion(c: Criterion): Draft {
		return {
			title: c.title,
			description: c.description,
			weight: c.weight,
			scaleMin: c.scaleMin,
			scaleMax: c.scaleMax,
			levelsMode: modeOf(c),
			levels: toDraftLevels(c.levels),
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
		// While inheriting, levels and scale belong to the rubric: never send them (that would make
		// the criterion custom).
		if (d.levelsMode === 'custom') {
			const switching = modeOf(c) !== 'custom';
			if (switching) patch.levelsMode = 'custom';
			if (switching || (d.scaleMin ?? 0) !== c.scaleMin) patch.scaleMin = d.scaleMin ?? 0;
			if (switching || (d.scaleMax ?? 0) !== c.scaleMax) patch.scaleMax = d.scaleMax ?? 0;
			const levels = normalizeLevels(d.levels);
			if (switching || JSON.stringify(levels) !== JSON.stringify(c.levels)) patch.levels = levels;
		}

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
		if (draft.levelsMode === 'custom') {
			if ((draft.scaleMax ?? 0) <= (draft.scaleMin ?? 0)) {
				toasts.warning('Scale max must be greater than scale min.');
				return;
			}
			if (levelsChanged && !levelIssues.ok) {
				toasts.warning('Fix the highlighted levels before saving.');
				return;
			}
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
		const max = draft.levels.reduce((m, l) => Math.max(m, l.score ?? m), (draft.scaleMin ?? 0) - 1);
		draft.levels = [...draft.levels, { score: max + 1, label: '', descriptor: '' }];
	}

	function generateLevels() {
		draft.levels = fillLevels(draft.scaleMin ?? 0, draft.scaleMax ?? 4);
	}

	// ---------- Rubric default levels vs custom levels ----------

	const rubricDefaults = $derived(toDraftLevels(live.rubric?.defaultLevels ?? []));
	const inheriting = $derived(draft.levelsMode === 'inherit');
	/** Levels touched in this draft (only then are the count rules enforced, so old criteria still save). */
	const levelsChanged = $derived(
		JSON.stringify(normalizeLevels(draft.levels)) !==
			JSON.stringify(normalizeLevels(toDraftLevels(criterion.levels))) ||
			modeOf(criterion) !== 'custom'
	);
	const levelIssues = $derived(validateLevels(draft.levels, levelsChanged));
	/** "Rescale levels without regrading" dialog (renumbers saved levels; unsaved draft edits aside). */
	let rescaleOpen = $state(false);

	/** Switch this draft to custom levels, starting from the rubric defaults. */
	function customize() {
		const levels = rubricDefaults.length ? rubricDefaults : toDraftLevels(criterion.levels);
		const { min, max } = levelsRange(levels);
		draft.levelsMode = 'custom';
		draft.levels = levels.map((l) => ({ ...l }));
		draft.scaleMin = min;
		draft.scaleMax = max;
	}

	function setMode(v: string) {
		if (v === draft.levelsMode) return;
		if (v === 'custom') customize();
		else void resetToDefaults();
	}

	let resetting = $state(false);
	async function resetToDefaults() {
		const fresh = fromCriterion(criterion);
		if (modeOf(criterion) === 'inherit') {
			// Only customized in this draft: just drop the local custom levels.
			draft.levelsMode = 'inherit';
			draft.levels = fresh.levels;
			draft.scaleMin = fresh.scaleMin;
			draft.scaleMax = fresh.scaleMax;
			return;
		}
		const ok = await dialogs.confirm(
			`Use the rubric's default levels for “${criterion.title}”? Its custom levels are discarded and any existing grades become outdated.`,
			{ title: 'Reset to rubric defaults', okLabel: 'Use defaults', intent: 'warning' }
		);
		if (!ok) return;
		resetting = true;
		const r = await saveEdits(
			live,
			[{ op: 'update_criterion', criterionId: criterion.id, patch: { levelsMode: 'inherit' } }],
			`Reset “${criterion.title}” to default levels`
		);
		resetting = false;
		const updated = r && live.criteria.find((c) => c.id === criterion.id);
		if (updated) {
			// Keep any other unsaved edits; take levels/scale/mode from the server.
			const f = fromCriterion(updated);
			draft.levelsMode = f.levelsMode;
			draft.levels = f.levels;
			draft.scaleMin = f.scaleMin;
			draft.scaleMax = f.scaleMax;
			baseline = JSON.stringify(f);
		}
	}

	const scaleError = $derived(
		(draft.scaleMax ?? 0) <= (draft.scaleMin ?? 0) ? 'Max must exceed min' : undefined
	);
	const levelsOutOfRange = $derived(
		draft.levels.some(
			(l) =>
				l.score !== null && (l.score < (draft.scaleMin ?? 0) || l.score > (draft.scaleMax ?? 0))
		)
	);
</script>

<div class="editor">
	<Panel
		title={criterion.title || 'Untitled criterion'}
		subtitle={path.length ? path.join(' › ') : undefined}
	>
		{#snippet actions()}
			{#if isLeaf}
				<Tag size="sm" intent={inheriting ? 'neutral' : 'accent'} icon="layers">
					{inheriting ? 'Default levels' : 'Custom levels'}
				</Tag>
			{/if}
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
				icon="copy"
				aria-label={dirty
					? 'Duplicate criterion (save or revert your changes first)'
					: isLeaf
						? 'Duplicate criterion'
						: 'Duplicate section'}
				title={dirty ? 'Save or revert your changes first' : 'Duplicate'}
				disabled={dirty}
				onclick={onduplicate}
			/>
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
					<NumberInput
						label="Scale min"
						bind:value={draft.scaleMin}
						step={1}
						disabled={inheriting}
						hint={inheriting ? 'From rubric defaults' : undefined}
					/>
					<NumberInput
						label="Scale max"
						bind:value={draft.scaleMax}
						step={1}
						disabled={inheriting}
						error={inheriting ? undefined : scaleError}
						hint={inheriting ? 'From rubric defaults' : undefined}
					/>
				{/if}
			</div>

			{#if isLeaf}
				<div class="levels">
					<div class="lhead">
						<span class="lbl">Performance levels</span>
						{#if criterion.levels.length >= 2}
							<Button
								size="sm"
								variant="minimal"
								icon="chart"
								tooltip="Give the levels new scores and rescale existing grades, without regrading"
								onclick={() => (rescaleOpen = true)}
							>
								Rescale…
							</Button>
						{/if}
						<SegmentedControl
							size="sm"
							label="Performance levels source"
							bind:value={() => draft.levelsMode, setMode}
							options={[
								{ value: 'inherit', label: 'Use rubric defaults' },
								{ value: 'custom', label: 'Custom levels' }
							]}
						/>
					</div>
					{#if inheriting}
						<div class="lhead">
							<Text as="div" size="sm" tone="muted">
								Follows the rubric's default levels and updates when they change.
							</Text>
							<Button size="sm" variant="outlined" icon="edit" onclick={customize}>
								Customize
							</Button>
						</div>
						{#if rubricDefaults.length}
							<LevelsTable levels={rubricDefaults} readonly />
						{:else}
							<Text as="div" size="sm" tone="muted">The rubric has no default levels yet.</Text>
						{/if}
					{:else}
						<div class="lhead">
							<Button
								size="sm"
								variant="minimal"
								icon="undo"
								loading={resetting}
								onclick={resetToDefaults}
							>
								Reset to rubric defaults
							</Button>
							<span class="lact">
								<Button size="sm" variant="minimal" icon="refresh" onclick={generateLevels}>
									Fill from scale
								</Button>
								<Button size="sm" variant="outlined" icon="plus" onclick={addLevel}>
									Add level
								</Button>
							</span>
						</div>
						{#if levelsOutOfRange}
							<Text as="div" size="xs" tone="warning">
								Some level scores fall outside the scale.
							</Text>
						{/if}
						{#if draft.levels.length === 0}
							<Text as="div" size="sm" tone="muted">
								No levels. Add anchored descriptions of what each score means — it is the single
								biggest lever on grading consistency.
							</Text>
						{:else}
							<LevelsTable
								bind:levels={draft.levels}
								issues={levelsChanged ? levelIssues : undefined}
							/>
						{/if}
						{#if levelsChanged && levelIssues.list}
							<Text as="div" size="sm" tone="danger">{levelIssues.list}</Text>
						{/if}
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

<RescaleLevelsDialog bind:open={rescaleOpen} {live} start={criterion.id} />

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
		flex-wrap: wrap;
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
