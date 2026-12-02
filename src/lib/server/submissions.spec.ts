// Word (.docx) ingest, retained sources, reprocessing, adding/removing files, content-hash staleness.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import type { EvalDocument } from '#lib/types';
import { closeDb, documentUploadDir, resolveStoragePath } from './db';
import { documentContentHash } from './hash';
import * as repo from './repo';
import { buildMatrix, isGradeStale } from './scoring';
import {
	addFilesToDocument,
	deleteFileFromDocument,
	ingestUpload,
	prepareAddition,
	prepareUpload,
	reprocessDocument,
	UploadRejected
} from './pdf';
import { makePdf } from './testing/pdfFixture';
import { makeDocx, makeEncryptedDocx, makeLegacyDoc, p } from './testing/docxFixture';

let dir: string;
beforeAll(() => {
	closeDb();
	dir = mkdtempSync(join(tmpdir(), 'evalbot-sub-'));
	process.env.EVALBOT_DATA_DIR = dir;
});
afterAll(() => {
	closeDb();
	rmSync(dir, { recursive: true, force: true });
});

const docx = (...paras: string[]) => makeDocx(paras.map((t) => p(t)).join(''));
const rubric = (name: string) => repo.createRubric({ name });

/** A rubric with one leaf criterion and one judge, plus a done grade for `doc` at its current hash. */
function gradeOf(doc: EvalDocument) {
	const prov = repo.createProvider({
		label: `P-${doc.id.slice(0, 4)}`,
		kind: 'anthropic',
		apiKey: 'k',
		exposedModels: ['m']
	});
	const judge = repo.createJudge({ label: 'J', providerId: prov.id, model: 'm' });
	const c = repo.applyEdits(doc.rubricId, [{ op: 'add_criterion', criterion: { title: 'C' } }], {
		summary: 'add',
		source: 'editor'
	}).criteria[0];
	const t = new Date().toISOString();
	repo.upsertGrade({
		id: `g-${doc.id}`,
		rubricId: doc.rubricId,
		documentId: doc.id,
		criterionId: c.id,
		judgeId: judge.id,
		criterionHash: c.hash,
		judgeHash: judge.configHash,
		documentHash: repo.getDocument(doc.id)!.contentHash,
		rubricVersion: 1,
		status: 'done',
		measureResults: [],
		score: 2,
		normalized: 0.5,
		confidence: 1,
		summary: '',
		error: null,
		durationMs: 1,
		createdAt: t,
		updatedAt: t
	});
	const stale = () => {
		const m = buildMatrix(doc.rubricId);
		// other judges from earlier tests are enabled too: look at this judge's grade only
		const g = m.cells
			.find((x) => x.documentId === doc.id)!
			.grades.find((x) => x.judgeId === judge.id)!;
		return isGradeStale(g, c.hash, judge.configHash, repo.getDocument(doc.id)!.contentHash);
	};
	return { judge, criterion: c, stale };
}

