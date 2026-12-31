import { randomUUID } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { DeploymentError, job, saveState, state } from './deployment-store.ts';
import type { DeploymentSummary } from '../src/lib/deployments.ts';
import { eligible, initialPolicy, modes, scanLifetime, scopes, testLifetime } from '../src/lib/system-updates.ts';
import type { Candidate, CoreScan, ExtensionScan, Policy, Scope, SystemJob, UpdateRequest, UpdateSnapshot, WorkerRequest } from '../src/lib/system-updates.ts';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const validId = (value: unknown): value is string => typeof value === 'string' && uuid.test(value);
const componentName = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const now = () => Math.floor(Date.now() / 1000);
export const policy = (db: Database) => state<Policy>(db, 'system:policy') ?? initialPolicy;
const next = (db: Database, scope: Scope) => state<number>(db, `system:next:${scope}`);
// Keep operator pins independent from failed upstream versions. An explicit
// successful retest clears only the revision that was actually retested.
export function quarantine(db: Database, scope: Scope, name: string, revision: string, runId: number | null) {
	saveState(db, `system:quarantine:${scope}:${name}:${revision}`, runId);
}
export function scan<T extends CoreScan | ExtensionScan>(db: Database, scope: Scope) {
	const report = state<T>(db, `system:scan:${scope}`);
	if (!report) return null;
	const lookup = (name: string, revision: string) => state<number>(db, `system:quarantine:${scope}:${name}:${revision}`);
	if ('entries' in report) {
		for (const row of report.entries) {
			if (!row.commit || row.disposition !== 'update available') continue;
			const run = lookup(row.name, row.commit);
			if (run) row.quarantine = run;
		}
	} else if (report.installed !== report.available) {
		const run = lookup('MediaWiki', report.available);
		if (run) report.quarantine = run;
	}
	return report;
}

type Scheduled = Extract<WorkerRequest, { op: 'scheduled' }>;
const retrySeconds = [0, 60, 300, 900];
type ScanRetry = { due: number; request: Scheduled };

// This is called only before preparing any candidate. Keep the original policy,
// window and optional frozen queue, but never reuse a report from a failed scan.
export function retryScan(db: Database, request: Scheduled, started: number, time = now()) {
	const attempt = request.retry ?? 0;
	const settings = policy(db);
	if (attempt >= retrySeconds.length || settings.revision !== request.revision || settings[request.scope] === 'off') return;
	const pending: ScanRetry = {
		due: time + retrySeconds[attempt],
		request: { ...request, cycleStarted: request.cycleStarted ?? started, retry: attempt + 1 }
	};
	saveState(db, 'system:retry:' + request.scope, pending);
	return { due: pending.due, attempt: attempt + 1, delay: retrySeconds[attempt] };
}

export function continueUpdates(db: Database, request: Scheduled, remaining: Scheduled['remaining']) {
	if (request.scope !== 'extensions' || !remaining?.length || request.revision !== policy(db).revision) return;
	saveState(db, 'system:continuation', { ...request, remaining });
}
export const currentUpdate = (db: Database) => state<Candidate>(db, 'system:current');
function valid(value: unknown, message: string, status = 400): asserts value {
	if (!value) throw new DeploymentError(status, message);
}
function names(value: unknown) {
	valid(Array.isArray(value) && value.length <= 350 && value.every(n => typeof n === 'string' && componentName.test(n))
		&& new Set(value).size === value.length, 'Invalid extension selection');
	return [...value].sort() as string[];
}

