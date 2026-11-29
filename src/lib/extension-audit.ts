export const auditDispositions = [
	'update available', 'blocked', 'unverified', 'source missing', 'local-only', 'current on supported channel'
] as const;

export type AuditDisposition = typeof auditDispositions[number];

export interface AuditEntry {
	name: string;
	path?: string;
	localVersion?: string;
	disposition: AuditDisposition;
	reason: string;
	notes?: string;
	candidate?: { url: string; revision: { ref: string } };
	blockedCandidate?: { url: string; ref: string; reason: string };
	coordinated?: string[];
}

export interface AuditReport {
	schemaVersion: 1;
	checkedAt: string;
	commit: string;
	target: { mediaWiki: string; php: string; releaseBranch: string };
	diagnostics: string[];
	totals: Record<AuditDisposition, number>;
	entries: AuditEntry[];
}

export interface AuditSnapshot {
	status: 'idle' | 'running' | 'complete' | 'failed';
	report: AuditReport | null;
}
