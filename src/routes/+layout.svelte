<script lang="ts">
	import '@ruckc/truss-ui/styles.css';
	import { DialogHost, Icon, Navbar, NavLink, NavList, Toaster } from '@ruckc/truss-ui';
	import { onDestroy, onMount } from 'svelte';
	import { queue } from '#lib/client/queue.svelte';
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import favicon from '#lib/assets/favicon.svg';
	import type { LayoutProps } from './$types';

	let { children }: LayoutProps = $props();

	const items = $derived([
		{
			label: 'Rubrics',
			href: resolve('/'),
			current: page.route.id === '/' || !!page.route.id?.startsWith('/rubrics')
		},
		{
			label: 'Activity',
			href: resolve('/activity'),
			current: page.route.id === '/activity'
		},
		{ label: 'Settings', href: resolve('/settings'), current: page.route.id === '/settings' }
	]);

	// Pending-work count next to "Activity" (queued + running grading/compile work).
	let release: (() => void) | null = null;
	onMount(() => {
		release = queue.acquire();
	});
	onDestroy(() => release?.());
	const pendingCount = $derived(queue.available ? queue.total : 0);
	const paused = $derived(queue.available && queue.paused);
</script>

<svelte:head>
	<link rel="icon" href={favicon} />
	<title>EvalBot</title>
</svelte:head>

<div class="app">
	<Navbar brandHref={resolve('/')} collapseBelow={640}>
		{#snippet brand()}EvalBot{/snippet}
		{#snippet menu()}
			<NavList label="Main">
				{#each items as it (it.href)}
					<li>
						<NavLink href={it.href} current={it.current}>
							{it.label}
							{#if it.label === 'Activity' && (pendingCount > 0 || paused)}
								<span
									class="count"
									class:paused
									title={paused
										? `Work queue paused${pendingCount ? ` — ${pendingCount} pending` : ''}`
										: `${pendingCount} pending`}
								>
									{#if paused}<Icon name="pause" size={10} /><span class="sr-only">
											Work queue paused{pendingCount ? ',' : ''}
										</span>{/if}{#if pendingCount > 0}{pendingCount}<span class="sr-only">
											pending
										</span>{/if}
								</span>
							{/if}
						</NavLink>
					</li>
				{/each}
			</NavList>
		{/snippet}
	</Navbar>
	<main class="app-main">
		{@render children()}
	</main>
</div>

<Toaster />
<DialogHost />

<style>
	:global(html, body) {
		height: 100%;
		margin: 0;
	}
	.app {
		display: flex;
		flex-direction: column;
		height: 100dvh;
		background: var(--tr-surface);
		color: var(--tr-on-surface);
	}
	.count {
		display: inline-block;
		min-width: 1.25rem;
		margin-inline-start: var(--tr-space-1);
		padding: 0 5px;
		box-sizing: border-box;
		border-radius: 999px;
		background: var(--tr-primary);
		color: var(--tr-on-primary);
		font-size: var(--tr-text-xs);
		font-weight: 600;
		line-height: 1.25rem;
		text-align: center;
		font-variant-numeric: tabular-nums;
	}
	.count.paused {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 2px;
		background: var(--tr-warning);
		color: var(--tr-on-warning, #000);
	}
	.sr-only {
		position: absolute;
		width: 1px;
		height: 1px;
		overflow: hidden;
		clip-path: inset(50%);
		white-space: nowrap;
	}
	.app-main {
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
		overflow: auto;
	}
</style>
