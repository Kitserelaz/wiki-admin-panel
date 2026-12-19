import { describe, test, expect, beforeEach } from 'bun:test';
import { createHash } from 'node:crypto';
import type { Cookies } from '@sveltejs/kit';

const env: Record<string, string> = {
	CLIENT_ID: '123456789012345678',
	CLIENT_SECRET: 'test-discord-secret',
	DISCORD_ALLOWED_USER_IDS: '123456789012345678, 987654321098765432',
	NODE_ENV: 'production',
	SSO_GRAFANA_CLIENT_ID: 'grafana',
	SSO_GRAFANA_CLIENT_SECRET: 'grafana-test-secret',
	SSO_GRAFANA_REDIRECT_URI: 'https://grafana.cloudwiki.us/login/generic_oauth'
};
Object.assign(process.env, env);

const auth = await import('../src/lib/server/auth');
const sso = await import('../src/lib/server/sso');
const ssoRoot = await import('../src/routes/sso/+server');
const authorize = await import('../src/routes/sso/authorize/+server');
const token = await import('../src/routes/sso/token/+server');
const userinfo = await import('../src/routes/sso/userinfo/+server');
const discovery = await import('../src/routes/sso/.well-known/openid-configuration/+server');
const discordLogin = await import('../src/routes/auth/discord/+server');
const callback = await import('../src/routes/auth/discord/callback/+server');
const logout = await import('../src/routes/auth/logout/+server');
const loginPage = await import('../src/routes/login/+page.server');
const { handle } = await import('../src/hooks.server');

function cookies() {
	const values = new Map<string, string>();
	return {
		values,
		get: (key: string) => values.get(key),
		set: (key: string, value: string) => values.set(key, value),
		delete: (key: string) => values.delete(key)
	} as unknown as Cookies & { values: Map<string, string> };
}

beforeEach(() => {
	process.env.DISCORD_ALLOWED_USER_IDS = '123456789012345678, 987654321098765432';
	process.env.SSO_GRAFANA_CLIENT_ID = 'grafana';
	process.env.SSO_GRAFANA_CLIENT_SECRET = 'grafana-test-secret';
	process.env.SSO_GRAFANA_REDIRECT_URI = 'https://grafana.cloudwiki.us/login/generic_oauth';
});

