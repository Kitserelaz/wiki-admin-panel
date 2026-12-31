import type { AuditReport } from '../src/lib/extension-audit.ts';
import type { Component, CoreScan, ExtensionScan } from '../src/lib/system-updates.ts';

export type Targets = {
	core: { version: string };
	extensions: Record<string, { commit?: string; repository?: string; branch?: string; tag?: string; local_changes?: string[] }>;
};
export const sha = /^[a-f0-9]{40}$/;
const publicRepo = /^https:\/\/(?:github\.com|gitlab\.com|git\.average\.name)\/[\w.-]+(?:\/[\w.-]+)+$/;
const version = /^1\.(\d{2})\.(0|[1-9]\d{0,4})$/;
export function latestRelease(installed: string, listing: string, root: string) {
	const current = version.exec(installed);
	if (!current) throw new Error('The installed MediaWiki version is not a stable patch release');
	const line = Number(current[1]);
	const files = new Set([...listing.matchAll(/href=["']mediawiki-(1\.\d{2}\.\d{1,5})\.tar\.gz(\.sig)?["']/g)]
		.map(match => match[1] + (match[2] ?? '')));
	const releases = [...files].filter(file => version.exec(file)?.[1] === current[1] && files.has(file + '.sig'));
	if (!releases.length) throw new Error('No signed release found for the installed MediaWiki line');
	const max = Math.max(...releases.map(file => Number(file.split('.')[2])));
	const latest = Math.max(line, ...[...root.matchAll(/href=["']1\.(\d{2})\/["']/g)].map(match => Number(match[1])));
	return { available: max > Number(current[2]) ? `1.${line}.${max}` : installed, latestLine: '1.' + latest };
}
async function listing(suffix: string) {
	const response = await fetch('https://releases.wikimedia.org/mediawiki/' + suffix, {
		redirect: 'error', signal: AbortSignal.timeout(25000), headers: { 'User-Agent': 'CloudWiki-Updates/1.0' }
	});
	if (!response.ok || !response.body) throw new Error(`MediaWiki release check failed (${response.status})`);
	const reader = response.body.getReader();
	const chunks = [];
	let size = 0;
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > 1024 * 1024) { await reader.cancel(); throw new Error('Oversized release index'); }
		chunks.push(value);
	}
	return Buffer.concat(chunks).toString('utf8');
}

export async function checkCore(installed: string, base: string, id: string): Promise<CoreScan> {
	if (!version.test(installed)) throw new Error('Cannot determine the current stable version');
	const files = await listing(installed.split('.').slice(0, 2).join('.') + '/');
	const root = await listing('').catch(() => '');
	return { id, base, installed, checked: Math.floor(Date.now() / 1000), ...latestRelease(installed, files, root) };
}

function sameChannel(branch: string | undefined, tag: string | undefined, ref: string, line: string) {
	if (branch) return [line, 'main', 'master'].includes(branch) && branch === ref;
	const parts = (name?: string) => name?.match(/^v?(\d+(?:\.\d+){1,3})$/)?.[1].split('.').map(Number);
	const before = parts(tag), after = parts(ref);
	if (!before || !after || before[0] !== after[0]) return false;
	for (let i = 1; i < 4; i++) {
		const delta = (after[i] || 0) - (before[i] || 0);
		if (delta) return delta > 0;
	}
	return false;
}

export function extensionReport(report: AuditReport, targets: Targets, base: string, id: string, started: number, now: number, localEdits: ReadonlySet<string> = new Set()): ExtensionScan {
	const installed = targets.core.version;
	const line = 'REL' + installed.split('.').slice(0, 2).join('_');
	const checked = Math.floor(Date.parse(report.checkedAt) / 1000);
	if (report.commit !== base || report.target.mediaWiki !== installed || report.target.releaseBranch !== line
		|| !Number.isSafeInteger(checked) || checked < started - 1 || checked > now + 60 || !report.entries.length || report.entries.length > 1000)
		throw new Error('Audit was incomplete or belongs to another source revision. Run a new check.');
	const seen = new Set<string>();
	const entries = report.entries.map((row): Component => {
		const name = row.path?.match(/^mediawiki\/extensions\/([a-zA-Z0-9][\w-]{0,99})$/)?.[1];
		const pin = name && Object.hasOwn(targets.extensions, name) ? targets.extensions[name] : undefined;
		const repository = pin?.repository?.replace(/\.git$/, '');
		const ref = row.candidate?.revision.ref;
		const commit = row.candidate?.revision.commit;
		const source = row.candidate?.source;
		const baseline = row.installedCommit ?? (source?.baselineKind === 'source port' ? source.baseline : undefined);
		let hold: string | undefined;
		if (row.disposition === 'update available') {
			if (!name || !pin?.commit || !sha.test(pin.commit) || !repository || !publicRepo.test(repository)) hold = 'No verified top-level source pin';
			else if (report.diagnostics.length) hold = 'Review the audit diagnostics first';
			else if (!ref || !commit || !sha.test(commit) || !row.repository || row.repository.replace(/\.git$/, '') !== repository
				|| pin.commit !== baseline || commit === pin.commit) hold = 'Audited source does not match the pinned baseline';
			else if (!sameChannel(pin.branch, pin.tag, ref, line)) hold = 'Release channel or major version needs review';
			else if (row.coordinated?.length) hold = 'Requires a coordinated update';
			else if ([...(source?.missingChanges ?? []), ...(source?.overlap ?? [])].some(path => localEdits.has(row.path + '/' + path)))
				hold = 'Local edits overlap upstream changes. Review this extension before updating.';
			else if (row.candidate?.source?.merge?.status !== 'clean') hold = 'Merge needs review';
		}
		if (name && seen.has(name)) throw new Error('Duplicate extension in the audit report');
		if (name) seen.add(name);
		return { name: name ?? row.name, version: row.localVersion, installed: pin?.commit ?? row.installedCommit,
			channel: pin?.branch ?? pin?.tag, ref, commit, disposition: row.disposition, reason: row.reason.slice(0, 400),
			hold, repository: repository && publicRepo.test(repository) ? repository : undefined, patched: !!pin?.local_changes?.length || !!(pin?.commit && !row.installedCommit && source?.baseline === pin.commit && source?.baselineKind === 'source port') };
	});
	return { id, base, checked, installed, entries, diagnostics: report.diagnostics.slice(0, 10).map(d => d.slice(0, 300)) };
}
