import type { PullRequestResult } from '../types';
import { bytesToBase64 } from '../util/encoding';
import {
	ForgeHttpClient,
	getHeaderCaseInsensitive,
	parseRateLimitRemaining,
	type HttpClientOptions,
} from './http';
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

interface GitLabUserResponse {
	username: string;
}

interface GitLabNamespaceResponse {
	id: number;
	path: string;
	full_path: string;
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
	signature_type?: string | null;
}

interface GitLabCommitDiffItem {
	old_path: string;
	new_path: string;
	new_file?: boolean;
	renamed_file?: boolean;
	deleted_file?: boolean;
}

interface GitLabMergeRequestResponse {
	iid: number;
	web_url: string;
	title: string;
	source_branch: string;
}

interface GitLabSnippetResponse {
	id: number;
	web_url: string;
}

interface GitLabIssueResponse {
	iid: number;
	title: string;
	description?: string | null;
	state: string;
	web_url: string;
	updated_at?: string;
	author?: { username?: string } | null;
	labels?: string[];
}

interface GitLabCommitSignatureResponse {
	signature_type?: string;
	verification_status?: string;
}

const MAX_GITLAB_TREE_PAGES = 200;

function encodeProjectId(owner: string, repo: string): string {
	return encodeURIComponent(`${owner}/${repo}`);
}

function mapGitLabCommit(
	item: GitLabCommitResponse,
	verification?: { verified: boolean; reason?: string },
): FileCommitEntry {
	return {
		sha: item.id,
		shortSha: item.short_id ?? item.id.slice(0, 7),
		message: item.title ?? '',
		authorName: item.author_name ?? 'Unknown',
		// GitLab's commit list does not return a verified account username; never treat spoofable author_name as username.
		authorUsername: undefined,
		dateIso: item.committed_date ?? '',
		url: item.web_url ?? '',
		verified: verification?.verified ?? false,
		verificationReason: verification?.reason,
	};
}

