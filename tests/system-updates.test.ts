import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { initializeDeployments, job, saveState, state } from '../deploy/deployment-store.ts';
import { retryUpdate, nextDaily, resumeTest, enqueueChecks, enqueueUpdate, getSelection, parseUpdate, policy, scheduleUpdate, snapshot, tested } from '../deploy/update-store.ts';
import { extensionReport, latestRelease } from '../deploy/update-sources.ts';
import { backupTime, UpdateWorker, verifyResult, verifyRun, type UpdateHost } from '../deploy/update-worker.ts';
import { initialPolicy, testLifetime, type Candidate, type Policy, type UpdateRequest } from '../src/lib/system-updates.ts';
import type { AuditEntry, AuditReport } from '../src/lib/extension-audit.ts';

const sha = 'a'.repeat(40);
const target = 'b'.repeat(40);
const planHash = 'c'.repeat(64);
const actor = '123456789012345678';
const at = Date.UTC(2026, 11, 21, 4) / 1000; // Monday
const now = () => Math.floor(Date.now() / 1000);
const scope = 'extensions' as const;
const check = { op: 'check', scope } as const;
const id = randomUUID();
const request = (update: UpdateRequest, operation: string = randomUUID()) => ({ id: operation, actor, confirmed: true, update });
const config = (patch: Partial<Policy>) => request({ op: 'policy', policy: { ...initialPolicy, ...patch } });
const database = (time = at) => {
	const db = new Database(':memory:', { strict: true });
	initializeDeployments(db);
	saveState(db, 'deployment:heartbeat', time);
	return db;
};
const repo = 'https://github.com/wikimedia/mediawiki-extensions-Example';
const targets = { core: { version: '1.47.2' }, extensions: { Example: { repository: repo, commit: sha, branch: 'REL1_47' } } };
const entry: AuditEntry = { name: 'Example', path: 'mediawiki/extensions/Example', installedCommit: sha, repository: repo,
	disposition: 'update available', reason: 'New changes', candidate: { url: repo, revision: { ref: 'REL1_47', commit: target }, source: { merge: { status: 'clean' } } } };
function report(row = entry) {
	return { commit: sha, checkedAt: new Date(at * 1000).toISOString(), entries: [row], diagnostics: [],
		target: { mediaWiki: '1.47.2', php: '8.5.4', releaseBranch: 'REL1_47' } } as unknown as AuditReport;
}
test('holds only extensions that touch an edited path', () => {
	const row = { ...entry, candidate: { ...entry.candidate!, source: { ...entry.candidate!.source, missingChanges: ['Hook.php'] } } };
	for (const path of ['Hook.php', 'Other.php']) {
		const result = extensionReport(report(row), targets, sha, id, at, at, new Set([entry.path + '/' + path]));
		expect(Boolean(result.entries[0].hold)).toBe(path === 'Hook.php');
	}
});
const scan = (row = entry) => extensionReport(report(row), targets, sha, id, at, at);

describe('Release and extension selection', () => {
	test('compares signed stable patches numerically and never jumps lines or downgrades', () => {
		const listing = ['1.47.9', '1.47.10', '1.47.11-rc.1', '1.48.3'].map(v =>
			`href="mediawiki-${v}.tar.gz" href="mediawiki-${v}.tar.gz.sig"`).join(' ') + ' href="mediawiki-1.47.12.tar.gz"';
		expect(latestRelease('1.47.8', listing, 'href="1.48/"')).toEqual({ available: '1.47.10', latestLine: '1.48' });
		expect(latestRelease('1.47.13', listing, '').available).toBe('1.47.13');
		expect(() => latestRelease('1.47.2', 'href="mediawiki-1.47.3.tar.gz"', '')).toThrow('signed');
		expect(() => latestRelease('1.47.2-rc', listing, '')).toThrow();
	});
	test('requires the exact checkout, current line and a fresh report', () => {
		expect(() => extensionReport(report(), targets, target, id, at, at)).toThrow();
		expect(() => extensionReport(report(), targets, sha, id, at + 600, at + 600)).toThrow();
		expect(() => extensionReport({ ...report(), entries: [] }, targets, sha, id, at, at)).toThrow();
		expect(() => extensionReport(report(), { ...targets, core: { version: '1.47.1' } }, sha, id, at, at)).toThrow();
	});
	test('permits locally modified files when the pinned source-port baseline and merge are verified', () => {
		expect(scan().entries[0].hold).toBeUndefined();
		expect(scan({ ...entry, installedCommit: undefined, candidate: { ...entry.candidate!,
			source: { baseline: sha, baselineKind: 'source port', merge: { status: 'clean' } } } }).entries[0].hold).toBeUndefined();
	});
	test('holds changes to repository, branch, baseline, subcomponents and unverified merges', () => {
		for (const override of [
			{ repository: 'https://example.org/elsewhere' }, { installedCommit: target }, { path: entry.path + '/nested' },
			{ coordinated: ['requires another component'] }, { candidate: undefined },
			{ candidate: { ...entry.candidate!, revision: { ref: 'master', commit: target } } },
			{ candidate: { ...entry.candidate!, source: { merge: { status: 'conflicts' as const, paths: ['a.php'] } } } }
		]) expect(scan({ ...entry, ...override }).entries[0].hold).toBeTruthy();
	});
	test('accepts only a higher tag in the same major series', () => {
		const tags = { ...targets, extensions: { Example: { repository: repo, commit: sha, tag: 'v1.4.0' } } };
		for (const ref of ['v1.4.1', '2.0.0', 'v1.2.0', 'latest']) {
			const row = { ...entry, candidate: { ...entry.candidate!, revision: { ref, commit: target } } };
			expect(!extensionReport(report(row), tags, sha, id, at, at).entries[0].hold).toBe(ref === 'v1.4.1');
		}
	});
});

