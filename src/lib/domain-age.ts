export const reasons = {
	young: 'Below minimum age', established: 'Meets minimum age', unavailable: 'Date unavailable',
	unregistered: 'Unregistered', shortener: 'URL shortener', ip: 'IP address', retry: 'Retry required'
};
export const outcomes = { allowed: 'Allowed', blocked: 'Blocked', observed: 'Would block' };

export type FilterEvent = {
	at: number; wiki: string; outcome: keyof typeof outcomes; reason: keyof typeof reasons;
	domain: string | null; age: number | null; minimum: number; lookups: number; unknown: number;
};
export type FilterReport = { collectedAt: number; events: FilterEvent[]; truncated: boolean; invalid: number };

export function summarize(events: FilterEvent[], now: number, hours: number) {
	const start = now - hours * 3600;
	const step = hours === 1 ? 300 : hours === 24 ? 3600 : 86400;
	const buckets = Array.from({ length: hours * 3600 / step }, (_, i) => ({
		start: start + i * step, end: start + (i + 1) * step, allowed: 0, blocked: 0, observed: 0
	}));
	const domains = new Map<string, number>();
	let blocked = 0, observed = 0, lookups = 0, unknown = 0;
	const recent = events.filter((e) => e.at > start && e.at <= now);
	for (const e of recent) {
		buckets[Math.ceil((e.at - start) / step) - 1][e.outcome]++;
		lookups += e.lookups;
		unknown += e.unknown;
		if (e.outcome === 'observed') observed++;
		if (e.outcome !== 'blocked') continue;
		blocked++;
		if (e.domain) domains.set(e.domain, (domains.get(e.domain) ?? 0) + 1);
	}
	return {
		recent, buckets, blocked, observed, lookups, unknown,
		top: [...domains].sort((a,b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0,5)
	};
}