function mapGitLabIssue(item: GitLabIssueResponse): RemoteIssue {
	return {
		number: item.iid,
		title: item.title,
		body: item.description ?? '',
		state: item.state === 'closed' ? 'closed' : 'open',
		labels: Array.isArray(item.labels) ? item.labels : [],
		url: item.web_url,
		author: item.author?.username ?? 'Unknown',
		updatedAt: item.updated_at ?? '',
	};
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
			isPrivate: proj.visibility === 'private',
		}));
	}

	async getRepositoryInfo(owner: string, repo: string): Promise<RemoteRepository> {
		const projectId = encodeProjectId(owner, repo);
		const res = await this.http.request<GitLabProjectResponse>({
			method: 'GET',
			path: `/projects/${projectId}`,
			headers: this.authHeaders,
		});
		return {
			owner: res.json.namespace.full_path,
			name: res.json.path,
			fullName: res.json.path_with_namespace,
			defaultBranch: res.json.default_branch ?? 'main',
			isPrivate: res.json.visibility === 'private',
		};
	}

	async createRepository(params: CreateRepositoryParams): Promise<RemoteRepository> {
		const safeName = validateRepositoryName(params.name);
		const isPrivate = params.isPrivate ?? true;
		let namespaceId: number | undefined;
		const trimmedOwner = params.owner?.trim() ?? '';
		if (trimmedOwner.length > 0) {
			const me = await this.http.request<GitLabUserResponse>({
				method: 'GET',
				path: '/user',
				headers: this.authHeaders,
			});
			if (trimmedOwner.toLowerCase() !== me.json.username.toLowerCase()) {
				const nsRes = await this.http.request<GitLabNamespaceResponse[]>({
					method: 'GET',
					path: `/namespaces?search=${encodeURIComponent(trimmedOwner)}`,
					headers: this.authHeaders,
				});
				const matched = nsRes.json.find(
					(ns) =>
						ns.full_path.toLowerCase() === trimmedOwner.toLowerCase() ||
						ns.path.toLowerCase() === trimmedOwner.toLowerCase(),
				);
				if (!matched) {
					throw new Error(`GitLab namespace "${trimmedOwner}" not found or inaccessible.`);
				}
				namespaceId = matched.id;
			}
		}

		const created = await this.http.request<GitLabProjectResponse>({
			method: 'POST',
			path: '/projects',
			headers: this.authHeaders,
			body: {
				name: safeName,
				path: safeName,
				description: params.description?.trim() ?? '',
				visibility: isPrivate ? 'private' : 'public',
				initialize_with_readme: true,
				...(namespaceId !== undefined ? { namespace_id: namespaceId } : {}),
			},
		});
		return {
			owner: created.json.namespace.full_path,
			name: created.json.path,
			fullName: created.json.path_with_namespace,
			defaultBranch: created.json.default_branch ?? 'main',
			isPrivate: created.json.visibility === 'private',
		};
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

	private async fetchCommitVerification(
		projectId: string,
		sha: string,
	): Promise<{ verified: boolean; reason?: string }> {
		const sigRes = await this.http.request<GitLabCommitSignatureResponse>({
			method: 'GET',
			path: `/projects/${projectId}/repository/commits/${encodeURIComponent(sha)}/signature`,
			headers: this.authHeaders,
			allowStatuses: [404],
		});
		if (sigRes.status === 404 || !sigRes.json) {
			return { verified: false, reason: 'unsigned' };
		}
		const status = sigRes.json.verification_status ?? 'unknown';
		return {
			verified: status === 'verified',
			reason: status,
		};
	}

	async commitAtomicBatch(params: AtomicCommitRequest): Promise<AtomicCommitResult> {
		const projectId = encodeProjectId(params.owner, params.repo);
		let branchCreated = false;
		let startBranch: string | undefined;

		if (params.createBranchIfMissing && params.targetBranch !== params.baseBranch) {
			const check = await this.http.request<GitLabBranchResponse>({
				method: 'GET',
				path: `/projects/${projectId}/repository/branches/${encodeURIComponent(params.targetBranch)}`,
				headers: this.authHeaders,
				allowStatuses: [404],
			});
			if (check.status === 404) {
				startBranch = params.baseBranch;
				branchCreated = true;
			} else if (params.baseCommitSha && check.json?.commit?.id && check.json.commit.id !== params.baseCommitSha) {
				throw new Error(
					`GitLab branch "${params.targetBranch}" changed remotely since planning (${params.baseCommitSha.slice(0, 7)} -> ${check.json.commit.id.slice(0, 7)}). Re-run sync to merge remote changes cleanly.`,
				);
			}
		} else if (!branchCreated && params.baseCommitSha) {
			const headCheck = await this.http.request<GitLabBranchResponse>({
				method: 'GET',
				path: `/projects/${projectId}/repository/branches/${encodeURIComponent(params.targetBranch)}`,
				headers: this.authHeaders,
				allowStatuses: [404],
			});
			if (headCheck.status === 200 && headCheck.json?.commit?.id && headCheck.json.commit.id !== params.baseCommitSha) {
				throw new Error(
					`GitLab branch "${params.targetBranch}" changed remotely since planning (${params.baseCommitSha.slice(0, 7)} -> ${headCheck.json.commit.id.slice(0, 7)}). Re-run sync to merge remote changes cleanly.`,
				);
			}
		}

		const hasFullBaseSha = Boolean(params.baseCommitSha && /^[0-9a-f]{40}$/i.test(params.baseCommitSha));

		const actions = params.changes.map((change) => {
			if (change.operation === 'delete') {
				return {
					action: 'delete',
					file_path: change.path,
					...(hasFullBaseSha ? { last_commit_id: params.baseCommitSha } : {}),
				};
			}
			if (change.operation === 'rename' && change.previousPath) {
				return {
					action: 'move',
					file_path: change.path,
					previous_path: change.previousPath,
					...(hasFullBaseSha ? { last_commit_id: params.baseCommitSha } : {}),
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
				...(change.operation !== 'create' && hasFullBaseSha ? { last_commit_id: params.baseCommitSha } : {}),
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
		const out: FileCommitEntry[] = [];
		for (const item of res.json) {
			const verification = await this.fetchCommitVerification(projectId, item.id);
			out.push(mapGitLabCommit(item, verification));
		}
		return out;
	}

	async listRecentBranchCommits(
		owner: string,
		repo: string,
		branch: string,
		options: { remotePath?: string; sinceIso?: string; limit?: number; includeFiles?: boolean } = {},
	): Promise<BranchCommitDetail[]> {
		const projectId = encodeProjectId(owner, repo);
		const limit = Math.min(50, Math.max(1, options.limit ?? 20));
		const queryParts = [`ref_name=${encodeURIComponent(branch)}`, `per_page=${limit}`];
		if (options.remotePath) {
			queryParts.push(`path=${encodeURIComponent(options.remotePath)}`);
		}
		if (options.sinceIso) {
			queryParts.push(`since=${encodeURIComponent(options.sinceIso)}`);
		}
		const res = await this.http.request<GitLabCommitResponse[]>({
			method: 'GET',
			path: `/projects/${projectId}/repository/commits?${queryParts.join('&')}`,
			headers: this.authHeaders,
			allowStatuses: [404],
		});
		if (res.status === 404 || !Array.isArray(res.json)) {
			return [];
		}

		const includeFiles = options.includeFiles ?? true;
		const out: BranchCommitDetail[] = [];
		const fileLimit = Math.min(res.json.length, 25);
		for (let i = 0; i < res.json.length; i += 1) {
			const item = res.json[i];
			if (!item) continue;
			const verification = await this.fetchCommitVerification(projectId, item.id);
			const base = mapGitLabCommit(item, verification);
			let files: CommitFileChange[] = [];
			if (includeFiles && i < fileLimit) {
				const diffRes = await this.http.request<GitLabCommitDiffItem[]>({
					method: 'GET',
					path: `/projects/${projectId}/repository/commits/${encodeURIComponent(item.id)}/diff`,
					headers: this.authHeaders,
				});
				files = (diffRes.json ?? []).map((d) => ({
					path: d.new_path,
					status: d.deleted_file
						? 'removed'
						: d.renamed_file
							? 'renamed'
							: d.new_file
								? 'added'
								: 'modified',
					previousPath: d.renamed_file ? d.old_path : undefined,
				}));
			}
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
		const projectId = encodeProjectId(owner, repo);
		const res = await this.http.request({
			method: 'GET',
			path: `/projects/${projectId}/repository/files/${encodeURIComponent(remotePath)}/raw?ref=${encodeURIComponent(commitSha)}`,
			headers: this.authHeaders,
			acceptRaw: true,
		});
		return new Uint8Array(res.arrayBuffer);
	}

	async upsertNoteShare(params: UpsertNoteShareParams): Promise<NoteShareResult> {
		const fileName = params.filename.trim() || 'note.md';
		const visibility = params.isPublic ? 'public' : 'private';
		if (params.existingId) {
			const prevName = params.previousFilename?.trim();
			const fileAction =
				prevName && prevName !== fileName
					? { action: 'move', previous_path: prevName, file_path: fileName, content: params.content }
					: { action: 'update', file_path: fileName, content: params.content };
			const updated = await this.http.request<GitLabSnippetResponse>({
				method: 'PUT',
				path: `/snippets/${encodeURIComponent(params.existingId)}`,
				headers: this.authHeaders,
				body: {
					title: params.description || fileName,
					visibility,
					files: [fileAction],
				},
			});
			return {
				id: String(updated.json.id),
				url: updated.json.web_url,
				updated: true,
			};
		}

		const created = await this.http.request<GitLabSnippetResponse>({
			method: 'POST',
			path: '/snippets',
			headers: this.authHeaders,
			body: {
				title: params.description || fileName,
				visibility,
				files: [{ file_path: fileName, content: params.content }],
			},
		});
		return {
			id: String(created.json.id),
			url: created.json.web_url,
			updated: false,
		};
	}

	async listIssues(
		owner: string,
		repo: string,
		state: 'open' | 'closed' | 'all' = 'open',
		limit = 50,
	): Promise<RemoteIssue[]> {
		const projectId = encodeProjectId(owner, repo);
		const queryParts = [`per_page=${Math.min(100, Math.max(1, limit))}`];
		if (state !== 'all') {
			queryParts.push(`state=${encodeURIComponent(state === 'open' ? 'opened' : 'closed')}`);
		}
		const res = await this.http.request<GitLabIssueResponse[]>({
			method: 'GET',
			path: `/projects/${projectId}/issues?${queryParts.join('&')}`,
			headers: this.authHeaders,
		});
		return res.json.map(mapGitLabIssue);
	}

	async createIssue(owner: string, repo: string, params: CreateIssueParams): Promise<RemoteIssue> {
		const projectId = encodeProjectId(owner, repo);
		const res = await this.http.request<GitLabIssueResponse>({
			method: 'POST',
			path: `/projects/${projectId}/issues`,
			headers: this.authHeaders,
			body: {
				title: params.title,
				description: params.body,
				...(params.labels && params.labels.length > 0 ? { labels: params.labels.join(',') } : {}),
			},
		});
		return mapGitLabIssue(res.json);
	}

	async updateIssueState(
		owner: string,
		repo: string,
		issueNumber: number,
		state: 'open' | 'closed',
	): Promise<RemoteIssue> {
		const projectId = encodeProjectId(owner, repo);
		const res = await this.http.request<GitLabIssueResponse>({
			method: 'PUT',
			path: `/projects/${projectId}/issues/${issueNumber}`,
			headers: this.authHeaders,
			body: {
				state_event: state === 'closed' ? 'close' : 'reopen',
			},
		});
		return mapGitLabIssue(res.json);
	}
}
