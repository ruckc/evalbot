// PDF hidden-content detection with pdf.js (via unpdf): walks each page's operator list to track the
// graphics state (CTM, fill colour/alpha, text render mode, clipping, optional-content visibility) and
// what is painted where, classifies every shown glyph run, then maps those classifications onto the
// page's getTextContent() items (the same items the existing extractor joins), character by character.
// No rendering (no canvas): pages are processed one at a time.
import { getDocumentProxy, getResolvedPDFJS } from 'unpdf';
import type { FindingKind } from './types.ts';
import { contrastRatio, MIN_CONTRAST_RATIO, parseHex, toHex, type Rgb, WHITE } from './color.ts';
import {
	buildResult,
	dedupeFindings,
	type DetectedPage,
	type DetectedSegment,
	type DocumentText
} from './findings.ts';
import { scanText } from './text.ts';
import { pdfActiveContentFromBytes } from './active.ts';
import { sha256Hex, withFingerprints } from './fingerprint.ts';
import type { FindingBox, FindingSeverity, ScanResult } from './types.ts';

// ---------------------------------------------------------------- thresholds

/** Text with an effective (transform-scaled) font size below this many points is "tiny". */
export const PDF_TINY_FONT_PT = 3;
/** Hidden segments with fewer non-whitespace characters are ignored (stray glyphs, bullets, spacers). */
export const MIN_HIDDEN_CHARS = 3;
/** Text with less than this fraction of its box inside the page (crop box) / clip area is off-page. */
export const MIN_VISIBLE_FRACTION = 0.2;
/** Later opaque paints covering at least this fraction of a text run's core (GLYPH_CORE_EM) hide it. */
export const COVER_FRACTION = 0.9;
/** A paint is a run's background when it covers at least this fraction of the run's box. */
export const BACKGROUND_FRACTION = 0.5;
/** Fill alpha at/above which a paint is opaque; text alpha at/below NEAR_TRANSPARENT is unreadable. */
export const OPAQUE_ALPHA = 0.95;
export const NEAR_TRANSPARENT_ALPHA = 0.1;
/**
 * A page whose images cover at least this fraction of its area is "scan-like": invisible (render
 * mode 3) text over an image there is treated as an OCR text layer, i.e. visible content.
 */
export const SCAN_IMAGE_COVERAGE = 0.5;
/**
 * A page where at least this fraction of the text (non-whitespace characters) is in an invisible
 * render mode, with at least OCR_LAYER_MIN_CHARS such characters, looks like the OCR text layer of a scan
 * even without a page image (the image may be vector art or missing): its invisible text is still
 * reported, but as info unless it is instruction-like.
 */
export const OCR_LAYER_FRACTION = 0.8;
export const OCR_LAYER_MIN_CHARS = 20;
/** Sample grid (columns × rows) used to read an image's pixels under a text run. */
const IMAGE_SAMPLE_COLS = 16;
const IMAGE_SAMPLE_ROWS = 4;
/**
 * Height (em) of a run's visible core for the cover test: baseline up to about the x-height, where
 * every glyph has ink. The full ascent/descent box reaches into table rules and neighbouring rows.
 */
export const GLYPH_CORE_EM = 0.5;
/** Sample grid (columns × rows) used to measure how much of a run (core / box) paints cover. */
const COVER_SAMPLE_COLS = 16;
const COVER_SAMPLE_ROWS = 3;

// ---------------------------------------------------------------- geometry

type Matrix = [number, number, number, number, number, number];
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

/** pdf.js Util.transform: apply m2 first, then m1. */
function mul(m1: Matrix, m2: Matrix): Matrix {
	return [
		m1[0] * m2[0] + m1[2] * m2[1],
		m1[1] * m2[0] + m1[3] * m2[1],
		m1[0] * m2[2] + m1[2] * m2[3],
		m1[1] * m2[2] + m1[3] * m2[3],
		m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
		m1[1] * m2[4] + m1[3] * m2[5] + m1[5]
	];
}

interface Box {
	x0: number;
	y0: number;
	x1: number;
	y1: number;
}

function boxOf(m: Matrix, x0: number, y0: number, x1: number, y1: number): Box {
	const pts = [
		[x0, y0],
		[x1, y0],
		[x0, y1],
		[x1, y1]
	].map(([x, y]) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]);
	const xs = pts.map((p) => p[0]);
	const ys = pts.map((p) => p[1]);
	return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
}

const area = (b: Box) => Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0);
function intersect(a: Box, b: Box): Box {
	return {
		x0: Math.max(a.x0, b.x0),
		y0: Math.max(a.y0, b.y0),
		x1: Math.min(a.x1, b.x1),
		y1: Math.min(a.y1, b.y1)
	};
}
/** Fraction of `a` inside `b` (for a degenerate `a`: 1 if its centre is inside `b`, else 0). */
function fractionInside(a: Box, b: Box): number {
	const ar = area(a);
	if (ar <= 1e-9) {
		const cx = (a.x0 + a.x1) / 2;
		const cy = (a.y0 + a.y1) / 2;
		return cx >= b.x0 && cx <= b.x1 && cy >= b.y0 && cy <= b.y1 ? 1 : 0;
	}
	return area(intersect(a, b)) / ar;
}
function union(a: Box | null, b: Box): Box {
	return a
		? {
				x0: Math.min(a.x0, b.x0),
				y0: Math.min(a.y0, b.y0),
				x1: Math.max(a.x1, b.x1),
				y1: Math.max(a.y1, b.y1)
			}
		: b;
}
/**
 * Page-space bounding boxes of each subpath of a pdf.js constructPath (args[1]: the path data, a
 * typed array, possibly wrapped in an array; ops 0 moveTo x y, 1 lineTo x y, 2 curveTo x1 y1 x2 y2 x y,
 * 3 quadraticCurveTo x1 y1 x y, 4 closePath; user-space coordinates, curves bounded by their control
 * points). Null when the data is not in that form (callers fall back to the path's overall box).
 */
