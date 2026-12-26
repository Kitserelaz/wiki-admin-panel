<script lang="ts">
	import { onMount } from 'svelte';
	import { applicableCandidate, auditDispositions, mergeStatuses, type AuditDisposition, type AuditSnapshot, type MergeStatus } from '#lib/extension-audit.ts';
	import { pollVisible, readApi } from '#lib/polling.ts';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	let audit = $derived(data.snapshot);
	let filter = $state<AuditDisposition | 'all'>('all');
	let mergeFilter = $state<MergeStatus | 'all'>('all');
	let behindSort = $state<'ascending' | 'descending'>();
	let submitting = $state(false);
	let requestError = $state('');
	let refreshFailed = $state(false);
	let generation = 0;
	const endpoint = '/api/audit-extensions';
	const labels: Record<AuditDisposition, string> = {
		'update available': 'Update available',
		blocked: 'Blocked',
		unverified: 'Unverified',
		'source missing': 'Source missing',
		'local-only': 'Local only',
		'current on supported channel': 'Current'
	};

	const mergeLabels: Record<MergeStatus, string> = {
		clean: 'Clean updates',
		conflicts: 'Merge conflicts',
		unverified: 'Unverified'
	};
	let report = $derived(audit?.report);
	let mergeCounts = $derived.by(() => {
		const counts: Record<MergeStatus, number> = { clean: 0, conflicts: 0, unverified: 0 };
		for (const entry of report?.entries ?? []) {
			if (entry.disposition === 'update available') counts[entry.candidate?.source?.merge?.status ?? 'unverified']++;
		}
		return counts;
	});
	let running = $derived(submitting || audit?.status === 'running');
	let entries = $derived.by(() => {
		const filtered = auditDispositions
			.filter((status) => filter === 'all' || status === filter)
			.flatMap((status) => report?.entries.filter((entry) => entry.disposition === status) ?? [])
			.filter((entry) => filter !== 'update available' || mergeFilter === 'all' ||
				(entry.candidate?.source?.merge?.status ?? 'unverified') === mergeFilter);
		if (!behindSort) return filtered;
		return filtered.sort((a, b) => {
			const first = applicableCandidate(a)?.source?.behind;
			const second = applicableCandidate(b)?.source?.behind;
			if (first === second) return 0;
			if (first == null) return 1;
			if (second == null) return -1;
			return behindSort === 'ascending' ? first - second : second - first;
		});
	});

	onMount(() => pollVisible(async (signal) => {
		if (submitting) return;
		const requested = generation;
		try {
			const snapshot = await readApi<AuditSnapshot>(endpoint, signal);
			if (requested !== generation) return;
			audit = snapshot;
			refreshFailed = false;
		} catch {
			if (!signal.aborted && requested === generation) refreshFailed = true;
		}
	}));

	async function runAudit() {
		if (running) return;
		generation += 1;
		submitting = true;
		requestError = '';
		try {
			const response = await fetch(endpoint, { method: 'POST', signal: AbortSignal.timeout(8000) });
			if (response.redirected) {
				window.location.assign('/login');
				return;
			}
			if (!response.ok) {
				const failure = await response.json().catch(() => null);
				throw new Error(failure?.message || 'Could not start the extension audit.');
			}
			audit = { status: 'running', report: report ?? null };
			refreshFailed = false;
		} catch (cause) {
			requestError = cause instanceof Error && cause.name === 'Error'
				? cause.message : 'Could not confirm that the extension audit started.';
		} finally {
			submitting = false;
		}
	}

	function sourceLink(value: string): string | undefined {
		try {
			const url = new URL(value);
			if (url.protocol === 'https:') return url.href;
		} catch { /* The result can still display the ref as text. */ }
	}
</script>

<svelte:head><title>Audit Extensions · CloudWiki</title></svelte:head>

<div class="page-heading">
	<div>
		<h1>Audit Extensions</h1>
		<p>Check the MediaWiki checkout for extension updates and compatibility blockers. <a href="/system-updates">Manage system updates →</a></p>
	</div>
	<button class="run" type="button" onclick={runAudit} disabled={running || !audit || refreshFailed}>
		{running ? 'Audit running…' : 'Run audit'}
	</button>
</div>

