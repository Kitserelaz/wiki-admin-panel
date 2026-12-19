import { agent, agentError } from '#lib/server/agent.ts';
import type { FilterReport } from '#lib/domain-age.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async () => {
	try { return Response.json(await agent<FilterReport>('/domain-age-filter')); }
	catch (cause) { agentError(cause); }
};
