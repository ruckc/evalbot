<script lang="ts">
	import '@ruckc/truss-ui/styles.css';
	import { DialogHost, Navbar, NavList, Toaster } from '@ruckc/truss-ui';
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
</script>

<svelte:head>
	<link rel="icon" href={favicon} />
	<title>EvalBot</title>
</svelte:head>

<div class="app">
	<Navbar brandHref={resolve('/')} collapseBelow={640}>
		{#snippet brand()}EvalBot{/snippet}
		{#snippet menu()}<NavList label="Main" {items} />{/snippet}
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
	.app-main {
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
		overflow: auto;
	}
</style>
