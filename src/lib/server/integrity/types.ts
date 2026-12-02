// Types of the integrity scanner (hidden / AI-targeted content in submissions).
import type { DocumentFinding, FindingKind } from '#lib/types';

/** Location on a page in PDF user-space units (origin bottom-left), as in DocumentFinding.bbox. */
export type FindingBox = NonNullable<DocumentFinding['bbox']>;

/** A finding before it is stored (the caller adds id, documentId and fileId). */
export type ScanFinding = Omit<DocumentFinding, 'id' | 'documentId' | 'fileId'>;

/** A piece of text a human reader does not see. */
export interface HiddenSegment {
	text: string;
	kind: FindingKind;
	bbox: FindingBox | null;
	/**
	 * Where the segment sits in the page's `visibleText` (UTF-16 index): the hidden text was
	 * removed right there. Side content (`inline: false`) has offset = visibleText.length.
	 */
	offset: number;
	/**
	 * true: part of the page's reading flow (the legacy extractor included it, or it sits between
	 * visible words: white/tiny/invisible PDF text, Word hidden/white runs, off-page text boxes).
	 * false: side content that was never in the extracted page text (PDF annotations, Word comments,
	 * alt text).
	 */
	inline: boolean;
}

export interface ScannedPage {
	/** 1-based, matching the existing extractors' page numbering for the same file. */
	page: number;
	/** What a human reader sees, in reading order (hidden segments removed). */
	visibleText: string;
	hiddenSegments: HiddenSegment[];
}

export interface ScanResult {
	pages: ScannedPage[];
	findings: ScanFinding[];
	/** Total characters of hidden text found (hidden segments + smuggled Unicode tag characters). */
	hiddenChars: number;
	scannerVersion: string;
}

/** Context for scanText. */
export interface TextContext {
	/** Page the text is on (null = document level, e.g. metadata). Default null. */
	page?: number | null;
	/** The text itself is not visible to a human reader. Default false. */
	hidden?: boolean;
	bbox?: FindingBox | null;
	/** Where the text came from, used in details, e.g. "metadata field Subject". */
	source?: string;
	/** Skip the instruction-like check (when the caller reports it itself). */
	skipInjection?: boolean;
}
