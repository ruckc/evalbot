import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import { closeDb, documentUploadDir, uploadPath } from './db';
import * as repo from './repo';
import { ingestPdf, ingestUpload, prepareUpload, UploadRejected } from './pdf';
import { makePdf } from './testing/pdfFixture';

let dir: string;
beforeAll(() => {
	closeDb();
	dir = mkdtempSync(join(tmpdir(), 'evalbot-pdf-'));
	process.env.EVALBOT_DATA_DIR = dir;
});
afterAll(() => {
	closeDb();
	rmSync(dir, { recursive: true, force: true });
});

describe('ingestPdf', () => {
	it('stores per-page text and the file', async () => {
		const r = repo.createRubric({ name: 'P' });
		const doc = await ingestPdf(r.id, 'p.pdf', makePdf(['Hello page one', 'Second page here']));
		expect(doc.status).toBe('ready');
		expect(doc.pageCount).toBe(2);
		expect(doc.source).toBe('pdf');
		expect(doc.files).toHaveLength(1);
		expect(doc.files[0]).toMatchObject({
			filename: 'p.pdf',
			archivePath: null,
			order: 0,
			pageCount: 2,
			status: 'ready',
			error: null
		});
		const pages = repo.getDocumentPages(doc.id);
		expect(pages[0].text).toContain('Hello page one');
		expect(pages[1]).toMatchObject({ page: 2, fileId: doc.files[0].id, fileName: 'p.pdf' });
		const stored = repo.getDocumentFile(doc.id, doc.files[0].id)!;
		expect(stored.path).toBe(join(documentUploadDir(doc.id), `${doc.files[0].id}.pdf`));
		expect(existsSync(stored.path)).toBe(true);
		repo.deleteDocument(doc.id);
		expect(existsSync(documentUploadDir(doc.id))).toBe(false);
	});

	it('marks broken PDFs as error', async () => {
		const r = repo.createRubric({ name: 'Q' });
		const doc = await ingestPdf(r.id, 'bad.pdf', new TextEncoder().encode('%PDF-1.4 garbage'));
		expect(doc.status).toBe('error');
		expect(doc.error).toBeTruthy();
		expect(doc.files[0]).toMatchObject({ status: 'error' });
	});

	it('flags PDFs without a text layer', async () => {
		const r = repo.createRubric({ name: 'N' });
		const doc = await ingestPdf(r.id, 'scan.pdf', makePdf(['']));
		expect(doc.status).toBe('ready');
		expect(doc.error).toMatch(/No extractable text/);
		expect(doc.files[0].error).toMatch(/No extractable text/);
	});
});

