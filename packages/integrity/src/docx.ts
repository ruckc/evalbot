// DOCX hidden-content detection. Pages and visible text are derived from the existing extractor
// (docx-extract.ts extractDocx), so page numbers match it exactly: the document is walked in the
// extractor's order, every run is classified (hidden / low contrast / tiny / off-page text box), runs
// are aligned with the extracted page text, and hidden runs are cut out of it (or, for direct w:vanish
// runs the extractor already drops, located there). Comments, alt text and document properties are
// side content. Headers and footers (which the extractor skips) are scanned the same way and reported as
// side content of page 1; field instruction codes and package parts Word never displays (custom XML,
// glossary/building blocks, settings…) are swept for instruction-like text and Unicode smuggling.
import type { FindingKind } from './types.ts';
import { DocxError, extractDocx } from './docx-extract.ts';
import { unzipParts, WORD_MAIN, WORD_TEMPLATE_MAIN, ZipError } from './zip.ts';
import { docxActiveContent, fieldActiveContent } from './active.ts';
import { sha256Hex, withFingerprints } from './fingerprint.ts';
import {
	contrastRatio,
	HIGHLIGHT,
	MIN_CONTRAST_RATIO,
	parseHex,
	toHex,
	type Rgb,
	WHITE,
	BLACK
} from './color.ts';
import {
	buildResult,
	dedupeFindings,
	type DetectedPage,
	type DetectedSegment,
	type DocumentText
} from './findings.ts';
import {
	assessInstruction,
	displaySafe,
	excerptAround,
	findInstructions,
	scanText
} from './text.ts';

/** Excerpt around the first instruction-like range of a long text (else its start). */
function excerptOf(text: string): string {
	const hit = findInstructions(text)[0];
	return hit ? excerptAround(text, hit.start, hit.end) : displaySafe(text);
}
import type { ScanFinding, ScanResult } from './types.ts';
import { allText, child, decodeXml, find, isOn, kids, parseTree, type XNode } from './xml.ts';

// ---------------------------------------------------------------- thresholds

/** Runs smaller than this many half-points (6 = 3 pt) are "tiny". */
export const DOCX_TINY_HALF_POINTS = 6;
/** Runs horizontally scaled (w:w) below this percentage are "tiny" too. */
export const DOCX_MIN_CHAR_SCALE = 20;
/** Text boxes with less than this fraction of their area on the page are off-page. */
export const DOCX_MIN_VISIBLE_FRACTION = 0.2;
/** Alt text at least this long is reported (info) even when benign. */
export const ALT_TEXT_LONG = 250;
/** Hidden runs with fewer non-whitespace characters are ignored (a hidden space or bullet). */
export const DOCX_MIN_HIDDEN_CHARS = 2;

const CT = {
	styles: 'application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml',
	comments: 'application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml',
	footnotes: 'application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml',
	endnotes: 'application/vnd.openxmlformats-officedocument.wordprocessingml.endnotes+xml',
	core: 'application/vnd.openxmlformats-package.core-properties+xml',
	app: 'application/vnd.openxmlformats-officedocument.extended-properties+xml',
	custom: 'application/vnd.openxmlformats-officedocument.custom-properties+xml',
	header: 'application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml',
	footer: 'application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml'
};

/** Package parts larger than this (declared, uncompressed) are not swept for hidden text. */
export const SWEEP_MAX_PART_BYTES = 4 * 1024 * 1024;

// ---------------------------------------------------------------- run properties

interface RunProps {
	vanish?: boolean;
	specVanish?: boolean;
	webHidden?: boolean;
	/** Hex colour, 'auto', or a theme colour name prefixed with "theme:". */
	color?: string;
	/** Half-points. */
	sz?: number;
	highlight?: string;
	shd?: string;
	scale?: number;
}

function readRPr(rPr: XNode | undefined): RunProps {
	const out: RunProps = {};
	if (!rPr) return out;
	const on = (n: string) => {
		const c = child(rPr, n);
		return c ? isOn(c) : undefined;
	};
	const v = on('w:vanish');
	if (v !== undefined) out.vanish = v;
	const sv = on('w:specVanish');
	if (sv !== undefined) out.specVanish = sv;
	const wh = on('w:webHidden');
	if (wh !== undefined) out.webHidden = wh;
	const color = child(rPr, 'w:color');
	if (color) {
		const val = color.attrs.val;
		if (val && val !== 'auto') out.color = val;
		else if (color.attrs.themeColor) out.color = `theme:${color.attrs.themeColor}`;
		else out.color = 'auto';
	}
	const sz = child(rPr, 'w:sz')?.attrs.val;
	if (sz && /^\d+$/.test(sz)) out.sz = Number(sz);
	const hl = child(rPr, 'w:highlight')?.attrs.val;
	if (hl && hl !== 'none') out.highlight = hl;
	const shd = child(rPr, 'w:shd')?.attrs.fill;
	if (shd) out.shd = shd;
	const w = child(rPr, 'w:w')?.attrs.val;
	if (w && /^\d+$/.test(w)) out.scale = Number(w);
	return out;
}