describe('Agent queue and update policy', () => {
	test('is opt-in and rejects forged scheduler, IDs, actors, stale state and unconfirmed operations', () => {
		const db = database();
		expect(scheduleUpdate(db, at)).toBeUndefined();
		for (const override of [{ confirmed: false }, { id: 'x' }, { actor: 'system:updates' }, { actor: 'local:other' },
			{ update: { op: 'scheduled', scope } }, { update: { op: 'install', candidate: target } }]) {
			expect(() => enqueueUpdate(db, { ...request(check), ...override } as any, at)).toThrow();
		}
		expect(() => enqueueUpdate(db, request(check), at + 100)).toThrow('unavailable');
		expect(() => enqueueUpdate(db, config({ pins: ['Missing'] }), at)).toThrow();
		expect(() => enqueueUpdate(db, config({ weekday: 7 }), at)).toThrow();
		expect(() => enqueueUpdate(db, config({ hour: -1 }), at)).toThrow();
		expect(() => enqueueUpdate(db, config({ revision: 1 }), at)).toThrow('Settings changed');
		expect(() => parseUpdate({ op: 'test', scope, scan: id, names: ['../etc'] })).toThrow();
		expect(() => parseUpdate({ op: 'test', scope, scan: id, names: ['Example', 'Example'] })).toThrow();
		expect(snapshot(db, at).jobs).toEqual([]);
	});
	test('idempotent for the same actor and request and serialized with other deployments', () => {
		const db = database();
		const body = { ...request(check), actor: 'local:admin' };
		expect(enqueueUpdate(db, body, at).id).toBe(body.id);
		expect(enqueueUpdate(db, body, at).id).toBe(body.id);
		expect(() => enqueueUpdate(db, { ...body, actor }, at)).toThrow('in use');
		expect(() => enqueueUpdate(db, request(check), at)).toThrow('progress');
		expect(snapshot(db, at).jobs).toHaveLength(1);
		saveState(db, 'deployment:maintenance', true);
		expect(() => enqueueUpdate(db, config({ core: 'test' }), at)).toThrow('installed');
	});
	test('never accepts client-supplied repositories or SHAs, respects pins and superseded reports', () => {
		const db = database();
		saveState(db, 'system:scan:extensions', scan());
		const selection = { op: 'test', scan: id, scope, names: ['Example'], commit: sha, url: 'https://bad.invalid' } as const;
		const parsed = parseUpdate({ ...selection, names: ['Example'] });
		if (parsed.op !== 'test') throw Error();
		expect(getSelection(db, parsed, at)).toEqual({ base: sha, kind: scope, extensions: [{ name: 'Example', ref: 'REL1_47', commit: target }] });
		expect(() => getSelection(db, { ...parsed, scan: randomUUID() }, at)).toThrow();
		expect(() => getSelection(db, parsed, at + 90000)).toThrow();
		enqueueUpdate(db, config({ pins: ['Example'] }), at);
		expect(() => getSelection(db, parsed, at)).toThrow('pinned');
	});
	test('root verification only queues read-only checks and leaves the settings unchanged', () => {
		const db = database();
		const ids = enqueueChecks(db, at);
		expect(ids.map(({ id }) => job(db, id)?.request.update)).toEqual([{ op: 'check', scope: 'core' }, check]);
		expect(() => enqueueChecks(db, at)).toThrow('in progress');
		expect(policy(db)).toEqual(initialPolicy);
		expect(() => enqueueUpdate(db, { ...request(check), actor: 'system:verification' }, at)).toThrow('Invalid operator');
	});
	test('the root test command requires a fresh eligible selection and can only stage it', () => {
		const db = database();
		expect(() => enqueueChecks(db, at, 'extensions')).toThrow('Check');
		saveState(db, 'system:scan:extensions', scan());
		enqueueUpdate(db, config({ pins: ['Example'] }), at);
		expect(() => enqueueChecks(db, at, 'extensions')).toThrow('eligible');
		enqueueUpdate(db, config({ revision: 1, extensions: 'deploy' }), at);
		const [staged] = enqueueChecks(db, at, 'extensions');
		expect(job(db, staged.id)?.request.update).toEqual({ op: 'test', scope, names: ['Example'], scan: id });
		const coreDB = database();
		saveState(coreDB, 'system:scan:core', { id, base: sha, installed: '1.47.1', available: '1.47.2', checked: at });
		const [core] = enqueueChecks(coreDB, at, 'core');
		expect(job(coreDB, core.id)?.request.update).toEqual({ op: 'test', scope: 'core', names: [], scan: id });
	});
	test('runs core every six hours and handles the weekly extension window once in UTC', () => {
		const db = database();
		enqueueUpdate(db, config({ core: 'test', extensions: 'deploy' }), at);
		expect(policy(db).revision).toBe(1);
		expect(scheduleUpdate(db, at)).toBe('core');
		expect(snapshot(db, at).next.core).toBe(at + 21600);
		expect(scheduleUpdate(db, at + 7200)).toBeUndefined();
		db.exec("UPDATE deployment_jobs SET status='succeeded'");
		expect(scheduleUpdate(db, at + 7200)).toBe('extensions');
		expect(snapshot(db, at).jobs[0].request.update).toMatchObject({ scope, window: true, revision: 1 });
		expect(nextDaily(6, at + 7200)).toBe(at + 7200 + 86400);
		enqueueUpdate(db, config({ revision: 1 }), at);
		expect(snapshot(db, at).next).toEqual({ core: null, extensions: null });
	});
	test('a missed weekly start or another weekday checks only', () => {
		for (const delay of [7200 + 3601, 7200 + 86400]) {
			const db = database();
			enqueueUpdate(db, config({ extensions: 'deploy' }), at);
			expect(scheduleUpdate(db, at + delay)).toBe(scope);
			expect(snapshot(db, at).jobs[0].request.update).toMatchObject({ scope, window: false });
		}
	});
});

