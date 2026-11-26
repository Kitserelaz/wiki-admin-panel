import { json } from '@sveltejs/kit';
import { verifyAccessToken } from '#lib/server/sso.ts';
import type { RequestHandler } from './$types';

function userInfoResponse(request: Request) {
	const entry = verifyAccessToken(request.headers.get('authorization'));
	if (!entry) {
		return json(
			{ error: 'invalid_token', error_description: 'Bearer token is missing, invalid, or expired.' },
			{ status: 401, headers: { 'WWW-Authenticate': 'Bearer', 'Cache-Control': 'no-store' } }
		);
	}

	return json(
		{
			sub: entry.user.id,
			id: entry.user.id,
			login: entry.user.username,
			username: entry.user.username,
			name: entry.user.username,
			email: `${entry.user.username}@admin.cloudwiki.us`,
			role: 'Admin',
			is_admin: true
		},
		{ headers: { 'Cache-Control': 'no-store' } }
	);
}

export const GET: RequestHandler = ({ request }) => userInfoResponse(request);
export const POST: RequestHandler = ({ request }) => userInfoResponse(request);
