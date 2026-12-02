import type { ServerInit } from '@sveltejs/kit/hooks';
import { db, dataDir } from '#lib/server/db';
import { failInterruptedGrades } from '#lib/server/repo';
import { failInterruptedRequests, pruneRequests } from '#lib/server/requestLog';

// Open + migrate the SQLite database once at startup. No auth: local-only app.
// Note: PDF upload size is capped by adapter-node's BODY_SIZE_LIMIT env in production builds;
// `npm start` (scripts/start.js) defaults it to 512M. Dev (`vite dev`) has no limit.
export const init: ServerInit = () => {
	db();
	const n = failInterruptedGrades();
	const r = failInterruptedRequests();
	pruneRequests();
	const notes = [
		n ? `${n} interrupted grades marked as errors` : '',
		r ? `${r} interrupted LLM requests marked as errors` : ''
	].filter(Boolean);
	console.log(
		`[evalbot] database ready in ${dataDir()}${notes.length ? ` (${notes.join('; ')})` : ''}`
	);
};
