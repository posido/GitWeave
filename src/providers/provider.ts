import type { ProviderKind, PullRequestResult } from '../types';

export interface ConnectionTestResult {
	ok: boolean;
	username: string;
	rateLimitRemaining: number | null;
	message: string;
}

export interface RemoteRepository {
	owner: string;
	name: string;
	fullName: string;
	defaultBranch: string;
	isPrivate: boolean;
}

export interface CreateRepositoryParams {
	owner?: string;
	name: string;
	description?: string;
	isPrivate?: boolean;
}

export interface UpsertNoteShareParams {
	existingId?: string;
	previousFilename?: string;
	filename: string;
	content: string;
	description: string;
	isPublic?: boolean;
}

export interface NoteShareResult {
	id: string;
	url: string;
	updated: boolean;
	/** Visibility on the host, if the host reported it. */
	isPublic?: boolean;
}

export interface RemoteTreeEntry {
	path: string;
	sha: string;
	size: number;
	/** `commit` is a submodule: a link to a commit of another repository. */
	type: 'blob' | 'tree' | 'commit';
	mode?: string;
}

export interface RemoteBranchTree {
	branch: string;
	commitSha: string | null;
	treeSha: string | null;
	entries: RemoteTreeEntry[];
	isEmptyRepo: boolean;
}

export interface AtomicCommitFileChange {
	operation: 'create' | 'update' | 'delete' | 'rename';
	path: string;
	previousPath?: string;
	content?: Uint8Array;
	existingSha?: string;
	mode?: '100644' | '100755';
}

export interface AtomicCommitRequest {
	owner: string;
	repo: string;
	baseBranch: string;
	targetBranch: string;
	createBranchIfMissing: boolean;
	baseCommitSha: string | null;
	baseTreeSha: string | null;
	message: string;
	changes: AtomicCommitFileChange[];
}

export interface AtomicCommitResult {
	commitSha: string;
	branch: string;
	branchCreated: boolean;
}

export interface EnsurePullRequestParams {
	owner: string;
	repo: string;
	headBranch: string;
	baseBranch: string;
	title: string;
	body: string;
}

export interface FileCommitEntry {
	sha: string;
	shortSha: string;
	message: string;
	authorName: string;
	authorUsername?: string;
	committerUsername?: string;
	dateIso: string;
	url: string;
	verified?: boolean;
	verificationReason?: string;
}

export interface CommitComparisonResult {
	status: 'ahead' | 'identical' | 'behind' | 'diverged' | 'unknown';
	commits: FileCommitEntry[];
	truncated: boolean;
}

export interface CommitFileChange {
	path: string;
	status: 'added' | 'modified' | 'removed' | 'renamed';
	previousPath?: string;
}

export interface BranchCommitDetail extends FileCommitEntry {
	files: CommitFileChange[];
	filesOmitted?: boolean;
}

/** A commit of a branch without its files and signature. */
export interface CommitPointer {
	sha: string;
	message: string;
	dateIso: string;
}

export interface RemoteIssue {
	number: number;
	title: string;
	body: string;
	state: 'open' | 'closed';
	labels: string[];
	url: string;
	author: string;
	updatedAt: string;
}

export interface CreateIssueParams {
	title: string;
	body: string;
	labels?: string[];
}

export function validateRepositoryName(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed || trimmed === '.' || trimmed === '..' || trimmed.length > 100) {
		throw new Error(`Invalid repository name: "${raw}".`);
	}
	if (!/^[A-Za-z0-9._-]+$/.test(trimmed)) {
		throw new Error(
			`Repository name "${trimmed}" may only contain letters, digits, dots, underscores, and hyphens.`,
		);
	}
	return trimmed;
}

export interface GitForgeProvider {
	readonly kind: ProviderKind;
	testConnection(): Promise<ConnectionTestResult>;
	listRepositories(): Promise<RemoteRepository[]>;
	getRepositoryInfo(owner: string, repo: string): Promise<RemoteRepository>;
	createRepository(params: CreateRepositoryParams): Promise<RemoteRepository>;
	listBranches(owner: string, repo: string): Promise<string[]>;
	getBranchHeadTree(owner: string, repo: string, branch: string): Promise<RemoteBranchTree>;
	readBlob(owner: string, repo: string, blobSha: string, remotePath: string): Promise<Uint8Array>;
	commitAtomicBatch(params: AtomicCommitRequest): Promise<AtomicCommitResult>;
	ensurePullRequest(params: EnsurePullRequestParams): Promise<PullRequestResult>;
	/**
	 * Commits that touched exactly this path, newest first. Renames are not followed. `ref` is a branch or a
	 * commit SHA to start from.
	 */
	listFileHistory(
		owner: string,
		repo: string,
		ref: string,
		remotePath: string,
		limit?: number,
		page?: number,
	): Promise<FileCommitEntry[]>;
	/** One page of commits that lead to `ref`, newest first. Empty behind the first commit. */
	listCommitPage(owner: string, repo: string, ref: string, page: number, perPage: number): Promise<CommitPointer[]>;
	/** All files as they were at a commit. */
	getCommitTree(owner: string, repo: string, commitSha: string): Promise<RemoteTreeEntry[]>;
	/** What a commit changed compared to the one before it. */
	getCommitChanges(owner: string, repo: string, commitSha: string): Promise<CommitFileChange[]>;
	listRecentBranchCommits(
		owner: string,
		repo: string,
		branch: string,
		options?: { remotePath?: string; sinceIso?: string; limit?: number; includeFiles?: boolean; verifySignatures?: boolean },
	): Promise<BranchCommitDetail[]>;
	compareCommits(
		owner: string,
		repo: string,
		baseSha: string,
		headSha: string,
		options?: { verifySignatures?: boolean },
	): Promise<CommitComparisonResult>;
	readFileAtCommit(
		owner: string,
		repo: string,
		commitSha: string,
		remotePath: string,
	): Promise<Uint8Array>;
	upsertNoteShare(params: UpsertNoteShareParams): Promise<NoteShareResult>;
	listIssues(
		owner: string,
		repo: string,
		state?: 'open' | 'closed' | 'all',
		limit?: number,
	): Promise<RemoteIssue[]>;
	listIssuesPage?(
		owner: string,
		repo: string,
		state?: 'open' | 'closed' | 'all',
		limit?: number,
	): Promise<{ issues: RemoteIssue[]; truncated: boolean }>;
	/** Returns `null` if the issue does not exist (any more). */
	getIssue(owner: string, repo: string, issueNumber: number): Promise<RemoteIssue | null>;
	createIssue(owner: string, repo: string, params: CreateIssueParams): Promise<RemoteIssue>;
	updateIssueState(
		owner: string,
		repo: string,
		issueNumber: number,
		state: 'open' | 'closed',
	): Promise<RemoteIssue>;
}

/** Clamps a caller-supplied limit to a whole number so `NaN` or fractions never reach a query string. */
export function clampLimit(limit: number | undefined, max: number, fallback: number): number {
	const whole = limit !== undefined && Number.isFinite(limit) ? Math.trunc(limit) : fallback;
	return Math.min(max, Math.max(1, whole));
}
