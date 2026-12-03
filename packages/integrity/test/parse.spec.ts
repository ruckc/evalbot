// Text extraction with parse limits, and the worker-thread entry (loaded by Node's type stripping).
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import {
	DEFAULT_PARSE_LIMITS,
	extractFileText,
	ParseLimitError,
	type ParseMessage
} from '../src/index.ts';
import { buildDocx, buildPdf, para, textOp } from './fixtures.ts';

const pdf = buildPdf({
	pages: [{ content: textOp('First page text.') }, { content: textOp('Second page text.') }]
});

describe('extractFileText', () => {
	it('extracts PDF pages and .docx pages', async () => {
		const p = await extractFileText('pdf', pdf);
		expect(p.pageBasis).toBe('pdf');
		expect(p.pages.map((x) => x.text.trim())).toEqual(['First page text.', 'Second page text.']);
		const d = await extractFileText('docx', buildDocx({ body: para('Hello Word.') }));
		expect(d.pages[0].text).toContain('Hello Word.');
	});

	it('enforces the page and character caps with a clear message', async () => {
		await expect(
			extractFileText('pdf', pdf, { ...DEFAULT_PARSE_LIMITS, maxPages: 1 })
		).rejects.toThrow(/Too many pages: 2 \(limit 1, EVALBOT_MAX_PARSE_PAGES\)/);
		await expect(
			extractFileText('docx', buildDocx({ body: para('x'.repeat(500)) }), {
				...DEFAULT_PARSE_LIMITS,
				maxChars: 100
			})
		).rejects.toBeInstanceOf(ParseLimitError);
	});
});

describe('worker entry', () => {
	it('extracts and scans one file per message', async () => {
		const w = new Worker(fileURLToPath(new URL('../src/worker.ts', import.meta.url)));
		try {
			const msgs: ParseMessage[] = [];
			await new Promise<void>((resolve, reject) => {
				w.on('error', reject);
				w.on('message', (m: ParseMessage) => {
					msgs.push(m);
					if (m.type === 'done') resolve();
				});
				w.postMessage({
					id: 7,
					kind: 'pdf',
					bytes: pdf,
					limits: DEFAULT_PARSE_LIMITS,
					extract: true,
					scan: true
				});
			});
			expect(msgs.map((m) => m.type)).toEqual(['extracted', 'scanned', 'done']);
			expect(msgs.every((m) => m.id === 7)).toBe(true);
			const scanned = msgs[1] as Extract<ParseMessage, { type: 'scanned' }>;
			expect(scanned.result.pages).toHaveLength(2);
		} finally {
			await w.terminate();
		}
	});
});