describe('ingestUpload (.zip)', () => {
	const bundle = () =>
		zipSync({
			'response/2 - Pricing.pdf': makePdf(['Total price is fixed', 'Pricing page two']),
			'response/10 - Appendix.pdf': makePdf(['Appendix text']),
			'response/1 - Technical.pdf': makePdf(['Technical approach']),
			'response/notes.docx': strToU8('word'),
			'__MACOSX/response/._1 - Technical.pdf': strToU8('meta')
		});

	it("'single' makes one submission with every PDF in natural order", async () => {
		const r = repo.createRubric({ name: 'Z1' });
		const zip = bundle();
		const [doc, ...rest] = await ingestUpload(r.id, 'Acme Response.zip', zip);
		expect(rest).toHaveLength(0);
		expect(doc).toMatchObject({
			filename: 'Acme Response',
			source: 'zip',
			sizeBytes: zip.byteLength,
			status: 'ready',
			error: null,
			pageCount: 4
		});
		expect(doc.files.map((f) => [f.filename, f.archivePath, f.order, f.pageCount])).toEqual([
			['1 - Technical.pdf', 'response/1 - Technical.pdf', 0, 1],
			['2 - Pricing.pdf', 'response/2 - Pricing.pdf', 1, 2],
			['10 - Appendix.pdf', 'response/10 - Appendix.pdf', 2, 1]
		]);
		expect(doc.skipped.map((x) => x.path).sort()).toEqual([
			'__MACOSX/response/._1 - Technical.pdf',
			'response/notes.docx'
		]);
		expect(doc.skipped.find((x) => x.path.endsWith('.docx'))?.reason).toMatch(/not a valid \.docx/);
		const pages = repo.getDocumentPages(doc.id);
		expect(pages.map((p) => `${p.fileName}#${p.page}`)).toEqual([
			'1 - Technical.pdf#1',
			'2 - Pricing.pdf#1',
			'2 - Pricing.pdf#2',
			'10 - Appendix.pdf#1'
		]);
		expect(repo.getDocument(doc.id)).toEqual(doc);
		for (const f of doc.files)
			expect(existsSync(repo.getDocumentFile(doc.id, f.id)!.path)).toBe(true);
		repo.deleteDocument(doc.id);
		expect(existsSync(documentUploadDir(doc.id))).toBe(false);
		expect(repo.getDocumentPages(doc.id)).toEqual([]);
	});

	it("'split' makes one submission per PDF", async () => {
		const r = repo.createRubric({ name: 'Z2' });
		const docs = await ingestUpload(r.id, 'Acme Response.zip', bundle(), { zipMode: 'split' });
		expect(docs.map((d) => [d.filename, d.source, d.files.length, d.status])).toEqual([
			['1 - Technical.pdf', 'zip', 1, 'ready'],
			['2 - Pricing.pdf', 'zip', 1, 'ready'],
			['10 - Appendix.pdf', 'zip', 1, 'ready']
		]);
		expect(docs[0].skipped).toHaveLength(2);
		expect(docs[1].skipped).toEqual([]);
		expect(docs[1].files[0].archivePath).toBe('response/2 - Pricing.pdf');
		expect(repo.listDocuments(r.id)).toHaveLength(3);
	});

	it('keeps the submission ready when only some files fail to parse', async () => {
		const r = repo.createRubric({ name: 'Z3' });
		const zip = zipSync({ 'a.pdf': makePdf(['Good']), 'b.pdf': strToU8('%PDF-1.4 garbage') });
		const [doc] = await ingestUpload(r.id, 'mixed.zip', zip);
		expect(doc.status).toBe('ready');
		expect(doc.error).toBeNull();
		expect(doc.files.map((f) => f.status)).toEqual(['ready', 'error']);
		expect(doc.files[1].error).toBeTruthy();
		expect(doc.pageCount).toBe(1);
	});

	it('errors when every file fails to parse', async () => {
		const r = repo.createRubric({ name: 'Z4' });
		const zip = zipSync({ 'a.pdf': strToU8('%PDF-1 x'), 'b.pdf': strToU8('%PDF-1 y') });
		const [doc] = await ingestUpload(r.id, 'bad.zip', zip);
		expect(doc.status).toBe('error');
		expect(doc.error).toMatch(/None of the 2 PDFs could be read/);
	});

	it('rejects a zip without PDFs, listing what was skipped', () => {
		const zip = zipSync({ 'a.docx': strToU8('x'), 'b.zip': zipSync({}) });
		try {
			prepareUpload('nothing.zip', zip);
			expect.unreachable();
		} catch (e) {
			expect(e).toBeInstanceOf(UploadRejected);
			expect((e as UploadRejected).message).toBe(
				'nothing.zip contains no PDF or Word (.docx) files'
			);
			expect((e as UploadRejected).skipped).toHaveLength(2);
		}
	});

	it('rejects files that are neither PDF nor zip', () => {
		expect(() => prepareUpload('a.txt', strToU8('hello'))).toThrow(
			/not a PDF, Word \(\.docx\) or \.zip/
		);
	});

	it('stores an error submission for a corrupt or over-limit zip', async () => {
		const r = repo.createRubric({ name: 'Z5' });
		const [doc] = await ingestUpload(r.id, 'broken.zip', strToU8('PK\x03\x04 nope'));
		expect(doc).toMatchObject({ filename: 'broken', source: 'zip', status: 'error', files: [] });
		expect(doc.error).toMatch(/zip/i);
	});

	it('treats a zip of STORED (uncompressed) PDFs as a zip, not a PDF', async () => {
		const r = repo.createRubric({ name: 'Z7' });
		const zip = zipSync(
			{ 'b.pdf': makePdf(['Bee']), 'a.pdf': makePdf(['Ay']), 'c.txt': strToU8('t') },
			{ level: 0 }
		);
		expect(new TextDecoder('latin1').decode(zip.subarray(0, 200))).toContain('%PDF-');
		const [doc] = await ingestUpload(r.id, 'Stored.zip', zip);
		expect(doc).toMatchObject({ filename: 'Stored', source: 'zip', status: 'ready' });
		expect(doc.files.map((f) => f.filename)).toEqual(['a.pdf', 'b.pdf']);
		expect(doc.skipped).toHaveLength(1);
		// split puts the zip's skipped list on the first submission only
		const split = await ingestUpload(r.id, 'Stored.zip', zip, { zipMode: 'split' });
		expect(split.map((d) => d.skipped.length)).toEqual([1, 0]);
	});

	it('disambiguates duplicate file names with their paths', () => {
		const zip = zipSync({
			'a/x.pdf': makePdf(['1']),
			'b/x.pdf': makePdf(['2']),
			'y.pdf': makePdf(['3'])
		});
		const [s] = prepareUpload('d.zip', zip);
		expect(s.files.map((f) => f.filename)).toEqual(['a/x.pdf', 'b/x.pdf', 'y.pdf']);
	});

	it('removes legacy single-file uploads on delete', async () => {
		const r = repo.createRubric({ name: 'Z6' });
		const doc = await ingestPdf(r.id, 'p.pdf', makePdf(['x']));
		const { writeFileSync } = await import('node:fs');
		writeFileSync(uploadPath(doc.id), 'legacy');
		repo.deleteDocument(doc.id);
		expect(existsSync(uploadPath(doc.id))).toBe(false);
	});
});
