import type { ServerInit } from '@sveltejs/kit/hooks';
import { db, dataDir } from '#lib/server/db';
import { initQueue } from '#lib/server/engine';
import { failInterruptedRequests, pruneRequests } from '#lib/server/requestLog';
import { startBackgroundRescan } from '#lib/server/scanning';

// Open + migrate the SQLite database once at startup. No auth: local-only app.
// Note: PDF upload size is capped by adapter-node's BODY_SIZE_LIMIT env in production builds;
// `npm start` (scripts/start.js) defaults it to 512M. Dev (`vite dev`) has no limit.
export const init: ServerInit = () => {
	db();
	const r = failInterruptedRequests();
	pruneRequests();
	console.log(
		`[evalbot] database ready in ${dataDir()}${r ? ` (${r} interrupted LLM requests marked as errors)` : ''}`
	);
	// Durable queue: re-queue interrupted items and resume processing (unless paused).
	initQueue();
	// Integrity: scan files never scanned / scanned by an older scanner, in the background (one file at a
	// time in the parse workers; requests are never blocked).
	startBackgroundRescan();
};
