<!--
	Markdown written by a model (judge rationales and summaries, assistant replies, proposal rationales).
	A submission can steer model output, so: images are never loaded or linked (shown as "[image: alt]"),
	only http/https/mailto links are kept and open in a new tab with rel="noopener noreferrer nofollow",
	and everything else is plain text (truss-markdown never injects HTML).
-->
<script lang="ts">
	import { Markdown } from '@ruckc/truss-markdown';
	import { SAFE_LINK_REL, isSafeHref, sanitizeModelMarkdown } from '#lib/client/safe-markdown';

	let {
		text,
		headingOffset = 3,
		class: cls = undefined
	}: {
		text: string | null | undefined;
		headingOffset?: number;
		class?: string;
	} = $props();

	const safe = $derived(sanitizeModelMarkdown(text));
</script>

<Markdown text={safe} {headingOffset} class={cls} {link} />

{#snippet link({ href, children }: { href: string; children: import('svelte').Snippet })}
	{#if isSafeHref(href)}
		<!-- eslint-disable svelte/no-navigation-without-resolve -- external link from model text -->
		<a {href} target="_blank" rel={SAFE_LINK_REL} title={href}>{@render children()}</a>
		<!-- eslint-enable svelte/no-navigation-without-resolve -->
	{:else}
		{@render children()}
	{/if}
{/snippet}
