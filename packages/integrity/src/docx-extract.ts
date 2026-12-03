// Word (.docx) text extraction: readable text per page from the OOXML package. A copy of EvalBot's
// extractor (src/lib/server/docx.ts): the DOCX scanner derives page numbers and visible text from it,
// so the two must stay identical (the app can import extractDocx from this package instead).
// - The package is a zip: only the needed parts are inflated, with the same guards as uploaded zips.
// - XML is parsed with saxes (no DTD support at all: a DOCTYPE is rejected, so no entity expansion /
//   XXE). Elements are matched by namespace URI (transitional and strict OOXML).
// - Output: headings ("# "), list items ("- " / "1." / "a)"), tables (one row per line, cells joined
//   with " | "), text boxes, tabs/breaks, symbols; tracked changes as "accept all" (insertions kept,
//   deletions dropped); field instructions dropped, field results kept; images skipped; footnotes and
//   endnotes appended at the end with their numbers.
// - Pages: split at w:lastRenderedPageBreak / w:br type="page" / w:pageBreakBefore → 'rendered'; with no
//   such marker, ~3,000-character chunks at paragraph boundaries → 'estimated'.
import { SaxesParser, type SaxesTagNS } from 'saxes';
import {
	DOCM_REASON,
	ENCRYPTED_DOCX_REASON,
	LEGACY_DOC_REASON,
	sniffWord,
	unzipParts,
	WORD_MAIN,
	WORD_TEMPLATE_MAIN,
	ZipError,
	type ZipLimits
} from './zip.ts';

/** The .docx can't be read (→ that file gets status 'error' / the upload is rejected). */
export class DocxError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'DocxError';
	}
}

export interface DocxExtract {
	pages: { page: number; text: string }[];
	pageBasis: 'rendered' | 'estimated';
}

/** Target size of an estimated page, in characters. */
export const ESTIMATED_PAGE_CHARS = 3000;

const W_NS = new Set([
	'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
	'http://purl.oclc.org/ooxml/wordprocessingml/main'
]);
const MC_NS = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
const CT = {
	footnotes: 'application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml',
	endnotes: 'application/vnd.openxmlformats-officedocument.wordprocessingml.endnotes+xml',
	styles: 'application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml',
	numbering: 'application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml'
};

// ---------------------------------------------------------------- XML → small tree

interface XNode {
	/** 'w:<local>' for WordprocessingML, 'mc:<local>' for markup compatibility, else '*:<local>'. */
	name: string;
	/** Attributes by local name (namespace dropped). */
	attrs: Record<string, string>;
	children: XNode[];
	text: string;
}

/** Subtrees never needed for text (dropped while parsing: deletions, field codes, layout props). */
const SKIP = new Set([
	'w:del',
	'w:delText',
	'w:moveFrom',
	'w:instrText',
	'w:sectPr',
	'w:tblPr',
	'w:tblGrid',
	'w:trPr',
	'w:tcPr',
	'w:sdtPr',
	'w:proofErr',
	'w:bookmarkStart',
	'w:bookmarkEnd',
	'w:commentRangeStart',
	'w:commentRangeEnd',
	'w:commentReference',
	'w:rPrChange',
	'w:pPrChange'
]);

function decodeXml(bytes: Uint8Array): string {
	if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
	if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
	return new TextDecoder().decode(bytes);
}

function nodeName(uri: string, local: string): string {
	if (W_NS.has(uri)) return `w:${local}`;
	if (uri === MC_NS) return `mc:${local}`;
	return `*:${local}`;
}

/** Parse XML into a tree, keeping text only inside w:t. DOCTYPE (and so any entity) is rejected. */
export function parseXml(xml: string, part = 'XML'): XNode {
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
		const name = nodeName(tag.uri, tag.local);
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
		if (skipDepth) return;
		const top = stack.at(-1)!;
		if (top.name === 'w:t') top.text += t;
	};
	parser.on('text', onText);
	parser.on('cdata', onText);
	parser.on('error', (e) => {
		throw e instanceof DocxError ? e : new DocxError(`${part} is not well-formed: ${e.message}`);
	});
	parser.write(xml).close();
	return root;
}

const child = (n: XNode | undefined, name: string) => n?.children.find((c) => c.name === name);
const kids = (n: XNode | undefined, name: string) =>
	n ? n.children.filter((c) => c.name === name) : [];
