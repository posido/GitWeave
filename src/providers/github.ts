import type { PullRequestResult } from '../types';
import {
	base64ToBytes,
	bytesToBase64,
	gitBlobSha1Hex,
	tryDecodeStrictUtf8Text,
	utf8ToBytes,
} from '../util/encoding';
import { ForgeHttpClient, ForgeHttpError, getHeaderCaseInsensitive, parseRateLimitRemaining, type HttpClientOptions } from './http';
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

interface GitHubTreeEntry {
	path: string;
	mode: string;
	type: 'blob';
	/** `null` deletes the path. Absent when `content` carries the text itself. */
	sha?: string | null;
	content?: string;
}

const MAX_INLINE_FILE_BYTES = 512 * 1024;
const MAX_TREE_CHUNK_BYTES = 2 * 1024 * 1024;
const MAX_TREE_CHUNK_ENTRIES = 400;

/** Blobs uploaded in this session, by repository and content. A retry after an error does not send them again. */
const uploadedBlobs = new Map<string, string>();

function chunkTreeEntries(entries: readonly GitHubTreeEntry[]): GitHubTreeEntry[][] {
	const chunks: GitHubTreeEntry[][] = [];
	let current: GitHubTreeEntry[] = [];
	let currentBytes = 0;
	for (const entry of entries) {
		const bytes = entry.content?.length ?? 0;
		if (
			current.length > 0 &&
			(current.length >= MAX_TREE_CHUNK_ENTRIES || currentBytes + bytes > MAX_TREE_CHUNK_BYTES)
		) {
			chunks.push(current);
			current = [];
			currentBytes = 0;
		}
		current.push(entry);
		currentBytes += bytes;
	}
	return current.length > 0 ? [...chunks, current] : chunks;
}

interface GitHubUserResponse {
	login: string;
}

interface GitHubRepoResponse {
	name: string;
	full_name: string;
	default_branch?: string;
	private: boolean;
	/** Enterprise repositories can be `internal`: marked private, but readable by the whole enterprise. */
	visibility?: string;
	owner: { login: string };
}

function isPrivateRepo(repo: GitHubRepoResponse): boolean {
	return Boolean(repo.private) && repo.visibility !== 'internal';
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
		mode?: string;
	}>;
}

interface GitHubBlobResponse {
	sha: string;
	size?: number;
	content?: string | null;
	encoding?: string | null;
}

interface GitHubContentPutResponse {
	commit: { sha: string; tree?: { sha: string } };
}

interface GitHubContentGetResponse {
	sha?: string;
	size?: number;
	content?: string;
	encoding?: string;
	type?: string;
}

interface GitHubPullResponse {
	number: number;
	html_url: string;
	title: string;
	head: { ref: string; repo?: { id?: number } | null };
	base?: { ref?: string; repo?: { id?: number } | null };
}

interface GitHubCommitListItem {
	sha: string;
	html_url: string;
	author?: { login?: string } | null;
	committer?: { login?: string } | null;
	commit: {
		message: string;
		author?: { name?: string; date?: string };
		verification?: { verified?: boolean; reason?: string };
	};
}

interface GitHubCommitDetailResponse extends GitHubCommitListItem {
	files?: Array<{
		filename: string;
		status: string;
		previous_filename?: string;
	}>;
}

interface GitHubCompareResponse {
	status?: string;
	total_commits?: number;
	commits?: GitHubCommitListItem[];
}

interface GitHubGistResponse {
	id: string;
	html_url: string;
	public?: boolean;
}

interface GitHubIssueResponse {
	number: number;
	title: string;
	body?: string | null;
	state: string;
	html_url: string;
	updated_at: string;
	user?: { login?: string } | null;
	labels?: Array<{ name?: string } | string>;
	pull_request?: unknown;
}

const MAX_GITHUB_PICKER_PAGES = 10;
const MAX_GITHUB_PR_PAGES = 10;
const MAX_GITHUB_COMMIT_FILE_PAGES = 30;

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

