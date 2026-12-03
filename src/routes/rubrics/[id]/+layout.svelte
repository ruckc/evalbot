<script lang="ts">
	import {
		Button,
		Drawer,
		EmptyState,
		PageHeader,
		Spinner,
		Tabs,
		Tag,
		toasts
	} from '@ruckc/truss-ui';
	import { MediaQuery } from 'svelte/reactivity';
	import { goto, replaceState } from '$app/navigation';
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import { api, errorMessage } from '#lib/client/api';
	import { leaves } from '#lib/client/criteria';
	import { gradingBlock } from '#lib/client/documents';
	import { queue } from '#lib/client/queue.svelte';
	import type { IntegritySummary } from '#lib/types';
	import ChatPanel from '#lib/components/ChatPanel.svelte';
	import InlineName from '#lib/components/InlineName.svelte';
	import DocumentViewer from '#lib/components/viewer/DocumentViewer.svelte';
	import { viewer } from '#lib/client/viewer.svelte';
	import { saveEdits } from '#lib/client/edits';
	import { RubricLive, setRubricLive } from '#lib/client/live.svelte';
	import type { LayoutProps } from './$types';

	let { children, params }: LayoutProps = $props();

	const live = $derived(new RubricLive(params.id));
	setRubricLive(() => live);

	$effect(() => {
		const l = live;
		l.start();
		return () => l.stop();
	});

	// The document viewer belongs to this rubric: close it when switching rubrics.
	$effect(() => {
		void params.id;
		viewer.close();
	});

	// Deep link: ?viewer=<docId>&file=<fileId>&page=<n> opens the document viewer there
	// (Submissions tab). The params are dropped afterwards so a reload doesn't reopen it.
	$effect(() => {
		const q = page.url.searchParams;
		const id = q.get('viewer');
		if (!id) return;
		const d = live.documents.find((x) => x.id === id);
		if (!d && live.loading) return;
		if (d) {
			const p = Number(q.get('page'));
			viewer.show({
				doc: d,
				fileId: q.get('file') ?? undefined,
				page: Number.isInteger(p) && p > 0 ? p : null,
				quote: q.get('quote')
			});
		}
		const u = new URL(page.url.href);
		for (const k of ['viewer', 'file', 'page', 'quote']) u.searchParams.delete(k);
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- the current (already resolved) URL, minus the viewer params
		void replaceState(u, {});
	});

	// The viewer shows the live copy of its submission, so reviews and rescans reach it.
	const viewerDoc = $derived.by(() => {
		const t = viewer.target?.doc;
		return t ? (live.documents.find((x) => x.id === t.id) ?? t) : undefined;
	});
	const viewerGradeBlock = $derived(
		gradingBlock({
			enabledJudges: (live.matrix?.judges ?? live.judges).filter((j) => j.enabled).length,
			submissions: live.documents.length,
			criteria: leaves(live.matrix?.criteria ?? live.criteria).length
		}) ??
			(viewerDoc && viewerDoc.status !== 'ready' ? 'This submission is not ready yet' : undefined)
	);
	let viewerGrading = $state(false);

	/** "Grade stale cells" after accepting findings in the viewer (same as on the Submissions tab). */
	async function gradeFromViewer(id: string) {
		const d = live.documents.find((x) => x.id === id);
		if (!d || viewerGrading) return;
		viewerGrading = true;
		try {
			await queue.gradeSubmission(live.id, d, true);
		} catch (e) {
			toasts.danger(errorMessage(e));
		} finally {
			viewerGrading = false;
		}
	}

	const narrow = new MediaQuery('max-width: 960px');
	let chatOpen = $state(true);
	let chatOpenNarrow = $state(false);

	const tabs = [
		{ id: 'rubric', label: 'Rubric', icon: 'book' },
		{ id: 'submissions', label: 'Submissions', icon: 'table' },
		{ id: 'history', label: 'History', icon: 'history' }
	];

	const current = $derived.by(() => {
		const r = page.route.id ?? '';
		if (r.endsWith('/submissions') || r.endsWith('/documents') || r.endsWith('/results'))
			return 'submissions';
		if (r.endsWith('/history')) return 'history';
		return 'rubric';
	});

	function hrefFor(tab: string) {
		const id = params.id;
		switch (tab) {
			case 'submissions':
				return resolve('/rubrics/[id]/submissions', { id });
			case 'history':
				return resolve('/rubrics/[id]/history', { id });
			default:
				return resolve('/rubrics/[id]', { id });
		}
	}

	const running = $derived(live.queue.queued + live.queue.running);
	const pendingProposals = $derived(
		Object.values(live.proposals).filter((p) => p.status === 'pending').length
	);

	/** Inline rename: optimistic; saveEdits toasts on failure and we roll back. */
	async function renameRubric(name: string) {
		const l = live;
		const before = l.rubric;
		if (!before) return false;
		l.rubric = { ...before, name };
		const r = await saveEdits(l, [{ op: 'update_rubric', patch: { name } }], 'Rename rubric', {
			quiet: true
		});
		if (!r) {
			if (l.rubric?.name === name) l.rubric = { ...l.rubric, name: before.name };
			return false;
		}
		return true;
	}

	function toggleChat() {
		if (narrow.current) chatOpenNarrow = !chatOpenNarrow;
		else chatOpen = !chatOpen;
	}
