// A rejection is evidence about one immutable set, never every member of it.
// Exceptions (runner, transport, backup, etc.) propagate without subdivision.
export type Verdict = 'pass' | 'failed' | 'review';
export type Held = { name: string; reason: 'failed' | 'review' | 'conflict'; runId: number };
export type Outcome = { verdict: Verdict; runId: number };

export async function adaptiveSelection<T extends { name: string }>(
	items: T[], first: Outcome, probe: (subset: T[]) => Promise<Outcome>,
	hold: (item: T, outcome: Held) => void
): Promise<T[]> {
	if (!items.length || new Set(items.map(item => item.name)).size !== items.length) {
		throw new Error('Expected distinct extensions');
	}
	const key = (group: T[]) => JSON.stringify(group.map(item => item.name));
	const results = new Map([[key(items), first]]);
	async function check(group: T[]) {
		const index = key(group);
		const known = results.get(index);
		if (known) return known;
		const result = await probe(group);
		results.set(index, result);
		return result;
	}
	function halves(group: T[]) {
		const mid = Math.ceil(group.length / 2);
		return [group.slice(0, mid), group.slice(mid)];
	}

	// Combine two passing subsets. If they interfere, keep the earlier
	// members and narrow down what cannot be added to that combination.
	async function combine(left: T[], right: T[]): Promise<T[]> {
		if (!left.length || !right.length) return [...left, ...right];
		const together = [...left, ...right];
		const result = await check(together);
		if (result.verdict === 'pass') return together;
		if (right.length === 1) {
			const item = right[0];
			const alone = await check(right);
			hold(item, alone.verdict === 'pass'
				? { name: item.name, reason: 'conflict', runId: result.runId }
				: { name: item.name, reason: alone.verdict, runId: alone.runId });
			return left;
		}
		const [a, b] = halves(right);
		return combine(await combine(left, a), b);
	}
	async function isolate(group: T[]): Promise<T[]> {
		const result = await check(group);
		if (result.verdict === 'pass') return group;
		if (group.length === 1) {
			hold(group[0], { name: group[0].name, reason: result.verdict, runId: result.runId });
			return [];
		}
		const [left, right] = halves(group);
		return combine(await isolate(left), await isolate(right));
	}
	return isolate(items);
}
