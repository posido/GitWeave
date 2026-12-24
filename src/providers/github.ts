import type { PullRequestResult } from '../types';
import { base64ToBytes, bytesToBase64 } from '../util/encoding';
import { ForgeHttpClient, ForgeHttpError, parseRateLimitRemaining, type HttpClientOptions } from './http';
import type {
	AtomicCommitRequest,
	AtomicCommitResult,
	ConnectionTestResult,
	EnsurePullRequestParams,
	FileCommitEntry,
	GitForgeProvider,
	RemoteBranchTree,
	RemoteRepository,
	RemoteTreeEntry,
} from './provider';

interface GitHubUserResponse {
	login: string;
}

interface GitHubRepoResponse {
	name: string;
	full_name: string;
	default_branch: string;
	private: boolean;
	owner: { login: string };
}

interface GitHubBranchResponse {
	name: string;
}

interface GitHubRefItem {
	ref?: string;
	object: { sha: string };
}

interface GitHubCommitResponse {
	sha: string;
	tree: { sha: string };
}

interface GitHubTreeResponse {
	sha: string;
	truncated?: boolean;
	tree: Array<{
		path: string;
		sha: string;
		size?: number;
		type: string;
	}>;
}

interface GitHubBlobResponse {
	sha: string;
	content?: string;
	encoding?: string;
}

interface GitHubContentPutResponse {
	commit: { sha: string; tree?: { sha: string } };
}

interface GitHubContentGetResponse {
	sha?: string;
	content?: string;
	encoding?: string;
	type?: string;
}

interface GitHubPullResponse {
	number: number;
	html_url: string;
	title: string;
	head: { ref: string };
}

interface GitHubCommitListItem {
	sha: string;
	html_url: string;
	commit: {
		message: string;
		author?: { name?: string; date?: string };
	};
}

function encodePathSegments(path: string): string {
	return path.split('/').map((seg) => encodeURIComponent(seg)).join('/');
}

function extractExactRef(data: GitHubRefItem | GitHubRefItem[] | undefined, branch: string): GitHubRefItem | null {
	if (!data) {
		return null;
	}
	const expectedRef = `refs/heads/${branch}`;
	if (Array.isArray(data)) {
		return data.find((item) => item.ref === expectedRef) ?? null;
	}
	if (data.ref && data.ref !== expectedRef) {
		return null;
	}
	return data.object?.sha ? data : null;
}

export class GitHubProvider implements GitForgeProvider {
	readonly kind = 'github' as const;
	private readonly http: ForgeHttpClient;
	private readonly authHeaders: Record<string, string>;

	constructor(options: HttpClientOptions) {
		this.http = new ForgeHttpClient(options);
		this.authHeaders = {
			Authorization: `Bearer ${options.token}`,
			Accept: 'application/vnd.github+json',
			'X-GitHub-Api-Version': '2022-11-28',
		};
	}

	async testConnection(): Promise<ConnectionTestResult> {
		const res = await this.http.request<GitHubUserResponse>({
			method: 'GET',
			path: '/user',
			headers: this.authHeaders,
		});
		return {
			ok: true,
			username: res.json.login,
			rateLimitRemaining: parseRateLimitRemaining(res.headers),
			message: `Connected to GitHub as ${res.json.login}.`,
		};
	}

	async listRepositories(): Promise<RemoteRepository[]> {
		const res = await this.http.request<GitHubRepoResponse[]>({
			method: 'GET',
			path: '/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member',
			headers: this.authHeaders,
		});
		return res.json.map((repo) => ({
			owner: repo.owner.login,
			name: repo.name,
			fullName: repo.full_name,
			defaultBranch: repo.default_branch,
			isPrivate: repo.private,
		}));
	}

