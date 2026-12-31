import { adaptiveSelection, type Held, type Outcome } from './adaptive-updates.ts';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Database } from 'bun:sqlite';
import { auditSnapshot, auditUnit } from './extension-audit.ts';
import { job, state, saveState } from './deployment-store.ts';
import { currentUpdate, getSelection, policy, quarantine, retrySeconds, retryUpdate, scan, tested } from './update-store.ts';
import { checkCore, extensionReport, sha, type Targets } from './update-sources.ts';
import type { DeploymentJob, DeploymentSummary } from '../src/lib/deployments.ts';
import { testLifetime, eligible, type Candidate, type CoreScan, type ExtensionScan, type Scope, type WorkerRequest } from '../src/lib/system-updates.ts';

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
	deploy(candidate: Candidate, backup: number, id: string, resumePublished?: boolean): Promise<{ message: string; commit: string }>;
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

type ExtensionPlan = Extract<Plan, { kind: 'extensions' }>;
type Scheduled = Extract<WorkerRequest, { op: 'scheduled' }>;
class PendingConfirmation extends Error {}

export function transientUpdateFailure(error: unknown) {
	if (!(error instanceof Error)) return false;
	const code = (error as NodeJS.ErrnoException).code;
	return error instanceof PendingConfirmation
		|| /^(Production and GitHub main differ|Update scan was superseded|GitHub request failed \((408|429|5\d\d)\)|Workflow \d+ ended with (failure|timed_out|startup_failure|stale)\.)/.test(error.message)
		|| error.name === 'TimeoutError' || /^(EAI_AGAIN|ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EPIPE)$/.test(code ?? '')
		|| /^(Host command (failed|timed out|could not start)|The extension audit did not complete|Audit was incomplete or belongs to another source revision|Production changed since the check|MediaWiki release check failed \((408|429|5\d\d)\))/.test(error.message);
}

type Diagnostic = 'probe' | 'integration' | 'catalogue' | 'full-probe';
const integrationStep = 'Test ManageWiki, search, import and local repairs on disposable databases';
function diagnosticFor(jobs: any[], runId: number): Diagnostic {
	const failed = jobs.filter(j => j.run_id === runId && j.conclusion === 'failure')
		.flatMap(j => j.steps ?? []).filter(step => step.conclusion === 'failure').map(step => step.name);
	if (failed.includes(integrationStep)) return 'integration';
	if (failed.includes('Check registration and skin rendering')) return 'catalogue';
	if (failed.includes('Validate checkout and farm tests')) return 'full-probe';
	return 'probe';
}

class RevisionFailure extends Error {
	constructor(readonly outcome: Outcome, readonly baselineRequired = false, readonly diagnostic: Diagnostic = 'probe') {
		super(`Selection ${outcome.verdict} in workflow ${outcome.runId}.`);
	}
}

export function failedRevisionStep(jobs: any[], runId: number) {
	return jobs.some(item => {
		if (item.run_id !== runId || item.conclusion !== 'failure') return false;
		const step = (name: string, conclusion = 'failure') =>
			item.steps?.some((s: any) => s.name === name && s.conclusion === conclusion);
		if (item.name === 'prepare') return step('Verify upstream sources and preserve farm patches')
			&& step('Confirm revision preparation failure', 'success');
		if (!/^Test [a-f0-9]{40} \((online|review)\)$/.test(item.name)) return false;
		// Registration checks cover the entire farm. A failure elsewhere must
		// pause the queue instead of quarantining every subsequent revision.
		if (step('Check registration and skin rendering'))
			return step('Confirm selected extension registration failure', 'success') || step('Confirm skin rendering failure', 'success');
		return step('Validate checkout and farm tests') || step('Check PHP syntax')
			|| step(integrationStep);
	});
}

export class UpdateWorker {
	constructor(private db: Database, private host: UpdateHost, private pause = (ms: number) => Bun.sleep(ms)) {}

