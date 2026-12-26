import type { PullRequestResult } from '../types';
import { base64ToBytes, bytesToBase64, gitBlobSha1Hex } from '../util/encoding';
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

interface ForgejoUserResponse {
	login: string;
}

interface ForgejoRepoResponse {
	name: string;
	full_name: string;
	default_branch?: string;
	private: boolean;
	empty?: boolean;
	owner: { login: string };
}

interface ForgejoBranchResponse {
	name: string;
	commit: { id: string };
}

interface ForgejoTreeResponse {
	sha: string;
	truncated?: boolean;
	total_count?: number;
	tree?: Array<{
		path: string;
		sha: string;
		size?: number;
		type: string;
		mode?: string;
	}> | null;
}

interface ForgejoBlobResponse {
	content?: string | null;
	encoding?: string | null;
	size?: number;
}

interface ForgejoCommitResponse {
	commit: { sha: string; parents?: Array<{ sha: string }> | null };
}

interface ForgejoPullResponse {
	number: number;
	html_url: string;
	title: string;
	head: { ref: string; repo_id?: number };
	base: { ref: string; repo_id?: number };
}

interface ForgejoCommitFile {
	filename: string;
	status?: string;
}

interface ForgejoCommitListItem {
	sha: string;
	html_url: string;
	author?: { login?: string } | null;
	committer?: { login?: string } | null;
	parents?: Array<{ sha: string }> | null;
	verification?: { verified?: boolean; reason?: string } | null;
	files?: ForgejoCommitFile[] | null;
	commit: {
		message: string;
		author?: { name?: string; date?: string };
		committer?: { name?: string; date?: string };
		verification?: { verified?: boolean; reason?: string } | null;
	};
}

