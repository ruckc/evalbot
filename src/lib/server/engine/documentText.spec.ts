import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { EvalDocument } from '#lib/types';

const { closeDb } = await import('#lib/server/db');
const repo = await import('#lib/server/repo');
const { oversizedSubmissions, submissionText } = await import('./documentText');
const { buildGradeRequest, DocumentTooLargeError } = await import('./grade');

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
	repo.applyEdits(rubric.id, [{ op: 'add_criterion', criterion: { title: 'Clarity' } }], {
		summary: 'setup',
		source: 'editor'
	});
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

describe('document budgets (never cut)', () => {
	let big: EvalDocument;
	let annexId: string;
	let localId: string;

	beforeAll(() => {
		delete process.env[ENV];
		localId = repo.listProviders().find((p) => p.label === 'Local')!.id;
		const d = repo.createDocument({
			rubricId: doc.rubricId,
			filename: 'big.zip',
			sizeBytes: 1,
			sha256: 'big'
		});
		const main = repo.addDocumentFile({
			documentId: d.id,
			filename: 'proposal.pdf',
			order: 0,
			sizeBytes: 1,
			sha256: 'main'
		});
		const annex = repo.addDocumentFile({
			documentId: d.id,
			filename: 'annex.pdf',
			order: 1,
			sizeBytes: 1,
			sha256: 'annex'
		});
		annexId = annex.id;
		repo.setFilePages(d.id, main.id, [{ page: 1, text: 'Main proposal text. '.repeat(200) }]);
		repo.setFilePages(d.id, annex.id, [{ page: 1, text: 'Résumé of staff. '.repeat(1000) }]);
		repo.updateDocument(d.id, { status: 'ready', pageCount: 2 });
		repo.refreshContentHash(d.id);
		big = repo.getDocument(d.id)!;
		repo.updateProvider(localId, { maxDocChars: 10_000 }); // ~4,000 + ~17,000 characters: too large
	});

	it('flags submissions over a judge budget, per judge, with per-file sizes', () => {
		const list = oversizedSubmissions(big.rubricId);
		expect(list.map((f) => f.filename)).toEqual(['big.zip']); // v.pdf (~4,000) fits
		const [f] = list;
		expect(f.tooLargeFor.map((t) => [t.label, t.budget])).toEqual([
			['Local A', 10_000],
			['Local B', 10_000]
		]); // the Cloud judge's budget (2.8M) fits it
		expect(f.files.map((x) => [x.filename, x.chars > 10_000])).toEqual([
			['proposal.pdf', false],
			['annex.pdf', true]
		]);
	});

	it('refuses to build a grading request over the budget instead of cutting', () => {
		const judge = repo.listJudges().find((j) => j.label === 'Local A')!;
		const rubric = repo.getRubric(big.rubricId)!;
		const c = { ...repo.listCriteria(big.rubricId)[0] };
		const pages = repo.getJudgeView(big.id).pages;
		expect(() => buildGradeRequest(rubric, c, big, pages, judge)).toThrow(DocumentTooLargeError);
		expect(() => buildGradeRequest(rubric, c, big, pages, judge)).toThrow(/Nothing was sent/);
	});

	it('excluding the annex makes it fit and outdates grades; re-including restores the hash', () => {
		const before = repo.getDocument(big.id)!.contentHash;
		repo.setFileExcluded(big.id, annexId, true);
		const after = repo.getDocument(big.id)!;
		expect(after.contentHash).not.toBe(before);
		expect(after.files.find((f) => f.id === annexId)?.excluded).toBe(true);
		expect(oversizedSubmissions(big.rubricId)).toEqual([]);
		const t = submissionText(big.id);
		expect(t.pages.find((p) => p.fileId === annexId)).toMatchObject({ excluded: true, judge: '' });
		repo.setFileExcluded(big.id, annexId, false);
		expect(repo.getDocument(big.id)!.contentHash).toBe(before);
	});

	it("uses the provider's Max document size before the environment variable", () => {
		process.env[ENV] = '5000000';
		try {
			expect(oversizedSubmissions(big.rubricId)).toHaveLength(1); // provider: 10,000
			repo.updateProvider(localId, { maxDocChars: null });
			expect(oversizedSubmissions(big.rubricId)).toEqual([]); // env: 5,000,000
		} finally {
			delete process.env[ENV];
			repo.updateProvider(localId, { maxDocChars: 10_000 });
		}
	});
});
