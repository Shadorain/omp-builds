import { describe, expect, test } from 'bun:test';
import { CiTracker, runCi, type CiResult, type CiRunner, type CiState } from '../src/ci';

const GH = [
	'gh',
	'pr',
	'list',
	'--repo',
	'acme/app',
	'--state',
	'open',
	'--limit',
	'100',
	'--json',
	'number,url,headRefName,headRefOid,statusCheckRollup,state',
];

const ok = (stdout: string): CiResult => ({ stdout, stderr: '', code: 0 });

const response = (state: CiState, headRefName = 'feature') => {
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
			headRefName,
			headRefOid: 'sha1',
			state: 'OPEN',
			statusCheckRollup:
				state === 'pending'
					? []
					: [
							{
								name: 'cargo test',
								status: state === 'running' ? 'IN_PROGRESS' : 'COMPLETED',
								conclusion: conclusion[state],
							},
						],
		},
	]);
};

function tracker(
	gh: CiResult | ((cwd: string, argv: string[]) => CiResult | Promise<CiResult>),
	origin = 'git@github.com:acme/app.git',
): CiTracker {
	const runner: CiRunner = async (cwd, argv) => {
		if (argv[0] === 'git') return ok(typeof origin === 'string' ? origin : origin);
		return typeof gh === 'function' ? gh(cwd, argv) : gh;
	};
	return new CiTracker(runner);
}

const track = async (gh: CiResult) => {
	const seen = tracker(gh);
	await seen.refresh(['/worktree']);
	return seen.steps();
};

