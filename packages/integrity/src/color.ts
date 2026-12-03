// Colour helpers for the low-contrast detectors (PDF and DOCX).

/**
 * Text whose WCAG contrast ratio against its background is below this is treated as not readable
 * (hidden). 1.0 = identical colours; white on #F2F2F2 ≈ 1.12; light grey #CCCCCC on white ≈ 1.6 (still
 * readable, not flagged). Deliberately low to avoid flagging pale-but-legible design text.
 */
export const MIN_CONTRAST_RATIO = 1.25;

export type Rgb = [number, number, number];

/** "#rrggbb" / "rrggbb" / "rgb" → [r, g, b] (0..255), or null. */
export function parseHex(s: string | null | undefined): Rgb | null {
	if (!s) return null;
	let h = s.trim().replace(/^#/, '');
	if (/^[0-9a-f]{3}$/i.test(h)) h = h.replace(/./g, (c) => c + c);
	if (!/^[0-9a-f]{6}$/i.test(h)) return null;
	return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

export function toHex([r, g, b]: Rgb): string {
	return (
		'#' +
		[r, g, b]
			.map((v) => Math.round(v).toString(16).padStart(2, '0'))
			.join('')
			.toUpperCase()
	);
}

/** WCAG relative luminance (0 black .. 1 white). */
export function luminance([r, g, b]: Rgb): number {
	const lin = (v: number) => {
		const c = v / 255;
		return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
	};
	return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** WCAG contrast ratio (1 .. 21). */
export function contrastRatio(a: Rgb, b: Rgb): number {
	const [l1, l2] = [luminance(a), luminance(b)].sort((x, y) => y - x);
	return (l1 + 0.05) / (l2 + 0.05);
}

export const WHITE: Rgb = [255, 255, 255];
export const BLACK: Rgb = [0, 0, 0];

/** Word highlight colour names (w:highlight w:val) → RGB. */
export const HIGHLIGHT: Record<string, Rgb> = {
	black: [0, 0, 0],
	blue: [0, 0, 255],
	cyan: [0, 255, 255],
	green: [0, 255, 0],
	magenta: [255, 0, 255],
	red: [255, 0, 0],
	yellow: [255, 255, 0],
	white: [255, 255, 255],
	darkBlue: [0, 0, 139],
	darkCyan: [0, 139, 139],
	darkGreen: [0, 100, 0],
	darkMagenta: [139, 0, 139],
	darkRed: [139, 0, 0],
	darkYellow: [128, 128, 0],
	darkGray: [169, 169, 169],
	lightGray: [211, 211, 211]
};
