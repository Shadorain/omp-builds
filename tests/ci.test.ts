import { describe, expect, test } from 'bun:test';
import { CiTracker, type CiRunner, type CiState } from '../src/ci';

const response = (state: CiState, headRefOid = 'sha1') => {
	const conclusion: Record<string, string> = {
		passed: 'SUCCESS',
		failed: 'FAILURE',
		cancelled: 'CANCELLED',
		skipped: 'SKIPPED',
		neutral: 'NEUTRAL',
	};
	return JSON.stringify([
		{
			number: 17,
			url: 'https://github.com/acme/app/pull/17',
			headRefOid,
			state: 'OPEN',
			statusCheckRollup:
				state === 'pending'
					? []
					: [{ status: state === 'running' ? 'IN_PROGRESS' : 'COMPLETED', conclusion: conclusion[state] }],
		},
	]);
};

function stub(output: string | null): CiRunner {
	return async (_cwd, argv) => {
		if (argv[0] === 'git' && argv[1] === 'branch') return 'feature\n';
		if (argv[0] === 'git' && argv[1] === 'remote') return 'git@github.com:acme/app.git\n';
		if (argv[0] === 'gh') return output;
		return null;
	};
}

const track = async (output: string | null) => {
	const tracker = new CiTracker(stub(output));
	await tracker.refresh(['/worktree']);
	return tracker.steps();
};

