<script lang="ts">
	import { Button, Input, Panel, Tag, Textarea, toasts } from '@ruckc/truss-ui';
	import { untrack } from 'svelte';
	import AssumptionsEditor from './AssumptionsEditor.svelte';
	import { saveEdits, type DraftAssumption } from '#lib/client/edits';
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
</script>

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

<style>
	.form {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-3);
	}
</style>
