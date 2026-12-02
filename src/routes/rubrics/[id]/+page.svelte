<script lang="ts">
	import {
		Button,
		EmptyState,
		Panel,
		Toolbar,
		Tree,
		dialogs,
		toasts,
		type DropPosition,
		type TreeNode
	} from '@ruckc/truss-ui';
	import CriterionEditor from '#lib/components/CriterionEditor.svelte';
	import RubricContextEditor from '#lib/components/RubricContextEditor.svelte';
	import { api, errorMessage } from '#lib/client/api';
	import { childrenOf, descendants, flatten, isLeaf } from '#lib/client/criteria';
	import { saveEdits } from '#lib/client/edits';
	import { getRubricLive } from '#lib/client/live.svelte';
	import type { Criterion, RubricEdit } from '#lib/types';

	const getLive = getRubricLive();
	const live = $derived(getLive());

	const RUBRIC_NODE = '__rubric';
	let selected = $state<string>(RUBRIC_NODE);
	let expanded = $state<string[]>([]);
	let compilingAll = $state(false);

	// Keep every section expanded the first time it appears.
	let seenParents: string[] = [];
	$effect(() => {
		const parents = live.criteria.filter((c) => !isLeaf(live.criteria, c.id)).map((c) => c.id);
		const fresh = parents.filter((id) => !seenParents.includes(id));
		if (fresh.length) {
			expanded = [...expanded, ...fresh];
			seenParents = [...seenParents, ...fresh];
		}
	});

	const statusIcon = {
		compiled: 'success',
		stale: 'warning',
		error: 'error',
		uncompiled: 'file'
	} as const;

	function toNode(c: Criterion): TreeNode {
		const kids = childrenOf(live.criteria, c.id);
		return {
			id: c.id,
			label: c.title || 'Untitled',
			icon: kids.length ? 'folder' : statusIcon[c.compileStatus],
			// Custom performance levels are flagged in the badge (it never truncates, unlike the label).
			badge: !kids.length && c.levelsMode === 'custom' ? `w ${c.weight} · custom` : `w ${c.weight}`,
			children: kids.length ? kids.map(toNode) : undefined
		};
	}

	const nodes = $derived<TreeNode[]>([
		{ id: RUBRIC_NODE, label: 'Context & assumptions', icon: 'book' },
		...childrenOf(live.criteria, null).map(toNode)
	]);

	const flat = $derived(flatten(live.criteria));
	const selectedCriterion = $derived(live.criteria.find((c) => c.id === selected));
	const selectedPath = $derived(flat.find((x) => x.criterion.id === selected)?.path ?? []);
	const leafCount = $derived(live.criteria.filter((c) => isLeaf(live.criteria, c.id)).length);
	const needCompile = $derived(
		live.criteria.filter((c) => isLeaf(live.criteria, c.id) && c.compileStatus !== 'compiled')
			.length
	);

	// If the selected criterion disappears (deleted via chat), fall back to the context node.
	$effect(() => {
		if (selected !== RUBRIC_NODE && !live.criteria.some((c) => c.id === selected)) {
			selected = RUBRIC_NODE;
		}
	});

	async function addCriterion(parentId: string | null) {
		const before = new Set(live.criteria.map((c) => c.id));
		const siblings = childrenOf(live.criteria, parentId);
		// No scale/levels: the new criterion inherits the rubric's default levels.
		const r = await saveEdits(
			live,
			[
				{
					op: 'add_criterion',
					criterion: { title: 'New criterion', parentId, description: '', weight: 1 }
				}
			],
			'Added criterion',
			{ quiet: true }
		);
		if (!r) return;
		const addedId = r.createdCriterionIds?.[0];
		const added =
			live.criteria.find((c) => c.id === addedId) ?? live.criteria.find((c) => !before.has(c.id));
		if (added) {
			selected = added.id;
			if (added.order <= (siblings.at(-1)?.order ?? -1)) {
				// Make sure it lands last among its siblings.
				await saveEdits(
					live,
					[{ op: 'update_criterion', criterionId: added.id, patch: { order: siblings.length } }],
					'Reordered criteria',
					{ quiet: true }
				);
			}
			if (parentId && !expanded.includes(parentId)) expanded = [...expanded, parentId];
		}
	}

	async function removeCriterion(c: Criterion) {
		const desc = descendants(live.criteria, c.id);
		const ok = await dialogs.confirm(
			desc.length
				? `Delete “${c.title}” and its ${desc.length} sub-criteria? Their grades are deleted too.`
				: `Delete “${c.title}”? Its grades are deleted too.`,
			{ title: 'Delete criterion', intent: 'danger', okLabel: 'Delete' }
		);
		if (!ok) return;
		const edits: RubricEdit[] = [...desc.reverse(), c.id].map((id) => ({
			op: 'remove_criterion',
			criterionId: id
		}));
		await saveEdits(live, edits, `Removed “${c.title}”`, { quiet: true });
		selected = RUBRIC_NODE;
	}

	async function duplicateCriterion(c: Criterion) {
		const desc = descendants(live.criteria, c.id);
		if (
			desc.length &&
			!(await dialogs.confirm(
				`Duplicate section “${c.title}” with its ${desc.length} sub-criteria?`,
				{ title: 'Duplicate section', okLabel: 'Duplicate' }
			))
		)
			return;
		const before = new Set(live.criteria.map((x) => x.id));
		// New criteria have no grades, so saveEdits shows no outdated-grades notice for them.
		const r = await saveEdits(
			live,
			[{ op: 'clone_criterion', criterionId: c.id }],
			`Duplicated “${c.title}”`,
			{ quiet: true }
		);
		if (!r) return;
		const createdId = r.createdCriterionIds?.[0];
		const copy =
			live.criteria.find((x) => x.id === createdId) ??
			// Fallback: the new criterion that sits beside the original.
			live.criteria.find((x) => !before.has(x.id) && (x.parentId ?? null) === (c.parentId ?? null));
		if (copy) {
			selected = copy.id;
			toasts.success(`Duplicated as “${copy.title}”`);
		} else {
			toasts.success(`Duplicated “${c.title}”`);
		}
	}

	function canDrop(sources: TreeNode[], target: TreeNode) {
		return target.id !== RUBRIC_NODE && !sources.some((s) => s.id === RUBRIC_NODE);
	}

	async function ondrop(sources: TreeNode[], target: TreeNode, position: DropPosition) {
		const moving = sources.map((s) => s.id).filter((id) => id !== RUBRIC_NODE);
		if (!moving.length) return;
		const targetC = live.criteria.find((c) => c.id === target.id);
		if (!targetC) return;
		const newParent = position === 'inside' ? targetC.id : (targetC.parentId ?? null);
		const siblings = childrenOf(live.criteria, newParent).filter((c) => !moving.includes(c.id));
		let at = siblings.length;
		if (position !== 'inside') {
			const ti = siblings.findIndex((c) => c.id === targetC.id);
			at = position === 'before' ? ti : ti + 1;
		}
		const ordered = [
			...siblings.slice(0, at).map((c) => c.id),
			...moving,
			...siblings.slice(at).map((c) => c.id)
		];
		const edits: RubricEdit[] = [];
		ordered.forEach((id, order) => {
			const c = live.criteria.find((x) => x.id === id);
			if (!c) return;
			const patch: { order?: number; parentId?: string | null } = {};
			if (c.order !== order) patch.order = order;
			if ((c.parentId ?? null) !== newParent) patch.parentId = newParent;
			if (Object.keys(patch).length) edits.push({ op: 'update_criterion', criterionId: id, patch });
		});
		if (newParent && !expanded.includes(newParent)) expanded = [...expanded, newParent];
		await saveEdits(live, edits, 'Reordered criteria', { quiet: true });
	}

	// Compilation is asynchronous (202): progress arrives as `criterion` events.
	let compileTimer: ReturnType<typeof setTimeout> | undefined;
	async function compileAll() {
		compilingAll = true;
		clearTimeout(compileTimer);
		compileTimer = setTimeout(() => (compilingAll = false), 300_000);
		try {
			await api.compile(live.id);
			toasts.push(`Compiling ${needCompile || 'all'} criteria… measures update live.`);
		} catch (e) {
			compilingAll = false;
			toasts.danger(`Compile failed: ${errorMessage(e)}`);
		}
	}
	$effect(() => {
		const outstanding = live.criteria.filter(
			(c) =>
				isLeaf(live.criteria, c.id) &&
				(c.compileStatus === 'uncompiled' || c.compileStatus === 'stale')
		).length;
		if (compilingAll && outstanding === 0) {
			compilingAll = false;
			clearTimeout(compileTimer);
			toasts.success('All criteria compiled');
		}
	});
	$effect(() => () => clearTimeout(compileTimer));
