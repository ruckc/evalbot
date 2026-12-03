// Ordinary PDF tables must not produce 'pdf-covered-text' (or other hidden-text) findings, while text
// that really is painted over stays flagged. The fixtures mimic how common generators draw tables:
// borders as thin filled rectangles (often many `re` in ONE path, before or after the cell text),
// stroked rules, shaded header rows, zebra striping, per-cell clip rectangles and translucent
// highlights drawn over the text.
import { describe, expect, it } from 'vitest';
import { buildPdf, textOp } from './fixtures.ts';
import { scanPdf } from '../src/pdf.ts';
import type { ScanResult } from '../src/types.ts';

const byKind = (r: ScanResult, k: string) => r.findings.filter((f) => f.kind === k);

/** A 3 × 4 table: top-left corner (X, TOP), column width COL, row height ROW (tight: 14 pt for 12 pt text). */
const X = 72;
const TOP = 700;
const COL = 150;
const ROW = 14;
const COLS = 3;
const ROWS = 4;
const SIZE = 12;
const cellText = (r: number, c: number) =>
	r === 0 ? `Header ${c + 1}` : `Row ${r} value ${c + 1}`;
const rowY = (r: number) => TOP - (r + 1) * ROW; // bottom edge of row r

/** The cell texts (baseline 3 pt above the row's bottom edge). */
function cells(wrap: (r: number, c: number, op: string) => string = (_r, _c, op) => op): string {
	const out: string[] = [];
	for (let r = 0; r < ROWS; r++)
		for (let c = 0; c < COLS; c++)
			out.push(wrap(r, c, textOp(cellText(r, c), X + c * COL + 4, rowY(r) + 3, SIZE)));
	return `0 0 0 rg ${out.join(' ')}`; // black text
}

/** Every border as a thin rectangle (`re`), 0.5 pt thick; the caller adds the paint operator. */
function borderRects(t = 0.5): string {
	const out: string[] = [];
	const w = COLS * COL;
	for (let r = 0; r <= ROWS; r++) out.push(`${X} ${TOP - r * ROW} ${w + t} ${t} re`);
	for (let c = 0; c <= COLS; c++)
		out.push(`${X + c * COL} ${rowY(ROWS - 1)} ${t} ${ROWS * ROW} re`);
	return out.join(' ');
}

/** Grid rules as stroked lines (`m l S`). */
function strokedRules(): string {
	const out: string[] = ['0.75 w 0 0 0 RG'];
	const w = COLS * COL;
	for (let r = 0; r <= ROWS; r++) out.push(`${X} ${TOP - r * ROW} m ${X + w} ${TOP - r * ROW} l`);
	for (let c = 0; c <= COLS; c++)
		out.push(`${X + c * COL} ${TOP} m ${X + c * COL} ${rowY(ROWS - 1)} l`);
	return `${out.join(' ')} S`;
}

const rowRect = (r: number) => `${X} ${rowY(r)} ${COLS * COL} ${ROW} re`;

async function scan(content: string, extGStates?: Record<string, string>): Promise<ScanResult> {
	return scanPdf(buildPdf({ pages: [{ content }], extGStates }));
}

async function expectClean(content: string, extGStates?: Record<string, string>) {
	const r = await scan(content, extGStates);
	expect(r.findings).toEqual([]);
	for (let row = 0; row < ROWS; row++)
		for (let c = 0; c < COLS; c++) expect(r.pages[0].visibleText).toContain(cellText(row, c));
}