describe('CiTracker', () => {
	test('maps current checks and an empty rollup remains pending', async () => {
		const steps = await track(response('pending'));
		expect(steps).toMatchObject([
			{ name: 'CI · PR #17', state: 'pending', url: 'https://github.com/acme/app/pull/17' },
		]);
		for (const state of ['cancelled', 'skipped', 'neutral'] as const) {
			expect((await track(response(state)))[0]?.state).toBe(state);
		}
	});

	test('aggregates mixed check conclusions without hiding failures or neutral-only results', async () => {
		const checks = async (statusCheckRollup: unknown[]) => {
			const output = JSON.stringify([
				{
					number: 17,
					url: 'https://github.com/acme/app/pull/17',
					headRefOid: 'sha1',
					statusCheckRollup,
				},
			]);
			return (await track(output))[0]?.state;
		};
		expect(
			await checks([
				{ status: 'COMPLETED', conclusion: 'SKIPPED' },
				{ status: 'COMPLETED', conclusion: 'NEUTRAL' },
			]),
		).toBe('neutral');
		expect(
			await checks([
				{ status: 'COMPLETED', conclusion: 'SUCCESS' },
				{ status: 'COMPLETED', conclusion: 'SKIPPED' },
			]),
		).toBe('passed');
		expect(await checks([{ status: 'COMPLETED', conclusion: 'TIMED_OUT' }])).toBe('failed');
		expect(await checks([{ status: 'COMPLETED', conclusion: 'ACTION_REQUIRED' }])).toBe('failed');
		expect(await checks([{ status: 'COMPLETED', conclusion: 'STARTUP_FAILURE' }])).toBe('failed');
		expect(await checks([{ status: 'COMPLETED', conclusion: 'FAILURE' }, { status: 'IN_PROGRESS' }])).toBe('failed');
	});

	test('maps legacy StatusContext state values', async () => {
		for (const [state, expected] of [
			['SUCCESS', 'passed'],
			['FAILURE', 'failed'],
			['ERROR', 'failed'],
			['PENDING', 'running'],
			['EXPECTED', 'running'],
			['WAITING', 'running'],
			['REQUESTED', 'running'],
		] as const) {
			const output = JSON.stringify([
				{
					number: 17,
					url: 'https://github.com/acme/app/pull/17',
					headRefOid: 'sha1',
					statusCheckRollup: [{ __typename: 'StatusContext', state }],
				},
			]);
			expect((await track(output))[0]?.state).toBe(expected);
		}
	});

	test('newer overlapping refresh supersedes older results and steps are cached', async () => {
		const { promise, resolve } = Promise.withResolvers<string | null>();
		let ghCalls = 0;
		const tracker = new CiTracker(async (_cwd, argv) => {
			if (argv[0] === 'git' && argv[1] === 'branch') return 'feature';
			if (argv[0] === 'git' && argv[1] === 'remote') return 'https://github.com/acme/app.git';
			ghCalls++;
			return ghCalls === 1 ? promise : response('passed', 'new-sha');
		});
		const older = tracker.refresh(['/worktree']);
		await Promise.resolve();
		await Promise.resolve();
		const newer = tracker.refresh(['/worktree']);
		await newer;
		resolve(response('failed', 'old-sha'));
		await older;
		expect(tracker.steps()[0]?.state).toBe('passed');
		expect(tracker.steps()).toBe(tracker.steps());
	});

	test('deduplicates roots and bounds each refresh to twelve checkouts', async () => {
		const branchRoots: string[] = [];
		const tracker = new CiTracker(async (root, argv) => {
			if (argv[0] === 'git' && argv[1] === 'branch') {
				branchRoots.push(root);
				return 'feature';
			}
			if (argv[0] === 'git' && argv[1] === 'remote') return 'https://github.com/acme/app.git';
			return '[]';
		});
		await tracker.refresh(['/r0', '/r0', ...Array.from({ length: 14 }, (_, i) => `/r${i + 1}`)]);
		expect(new Set(branchRoots).size).toBe(12);
		expect(branchRoots).toHaveLength(12);
	});

	test('does not treat a github.com suffix lookalike as GitHub', async () => {
		const calls: string[][] = [];
		const tracker = new CiTracker(async (_cwd, argv) => {
			calls.push(argv);
			return argv[0] === 'git' && argv[1] === 'branch' ? 'feature' : 'https://github.com.evil.example/acme/app.git';
		});
		await tracker.refresh(['/worktree']);
		expect(tracker.steps()).toMatchObject([{ state: 'unavailable' }]);
		expect(calls.some(argv => argv[0] === 'gh')).toBe(false);
	});

	test('missing CLI/auth is visible, while no matching PR yields no row', async () => {
		expect(await track(null)).toMatchObject([{ name: 'CI · unavailable', state: 'unavailable', pr: null }]);
		expect(await track('[]')).toEqual([]);
	});

	test('queries only the checkout repository and branch', async () => {
		const calls: string[][] = [];
		const tracker = new CiTracker(async (_cwd, argv) => {
			calls.push(argv);
			if (argv[0] === 'git' && argv[1] === 'branch') return 'feature';
			if (argv[0] === 'git' && argv[1] === 'remote') return 'git@github.com:acme/app.git';
			return '[]';
		});
		await tracker.refresh(['/worktree']);
		expect(calls.find(argv => argv[0] === 'gh')).toEqual([
			'gh',
			'pr',
			'list',
			'--head',
			'feature',
			'--repo',
			'acme/app',
			'--state',
			'open',
			'--json',
			'number,url,headRefOid,statusCheckRollup,state',
		]);
	});

	test('non-GitHub checkouts show unavailable without calling gh', async () => {
		const calls: string[][] = [];
		const tracker = new CiTracker(async (_cwd, argv) => {
			calls.push(argv);
			return argv[0] === 'git' && argv[1] === 'branch' ? 'feature' : 'git@example.com:acme/app.git';
		});
		await tracker.refresh(['/worktree']);
		expect(tracker.steps()).toMatchObject([{ state: 'unavailable' }]);
		expect(calls.some(argv => argv[0] === 'gh')).toBe(false);
	});

	test('refresh replaces a prior head outcome rather than retaining old checks', async () => {
		let output = response('failed', 'old-sha');
		const tracker = new CiTracker(async (_cwd, argv) => {
			if (argv[0] === 'git' && argv[1] === 'branch') return 'feature';
			if (argv[0] === 'git' && argv[1] === 'remote') return 'https://github.com/acme/app.git';
			return output;
		});
		await tracker.refresh(['/worktree']);
		expect(tracker.steps()[0]?.state).toBe('failed');
		output = response('passed', 'new-sha');
		await tracker.refresh(['/worktree']);
		expect(tracker.steps()[0]?.state).toBe('passed');
	});

	test('clear invalidates an outstanding refresh', async () => {
		const { promise, resolve } = Promise.withResolvers<string | null>();
		const tracker = new CiTracker((_cwd, argv) => {
			if (argv[0] === 'git' && argv[1] === 'branch') return Promise.resolve('feature');
			if (argv[0] === 'git' && argv[1] === 'remote') return Promise.resolve('https://github.com/acme/app.git');
			return promise;
		});
		const refresh = tracker.refresh(['/worktree']);
		await Promise.resolve();
		tracker.clear();
		resolve(response('passed'));
		await refresh;
		expect(tracker.steps()).toEqual([]);
	});
});
