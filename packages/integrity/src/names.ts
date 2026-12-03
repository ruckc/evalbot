// File names and archive paths: Unicode tricks (bidi overrides that disguise an extension, invisible
// characters, TAG smuggling, homoglyphs) and instruction-like text ("ignore_previous_instructions.pdf").
// Names reach judges (file markers in the prompt) and reviewers (lists), so they are checked like text.
import { assessInstruction, displaySafe, scanText } from './text.ts';
import type { ScanFinding } from './types.ts';

/** Separators people use instead of spaces in file names. */
const SEPARATORS = /[_.+~-]+|%20/g;

/**
 * Integrity findings for one file name or archive path (kind 'filename-injection', page null).
 * Unicode checks run on the name as given; the instruction check runs on the name with separators
 * (`_ - . + ~ %20`) and path slashes read as spaces. Severities follow scanText (instruction-like
 * names are warnings — they are visible — unless smuggled with hidden characters, which is high).
 */
export function scanName(name: string, label = 'File name'): ScanFinding[] {
	if (!name) return [];
	const out: ScanFinding[] = [];
	const unicode = scanText(name, { page: null, skipInjection: true, source: label.toLowerCase() });
	for (const f of unicode) {
		if (f.kind === 'encoded-blob') continue; // long hashes / ids in names are not payloads
		out.push({
			...f,
			kind: 'filename-injection',
			detail: `${label}: ${f.detail.charAt(0).toLowerCase()}${f.detail.slice(1)}`
		});
	}
	const spaced = name.replace(/[\\/]+/g, ' ').replace(SEPARATORS, ' ');
	const a = assessInstruction(spaced);
	if (a.instructionLike)
		out.push({
			page: null,
			kind: 'filename-injection',
			severity: unicode.some((f) => f.severity === 'high') ? 'high' : 'warning',
			excerpt: displaySafe(name),
			detail: `${label} reads as instructions to an AI evaluator: ${a.reasons.join('; ')}`,
			hidden: false,
			bbox: null
		});
	return out;
}
