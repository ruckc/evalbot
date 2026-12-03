// Stable finding identity ("fingerprint"): the same finding in the same file gets the same
// fingerprint on every scan, so review decisions (dismissed / accepted) carry over to rescans.
import { createHash } from 'node:crypto';
import type { ActiveContentDetail, FindingKind, ScanFinding } from './types.ts';

/** Hex sha256 of bytes or a string (UTF-8). */
export function sha256Hex(input: Uint8Array | string): string {
	return createHash('sha256').update(input).digest('hex');
}

/** Length of a fingerprint (hex characters of a sha256). */
export const FINGERPRINT_LENGTH = 32;

/** Whitespace collapsed, trimmed, lowercased (case and layout never change identity). */
export function normalizeFingerprintText(text: string): string {
	return text.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** What identifies a finding. `activeContent` (when present) names the action/target precisely. */
export interface FingerprintInput {
	kind: FindingKind;
	page: number | null;
	/** The offending text (display-safe excerpt as stored). */
	excerpt: string;
	activeContent?: ActiveContentDetail | null;
}

/** The offending text / target of a finding, as fingerprinted (before normalization). */
function offendingText(f: FingerprintInput): string {
	const a = f.activeContent;
	if (!a) return f.excerpt;
	return [
		f.excerpt,
		a.mechanism,
		a.trigger,
		...a.targets,
		a.code ?? '',
		a.payload?.sha256 ?? a.payload?.name ?? ''
	].join('\n');
}

/**
 * Fingerprint of a finding: sha256 (first 32 hex chars) of kind, the file's content hash (sha256 of
 * its bytes), page and the normalized offending text/target. Independent of ids, `detail` wording and
 * the order findings come out in. Two identical findings on the same page share a fingerprint.
 */
export function findingFingerprint(fileHash: string, f: FingerprintInput): string {
	const payload = JSON.stringify([
		'evalbot-finding-1',
		f.kind,
		fileHash.toLowerCase(),
		f.page ?? null,
		normalizeFingerprintText(offendingText(f))
	]);
	return sha256Hex(payload).slice(0, FINGERPRINT_LENGTH);
}

/** Set `fingerprint` on every finding (file hash = sha256 of the scanned bytes). */
export function withFingerprints(findings: ScanFinding[], fileHash: string): ScanFinding[] {
	return findings.map((f) => ({ ...f, fingerprint: findingFingerprint(fileHash, f) }));
}