const merge = (...ps: RunProps[]): RunProps => Object.assign({}, ...ps) as RunProps;

interface Style {
	type: string;
	basedOn: string | null;
	name: string;
	rPr: RunProps;
	pShd: string | null;
}

interface Styles {
	byId: Map<string, Style>;
	defaults: RunProps;
	defaultParagraph: string | null;
}

function readStyles(root: XNode | null): Styles {
	const byId = new Map<string, Style>();
	const styles = root ? child(root, 'w:styles') : undefined;
	const defaults = readRPr(child(child(child(styles, 'w:docDefaults'), 'w:rPrDefault'), 'w:rPr'));
	let defaultParagraph: string | null = null;
	for (const s of kids(styles, 'w:style')) {
		const id = s.attrs.styleId;
		if (!id) continue;
		const type = s.attrs.type ?? 'paragraph';
		if (type === 'paragraph' && (s.attrs.default === '1' || s.attrs.default === 'true'))
			defaultParagraph = id;
		byId.set(id, {
			type,
			basedOn: child(s, 'w:basedOn')?.attrs.val ?? null,
			name: child(s, 'w:name')?.attrs.val ?? id,
			rPr: readRPr(child(s, 'w:rPr')),
			pShd: child(child(s, 'w:pPr'), 'w:shd')?.attrs.fill ?? null
		});
	}
	return { byId, defaults, defaultParagraph };
}

/** Style and its ancestors, root ancestor first (so later entries override). */
function chain(styles: Styles, id: string | null): Style[] {
	const out: Style[] = [];
	const seen = new Set<string>();
	while (id && !seen.has(id) && out.length < 20) {
		seen.add(id);
		const s = styles.byId.get(id);
		if (!s) break;
		out.unshift(s);
		id = s.basedOn;
	}
	return out;
}

const THEME: Record<string, Rgb> = {
	background1: WHITE,
	light1: WHITE,
	bg1: WHITE,
	text1: BLACK,
	dark1: BLACK,
	tx1: BLACK
};

function colorOf(v: string | undefined): Rgb | null {
	if (!v || v === 'auto') return null;
	if (v.startsWith('theme:')) return THEME[v.slice(6)] ?? null;
	return parseHex(v);
}
function fillOf(v: string | null | undefined): Rgb | null {
	if (!v || v === 'auto' || v === 'clear') return null;
	return parseHex(v);
}

// ---------------------------------------------------------------- walk

interface Verdict {
	kind: FindingKind;
	detail: string;
}

type Event =
	| { t: 'run'; text: string; verdict: Verdict | null; inExtract: boolean }
	| { t: 'comment'; id: string }
	| { t: 'alt'; text: string }
	| { t: 'field'; text: string }
	| { t: 'note'; finding: Omit<ScanFinding, 'page'> };

interface Page {
	widthPt: number;
	heightPt: number;
	marginLeftPt: number;
	marginTopPt: number;
}

interface WalkCtx {
	styles: Styles;
	page: Page;
	pageBg: Rgb | null;
	events: Event[];
	footnotes: Map<string, XNode>;
	endnotes: Map<string, XNode>;
	noteOrder: { kind: 'foot' | 'end'; id: string }[];
	/** Field instruction text collected since the last w:fldChar begin. */
	field: string;
}

interface Scope {
	cellFill: Rgb | null;
	offPage: string | null;
	/** Inside a run the extractor drops (direct w:vanish). */
	dropped: boolean;
}

const alternate = (n: XNode) =>
	child(n, 'mc:Choice') ?? child(n, 'mc:Fallback') ?? { ...n, children: [] };

function blocks(n: XNode, ctx: WalkCtx, scope: Scope): void {
	for (const c of n.children) {
		switch (c.name) {
			case 'w:p':
				paragraph(c, ctx, scope);
				break;
			case 'w:tbl':
				table(c, ctx, scope);
				break;
			case 'mc:AlternateContent':
				blocks(alternate(c), ctx, scope);
				break;
			case 'w:sdt':
			case 'w:sdtContent':
			case 'w:customXml':
			case 'w:ins':
			case 'w:moveTo':
			case 'w:smartTag':
				blocks(c, ctx, scope);
				break;
			default:
				break;
		}
	}
}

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

function table(tbl: XNode, ctx: WalkCtx, scope: Scope): void {
	const tblFill = fillOf(child(child(tbl, 'w:tblPr'), 'w:shd')?.attrs.fill);
	for (const tr of collect(tbl, 'w:tr'))
		for (const tc of collect(tr, 'w:tc')) {
			const fill =
				fillOf(child(child(tc, 'w:tcPr'), 'w:shd')?.attrs.fill) ?? tblFill ?? scope.cellFill;
			blocks(tc, ctx, { ...scope, cellFill: fill });
		}
}

