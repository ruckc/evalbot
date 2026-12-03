<script lang="ts">
	// "Add files" to an existing submission: uploads PDFs / Word files / a .zip and lists what was
	// added and skipped per uploaded file. Open by setting `target`; closing sets it back to null.
	import { Button, Callout, Dialog, FileUpload, Text, type UploadItem } from '@ruckc/truss-ui';
	import { untrack } from 'svelte';
	import { api, errorMessage } from '#lib/client/api';
	import { SUBMISSION_ACCEPT, plural } from '#lib/client/documents';
	import { isolate } from '#lib/client/bidi';
	import type { EvalDocument } from '#lib/types';

	let {
		target = $bindable(),
		documents,
		onchange
	}: {
		/** The submission to add files to; null = closed. */
		target: EvalDocument | null;
		/** Current submissions (to diff the skipped list when the server doesn't report it). */
		documents: EvalDocument[];
		/** The server's updated copy of the submission; `added` = files were added. */
		onchange: (doc: EvalDocument, added: boolean) => void;
	} = $props();

	/** The submission as last returned by the server (title, skipped diff). */
	let current = $state<EvalDocument | null>(null);
	let uploads = $state<UploadItem[]>([]);
	let results = $state<
		{ file: string; added: string[]; skipped: { path: string; reason: string }[] }[]
	>([]);

	let lastId: string | null = null;
	$effect(() => {
		const id = target?.id ?? null;
		if (id === lastId) return;
		lastId = id;
		untrack(() => {
			current = target;
			uploads = [];
			results = [];
		});
	});

	const dialog = {
		get open() {
			return !!target;
		},
		set open(v: boolean) {
			if (!v) target = null;
		}
	};

	async function upload(file: File, onProgress: (pct: number) => void, signal: AbortSignal) {
		const t = current;
		if (!t) return { error: 'No submission selected' };
		const now = documents.find((x) => x.id === t.id) ?? t;
		const before = new Set((now.skipped ?? []).map((s) => `${s.path}\u0000${s.reason}`));
		try {
			const r = await api.addDocumentFiles(t.id, [file], onProgress, signal);
			current = r.document;
			const skipped =
				r.skipped ??
				(r.document.skipped ?? []).filter((s) => !before.has(`${s.path}\u0000${s.reason}`));
			results = [
				...results,
				{ file: file.name, added: r.added.map((f) => f.archivePath ?? f.filename), skipped }
			];
			onchange(r.document, r.added.length > 0);
			if (!r.added.length)
				return { error: skipped.length ? 'Nothing added — see below' : 'Nothing was added' };
		} catch (e) {
			return { error: errorMessage(e) };
		}
	}
</script>

<Dialog
	bind:open={dialog.open}
	title={current ? `Add files to ${isolate(current.filename)}` : 'Add files'}
	size="md"
>
	<div class="addbody">
		<Text size="sm" tone="muted">
			PDF or Word (.docx) files, or a .zip of them. They're added after the submission's current
			files; files already in the submission are skipped.
		</Text>
		<FileUpload
			bind:files={uploads}
			accept={SUBMISSION_ACCEPT}
			multiple
			label="Files to add"
			hint="PDF, Word (.docx) or .zip"
			{upload}
		/>
		{#each results as r, i (i)}
			<Callout
				intent={r.added.length ? (r.skipped.length ? 'warning' : 'success') : 'warning'}
				title={`${r.file}: ${plural(r.added.length, 'file')} added${r.skipped.length ? `, ${r.skipped.length} skipped` : ''}`}
			>
				{#if r.added.length}
					<ul class="list">
						{#each r.added as name, j (j)}<li>{name}</li>{/each}
					</ul>
				{/if}
				{#if r.skipped.length}
					<ul class="list">
						{#each r.skipped as s, j (j)}
							<li><code>{s.path}</code> — {s.reason}</li>
						{/each}
					</ul>
				{/if}
			</Callout>
		{/each}
	</div>
	{#snippet footer()}
		<Button variant="filled" onclick={() => (target = null)}>Done</Button>
	{/snippet}
</Dialog>

<style>
	.addbody {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
	}
	.list {
		margin: 0;
		padding-left: var(--tr-space-4);
		font-size: var(--tr-text-sm);
	}
	.list code {
		overflow-wrap: anywhere;
	}
</style>
