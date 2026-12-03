// Minimal namespace-aware XML → tree parser for the DOCX scanner (saxes, like docx-extract.ts).
// Unlike the extractor's parser it keeps every element (section properties, shading, drawings,
// comment anchors) and the text of every element. A DOCTYPE is rejected (no entity expansion / XXE).
import { SaxesParser, type SaxesTagNS } from 'saxes';
import { DocxError } from './docx-extract.ts';

export interface XNode {
	/** "<prefix>:<local>" with a canonical prefix for known namespaces (see NS), else "*:<local>". */
	name: string;
	/** Attributes by local name (namespace dropped). */
	attrs: Record<string, string>;
	children: XNode[];
	/** Direct character data of this element. */
	text: string;
}

/** Canonical prefixes by namespace URI (transitional and strict OOXML). */
const NS: Record<string, string> = {
	'http://schemas.openxmlformats.org/wordprocessingml/2006/main': 'w',
	'http://purl.oclc.org/ooxml/wordprocessingml/main': 'w',
	'http://schemas.openxmlformats.org/markup-compatibility/2006': 'mc',
	'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing': 'wp',
	'http://purl.oclc.org/ooxml/drawingml/wordprocessingDrawing': 'wp',
	'http://schemas.microsoft.com/office/word/2010/wordprocessingShape': 'wps',
	'http://schemas.openxmlformats.org/drawingml/2006/main': 'a',
	'urn:schemas-microsoft-com:vml': 'v',
	'http://schemas.openxmlformats.org/package/2006/metadata/core-properties': 'cp',
	'http://purl.org/dc/elements/1.1/': 'dc',
	'http://purl.org/dc/terms/': 'dcterms',
	'http://schemas.openxmlformats.org/officeDocument/2006/custom-properties': 'op',
	'http://schemas.openxmlformats.org/officeDocument/2006/extended-properties': 'ep',
	'http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes': 'vt'
};

/**
 * Elements whose content is never displayed and never needed (deleted text, revision records).
 * Field instruction codes (w:instrText) are kept: the scanner checks them, `allText` ignores them.
 */
const SKIP = new Set(['w:del', 'w:delText', 'w:moveFrom', 'w:rPrChange', 'w:pPrChange']);

export function decodeXml(bytes: Uint8Array): string {
	if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
	if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
	return new TextDecoder().decode(bytes);
}

export function parseTree(xml: string, part = 'XML'): XNode {
	const parser = new SaxesParser({ xmlns: true, position: false });
	const root: XNode = { name: '#root', attrs: {}, children: [], text: '' };
	const stack: XNode[] = [root];
	let skipDepth = 0;
	parser.on('doctype', () => {
		throw new DocxError(`${part} declares a DOCTYPE, which is not allowed`);
	});
	parser.on('opentag', (tag: SaxesTagNS) => {
		if (skipDepth) {
			if (!tag.isSelfClosing) skipDepth++;
			return;
		}
		const name = `${NS[tag.uri] ?? '*'}:${tag.local}`;
		if (SKIP.has(name)) {
			if (!tag.isSelfClosing) skipDepth = 1;
			return;
		}
		const attrs: Record<string, string> = {};
		for (const a of Object.values(tag.attributes)) {
			if (a.prefix === 'xmlns' || a.name === 'xmlns') continue;
			attrs[a.local] = a.value;
		}
		const node: XNode = { name, attrs, children: [], text: '' };
		stack.at(-1)!.children.push(node);
		if (!tag.isSelfClosing) stack.push(node);
	});
	parser.on('closetag', (tag) => {
		if (skipDepth) {
			if (!tag.isSelfClosing) skipDepth--;
			return;
		}
		if (!tag.isSelfClosing) stack.pop();
	});
	const onText = (t: string) => {
		if (!skipDepth) stack.at(-1)!.text += t;
	};
	parser.on('text', onText);
	parser.on('cdata', onText);
	parser.on('error', (e) => {
		throw e instanceof DocxError ? e : new DocxError(`${part} is not well-formed: ${e.message}`);
	});
	parser.write(xml).close();
	return root;
}

export const child = (n: XNode | undefined, name: string) =>
	n?.children.find((c) => c.name === name);
export const kids = (n: XNode | undefined, name: string) =>
	n ? n.children.filter((c) => c.name === name) : [];

/** First descendant (depth-first) with this name. */
export function find(n: XNode | undefined, name: string): XNode | undefined {
	if (!n) return undefined;
	for (const c of n.children) {
		if (c.name === name) return c;
		const d = find(c, name);
		if (d) return d;
	}
	return undefined;
}

/**
 * All text below a node (w:t and any other element text, except field instruction codes),
 * paragraphs separated by newlines.
 */
export function allText(n: XNode): string {
	let out = n.text;
	for (const c of n.children) {
		if (c.name === 'w:instrText') continue;
		const t = allText(c);
		if (!t) continue;
		out += c.name === 'w:p' && out && !out.endsWith('\n') ? `\n${t}` : t;
	}
	return out;
}

/** On/off property (w:val absent, "true", "1" or "on" → on). */
export function isOn(n: XNode | undefined): boolean {
	if (!n) return false;
	const v = n.attrs.val;
	return v === undefined || v === 'true' || v === '1' || v === 'on';
}
