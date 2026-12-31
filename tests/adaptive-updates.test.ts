import { expect, test } from 'bun:test';
import { adaptiveSelection, type Held, type Verdict } from '../deploy/adaptive-updates.ts';
import { failedRevisionStep } from '../deploy/update-worker.ts';

const items = Array.from({ length: 69 }, (_, i) => ({ name: String(i) }));
for (const broken of [[], ['0'], ['2', '13', '68'], items.map(i => i.name)]) {
	test('69 frozen revisions with ' + broken.length + ' failures', async () => {
		const groups: string[][] = [];
		async function probe(group: typeof items) {
			const names = group.map(i => i.name);
			groups.push(names);
			const verdict: Verdict = broken.some(n => names.includes(n)) ? 'failed' : 'pass';
			return { verdict, runId: groups.length };
		}
		const held: Held[] = [];
		const result = await adaptiveSelection(items, await probe(items), probe, (_, h) => held.push(h));
		expect(result).toEqual(items.filter(i => !broken.includes(i.name)));
		expect(held.map(h => h.name)).toEqual(broken);
		for (const h of held) expect(groups[h.runId - 1]).toEqual([h.name]);
		expect(new Set(groups.map(g => g.join(','))).size).toBe(groups.length);
		if (!broken.length) expect(groups).toHaveLength(1);
		if (broken.length === 1) {
			expect(groups[1]).toHaveLength(35);
			expect(groups.at(-2)).toHaveLength(34);
			expect(groups.length).toBeLessThan(24);
		}
	});
}

test('a conflict between passing halves and a review hold stay separate from quarantine', async () => {
	const held: Held[] = [];
	const result = await adaptiveSelection(items.slice(0, 6), { verdict: 'failed', runId: 1 }, async group => {
		const names = group.map(i => i.name);
		return { verdict: names.includes('1') && names.includes('4') ? 'failed' : names.includes('2') ? 'review' : 'pass', runId: 2 };
	}, (_, h) => held.push(h));
	expect(result.map(i => i.name)).toEqual(['0', '1', '3', '5']);
	expect(held.map(h => [h.name, h.reason])).toEqual([['2', 'review'], ['4', 'conflict']]);
});

test('an unconfirmed preparation failure or lost runner cannot implicate a revision', async () => {
	expect(failedRevisionStep([{ name: 'prepare', run_id: 1, conclusion: 'failure',
		steps: [{ name: 'Verify upstream sources and preserve farm patches', conclusion: 'failure' }] }], 1)).toBe(false);
	const held: Held[] = [];
	await expect(adaptiveSelection(items, { verdict: 'failed', runId: 1 },
		async () => { throw Error('runner'); }, (_, h) => held.push(h))).rejects.toThrow('runner');
	expect(held).toEqual([]);
});
