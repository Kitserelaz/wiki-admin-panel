import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Database } from 'bun:sqlite';
import { auditSnapshot, auditUnit } from './extension-audit.ts';
import { job, state, saveState } from './deployment-store.ts';
import { continueUpdates, currentUpdate, getSelection, policy, quarantine, scan, tested } from './update-store.ts';
import { checkCore, extensionReport, sha, type Targets } from './update-sources.ts';
import type { DeploymentJob, DeploymentSummary } from '../src/lib/deployments.ts';
import { eligible, type Candidate, type CoreScan, type ExtensionScan, type Scope, type WorkerRequest } from '../src/lib/system-updates.ts';

const repository = 'Kitserelaz/mediawiki-www';
const workflow = 'system-update.yml';
const seconds = () => Math.floor(Date.now() / 1000);
const digest = (raw: string) => createHash('sha256').update(raw).digest('hex');
export type Plan = ReturnType<typeof getSelection> | { kind: 'revert'; base: string; previous: string };

export type UpdateHost = {
	overview(): Promise<DeploymentSummary['mediawiki']>;
	api(path: string, method?: string, body?: object): Promise<any>;
	run(args: string[], options?: { timeout?: number; id?: string }): Promise<string>;
	log(id: string, message: string): void;
	detail(id: string, fields: Record<string, unknown>): void;
	inspect(candidate: Candidate, id: string): Promise<{ commit: string; paths: number; preserved: number }>;
	deploy(candidate: Candidate, backup: number, id: string): Promise<{ message: string; commit: string }>;
	stopping(): boolean;
	readBackup(): unknown;
};

function ensure(ok: unknown, reason: string): asserts ok {
	if (!ok) throw new Error(reason);
}
export function verifyRun(run: any, id: number, operation: string, base: string) {
	ensure(Number.isSafeInteger(id) && id > 0 && run.id === id && run.event === 'workflow_dispatch'
		&& run.head_branch === 'main' && run.head_sha === base && run.path === '.github/workflows/' + workflow
		&& run.head_repository?.full_name === repository && run.repository?.full_name === repository
		&& run.display_title === 'System update ' + operation, 'Workflow identity or base changed. Check again.');
}

export function verifyResult(run: any, jobs: any[], source: any, expected: Pick<Candidate, 'operation' | 'base' | 'kind' | 'planHash' | 'runId'>) {
	verifyRun(run, expected.runId, expected.operation, expected.base);
	ensure(run.conclusion === 'success' && run.status === 'completed', 'The isolated update workflow did not pass');
	const message = `CloudWiki ${expected.kind} update\n\nOperation: ${expected.operation}\nPlan: ${expected.planHash}`;
	ensure(sha.test(source.sha) && source.parents?.length === 1 && source.parents[0].sha === expected.base
		&& source.commit?.message?.trim() === message, 'Candidate does not match the authorized plan');
	const passed = jobs.filter(item => item.conclusion === 'success' && item.run_id === expected.runId).map(item => item.name);
	const online = passed.includes(`Test ${source.sha} (online)`);
	ensure(passed.includes('prepare') && passed.includes('stage') && (online || passed.includes(`Test ${source.sha} (review)`)),
		'Missing successful tests for the exact staged revision');
	return { commit: source.sha as string, review: !online };
}

export function backupTime(marker: any, start: number, now: number) {
	ensure(Number.isSafeInteger(marker?.created) && marker.created >= start && marker.created <= now
		&& now - marker.created <= 1800, 'A fresh offsite backup was not verified');
	for (const key of ['production', 'beta']) {
		const item = marker.farms?.[key];
		ensure(Number.isSafeInteger(item?.size) && item.size > 0 && /^[a-f0-9]{64}$/.test(item.sha256), 'Missing backup verification for ' + key);
	}
	return marker.created as number;
}

class RevisionFailure extends Error {}

export function failedRevisionStep(jobs: any[], runId: number) {
	return jobs.some(item => {
		if (item.run_id !== runId || item.conclusion !== 'failure') return false;
		const step = (name: string, conclusion = 'failure') =>
			item.steps?.some((s: any) => s.name === name && s.conclusion === conclusion);
		if (item.name === 'prepare') return step('Verify upstream sources and preserve farm patches');
		if (!/^Test [a-f0-9]{40} \((online|review)\)$/.test(item.name)) return false;
		// Registration checks cover the entire farm. A failure elsewhere must
		// pause the queue instead of quarantining every subsequent revision.
		if (step('Check registration and skin rendering'))
			return step('Confirm selected extension registration failure', 'success');
		return step('Verify the exact candidate') || step('Build the PHP runtime and check syntax')
			|| step('Test ManageWiki, search, import and local repairs on disposable databases');
	});
}

