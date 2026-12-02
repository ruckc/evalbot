<script lang="ts">
	// A name/label edited in place with truss-ui's EditableText (Enter/blur commits, Escape
	// cancels). Trims, ignores unchanged or empty values (reverting the text), and is disabled
	// while `save` runs. `save` does the optimistic update + rollback and returns false on failure;
	// the shown text always follows `value` again once it settles.
	import { EditableText } from '@ruckc/truss-ui';

	let {
		value,
		label,
		save,
		variant = 'cell'
	}: {
		value: string;
		/** Accessible name of the field, e.g. "Provider label". */
		label: string;
		save: (next: string) => Promise<boolean>;
		/** `cell`: bold text in a dense table cell; `title`: page-title typography. */
		variant?: 'cell' | 'title';
	} = $props();

	// Follows the source value (after saves, rollbacks and live updates); EditableText writes drafts.
	let text = $derived(value);
	let saving = $state(false);

	async function confirm(raw: string) {
		const next = raw.trim();
		if (!next || next === value) {
			text = value;
			return;
		}
		text = next;
		saving = true;
		try {
			await save(next);
		} finally {
			saving = false;
			text = value;
		}
	}
</script>

<span class="inline-name" data-variant={variant}>
	<EditableText bind:value={text} {label} disabled={saving} onconfirm={confirm} />
</span>

<style>
	/* No box of its own: EditableText's max-width: 100% then resolves against the cell, not a
	   shrink-to-fit wrapper (which made short labels wrap). */
	.inline-name {
		display: inline;
	}
	.inline-name[data-variant='cell'] {
		font-weight: 600;
	}
	.inline-name[data-variant='title'] {
		font-family: var(--tr-font-display, var(--tr-font-sans));
		font-size: var(--tr-text-title, var(--tr-text-xl));
		font-weight: var(--tr-display-weight, 700);
		line-height: var(--tr-leading-tight, 1.2);
	}
	/* In a shrink-to-fit parent (a header's meta row) a percentage max-width is cyclic and wraps
	   the text early; the caller bounds the width there instead. */
	.inline-name[data-variant='title'] :global(button) {
		max-width: none;
	}
	/* Keep the field inside the cell and the row the same height as the button it replaces. */
	.inline-name :global(input) {
		box-sizing: border-box;
		field-sizing: content;
		width: auto;
		min-width: 10rem;
		max-width: 100%;
		margin: 0;
		font-weight: inherit;
	}
</style>