/** On/off property (w:val absent, "true", "1" or "on" → on). */
function isOn(n: XNode | undefined): boolean {
	if (!n) return false;
	const v = n.attrs.val;
	return v === undefined || v === 'true' || v === '1' || v === 'on';
}

// ---------------------------------------------------------------- styles & numbering

interface StyleInfo {
	name: string;
	basedOn: string | null;
	outlineLvl: number | null;
	numId: string | null;
	ilvl: number | null;
}

function readStyles(root: XNode | null): Map<string, StyleInfo> {
	const out = new Map<string, StyleInfo>();
	const styles = root ? child(root, 'w:styles') : undefined;
	for (const s of kids(styles, 'w:style')) {
		if (s.attrs.type && s.attrs.type !== 'paragraph') continue;
		const id = s.attrs.styleId;
		if (!id) continue;
		const pPr = child(s, 'w:pPr');
		const numPr = child(pPr, 'w:numPr');
		const lvl = child(pPr, 'w:outlineLvl')?.attrs.val;
		out.set(id, {
			name: (child(s, 'w:name')?.attrs.val ?? '').toLowerCase(),
			basedOn: child(s, 'w:basedOn')?.attrs.val ?? null,
			outlineLvl: lvl != null && /^\d+$/.test(lvl) ? Number(lvl) : null,
			numId: child(numPr, 'w:numId')?.attrs.val ?? null,
			ilvl: numPr ? Number(child(numPr, 'w:ilvl')?.attrs.val ?? 0) : null
		});
	}
	return out;
}

/** Style and its ancestors (basedOn), nearest first; cycles and deep chains are cut. */
function styleChain(styles: Map<string, StyleInfo>, id: string | null): StyleInfo[] {
	const out: StyleInfo[] = [];
	const seen = new Set<string>();
	while (id && !seen.has(id) && out.length < 20) {
		seen.add(id);
		const s = styles.get(id);
		if (!s) break;
		out.push(s);
		id = s.basedOn;
	}
	return out;
}

/** Heading level 1..6 of a paragraph style ("Title" → 1, "heading N" → N, else its outline level). */
function styleHeading(styles: Map<string, StyleInfo>, id: string | null): number | null {
	if (!id) return null;
	const chain = styleChain(styles, id);
	for (const s of chain) {
		if (s.name === 'title') return 1;
		const m = /^heading (\d)$/.exec(s.name);
		if (m) return Math.min(6, Math.max(1, Number(m[1])));
		if (s.outlineLvl != null && s.outlineLvl < 9) return Math.min(6, s.outlineLvl + 1);
	}
	if (!chain.length) {
		// No styles part: fall back on Word's built-in English style ids.
		if (/^title$/i.test(id)) return 1;
		const m = /^heading(\d)$/i.exec(id);
		if (m) return Math.min(6, Math.max(1, Number(m[1])));
	}
	return null;
}

interface Level {
	fmt: string;
	text: string;
	start: number;
}

interface Numbering {
	/** numId → levels (ilvl → level), with start overrides applied. */
	levels: Map<string, Map<number, Level>>;
	counters: Map<string, Map<number, number>>;
}

function readNumbering(root: XNode | null): Numbering {
	const abstract = new Map<string, Map<number, Level>>();
	const numbering = root ? child(root, 'w:numbering') : undefined;
	for (const a of kids(numbering, 'w:abstractNum')) {
		const lv = new Map<number, Level>();
		for (const l of kids(a, 'w:lvl')) {
			const start = Number(child(l, 'w:start')?.attrs.val ?? 1);
			lv.set(Number(l.attrs.ilvl ?? 0), {
				fmt: child(l, 'w:numFmt')?.attrs.val ?? 'decimal',
				text: child(l, 'w:lvlText')?.attrs.val ?? '',
				start: Number.isFinite(start) ? start : 1
			});
		}
		abstract.set(a.attrs.abstractNumId ?? '', lv);
	}
	const levels = new Map<string, Map<number, Level>>();
	for (const n of kids(numbering, 'w:num')) {
		const base = abstract.get(child(n, 'w:abstractNumId')?.attrs.val ?? '') ?? new Map();
		const lv = new Map<number, Level>([...base].map(([k, v]) => [k, { ...v }]));
		for (const o of kids(n, 'w:lvlOverride')) {
			const i = Number(o.attrs.ilvl ?? 0);
			const so = child(o, 'w:startOverride')?.attrs.val;
			const cur = lv.get(i);
			if (cur && so != null && Number.isFinite(Number(so))) cur.start = Number(so);
		}
		levels.set(n.attrs.numId ?? '', lv);
	}
	return { levels, counters: new Map() };
}

