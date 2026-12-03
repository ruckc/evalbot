import { defineConfig } from 'vitest/config';

export default defineConfig({
	test: {
		name: 'integrity',
		environment: 'node',
		include: ['test/**/*.spec.ts'],
		expect: { requireAssertions: true },
		testTimeout: 20000
	}
});
