import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EvalDocument } from '#lib/types';

const { closeDb } = await import('#lib/server/db');
const repo = await import('#lib/server/repo');
const { submissionText } = await import('./documentText');

let dir: string;
let doc: EvalDocument;
const ENV = 'EVALBOT_MAX_DOC_CHARS_OPENAI_COMPATIBLE';
const saved = process.env[ENV];

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), 'evalbot-doctext-'));
	process.env.EVALBOT_DATA_DIR = dir;
	closeDb();
	const local = repo.createProvider({
		label: 'Local',
		kind: 'openai-compatible',
		baseUrl: 'http://127.0.0.1:9',
		exposedModels: ['m'],
		maxConcurrency: 1
	});
	const cloud = repo.createProvider({
		label: 'Cloud',
		kind: 'anthropic',
		exposedModels: ['c'],
		maxConcurrency: 1
	});
	repo.createJudge({ label: 'Local A', providerId: local.id, model: 'm' });
	repo.createJudge({ label: 'Local B', providerId: local.id, model: 'm' });
	repo.createJudge({ label: 'Cloud', providerId: cloud.id, model: 'c' });
	repo.createJudge({ label: 'Off', providerId: local.id, model: 'm', enabled: false });
	const rubric = repo.createRubric({ name: 'R' });
	const d = repo.createDocument({
		rubricId: rubric.id,
		filename: 'v.pdf',
		sizeBytes: 1,
		sha256: 'x'
	});
	const f = repo.addDocumentFile({
		documentId: d.id,
		filename: 'v.pdf',
		order: 0,
		sizeBytes: 1,
		sha256: 'x'
	});
	// Page 1 is a cover image (no text); pages 2–5 have ~1,000 characters each.
	repo.setFilePages(d.id, f.id, [
		{ page: 1, text: '' },
		...[2, 3, 4, 5].map((page) => ({ page, text: `Page ${page} body. `.repeat(70) }))
	]);
	repo.updateDocument(d.id, { status: 'ready', pageCount: 5 });
	doc = repo.getDocument(d.id)!;
});

afterAll(() => {
	if (saved === undefined) delete process.env[ENV];
	else process.env[ENV] = saved;
	closeDb();
	rmSync(dir, { recursive: true, force: true });
});

describe('submission text', () => {
	it('shows extracted vs judge text per page, empty pages included', () => {
		const t = submissionText(doc.id);
		expect(t.pages.map((p) => p.page)).toEqual([1, 2, 3, 4, 5]);
		expect(t.pages[0]).toMatchObject({ extracted: '', judge: '' });
		expect(t.pages[1].judge).toBe(t.pages[1].extracted); // nothing hidden: unchanged
		expect(t.cuts).toEqual([]); // everything fits
	});

	it('names the pages each budget group of enabled judges never sees', () => {
		process.env[ENV] = '2500'; // the empty page 1 plus two ~1,000-character pages fit; 4–5 don't
		const t = submissionText(doc.id);
		expect(t.cuts).toHaveLength(1);
		const [cut] = t.cuts;
		expect(cut.judges).toEqual(['Local A', 'Local B']); // not Cloud (bigger budget), not disabled
		expect(cut.maxChars).toBe(2500);
		expect(cut.omitted.map((o) => o.page)).toEqual([4, 5]); // the tail is cut
	});

	it('404s for an unknown submission', () => {
		expect(() => submissionText('nope')).toThrow(/not found/);
	});
});