export function parseUpdate(input: UpdateRequest): UpdateRequest {
	valid(input && typeof input === 'object', 'Missing update operation');
	if (input.op === 'policy') {
		const item = input.policy;
		valid(item && modes.includes(item.core) && modes.includes(item.extensions)
			&& Number.isSafeInteger(item.revision) && item.revision >= 0
			&& Number.isInteger(item.weekday) && item.weekday >= 0 && item.weekday <= 6
			&& Number.isInteger(item.hour) && item.hour >= 0 && item.hour <= 23, 'Invalid update settings');
		return { op: input.op, policy: { core: item.core, extensions: item.extensions, weekday: item.weekday,
			hour: item.hour, revision: item.revision, pins: names(item.pins) } };
	}
	if (input.op === 'check' || input.op === 'test') {
		valid(scopes.includes(input.scope), 'Invalid update target');
		if (input.op === 'check') return { op: input.op, scope: input.scope };
		valid(validId(input.scan), 'Invalid report ID');
		const selected = names(input.names);
		valid(input.scope === 'extensions' ? selected.length === 1 : !selected.length, 'Select one eligible extension');
		return { op: input.op, scope: input.scope, scan: input.scan, names: selected };
	}
	valid((input.op === 'install' || input.op === 'revert') && validId(input.candidate), 'Unsupported update action');
	return { op: input.op, candidate: input.candidate };
}

export function getSelection(db: Database, request: Extract<WorkerRequest, { op: 'test' }>, time: number) {
	const report = scan(db, request.scope);
	valid(report && report.id === request.scan && time >= report.checked && time - report.checked <= scanLifetime,
		'This report is missing, expired or superseded. Check again.', 409);
	if ('available' in report) {
		valid(request.scope === 'core' && report.available !== report.installed, 'No patch is available', 409);
		return { kind: 'core' as const, base: report.base, version: report.available };
	}
	const pins = policy(db).pins;
	const extensions = request.names.map(name => {
		const row = report.entries.find(item => item.name === name);
		valid(row && eligible({ ...row, quarantine: undefined }, pins) && row.commit && row.ref, name + ' is pinned or ineligible. Check again.', 409);
		return { name, ref: row.ref, commit: row.commit };
	});
	valid(request.scope === 'extensions' && extensions.length > 0 && extensions.length <= 350
		&& new Set(request.names).size === extensions.length, 'No eligible updates', 409);
	return { kind: 'extensions' as const, base: report.base, extensions };
}

export function tested(db: Database, id: string, time: number) {
	const item = job(db, id) as SystemJob | null;
	const candidate = item?.detail?.candidate;
	valid(item?.action === 'system_update' && item.status === 'succeeded' && candidate?.operation === id
		&& !candidate.review && time >= candidate.tested && time - candidate.tested <= testLifetime,
		'This test has expired, failed or requires manual review', 409);
	valid(candidate.kind !== 'extensions' || (candidate.names.length > 0 && candidate.names.length <= 350
		&& new Set(candidate.names).size === candidate.names.length
		&& (candidate.names.length === 1 || item.request.update?.op === 'scheduled')), 'Invalid tested selection', 409);
	valid(!candidate.names.some(name => policy(db).pins.includes(name)), 'A selected extension is pinned', 409);
	return candidate;
}

function insert(db: Database, id: string, actor: string, update: WorkerRequest, time: number) {
	const request = { application: 'mediawiki', action: 'system_update', update };
	db.query("INSERT INTO deployment_jobs (id,actor,application,action,request,status,created) VALUES (?,?,'mediawiki','system_update',?,'queued',?)")
		.run(id, actor, JSON.stringify(request), time);
}

