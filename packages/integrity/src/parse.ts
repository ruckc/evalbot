// Text extraction for stored submission files (the pages judges read) with size caps, plus the
// integrity scan. Used in-process and by the parse worker (worker.ts), so a pathological file can be
// cut off by terminating the worker.
import { extractText, getDocumentProxy } from 'unpdf';
import { extractDocx } from './docx-extract.ts';
import { scanDocx } from './docx.ts';
import { scanPdf } from './pdf.ts';
import type { ScanResult } from './types.ts';

export interface ParseLimits {
	/** Max pages per file (PDF: checked before extracting). */
	maxPages: number;
	/** Max extracted characters per file. */
	maxChars: number;
}

export const DEFAULT_PARSE_LIMITS: ParseLimits = { maxPages: 2000, maxChars: 20_000_000 };

/** A file is over a parse limit (page count, characters, time). The message is user-facing. */
export class ParseLimitError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ParseLimitError';
	}
}

export interface ExtractedText {
	pages: { page: number; text: string }[];
	pageBasis: 'pdf' | 'rendered' | 'estimated';
}

function checkChars(pages: { text: string }[], limits: ParseLimits): void {
	const chars = pages.reduce((a, p) => a + p.text.length, 0);
	if (chars > limits.maxChars)
		throw new ParseLimitError(
			`Too much text: ${chars.toLocaleString('en-US')} characters (limit ${limits.maxChars.toLocaleString('en-US')}, EVALBOT_MAX_PARSE_CHARS)`
		);
}

const pageLimit = (n: number, limits: ParseLimits) =>
	new ParseLimitError(
		`Too many pages: ${n.toLocaleString('en-US')} (limit ${limits.maxPages.toLocaleString('en-US')}, EVALBOT_MAX_PARSE_PAGES)`
	);

/** Per-page text of a PDF (1-based pages; unpdf extractText, mergePages false). */
export async function extractPdfPages(
	bytes: Uint8Array,
	limits: ParseLimits = DEFAULT_PARSE_LIMITS
): Promise<{ page: number; text: string }[]> {
	// pdf.js may transfer/detach the buffer; give it a copy.
	const pdf = await getDocumentProxy(new Uint8Array(bytes), { verbosity: 0 });
	try {
		if (pdf.numPages > limits.maxPages) throw pageLimit(pdf.numPages, limits);
		const { text } = await extractText(pdf, { mergePages: false });
		const pages = text.map((t, i) => ({ page: i + 1, text: t ?? '' }));
		checkChars(pages, limits);
		return pages;
	} finally {
		await (pdf as unknown as { destroy?: () => Promise<void> }).destroy?.().catch(() => {});
	}
}

/** Extract a stored file's text with the limits applied. Throws DocxError / ParseLimitError / pdf.js errors. */
export async function extractFileText(
	kind: 'pdf' | 'docx',
	bytes: Uint8Array,
	limits: ParseLimits = DEFAULT_PARSE_LIMITS
): Promise<ExtractedText> {
	if (kind === 'docx') {
		const out = extractDocx(bytes);
		if (out.pages.length > limits.maxPages) throw pageLimit(out.pages.length, limits);
		checkChars(out.pages, limits);
		return out;
	}
	return { pages: await extractPdfPages(bytes, limits), pageBasis: 'pdf' };
}

/** Scan a stored file by kind (as in document_files.kind). */
export function scanFile(kind: 'pdf' | 'docx', bytes: Uint8Array): Promise<ScanResult> {
	return kind === 'docx' ? scanDocx(bytes) : scanPdf(bytes);
}
