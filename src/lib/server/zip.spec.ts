import { strToU8, zipSync, type Zippable } from 'fflate';
import { afterEach, describe, expect, it } from 'vitest';
import { makePdf } from './testing/pdfFixture';
import { makeDocx, makeEncryptedDocx, p } from './testing/docxFixture';
import {
	centralDirectoryFlags,
	isPdfBytes,
	isZipBytes,
	naturalCompare,
	readZip,
	skipReason,
	ZipError,
	zipLimits,
	type ZipLimits
} from './zip';

const limits = (over: Partial<ZipLimits> = {}): ZipLimits => ({ ...zipLimits(), ...over });

/** Set the "encrypted" general-purpose flag on the central-directory entry named `name`. */
function markEncrypted(zip: Uint8Array, name: string): Uint8Array {
	const out = new Uint8Array(zip);
	const dv = new DataView(out.buffer);
	const target = strToU8(name);
	for (let o = 0; o + 46 < out.length; o++) {
		if (dv.getUint32(o, true) !== 0x02014b50) continue;
		const len = dv.getUint16(o + 28, true);
		const fn = out.subarray(o + 46, o + 46 + len);
		if (len === target.length && fn.every((b, i) => b === target[i])) {
			dv.setUint16(o + 8, dv.getUint16(o + 8, true) | 1, true);
			return out;
		}
	}
	throw new Error('entry not found');
}