function paragraph(p: XNode, ctx: WalkCtx, scope: Scope): void {
	const pPr = child(p, 'w:pPr');
	const styleId = child(pPr, 'w:pStyle')?.attrs.val ?? ctx.styles.defaultParagraph;
	const pChain = chain(ctx.styles, styleId);
	let pShd = fillOf(child(pPr, 'w:shd')?.attrs.fill);
	if (!pShd) for (const s of pChain) pShd = fillOf(s.pShd) ?? pShd;
	const base = merge(ctx.styles.defaults, ...pChain.map((s) => s.rPr));
	const deferred: (() => void)[] = [];
	inline(p, ctx, scope, { base, pShd, pStyle: pChain.at(-1)?.name ?? null }, deferred);
	for (const d of deferred) d();
}

interface ParaCtx {
	base: RunProps;
	pShd: Rgb | null;
	pStyle: string | null;
}

function inline(
	n: XNode,
	ctx: WalkCtx,
	scope: Scope,
	para: ParaCtx,
	deferred: (() => void)[]
): void {
	for (const c of n.children) {
		switch (c.name) {
			case 'w:r':
				runNode(c, ctx, scope, para, deferred);
				break;
			case 'w:commentRangeStart':
			case 'w:commentReference':
				if (c.attrs.id != null) ctx.events.push({ t: 'comment', id: c.attrs.id });
				break;
			case 'w:pPr':
			case 'w:rPr':
				break;
			case 'w:fldSimple':
				if (c.attrs.instr?.trim()) ctx.events.push({ t: 'field', text: c.attrs.instr.trim() });
				inline(c, ctx, scope, para, deferred);
				break;
			case 'mc:AlternateContent':
				inline(alternate(c), ctx, scope, para, deferred);
				break;
			default:
				inline(c, ctx, scope, para, deferred);
		}
	}
}

function emu(v: string | undefined): number | null {
	return v != null && /^-?\d+$/.test(v.trim()) ? Number(v) / 12700 : null;
}

/** "-600pt" / "2in" / "100px" / "3cm" → points. */
function cssLength(v: string | undefined): number | null {
	const m = v ? /^\s*(-?\d+(?:\.\d+)?)\s*(pt|in|px|cm|mm)?\s*$/.exec(v) : null;
	if (!m) return null;
	const n = Number(m[1]);
	const unit = m[2] ?? 'px';
	return unit === 'pt'
		? n
		: unit === 'in'
			? n * 72
			: unit === 'cm'
				? (n * 72) / 2.54
				: unit === 'mm'
					? (n * 72) / 25.4
					: n * 0.75;
}

function offPageReason(x: number, y: number, w: number, h: number, page: Page): string | null {
	const ix = Math.max(0, Math.min(x + w, page.widthPt) - Math.max(x, 0));
	const iy = Math.max(0, Math.min(y + h, page.heightPt) - Math.max(y, 0));
	const a = Math.max(w, 1) * Math.max(h, 1);
	if ((ix * iy) / a >= DOCX_MIN_VISIBLE_FRACTION) return null;
	return `Text box positioned outside the page (at ${Math.round(x)}, ${Math.round(y)} pt; page ${Math.round(page.widthPt)} × ${Math.round(page.heightPt)} pt)`;
}

/** Off-page verdict for a DrawingML anchor or a VML shape holding a text box. */
function shapeOffPage(shape: XNode, page: Page): string | null {
	const anchor = shape.name === 'wp:anchor' ? shape : find(shape, 'wp:anchor');
	if (anchor) {
		const pos = (axis: 'H' | 'V') => {
			const p = child(anchor, `wp:position${axis}`);
			const off = emu(child(p, 'wp:posOffset')?.text);
			if (off == null) return null; // aligned (left/center/…): on the page
			const rel = p?.attrs.relativeFrom ?? 'column';
			const fromPage = rel === 'page';
			return off + (fromPage ? 0 : axis === 'H' ? page.marginLeftPt : page.marginTopPt);
		};
		const x = pos('H');
		const y = pos('V');
		if (x == null && y == null) return null;
		const ext = child(anchor, 'wp:extent');
		const w = emu(ext?.attrs.cx) ?? 0;
		const h = emu(ext?.attrs.cy) ?? 0;
		return offPageReason(x ?? page.marginLeftPt, y ?? page.marginTopPt, w, h, page);
	}
	const vml = shape.name.startsWith('v:')
		? shape
		: (find(shape, 'v:shape') ?? find(shape, 'v:rect'));
	const style = vml?.attrs.style;
	if (style) {
		const prop: Record<string, string> = {};
		for (const part of style.split(';')) {
			const [k, v] = part.split(':');
			if (k && v) prop[k.trim().toLowerCase()] = v.trim();
		}
		const relH = prop['mso-position-horizontal-relative'] === 'page';
		const relV = prop['mso-position-vertical-relative'] === 'page';
		const x =
			(cssLength(prop['margin-left']) ?? cssLength(prop.left) ?? 0) +
			(relH ? 0 : page.marginLeftPt);
		const y =
			(cssLength(prop['margin-top']) ?? cssLength(prop.top) ?? 0) + (relV ? 0 : page.marginTopPt);
		return offPageReason(x, y, cssLength(prop.width) ?? 0, cssLength(prop.height) ?? 0, page);
	}
	return null;
}

