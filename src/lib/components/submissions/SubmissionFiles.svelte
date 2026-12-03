<script lang="ts">
	// Expanded row of a submission: notices (outdated grades, skipped zip entries) and its files in
	// reading order, each with an actions menu.
	import {
		Badge,
		Button,
		Callout,
		MenuButton,
		Tag,
		Text,
		dialogs,
		type MenuEntry
	} from '@ruckc/truss-ui';
	import { api } from '#lib/client/api';
	import { fmtBytes } from '#lib/client/criteria';
	import {
		NO_SOURCE,
		approxPages,
		filesOf,
		kindLabel,
		pageBasisHint,
		plural
	} from '#lib/client/documents';
	import { viewer } from '#lib/client/viewer.svelte';
	import { isolate } from '#lib/client/bidi';
	import { downloadUrl } from '#lib/client/download';
	import type { DocumentFile, EvalDocument } from '#lib/types';

	let {
		doc: d,
		outdated,
		reprocessing = false,
		regrading = false,
		onviewtext,
		onadd,
		onreprocess,
		onregrade,
		onchanged
	}: {
		doc: EvalDocument;
		/** Grades were made on older content and nothing is pending. */
		outdated: boolean;
		reprocessing?: boolean;
		regrading?: boolean;
		onviewtext: (fileId?: string) => void;
		onadd: () => void;
		onreprocess: () => void;
		onregrade: () => void;
		/** A file was removed: the server's updated submission. */
		onchanged: (doc: EvalDocument) => void;
	} = $props();

	const files = $derived(filesOf(d));

	function skippedSummary() {
		const n = d.skipped?.length ?? 0;
		return `${n} file${n === 1 ? ' was' : 's were'} skipped`;
	}

	async function removeFile(f: DocumentFile) {
		await dialogs.confirm(
			`Remove “${isolate(f.filename)}” from “${isolate(d.filename)}”? Judges will no longer see it, and this submission's grades become outdated.`,
			{
				title: 'Remove file',
				intent: 'danger',
				okLabel: 'Remove',
				onconfirm: async () => onchanged(await api.deleteDocumentFile(d.id, f.id))
			}
		);
	}

	function fileMenu(f: DocumentFile): MenuEntry[] {
		const url = api.documentFilePageUrl(d.id, f.id);
		const notReady = f.status !== 'ready';
		const items: MenuEntry[] = [];
		if (f.kind !== 'docx') {
			items.push(
				{
					label: 'Open in viewer',
					icon: 'file',
					disabled: notReady,
					tooltip: notReady ? 'This file could not be processed' : undefined,
					onselect: () => viewer.show({ doc: d, fileId: f.id })
				},
				{ label: 'Open in new tab', icon: 'external-link', href: url, target: '_blank' }
			);
		}
		items.push(
			{
				label: 'Download',
				icon: 'download',
				href: url,
				description: f.kind === 'docx' ? "Word files can't be shown in the browser" : undefined,
				onselect: () => downloadUrl(url, f.filename)
			},
			{
				label: 'View text',
				icon: 'eye',
				disabled: notReady || d.status !== 'ready',
				tooltip: notReady || d.status !== 'ready' ? 'Text is not available yet' : undefined,
				onselect: () => onviewtext(f.id)
			},
			{ divider: true },
			{
				label: 'Remove',
				icon: 'trash',
				danger: true,
				disabled: files.length <= 1 || d.status === 'processing',
				tooltip:
					files.length <= 1
						? 'A submission needs at least one file — delete the submission instead'
						: d.status === 'processing'
							? 'Wait until processing finishes'
							: undefined,
				onselect: () => void removeFile(f)
			}
		);
		return items;
	}
</script>

