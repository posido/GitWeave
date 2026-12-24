import type { PullRequestResult } from '../types';
import { base64ToBytes, bytesToBase64 } from '../util/encoding';
import { ForgeHttpClient, parseRateLimitRemaining, type HttpClientOptions } from './http';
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

interface ForgejoUserResponse {
	login: string;
}

interface ForgejoRepoResponse {
	name: string;
	full_name: string;
	default_branch: string;
	private: boolean;
	owner: { login: string };
}

interface ForgejoBranchResponse {
	name: string;
	commit: { id: string };
}

interface ForgejoTreeResponse {
	sha: string;
	truncated?: boolean;
	tree?: Array<{
		path: string;
		sha: string;
		size?: number;
		type: string;
	}> | null;
}

interface ForgejoBlobResponse {
	content?: string;
}

interface ForgejoCommitResponse {
	commit: { sha: string };
}

interface ForgejoPullResponse {
	number: number;
	html_url: string;
	title: string;
	head: { ref: string };
	base: { ref: string };
}

interface ForgejoCommitListItem {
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

export class ForgejoProvider implements GitForgeProvider {
	readonly kind = 'forgejo' as const;
	private readonly http: ForgeHttpClient;
	private readonly authHeaders: Record<string, string>;

	constructor(options: HttpClientOptions) {
		this.http = new ForgeHttpClient(options);
		this.authHeaders = {
			Authorization: `token ${options.token}`,
			Accept: 'application/json',
		};
	}

	async testConnection(): Promise<ConnectionTestResult> {
		const res = await this.http.request<ForgejoUserResponse>({
			method: 'GET',
			path: '/user',
			headers: this.authHeaders,
		});
		return {
			ok: true,
			username: res.json.login,
			rateLimitRemaining: parseRateLimitRemaining(res.headers),
			message: `Connected to Forgejo/Gitea as ${res.json.login}.`,
		};
	}

