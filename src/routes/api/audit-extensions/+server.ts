import { error } from '@sveltejs/kit';
import { agent, agentError } from '#lib/server/agent.ts';
import type { AuditSnapshot } from '#lib/extension-audit.ts';
import type { RequestHandler } from './$types';

const path = '/audit-extensions';

export const GET: RequestHandler = async () => {
	try { return Response.json(await agent<AuditSnapshot>(path)); }
	catch (cause) { agentError(cause); }
};

export const POST: RequestHandler = async ({ request, locals, url }) => {
	if (!locals.operator) error(401, 'Sign in required');
	if (request.headers.get('origin') !== url.origin) error(403, 'Invalid request origin');
	try { return Response.json(await agent(path, {}), { status: 202 }); }
	catch (cause) { agentError(cause); }
};
