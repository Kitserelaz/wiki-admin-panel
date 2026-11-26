import { error, redirect } from '@sveltejs/kit';
import { operator, signOut } from '#lib/server/auth.ts';
import { grafanaLogoutUrl, revokeSsoUser } from '#lib/server/sso.ts';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = ({ cookies, request, url }) => {
	if (request.headers.get('origin') !== url.origin) error(403, 'Invalid request origin.');
	const current = operator(cookies);
	const hadSso = current ? revokeSsoUser(current.id) : false;
	signOut(cookies);
	if (hadSso) {
		const logoutUrl = grafanaLogoutUrl();
		if (logoutUrl) {
			redirect(303, logoutUrl, { external: [new URL(logoutUrl).origin] });
		}
	}
	redirect(303, '/login');
};