	async listRepositories(): Promise<RemoteRepository[]> {
		const res = await this.http.request<ForgejoRepoResponse[]>({
			method: 'GET',
			path: '/user/repos?limit=100',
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
		const res = await this.http.request<ForgejoBranchResponse[]>({
			method: 'GET',
			path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches?limit=100`,
			headers: this.authHeaders,
		});
		return res.json.map((branch) => branch.name);
	}

	async getBranchHeadTree(owner: string, repo: string, branch: string): Promise<RemoteBranchTree> {
		const encOwner = encodeURIComponent(owner);
		const encRepo = encodeURIComponent(repo);

		const branchRes = await this.http.request<ForgejoBranchResponse>({
			method: 'GET',
			path: `/repos/${encOwner}/${encRepo}/branches/${encodePathSegments(branch)}`,
			headers: this.authHeaders,
			allowStatuses: [404],
		});

		if (branchRes.status === 404) {
			return {
				branch,
				commitSha: null,
				treeSha: null,
				entries: [],
				isEmptyRepo: true,
			};
		}

		const commitSha = branchRes.json.commit.id;
		const treeRes = await this.http.request<ForgejoTreeResponse>({
			method: 'GET',
			path: `/repos/${encOwner}/${encRepo}/git/trees/${encodeURIComponent(commitSha)}?recursive=1`,
			headers: this.authHeaders,
		});

		if (treeRes.json.truncated) {
			throw new Error(
				`Forgejo truncated the recursive tree for ${owner}/${repo}@${branch}; aborting to prevent accidental deletions.`,
			);
		}

		const entries: RemoteTreeEntry[] = [];
		const rawTree = Array.isArray(treeRes.json.tree) ? treeRes.json.tree : [];
		for (const item of rawTree) {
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
			treeSha: treeRes.json.sha,
			entries,
			isEmptyRepo: false,
		};
	}

	async readBlob(owner: string, repo: string, blobSha: string): Promise<Uint8Array> {
		const res = await this.http.request<ForgejoBlobResponse>({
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

		let branchCreated = false;
		let newBranch: string | undefined;
		if (params.createBranchIfMissing && params.targetBranch !== params.baseBranch) {
			const existing = await this.http.request({
				method: 'GET',
				path: `/repos/${encOwner}/${encRepo}/branches/${encodePathSegments(params.targetBranch)}`,
				headers: this.authHeaders,
				allowStatuses: [404],
			});
			if (existing.status === 404) {
				newBranch = params.targetBranch;
				branchCreated = true;
			}
		}

		const files = params.changes.map((change) => {
			if (change.operation === 'delete') {
				return {
					operation: 'delete',
					path: change.path,
					sha: change.existingSha ?? '',
				};
			}
			if (change.operation === 'rename' && change.previousPath) {
				return {
					operation: 'update',
					path: change.path,
					from_path: change.previousPath,
					sha: change.existingSha ?? '',
					content: change.content ? bytesToBase64(change.content) : '',
				};
			}
			if (!change.content) {
				throw new Error(`Missing blob content for "${change.path}".`);
			}
			return {
				operation: change.operation === 'create' ? 'create' : 'update',
				path: change.path,
				...(change.existingSha ? { sha: change.existingSha } : {}),
				content: bytesToBase64(change.content),
			};
		});

		// Forgejo / Gitea 1.18+ atomic batch contents API
		const batchRes = await this.http.request<ForgejoCommitResponse>({
			method: 'POST',
			path: `/repos/${encOwner}/${encRepo}/contents`,
			headers: this.authHeaders,
			body: {
				branch: newBranch ? params.baseBranch : params.targetBranch,
				...(newBranch ? { new_branch: newBranch } : {}),
				message: params.message,
				files,
			},
			allowStatuses: [404, 405],
		});

		if (batchRes.status !== 404 && batchRes.status !== 405) {
			return {
				commitSha: batchRes.json.commit.sha,
				branch: params.targetBranch,
				branchCreated,
			};
		}

		// Graceful fallback for older Gitea < 1.18 servers
		let lastCommitSha = params.baseCommitSha ?? '';
		let branchArg = newBranch ? params.baseBranch : params.targetBranch;
		let pendingNewBranch = newBranch;

		for (const change of params.changes) {
			const fileEndpoint = `/repos/${encOwner}/${encRepo}/contents/${encodePathSegments(change.path)}`;
			if (change.operation === 'delete') {
				const delRes = await this.http.request<ForgejoCommitResponse>({
					method: 'DELETE',
					path: fileEndpoint,
					headers: this.authHeaders,
					body: {
						branch: branchArg,
						...(pendingNewBranch ? { new_branch: pendingNewBranch } : {}),
						message: params.message,
						sha: change.existingSha ?? '',
					},
				});
				lastCommitSha = delRes.json.commit.sha;
			} else {
				const method = change.operation === 'create' ? 'POST' : 'PUT';
				const putRes = await this.http.request<ForgejoCommitResponse>({
					method,
					path: fileEndpoint,
					headers: this.authHeaders,
					body: {
						branch: branchArg,
						...(pendingNewBranch ? { new_branch: pendingNewBranch } : {}),
						message: params.message,
						content: change.content ? bytesToBase64(change.content) : '',
						...(change.existingSha ? { sha: change.existingSha } : {}),
						...(change.previousPath ? { from_path: change.previousPath } : {}),
					},
				});
				lastCommitSha = putRes.json.commit.sha;
			}
			if (pendingNewBranch) {
				branchArg = pendingNewBranch;
				pendingNewBranch = undefined;
			}
		}

		return {
			commitSha: lastCommitSha,
			branch: params.targetBranch,
			branchCreated,
		};
	}

	async ensurePullRequest(params: EnsurePullRequestParams): Promise<PullRequestResult> {
		const encOwner = encodeURIComponent(params.owner);
		const encRepo = encodeURIComponent(params.repo);
		const existing = await this.http.request<ForgejoPullResponse[]>({
			method: 'GET',
			path: `/repos/${encOwner}/${encRepo}/pulls?state=open&limit=50`,
			headers: this.authHeaders,
		});

		const openPr = existing.json.find(
			(pr) => pr.head.ref === params.headBranch && pr.base.ref === params.baseBranch,
		);
		if (openPr) {
			const updated = await this.http.request<ForgejoPullResponse>({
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

		const created = await this.http.request<ForgejoPullResponse>({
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
		const query = `sha=${encodeURIComponent(branch)}&path=${encodeURIComponent(remotePath)}&limit=${limit}`;
		const res = await this.http.request<ForgejoCommitListItem[]>({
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
		const res = await this.http.request({
			method: 'GET',
			path: `/repos/${encOwner}/${encRepo}/raw/${encodePathSegments(remotePath)}?ref=${encodeURIComponent(commitSha)}`,
			headers: this.authHeaders,
			acceptRaw: true,
		});
		return new Uint8Array(res.arrayBuffer);
	}
}
