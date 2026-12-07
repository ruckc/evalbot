<script lang="ts">
	// "Too large for some judges": submissions over a judge's document budget are never cut and not
	// graded by that judge. Here the user leaves files (e.g. annexes) out of judging until each fits, or
	// raises the provider's Max document size (Settings → Providers), then grades them.
	import { Button, Callout, Checkbox, Dialog, Tag, Text, toasts } from '@ruckc/truss-ui';
	import { api, errorMessage } from '#lib/client/api';
	import { isolate } from '#lib/client/bidi';
	import { queue } from '#lib/client/queue.svelte';
	import type { SubmissionFit } from '#lib/types';
	import { setFileExcluded } from '#lib/documents.remote';

	let {
		open = $bindable(false),
		rubricId,
		items = $bindable([])
	}: { open?: boolean; rubricId: string; items?: SubmissionFit[] } = $props();

	let busy = $state<string | null>(null);
	let grading = $state(false);

	const fmt = (n: number) => n.toLocaleString('en-US');
	const fits = (s: SubmissionFit) => s.tooLargeFor.length === 0;

	function remoteMessage(e: unknown): string {
		const body =
			e && typeof e === 'object' && 'body' in e ? (e.body as { message?: unknown }) : null;
		return typeof body?.message === 'string' ? body.message : errorMessage(e);
	}

	async function toggle(s: SubmissionFit, fileId: string, judged: boolean) {
		busy = fileId;
		try {
			const next = await setFileExcluded({ documentId: s.documentId, fileId, excluded: !judged });
			// Keep judges the submission no longer exceeds out of the list (only these were held back).
			items = items.map((x) => (x.documentId === s.documentId ? next : x));
		} catch (e) {
			toasts.danger(remoteMessage(e));
		} finally {
			busy = null;
		}
	}

	async function gradeNow() {
		const ids = items.filter(fits).map((s) => s.documentId);
		if (!ids.length) return;
		grading = true;
		try {
			const r = await api.grade(rubricId, { documentIds: ids, onlyStale: true });
			if (r.queued) queue.toastQueued(`Queued ${r.queued} ${r.queued === 1 ? 'cell' : 'cells'}`);
			items = r.tooLarge.length ? r.tooLarge : items.filter((s) => !ids.includes(s.documentId));
			if (!items.length) open = false;
		} catch (e) {
			toasts.danger(errorMessage(e));
		} finally {
			grading = false;
		}
	}
</script>

<Dialog bind:open title="Too large for some judges" size="lg">
	<div class="body">
		<Callout intent="warning">
			These submissions are longer than some judges' document budget. EvalBot never cuts a
			submission, so those judges won't grade them as they are. Leave out files that don't matter
			for grading (annexes, résumés, attachments), or raise the provider's Max document size in
			Settings → Providers.
		</Callout>
		{#each items as s (s.documentId)}
			<section class="sub">
				<div class="head">
					<strong><bdi>{isolate(s.filename)}</bdi></strong>
					<Text as="span" size="sm" tone="muted">{fmt(s.chars)} characters</Text>
					{#if fits(s)}
						<Tag size="sm" intent="success" icon="tick">fits every judge now</Tag>
					{/if}
				</div>
				{#each s.tooLargeFor as t (t.judgeId)}
					<Text size="sm">
						Too large for <strong>{t.label}</strong>: budget {fmt(t.budget)} characters, {fmt(
							s.chars - t.budget
						)} over.
					</Text>
				{/each}
				<div class="files">
					{#each s.files as f (f.id)}
						<Checkbox
							label={f.filename}
							description={`${fmt(f.chars)} characters${f.excluded ? ' · left out of judging' : ''}`}
							checked={!f.excluded}
							disabled={busy !== null}
							oncheckedchange={(v) => void toggle(s, f.id, v)}
						/>
					{/each}
				</div>
			</section>
		{/each}
		<Text size="xs" tone="muted">
			Ticked files are sent to the judges. Changing a file's choice makes that submission's existing
			grades outdated.
		</Text>
	</div>
	{#snippet footer()}
		<Button variant="minimal" onclick={() => (open = false)}>Close</Button>
		<Button
			variant="filled"
			intent="primary"
			icon="play"
			loading={grading}
			disabled={!items.some(fits)}
			onclick={gradeNow}
		>
			Grade the ones that fit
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
	.sub {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-1);
		padding: var(--tr-space-2);
		border: 1px solid var(--tr-outline-variant);
		border-radius: var(--tr-radius-sm);
	}
	.head {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--tr-space-2);
	}
	.files {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-1);
		margin-top: var(--tr-space-1);
	}
</style>
