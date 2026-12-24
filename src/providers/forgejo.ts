import type { PullRequestResult } from '../types';
import { base64ToBytes, bytesToBase64 } from '../util/encoding';
import { ForgeHttpClient, parseRateLimitRemaining, type HttpClientOptions } from './http';
import {
	validateRepositoryName,
	type AtomicCommitRequest,
	type AtomicCommitResult,
	type BranchCommitDetail,
	type CommitFileChange,
	type ConnectionTestResult,
	type CreateIssueParams,
	type CreateRepositoryParams,
	type EnsurePullRequestParams,
	type FileCommitEntry,
	type GitForgeProvider,
	type NoteShareResult,
	type RemoteBranchTree,
	type RemoteIssue,
	type RemoteRepository,
	type RemoteTreeEntry,
	type UpsertNoteShareParams,
} from './provider';

interface ForgejoUserResponse {
	login: string;
}

interface ForgejoRepoResponse {
	name: string;
	full_name: string;
	default_branch?: string;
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
	author?: { login?: string } | null;
	verification?: { verified?: boolean; reason?: string } | null;
	files?: Array<{ filename: string; status?: string }> | null;
	commit: {
		message: string;
		author?: { name?: string; date?: string };
		verification?: { verified?: boolean; reason?: string } | null;
	};
}

interface ForgejoIssueResponse {
	number: number;
	title: string;
	body?: string | null;
	state: string;
	html_url: string;
	updated_at?: string;
	user?: { login?: string } | null;
	labels?: Array<{ name?: string }>;
}

function encodePathSegments(path: string): string {
	return path.split('/').map((seg) => encodeURIComponent(seg)).join('/');
}

function mapForgejoCommit(item: ForgejoCommitListItem): FileCommitEntry {
	const verification = item.verification ?? item.commit.verification;
	return {
		sha: item.sha,
		shortSha: item.sha.slice(0, 7),
		message: (item.commit.message.split('\n')[0] ?? '').trim(),
		authorName: item.commit.author?.name ?? item.author?.login ?? 'Unknown',
		authorUsername: item.author?.login,
		dateIso: item.commit.author?.date ?? '',
		url: item.html_url,
		verified: verification?.verified === true,
		verificationReason: verification?.reason,
	};
}

function mapForgejoFileStatus(status?: string): CommitFileChange['status'] {
	switch (status) {
		case 'added':
			return 'added';
		case 'removed':
		case 'deleted':
			return 'removed';
		case 'renamed':
			return 'renamed';
		default:
			return 'modified';
	}
}

