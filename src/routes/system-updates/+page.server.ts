import { agent } from '#lib/server/agent.ts';
import type { UpdateSnapshot } from '#lib/system-updates.ts';
import type { PageServerLoad } from './$types';
export const load: PageServerLoad = async () => {
	try { return { snapshot: await agent<UpdateSnapshot>('/system-updates') }; }
	catch { return { snapshot: null }; }
};