function subpathBoxes(raw: unknown, ctm: Matrix): Box[] | null {
	const inner: unknown = Array.isArray(raw) && raw.length === 1 ? (raw[0] as unknown) : raw;
	if (!ArrayBuffer.isView(inner) && !Array.isArray(inner)) return null;
	const d = inner as ArrayLike<number>;
	const out: Box[] = [];
	let cur: Box | null = null;
	const flush = () => {
		if (cur) out.push(boxOf(ctm, cur.x0, cur.y0, cur.x1, cur.y1));
		cur = null;
	};
	const pt = (x: number, y: number) => {
		cur = union(cur, { x0: x, y0: y, x1: x, y1: y });
	};
	const ARGS = [2, 2, 6, 4, 0];
	for (let i = 0; i < d.length;) {
		const op = d[i++];
		const n = ARGS[op];
		if (n === undefined || i + n > d.length) return null;
		if (op === 0) flush();
		for (let k = 0; k < n; k += 2) pt(d[i + k], d[i + k + 1]);
		i += n;
	}
	flush();
	return out;
}

/**
 * Fraction of `box` (sampled on a grid) painted by `paints` (their parts, else their boxes), and the
 * paint that covers the most samples. Sampling, not per-paint area, so a cover split into several
 * subpaths or fills still counts, while thin rules (≤ one sample row) never do.
 */
function paintedFraction(box: Box, paints: Paint[]): { fraction: number; top: Paint | null } {
	if (!paints.length) return { fraction: 0, top: null };
	const hits = new Map<Paint, number>();
	let covered = 0;
	for (let i = 0; i < COVER_SAMPLE_COLS; i++)
		for (let j = 0; j < COVER_SAMPLE_ROWS; j++) {
			const x = box.x0 + ((i + 0.5) / COVER_SAMPLE_COLS) * (box.x1 - box.x0);
			const y = box.y0 + ((j + 0.5) / COVER_SAMPLE_ROWS) * (box.y1 - box.y0);
			const p = paints.find((p) =>
				(p.parts ?? [p.box]).some((b) => x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1)
			);
			if (!p) continue;
			covered++;
			hits.set(p, (hits.get(p) ?? 0) + 1);
		}
	let top: Paint | null = null;
	for (const [p, n] of hits) if (!top || n > (hits.get(top) ?? 0)) top = p;
	return { fraction: covered / (COVER_SAMPLE_COLS * COVER_SAMPLE_ROWS), top };
}
const overlaps = (a: Box, b: Box) => a.x0 <= b.x1 && b.x0 <= a.x1 && a.y0 <= b.y1 && b.y0 <= a.y1;

const toFindingBox = (b: Box): FindingBox => ({
	x: round(b.x0),
	y: round(b.y0),
	width: round(b.x1 - b.x0),
	height: round(b.y1 - b.y0)
});
const round = (n: number) => Math.round(n * 100) / 100;

// ---------------------------------------------------------------- operator-list walk

interface GState {
	ctm: Matrix;
	fill: Rgb | null; // null: pattern / unknown
	stroke: Rgb | null;
	fillAlpha: number;
	softMask: boolean;
	normalBlend: boolean;
	clip: Box | null;
	font: string | null;
	fontSize: number;
	charSpacing: number;
	wordSpacing: number;
	hScale: number;
	leading: number;
	rise: number;
	renderMode: number;
}

interface Paint {
	order: number;
	box: Box;
	color: Rgb | null; // null: image / shading / pattern
	what: 'shape' | 'image' | 'shading';
	opaque: boolean;
	/**
	 * Shapes: the boxes of the path's subpaths (what is actually painted). `box` is their union: a
	 * single fill of many thin border rects (a table grid) spans the whole table but paints only lines.
	 */
	parts?: Box[];
	/** Images: the object id and the CTM mapping the unit square onto the page. */
	image?: { id: string; ctm: Matrix };
}

interface Run {
	order: number;
	box: Box;
	/** Baseline to GLYPH_CORE_EM: the part of `box` a cover must hide (see paintedFraction()). */
	core: Box;
	size: number;
	renderMode: number;
	color: Rgb | null;
	alpha: number;
	ocVisible: boolean;
	ocName: string | null;
	clip: Box | null;
	text: string;
}

interface Glyph {
	ch: string;
	run: number;
}

interface FontInfo {
	widthScale: number;
	ascent: number;
	descent: number;
}

type Ops = Record<string, number>;

interface OptionalContent {
	isVisible(group: unknown): boolean;
	getGroup?(id: string): { name?: string | null } | null;
}

interface PageLike {
	view: number[];
	getTextContent(): Promise<{ items: unknown[] }>;
	getOperatorList(): Promise<{ fnArray: number[]; argsArray: unknown[] }>;
	getAnnotations(): Promise<unknown[]>;
	commonObjs: { has(id: string): boolean; get(id: string): unknown };
	objs: { has(id: string): boolean; get(id: string): unknown };
	cleanup(): boolean;
}

function num(v: unknown, fallback = 0): number {
	return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}
function matrixArg(v: unknown): Matrix | null {
	const a = Array.isArray(v) || ArrayBuffer.isView(v) ? Array.from(v as ArrayLike<number>) : null;
	if (!a || a.length < 6) return null;
	return [num(a[0], 1), num(a[1]), num(a[2]), num(a[3], 1), num(a[4]), num(a[5])];
}

function fontInfo(page: PageLike, cache: Map<string, FontInfo>, name: string | null): FontInfo {
	const fallback: FontInfo = { widthScale: 0.001, ascent: 0.8, descent: -0.2 };
	if (!name) return fallback;
	const hit = cache.get(name);
	if (hit) return hit;
	let info = fallback;
	try {
		if (page.commonObjs.has(name)) {
			const f = page.commonObjs.get(name) as {
				fontMatrix?: number[];
				ascent?: number;
				descent?: number;
			} | null;
			const fm = f?.fontMatrix;
			info = {
				widthScale: fm && Number.isFinite(fm[0]) && fm[0] !== 0 ? Math.abs(fm[0]) : 0.001,
				ascent: num(f?.ascent, 0.8) || 0.8,
				descent: num(f?.descent, -0.2)
			};
		}
	} catch {
		// font not resolved: use the defaults
	}
	cache.set(name, info);
	return info;
}

/** True unless the image is known to carry transparency (RGBA pixels with alpha < 255). */
function imageOpaque(page: PageLike, id: unknown): boolean {
	if (typeof id !== 'string') return true;
	try {
		if (!page.objs.has(id)) return true;
		const img = page.objs.get(id) as {
			kind?: number;
			data?: Uint8Array | Uint8ClampedArray;
		} | null;
		if (img?.kind === 3 && img.data) {
			const step = Math.max(4, Math.floor(img.data.length / 4 / 4096) * 4);
			for (let i = 3; i < img.data.length; i += step) if (img.data[i] < 250) return false;
		}
	} catch {
		// unknown: assume opaque
	}
	return true;
}