// Local root-only smoke test. Never accept this actor through the panel API.
export function enqueueChecks(db: Database, time = now(), testScope?: Scope) {
	return db.transaction(() => {
		valid(!state(db, 'deployment:maintenance') && time - (state<number>(db, 'deployment:heartbeat') || 0) < 45,
			'Deployment worker is not ready', 503);
		valid(!db.query("SELECT 1 FROM deployment_jobs WHERE status IN ('queued','running')").get(),
			'Another operation is in progress', 409);
		if (testScope) {
			valid(scopes.includes(testScope), 'Unsupported test');
			const report = scan(db, testScope);
			valid(report, 'Check the selected target first', 409);
			const pins = policy(db).pins;
			const names = 'entries' in report
				? report.entries.filter(row => eligible(row, pins)).map(row => row.name).sort().slice(0, 1)
				: [];
			const update = parseUpdate({ op: 'test', scope: testScope, scan: report.id, names });
			valid(update.op === 'test', 'A test request is required');
			getSelection(db, update, time);
			const id = randomUUID();
			insert(db, id, 'system:verification', update, time);
			return [{ id, scope: testScope }];
		}
		return scopes.map(scope => {
			const id = randomUUID();
			insert(db, id, 'system:verification', { op: 'check', scope }, time);
			return { id, scope };
		});
	}).immediate();
}

// Reattach to an existing manual test. The worker verifies the stored plan
// digest again. No scheduled job, deployment or unknown dispatch is resumed.
export function resumeTest(db: Database, id: string, time = now()) {
	return db.transaction(() => {
		valid(validId(id), 'Invalid operation ID');
		valid(!state(db, 'deployment:maintenance') && time - (state<number>(db, 'deployment:heartbeat') || 0) < 45,
			'Deployment worker is not ready', 503);
		valid(!db.query("SELECT 1 FROM deployment_jobs WHERE status IN ('queued','running')").get(),
			'Another operation is in progress', 409);
		const previous = job(db, id);
		const update = previous?.request.update;
		valid(previous?.application === 'mediawiki' && previous.action === 'system_update' && previous.status === 'failed'
			&& update?.op === 'test' && Number.isSafeInteger(previous.detail?.workflowRunId)
			&& !previous.detail?.activationAttempted && !previous.detail?.candidate, 'No resumable test found', 409);
		getSelection(db, update, time);
		db.query("UPDATE deployment_jobs SET status='queued',finished=NULL,result=NULL WHERE id=?").run(id);
		return { id, runId: previous.detail?.workflowRunId };
	}).immediate();
}

export function nextDaily(hour: number, time: number) {
	const today = Math.floor(time / 86400) * 86400 + hour * 3600;
	return today > time ? today : today + 86400;
}

export function enqueueUpdate(db: Database, input: { id: string; actor: string; confirmed: boolean; update: UpdateRequest }, time = now()) {
	const { id, actor } = input;
	valid(input.confirmed === true && validId(id), 'A confirmed operation ID is required');
	valid(typeof actor === 'string' && /^(?:[0-9]{17,20}|local:admin)$/.test(actor), 'Invalid operator');
	const update = parseUpdate(input.update);
	return db.transaction(() => {
		const old = job(db, id);
		if (old) {
			valid(old.actor === actor && JSON.stringify(old.request.update) === JSON.stringify(update), 'Operation ID already in use', 409);
			return old;
		}
		valid(!state(db, 'deployment:maintenance'), 'Deployment services are being installed', 503);
		if (update.op === 'policy') {
			const before = policy(db);
			valid(before.revision === update.policy.revision, 'Settings changed. Reload before saving.', 409);
			const known = new Set([...before.pins, ...(scan<ExtensionScan>(db, 'extensions')?.entries.map(row => row.name) ?? [])]);
			valid(update.policy.pins.every(name => known.has(name)), 'Unknown extension pin');
			const saved = { ...update.policy, revision: before.revision + 1 };
			saveState(db, 'system:policy', saved);
			for (const scope of scopes) {
				if (saved[scope] === 'off') saveState(db, 'system:next:' + scope, null);
				else if (before[scope] === 'off' || !next(db, scope) || (scope === 'extensions' && saved.hour !== before.hour))
					saveState(db, 'system:next:' + scope, scope === 'core' ? time : nextDaily(saved.hour, time));
			}
			insert(db, id, actor, update, time);
			db.query("UPDATE deployment_jobs SET status='succeeded', started=?, finished=?, result='Update settings saved' WHERE id=?")
				.run(time, time, id);
		} else {
			valid(time - (state<number>(db, 'deployment:heartbeat') || 0) < 45, 'Deployment worker is unavailable', 503);
			valid(!db.query("SELECT 1 FROM deployment_jobs WHERE status IN ('queued','running')").get(), 'Another operation is in progress', 409);
			if (update.op === 'test') getSelection(db, update, time);
			if (update.op === 'install') tested(db, update.candidate, time);
			if (update.op === 'revert') {
				const active = currentUpdate(db);
				valid(active?.operation === update.candidate && active.kind !== 'revert', 'Only the last deployed update can be reversed', 409);
			}
			insert(db, id, actor, update, time);
		}
		return job(db, id)!;
	}).immediate();
}

