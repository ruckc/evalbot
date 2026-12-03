// Quote verification: does a judge-cited quote actually appear in the document text?
import {
	activeFlags,
	locateSpan,
	quoteHitsHidden,
	withoutAcceptedSegments,
	type AcceptedFindings,
	type FlaggedSpan,
	type ScannedPage
} from '@evalbot/integrity';
import type { DocumentPage, Evidence } from '#lib/types';

/** Integrity data of a submission for attributing evidence (see repo.getJudgeView). */
export interface EvidenceIntegrity {
	/** Scanned pages per file id (files without a scan are absent → source left unset). */
	scans: Map<string, ScannedPage[]>;
	/** Screening-flagged spans per file id (candidate-text offsets). */
	flagged: Map<string, FlaggedSpan[]>;
	/** Reviewer-accepted findings per file id: their text counts as visible. */
	accepted?: Map<string, AcceptedFindings>;
}

/**
 * Where a (verified or not) evidence quote comes from: 'hidden' when it matches hidden text
 * (quoteHitsHidden), 'flagged' when it lies in a passage flagged by LLM screening, else 'visible'.
 * Accepted findings count as visible text (their hidden segments and flags are ignored here).
 * Left unset when the cited file was never scanned.
 */
export function evidenceSource(
	ev: Evidence,
	pages: DocumentPage[],
	integ: EvidenceIntegrity | undefined
): Evidence['source'] {
	if (!integ) return undefined;
	const names = fileNamesOf(pages);
	const fileName = ev.file ?? (names.length === 1 ? names[0] : null);
	const fileId = pages.find((p) => p.fileName === fileName)?.fileId;
	const scan = fileId ? integ.scans.get(fileId) : undefined;
	if (!fileId || !scan) return undefined;
	const pageHint = ev.verified ? ev.page : null;
	const accepted = integ.accepted?.get(fileId) ?? null;
	if (quoteHitsHidden(ev.quote, withoutAcceptedSegments(scan, accepted), pageHint)) return 'hidden';
	const flags = activeFlags(integ.flagged.get(fileId) ?? [], accepted);
	const candidates = pageHint != null ? [pageHint] : [...new Set(flags.map((f) => f.page))];
	for (const page of candidates) {
		const mine = flags.filter((f) => f.page === page);
		if (!mine.length) continue;
		const span = locateSpan(
			scan,
			{ page, startOffset: 0, endOffset: Number.MAX_SAFE_INTEGER },
			ev.quote
		);
		if (span && mine.some((f) => f.start < span.end && f.end > span.start)) return 'flagged';
	}
	return 'visible';
}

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