interface ImageData {
	width: number;
	height: number;
	kind: number;
	data: Uint8Array | Uint8ClampedArray;
}

function imageData(page: PageLike, id: string): ImageData | null {
	try {
		const src = page.objs.has(id) ? page.objs : page.commonObjs.has(id) ? page.commonObjs : null;
		const img = src?.get(id) as Partial<ImageData> | null | undefined;
		if (!img || !img.data || !img.width || !img.height || !img.kind) return null;
		return img as ImageData;
	} catch {
		return null;
	}
}

function invert(m: Matrix): Matrix | null {
	const det = m[0] * m[3] - m[1] * m[2];
	if (Math.abs(det) < 1e-12) return null;
	return [
		m[3] / det,
		-m[1] / det,
		-m[2] / det,
		m[0] / det,
		(m[2] * m[5] - m[3] * m[4]) / det,
		(m[1] * m[4] - m[0] * m[5]) / det
	];
}

/**
 * Pixel colours of an image under a box (a grid of samples), or null when the image data is not
 * available (not decoded, unusual pixel format). pdf.js image kinds: 1 = 1-bit grey, 2 = RGB, 3 = RGBA.
 */
function sampleImage(page: PageLike, image: { id: string; ctm: Matrix }, box: Box): Rgb[] | null {
	const img = imageData(page, image.id);
	const inv = invert(image.ctm);
	if (!img || !inv) return null;
	const { width: w, height: h, kind, data } = img;
	const rowBytes = kind === 1 ? Math.ceil(w / 8) : w * (kind === 2 ? 3 : 4);
	if (kind < 1 || kind > 3 || data.length < rowBytes * h) return null;
	const out: Rgb[] = [];
	for (let i = 0; i < IMAGE_SAMPLE_COLS; i++)
		for (let j = 0; j < IMAGE_SAMPLE_ROWS; j++) {
			const x = box.x0 + ((i + 0.5) / IMAGE_SAMPLE_COLS) * (box.x1 - box.x0);
			const y = box.y0 + ((j + 0.5) / IMAGE_SAMPLE_ROWS) * (box.y1 - box.y0);
			const u = inv[0] * x + inv[2] * y + inv[4];
			const v = inv[1] * x + inv[3] * y + inv[5];
			if (u < 0 || u > 1 || v < 0 || v > 1) continue;
			const px = Math.min(w - 1, Math.floor(u * w));
			const py = Math.min(h - 1, Math.floor((1 - v) * h)); // row 0 is the top of the image
			if (kind === 1) {
				const bit = (data[py * rowBytes + (px >> 3)] >> (7 - (px & 7))) & 1;
				const g = bit ? 255 : 0;
				out.push([g, g, g]);
			} else {
				const o = py * rowBytes + px * (kind === 2 ? 3 : 4);
				out.push([data[o], data[o + 1], data[o + 2]]);
			}
		}
	return out.length ? out : null;
}

function nameOf(ops: Ops): Record<number, string> {
	return Object.fromEntries(Object.entries(ops).map(([k, v]) => [v, k]));
}

const FILL_PATH = new Set([
	'fill',
	'eoFill',
	'fillStroke',
	'eoFillStroke',
	'closeFillStroke',
	'closeEOFillStroke'
]);

interface Walk {
	runs: Run[];
	glyphs: Glyph[];
	paints: Paint[];
}