	async listBranches(owner: string, repo: string): Promise<string[]> {
		const res = await this.http.request<GitHubBranchResponse[]>({
			method: 'GET',
			path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches?per_page=100`,
			headers: this.authHeaders,
		});
		return res.json.map((branch) => branch.name);
	}

	async getBranchHeadTree(owner: string, repo: string, branch: string): Promise<RemoteBranchTree> {
		const encOwner = encodeURIComponent(owner);
		const encRepo = encodeURIComponent(repo);
		const encBranch = encodePathSegments(branch);

		const refRes = await this.http.request<GitHubRefItem | GitHubRefItem[]>({
			method: 'GET',
			path: `/repos/${encOwner}/${encRepo}/git/ref/heads/${encBranch}`,
			headers: this.authHeaders,
			allowStatuses: [404, 409],
		});

		if (refRes.status === 409) {
			return {
				branch,
				commitSha: null,
				treeSha: null,
				entries: [],
				isEmptyRepo: true,
			};
		}

		const exactRef = refRes.status === 404 ? null : extractExactRef(refRes.json, branch);
		if (!exactRef) {
			// Distinguish an empty repository from a missing branch name on an existing repository.
			const commitsCheck = await this.http.request<GitHubCommitListItem[]>({
				method: 'GET',
				path: `/repos/${encOwner}/${encRepo}/commits?per_page=1`,
				headers: this.authHeaders,
				allowStatuses: [404, 409],
			});
			const isEmptyRepo =
				commitsCheck.status === 409 ||
				(commitsCheck.status === 200 && Array.isArray(commitsCheck.json) && commitsCheck.json.length === 0);
			return {
				branch,
				commitSha: null,
				treeSha: null,
				entries: [],
				isEmptyRepo,
			};
		}

		const commitSha = exactRef.object.sha;
		const commitRes = await this.http.request<GitHubCommitResponse>({
			method: 'GET',
			path: `/repos/${encOwner}/${encRepo}/git/commits/${encodeURIComponent(commitSha)}`,
			headers: this.authHeaders,
		});
		const treeSha = commitRes.json.tree.sha;

		const treeRes = await this.http.request<GitHubTreeResponse>({
			method: 'GET',
			path: `/repos/${encOwner}/${encRepo}/git/trees/${encodeURIComponent(treeSha)}?recursive=1`,
			headers: this.authHeaders,
		});

		if (treeRes.json.truncated) {
			throw new Error(
				`GitHub truncated the recursive tree for ${owner}/${repo}@${branch}. Sync a smaller subfolder or split the repository to prevent accidental deletions.`,
			);
		}

		const entries: RemoteTreeEntry[] = [];
		for (const item of treeRes.json.tree) {
			if (item.type === 'blob') {
				entries.push({
					path: item.path,
					sha: item.sha,
					size: item.size ?? 0,
					type: 'blob',
				});
			}
		}

		return {
			branch,
			commitSha,
			treeSha,
			entries,
			isEmptyRepo: false,
		};
	}

	async readBlob(owner: string, repo: string, blobSha: string): Promise<Uint8Array> {
		const res = await this.http.request<GitHubBlobResponse>({
			method: 'GET',
			path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs/${encodeURIComponent(blobSha)}`,
			headers: this.authHeaders,
		});
		if (!res.json.content) {
			return new Uint8Array();
		}
		return base64ToBytes(res.json.content);
	}