function roman(n: number): string {
	if (n <= 0 || n >= 4000) return String(n);
	const table: [number, string][] = [
		[1000, 'm'],
		[900, 'cm'],
		[500, 'd'],
		[400, 'cd'],
		[100, 'c'],
		[90, 'xc'],
		[50, 'l'],
		[40, 'xl'],
		[10, 'x'],
		[9, 'ix'],
		[5, 'v'],
		[4, 'iv'],
		[1, 'i']
	];
	let out = '';
	for (const [v, s] of table) {
		while (n >= v) {
			out += s;
			n -= v;
		}
	}
	return out;
}

function letters(n: number): string {
	if (n <= 0) return String(n);
	// Word repeats the letter: a..z, aa..zz, aaa..
	const ch = String.fromCharCode(97 + ((n - 1) % 26));
	return ch.repeat(Math.floor((n - 1) / 26) + 1);
}

function formatNumber(n: number, fmt: string): string {
	switch (fmt) {
		case 'lowerLetter':
			return letters(n);
		case 'upperLetter':
			return letters(n).toUpperCase();
		case 'lowerRoman':
			return roman(n);
		case 'upperRoman':
			return roman(n).toUpperCase();
		case 'decimalZero':
			return n < 10 ? `0${n}` : String(n);
		case 'none':
			return '';
		default:
			return String(n);
	}
}

/** Advance the list counter and return the item marker ("- ", "1. ", "a) "…). */
function listMarker(num: Numbering, numId: string, ilvl: number): string {
	const lv = num.levels.get(numId);
	const level = lv?.get(ilvl);
	if (!lv || !level || level.fmt === 'bullet') return '- ';
	let counters = num.counters.get(numId);
	if (!counters) {
		counters = new Map<number, number>();
		num.counters.set(numId, counters);
	}
	counters.set(ilvl, (counters.get(ilvl) ?? level.start - 1) + 1);
	for (const k of [...counters.keys()]) if (k > ilvl) counters.delete(k);
	const text = level.text.replace(/%([1-9])/g, (_, d: string) => {
		const i = Number(d) - 1;
		const l = lv.get(i);
		return formatNumber(counters.get(i) ?? l?.start ?? 1, l?.fmt ?? 'decimal');
	});
	return text.trim() ? `${text.trim()} ` : '- ';
}

// ---------------------------------------------------------------- body → lines

/** Page-break sentinel inside text, and as a standalone line in the output. */
const PAGE = '\f';

/** Common bullet glyphs of the Symbol/Wingdings private-use range. */
const PUA_SYMBOLS: Record<number, string> = {
	0xf0b7: '•',
	0xf0a7: '▪',
	0xf0a8: '□',
	0xf0d8: '➢',
	0xf0e0: '→',
	0xf0fc: '✓',
	0xf0fb: '✗',
	0xf06e: '■',
	0xf071: '❑',
	0xf076: '❖'
};

interface Ctx {
	styles: Map<string, StyleInfo>;
	numbering: Numbering;
	footnotes: Map<string, XNode>;
	endnotes: Map<string, XNode>;
	/** note id → display number, in order of first reference. */
	footRefs: Map<string, number>;
	endRefs: Map<string, number>;
	/** True once a page marker was seen in the body. */
	marked: boolean;
}

/** Output of a block walk: text lines and standalone PAGE markers. */
type Lines = string[];

/** push(...src) without the argument-count limit (huge tables). */
function append(dst: Lines, src: Lines): void {
	for (const l of src) dst.push(l);
}

