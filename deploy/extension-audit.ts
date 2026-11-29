import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import type { AuditReport, AuditSnapshot } from '../src/lib/extension-audit.ts';

export const auditUnit = 'cloudwiki-extension-audit.service';
const reportPath = '/var/lib/private/cloudwiki-extension-audit/report.json';
// Leave room in the agent client's 2 MiB response limit for the enclosing snapshot.
const reportLimit = 2 * 1024 * 1024 - 1024;

function readReport(): AuditReport | null {
	let file;
	try {
		file = openSync(reportPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (cause) {
		if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw cause;
	}
	try {
		const stat = fstatSync(file);
		if (!stat.isFile() || stat.size > reportLimit) throw new Error('Invalid audit report file');
		const bytes = Buffer.alloc(stat.size);
		let offset = 0;
		while (offset < bytes.length) {
			const count = readSync(file, bytes, offset, bytes.length - offset, offset);
			if (!count) throw new Error('Incomplete audit report');
			offset += count;
		}
		const report: AuditReport = JSON.parse(bytes.toString('utf8'));
		if (report?.schemaVersion !== 1 || !Array.isArray(report.entries)) throw new Error('Unsupported audit report');
		return report;
	} finally {
		closeSync(file);
	}
}

export function auditSnapshot(unitProperties: string): AuditSnapshot {
	const properties = Object.fromEntries(unitProperties.trim().split('\n').map((line) => line.split('=', 2)));
	const { ActiveState: active, Job: job, Result: result } = properties;
	const report = readReport();
	if (active === 'activating' || active === 'deactivating' || (job && job !== '0')) return { status: 'running', report };
	if (active === 'failed' || result !== 'success') return { status: 'failed', report };
	return { status: report ? 'complete' : 'idle', report };
}
