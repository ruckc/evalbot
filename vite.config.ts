import { defineConfig } from 'vitest/config';
import adapter from '@sveltejs/adapter-node';
import { sveltekit } from '@sveltejs/kit/vite';

export default defineConfig({
	plugins: [
		sveltekit({
			compilerOptions: {
				// Force runes mode for the project, except for libraries. Can be removed in svelte 6.
				runes: ({ filename }) =>
					filename.split(/[/\\]/).includes('node_modules') ? undefined : true
			},
			adapter: adapter(),
			// New client↔server calls use remote functions (*.remote.ts) instead of /api routes.
			experimental: { remoteFunctions: true }
		})
	],
	optimizeDeps: {
		// Pre-bundling can't load truss-pdf's `pdfjs-dist/build/pdf.worker.min.mjs?url` import (nor its
		// import.meta.glob of the pdf.js data files): serve the package as source.
		exclude: ['@ruckc/truss-pdf']
	},
	test: {
		expect: { requireAssertions: true },
		projects: [
			{
				extends: './vite.config.ts',
				test: {
					name: 'server',
					environment: 'node',
					setupFiles: ['src/lib/server/testing/setup.ts'],
					include: ['src/**/*.{test,spec}.{js,ts}'],
					exclude: ['src/**/*.svelte.{test,spec}.{js,ts}']
				}
			},
			// The integrity detector library (packages/integrity/vitest.config.ts).
			'packages/integrity'
		]
	}
});
