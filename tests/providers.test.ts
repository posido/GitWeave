import { describe, expect, it } from 'vitest';
import type { RequestUrlParam, RequestUrlResponse } from 'obsidian';
import { ForgejoProvider } from '../src/providers/forgejo';
import { GitHubProvider } from '../src/providers/github';
import { GitLabProvider } from '../src/providers/gitlab';
import { scrubSecretsFromText, validateApiBaseUrl } from '../src/providers/http';
import { bytesToUtf8, utf8ToBytes } from '../src/util/encoding';

function jsonResponse(status: number, data: unknown, headers: Record<string, string> = {}): RequestUrlResponse {
	const text = JSON.stringify(data);
	const buf = Buffer.from(text, 'utf8');
	const ab = new Uint8Array(buf.byteLength);
	ab.set(buf);
	return {
		status,
		headers,
		text,
		json: data,
		arrayBuffer: ab.buffer,
	};
}

function rawResponse(status: number, bytes: Uint8Array, headers: Record<string, string> = {}): RequestUrlResponse {
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	return {
		status,
		headers,
		text: Buffer.from(bytes).toString('utf8'),
		json: null,
		arrayBuffer: copy.buffer,
	};
}

const noSleep = () => Promise.resolve();

describe('HTTP safety and token scrubbing', () => {
	it('enforces HTTPS, rejects credentials/query/hash, and allows localhost IPv4 and IPv6 dev servers', () => {
		expect(validateApiBaseUrl('https://api.github.com/')).toBe('https://api.github.com');
		expect(() => validateApiBaseUrl('http://example.com/api')).toThrow(/HTTPS/);
		expect(() => validateApiBaseUrl('http://localhost:3000/api/v1', false)).toThrow(/HTTPS/);
		expect(() => validateApiBaseUrl('https://user:pass@api.github.com')).toThrow(/credentials/);
		expect(() => validateApiBaseUrl('https://api.github.com?foo=bar')).toThrow(/query/);
		expect(validateApiBaseUrl('http://localhost:3000/api/v1/', true)).toBe('http://localhost:3000/api/v1');
		expect(validateApiBaseUrl('http://[::1]:3000/api/v1/', true)).toBe('http://[::1]:3000/api/v1');
	});

	it('scrubs access tokens, URL-encoded tokens, and PRIVATE-TOKEN headers even past 300 characters', () => {
		const secret = 'super/secret+token=xyz987';
		const padding = 'x'.repeat(350);
		const raw = `${padding} PRIVATE-TOKEN: ${secret} encoded=${encodeURIComponent(secret)}`;
		const scrubbed = scrubSecretsFromText(raw, secret);
		expect(scrubbed).not.toContain(secret);
		expect(scrubbed).not.toContain(encodeURIComponent(secret));
		expect(scrubbed).toContain('[REDACTED]');
	});
});

