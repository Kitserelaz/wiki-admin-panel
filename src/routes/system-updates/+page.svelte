<script lang="ts">
	import { onMount, tick } from 'svelte';
	import type { PageProps } from './$types';
	import { pollVisible, readApi } from '#lib/polling.ts';
	import { time } from '#lib/format.ts';
	import { initialPolicy, eligible, modes, modeNames, scanLifetime, testLifetime, updateTitle } from '#lib/system-updates.ts';
	import type { Candidate, Component, Policy, Scope, UpdateRequest, UpdateSnapshot, SystemJob } from '#lib/system-updates.ts';

	let { data }: PageProps = $props();
	let snapshot = $derived(data.snapshot);
	let settings = $derived(snapshot?.policy ?? initialPolicy);
	let core = $derived(snapshot?.core);
	let extensions = $derived(snapshot?.extensions);
	let entries = $derived(extensions?.entries ?? []);
	let pins = $derived(settings.pins);
	let ready = $derived(entries.filter(row => eligible(row, pins)));
	let held = $derived(entries.filter(row => row.hold || row.quarantine || ['blocked', 'unverified', 'source missing'].includes(row.disposition)));
	let active = $derived(snapshot?.jobs.find(job => job.status === 'running' || job.status === 'queued'));
	let failure = $state('');
	let submitting = $state(false);
	let flash = $state('');
	let updateToken = 0;
	let offline = $derived(!snapshot?.workerActive || !!snapshot?.maintenance || !!failure);
	let busy = $derived(offline || !!active || submitting);
	let canTest = $derived(!busy && snapshot?.githubConfigured);
	let now = $state(Math.floor(Date.now() / 1000));
	let filter = $state<'eligible' | 'review' | 'pinned' | 'all'>('eligible');
	let query = $state('');
	let page = $state(0);
	const limit = 25;
	let filtered = $derived((filter === 'eligible' ? ready : filter === 'review' ? held : filter === 'pinned'
		? entries.filter(row => pins.includes(row.name)) : entries)
		.filter(row => row.name.toLowerCase().includes(query.trim().toLowerCase())));
	const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
	const endpoint = '/api/system-updates';
	const github = 'https://github.com/Kitserelaz/mediawiki-www';
	const short = (sha?: string) => sha?.slice(0, 10) || '—';
	const fresh = (report?: { base: string; checked: number } | null) =>
		!!report && report.base === snapshot?.source && now - report.checked <= scanLifetime;
	const selectable = (row: Component) => eligible({ ...row, quarantine: undefined }, pins) && fresh(extensions);
	const title = (candidate: Candidate) => candidate.kind === 'core' ? 'MediaWiki ' + candidate.version :
		candidate.kind === 'revert' ? 'Code rollback' : candidate.names.join(', ');
	const phase = (job: SystemJob) => String(job.detail?.phase || job.status);

	let dialog: HTMLDialogElement;
	let pending = $state<UpdateRequest | null>(null);
	let detail = $state('');
	let heading = $state('');
	let operation = $state('');
	let error = $state('');
	let editing = $state(false);
	let draft = $state<Policy>({ ...initialPolicy });
	let logId = $state('');
	let logText = $state('');

	async function refresh(signal?: AbortSignal) {
		const token = ++updateToken;
		try {
			const report = await readApi<UpdateSnapshot>(endpoint, signal ?? AbortSignal.timeout(8000));
			if (signal?.aborted || token !== updateToken) return;
			if (extensions?.id !== report.extensions?.id) { page = 0; }
			snapshot = report;
			if (page * limit >= filtered.length) page = 0;
			failure = '';
			now = Math.floor(Date.now() / 1000);
			if (logId && report.jobs.some(item => item.id === logId)) await loadLog(logId);
		} catch { if (token === updateToken && !signal?.aborted) failure = 'The host agent is unavailable. The last report may be stale.'; }
	}
	onMount(() => pollVisible(refresh));

	async function loadLog(id: string) {
		try {
			const result = await readApi<{ text: string }>(`/api/deployments/jobs/${id}/log`, AbortSignal.timeout(8000));
			if (logId === id) logText = result.text || 'Waiting for output…';
		} catch { if (logId === id) logText = 'Could not load the operation log.'; }
	}
	function toggleLog(id: string) {
		logId = logId === id ? '' : id;
		logText = 'Loading…';
		if (logId) void loadLog(id);
	}

	async function confirm(update: UpdateRequest, text: string, description: string, edit = false) {
		operation = crypto.randomUUID();
		pending = update;
		heading = text;
		detail = description;
		editing = edit;
		error = '';
		await tick();
		dialog.showModal();
	}
	function editSettings() {
		draft = { ...settings, pins: [...pins] };
		void confirm({ op: 'policy', policy: draft }, 'Automatic updates', '', true);
	}
	function togglePin(name: string) {
		const pinned = pins.includes(name);
		const changed = pinned ? pins.filter(item => item !== name) : [...pins, name];
		void confirm({ op: 'policy', policy: { ...settings, pins: changed } }, `${pinned ? 'Unpin' : 'Pin'} ${name}?`,
			pinned ? 'Future checks can include this extension in a tested update.' : 'Keep the installed revision. Both scheduled and manual updates will skip this extension.');
	}
	function test(scope: Scope, names: string[] = []) {
		const report = scope === 'core' ? core : extensions;
		if (!report) return;
		void confirm({ op: 'test', scope, scan: report.id, names },
			scope === 'core' ? `Test MediaWiki ${core?.available}?` : `Test ${names.length} extension${names.length === 1 ? '' : 's'}?`,
			'Prepare a separate Git branch and run the disposable farm tests. Production stays on its current revision.' +
			(names.length ? '\n\n' + names.join(', ') : ''));
	}
	function deploy(candidate: Candidate) {
		void confirm({ op: 'install', candidate: candidate.operation }, 'Deploy tested changes?',
			`${title(candidate)}\n\nVerify a fresh MariaDB backup on AWS, advance main to ${short(candidate.commit)}, restart the native farm and check every wiki. A failed health check restores the previous live code. GitHub main may then need reconciliation.`);
	}
	async function submit() {
		if (!pending || submitting) return;
		submitting = true;
		error = '';
		flash = '';
		try {
			const update = editing ? { op: 'policy', policy: draft } : pending;
			const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ id: operation, confirmed: true, update }), signal: AbortSignal.timeout(10000) });
			if (response.redirected) { window.location.assign('/login'); return; }
			const result = await response.json();
			if (!response.ok) throw new Error(result.message || 'Operation could not be submitted');
			dialog.close();
			flash = result.result || '';
			await refresh();
		} catch (cause) { error = cause instanceof Error ? cause.message : 'Could not confirm the request. Retry with the same operation ID.'; }
		finally { submitting = false; }
	}
	function check(scope: Scope) {
		void confirm({ op: 'check', scope }, scope === 'core' ? 'Check MediaWiki releases?' : 'Check all extensions?',
			scope === 'core' ? 'Look for signed stable releases on the installed branch.' :
				'Refresh the compatibility audit for the current checkout. This can take several minutes. No files will be installed.');
	}