interface ForgejoCompareResponse {
	total_commits?: number;
	commits?: ForgejoCommitListItem[] | null;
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

interface ForgejoLabelResponse {
	id?: number;
	name?: string;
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
		committerUsername: item.committer?.login ?? '',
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

const FORGEJO_PAGE_SIZE = 50;
const MAX_FORGEJO_TREE_PAGES = 100;
const MAX_FORGEJO_PICKER_PAGES = 10;

function shouldContinueForgejoPagination(
	headers: Record<string, string>,
	batchLength: number,
	pageSize: number,
	fetchedCount: number,
): { hasMore: boolean; knownTotal: number | null } {
	const xHasMoreRaw = getHeaderCaseInsensitive(headers, 'x-hasmore');
	const xHasMore = xHasMoreRaw !== null ? xHasMoreRaw.trim().toLowerCase() : null;
	if (xHasMore !== null && xHasMore !== '' && xHasMore !== 'true' && xHasMore !== 'false') {
		throw new Error(`Invalid Forgejo X-HasMore header "${xHasMoreRaw}"; aborting pagination for safety.`);
	}
	const xTotalRaw = getHeaderCaseInsensitive(headers, 'x-total-count');
	const xTotalTrimmed = xTotalRaw !== null ? xTotalRaw.trim() : '';
	let knownTotal: number | null = null;
	if (xTotalTrimmed.length > 0) {
		if (!/^\d+$/.test(xTotalTrimmed)) {
			throw new Error(`Invalid Forgejo X-Total-Count header "${xTotalRaw}"; aborting pagination for safety.`);
		}
		knownTotal = Number.parseInt(xTotalTrimmed, 10);
	}
	if (xHasMore === 'false' && knownTotal !== null && fetchedCount < knownTotal) {
		throw new Error(
			`Forgejo returned contradictory pagination headers (X-HasMore: false with ${fetchedCount}/${knownTotal} items); aborting for safety.`,
		);
	}

	if (batchLength === 0) {
		if (xHasMore === 'true') {
			throw new Error(
				'Forgejo returned an empty page while X-HasMore is true; aborting pagination for safety.',
			);
		}
		if (knownTotal !== null && fetchedCount < knownTotal) {
			throw new Error(
				`Forgejo returned an empty page before reaching X-Total-Count (${fetchedCount}/${knownTotal}); aborting for safety.`,
			);
		}
		return { hasMore: false, knownTotal };
	}
	if (xHasMore === 'true') {
		return { hasMore: true, knownTotal };
	}
	if (xHasMore === 'false') {
		return { hasMore: false, knownTotal };
	}
	if (knownTotal !== null) {
		return { hasMore: fetchedCount < knownTotal, knownTotal };
	}
	return { hasMore: batchLength >= pageSize, knownTotal: null };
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
		const repos: RemoteRepository[] = [];
		const seen = new Set<string>();
		let fetched = 0;
		for (let page = 1; page <= MAX_FORGEJO_PICKER_PAGES; page += 1) {
			const res = await this.http.request<ForgejoRepoResponse[]>({
				method: 'GET',
				path: `/user/repos?limit=${FORGEJO_PAGE_SIZE}&page=${page}`,
				headers: this.authHeaders,
			});
			if (!Array.isArray(res.json)) {
				throw new Error('Forgejo returned a malformed repository list response; aborting pagination.');
			}
			const batch = res.json;
			fetched += batch.length;
			for (const repo of batch) {
				if (seen.has(repo.full_name)) continue;
				seen.add(repo.full_name);
				repos.push({
					owner: repo.owner.login,
					name: repo.name,
					fullName: repo.full_name,
					defaultBranch: repo.default_branch || 'main',
					isPrivate: Boolean(repo.private),
				});
			}
			const pageInfo = shouldContinueForgejoPagination(res.headers, batch.length, FORGEJO_PAGE_SIZE, fetched);
			if (!pageInfo.hasMore) {
				break;
			}
		}
		return repos;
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
		const encOwner = encodeURIComponent(owner);
		const encRepo = encodeURIComponent(repo);
		const branches: string[] = [];
		const seen = new Set<string>();
		let fetched = 0;
		for (let page = 1; page <= MAX_FORGEJO_PICKER_PAGES; page += 1) {
			const res = await this.http.request<ForgejoBranchResponse[]>({
				method: 'GET',
				path: `/repos/${encOwner}/${encRepo}/branches?limit=${FORGEJO_PAGE_SIZE}&page=${page}`,
				headers: this.authHeaders,
			});
			if (!Array.isArray(res.json)) {
				throw new Error(
					`Forgejo returned a malformed branch list response for ${owner}/${repo}; aborting pagination.`,
				);
			}
			const batch = res.json;
			fetched += batch.length;
			for (const branch of batch) {
				if (seen.has(branch.name)) continue;
				seen.add(branch.name);
				branches.push(branch.name);
			}
			const pageInfo = shouldContinueForgejoPagination(res.headers, batch.length, FORGEJO_PAGE_SIZE, fetched);
			if (!pageInfo.hasMore) {
				break;
			}
		}
		return branches;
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
			const repoRes = await this.http.request<ForgejoRepoResponse>({
				method: 'GET',
				path: `/repos/${encOwner}/${encRepo}`,
				headers: this.authHeaders,
			});
			return {
				branch,
				commitSha: null,
				treeSha: null,
				entries: [],
				isEmptyRepo: Boolean(repoRes.json?.empty),
			};
		}

		const commitSha = branchRes.json?.commit?.id;
		if (typeof commitSha !== 'string' || commitSha.trim().length === 0) {
			throw new Error(
				`Forgejo returned a malformed branch commit SHA for ${owner}/${repo}@${branch}; aborting to prevent accidental deletions.`,
			);
		}
		const { entries, treeSha } = await this.readTree(owner, repo, commitSha, branch);
		return {
			branch,
			commitSha,
			treeSha,
			entries,
			isEmptyRepo: false,
		};
	}

	async getCommitTree(owner: string, repo: string, commitSha: string): Promise<RemoteTreeEntry[]> {
		return (await this.readTree(owner, repo, commitSha, commitSha.slice(0, 7))).entries;
	}

