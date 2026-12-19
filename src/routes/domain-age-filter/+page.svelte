<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { outcomes, reasons, summarize, type FilterReport } from '#lib/domain-age.ts';
	import { time } from '#lib/format.ts';
	import { pollVisible, readApi } from '#lib/polling.ts';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	let report = $state<FilterReport | null>(untrack(() => data.report));
	let stale = $state(false);
	let hours = $state(24);
	let search = $state('');
	let outcome = $state('');
	let reason = $state('');
	let wiki = $state('');
	let limit = $state(25);
	const periods = [[1, '1 hour'], [24, '24 hours'], [168, '7 days']] as const;
	let stats = $derived(summarize(report?.events ?? [], report?.collectedAt ?? 0, hours));
	let wikis = $derived([...new Set(stats.recent.map(e => e.wiki))].sort());
	let peak = $derived(Math.max(1, ...stats.buckets.map(b => b.allowed + b.blocked + b.observed)));
	let filtered = $derived(stats.recent.filter(e =>
		(!wiki || e.wiki === wiki) && (!outcome || e.outcome === outcome) && (!reason || e.reason === reason)
		&& (e.domain ?? '').includes(search.trim().toLowerCase())
	));
	const stamp = (t: number) => time(t).slice(5, 16);
	function clear() { search = outcome = reason = wiki = ''; limit = 25; }
	onMount(() => pollVisible(async (signal) => {
		try {
			report = await readApi<FilterReport>('/api/domain-age-filter', signal);
			stale = false;
		} catch { if (!signal.aborted) stale = true; }
	}));
</script>