</script>

<svelte:head>
	<title>{live.rubric ? `${live.rubric.name} · EvalBot` : 'EvalBot'}</title>
</svelte:head>

{#if live.loading && !live.rubric}
	<div class="center"><Spinner label="Loading rubric" /></div>
{:else if live.error && !live.rubric}
	<div class="center">
		<EmptyState intent="danger" icon="error" title="Could not load rubric" description={live.error}>
			{#snippet actions()}
				<Button icon="refresh" onclick={() => live.loadAll()}>Retry</Button>
				<Button href={resolve('/')} variant="minimal" icon="arrow-left">All rubrics</Button>
			{/snippet}
		</EmptyState>
	</div>
{:else if live.rubric}
	<div class="ws">
		<!-- The heading stays for document structure but is visually replaced by the inline editor. -->
		<PageHeader
			title={live.rubric.name}
			subtitle={live.rubric.description || undefined}
			inset="sm"
			data-title-editable=""
		>
			{#snippet nav()}
				<a class="back" href={resolve('/')}>← Rubrics</a>
			{/snippet}
			{#snippet meta()}
				<span class="name-edit">
					<InlineName
						value={live.rubric?.name ?? ''}
						label="Rubric name"
						variant="title"
						save={renameRubric}
					/>
				</span>
				<Tag size="sm" variant="outlined">v{live.rubric?.version}</Tag>
				{#if running > 0}
					<Tag size="sm" intent="primary" icon="refresh">{running} grading</Tag>
				{/if}
				{#if !live.connected}
					<Tag size="sm" intent="warning" icon="cloud-off">Reconnecting…</Tag>
				{/if}
			{/snippet}
			{#snippet actions()}
				<Button
					variant="minimal"
					icon="download"
					href={api.exportUrl(live.id, 'json')}
					download
					title="Download this rubric as JSON (criteria, levels, assumptions and measures) for re-import"
				>
					Export rubric
				</Button>
				<Button
					variant={(narrow.current ? chatOpenNarrow : chatOpen) ? 'tonal' : 'outlined'}
					icon="chat"
					count={pendingProposals || undefined}
					pressed={narrow.current ? chatOpenNarrow : chatOpen}
					onclick={toggleChat}
				>
					Assistant
				</Button>
			{/snippet}
			{#snippet toolbar()}
				<Tabs
					label="Rubric sections"
					{tabs}
					value={current}
					panel={false}
					collapseLabelBelow={560}
					onchange={(id) => goto(hrefFor(id))}
				/>
			{/snippet}
		</PageHeader>
		<div class="body">
			<div class="content">
				{@render children()}
			</div>
			{#if !narrow.current}
				<Drawer
					modal={false}
					bind:open={chatOpen}
					title="Refinement assistant"
					position="right"
					width="28rem"
					flush
				>
					<ChatPanel />
				</Drawer>
			{/if}
		</div>
	</div>
	{#if narrow.current}
		<Drawer
			bind:open={chatOpenNarrow}
			title="Refinement assistant"
			position="right"
			size="lg"
			flush
		>
			<ChatPanel />
		</Drawer>
	{/if}
{/if}

<DocumentViewer
	bind:open={viewer.open}
	doc={viewerDoc}
	fileId={viewer.target?.fileId}
	page={viewer.target?.page}
	quote={viewer.target?.quote}
	review={viewer.target?.review}
	finding={viewer.target?.finding}
	seq={viewer.seq}
	onreviewed={(id: string, integrity: IntegritySummary) => live.putIntegrity(id, integrity)}
	onregrade={gradeFromViewer}
	regradeBlock={viewerGradeBlock}
	regrading={viewerGrading}
/>

<style>
	.ws {
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
	}
	.body {
		flex: 1;
		min-height: 0;
		display: flex;
	}
	.content {
		flex: 1;
		min-width: 0;
		overflow: auto;
		padding: var(--tr-space-3) var(--tr-space-4);
	}
	.center {
		display: flex;
		justify-content: center;
		padding: var(--tr-space-8);
	}
	/* Visually hide the static heading; the inline editor in `meta` shows the name. */
	.ws :global([data-title-editable]) {
		position: absolute;
		width: 1px;
		height: 1px;
		margin: -1px;
		padding: 0;
		overflow: hidden;
		clip-path: inset(50%);
		white-space: nowrap;
		border: 0;
	}
	.name-edit {
		display: inline-block;
		min-width: 0;
		/* The header is a size container: long names wrap instead of pushing the actions off-screen. */
		max-width: min(48rem, 70cqi);
	}
	.back {
		font-size: var(--tr-text-sm);
		color: var(--tr-on-surface-variant);
		text-decoration: none;
	}
	.back:hover {
		color: var(--tr-primary-text);
	}
</style>