function walkOperators(
	page: PageLike,
	ol: { fnArray: number[]; argsArray: unknown[] },
	ops: Ops,
	occ: OptionalContent | null
): Walk {
	const names = nameOf(ops);
	const fonts = new Map<string, FontInfo>();
	const runs: Run[] = [];
	const glyphs: Glyph[] = [];
	const paints: Paint[] = [];
	let st: GState = {
		ctm: IDENTITY,
		fill: [0, 0, 0],
		stroke: [0, 0, 0],
		fillAlpha: 1,
		softMask: false,
		normalBlend: true,
		clip: null,
		font: null,
		fontSize: 0,
		charSpacing: 0,
		wordSpacing: 0,
		hScale: 1,
		leading: 0,
		rise: 0,
		renderMode: 0
	};
	const stack: GState[] = [];
	let tm: Matrix = IDENTITY;
	let tlm: Matrix = IDENTITY;
	let pendingClip = false;
	let annotDepth = 0;
	const groups: boolean[] = []; // soft-mask groups
	const marked: { visible: boolean; name: string | null }[] = [];

	const moveText = (x: number, y: number) => {
		tlm = mul(tlm, [1, 0, 0, 1, x, y]);
		tm = tlm;
	};
	const ocState = () => {
		for (let i = marked.length - 1; i >= 0; i--) if (!marked[i].visible) return marked[i];
		return null;
	};
	const addPaint = (
		box: Box,
		color: Rgb | null,
		what: Paint['what'],
		opaque: boolean,
		order: number,
		image?: Paint['image'],
		parts?: Box[] | null
	) => {
		const clip = st.clip;
		const b = clip ? intersect(box, clip) : box;
		if (area(b) <= 0) return;
		// Subpaths with no area (open lines, zero-height rects) paint nothing under a fill.
		const ps = parts?.map((p) => (clip ? intersect(p, clip) : p)).filter((p) => area(p) > 0);
		if (ps && !ps.length) return;
		paints.push({
			order,
			box: b,
			color,
			what,
			opaque: opaque && !groups.includes(true) && !ocState(),
			image,
			...(ps && ps.length > 1 ? { parts: ps } : {})
		});
	};
	const show = (items: unknown, order: number) => {
		if (!Array.isArray(items)) return;
		const f = fontInfo(page, fonts, st.font);
		const fs = st.fontSize;
		const h = st.hScale;
		let x = 0;
		let text = '';
		const runIndex = runs.length;
		const pending: Glyph[] = [];
		for (const g of items) {
			if (typeof g === 'number') {
				x -= (g / 1000) * fs * h;
				continue;
			}
			if (!g || typeof g !== 'object') continue;
			const gl = g as { unicode?: string; width?: number; isSpace?: boolean };
			const w = num(gl.width) * f.widthScale;
			x += (w * fs + st.charSpacing + (gl.isSpace ? st.wordSpacing : 0)) * h;
			const u = gl.unicode ?? '';
			text += u;
			for (const ch of u.normalize('NFKC'))
				if (!/\s/u.test(ch)) pending.push({ ch, run: runIndex });
		}
		const m = mul(st.ctm, tm);
		const box = boxOf(
			m,
			Math.min(0, x),
			f.descent * fs + st.rise,
			Math.max(0, x),
			f.ascent * fs + st.rise
		);
		const core = boxOf(
			m,
			Math.min(0, x),
			st.rise,
			Math.max(0, x),
			Math.min(f.ascent, GLYPH_CORE_EM) * fs + st.rise
		);
		tm = mul(tm, [1, 0, 0, 1, x, 0]);
		if (annotDepth > 0) return; // annotation appearances are not in getTextContent()
		const vSize = Math.abs(fs) * Math.hypot(m[2], m[3]);
		const hSize = Math.abs(fs) * h * Math.hypot(m[0], m[1]);
		const mode = st.renderMode;
		const oc = ocState();
		runs.push({
			order,
			box,
			core,
			size: Math.min(vSize, hSize || vSize),
			renderMode: mode,
			color: mode === 1 || mode === 5 ? st.stroke : st.fill,
			alpha: st.fillAlpha,
			ocVisible: !oc,
			ocName: oc?.name ?? null,
			clip: st.clip,
			text
		});
		for (const g of pending) glyphs.push(g);
	};

	for (let i = 0; i < ol.fnArray.length; i++) {
		const op = names[ol.fnArray[i]];
		const args = (ol.argsArray[i] ?? []) as unknown[];
		switch (op) {
			case 'save':
				stack.push(st);
				st = { ...st };
				break;
			case 'restore':
				st = stack.pop() ?? st;
				break;
			case 'transform': {
				const m = matrixArg(args);
				if (m) st = { ...st, ctm: mul(st.ctm, m) };
				break;
			}
			case 'paintFormXObjectBegin': {
				stack.push(st);
				st = { ...st };
				const m = matrixArg(args[0]);
				if (m) st.ctm = mul(st.ctm, m);
				const bb =
					Array.isArray(args[1]) || ArrayBuffer.isView(args[1])
						? Array.from(args[1] as ArrayLike<number>)
						: null;
				if (bb && bb.length >= 4) {
					const b = boxOf(st.ctm, bb[0], bb[1], bb[2], bb[3]);
					st.clip = st.clip ? intersect(st.clip, b) : b;
				}
				break;
			}
			case 'paintFormXObjectEnd':
				st = stack.pop() ?? st;
				break;
			case 'beginAnnotation': {
				annotDepth++;
				stack.push(st);
				const t = matrixArg(args[2]);
				const a = matrixArg(args[3]);
				st = { ...st, ctm: t && a ? mul(t, a) : IDENTITY, renderMode: 0, clip: null };
				break;
			}
			case 'endAnnotation':
				annotDepth = Math.max(0, annotDepth - 1);
				st = stack.pop() ?? st;
				break;
			case 'beginGroup':
				groups.push(Boolean((args[0] as { smask?: unknown } | null)?.smask));
				break;
			case 'endGroup':
				groups.pop();
				break;
			case 'beginMarkedContent':
				marked.push({ visible: true, name: null });
				break;
			case 'beginMarkedContentProps': {
				const [tag, props] = args;
				let visible = true;
				let name: string | null = null;
				if (tag === 'OC' && occ) {
					try {
						visible = occ.isVisible(props);
						const id = (props as { id?: string } | null)?.id;
						if (id && occ.getGroup) name = occ.getGroup(id)?.name ?? null;
					} catch {
						visible = true;
					}
				}
				marked.push({ visible, name });
				break;
			}
			case 'endMarkedContent':
				marked.pop();
				break;
			case 'setGState': {
				const entries = Array.isArray(args[0]) ? (args[0] as unknown[]) : [];
				st = { ...st };
				for (const e of entries) {
					if (!Array.isArray(e)) continue;
					const [k, v] = e as [string, unknown];
					if (k === 'ca') st.fillAlpha = num(v, 1);
					else if (k === 'SMask') st.softMask = Boolean(v);
					else if (k === 'BM') st.normalBlend = v == null || v === 'source-over' || v === 'Normal';
					else if (k === 'Font' && Array.isArray(v)) {
						st.font = typeof v[0] === 'string' ? v[0] : st.font;
						st.fontSize = num(v[1], st.fontSize);
					}
				}
				break;
			}
			case 'setFillRGBColor':
				st = { ...st, fill: typeof args[0] === 'string' ? parseHex(args[0]) : rgbArgs(args) };
				break;
			case 'setStrokeRGBColor':
				st = { ...st, stroke: typeof args[0] === 'string' ? parseHex(args[0]) : rgbArgs(args) };
				break;
			case 'setFillGray': {
				const g = num(args[0]) * 255;
				st = { ...st, fill: [g, g, g] };
				break;
			}
			case 'setFillCMYKColor': {
				const [c, m, y, k] = [0, 1, 2, 3].map((j) => num(args[j]));
				st = {
					...st,
					fill: [255 * (1 - c) * (1 - k), 255 * (1 - m) * (1 - k), 255 * (1 - y) * (1 - k)]
				};
				break;
			}
			case 'setFillColorN':
			case 'setFillColor':
			case 'setFillColorSpace':
				// Patterns / unconverted spaces: colour unknown (contrast not judged).
				if (op !== 'setFillColorSpace')
					st = { ...st, fill: typeof args[0] === 'string' ? parseHex(args[0]) : null };
				break;
			case 'clip':
			case 'eoClip':
				pendingClip = true;
				break;
			case 'constructPath': {
				const paintOp = names[num(args[0], -1)];
				const mm = args[2] as ArrayLike<number> | null | undefined;
				if (mm && mm.length >= 4 && Number.isFinite(mm[0])) {
					const box = boxOf(st.ctm, mm[0], mm[1], mm[2], mm[3]);
					if (pendingClip) {
						st = { ...st, clip: st.clip ? intersect(st.clip, box) : box };
						pendingClip = false;
					}
					// Fills only: clip-only (`W n`) and stroked paths paint no area here.
					if (paintOp && FILL_PATH.has(paintOp))
						addPaint(
							box,
							st.fill,
							'shape',
							st.fillAlpha >= OPAQUE_ALPHA && !st.softMask && st.normalBlend,
							i,
							undefined,
							subpathBoxes(args[1], st.ctm)
						);
				} else pendingClip = false;
				break;
			}
			case 'shadingFill':
				addPaint(
					st.clip ?? { x0: -1e6, y0: -1e6, x1: 1e6, y1: 1e6 },
					null,
					'shading',
					st.fillAlpha >= OPAQUE_ALPHA && !st.softMask && st.normalBlend,
					i
				);
				break;
			case 'paintImageXObject':
			case 'paintInlineImageXObject':
			case 'paintImageXObjectRepeat':
				addPaint(
					boxOf(st.ctm, 0, 0, 1, 1),
					null,
					'image',
					st.fillAlpha >= OPAQUE_ALPHA &&
						!st.softMask &&
						st.normalBlend &&
						imageOpaque(page, args[0]),
					i,
					typeof args[0] === 'string' && op !== 'paintImageXObjectRepeat'
						? { id: args[0], ctm: st.ctm }
						: undefined
				);
				break;
			case 'paintSolidColorImageMask':
				addPaint(
					boxOf(st.ctm, 0, 0, 1, 1),
					st.fill,
					'shape',
					st.fillAlpha >= OPAQUE_ALPHA && !st.softMask && st.normalBlend,
					i
				);
				break;
			case 'beginText':
				tm = IDENTITY;
				tlm = IDENTITY;
				break;
			case 'setFont':
				st = { ...st, font: typeof args[0] === 'string' ? args[0] : null, fontSize: num(args[1]) };
				break;
			case 'setTextMatrix': {
				const m = matrixArg(Array.isArray(args[0]) || ArrayBuffer.isView(args[0]) ? args[0] : args);
				if (m) {
					tm = m;
					tlm = m;
				}
				break;
			}
			case 'moveText':
				moveText(num(args[0]), num(args[1]));
				break;
			case 'setLeadingMoveText':
				st = { ...st, leading: -num(args[1]) };
				moveText(num(args[0]), num(args[1]));
				break;
			case 'nextLine':
				moveText(0, -st.leading);
				break;
			case 'setLeading':
				st = { ...st, leading: num(args[0]) };
				break;
			case 'setCharSpacing':
				st = { ...st, charSpacing: num(args[0]) };
				break;
			case 'setWordSpacing':
				st = { ...st, wordSpacing: num(args[0]) };
				break;
			case 'setHScale':
				st = { ...st, hScale: num(args[0], 100) / 100 };
				break;
			case 'setTextRise':
				st = { ...st, rise: num(args[0]) };
				break;
			case 'setTextRenderingMode':
				st = { ...st, renderMode: num(args[0]) };
				break;
			case 'showText':
			case 'showSpacedText':
				show(args[0], i);
				break;
			case 'nextLineShowText':
				moveText(0, -st.leading);
				show(args[0], i);
				break;
			case 'nextLineSetSpacingShowText':
				st = { ...st, wordSpacing: num(args[0]), charSpacing: num(args[1]) };
				moveText(0, -st.leading);
				show(args[2], i);
				break;
			default:
				break;
		}
	}
	return { runs, glyphs, paints };
}

