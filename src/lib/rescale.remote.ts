// Rescale performance levels without regrading (remote functions): preview what changes, then apply.
// See #lib/server/engine/rescale for how existing grades are rewritten.
import { error } from '@sveltejs/kit';
import { command, query } from '$app/server';
import { z } from 'zod';
import { RepoError } from '#lib/server/repo';
import { applyRescale, planRescale } from '#lib/server/engine/rescale';

const input = z.object({
	rubricId: z.string().min(1),
	target: z.union([
		z.object({ criterionIds: z.array(z.string().min(1)).min(1) }),
		z.object({ rubricDefaults: z.literal(true) })
	]),
	/** One new score per level, lowest level first. */
	newScores: z.array(z.number()).min(2).max(11)
});

/** RepoError (400/404/409) → an HTTP error the page can show; anything else rethrown. */
function asHttp<T>(fn: () => T): T {
	try {
		return fn();
	} catch (e) {
		if (e instanceof RepoError) error(e.status, e.message);
		throw e;
	}
}

/** → RescalePlan: per criterion, old → new level scores and scale, method and grades rewritten. */
export const rescalePreview = query(input, ({ rubricId, target, newScores }) =>
	asHttp(() => planRescale(rubricId, target, newScores))
);

/** Apply: renumber the levels, set the scale, rewrite existing grades (no regrading). */
export const rescaleLevels = command(input, ({ rubricId, target, newScores }) =>
	asHttp(() => applyRescale(rubricId, target, newScores))
);