<div class="files">
	{#if outdated}
		<Callout intent="warning" icon="history" title="This submission's grades are now outdated">
			Its files changed since it was graded. Regrade to bring its results up to date.
			{#snippet actions()}
				<Button
					size="sm"
					variant="tonal"
					intent="primary"
					icon="refresh"
					loading={regrading}
					onclick={onregrade}
				>
					Regrade this submission
				</Button>
			{/snippet}
		</Callout>
	{/if}
	{#if d.skipped?.length}
		<Callout intent="warning" title={skippedSummary()}>
			<ul class="skipped">
				{#each d.skipped as s (s.path + s.reason)}
					<li><code><bdi>{s.path}</bdi></code> — {s.reason}</li>
				{/each}
			</ul>
			{#if !d.hasSource}
				<Text as="p" size="xs" tone="muted" class="nosrc">{NO_SOURCE}</Text>
			{/if}
			{#snippet actions()}
				<Button
					size="sm"
					variant="tonal"
					icon="refresh"
					loading={reprocessing}
					disabled={!d.hasSource || d.status === 'processing'}
					disabledReason={!d.hasSource ? NO_SOURCE : undefined}
					onclick={onreprocess}
				>
					Reprocess skipped files
				</Button>
				<Button
					size="sm"
					variant="minimal"
					icon="file-plus"
					disabled={d.status === 'processing'}
					onclick={onadd}
				>
					Add files
				</Button>
			{/snippet}
		</Callout>
	{/if}
	{#if files.length === 0}
		<Text size="sm" tone="muted">No files in this submission.</Text>
	{:else}
		<ol class="filelist" aria-label={`Files of ${isolate(d.filename)}`}>
			{#each files as f, i (f.id)}
				{@const hint = pageBasisHint(f)}
				<li class="file">
					<span class="ord">{i + 1}</span>
					<div class="fmain">
						<span class="ftitle">
							<Tag
								size="sm"
								variant="outlined"
								intent={f.kind === 'docx' ? 'primary' : 'neutral'}
								title={f.kind === 'docx' ? 'Word document' : 'PDF document'}
							>
								{kindLabel(f)}
							</Tag>
							<span class="fname"><bdi>{f.filename}</bdi></span>
							{#if hint}
								<Tag
									size="sm"
									intent={f.pageBasis === 'estimated' ? 'warning' : 'neutral'}
									icon="info"
									title={hint.tip}
								>
									{hint.label}
								</Tag>
							{/if}
						</span>
						{#if f.archivePath && f.archivePath !== f.filename}
							<Text as="span" size="xs" tone="muted" class="apath"><bdi>{f.archivePath}</bdi></Text>
						{/if}
						{#if f.error}
							<Text as="span" size="xs" tone="danger">{f.error}</Text>
						{/if}
					</div>
					<span class="fmeta">
						{approxPages(f) ? '~' : ''}{plural(f.pageCount, 'page')} · {fmtBytes(f.sizeBytes)}
					</span>
					<Badge status={f.status} statusMap={{ ready: 'success', error: 'danger' }} dot>
						{f.status}
					</Badge>
					<MenuButton
						label={`Actions for ${f.filename}`}
						icon="more"
						iconOnly
						tooltip="Actions"
						size="sm"
						variant="minimal"
						align="end"
						items={fileMenu(f)}
					/>
				</li>
			{/each}
		</ol>
	{/if}
	{#if !d.skipped?.length}
		<div class="subacts">
			<Button
				size="sm"
				variant="tonal"
				icon="file-plus"
				disabled={d.status === 'processing'}
				onclick={onadd}
			>
				Add files
			</Button>
		</div>
	{/if}
</div>

<style>
	.files {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
		padding-block: var(--tr-space-1);
		min-width: 0;
	}
	.skipped {
		margin: 0;
		padding-left: var(--tr-space-4);
		font-size: var(--tr-text-sm);
	}
	.skipped code {
		overflow-wrap: anywhere;
	}
	.files :global(.nosrc) {
		margin: var(--tr-space-1) 0 0;
	}
	.filelist {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
	}
	.file {
		display: grid;
		grid-template-columns: 1.5rem minmax(0, 1fr) auto auto auto;
		align-items: center;
		gap: var(--tr-space-1) var(--tr-space-2);
		padding-block: var(--tr-space-1);
		border-top: 1px solid var(--tr-outline-variant);
	}
	.file:first-child {
		border-top: none;
	}
	.ord {
		color: var(--tr-on-surface-variant);
		font-size: var(--tr-text-xs);
		font-variant-numeric: tabular-nums;
		text-align: end;
	}
	.fmain {
		display: flex;
		flex-direction: column;
		min-width: 0;
		font-size: var(--tr-text-sm);
	}
	.fmain :global(.apath) {
		overflow-wrap: anywhere;
	}
	.ftitle {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--tr-space-1);
		min-width: 0;
	}
	.fname {
		overflow-wrap: anywhere;
		min-width: 0;
	}
	.fmeta {
		font-size: var(--tr-text-xs);
		color: var(--tr-on-surface-variant);
		font-variant-numeric: tabular-nums;
		white-space: nowrap;
	}
	.subacts {
		display: flex;
		flex-wrap: wrap;
		gap: var(--tr-space-1);
	}
	@media (max-width: 720px) {
		.file {
			grid-template-columns: 1.5rem minmax(0, 1fr) auto auto;
		}
		.fmeta {
			grid-column: 2;
			grid-row: 2;
		}
	}
</style>
