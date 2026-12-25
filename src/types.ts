export type ProviderKind = 'github' | 'gitlab' | 'forgejo';

export type SyncDirection = 'bidirectional' | 'push-only' | 'pull-only';

export type BranchSyncMode = 'direct' | 'pull-request';

export type TransformProfile = 'none' | 'github-commonmark' | 'quartz-astro';

export type SyncSchedule = 'manual' | 'interval' | 'on-save' | 'on-startup';

export type NotificationLevel = 'all' | 'errors-only' | 'silent';

export type LocalePreference = 'auto' | 'en' | 'de';

export interface ProviderAccount {
	id: string;
	kind: ProviderKind;
	label: string;
	apiBaseUrl: string;
	secretKeyId: string;
	allowInsecureLocalhost: boolean;
}

export interface MappingTarget {
	id: string;
	accountId: string;
	owner: string;
	repo: string;
	branch: string;
	remotePath: string;
	branchMode: BranchSyncMode;
	draftBranchPrefix: string;
	prTitleTemplate: string;
}

export interface PrivacyGateConfig {
	enabled: boolean;
	secretScanEnabled: boolean;
	requirePublishFrontmatter: boolean;
	excludeFrontmatterKey: string;
	stripPrivateBlocks: boolean;
	allowedRuleIds: string[];
}

export interface EncryptionConfig {
	enabled: boolean;
	secretKeyId: string;
	saltBase64: string;
	kdfIterations: number;
}

export interface FolderMapping {
	id: string;
	label: string;
	enabled: boolean;
	localFolder: string;
	targets: MappingTarget[];
	direction: SyncDirection;
	schedule: SyncSchedule;
	intervalMinutes: number;
	transformProfile: TransformProfile;
	assetRemoteDir: string;
	privacyGate: PrivacyGateConfig;
	encryption: EncryptionConfig;
	requirePrivateRepo: boolean;
	requireSignedCommits: boolean;
	trustedCommitAuthors: string[];
}

export interface TrackedFileState {
	path: string;
	localBlobSha: string;
	remoteBlobSha: string;
	baseBlobSha: string;
	lastSyncedAt: string;
	encrypted: boolean;
	/** Local bytes and render settings of the last sync. While they match, the note counts as unchanged. */
	localRawKey?: string;
	/** Set after a passphrase change until the file was uploaded with the new passphrase. */
	reencrypt?: boolean;
}

export interface DraftBranchFileState {
	localPlainSha: string;
	remoteBlobSha: string;
	deleted?: boolean;
	resolvedBaseRemoteSha?: string;
	baseRemoteSha?: string;
	localRawKey?: string;
}

export interface TargetSyncState {
	targetId: string;
	/** Vault folder that `files` describes. */
	localFolder?: string;
	lastCommitSha: string | null;
	lastSyncedAt: string | null;
	lastError: string | null;
	files: Record<string, TrackedFileState>;
	ownCommitShas?: string[];
	draftBranches?: Record<string, Record<string, DraftBranchFileState>>;
	pendingPrBranches?: string[];
	/** Commit up to which signatures were checked. Only set while it lags behind `lastCommitSha`. */
	lastVerifiedCommitSha?: string | null;
	/** Untracked remote files left alone because their encryption does not match the mapping. */
	heldRemoteFiles?: Record<string, string>;
}

export type JournalPhase =
	| 'idle'
	| 'planned'
	| 'uploading_blobs'
	| 'committing_remote'
	| 'opening_pr'
	| 'applying_local'
	| 'checkpointed'
	| 'failed'
	| 'rolled_back';

export type PlannedOperationKind =
	| 'unchanged'
	| 'push-create'
	| 'push-update'
	| 'push-delete'
	| 'push-rename'
	| 'pull-create'
	| 'pull-update'
	| 'pull-delete'
	| 'pull-rename'
	| 'three-way-merge'
	| 'conflict'
	| 'excluded-by-gate'
	| 'blocked-by-secret'
	| 'unstaged-skip';