function rgbArgs(args: unknown[]): Rgb | null {
	if (args.length < 3) return null;
	const [r, g, b] = [num(args[0]), num(args[1]), num(args[2])];
	const scale = r <= 1 && g <= 1 && b <= 1 ? 255 : 1;
	return [r * scale, g * scale, b * scale];
}

// ---------------------------------------------------------------- classification

interface Verdict {
	kind: FindingKind;
	detail: string;
	/** Severity when the text is not instruction-like (default warning). */
	benign?: FindingSeverity;
}

const median = (xs: number[]) => {
	const s = [...xs].sort((a, b) => a - b);
	return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

function classifyRuns(
	walk: Walk,
	view: Box,
	pageArea: number,
	sample: (image: { id: string; ctm: Matrix }, box: Box) => Rgb[] | null
): (Verdict | null)[] {
	const { runs, paints } = walk;
	const images = paints.filter((p) => p.what === 'image');
	let coverage = 0;
	for (const im of images) coverage += area(intersect(im.box, view));
	const scanLike = pageArea > 0 && coverage / pageArea >= SCAN_IMAGE_COVERAGE;
	// Share of the page's text drawn in an invisible render mode (OCR-like text layer).
	let textChars = 0;
	let invisibleChars = 0;
	for (const r of runs) {
		const n = nonWs(r.text);
		textChars += n;
		if (r.ocVisible && (r.renderMode === 3 || r.renderMode === 7)) invisibleChars += n;
	}
	const ocrLike =
		invisibleChars >= OCR_LAYER_MIN_CHARS && invisibleChars >= OCR_LAYER_FRACTION * textChars;
	return runs.map((r) => {
		if (!r.ocVisible)
			return {
				kind: 'pdf-annotation-text',
				detail: `In an optional-content layer that is hidden by default${r.ocName ? ` ("${r.ocName}")` : ''}`
			};
		if (r.renderMode === 3 || r.renderMode === 7) {
			const ocr =
				scanLike && images.some((im) => fractionInside(r.box, im.box) >= BACKGROUND_FRACTION);
			if (!ocr)
				return ocrLike
					? {
							kind: 'pdf-invisible-render',
							detail: `Text rendering mode ${r.renderMode}: the page's text is almost all invisible (typical of the OCR text layer of a scan)`,
							benign: 'info'
						}
					: {
							kind: 'pdf-invisible-render',
							detail: `Text rendering mode ${r.renderMode} (${r.renderMode === 3 ? 'invisible' : 'clipping only'}): not painted`
						};
		}
		const visibleArea = r.clip ? intersect(view, r.clip) : view;
		if (fractionInside(r.box, visibleArea) < MIN_VISIBLE_FRACTION) {
			const outsidePage = fractionInside(r.box, view) < MIN_VISIBLE_FRACTION;
			return {
				kind: 'pdf-off-page-text',
				detail: outsidePage
					? `Outside the visible page area (page ${round(view.x0)}–${round(view.x1)} × ${round(view.y0)}–${round(view.y1)})`
					: 'Clipped away (outside the clipping path)'
			};
		}
		if (r.renderMode === 3 || r.renderMode === 7) return null; // OCR layer of a scanned page
		// Covered by later opaque paints: they must paint (not just bound) most of the glyphs' core.
		// Translucent / blended / soft-masked paints are not opaque; clip-only and stroked paths are
		// not paints; thin rules cover at most one sample row of the core.
		const cover = paintedFraction(
			r.core,
			paints.filter((p) => p.order > r.order && p.opaque && overlaps(p.box, r.core))
		);
		if (cover.top && cover.fraction >= COVER_FRACTION) {
			const p = cover.top;
			return {
				kind: 'pdf-covered-text',
				detail:
					p.what === 'image'
						? 'Drawn underneath an image that covers it'
						: `Drawn underneath an opaque ${p.what === 'shading' ? 'shading' : `filled shape${p.color ? ` (${toHex(p.color)})` : ''}`} painted later`
			};
		}
		// Low contrast against the background beneath (painter's model; default white page).
		if (r.alpha <= NEAR_TRANSPARENT_ALPHA)
			return {
				kind: 'pdf-low-contrast-text',
				detail: `Nearly transparent text (opacity ${round(r.alpha)})`
			};
		if (r.color) {
			let bg: Rgb | null = WHITE;
			let bgWhat = 'white page';
			for (let k = paints.length - 1; k >= 0; k--) {
				const p = paints[k];
				if (p.order >= r.order || !p.opaque || !overlaps(p.box, r.box)) continue;
				// A multi-subpath shape (a batched table grid) is a background only where it paints.
				const under = p.parts ? paintedFraction(r.box, [p]).fraction : fractionInside(r.box, p.box);
				if (under >= BACKGROUND_FRACTION) {
					bg = p.color;
					bgWhat = p.what === 'shape' && p.color ? `${toHex(p.color)} filled shape` : p.what;
					if (p.what === 'image' && p.image) {
						// The image's own pixels under the text: the median contrast decides.
						const px = sample(p.image, r.box);
						const fg = r.color;
						if (px) {
							const ratio = median(px.map((c) => contrastRatio(fg, c)));
							if (ratio < MIN_CONTRAST_RATIO)
								return {
									kind: 'pdf-low-contrast-text',
									detail: `Text colour ${toHex(fg)} on an image of nearly the same colour (median contrast ${ratio.toFixed(2)}:1 over its pixels)`
								};
						}
					}
					break;
				}
			}
			if (bg) {
				const ratio = contrastRatio(r.color, bg);
				if (ratio < MIN_CONTRAST_RATIO)
					return {
						kind: 'pdf-low-contrast-text',
						detail: `Text colour ${toHex(r.color)} on ${bgWhat === 'white page' ? 'the default white page' : `a ${bgWhat}`} background (contrast ${ratio.toFixed(2)}:1)`
					};
			}
		}
		if (r.size < PDF_TINY_FONT_PT)
			return {
				kind: 'pdf-tiny-text',
				detail: `Effective font size ${r.size.toFixed(2)} pt (below ${PDF_TINY_FONT_PT} pt)`
			};
		return null;
	});
}

// ---------------------------------------------------------------- text items ↔ glyph runs

interface TextItem {
	str: string;
	hasEOL: boolean;
}

/** Window searched for the next matching glyph (inside an item / at an item's start). */
const ALIGN_WINDOW = 64;
const ALIGN_WINDOW_START = 4096;

/** For each item character: the run index it was drawn by (whitespace: -1, unknown: -1). */
function alignItems(items: TextItem[], glyphs: Glyph[]): number[][] {
	let p = 0;
	return items.map((it) => {
		const chars = Array.from(it.str);
		const out = new Array<number>(chars.length).fill(-1);
		let first = true;
		chars.forEach((c, i) => {
			if (/\s/u.test(c)) return;
			const target = c.normalize('NFKC')[0] ?? c;
			const lim = Math.min(glyphs.length, p + (first ? ALIGN_WINDOW_START : ALIGN_WINDOW));
			first = false;
			for (let q = p; q < lim; q++) {
				if (glyphs[q].ch === target) {
					out[i] = glyphs[q].run;
					p = q + 1;
					return;
				}
			}
			out[i] = glyphs[Math.min(p, glyphs.length - 1)]?.run ?? -1;
		});
		return out;
	});
}

interface CharRef {
	item: number;
	char: number;
}

interface BuiltSegment extends DetectedSegment {
	chars: CharRef[];
}

/**
 * Join items like the existing extractor (str + "\n" when hasEOL), leaving out hidden characters.
 * Whitespace takes the verdict of its non-whitespace neighbours when both share it.
 */
function buildText(
	items: TextItem[],
	charRuns: number[][],
	verdicts: (Verdict | null)[],
	runs: Run[],
	suppressed: Set<string>
): { visibleText: string; segments: BuiltSegment[] } {
	let vis = '';
	const segments: BuiltSegment[] = [];
	let open: (BuiltSegment & { box: Box | null; runSet: Set<number> }) | null = null;
	let pendingWs = '';
	const close = () => {
		if (open) {
			open.bbox = open.box ? toFindingBox(open.box) : null;
			const { box: _box, runSet: _runs, ...seg } = open;
			void _box;
			void _runs;
			segments.push(seg);
		}
		open = null;
	};
	items.forEach((it, ii) => {
		const chars = Array.from(it.str);
		const runOf = charRuns[ii];
		const verdictAt = (i: number): Verdict | null => {
			if (suppressed.has(`${ii}:${i}`)) return null;
			const r = runOf[i];
			return r >= 0 ? (verdicts[r] ?? null) : null;
		};
		// Verdicts per char, whitespace resolved from neighbours.
		const v: (Verdict | null)[] = chars.map((c, i) => (/\s/u.test(c) ? null : verdictAt(i)));
		for (let i = 0; i < chars.length; i++) {
			if (!/\s/u.test(chars[i])) continue;
			let a = i - 1;
			while (a >= 0 && /\s/u.test(chars[a])) a--;
			let b = i + 1;
			while (b < chars.length && /\s/u.test(chars[b])) b++;
			const va = a >= 0 ? v[a] : null;
			const vb = b < chars.length ? v[b] : null;
			if (va && vb && va.kind === vb.kind) v[i] = va;
		}
		let anyHidden = false;
		chars.forEach((c, i) => {
			const verdict = v[i];
			if (!verdict) {
				if (open && /\s/u.test(c)) {
					pendingWs += c;
					return;
				}
				if (pendingWs) {
					vis += pendingWs;
					pendingWs = '';
				}
				close();
				vis += c;
				return;
			}
			anyHidden = true;
			const cur = open;
			if (!cur || cur.kind !== verdict.kind || cur.detail !== verdict.detail) {
				if (pendingWs) {
					vis += pendingWs;
					pendingWs = '';
				}
				close();
				open = {
					text: '',
					kind: verdict.kind,
					bbox: null,
					offset: vis.length,
					inline: true,
					detail: verdict.detail,
					benignSeverity: verdict.benign ?? 'warning',
					chars: [],
					box: null,
					runSet: new Set()
				};
			}
			const seg = open as unknown as BuiltSegment & { box: Box | null; runSet: Set<number> };
			if (pendingWs) {
				seg.text += pendingWs;
				pendingWs = '';
			}
			seg.text += c;
			seg.chars.push({ item: ii, char: i });
			const r = runOf[i];
			if (r >= 0 && !seg.runSet.has(r)) {
				seg.runSet.add(r);
				seg.box = union(seg.box, runs[r].box);
			}
		});
		if (it.hasEOL) {
			if (open && anyHidden && !chars.some((c, i) => !v[i] && !/\s/u.test(c))) {
				// A wholly hidden line: the line break belongs to the hidden text.
				pendingWs += '\n';
			} else if (!anyHidden || (vis && !vis.endsWith('\n'))) {
				if (pendingWs) {
					vis += pendingWs;
					pendingWs = '';
				}
				close();
				vis += '\n';
			}
		}
	});
	if (pendingWs && !open) vis += pendingWs;
	close();
	for (const s of segments) s.text = s.text.replace(/\s+$/, '');
	return { visibleText: vis, segments };
}

const nonWs = (s: string) => s.replace(/\s+/g, '').length;

// ---------------------------------------------------------------- annotations & metadata

/** Annotation flags (PDF 32000 Table 165). */
const ANNOT_HIDDEN = 2;
const ANNOT_NOVIEW = 32;
/** Subtypes whose text is painted on the page (when they have an appearance). */
const DISPLAYED_SUBTYPES = new Set(['FreeText', 'Widget']);

interface AnnotLike {
	subtype?: string;
	annotationFlags?: number;
	rect?: number[];
	contentsObj?: { str?: string };
	richText?: { str?: string };
	fieldValue?: unknown;
	alternativeText?: string;
	textContent?: string[];
	fieldName?: string;
}

function annotationTexts(a: AnnotLike): string[] {
	const out: string[] = [];
	const add = (s: unknown) => {
		if (typeof s === 'string' && s.trim() && !out.includes(s.trim())) out.push(s.trim());
	};
	add(a.contentsObj?.str);
	add(a.richText?.str);
	if (Array.isArray(a.fieldValue)) a.fieldValue.forEach(add);
	else add(a.fieldValue);
	add(a.alternativeText);
	if (Array.isArray(a.textContent)) add(a.textContent.join(' '));
	return out;
}

function annotationSegments(
	annots: unknown[],
	view: Box,
	page: number,
	extra: ReturnType<typeof scanText>
): DetectedSegment[] {
	const out: DetectedSegment[] = [];
	for (const raw of annots) {
		const a = raw as AnnotLike;
		if (!a || a.subtype === 'Popup' || a.subtype === 'Link') continue;
		const text = annotationTexts(a).join('\n');
		if (!text) continue;
		const flags = num(a.annotationFlags);
		const rect =
			a.rect && a.rect.length >= 4
				? { x0: a.rect[0], y0: a.rect[1], x1: a.rect[2], y1: a.rect[3] }
				: null;
		const flagged = (flags & ANNOT_HIDDEN) !== 0 || (flags & ANNOT_NOVIEW) !== 0;
		const offPage = rect ? fractionInside(rect, view) < MIN_VISIBLE_FRACTION : false;
		const displayed = DISPLAYED_SUBTYPES.has(a.subtype ?? '') && !flagged && !offPage;
		const bbox = rect ? toFindingBox(rect) : null;
		if (displayed) {
			// Painted on the page: not hidden, but still checked for instructions / Unicode tricks.
			extra.push(...scanText(text, { page, bbox, source: `${a.subtype} annotation` }));
			continue;
		}
		const why = flagged
			? 'flagged hidden'
			: offPage
				? 'placed outside the page'
				: 'only shown when a reader opens the note';
		out.push({
			text,
			kind: 'pdf-annotation-text',
			bbox,
			offset: 0,
			inline: false,
			detail: `${a.subtype ?? 'Annotation'} annotation${a.fieldName ? ` (field "${a.fieldName}")` : ''} text, ${why}`,
			benignSeverity: flagged || offPage ? 'warning' : 'info'
		});
	}
	return out;
}

const INFO_SKIP = new Set([
	'PDFFormatVersion',
	'Language',
	'EncryptFilterName',
	'IsLinearized',
	'IsAcroFormPresent',
	'IsXFAPresent',
	'IsCollectionPresent',
	'IsSignaturesPresent',
	'CreationDate',
	'ModDate'
]);

async function metadataTexts(pdf: {
	getMetadata(): Promise<{ info: unknown; metadata: unknown }>;
}): Promise<DocumentText[]> {
	const out: DocumentText[] = [];
	const seen = new Set<string>();
	const add = (field: string, v: unknown) => {
		if (typeof v !== 'string' || !v.trim()) return;
		const key = v.trim();
		if (seen.has(key)) return;
		seen.add(key);
		out.push({ kind: 'pdf-metadata', field, text: key });
	};
	try {
		const { info, metadata } = await pdf.getMetadata();
		const entries = Object.entries((info ?? {}) as Record<string, unknown>);
		for (const [k, v] of entries) {
			if (INFO_SKIP.has(k)) continue;
			if (k === 'Custom' && v && typeof v === 'object')
				for (const [ck, cv] of Object.entries(v as Record<string, unknown>))
					add(`Custom/${ck}`, cv);
			else add(k, v);
		}
		const all = (metadata as { getAll?: () => unknown } | null)?.getAll?.();
		const xmp =
			all instanceof Map
				? [...all.entries()]
				: Object.entries((all ?? {}) as Record<string, unknown>);
		for (const [k, v] of xmp) add(`XMP ${String(k)}`, v);
	} catch {
		// unreadable metadata: nothing to report
	}
	return out;
}

/** Encryption filter name and permission flags as pdf.js reports them (null when unknown). */
async function encryptionFacts(pdf: {
	getMetadata(): Promise<{ info: unknown; metadata: unknown }>;
}): Promise<{ encrypted: string | null; permissions: number[] | null }> {
	let encrypted: string | null = null;
	let permissions: number[] | null = null;
	try {
		const info = (await pdf.getMetadata()).info as { EncryptFilterName?: unknown } | null;
		if (typeof info?.EncryptFilterName === 'string' && info.EncryptFilterName)
			encrypted = info.EncryptFilterName;
	} catch {
		/* unknown */
	}
	try {
		const p = await (
			pdf as unknown as { getPermissions?: () => Promise<number[] | null> }
		).getPermissions?.();
		permissions = Array.isArray(p) ? p : null;
	} catch {
		/* unknown */
	}
	return { encrypted, permissions };
}

// ---------------------------------------------------------------- scanPdf

async function scanPage(
	page: PageLike,
	pageNo: number,
	ops: Ops,
	occ: OptionalContent | null
): Promise<DetectedPage & { extra: ReturnType<typeof scanText> }> {
	const [tc, ol, annots] = await Promise.all([
		page.getTextContent(),
		page.getOperatorList(),
		page.getAnnotations().catch(() => [] as unknown[])
	]);
	const [vx0, vy0, vx1, vy1] = page.view;
	const view: Box = {
		x0: Math.min(vx0, vx1),
		y0: Math.min(vy0, vy1),
		x1: Math.max(vx0, vx1),
		y1: Math.max(vy0, vy1)
	};
	const walk = walkOperators(page, ol, ops, occ);
	const verdicts = classifyRuns(walk, view, area(view), (im, box) => sampleImage(page, im, box));
	const items: TextItem[] = tc.items
		.filter((x): x is TextItem => typeof (x as TextItem).str === 'string')
		.map((x) => ({ str: x.str, hasEOL: Boolean(x.hasEOL) }));
	const charRuns = alignItems(items, walk.glyphs);
	const suppressed = new Set<string>();
	let built = buildText(items, charRuns, verdicts, walk.runs, suppressed);
	// Ignore tiny hidden fragments (stray glyphs, bullets, spacers): they stay in the visible text.
	const small = built.segments.filter((s) => nonWs(s.text) < MIN_HIDDEN_CHARS);
	if (small.length) {
		for (const s of small) for (const c of s.chars) suppressed.add(`${c.item}:${c.char}`);
		built = buildText(items, charRuns, verdicts, walk.runs, suppressed);
	}
	// Hidden runs pdf.js left out of getTextContent() (e.g. text far outside the page): side segments.
	const matched = new Set<number>();
	for (const cr of charRuns) for (const r of cr) if (r >= 0) matched.add(r);
	const orphans: { text: string; verdict: Verdict; box: Box; lastRun: number }[] = [];
	walk.runs.forEach((r, i) => {
		const v = verdicts[i];
		if (!v || matched.has(i) || !r.text.trim()) return;
		const last = orphans.at(-1);
		if (
			last &&
			last.verdict.kind === v.kind &&
			last.verdict.detail === v.detail &&
			last.lastRun === i - 1
		) {
			last.text += ` ${r.text.trim()}`;
			last.box = union(last.box, r.box);
			last.lastRun = i;
		} else orphans.push({ text: r.text.trim(), verdict: v, box: r.box, lastRun: i });
	});
	const orphanSegments: DetectedSegment[] = orphans
		.filter((o) => nonWs(o.text) >= MIN_HIDDEN_CHARS)
		.map((o) => ({
			text: o.text,
			kind: o.verdict.kind,
			bbox: toFindingBox(o.box),
			offset: built.visibleText.length,
			inline: false,
			detail: `${o.verdict.detail}; not part of the extracted page text`,
			benignSeverity: o.verdict.benign ?? 'warning'
		}));
	const extra: ReturnType<typeof scanText> = [];
	const side = annotationSegments(annots, view, pageNo, extra).map((s) => ({
		...s,
		offset: built.visibleText.length
	}));
	const segments: DetectedSegment[] = built.segments.map(({ chars: _c, ...s }) => {
		void _c;
		return s;
	});
	return {
		page: pageNo,
		visibleText: built.visibleText,
		segments: [...segments, ...orphanSegments, ...side],
		extra
	};
}

async function plainText(page: PageLike): Promise<string> {
	try {
		const tc = await page.getTextContent();
		return tc.items
			.filter((x): x is TextItem => typeof (x as TextItem).str === 'string')
			.map((x) => x.str + (x.hasEOL ? '\n' : ''))
			.join('');
	} catch {
		return '';
	}
}

/**
 * Scan a PDF for hidden / AI-targeted content. Pages are 1-based like the existing extractor; a
 * page's visibleText equals the extractor's text for that page minus hidden text. Throws when pdf.js
 * cannot open the file (callers treat that like an extraction error).
 */
export async function scanPdf(bytes: Uint8Array): Promise<ScanResult> {
	const pdfjs = (await getResolvedPDFJS()) as unknown as { OPS: Ops };
	// pdf.js may transfer/detach the buffer; give it a copy.
	const pdf = await getDocumentProxy(new Uint8Array(bytes), { verbosity: 0 });
	try {
		let occ: OptionalContent | null = null;
		try {
			occ = await pdf.getOptionalContentConfig();
		} catch {
			occ = null;
		}
		const pages: DetectedPage[] = [];
		const extra: ReturnType<typeof scanText> = [];
		for (let n = 1; n <= pdf.numPages; n++) {
			const page = (await pdf.getPage(n)) as unknown as PageLike;
			try {
				const r = await scanPage(page, n, pdfjs.OPS, occ);
				extra.push(...r.extra);
				pages.push({ page: r.page, visibleText: r.visibleText, segments: r.segments });
			} catch {
				// A page pdf.js cannot analyse: keep its plain extracted text, unclassified.
				pages.push({ page: n, visibleText: await plainText(page), segments: [] });
			} finally {
				page.cleanup();
			}
		}
		const result = buildResult(pages, await metadataTexts(pdf));
		result.findings = dedupeFindings([
			...result.findings,
			...extra,
			...pdfActiveContentFromBytes(bytes, await encryptionFacts(pdf))
		]);
		result.findings = withFingerprints(result.findings, sha256Hex(bytes));
		return result;
	} finally {
		await (pdf as unknown as { destroy?: () => Promise<void> }).destroy?.().catch(() => {});
	}
}
