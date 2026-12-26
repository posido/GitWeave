import type { PullRequestResult } from '../types';
import { bytesToBase64, gitBlobSha1Hex } from '../util/encoding';
import {
	ForgeHttpClient,
	getHeaderCaseInsensitive,
	parseRateLimitRemaining,
	type HttpClientOptions,
} from './http';
import {
	clampLimit,
	validateRepositoryName,
	type AtomicCommitRequest,
	type AtomicCommitResult,
	type BranchCommitDetail,
	type CommitComparisonResult,
	type CommitFileChange,
	type CommitPointer,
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
	empty_repo?: boolean;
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
	mode?: string;
}

interface GitLabCommitResponse {
	id: string;
	short_id?: string;
	title?: string;
	author_name?: string;
	committed_date?: string;
	web_url?: string;
	signature_type?: string | null;
	parent_ids?: string[];
}

interface GitLabCompareResponse {
	commits?: GitLabCommitResponse[];
	compare_timeout?: boolean;
	compare_same_ref?: boolean;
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
	source_project_id?: number;
	target_project_id?: number;
}

interface GitLabSnippetResponse {
	id: number;
	web_url: string;
	visibility?: string;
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
	confidential?: boolean;
}

interface GitLabCommitSignatureResponse {
	signature_type?: string;
	verification_status?: string;
}

const MAX_GITLAB_TREE_PAGES = 200;
const MAX_GITLAB_DIFF_PAGES = 20;
const MAX_GITLAB_PICKER_PAGES = 10;
const MAX_GITLAB_MR_PAGES = 10;