describe('GitHub provider', () => {
	it('retries GET 503 transients, creates atomic batch commits, opens PRs, and fetches file history', async () => {
		const calls: RequestUrlParam[] = [];
		let userAttempts = 0;

		const transport = async (param: RequestUrlParam): Promise<RequestUrlResponse> => {
			calls.push(param);
			const method = param.method ?? 'GET';
			if (param.url.endsWith('/user')) {
				userAttempts += 1;
				if (userAttempts === 1) {
					return jsonResponse(503, { message: 'busy' });
				}
				return jsonResponse(200, { login: 'posido' }, { 'x-ratelimit-remaining': '4990' });
			}
			if (method === 'POST' && param.url.endsWith('/git/blobs')) {
				return jsonResponse(201, { sha: 'blob-123' });
			}
			if (method === 'POST' && param.url.endsWith('/git/trees')) {
				return jsonResponse(201, { sha: 'tree-456' });
			}
			if (method === 'POST' && param.url.endsWith('/git/commits')) {
				return jsonResponse(201, { sha: 'commit-789' });
			}
			if (method === 'GET' && param.url.includes('/git/ref/heads/gitweave/draft')) {
				return jsonResponse(404, { message: 'Not Found' });
			}
			if (method === 'POST' && param.url.endsWith('/git/refs')) {
				return jsonResponse(201, { ref: 'refs/heads/gitweave/draft' });
			}
			if (method === 'GET' && param.url.includes('/pulls?state=open')) {
				return jsonResponse(200, []);
			}
			if (method === 'POST' && param.url.endsWith('/pulls')) {
				return jsonResponse(201, {
					number: 42,
					html_url: 'https://github.com/posido/vault/pull/42',
					title: 'Vault sync',
					head: { ref: 'gitweave/draft' },
				});
			}
			if (method === 'GET' && param.url.includes('/commits?sha=main')) {
				return jsonResponse(200, [
					{
						sha: 'abcdef1234567890',
						html_url: 'https://github.com/posido/vault/commit/abcdef1',
						commit: {
							message: 'Update note\n\nDetails',
							author: { name: 'posido', date: '2026-12-24T07:00:00Z' },
						},
					},
				]);
			}
			return jsonResponse(404, { message: `Unhandled ${method} ${param.url}` });
		};

		const gh = new GitHubProvider({
			apiBaseUrl: 'https://api.github.com',
			token: 'tok-test-secret',
			transport,
			sleep: noSleep,
		});

		const conn = await gh.testConnection();
		expect(conn.ok).toBe(true);
		expect(conn.username).toBe('posido');
		expect(conn.rateLimitRemaining).toBe(4990);
		expect(userAttempts).toBe(2);

		const commit = await gh.commitAtomicBatch({
			owner: 'posido',
			repo: 'vault',
			baseBranch: 'main',
			targetBranch: 'gitweave/draft',
			createBranchIfMissing: true,
			baseCommitSha: 'commit-base',
			baseTreeSha: 'tree-base',
			message: 'Atomic vault update',
			changes: [{ operation: 'create', path: 'notes/a.md', content: utf8ToBytes('# Hello') }],
		});
		expect(commit.commitSha).toBe('commit-789');
		expect(commit.branchCreated).toBe(true);

		const pr = await gh.ensurePullRequest({
			owner: 'posido',
			repo: 'vault',
			headBranch: 'gitweave/draft',
			baseBranch: 'main',
			title: 'Vault sync',
			body: 'Summary',
		});
		expect(pr.number).toBe(42);
		expect(pr.created).toBe(true);

		const history = await gh.listFileHistory('posido', 'vault', 'main', 'notes/a.md', 10);
		expect(history).toHaveLength(1);
		expect(history[0]?.shortSha).toBe('abcdef1');
	});

	it('aborts on truncated GitHub recursive tree and does not retry non-idempotent POST 503', async () => {
		let postAttempts = 0;
		const transport = async (param: RequestUrlParam): Promise<RequestUrlResponse> => {
			if (param.method === 'POST') {
				postAttempts += 1;
				return jsonResponse(503, { message: 'temporary error' });
			}
			if (param.url.includes('/git/ref/heads/main')) {
				return jsonResponse(200, { object: { sha: 'commit-1' } });
			}
			if (param.url.includes('/git/commits/commit-1')) {
				return jsonResponse(200, { tree: { sha: 'tree-1' } });
			}
			if (param.url.includes('/git/trees/tree-1?recursive=1')) {
				return jsonResponse(200, { sha: 'tree-1', truncated: true, tree: [] });
			}
			return jsonResponse(404, {});
		};

		const gh = new GitHubProvider({
			apiBaseUrl: 'https://api.github.com',
			token: 'tok-test-secret',
			transport,
			sleep: noSleep,
		});

		await expect(gh.getBranchHeadTree('posido', 'vault', 'main')).rejects.toThrow(/truncated/i);
		await expect(
			gh.commitAtomicBatch({
				owner: 'posido',
				repo: 'vault',
				baseBranch: 'main',
				targetBranch: 'main',
				createBranchIfMissing: false,
				baseCommitSha: 'commit-1',
				baseTreeSha: 'tree-1',
				message: 'No retry on POST',
				changes: [{ operation: 'create', path: 'a.md', content: utf8ToBytes('a') }],
			}),
		).rejects.toThrow();
		expect(postAttempts).toBe(1);
	});
});