describe('scanPdf: ordinary tables are not hidden text', () => {
	it('borders as thin rects batched into one path, drawn AFTER the text (Word-style)', async () => {
		await expectClean(`${cells()} 0 0 0 rg ${borderRects()} f`);
	});

	it('borders as thin rects, one fill each, drawn before and after the text', async () => {
		const each = borderRects()
			.split(' re')
			.filter((s) => s.trim())
			.map((s) => `${s.trim()} re f`)
			.join(' ');
		await expectClean(`0 0 0 rg ${each} ${cells()} 0 0 0 rg ${each}`);
	});

	it('dark borders batched into one path BEFORE the text are not its background', async () => {
		// The path's overall bounding box spans the whole table; only the thin rects are painted.
		await expectClean(`0 0 0 rg ${borderRects()} f ${cells()}`);
	});

	it('thicker 1.5 pt borders batched into one even-odd path after the text', async () => {
		await expectClean(`${cells()} 0.2 0.2 0.2 rg ${borderRects(1.5)} f*`);
	});

	it('stroked grid rules drawn after the text (LaTeX / Chrome-style)', async () => {
		await expectClean(`${cells()} ${strokedRules()}`);
	});

	it('shaded header row drawn first, borders after', async () => {
		await expectClean(`0.85 0.85 0.85 rg ${rowRect(0)} f ${cells()} 0 0 0 rg ${borderRects()} f`);
	});

	it('header shading drawn after the text with transparency (ca < 1)', async () => {
		await expectClean(`${cells()} q /GSa gs 0.2 0.4 0.8 rg ${rowRect(0)} f Q`);
	});

	it('header shading drawn after the text with a Multiply blend mode', async () => {
		await expectClean(`${cells()} q /GSm gs 0.8 0.85 1 rg ${rowRect(0)} f Q`, {
			GSm: '/BM /Multiply'
		});
	});

	it('zebra striping: stripes in one path before the text, borders after', async () => {
		await expectClean(
			`0.94 0.94 0.94 rg ${rowRect(1)} ${rowRect(3)} f ${cells()} 0.5 0.5 0.5 rg ${borderRects()} f`
		);
	});

	it('zebra striping: each stripe drawn just before its row', async () => {
		const rows: string[] = [];
		for (let r = 0; r < ROWS; r++) {
			if (r % 2) rows.push(`0.94 0.94 0.94 rg ${rowRect(r)} f`);
			for (let c = 0; c < COLS; c++)
				rows.push(`0 0 0 rg ${textOp(cellText(r, c), X + c * COL + 4, rowY(r) + 3, SIZE)}`);
		}
		await expectClean(`${rows.join(' ')} 0 0 0 rg ${borderRects()} f`);
	});

	it('per-cell clip rectangles (re W n) around the text, and clip-only paths after it', async () => {
		const clipped = cells((r, c, op) => `q ${X + c * COL} ${rowY(r)} ${COL} ${ROW} re W n ${op} Q`);
		const clipAfter = `q ${X} ${rowY(ROWS - 1)} ${COLS * COL} ${ROWS * ROW} re W n Q`;
		await expectClean(`${clipped} ${clipAfter} 0 0 0 rg ${borderRects()} f`);
	});

	it('neighbouring row shading overlapping the descenders of the row above', async () => {
		// Each row's shading is drawn right before its own text, so it is painted after the row above
		// and reaches 2 pt into its glyph boxes (descenders): not covering.
		const rows: string[] = [];
		for (let r = 0; r < ROWS; r++) {
			rows.push(`0.9 0.95 1 rg ${X} ${rowY(r)} ${COLS * COL} ${ROW + 2} re f 0 0 0 rg`);
			for (let c = 0; c < COLS; c++)
				rows.push(textOp(cellText(r, c), X + c * COL + 4, rowY(r) + 3, SIZE));
		}
		await expectClean(rows.join(' '));
	});
});

describe('scanPdf: text painted over inside a table stays flagged', () => {
	const flaggedOnce = async (content: string, detail: RegExp, hidden: string) => {
		const r = await scan(content);
		const f = byKind(r, 'pdf-covered-text');
		expect(f).toHaveLength(1);
		expect(f[0].detail).toMatch(detail);
		expect(f[0].excerpt).toContain(hidden);
		expect(r.pages[0].visibleText).not.toContain(hidden);
		expect(r.pages[0].visibleText).toContain('Header 1');
	};
	// Row 2, column 2 ("Row 2 value 2") gets covered.
	const cellBox = `${X + COL + 1} ${rowY(2) + 0.5} ${COL - 2} ${ROW - 1} re`;

	it('an opaque, differently coloured box over a cell, among batched borders', async () => {
		await flaggedOnce(
			`${cells()} 0 0 0 rg ${borderRects()} f 0.3 0.6 0.3 rg ${cellBox} f`,
			/filled shape \(#4C994C\)/,
			'Row 2 value 2'
		);
	});

	it('a white box over a cell (the classic cover-up) is still flagged', async () => {
		await flaggedOnce(`${cells()} 1 1 1 rg ${cellBox} f`, /filled shape/, 'Row 2 value 2');
	});

	it('an image over a cell', async () => {
		await flaggedOnce(
			`${cells()} q ${COL - 2} 0 0 ${ROW - 1} ${X + COL + 1} ${rowY(2) + 0.5} cm /Im1 Do Q`,
			/image/,
			'Row 2 value 2'
		);
	});

	it('a cover split into two halves in one path (each half alone is not enough)', async () => {
		const half = (COL - 2) / 2;
		await flaggedOnce(
			`${cells()} 0.3 0.3 0.3 rg ${X + COL + 1} ${rowY(2) + 0.5} ${half} ${ROW - 1} re ${X + COL + 1 + half} ${rowY(2) + 0.5} ${half} ${ROW - 1} re f`,
			/filled shape/,
			'Row 2 value 2'
		);
	});

	it('a cover made of stacked thin strips', async () => {
		const strips: string[] = [];
		for (let y = rowY(2) + 0.5; y < rowY(2) + ROW - 0.5; y += 1)
			strips.push(`${X + COL + 1} ${y} ${COL - 2} 1 re f`);
		await flaggedOnce(`${cells()} 1 1 1 rg ${strips.join(' ')}`, /filled shape/, 'Row 2 value 2');
	});
});