function mapForgejoIssue(item: ForgejoIssueResponse): RemoteIssue {
	return {
		number: item.number,
		title: item.title,
		body: item.body ?? '',
		state: item.state === 'closed' ? 'closed' : 'open',
		labels: (item.labels ?? []).map((l) => l.name ?? '').filter((n) => n.length > 0),
		url: item.html_url,
		author: item.user?.login ?? 'Unknown',
		updatedAt: item.updated_at ?? '',
	};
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
			defaultBranch: repo.default_branch || 'main',
			isPrivate: Boolean(repo.private),
		}));
	}

	async getRepositoryInfo(owner: string, repo: string): Promise<RemoteRepository> {
		const res = await this.http.request<ForgejoRepoResponse>({
			method: 'GET',
			path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
			headers: this.authHeaders,
		});
		return {
			owner: res.json.owner.login,
			name: res.json.name,
			fullName: res.json.full_name,
			defaultBranch: res.json.default_branch || 'main',
			isPrivate: Boolean(res.json.private),
		};
	}

	async createRepository(params: CreateRepositoryParams): Promise<RemoteRepository> {
		const safeName = validateRepositoryName(params.name);
		const isPrivate = params.isPrivate ?? true;
		const trimmedOwner = params.owner?.trim() ?? '';
		let useOrg = false;
		if (trimmedOwner.length > 0) {
			const me = await this.http.request<ForgejoUserResponse>({
				method: 'GET',
				path: '/user',
				headers: this.authHeaders,
			});
			useOrg = trimmedOwner.toLowerCase() !== me.json.login.toLowerCase();
		}
		const endpoint = useOrg ? `/orgs/${encodeURIComponent(trimmedOwner)}/repos` : '/user/repos';

		const created = await this.http.request<ForgejoRepoResponse>({
			method: 'POST',
			path: endpoint,
			headers: this.authHeaders,
			body: {
				name: safeName,
				description: params.description?.trim() ?? '',
				private: isPrivate,
				auto_init: true,
				default_branch: 'main',
			},
		});
		return {
			owner: created.json.owner.login,
			name: created.json.name,
			fullName: created.json.full_name,
			defaultBranch: created.json.default_branch || 'main',
			isPrivate: Boolean(created.json.private),
		};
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
		return res.json.map(mapForgejoCommit);
	}

	async listRecentBranchCommits(
		owner: string,
		repo: string,
		branch: string,
		options: { remotePath?: string; sinceIso?: string; limit?: number; includeFiles?: boolean } = {},
	): Promise<BranchCommitDetail[]> {
		const encOwner = encodeURIComponent(owner);
		const encRepo = encodeURIComponent(repo);
		const limit = Math.min(50, Math.max(1, options.limit ?? 20));
		const queryParts = [`sha=${encodeURIComponent(branch)}`, `limit=${limit}`];
		if (options.remotePath) {
			queryParts.push(`path=${encodeURIComponent(options.remotePath)}`);
		}
		if (options.includeFiles === false) {
			queryParts.push('files=false');
		}
		const res = await this.http.request<ForgejoCommitListItem[]>({
			method: 'GET',
			path: `/repos/${encOwner}/${encRepo}/commits?${queryParts.join('&')}`,
			headers: this.authHeaders,
			allowStatuses: [404, 409],
		});
		if (res.status === 404 || res.status === 409 || !Array.isArray(res.json)) {
			return [];
		}

		const sinceMs = options.sinceIso ? Date.parse(options.sinceIso) : Number.NaN;
		const includeFiles = options.includeFiles ?? true;
		const out: BranchCommitDetail[] = [];
		for (const item of res.json) {
			const base = mapForgejoCommit(item);
			if (Number.isFinite(sinceMs) && base.dateIso) {
				const commitMs = Date.parse(base.dateIso);
				if (Number.isFinite(commitMs) && commitMs < sinceMs) {
					continue;
				}
			}
			const files: CommitFileChange[] = includeFiles
				? (item.files ?? []).map((f) => ({
					path: f.filename,
					status: mapForgejoFileStatus(f.status),
				}))
				: [];
			out.push({ ...base, files });
		}
		return out;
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

	upsertNoteShare(_params: UpsertNoteShareParams): Promise<NoteShareResult> {
		return Promise.reject(
			new Error(
				'Forgejo/Gitea REST v1 does not expose standalone gists or snippets. Select a GitHub or GitLab account to share individual notes.',
			),
		);
	}

	async listIssues(
		owner: string,
		repo: string,
		state: 'open' | 'closed' | 'all' = 'open',
		limit = 50,
	): Promise<RemoteIssue[]> {
		const encOwner = encodeURIComponent(owner);
		const encRepo = encodeURIComponent(repo);
		const res = await this.http.request<ForgejoIssueResponse[]>({
			method: 'GET',
			path: `/repos/${encOwner}/${encRepo}/issues?type=issues&state=${encodeURIComponent(state)}&limit=${Math.min(100, Math.max(1, limit))}`,
			headers: this.authHeaders,
		});
		return res.json.map(mapForgejoIssue);
	}

	async createIssue(owner: string, repo: string, params: CreateIssueParams): Promise<RemoteIssue> {
		const encOwner = encodeURIComponent(owner);
		const encRepo = encodeURIComponent(repo);
		const res = await this.http.request<ForgejoIssueResponse>({
			method: 'POST',
			path: `/repos/${encOwner}/${encRepo}/issues`,
			headers: this.authHeaders,
			body: {
				title: params.title,
				body: params.body,
			},
		});
		return mapForgejoIssue(res.json);
	}

	async updateIssueState(
		owner: string,
		repo: string,
		issueNumber: number,
		state: 'open' | 'closed',
	): Promise<RemoteIssue> {
		const encOwner = encodeURIComponent(owner);
		const encRepo = encodeURIComponent(repo);
		const res = await this.http.request<ForgejoIssueResponse>({
			method: 'PATCH',
			path: `/repos/${encOwner}/${encRepo}/issues/${issueNumber}`,
			headers: this.authHeaders,
			body: { state },
		});
		return mapForgejoIssue(res.json);
	}
}