</script>

<svelte:head><title>System updates · CloudWiki</title></svelte:head>

<div class="page-heading">
	<div>
		<h1>System updates</h1>
		<p>MediaWiki core and vendored extensions {#if snapshot?.source}· <a href="{github}/commit/{snapshot.source}" target="_blank" rel="noreferrer"><code>{short(snapshot.source)}</code></a>{/if}</p>
	</div>
	<button onclick={editSettings} disabled={!snapshot || submitting || !!failure || snapshot.maintenance}>Automatic updates</button>
</div>

{#if !snapshot || failure || offline}
	<div class="notice" role="alert">{failure || (snapshot?.maintenance ? 'Deployment services are being installed.' : 'The update worker is unavailable.')}</div>
{:else if !snapshot.githubConfigured}
	<div class="notice">Configure the deployment GitHub App to enable testing and releases.</div>
{:else if !snapshot.updateConfigReady}
	<div class="notice">Checks and tests are available. <a href="/deployments">Review deployment configuration</a> before installing updates.</div>
{:else if !snapshot.clean}
	<div class="notice"><a href="/deployments">Review local changes</a> · {snapshot.sourceEdits} source edits · {snapshot.configurationChanges} configuration differences. Updates preserve unrelated changes. An overlapping file stops deployment.</div>
{/if}
{#if active}
	<div class="progress" role="status"><span class="pulse"></span><strong>{updateTitle(active.request.update)}</strong> · {phase(active)}
		{#if active.detail?.workflowUrl}<a href={active.detail.workflowUrl} target="_blank" rel="noreferrer">View workflow ↗</a>{/if}
	</div>
{:else if flash}
	<p class="status good" role="status">{flash}</p>
{/if}

<div class="cards">
	<section class="card">
		<header><h2>MediaWiki core</h2><span class="status">{modeNames[settings.core]}</span></header>
		<div class="metric">
			{#if core}
				<strong>{core.installed}</strong>
				{#if !fresh(core)}<span class="status warn">Recheck required</span>
				{:else if core.quarantine}<a class="status warn" href={github + '/actions/runs/' + core.quarantine}>{core.available} quarantined</a>
				{:else if core.installed !== core.available}<span class="status good">→ {core.available} available</span>
				{:else}<span class="status good">Up to date</span>{/if}
			{:else}<strong>Not checked</strong>{/if}
		</div>
		<p>Stable patches on the installed release line only.</p>
		{#if core?.latestLine && !core.installed.startsWith(core.latestLine + '.')}<p class="status warn">Review the {core.latestLine} release line separately.</p>{/if}
		<p>Last check · {core ? time(core.checked) : 'Never'}</p>
		{#if snapshot?.next.core}<p>Next check · {time(snapshot.next.core)}</p>{/if}
		<footer>
			<button onclick={() => check('core')} disabled={busy}>Check core</button>
			{#if core && core.installed !== core.available}
				<button class="primary" disabled={!canTest || !fresh(core)} onclick={() => test('core')}>{core.quarantine ? 'Retest' : 'Test'} {core.available}</button>
			{/if}
		</footer>
	</section>
	<section class="card">
		<header><h2>Extensions</h2><span class="status">{modeNames[settings.extensions]}</span></header>
		<div class="metric">
			{#if extensions}
				<strong>{ready.length} eligible</strong>
				{#if !fresh(extensions)}<span class="status warn">Recheck required</span>
				{:else}<span class="status">{entries.length} checked · {held.length} for review</span>{/if}
			{:else}<strong>Not checked</strong>{/if}
		</div>
		<p>Checks upstream compatibility and local patches.</p>
		<p>Last check · {extensions ? time(extensions.checked) : 'Never'}</p>
		{#if snapshot?.next.extensions}<p>Next check · {time(snapshot.next.extensions)}</p>{/if}
		<footer>
			<button onclick={() => check('extensions')} disabled={busy}>Check extensions</button>
			{#if ready.length}<small>Automatic updates test eligible revisions together, split failing groups and deploy passing revisions once.</small>{/if}
			<a href="/audit-extensions">Full audit →</a>
		</footer>
	</section>
</div>

{#if extensions}
	<section class="inventory">
		<header><h2>Extension inventory</h2></header>
		{#if extensions.diagnostics.length}<div class="notice">{extensions.diagnostics.join(' ')}</div>{/if}
		<div class="controls">
			<div class="filters">
				{#each ['eligible', 'review', 'pinned', 'all'] as option, index}
					<button aria-pressed={filter === option} onclick={() => { filter = option as typeof filter; page = 0; }}>
						{['Eligible', 'Review', 'Pinned', 'All'][index]} <span>{[ready.length, held.length, pins.length, entries.length][index]}</span>
					</button>
				{/each}
			</div>
			<input type="search" placeholder="Search extensions" aria-label="Search extensions" bind:value={query} oninput={() => page = 0} />
		</div>
		{#if filtered.length}
			<div class="scroll"><table>
				<thead><tr><th>Extension</th><th>Installed</th><th>Upstream</th><th>Compatibility</th><th>Policy</th></tr></thead>
				<tbody>
					{#each filtered.slice(page * limit, (page + 1) * limit) as row}
						<tr>
							<td><strong>{row.name}</strong>
								{#if selectable(row)}<button disabled={!canTest} onclick={() => test('extensions', [row.name])}>{row.quarantine ? 'Retest' : 'Test'}</button>{/if}
								{#if row.patched}<small>Local patches</small>{/if}</td>
							<td data-label="Installed">{row.version || row.channel || '—'}<small><code>{short(row.installed)}</code></small></td>
							<td data-label="Upstream">{#if row.repository}<a href={row.repository} target="_blank" rel="noreferrer">{row.ref || 'Source'} ↗</a>{:else}{row.ref || '—'}{/if}
								<small><code>{short(row.commit)}</code></small></td>
							<td><span class="status" class:good={eligible(row, pins)} class:warn={held.includes(row)}>{row.quarantine ? 'Quarantined' : row.hold ? 'Review required' : row.disposition}</span>
								{#if row.quarantine}<small><a href={github + '/actions/runs/' + row.quarantine}>Failed revision</a> · A successful retest clears this hold.</small>{:else if row.hold || held.includes(row)}<small>{row.hold || row.reason}</small>{/if}</td>
							<td><button aria-label={(pins.includes(row.name) ? 'Unpin ' : 'Pin ') + row.name} disabled={submitting || !!failure || !/^[A-Za-z0-9][\w-]{0,99}$/.test(row.name)} onclick={() => togglePin(row.name)}>{pins.includes(row.name) ? 'Unpin' : 'Pin'}</button></td>
						</tr>
					{/each}
				</tbody>
			</table></div>
			{#if filtered.length > limit}
				<footer class="pagination"><button disabled={page === 0} onclick={() => page--}>Previous</button>
					<span>{page * limit + 1}–{Math.min(filtered.length, (page + 1) * limit)} of {filtered.length}</span>
					<button disabled={(page + 1) * limit >= filtered.length} onclick={() => page++}>Next</button></footer>
			{/if}
		{:else}
			<p class="empty">{!query && filter === 'eligible' ? 'No eligible extension updates in this report.' : 'No matching extensions.'}</p>
		{/if}
	</section>
{/if}

<section class="history">
	<header>
		<h2>Update history</h2>
		{#if snapshot?.current && snapshot.current.commit === snapshot.source && snapshot.current.kind !== 'revert'}
			{@const current = snapshot.current}
			<button disabled={!canTest} onclick={() => confirm({ op: 'revert', candidate: current.operation },
				'Test a code rollback?', 'Build and test a new commit that reverses ' + short(current.commit) + '. This does not restore databases or change live files.')}>Test rollback of {short(current.commit)}</button>
		{/if}
	</header>
	{#if snapshot?.backup}<p>Last verified pre-update backup · {time(snapshot.backup)}</p>{/if}
	{#each snapshot?.jobs ?? [] as item (item.id)}
		{@const request = item.request.update}
		{@const candidate = item.detail?.candidate}
		<div class="job">
			<div>
				<strong>{updateTitle(request)}</strong>
				<span class="status" class:good={item.status === 'succeeded'} class:bad={item.status === 'failed'}>{item.status}</span>
				<small>{time(item.created)} · {item.actor}</small>
				<p class="result">{item.result || phase(item)}</p>
				{#if request.op === 'policy'}<small>Core · {modeNames[request.policy.core]} &nbsp; Extensions · {modeNames[request.policy.extensions]} &nbsp; Pinned · {request.policy.pins.join(', ') || 'None'}</small>{/if}
				{#if candidate}
					<small>{title(candidate)} · <code>{short(candidate.commit)}</code></small>
					{#if candidate.review}<small>Manual review required. Automatic deployment is blocked.</small>
					{:else if candidate.base !== snapshot?.source && candidate.commit !== snapshot?.source}<small>Superseded by a newer checkout</small>
					{:else if candidate.commit === snapshot?.source}<small>Live revision</small>
					{:else if now - candidate.tested > testLifetime}<small>Test expired. Run tests again.</small>
					{:else if candidate.names.some(name => pins.includes(name))}<small>Contains a pinned extension</small>{/if}
				{/if}
			</div>
			<div class="actions">
				{#if candidate}
					<a href="{github}/compare/{candidate.base}...{candidate.commit}" target="_blank" rel="noreferrer">Diff ↗</a>
					{#if item.status === 'succeeded' && !candidate.review && snapshot?.source === candidate.base && now - candidate.tested <= testLifetime && !candidate.names.some(name => pins.includes(name))}
						<button class="primary" disabled={!canTest || !snapshot?.updateConfigReady} onclick={() => deploy(candidate)}>Deploy tested commit</button>
					{/if}
				{/if}
				{#each item.detail?.held ?? [] as hold}
					<a href={github + '/actions/runs/' + hold.runId}>{hold.name} · {hold.reason} ↗</a>
				{/each}
				{#if item.detail?.workflowUrl}<a href={item.detail.workflowUrl} target="_blank" rel="noreferrer">Tests ↗</a>{/if}
				{#if request.op !== 'policy'}<button onclick={() => toggleLog(item.id)} aria-expanded={logId === item.id}>{logId === item.id ? 'Hide log' : 'Log'}</button>{/if}
			</div>
		</div>
		{#if item.id === logId}<pre>{logText}</pre>{/if}
	{:else}
		<p class="empty">No update operations yet. Start with a core or extension check.</p>
	{/each}
</section>

<dialog bind:this={dialog} aria-labelledby="update-heading" oncancel={event => { if (submitting) event.preventDefault(); }}>
	<h2 id="update-heading">{heading}</h2>
	{#if editing}
		<p>Core checks run every six hours. Extension checks run daily. The selected day starts the weekly queue. Each extension gets its own build and deployment. Failed revisions appear under Review until a successful retest or a newer revision.</p>
		<div class="settings">
			<label>MediaWiki core<select bind:value={draft.core}>{#each modes as mode}<option value={mode}>{modeNames[mode]}</option>{/each}</select></label>
			<label>Extensions<select bind:value={draft.extensions}>{#each modes as mode}<option value={mode}>{modeNames[mode]}</option>{/each}</select></label>
			<label>Extension test day<select bind:value={draft.weekday}>{#each days as day, index}<option value={index}>{day}</option>{/each}</select></label>
			<label>Daily check time (UTC)<select bind:value={draft.hour}>{#each Array.from({ length: 24 }, (_, i) => i) as hour}<option value={hour}>{String(hour).padStart(2, '0')}:00</option>{/each}</select></label>
		</div>
		{#if draft.core === 'deploy' || draft.extensions === 'deploy'}
			<div class="notice">This authorizes unattended production changes after isolated tests and a verified AWS backup. Database changes and major upgrades require manual review.</div>
		{:else}
			<p>Testing prepares a review branch. Deployment requires a separate confirmation.</p>
		{/if}
		{#if draft.pins.length}
			<details><summary>Hold installed versions ({draft.pins.length})</summary>
				{#each [...settings.pins] as name}<label class="pick"><input type="checkbox" value={name} bind:group={draft.pins} />{name}</label>{/each}
			</details>
		{/if}
	{:else}
		<p class="confirmation">{detail}</p>
	{/if}
	{#if error}<div class="notice" role="alert">{error}</div>{/if}
	<footer>
		<button disabled={submitting} onclick={() => dialog.close()}>Cancel</button>
		<button class="primary" disabled={submitting} onclick={submit}>{submitting ? 'Submitting…' : editing ? 'Save settings' : pending?.op === 'install' ? 'Back up and deploy' : 'Confirm'}</button>
	</footer>
</dialog>

<style>
	.page-heading, header, footer, .controls, .job, .actions, .filters, .progress, .pick, .metric {
		display: flex; align-items: center; gap: .7rem; flex-wrap: wrap;
	}
	header, .controls, .job { justify-content: space-between; }
	.page-heading, .job { align-items: flex-start; }
	.cards, .settings { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1rem; }
	.cards { margin: 1rem 0 1.8rem; }
	.card { display: flex; flex-direction: column; }
	.metric { align-items: baseline; margin: 1rem 0 .25rem; }
	.metric strong { font-size: 1.45rem; font-weight: 550; letter-spacing: -.03em; }
	.card footer { margin-top: auto; padding-top: 1.2rem; }
	footer a { margin-left: auto; }
	p, a, .job, td, th, label, summary, .progress, footer { font-size: .875rem; }
	p, small, th, .pagination { color: var(--muted); }
	p { margin: .15rem 0; }
	small { display: block; margin-top: .2rem; font-size: .8rem; overflow-wrap: anywhere; }
	strong, th { font-weight: 550; }
	a, .progress { color: var(--accent); }
	.progress { margin: 1rem 0; }
	.pulse { width: .5rem; height: .5rem; border-radius: 50%; background: var(--accent); }
	.primary, .primary:hover:not(:disabled) { color: #112823; background: var(--accent); font-weight: 550; }
	.primary:hover:not(:disabled) { filter: brightness(1.1); }
	.controls { margin: .75rem 0; }
	.filters { gap: .3rem; }
	.filters button { border-color: transparent; color: var(--muted); }
	.filters button[aria-pressed="true"] { color: var(--text); background: var(--surface); border-color: var(--border); }
	.filters button span { margin-left: .2rem; font-variant-numeric: tabular-nums; }
	input[type="search"], select { background: var(--background); font: inherit; font-size: .875rem; color: var(--text); border: 1px solid var(--border); border-radius: 4px; padding: .45rem .65rem; }
	input { accent-color: var(--accent); }
	.pick { flex-wrap: nowrap; gap: .5rem; }
	.scroll { max-width: 100%; overflow-x: auto; }
	table { border-collapse: collapse; width: 100%; }
	th, td { text-align: left; border-bottom: 1px solid var(--border); padding: .7rem .6rem; }
	th { background: var(--surface); }
	td:nth-child(4) { width: 38%; min-width: 12rem; }
	td:last-child { text-align: right; }
	td code, td a { white-space: nowrap; }
	.pagination { margin-top: 1rem; justify-content: flex-end; }
	.empty { padding: 1rem; background: var(--surface); text-align: center; }
	.history { margin-top: 2rem; }
	.history header { padding-bottom: .8rem; border-bottom: 1px solid var(--border); }
	.job { border-bottom: 1px solid var(--border); padding: 1rem 0; }
	.job > div:first-child { min-width: min(390px, 100%); flex: 1; overflow-wrap: anywhere; }
	.job .status { margin-left: .4rem; }
	.result { margin-top: .45rem; color: var(--text); }
	pre { font: .8rem/1.6 ui-monospace, monospace; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--muted); background: var(--surface); padding: 1rem; max-height: 22rem; overflow: auto; }
	dialog { background: var(--surface); color: var(--text); border: 1px solid var(--border); border-radius: 6px; width: min(34rem, calc(100% - 2rem)); padding: 1.4rem; }
	dialog::backdrop { background: #0009; }
	dialog h2 { font-size: 1.1rem; }
	dialog p, dialog details { margin: 1rem 0; }
	.confirmation { white-space: pre-line; overflow-wrap: anywhere; }
	dialog footer { justify-content: flex-end; margin-top: 1.25rem; }
	.settings { margin-bottom: 1rem; }
	select { display: block; width: 100%; margin-top: .35rem; }
	@media (max-width: 720px) {
		.cards, .settings { grid-template-columns: 1fr; }
		table, tbody { display: block; }
		thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
		tr { display: grid; grid-template-columns: 1fr 1fr; gap: .6rem; padding: .85rem 0; border-bottom: 1px solid var(--border); }
		td { border: 0; padding: 0; min-width: 0; }
		td:first-child { grid-column: 1 / -1; padding-right: 5rem; align-self: center; }
		td:first-child, td:last-child { grid-row: 1; }
		td:last-child { grid-column: 2; justify-self: end; }
		td:nth-child(4) { grid-column: 1 / -1; width: auto; }
		td[data-label]::before { content: attr(data-label); display: block; font-size: .78rem; color: var(--muted); }
		.pick { overflow-wrap: anywhere; }
		.job strong { display: inline-block; }
		.controls input { width: 100%; }
		.filters { gap: .15rem; }
		.filters button { padding: .35rem; font-size: .81rem; }
	}
</style>