<svelte:head><title>DomainAgeFilter · CloudWiki</title></svelte:head>
<div class="page-heading">
	<div>
		<h1>DomainAgeFilter</h1>
		<p>New external links checked for editors without a verified email. Each attempt counts once.</p>
	</div>
	<div class="periods" role="group" aria-label="Time range">
		{#each periods as [value, label]}
			<button aria-pressed={hours === value} onclick={() => { hours = value; clear(); }}>{label}</button>
		{/each}
	</div>
</div>

{#if !report}
	<p class="notice">The host agent could not load filter activity. Retrying automatically.</p>
{:else}
	{#if stale}<p class="notice">The latest refresh failed. Showing the last successful collection.</p>{/if}
	{#if report.truncated || report.invalid}
		<p class="notice">Totals may be incomplete.
			{#if report.truncated}Only the latest 2,000 journal records are available.{/if}
			{#if report.invalid}Skipped {report.invalid} invalid records.{/if}
		</p>
	{/if}
	<div class="summary">
		<div class="card"><span>Edits checked</span><strong>{stats.recent.length.toLocaleString()}</strong>Includes retries</div>
		<div class="card"><span>Blocked</span><strong class="red">{stats.blocked}</strong>{stats.recent.length ? (100 * stats.blocked / stats.recent.length).toFixed(1) + '% of attempts' : 'No attempts'}</div>
		<div class="card"><span>Allowed</span><strong class="green">{stats.recent.length - stats.blocked - stats.observed}</strong>{stats.observed ? stats.observed + ' additional would-block edits' : 'Passed this filter'}</div>
		<div class="card"><span>Dates unavailable</span><strong class="amber">{stats.unknown}</strong>Of {stats.lookups.toLocaleString()} domain checks</div>
	</div>
	<div class="details">
		<section class="card">
			<div class="row"><h2>Edit decisions</h2><div class="legend"><span class="green">Allowed</span><span class="red">Blocked</span>{#if stats.observed}<span class="amber">Would block</span>{/if}</div></div>
			{#if stats.recent.length}
				<div class="chart" role="img" aria-label="Edit decisions over time, peak {peak} per interval">
					{#each stats.buckets as b}
						<div class="bar" title={stamp(b.start) + ' – ' + stamp(b.end) + ' UTC · ' + b.allowed + ' allowed, ' + b.blocked + ' blocked, ' + b.observed + ' would block'}>
							<div class="red" style:height={100 * b.blocked / peak + '%'}></div>
							<div class="amber" style:height={100 * b.observed / peak + '%'}></div>
							<div class="green" style:height={100 * b.allowed / peak + '%'}></div>
						</div>
					{/each}
				</div>
				<div class="row axis"><span>{stamp(stats.buckets[0].start)}</span><span>{hours === 1 ? '5 min' : hours === 24 ? 'Hourly' : 'Daily'} · UTC</span><span>{stamp(report.collectedAt)}</span></div>
			{:else}<p class="empty">No recorded decisions in this time range.</p>{/if}
		</section>
		<section class="card"><h2>Most blocked domains</h2>
			{#each stats.top as [name, count]}
				<button class="rank" onclick={() => { clear(); search = name; outcome = 'blocked'; }}>
					<span>{name}</span><b>{count}</b>
				</button>
			{:else}<p class="empty">No domain blocks recorded.</p>{/each}
		</section>
	</div>
	<section class="card log">
		<div class="row"><h2>Decision log · {filtered.length.toLocaleString()}</h2><small>Updated {time(report.collectedAt)}</small></div>
		<div class="filters">
			<input type="search" aria-label="Search domains" placeholder="Search domains" bind:value={search} oninput={() => limit = 25} />
			<select aria-label="Wiki" bind:value={wiki} onchange={() => limit = 25}>
				<option value="">All wikis</option>{#each wikis as name}<option>{name}</option>{/each}
			</select>
			<select aria-label="Decision" bind:value={outcome} onchange={() => limit = 25}>
				<option value="">All decisions</option>{#each Object.entries(outcomes) as [key, label]}<option value={key}>{label}</option>{/each}
			</select>
			<select aria-label="Reason" bind:value={reason} onchange={() => limit = 25}>
				<option value="">All reasons</option>{#each Object.entries(reasons) as [key, label]}<option value={key}>{label}</option>{/each}
			</select>
			<button class="quiet" onclick={clear}>Clear filters</button>
		</div>
		<div class="scroll">
			<table>
				<thead><tr><th>Time (UTC)</th><th>Wiki</th><th>Domain</th><th>Decision</th><th>Reason</th><th>Age</th><th>Minimum</th></tr></thead>
				<tbody>
					{#each filtered.slice(0,limit) as event}
						<tr>
							<td>{time(event.at).slice(5,19)}</td><td>{event.wiki}</td><td>{event.domain ?? '—'}</td>
							<td class:green={event.outcome==='allowed'} class:red={event.outcome==='blocked'} class:amber={event.outcome==='observed'}>{outcomes[event.outcome]}</td>
							<td>{reasons[event.reason]}</td><td>{event.age === null ? '—' : event.age + 'd'}</td><td>{event.minimum}d</td>
						</tr>
					{:else}<tr><td colspan="7" class="empty">{stats.recent.length ? 'No decisions match these filters.' : 'Waiting for checked edits.'}</td></tr>{/each}
				</tbody>
			</table>
		</div>
		{#if filtered.length > limit}<button onclick={() => limit += 25}>Show more</button>{/if}
		<p class="muted">For multiple links, the log shows the triggering domain, the first unavailable date, or the youngest allowed domain. IP addresses are hidden. Totals reflect retained journal records.</p>
	</section>
{/if}

<style>
	.page-heading, .row, .legend, .periods, .filters { display:flex; align-items:center; flex-wrap:wrap; gap:.7rem; }
	.row { justify-content:space-between; }
	.periods { gap:.2rem; }
	.periods button[aria-pressed=true] { color:var(--accent); background:#20322f; border-color:#547e74; }
	.summary, .details { display:grid; gap:1rem; margin-bottom:1rem; grid-template-columns:repeat(4,minmax(0,1fr)); }
	.summary .card, small, .legend, .axis, .muted { color:var(--muted); font-size:.8rem; }
	.summary span { display:block; color:var(--text); font-size:.9rem; }
	strong { display:block; font-size:1.85rem; font-weight:550; font-variant-numeric:tabular-nums; color:var(--text); margin:.2rem 0; }
	.green { color:var(--accent); } .red { color:#efa7a2; } .amber { color:var(--warning); }
	.details { grid-template-columns: minmax(0,2fr) minmax(0,1fr); }
	.chart { display:flex; height:125px; gap:1%; margin:1rem 0 .4rem; border-bottom:1px solid var(--border); background:repeating-linear-gradient(to top,transparent 0,transparent 30px,#303438 30px,#303438 31px); }
	.bar { display:flex; flex:1; flex-direction:column; justify-content:flex-end; }
	.bar div { background:currentColor; }
	.bar:hover { background:#ffffff0c; }
	.rank { display:flex; justify-content:space-between; width:100%; gap:.5rem; padding:.45rem 0; border:0; border-bottom:1px solid var(--border); border-radius:0; text-align:left; }
	.rank span { overflow-wrap:anywhere; } .rank b { color:#efa7a2; }
	.rank:first-of-type { margin-top:.5rem; }
	.filters { margin:1rem 0; }
	select,input { background:var(--background); color:var(--text); border:1px solid var(--border); border-radius:4px; font:inherit; font-size:.875rem; padding:.55rem; min-width:0; }
	input { flex:1 1 14rem; }
	.scroll { overflow:auto; }
	table { border-collapse:collapse; width:100%; font-size:.86rem; font-variant-numeric:tabular-nums; }
	td,th { text-align:left; padding:.7rem .85rem .7rem 0; border-bottom:1px solid var(--border); white-space:nowrap; }
	th { color:var(--muted); font-weight:500; }
	td:nth-child(3) { white-space:normal; overflow-wrap:anywhere; min-width:10rem; }
	.empty { text-align:center; padding:2.9rem .3rem; color:var(--muted); font-size:.9rem; }
	.log button { margin-top:.5rem; } .filters button { margin:0; }
	.muted { margin:1rem 0 0; }
	@media (max-width:850px) { .summary { grid-template-columns:repeat(2,minmax(0,1fr)); } .details { grid-template-columns:1fr; } .filters > * { flex:1 1 100%; } }
	@media (max-width:480px) { .card { padding:.8rem; } .summary,.details { gap:.65rem; } .axis { font-size:.65rem; } }
</style>