{#if requestError}
	<p class="notice" role="alert">{requestError}</p>
{/if}
{#if !audit || refreshFailed}
	<p class="notice" role="status">
		{report ? 'Audit status is unavailable. Showing the last loaded report.' : 'Audit status is unavailable.'}
	</p>
{/if}
{#if audit?.status === 'failed' && !running}
	<p class="notice" role="alert">
		The latest audit failed.{report ? ' Showing the last successful report.' : ''} You can retry. Details are in the audit service logs.
	</p>
{/if}

<div role="status" aria-live="polite">
	{#if running}
		<p class="muted">Audit in progress. Results will appear here when it finishes.</p>
	{:else if audit?.status === 'idle'}
		<p class="muted">Run an audit to see the extension report.</p>
	{:else if report && audit?.status === 'complete'}
		<span class="sr-only">Audit complete.</span>
	{/if}
</div>

{#if report}
	<section aria-labelledby="report-heading">
		<div class="report-heading">
			<h2 id="report-heading">Latest successful audit</h2>
			<p class="muted">
				<time datetime={report.checkedAt}>{report.checkedAt.replace('T', ' ').slice(0, 19)} UTC</time>
				· Checkout <code title={report.commit}>{report.commit.slice(0, 12)}</code>
				· MediaWiki {report.target.mediaWiki} ({report.target.releaseBranch}) · PHP target {report.target.php}
			</p>
		</div>

		<div class="totals" role="group" aria-label="Filter by audit status">
			{#each auditDispositions as status (status)}
				<button type="button" aria-pressed={filter === status} onclick={() => {
					filter = filter === status ? 'all' : status;
					mergeFilter = 'all';
				}}>
					<span class="muted">{labels[status]}</span>
					<span class="total-count">{report.totals[status]}</span>
				</button>
			{/each}
		</div>

		{#if filter === 'update available'}
			<div class="merge-filters" role="group" aria-label="Filter available updates by Git merge result">
				<button type="button" aria-pressed={mergeFilter === 'all'} onclick={() => mergeFilter = 'all'}>
					All updates ({report.totals['update available']})
				</button>
				{#each mergeStatuses as status (status)}
					<button type="button" aria-pressed={mergeFilter === status} onclick={() => mergeFilter = status}>
						{mergeLabels[status]} ({mergeCounts[status]})
					</button>
				{/each}
			</div>
		{/if}

		{#if report.diagnostics.length}
			<details class="notice">
				<summary>Audit diagnostics ({report.diagnostics.length})</summary>
				<ul>
					{#each report.diagnostics as diagnostic}
						<li>{diagnostic}</li>
					{/each}
				</ul>
			</details>
		{/if}

		<div class="table-heading">
			<h2>Extension results <span class="muted">({entries.length})</span></h2>
			<label>
				<span>Status</span>
				<select bind:value={filter} onchange={() => mergeFilter = 'all'}>
					<option value="all">All statuses</option>
					{#each auditDispositions as status (status)}
						<option value={status}>{labels[status]}</option>
					{/each}
				</select>
			</label>
		</div>
		{#if entries.length}
			<!-- svelte-ignore a11y_no_noninteractive_tabindex (Allow keyboard users to scroll the results table.) -->
			<div class="table-scroll" role="region" aria-label="Extension results" tabindex="0">
				<table aria-label="Extension audit results">
					<thead>
						<tr>
							<th scope="col">Extension</th>
							<th scope="col">Status</th>
							<th scope="col">Installed version</th>
							<th scope="col">Available version</th>
							<th scope="col" aria-sort={behindSort}>
								<button type="button" class="sort" title="Sort by commits behind the available version" onclick={() => behindSort = behindSort === 'descending' ? 'ascending' : 'descending'}>
									Behind <span aria-hidden="true">{behindSort === 'ascending' ? '↑' : behindSort === 'descending' ? '↓' : '↕'}</span>
								</button>
							</th>
							<th scope="col">Finding</th>
						</tr>
					</thead>
					<tbody>
						{#each entries as entry}
							{@const candidate = applicableCandidate(entry)}
							{@const merge = candidate?.source?.merge}
							<tr>
								<th scope="row">
									{entry.name}
									{#if entry.path}<span class="detail muted">{entry.path}</span>{/if}
								</th>
								<td><span class="status" class:good={entry.disposition === 'current on supported channel'} class:warn={entry.disposition === 'blocked' || entry.disposition === 'unverified' || entry.disposition === 'source missing'} class:available={entry.disposition === 'update available'}>{labels[entry.disposition]}</span></td>
								<td class="version">
									{#if entry.localVersion}{entry.localVersion}
									{:else if entry.installedCommit}<code title={entry.installedCommit}>{entry.installedCommit.slice(0, 12)}</code>
									{:else}<span class="muted">—</span>{/if}
								</td>
								<td class="version">
									{#if candidate}
										{@const link = sourceLink(candidate.url)}
										{@const revision = candidate.revision}
										{@const version = revision.version || revision.commit?.slice(0, 12) || revision.ref}
										{#if link}<a href={link} title={revision.commit}>{version}</a>
										{:else}<span title={revision.commit}>{version}</span>{/if}
										{#if !revision.version && version !== revision.ref}<span class="detail muted">{revision.ref}</span>{/if}
									{:else}<span class="muted">—</span>{/if}
								</td>
								<td class="behind">
									{#if candidate?.source?.behind != null}{candidate.source.behind}
									{:else}<span class="muted" title="Commit distance unavailable">—</span>{/if}
								</td>
								<td>
									{entry.reason}
									{#if entry.disposition === 'update available'}
										{#if merge?.status === 'clean'}
											<span class="detail muted">Git merged the changes cleanly.</span>
										{:else if merge?.status === 'conflicts'}
											<span class="detail muted">
												Merge conflicts{merge.paths.length ? ' · ' : ''}
												{#each merge.paths as path, index}
													{#if index}, {/if}<code>{path}</code>
												{/each}
											</span>
										{:else}
											<span class="detail muted">Merge unverified{merge ? ' · ' + merge.reason : ''}</span>
										{/if}
									{/if}
									{#if entry.notes}<span class="detail muted">{entry.notes}</span>{/if}
									{#if entry.coordinated?.length}<span class="detail muted">Update together with {entry.coordinated.join(', ')}</span>{/if}
									{#if entry.candidate && !candidate}
										{@const link = sourceLink(entry.candidate.url)}
										<span class="detail muted">
											{entry.disposition === 'blocked' ? 'Blocked candidate' : 'Unverified candidate'}
											{#if link}<a href={link}>{entry.candidate.revision.ref}</a>
											{:else}{entry.candidate.revision.ref}{/if}
										</span>
									{/if}
									{#if entry.blockedCandidate}
										{@const link = sourceLink(entry.blockedCandidate.url)}
										<span class="detail muted">
											Blocked candidate
											{#if link}<a href={link}>{entry.blockedCandidate.ref}</a>
											{:else}{entry.blockedCandidate.ref}{/if}
											· {entry.blockedCandidate.reason}
										</span>
									{/if}
								</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{:else}
			<p class="muted">No entries match these filters.</p>
		{/if}
	</section>
{/if}

<style>
	.run { flex: none; color: var(--accent); border-color: #52736b; }
	section { margin-top: 1.5rem; }
	.report-heading p { margin: .35rem 0 0; font-size: .875rem; }
	.totals { display: grid; grid-template-columns: repeat(6, 1fr); margin: 1rem 0 1.5rem; border: 1px solid var(--border); border-radius: 5px; }
	.totals button { padding: .8rem 1rem; border: 0; border-radius: 0; text-align: left; }
	.totals button + button { border-left: 1px solid var(--border); }
	.totals button[aria-pressed='true'] { background: var(--surface); box-shadow: inset 0 -2px var(--accent); }
	.totals button[aria-pressed='true'] .muted { color: var(--accent); }
	.totals button:focus-visible { outline-offset: -3px; }
	.total-count { display: block; margin-top: .2rem; font-size: 1.4rem; font-weight: 550; }
	.merge-filters { display: flex; flex-wrap: wrap; gap: .5rem; margin: -.6rem 0 1.25rem; }
	.merge-filters button[aria-pressed='true'] { color: var(--accent); border-color: #52736b; }
	summary { cursor: pointer; }
	.table-heading, label { display: flex; align-items: center; gap: .6rem; }
	.table-heading { justify-content: space-between; margin: 1.25rem 0 .5rem; }
	label { color: var(--muted); font-size: .875rem; }
	select { font: inherit; color: var(--text); background: var(--surface); border: 1px solid var(--border); border-radius: 4px; padding: .4rem .55rem; }
	.table-scroll { overflow-x: auto; }
	.table-scroll:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
	table { width: 100%; border-collapse: collapse; font-size: .875rem; }
	th, td { padding: .7rem .8rem; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; overflow-wrap: anywhere; }
	th { font-weight: 550; }
	thead { background: var(--surface); }
	tbody th { min-width: 10rem; }
	.version { min-width: 8rem; }
	.behind { font-variant-numeric: tabular-nums; }
	.sort { border: 0; padding: 0; font: inherit; white-space: nowrap; }
	.sort span { color: var(--muted); }
	td:last-child { min-width: 15rem; }
	.detail { display: block; margin-top: .2rem; font-size: .8rem; }
	.available { color: var(--accent); }
	.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
	@media (max-width: 760px) {
		.totals { grid-template-columns: repeat(3, 1fr); }
		.totals button:nth-child(4) { border-left: 0; }
		.totals button:nth-child(n + 4) { border-top: 1px solid var(--border); }
	}
</style>