function mapGitHubCommit(item: GitHubCommitListItem): FileCommitEntry {
	return {
		sha: item.sha,
		shortSha: item.sha.slice(0, 7),
		message: (item.commit.message.split('\n')[0] ?? '').trim(),
		authorName: item.commit.author?.name ?? item.author?.login ?? 'Unknown',
		authorUsername: item.author?.login,
		committerUsername: item.committer?.login ?? '',
		dateIso: item.commit.author?.date ?? '',
		url: item.html_url,
		verified: item.commit.verification?.verified === true,
		verificationReason: item.commit.verification?.reason,
	};
}

function mapGitHubFileStatus(status: string): CommitFileChange['status'] {
	switch (status) {
		case 'added':
			return 'added';
		case 'removed':
			return 'removed';
		case 'renamed':
			return 'renamed';
		default:
			return 'modified';
	}
}

function mapGitHubIssue(item: GitHubIssueResponse): RemoteIssue {
	const labels: string[] = [];
	for (const label of item.labels ?? []) {
		if (typeof label === 'string' && label.trim()) {
			labels.push(label.trim());
		} else if (typeof label === 'object' && label?.name) {
			labels.push(label.name);
		}
	}
	return {
		number: item.number,
		title: item.title,
		body: item.body ?? '',
		state: item.state === 'closed' ? 'closed' : 'open',
		labels,
		url: item.html_url,
		author: item.user?.login ?? 'Unknown',
		updatedAt: item.updated_at ?? '',
	};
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
		const repos: RemoteRepository[] = [];
		const seen = new Set<string>();
		for (let page = 1; page <= MAX_GITHUB_PICKER_PAGES; page += 1) {
			const res = await this.http.request<GitHubRepoResponse[]>({
				method: 'GET',
				path: `/user/repos?per_page=100&page=${page}&sort=updated&affiliation=owner,collaborator,organization_member`,
				headers: this.authHeaders,
			});
			const batch = Array.isArray(res.json) ? res.json : [];
			for (const repo of batch) {
				if (seen.has(repo.full_name)) continue;
				seen.add(repo.full_name);
				repos.push({
					owner: repo.owner.login,
					name: repo.name,
					fullName: repo.full_name,
					defaultBranch: repo.default_branch || 'main',
					isPrivate: isPrivateRepo(repo),
				});
			}
			if (batch.length < 100) {
				break;
			}
		}
		return repos;
	}

	async getRepositoryInfo(owner: string, repo: string): Promise<RemoteRepository> {
		const res = await this.http.request<GitHubRepoResponse>({
			method: 'GET',
			path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
			headers: this.authHeaders,
		});
		return {
			owner: res.json.owner.login,
			name: res.json.name,
			fullName: res.json.full_name,
			defaultBranch: res.json.default_branch || 'main',
			isPrivate: isPrivateRepo(res.json),
		};
	}

	async createRepository(params: CreateRepositoryParams): Promise<RemoteRepository> {
		const safeName = validateRepositoryName(params.name);
		const isPrivate = params.isPrivate ?? true;
		const trimmedOwner = params.owner?.trim() ?? '';
		let useOrg = false;
		if (trimmedOwner.length > 0) {
			const me = await this.http.request<GitHubUserResponse>({
				method: 'GET',
				path: '/user',
				headers: this.authHeaders,
			});
			useOrg = trimmedOwner.toLowerCase() !== me.json.login.toLowerCase();
		}
		const endpoint = useOrg ? `/orgs/${encodeURIComponent(trimmedOwner)}/repos` : '/user/repos';

		const created = await this.http.request<GitHubRepoResponse>({
			method: 'POST',
			path: endpoint,
			headers: this.authHeaders,
			body: {
				name: safeName,
				description: params.description?.trim() ?? '',
				private: isPrivate,
				auto_init: true,
			},
		});
		return {
			owner: created.json.owner.login,
			name: created.json.name,
			fullName: created.json.full_name,
			defaultBranch: created.json.default_branch || 'main',
			isPrivate: isPrivateRepo(created.json),
		};
	}

	async listBranches(owner: string, repo: string): Promise<string[]> {
		const encOwner = encodeURIComponent(owner);
		const encRepo = encodeURIComponent(repo);
		const branches: string[] = [];
		const seen = new Set<string>();
		for (let page = 1; page <= MAX_GITHUB_PICKER_PAGES; page += 1) {
			const res = await this.http.request<GitHubBranchResponse[]>({
				method: 'GET',
				path: `/repos/${encOwner}/${encRepo}/branches?per_page=100&page=${page}`,
				headers: this.authHeaders,
			});
			const batch = Array.isArray(res.json) ? res.json : [];
			for (const branch of batch) {
				if (seen.has(branch.name)) continue;
				seen.add(branch.name);
				branches.push(branch.name);
			}
			if (batch.length < 100) {
				break;
			}
		}
		return branches;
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
			const commitsCheck = await this.http.request<GitHubCommitListItem[]>({
				method: 'GET',
				path: `/repos/${encOwner}/${encRepo}/commits?per_page=1`,
				headers: this.authHeaders,
				allowStatuses: [409],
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
		if (typeof commitSha !== 'string' || commitSha.trim().length === 0) {
			throw new Error(
				`GitHub returned a malformed commit SHA for ${owner}/${repo}@${branch}; aborting to prevent accidental deletions.`,
			);
		}
		const commitRes = await this.http.request<GitHubCommitResponse>({
			method: 'GET',
			path: `/repos/${encOwner}/${encRepo}/git/commits/${encodeURIComponent(commitSha)}`,
			headers: this.authHeaders,
		});
		const treeSha = commitRes.json?.tree?.sha;
		if (typeof treeSha !== 'string' || treeSha.trim().length === 0) {
			throw new Error(
				`GitHub returned a malformed commit tree SHA for ${owner}/${repo}@${branch}; aborting to prevent accidental deletions.`,
			);
		}

		return {
			branch,
			commitSha,
			treeSha,
			entries: await this.readTree(owner, repo, treeSha, branch),
			isEmptyRepo: false,
		};
	}

	/** GitHub also accepts the SHA of a commit in place of its tree. */
	getCommitTree(owner: string, repo: string, commitSha: string): Promise<RemoteTreeEntry[]> {
		return this.readTree(owner, repo, commitSha, commitSha.slice(0, 7));
	}

	private async readTree(owner: string, repo: string, treeSha: string, label: string): Promise<RemoteTreeEntry[]> {
		const encOwner = encodeURIComponent(owner);
		const encRepo = encodeURIComponent(repo);
		const treeRes = await this.http.request<GitHubTreeResponse>({
			method: 'GET',
			path: `/repos/${encOwner}/${encRepo}/git/trees/${encodeURIComponent(treeSha)}?recursive=1`,
			headers: this.authHeaders,
		});

		if (
			!treeRes.json ||
			typeof treeRes.json.sha !== 'string' ||
			treeRes.json.sha.trim().length === 0 ||
			!Array.isArray(treeRes.json.tree)
		) {
			throw new Error(
				`GitHub returned a malformed repository tree response for ${owner}/${repo}@${label}; aborting to prevent accidental deletions.`,
			);
		}
		if (treeRes.json.truncated) {
			throw new Error(
				`GitHub truncated the recursive tree for ${owner}/${repo}@${label}. Sync a smaller subfolder or split the repository to prevent accidental deletions.`,
			);
		}

		const entries: RemoteTreeEntry[] = [];
		for (const item of treeRes.json.tree) {
			if (
				!item ||
				typeof item.path !== 'string' ||
				item.path.length === 0 ||
				typeof item.type !== 'string' ||
				item.type.length === 0 ||
				(item.type === 'blob' &&
					(typeof item.sha !== 'string' ||
						item.sha.length === 0 ||
						(item.size !== undefined &&
							(typeof item.size !== 'number' || !Number.isInteger(item.size) || item.size < 0)) ||
						(item.mode !== undefined && typeof item.mode !== 'string')))
			) {
				throw new Error(
					`GitHub returned a malformed tree entry for ${owner}/${repo}@${label}; aborting to prevent accidental deletions.`,
				);
			}
			if (item.type === 'blob') {
				entries.push({
					path: item.path,
					sha: item.sha,
					size: item.size ?? 0,
					type: 'blob',
					...(item.mode ? { mode: item.mode } : {}),
				});
			} else if (item.type === 'commit') {
				entries.push({ path: item.path, sha: item.sha ?? '', size: 0, type: 'commit', mode: '160000' });
			}
		}
		return entries;
	}

	async readBlob(owner: string, repo: string, blobSha: string): Promise<Uint8Array> {
		const res = await this.http.request<GitHubBlobResponse>({
			method: 'GET',
			path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs/${encodeURIComponent(blobSha)}`,
			headers: this.authHeaders,
		});
		if (!res.json || typeof res.json.size !== 'number' || res.json.size < 0) {
			throw new Error(
				`GitHub returned a malformed blob response for ${blobSha.slice(0, 7)}; aborting to prevent data loss.`,
			);
		}
		let bytes: Uint8Array;
		if (res.json.size === 0) {
			if (typeof res.json.content === 'string' && res.json.content.length > 0) {
				const encoding = typeof res.json.encoding === 'string' ? res.json.encoding.toLowerCase() : '';
				if (encoding === 'base64') {
					bytes = base64ToBytes(res.json.content);
				} else if (encoding === 'utf-8' || encoding === 'utf8') {
					bytes = utf8ToBytes(res.json.content);
				} else {
					throw new Error(
						`GitHub returned missing or unsupported encoding "${String(res.json.encoding)}" for blob ${blobSha.slice(0, 7)}; aborting to prevent data loss.`,
					);
				}
			} else {
				bytes = new Uint8Array();
			}
		} else {
			if (typeof res.json.content !== 'string' || res.json.content.length === 0) {
				throw new Error(
					`GitHub returned incomplete content for blob ${blobSha.slice(0, 7)} (expected ${res.json.size} bytes, got 0); aborting to prevent data loss.`,
				);
			}
			if (typeof res.json.encoding !== 'string' || res.json.encoding.trim().length === 0) {
				throw new Error(
					`GitHub omitted encoding for non-empty blob ${blobSha.slice(0, 7)}; aborting to prevent data loss.`,
				);
			}
			const encoding = res.json.encoding.toLowerCase();
			if (encoding === 'base64') {
				bytes = base64ToBytes(res.json.content);
			} else if (encoding === 'utf-8' || encoding === 'utf8') {
				bytes = utf8ToBytes(res.json.content);
			} else {
				throw new Error(
					`GitHub returned unsupported encoding "${res.json.encoding}" for blob ${blobSha.slice(0, 7)}; aborting to prevent data loss.`,
				);
			}
		}
		if (bytes.byteLength !== res.json.size) {
			throw new Error(
				`GitHub returned incomplete content for blob ${blobSha.slice(0, 7)} (expected ${res.json.size} bytes, got ${bytes.byteLength}); aborting to prevent data loss.`,
			);
		}
		if (/^[0-9a-f]{40}$/i.test(blobSha) && (await gitBlobSha1Hex(bytes)) !== blobSha.toLowerCase()) {
			throw new Error(
				`GitHub blob integrity check failed for ${blobSha.slice(0, 7)} (SHA mismatch); aborting to prevent data loss.`,
			);
		}
		return bytes;
	}

	async commitAtomicBatch(params: AtomicCommitRequest): Promise<AtomicCommitResult> {
		const encOwner = encodeURIComponent(params.owner);
		const encRepo = encodeURIComponent(params.repo);
		let parentCommitSha = params.baseCommitSha;
		let parentTreeSha = params.baseTreeSha;
		let remainingChanges = [...params.changes];
		let branchCreated = false;

		if (!parentCommitSha) {
			const creatable = remainingChanges.filter(
				(c) => (c.operation === 'create' || c.operation === 'update') && c.content,
			);
			// The contents API cannot set a file mode, so start with a regular file when there is one.
			const firstCreate = creatable.find((c) => c.mode !== '100755') ?? creatable[0];
			if (!firstCreate || !firstCreate.content) {
				throw new Error('Cannot initialize an empty GitHub repository without at least one created file.');
			}
			const putRes = await this.http.request<GitHubContentPutResponse>({
				method: 'PUT',
				path: `/repos/${encOwner}/${encRepo}/contents/${encodePathSegments(firstCreate.path)}`,
				headers: this.authHeaders,
				body: {
					message:
						remainingChanges.length === 1 && firstCreate.mode !== '100755'
							? params.message
							: `Initialize ${params.targetBranch}`,
					content: bytesToBase64(firstCreate.content),
					branch: params.targetBranch,
				},
			});
			branchCreated = true;
			parentCommitSha = putRes.json.commit.sha;
			parentTreeSha = putRes.json.commit.tree?.sha ?? null;
			// An executable first file stays in the batch so the tree commit below sets its mode.
			remainingChanges = remainingChanges.filter(
				(item) => item !== firstCreate || firstCreate.mode === '100755',
			);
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
				parentTreeSha = commitInfo.json.tree?.sha ?? null;
			}
		}
		// Without `base_tree` GitHub would build a tree of only the changed files and drop everything else.
		if (!parentTreeSha) {
			throw new Error('Missing base tree SHA; aborting to prevent accidental deletions.');
		}

		const deletions: GitHubTreeEntry[] = [];
		const uploads: GitHubTreeEntry[] = [];
		const usedBlobKeys: string[] = [];
		for (const change of remainingChanges) {
			const deletedPath = change.operation === 'delete' ? change.path : change.previousPath;
			if (deletedPath && (change.operation === 'delete' || change.operation === 'rename')) {
				deletions.push({ path: deletedPath, mode: '100644', type: 'blob', sha: null });
			}
			if (change.operation === 'delete') {
				continue;
			}

			if (!change.content) {
				throw new Error(`Missing blob content for "${change.path}".`);
			}
			const entry = { path: change.path, mode: change.mode ?? '100644', type: 'blob' as const };
			// GitHub limits requests per hour, so text travels inside the tree and only the rest needs its own request.
			const size = change.content.byteLength;
			const text = size > 0 && size <= MAX_INLINE_FILE_BYTES ? tryDecodeStrictUtf8Text(change.content) : null;
			if (text !== null && utf8ToBytes(text).byteLength === size) {
				uploads.push({ ...entry, content: text });
				continue;
			}
			const blobKey = `${this.http.baseUrl}/${encOwner}/${encRepo}:${await gitBlobSha1Hex(change.content)}`;
			let blobSha = uploadedBlobs.get(blobKey);
			if (blobSha === undefined) {
				const blobRes = await this.http.request<{ sha: string }>({
					method: 'POST',
					path: `/repos/${encOwner}/${encRepo}/git/blobs`,
					headers: this.authHeaders,
					body: {
						content: bytesToBase64(change.content),
						encoding: 'base64',
					},
				});
				blobSha = blobRes.json.sha;
				uploadedBlobs.set(blobKey, blobSha);
			}
			usedBlobKeys.push(blobKey);
			uploads.push({ ...entry, sha: blobSha });
		}

		let newTreeSha = parentTreeSha;
		try {
			for (const chunk of chunkTreeEntries([...deletions, ...uploads])) {
				const newTreeRes = await this.http.request<{ sha: string }>({
					method: 'POST',
					path: `/repos/${encOwner}/${encRepo}/git/trees`,
					headers: this.authHeaders,
					body: { base_tree: newTreeSha, tree: chunk },
				});
				newTreeSha = newTreeRes.json.sha;
			}
		} catch (error) {
			if (error instanceof ForgeHttpError && !error.isRateLimit) {
				// The host may have dropped an earlier upload, so send the files again next time.
				usedBlobKeys.forEach((key) => uploadedBlobs.delete(key));
			}
			throw error;
		}

		const newCommitRes = await this.http.request<{ sha: string }>({
			method: 'POST',
			path: `/repos/${encOwner}/${encRepo}/git/commits`,
			headers: this.authHeaders,
			body: {
				message: params.message,
				tree: newTreeSha,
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

		let openPr: GitHubPullResponse | undefined;
		for (let page = 1; page <= MAX_GITHUB_PR_PAGES; page += 1) {
			const existing = await this.http.request<GitHubPullResponse[]>({
				method: 'GET',
				path: `/repos/${encOwner}/${encRepo}/pulls?state=open&head=${headQuery}&base=${baseQuery}&per_page=100&page=${page}`,
				headers: this.authHeaders,
			});
			const items = Array.isArray(existing.json) ? existing.json : [];
			openPr = items.find(
				(pr) =>
					typeof pr.head?.repo?.id === 'number' &&
					typeof pr.base?.repo?.id === 'number' &&
					pr.head.repo.id === pr.base.repo.id,
			);
			if (openPr || items.length < 100) {
				break;
			}
		}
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
		ref: string,
		remotePath: string,
		limit = 20,
		page = 1,
	): Promise<FileCommitEntry[]> {
		const encOwner = encodeURIComponent(owner);
		const encRepo = encodeURIComponent(repo);
		const clampedLimit = clampLimit(limit, 100, 20);
		const query = `sha=${encodeURIComponent(ref)}&path=${encodeURIComponent(remotePath)}&per_page=${clampedLimit}&page=${page}`;
		const res = await this.http.request<GitHubCommitListItem[]>({
			method: 'GET',
			path: `/repos/${encOwner}/${encRepo}/commits?${query}`,
			headers: this.authHeaders,
			// 409: the repository is still empty.
			allowStatuses: [409],
		});
		if (res.status === 409) {
			return [];
		}
		if (!Array.isArray(res.json)) {
			throw new Error(
				`GitHub returned a malformed file history response for ${owner}/${repo}:${remotePath}.`,
			);
		}
		return res.json.map(mapGitHubCommit);
	}

	async listCommitPage(
		owner: string,
		repo: string,
		ref: string,
		page: number,
		perPage: number,
	): Promise<CommitPointer[]> {
		const query = `sha=${encodeURIComponent(ref)}&per_page=${perPage}&page=${page}`;
		const res = await this.http.request<GitHubCommitListItem[]>({
			method: 'GET',
			path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits?${query}`,
			headers: this.authHeaders,
			// 409: the repository is still empty.
			allowStatuses: [409],
		});
		if (res.status === 409) {
			return [];
		}
		if (!Array.isArray(res.json)) {
			throw new Error(`GitHub returned a malformed commit list for ${owner}/${repo}.`);
		}
		return res.json.map(mapGitHubCommit);
	}

	async getCommitChanges(owner: string, repo: string, commitSha: string): Promise<CommitFileChange[]> {
		const encOwner = encodeURIComponent(owner);
		const encRepo = encodeURIComponent(repo);
		const collectedFiles: CommitFileChange[] = [];
		for (let filePage = 1; filePage <= MAX_GITHUB_COMMIT_FILE_PAGES; filePage += 1) {
			const detail = await this.http.request<GitHubCommitDetailResponse>({
				method: 'GET',
				path: `/repos/${encOwner}/${encRepo}/commits/${encodeURIComponent(commitSha)}?per_page=100&page=${filePage}`,
				headers: this.authHeaders,
			});
			if (!Array.isArray(detail.json?.files)) {
				throw new Error(
					`GitHub returned a malformed commit detail for ${commitSha.slice(0, 7)}; aborting to prevent incomplete results.`,
				);
			}
			const pageFiles = detail.json.files;
			for (const f of pageFiles) {
				collectedFiles.push({
					path: f.filename,
					status: mapGitHubFileStatus(f.status),
					previousPath: f.previous_filename,
				});
			}
			if (pageFiles.length < 100) {
				break;
			}
			if (filePage === MAX_GITHUB_COMMIT_FILE_PAGES) {
				const linkHeader = getHeaderCaseInsensitive(detail.headers, 'link') ?? '';
				let hasNextPage = /rel\s*=\s*"?next"?/i.test(linkHeader);
				if (!linkHeader) {
					const probe = await this.http.request<GitHubCommitDetailResponse>({
						method: 'GET',
						path: `/repos/${encOwner}/${encRepo}/commits/${encodeURIComponent(commitSha)}?per_page=100&page=${filePage + 1}`,
						headers: this.authHeaders,
					});
					if (!Array.isArray(probe.json?.files)) {
						throw new Error(
							`GitHub returned a malformed commit detail for ${commitSha.slice(0, 7)}; aborting to prevent incomplete results.`,
						);
					}
					hasNextPage = probe.json.files.length > 0;
				}
				if (hasNextPage) {
					throw new Error(
						`GitHub commit ${commitSha.slice(0, 7)} file list exceeded ${MAX_GITHUB_COMMIT_FILE_PAGES * 100} files; aborting to prevent incomplete results.`,
					);
				}
			}
		}
		return collectedFiles;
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
		const encOwner = encodeURIComponent(owner);
		const encRepo = encodeURIComponent(repo);
		const limit = clampLimit(options.limit, 51, 20);
		const queryParts = [`sha=${encodeURIComponent(branch)}`, `per_page=${limit}`];
		if (options.remotePath) {
			queryParts.push(`path=${encodeURIComponent(options.remotePath)}`);
		}
		if (options.sinceIso) {
			queryParts.push(`since=${encodeURIComponent(options.sinceIso)}`);
		}
		const res = await this.http.request<GitHubCommitListItem[]>({
			method: 'GET',
			path: `/repos/${encOwner}/${encRepo}/commits?${queryParts.join('&')}`,
			headers: this.authHeaders,
			allowStatuses: [404, 409],
		});
		if (res.status === 404 || res.status === 409) {
			return [];
		}
		if (!Array.isArray(res.json)) {
			throw new Error(`GitHub returned a malformed commit list for ${owner}/${repo}.`);
		}

		const includeFiles = options.includeFiles ?? true;
		const out: BranchCommitDetail[] = [];
		const fileLimit = Math.min(res.json.length, 25);
		for (let i = 0; i < res.json.length; i += 1) {
			const item = res.json[i];
			if (!item) continue;
			const base = mapGitHubCommit(item);
			let files: CommitFileChange[] = [];
			if (includeFiles && i < fileLimit) {
				files = await this.getCommitChanges(owner, repo, item.sha);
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
	): Promise<CommitComparisonResult> {
		if (baseSha === headSha) {
			return { status: 'identical', commits: [], truncated: false };
		}
		const encOwner = encodeURIComponent(owner);
		const encRepo = encodeURIComponent(repo);
		const res = await this.http.request<GitHubCompareResponse>({
			method: 'GET',
			path: `/repos/${encOwner}/${encRepo}/compare/${encodeURIComponent(baseSha)}...${encodeURIComponent(headSha)}`,
			headers: this.authHeaders,
			allowStatuses: [404],
		});
		if (
			res.status === 404 ||
			!res.json ||
			!Array.isArray(res.json.commits) ||
			typeof res.json.total_commits !== 'number'
		) {
			return { status: 'unknown', commits: [], truncated: true };
		}
		const rawStatus = res.json.status;
		const status: CommitComparisonResult['status'] =
			rawStatus === 'ahead' ||
			rawStatus === 'identical' ||
			rawStatus === 'behind' ||
			rawStatus === 'diverged'
				? rawStatus
				: 'unknown';
		if (status === 'unknown') {
			return { status: 'unknown', commits: [], truncated: true };
		}
		const commits = res.json.commits.map(mapGitHubCommit);
		return {
			status,
			commits,
			truncated: res.json.total_commits > commits.length,
		};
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
			const bytes = base64ToBytes(res.json.content);
			if (typeof res.json.size === 'number' && bytes.byteLength !== res.json.size) {
				throw new Error(
					`GitHub returned incomplete content for "${remotePath}" at commit ${commitSha} (expected ${res.json.size} bytes, got ${bytes.byteLength}).`,
				);
			}
			if (typeof res.json.sha === 'string' && /^[0-9a-f]{40}$/i.test(res.json.sha)) {
				const computedSha = await gitBlobSha1Hex(bytes);
				if (computedSha !== res.json.sha.toLowerCase()) {
					throw new Error(
						`GitHub content integrity check failed for "${remotePath}" at commit ${commitSha} (SHA mismatch).`,
					);
				}
			}
			return bytes;
		}
		if (!res.json.sha) {
			throw new Error(`Remote file "${remotePath}" at commit ${commitSha} has no blob SHA.`);
		}
		return this.readBlob(owner, repo, res.json.sha);
	}

	async upsertNoteShare(params: UpsertNoteShareParams): Promise<NoteShareResult> {
		const fileName = params.filename.trim() || 'note.md';
		if (params.existingId) {
			const prevName = params.previousFilename?.trim();
			const filesPayload: Record<string, { filename?: string; content: string }> =
				prevName && prevName !== fileName
					? { [prevName]: { filename: fileName, content: params.content } }
					: { [fileName]: { content: params.content } };
			const updated = await this.http.request<GitHubGistResponse>({
				method: 'PATCH',
				path: `/gists/${encodeURIComponent(params.existingId)}`,
				headers: this.authHeaders,
				body: {
					description: params.description,
					files: filesPayload,
				},
				allowStatuses: [404],
			});
			// A gist deleted on the host is created again below.
			if (updated.status !== 404) {
				return {
					id: updated.json.id,
					url: updated.json.html_url,
					updated: true,
					isPublic: updated.json.public,
				};
			}
		}

		const created = await this.http.request<GitHubGistResponse>({
			method: 'POST',
			path: '/gists',
			headers: this.authHeaders,
			body: {
				description: params.description,
				public: Boolean(params.isPublic),
				files: {
					[fileName]: { content: params.content },
				},
			},
		});
		return {
			id: created.json.id,
			url: created.json.html_url,
			updated: false,
		};
	}

	async listIssuesPage(
		owner: string,
		repo: string,
		state: 'open' | 'closed' | 'all' = 'open',
		limit = 50,
	): Promise<{ issues: RemoteIssue[]; truncated: boolean }> {
		const encOwner = encodeURIComponent(owner);
		const encRepo = encodeURIComponent(repo);
		const targetLimit = clampLimit(limit, 100, 50);
		const fetchGoal = targetLimit + 1;
		const perPage = 100;
		const maxPages = 5;
		const collected: RemoteIssue[] = [];
		// A new issue between two requests moves the last one of a page to the next page.
		const seen = new Set<number>();
		let morePagesPossible = false;

		for (let page = 1; page <= maxPages && collected.length < fetchGoal; page += 1) {
			const res = await this.http.request<GitHubIssueResponse[]>({
				method: 'GET',
				path: `/repos/${encOwner}/${encRepo}/issues?state=${encodeURIComponent(state)}&per_page=${perPage}&page=${page}`,
				headers: this.authHeaders,
			});
			if (!Array.isArray(res.json)) {
				throw new Error(`GitHub returned a malformed issue list for ${owner}/${repo}.`);
			}
			const batch = res.json;
			for (const item of batch) {
				if (!item.pull_request && !seen.has(item.number)) {
					seen.add(item.number);
					collected.push(mapGitHubIssue(item));
					if (collected.length >= fetchGoal) {
						break;
					}
				}
			}
			if (batch.length < perPage) {
				morePagesPossible = false;
				break;
			}
			if (page === maxPages && collected.length < fetchGoal) {
				morePagesPossible = true;
			}
		}

		return {
			issues: collected.slice(0, targetLimit),
			truncated: collected.length > targetLimit || morePagesPossible,
		};
	}

	async listIssues(
		owner: string,
		repo: string,
		state: 'open' | 'closed' | 'all' = 'open',
		limit = 50,
	): Promise<RemoteIssue[]> {
		const page = await this.listIssuesPage(owner, repo, state, limit);
		return page.issues;
	}

	async createIssue(owner: string, repo: string, params: CreateIssueParams): Promise<RemoteIssue> {
		const encOwner = encodeURIComponent(owner);
		const encRepo = encodeURIComponent(repo);
		const res = await this.http.request<GitHubIssueResponse>({
			method: 'POST',
			path: `/repos/${encOwner}/${encRepo}/issues`,
			headers: this.authHeaders,
			body: {
				title: params.title,
				body: params.body,
				...(params.labels && params.labels.length > 0 ? { labels: params.labels } : {}),
			},
		});
		return mapGitHubIssue(res.json);
	}

	async getIssue(owner: string, repo: string, issueNumber: number): Promise<RemoteIssue | null> {
		const res = await this.http.request<GitHubIssueResponse>({
			method: 'GET',
			path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}`,
			headers: this.authHeaders,
			// 410: the issue was deleted.
			allowStatuses: [404, 410],
		});
		return res.status === 404 || res.status === 410 ? null : mapGitHubIssue(res.json);
	}

	async updateIssueState(
		owner: string,
		repo: string,
		issueNumber: number,
		state: 'open' | 'closed',
	): Promise<RemoteIssue> {
		const encOwner = encodeURIComponent(owner);
		const encRepo = encodeURIComponent(repo);
		const res = await this.http.request<GitHubIssueResponse>({
			method: 'PATCH',
			path: `/repos/${encOwner}/${encRepo}/issues/${issueNumber}`,
			headers: this.authHeaders,
			body: { state },
		});
		return mapGitHubIssue(res.json);
	}
}
