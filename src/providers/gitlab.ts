import type { PullRequestResult } from '../types';
import { bytesToBase64 } from '../util/encoding';
import {
	ForgeHttpClient,
	getHeaderCaseInsensitive,
	parseRateLimitRemaining,
	type HttpClientOptions,
} from './http';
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

interface GitLabUserResponse {
	username: string;
}

interface GitLabProjectResponse {
	path: string;
	path_with_namespace: string;
	default_branch: string | null;
	visibility: string;
	namespace: { full_path: string };
}

interface GitLabBranchResponse {
	name: string;
	commit: { id: string };
}

interface GitLabTreeItem {
	id: string;
	path: string;
	type: string;
}

interface GitLabCommitResponse {
	id: string;
	short_id?: string;
	title?: string;
	author_name?: string;
	committed_date?: string;
	web_url?: string;
}

interface GitLabMergeRequestResponse {
	iid: number;
	web_url: string;
	title: string;
	source_branch: string;
}

const MAX_GITLAB_TREE_PAGES = 200;

function encodeProjectId(owner: string, repo: string): string {
	return encodeURIComponent(`${owner}/${repo}`);
}

export class GitLabProvider implements GitForgeProvider {
	readonly kind = 'gitlab' as const;
	private readonly http: ForgeHttpClient;
	private readonly authHeaders: Record<string, string>;

	constructor(options: HttpClientOptions) {
		this.http = new ForgeHttpClient(options);
		this.authHeaders = {
			'PRIVATE-TOKEN': options.token,
			Accept: 'application/json',
		};
	}

	async testConnection(): Promise<ConnectionTestResult> {
		const res = await this.http.request<GitLabUserResponse>({
			method: 'GET',
			path: '/user',
			headers: this.authHeaders,
		});
		return {
			ok: true,
			username: res.json.username,
			rateLimitRemaining: parseRateLimitRemaining(res.headers),
			message: `Connected to GitLab as ${res.json.username}.`,
		};
	}

	async listRepositories(): Promise<RemoteRepository[]> {
		const res = await this.http.request<GitLabProjectResponse[]>({
			method: 'GET',
			path: '/projects?membership=true&min_access_level=30&per_page=100&order_by=updated_at',
			headers: this.authHeaders,
		});
		return res.json.map((proj) => ({
			owner: proj.namespace.full_path,
			name: proj.path,
			fullName: proj.path_with_namespace,
			defaultBranch: proj.default_branch ?? 'main',
			isPrivate: proj.visibility !== 'public',
		}));
	}

	async listBranches(owner: string, repo: string): Promise<string[]> {
		const projectId = encodeProjectId(owner, repo);
		const res = await this.http.request<GitLabBranchResponse[]>({
			method: 'GET',
			path: `/projects/${projectId}/repository/branches?per_page=100`,
			headers: this.authHeaders,
		});
		return res.json.map((b) => b.name);
	}