const candidate: Candidate = { operation: id, kind: scope, planHash, names: ['Example'], commit: target, base: sha, runId: 14, review: false, tested: at };
const repository = { full_name: 'Kitserelaz/mediawiki-www' };
const run = { id: 14, event: 'workflow_dispatch', head_branch: 'main', head_sha: sha, path: '.github/workflows/system-update.yml',
	head_repository: repository, repository, display_title: 'System update ' + id, conclusion: 'success', status: 'completed' };
function source(hash = planHash) {
	return { sha: target, parents: [{ sha }], commit: { message: `CloudWiki extensions update\n\nOperation: ${id}\nPlan: ${hash}` } };
}
const jobs = ['prepare', `Test ${target} (online)`, 'stage'].map(name => ({ run_id: 14, name, conclusion: 'success' }));
const marker = (created = now()) => ({ created, farms: { production: { size: 100, sha256: planHash }, beta: { size: 50, sha256: planHash } } });

function fixture() {
	const db = database(now());
	const stages: string[] = [];
	let current = sha;
	let response = source();
	const host: UpdateHost = {
		overview: async () => ({ runtime: 'native', sourceCommit: current, sourceEdits: 130, updateConfigReady: true, configuration: { status: 'changed', files: [] } }),
		api: async (path, method, body: any) => {
			if (path === 'commits/main') return { sha };
			if (path === 'actions/workflows/system-update.yml/dispatches' && method === 'POST') {
				expect(body.inputs.operation).toBe(id);
				response = source(createHash('sha256').update(body.inputs.plan).digest('hex'));
				stages.push('dispatch');
				return { workflow_run_id: 14 };
			}
			if (path === 'actions/runs/14') return run;
			if (path === 'actions/runs/14/jobs?filter=latest&per_page=100') return { jobs };
			if (path === 'commits/cloudwiki/update-' + id) return response;
			throw new Error('Unexpected path ' + path);
		},
		run: async args => { expect(args).toEqual(['systemctl', 'start', 'cloudwiki-mariadb-backup.service']); stages.push('backup'); return ''; },
		log() {}, detail() {}, stopping: () => false,
		readBackup: () => marker(),
		inspect: async input => { stages.push('inspect'); return { commit: input.commit, paths: 2, preserved: 130 }; },
		deploy: async input => { stages.push('deploy'); current = input.commit; return { commit: input.commit, message: 'OK' }; }
	};
	const worker = new UpdateWorker(db, host);
	return { db, host, worker, stages };
}

