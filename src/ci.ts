const COMMAND_TIMEOUT = 10_000;
const DETAIL_LIMIT = 200;
const PR_LIMIT = 100;
const MAX_REPOS = 12;

export interface CiResult {
	stdout: string;
	/** Bounded, sanitized; empty when the command produced none. */
	stderr: string;
	/** Exit code, or null when the process never exited. */
	code: number | null;
	/** Spawn or timeout reason. Already sanitized. */
	error?: string;
}

export type CiRunner = (cwd: string, argv: string[]) => Promise<CiResult>;

function sanitize(text: string, limit = DETAIL_LIMIT): string {
	let out = '';
	for (let i = 0; i < text.length && out.length < limit + 16; i++) {
		const code = text.charCodeAt(i);
		if (code === 0x1b) {
			const next = text[i + 1];
			if (next === '[') {
				i += 2;
				while (i < text.length && text.charCodeAt(i) < 0x40) i++;
			} else if (next === ']') {
				i += 2;
				while (i < text.length && text.charCodeAt(i) !== 0x07 && !(text[i] === '\\' && text[i - 1] === '\u001b')) i++;
			}
			continue;
		}
		out += code < 0x20 || code === 0x7f ? ' ' : text[i];
	}
	return out
		.replace(/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+/gi, '[redacted]')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, limit);
}

export async function runCi(cwd: string, argv: string[]): Promise<CiResult> {
	let proc: Bun.Subprocess<'ignore', 'pipe', 'pipe'>;
	try {
		proc = Bun.spawn(argv, {
			cwd,
			env: { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' },
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
		});
	} catch (error) {
		return {
			stdout: '',
			stderr: '',
			code: null,
			error: sanitize(error instanceof Error ? error.message : String(error)),
		};
	}
	const { promise: timeout, resolve } = Promise.withResolvers<CiResult>();
	const timer = setTimeout(() => {
		proc.kill();
		resolve({ stdout: '', stderr: '', code: null, error: `timed out after ${COMMAND_TIMEOUT / 1000}s` });
	}, COMMAND_TIMEOUT);
	try {
		const finished = Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]).then(([stdout, stderr, code]): CiResult => ({ stdout, stderr: sanitize(stderr), code }));
		return await Promise.race([finished, timeout]);
	} catch (error) {
		return {
			stdout: '',
			stderr: '',
			code: null,
			error: sanitize(error instanceof Error ? error.message : String(error)),
		};
	} finally {
		clearTimeout(timer);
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
	/** GitHub owner/repo this row was queried from. */
	repo?: string;
	/** Check summary, or a sanitized gh failure. */
	detail?: string;
}

interface Check {
	name?: string;
	context?: string;
	status?: string;
	conclusion?: string | null;
	state?: string;
}

interface PullRequest {
	number: number;
	url: string;
	headRefName: string;
	statusCheckRollup: Check[] | null;
}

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

const COUNT_ORDER: CiState[] = ['passed', 'failed', 'running', 'pending', 'cancelled', 'skipped', 'neutral'];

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

function oneState(check: Check): CiState {
	const value = (check.conclusion || check.state || check.status || '').toUpperCase();
	return CHECK_STATES[value] ?? 'pending';
}

