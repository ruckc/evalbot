// In-memory capture decision log (diagnostics; never persisted — no migration). One entry per finished
// LLM request says whether its raw payloads were stored and, if not, why. Kept on globalThis so
// duplicate module instances (dev-mode SSR, HMR) share one buffer.
import type { CaptureDecision } from '#lib/types';

export const CAPTURE_LOG_SIZE = 200;

const KEY = Symbol.for('evalbot.capture.decisions');
type G = typeof globalThis & { [KEY]?: CaptureDecision[] };

function buffer(): CaptureDecision[] {
	const g = globalThis as G;
	return (g[KEY] ??= []);
}

/** Append a decision (oldest dropped beyond CAPTURE_LOG_SIZE). Never throws. */
export function recordCaptureDecision(d: CaptureDecision): void {
	try {
		const b = buffer();
		b.push(d);
		if (b.length > CAPTURE_LOG_SIZE) b.splice(0, b.length - CAPTURE_LOG_SIZE);
	} catch {
		/* diagnostics never break the LLM path */
	}
}

/** Newest first. */
export function listCaptureDecisions(limit = CAPTURE_LOG_SIZE): CaptureDecision[] {
	const b = buffer();
	return b.slice(Math.max(0, b.length - limit)).reverse();
}

/** The decision for one request, if still in the buffer. */
export function captureDecisionFor(requestId: string): CaptureDecision | null {
	const b = buffer();
	for (let i = b.length - 1; i >= 0; i--) if (b[i].requestId === requestId) return b[i];
	return null;
}

/** Tests. */
export function clearCaptureDecisions(): void {
	buffer().length = 0;
}