describe('SSO OAuth2 provider', () => {
	test('exempts /sso/* and discovery from hooks login redirect', async () => {
		for (const path of ['/sso', '/sso/authorize', '/sso/token', '/sso/userinfo', '/sso/.well-known/openid-configuration', '/.well-known/openid-configuration']) {
			let resolved = false;
			await handle({
				event: { cookies: cookies(), locals: {}, url: new URL(`https://admin.cloudwiki.us${path}`) },
				resolve: async () => {
					resolved = true;
					return new Response();
				}
			} as any);
			expect(resolved).toBe(true);
		}
	});

	test('redirects /sso to /sso/authorize preserving query params', () => {
		try {
			ssoRoot.GET({ url: new URL('https://admin.cloudwiki.us/sso?client_id=grafana&state=abc') } as any);
			throw new Error('Expected redirect');
		} catch (result: any) {
			expect(result.status).toBe(307);
			expect(result.location).toBe('/sso/authorize?client_id=grafana&state=abc');
		}
	});

	test('rejects invalid client_id or unvalidated redirect_uri before redirecting', () => {
		for (const [cid, ruri] of [
			['unknown', 'https://grafana.cloudwiki.us/login/generic_oauth'],
			['grafana', 'https://evil.example.com/callback']
		]) {
			try {
				authorize.GET({
					cookies: cookies(),
					locals: { operator: { id: env.CLIENT_ID, username: 'admin' } },
					url: new URL(`https://admin.cloudwiki.us/sso/authorize?client_id=${cid}&redirect_uri=${encodeURIComponent(ruri)}&response_type=code&state=s1`)
				} as any);
				throw new Error('Expected 400 error');
			} catch (result: any) {
				expect(result.status).toBe(400);
			}
		}
	});

	test('redirects unauthenticated user to /login with returnTo query param', () => {
		const jar = cookies();
		const authUrl = 'https://admin.cloudwiki.us/sso/authorize?client_id=grafana&redirect_uri=https%3A%2F%2Fgrafana.cloudwiki.us%2Flogin%2Fgeneric_oauth&response_type=code&state=xyz';
		try {
			authorize.GET({ cookies: jar, locals: { operator: null }, url: new URL(authUrl) } as any);
			throw new Error('Expected redirect');
		} catch (result: any) {
			expect(result.status).toBe(303);
			expect(result.location).toBe(
				`/login?returnTo=${encodeURIComponent('/sso/authorize?client_id=grafana&redirect_uri=https%3A%2F%2Fgrafana.cloudwiki.us%2Flogin%2Fgeneric_oauth&response_type=code&state=xyz')}`
			);
		}
	});

	test('Discord login + callback redirects back to whitelisted returnTo keyed by state', async () => {
		const jar = cookies();
		const returnTarget = '/sso/authorize?client_id=grafana&redirect_uri=https%3A%2F%2Fgrafana.cloudwiki.us%2Flogin%2Fgeneric_oauth&response_type=code&state=xyz';

		try {
			discordLogin.GET({
				cookies: jar,
				url: new URL(`https://admin.cloudwiki.us/auth/discord?returnTo=${encodeURIComponent(returnTarget)}`)
			} as any);
			throw new Error('Expected Discord redirect');
		} catch (result: any) {
			expect(result.status).toBe(302);
		}

		const state = jar.get(auth.stateCookie)!;
		const fetch = async (url: string) =>
			Response.json(url.endsWith('/token') ? { access_token: 'test-token' } : { id: env.CLIENT_ID, username: 'operator' });

		try {
			await callback.GET({
				cookies: jar,
				url: new URL(`https://admin.cloudwiki.us/auth/discord/callback?code=test&state=${state}`),
				fetch
			} as any);
			throw new Error('Expected redirect');
		} catch (result: any) {
			expect(result.status).toBe(303);
			expect(result.location).toBe(returnTarget);
		}
	});

	test('validReturnTo only accepts whitelisted client_id and redirect_uri', () => {
		expect(
			sso.validReturnTo('/sso/authorize?client_id=grafana&redirect_uri=https%3A%2F%2Fgrafana.cloudwiki.us%2Flogin%2Fgeneric_oauth&response_type=code&state=xyz')
		).toBe(true);
		for (const bad of [
			null,
			'',
			'/',
			'//evil.com',
			'/sso/authorize\\@evil.com',
			'https://evil.com',
			'/sso/authorize?client_id=grafana',
			'/sso/authorize?client_id=unknown&redirect_uri=https%3A%2F%2Fgrafana.cloudwiki.us%2Flogin%2Fgeneric_oauth',
			'/sso/authorize?client_id=grafana&redirect_uri=https%3A%2F%2Fevil.com%2Fcb'
		]) {
			expect(sso.validReturnTo(bad)).toBe(false);
		}
	});

	test('completes full authorization code + PKCE + token + userinfo flow and blocks code replay', async () => {
		const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
		const challenge = createHash('sha256').update(verifier).digest('base64url');
		const redirectUri = 'https://grafana.cloudwiki.us/login/generic_oauth';

		let issuedCode = '';
		try {
			authorize.GET({
				cookies: cookies(),
				locals: { operator: { id: env.CLIENT_ID, username: 'mizu' } },
				url: new URL(
					`https://admin.cloudwiki.us/sso/authorize?client_id=grafana&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&state=st123&scope=openid+profile+email&code_challenge=${challenge}&code_challenge_method=S256`
				)
			} as any);
			throw new Error('Expected redirect');
		} catch (result: any) {
			expect(result.status).toBe(302);
			const target = new URL(result.location);
			expect(target.origin + target.pathname).toBe(redirectUri);
			expect(target.searchParams.get('state')).toBe('st123');
			issuedCode = target.searchParams.get('code')!;
			expect(issuedCode).toMatch(/^[a-f0-9]{64}$/);
		}

		// Reject wrong PKCE verifier (consumes code)
		// First test wrong client secret (does NOT consume code)
		const badSecretRes = await token.POST({
			request: new Request('https://admin.cloudwiki.us/sso/token', {
				method: 'POST',
				headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
				body: new URLSearchParams({
					grant_type: 'authorization_code',
					code: issuedCode,
					redirect_uri: redirectUri,
					client_id: 'grafana',
					client_secret: 'wrong-secret',
					code_verifier: verifier
				}).toString()
			})
		} as any);
		expect(badSecretRes.status).toBe(401);

		// Exchange with Basic auth and valid PKCE verifier
		const basic = Buffer.from('grafana:grafana-test-secret').toString('base64');
		const tokenRes = await token.POST({
			request: new Request('https://admin.cloudwiki.us/sso/token', {
				method: 'POST',
				headers: {
					'Content-Type': 'application/x-www-form-urlencoded',
					Authorization: `Basic ${basic}`
				},
				body: new URLSearchParams({
					grant_type: 'authorization_code',
					code: issuedCode,
					redirect_uri: redirectUri,
					code_verifier: verifier
				}).toString()
			})
		} as any);
		expect(tokenRes.status).toBe(200);
		const tokenData = await tokenRes.json();
		expect(typeof tokenData.access_token).toBe('string');
		expect(tokenData.token_type).toBe('Bearer');

		// Replay attempt must fail
		const replayRes = await token.POST({
			request: new Request('https://admin.cloudwiki.us/sso/token', {
				method: 'POST',
				headers: {
					'Content-Type': 'application/x-www-form-urlencoded',
					Authorization: `Basic ${basic}`
				},
				body: new URLSearchParams({
					grant_type: 'authorization_code',
					code: issuedCode,
					redirect_uri: redirectUri,
					code_verifier: verifier
				}).toString()
			})
		} as any);
		expect(replayRes.status).toBe(400);

		// Userinfo lookup with Bearer token
		const userRes = await userinfo.GET({
			request: new Request('https://admin.cloudwiki.us/sso/userinfo', {
				headers: { Authorization: `Bearer ${tokenData.access_token}` }
			})
		} as any);
		expect(userRes.status).toBe(200);
		const profile = await userRes.json();
		expect(profile).toEqual({
			sub: env.CLIENT_ID,
			id: env.CLIENT_ID,
			login: 'mizu',
			username: 'mizu',
			name: 'mizu',
			email: 'mizu@admin.cloudwiki.us',
			role: 'Admin',
			is_admin: true
		});

		// Revoking user from allowlist invalidates access token
		process.env.DISCORD_ALLOWED_USER_IDS = '987654321098765432';
		const revokedRes = await userinfo.GET({
			request: new Request('https://admin.cloudwiki.us/sso/userinfo', {
				headers: { Authorization: `Bearer ${tokenData.access_token}` }
			})
		} as any);
		expect(revokedRes.status).toBe(401);
	});

	test('serves OpenID Connect discovery document', async () => {
		const res = await discovery.GET({ url: new URL('https://admin.cloudwiki.us/sso/.well-known/openid-configuration') } as any);
		expect(res.status).toBe(200);
		const doc = await res.json();
		expect(doc.issuer).toBe('https://admin.cloudwiki.us/sso');
		expect(doc.authorization_endpoint).toBe('https://admin.cloudwiki.us/sso/authorize');
		expect(doc.token_endpoint).toBe('https://admin.cloudwiki.us/sso/token');
		expect(doc.userinfo_endpoint).toBe('https://admin.cloudwiki.us/sso/userinfo');
	});

	test('logout redirects to /login when user has not used Grafana SSO', () => {
		const jar = cookies();
		auth.signIn(jar, { id: '987654321098765432', username: 'other' });
		try {
			logout.POST({
				cookies: jar,
				request: new Request('https://admin.cloudwiki.us/auth/logout', {
					method: 'POST',
					headers: { origin: 'https://admin.cloudwiki.us' }
				}),
				url: new URL('https://admin.cloudwiki.us/auth/logout')
			} as any);
			throw new Error('Expected redirect');
		} catch (result: any) {
			expect(result.status).toBe(303);
			expect(result.location).toBe('/login');
			expect(auth.operator(jar)).toBeNull();
		}
	});

	test('logout revokes SSO tokens and redirects to Grafana /logout when user used Grafana SSO', () => {
		const jar = cookies();
		auth.signIn(jar, { id: env.CLIENT_ID, username: 'mizu' });
		sso.createAuthorizationCode({
			clientId: 'grafana',
			redirectUri: 'https://grafana.cloudwiki.us/login/generic_oauth',
			user: { id: env.CLIENT_ID, username: 'mizu' },
			scope: 'openid profile email'
		});
		const { token: accessToken } = sso.createAccessToken({
			clientId: 'grafana',
			user: { id: env.CLIENT_ID, username: 'mizu' },
			scope: 'openid profile email'
		});
		expect(sso.verifyAccessToken(`Bearer ${accessToken}`)).not.toBeNull();

		try {
			logout.POST({
				cookies: jar,
				request: new Request('https://admin.cloudwiki.us/auth/logout', {
					method: 'POST',
					headers: { origin: 'https://admin.cloudwiki.us' }
				}),
				url: new URL('https://admin.cloudwiki.us/auth/logout')
			} as any);
			throw new Error('Expected redirect');
		} catch (result: any) {
			expect(result.status).toBe(303);
			expect(result.location).toBe('https://grafana.cloudwiki.us/logout');
			expect(auth.operator(jar)).toBeNull();
			expect(sso.verifyAccessToken(`Bearer ${accessToken}`)).toBeNull();
		}
	});

	test('/login ignores unwhitelisted returnTo query param', () => {
		const data = loginPage.load({
			locals: { operator: null },
			url: new URL('https://admin.cloudwiki.us/login?returnTo=https%3A%2F%2Fevil.com')
		} as any);
		expect(data).toEqual({ configured: true, localEnabled: true, returnTo: null, ssoTarget: null });
	});
});
