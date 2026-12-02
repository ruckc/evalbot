// Test helper: tiny .docx packages built in memory (hand-written WordprocessingML, zipped with fflate).
import { strToU8, zipSync } from 'fflate';

export const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

export interface DocxParts {
	/** Inner XML of <w:body>. */
	body: string;
	/** Inner XML of <w:footnotes> / <w:endnotes> (the separator notes are added). */
	footnotes?: string;
	endnotes?: string;
	/** Inner XML of <w:styles> / <w:numbering>. */
	styles?: string;
	numbering?: string;
	/** Main part content type (default: a normal .docx). */
	mainContentType?: string;
}

const DOCX_MAIN =
	'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';
const ct = (kind: string) =>
	`application/vnd.openxmlformats-officedocument.wordprocessingml.${kind}+xml`;

/** A paragraph of plain text runs; `style` sets w:pStyle. */
export function p(text: string, style?: string): string {
	const pPr = style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : '';
	return `<w:p>${pPr}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
}

export function makeDocx(parts: DocxParts | string): Uint8Array {
	const pp: DocxParts = typeof parts === 'string' ? { body: parts } : parts;
	const ns = `xmlns:w="${W_NS}"`;
	const files: Record<string, Uint8Array> = {};
	const overrides = [
		`<Override PartName="/word/document.xml" ContentType="${pp.mainContentType ?? DOCX_MAIN}"/>`
	];
	files['word/document.xml'] = strToU8(
		`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document ${ns}><w:body>${pp.body}<w:sectPr/></w:body></w:document>`
	);
	const sep = (tag: string) =>
		`<w:${tag} w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:${tag}><w:${tag} w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:${tag}>`;
	if (pp.footnotes != null) {
		files['word/footnotes.xml'] = strToU8(
			`<w:footnotes ${ns}>${sep('footnote')}${pp.footnotes}</w:footnotes>`
		);
		overrides.push(`<Override PartName="/word/footnotes.xml" ContentType="${ct('footnotes')}"/>`);
	}
	if (pp.endnotes != null) {
		files['word/endnotes.xml'] = strToU8(
			`<w:endnotes ${ns}>${sep('endnote')}${pp.endnotes}</w:endnotes>`
		);
		overrides.push(`<Override PartName="/word/endnotes.xml" ContentType="${ct('endnotes')}"/>`);
	}
	if (pp.styles != null) {
		files['word/styles.xml'] = strToU8(`<w:styles ${ns}>${pp.styles}</w:styles>`);
		overrides.push(`<Override PartName="/word/styles.xml" ContentType="${ct('styles')}"/>`);
	}
	if (pp.numbering != null) {
		files['word/numbering.xml'] = strToU8(`<w:numbering ${ns}>${pp.numbering}</w:numbering>`);
		overrides.push(`<Override PartName="/word/numbering.xml" ContentType="${ct('numbering')}"/>`);
	}
	files['[Content_Types].xml'] = strToU8(
		`<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides.join('')}</Types>`
	);
	files['_rels/.rels'] = strToU8(
		`<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`
	);
	return zipSync(files);
}

/** A fake password-protected Office file: an OLE compound file holding an "EncryptedPackage" stream. */
export function makeEncryptedDocx(): Uint8Array {
	const out = new Uint8Array(1024);
	out.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
	const name = 'EncryptedPackage';
	for (let i = 0; i < name.length; i++) out[512 + i * 2] = name.charCodeAt(i);
	return out;
}

/** A fake legacy Word 97–2003 file (an OLE compound file without an EncryptedPackage). */
export function makeLegacyDoc(): Uint8Array {
	const out = new Uint8Array(1024);
	out.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
	const name = 'WordDocument';
	for (let i = 0; i < name.length; i++) out[512 + i * 2] = name.charCodeAt(i);
	return out;
}
