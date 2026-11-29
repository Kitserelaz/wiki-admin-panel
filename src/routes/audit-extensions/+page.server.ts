import { agent } from '#lib/server/agent.ts';
import type { AuditSnapshot } from '#lib/extension-audit.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async () => {
	try { return { snapshot: await agent<AuditSnapshot>('/audit-extensions') }; }
	catch { return { snapshot: null }; }
};
