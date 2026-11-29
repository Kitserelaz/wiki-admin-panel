export const auditDispositions = [
	'update available', 'blocked', 'unverified', 'source missing', 'local-only', 'current on supported channel'
] as const;

export type AuditDisposition = typeof auditDispositions[number];

interface AuditCandidate {
	url: string;
	revision: { ref: string; version?: string; commit?: string };
	source?: { behind?: number };
}

export interface AuditEntry {
	name: string;
	path?: string;
	localVersion?: string;
	installedCommit?: string;
	disposition: AuditDisposition;
	reason: string;
	notes?: string;
	candidate?: AuditCandidate;
	blockedCandidate?: { url: string; ref: string; reason: string };
	coordinated?: string[];
}

export function applicableCandidate(entry: AuditEntry): AuditCandidate | undefined {
	if (entry.disposition === 'update available' || entry.disposition === 'current on supported channel') {
		return entry.candidate;
	}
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