describe('Tested revision and live deployment gates', () => {
	test('will not trust runs from another repo, branch, event, parent or operation', () => {
		for (const override of [{ id: 15 }, { event: 'push' }, { head_sha: target }, { path: 'else.yml' },
			{ head_repository: {} }, { head_branch: 'other' }, { display_title: 'System update ' + randomUUID() }])
			expect(() => verifyRun({ ...run, ...override }, 14, id, sha)).toThrow();
		expect(verifyResult(run, jobs, source(), candidate)).toEqual({ commit: target, review: false });
		expect(() => verifyResult({ ...run, conclusion: 'failure' }, jobs, source(), candidate)).toThrow();
		expect(() => verifyResult(run, jobs.slice(1), source(), candidate)).toThrow();
		expect(() => verifyResult(run, jobs, source('wrong'), candidate)).toThrow();
		expect(() => verifyResult(run, jobs, { ...source(), parents: [{ sha }, { sha: target }] }, candidate)).toThrow();
		expect(() => verifyResult(run, jobs, { ...source(), sha }, candidate)).toThrow();
		expect(verifyResult(run, jobs.map(item => ({ ...item, name: item.name.replace('online', 'review') })), source(), candidate).review).toBeTrue();
	});
	test('requires a successful, unexpired test and denies a later pin or review hold', () => {
		const db = database();
		saveState(db, 'system:scan:extensions', scan());
		enqueueUpdate(db, request(check, id), at);
		const mark = (data: Candidate) => db.query("UPDATE deployment_jobs SET status='succeeded', detail=? WHERE id=?")
			.run(JSON.stringify({ candidate: data }), id);
		expect(() => tested(db, id, at)).toThrow();
		mark({ ...candidate, review: true });
		expect(() => tested(db, id, at)).toThrow();
		mark(candidate);
		expect(tested(db, id, at)).toEqual(candidate);
		expect(() => tested(db, id, at + testLifetime + 1)).toThrow();
		enqueueUpdate(db, config({ pins: ['Example'] }), at);
		expect(() => tested(db, id, at)).toThrow('pinned');
	});
	test('validates both farm backup records, rejects a stale or future marker', () => {
		expect(backupTime(marker(at), at, at)).toBe(at);
		for (const bad of [marker(at - 1), marker(at + 1), {}, { created: at, farms: { production: marker().farms.production } }])
			expect(() => backupTime(bad, at, at)).toThrow();
	});
	test('only deploys the tested revision after backup and records it for a forward revert', async () => {
		const { worker, db, stages } = fixture();
		const plan = { kind: scope, base: sha, extensions: [{ name: 'Example', ref: 'REL1_47', commit: target }] };
		const selection = await worker.prepare(plan, id);
		expect(selection.commit).toBe(target);
		expect(stages).toEqual(['dispatch']);
		await worker.activate(selection, randomUUID(), { op: 'install', candidate: id });
		expect(stages).toEqual(['dispatch', 'inspect', 'backup', 'deploy']);
		expect(state(db, 'system:current')).toEqual(selection);
	});
	test('fails closed on drift, overlapping edits, moved main, changed approval or missing backup', async () => {
		for (const failure of ['drift', 'dirty', 'main', 'policy', 'backup', 'review']) {
			const { worker, host, db, stages } = fixture();
			const current = await host.overview();
			if (failure === 'drift') host.overview = async () => ({ ...current, updateConfigReady: false, configuration: { status: 'changed', files: [] } });
			if (failure === 'dirty') host.inspect = async () => { throw new Error('Local edits overlap'); };
			const api = host.api;
			if (failure === 'main') host.api = (path, ...rest) => path === 'commits/main' && stages.includes('backup') ? Promise.resolve({ sha: target }) : api(path, ...rest);
			if (failure === 'backup') host.readBackup = () => marker(at - 90000);
			enqueueUpdate(db, config({ extensions: 'deploy' }), now());
			if (failure === 'policy') host.readBackup = () => { enqueueUpdate(db, config({ revision: 1 }), now()); return marker(); };
			await expect(worker.activate({ ...candidate, review: failure === 'review' }, id,
				{ op: 'scheduled', scope, revision: 1, window: true })).rejects.toThrow();
			expect(stages).not.toContain('deploy');
			expect(state(db, 'system:current')).toBeNull();
		}
	});
	test('an opted-in worker tests then deploys once, respects a changed policy and ignores repeated plans', async () => {
		const { worker, db, stages } = fixture();
		enqueueUpdate(db, config({ extensions: 'deploy' }), now());
		worker.check = async () => {
			const value = { ...scan(), checked: now() };
			saveState(db, 'system:scan:extensions', value);
			return value;
		};
		const selected = enqueueUpdate(db, request(check, id), now());
		selected.request.update = { op: 'scheduled', scope, revision: 1, window: true };
		await worker.execute(selected);
		expect(stages).toEqual(['dispatch', 'inspect', 'backup', 'deploy']);
		await worker.execute(selected);
		expect(stages).toHaveLength(4);
		enqueueUpdate(db, config({ revision: 1 }), now());
		await worker.execute(selected);
		expect(stages).toHaveLength(4);
		expect(job(db, id)?.actor).toBe(actor);
	});
});