export class UpdateWorker {
	constructor(private db: Database, private host: UpdateHost, private pause = (ms: number) => Bun.sleep(ms)) {}

	// Dispatch can return an ID before Actions has populated the title and
	// branch metadata. Only retry reads. Never issue another dispatch on error.
	private async observe(runId: number, operation: string, base: string) {
		for (let attempt = 0; ; attempt++) {
			try {
				const run = await this.host.api('actions/runs/' + runId);
				verifyRun(run, runId, operation, base);
				if (run.status === 'completed') return { run };
				const jobs = (await this.host.api(`actions/runs/${runId}/jobs?per_page=10`)).jobs;
				const running = jobs.find((item: any) => item.status === 'in_progress');
				const stage = running?.steps?.find((step: any) => step.status === 'in_progress')?.name;
				return { run, phase: stage || running?.name || 'Waiting for the isolated runner' };
			} catch (cause) {
				if (attempt >= 6 || this.host.stopping()) throw cause;
				if (!attempt) this.phase(operation, 'Waiting for GitHub to confirm the workflow identity and status');
				await this.pause(5000);
			}
		}
	}
	private phase(id: string, phase: string) {
		this.host.log(id, phase + '\n');
		this.host.detail(id, { phase });
	}
	private async base(expected?: string, installing = false) {
		const live = await this.host.overview();
		ensure(live.runtime === 'native' && live.sourceCommit && sha.test(live.sourceCommit), 'A native farm checkout is required');
		if (expected) ensure(live.sourceCommit === expected, 'Production changed since the check. Check again.');
		if (installing) ensure(live.updateConfigReady === true && !live.error, 'Review production configuration changes in Deployments first');
		return live.sourceCommit;
	}
	private async verifyMain(base: string, installing = false) {
		await this.base(base, installing);
		const main = await this.host.api('commits/main');
		ensure(main.sha === base, 'Production and GitHub main differ. Deploy or reconcile the current main revision first.');
	}
	async check(scope: Scope, id: string) {
		const base = await this.base();
		const targets: Targets = JSON.parse(readFileSync('/var/www/docs/upgrade-targets.json', 'utf8'));
		const version = readFileSync('/var/www/mediawiki/includes/Defines.php', 'utf8').match(/define\(\s*['"]MW_VERSION['"]\s*,\s*['"]([^'"]+)['"]/)?.[1];
		ensure(version && version === targets.core.version, 'Core version does not match the pinned checkout');
		const start = seconds();
		let report: CoreScan | ExtensionScan;
		if (scope === 'core') {
			this.phase(id, 'Checking signed MediaWiki releases for ' + version);
			report = await checkCore(version, base, id);
		} else {
			this.phase(id, 'Auditing extension sources, requirements and local edits');
			await this.host.run(['systemctl', 'start', auditUnit], { timeout: 32 * 60000, id });
			const properties = await this.host.run(['systemctl', 'show', auditUnit, '--property=ActiveState,Result,Job']);
			const result = auditSnapshot(properties);
			ensure(result.status === 'complete' && result.report, 'The extension audit did not complete');
			const status = await this.host.run(['git', '-C', '/var/www', '-c', 'safe.directory=/var/www',
				'-c', 'core.fsmonitor=false', '--no-optional-locks', 'status', '--porcelain=v1', '--no-renames',
				'--untracked-files=all', '-z', '--', 'mediawiki/extensions']);
			const edits = new Set(status.split('\0').filter(Boolean).map(line => line.slice(3)));
			report = extensionReport(result.report, targets, base, id, start, seconds(), edits);
		}
		await this.base(base);
		saveState(this.db, 'system:scan:' + scope, report);
		return report;
	}

	private async result(expected: Pick<Candidate, 'operation' | 'base' | 'kind' | 'planHash' | 'runId'>): Promise<{ commit: string; review: boolean }> {
		const path = 'actions/runs/' + expected.runId;
		const run = await this.host.api(path);
		const jobs = await this.host.api(path + '/jobs?filter=latest&per_page=100');
		const source = await this.host.api('commits/cloudwiki/update-' + expected.operation);
		return verifyResult(run, jobs.jobs, source, expected);
	}

	async prepare(plan: Plan, id: string) {
		ensure(plan.kind !== 'extensions' || plan.extensions.length === 1, 'Update one extension at a time');
		await this.verifyMain(plan.base);
		const raw = JSON.stringify(plan);
		ensure(Buffer.byteLength(raw) <= 60000, 'Select a smaller batch');
		const planHash = digest(raw);
		const saved = job(this.db, id)?.detail;
		let runId: number;
		if (saved?.workflowRunId !== undefined) {
			ensure(saved.base === plan.base && saved.planHash === planHash && typeof saved.workflowRunId === 'number'
				&& Number.isSafeInteger(saved.workflowRunId) && saved.workflowRunId > 0, 'Saved test does not match this exact plan');
			runId = saved.workflowRunId;
			this.phase(id, 'Reconnecting to the original test run');
		} else {
			this.phase(id, 'Requesting an isolated build from ' + plan.base.slice(0, 12));
			this.host.detail(id, { planHash, base: plan.base });
			const reply = await this.host.api(`actions/workflows/${workflow}/dispatches`, 'POST',
				{ ref: 'main', inputs: { operation: id, plan: raw } });
			runId = reply?.workflow_run_id;
			ensure(Number.isSafeInteger(runId) && runId > 0, 'Workflow dispatch was not confirmed. Inspect GitHub Actions before retrying.');
			const workflowUrl = `https://github.com/${repository}/actions/runs/${runId}`;
			this.host.detail(id, { workflowRunId: runId, workflowUrl });
		}
		const expected = { operation: id, base: plan.base, kind: plan.kind, runId, planHash };
		const deadline = Date.now() + 145 * 60000;
		let previous = '';
		while (Date.now() < deadline && !this.host.stopping()) {
			const { run, phase } = await this.observe(runId, id, plan.base);
			if (run.status === 'completed') {
				const target = plan.kind === 'core' ? { name: 'MediaWiki', revision: plan.version }
					: plan.kind === 'extensions' ? { name: plan.extensions[0].name, revision: plan.extensions[0].commit } : null;
				if (target && plan.kind !== 'revert' && run.conclusion === 'failure') {
					const { jobs } = await this.host.api(`actions/runs/${runId}/jobs?filter=latest&per_page=100`);
					if (failedRevisionStep(jobs, runId)) {
						quarantine(this.db, plan.kind, target.name, target.revision, runId);
						throw new RevisionFailure(`Quarantined ${target.name} ${target.revision}. Review workflow ${runId}.`);
					}
				}
				ensure(run.conclusion === 'success', `Update testing ended with ${run.conclusion}. Review the workflow log. Production is unchanged.`);
				const checked = await this.result(expected);
				if (target && plan.kind !== 'revert') quarantine(this.db, plan.kind, target.name, target.revision, null);
				const candidate: Candidate = { ...expected, ...checked, tested: seconds(),
					names: plan.kind === 'extensions' ? plan.extensions.map(change => change.name) : [],
					version: plan.kind === 'core' ? plan.version : undefined };
				this.host.detail(id, { candidate, commit: candidate.commit });
				this.phase(id, checked.review ? 'Testing passed. Manual review is required.' : 'Isolated tests passed');
				return candidate;
			}
			if (phase && previous !== phase) { this.phase(id, phase); previous = phase; }
			await this.pause(15000);
		}
		throw new Error('Testing was interrupted. Production has not been changed. Inspect the workflow before retrying.');
	}

	async activate(candidate: Candidate, id: string, request: WorkerRequest) {
		ensure(!candidate.review, 'A maintenance review is required');
		const allowed = () => {
			const settings = policy(this.db);
			ensure(!candidate.names.some(name => settings.pins.includes(name)), 'This candidate includes a pinned extension');
			if (request.op === 'scheduled') ensure(settings.revision === request.revision && settings[request.scope] === 'deploy',
				'Automatic deployment cancelled because settings changed');
			ensure(!this.host.stopping(), 'Deployment worker is stopping');
		};
		allowed();
		await this.verifyMain(candidate.base, true);
		const latest = await this.result(candidate);
		ensure(!latest.review && latest.commit === candidate.commit, 'Tested candidate changed. Run tests again.');
		this.phase(id, 'Checking the tested files against production edits');
		const inspection = await this.host.inspect(candidate, id);
		ensure(inspection.commit === candidate.commit && Number.isSafeInteger(inspection.paths) && inspection.paths > 0,
			'Native file checks did not confirm the tested revision');
		this.host.log(id, `Checked ${inspection.paths} paths. Preserving ${inspection.preserved} unrelated edits.\n`);
		allowed();
		this.phase(id, 'Backing up MariaDB to AWS and verifying a restore');
		const started = seconds();
		await this.host.run(['systemctl', 'start', 'cloudwiki-mariadb-backup.service'], { timeout: 125 * 60000, id });
		const backup = backupTime(this.host.readBackup(), started, seconds());
		saveState(this.db, 'system:backup', backup);
		await this.verifyMain(candidate.base, true);
		allowed();
		this.phase(id, 'Publishing the tested commit and checking the live farm');
		this.host.detail(id, { backup, commit: candidate.commit, activationAttempted: true });
		const result = await this.host.deploy(candidate, backup, id);
		ensure(result.commit === candidate.commit, 'Unexpected native deployment result. Reconcile production and main.');
		await this.base(candidate.commit, true);
		saveState(this.db, 'system:current', candidate);
		this.phase(id, 'Live checks passed on ' + candidate.commit.slice(0, 12));
		return { message: 'Deployed tested update after verified backup', commit: candidate.commit, activated: candidate };
	}

	async execute(current: DeploymentJob) {
		const request = current.request.update;
		const id = current.id;
		ensure(request && current.application === 'mediawiki', 'Missing update request');
		if (request.op === 'install') return this.activate(tested(this.db, request.candidate, seconds()), id, request);
		let plan: Plan;
		let remaining: { name: string; commit: string }[] = [];
		if (request.op === 'revert') {
			const active = currentUpdate(this.db);
			ensure(active?.operation === request.candidate && active.kind !== 'revert', 'The last update has changed');
			plan = { kind: 'revert', base: active.commit, previous: active.base };
		} else if (request.op === 'test') plan = getSelection(this.db, request, seconds());
		else {
			ensure(request.op === 'check' || request.op === 'scheduled', 'Invalid worker operation');
			if (request.op === 'scheduled' && request.revision !== policy(this.db).revision) return { message: 'Settings changed', skipped: true };
			const checked = await this.check(request.scope, id);
			const report = scan(this.db, request.scope);
			ensure(report && report.id === checked.id, 'Update scan was superseded');
			const settings = policy(this.db);
			const queue = request.op === 'scheduled' ? request.remaining : undefined;
			const eligibleRows = 'entries' in report ? report.entries.filter(item => eligible(item, settings.pins) && item.commit)
				.map(item => ({ name: item.name, commit: item.commit! })).sort((a, b) => a.name.localeCompare(b.name)) : [];
			const choices = queue ? queue.filter(next => eligibleRows.some(row => row.name === next.name && row.commit === next.commit)) : eligibleRows;
			const names = choices.slice(0, 1).map(row => row.name);
			remaining = choices.slice(1);
			const available = 'entries' in report ? !!names.length : report.installed !== report.available;
			const message = 'entries' in report ? `${report.entries.length} extensions checked, ${choices.length} eligible` :
				available ? 'MediaWiki ' + report.available + ' is available' : `MediaWiki ${report.installed} is current on this release line`;
			this.phase(id, message);
			if ('available' in report && report.quarantine) return { message: 'Core version quarantined. See workflow ' + report.quarantine };
			if (request.op === 'check' || !available || settings.revision !== request.revision
				|| !['test', 'deploy'].includes(settings[request.scope]) || !request.window) return { message };
			plan = getSelection(this.db, { op: 'test', scope: request.scope, scan: report.id, names }, seconds());
			if (names.length) this.phase(id, `Updating ${names[0]} individually, ${remaining.length} remaining`);
			const key = 'system:attempt:' + request.scope;
			const fingerprint = digest(JSON.stringify([request.revision, plan]));
			if (state(this.db, key) === fingerprint) {
				continueUpdates(this.db, request, remaining);
				return { message: 'Already tested or attempted. Inspect history to retry manually.', skipped: true };
			}
			saveState(this.db, key, fingerprint);
		}
		let candidate: Candidate;
		try {
			candidate = await this.prepare(plan, id);
		} catch (error) {
			if (request.op === 'scheduled' && error instanceof RevisionFailure) continueUpdates(this.db, request, remaining);
			throw error;
		}
		if (request.op === 'scheduled') {
			// Never continue automatically after uncertain publication, backup or live health failures.
			if (policy(this.db)[request.scope] === 'deploy' && !candidate.review) {
				const result = await this.activate(candidate, id, request);
				continueUpdates(this.db, request, remaining);
				return result;
			}
			continueUpdates(this.db, request, remaining);
		}
		return { message: candidate.review ? 'Tests passed. Review maintenance or dependency changes in GitHub.' : 'Tests passed. Ready to deploy.', candidate };
	}
}
