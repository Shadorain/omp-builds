const COMMAND_TIMEOUT = 10_000;

async function runCi(cwd: string, argv: string[]): Promise<string | null> {
	let proc: Bun.Subprocess<'ignore', 'pipe', 'ignore'>;
	try {
		proc = Bun.spawn(argv, {
			cwd,
			env: { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' },
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'ignore',
		});
	} catch {
		return null;
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const { promise: timeout, resolve } = Promise.withResolvers<null>();
		timer = setTimeout(() => {
			proc.kill();
			resolve(null);
		}, COMMAND_TIMEOUT);
		const result = (async () => {
			const output = await new Response(proc.stdout).text();
			return (await proc.exited) === 0 ? output : null;
		})();
		return await Promise.race([result, timeout]);
	} catch {
		return null;
	} finally {
		if (timer) clearTimeout(timer);
	}
}

export type CiState = 'running' | 'passed' | 'failed' | 'cancelled' | 'skipped' | 'neutral' | 'pending' | 'unavailable';

/** CI-only row; deliberately carries no local-build timings or freshness stamps. */
export interface CiStep {
	name: string;
	root: string;
	branch: string;
	pr: number | null;
	url: string | null;
	state: CiState;
}

export type CiRunner = (cwd: string, argv: string[]) => Promise<string | null>;

interface Check {
	status?: string;
	conclusion?: string | null;
	state?: string;
}
interface PullRequest {
	number: number;
	url: string;
	headRefOid: string;
	state: string;
	statusCheckRollup: Check[] | null;
}

const MAX_ROOTS = 12;
const CHECK_STATES: Record<string, CiState> = {
	QUEUED: 'running',
	IN_PROGRESS: 'running',
	PENDING: 'running',
	EXPECTED: 'running',
	WAITING: 'running',
	REQUESTED: 'running',
	SUCCESS: 'passed',
	FAILURE: 'failed',
	ERROR: 'failed',
	TIMED_OUT: 'failed',
	ACTION_REQUIRED: 'failed',
	STARTUP_FAILURE: 'failed',
	CANCELLED: 'cancelled',
	SKIPPED: 'skipped',
	NEUTRAL: 'neutral',
};

function repoSlug(origin: string): string | null {
	try {
		const url = new URL(origin.trim());
		if (url.hostname.toLowerCase() !== 'github.com') return null;
		const match = url.pathname.match(/^\/([^/]+\/[^/]+?)(?:\.git)?\/?$/);
		return match?.[1] ?? null;
	} catch {
		const match = origin.trim().match(/^git@github\.com:([^/\s]+\/[^/\s]+?)(?:\.git)?$/i);
		return match?.[1] ?? null;
	}
}

function checkState(checks: Check[] | null): CiState {
	if (!checks?.length) return 'pending';
	const states = checks.map(check => {
		const value = (check.conclusion || check.state || check.status || '').toUpperCase();
		return CHECK_STATES[value] ?? 'pending';
	});
	if (states.includes('failed')) return 'failed';
	if (states.includes('running')) return 'running';
	if (states.includes('cancelled')) return 'cancelled';
	if (states.includes('pending')) return 'pending';
	if (states.includes('passed')) return 'passed';
	if (states.every(state => state === 'skipped')) return 'skipped';
	if (states.every(state => state === 'neutral')) return 'neutral';
	if (states.some(state => state === 'skipped' || state === 'neutral')) return 'neutral';
	return 'passed';
}

function unavailable(root: string, branch: string): CiStep {
	return { name: 'CI · unavailable', root, branch, pr: null, url: null, state: 'unavailable' };
}

export class CiTracker {
	private current: readonly CiStep[] = [];
	private generation = 0;

	constructor(private readonly runner: CiRunner = runCi) {}

	async refresh(roots: string[]): Promise<void> {
		const generation = ++this.generation;
		const uniqueRoots = [...new Set(roots)].slice(0, MAX_ROOTS);
		const results = await Promise.all(uniqueRoots.map(root => this.fetch(root)));
		if (generation !== this.generation) return;
		this.current = results.filter((item): item is CiStep => item !== null);
	}

	steps(): readonly CiStep[] {
		return this.current;
	}

	clear(): void {
		this.generation++;
		this.current = [];
	}

	private async fetch(root: string): Promise<CiStep | null> {
		const [branchResult, originResult] = await Promise.all([
			this.command(root, ['git', 'branch', '--show-current']),
			this.command(root, ['git', 'remote', 'get-url', 'origin']),
		]);
		const branch = branchResult?.trim() ?? '';
		const repo = originResult ? repoSlug(originResult) : null;
		if (!branch || !repo) return unavailable(root, branch);
		const output = await this.command(root, [
			'gh',
			'pr',
			'list',
			'--head',
			branch,
			'--repo',
			repo,
			'--state',
			'open',
			'--json',
			'number,url,headRefOid,statusCheckRollup,state',
		]);
		if (!output) return unavailable(root, branch);
		try {
			const prs = JSON.parse(output) as Partial<PullRequest>[];
			if (!Array.isArray(prs)) return unavailable(root, branch);
			const pr = prs[0];
			if (!pr) return null;
			if (typeof pr.number !== 'number' || typeof pr.url !== 'string' || typeof pr.headRefOid !== 'string') {
				return unavailable(root, branch);
			}
			return {
				name: `CI · PR #${pr.number}`,
				root,
				branch,
				pr: pr.number,
				url: pr.url,
				state: checkState(pr.statusCheckRollup ?? null),
			};
		} catch {
			return unavailable(root, branch);
		}
	}

	private async command(cwd: string, argv: string[]): Promise<string | null> {
		try {
			return await this.runner(cwd, argv);
		} catch {
			return null;
		}
	}
}
