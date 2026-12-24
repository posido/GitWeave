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

export interface RemoteTreeEntry {
	path: string;
	sha: string;
	size: number;
	type: 'blob' | 'tree';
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
	dateIso: string;
	url: string;
}

export interface GitForgeProvider {
	readonly kind: ProviderKind;
	testConnection(): Promise<ConnectionTestResult>;
	listRepositories(): Promise<RemoteRepository[]>;
	listBranches(owner: string, repo: string): Promise<string[]>;
	getBranchHeadTree(owner: string, repo: string, branch: string): Promise<RemoteBranchTree>;
	readBlob(owner: string, repo: string, blobSha: string, remotePath: string): Promise<Uint8Array>;
	commitAtomicBatch(params: AtomicCommitRequest): Promise<AtomicCommitResult>;
	ensurePullRequest(params: EnsurePullRequestParams): Promise<PullRequestResult>;
	listFileHistory(
		owner: string,
		repo: string,
		branch: string,
		remotePath: string,
		limit?: number,
	): Promise<FileCommitEntry[]>;
	readFileAtCommit(
		owner: string,
		repo: string,
		commitSha: string,
		remotePath: string,
	): Promise<Uint8Array>;
}