function resolveGitLabNextPage(
	headers: Record<string, string>,
	currentPage: number,
	itemCount: number,
	pageSize: number,
	maxPages: number,
	contextLabel: string,
	failOnCap: boolean,
): number | null {
	const rawHeader = getHeaderCaseInsensitive(headers, 'x-next-page');
	if (rawHeader !== null) {
		const trimmed = rawHeader.trim();
		if (trimmed === '') {
			return null;
		}
		const parsed = Number.parseInt(trimmed, 10);
		if (!Number.isFinite(parsed) || String(parsed) !== trimmed || parsed <= currentPage) {
			throw new Error(
				`Invalid GitLab x-next-page header "${rawHeader}" while paginating ${contextLabel}; aborting for safety.`,
			);
		}
		if (parsed > maxPages) {
			if (failOnCap) {
				throw new Error(
					`GitLab ${contextLabel} exceeded ${maxPages * pageSize} items; aborting to prevent incomplete results.`,
				);
			}
			return null;
		}
		return parsed;
	}
	if (itemCount < pageSize) {
		return null;
	}
	const nextPage = currentPage + 1;
	if (nextPage > maxPages) {
		if (failOnCap) {
			throw new Error(
				`GitLab ${contextLabel} exceeded ${maxPages * pageSize} items; aborting to prevent incomplete results.`,
			);
		}
		return null;
	}
	return nextPage;
}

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
		const repos: RemoteRepository[] = [];
		const seen = new Set<string>();
		let page = 1;
		while (page <= MAX_GITLAB_PICKER_PAGES) {
			const res = await this.http.request<GitLabProjectResponse[]>({
				method: 'GET',
				path: `/projects?membership=true&min_access_level=30&per_page=100&page=${page}&order_by=updated_at`,
				headers: this.authHeaders,
			});
			const batch = Array.isArray(res.json) ? res.json : [];
			for (const proj of batch) {
				if (seen.has(proj.path_with_namespace)) continue;
				seen.add(proj.path_with_namespace);
				repos.push({
					owner: proj.namespace.full_path,
					name: proj.path,
					fullName: proj.path_with_namespace,
					defaultBranch: proj.default_branch ?? 'main',
					isPrivate: proj.visibility === 'private',
				});
			}
			const nextPage = resolveGitLabNextPage(
				res.headers,
				page,
				batch.length,
				100,
				MAX_GITLAB_PICKER_PAGES,
				'project list',
				false,
			);
			if (nextPage === null) {
				break;
			}
			page = nextPage;
		}
		return repos;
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
				// A full path identifies the namespace directly; only short names need a search.
				const directRes = await this.http.request<GitLabNamespaceResponse>({
					method: 'GET',
					path: `/namespaces/${encodeURIComponent(trimmedOwner)}`,
					headers: this.authHeaders,
					allowStatuses: [404],
				});
				const lowerOwner = trimmedOwner.toLowerCase();
				let matched =
					directRes.status !== 404 && directRes.json?.full_path?.toLowerCase() === lowerOwner
						? directRes.json
						: undefined;
				if (!matched) {
					const nsRes = await this.http.request<GitLabNamespaceResponse[]>({
						method: 'GET',
						path: `/namespaces?search=${encodeURIComponent(trimmedOwner)}&per_page=100`,
						headers: this.authHeaders,
					});
					if (!Array.isArray(nsRes.json)) {
						throw new Error(`GitLab returned a malformed namespace list for "${trimmedOwner}".`);
					}
					matched = nsRes.json.find((ns) => ns.full_path.toLowerCase() === lowerOwner);
					if (!matched) {
						if ((getHeaderCaseInsensitive(nsRes.headers, 'x-next-page') ?? '').trim() !== '') {
							throw new Error(
								`Too many GitLab namespaces match "${trimmedOwner}"; specify the full group path instead.`,
							);
						}
						const pathMatches = nsRes.json.filter((ns) => ns.path.toLowerCase() === lowerOwner);
						if (pathMatches.length > 1) {
							throw new Error(
								`Ambiguous GitLab namespace "${trimmedOwner}"; specify the full group path instead.`,
							);
						}
						matched = pathMatches[0];
					}
				}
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
		const branches: string[] = [];
		const seen = new Set<string>();
		let page = 1;
		while (page <= MAX_GITLAB_PICKER_PAGES) {
			const res = await this.http.request<GitLabBranchResponse[]>({
				method: 'GET',
				path: `/projects/${projectId}/repository/branches?per_page=100&page=${page}`,
				headers: this.authHeaders,
			});
			const batch = Array.isArray(res.json) ? res.json : [];
			for (const b of batch) {
				if (seen.has(b.name)) continue;
				seen.add(b.name);
				branches.push(b.name);
			}
			const nextPage = resolveGitLabNextPage(
				res.headers,
				page,
				batch.length,
				100,
				MAX_GITLAB_PICKER_PAGES,
				`branches for ${owner}/${repo}`,
				false,
			);
			if (nextPage === null) {
				break;
			}
			page = nextPage;
		}
		return branches;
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
			const projectRes = await this.http.request<GitLabProjectResponse>({
				method: 'GET',
				path: `/projects/${projectId}`,
				headers: this.authHeaders,
			});
			return {
				branch,
				commitSha: null,
				treeSha: null,
				entries: [],
				isEmptyRepo: Boolean(projectRes.json?.empty_repo),
			};
		}

		const pinnedCommitSha = branchRes.json?.commit?.id;
		if (typeof pinnedCommitSha !== 'string' || pinnedCommitSha.trim().length === 0) {
			throw new Error(
				`GitLab returned a malformed commit SHA for ${owner}/${repo}@${branch}; aborting to prevent accidental deletions.`,
			);
		}
		return {
			branch,
			commitSha: pinnedCommitSha,
			treeSha: pinnedCommitSha,
			entries: await this.readTree(owner, repo, pinnedCommitSha, branch),
			isEmptyRepo: false,
		};
	}

	getCommitTree(owner: string, repo: string, commitSha: string): Promise<RemoteTreeEntry[]> {
		return this.readTree(owner, repo, commitSha, commitSha.slice(0, 7));
	}

	private async readTree(owner: string, repo: string, commitSha: string, label: string): Promise<RemoteTreeEntry[]> {
		const projectId = encodeProjectId(owner, repo);
		const entries: RemoteTreeEntry[] = [];
		let page = 1;
		while (page <= MAX_GITLAB_TREE_PAGES) {
			const treeRes = await this.http.request<GitLabTreeItem[]>({
				method: 'GET',
				path: `/projects/${projectId}/repository/tree?ref=${encodeURIComponent(commitSha)}&recursive=true&per_page=100&page=${page}`,
				headers: this.authHeaders,
			});
			if (!Array.isArray(treeRes.json)) {
				throw new Error(
					`GitLab returned a non-array repository tree response for ${owner}/${repo}@${label}; aborting to prevent accidental deletions.`,
				);
			}
			const items = treeRes.json;
			for (const item of items) {
				if (
					!item ||
					typeof item.path !== 'string' ||
					item.path.length === 0 ||
					typeof item.type !== 'string' ||
					item.type.length === 0 ||
					(item.type === 'blob' &&
						(typeof item.id !== 'string' ||
							item.id.length === 0 ||
							(item.mode !== undefined && typeof item.mode !== 'string')))
				) {
					throw new Error(
						`GitLab returned a malformed tree entry for ${owner}/${repo}@${label}; aborting to prevent accidental deletions.`,
					);
				}
				if (item.type === 'blob') {
					entries.push({
						path: item.path,
						sha: item.id,
						size: 0,
						type: 'blob',
						...(item.mode ? { mode: item.mode } : {}),
					});
				} else if (item.type === 'commit') {
					entries.push({ path: item.path, sha: item.id ?? '', size: 0, type: 'commit', mode: '160000' });
				}
			}
			const nextPage = resolveGitLabNextPage(
				treeRes.headers,
				page,
				items.length,
				100,
				MAX_GITLAB_TREE_PAGES,
				`repository tree for ${owner}/${repo}@${label}`,
				true,
			);
			if (nextPage === null) {
				break;
			}
			page = nextPage;
		}
		return entries;
	}

	async readBlob(owner: string, repo: string, blobSha: string): Promise<Uint8Array> {
		const projectId = encodeProjectId(owner, repo);
		const res = await this.http.request({
			method: 'GET',
			path: `/projects/${projectId}/repository/blobs/${encodeURIComponent(blobSha)}/raw`,
			headers: this.authHeaders,
			acceptRaw: true,
		});
		const bytes = new Uint8Array(res.arrayBuffer);
		if (/^[0-9a-f]{40}$/i.test(blobSha)) {
			const computedSha = await gitBlobSha1Hex(bytes);
			if (computedSha !== blobSha.toLowerCase()) {
				throw new Error(
					`GitLab blob integrity check failed for ${blobSha.slice(0, 7)} (SHA mismatch); aborting to prevent data loss.`,
				);
			}
		}
		return bytes;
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
			// `verified_system` marks commits GitLab signed itself, `verified_ca` a trusted certificate authority.
			verified: status === 'verified' || status === 'verified_system' || status === 'verified_ca',
			reason: status,
		};
	}

	private async fetchCommitVerificationsBatched(
		projectId: string,
		shas: string[],
	): Promise<Map<string, { verified: boolean; reason?: string }>> {
		const results = new Map<string, { verified: boolean; reason?: string }>();
		const batchSize = 5;
		for (let i = 0; i < shas.length; i += batchSize) {
			const chunk = shas.slice(i, i + batchSize);
			const settled = await Promise.all(
				chunk.map(async (sha) => ({
					sha,
					verification: await this.fetchCommitVerification(projectId, sha),
				})),
			);
			for (const entry of settled) {
				results.set(entry.sha, entry.verification);
			}
		}
		return results;
	}

	async commitAtomicBatch(params: AtomicCommitRequest): Promise<AtomicCommitResult> {
		const projectId = encodeProjectId(params.owner, params.repo);
		let branchCreated = false;
		let startBranch: string | undefined;

		const verifyBranchHead = async (branchName: string, expectedSha: string): Promise<void> => {
			const headCheck = await this.http.request<GitLabBranchResponse>({
				method: 'GET',
				path: `/projects/${projectId}/repository/branches/${encodeURIComponent(branchName)}`,
				headers: this.authHeaders,
				allowStatuses: [404],
			});
			const remoteHeadSha = headCheck.status === 200 ? headCheck.json?.commit?.id : undefined;
			if (!remoteHeadSha) {
				throw new Error(
					`Unable to verify GitLab branch "${branchName}" head before committing; re-run sync to verify remote state.`,
				);
			}
			if (remoteHeadSha !== expectedSha) {
				throw new Error(
					`GitLab branch "${branchName}" changed remotely since planning (${expectedSha.slice(0, 7)} -> ${remoteHeadSha.slice(0, 7)}). Re-run sync to merge remote changes cleanly.`,
				);
			}
		};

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
				if (params.baseCommitSha) {
					await verifyBranchHead(params.baseBranch, params.baseCommitSha);
				}
			} else if (params.baseCommitSha) {
				const remoteHeadSha = check.status === 200 ? check.json?.commit?.id : undefined;
				if (!remoteHeadSha) {
					throw new Error(
						`Unable to verify GitLab branch "${params.targetBranch}" head before committing; re-run sync to verify remote state.`,
					);
				}
				if (remoteHeadSha !== params.baseCommitSha) {
					throw new Error(
						`GitLab branch "${params.targetBranch}" changed remotely since planning (${params.baseCommitSha.slice(0, 7)} -> ${remoteHeadSha.slice(0, 7)}). Re-run sync to merge remote changes cleanly.`,
					);
				}
			}
		} else if (params.baseCommitSha) {
			await verifyBranchHead(params.targetBranch, params.baseCommitSha);
		}

		const hasFullBaseSha = Boolean(
			params.baseCommitSha && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(params.baseCommitSha),
		);

		// GitLab's Files::BaseService#file_has_changed? resolves Commit.last_for_path(ref: last_commit_id, path)
		// and compares it against Commit.last_for_path(ref: @start_branch, path), so sending the full branch
		// head baseCommitSha works even for files untouched for many commits while still rejecting concurrent edits.
		const actions = params.changes.map((change) => {
			if (change.operation === 'delete') {
				return {
					action: 'delete',
					file_path: change.path,
					...(hasFullBaseSha ? { last_commit_id: params.baseCommitSha } : {}),
				};
			}
			const executeModeField = change.mode === '100755' ? { execute_filemode: true } : {};
			if (change.operation === 'rename' && change.previousPath) {
				return {
					action: 'move',
					file_path: change.path,
					previous_path: change.previousPath,
					...executeModeField,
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
				...executeModeField,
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

		const newCommitId = commitRes.json?.id;
		if (typeof newCommitId !== 'string' || newCommitId.trim().length === 0) {
			throw new Error(
				`GitLab returned a malformed commit response for "${params.targetBranch}"; re-run sync to verify remote state.`,
			);
		}
		if (params.baseCommitSha && commitRes.json.parent_ids !== undefined) {
			if (
				!Array.isArray(commitRes.json.parent_ids) ||
				commitRes.json.parent_ids.length !== 1 ||
				commitRes.json.parent_ids[0] !== params.baseCommitSha
			) {
				throw new Error(
					`GitLab commit ${newCommitId.slice(0, 7)} parent does not match planned base ${params.baseCommitSha.slice(0, 7)}; re-run sync to verify concurrent remote commits.`,
				);
			}
		}

		return {
			commitSha: newCommitId,
			branch: params.targetBranch,
			branchCreated,
		};
	}

	async ensurePullRequest(params: EnsurePullRequestParams): Promise<PullRequestResult> {
		const projectId = encodeProjectId(params.owner, params.repo);
		const query = `state=opened&source_branch=${encodeURIComponent(params.headBranch)}&target_branch=${encodeURIComponent(params.baseBranch)}`;
		let openMr: GitLabMergeRequestResponse | undefined;
		let page = 1;
		while (page <= MAX_GITLAB_MR_PAGES) {
			const existing = await this.http.request<GitLabMergeRequestResponse[]>({
				method: 'GET',
				path: `/projects/${projectId}/merge_requests?${query}&per_page=100&page=${page}`,
				headers: this.authHeaders,
			});
			if (!Array.isArray(existing.json)) {
				throw new Error(
					`GitLab returned a malformed merge request list for ${params.owner}/${params.repo}; aborting to avoid duplicate MRs.`,
				);
			}
			const items = existing.json;
			openMr = items.find(
				(mr) =>
					typeof mr.source_project_id === 'number' &&
					typeof mr.target_project_id === 'number' &&
					mr.source_project_id === mr.target_project_id,
			);
			if (openMr) {
				break;
			}
			const nextPage = resolveGitLabNextPage(
				existing.headers,
				page,
				items.length,
				100,
				MAX_GITLAB_MR_PAGES,
				`open merge requests for ${params.owner}/${params.repo}`,
				/* failOnCap */ true,
			);
			if (nextPage === null) {
				break;
			}
			page = nextPage;
		}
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
		ref: string,
		remotePath: string,
		limit = 20,
		page = 1,
	): Promise<FileCommitEntry[]> {
		const projectId = encodeProjectId(owner, repo);
		const clampedLimit = clampLimit(limit, 100, 20);
		// GitLab follows renames unless told otherwise, but does not report the earlier names. Servers before
		// 18.10 do not know the parameter and follow them anyway.
		const query = `ref_name=${encodeURIComponent(ref)}&path=${encodeURIComponent(remotePath)}&follow=false&per_page=${clampedLimit}&page=${page}`;
		const res = await this.http.request<GitLabCommitResponse[]>({
			method: 'GET',
			path: `/projects/${projectId}/repository/commits?${query}`,
			headers: this.authHeaders,
		});
		if (!Array.isArray(res.json)) {
			throw new Error(
				`GitLab returned a malformed file history response for ${owner}/${repo}:${remotePath}.`,
			);
		}
		const verifications = await this.fetchCommitVerificationsBatched(
			projectId,
			res.json.map((item) => item.id),
		);
		return res.json.map((item) => mapGitLabCommit(item, verifications.get(item.id)));
	}

	async listCommitPage(
		owner: string,
		repo: string,
		ref: string,
		page: number,
		perPage: number,
	): Promise<CommitPointer[]> {
		const query = `ref_name=${encodeURIComponent(ref)}&per_page=${perPage}&page=${page}`;
		const res = await this.http.request<GitLabCommitResponse[]>({
			method: 'GET',
			path: `/projects/${encodeProjectId(owner, repo)}/repository/commits?${query}`,
			headers: this.authHeaders,
		});
		if (!Array.isArray(res.json)) {
			throw new Error(`GitLab returned a malformed commit list for ${owner}/${repo}.`);
		}
		return res.json.map((item) => mapGitLabCommit(item));
	}

	async getCommitChanges(owner: string, repo: string, commitSha: string): Promise<CommitFileChange[]> {
		const projectId = encodeProjectId(owner, repo);
		const collected: CommitFileChange[] = [];
		let diffPage = 1;
		while (diffPage <= MAX_GITLAB_DIFF_PAGES) {
			const diffRes = await this.http.request<GitLabCommitDiffItem[]>({
				method: 'GET',
				path: `/projects/${projectId}/repository/commits/${encodeURIComponent(commitSha)}/diff?per_page=100&page=${diffPage}`,
				headers: this.authHeaders,
			});
			if (!Array.isArray(diffRes.json)) {
				throw new Error(
					`GitLab returned a malformed commit diff for ${commitSha.slice(0, 7)}; aborting to prevent incomplete results.`,
				);
			}
			const diffBatch = diffRes.json;
			for (const d of diffBatch) {
				collected.push({
					path: d.new_path,
					status: d.deleted_file
						? 'removed'
						: d.renamed_file
							? 'renamed'
							: d.new_file
								? 'added'
								: 'modified',
					previousPath: d.renamed_file ? d.old_path : undefined,
				});
			}
			const nextDiffPage = resolveGitLabNextPage(
				diffRes.headers,
				diffPage,
				diffBatch.length,
				100,
				MAX_GITLAB_DIFF_PAGES,
				`commit diff for ${commitSha}`,
				/* failOnCap */ true,
			);
			if (nextDiffPage === null) {
				break;
			}
			diffPage = nextDiffPage;
		}
		return collected;
	}

	async listRecentBranchCommits(
		owner: string,
		repo: string,
		branch: string,
		options: {
			remotePath?: string;
			sinceIso?: string;
			limit?: number;
			includeFiles?: boolean;
			verifySignatures?: boolean;
		} = {},
	): Promise<BranchCommitDetail[]> {
		const projectId = encodeProjectId(owner, repo);
		const limit = clampLimit(options.limit, 51, 20);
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
		if (res.status === 404) {
			return [];
		}
		if (!Array.isArray(res.json)) {
			throw new Error(`GitLab returned a malformed commit list for ${owner}/${repo}.`);
		}

		const shouldVerify = options.verifySignatures !== false;
		const verifications = shouldVerify
			? await this.fetchCommitVerificationsBatched(
				projectId,
				res.json.map((item) => item.id),
			)
			: new Map<string, { verified: boolean; reason?: string }>();

		const includeFiles = options.includeFiles ?? true;
		const out: BranchCommitDetail[] = [];
		const fileLimit = Math.min(res.json.length, 25);
		for (let i = 0; i < res.json.length; i += 1) {
			const item = res.json[i];
			if (!item) continue;
			const base = mapGitLabCommit(item, verifications.get(item.id));
			let files: CommitFileChange[] = [];
			if (includeFiles && i < fileLimit) {
				files = await this.getCommitChanges(owner, repo, item.id);
			}
			const filesOmitted = includeFiles && i >= fileLimit;
			out.push({ ...base, files, ...(filesOmitted ? { filesOmitted: true } : {}) });
		}
		return out;
	}

	async compareCommits(
		owner: string,
		repo: string,
		baseSha: string,
		headSha: string,
		options: { verifySignatures?: boolean } = {},
	): Promise<CommitComparisonResult> {
		if (baseSha === headSha) {
			return { status: 'identical', commits: [], truncated: false };
		}
		const projectId = encodeProjectId(owner, repo);
		const res = await this.http.request<GitLabCompareResponse>({
			method: 'GET',
			path: `/projects/${projectId}/repository/compare?from=${encodeURIComponent(baseSha)}&to=${encodeURIComponent(headSha)}`,
			headers: this.authHeaders,
			allowStatuses: [404],
		});
		if (res.status === 404 || !res.json) {
			return { status: 'unknown', commits: [], truncated: true };
		}
		if (res.json.compare_same_ref === true) {
			return { status: 'identical', commits: [], truncated: false };
		}
		if (!Array.isArray(res.json.commits) || typeof res.json.compare_timeout !== 'boolean') {
			return { status: 'unknown', commits: [], truncated: true };
		}
		const rawCommits = res.json.commits;
		const truncated = res.json.compare_timeout;
		if (rawCommits.length === 0) {
			return { status: truncated ? 'unknown' : 'behind', commits: [], truncated };
		}
		if (!truncated) {
			const hasParentMetadata = rawCommits.every((c) => Array.isArray(c.parent_ids) && c.parent_ids.length > 0);
			if (!hasParentMetadata) {
				return { status: 'unknown', commits: [], truncated: true };
			}
			if (!rawCommits.some((c) => c.parent_ids?.includes(baseSha))) {
				return { status: 'diverged', commits: [], truncated: false };
			}
		}
		const shouldVerify = options.verifySignatures !== false;
		const verifications = shouldVerify
			? await this.fetchCommitVerificationsBatched(
				projectId,
				rawCommits.map((c) => c.id),
			)
			: new Map<string, { verified: boolean; reason?: string }>();
		const commits = rawCommits.map((item) => mapGitLabCommit(item, verifications.get(item.id)));
		return {
			status: truncated ? 'unknown' : 'ahead',
			commits,
			truncated,
		};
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
		const bytes = new Uint8Array(res.arrayBuffer);
		const declaredLen = getHeaderCaseInsensitive(res.headers, 'content-length');
		// With a content encoding, the header counts the compressed bytes.
		const encoding = getHeaderCaseInsensitive(res.headers, 'content-encoding')?.trim().toLowerCase() || 'identity';
		if (declaredLen !== null && encoding === 'identity' && /^\d+$/.test(declaredLen.trim())) {
			const expected = Number.parseInt(declaredLen.trim(), 10);
			if (bytes.byteLength !== expected) {
				throw new Error(
					`GitLab returned incomplete content for "${remotePath}" at commit ${commitSha} (expected ${expected} bytes, got ${bytes.byteLength}).`,
				);
			}
		}
		return bytes;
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
					files: [fileAction],
				},
				allowStatuses: [404],
			});
			// A snippet deleted on the host is created again below.
			if (updated.status !== 404) {
				return {
					id: String(updated.json.id),
					url: updated.json.web_url,
					updated: true,
					// `internal` snippets are readable by every user of the server.
					isPublic: updated.json.visibility === undefined ? undefined : updated.json.visibility !== 'private',
				};
			}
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

	async listIssuesPage(
		owner: string,
		repo: string,
		state: 'open' | 'closed' | 'all' = 'open',
		limit = 50,
	): Promise<{ issues: RemoteIssue[]; truncated: boolean }> {
		const projectId = encodeProjectId(owner, repo);
		const targetLimit = clampLimit(limit, 100, 50);
		const fetchCount = targetLimit < 100 ? targetLimit + 1 : 100;
		// Issue notes are synced to the repository, where everyone who can read it would see confidential issues.
		const queryParts = [`per_page=${fetchCount}`, 'confidential=false'];
		if (state !== 'all') {
			queryParts.push(`state=${encodeURIComponent(state === 'open' ? 'opened' : 'closed')}`);
		}
		const res = await this.http.request<GitLabIssueResponse[]>({
			method: 'GET',
			path: `/projects/${projectId}/issues?${queryParts.join('&')}`,
			headers: this.authHeaders,
		});
		if (!Array.isArray(res.json)) {
			throw new Error(`GitLab returned a malformed issue list for ${owner}/${repo}.`);
		}
		const items = res.json;
		const nextPage = getHeaderCaseInsensitive(res.headers, 'x-next-page') ?? '';
		const truncated = items.length > targetLimit || (targetLimit === 100 && nextPage.length > 0);
		return {
			issues: items.slice(0, targetLimit).map(mapGitLabIssue),
			truncated,
		};
	}

	async listIssues(
		owner: string,
		repo: string,
		state: 'open' | 'closed' | 'all' = 'open',
		limit = 50,
	): Promise<RemoteIssue[]> {
		const projectId = encodeProjectId(owner, repo);
		const queryParts = [`per_page=${clampLimit(limit, 100, 50)}`, 'confidential=false'];
		if (state !== 'all') {
			queryParts.push(`state=${encodeURIComponent(state === 'open' ? 'opened' : 'closed')}`);
		}
		const res = await this.http.request<GitLabIssueResponse[]>({
			method: 'GET',
			path: `/projects/${projectId}/issues?${queryParts.join('&')}`,
			headers: this.authHeaders,
		});
		if (!Array.isArray(res.json)) {
			throw new Error(`GitLab returned a malformed issue list for ${owner}/${repo}.`);
		}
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

	async getIssue(owner: string, repo: string, issueNumber: number): Promise<RemoteIssue | null> {
		const res = await this.http.request<GitLabIssueResponse>({
			method: 'GET',
			path: `/projects/${encodeProjectId(owner, repo)}/issues/${issueNumber}`,
			headers: this.authHeaders,
			allowStatuses: [404],
		});
		return res.status === 404 || res.json.confidential ? null : mapGitLabIssue(res.json);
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