// The deployment worker owns the clock. The policy revision is rechecked before
// any scheduled build and again before promotion, including after the backup.
export function scheduleUpdate(db: Database, time = now()) {
	return db.transaction(() => {
		const settings = policy(db);
		if (state(db, 'deployment:maintenance') || db.query("SELECT 1 FROM deployment_jobs WHERE status IN ('queued','running')").get()) return;
		for (const scope of scopes) {
			const key = 'system:retry:' + scope;
			const retry = state<ScanRetry>(db, key);
			if (!retry) continue;
			if (retry.request.revision !== settings.revision || settings[scope] === 'off' || time - retry.due >= 3600) {
				saveState(db, key, null);
				continue;
			}
			if (retry.due > time) continue;
			insert(db, randomUUID(), 'system:updates', retry.request, time);
			saveState(db, key, null);
			return scope;
		}
		const pending = state<Scheduled>(db, 'system:continuation');
		if (pending && pending.revision !== settings.revision) saveState(db, 'system:continuation', null);
		for (const scope of scopes) {
			const due = next(db, scope);
			if (settings[scope] === 'off' || !due || due > time) continue;
			const window = scope === 'core' || (time - due < 3600 && new Date(due * 1000).getUTCDay() === settings.weekday);
			insert(db, randomUUID(), 'system:updates', { op: 'scheduled', scope, revision: settings.revision, window }, time);
			saveState(db, 'system:next:' + scope, scope === 'core' ? time + 21600 : nextDaily(settings.hour, time));
			return scope;
		}
		if (pending?.revision === settings.revision && pending.remaining?.length) {
			insert(db, randomUUID(), 'system:updates', pending, time);
			saveState(db, 'system:continuation', null);
			return 'extensions';
		}
	}).immediate();
}

export function snapshot(db: Database, time = now()): UpdateSnapshot {
	const summary = state<DeploymentSummary>(db, 'deployment:summary');
	const rows = db.query("SELECT id FROM deployment_jobs WHERE action='system_update' ORDER BY created DESC,rowid DESC LIMIT 24").all() as { id: string }[];
	return {
		policy: policy(db), core: scan<CoreScan>(db, 'core'), extensions: scan<ExtensionScan>(db, 'extensions'),
		jobs: rows.map(r => job(db, r.id) as SystemJob), next: { core: next(db, 'core'), extensions: next(db, 'extensions') },
		updateConfigReady: summary?.mediawiki.updateConfigReady === true && !summary.mediawiki.error,
		sourceEdits: summary?.mediawiki.sourceEdits ?? 0,
		configurationChanges: summary?.mediawiki.configuration?.files.length ?? 0,
		source: summary?.mediawiki.sourceCommit, clean: summary?.mediawiki.configuration?.status === 'clean' && !summary.mediawiki.sourceEdits && !summary.mediawiki.error,
		workerActive: time - (state<number>(db, 'deployment:heartbeat') || 0) < 45, maintenance: !!state(db, 'deployment:maintenance'),
		githubConfigured: !!summary?.githubConfigured, current: currentUpdate(db), backup: state<number>(db, 'system:backup') ?? undefined
	};
}