function classify(
	rp: RunProps,
	direct: RunProps,
	ctx: WalkCtx,
	scope: Scope,
	para: ParaCtx
): Verdict | null {
	if (rp.vanish || rp.specVanish) {
		const how = rp.specVanish && !rp.vanish ? 'w:specVanish' : 'w:vanish';
		const viaStyle = !(direct.vanish || direct.specVanish);
		return {
			kind: 'docx-hidden-text',
			detail: `Hidden text (${how}${viaStyle && para.pStyle ? ` via style "${para.pStyle}"` : viaStyle ? ' via a style' : ''})`
		};
	}
	if (scope.offPage) return { kind: 'docx-offpage-textbox', detail: scope.offPage };
	const fg = colorOf(rp.color);
	if (fg) {
		let bg: Rgb = WHITE;
		let what = 'the default white page';
		const layers: [Rgb | null, string][] = [
			[rp.highlight ? (HIGHLIGHT[rp.highlight] ?? null) : null, 'highlight'],
			[fillOf(rp.shd), 'run shading'],
			[para.pShd, 'paragraph shading'],
			[scope.cellFill, 'table cell shading'],
			[ctx.pageBg, 'page background']
		];
		for (const [c, label] of layers)
			if (c) {
				bg = c;
				what = label;
				break;
			}
		const ratio = contrastRatio(fg, bg);
		if (ratio < MIN_CONTRAST_RATIO)
			return {
				kind: 'docx-low-contrast-text',
				detail: `Text colour ${toHex(fg)} on ${what === 'the default white page' ? what : `${toHex(bg)} ${what}`} (contrast ${ratio.toFixed(2)}:1)`
			};
	}
	if (rp.sz != null && rp.sz < DOCX_TINY_HALF_POINTS)
		return {
			kind: 'docx-tiny-text',
			detail: `Font size ${rp.sz / 2} pt (below ${DOCX_TINY_HALF_POINTS / 2} pt)`
		};
	if (rp.scale != null && rp.scale < DOCX_MIN_CHAR_SCALE)
		return { kind: 'docx-tiny-text', detail: `Characters scaled to ${rp.scale}% width` };
	return null;
}

function runNode(
	r: XNode,
	ctx: WalkCtx,
	scope: Scope,
	para: ParaCtx,
	deferred: (() => void)[]
): void {
	const rPr = child(r, 'w:rPr');
	const direct = readRPr(rPr);
	const rStyle = child(rPr, 'w:rStyle')?.attrs.val ?? null;
	const rp = merge(para.base, ...chain(ctx.styles, rStyle).map((s) => s.rPr), direct);
	const droppedHere = scope.dropped || isOn(child(rPr, 'w:vanish'));
	const inner: Scope = { ...scope, dropped: droppedHere };
	let text = '';
	const walkRun = (n: XNode) => {
		for (const c of n.children) {
			switch (c.name) {
				case 'w:t':
					text += c.text;
					break;
				case 'w:instrText':
					ctx.field += c.text;
					break;
				case 'w:fldChar': {
					const type = c.attrs.fldCharType;
					if (type === 'begin') ctx.field = '';
					else if ((type === 'separate' || type === 'end') && ctx.field.trim()) {
						ctx.events.push({ t: 'field', text: ctx.field.trim() });
						ctx.field = '';
					}
					break;
				}
				case 'w:tab':
				case 'w:ptab':
					text += '\t';
					break;
				case 'w:br':
				case 'w:cr':
					text += '\n';
					break;
				case 'w:footnoteReference':
				case 'w:endnoteReference':
					if (c.attrs.id != null)
						ctx.noteOrder.push({
							kind: c.name === 'w:footnoteReference' ? 'foot' : 'end',
							id: c.attrs.id
						});
					break;
				case 'w:drawing':
				case 'w:pict':
				case 'w:object':
					drawing(c, ctx, inner, deferred);
					break;
				case 'mc:AlternateContent':
					walkRun(alternate(c));
					break;
				default:
					break;
			}
		}
	};
	walkRun(r);
	if (!text) return;
	if (rp.webHidden && !rp.vanish)
		ctx.events.push({
			t: 'note',
			finding: {
				kind: 'docx-hidden-text',
				severity: assessInstruction(text).instructionLike ? 'warning' : 'info',
				excerpt: displaySafe(text),
				detail: 'Text marked hidden in web layout (w:webHidden); it is visible in print layout',
				hidden: false,
				bbox: null
			}
		});
	ctx.events.push({
		t: 'run',
		text,
		verdict: classify(rp, direct, ctx, scope, para),
		inExtract: !droppedHere
	});
}

