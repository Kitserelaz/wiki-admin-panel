import type { DeploymentJob } from './deployments.ts';
import type { AuditDisposition } from './extension-audit.ts';

export const scopes = ['core', 'extensions'] as const;
export type Scope = typeof scopes[number];
export const modes = ['off', 'check', 'test', 'deploy'] as const;
export type Mode = typeof modes[number];
export const modeNames: Record<Mode, string> = {
	off: 'Manual only', check: 'Check only', test: 'Check and test', deploy: 'Test and deploy'
};
export type Policy = Record<Scope, Mode> & { weekday: number; hour: number; pins: string[]; revision: number };
export const initialPolicy: Policy = { core: 'off', extensions: 'off', weekday: 1, hour: 6, pins: [], revision: 0 };

type Scan = { id: string; base: string; checked: number; installed: string };
export type CoreScan = Scan & { available: string; quarantine?: number; latestLine?: string };
export type Component = {
	name: string; version?: string; installed?: string; channel?: string; ref?: string; commit?: string;
	disposition: AuditDisposition; reason: string; hold?: string; quarantine?: number; repository?: string; patched: boolean;
};
export type ExtensionScan = Scan & { entries: Component[]; diagnostics: string[] };
export type UpdateRequest =
	| { op: 'check'; scope: Scope }
	| { op: 'test'; scope: Scope; scan: string; names: string[] }
	| { op: 'install' | 'revert'; candidate: string }
	| { op: 'policy'; policy: Policy };
export type WorkerRequest = UpdateRequest | {
	op: 'scheduled'; scope: Scope; revision: number; window: boolean; retry?: number; cycleStarted?: number;
	remaining?: { name: string; commit: string }[];
	// Internal scheduler fields. The panel cannot submit scheduled requests.
	fingerprint?: string; prepared?: Candidate; publication?: number;
};
export type Candidate = {
	operation: string; base: string; kind: Scope | 'revert'; commit: string; planHash: string;
	runId: number; review: boolean; names: string[]; version?: string; tested: number;
};
export type SystemJob = DeploymentJob & {
	request: { update: WorkerRequest };
	detail: (NonNullable<DeploymentJob['detail']> & { candidate?: Candidate; activated?: Candidate; held?: { name: string; reason: string; runId: number }[] }) | null;
};
export type UpdateSnapshot = {
	policy: Policy; core: CoreScan | null; extensions: ExtensionScan | null; jobs: SystemJob[];
	workerActive: boolean; maintenance: boolean; githubConfigured: boolean; source?: string; clean: boolean;
	updateConfigReady: boolean; sourceEdits: number; configurationChanges: number;
	next: Record<Scope, number | null>; backup?: number; current: Candidate | null;
};
export const testLifetime = 48 * 3600;
export const scanLifetime = 24 * 3600;
export function eligible(entry: Component, pins: string[]) {
	return entry.disposition === 'update available' && !entry.hold && !entry.quarantine && !pins.includes(entry.name);
}
export function updateTitle(request: WorkerRequest) {
	switch (request.op) {
		case 'policy': return 'Update settings';
		case 'install': return 'Deploy tested update';
		case 'revert': return 'Test rollback';
		case 'scheduled': return request.scope === 'core' ? 'Scheduled core check' : 'Scheduled extension check';
		case 'check': return request.scope === 'core' ? 'Check core' : 'Check extensions';
		case 'test': return request.scope === 'core' ? 'Test core patch' : `Test ${request.names.length} extension${request.names.length === 1 ? '' : 's'}`;
	}
}