describe('GitLab provider', () => {
	it('sends atomic commit actions, creates draft branch MR, and reads raw revision', async () => {
		let capturedCommitBody = '';
		const transport = async (param: RequestUrlParam): Promise<RequestUrlResponse> => {
			const method = param.method ?? 'GET';
			if (method === 'GET' && param.url.includes('/repository/branches/gitweave%2Fdraft')) {
				return jsonResponse(404, { message: '404 Branch Not Found' });
			}
			if (method === 'GET' && param.url.includes('/repository/branches/main')) {
				return jsonResponse(200, { name: 'main', commit: { id: 'base-1' } });
			}
			if (method === 'POST' && param.url.endsWith('/repository/commits')) {
				capturedCommitBody = typeof param.body === 'string' ? param.body : '';
				return jsonResponse(201, { id: 'gl-commit-1' });
			}
			if (method === 'GET' && param.url.includes('/merge_requests?state=opened')) {
				return jsonResponse(200, []);
			}
			if (method === 'POST' && param.url.endsWith('/merge_requests')) {
				return jsonResponse(201, {
					iid: 7,
					web_url: 'https://gitlab.com/posido/vault/-/merge_requests/7',
					title: 'Vault MR',
					source_branch: 'gitweave/draft',
				});
			}
			if (method === 'GET' && param.url.includes('/repository/files/')) {
				return rawResponse(200, utf8ToBytes('# GitLab revision'));
			}
			return jsonResponse(404, {});
		};

		const gl = new GitLabProvider({
			apiBaseUrl: 'https://gitlab.com/api/v4',
			token: 'gl-tok',
			transport,
			sleep: noSleep,
		});

		const commit = await gl.commitAtomicBatch({
			owner: 'posido',
			repo: 'vault',
			baseBranch: 'main',
			targetBranch: 'gitweave/draft',
			createBranchIfMissing: true,
			baseCommitSha: 'base-1',
			baseTreeSha: 'base-1',
			message: 'Batch sync',
			changes: [
				{ operation: 'create', path: 'a.md', content: utf8ToBytes('hi') },
				{ operation: 'rename', path: 'c.md', previousPath: 'b.md', content: utf8ToBytes('moved') },
			],
		});
		expect(commit.commitSha).toBe('gl-commit-1');
		expect(commit.branchCreated).toBe(true);
		const parsed = JSON.parse(capturedCommitBody) as { start_branch: string; actions: Array<{ action: string }> };
		expect(parsed.start_branch).toBe('main');
		expect(parsed.actions.map((a) => a.action)).toEqual(['create', 'move']);

		const mr = await gl.ensurePullRequest({
			owner: 'posido',
			repo: 'vault',
			headBranch: 'gitweave/draft',
			baseBranch: 'main',
			title: 'Vault MR',
			body: 'Body',
		});
		expect(mr.number).toBe(7);

		const revBytes = await gl.readFileAtCommit('posido', 'vault', 'gl-commit-1', 'a.md');
		expect(bytesToUtf8(revBytes)).toBe('# GitLab revision');
	});
});

describe('Forgejo / Gitea provider', () => {
	it('uses 1.18+ atomic batch contents endpoint and falls back on older servers', async () => {
		const transportBatch = async (param: RequestUrlParam): Promise<RequestUrlResponse> => {
			if (param.method === 'GET' && param.url.includes('/branches/main')) {
				return jsonResponse(200, { name: 'main', commit: { id: 'old' } });
			}
			if (param.method === 'POST' && param.url.endsWith('/contents')) {
				return jsonResponse(201, { commit: { sha: 'fj-batch-sha', parents: [{ sha: 'old' }] } });
			}
			return jsonResponse(404, {});
		};

		const fj = new ForgejoProvider({
			apiBaseUrl: 'https://codeberg.org/api/v1',
			token: 'fj-tok',
			transport: transportBatch,
			sleep: noSleep,
		});
		const res = await fj.commitAtomicBatch({
			owner: 'posido',
			repo: 'notes',
			baseBranch: 'main',
			targetBranch: 'main',
			createBranchIfMissing: false,
			baseCommitSha: 'old',
			baseTreeSha: 'old',
			message: 'Atomic Forgejo sync',
			changes: [{ operation: 'create', path: 'hello.md', content: utf8ToBytes('hello') }],
		});
		expect(res.commitSha).toBe('fj-batch-sha');

		// Fallback server returns 405 on POST /contents
		const transportLegacy = async (param: RequestUrlParam): Promise<RequestUrlResponse> => {
			if (param.method === 'GET' && param.url.includes('/branches/main')) {
				return jsonResponse(200, { name: 'main', commit: { id: 'old' } });
			}
			if (param.method === 'POST' && param.url.endsWith('/contents')) {
				return jsonResponse(405, { message: 'Method Not Allowed' });
			}
			if (param.method === 'POST' && param.url.endsWith('/contents/hello.md')) {
				return jsonResponse(201, { commit: { sha: 'fj-legacy-sha', parents: [{ sha: 'old' }] } });
			}
			return jsonResponse(404, {});
		};

		const fjLegacy = new ForgejoProvider({
			apiBaseUrl: 'https://codeberg.org/api/v1',
			token: 'fj-tok',
			transport: transportLegacy,
			sleep: noSleep,
		});
		const fallbackRes = await fjLegacy.commitAtomicBatch({
			owner: 'posido',
			repo: 'notes',
			baseBranch: 'main',
			targetBranch: 'main',
			createBranchIfMissing: false,
			baseCommitSha: 'old',
			baseTreeSha: 'old',
			message: 'Legacy fallback',
			changes: [{ operation: 'create', path: 'hello.md', content: utf8ToBytes('hello') }],
		});
		expect(fallbackRes.commitSha).toBe('fj-legacy-sha');
	});
});