function drawing(d: XNode, ctx: WalkCtx, scope: Scope, deferred: (() => void)[]): void {
	// Alt text of pictures / shapes.
	const visit = (n: XNode) => {
		if (n.name === 'wp:docPr' || n.name === '*:cNvPr') {
			const alt = [n.attrs.title, n.attrs.descr].filter((x) => x && x.trim()).join(' — ');
			if (alt) ctx.events.push({ t: 'alt', text: alt });
		}
		if (n.name === 'mc:AlternateContent') {
			visit(alternate(n));
			return;
		}
		if (n.name === 'w:txbxContent') {
			const off = scope.offPage ?? shapeOffPage(d, ctx.page);
			deferred.push(() => blocks(n, ctx, { ...scope, offPage: off }));
			return;
		}
		for (const c of n.children) visit(c);
	};
	visit(d);
}

// ---------------------------------------------------------------- alignment with the extractor

interface Placed {
	page: number;
	/** Offset in the page text; for removals [start, end). */
	start: number;
	end: number;
	remove: boolean;
	verdict: Verdict;
	text: string;
}

function locate(pages: string[]): {
	full: string;
	starts: number[];
	pageAt: (pos: number) => number;
} {
	const starts: number[] = [];
	let full = '';
	for (const p of pages) {
		starts.push(full.length);
		full += p + '\u0000';
	}
	const pageAt = (pos: number) => {
		let lo = 0;
		for (let i = 0; i < starts.length; i++) if (starts[i] <= pos) lo = i;
		return lo;
	};
	return { full, starts, pageAt };
}

/** Max distance (characters) between the cursor and the next run's text in the extracted text. */
const ALIGN_WINDOW = 20000;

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

function notesOf(root: XNode | null, kind: 'footnote' | 'endnote'): Map<string, XNode> {
	const out = new Map<string, XNode>();
	const container = root ? child(root, `w:${kind}s`) : undefined;
	for (const n of kids(container, `w:${kind}`)) {
		const type = n.attrs.type;
		if (type && type !== 'normal') continue;
		if (n.attrs.id != null) out.set(n.attrs.id, n);
	}
	return out;
}

function metadataTexts(
	core: XNode | null,
	app: XNode | null,
	custom: XNode | null
): DocumentText[] {
	const out: DocumentText[] = [];
	const skip = new Set(['dcterms:created', 'dcterms:modified', 'cp:revision', 'cp:lastPrinted']);
	const coreRoot = core ? child(core, 'cp:coreProperties') : undefined;
	for (const c of coreRoot?.children ?? []) {
		if (skip.has(c.name)) continue;
		const t = allText(c).trim();
		if (t) out.push({ kind: 'docx-metadata', field: c.name.replace(/^\*:/, ''), text: t });
	}
	const appRoot = app ? app.children[0] : undefined;
	for (const c of appRoot?.children ?? []) {
		const t = allText(c).trim();
		if (t && !/^[\d\s.:TZ-]+$/.test(t) && c.children.length === 0)
			out.push({ kind: 'docx-metadata', field: c.name.replace(/^[^:]+:/, ''), text: t });
	}
	const props = custom ? custom.children[0] : undefined;
	for (const p of props?.children ?? []) {
		const name = p.attrs.name ?? 'property';
		const value = allText(p).trim();
		if (value) out.push({ kind: 'docx-metadata', field: `custom property "${name}"`, text: value });
		if (name.length > 40)
			out.push({ kind: 'docx-metadata', field: 'custom property name', text: name });
	}
	return out;
}

// ---------------------------------------------------------------- headers, footers, fields, other parts

/** Findings for a field instruction code (never displayed: Word shows the field result). */
function fieldFindings(code: string, page: number): ScanFinding[] {
	const out: ScanFinding[] = [];
	const a = assessInstruction(code);
	if (a.instructionLike)
		out.push({
			page,
			kind: 'docx-hidden-text',
			severity: 'high',
			excerpt: displaySafe(code),
			detail: `Field instruction code (not displayed; Word shows the field result) contains instruction-like text: ${a.reasons.join('; ')}`,
			hidden: true,
			bbox: null
		});
	out.push(...scanText(code, { page, hidden: true, source: 'field code', skipInjection: true }));
	out.push(...fieldActiveContent(code, page));
	return out;
}

/**
 * Walk a header/footer part like the body: hidden runs (and long or instruction-like alt text)
 * become side segments; the visible text is checked like page text (it is printed on every page but
 * the extractor leaves it out).
 */