/** Inline content of a paragraph (runs, hyperlinks, insertions, fields, …) → text. */
function inline(n: XNode, ctx: Ctx, out: { text: string; boxes: Lines }): void {
	for (const c of n.children) {
		switch (c.name) {
			case 'w:t':
				out.text += c.text;
				break;
			case 'w:tab':
			case 'w:ptab':
				out.text += '\t';
				break;
			case 'w:br':
				if (c.attrs.type === 'page') {
					out.text += PAGE;
					ctx.marked = true;
				} else out.text += '\n';
				break;
			case 'w:cr':
				out.text += '\n';
				break;
			case 'w:lastRenderedPageBreak':
				out.text += PAGE;
				ctx.marked = true;
				break;
			case 'w:noBreakHyphen':
				out.text += '-';
				break;
			case 'w:softHyphen':
				break;
			case 'w:sym': {
				const code = parseInt(c.attrs.char ?? '', 16);
				if (Number.isFinite(code) && code > 0) {
					if (code >= 0xf000 && code <= 0xf0ff) out.text += PUA_SYMBOLS[code] ?? '';
					else out.text += String.fromCodePoint(code);
				}
				break;
			}
			case 'w:footnoteReference':
			case 'w:endnoteReference': {
				const foot = c.name === 'w:footnoteReference';
				const refs = foot ? ctx.footRefs : ctx.endRefs;
				const id = c.attrs.id ?? '';
				if (!(foot ? ctx.footnotes : ctx.endnotes).has(id)) break;
				if (!refs.has(id)) refs.set(id, refs.size + 1);
				const n = refs.get(id)!;
				out.text += `[${foot ? n : roman(n)}]`;
				break;
			}
			case 'w:r':
				if (isOn(child(child(c, 'w:rPr'), 'w:vanish'))) break; // hidden text
				inline(c, ctx, out);
				break;
			case 'w:rPr':
			case 'w:pPr':
			case 'w:footnoteRef':
			case 'w:endnoteRef':
				break;
			case 'w:txbxContent':
				append(
					out.boxes,
					blocks(c, ctx).filter((l) => l !== PAGE)
				);
				break;
			case 'mc:AlternateContent':
				inline(alternate(c), ctx, out);
				break;
			default:
				// hyperlink, ins, moveTo, smartTag, sdt/sdtContent, fldSimple, customXml, drawing, pict…
				inline(c, ctx, out);
		}
	}
}

/** mc:AlternateContent: the first Choice (Word writes the same content in Choice and Fallback). */
function alternate(n: XNode): XNode {
	return child(n, 'mc:Choice') ?? child(n, 'mc:Fallback') ?? { ...n, children: [] };
}

function cleanLine(s: string): string {
	return s
		.split('\n')
		.map((l) => l.replace(/[ \t\u00a0]+$/g, ''))
		.join('\n')
		.trim();
}

function paragraph(p: XNode, ctx: Ctx): Lines {
	const pPr = child(p, 'w:pPr');
	const styleId = child(pPr, 'w:pStyle')?.attrs.val ?? null;
	const chain = styleChain(ctx.styles, styleId);
	const lines: Lines = [];
	if (isOn(child(pPr, 'w:pageBreakBefore'))) {
		lines.push(PAGE);
		ctx.marked = true;
	}
	const buf = { text: '', boxes: [] as Lines };
	inline(p, ctx, buf);

	let prefix = '';
	const outline = child(pPr, 'w:outlineLvl')?.attrs.val;
	const heading =
		outline != null && /^\d+$/.test(outline)
			? Number(outline) < 9
				? Math.min(6, Number(outline) + 1)
				: null
			: styleHeading(ctx.styles, styleId);
	const numPr = child(pPr, 'w:numPr');
	let numId = child(numPr, 'w:numId')?.attrs.val ?? null;
	let ilvl = Number(child(numPr, 'w:ilvl')?.attrs.val ?? 0);
	if (!numId) {
		const s = chain.find((x) => x.numId);
		if (s) {
			numId = s.numId;
			ilvl = s.ilvl ?? 0;
		}
	}
	if (heading) prefix = '#'.repeat(heading) + ' ';
	else if (numId && numId !== '0' && buf.text.replace(new RegExp(PAGE, 'g'), '').trim())
		prefix = '  '.repeat(Math.max(0, Math.min(8, ilvl))) + listMarker(ctx.numbering, numId, ilvl);
	else if (!numId && /^list bullet/.test(chain[0]?.name ?? '')) prefix = '- ';

	const segments = buf.text.split(PAGE);
	segments.forEach((seg, i) => {
		if (i > 0) lines.push(PAGE);
		const text = cleanLine(seg);
		if (!text) return;
		lines.push(prefix + text);
		prefix = '';
	});
	append(lines, buf.boxes);
	return lines;
}

