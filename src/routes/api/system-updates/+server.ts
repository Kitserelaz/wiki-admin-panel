import { error } from '@sveltejs/kit';
import { agent, agentError } from '#lib/server/agent.ts';
import type { DeploymentJob } from '#lib/deployments.ts';
import type { UpdateSnapshot } from '#lib/system-updates.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async () => {
	try { return Response.json(await agent<UpdateSnapshot>('/system-updates')); } catch (cause) { agentError(cause); }
};

export const POST: RequestHandler = async ({ request, locals, url }) => {
	if (!locals.operator) error(401, 'Sign in required');
	if (request.headers.get('origin') !== url.origin) error(403, 'Invalid request origin');
	if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') error(415, 'JSON required');
	if (Number(request.headers.get('content-length') || '0') > 65536) error(413, 'Request too large');
	let body;
	try { body = await request.json(); } catch { error(400, 'Invalid request body'); }
	if (!body || typeof body !== 'object' || body.confirmed !== true) error(400, 'Confirmation required');
	const actor = locals.operator.source === 'local' ? 'local:admin' : locals.operator.id;
	try {
		const result = await agent<DeploymentJob>('/system-updates', { id: body.id, update: body.update, confirmed: true, actor });
		return Response.json(result, { status: 202 });
	} catch (cause) { agentError(cause); }
};
