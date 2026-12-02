// Integrity scanner: hidden / AI-targeted content in submissions (see README.md in this folder).
// Pure: no database, no filesystem. Callers store findings and choose the judge-facing text.
export { scanPdf } from './pdf';
export { scanDocx } from './docx';
export { SCANNER_VERSION } from './findings';
export {
	assessInstruction,
	displaySafe,
	INJECTION_PATTERNS,
	INJECTION_THRESHOLD,
	scoreInstructionLike,
	type InjectionCategory,
	type InjectionPattern,
	type InstructionMatch,
	sanitizeForJudge,
	scanText,
	type InstructionAssessment
} from './text';
export { candidateText, overlapsHidden, type CandidatePart, type CandidateText } from './candidate';
export {
	chunkForScreening,
	locateSpan,
	maskForScreening,
	SCREENING_CHUNK_CHARS,
	SCREENING_OVERLAP_CHARS,
	type ScreeningChunk
} from './screening';
export {
	FLAGGED_PASSAGE_WRAPPER,
	flaggedPassage,
	annotateHidden,
	type FlaggedSpan,
	judgeText,
	locateQuote,
	quoteHitsHidden,
	removedMarker,
	type QuoteLocation
} from './judge';
export type {
	FindingBox,
	HiddenSegment,
	ScanFinding,
	ScannedPage,
	ScanResult,
	TextContext
} from './types';

import type { IntegritySummary } from '#lib/types';
import { scanDocx } from './docx';
import { scanPdf } from './pdf';
import type { ScanFinding, ScanResult } from './types';

/** Scan one stored file by kind (as in document_files.kind). */
export function scanFile(kind: 'pdf' | 'docx', bytes: Uint8Array): Promise<ScanResult> {
	return kind === 'docx' ? scanDocx(bytes) : scanPdf(bytes);
}

/** Summary counts for a submission from its files' findings (scannedAt = when the last file was scanned). */
export function summarize(
	documentId: string,
	results: { findings: ScanFinding[]; hiddenChars: number; scannerVersion: string }[],
	scannedAt: string | null
): IntegritySummary {
	const all = results.flatMap((r) => r.findings);
	return {
		documentId,
		findings: all.length,
		high: all.filter((f) => f.severity === 'high').length,
		warning: all.filter((f) => f.severity === 'warning').length,
		info: all.filter((f) => f.severity === 'info').length,
		hiddenChars: results.reduce((a, r) => a + r.hiddenChars, 0),
		scannedAt,
		scannerVersion: results[0]?.scannerVersion ?? null
	};
}
