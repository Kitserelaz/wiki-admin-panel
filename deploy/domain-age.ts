import { isIP } from 'node:net';
import { outcomes, reasons, type FilterEvent, type FilterReport } from '../src/lib/domain-age.ts';

const limit = 2000;
const week = 7 * 86400;
const integer = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

function parse(line: string): FilterEvent | null {
	try {
		const row = JSON.parse(line);
		const at = Math.floor(Number(row.__REALTIME_TIMESTAMP) / 1e6);
		if (!integer(at) || typeof row.MESSAGE !== 'string' || row.MESSAGE.length > 1024) return null;
		const { v, wiki, outcome, reason, domain, age, minimum, lookups, unknown } = JSON.parse(row.MESSAGE);
		if (v !== 1 || typeof wiki !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(wiki) ||
			typeof outcome !== 'string' || !Object.hasOwn(outcomes, outcome) ||
			typeof reason !== 'string' || !Object.hasOwn(reasons, reason) ||
			!integer(minimum) || !integer(lookups) || !integer(unknown) || unknown > lookups ||
			(age !== null && !integer(age))) return null;
		if (domain !== null && (typeof domain !== 'string' || domain.length > 253 || isIP(domain) ||
			!/^(?:[a-z0-9-]{1,63}\.)+[a-z0-9-]{1,63}$/.test(domain))) return null;
		return { at, wiki, outcome: outcome as keyof typeof outcomes, reason: reason as keyof typeof reasons,
			domain, age, minimum, lookups, unknown };
	} catch { return null; }
}

export function parseJournal(output: string, collectedAt: number): FilterReport {
	const lines = output.trim().split('\n').filter(Boolean);
	const events: FilterEvent[] = [];
	let invalid = 0;
	for (const line of lines.slice(-limit)) {
		const event = parse(line);
		if (!event) invalid++;
		else if (event.at > collectedAt - week && event.at <= collectedAt) events.push(event);
	}
	return { collectedAt, events: events.sort((a,b) => b.at - a.at), invalid, truncated: lines.length > limit };
}

let cached: FilterReport | undefined;
let pending: Promise<FilterReport> | undefined;
export async function domainAgeReport(command: (args: string[], timeout: number) => Promise<string>) {
	const now = Math.floor(Date.now() / 1000);
	if (cached && now - cached.collectedAt < 8) return cached;
	// Fixed journal selectors only. The panel cannot submit commands, units or search patterns.
	pending ??= command(['journalctl', '--quiet', '--no-pager', '--output=json', '--output-fields=MESSAGE',
		'--since=@' + (now - week), '--lines=' + (limit + 1), 'SYSLOG_IDENTIFIER=cloudwiki-domain-age',
		'_SYSTEMD_UNIT=cloudwiki-php.service'], 3500)
		.then((output) => cached = parseJournal(output, Math.floor(Date.now() / 1000)))
		.finally(() => { pending = undefined; });
	return pending;
}
