import { redirect } from '@sveltejs/kit';
import type { Handle } from '@sveltejs/kit/hooks';
import { operator } from '#lib/server/auth.ts';

const publicPaths = new Set(['/login', '/auth/discord', '/auth/discord/callback', '/.well-known/openid-configuration']);

function isPublicPath(pathname: string): boolean {
	return publicPaths.has(pathname) || pathname === '/sso' || pathname.startsWith('/sso/');
}

export const handle: Handle = async ({ event, resolve }) => {
	event.locals.operator = operator(event.cookies);
	if (!event.locals.operator && !isPublicPath(event.url.pathname)) {
		redirect(303, '/login');
	}
	const response = await resolve(event);
	response.headers.set('Cache-Control', 'no-store');
	response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
	response.headers.set('X-Frame-Options', 'DENY');
	return response;
};