	private async readTree(
		owner: string,
		repo: string,
		commitSha: string,
		label: string,
	): Promise<{ entries: RemoteTreeEntry[]; treeSha: string | null }> {
		const encOwner = encodeURIComponent(owner);
		const encRepo = encodeURIComponent(repo);
		const entries: RemoteTreeEntry[] = [];
		const seenPaths = new Set<string>();
		let rootTreeSha: string | null = null;

		for (let page = 1; page <= MAX_FORGEJO_TREE_PAGES; page += 1) {
			const treeRes = await this.http.request<ForgejoTreeResponse>({
				method: 'GET',
				path: `/repos/${encOwner}/${encRepo}/git/trees/${encodeURIComponent(commitSha)}?recursive=1&page=${page}&per_page=1000`,
				headers: this.authHeaders,
			});

			const hasValidTotalCount =
				treeRes.json?.total_count === undefined ||
				(typeof treeRes.json.total_count === 'number' &&
					Number.isInteger(treeRes.json.total_count) &&
					treeRes.json.total_count >= 0);
			const isEmptyTreeSha =
				treeRes.json?.sha === '4b825dc642cb6eb9a060e54bf8d69288fbee4904' ||
				treeRes.json?.sha === '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321';
			const isValidEmptyOrTerminalNullTree =
				!treeRes.json?.truncated &&
				((page === 1 &&
					isEmptyTreeSha &&
					(treeRes.json?.total_count === undefined || treeRes.json.total_count === 0)) ||
					(page > 1 &&
						typeof treeRes.json?.total_count === 'number' &&
						treeRes.json.total_count > 0 &&
						seenPaths.size === treeRes.json.total_count));

			if (
				!treeRes.json ||
				typeof treeRes.json.sha !== 'string' ||
				treeRes.json.sha.trim().length === 0 ||
				!hasValidTotalCount ||
				(treeRes.json.tree !== null && treeRes.json.tree !== undefined && !Array.isArray(treeRes.json.tree)) ||
				(!Array.isArray(treeRes.json.tree) && !isValidEmptyOrTerminalNullTree)
			) {
				throw new Error(
					`Forgejo returned a malformed repository tree response for ${owner}/${repo}@${label}; aborting to prevent accidental deletions.`,
				);
			}

			if (rootTreeSha === null) {
				rootTreeSha = treeRes.json.sha;
			} else if (rootTreeSha !== treeRes.json.sha) {
				throw new Error(
					`Forgejo repository tree SHA changed mid-pagination for ${owner}/${repo}@${label}; aborting to prevent accidental deletions.`,
				);
			}

			const rawTree = Array.isArray(treeRes.json.tree) ? treeRes.json.tree : [];
			let newItemsOnPage = 0;
			for (const item of rawTree) {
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
						`Forgejo returned a malformed tree entry for ${owner}/${repo}@${label}; aborting to prevent accidental deletions.`,
					);
				}
				if (seenPaths.has(item.path)) {
					continue;
				}
				seenPaths.add(item.path);
				newItemsOnPage += 1;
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

			if (typeof treeRes.json.total_count === 'number' && treeRes.json.total_count < seenPaths.size) {
				throw new Error(
					`Forgejo returned contradictory tree total_count (${treeRes.json.total_count} < ${seenPaths.size}) for ${owner}/${repo}@${label}; aborting to prevent accidental deletions.`,
				);
			}
			if (typeof treeRes.json.total_count === 'number' && seenPaths.size === treeRes.json.total_count) {
				break;
			}
			if (!treeRes.json.truncated) {
				if (typeof treeRes.json.total_count === 'number' && seenPaths.size !== treeRes.json.total_count) {
					throw new Error(
						`Forgejo returned an incomplete repository tree for ${owner}/${repo}@${label}; aborting to prevent accidental deletions.`,
					);
				}
				break;
			}
			if (rawTree.length === 0 || newItemsOnPage === 0 || page >= MAX_FORGEJO_TREE_PAGES) {
				throw new Error(
					`Forgejo truncated the recursive tree for ${owner}/${repo}@${label}; aborting to prevent accidental deletions.`,
				);
			}
		}