describe('GitHub dispatch propagation and reconnection', () => {
	const plan = { kind: scope, base: sha, extensions: [{ name: 'Example', ref: 'REL1_47', commit: target }] };
	const hash = createHash('sha256').update(JSON.stringify(plan)).digest('hex');
	test('finds the original workflow after a lost dispatch response without another POST', async () => {
		const { db, host, stages } = fixture();
		const api = host.api;
		host.api = async (path, method, body) => {
			if (path.includes('/runs?event=')) return { workflow_runs: [run] };
			const result = await api(path, method, body);
			if (method === 'POST') throw Object.assign(Error('lost response'), { code: 'ECONNRESET' });
			return result;
		};
		const worker = new UpdateWorker(db, host, async () => {});
		await worker.prepare(plan, id);
		expect(stages).toEqual(['dispatch']);
	});

	test('waits for metadata before trusting a run without dispatching twice', async () => {
		const { host, db, stages } = fixture();
		const api = host.api;
		let reads = 0;
		host.api = async (path, ...rest) => {
			if (path === 'actions/runs/14') {
				if (++reads === 1) throw new Error('404');
				if (reads === 2) return { ...run, display_title: '', status: 'queued' };
			}
			return api(path, ...rest);
		};
		const pauses: number[] = [];
		const worker = new UpdateWorker(db, host, async ms => { pauses.push(ms); });
		expect((await worker.prepare(plan, id)).commit).toBe(target);
		expect(pauses).toEqual([5000, 5000]);
		expect(stages).toEqual(['dispatch']);
	});
	test('a persistent mismatch always fails closed', async () => {
		const { host, db, stages } = fixture();
		const api = host.api;
		host.api = async (path, ...rest) => path === 'actions/runs/14' ? { ...run, head_sha: target } : api(path, ...rest);
		const worker = new UpdateWorker(db, host, async () => {});
		await expect(worker.prepare(plan, id)).rejects.toThrow('identity');
		expect(stages).toEqual(['dispatch']);
	});
	test('resumes a failed manual test against its exact plan without posting, deploying or changing pins', async () => {
		const { host, db, stages } = fixture();
		saveState(db, 'system:scan:extensions', { ...scan(), checked: now() });
		enqueueUpdate(db, request({ op: 'test', scope, names: ['Example'], scan: id }, id));
		const saved = { workflowRunId: 14, base: sha, planHash: hash };
		const fail = (detail: unknown) => db.query("UPDATE deployment_jobs SET status='failed',detail=? WHERE id=?").run(JSON.stringify(detail), id);
		for (const detail of [{}, { ...saved, activationAttempted: true }, { ...saved, candidate }]) {
			fail(detail);
			expect(() => resumeTest(db, id)).toThrow('resumable');
		}
		fail(saved);
		expect(resumeTest(db, id)).toEqual({ id, runId: 14 });
		const api = host.api;
		host.api = async (path, ...rest) => path.startsWith('commits/cloudwiki/') ? source(hash) : api(path, ...rest);
		const worker = new UpdateWorker(db, host);
		expect(await worker.execute(job(db, id)!)).toMatchObject({ candidate: { commit: target } });
		expect(stages).toEqual([]);
		fail({ ...saved, planHash: 'a'.repeat(64) });
		await expect(worker.prepare(plan, id)).rejects.toThrow('exact plan');
		expect(stages).toEqual([]);
		expect(policy(db)).toEqual(initialPolicy);
	});
});