describe('.docx uploads', () => {
	it('ingests a direct .docx upload as one Word file', async () => {
		const r = rubric('D1');
		const bytes = docx('Hello from Word', 'Second paragraph');
		const [doc] = await ingestUpload(r.id, 'Response.docx', bytes);
		expect(doc).toMatchObject({
			filename: 'Response.docx',
			source: 'pdf',
			status: 'ready',
			error: null,
			pageCount: 1,
			hasSource: false
		});
		expect(doc.files[0]).toMatchObject({
			kind: 'docx',
			pageBasis: 'estimated',
			archivePath: null,
			pageCount: 1,
			status: 'ready'
		});
		const stored = repo.getDocumentFile(doc.id, doc.files[0].id)!;
		expect(stored.path).toBe(join(documentUploadDir(doc.id), `${doc.files[0].id}.docx`));
		expect(existsSync(stored.path)).toBe(true);
		expect(repo.getDocumentPages(doc.id)[0].text).toBe('Hello from Word\nSecond paragraph');
		expect(doc.contentHash).toBe(documentContentHash([doc.files[0].sha256]));
	});

	it('tells a .docx apart from a plain .zip, whatever the name', () => {
		const word = docx('x');
		expect(prepareUpload('a.docx', word)[0]).toMatchObject({ source: 'pdf' });
		expect(prepareUpload('renamed.zip', word)[0].files[0].kind).toBe('docx');
		// a zip that merely contains Word-looking paths is still a zip
		const fake = zipSync({ 'word/document.xml': strToU8('<x/>'), 'a.pdf': makePdf(['a']) });
		expect(prepareUpload('bundle.zip', fake)[0]).toMatchObject({ source: 'zip' });
		expect(() => prepareUpload('broken.docx', fake)).toThrow(/not a valid Word/);
	});

	it('rejects macro-enabled, password-protected and legacy Word uploads', () => {
		const docm = makeDocx({
			body: p('m'),
			mainContentType: 'application/vnd.ms-word.document.macroEnabled.main+xml'
		});
		expect(() => prepareUpload('m.docm', docm)).toThrow(/macro-enabled documents aren't accepted/);
		expect(() => prepareUpload('s.docx', makeEncryptedDocx())).toThrow(UploadRejected);
		expect(() => prepareUpload('s.docx', makeEncryptedDocx())).toThrow(/password-protected/);
		expect(() => prepareUpload('o.doc', makeLegacyDoc())).toThrow(/legacy \.doc/);
	});

	it('marks an unreadable .docx inside a zip as an errored file', async () => {
		const r = rubric('D2');
		// valid package sniff, but the main part is missing
		const broken = zipSync({
			'[Content_Types].xml': strToU8(
				'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
			)
		});
		const [doc] = await ingestUpload(
			r.id,
			'z.zip',
			zipSync({ 'a.pdf': makePdf(['ok']), 'b.docx': broken })
		);
		expect(doc.status).toBe('ready');
		expect(doc.files.map((f) => [f.kind, f.status])).toEqual([
			['pdf', 'ready'],
			['docx', 'error']
		]);
		expect(doc.files[1].error).toMatch(/missing/);
	});
});

describe('zips with PDFs and .docx files', () => {
	const bundle = () =>
		zipSync({
			'resp/2 - Pricing.docx': docx('Price is fixed'),
			'resp/1 - Technical.pdf': makePdf(['Technical approach']),
			'resp/10 - Appendix.pdf': makePdf(['Appendix']),
			'resp/old.doc': strToU8('x'),
			'resp/sheet.xlsx': strToU8('x')
		});

	it('ingests both kinds in natural order and retains the archive', async () => {
		const r = rubric('Z1');
		const zip = bundle();
		const [doc] = await ingestUpload(r.id, 'Acme.zip', zip);
		expect(doc.files.map((f) => [f.filename, f.kind, f.pageBasis, f.order])).toEqual([
			['1 - Technical.pdf', 'pdf', 'pdf', 0],
			['2 - Pricing.docx', 'docx', 'estimated', 1],
			['10 - Appendix.pdf', 'pdf', 'pdf', 2]
		]);
		expect(doc.skipped.map((s) => s.path).sort()).toEqual(['resp/old.doc', 'resp/sheet.xlsx']);
		expect(doc.hasSource).toBe(true);
		expect(existsSync(join(documentUploadDir(doc.id), 'source.zip'))).toBe(true);
		expect(doc.contentHash).toBe(documentContentHash(doc.files.map((f) => f.sha256)));
		expect(repo.getDocumentPages(doc.id).map((x) => `${x.fileName}#${x.page}`)).toEqual([
			'1 - Technical.pdf#1',
			'2 - Pricing.docx#1',
			'10 - Appendix.pdf#1'
		]);
	});

	it('split mode stores the archive once and every submission references it', async () => {
		const r = rubric('Z2');
		const docs = await ingestUpload(r.id, 'Acme.zip', bundle(), { zipMode: 'split' });
		expect(docs.map((d) => [d.filename, d.files[0].kind, d.hasSource])).toEqual([
			['1 - Technical.pdf', 'pdf', true],
			['2 - Pricing.docx', 'docx', true],
			['10 - Appendix.pdf', 'pdf', true]
		]);
		expect(existsSync(join(documentUploadDir(docs[0].id), 'source.zip'))).toBe(true);
		expect(existsSync(join(documentUploadDir(docs[1].id), 'source.zip'))).toBe(false);
		expect(repo.getDocumentSourcePath(docs[2].id)).toBe(
			join(documentUploadDir(docs[0].id), 'source.zip')
		);
	});
});

describe('reprocess', () => {
	/** Make a submission look like it was uploaded before .docx support: drop the .docx, list it as skipped. */
	async function legacyLike(name: string) {
		const r = rubric(name);
		const [doc] = await ingestUpload(
			r.id,
			'Acme.zip',
			zipSync({
				'a.pdf': makePdf(['Alpha']),
				'notes.docx': docx('Notes in Word'),
				'sheet.xlsx': strToU8('x')
			})
		);
		const word = doc.files.find((f) => f.kind === 'docx')!;
		repo.deleteDocumentFile(doc.id, word.id);
		repo.updateDocument(doc.id, {
			skipped: [
				{ path: 'notes.docx', reason: ".docx files aren't supported yet; export to PDF" },
				{ path: 'sheet.xlsx', reason: ".xlsx files aren't supported yet; export to PDF" }
			]
		});
		return repo.getDocument(doc.id)!;
	}

	it('ingests entries that are supported now, updates skipped and makes grades stale', async () => {
		const doc = await legacyLike('R1');
		const { stale } = gradeOf(doc);
		expect(stale()).toBe(false);
		const before = doc.contentHash;
		const res = await reprocessDocument(doc.id);
		expect(res.added.map((f) => [f.filename, f.archivePath, f.kind, f.order])).toEqual([
			['notes.docx', 'notes.docx', 'docx', 1]
		]);
		expect(res.stillSkipped).toBe(1);
		expect(res.document.skipped).toEqual([
			{ path: 'sheet.xlsx', reason: ".xlsx files aren't supported; export to PDF" }
		]);
		expect(res.document.files).toHaveLength(2);
		expect(res.document.pageCount).toBe(2);
		expect(res.document.contentHash).not.toBe(before);
		expect(stale()).toBe(true);
		expect(repo.getDocumentPages(doc.id).at(-1)!.text).toBe('Notes in Word');
		// nothing new the second time
		const again = await reprocessDocument(doc.id);
		expect(again.added).toEqual([]);
		expect(again.document.contentHash).toBe(res.document.contentHash);
	});

	it('409 when the original archive was not kept', async () => {
		const r = rubric('R2');
		const [doc] = await ingestUpload(r.id, 'a.pdf', makePdf(['x']));
		const err = await reprocessDocument(doc.id).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(repo.RepoError);
		expect((err as repo.RepoError).status).toBe(409);
		expect((err as repo.RepoError).message).toMatch(/original archive wasn't kept/);
	});

	it('split mode: only this submission’s skipped entries; deleting the owner keeps the archive', async () => {
		const r = rubric('R3');
		const docs = await ingestUpload(
			r.id,
			'Acme.zip',
			zipSync({
				'a.pdf': makePdf(['A']),
				'b.pdf': makePdf(['B']),
				'c.docx': docx('C words'),
				'd.xlsx': strToU8('x')
			}),
			{ zipMode: 'split' }
		);
		const [a, b, c] = docs;
		// pretend c.docx was skipped at upload time
		repo.deleteDocument(c.id);
		repo.updateDocument(a.id, {
			skipped: [...a.skipped, { path: 'c.docx', reason: 'old reason' }]
		});
		const rb = await reprocessDocument(b.id);
		expect(rb.added).toEqual([]);
		expect(rb.document.files).toHaveLength(1);
		const ra = await reprocessDocument(a.id);
		expect(ra.added.map((f) => f.archivePath)).toEqual(['c.docx']);
		expect(ra.document.skipped.map((s) => s.path)).toEqual(['d.xlsx']);

		// deleting the submission whose directory holds the archive moves it to a sibling
		repo.deleteDocument(a.id);
		expect(existsSync(documentUploadDir(a.id))).toBe(false);
		const bb = repo.getDocument(b.id)!;
		expect(bb.hasSource).toBe(true);
		expect(repo.getDocumentSourcePath(b.id)).toBe(join(documentUploadDir(b.id), 'source.zip'));
		expect((await reprocessDocument(b.id)).added).toEqual([]);
		repo.deleteDocument(b.id);
		expect(existsSync(documentUploadDir(b.id))).toBe(false);
	});
});

describe('add / delete files', () => {
	it('appends new files, skips duplicates, and makes grades stale', async () => {
		const r = rubric('A1');
		const pdf = makePdf(['Original']);
		const [doc] = await ingestUpload(r.id, 'main.pdf', pdf);
		const { stale } = gradeOf(doc);
		expect(stale()).toBe(false);
		const res = await addFilesToDocument(doc.id, [
			prepareAddition('extra.docx', docx('Extra words')),
			prepareAddition('copy.pdf', pdf),
			prepareAddition(
				'more.zip',
				zipSync({ 'main.pdf': makePdf(['Other']), 'x.txt': strToU8('t') })
			)
		]);
		expect(res.added.map((f) => [f.filename, f.kind, f.order])).toEqual([
			['extra.docx', 'docx', 1],
			['main (2).pdf', 'pdf', 2]
		]);
		expect(res.skipped.map((s) => s.path).sort()).toEqual(['copy.pdf', 'x.txt']);
		expect(res.skipped.find((s) => s.path === 'copy.pdf')!.reason).toMatch(
			/duplicate: same content as "main.pdf"/
		);
		expect(res.document.files).toHaveLength(3);
		expect(res.document.pageCount).toBe(3);
		expect(res.document.contentHash).toBe(
			documentContentHash(res.document.files.map((f) => f.sha256))
		);
		expect(stale()).toBe(true);
		// the grade row is kept
		expect(repo.listGrades(r.id)).toHaveLength(1);
		expect(() => prepareAddition('a.txt', strToU8('x'))).toThrow(UploadRejected);
	});

	it('removes one file (never the last) and its stored upload', async () => {
		const r = rubric('A2');
		const [doc] = await ingestUpload(
			r.id,
			'two.zip',
			zipSync({ 'a.pdf': makePdf(['A']), 'b.docx': docx('B') })
		);
		const { stale } = gradeOf(doc);
		const path = repo.getDocumentFile(doc.id, doc.files[1].id)!.path;
		expect(existsSync(path)).toBe(true);
		const after = await deleteFileFromDocument(doc.id, doc.files[1].id);
		expect(after.files.map((f) => f.filename)).toEqual(['a.pdf']);
		expect(after.pageCount).toBe(1);
		expect(existsSync(path)).toBe(false);
		expect(stale()).toBe(true);
		// the retained archive is untouched
		expect(existsSync(resolveStoragePath(`uploads/${doc.id}/source.zip`))).toBe(true);
		await expect(deleteFileFromDocument(doc.id, doc.files[0].id)).rejects.toMatchObject({
			status: 409
		});
	});
});

describe('isGradeStale (content hash)', () => {
	it('compares documentHash only when the document hash is given', () => {
		const g = { criterionHash: 'c', judgeHash: 'j', documentHash: 'd1' };
		expect(isGradeStale(g, 'c', 'j')).toBe(false);
		expect(isGradeStale(g, 'c', 'j', 'd1')).toBe(false);
		expect(isGradeStale(g, 'c', 'j', 'd2')).toBe(true);
		expect(isGradeStale({ criterionHash: 'c', judgeHash: 'j' }, 'c', 'j', 'd1')).toBe(true);
	});
});