/** w:tr / w:tc reached through optional wrappers (content controls, custom XML). */
function collect(n: XNode, name: string): XNode[] {
	const out: XNode[] = [];
	for (const c of n.children) {
		if (c.name === name) out.push(c);
		else if (c.name === 'w:sdt' || c.name === 'w:sdtContent' || c.name === 'w:customXml')
			out.push(...collect(c, name));
		else if (c.name === 'mc:AlternateContent') out.push(...collect(alternate(c), name));
	}
	return out;
}

function table(tbl: XNode, ctx: Ctx): Lines {
	const lines: Lines = [];
	for (const tr of collect(tbl, 'w:tr')) {
		let pageBreak = false;
		const cells = collect(tr, 'w:tc').map((tc) => {
			const inner = blocks(tc, ctx);
			if (inner.includes(PAGE)) pageBreak = true;
			return inner
				.filter((l) => l !== PAGE)
				.join(' ')
				.replace(/\s*\n\s*/g, ' ')
				.trim();
		});
		if (pageBreak) lines.push(PAGE);
		if (cells.some(Boolean)) lines.push(cells.join(' | '));
	}
	return lines;
}

/** Block-level content (body, cell, text box, note) → lines + PAGE markers. */
function blocks(n: XNode, ctx: Ctx): Lines {
	const lines: Lines = [];
	for (const c of n.children) {
		switch (c.name) {
			case 'w:p':
				append(lines, paragraph(c, ctx));
				break;
			case 'w:tbl':
				append(lines, table(c, ctx));
				break;
			case 'mc:AlternateContent':
				append(lines, blocks(alternate(c), ctx));
				break;
			case 'w:sdt':
			case 'w:sdtContent':
			case 'w:customXml':
			case 'w:ins':
			case 'w:moveTo':
			case 'w:smartTag':
				append(lines, blocks(c, ctx));
				break;
			default:
				break;
		}
	}
	return lines;
}

function notesOf(root: XNode | null, kind: 'footnote' | 'endnote'): Map<string, XNode> {
	const out = new Map<string, XNode>();
	const container = root ? child(root, `w:${kind}s`) : undefined;
	for (const n of kids(container, `w:${kind}`)) {
		const type = n.attrs.type;
		if (type && type !== 'normal') continue; // separators, continuation notices
		if (n.attrs.id != null) out.set(n.attrs.id, n);
	}
	return out;
}

function noteLines(
	heading: string,
	refs: Map<string, number>,
	notes: Map<string, XNode>,
	ctx: Ctx,
	label: (n: number) => string
): Lines {
	if (!refs.size) return [];
	const out: Lines = [`# ${heading}`];
	// Notes may reference further notes; iterate until no new reference appears.
	const done = new Set<string>();
	let more = true;
	while (more) {
		more = false;
		for (const [id, n] of [...refs].sort((a, b) => a[1] - b[1])) {
			if (done.has(id)) continue;
			done.add(id);
			more = true;
			const text = blocks(notes.get(id)!, ctx)
				.filter((l) => l !== PAGE)
				.join(' ')
				.replace(/\s*\n\s*/g, ' ')
				.trim();
			out.push(`[${label(n)}] ${text}`);
		}
	}
	return out;
}

// ---------------------------------------------------------------- pages

function splitLong(line: string, max: number): string[] {
	const out: string[] = [];
	let rest = line;
	while (rest.length > max) {
		let cut = rest.lastIndexOf(' ', max);
		if (cut < max / 2) cut = max;
		out.push(rest.slice(0, cut).trimEnd());
		rest = rest.slice(cut).trimStart();
	}
	if (rest) out.push(rest);
	return out;
}

/** Lines with PAGE markers → rendered pages (consecutive markers with nothing between count once). */
export function renderedPages(lines: Lines): string[] {
	const pages: string[] = [];
	let cur: string[] = [];
	for (const l of lines) {
		if (l === PAGE) {
			if (cur.some((x) => x.trim())) pages.push(cur.join('\n').trim());
			cur = [];
		} else cur.push(l);
	}
	if (cur.some((x) => x.trim()) || !pages.length) pages.push(cur.join('\n').trim());
	return pages;
}