</script>

<div class="layout">
	<aside class="tree">
		<Panel title="Criteria" subtitle={`${leafCount} graded · drag to reorder`}>
			{#snippet actions()}
				<Button
					size="sm"
					variant="tonal"
					icon="plus"
					aria-label="Add top-level criterion"
					onclick={() => addCriterion(null)}
				/>
			{/snippet}
			<Toolbar label="Criteria actions">
				<Button
					size="sm"
					variant="outlined"
					icon="sparkles"
					loading={compilingAll}
					disabled={leafCount === 0}
					onclick={compileAll}
				>
					Compile all{needCompile ? ` (${needCompile})` : ''}
				</Button>
			</Toolbar>
			<Tree
				label="Rubric criteria"
				{nodes}
				bind:expanded
				bind:selected
				draggable
				{canDrop}
				{ondrop}
			>
				{#snippet nodeActions(node)}
					{#if node.id !== RUBRIC_NODE}
						<Button
							size="sm"
							variant="minimal"
							icon="copy"
							aria-label={`Duplicate ${node.label}`}
							onclick={() => {
								const c = live.criteria.find((x) => x.id === node.id);
								if (c) void duplicateCriterion(c);
							}}
						/>
						<Button
							size="sm"
							variant="minimal"
							icon="plus"
							aria-label={`Add sub-criterion to ${node.label}`}
							onclick={() => addCriterion(node.id)}
						/>
					{/if}
				{/snippet}
			</Tree>
			{#if live.criteria.length === 0}
				<div class="hint">
					<EmptyState
						icon="list"
						title="No criteria yet"
						description="Add criteria directly, or ask the assistant to draft them from your evaluation context."
					>
						{#snippet actions()}
							<Button
								variant="filled"
								intent="primary"
								icon="plus"
								onclick={() => addCriterion(null)}
							>
								Add criterion
							</Button>
						{/snippet}
					</EmptyState>
				</div>
			{/if}
		</Panel>
	</aside>
	<section class="detail">
		{#if selectedCriterion}
			{#key selectedCriterion.id}
				<CriterionEditor
					criterion={selectedCriterion}
					{live}
					isLeaf={isLeaf(live.criteria, selectedCriterion.id)}
					path={selectedPath}
					ondelete={() => selectedCriterion && removeCriterion(selectedCriterion)}
					onduplicate={() => selectedCriterion && duplicateCriterion(selectedCriterion)}
				/>
			{/key}
		{:else if live.rubric}
			<RubricContextEditor rubric={live.rubric} {live} />
		{/if}
	</section>
</div>

<style>
	.layout {
		display: grid;
		grid-template-columns: minmax(16rem, 22rem) minmax(0, 1fr);
		gap: var(--tr-space-3);
		align-items: start;
	}
	@media (max-width: 760px) {
		.layout {
			grid-template-columns: 1fr;
		}
	}
	.tree {
		position: sticky;
		top: 0;
	}
	.hint {
		padding-top: var(--tr-space-3);
	}
	.detail {
		min-width: 0;
	}
</style>