		return { entries, treeSha: rootTreeSha };
	}

	async readBlob(owner: string, repo: string, blobSha: string): Promise<Uint8Array> {
		const res = await this.http.request<ForgejoBlobResponse>({
			method: 'GET',
			path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs/${encodeURIComponent(blobSha)}`,
			headers: this.authHeaders,
		});
		if (!res.json || typeof res.json.size !== 'number' || res.json.size < 0) {
			throw new Error(
				`Forgejo returned a malformed blob response for ${blobSha.slice(0, 7)}; aborting to prevent data loss.`,
			);
		}
		let bytes: Uint8Array;
		if (res.json.size === 0) {
			if (typeof res.json.content === 'string' && res.json.content.length > 0) {
				if (typeof res.json.encoding !== 'string' || res.json.encoding.toLowerCase() !== 'base64') {
					throw new Error(
						`Forgejo returned missing or unsupported encoding "${String(res.json.encoding)}" for blob ${blobSha.slice(0, 7)}; aborting to prevent data loss.`,
					);
				}
				bytes = base64ToBytes(res.json.content);
			} else {
				bytes = new Uint8Array();
			}
		} else {
			if (typeof res.json.content !== 'string' || res.json.content.length === 0) {
				throw new Error(
					`Forgejo returned incomplete content for blob ${blobSha.slice(0, 7)} (expected ${res.json.size} bytes, got 0; the file may exceed the server's API blob size limit); aborting to prevent data loss.`,
				);
			}
			if (typeof res.json.encoding !== 'string' || res.json.encoding.toLowerCase() !== 'base64') {
				throw new Error(
					`Forgejo returned missing or unsupported encoding "${String(res.json.encoding)}" for blob ${blobSha.slice(0, 7)}; aborting to prevent data loss.`,
				);
			}
			bytes = base64ToBytes(res.json.content);
		}
		if (bytes.byteLength !== res.json.size) {
			throw new Error(
				`Forgejo returned incomplete content for blob ${blobSha.slice(0, 7)} (expected ${res.json.size} bytes, got ${bytes.byteLength}; the file may exceed the server's API blob size limit); aborting to prevent data loss.`,
			);
		}
		if (/^[0-9a-f]{40}$/i.test(blobSha) && (await gitBlobSha1Hex(bytes)) !== blobSha.toLowerCase()) {
			throw new Error(
				`Forgejo blob integrity check failed for ${blobSha.slice(0, 7)} (SHA mismatch); aborting to prevent data loss.`,
			);
		}
		return bytes;
	}

	async commitAtomicBatch(params: AtomicCommitRequest): Promise<AtomicCommitResult> {
		const encOwner = encodeURIComponent(params.owner);
		const encRepo = encodeURIComponent(params.repo);

		let branchCreated = false;
		let newBranch: string | undefined;
		let existingTargetBranchSha: string | null = null;
		if (params.createBranchIfMissing && params.targetBranch !== params.baseBranch) {
			const existing = await this.http.request<ForgejoBranchResponse>({
				method: 'GET',
				path: `/repos/${encOwner}/${encRepo}/branches/${encodePathSegments(params.targetBranch)}`,
				headers: this.authHeaders,
				allowStatuses: [404],
			});
			if (existing.status === 404) {
				newBranch = params.targetBranch;
				branchCreated = true;
			} else if (existing.status === 200) {
				existingTargetBranchSha = existing.json?.commit?.id ?? null;
			}
		}

		if (params.baseCommitSha) {
			const branchToCheck = branchCreated ? params.baseBranch : params.targetBranch;
			let currentHeadSha = !branchCreated ? existingTargetBranchSha : null;
			if (currentHeadSha === null) {
				const headCheck = await this.http.request<ForgejoBranchResponse>({
					method: 'GET',
					path: `/repos/${encOwner}/${encRepo}/branches/${encodePathSegments(branchToCheck)}`,
					headers: this.authHeaders,
					allowStatuses: [404],
				});
				if (headCheck.status === 200) {
					currentHeadSha = headCheck.json?.commit?.id ?? null;
				}
			}
			if (!currentHeadSha) {
				throw new Error(
					`Unable to verify Forgejo branch "${branchToCheck}" head against planned base ${params.baseCommitSha.slice(0, 7)}; aborting commit for safety.`,
				);
			}
			if (currentHeadSha !== params.baseCommitSha) {
				throw new Error(
					`Forgejo branch "${branchToCheck}" changed remotely since planning (${params.baseCommitSha.slice(0, 7)} -> ${currentHeadSha.slice(0, 7)}). Re-run sync to merge remote changes cleanly.`,
				);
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
			if (!change.content) {
				throw new Error(`Missing blob content for "${change.path}".`);
			}
			if (change.operation === 'rename' && change.previousPath) {
				return {
					operation: 'update',
					path: change.path,
					from_path: change.previousPath,
					sha: change.existingSha ?? '',
					content: bytesToBase64(change.content),
				};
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

		const assertCommitParent = (
			commitSha: string,
			parents: Array<{ sha?: string }> | null | undefined,
			expectedParentSha: string,
		): void => {
			if (!expectedParentSha) {
				return;
			}
			if (!Array.isArray(parents) || parents.length !== 1 || parents[0]?.sha !== expectedParentSha) {
				throw new Error(
					`Forgejo commit ${commitSha.slice(0, 7)} parent does not match planned base ${expectedParentSha.slice(0, 7)}; re-run sync to verify concurrent remote commits.`,
				);
			}
		};

		const rawBatchJson: unknown = batchRes.json;
		const batchErrorMessage =
			typeof rawBatchJson === 'object' &&
			rawBatchJson !== null &&
			'message' in rawBatchJson &&
			typeof (rawBatchJson as { message?: unknown }).message === 'string'
				? (rawBatchJson as { message: string }).message.trim()
				: '';
		if (batchRes.status === 404 && batchErrorMessage.length > 0) {
			throw new Error(
				`Forgejo rejected batch commit for "${params.targetBranch}" with HTTP 404: ${batchErrorMessage}.`,
			);
		}
		if (batchRes.status !== 404 && batchRes.status !== 405) {
			assertCommitParent(batchRes.json.commit.sha, batchRes.json.commit.parents, params.baseCommitSha ?? '');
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
			let stepRes: { json: ForgejoCommitResponse };
			if (change.operation === 'delete') {
				stepRes = await this.http.request<ForgejoCommitResponse>({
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
			} else {
				if (!change.content) {
					throw new Error(`Missing blob content for "${change.path}".`);
				}
				const method = change.operation === 'create' ? 'POST' : 'PUT';
				stepRes = await this.http.request<ForgejoCommitResponse>({
					method,
					path: fileEndpoint,
					headers: this.authHeaders,
					body: {
						branch: branchArg,
						...(pendingNewBranch ? { new_branch: pendingNewBranch } : {}),
						message: params.message,
						content: bytesToBase64(change.content),
						...(change.existingSha ? { sha: change.existingSha } : {}),
						...(change.previousPath ? { from_path: change.previousPath } : {}),
					},
				});
			}
			assertCommitParent(stepRes.json.commit.sha, stepRes.json.commit.parents, lastCommitSha);
			lastCommitSha = stepRes.json.commit.sha;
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
		let openPr: ForgejoPullResponse | undefined;
		let fetchedPrs = 0;
		const maxPrPages = 20;

		for (let page = 1; page <= maxPrPages; page += 1) {
			const existing = await this.http.request<ForgejoPullResponse[]>({
				method: 'GET',
				path: `/repos/${encOwner}/${encRepo}/pulls?state=open&limit=${FORGEJO_PAGE_SIZE}&page=${page}`,
				headers: this.authHeaders,
			});
			if (!Array.isArray(existing.json)) {
				throw new Error(
					`Forgejo returned a malformed pull request list for ${params.owner}/${params.repo}; aborting to avoid duplicate PRs.`,
				);
			}
			const batch = existing.json;
			fetchedPrs += batch.length;
			openPr = batch.find(
				(pr) =>
					pr.head.ref === params.headBranch &&
					pr.base.ref === params.baseBranch &&
					typeof pr.head.repo_id === 'number' &&
					typeof pr.base.repo_id === 'number' &&
					pr.head.repo_id === pr.base.repo_id,
			);
			if (openPr) {
				break;
			}
			const pageInfo = shouldContinueForgejoPagination(
				existing.headers,
				batch.length,
				FORGEJO_PAGE_SIZE,
				fetchedPrs,
			);
			if (!pageInfo.hasMore) {
				break;
			}
		}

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
		ref: string,
		remotePath: string,
		limit = 20,
		page = 1,
	): Promise<FileCommitEntry[]> {
		const encOwner = encodeURIComponent(owner);
		const encRepo = encodeURIComponent(repo);
		const clampedLimit = clampLimit(limit, 100, 20);
		const query = `sha=${encodeURIComponent(ref)}&path=${encodeURIComponent(remotePath)}&limit=${clampedLimit}&page=${page}`;
		const res = await this.http.request<ForgejoCommitListItem[]>({
			method: 'GET',
			path: `/repos/${encOwner}/${encRepo}/commits?${query}`,
			headers: this.authHeaders,
			// 404: no commit touches this path yet. 409: the repository is still empty.
			allowStatuses: [404, 409],
		});
		if (res.status === 404) {
			// Lost access and a deleted branch also answer 404; this request then reports the real problem.
			const refPath = /^[0-9a-f]{40,64}$/i.test(ref) ? `git/commits/${ref}` : `branches/${encodePathSegments(ref)}`;
			await this.http.request({
				method: 'GET',
				path: `/repos/${encOwner}/${encRepo}/${refPath}`,
				headers: this.authHeaders,
			});
			return [];
		}
		if (res.status === 409) {
			return [];
		}
		if (!Array.isArray(res.json)) {
			throw new Error(
				`Forgejo returned a malformed file history response for ${owner}/${repo}:${remotePath}.`,
			);
		}
		return res.json.map(mapForgejoCommit);
	}

	async listCommitPage(
		owner: string,
		repo: string,
		ref: string,
		page: number,
		perPage: number,
	): Promise<CommitPointer[]> {
		// Without these options, Forgejo also computes the changed files of every commit.
		const query = `sha=${encodeURIComponent(ref)}&limit=${perPage}&page=${page}&stat=false&verification=false&files=false`;
		const res = await this.http.request<ForgejoCommitListItem[]>({
			method: 'GET',
			path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits?${query}`,
			headers: this.authHeaders,
			// 404: no commits this far back. 409: the repository is still empty.
			allowStatuses: [404, 409],
		});
		if (res.status === 404 || res.status === 409) {
			return [];
		}
		if (!Array.isArray(res.json)) {
			throw new Error(`Forgejo returned a malformed commit list for ${owner}/${repo}.`);
		}
		return res.json.map(mapForgejoCommit);
	}

	/** Forgejo reports a rename as one removed and one added file. */
	async getCommitChanges(owner: string, repo: string, commitSha: string): Promise<CommitFileChange[]> {
		const res = await this.http.request<ForgejoCommitListItem>({
			method: 'GET',
			path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/commits/${encodeURIComponent(commitSha)}?stat=false&verification=false`,
			headers: this.authHeaders,
		});
		const files: unknown = res.json?.files;
		// Old servers leave out the status. Without it, a deletion would look like an edit.
		if (!Array.isArray(files) || files.some((file: ForgejoCommitFile) => typeof file?.status !== 'string')) {
			throw new Error(`Forgejo did not report what commit ${commitSha.slice(0, 7)} changed.`);
		}
		return files.map((file: ForgejoCommitFile) => ({
			path: file.filename,
			status: mapForgejoFileStatus(file.status),
		}));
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
		const targetLimit = clampLimit(options.limit, 51, 20);
		const rawItems: ForgejoCommitListItem[] = [];
		const seenShas = new Set<string>();
		let rawFetchedCount = 0;
		let page = 1;
		const maxPages = 10;

		while (rawItems.length < targetLimit && page <= maxPages) {
			const queryParts = [
				`sha=${encodeURIComponent(branch)}`,
				`limit=${FORGEJO_PAGE_SIZE}`,
				`page=${page}`,
			];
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
			if (res.status === 404 || res.status === 409) {
				break;
			}
			if (!Array.isArray(res.json)) {
				throw new Error(`Forgejo returned a malformed commit list for ${owner}/${repo}.`);
			}
			const batch = res.json;
			rawFetchedCount += batch.length;
			for (const item of batch) {
				if (!seenShas.has(item.sha)) {
					seenShas.add(item.sha);
					rawItems.push(item);
					if (rawItems.length >= targetLimit) {
						break;
					}
				}
			}
			const pageInfo = shouldContinueForgejoPagination(
				res.headers,
				batch.length,
				FORGEJO_PAGE_SIZE,
				rawFetchedCount,
			);
			if (!pageInfo.hasMore) {
				break;
			}
			page += 1;
		}

		const sinceMs = options.sinceIso ? Date.parse(options.sinceIso) : Number.NaN;
		const includeFiles = options.includeFiles ?? true;
		const out: BranchCommitDetail[] = [];
		for (const item of rawItems) {
			const base = mapForgejoCommit(item);
			const filterDateIso = item.commit.committer?.date ?? base.dateIso;
			if (Number.isFinite(sinceMs) && filterDateIso) {
				const commitMs = Date.parse(filterDateIso);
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
		const res = await this.http.request<ForgejoCompareResponse>({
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
		const rawCommits = res.json.commits;
		const commits = rawCommits.map(mapForgejoCommit);
		const truncated = res.json.total_commits > commits.length;
		if (commits.length === 0) {
			return { status: truncated ? 'unknown' : 'behind', commits: [], truncated };
		}
		if (!truncated) {
			const hasParentMetadata = rawCommits.every((c) => Array.isArray(c.parents) && c.parents.length > 0);
			if (!hasParentMetadata) {
				return { status: 'unknown', commits, truncated: true };
			}
			if (!rawCommits.some((c) => c.parents?.some((p) => p.sha === baseSha))) {
				return { status: 'diverged', commits, truncated: false };
			}
		}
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
		const encOwner = encodeURIComponent(owner);
		const encRepo = encodeURIComponent(repo);
		const res = await this.http.request({
			method: 'GET',
			path: `/repos/${encOwner}/${encRepo}/raw/${encodePathSegments(remotePath)}?ref=${encodeURIComponent(commitSha)}`,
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
					`Forgejo returned incomplete content for "${remotePath}" at commit ${commitSha} (expected ${expected} bytes, got ${bytes.byteLength}).`,
				);
			}
		}
		return bytes;
	}

	upsertNoteShare(_params: UpsertNoteShareParams): Promise<NoteShareResult> {
		return Promise.reject(
			new Error(
				'Forgejo/Gitea REST v1 does not expose standalone gists or snippets. Select a GitHub or GitLab account to share individual notes.',
			),
		);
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
		const collected: RemoteIssue[] = [];
		const seenNumbers = new Set<number>();
		let rawFetchedCount = 0;
		let truncated = false;
		let page = 1;
		const maxPages = 10;

		while (collected.length < fetchGoal && page <= maxPages) {
			const res = await this.http.request<ForgejoIssueResponse[]>({
				method: 'GET',
				path: `/repos/${encOwner}/${encRepo}/issues?type=issues&state=${encodeURIComponent(state)}&limit=${FORGEJO_PAGE_SIZE}&page=${page}`,
				headers: this.authHeaders,
			});
			if (!Array.isArray(res.json)) {
				throw new Error(
					`Forgejo returned a malformed issue list for ${owner}/${repo}; aborting issue sync.`,
				);
			}
			const batch = res.json;
			rawFetchedCount += batch.length;
			for (const item of batch) {
				if (!seenNumbers.has(item.number)) {
					seenNumbers.add(item.number);
					collected.push(mapForgejoIssue(item));
					if (collected.length >= fetchGoal) {
						break;
					}
				}
			}
			const pageInfo = shouldContinueForgejoPagination(
				res.headers,
				batch.length,
				FORGEJO_PAGE_SIZE,
				rawFetchedCount,
			);
			if (pageInfo.knownTotal !== null && pageInfo.knownTotal > targetLimit) {
				truncated = true;
			}
			if (collected.length >= fetchGoal || !pageInfo.hasMore) {
				break;
			}
			if (page === maxPages && pageInfo.hasMore) {
				truncated = true;
			}
			page += 1;
		}

		return {
			issues: collected.slice(0, targetLimit),
			truncated: truncated || collected.length > targetLimit,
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
		let labelIds: number[] | undefined;

		if (params.labels && params.labels.length > 0) {
			const requested = params.labels.map((l) => l.trim()).filter((l) => l.length > 0);
			if (requested.length > 0) {
				const byLowerName = new Map<string, number>();
				const hasAllLabels = (): boolean => requested.every((name) => byLowerName.has(name.toLowerCase()));
				const collectLabels = async (basePath: string): Promise<number> => {
					let fetchedLabels = 0;
					const maxLabelPages = 20;
					for (let labelPage = 1; labelPage <= maxLabelPages && !hasAllLabels(); labelPage += 1) {
						const labelsRes = await this.http.request<ForgejoLabelResponse[]>({
							method: 'GET',
							path: `${basePath}/labels?limit=${FORGEJO_PAGE_SIZE}&page=${labelPage}`,
							headers: this.authHeaders,
							allowStatuses: [403, 404],
						});
						if (labelsRes.status !== 200 || !Array.isArray(labelsRes.json)) {
							return labelsRes.status === 200 ? 502 : labelsRes.status;
						}
						const batch = labelsRes.json;
						fetchedLabels += batch.length;
						for (const item of batch) {
							const lowerName = typeof item.name === 'string' ? item.name.trim().toLowerCase() : '';
							if (typeof item.id === 'number' && lowerName && !byLowerName.has(lowerName)) {
								byLowerName.set(lowerName, item.id);
							}
						}
						const pageInfo = shouldContinueForgejoPagination(
							labelsRes.headers,
							batch.length,
							FORGEJO_PAGE_SIZE,
							fetchedLabels,
						);
						if (!pageInfo.hasMore) {
							break;
						}
					}
					return 200;
				};
				if ((await collectLabels(`/repos/${encOwner}/${encRepo}`)) !== 200) {
					throw new Error(
						`Unable to resolve Forgejo label IDs for "${owner}/${repo}". Omit labels or ensure your token can read repository labels.`,
					);
				}
				// Organizations share labels across repositories; user accounts answer 404 here.
				const orgStatus = hasAllLabels() ? 200 : await collectLabels(`/orgs/${encOwner}`);
				const resolvedIds: number[] = [];
				const missing: string[] = [];
				for (const name of requested) {
					const foundId = byLowerName.get(name.toLowerCase());
					if (foundId !== undefined) {
						resolvedIds.push(foundId);
					} else {
						missing.push(name);
					}
				}
				if (missing.length > 0 && orgStatus === 403) {
					throw new Error(
						`Label(s) not found in "${owner}/${repo}": ${missing.join(', ')}. They may be organization labels, which this token cannot read. Grant it "organization: read" or omit the labels.`,
					);
				}
				if (missing.length > 0) {
					throw new Error(
						`Forgejo repository "${owner}/${repo}" has no existing label(s): ${missing.join(', ')}. Create them on the host first or omit them.`,
					);
				}
				labelIds = Array.from(new Set(resolvedIds));
			}
		}

		const res = await this.http.request<ForgejoIssueResponse>({
			method: 'POST',
			path: `/repos/${encOwner}/${encRepo}/issues`,
			headers: this.authHeaders,
			body: {
				title: params.title,
				body: params.body,
				...(labelIds && labelIds.length > 0 ? { labels: labelIds } : {}),
			},
		});
		return mapForgejoIssue(res.json);
	}

	async getIssue(owner: string, repo: string, issueNumber: number): Promise<RemoteIssue | null> {
		const res = await this.http.request<ForgejoIssueResponse>({
			method: 'GET',
			path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}`,
			headers: this.authHeaders,
			allowStatuses: [404],
		});
		return res.status === 404 ? null : mapForgejoIssue(res.json);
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
