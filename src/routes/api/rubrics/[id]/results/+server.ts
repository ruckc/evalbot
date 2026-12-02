import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { respond } from '#lib/server/http';
import { buildMatrix } from '#lib/server/scoring';

export const GET: RequestHandler = ({ params }) => respond(() => json(buildMatrix(params.id)));