describe('Adaptive automatic updates', () => {
	function queue() {
		const env = fixture();
		const { worker, host, db } = env;
		enqueueUpdate(db, config({ extensions: 'deploy' }), now());
		const report = { ...scan(), checked: now() };
		report.entries.push({ ...report.entries[0], name: 'Second', commit: 'd'.repeat(40) });
		worker.check = async () => {
			saveState(db, 'system:scan:extensions', report);
			return report;
		};
		const selected = enqueueUpdate(db, request(check, id), now());
		selected.request.update = { op: 'scheduled', scope, revision: 1, window: true };
		const api = host.api;
		const dispatched: string[][] = [];
		host.api = (path, method, body: any) => {
			if (method === 'POST') dispatched.push(JSON.parse(body.inputs.plan).extensions.map((e: any) => e.name));
			return api(path, method, body);
		};
		return { ...env, selected, report, dispatched };
	}

	test('one deployment and backup for a passing batch', async () => {
		const { worker, db, selected, stages, dispatched } = queue();
		await worker.execute(selected);
		expect(dispatched).toEqual([['Example', 'Second']]);
		expect(stages).toEqual(['dispatch', 'inspect', 'backup', 'deploy']);
		expect(state(db, 'system:continuation')).toBeNull();
		expect(() => parseUpdate({ op: 'test', scope, scan: id, names: ['Example', 'Second'] })).toThrow();
	});

	test('scheduled cycles reuse only the verified receipt for their own UTC hour', async () => {
		for (const scenario of ['same', 'expired', 'other', 'replaced']) {
			const { db, selected, worker, stages, host } = queue();
			const window = Math.floor(selected.created / 3600);
			const created = now() - (scenario === 'expired' ? 1900 : 60);
			saveState(db, 'system:window-backup', { window: scenario === 'other' ? window - 1 : window, created });
			if (scenario !== 'other') host.readBackup = () => marker(scenario === 'replaced' ? created + 1 : created);
			if (scenario === 'expired' || scenario === 'replaced') {
				await expect(worker.execute(selected)).rejects.toThrow();
				expect(stages).toEqual(['dispatch', 'inspect']);
			} else {
				await worker.execute(selected);
				expect(stages.includes('backup')).toBe(scenario === 'other');
				expect(stages.at(-1)).toBe('deploy');
			}
		}
	});

	test('a new integration failure after light probes reopens subdivision with the failed gate', async () => {
		const { worker, host, selected, report, stages } = queue();
		report.entries.push({ ...report.entries[0], name: 'Third', commit: 'e'.repeat(40) });
		const api = host.api;
		const modes: string[] = [];
		let operation = id, failure = '', verify = false;
		host.api = async (path, method, body: any) => {
			if (method === 'POST') {
				const { mode, plan } = body.inputs;
				operation = body.inputs.operation;
				modes.push(mode);
				verify = JSON.parse(plan).kind === 'verify';
				failure = plan.includes('Example') ? 'prepare' :
					plan.includes('Third') && mode !== 'probe' ? 'integration' : '';
				if (mode !== 'auto') return { workflow_run_id: 14 };
			}
			if (path === 'actions/runs/14') return { ...run, display_title: 'System update ' + operation,
				conclusion: failure ? 'failure' : 'success' };
			if (path.includes('/jobs?')) {
				if (verify) return { jobs: [jobs[0], { ...jobs[1], name: 'Test ' + target + ' (verify)' }] };
				if (failure === 'prepare') return { jobs: [{ ...jobs[0], conclusion: 'failure', steps: [
					{ name: 'Verify upstream sources and preserve farm patches', conclusion: 'failure' },
					{ name: 'Confirm revision preparation failure', conclusion: 'success' }] }] };
				if (failure) return { jobs: [{ ...jobs[1], conclusion: 'failure', steps: [
					{ name: 'Test ManageWiki, search, import and local repairs on disposable databases', conclusion: 'failure' }] }] };
			}
			return api(path, method, body);
		};
		await worker.execute(selected);
		expect(modes).toContain('probe');
		expect(modes.slice(-5)).toEqual(['auto', 'full-probe', 'integration', 'integration', 'auto']);
		expect(stages.filter(s => s === 'backup')).toHaveLength(1);
		expect(stages.at(-1)).toBe('deploy');
	});

	test('failed version stays quarantined on rescan, clears on retest and never catches another commit', async () => {
		const { worker, host, db, selected, report, stages } = queue();
		const api = host.api;
		let operation = id;
		let failed = false;
		let probe = false;
		host.api = async (path, method, body: any) => {
			if (method === 'POST') {
				operation = body.inputs.operation;
				probe = body.inputs.mode === 'probe';
				failed = body.inputs.plan.includes('Example');
				if (probe) {
					expect(operation).not.toBe(id);
					stages.push('probe');
					return { workflow_run_id: 14 };
				}
			}
			if (path === 'actions/runs/14') return { ...run, display_title: 'System update ' + operation, conclusion: failed ? 'failure' : 'success' };
			if (path.includes('/jobs?') && failed) return { jobs: [{ name: 'prepare', run_id: 14, conclusion: 'failure',
				steps: [{ name: 'Verify upstream sources and preserve farm patches', conclusion: 'failure' },
					{ name: 'Confirm revision preparation failure', conclusion: 'success' }] }] };
			if (path.includes('/jobs?') && probe) return { jobs: jobs.slice(0, 2) };
			return api(path, method, body);
		};
		await worker.execute(selected);
		expect(stages).toEqual(['dispatch', 'probe', 'probe', 'dispatch', 'inspect', 'backup', 'deploy']);
		expect(snapshot(db).extensions!.entries[0].quarantine).toBe(14);
		expect(snapshot(db).extensions!.entries[1].quarantine).toBeUndefined();
		expect(state(db, 'system:continuation')).toBeNull();
		report.entries[0].commit = 'e'.repeat(40);
		await worker.check(scope, id);
		expect(snapshot(db).extensions!.entries[0].quarantine).toBeUndefined();
		report.entries[0].commit = target;
		await worker.check(scope, id);
		expect(snapshot(db).extensions!.entries[0].quarantine).toBe(14);
		host.api = api;
		// Model a manual retest after reverting the successful deployment.
		host.overview = fixture().host.overview;
		selected.request.update = { op: 'test', scope, scan: report.id, names: ['Example'] };
		await worker.execute(selected);
		expect(snapshot(db).extensions!.entries[0].quarantine).toBeUndefined();
	});

	function nextRetry(env: ReturnType<typeof queue>) {
		const pending = state<{ request: Parameters<typeof retryUpdate>[1] }>(env.db, 'system:retry:extensions')!;
		saveState(env.db, 'system:retry:extensions', null);
		return { ...env.selected, request: { ...env.selected.request, update: pending.request } };
	}

	test('lost restore response rechecks the original receipt without dispatch or upload', async () => {
		const env = queue();
		const { worker, host, selected, stages } = env;
		host.readBackup = () => null;
		expect(await worker.execute(selected)).toMatchObject({ skipped: true });
		host.readBackup = () => marker();
		await worker.execute(nextRetry(env));
		expect(stages).toEqual(['dispatch', 'inspect', 'backup', 'inspect', 'deploy']);
	});

	test('cancelled workflow does not retry or quarantine', async () => {
		const { worker, host, db, selected } = queue();
		const api = host.api;
		host.api = (path, ...rest) => path === 'actions/runs/14' ? Promise.resolve({ ...run, conclusion: 'cancelled' }) : api(path, ...rest);
		await expect(worker.execute(selected)).rejects.toThrow();
		expect(state(db, 'system:retry:extensions')).toBeNull();
		expect(snapshot(db).extensions!.entries[0].quarantine).toBeUndefined();
	});

	test('a failed runner can retry the same fingerprint while preserving the frozen queue', async () => {
		const env = queue();
		const { worker, host, selected, stages } = env;
		const api = host.api;
		host.api = (path, ...rest) => path === 'actions/runs/14' ? Promise.resolve({ ...run, conclusion: 'timed_out' }) : api(path, ...rest);
		expect(await worker.execute(selected)).toMatchObject({ skipped: true });
		host.api = api;
		const retry = nextRetry(env);
		expect(retry.request.update.remaining?.map(item => item.name)).toEqual(['Example', 'Second']);
		await worker.execute(retry);
		expect(stages).toEqual(['dispatch', 'dispatch', 'inspect', 'backup', 'deploy']);
	});

	test('a checkout change after testing invalidates the candidate before another inspection', async () => {
		const env = queue();
		const { worker, host, selected, stages } = env;
		const old = await host.overview();
		host.overview = async () => stages.includes('dispatch') ? { ...old, sourceCommit: 'e'.repeat(40) } : old;
		expect(await worker.execute(selected)).toMatchObject({ skipped: true });
		const retry = nextRetry(env);
		expect(retry.request.update.prepared?.commit).toBe(target);
		let scans = 0;
		worker.check = async () => { scans++; throw Error('Host command failed'); };
		await worker.execute(retry);
		expect(scans).toBe(1);
		expect(stages).toEqual(['dispatch']);
	});

	test('lost publication response checks exact success, recovery and ambiguous outcomes', async () => {
		for (const outcome of ['success', 'recovered', 'unknown', 'preparation_failed']) {
			const env = queue();
			const { worker, host, selected, stages } = env;
			const old = await host.overview();
			const api = host.api;
			const deploy = host.deploy;
			host.deploy = async () => { throw Error('lost reply'); };
			expect(await worker.execute(selected)).toMatchObject({ skipped: true });
			const retry = nextRetry(env);
			const remote = outcome === 'preparation_failed' ? sha : target;
			const live = outcome === 'success' ? target : sha;
			const progress = { status: outcome === 'success' ? 'success' : 'failed', stage: outcome === 'success' ? 'complete' : outcome,
				commit: target, updated_at: now() };
			host.overview = async () => stages.includes('deploy') ? { ...old, sourceCommit: target }
				: { ...old, sourceCommit: live, lastSuccess: live, progress };
			host.api = (path, ...rest) => path === 'commits/main' ? Promise.resolve({ sha: remote }) : api(path, ...rest);
			host.deploy = async (...args) => {
				expect(args[3]).toBe(outcome === 'recovered');
				return deploy(...args);
			};
			await worker.execute(retry);
			expect(stages.filter(s => s === 'backup')).toHaveLength(1);
			expect(stages.includes('deploy')).toBe(['recovered', 'preparation_failed'].includes(outcome));
			expect(!!state(env.db, 'system:current')).toBe(outcome !== 'unknown');
		}
	});

	test('changed policy cancels outstanding work and moved upstream commits are skipped', async () => {
		const { worker, db, selected, report, dispatched } = queue();
		await worker.execute(selected);
		db.query("UPDATE deployment_jobs SET status='succeeded' WHERE id=?").run(id);
		enqueueUpdate(db, config({ revision: 1 }), now());
		scheduleUpdate(db);
		expect(state(db, 'system:continuation')).toBeNull();
		const other = queue();
		other.selected.request.update = { op: 'scheduled', scope, window: true, revision: 1,
			remaining: [{ name: report.entries[1].name, commit: 'e'.repeat(40) }] };
		await other.worker.execute(other.selected);
		expect(other.dispatched).toEqual([]);
		expect(dispatched).toHaveLength(1);
	});
});