	async commitAtomicBatch(params: AtomicCommitRequest): Promise<AtomicCommitResult> {
		const encOwner = encodeURIComponent(params.owner);
		const encRepo = encodeURIComponent(params.repo);
		let parentCommitSha = params.baseCommitSha;
		let parentTreeSha = params.baseTreeSha;
		let remainingChanges = [...params.changes];

		if (!parentCommitSha) {
			const firstCreate = remainingChanges.find(
				(c) => (c.operation === 'create' || c.operation === 'update') && c.content,
			);
			if (!firstCreate || !firstCreate.content) {
				throw new Error('Cannot initialize an empty GitHub repository without at least one created file.');
			}
			const putRes = await this.http.request<GitHubContentPutResponse>({
				method: 'PUT',
				path: `/repos/${encOwner}/${encRepo}/contents/${encodePathSegments(firstCreate.path)}`,
				headers: this.authHeaders,
				body: {
					message: remainingChanges.length === 1 ? params.message : `Initialize ${params.targetBranch}`,
					content: bytesToBase64(firstCreate.content),
					branch: params.targetBranch,
				},
			});
			parentCommitSha = putRes.json.commit.sha;
			parentTreeSha = putRes.json.commit.tree?.sha ?? null;
			remainingChanges = remainingChanges.filter((item) => item !== firstCreate);
			if (remainingChanges.length === 0) {
				return {
					commitSha: parentCommitSha,
					branch: params.targetBranch,
					branchCreated: true,
				};
			}
			if (!parentTreeSha) {
				const commitInfo = await this.http.request<GitHubCommitResponse>({
					method: 'GET',
					path: `/repos/${encOwner}/${encRepo}/git/commits/${encodeURIComponent(parentCommitSha)}`,
					headers: this.authHeaders,
				});
				parentTreeSha = commitInfo.json.tree.sha;
			}
		}

		const treeEntries: Array<{ path: string; mode: string; type: 'blob'; sha: string | null }> = [];
		for (const change of remainingChanges) {
			if (change.operation === 'delete') {
				treeEntries.push({
					path: change.path,
					mode: '100644',
					type: 'blob',
					sha: null,
				});
				continue;
			}

			if (change.operation === 'rename' && change.previousPath) {
				treeEntries.push({
					path: change.previousPath,
					mode: '100644',
					type: 'blob',
					sha: null,
				});
			}

			if (!change.content) {
				throw new Error(`Missing blob content for "${change.path}".`);
			}
			const blobRes = await this.http.request<{ sha: string }>({
				method: 'POST',
				path: `/repos/${encOwner}/${encRepo}/git/blobs`,
				headers: this.authHeaders,
				body: {
					content: bytesToBase64(change.content),
					encoding: 'base64',
				},
			});
			treeEntries.push({
				path: change.path,
				mode: '100644',
				type: 'blob',
				sha: blobRes.json.sha,
			});
		}

		const newTreeRes = await this.http.request<{ sha: string }>({
			method: 'POST',
			path: `/repos/${encOwner}/${encRepo}/git/trees`,
			headers: this.authHeaders,
			body: {
				...(parentTreeSha ? { base_tree: parentTreeSha } : {}),
				tree: treeEntries,
			},
		});

		const newCommitRes = await this.http.request<{ sha: string }>({
			method: 'POST',
			path: `/repos/${encOwner}/${encRepo}/git/commits`,
			headers: this.authHeaders,
			body: {
				message: params.message,
				tree: newTreeRes.json.sha,
				parents: [parentCommitSha],
			},
		});

		const newCommitSha = newCommitRes.json.sha;
		const refPath = `/repos/${encOwner}/${encRepo}/git/refs/heads/${encodePathSegments(params.targetBranch)}`;

		const existingRefRes = await this.http.request<GitHubRefItem | GitHubRefItem[]>({
			method: 'GET',
			path: `/repos/${encOwner}/${encRepo}/git/ref/heads/${encodePathSegments(params.targetBranch)}`,
			headers: this.authHeaders,
			allowStatuses: [404],
		});
		const existingRef = existingRefRes.status === 404 ? null : extractExactRef(existingRefRes.json, params.targetBranch);

		let branchCreated = false;
		if (!existingRef) {
			if (!params.createBranchIfMissing) {
				throw new ForgeHttpError(404, refPath, `Branch "${params.targetBranch}" does not exist.`);
			}
			await this.http.request({
				method: 'POST',
				path: `/repos/${encOwner}/${encRepo}/git/refs`,
				headers: this.authHeaders,
				body: {
					ref: `refs/heads/${params.targetBranch}`,
					sha: newCommitSha,
				},
			});
			branchCreated = true;
		} else {
			await this.http.request({
				method: 'PATCH',
				path: refPath,
				headers: this.authHeaders,
				body: {
					sha: newCommitSha,
					force: false,
				},
			});
		}

		return {
			commitSha: newCommitSha,
			branch: params.targetBranch,
			branchCreated,
		};
	}

