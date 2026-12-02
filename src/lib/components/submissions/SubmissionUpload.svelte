<script lang="ts">
	// Drop zone for new submissions (PDF, Word, .zip) with the zip handling choice.
	import {
		FileUpload,
		Icon,
		SegmentedControl,
		Text,
		toasts,
		type UploadItem
	} from '@ruckc/truss-ui';
	import { api, errorMessage, type ZipMode } from '#lib/client/api';
	import { SUBMISSION_ACCEPT, isZipFile } from '#lib/client/documents';
	import { getRubricLive } from '#lib/client/live.svelte';
	import type { EvalDocument } from '#lib/types';

	let {
		compact = false,
		oncreated
	}: {
		compact?: boolean;
		/** New submissions from one uploaded file (e.g. to expand zips with skipped entries). */
		oncreated?: (docs: EvalDocument[]) => void;
	} = $props();

	const getLive = getRubricLive();
	const live = $derived(getLive());

	let uploads = $state<UploadItem[]>([]);
	let zipMode = $state<ZipMode>('single');
	const zipQueued = $derived(uploads.some((u) => isZipFile(u.file)));

	async function upload(file: File, onProgress: (pct: number) => void, signal: AbortSignal) {
		try {
			const created = await api.uploadDocuments(live.id, [file], onProgress, signal, zipMode);
			for (const d of created) live.documents = [...live.documents.filter((x) => x.id !== d.id), d];
			if (!created.length) await live.refreshDocuments();
			live.scheduleResults();
			if (isZipFile(file) && created.length > 1)
				toasts.success(`${file.name}: ${created.length} submissions created`);
			oncreated?.(created);
			// Clear finished items from the list after a moment.
			setTimeout(() => (uploads = uploads.filter((u) => u.status !== 'done')), 2500);
		} catch (e) {
			return { error: errorMessage(e) };
		}
	}
</script>

<div class="upload" class:compact>
	<FileUpload
		bind:files={uploads}
		accept={SUBMISSION_ACCEPT}
		multiple
		label="Submission files"
		hint="PDF, Word (.docx) or .zip — text is extracted per page so judges can cite file and page"
		{upload}
	/>
	<div class="zipmode" class:active={zipQueued}>
		<Icon name="archive" size={14} />
		<span class="ziplabel">Zip files</span>
		<SegmentedControl
			size="sm"
			label="How to treat zip files"
			bind:value={zipMode}
			options={[
				{ value: 'single', label: 'Each zip is one submission' },
				{ value: 'split', label: 'Split files into separate submissions' }
			]}
		/>
		<Text as="span" size="xs" tone="muted">
			{zipMode === 'single'
				? 'All PDF and Word files in a zip are evaluated together, in file-name order, as one submission.'
				: 'Every PDF or Word file in a zip becomes its own submission, graded on its own.'}
		</Text>
	</div>
</div>

<style>
	.upload {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
		min-width: 0;
	}
	.compact :global(.zone) {
		padding: 12px 16px;
	}
	.zipmode {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--tr-space-1) var(--tr-space-2);
		color: var(--tr-on-surface-variant);
		opacity: 0.8;
	}
	.zipmode.active,
	.zipmode:focus-within,
	.zipmode:hover {
		opacity: 1;
	}
	.ziplabel {
		font-size: var(--tr-text-sm);
		font-weight: 600;
	}
</style>
