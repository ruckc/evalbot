import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
// The .docx extractor lives in @evalbot/integrity (one extractor for ingest and the scanner).
import { DocxError, estimatedPages, extractDocx, parseXml } from '@evalbot/integrity';
import { makeDocx, makeEncryptedDocx, makeLegacyDoc, p } from './testing/docxFixture';
import { sniffWord, zipLimits } from './zip';

const text = (bytes: Uint8Array) =>
	extractDocx(bytes)
		.pages.map((x) => x.text)
		.join('\n');

const STYLES = `
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Heading1"/></w:style>
<w:style w:type="paragraph" w:styleId="berschrift3"><w:name w:val="heading 3"/></w:style>
<w:style w:type="paragraph" w:styleId="Custom"><w:name w:val="My Section"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="ListBullet"><w:name w:val="List Bullet"/><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style>`;

const NUMBERING = `
<w:abstractNum w:abstractNumId="0">
  <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/></w:lvl>
</w:abstractNum>
<w:abstractNum w:abstractNumId="1">
  <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>
  <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%2)"/></w:lvl>
</w:abstractNum>
<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
<w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>`;

const li = (t: string, numId: number, ilvl = 0) =>
	`<w:p><w:pPr><w:numPr><w:ilvl w:val="${ilvl}"/><w:numId w:val="${numId}"/></w:numPr></w:pPr><w:r><w:t>${t}</w:t></w:r></w:p>`;