	// Dispatch can return an ID before Actions has populated the title and
	// branch metadata. Only retry reads. Never issue another dispatch on error.
	private async observe(runId: number, operation: string, base: string, id: string) {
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
				if (!attempt) this.phase(id, 'Waiting for GitHub to confirm the workflow identity and status');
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
	private async verifyMain(base: string, installing = false, expectedMain = base) {
		await this.base(base, installing);
		const main = await this.host.api('commits/main');
		ensure(main.sha === expectedMain, 'Production and GitHub main differ. Deploy or reconcile the current main revision first.');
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

	// Workflow reads are repeatable. Exhaust these reads on the same run so
	// an unavailable status endpoint never creates a second workflow.
	private async readWorkflow<T>(read: () => Promise<T>): Promise<T> {
		for (let attempt = 0; ; attempt++) {
			try { return await read(); }
			catch (error) {
				if (!transientUpdateFailure(error) || this.host.stopping()) throw error;
				if (attempt === retrySeconds.length) throw new Error('Could not confirm the original workflow after four retries');
				await this.pause(retrySeconds[attempt] * 1000);
			}
		}
	}

	private async result(expected: Pick<Candidate, 'operation' | 'base' | 'kind' | 'planHash' | 'runId'>): Promise<{ commit: string; review: boolean }> {
		const path = 'actions/runs/' + expected.runId;
		const run = await this.readWorkflow(() => this.host.api(path));
		const jobs = await this.readWorkflow(() => this.host.api(path + '/jobs?filter=latest&per_page=100'));
		const source = await this.readWorkflow(() => this.host.api('commits/cloudwiki/update-' + expected.operation));
		return verifyResult(run, jobs.jobs, source, expected);
	}

	private async workflowRun(plan: Plan | { kind: 'verify'; base: string }, id: string, mode: 'release' | 'auto' | Diagnostic) {
		const operation = mode === 'auto' || mode === 'release' ? id : randomUUID();
		await this.verifyMain(plan.base);
		const raw = JSON.stringify(plan);
		ensure(Buffer.byteLength(raw) <= 60000, 'Select a smaller batch');
		const planHash = digest(raw);
		const saved = mode === 'release' ? job(this.db, id)?.detail : undefined;
		let runId: number;
		if (saved?.workflowRunId !== undefined) {
			ensure(saved.base === plan.base && saved.planHash === planHash && typeof saved.workflowRunId === 'number'
				&& Number.isSafeInteger(saved.workflowRunId) && saved.workflowRunId > 0, 'Saved test does not match this exact plan');
			runId = saved.workflowRunId;
			this.phase(id, 'Reconnecting to the original test run');
		} else {
			this.phase(id, 'Requesting an isolated build from ' + plan.base.slice(0, 12));
			this.host.detail(id, { planHash, base: plan.base, dispatchPending: true });
			// A lost POST response can mean GitHub already queued the workflow.
			// Recover its identity with reads instead of repeating the dispatch.
			let reply;
			try {
				reply = await this.host.api(`actions/workflows/${workflow}/dispatches`, 'POST',
					{ ref: 'main', inputs: { operation, plan: raw, mode } });
			} catch (error) {
				if (!transientUpdateFailure(error) || (error instanceof Error && error.message.startsWith('GitHub request failed (429)'))) throw error;
			}
			runId = reply?.workflow_run_id;
			if (!Number.isSafeInteger(runId) || runId <= 0) {
				this.phase(id, 'Confirming the original workflow dispatch');
				for (const delay of retrySeconds) {
					if (delay) await this.pause(delay * 1000);
					if (this.host.stopping()) break;
					try {
						const listing = await this.host.api(`actions/workflows/${workflow}/runs?event=workflow_dispatch&branch=main&head_sha=${plan.base}&per_page=100`);
						const matching = listing.workflow_runs.filter((r: any) => r.display_title === 'System update ' + operation);
						if (matching.length !== 1) continue;
						verifyRun(matching[0], matching[0].id, operation, plan.base);
						runId = matching[0].id;
						break;
					} catch (error) { if (!transientUpdateFailure(error)) throw error; }
				}
			}
			ensure(Number.isSafeInteger(runId) && runId > 0, 'Workflow dispatch was not confirmed. Inspect GitHub Actions before retrying.');
			const workflowUrl = `https://github.com/${repository}/actions/runs/${runId}`;
			this.host.detail(id, { workflowRunId: runId, workflowUrl, dispatchPending: false });
			this.host.log(id, mode + ' ' + workflowUrl + '\n');
		}
		const expected = { operation, base: plan.base, runId, planHash };
		const deadline = Date.now() + 145 * 60000;
		let previous = '';
		while (Date.now() < deadline && !this.host.stopping()) {
			const { run, phase } = await this.readWorkflow(() => this.observe(runId, operation, plan.base, id));
			if (run.status === 'completed') {
				const { jobs } = await this.readWorkflow(() => this.host.api(`actions/runs/${runId}/jobs?filter=latest&per_page=100`));
				if (run.conclusion === 'failure' && failedRevisionStep(jobs, runId)) {
					const baselineRequired = jobs.some((j: any) => j.run_id === runId && j.conclusion === 'failure'
						&& j.name !== 'prepare' && !j.steps?.some((step: any) => step.name === 'Confirm selected extension registration failure' && step.conclusion === 'success'));
					throw new RevisionFailure({ verdict: 'failed', runId }, baselineRequired, baselineRequired ? diagnosticFor(jobs, runId) : 'probe');
				}
				ensure(run.conclusion === 'success', `Workflow ${runId} ended with ${run.conclusion}. Check shared infrastructure. Production is unchanged.`);
				const passed: string[] = jobs.filter((j: any) => j.conclusion === 'success' && j.run_id === runId).map((j: any) => j.name);
				const gate = passed.map(name => /^Test [a-f0-9]{40} \((online|review|verify)\)$/.exec(name)?.[1]).find(Boolean);
				ensure(passed.includes('prepare') && gate && (plan.kind === 'verify') === (gate === 'verify'),
					'Missing successful candidate checks');
				if (mode !== 'release' && gate === 'review') throw new RevisionFailure({ verdict: 'review', runId });
				return expected;
			}
			if (phase && previous !== phase) { this.phase(id, phase); previous = phase; }
			await this.pause(15000);
		}
		throw new Error('Testing was interrupted. Production has not been changed. Inspect the workflow before retrying.');
	}

	async prepare(plan: Plan, id: string, mode: 'release' | 'auto' = 'release'): Promise<Candidate> {
		const target = plan.kind === 'core' ? { scope: plan.kind, name: 'MediaWiki', revision: plan.version }
			: plan.kind === 'extensions' && plan.extensions.length === 1
				? { scope: plan.kind, name: plan.extensions[0].name, revision: plan.extensions[0].commit } : null;
		const result = await this.workflowRun(plan, id, mode).catch(error => {
			if (mode === 'release' && target && error instanceof RevisionFailure && !error.baselineRequired)
				quarantine(this.db, target.scope, target.name, target.revision, error.outcome.runId);
			throw error;
		});
		const expected = { ...result, kind: plan.kind };
		const checked = await this.result(expected);
		if (target) quarantine(this.db, target.scope, target.name, target.revision, null);
		const candidate: Candidate = { ...expected, ...checked, tested: seconds(),
			names: plan.kind === 'extensions' ? plan.extensions.map(change => change.name) : [],
			version: plan.kind === 'core' ? plan.version : undefined };
		this.host.detail(id, { candidate, commit: candidate.commit });
		this.phase(id, checked.review ? 'Testing passed. Manual review is required.' : 'Isolated tests passed');
		return candidate;
	}

	private async adaptive(plan: ExtensionPlan, id: string, request: Scheduled) {
		const held: Held[] = [];
		let baselinePassed = false;
		const allowed = () => {
			const settings = policy(this.db);
			ensure(!this.host.stopping() && request.revision === settings.revision
				&& ['deploy', 'test'].includes(settings.extensions), 'Adaptive cycle stopped because settings changed or the worker is stopping');
		};
		const rejection = async (error: unknown) => {
			if (!(error instanceof RevisionFailure)) throw error;
			if (error.baselineRequired && !baselinePassed) {
				allowed();
				this.phase(id, 'Checking the unchanged farm before attributing a test failure');
				await this.workflowRun({ kind: 'verify', base: plan.base }, id, 'full-probe');
				baselinePassed = true;
			}
			allowed();
			return error.outcome;
		};
		let selection = plan.extensions;
		// A final-only failure starts another round with that gate enabled.
		// Every round must remove at least one revision, even for conflicts.
		while (selection.length) {
			allowed();
			let initial: Outcome;
			let diagnostic: Diagnostic;
			try {
				return await this.prepare({ ...plan, extensions: selection }, id, 'auto');
			} catch (error) {
				if (!(error instanceof RevisionFailure)) throw error;
				initial = await rejection(error);
				diagnostic = error.diagnostic;
			}
			const survivors = await adaptiveSelection(selection, initial, async extensions => {
				allowed();
				this.phase(id, 'Checking subgroup of ' + extensions.length + ' · ' + extensions.map(e => e.name).join(', '));
				try {
					const { runId } = await this.workflowRun({ ...plan, extensions }, id, diagnostic);
					return { verdict: 'pass', runId };
				} catch (error) { return rejection(error); }
			}, (item, hold) => {
				if (hold.reason === 'failed') quarantine(this.db, 'extensions', item.name, item.commit, hold.runId);
				held.push(hold);
				this.host.detail(id, { held });
				this.phase(id, `Held ${item.name} (${hold.reason}) · workflow ${hold.runId}`);
			});
			ensure(survivors.length < selection.length, 'No progress isolating the rejected selection');
			selection = survivors;
			if (selection.length) this.phase(id, 'Final validation of ' + selection.length + ' extensions together');
		}
		return null;
	}

	async activate(candidate: Candidate, id: string, request: WorkerRequest, resumePublished = false) {
		ensure(!candidate.review, 'A maintenance review is required');
		const allowed = () => {
			const settings = policy(this.db);
			ensure(!candidate.names.some(name => settings.pins.includes(name)), 'This candidate includes a pinned extension');
			if (request.op === 'scheduled') ensure(settings.revision === request.revision && settings[request.scope] === 'deploy',
				'Automatic deployment cancelled because settings changed');
			ensure(!this.host.stopping(), 'Deployment worker is stopping');
		};
		allowed();
		if (request.op === 'scheduled') {
			request.prepared = candidate;
			this.host.detail(id, { retryState: { ...request } });
		}
		await this.verifyMain(candidate.base, true, resumePublished ? candidate.commit : candidate.base);
		const latest = await this.result(candidate);
		ensure(!latest.review && latest.commit === candidate.commit, 'Tested candidate changed. Run tests again.');
		this.phase(id, 'Checking the tested files against production edits');
		const inspection = await this.host.inspect(candidate, id);
		ensure(inspection.commit === candidate.commit && Number.isSafeInteger(inspection.paths) && inspection.paths > 0,
			'Native file checks did not confirm the tested revision');
		this.host.log(id, `Checked ${inspection.paths} paths. Preserving ${inspection.preserved} unrelated edits.\n`);
		allowed();
		const current = job(this.db, id);
		const window = request.op === 'scheduled' && request.window && current
			? Math.floor((request.cycleStarted ?? current.started ?? current.created) / 3600) : null;
		const receipt = state<{ window: number; created?: number; started?: number }>(this.db, 'system:window-backup');
		let backup: number;
		if (window !== null && receipt?.window === window && receipt.created !== undefined) {
			this.phase(id, 'Verifying the AWS backup from this update window');
			backup = backupTime(this.host.readBackup(), receipt.created, seconds());
			ensure(backup === receipt.created, 'The backup changed during this window. Check the restore record.');
		} else {
			let started = window !== null && receipt?.window === window ? receipt.started : undefined;
			if (started === undefined) {
				this.phase(id, 'Backing up MariaDB to AWS and verifying a restore');
				started = seconds();
				if (window !== null) saveState(this.db, 'system:window-backup', { window, started });
				await this.host.run(['systemctl', 'start', 'cloudwiki-mariadb-backup.service'], { timeout: 125 * 60000, id });
			} else this.phase(id, 'Rechecking the outstanding AWS restore record');
			try {
				backup = backupTime(this.host.readBackup(), started, seconds());
			} catch (error) {
				if (window === null) throw error;
				throw new PendingConfirmation('Waiting for a verified AWS backup from this update window');
			}
			if (window !== null) saveState(this.db, 'system:window-backup', { window, created: backup });
		}
		saveState(this.db, 'system:backup', backup);
		await this.verifyMain(candidate.base, true, resumePublished ? candidate.commit : candidate.base);
		allowed();
		this.phase(id, 'Publishing the tested commit and checking the live farm');
		if (request.op === 'scheduled') request.publication = seconds();
		this.host.detail(id, { backup, commit: candidate.commit, activationAttempted: true,
			...(request.op === 'scheduled' ? { retryState: { ...request } } : {}) });
		const result = await this.host.deploy(candidate, backup, id, resumePublished);
		ensure(result.commit === candidate.commit, 'Unexpected native deployment result. Reconcile production and main.');
		await this.base(candidate.commit, true);
		saveState(this.db, 'system:current', candidate);
		this.phase(id, 'Live checks passed on ' + candidate.commit.slice(0, 12));
		return { message: 'Deployed tested update after verified backup', commit: candidate.commit, activated: candidate };
	}

	// A lost response after the native controller starts is not proof it failed.
	// Resume only a known native failure, or confirm the exact completed release.
	private async reconcile(id: string, request: Scheduled, candidate: Candidate) {
		this.phase(id, 'Checking the previous publication against GitHub and the live farm');
		const live = await this.host.overview();
		const main = await this.host.api('commits/main');
		const progress = live.progress as (typeof live.progress & { updated_at?: number });
		if (progress?.commit === candidate.commit && live.sourceCommit === candidate.commit
			&& main.sha === candidate.commit && live.lastSuccess === candidate.commit && !live.error
			&& progress.status === 'success' && progress.stage === 'complete') {
			saveState(this.db, 'system:current', candidate);
			this.phase(id, 'Confirmed the previously deployed revision');
			return { message: 'Confirmed existing deployment', commit: candidate.commit, activated: candidate };
		}
		if (progress?.commit === candidate.commit && progress.status === 'failed'
			&& ['preparation_failed', 'activation_failed', 'recovered'].includes(progress.stage)
			&& (progress.updated_at ?? 0) >= request.publication!
			&& main.sha === candidate.commit && live.sourceCommit === candidate.base && !live.error) {
			ensure(seconds() - candidate.tested <= testLifetime, 'Published candidate has expired');
			this.phase(id, 'Retrying activation of the already published commit');
			return this.activate(candidate, id, request, true);
		}
		if (progress?.commit === candidate.commit && progress.status === 'failed'
			&& progress.stage === 'preparation_failed' && (progress.updated_at ?? 0) >= request.publication!
			&& live.sourceCommit === main.sha && main.sha === candidate.base && !live.error) {
			delete request.publication;
			this.host.detail(id, { retryState: { ...request } });
			return;
		}
		throw new PendingConfirmation('Publication is unconfirmed. Verify the native release and GitHub main.');
	}

	async execute(current: DeploymentJob) {
		const input = current.request.update;
		if (input?.op !== 'scheduled') return this.attempt(current);
		const request = { ...input };
		ensure(current.application === 'mediawiki', 'Invalid scheduled application');
		try {
			if (request.revision !== policy(this.db).revision) return { message: 'Settings changed', skipped: true };
			if (request.prepared) {
				const candidate = request.prepared;
				ensure(request.window && candidate.kind === request.scope && policy(this.db)[request.scope] === 'deploy',
					'Automatic deployment is no longer authorized');
				if (request.publication) {
					const result = await this.reconcile(current.id, request, candidate);
					if (result) return result;
				}
				const age = seconds() - candidate.tested;
				if (age >= 0 && age <= testLifetime && await this.base() === candidate.base) {
					return await this.activate(candidate, current.id, request);
				}
				delete request.prepared;
				this.phase(current.id, 'Refreshing the scan and tests for the current checkout');
			}
			return await this.attempt({ ...current, request: { ...current.request, update: request } });
		} catch (error) {
			if (!request.publication && !transientUpdateFailure(error)) throw error;
			const retry = retryUpdate(this.db, request, current.started ?? current.created);
			if (!retry) {
				if (request.publication) this.host.detail(current.id, { requiresReconcile: true });
				throw error;
			}
			const when = retry.delay ? 'in ' + retry.delay / 60 + ' min' : 'immediately';
			const action = request.publication ? 'Confirm publication' : request.prepared ? 'Recheck tested release' : 'Refresh scan';
			const message = action + ' · Retry ' + retry.attempt + '/4 ' + when;
			this.host.log(current.id, (error instanceof Error ? error.message : 'Update interrupted') + '\n');
			this.phase(current.id, message);
			this.host.detail(current.id, { retryAt: retry.due });
			return { message, skipped: true };
		}
	}

	private async attempt(current: DeploymentJob) {
		const request = current.request.update;
		const id = current.id;
		ensure(request && current.application === 'mediawiki', 'Missing update request');
		if (request.op === 'install') return this.activate(tested(this.db, request.candidate, seconds()), id, request);
		let plan: Plan;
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
			const names = choices.map(row => row.name);
			const available = 'entries' in report ? !!names.length : report.installed !== report.available;
			const message = 'entries' in report ? `${report.entries.length} extensions checked, ${choices.length} eligible` :
				available ? 'MediaWiki ' + report.available + ' is available' : `MediaWiki ${report.installed} is current on this release line`;
			this.phase(id, message);
			if ('available' in report && report.quarantine) return { message: 'Core version quarantined. See workflow ' + report.quarantine };
			if (request.op === 'check' || !available || settings.revision !== request.revision
				|| !['test', 'deploy'].includes(settings[request.scope]) || !request.window) return { message };
			plan = getSelection(this.db, { op: 'test', scope: request.scope, scan: report.id, names }, seconds());
			if (names.length) this.phase(id, `Testing ${names.length} frozen extension revisions together`);
			const key = 'system:attempt:' + request.scope;
			const fingerprint = digest(JSON.stringify([request.revision, plan]));
			if (state(this.db, key) === fingerprint && request.fingerprint !== fingerprint) {
				return { message: 'Already tested or attempted. Inspect history to retry manually.', skipped: true };
			}
			request.fingerprint = fingerprint;
			if (plan.kind === 'extensions') request.remaining = plan.extensions.map(({ name, commit }) => ({ name, commit }));
			this.host.detail(id, { retryState: { ...request } });
			saveState(this.db, key, fingerprint);
		}
		const candidate = request.op === 'scheduled' && plan.kind === 'extensions'
			? await this.adaptive(plan, id, request) : await this.prepare(plan, id);
		if (!candidate) return { message: 'No extensions passed. Inspect the held revisions.', skipped: true };
		if (request.op === 'scheduled' && policy(this.db)[request.scope] === 'deploy' && !candidate.review)
			return this.activate(candidate, id, request);
		return { message: candidate.review ? 'Tests passed. Review maintenance or dependency changes in GitHub.' : 'Tests passed. Ready to deploy.', candidate };
	}
}
