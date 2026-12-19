import { describe, expect, test } from 'bun:test';
import { domainAgeReport, parseJournal } from '../deploy/domain-age.ts';
import { summarize } from '../src/lib/domain-age.ts';

const now = 1_800_000_000;
const record = (seconds = 0, extras = {}) => JSON.stringify({
	__REALTIME_TIMESTAMP: String((now - seconds) * 1e6),
	MESSAGE: JSON.stringify({ v: 1, wiki: 'testwiki', outcome: 'blocked', reason: 'young', domain: 'example.org',
		age: 12, minimum: 365, lookups: 1, unknown: 0, ...extras })
});

describe('DomainAgeFilter activity', () => {
	test('only exposes validated event fields', () => {
		const rows = [record(0, { editor: 'sensitive' }), 'broken', record(0, { domain: '192.0.2.1' }),
			record(0, { domain: 'example.org/path' }), record(0, { wiki: '<x>' }), record(0, { reason: 'constructor' }),
			record(0, { unknown: 2 }), record(0, { reason: 'ip', domain: null, age: null })];
		const snapshot = parseJournal(rows.join('\n'), now);
		expect(snapshot.events.length).toBe(2);
		expect(snapshot.invalid).toBe(6);
		expect(JSON.stringify(snapshot)).not.toContain('sensitive');
	});
	test('time boundaries, observations and multiple lookup counts', () => {
		const rows = [record(86400), record(3599), record(1, { outcome: 'allowed', reason: 'unavailable', age: null, unknown: 1, lookups: 3 }),
			record(3600, { outcome: 'observed' }), record(0), record(604800)];
		const { events } = parseJournal(rows.join('\n'), now);
		expect(events.length).toBe(5);
		const summary = summarize(events, now, 24);
		expect(summary.recent.length).toBe(4);
		expect(summary.blocked).toBe(2);
		expect(summary.observed).toBe(1);
		expect(summary.unknown).toBe(1);
		expect(summary.lookups).toBe(6);
		expect(summary.buckets[23].blocked).toBe(2);
		expect(summary.top).toEqual([['example.org', 2]]);
		expect(summarize(events, now, 1).recent.length).toBe(3);
	});
	test('reports partial history and empty logs', () => {
		const snapshot = parseJournal(Array.from({length: 2001}, (_, i) => record(2000-i)).join('\n'), now);
		expect(snapshot.truncated).toBe(true);
		expect(snapshot.events.length).toBe(2000);
		expect(snapshot.events[0].at).toBe(now);
		expect(parseJournal('',now).invalid).toBe(0);
	});
	test('uses fixed unit and identifier selectors, and shares concurrent requests', async () => {
		let calls = 0;
		const query = async (args: string[]) => {
			calls++;
			expect(args).toContain('_SYSTEMD_UNIT=cloudwiki-php.service');
			expect(args).toContain('SYSLOG_IDENTIFIER=cloudwiki-domain-age');
			return '';
		};
		await Promise.all([domainAgeReport(query),domainAgeReport(query)]);
		expect(calls).toBe(1);
	});
});