describe('Scheduled scan retries', () => {
	test('four bounded delays keep the original queue, window and cycle start', () => {
		const db = database();
		enqueueUpdate(db, config({ extensions: 'deploy' }), at);
		saveState(db, 'system:next:extensions', at + 86400);
		const original = { op: 'scheduled' as const, scope, revision: 1, window: true, remaining: [{ name: 'Example', commit: target }] };
		let input: Parameters<typeof retryUpdate>[1] = original;
		let time = at;
		for (const [i, delay] of [0, 60, 300, 900].entries()) {
			expect(retryUpdate(db, input, time, time)).toEqual({ due: time + delay, delay, attempt: i + 1 });
			time += delay;
			expect(scheduleUpdate(db, time - 1)).toBeUndefined();
			expect(scheduleUpdate(db, time)).toBe(scope);
			const next = snapshot(db).jobs[0].request.update;
			expect(next).toEqual({ ...original, retry: i + 1, cycleStarted: at });
			if (next?.op !== 'scheduled') throw Error('missing retry');
			input = next;
			db.exec("UPDATE deployment_jobs SET status='skipped' WHERE status='queued'");
			expect(scheduleUpdate(db, time)).toBeUndefined();
			time += 240;
		}
		expect(retryUpdate(db, input, time, time)).toBeUndefined();
	});
	test('a failed audit retries without publication, but a policy change cancels it', async () => {
		const { worker, stages, db } = fixture();
		enqueueUpdate(db, config({ extensions: 'deploy' }), now());
		const current = enqueueUpdate(db, request(check, id), now());
		current.request.update = { op: 'scheduled', scope, window: true, revision: 1 };
		worker.check = async () => { throw Error('Host command failed. See operation output.'); };
		expect(await worker.execute(current)).toMatchObject({ skipped: true });
		expect(state<any>(db, 'system:retry:extensions').request.retry).toBe(1);
		expect(stages).toEqual([]);
		db.exec("UPDATE deployment_jobs SET status='skipped' WHERE status='queued'");
		enqueueUpdate(db, config({ revision: 1 }), now());
		expect(scheduleUpdate(db)).toBeUndefined();
		expect(state(db, 'system:retry:extensions')).toBeNull();
	});
});
