import { expect, test } from 'bun:test';
import { type Theme, statusLine } from '../src/status-line';
import type { CiStep } from '../src/ci';
import { statusView } from '../src/status-view';
import type { DevPin, Step } from '../src/types';

const plain = { fg: (_color: string, text: string) => text } as unknown as Theme;

const step = (name: string): Step => ({
	name,
	state: 'passed',
	who: 'main',
	kind: 'main',
	start: 0,
	end: 10,
	where: null,
	root: null,
	stale: false,
	usual: null,
});

const pin: DevPin = { up: true, here: 'live', since: null, url: null, extras: [] };
const line = (width: number, steps: Step[]) => statusLine(plain, width, steps, pin, null, 0)[0];

test('the dev server always shows; chips that do not fit drop from the end as +N', () => {
	const steps = ['check', 'test', 'clippy', 'doc'].map(step);
	expect(line(120, steps)).toBe(' ✓ check • ✓ test • ✓ clippy • ✓ doc  │  dev ● live');
	expect(line(40, steps)).toBe(' ✓ check • ✓ test • +2  │  dev ● live');
	expect(line(18, steps)).toBe(' +4  │  dev ● live');
	expect(line(12, steps)).toBe(' dev ● live');
});

test('CI remains distinct from local steps, including unavailable and non-success conclusions', () => {
	const ci = (state: CiStep['state']): CiStep => ({
		name: 'CI · test',
		root: '/tmp/demo',
		state,
		branch: 'feature',
		pr: 7,
		url: 'https://github.com/acme/demo/pull/7',
	});
	for (const state of [
		'pending',
		'running',
		'passed',
		'failed',
		'cancelled',
		'skipped',
		'neutral',
		'unavailable',
	] as const) {
		const checks = [ci(state)];
		const line = statusLine(plain, 120, [step('test')], pin, null, 0, checks)[0];
		expect(line).toContain('CI · test');
		expect(line).toContain('✓ test');
		if (state !== 'passed') expect(line).not.toContain('✓ CI');
		const view = statusView(plain, 160, [], {
			mainRoot: '/tmp/demo',
			currentTree: () => null,
			pin: null,
			frame: 0,
			usual: () => null,
			ci: checks,
		}).join('\n');
		expect(view).toContain('GitHub PR checks');
		expect(view).toContain('feature · #7 · https://github.com/acme/demo/pull/7');
	}
	expect(statusLine(plain, 18, [], pin, null, 0, [ci('running')])[0]).toBe(' +1  │  dev ● live');
});
