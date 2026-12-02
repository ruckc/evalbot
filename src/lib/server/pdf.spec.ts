import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDb, uploadPath } from './db';
import * as repo from './repo';
import { ingestPdf } from './pdf';

/** Build a minimal valid PDF with one text line per page. */
function makePdf(pages: string[]): Uint8Array {
	const objs: string[] = [];
	const n = pages.length;
	const pageIds = pages.map((_, i) => 3 + i * 2);
	objs.push('<< /Type /Catalog /Pages 2 0 R >>');
	objs.push(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${n} >>`);
	const fontId = 3 + n * 2;
	pages.forEach((text, i) => {
		const content = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
		objs.push(
			`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${4 + i * 2} 0 R >>`
		);
		objs.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
	});
	objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
	let out = '%PDF-1.4\n';
	const offsets: number[] = [];
	objs.forEach((o, i) => {
		offsets.push(out.length);
		out += `${i + 1} 0 obj\n${o}\nendobj\n`;
	});
	const xref = out.length;
	out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
	for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
	out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return new TextEncoder().encode(out);
}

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
		const pages = repo.getDocumentPages(doc.id);
		expect(pages[0].text).toContain('Hello page one');
		expect(pages[1]).toMatchObject({ page: 2 });
		expect(existsSync(uploadPath(doc.id))).toBe(true);
		repo.deleteDocument(doc.id);
		expect(existsSync(uploadPath(doc.id))).toBe(false);
	});

	it('marks broken PDFs as error', async () => {
		const r = repo.createRubric({ name: 'Q' });
		const doc = await ingestPdf(r.id, 'bad.pdf', new TextEncoder().encode('%PDF-1.4 garbage'));
		expect(doc.status).toBe('error');
		expect(doc.error).toBeTruthy();
	});
});