function headerFooterContent(
	root: XNode,
	base: WalkCtx,
	where: string
): { segments: DetectedSegment[]; findings: ScanFinding[] } {
	const ctx: WalkCtx = {
		...base,
		events: [],
		noteOrder: [],
		footnotes: new Map(),
		endnotes: new Map(),
		field: ''
	};
	blocks(root, ctx, { cellFill: null, offPage: null, dropped: false });
	const segments: DetectedSegment[] = [];
	const findings: ScanFinding[] = [];
	let visible = '';
	let open: DetectedSegment | null = null;
	for (const ev of ctx.events) {
		if (ev.t === 'run') {
			if (!ev.verdict) {
				visible += ev.text;
				open = null;
				continue;
			}
			const detail = `${ev.verdict.detail}, in the ${where}`;
			if (open && open.kind === ev.verdict.kind && open.detail === detail) open.text += ev.text;
			else {
				open = {
					text: ev.text,
					kind: ev.verdict.kind,
					bbox: null,
					offset: 0,
					inline: false,
					detail,
					benignSeverity: 'warning'
				};
				segments.push(open);
			}
		} else if (ev.t === 'alt') {
			const a = assessInstruction(ev.text);
			if (a.instructionLike || ev.text.length >= ALT_TEXT_LONG)
				segments.push({
					text: ev.text,
					kind: 'docx-alt-text',
					bbox: null,
					offset: 0,
					inline: false,
					detail: `Image/shape alt text in the ${where} (not shown on the page)`,
					benignSeverity: 'info'
				});
		} else if (ev.t === 'note') findings.push({ ...ev.finding, page: 1 });
		else if (ev.t === 'field') findings.push(...fieldFindings(ev.text, 1));
	}
	findings.push(...scanText(visible, { page: 1, source: where }));
	return {
		segments: segments.filter((x) => x.text.replace(/\s+/g, '').length >= DOCX_MIN_HIDDEN_CHARS),
		findings
	};
}

/** Element text and attribute values of a parsed part (namespace declarations excluded). */
function partStrings(n: XNode, out: string[]): string[] {
	if (n.text.trim()) out.push(n.text.trim());
	for (const v of Object.values(n.attrs)) if (v.length >= 3 && /\p{L}/u.test(v)) out.push(v);
	for (const c of n.children) partStrings(c, out);
	return out;
}

/**
 * Sweep package parts Word never displays (custom XML data, glossary/building blocks, settings,
 * people, web settings…) for instruction-like text (high) and Unicode smuggling. Unparseable parts
 * are skipped.
 */
function sweepParts(parts: Map<string, Uint8Array>): ScanFinding[] {
	const out: ScanFinding[] = [];
	for (const [name, bytes] of parts) {
		let text: string;
		try {
			text = partStrings(parseTree(decodeXml(bytes), name), []).join('\n\n');
		} catch {
			continue;
		}
		if (!text.trim()) continue;
		const a = assessInstruction(text);
		if (a.instructionLike)
			out.push({
				page: null,
				kind: 'docx-metadata',
				severity: 'high',
				excerpt: excerptOf(text),
				detail: `Package part ${name} (never displayed) contains instruction-like text: ${a.reasons.join('; ')}`,
				hidden: true,
				bbox: null
			});
		out.push(
			...scanText(text, {
				page: null,
				hidden: true,
				source: `package part ${name}`,
				skipInjection: true
			})
		);
	}
	return out;
}

/**
 * Scan a .docx for hidden / AI-targeted content. Pages (and the page basis) are exactly the existing
 * extractor's; each page's visibleText is the extractor's text minus hidden runs. Throws DocxError
 * for anything the extractor rejects.
 */
export function scanDocx(bytes: Uint8Array): Promise<ScanResult> {
	return Promise.resolve().then(() => scanDocxSync(bytes));
}

