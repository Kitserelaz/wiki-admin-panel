import { agent } from '#lib/server/agent.ts';
import type { FilterReport } from '#lib/domain-age.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async () => {
	try { return { report: await agent<FilterReport>('/domain-age-filter') }; }
	catch { return { report: null }; }
};
