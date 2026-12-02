// Quote verification: does a judge-cited quote actually appear in the document text?
import type { DocumentPage, Evidence } from '#lib/types';

/** Case/whitespace/punctuation-variant normalization used for substring matching. */
export function normalizeText(s: string): string {
	return s
		.normalize('NFKC')
		.replace(/­/g, '') // soft hyphen
		.replace(/(\p{L})-\s*\n\s*(\p{L})/gu, '$1$2') // de-hyphenate line breaks
		.replace(/[‘’‚‛′`]/g, "'")
		.replace(/[“”„‟″]/g, '"')
		.replace(/[‐-―−]/g, '-')
		.replace(/…/g, '...')
		.toLowerCase()
		.replace(/\s+/g, ' ')
		.trim();
}

export function tokenize(s: string): string[] {
	return normalizeText(s).match(/[\p{L}\p{N}]+/gu) ?? [];
}

/**
 * Best multiset token overlap of `quote` against any window of `page` tokens of the same length:
 * max over windows of |quote ∩ window| / |quote|.
 */
export function tokenOverlap(quoteTokens: string[], pageTokens: string[]): number {
	const n = quoteTokens.length;
	if (n === 0) return 0;
	const need = new Map<string, number>();
	for (const t of quoteTokens) need.set(t, (need.get(t) ?? 0) + 1);
	const have = new Map<string, number>();
	let matched = 0;
	let best = 0;
	const add = (t: string) => {
		const h = (have.get(t) ?? 0) + 1;
		have.set(t, h);
		if (h <= (need.get(t) ?? 0)) matched++;
	};
	const remove = (t: string) => {
		const h = have.get(t) ?? 0;
		if (h <= (need.get(t) ?? 0)) matched--;
		have.set(t, h - 1);
	};
	for (let i = 0; i < pageTokens.length; i++) {
		add(pageTokens[i]);
		if (i >= n) remove(pageTokens[i - n]);
		if (matched > best) {
			best = matched;
			if (best === n) break;
		}
	}
	return best / n;
}

export const FUZZY_THRESHOLD = 0.8;

/** Does `quote` occur in `pageText`? Normalized substring (each "..."-separated fragment), else token overlap ≥ 0.8. */
export function quoteMatches(
	quote: string,
	pageText: string,
	threshold = FUZZY_THRESHOLD
): boolean {
	const q = normalizeText(quote)
		.replace(/^["']+|["']+$/g, '')
		.trim();
	if (!q) return false;
	const page = normalizeText(pageText);
	const fragments = q
		.split(/\s*\.{3}\s*|\s*\[\.{3}\]\s*/)
		.map((f) => f.trim())
		.filter((f) => f.length > 0);
	if (fragments.length && fragments.every((f) => page.includes(f))) return true;
	const qt = tokenize(q);
	if (qt.length < 3) return false; // too short to judge fuzzily
	return tokenOverlap(qt, tokenize(pageText)) >= threshold;
}

/**
 * Map a judge-cited file name onto one of the submission's file names: exact, then case-insensitive,
 * then by basename. null when it matches none.
 */
export function resolveFileName(
	cited: string | null | undefined,
	fileNames: string[]
): string | null {
	const c = (cited ?? '').trim();
	if (!c) return null;
	if (fileNames.includes(c)) return c;
	const lower = c.toLowerCase();
	const ci = fileNames.find((f) => f.toLowerCase() === lower);
	if (ci) return ci;
	const base = (s: string) => (s.split(/[\\/]/).pop() ?? s).toLowerCase();
	return fileNames.find((f) => base(f) === base(c)) ?? null;
}

/** The submission's distinct file names, in page order. */
export function fileNamesOf(pages: DocumentPage[]): string[] {
	return [...new Set(pages.map((p) => p.fileName))];
}

/**
 * Verify a cited quote. Searches the cited file + page first, then the rest of that file, then every
 * page of every file; when found elsewhere, `file` and `page` are corrected to where it actually
 * occurs. Unverifiable quotes keep their citation (file normalized to one of the submission's file
 * names, or null). Single-file submissions always get that file's name.
 */
export function verifyEvidence(
	ev: { file?: string | null; page: number | null; quote: string },
	pages: DocumentPage[]
): Evidence {
	const quote = (ev.quote ?? '').trim();
	const names = fileNamesOf(pages);
	const file = resolveFileName(ev.file, names) ?? (names.length === 1 ? names[0] : null);
	const tried = new Set<DocumentPage>();
	const search = (candidates: DocumentPage[]): Evidence | null => {
		for (const p of candidates) {
			if (tried.has(p)) continue;
			tried.add(p);
			if (quoteMatches(quote, p.text))
				return { file: p.fileName, page: p.page, quote, verified: true };
		}
		return null;
	};
	const inFile = file ? pages.filter((p) => p.fileName === file) : pages;
	return (
		(ev.page != null ? search(inFile.filter((p) => p.page === ev.page)) : null) ??
		search(inFile) ??
		search(pages) ?? { file, page: ev.page ?? null, quote, verified: false }
	);
}