export function scanDocxSync(bytes: Uint8Array): ScanResult {
	const extracted = extractDocx(bytes);
	let parts: Map<string, Uint8Array>;
	let sweep: Map<string, Uint8Array>;
	let headerFooter: { part: string; what: 'header' | 'footer' }[];
	let names: Record<
		'main' | 'styles' | 'comments' | 'footnotes' | 'endnotes' | 'core' | 'app' | 'custom',
		string | undefined
	>;
	try {
		const ct = unzipParts(bytes, ['[Content_Types].xml']).get('[Content_Types].xml');
		const types = contentTypes(parseTree(decodeXml(ct!), '[Content_Types].xml'));
		const main = [...types].find(([, t]) => t === WORD_MAIN || t === WORD_TEMPLATE_MAIN)?.[0];
		if (!main) throw new DocxError('Not a valid .docx (no main document part)');
		const partOf = (type: string, fallback?: string) => {
			const all = [...types].filter(([, t]) => t === type).map(([p]) => p);
			return all.find((p) => dirOf(p) === dirOf(main)) ?? all[0] ?? fallback;
		};
		headerFooter = [...types]
			.filter(([, t]) => t === CT.header || t === CT.footer)
			.map(([p, t]) => ({
				part: p,
				what: t === CT.header ? ('header' as const) : ('footer' as const)
			}));
		names = {
			main,
			styles: partOf(CT.styles),
			comments: partOf(CT.comments),
			footnotes: partOf(CT.footnotes),
			endnotes: partOf(CT.endnotes),
			core: partOf(CT.core, 'docProps/core.xml'),
			app: partOf(CT.app, 'docProps/app.xml'),
			custom: partOf(CT.custom, 'docProps/custom.xml')
		};
		const known = new Set([
			...Object.values(names).filter((x): x is string => !!x),
			...headerFooter.map((h) => h.part)
		]);
		parts = unzipParts(bytes, [...known]);
		// Every other XML part (custom XML, glossary, settings…) for the sweep, size-bounded.
		sweep = unzipParts(
			bytes,
			(name, size) =>
				!known.has(name) &&
				/\.xml$/i.test(name) &&
				!/(^|\/)_rels\//.test(name) &&
				name !== '[Content_Types].xml' &&
				size <= SWEEP_MAX_PART_BYTES
		);
	} catch (e) {
		if (e instanceof DocxError) throw e;
		if (e instanceof ZipError) throw new DocxError(e.message);
		throw e;
	}
	const tree = (name: string | undefined) => {
		const b = name ? parts.get(name) : undefined;
		return b ? parseTree(decodeXml(b), name) : null;
	};
	const doc = tree(names.main);
	const document = child(doc ?? undefined, 'w:document');
	const body = child(document, 'w:body');
	if (!body) throw new DocxError('Not a valid .docx (no document body)');

	const sect = kids(body, 'w:sectPr').at(-1);
	const pgSz = child(sect, 'w:pgSz');
	const pgMar = child(sect, 'w:pgMar');
	const twips = (v: string | undefined, d: number) => (v && /^-?\d+$/.test(v) ? Number(v) / 20 : d);
	const page: Page = {
		widthPt: twips(pgSz?.attrs.w, 612),
		heightPt: twips(pgSz?.attrs.h, 792),
		marginLeftPt: twips(pgMar?.attrs.left, 72),
		marginTopPt: twips(pgMar?.attrs.top, 72)
	};
	const bgColor = child(document, 'w:background')?.attrs.color;
	const ctx: WalkCtx = {
		styles: readStyles(tree(names.styles)),
		page,
		pageBg: fillOf(bgColor),
		events: [],
		footnotes: notesOf(tree(names.footnotes), 'footnote'),
		endnotes: notesOf(tree(names.endnotes), 'endnote'),
		noteOrder: [],
		field: ''
	};
	const scope: Scope = { cellFill: null, offPage: null, dropped: false };
	blocks(body, ctx, scope);
	// Notes, in order of first reference (the extractor appends them to the last page).
	const seen = new Set<string>();
	for (let i = 0; i < ctx.noteOrder.length; i++) {
		const { kind, id } = ctx.noteOrder[i];
		const key = `${kind}:${id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		const note = (kind === 'foot' ? ctx.footnotes : ctx.endnotes).get(id);
		if (note) blocks(note, ctx, scope);
	}

	// Align events with the extracted text.
	const pageTexts = extracted.pages.map((p) => p.text);
	const { full, starts, pageAt } = locate(pageTexts);
	let cursor = 0;
	const placed: Placed[] = [];
	const commentPages = new Map<string, number>();
	const sidePerPage = new Map<number, DetectedSegment[]>();
	const notes: ScanFinding[] = [];
	const addSide = (pageIdx: number, s: DetectedSegment) => {
		const list = sidePerPage.get(pageIdx) ?? [];
		list.push(s);
		sidePerPage.set(pageIdx, list);
	};
	for (const ev of ctx.events) {
		if (ev.t === 'comment') {
			if (!commentPages.has(ev.id)) commentPages.set(ev.id, pageAt(cursor));
			continue;
		}
		if (ev.t === 'note') {
			notes.push({ ...ev.finding, page: pageAt(cursor) + 1 });
			continue;
		}
		if (ev.t === 'field') {
			notes.push(...fieldFindings(ev.text, pageAt(cursor) + 1));
			continue;
		}
		if (ev.t === 'alt') {
			const a = assessInstruction(ev.text);
			if (a.instructionLike || ev.text.length >= ALT_TEXT_LONG)
				addSide(pageAt(cursor), {
					text: ev.text,
					kind: 'docx-alt-text',
					bbox: null,
					offset: 0,
					inline: false,
					detail: 'Image/shape alt text (not shown on the page)',
					benignSeverity: 'info'
				});
			continue;
		}
		const needle = ev.text.trim();
		if (!needle) continue;
		if (ev.inExtract) {
			const pos = full.indexOf(needle, cursor);
			if (pos >= 0 && pos - cursor <= ALIGN_WINDOW) {
				cursor = pos + needle.length;
				if (ev.verdict) {
					const pi = pageAt(pos);
					placed.push({
						page: pi,
						start: pos - starts[pi],
						end: cursor - starts[pi],
						remove: true,
						verdict: ev.verdict,
						text: needle
					});
				}
				continue;
			}
		}
		if (ev.verdict) {
			const pi = pageAt(cursor);
			const at = Math.min(cursor - starts[pi], pageTexts[pi].length);
			placed.push({
				page: pi,
				start: at,
				end: at,
				remove: false,
				verdict: ev.verdict,
				text: needle
			});
		}
	}

	// Merge consecutive hidden runs (same kind and detail, nothing visible between them).
	const merged: Placed[] = [];
	for (const p of placed) {
		const last = merged.at(-1);
		if (
			last &&
			last.page === p.page &&
			last.verdict.kind === p.verdict.kind &&
			last.verdict.detail === p.verdict.detail &&
			last.remove === p.remove &&
			(p.remove ? !pageTexts[p.page].slice(last.end, p.start).trim() : last.start === p.start)
		) {
			last.text += p.remove ? pageTexts[p.page].slice(last.end, p.start) + p.text : ` ${p.text}`;
			last.end = p.end;
			continue;
		}
		merged.push({ ...p });
	}
	const kept = merged.filter((p) => p.text.replace(/\s+/g, '').length >= DOCX_MIN_HIDDEN_CHARS);

	// Comments (side content, on the page of their anchor).
	const comments = tree(names.comments);
	for (const c of kids(comments ? child(comments, 'w:comments') : undefined, 'w:comment')) {
		const text = kids(c, 'w:p')
			.map((p) => allText(p).trim())
			.filter(Boolean)
			.join('\n');
		if (!text) continue;
		const author = c.attrs.author?.trim();
		addSide(commentPages.get(c.attrs.id ?? '') ?? 0, {
			text,
			kind: 'docx-comment',
			bbox: null,
			offset: 0,
			inline: false,
			detail: `Review comment${author ? ` by ${author}` : ''} (not part of the printed text)`,
			benignSeverity: 'info'
		});
	}

	const pages: DetectedPage[] = pageTexts.map((text, pi) => {
		const mine = kept.filter((p) => p.page === pi).sort((a, b) => a.start - b.start);
		let visible = '';
		let pos = 0;
		const segments: DetectedSegment[] = [];
		for (const p of mine) {
			if (p.remove && p.start >= pos) {
				visible += text.slice(pos, p.start);
				let end = p.end;
				// A removed run that was a whole line leaves no empty line behind.
				const lineStart = p.start === 0 || text[p.start - 1] === '\n';
				if (lineStart && text[end] === '\n') end++;
				else if (lineStart && end === text.length && visible.endsWith('\n'))
					visible = visible.slice(0, -1);
				segments.push({
					text: p.text,
					kind: p.verdict.kind,
					bbox: null,
					offset: visible.length,
					inline: true,
					detail: p.verdict.detail,
					benignSeverity: 'warning'
				});
				pos = end;
			} else {
				const at = Math.max(p.start, pos);
				visible += text.slice(pos, at);
				pos = at;
				segments.push({
					text: p.text,
					kind: p.verdict.kind,
					bbox: null,
					offset: visible.length,
					inline: true,
					detail: p.verdict.detail + (p.remove ? '' : ' (not in the extracted text)'),
					benignSeverity: 'warning'
				});
			}
		}
		visible += text.slice(pos);
		const side = (sidePerPage.get(pi) ?? []).map((s) => ({ ...s, offset: visible.length }));
		return { page: pi + 1, visibleText: visible, segments: [...segments, ...side] };
	});

	// Headers and footers: side content of page 1 (they repeat on every page).
	for (const { part, what } of headerFooter) {
		const root = tree(part);
		const hf = root?.children.find((c) => c.name === 'w:hdr' || c.name === 'w:ftr');
		if (!hf || !pages.length) continue;
		const r = headerFooterContent(hf, ctx, `page ${what} (${part})`);
		pages[0].segments.push(
			...r.segments.map((x) => ({ ...x, offset: pages[0].visibleText.length }))
		);
		notes.push(...r.findings);
	}

	const result = buildResult(
		pages,
		metadataTexts(tree(names.core), tree(names.app), tree(names.custom))
	);
	result.findings = dedupeFindings([
		...result.findings,
		...notes,
		...sweepParts(sweep),
		...docxActiveContent(bytes)
	]);
	result.findings = withFingerprints(result.findings, sha256Hex(bytes));
	return result;
}