	async ensurePullRequest(params: EnsurePullRequestParams): Promise<PullRequestResult> {
		const encOwner = encodeURIComponent(params.owner);
		const encRepo = encodeURIComponent(params.repo);
		const headQuery = encodeURIComponent(`${params.owner}:${params.headBranch}`);
		const baseQuery = encodeURIComponent(params.baseBranch);

		const existing = await this.http.request<GitHubPullResponse[]>({
			method: 'GET',
			path: `/repos/${encOwner}/${encRepo}/pulls?state=open&head=${headQuery}&base=${baseQuery}`,
			headers: this.authHeaders,
		});

		const openPr = existing.json[0];
		if (openPr) {
			const updated = await this.http.request<GitHubPullResponse>({
				method: 'PATCH',
				path: `/repos/${encOwner}/${encRepo}/pulls/${openPr.number}`,
				headers: this.authHeaders,
				body: {
					title: params.title,
					body: params.body,
				},
			});
			return {
				number: updated.json.number,
				url: updated.json.html_url,
				title: updated.json.title,
				branch: params.headBranch,
				created: false,
			};
		}

		const created = await this.http.request<GitHubPullResponse>({
			method: 'POST',
			path: `/repos/${encOwner}/${encRepo}/pulls`,
			headers: this.authHeaders,
			body: {
				title: params.title,
				body: params.body,
				head: params.headBranch,
				base: params.baseBranch,
			},
		});

		return {
			number: created.json.number,
			url: created.json.html_url,
			title: created.json.title,
			branch: params.headBranch,
			created: true,
		};
	}

	async listFileHistory(
		owner: string,
		repo: string,
		branch: string,
		remotePath: string,
		limit = 20,
	): Promise<FileCommitEntry[]> {
		const encOwner = encodeURIComponent(owner);
		const encRepo = encodeURIComponent(repo);
		const query = `sha=${encodeURIComponent(branch)}&path=${encodeURIComponent(remotePath)}&per_page=${limit}`;
		const res = await this.http.request<GitHubCommitListItem[]>({
			method: 'GET',
			path: `/repos/${encOwner}/${encRepo}/commits?${query}`,
			headers: this.authHeaders,
		});
		return res.json.map((item) => ({
			sha: item.sha,
			shortSha: item.sha.slice(0, 7),
			message: (item.commit.message.split('\n')[0] ?? '').trim(),
			authorName: item.commit.author?.name ?? 'Unknown',
			dateIso: item.commit.author?.date ?? '',
			url: item.html_url,
		}));
	}

	async readFileAtCommit(
		owner: string,
		repo: string,
		commitSha: string,
		remotePath: string,
	): Promise<Uint8Array> {
		const encOwner = encodeURIComponent(owner);
		const encRepo = encodeURIComponent(repo);
		const res = await this.http.request<GitHubContentGetResponse | GitHubContentGetResponse[]>({
			method: 'GET',
			path: `/repos/${encOwner}/${encRepo}/contents/${encodePathSegments(remotePath)}?ref=${encodeURIComponent(commitSha)}`,
			headers: this.authHeaders,
		});
		if (Array.isArray(res.json)) {
			throw new Error(`Expected file content at "${remotePath}" (${commitSha}), but found a directory.`);
		}
		if (res.json.content && res.json.encoding === 'base64') {
			return base64ToBytes(res.json.content);
		}
		if (!res.json.sha) {
			throw new Error(`Remote file "${remotePath}" at commit ${commitSha} has no blob SHA.`);
		}
		return this.readBlob(owner, repo, res.json.sha);
	}
}