export interface SecretFinding {
	path: string;
	line: number;
	ruleId: string;
	ruleLabel: string;
	redactedPreview: string;
	fingerprint?: string;
	/** Checksum of path, rule and credential. A permanent approval stores only this. */
	approvalKey?: string;
	/** Set by the scan command for findings that no longer stop a sync. */
	isAlwaysAllowed?: boolean;
}

export interface OversizedFileEntry {
	path: string;
	vaultPath: string;
	sizeBytes: number;
	extension: string;
}

export interface PlannedOperation {
	kind: PlannedOperationKind;
	path: string;
	previousPath?: string;
	localSha?: string;
	remoteSha?: string;
	baseSha?: string;
	byteDelta: number;
	reason?: string;
	secretFindings?: SecretFinding[];
	strippedBlocks?: number;
}

export interface SyncJournalEntry {
	runId: string;
	mappingId: string;
	targetId: string;
	phase: JournalPhase;
	startedAt: string;
	updatedAt: string;
	baseCommitSha: string | null;
	newCommitSha: string | null;
	snapshotDir: string | null;
	plannedOperationCount: number;
	error: string | null;
}

export interface SyncLogEntry {
	timestamp: string;
	level: 'info' | 'warn' | 'error';
	mappingId?: string;
	targetId?: string;
	message: string;
}

export interface GitWeaveSettings {
	schemaVersion: number;
	locale: LocalePreference;
	notificationLevel: NotificationLevel;
	backupRetentionDays: number;
	maxFileSizeMb: number;
	commitMessageTemplate: string;
	globalExcludes: string[];
	accounts: ProviderAccount[];
	mappings: FolderMapping[];
}

export interface DeviceSyncState {
	targetStates: Record<string, TargetSyncState>;
	activeJournal: SyncJournalEntry | null;
}

export interface GitWeavePersistedData {
	settings: GitWeaveSettings;
	targetStates: Record<string, TargetSyncState>;
	activeJournal: SyncJournalEntry | null;
	recentLogs: SyncLogEntry[];
	/** Device that `targetStates` and `activeJournal` belong to. */
	deviceId?: string;
	/** Sync states of other devices that share this `data.json` through a file sync service. */
	otherDevices?: Record<string, DeviceSyncState>;
}

export interface ReconcileAbort {
	code:
		| 'MISSING_LOCAL_FOLDER'
		| 'REMOTE_BRANCH_MISSING'
		| 'REMOTE_PATH_IS_SYMLINK'
		| 'BASE_BRANCH_MISSING'
		| 'INVALID_PATH'
		| 'INVALID_IGNORE_FILE'
		| 'TARGET_DISABLED'
		| 'PUBLIC_REPO_BLOCKED'
		| 'UNVERIFIED_COMMIT'
		| 'UNTRUSTED_COMMIT_AUTHOR';
	message: string;
}

export interface DryRunPlan {
	mappingId: string;
	targetId: string;
	targetLabel: string;
	baseCommitSha: string | null;
	remoteCommitSha: string | null;
	operations: PlannedOperation[];
	secretFindings: SecretFinding[];
	oversizedFiles?: OversizedFileEntry[];
	aborted: ReconcileAbort | null;
	summary: {
		pushCreates: number;
		pushUpdates: number;
		pushDeletes: number;
		pushRenames: number;
		pullCreates: number;
		pullUpdates: number;
		pullDeletes: number;
		pullRenames: number;
		merges: number;
		conflicts: number;
		excludedByGate: number;
		blockedBySecret: number;
		unstagedSkips: number;
		unchanged: number;
	};
}

export interface PullRequestResult {
	number: number;
	url: string;
	title: string;
	branch: string;
	created: boolean;
}

export interface SyncExecutionResult {
	mappingId: string;
	targetId: string;
	status: 'synced' | 'noop' | 'blocked-secret' | 'needs-conflict-resolution' | 'aborted' | 'error';
	commitSha: string | null;
	pullRequest: PullRequestResult | null;
	appliedPushes: number;
	appliedPulls: number;
	mergedFiles: number;
	conflicts: string[];
	secretFindings: SecretFinding[];
	snapshotDir: string | null;
	message: string;
}