function checkState(checks: Check[] | null): CiState {
	if (!checks?.length) return 'pending';
	const states = checks.map(oneState);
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

function checkLabel(check: Check): string {
	const name = typeof check.name === 'string' ? check.name.trim() : '';
	if (name) return name;
	return typeof check.context === 'string' ? check.context.trim() : '';
}

function checkDetail(checks: Check[] | null): string {
	if (!checks?.length) return 'No checks reported for PR head';
	const counts = new Map<CiState, number>();
	const failed: string[] = [];
	for (const check of checks) {
		if (!check || typeof check !== 'object') {
			counts.set('pending', (counts.get('pending') ?? 0) + 1);
			continue;
		}
		const state = oneState(check);
		counts.set(state, (counts.get(state) ?? 0) + 1);
		if (state !== 'failed') continue;
		const label = checkLabel(check);
		if (label && !failed.includes(label)) failed.push(label);
	}
	const summary = COUNT_ORDER.filter(state => counts.get(state))
		.map(state => `${counts.get(state)} ${state}`)
		.join(', ');
	if (!failed.length) return sanitize(summary);
	const base = `${summary} · `;
	const room = DETAIL_LIMIT - base.length;
	if (room < 1) return sanitize(summary);
	const names = failed.join(', ');
	const shown = names.length <= room ? names : `${names.slice(0, Math.max(0, room - 1))}…`;
	return `${base}${shown}`;
}

function ghDetail(run: CiResult): string {
	const stderr = sanitize(run.stderr);
	if (run.code === null) {
		const reason = run.error ?? '';
		if (/timed out/i.test(reason)) {
			return sanitize(
				stderr
					? `gh timed out after ${COMMAND_TIMEOUT / 1000}s: ${stderr}`
					: `gh timed out after ${COMMAND_TIMEOUT / 1000}s`,
			);
		}
		if (/not found|ENOENT/i.test(reason) || /not found|ENOENT/i.test(stderr)) {
			return sanitize(stderr ? `gh not found: ${stderr}` : `gh not found: ${reason}`);
		}
		return sanitize(stderr || reason || 'gh failed to start');
	}
	if (stderr) return stderr;
	const stdout = sanitize(run.stdout);
	return stdout || `gh exited ${run.code}`;
}

function unavailable(root: string, repo: string, detail: string): CiStep {
	return { name: 'CI · unavailable', root, branch: '', pr: null, url: null, state: 'unavailable', repo, detail };
}

function asPull(value: unknown): PullRequest | null {
	if (!value || typeof value !== 'object') return null;
	const pr = value as Partial<PullRequest & { headRefOid?: unknown }>;
	if (typeof pr.number !== 'number' || !Number.isInteger(pr.number)) return null;
	if (typeof pr.url !== 'string' || !pr.url) return null;
	if (typeof pr.headRefName !== 'string' || !pr.headRefName) return null;
	if (pr.statusCheckRollup != null && !Array.isArray(pr.statusCheckRollup)) return null;
	return {
		number: pr.number,
		url: pr.url,
		headRefName: pr.headRefName,
		statusCheckRollup: pr.statusCheckRollup ?? null,
	};
}

export class CiTracker {
	private current: readonly CiStep[] = [];
	private generation = 0;

	constructor(private readonly runner: CiRunner = runCi) {}

	async refresh(roots: readonly string[]): Promise<void> {
		const generation = ++this.generation;
		const unique = [...new Set(roots)];
		const resolved = await Promise.all(unique.map(async root => ({ root, repo: await this.slug(root) })));
		if (generation !== this.generation) return;
		const repos: { root: string; repo: string }[] = [];
		const seen = new Set<string>();
		for (const item of resolved) {
			if (!item.repo) continue;
			const key = item.repo.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			repos.push({ root: item.root, repo: item.repo });
			if (repos.length >= MAX_REPOS) break;
		}
		const groups = await Promise.all(repos.map(item => this.fetch(item.root, item.repo)));
		if (generation !== this.generation) return;
		this.current = groups.flat();
	}

	steps(): readonly CiStep[] {
		return this.current;
	}

	clear(): void {
		this.generation++;
		this.current = [];
	}

	private async slug(root: string): Promise<string | null> {
		const result = await this.command(root, ['git', 'remote', 'get-url', 'origin']);
		if (result.error || result.code !== 0) return null;
		return repoSlug(result.stdout);
	}

	private async fetch(root: string, repo: string): Promise<CiStep[]> {
		const result = await this.command(root, [
			'gh',
			'pr',
			'list',
			'--repo',
			repo,
			'--state',
			'open',
			'--limit',
			String(PR_LIMIT),
			'--json',
			'number,url,headRefName,headRefOid,statusCheckRollup,state',
		]);
		if (result.error || result.code !== 0) return [unavailable(root, repo, ghDetail(result))];
		let parsed: unknown;
		try {
			parsed = JSON.parse(result.stdout);
		} catch {
			return [unavailable(root, repo, malformed(result.stdout))];
		}
		if (!Array.isArray(parsed)) return [unavailable(root, repo, malformed(result.stdout))];
		const steps: CiStep[] = [];
		const seen = new Set<number>();
		let bad = 0;
		for (const item of parsed) {
			const pr = asPull(item);
			if (!pr) {
				bad++;
				continue;
			}
			if (seen.has(pr.number)) continue;
			seen.add(pr.number);
			steps.push({
				name: `CI · PR #${pr.number}`,
				root,
				branch: pr.headRefName,
				pr: pr.number,
				url: pr.url,
				state: checkState(pr.statusCheckRollup),
				repo,
				detail: checkDetail(pr.statusCheckRollup),
			});
		}
		if (!steps.length && bad) return [unavailable(root, repo, 'gh returned malformed pull requests')];
		return steps;
	}

	private async command(cwd: string, argv: string[]): Promise<CiResult> {
		try {
			return await this.runner(cwd, argv);
		} catch (error) {
			return {
				stdout: '',
				stderr: '',
				code: null,
				error: sanitize(error instanceof Error ? error.message : String(error)),
			};
		}
	}
}

function malformed(stdout: string): string {
	const snippet = sanitize(stdout);
	return snippet ? sanitize(`gh returned malformed JSON: ${snippet}`) : 'gh returned malformed JSON';
}