describe('readZip', () => {
	it('keeps PDFs and .docx files in natural path order and explains every skipped entry', () => {
		const zip = zipSync({
			'Volume 10.pdf': makePdf(['ten']),
			'Volume 2.pdf': makePdf(['two']),
			'vol/Appendix 1.PDF': makePdf(['appendix']),
			'notes.docx': strToU8('word'),
			'Volume 3.docx': makeDocx(p('three')),
			'locked.docx': makeEncryptedDocx(),
			'macro.docm': makeDocx(p('m')),
			'old.doc': strToU8('x'),
			'sheet.xlsx': strToU8('x'),
			'__MACOSX/._Volume 2.pdf': strToU8('meta'),
			'.DS_Store': strToU8('x'),
			'Thumbs.db': strToU8('x'),
			'.hidden/secret.pdf': makePdf(['hidden']),
			'inner.zip': zipSync({ 'a.pdf': makePdf(['a']) }),
			README: strToU8('readme'),
			'fake.pdf': strToU8('not really a pdf'),
			'empty-dir/': new Uint8Array(0)
		});
		const r = readZip(zip, limits());
		expect(r.pdfs.map((p) => [p.path, p.kind])).toEqual([
			['vol/Appendix 1.PDF', 'pdf'],
			['Volume 2.pdf', 'pdf'],
			['Volume 3.docx', 'docx'],
			['Volume 10.pdf', 'pdf']
		]);
		const reasons = Object.fromEntries(r.skipped.map((s) => [s.path, s.reason]));
		expect(reasons['notes.docx']).toBe('not a valid .docx (not a Word document package)');
		expect(reasons['locked.docx']).toMatch(/password-protected \.docx/);
		expect(reasons['macro.docm']).toBe("macro-enabled documents aren't accepted; save as .docx");
		expect(reasons['old.doc']).toBe('legacy .doc — save as .docx or PDF');
		expect(reasons['sheet.xlsx']).toBe(".xlsx files aren't supported; export to PDF");
		expect(reasons['__MACOSX/._Volume 2.pdf']).toMatch(/__MACOSX/);
		expect(reasons['.DS_Store']).toMatch(/hidden or system/);
		expect(reasons['Thumbs.db']).toMatch(/hidden or system/);
		expect(reasons['.hidden/secret.pdf']).toMatch(/hidden or system/);
		expect(reasons['inner.zip']).toMatch(/nested archive/);
		expect(reasons['README']).toMatch(/no file extension/);
		expect(reasons['fake.pdf']).toMatch(/%PDF-/);
		expect(reasons['empty-dir/']).toBeUndefined(); // directories are ignored, not listed
		expect(r.skipped).toHaveLength(12);
	});

	it('skips encrypted entries without inflating them', () => {
		const zip = markEncrypted(
			zipSync({ 'a.pdf': makePdf(['a']), 'locked.pdf': makePdf(['b']) }),
			'locked.pdf'
		);
		expect(centralDirectoryFlags(zip)[1] & 1).toBe(1);
		const r = readZip(zip, limits());
		expect(r.pdfs.map((p) => p.path)).toEqual(['a.pdf']);
		expect(r.skipped).toHaveLength(1);
		expect(r.skipped[0].path).toBe('locked.pdf');
		expect(r.skipped[0].reason).toMatch(/encrypted/);
	});

	it('skips entries over the per-file limit', () => {
		const zip = zipSync({ 'big.pdf': makePdf(['x'.repeat(2000)]), 'ok.pdf': makePdf(['ok']) });
		const r = readZip(zip, limits({ maxEntryBytes: 1500 }));
		expect(r.pdfs.map((p) => p.path)).toEqual(['ok.pdf']);
		expect(r.skipped[0].path).toBe('big.pdf');
		expect(r.skipped[0].reason).toMatch(/limit/);
	});

	it('rejects too many entries, too many PDFs and too many bytes', () => {
		const files: Zippable = {};
		for (let i = 0; i < 5; i++) files[`f${i}.pdf`] = makePdf([`p${i}`]);
		const zip = zipSync(files);
		expect(() => readZip(zip, limits({ maxEntries: 4 }))).toThrow(/5 entries; the limit is 4/);
		expect(() => readZip(zip, limits({ maxPdfs: 3 }))).toThrow(/more than 3 PDF\/\.docx files/);
		expect(() => readZip(zip, limits({ maxTotalBytes: 1000 }))).toThrow(ZipError);
		expect(readZip(zip, limits()).pdfs).toHaveLength(5);
	});

	it('honours env overrides', () => {
		process.env.EVALBOT_MAX_ZIP_PDFS = '1';
		const zip = zipSync({ 'a.pdf': makePdf(['a']), 'b.pdf': makePdf(['b']) });
		expect(() => readZip(zip)).toThrow(/more than 1 PDF\/\.docx files/);
	});
	afterEach(() => {
		delete process.env.EVALBOT_MAX_ZIP_PDFS;
	});

	it('rejects absurd compression ratios (zip bomb guard) before inflating', () => {
		const pdfHeader = strToU8('%PDF-1.4\n');
		const bomb = new Uint8Array(11 * 1024 * 1024);
		bomb.set(pdfHeader);
		const zip = zipSync({ 'bomb.pdf': bomb }, { level: 9 });
		expect(zip.length).toBeLessThan(bomb.length / 200);
		expect(() => readZip(zip, limits())).toThrow(/compression ratio/);
		// same ratio under the 10 MiB threshold is tolerated
		expect(() => readZip(zip, limits({ ratioMinBytes: 12 * 1024 * 1024 }))).not.toThrow();
	});

	it('reports corrupt archives as ZipError', () => {
		const zip = zipSync({ 'a.pdf': makePdf(['a']) });
		expect(() => readZip(zip.subarray(0, zip.length - 30), limits())).toThrow(ZipError);
		expect(() => readZip(strToU8('PK\x03\x04 garbage'), limits())).toThrow(ZipError);
	});
});

describe('helpers', () => {
	it('naturalCompare orders numbers numerically', () => {
		expect(['b/10.pdf', 'a/2.pdf', 'a/10.pdf', 'A/1.pdf'].sort(naturalCompare)).toEqual([
			'A/1.pdf',
			'a/2.pdf',
			'a/10.pdf',
			'b/10.pdf'
		]);
	});
	it('skipReason', () => {
		expect(skipReason('x/y.pdf')).toBeNull();
		expect(skipReason('~$draft.docx')).toMatch(/system/);
		expect(skipReason('a.7z')).toMatch(/nested archive \(\.7z\)/);
	});
	it('isPdfBytes requires the magic at the start (BOM/whitespace tolerated), never a zip', () => {
		expect(isPdfBytes(makePdf(['a']))).toBe(true);
		expect(isPdfBytes(strToU8('\ufeff \n%PDF-1.7'))).toBe(true);
		expect(isPdfBytes(strToU8('junk %PDF-1.7'))).toBe(false);
		expect(isPdfBytes(zipSync({ 'a.pdf': makePdf(['a']) }, { level: 0 }))).toBe(false);
	});
	it('isZipBytes', () => {
		expect(isZipBytes(zipSync({}))).toBe(true);
		expect(isZipBytes(makePdf(['a']))).toBe(false);
	});
});