describe('extractDocx', () => {
	it('renders headings from styles (Title, heading N, basedOn, outline level, localized ids)', () => {
		const out = text(
			makeDocx({
				body: [
					p('Proposal', 'Title'),
					p('Approach', 'Heading1'),
					p('Staffing', 'Heading2'),
					p('Details', 'berschrift3'),
					p('Custom section', 'Custom'),
					p('Body text.')
				].join(''),
				styles: STYLES
			})
		);
		expect(out).toBe(
			'# Proposal\n# Approach\n## Staffing\n### Details\n## Custom section\nBody text.'
		);
	});

	it('falls back on built-in style ids without a styles part', () => {
		expect(text(makeDocx(p('Intro', 'Heading2') + p('x')))).toBe('## Intro\nx');
	});

	it('renders bullet and numbered lists with nesting and counters', () => {
		const out = text(
			makeDocx({
				body: [
					li('apples', 1),
					li('pears', 1),
					li('first', 2),
					li('sub a', 2, 1),
					li('sub b', 2, 1),
					li('second', 2),
					li('sub again', 2, 1),
					p('via style', 'ListBullet')
				].join(''),
				styles: STYLES,
				numbering: NUMBERING
			})
		);
		expect(out).toBe(
			[
				'- apples',
				'- pears',
				'1. first',
				'  a) sub a',
				'  b) sub b',
				'2. second',
				'  a) sub again',
				'- via style'
			].join('\n')
		);
	});

	it('renders tables one row per line, cells joined with |', () => {
		const cell = (t: string) => `<w:tc><w:tcPr/>${p(t)}</w:tc>`;
		const row = (...cells: string[]) => `<w:tr>${cells.map(cell).join('')}</w:tr>`;
		const out = text(
			makeDocx(
				p('Before') +
					`<w:tbl><w:tblPr/><w:tblGrid/>${row('Item', 'Qty', 'Price')}${row('Widget', '2', '$10')}${row('', '', '')}</w:tbl>` +
					p('After')
			)
		);
		expect(out).toBe('Before\nItem | Qty | Price\nWidget | 2 | $10\nAfter');
	});

	it('handles tabs, breaks, symbols, hyphens, text boxes and hidden text', () => {
		const body =
			'<w:p><w:r><w:t>A</w:t><w:tab/><w:t>B</w:t><w:br/><w:t>C</w:t><w:cr/><w:t>D</w:t>' +
			'<w:noBreakHyphen/><w:t>E</w:t><w:softHyphen/><w:sym w:font="Symbol" w:char="F0B7"/><w:sym w:char="2713"/></w:r>' +
			'<w:r><w:rPr><w:vanish/></w:rPr><w:t>HIDDEN</w:t></w:r>' +
			'<w:r><w:drawing><wp:anchor xmlns:wp="urn:wp"><w:txbxContent>' +
			p('Boxed text') +
			'</w:txbxContent></wp:anchor></w:drawing></w:r></w:p>';
		expect(text(makeDocx(body))).toBe('A\tB\nC\nD-E•✓\nBoxed text');
	});

	it('takes only the Choice of mc:AlternateContent (no duplicated text boxes)', () => {
		const mc = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
		const body = `<w:p><w:r><mc:AlternateContent xmlns:mc="${mc}"><mc:Choice Requires="wps"><w:drawing><w:txbxContent>${p('box')}</w:txbxContent></w:drawing></mc:Choice><mc:Fallback><w:pict><w:txbxContent>${p('box')}</w:txbxContent></w:pict></mc:Fallback></mc:AlternateContent></w:r></w:p>`;
		expect(text(makeDocx(body))).toBe('box');
	});

	it('accepts tracked insertions, drops deletions, keeps field results but not instructions', () => {
		const body =
			'<w:p><w:r><w:t xml:space="preserve">The price is </w:t></w:r>' +
			'<w:del w:id="1" w:author="x"><w:r><w:delText>$100</w:delText></w:r></w:del>' +
			'<w:ins w:id="2" w:author="x"><w:r><w:t>$90</w:t></w:r></w:ins>' +
			'<w:r><w:t xml:space="preserve"> (see </w:t></w:r>' +
			'<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> REF _Ref1 \\h </w:instrText></w:r>' +
			'<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>Table 2</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>' +
			'<w:fldSimple w:instr=" PAGE "><w:r><w:t>7</w:t></w:r></w:fldSimple>' +
			'<w:r><w:t>).</w:t></w:r></w:p>';
		expect(text(makeDocx(body))).toBe('The price is $90 (see Table 27).');
	});

	it('appends referenced footnotes and endnotes with their numbers', () => {
		const ref = (kind: string, id: number) => `<w:r><w:${kind}Reference w:id="${id}"/></w:r>`;
		const note = (kind: string, id: number, t: string) =>
			`<w:${kind} w:id="${id}"><w:p><w:r><w:${kind}Ref/></w:r><w:r><w:t xml:space="preserve"> ${t}</w:t></w:r></w:p></w:${kind}>`;
		const out = text(
			makeDocx({
				body:
					`<w:p><w:r><w:t>Claim</w:t></w:r>${ref('footnote', 7)}<w:r><w:t xml:space="preserve"> and more</w:t></w:r>${ref('footnote', 3)}${ref('endnote', 2)}</w:p>` +
					`<w:p>${ref('footnote', 7)}</w:p>`,
				footnotes: note('footnote', 3, 'Second source.') + note('footnote', 7, 'First source.'),
				endnotes: note('endnote', 2, 'An endnote.')
			})
		);
		expect(out).toBe(
			'Claim[1] and more[2][i]\n[1]\n# Footnotes\n[1] First source.\n[2] Second source.\n# Endnotes\n[i] An endnote.'
		);
	});

	it("splits pages at rendered/explicit page breaks → pageBasis 'rendered'", () => {
		const body =
			p('Page one text') +
			'<w:p><w:r><w:lastRenderedPageBreak/><w:t>Page two</w:t></w:r></w:p>' +
			'<w:p><w:r><w:t>still two</w:t><w:br w:type="page"/></w:r></w:p>' +
			// a rendered break right after an explicit one is the same page boundary
			'<w:p><w:r><w:lastRenderedPageBreak/><w:t>Page three</w:t></w:r></w:p>' +
			'<w:p><w:pPr><w:pageBreakBefore/></w:pPr><w:r><w:t>Page four</w:t></w:r></w:p>';
		const out = extractDocx(makeDocx(body));
		expect(out.pageBasis).toBe('rendered');
		expect(out.pages).toEqual([
			{ page: 1, text: 'Page one text' },
			{ page: 2, text: 'Page two\nstill two' },
			{ page: 3, text: 'Page three' },
			{ page: 4, text: 'Page four' }
		]);
	});

	it('moves a page break inside a table row before that row', () => {
		const out = extractDocx(
			makeDocx(
				`<w:tbl><w:tr><w:tc>${p('a')}</w:tc><w:tc>${p('b')}</w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:lastRenderedPageBreak/><w:t>c</w:t></w:r></w:p></w:tc><w:tc>${p('d')}</w:tc></w:tr></w:tbl>`
			)
		);
		expect(out.pages.map((x) => x.text)).toEqual(['a | b', 'c | d']);
	});

	it("chunks text without page markers into ~3,000-character pages → 'estimated'", () => {
		const para = 'x'.repeat(1000);
		const out = extractDocx(makeDocx(Array.from({ length: 7 }, () => p(para)).join('')));
		expect(out.pageBasis).toBe('estimated');
		expect(out.pages.map((x) => x.text.length)).toEqual([2001, 2001, 2001, 1000]);
		expect(estimatedPages(['a'.repeat(7000)], 3000).map((x) => x.length)).toEqual([
			3000, 3000, 1000
		]);
		expect(extractDocx(makeDocx('')).pages).toEqual([{ page: 1, text: '' }]);
	});

	it('rejects encrypted, macro-enabled, legacy and non-Word input', () => {
		expect(() => extractDocx(makeEncryptedDocx())).toThrow(/password-protected \.docx/);
		expect(() => extractDocx(makeLegacyDoc())).toThrow(/legacy \.doc — save as \.docx or PDF/);
		const docm = makeDocx({
			body: p('macro'),
			mainContentType: 'application/vnd.ms-word.document.macroEnabled.main+xml'
		});
		expect(() => extractDocx(docm)).toThrow(/macro-enabled documents aren't accepted/);
		expect(() => extractDocx(zipSync({ 'a.pdf': strToU8('%PDF-1') }))).toThrow(DocxError);
		expect(sniffWord(makeDocx(p('x')))).toBe('docx');
		expect(sniffWord(zipSync({ 'a.txt': strToU8('x') }))).toBeNull();
	});

	it('refuses DOCTYPE / entity declarations (XXE, billion laughs)', () => {
		const xml = `<?xml version="1.0"?><!DOCTYPE d [<!ENTITY x "boom">]><w:document xmlns:w="u">&x;</w:document>`;
		expect(() => parseXml(xml)).toThrow(/DOCTYPE/);
		const bytes = zipSync({
			'[Content_Types].xml': strToU8(
				'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
			),
			'word/document.xml': strToU8(
				'<?xml version="1.0"?><!DOCTYPE w:document SYSTEM "file:///etc/passwd"><w:document/>'
			)
		});
		expect(() => extractDocx(bytes)).toThrow(/DOCTYPE/);
	});

	it('applies the zip-bomb guards to the package parts', () => {
		const big = makeDocx(p('y'.repeat(50_000)));
		expect(() => extractDocx(big, { ...zipLimits(), ratioMinBytes: 1000, maxRatio: 5 })).toThrow(
			/compression ratio/
		);
		expect(() => extractDocx(big, { ...zipLimits(), maxEntryBytes: 1000 })).toThrow(/larger than/);
	});
});
