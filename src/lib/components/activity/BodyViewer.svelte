<script lang="ts">
	// A captured HTTP body (or extracted model output): pretty JSON with a Raw toggle, a size cap
	// with "Show all", copy and download.
	import { Button, CopyButton, SegmentedControl, Tag, Text } from '@ruckc/truss-ui';
	import { CodeBlock } from '@ruckc/truss-code/lite';
	import { bytes, downloadText, prettyJson } from '#lib/client/payloads';

	/** Bodies above this many characters show only their start until "Show all". */
	const PREVIEW_CHARS = 200_000;

	let {
		text,
		label,
		filename,
		stream = false,
		empty = 'No body',
		maxHeight = '28rem',
		fill = false
	}: {
		text: string | null;
		/** Accessible name of the code region and the copy button. */
		label: string;
		/** Download name without extension. */
		filename: string;
		/** Server-Sent Events text: always shown as-is. */
		stream?: boolean;
		empty?: string;
		maxHeight?: string;
		/** Take the parent's remaining height (a flex column) and scroll the code inside. */
		fill?: boolean;
	} = $props();

	const pretty = $derived(stream ? null : prettyJson(text));
	let mode = $state<'pretty' | 'raw'>('pretty');
	let showAll = $state(false);

	const shown = $derived(pretty !== null && mode === 'pretty' ? pretty : (text ?? ''));
	const isJson = $derived(pretty !== null);
	const cut = $derived(!showAll && shown.length > PREVIEW_CHARS);
	const visible = $derived(cut ? shown.slice(0, PREVIEW_CHARS) : shown);
	const size = $derived(text ? new TextEncoder().encode(text).length : 0);
	const fmt = new Intl.NumberFormat('en');

	function download() {
		downloadText(
			shown,
			`${filename}.${isJson ? 'json' : stream ? 'sse.txt' : 'txt'}`,
			isJson ? 'application/json' : 'text/plain'
		);
	}
</script>

{#if text === null || text === ''}
	<Text tone="muted" size="sm">{empty}</Text>
{:else}
	<div class="viewer" class:fill>
		<div class="bar">
			<div class="left">
				{#if isJson}
					<SegmentedControl
						size="sm"
						label={`${label} format`}
						options={[
							{ value: 'pretty', label: 'Pretty' },
							{ value: 'raw', label: 'Raw' }
						]}
						bind:value={mode}
					/>
				{:else if stream}
					<Tag size="sm" variant="outlined">Event stream</Tag>
				{:else}
					<Tag size="sm" variant="outlined">Text</Tag>
				{/if}
				<Text size="xs" tone="muted">{bytes(size)}</Text>
			</div>
			<div class="right">
				<CopyButton
					text={() => shown}
					label={`Copy ${label.toLowerCase()}`}
					iconOnly
					size="sm"
					variant="minimal"
				/>
				<Button
					size="sm"
					variant="minimal"
					icon="download"
					aria-label={`Download ${label.toLowerCase()}`}
					onclick={download}
				/>
			</div>
		</div>
		<div class="code">
			<CodeBlock
				code={visible}
				language={isJson ? 'json' : 'plaintext'}
				{label}
				wrap
				lineNumbers
				maxHeight={fill ? undefined : maxHeight}
				height={fill ? '100%' : undefined}
			/>
		</div>
		{#if cut}
			<div class="cut">
				<Text size="xs" tone="muted">
					Showing the first {fmt.format(PREVIEW_CHARS)} of {fmt.format(shown.length)} characters.
				</Text>
				<Button size="sm" variant="outlined" onclick={() => (showAll = true)}>Show all</Button>
				<Button size="sm" variant="minimal" icon="download" onclick={download}>Download</Button>
			</div>
		{/if}
	</div>
{/if}

<style>
	.viewer {
		display: flex;
		flex-direction: column;
		gap: var(--tr-space-2);
		min-width: 0;
	}
	.viewer.fill {
		flex: 1;
		min-height: 0;
	}
	.code {
		min-width: 0;
	}
	.fill .code {
		flex: 1;
		min-height: 10rem;
	}
	.bar {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--tr-space-2);
	}
	.left,
	.right {
		display: flex;
		align-items: center;
		gap: var(--tr-space-2);
	}
	.cut {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--tr-space-2);
	}
</style>
