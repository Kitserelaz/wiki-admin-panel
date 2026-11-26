import { json } from '@sveltejs/kit';
import { openIdConfiguration } from '#lib/server/sso.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = ({ url }) => {
	return json(openIdConfiguration(url.origin));
};