	async getBranchHeadTree(owner: string, repo: string, branch: string): Promise<RemoteBranchTree> {
		const projectId = encodeProjectId(owner, repo);
		const branchRes = await this.http.request<GitLabBranchResponse>({
			method: 'GET',
			path: `/projects/${projectId}/repository/branches/${encodeURIComponent(branch)}`,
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

		// Pin pagination to immutable commit SHA to avoid torn reads if commits arrive mid-sync.
		const pinnedCommitSha = branchRes.json.commit.id;
		const entries: RemoteTreeEntry[] = [];
		let page = 1;
		while (page <= MAX_GITLAB_TREE_PAGES) {
			const treeRes = await this.http.request<GitLabTreeItem[]>({
				method: 'GET',
				path: `/projects/${projectId}/repository/tree?ref=${encodeURIComponent(pinnedCommitSha)}&recursive=true&per_page=100&page=${page}`,
				headers: this.authHeaders,
			});
			for (const item of treeRes.json) {
				if (item.type === 'blob') {
					entries.push({
						path: item.path,
						sha: item.id,
						size: 0,
						type: 'blob',
					});
				}
			}
			const nextPageHeader = getHeaderCaseInsensitive(treeRes.headers, 'x-next-page') ?? '';
			if (!nextPageHeader) {
				break;
			}
			const parsedNext = Number.parseInt(nextPageHeader, 10);
			if (!Number.isFinite(parsedNext) || parsedNext <= page) {
				break;
			}
			if (parsedNext > MAX_GITLAB_TREE_PAGES) {
				throw new Error(
					`GitLab repository tree for ${owner}/${repo}@${branch} exceeded ${MAX_GITLAB_TREE_PAGES * 100} items; aborting to prevent accidental deletions.`,
				);
			}
			page = parsedNext;
		}

		return {
			branch,
			commitSha: pinnedCommitSha,
			treeSha: pinnedCommitSha,
			entries,
			isEmptyRepo: false,
		};
	}

	async readBlob(owner: string, repo: string, blobSha: string): Promise<Uint8Array> {
		const projectId = encodeProjectId(owner, repo);
		const res = await this.http.request({
			method: 'GET',
			path: `/projects/${projectId}/repository/blobs/${encodeURIComponent(blobSha)}/raw`,
			headers: this.authHeaders,
			acceptRaw: true,
		});
		return new Uint8Array(res.arrayBuffer);
	}

	async commitAtomicBatch(params: AtomicCommitRequest): Promise<AtomicCommitResult> {
		const projectId = encodeProjectId(params.owner, params.repo);
		let branchCreated = false;
		let startBranch: string | undefined;

		if (params.createBranchIfMissing && params.targetBranch !== params.baseBranch) {
			const check = await this.http.request({
				method: 'GET',
				path: `/projects/${projectId}/repository/branches/${encodeURIComponent(params.targetBranch)}`,
				headers: this.authHeaders,
				allowStatuses: [404],
			});
			if (check.status === 404) {
				startBranch = params.baseBranch;
				branchCreated = true;
			}
		}

		const actions = params.changes.map((change) => {
			if (change.operation === 'delete') {
				return {
					action: 'delete',
					file_path: change.path,
				};
			}
			if (change.operation === 'rename' && change.previousPath) {
				return {
					action: 'move',
					file_path: change.path,
					previous_path: change.previousPath,
					...(change.content ? { content: bytesToBase64(change.content), encoding: 'base64' } : {}),
				};
			}
			if (!change.content) {
				throw new Error(`Missing blob content for "${change.path}".`);
			}
			return {
				action: change.operation === 'create' ? 'create' : 'update',
				file_path: change.path,
				content: bytesToBase64(change.content),
				encoding: 'base64',
			};
		});

		const commitRes = await this.http.request<GitLabCommitResponse>({
			method: 'POST',
			path: `/projects/${projectId}/repository/commits`,
			headers: this.authHeaders,
			body: {
				branch: params.targetBranch,
				...(startBranch ? { start_branch: startBranch } : {}),
				commit_message: params.message,
				actions,
			},
		});

		return {
			commitSha: commitRes.json.id,
			branch: params.targetBranch,
			branchCreated,
		};
	}

	async ensurePullRequest(params: EnsurePullRequestParams): Promise<PullRequestResult> {
		const projectId = encodeProjectId(params.owner, params.repo);
		const query = `state=opened&source_branch=${encodeURIComponent(params.headBranch)}&target_branch=${encodeURIComponent(params.baseBranch)}`;
		const existing = await this.http.request<GitLabMergeRequestResponse[]>({
			method: 'GET',
			path: `/projects/${projectId}/merge_requests?${query}`,
			headers: this.authHeaders,
		});

		const openMr = existing.json[0];
		if (openMr) {
			const updated = await this.http.request<GitLabMergeRequestResponse>({
				method: 'PUT',
				path: `/projects/${projectId}/merge_requests/${openMr.iid}`,
				headers: this.authHeaders,
				body: {
					title: params.title,
					description: params.body,
				},
			});
			return {
				number: updated.json.iid,
				url: updated.json.web_url,
				title: updated.json.title,
				branch: params.headBranch,
				created: false,
			};
		}

		const created = await this.http.request<GitLabMergeRequestResponse>({
			method: 'POST',
			path: `/projects/${projectId}/merge_requests`,
			headers: this.authHeaders,
			body: {
				source_branch: params.headBranch,
				target_branch: params.baseBranch,
				title: params.title,
				description: params.body,
			},
		});

		return {
			number: created.json.iid,
			url: created.json.web_url,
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
		const projectId = encodeProjectId(owner, repo);
		const query = `ref_name=${encodeURIComponent(branch)}&path=${encodeURIComponent(remotePath)}&per_page=${limit}`;
		const res = await this.http.request<GitLabCommitResponse[]>({
			method: 'GET',
			path: `/projects/${projectId}/repository/commits?${query}`,
			headers: this.authHeaders,
		});
		return res.json.map((item) => ({
			sha: item.id,
			shortSha: item.short_id ?? item.id.slice(0, 7),
			message: item.title ?? '',
			authorName: item.author_name ?? 'Unknown',
			dateIso: item.committed_date ?? '',
			url: item.web_url ?? '',
		}));
	}

	async readFileAtCommit(
		owner: string,
		repo: string,
		commitSha: string,
		remotePath: string,
	): Promise<Uint8Array> {
		const projectId = encodeProjectId(owner, repo);
		const res = await this.http.request({
			method: 'GET',
			path: `/projects/${projectId}/repository/files/${encodeURIComponent(remotePath)}/raw?ref=${encodeURIComponent(commitSha)}`,
			headers: this.authHeaders,
			acceptRaw: true,
		});
		return new Uint8Array(res.arrayBuffer);
	}
}
