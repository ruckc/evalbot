// Worker-thread entry (`@evalbot/integrity/worker`): extracts text and/or scans one file per message so
// the host can enforce a wall-clock limit by terminating the thread. Loaded by Node directly (type
// stripping), hence relative imports with .ts extensions only.
import { parentPort } from 'node:worker_threads';
import { extractFileText, scanFile, type ParseLimits } from './parse.ts';

export interface ParseRequest {
	id: number;
	kind: 'pdf' | 'docx';
	bytes: Uint8Array;
	limits: ParseLimits;
	extract: boolean;
	scan: boolean;
}

export type ParseMessage =
	| { id: number; type: 'extracted'; result: Awaited<ReturnType<typeof extractFileText>> }
	| { id: number; type: 'scanned'; result: Awaited<ReturnType<typeof scanFile>> }
	| { id: number; type: 'extract-error' | 'scan-error'; name: string; message: string }
	| { id: number; type: 'done' };

const errorOf = (e: unknown) => ({
	name: e instanceof Error ? e.name : 'Error',
	message: e instanceof Error ? e.message : String(e)
});

parentPort?.on('message', (req: ParseRequest) => void handle(req));

async function handle(req: ParseRequest): Promise<void> {
	const post = (m: ParseMessage) => parentPort!.postMessage(m);
	let extracted = !req.extract;
	if (req.extract) {
		try {
			post({
				id: req.id,
				type: 'extracted',
				result: await extractFileText(req.kind, req.bytes, req.limits)
			});
			extracted = true;
		} catch (e) {
			post({ id: req.id, type: 'extract-error', ...errorOf(e) });
		}
	}
	if (req.scan && extracted) {
		try {
			post({ id: req.id, type: 'scanned', result: await scanFile(req.kind, req.bytes) });
		} catch (e) {
			post({ id: req.id, type: 'scan-error', ...errorOf(e) });
		}
	}
	post({ id: req.id, type: 'done' });
}
