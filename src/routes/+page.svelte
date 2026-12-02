<script lang="ts">
	import {
		Button,
		Callout,
		Dialog,
		EmptyState,
		FileUpload,
		Input,
		MenuButton,
		Page,
		RelativeTime,
		Spinner,
		Table,
		Tag,
		Text,
		Textarea,
		dialogs,
		toasts
	} from '@ruckc/truss-ui';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { api, errorMessage } from '#lib/client/api';
	import { downloadUrl } from '#lib/client/download';
	import type { PublicJudgeConfig, Rubric } from '#lib/types';

	let rubrics = $state<Rubric[]>([]);
	let judges = $state<PublicJudgeConfig[]>([]);
	let loading = $state(true);
	let loadError = $state<string | null>(null);

	let createOpen = $state(false);
	let creating = $state(false);
	let draft = $state({ name: '', description: '', context: '' });
	let importOpen = $state(false);

	async function load() {
		loading = true;
		loadError = null;
		try {
			[rubrics, judges] = await Promise.all([api.listRubrics(), api.listJudges().catch(() => [])]);
		} catch (e) {
			loadError = errorMessage(e);
		} finally {
			loading = false;
		}
	}
	void load();

	const sorted = $derived(rubrics.toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
	const enabledJudges = $derived(judges.filter((j) => j.enabled).length);

	async function create(e: SubmitEvent) {
		e.preventDefault();
		if (!draft.name.trim()) return;
		creating = true;
		try {
			const r = await api.createRubric({
				name: draft.name.trim(),
				description: draft.description.trim(),
				context: draft.context.trim()
			});
			createOpen = false;
			draft = { name: '', description: '', context: '' };
			await goto(resolve('/rubrics/[id]', { id: r.id }));
		} catch (err) {
			toasts.danger(`Could not create rubric: ${errorMessage(err)}`);
		} finally {
			creating = false;
		}
	}

	async function importFile(file: File) {
		try {
			const json: unknown = JSON.parse(await file.text());
			const r = await api.importRubric(json);
			importOpen = false;
			toasts.success(`Imported “${r.name}”`);
			await goto(resolve('/rubrics/[id]', { id: r.id }));
		} catch (err) {
			return { error: errorMessage(err) };
		}
	}

	async function remove(r: Rubric) {
		const ok = await dialogs.confirm(
			`Delete “${r.name}” with all of its submissions, grades and chat history? This cannot be undone.`,
			{ title: 'Delete rubric', intent: 'danger', okLabel: 'Delete' }
		);
		if (!ok) return;
		try {
			await api.deleteRubric(r.id);
			rubrics = rubrics.filter((x) => x.id !== r.id);
			toasts.success(`Deleted “${r.name}”`);
		} catch (err) {
			toasts.danger(errorMessage(err));
		}
	}
</script>

<Page
	title="Rubrics"
	subtitle="Design a rubric, upload submissions, and grade them with LLM judges"
>
	{#snippet actions()}
		<Button variant="outlined" icon="upload" onclick={() => (importOpen = true)}>
			Import JSON
		</Button>
		<Button variant="filled" intent="primary" icon="plus" onclick={() => (createOpen = true)}>
			New rubric
		</Button>
	{/snippet}

	<div class="stack">
		{#if !loading && enabledJudges === 0}
			<Callout intent="warning" title="No judges configured">
				Grading and the refinement assistant need at least one enabled LLM judge: connect a
				provider, choose which of its models to expose, then create judges from them.
				{#snippet actions()}
					<Button href={resolve('/settings')} variant="tonal" icon="cog">
						Set up judges in Settings
					</Button>
				{/snippet}
			</Callout>
		{/if}

		{#if loading}
			<div class="center"><Spinner label="Loading rubrics" /></div>
		{:else if loadError}
			<EmptyState
				intent="danger"
				icon="error"
				title="Could not load rubrics"
				description={loadError}
			>
				{#snippet actions()}<Button icon="refresh" onclick={load}>Retry</Button>{/snippet}
			</EmptyState>
		{:else if sorted.length === 0}
			<EmptyState
				icon="book"
				title="No rubrics yet"
				description="Create a rubric to describe how submissions should be evaluated, or import one exported from EvalBot."
			>
				{#snippet actions()}
					<Button variant="filled" intent="primary" icon="plus" onclick={() => (createOpen = true)}>
						New rubric
					</Button>
					<Button variant="outlined" icon="upload" onclick={() => (importOpen = true)}>
						Import JSON
					</Button>
				{/snippet}
			</EmptyState>
		{:else}
			<Table
				dense
				hover
				columns={[
					'Name',
					'Description',
					{ header: 'Version', align: 'end', width: '6rem' },
					{ header: 'Updated', width: '10rem' },
					{ header: '', width: '3rem' }
				]}
			>
				{#each sorted as r (r.id)}
					<tr>
						<td><a class="name" href={resolve('/rubrics/[id]', { id: r.id })}>{r.name}</a></td>
						<td><Text tone="muted" size="sm">{r.description || '—'}</Text></td>
						<td class="num"><Tag size="sm" variant="outlined">v{r.version}</Tag></td>
						<td><RelativeTime value={r.updatedAt} /></td>
						<td class="row-actions">
							<MenuButton
								label={`Actions for ${r.name}`}
								icon="more"
								iconOnly
								tooltip="Actions"
								size="sm"
								variant="minimal"
								align="end"
								items={[
									{
										label: 'Export rubric',
										icon: 'download',
										description: 'JSON, re-importable',
										href: api.exportUrl(r.id, 'json'),
										onselect: () => downloadUrl(api.exportUrl(r.id, 'json'))
									},
									{ divider: true },
									{ label: 'Delete', icon: 'trash', danger: true, onselect: () => void remove(r) }
								]}
							/>
						</td>
					</tr>
				{/each}
			</Table>
		{/if}
	</div>
</Page>

<Dialog bind:open={createOpen} title="New rubric" size="md">
	<form id="create-rubric" class="form" onsubmit={create}>
		<Input
			label="Name"
			bind:value={draft.name}
			required
			placeholder="e.g. Spring 2027 applications"
		/>
		<Input label="Description" bind:value={draft.description} placeholder="Optional" />
		<Textarea
			label="Evaluation context"
			hint="Summary of the call or brief, instructions to evaluators, anything that applies to every criterion."
			bind:value={draft.context}
			rows={5}
			autosize
			maxRows={12}
		/>
	</form>
	{#snippet footer()}
		<Button variant="minimal" onclick={() => (createOpen = false)}>Cancel</Button>
		<Button
			variant="filled"
			intent="primary"
			type="submit"
			form="create-rubric"
			loading={creating}
			disabled={!draft.name.trim()}
		>
			Create
		</Button>
	{/snippet}
</Dialog>

<Dialog bind:open={importOpen} title="Import rubric" size="md">
	<div class="form">
		<Text tone="muted" size="sm">
			Upload a rubric JSON file (for example one exported from a rubric's Submissions tab).
		</Text>
		<FileUpload
			accept=".json,application/json"
			multiple={false}
			label="Rubric JSON file"
			upload={(file) => importFile(file)}
		/>
	</div>
</Dialog>

<style>
	.row-actions {
		white-space: nowrap;
	}
	.stack {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-4);
	}
	.center {
		display: flex;
		justify-content: center;
		padding: var(--tr-space-8);
	}
	.form {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-3);
	}
	.name {
		font-weight: 600;
		color: var(--tr-primary-text);
		text-decoration: none;
	}
	.name:hover {
		text-decoration: underline;
	}
	.num {
		text-align: end;
	}
</style>