describe('CiTracker', () => {
	test('maps check conclusions and reports no checks as pending', async () => {
		const pending = await track(ok(response('pending')));
		expect(pending).toMatchObject([
			{
				name: 'CI · PR #17',
				state: 'pending',
				branch: 'feature',
				repo: 'acme/app',
				detail: 'No checks reported for PR head',
				url: 'https://github.com/acme/app/pull/17',
			},
		]);
		for (const state of ['cancelled', 'skipped', 'neutral'] as const) {
			expect((await track(ok(response(state))))[0]?.state).toBe(state);
		}
		expect((await track(ok(response('failed'))))[0]?.detail).toBe('1 failed · cargo test');
		expect((await track(ok(response('passed'))))[0]?.detail).toBe('1 passed');
		expect((await track(ok(response('running'))))[0]?.detail).toBe('1 running');
	});

	test('aggregates mixed check conclusions without hiding failures or neutral-only results', async () => {
		const checks = async (statusCheckRollup: unknown[]) => {
			const output = JSON.stringify([
				{
					number: 17,
					url: 'https://github.com/acme/app/pull/17',
					headRefName: 'feature',
					headRefOid: 'sha1',
					statusCheckRollup,
				},
			]);
			return (await track(ok(output)))[0];
		};
		expect(
			(
				await checks([
					{ status: 'COMPLETED', conclusion: 'SKIPPED' },
					{ status: 'COMPLETED', conclusion: 'NEUTRAL' },
				])
			)?.state,
		).toBe('neutral');
		expect(
			(
				await checks([
					{ name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS' },
					{ status: 'COMPLETED', conclusion: 'SKIPPED' },
				])
			)?.detail,
		).toBe('1 passed, 1 skipped');
		expect((await checks([{ name: 'cargo test', status: 'COMPLETED', conclusion: 'TIMED_OUT' }]))?.state).toBe(
			'failed',
		);
		expect((await checks([{ status: 'COMPLETED', conclusion: 'ACTION_REQUIRED' }]))?.state).toBe('failed');
		expect((await checks([{ status: 'COMPLETED', conclusion: 'STARTUP_FAILURE' }]))?.state).toBe('failed');
		const mixed = await checks([
			{ name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS' },
			{ name: 'cargo test', status: 'COMPLETED', conclusion: 'FAILURE' },
			{ name: 'e2e', status: 'IN_PROGRESS' },
		]);
		expect(mixed?.state).toBe('failed');
		expect(mixed?.detail).toBe('1 passed, 1 failed, 1 running · cargo test');
	});

	test('maps legacy StatusContext state values and uses context as the failing name', async () => {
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
					headRefName: 'feature',
					headRefOid: 'sha1',
					statusCheckRollup: [{ __typename: 'StatusContext', context: 'ci/circleci', state }],
				},
			]);
			const step = (await track(ok(output)))[0];
			expect(step?.state).toBe(expected);
			if (expected === 'failed') expect(step?.detail).toBe('1 failed · ci/circleci');
		}
	});

	test('does not read the local branch and uses the PR head name', async () => {
		const calls: string[][] = [];
		const seen = new CiTracker(async (_cwd, argv) => {
			calls.push(argv);
			if (argv[0] === 'git') return ok('https://github.com/charidel-suite/charidel.git\n');
			return ok(
				JSON.stringify([
					{
						number: 531,
						url: 'https://github.com/charidel-suite/charidel/pull/531',
						headRefName: 'fb21-r11',
						headRefOid: 'abc',
						state: 'OPEN',
						statusCheckRollup: [],
					},
				]),
			);
		});
		await seen.refresh(['/detached']);
		expect(calls.some(argv => argv.includes('branch') || argv.includes('--head') || argv.includes('--author'))).toBe(
			false,
		);
		expect(calls.find(argv => argv[0] === 'gh')).toEqual([
			'gh',
			'pr',
			'list',
			'--repo',
			'charidel-suite/charidel',
			'--state',
			'open',
			'--limit',
			'100',
			'--json',
			'number,url,headRefName,headRefOid,statusCheckRollup,state',
		]);
		expect(seen.steps()).toMatchObject([
			{ pr: 531, branch: 'fb21-r11', repo: 'charidel-suite/charidel', state: 'pending' },
		]);
	});

	test('lists every open PR once, including a detached checkout whose local name differs', async () => {
		const output = JSON.stringify([
			{
				number: 531,
				url: 'https://github.com/acme/app/pull/531',
				headRefName: 'fb21-r11',
				headRefOid: 'abc',
				state: 'OPEN',
				statusCheckRollup: [{ name: 'cargo test', conclusion: 'FAILURE', status: 'COMPLETED' }],
			},
			{
				number: 12,
				url: 'https://github.com/acme/app/pull/12',
				headRefName: 'other',
				headRefOid: 'def',
				state: 'OPEN',
				statusCheckRollup: [{ name: 'e2e', status: 'IN_PROGRESS' }],
			},
			{
				number: 531,
				url: 'https://github.com/acme/app/pull/531',
				headRefName: 'fb21-r11',
				headRefOid: 'abc',
				state: 'OPEN',
				statusCheckRollup: [],
			},
			{
				number: 9,
				url: 'https://github.com/acme/app/pull/9',
				headRefName: 'empty',
				headRefOid: 'ghi',
				state: 'OPEN',
				statusCheckRollup: null,
			},
		]);
		const steps = await track(ok(output));
		expect(steps.map(step => [step.pr, step.branch, step.state, step.detail])).toEqual([
			[531, 'fb21-r11', 'failed', '1 failed · cargo test'],
			[12, 'other', 'running', '1 running'],
			[9, 'empty', 'pending', 'No checks reported for PR head'],
		]);
	});

	test('polls each repo once from the first live root and skips deleted or non-GitHub checkouts', async () => {
		const calls: string[][] = [];
		const seen = new CiTracker(async (cwd, argv) => {
			calls.push([cwd, ...argv]);
			if (cwd.startsWith('/gone') || cwd.startsWith('/missing')) {
				return { stdout: '', stderr: 'not a git repository', code: 128 };
			}
			if (argv[0] === 'git') {
				if (cwd.startsWith('/lab')) return ok('git@gitlab.com:acme/app.git');
				if (cwd.startsWith('/look')) return ok('https://github.com.evil.example/acme/app.git');
				if (cwd.startsWith('/lyric')) return ok('https://github.com/Shadorain/lyricin.git');
				return ok(cwd.endsWith('-ssh') ? 'git@github.com:Acme/App.git' : 'https://github.com/acme/app.git');
			}
			return ok('[]');
		});
		await seen.refresh(['/gone/old', '/gone/old', '/lab', '/look', '/app', '/app-ssh', '/lyric', '/missing']);
		const gh = calls.filter(call => call[1] === 'gh');
		expect(gh.map(call => [call[0], call[5]])).toEqual([
			['/app', 'acme/app'],
			['/lyric', 'Shadorain/lyricin'],
		]);
		expect(seen.steps()).toEqual([]);
		expect(calls.some(call => call.includes('--head') || call.includes('--author') || call.includes('branch'))).toBe(
			false,
		);
	});

	test('deleted roots do not crowd later repositories out of the twelve-repo cap', async () => {
		const repos: string[] = [];
		const seen = new CiTracker(async (cwd, argv) => {
			if (cwd.startsWith('/gone')) return { stdout: '', stderr: '', code: null, error: 'ENOENT: no such file' };
			if (argv[0] === 'git') return ok(`https://github.com/acme/${cwd.slice(1)}.git`);
			repos.push(argv[4] ?? '');
			return ok('[]');
		});
		const stale = Array.from({ length: 20 }, (_, i) => `/gone/${i}`);
		const live = Array.from({ length: 13 }, (_, i) => `/r${i}`);
		await seen.refresh([...stale, ...live]);
		expect(repos).toEqual(Array.from({ length: 12 }, (_, i) => `acme/r${i}`));
		expect(seen.steps()).toEqual([]);
	});

	test('auth and API failures are one sanitized unavailable row per repo', async () => {
		const seen = new CiTracker(async (cwd, argv) => {
			if (argv[0] === 'git') {
				return ok(cwd === '/other' ? 'https://github.com/other/lib.git' : 'https://github.com/acme/demo.git');
			}
			if (cwd === '/other')
				return { stdout: 'HTTP 401: Bad credentials ghp_supersecrettokenvalue', stderr: '', code: 1 };
			return { stdout: '', stderr: '\u001b[31mauthentication required\u001b[0m\n', code: 1 };
		});
		await seen.refresh(['/demo', '/demo-detached', '/other']);
		expect(seen.steps()).toEqual([
			{
				name: 'CI · unavailable',
				root: '/demo',
				branch: '',
				pr: null,
				url: null,
				state: 'unavailable',
				repo: 'acme/demo',
				detail: 'authentication required',
			},
			{
				name: 'CI · unavailable',
				root: '/other',
				branch: '',
				pr: null,
				url: null,
				state: 'unavailable',
				repo: 'other/lib',
				detail: 'HTTP 401: Bad credentials [redacted]',
			},
		]);
	});

	test('timeout, missing binary, and thrown runners stay one diagnostic row', async () => {
		const timed = tracker({ stdout: '', stderr: '', code: null, error: 'timed out after 10s' });
		await timed.refresh(['/work']);
		expect(timed.steps()).toMatchObject([{ repo: 'acme/app', state: 'unavailable', detail: 'gh timed out after 10s' }]);

		const missing = tracker({ stdout: '', stderr: '', code: null, error: 'ENOENT: no such file' });
		await missing.refresh(['/work']);
		expect(missing.steps()[0]?.detail).toBe('gh not found: ENOENT: no such file');

		const thrown = new CiTracker(async (_cwd, argv) => {
			if (argv[0] === 'git') return ok('https://github.com/acme/app.git');
			throw new Error('gh: socket hangup');
		});
		await thrown.refresh(['/work']);
		expect(thrown.steps()).toMatchObject([{ repo: 'acme/app', detail: 'gh: socket hangup' }]);
	});

	test('malformed gh payloads are diagnosed without dropping a valid sibling PR', async () => {
		expect((await track(ok('not-json')))[0]).toMatchObject({
			state: 'unavailable',
			repo: 'acme/app',
			detail: 'gh returned malformed JSON: not-json',
		});
		expect((await track(ok('{"message":"nope"}')))[0]?.detail).toContain('gh returned malformed JSON');
		expect((await track(ok('[{}]')))[0]?.detail).toBe('gh returned malformed pull requests');
		const mixed = await track(
			ok(
				JSON.stringify([
					{ nope: true },
					{
						number: 3,
						url: 'https://github.com/acme/app/pull/3',
						headRefName: 'keep',
						statusCheckRollup: [],
					},
				]),
			),
		);
		expect(mixed).toMatchObject([{ pr: 3, branch: 'keep', state: 'pending' }]);
	});

	test('no open PR yields no row, and a later refresh replaces the previous outcome', async () => {
		expect(await track(ok('[]'))).toEqual([]);
		let output = response('failed');
		const live = new CiTracker(async (_cwd, argv) => {
			if (argv[0] === 'git') return ok('https://github.com/acme/app.git');
			return ok(output);
		});
		await live.refresh(['/worktree']);
		expect(live.steps()[0]?.state).toBe('failed');
		output = response('passed', 'fb21-r11');
		await live.refresh(['/worktree']);
		expect(live.steps()).toMatchObject([{ state: 'passed', branch: 'fb21-r11' }]);
	});

	test('newer overlapping refresh supersedes older results and steps are cached', async () => {
		const { promise, resolve } = Promise.withResolvers<CiResult>();
		let gh = 0;
		let started!: () => void;
		const ghStarted = new Promise<void>(resolveStarted => {
			started = resolveStarted;
		});
		const seen = new CiTracker(async (_cwd, argv) => {
			if (argv[0] === 'git') return ok('https://github.com/acme/app.git');
			gh++;
			if (gh === 1) {
				started();
				return promise;
			}
			return ok(response('passed'));
		});
		const older = seen.refresh(['/worktree']);
		await ghStarted;
		const newer = seen.refresh(['/worktree']);
		await newer;
		resolve(ok(response('failed')));
		await older;
		expect(seen.steps()[0]?.state).toBe('passed');
		expect(seen.steps()).toBe(seen.steps());
	});

	test('clear drops an in-flight refresh and an origin still running does not call gh', async () => {
		const { promise, resolve } = Promise.withResolvers<CiResult>();
		let started!: () => void;
		const ghStarted = new Promise<void>(resolveStarted => {
			started = resolveStarted;
		});
		const seen = new CiTracker(async (_cwd, argv) => {
			if (argv[0] === 'git') return ok('https://github.com/acme/app.git');
			started();
			return promise;
		});
		const refresh = seen.refresh(['/worktree']);
		await ghStarted;
		seen.clear();
		resolve(ok(response('passed')));
		await refresh;
		expect(seen.steps()).toEqual([]);

		const { promise: origin, resolve: releaseOrigin } = Promise.withResolvers<CiResult>();
		let ghCalls = 0;
		const probing = new CiTracker(async (_cwd, argv) => {
			if (argv[0] === 'git') return origin;
			ghCalls++;
			return ok('[]');
		});
		const pending = probing.refresh(['/worktree']);
		probing.clear();
		releaseOrigin(ok('https://github.com/acme/app.git'));
		await pending;
		expect(ghCalls).toBe(0);
		expect(probing.steps()).toEqual([]);
	});

	test('queries the checkout repository without a head or author filter', async () => {
		const calls: string[][] = [];
		const seen = new CiTracker(async (_cwd, argv) => {
			calls.push(argv);
			if (argv[0] === 'git') return ok('git@github.com:acme/app.git');
			return ok('[]');
		});
		await seen.refresh(['/worktree']);
		expect(calls.find(argv => argv[0] === 'gh')).toEqual(GH);
	});

	test('default runner keeps a bounded sanitized failure and reports a missing binary', async () => {
		const failed = await runCi('/tmp', [
			'sh',
			'-c',
			'printf "a\\001b \\033[31mtoken ghp_ZZZZZZZZZZZZZZZZZZZZ\\033[0m\\n%0400d" 1 >&2; exit 3',
		]);
		expect(failed.code).toBe(3);
		expect(failed.stderr).toContain('[redacted]');
		expect(failed.stderr).not.toContain('ghp_');
		expect(failed.stderr).not.toContain('\u001b');
		expect(failed.stderr.length).toBeLessThanOrEqual(200);

		const missing = await runCi('/tmp', ['omp-ci-missing-binary-xyz']);
		expect(missing.code).toBeNull();
		expect(missing.error ?? '').toMatch(/not found|ENOENT/i);
	});
});