/** Lines → ~`size`-character pages, breaking at line (paragraph) boundaries. */
export function estimatedPages(lines: Lines, size = ESTIMATED_PAGE_CHARS): string[] {
	const pages: string[] = [];
	let cur = '';
	for (const raw of lines) {
		if (raw === PAGE) continue;
		for (const l of splitLong(raw, size)) {
			if (cur && cur.length + 1 + l.length > size) {
				pages.push(cur);
				cur = '';
			}
			cur = cur ? `${cur}\n${l}` : l;
		}
	}
	if (cur || !pages.length) pages.push(cur);
	return pages;
}

// ---------------------------------------------------------------- package

function contentTypes(xml: XNode): Map<string, string> {
	const out = new Map<string, string>();
	const types = xml.children.find((c) => c.name === '*:Types');
	for (const o of types?.children ?? []) {
		if (o.name !== '*:Override' || !o.attrs.PartName || !o.attrs.ContentType) continue;
		out.set(o.attrs.PartName.replace(/^\//, ''), o.attrs.ContentType);
	}
	return out;
}

const dirOf = (p: string) => p.slice(0, p.lastIndexOf('/') + 1);

/** Extract readable text pages from .docx bytes. Throws DocxError for anything unreadable. */
export function extractDocx(bytes: Uint8Array, limits?: ZipLimits): DocxExtract {
	const kind = sniffWord(bytes);
	if (kind === 'encrypted') throw new DocxError(ENCRYPTED_DOCX_REASON);
	if (kind === 'legacy-doc') throw new DocxError(LEGACY_DOC_REASON);
	if (kind === 'docm') throw new DocxError(DOCM_REASON);
	if (kind !== 'docx') throw new DocxError('Not a valid .docx (not a Word document package)');
	try {
		const ct = unzipParts(bytes, ['[Content_Types].xml'], limits).get('[Content_Types].xml');
		const types = contentTypes(parseXml(decodeXml(ct!), '[Content_Types].xml'));
		const main = [...types].find(([, t]) => t === WORD_MAIN || t === WORD_TEMPLATE_MAIN)?.[0];
		if (!main) throw new DocxError('Not a valid .docx (no main document part)');
		const partOf = (type: string) => {
			const all = [...types].filter(([, t]) => t === type).map(([p]) => p);
			return all.find((p) => dirOf(p) === dirOf(main)) ?? all[0];
		};
		const names = {
			main,
			footnotes: partOf(CT.footnotes),
			endnotes: partOf(CT.endnotes),
			styles: partOf(CT.styles),
			numbering: partOf(CT.numbering)
		};
		const parts = unzipParts(
			bytes,
			Object.values(names).filter((x): x is string => !!x),
			limits
		);
		const tree = (name: string | undefined) => {
			const b = name ? parts.get(name) : undefined;
			return b ? parseXml(decodeXml(b), name) : null;
		};
		const doc = tree(names.main);
		if (!doc) throw new DocxError(`Not a valid .docx (${main} is missing)`);
		const body = child(child(doc, 'w:document'), 'w:body');
		if (!body) throw new DocxError('Not a valid .docx (no document body)');
		const ctx: Ctx = {
			styles: readStyles(tree(names.styles)),
			numbering: readNumbering(tree(names.numbering)),
			footnotes: notesOf(tree(names.footnotes), 'footnote'),
			endnotes: notesOf(tree(names.endnotes), 'endnote'),
			footRefs: new Map(),
			endRefs: new Map(),
			marked: false
		};
		const lines = blocks(body, ctx);
		const marked = ctx.marked;
		const notes = [
			...noteLines('Footnotes', ctx.footRefs, ctx.footnotes, ctx, String),
			...noteLines('Endnotes', ctx.endRefs, ctx.endnotes, ctx, roman)
		];
		const texts = marked ? renderedPages(lines) : estimatedPages(lines);
		if (notes.length) {
			const last = texts.length - 1;
			texts[last] = [texts[last], ...notes].filter(Boolean).join('\n');
		}
		return {
			pages: texts.map((text, i) => ({ page: i + 1, text })),
			pageBasis: marked ? 'rendered' : 'estimated'
		};
	} catch (e) {
		if (e instanceof DocxError) throw e;
		if (e instanceof ZipError) throw new DocxError(e.message);
		throw new DocxError(`Could not read the .docx: ${e instanceof Error ? e.message : String(e)}`);
	}
}
