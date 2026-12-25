import type {
	DraftBranchFileState,
	DryRunPlan,
	FolderMapping,
	GitWeavePersistedData,
	MappingTarget,
	OversizedFileEntry,
	PlannedOperation,
	PullRequestResult,
	SecretFinding,
	SyncExecutionResult,
	TargetSyncState,
	TrackedFileState,
} from '../types';
import { decryptWithPassphrase, encryptWithPassphrase, isEncryptedEnvelope } from '../crypto/e2ee';
import { computeLineDiff, type LineDiffResult } from '../merge/diff';
import { mergeThreeWay, type ConflictHunk } from '../merge/three-way';
import { evaluatePrivacyGate } from '../privacy/frontmatter-gate';
import { scanForSecrets } from '../privacy/secret-scanner';
import type {
	AtomicCommitFileChange,
	FileCommitEntry,
	GitForgeProvider,
	RemoteBranchTree,
} from '../providers/provider';
import { transformMarkdownInbound, transformMarkdownOutbound } from '../transforms/markdown-pipeline';
import {
	bytesToHex,
	bytesToUtf8,
	decodeFallbackSecretScanText,
	gitBlobSha1Hex,
	tryDecodeStrictUtf8Text,
	utf8ToBytes,
} from '../util/encoding';
import {
	getParentDirectory,
	isPathExcludedByLayers,
	isSafeRelativePath,
	joinPosixPath,
	normalizePosixPath,
	parseIgnoreFile,
	stripPrefix,
} from '../util/paths';
import { createJournalEntry, recoverFromJournal, transitionJournal, type JournalRecoveryAction } from './journal';
import {
	computePlanSummary,
	computeSecretFindingFingerprint,
	planSync,
	type LocalFileSnapshot,
	type RemoteFileSnapshot,
} from './reconciler';
import {
	appendIgnoreRule,
	createPreApplySnapshot,
	IGNORE_FILE_NAME,
	pruneExpiredSnapshots,
	recordSnapshotWrittenFiles,
	restoreSnapshot,
	type VaultStorageAdapter,
} from './snapshots';

export interface SyncEngineDependencies {
	vault: VaultStorageAdapter;
	getProvider: (accountId: string) => Promise<GitForgeProvider>;
	getE2eePassphrase: (mapping: FolderMapping) => Promise<string | null>;
	getPersistedData: () => GitWeavePersistedData;
	savePersistedData: (next: GitWeavePersistedData) => Promise<void>;
	getConfigDir?: () => string;
	isDisposed?: () => boolean;
	now?: () => Date;
}

export interface LocalPreparedFile {
	relativePath: string;
	vaultPath: string;
	rawBytes: Uint8Array;
	rawSha: string;
	outboundBytes: Uint8Array;
	outboundSha: string;
	textContent?: string;
}

export interface DryRunContext {
	plan: DryRunPlan;
	remoteTree: RemoteBranchTree;
	localPrepared: Record<string, LocalPreparedFile>;
	remoteByRelativePath: Record<
		string,
		{ fullRemotePath: string; sha: string; size: number; mode?: '100644' | '100755' }
	>;
	hasWithheldDeleteHold: boolean;
	localFolderExistedAtPlan?: boolean;
	hasPendingDraftWork?: boolean;
	promotedBaselines?: Record<string, TrackedFileState>;
	consumedDraftEntries?: Array<{ branch: string; path: string }>;
}

function syncUnchangedTrackedFiles(
	trackedFiles: Record<string, TrackedFileState>,
	operations: readonly PlannedOperation[],
	localPrepared: Record<string, LocalPreparedFile>,
	encryptionEnabled: boolean,
	nowIso: string,
): boolean {
	let changed = false;
	for (const op of operations) {
		if (op.kind !== 'unchanged') {
			continue;
		}
		const local = localPrepared[op.path];
		if (local && op.remoteSha) {
			const existing = trackedFiles[op.path];
			if (
				!existing ||
				existing.remoteBlobSha !== op.remoteSha ||
				existing.baseBlobSha !== op.remoteSha ||
				existing.localBlobSha !== local.outboundSha ||
				existing.encrypted !== encryptionEnabled
			) {
				trackedFiles[op.path] = {
					path: op.path,
					localBlobSha: local.outboundSha,
					remoteBlobSha: op.remoteSha,
					baseBlobSha: op.remoteSha,
					lastSyncedAt: nowIso,
					encrypted: encryptionEnabled,
				};
				changed = true;
			}
		} else if (!local && !op.remoteSha && op.path in trackedFiles) {
			delete trackedFiles[op.path];
			changed = true;
		}
	}
	return changed;
}

export interface ConflictResolutionItem {
	path: string;
	isBinary: boolean;
	localExists: boolean;
	remoteExists: boolean;
	localRawSha: string | null;
	remoteBlobSha: string | null;
	baseText: string;
	localText: string;
	remoteText: string;
	mergedTextWithMarkers: string;
	hunks: ConflictHunk[];
}

export type ConflictResolutionChoice =
	| { kind: 'use-local'; expectedLocalRawSha?: string | null; expectedRemoteBlobSha?: string | null }
	| { kind: 'use-remote'; expectedLocalRawSha?: string | null; expectedRemoteBlobSha?: string | null }
	| { kind: 'custom-text'; text: string; expectedLocalRawSha?: string | null; expectedRemoteBlobSha?: string | null };

export interface SyncRunOptions {
	stagedPaths?: ReadonlySet<string> | null;
	commitMessage?: string;
	allowSecretsOverride?: boolean;
	approvedSecretFingerprints?: ReadonlySet<string>;
	overrideBranchMode?: 'direct' | 'pull-request';
	draftBranchName?: string;
	resolvedConflicts?: Record<string, ConflictResolutionChoice>;
}

export interface SyncExecutionWithConflicts extends SyncExecutionResult {
	conflictItems?: ConflictResolutionItem[];
}

function makeRunId(): string {
	const random = new Uint8Array(6);
	crypto.getRandomValues(random);
	return `gw-${bytesToHex(random)}`;
}

function formatCommitMessage(template: string, summary: string, mappingLabel: string, nowIso: string): string {
	return template
		.replace(/\{\{summary\}\}/g, () => summary)
		.replace(/\{\{mapping\}\}/g, () => mappingLabel)
		.replace(/\{\{timestamp\}\}/g, () => nowIso.slice(0, 16).replace('T', ' '));
}

function buildSummaryText(plan: DryRunPlan): string {
	const parts: string[] = [];
	if (plan.summary.pushCreates > 0) parts.push(`+${plan.summary.pushCreates}`);
	if (plan.summary.pushUpdates > 0) parts.push(`~${plan.summary.pushUpdates}`);
	if (plan.summary.pushRenames > 0) parts.push(`->${plan.summary.pushRenames}`);
	if (plan.summary.pushDeletes > 0) parts.push(`-${plan.summary.pushDeletes}`);
	if (plan.summary.merges > 0) parts.push(`merge ${plan.summary.merges}`);
	return parts.length > 0 ? parts.join(', ') : 'sync';
}

function slugifyBranchSegment(input: string): string {
	return (
		input
			.toLowerCase()
			.replace(/[^a-z0-9-]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.slice(0, 40) || 'sync'
	);
}

async function computeOutboundPayloadForLocal(
	relPath: string,
	rawBytes: Uint8Array,
	mapping: FolderMapping,
): Promise<{
	outboundBytes: Uint8Array;
	outboundSha: string;
	textContent?: string;
	secretScanText?: string;
	hasLossyOutboundTransform: boolean;
}> {
	const textContent = tryDecodeStrictUtf8Text(rawBytes) ?? undefined;
	const secretScanText = textContent === undefined ? decodeFallbackSecretScanText(relPath, rawBytes) : undefined;
	let outboundBytes = rawBytes;
	let hasLossyOutboundTransform = false;
	if (textContent !== undefined) {
		const gate = evaluatePrivacyGate(relPath, textContent, mapping.privacyGate);
		const transformed = transformMarkdownOutbound(gate.transformedContent, {
			profile: mapping.transformProfile,
			noteRelativePath: relPath,
			assetRemoteDir: mapping.assetRemoteDir,
		});
		if (mapping.transformProfile !== 'none' && gate.allowed) {
			const roundtripped = transformMarkdownInbound(transformed.content, {
				profile: mapping.transformProfile,
				noteRelativePath: relPath,
				assetRemoteDir: mapping.assetRemoteDir,
			});
			hasLossyOutboundTransform =
				roundtripped.replace(/\r\n/g, '\n') !== gate.transformedContent.replace(/\r\n/g, '\n');
		}
		outboundBytes = transformed.content === textContent ? rawBytes : utf8ToBytes(transformed.content);
	}
	const outboundSha = await gitBlobSha1Hex(outboundBytes);
	return { outboundBytes, outboundSha, textContent, secretScanText, hasLossyOutboundTransform };
}

export class GitWeaveSyncEngine {
	private readonly deps: SyncEngineDependencies;

	constructor(deps: SyncEngineDependencies) {
		this.deps = deps;
	}

	private now(): Date {
		return this.deps.now ? this.deps.now() : new Date();
	}

	private configDir(): string | undefined {
		return this.deps.getConfigDir ? this.deps.getConfigDir() : undefined;
	}

	private async appendLog(
		level: 'info' | 'warn' | 'error',
		message: string,
		mappingId?: string,
		targetId?: string,
	): Promise<void> {
		if (this.deps.isDisposed?.()) {
			return;
		}
		const data = this.deps.getPersistedData();
		const nextLogs = [
			...data.recentLogs.slice(-199),
			{
				timestamp: this.now().toISOString(),
				level,
				mappingId,
				targetId,
				message,
			},
		];
		try {
			await this.deps.savePersistedData({
				...data,
				recentLogs: nextLogs,
			});
		} catch {
			// Best-effort diagnostic logging must never fail sync, rollback, or recovery.
		}
	}

	private async resolveE2eePassphrase(mapping: FolderMapping): Promise<string | null> {
		if (!mapping.encryption.enabled) {
			return null;
		}
		const passphrase = await this.deps.getE2eePassphrase(mapping);
		if (!passphrase) {
			throw new Error(`Encryption is enabled for "${mapping.label}" but no passphrase is stored on this device.`);
		}
		return passphrase;
	}

	private async decryptRemoteBlobStrict(
		bytes: Uint8Array,
		relPath: string,
		mapping: FolderMapping,
		passphrase: string | null,
	): Promise<Uint8Array> {
		if (!mapping.encryption.enabled) {
			return bytes;
		}
		if (!passphrase) {
			throw new Error(`Missing E2EE passphrase for "${mapping.label}".`);
		}
		// Reject unencrypted remote blobs to prevent plaintext downgrade attacks.
		if (!isEncryptedEnvelope(bytes)) {
			throw new Error(
				`Security error: remote file "${relPath}" is not encrypted, but E2EE is enabled for "${mapping.label}".`,
			);
		}
		return decryptWithPassphrase(
			bytes,
			relPath,
			passphrase,
			mapping.encryption.saltBase64 || undefined,
			mapping.encryption.kdfIterations,
		);
	}

	private async encryptOutboundIfEnabled(
		bytes: Uint8Array,
		relPath: string,
		mapping: FolderMapping,
		passphrase: string | null,
	): Promise<Uint8Array> {
		if (!mapping.encryption.enabled) {
			return bytes;
		}
		if (!passphrase) {
			throw new Error(`Missing E2EE passphrase for "${mapping.label}".`);
		}
		return encryptWithPassphrase(
			bytes,
			relPath,
			passphrase,
			mapping.encryption.saltBase64 || undefined,
			mapping.encryption.kdfIterations,
		);
	}

	async computeDryRun(
		mapping: FolderMapping,
		target: MappingTarget,
		options: {
			stagedPaths?: ReadonlySet<string> | null;
			allowSecretsOverride?: boolean;
			approvedSecretFingerprints?: ReadonlySet<string>;
			overrideBranchMode?: 'direct' | 'pull-request';
			draftBranchName?: string;
		} = {},
	): Promise<DryRunContext> {
		const data = this.deps.getPersistedData();
		const settings = data.settings;
		const cfgDir = this.configDir();
		const provider = await this.deps.getProvider(target.accountId);
		const targetState: TargetSyncState = data.targetStates[target.id] ?? {
			targetId: target.id,
			lastCommitSha: null,
			lastSyncedAt: null,
			lastError: null,
			files: {},
		};

		const targetLabel = `${target.owner}/${target.repo}@${target.branch}`;
		const makeAbortedContext = (
			code: NonNullable<DryRunPlan['aborted']>['code'],
			message: string,
			remoteTree: RemoteBranchTree = {
				branch: target.branch,
				commitSha: null,
				treeSha: null,
				entries: [],
				isEmptyRepo: false,
			},
			oversized: OversizedFileEntry[] = [],
		): DryRunContext => ({
			plan: {
				mappingId: mapping.id,
				targetId: target.id,
				targetLabel,
				baseCommitSha: targetState.lastCommitSha,
				remoteCommitSha: remoteTree.commitSha,
				operations: [],
				secretFindings: [],
				oversizedFiles: oversized,
				aborted: { code, message },
				summary: computePlanSummary([]),
			},
			remoteTree,
			localPrepared: {},
			remoteByRelativePath: {},
			hasWithheldDeleteHold: false,
			localFolderExistedAtPlan: false,
		});

		// Feature 1: Public-repository safety lock (default enabled) prevents accidental vault leaks.
		if (mapping.requirePrivateRepo && mapping.direction !== 'pull-only') {
			const repoInfo = await provider.getRepositoryInfo(target.owner, target.repo);
			if (!repoInfo.isPrivate) {
				return makeAbortedContext(
					'PUBLIC_REPO_BLOCKED',
					`Repository "${repoInfo.fullName}" is not private. Disable "Require private repository" on "${mapping.label}" only if you intend to sync this folder to a non-private repository.`,
				);
			}
		}

		const localFolderExists = this.deps.vault.folderExists(mapping.localFolder);
		const ignoreFilePath = joinPosixPath(mapping.localFolder, IGNORE_FILE_NAME);
		let localExcludes: string[] = [];
		if (localFolderExists && this.deps.vault.fileExists(ignoreFilePath)) {
			const rawIgnore = await this.deps.vault.readBinary(ignoreFilePath);
			const decodedIgnore = tryDecodeStrictUtf8Text(rawIgnore);
			if (decodedIgnore === null) {
				return makeAbortedContext(
					'INVALID_IGNORE_FILE',
					`Ignore file "${ignoreFilePath}" is not valid UTF-8 text (or contains NUL bytes). Convert it to UTF-8 so ignored paths are not uploaded accidentally.`,
				);
			}
			localExcludes = parseIgnoreFile(decodedIgnore);
		}
		const maxBytes = settings.maxFileSizeMb * 1024 * 1024;

		const localPrepared: Record<string, LocalPreparedFile> = {};
		const localSnapshots: Record<string, LocalFileSnapshot> = {};
		const oversizedFiles: OversizedFileEntry[] = [];
		// Paths skipped locally (oversized, non-portable filename, or symlinked on the remote) must be withheld from remote/base to prevent push-delete or overwrite.
		const withheldPaths = new Set<string>();
		const unmatchedWithheldPaths = new Set<string>();

		if (localFolderExists) {
			const entries = this.deps.vault.listFilesUnder(mapping.localFolder);
			for (const entry of entries) {
				const relPath = stripPrefix(entry.path, mapping.localFolder);
				if (!relPath) {
					continue;
				}
				if (
					isPathExcludedByLayers(entry.path, settings.globalExcludes, localExcludes, cfgDir) ||
					isPathExcludedByLayers(relPath, settings.globalExcludes, localExcludes, cfgDir)
				) {
					continue;
				}
				if (!isSafeRelativePath(relPath)) {
					const hasTraversal =
						relPath.startsWith('/') ||
						relPath.includes('\\') ||
						relPath.split('/').includes('..');
					if (!hasTraversal) {
						withheldPaths.add(relPath);
						if (!targetState.files[relPath]) {
							unmatchedWithheldPaths.add(relPath);
						}
						continue;
					}
				}
				if (entry.size > maxBytes) {
					const lastSlash = relPath.lastIndexOf('/');
					const baseName = lastSlash >= 0 ? relPath.slice(lastSlash + 1) : relPath;
					const dotIdx = baseName.lastIndexOf('.');
					const extension = dotIdx > 0 ? baseName.slice(dotIdx + 1).toLowerCase() : '';
					oversizedFiles.push({
						path: relPath,
						vaultPath: entry.path,
						sizeBytes: entry.size,
						extension,
					});
					withheldPaths.add(relPath);
					if (!targetState.files[relPath]) {
						unmatchedWithheldPaths.add(relPath);
					}
					continue;
				}

				const rawBytes = await this.deps.vault.readBinary(entry.path);
				const rawSha = await gitBlobSha1Hex(rawBytes);
				const { outboundBytes, outboundSha, textContent, secretScanText, hasLossyOutboundTransform } =
					await computeOutboundPayloadForLocal(relPath, rawBytes, mapping);

				const tracked = targetState.files[relPath];
				const effectiveLocalSha =
					mapping.encryption.enabled && tracked && tracked.localBlobSha === outboundSha
						? tracked.remoteBlobSha
						: outboundSha;

				localPrepared[relPath] = {
					relativePath: relPath,
					vaultPath: entry.path,
					rawBytes,
					rawSha,
					outboundBytes,
					outboundSha,
					textContent,
				};
				localSnapshots[relPath] = {
					path: relPath,
					sha: effectiveLocalSha,
					byteLength: outboundBytes.byteLength,
					textContent,
					...(secretScanText !== undefined ? { secretScanText } : {}),
					hasLossyOutboundTransform,
				};
			}
		}

		const remoteTree = await provider.getBranchHeadTree(target.owner, target.repo, target.branch);

		// Guard against missing/renamed/404 remote branches wiping local vault files via pull-delete
		// or pushing orphan commits when sync history already exists.
		if (
			remoteTree.commitSha === null &&
			(targetState.lastCommitSha !== null || Object.keys(targetState.files).length > 0)
		) {
			return makeAbortedContext(
				'REMOTE_BRANCH_MISSING',
				`Remote branch "${target.branch}" on "${targetLabel}" was not found despite existing sync history. Check the branch name and repository access before syncing.`,
				remoteTree,
				oversizedFiles,
			);
		}

		// Feature 4: Optional commit signature verification and trusted-author guard before pulling.
		if (
			mapping.direction !== 'push-only' &&
			remoteTree.commitSha &&
			remoteTree.commitSha !== targetState.lastCommitSha &&
			(mapping.requireSignedCommits || mapping.trustedCommitAuthors.length > 0)
		) {
			const guardAbortCode = mapping.requireSignedCommits ? 'UNVERIFIED_COMMIT' : 'UNTRUSTED_COMMIT_AUTHOR';
			let commitsToVerify: FileCommitEntry[];

			if (targetState.lastCommitSha !== null) {
				const comparison = await provider.compareCommits(
					target.owner,
					target.repo,
					targetState.lastCommitSha,
					remoteTree.commitSha,
					{ verifySignatures: true },
				);
				if (
					comparison.truncated ||
					(comparison.status !== 'ahead' && comparison.status !== 'identical') ||
					(comparison.status === 'ahead' && comparison.commits.length === 0)
				) {
					return makeAbortedContext(
						guardAbortCode,
						`Unable to verify full commit range ${targetState.lastCommitSha.slice(0, 7)}..${remoteTree.commitSha.slice(0, 7)} (status: ${comparison.status}${comparison.truncated ? ', truncated' : ''}); verify commit history manually before pulling.`,
						remoteTree,
						oversizedFiles,
					);
				}
				commitsToVerify = comparison.commits;
			} else {
				const recent = await provider.listRecentBranchCommits(target.owner, target.repo, remoteTree.commitSha, {
					limit: 51,
					includeFiles: false,
					verifySignatures: true,
				});
				if (recent.length === 0) {
					return makeAbortedContext(
						guardAbortCode,
						`Unable to verify remote commit history at ${remoteTree.commitSha.slice(0, 7)}; aborting pull for safety.`,
						remoteTree,
						oversizedFiles,
					);
				}
				if (recent.length > 50) {
					return makeAbortedContext(
						guardAbortCode,
						'Initial remote branch history exceeds 50 commits; verify commit history manually before pulling.',
						remoteTree,
						oversizedFiles,
					);
				}
				commitsToVerify = recent;
			}

			const ownShas = new Set(targetState.ownCommitShas ?? []);
			const allowedAuthors = new Set(
				mapping.trustedCommitAuthors.map((a) => a.trim().toLowerCase()).filter(Boolean),
			);

			for (const commit of commitsToVerify) {
				if (ownShas.has(commit.sha)) {
					continue;
				}
				if (mapping.requireSignedCommits && commit.verified !== true) {
					return makeAbortedContext(
						'UNVERIFIED_COMMIT',
						`Remote commit ${commit.shortSha} by "${commit.authorName}" is not cryptographically verified.`,
						remoteTree,
						oversizedFiles,
					);
				}
				if (allowedAuthors.size > 0) {
					if (commit.verified !== true) {
						return makeAbortedContext(
							'UNTRUSTED_COMMIT_AUTHOR',
							`Remote commit ${commit.shortSha} is not cryptographically verified; trusted commit authors require verified commit signatures.`,
							remoteTree,
							oversizedFiles,
						);
					}
					const verifiedAuthor = commit.authorUsername?.trim().toLowerCase() ?? '';
					if (!verifiedAuthor || !allowedAuthors.has(verifiedAuthor)) {
						return makeAbortedContext(
							'UNTRUSTED_COMMIT_AUTHOR',
							`Remote commit ${commit.shortSha} has unverified or untrusted author "${commit.authorUsername || commit.authorName}".`,
							remoteTree,
							oversizedFiles,
						);
					}
					const committerLogin = commit.committerUsername?.trim().toLowerCase() ?? '';
					const committerAllowed =
						commit.committerUsername !== undefined &&
						committerLogin.length > 0 &&
						(allowedAuthors.has(committerLogin) || committerLogin === 'web-flow');
					if (!committerAllowed) {
						return makeAbortedContext(
							'UNTRUSTED_COMMIT_AUTHOR',
							`Remote commit ${commit.shortSha} has unverified or untrusted committer "${commit.committerUsername || 'unknown'}".`,
							remoteTree,
							oversizedFiles,
						);
					}
				}
			}
		}

		const remoteSnapshots: Record<string, RemoteFileSnapshot> = {};
		const remoteByRelativePath: Record<
			string,
			{ fullRemotePath: string; sha: string; size: number; mode?: '100644' | '100755' }
		> = {};

		const remoteSymlinkPaths = new Set<string>();
		for (const item of remoteTree.entries) {
			// Validate raw remote path before normalizing or stripping prefixes.
			if (!isSafeRelativePath(item.path)) {
				continue;
			}
			// A symlink at or above the remote folder hides its real content: syncing would replace the link or empty the vault.
			if (item.mode === '120000' && target.remotePath && stripPrefix(target.remotePath, item.path) !== null) {
				return makeAbortedContext(
					'REMOTE_PATH_IS_SYMLINK',
					`Remote folder "${target.remotePath}" on "${targetLabel}" is behind the Git symlink "${item.path}". Point the mapping at the real folder instead.`,
					remoteTree,
					oversizedFiles,
				);
			}
			const relPath = stripPrefix(item.path, target.remotePath);
			if (!relPath || !isSafeRelativePath(relPath)) {
				continue;
			}
			if (item.mode === '120000') {
				remoteSymlinkPaths.add(relPath);
			}
			if (withheldPaths.has(relPath)) {
				continue;
			}
			// Withhold Git symlinks (mode 120000) so they are never pulled, deleted, or overwritten as regular files.
			if (item.mode === '120000') {
				withheldPaths.add(relPath);
				if (localPrepared[relPath] && !targetState.files[relPath]) {
					unmatchedWithheldPaths.add(relPath);
				}
				delete localPrepared[relPath];
				delete localSnapshots[relPath];
				continue;
			}
			const fullLocalDest = joinPosixPath(mapping.localFolder, relPath);
			if (
				isPathExcludedByLayers(relPath, settings.globalExcludes, localExcludes, cfgDir) ||
				isPathExcludedByLayers(fullLocalDest, settings.globalExcludes, localExcludes, cfgDir)
			) {
				continue;
			}
			remoteSnapshots[relPath] = {
				path: relPath,
				sha: item.sha,
				byteLength: item.size,
			};
			remoteByRelativePath[relPath] = {
				fullRemotePath: item.path,
				sha: item.sha,
				size: item.size,
				mode: item.mode === '100755' ? '100755' : '100644',
			};
		}

		// Obsidian follows symlinked folders, so local files can sit below a path that is a symlink on the remote.
		// Withhold them: pushing would replace the link, and pulling would delete the local files.
		if (remoteSymlinkPaths.size > 0) {
			const isBelowRemoteSymlink = (path: string): boolean => {
				for (let parent = getParentDirectory(path); parent; parent = getParentDirectory(parent)) {
					if (remoteSymlinkPaths.has(parent)) {
						return true;
					}
				}
				return false;
			};
			for (const relPath of new Set([...Object.keys(localPrepared), ...Object.keys(targetState.files)])) {
				if (!isBelowRemoteSymlink(relPath)) {
					continue;
				}
				withheldPaths.add(relPath);
				if (localPrepared[relPath] && !targetState.files[relPath]) {
					unmatchedWithheldPaths.add(relPath);
				}
				delete localPrepared[relPath];
				delete localSnapshots[relPath];
			}
		}

		const baseFilesForReconcile: Record<string, TrackedFileState> = {};
		for (const [path, fileState] of Object.entries(targetState.files)) {
			if (withheldPaths.has(path)) {
				continue;
			}
			baseFilesForReconcile[path] = {
				...fileState,
				baseBlobSha: fileState.remoteBlobSha || fileState.baseBlobSha,
			};
		}

		// Promote landed PR draft-branch blobs onto the base-branch baseline immediately so merged E2EE PRs
		// (both text and binary) advance cleanly without false conflicts or resurrected deletions, while
		// consuming superseded/stale draft entries so older revisions never override newer tracked baselines.
		const promotedBaselines: Record<string, TrackedFileState> = {};
		const consumedDraftEntries: Array<{ branch: string; path: string }> = [];
		for (const [draftBranchName, branchFiles] of Object.entries(targetState.draftBranches ?? {})) {
			for (const [relPath, draftEntry] of Object.entries(branchFiles)) {
				if (withheldPaths.has(relPath) || draftEntry.deleted) {
					continue;
				}
				const existingTracked = targetState.files[relPath];
				const trackedRemoteSha = existingTracked?.remoteBlobSha || '__none__';
				if (draftEntry.baseRemoteSha !== undefined && draftEntry.baseRemoteSha !== trackedRemoteSha) {
					consumedDraftEntries.push({ branch: draftBranchName, path: relPath });
					continue;
				}
				const remoteItem = remoteByRelativePath[relPath];
				if (remoteItem && remoteItem.sha === draftEntry.remoteBlobSha) {
					consumedDraftEntries.push({ branch: draftBranchName, path: relPath });
					const promoted: TrackedFileState = {
						path: relPath,
						localBlobSha: draftEntry.localPlainSha,
						remoteBlobSha: remoteItem.sha,
						baseBlobSha: remoteItem.sha,
						lastSyncedAt: targetState.lastSyncedAt ?? '',
						encrypted: mapping.encryption.enabled,
					};
					baseFilesForReconcile[relPath] = promoted;
					if (
						!existingTracked ||
						existingTracked.localBlobSha !== promoted.localBlobSha ||
						existingTracked.remoteBlobSha !== promoted.remoteBlobSha ||
						existingTracked.baseBlobSha !== promoted.baseBlobSha ||
						existingTracked.encrypted !== promoted.encrypted
					) {
						promotedBaselines[relPath] = promoted;
					}
					if (
						mapping.encryption.enabled &&
						localPrepared[relPath]?.outboundSha === draftEntry.localPlainSha &&
						localSnapshots[relPath]
					) {
						localSnapshots[relPath] = {
							...localSnapshots[relPath],
							sha: remoteItem.sha,
						};
					}
				}
			}
		}

		const rawPlan = planSync({
			mappingId: mapping.id,
			targetId: target.id,
			targetLabel,
			direction: mapping.direction,
			localFolderExists,
			baseCommitSha: targetState.lastCommitSha,
			remoteCommitSha: remoteTree.commitSha,
			baseFiles: baseFilesForReconcile,
			localFiles: localSnapshots,
			remoteFiles: remoteSnapshots,
			stagedPaths: options.stagedPaths ?? null,
			privacyGate: mapping.privacyGate,
			allowSecretsOverride: options.allowSecretsOverride,
			approvedSecretFingerprints: options.approvedSecretFingerprints,
		});
		const guardedOperations: PlannedOperation[] =
			unmatchedWithheldPaths.size > 0
				? rawPlan.operations.flatMap((op): PlannedOperation[] => {
					if (op.kind === 'push-delete') {
						return [
							{
								kind: 'excluded-by-gate',
								path: op.path,
								remoteSha: op.remoteSha,
								baseSha: op.baseSha,
								byteDelta: 0,
								reason:
									'Remote deletion held while unmatched oversized, non-portable, or symlinked local files exist; add an ignore rule or rename the withheld file first.',
							},
						];
					}
					if (op.kind === 'push-rename' && op.previousPath) {
						const prevRemote = remoteByRelativePath[op.previousPath];
						const destRemote = remoteByRelativePath[op.path];
						const local = localPrepared[op.path];
						return [
							{
								kind: 'excluded-by-gate',
								path: op.previousPath,
								remoteSha: prevRemote?.sha,
								baseSha: op.baseSha,
								byteDelta: 0,
								reason:
									'Remote deletion held while unmatched oversized, non-portable, or symlinked local files exist; add an ignore rule or rename the withheld file first.',
							},
							{
								kind: destRemote ? 'push-update' : 'push-create',
								path: op.path,
								localSha: op.localSha,
								remoteSha: destRemote?.sha,
								byteDelta: local ? local.outboundBytes.byteLength - (destRemote?.size ?? 0) : op.byteDelta,
								strippedBlocks: op.strippedBlocks,
							},
						];
					}
					return [op];
				})
				: rawPlan.operations;
		const plan: DryRunPlan = {
			...rawPlan,
			operations: guardedOperations,
			summary: computePlanSummary(guardedOperations),
			oversizedFiles,
		};

		const effectiveBranchMode = options.overrideBranchMode ?? target.branchMode;
		const targetBranch =
			effectiveBranchMode === 'pull-request'
				? options.draftBranchName?.trim() || `${target.draftBranchPrefix}-${slugifyBranchSegment(mapping.label)}`
				: target.branch;
		const isPrMode = effectiveBranchMode === 'pull-request' && targetBranch !== target.branch;
		let hasPendingDraftWork = false;
		if (isPrMode && mapping.direction !== 'pull-only') {
			if (targetState.pendingPrBranches?.includes(targetBranch)) {
				hasPendingDraftWork = true;
			} else {
				const prevDraftFiles = targetState.draftBranches?.[targetBranch] ?? {};
				const stagedSet =
					options.stagedPaths !== undefined && options.stagedPaths !== null
						? new Set(options.stagedPaths)
						: null;
				const opByPath = new Map(plan.operations.map((op) => [op.path, op]));
				const activePushPaths = new Set<string>();
				for (const op of plan.operations) {
					if (
						op.kind === 'push-create' ||
						op.kind === 'push-update' ||
						op.kind === 'push-delete' ||
						op.kind === 'push-rename' ||
						op.kind === 'three-way-merge' ||
						op.kind === 'conflict'
					) {
						activePushPaths.add(op.path);
						if (op.previousPath) {
							activePushPaths.add(op.previousPath);
						}
					}
				}
				for (const [relPath, entry] of Object.entries(prevDraftFiles)) {
					if (activePushPaths.has(relPath)) {
						continue;
					}
					const opForPath = opByPath.get(relPath);
					if (
						(stagedSet !== null && !stagedSet.has(relPath)) ||
						opForPath?.kind === 'unstaged-skip' ||
						opForPath?.kind === 'blocked-by-secret' ||
						opForPath?.kind === 'excluded-by-gate'
					) {
						continue;
					}
					const vaultPath = joinPosixPath(mapping.localFolder, relPath);
					if (!localPrepared[relPath] && this.deps.vault.fileExists(vaultPath)) {
						continue;
					}
					const baseInfo = remoteByRelativePath[relPath];
					if (!baseInfo && unmatchedWithheldPaths.size > 0) {
						continue;
					}
					if (
						(!baseInfo && !entry.deleted) ||
						(baseInfo && (entry.deleted === true || entry.remoteBlobSha !== baseInfo.sha))
					) {
						hasPendingDraftWork = true;
						break;
					}
				}
			}
		}

		return {
			plan,
			remoteTree,
			localPrepared,
			remoteByRelativePath,
			hasWithheldDeleteHold: unmatchedWithheldPaths.size > 0,
			localFolderExistedAtPlan: localFolderExists,
			hasPendingDraftWork,
			promotedBaselines,
			consumedDraftEntries,
		};
	}

	async addIgnoreRuleForMapping(
		mapping: FolderMapping,
		pattern: string,
	): Promise<{ filePath: string; added: boolean }> {
		return appendIgnoreRule(this.deps.vault, mapping.localFolder, pattern, this.deps.isDisposed);
	}

	async previewOperationDiff(
		mapping: FolderMapping,
		target: MappingTarget,
		context: DryRunContext,
		op: PlannedOperation,
	): Promise<LineDiffResult> {
		const provider = await this.deps.getProvider(target.accountId);
		const passphrase = await this.resolveE2eePassphrase(mapping);
		const localLookupPath = op.kind === 'pull-rename' && op.previousPath ? op.previousPath : op.path;
		const remoteLookupPath = op.kind === 'push-rename' && op.previousPath ? op.previousPath : op.path;
		const local = context.localPrepared[localLookupPath] ?? context.localPrepared[op.path];
		const remoteInfo = context.remoteByRelativePath[remoteLookupPath] ?? context.remoteByRelativePath[op.path];

		let remoteText = '';
		let remoteIsBinary = false;
		if (remoteInfo && op.kind !== 'pull-delete') {
			const rawRemote = await provider.readBlob(target.owner, target.repo, remoteInfo.sha, remoteInfo.fullRemotePath);
			// The path is bound into the envelope, so decrypt with the path the blob was read from.
			const remoteRelPath = context.remoteByRelativePath[remoteLookupPath] ? remoteLookupPath : op.path;
			const decrypted = await this.decryptRemoteBlobStrict(rawRemote, remoteRelPath, mapping, passphrase);
			const decodedRemote = tryDecodeStrictUtf8Text(decrypted);
			if (decodedRemote === null) {
				remoteIsBinary = true;
			} else {
				remoteText = decodedRemote;
			}
		}

		if (op.kind.startsWith('pull-')) {
			const localIsBinary = Boolean(local && local.textContent === undefined);
			if (localIsBinary || remoteIsBinary) {
				return { lines: [], hunks: [], additions: 0, deletions: 0, identical: false, isBinary: true };
			}
			const localText = local?.textContent ?? '';
			const effectiveRemote =
				op.kind === 'pull-delete'
					? ''
					: mapping.transformProfile !== 'none' && remoteText
						? transformMarkdownInbound(remoteText, {
							profile: mapping.transformProfile,
							noteRelativePath: op.path,
							assetRemoteDir: mapping.assetRemoteDir,
						})
						: remoteText;
			return computeLineDiff(localText, effectiveRemote);
		}

		let outboundText = '';
		let localIsBinary = false;
		if (local && op.kind !== 'push-delete') {
			const decodedOutbound = tryDecodeStrictUtf8Text(local.outboundBytes);
			if (decodedOutbound === null) {
				localIsBinary = true;
			} else {
				outboundText = decodedOutbound;
			}
		}
		if (localIsBinary || remoteIsBinary) {
			return { lines: [], hunks: [], additions: 0, deletions: 0, identical: false, isBinary: true };
		}
		return computeLineDiff(remoteText, outboundText);
	}

	async executeSync(
		mapping: FolderMapping,
		target: MappingTarget,
		options: SyncRunOptions = {},
	): Promise<SyncExecutionWithConflicts> {
		const now = this.now();
		const nowIso = now.toISOString();
		const runId = makeRunId();
		let journal: ReturnType<typeof createJournalEntry> | null = null;
		let localFolderSeen = false;

		const ensureNotDisposed = (): void => {
			if (this.deps.isDisposed?.()) {
				throw new Error('GitWeave sync aborted because the plugin instance was unloaded.');
			}
		};

		const hasMappedFolderMovedOrVanished = (): boolean => {
			const liveMapping = this.deps.getPersistedData().settings.mappings.find((m) => m.id === mapping.id);
			if (liveMapping && normalizePosixPath(liveMapping.localFolder) !== normalizePosixPath(mapping.localFolder)) {
				return true;
			}
			if (
				mapping.localFolder &&
				localFolderSeen &&
				!this.deps.vault.folderExists(mapping.localFolder)
			) {
				return true;
			}
			return false;
		};

		const isMappingConfigured = (): boolean =>
			this.deps.getPersistedData().settings.mappings.some((m) => m.id === mapping.id);
		const wasMappingConfigured = isMappingConfigured();
		const isMappingRemoved = (): boolean => wasMappingConfigured && !isMappingConfigured();

		const saveJournal = async (): Promise<void> => {
			if (!journal) return;
			const current = this.deps.getPersistedData();
			await this.deps.savePersistedData({
				...current,
				activeJournal: journal,
			});
		};

		try {
			const provider = await this.deps.getProvider(target.accountId);
			const passphrase = await this.resolveE2eePassphrase(mapping);

			const ctx = await this.computeDryRun(mapping, target, {
				stagedPaths: options.stagedPaths,
				allowSecretsOverride: options.allowSecretsOverride,
				approvedSecretFingerprints: options.approvedSecretFingerprints,
				overrideBranchMode: options.overrideBranchMode,
				draftBranchName: options.draftBranchName,
			});
			localFolderSeen = Boolean(ctx.localFolderExistedAtPlan);
			const { plan } = ctx;

			if (plan.aborted) {
				await this.appendLog('error', plan.aborted.message, mapping.id, target.id);
				return {
					mappingId: mapping.id,
					targetId: target.id,
					status: 'aborted',
					commitSha: null,
					pullRequest: null,
					appliedPushes: 0,
					appliedPulls: 0,
					mergedFiles: 0,
					conflicts: [],
					secretFindings: [],
					snapshotDir: null,
					message: plan.aborted.message,
				};
			}

			if (plan.secretFindings.length > 0 && !options.allowSecretsOverride) {
				await this.appendLog(
					'warn',
					`Blocked push due to ${plan.secretFindings.length} secret finding(s).`,
					mapping.id,
					target.id,
				);
				return {
					mappingId: mapping.id,
					targetId: target.id,
					status: 'blocked-secret',
					commitSha: null,
					pullRequest: null,
					appliedPushes: 0,
					appliedPulls: 0,
					mergedFiles: 0,
					conflicts: [],
					secretFindings: plan.secretFindings,
					snapshotDir: null,
					message: `Secret guard blocked ${plan.secretFindings.length} finding(s) before upload.`,
				};
			}

			const stagedSet =
				options.stagedPaths !== undefined && options.stagedPaths !== null
					? new Set(options.stagedPaths)
					: null;
			const actionable = plan.operations.filter(
				(op) =>
					op.kind !== 'unchanged' &&
					op.kind !== 'excluded-by-gate' &&
					op.kind !== 'unstaged-skip' &&
					(stagedSet === null ||
						(op.kind !== 'three-way-merge' && op.kind !== 'conflict') ||
						stagedSet.has(op.path)),
			);

			const persistedStart = this.deps.getPersistedData();
			const targetStateBefore = persistedStart.targetStates[target.id];
			const effectiveBranchMode = options.overrideBranchMode ?? target.branchMode;
			const targetBranch =
				effectiveBranchMode === 'pull-request'
					? options.draftBranchName?.trim() || `${target.draftBranchPrefix}-${slugifyBranchSegment(mapping.label)}`
					: target.branch;
			const isPrMode = effectiveBranchMode === 'pull-request' && targetBranch !== target.branch;
			const prevDraftFiles = isPrMode ? (targetStateBefore?.draftBranches?.[targetBranch] ?? {}) : {};
			const hasPendingPrFlag = Boolean(isPrMode && targetStateBefore?.pendingPrBranches?.includes(targetBranch));
			const mayNeedPrReconcile =
				isPrMode &&
				mapping.direction !== 'pull-only' &&
				(hasPendingPrFlag || Object.keys(prevDraftFiles).length > 0);

			const promotedBaselines = ctx.promotedBaselines ?? {};
			const consumedDraftEntries = ctx.consumedDraftEntries ?? [];
			const hasPromotedBaselines = Object.keys(promotedBaselines).length > 0;
			const pruneConsumedDrafts = (
				baseDrafts: TargetSyncState['draftBranches'],
			): { draftBranches: NonNullable<TargetSyncState['draftBranches']>; changed: boolean } => {
				const out: NonNullable<TargetSyncState['draftBranches']> = {};
				for (const [bName, bFiles] of Object.entries(baseDrafts ?? {})) {
					out[bName] = { ...bFiles };
				}
				let changed = false;
				for (const item of consumedDraftEntries) {
					const branchMap = out[item.branch];
					if (branchMap && item.path in branchMap) {
						delete branchMap[item.path];
						changed = true;
						if (Object.keys(branchMap).length === 0) {
							delete out[item.branch];
						}
					}
				}
				return { draftBranches: out, changed };
			};

			// Persist baseline on noop if targetState lacks matching unchanged files, promoted draft baselines, stale draft entries, or commit SHA moved.
			if (actionable.length === 0 && !mayNeedPrReconcile) {
				const baselineFiles: Record<string, TrackedFileState> = {
					...(targetStateBefore?.files ?? {}),
					...promotedBaselines,
				};
				const unchangedUpdated = syncUnchangedTrackedFiles(
					baselineFiles,
					plan.operations,
					ctx.localPrepared,
					mapping.encryption.enabled,
					nowIso,
				);
				const { draftBranches: prunedDraftsNoop, changed: consumedDraftsNoop } = pruneConsumedDrafts(
					targetStateBefore?.draftBranches,
				);
				const baselineChanged =
					hasPromotedBaselines ||
					consumedDraftsNoop ||
					unchangedUpdated ||
					(targetStateBefore?.lastCommitSha ?? null) !== ctx.remoteTree.commitSha;
				if (baselineChanged) {
					const nextNoopTarget: TargetSyncState = {
						...(targetStateBefore ?? {}),
						targetId: target.id,
						lastCommitSha: ctx.remoteTree.commitSha,
						lastSyncedAt: nowIso,
						lastError: null,
						files: baselineFiles,
					};
					if (Object.keys(prunedDraftsNoop).length > 0) {
						nextNoopTarget.draftBranches = prunedDraftsNoop;
					} else {
						delete nextNoopTarget.draftBranches;
					}
					await this.deps.savePersistedData({
						...persistedStart,
						targetStates: {
							...persistedStart.targetStates,
							[target.id]: nextNoopTarget,
						},
					});
				}
				return {
					mappingId: mapping.id,
					targetId: target.id,
					status: 'noop',
					commitSha: ctx.remoteTree.commitSha,
					pullRequest: null,
					appliedPushes: 0,
					appliedPulls: 0,
					mergedFiles: 0,
					conflicts: [],
					secretFindings: [],
					snapshotDir: null,
					message: 'Everything is already up to date.',
				};
			}

			// Resolve 3-way merges and structured conflicts BEFORE mutating remote or local state.
			const conflictItems: ConflictResolutionItem[] = [];
			const resolvedActions = new Map<
				string,
				| { kind: 'write-bytes'; localBytes: Uint8Array; pushBytes: Uint8Array | null; pushPlainSha: string | null }
				| { kind: 'delete-both' }
			>();
			const postMergeSecretFindings: SecretFinding[] = [];

			const prepareResolvedTextOutbound = async (
				relPath: string,
				text: string,
			): Promise<{ pushBytes: Uint8Array | null; pushPlainSha: string | null }> => {
				if (mapping.direction === 'pull-only') {
					return { pushBytes: null, pushPlainSha: null };
				}
				const gate = evaluatePrivacyGate(relPath, text, mapping.privacyGate);
				if (!gate.allowed) {
					return { pushBytes: null, pushPlainSha: null };
				}
				if (mapping.privacyGate.enabled && mapping.privacyGate.secretScanEnabled && !options.allowSecretsOverride) {
					const found = scanForSecrets(relPath, gate.transformedContent, mapping.privacyGate.allowedRuleIds)
						.map((finding) => ({
							...finding,
							fingerprint: computeSecretFindingFingerprint(relPath, finding, gate.transformedContent),
						}))
						.filter((finding) => !options.approvedSecretFingerprints?.has(finding.fingerprint));
					if (found.length > 0) {
						postMergeSecretFindings.push(...found);
						return { pushBytes: null, pushPlainSha: null };
					}
				}
				const transformed = transformMarkdownOutbound(gate.transformedContent, {
					profile: mapping.transformProfile,
					noteRelativePath: relPath,
					assetRemoteDir: mapping.assetRemoteDir,
				});
				const bytes = utf8ToBytes(transformed.content);
				return { pushBytes: bytes, pushPlainSha: await gitBlobSha1Hex(bytes) };
			};

			for (const op of actionable) {
				if (op.kind !== 'three-way-merge' && op.kind !== 'conflict') {
					continue;
				}

				const localFile = ctx.localPrepared[op.path];
				const remoteInfo = ctx.remoteByRelativePath[op.path];
				let remoteBytes: Uint8Array | null = null;
				if (remoteInfo) {
					const rawRemote = await provider.readBlob(target.owner, target.repo, remoteInfo.sha, remoteInfo.fullRemotePath);
					remoteBytes = await this.decryptRemoteBlobStrict(rawRemote, op.path, mapping, passphrase);
				}

				const decodedRemote = remoteBytes !== null ? tryDecodeStrictUtf8Text(remoteBytes) : null;
				let isBinary =
					(localFile !== undefined && localFile.textContent === undefined) ||
					(remoteBytes !== null && decodedRemote === null);
				const remotePlainSha = remoteBytes ? await gitBlobSha1Hex(remoteBytes) : null;
				const omitRedundantDirectPush = (out: {
					pushBytes: Uint8Array | null;
					pushPlainSha: string | null;
				}): { pushBytes: Uint8Array | null; pushPlainSha: string | null } => {
					if (remotePlainSha !== null && out.pushPlainSha === remotePlainSha) {
						return { pushBytes: null, pushPlainSha: null };
					}
					return out;
				};

				const currentLocalRawSha = localFile?.rawSha ?? null;
				const currentRemoteBlobSha = remoteInfo?.sha ?? null;
				const rawUserChoice = options.resolvedConflicts?.[op.path];
				const userChoice =
					rawUserChoice &&
					(rawUserChoice.expectedLocalRawSha === undefined ||
						rawUserChoice.expectedLocalRawSha === currentLocalRawSha) &&
					(rawUserChoice.expectedRemoteBlobSha === undefined ||
						rawUserChoice.expectedRemoteBlobSha === currentRemoteBlobSha)
						? rawUserChoice
						: undefined;
				if (
					!userChoice &&
					isPrMode &&
					!localFile &&
					remoteInfo &&
					prevDraftFiles[op.path]?.deleted === true &&
					prevDraftFiles[op.path]?.remoteBlobSha === remoteInfo.sha
				) {
					// Already resolved as deleted on the open draft branch for this exact remote revision.
					resolvedActions.set(op.path, { kind: 'delete-both' });
					continue;
				}
				if (
					!userChoice &&
					isPrMode &&
					localFile &&
					prevDraftFiles[op.path] &&
					!prevDraftFiles[op.path]?.deleted &&
					prevDraftFiles[op.path]?.localPlainSha === localFile.outboundSha &&
					prevDraftFiles[op.path]?.resolvedBaseRemoteSha === (remoteInfo?.sha ?? '__deleted__')
				) {
					// Already resolved on the open draft branch against this exact base-branch revision.
					resolvedActions.set(op.path, {
						kind: 'write-bytes',
						localBytes: localFile.rawBytes,
						pushBytes: mapping.direction === 'pull-only' ? null : localFile.outboundBytes,
						pushPlainSha: mapping.direction === 'pull-only' ? null : localFile.outboundSha,
					});
					continue;
				}
				if (userChoice) {
					if (userChoice.kind === 'use-local') {
						if (!localFile) {
							resolvedActions.set(op.path, { kind: 'delete-both' });
						} else if (isBinary || localFile.textContent === undefined) {
							const out = omitRedundantDirectPush({
								pushBytes: mapping.direction === 'pull-only' ? null : localFile.outboundBytes,
								pushPlainSha: mapping.direction === 'pull-only' ? null : localFile.outboundSha,
							});
							resolvedActions.set(op.path, {
								kind: 'write-bytes',
								localBytes: localFile.rawBytes,
								pushBytes: out.pushBytes,
								pushPlainSha: out.pushPlainSha,
							});
						} else {
							const out = omitRedundantDirectPush(
								await prepareResolvedTextOutbound(op.path, localFile.textContent),
							);
							resolvedActions.set(op.path, {
								kind: 'write-bytes',
								localBytes: localFile.rawBytes,
								pushBytes: out.pushBytes,
								pushPlainSha: out.pushPlainSha,
							});
						}
					} else if (userChoice.kind === 'use-remote') {
						if (!remoteBytes) {
							resolvedActions.set(op.path, { kind: 'delete-both' });
						} else if (isBinary || decodedRemote === null) {
							resolvedActions.set(op.path, {
								kind: 'write-bytes',
								localBytes: remoteBytes,
								pushBytes: null,
								pushPlainSha: null,
							});
						} else {
							const localRestored =
								mapping.transformProfile !== 'none'
									? transformMarkdownInbound(decodedRemote, {
										profile: mapping.transformProfile,
										noteRelativePath: op.path,
										assetRemoteDir: mapping.assetRemoteDir,
									})
									: decodedRemote;
							resolvedActions.set(op.path, {
								kind: 'write-bytes',
								localBytes: localRestored === decodedRemote ? remoteBytes : utf8ToBytes(localRestored),
								pushBytes: null,
								pushPlainSha: null,
							});
						}
					} else {
						const out = omitRedundantDirectPush(
							await prepareResolvedTextOutbound(op.path, userChoice.text),
						);
						resolvedActions.set(op.path, {
							kind: 'write-bytes',
							localBytes: utf8ToBytes(userChoice.text),
							pushBytes: out.pushBytes,
							pushPlainSha: out.pushPlainSha,
						});
					}
					continue;
				}

				if (localFile && remotePlainSha !== null && localFile.outboundSha === remotePlainSha) {
					// Under E2EE the planner compares a plaintext SHA with a ciphertext SHA, so identical content can
					// look diverged. Keep the local file and only refresh its baseline.
					resolvedActions.set(op.path, {
						kind: 'write-bytes',
						localBytes: localFile.rawBytes,
						pushBytes: null,
						pushPlainSha: null,
					});
					continue;
				}

				const localText = localFile?.textContent ?? '';
				let remoteText = !isBinary && decodedRemote !== null ? decodedRemote : '';
				if (!isBinary && remoteText && mapping.transformProfile !== 'none') {
					remoteText = transformMarkdownInbound(remoteText, {
						profile: mapping.transformProfile,
						noteRelativePath: op.path,
						assetRemoteDir: mapping.assetRemoteDir,
					});
				}

				// Fetch base text even if remoteInfo is absent (e.g. remote delete vs local edit).
				let baseText = '';
				let baseUnavailable = false;
				const baseBlobSha = targetStateBefore?.files[op.path]?.remoteBlobSha;
				if (!isBinary && baseBlobSha) {
					try {
						const rawBase = await provider.readBlob(
							target.owner,
							target.repo,
							baseBlobSha,
							joinPosixPath(target.remotePath, op.path),
						);
						const decBase = await this.decryptRemoteBlobStrict(rawBase, op.path, mapping, passphrase);
						const decodedBase = tryDecodeStrictUtf8Text(decBase);
						if (decodedBase === null) {
							isBinary = true;
						} else {
							baseText = decodedBase;
							if (mapping.transformProfile !== 'none') {
								baseText = transformMarkdownInbound(baseText, {
									profile: mapping.transformProfile,
									noteRelativePath: op.path,
									assetRemoteDir: mapping.assetRemoteDir,
								});
							}
						}
					} catch {
						baseUnavailable = true;
					}
				}

				if (op.kind === 'three-way-merge' && !isBinary && !baseUnavailable && localFile && remoteBytes) {
					const merged = mergeThreeWay(baseText, localText, remoteText);
					if (merged.clean) {
						const out = omitRedundantDirectPush(
							await prepareResolvedTextOutbound(op.path, merged.mergedText),
						);
						resolvedActions.set(op.path, {
							kind: 'write-bytes',
							localBytes: utf8ToBytes(merged.mergedText),
							pushBytes: out.pushBytes,
							pushPlainSha: out.pushPlainSha,
						});
					} else {
						conflictItems.push({
							path: op.path,
							isBinary: false,
							localExists: true,
							remoteExists: true,
							localRawSha: currentLocalRawSha,
							remoteBlobSha: currentRemoteBlobSha,
							baseText,
							localText,
							remoteText,
							mergedTextWithMarkers: merged.mergedText,
							hunks: merged.conflicts,
						});
					}
				} else {
					conflictItems.push({
						path: op.path,
						isBinary,
						localExists: Boolean(localFile),
						remoteExists: Boolean(remoteBytes),
						localRawSha: currentLocalRawSha,
						remoteBlobSha: currentRemoteBlobSha,
						baseText,
						localText,
						remoteText,
						mergedTextWithMarkers: isBinary
							? ''
							: `<<<<<<< LOCAL\n${localText}\n=======\n${remoteText}\n>>>>>>> REMOTE`,
						hunks: [
							{
								id: 'conflict-1',
								baseLines: baseText ? baseText.split('\n') : [],
								localLines: localText ? localText.split('\n') : [],
								remoteLines: remoteText ? remoteText.split('\n') : [],
							},
						],
					});
				}
			}

			if (postMergeSecretFindings.length > 0) {
				await this.appendLog(
					'warn',
					`Blocked push after merge/conflict resolution due to ${postMergeSecretFindings.length} secret finding(s).`,
					mapping.id,
					target.id,
				);
				return {
					mappingId: mapping.id,
					targetId: target.id,
					status: 'blocked-secret',
					commitSha: null,
					pullRequest: null,
					appliedPushes: 0,
					appliedPulls: 0,
					mergedFiles: 0,
					conflicts: [],
					secretFindings: postMergeSecretFindings,
					snapshotDir: null,
					message: `Secret guard blocked ${postMergeSecretFindings.length} finding(s) in merged content.`,
				};
			}

			if (conflictItems.length > 0) {
				return {
					mappingId: mapping.id,
					targetId: target.id,
					status: 'needs-conflict-resolution',
					commitSha: null,
					pullRequest: null,
					appliedPushes: 0,
					appliedPulls: 0,
					mergedFiles: 0,
					conflicts: conflictItems.map((c) => c.path),
					conflictItems,
					secretFindings: [],
					snapshotDir: null,
					message: `${conflictItems.length} file(s) require conflict resolution.`,
				};
			}

			// Begin crash-safe journal transaction.
			journal = createJournalEntry({
				runId,
				mappingId: mapping.id,
				targetId: target.id,
				baseCommitSha: ctx.remoteTree.commitSha,
				plannedOperationCount: actionable.length,
				nowIso,
			});
			await saveJournal();

			// In PR mode, inspect existing draft branch head so subsequent PR pushes fast-forward cleanly.
			let commitBaseCommitSha = ctx.remoteTree.commitSha;
			let commitBaseTreeSha = ctx.remoteTree.treeSha;
			let existingTargetEntries = new Map<string, string>();
			let existingTargetModes = new Map<string, '100644' | '100755'>();
			for (const entry of ctx.remoteTree.entries) {
				existingTargetEntries.set(entry.path, entry.sha);
				existingTargetModes.set(entry.path, entry.mode === '100755' ? '100755' : '100644');
			}

			let draftBranchCommitSha: string | null = null;
			if (isPrMode) {
				const draftTree = await provider.getBranchHeadTree(target.owner, target.repo, targetBranch);
				draftBranchCommitSha = draftTree.commitSha;
				if (draftTree.commitSha) {
					commitBaseCommitSha = draftTree.commitSha;
					commitBaseTreeSha = draftTree.treeSha;
					existingTargetEntries = new Map<string, string>();
					existingTargetModes = new Map<string, '100644' | '100755'>();
					for (const entry of draftTree.entries) {
						existingTargetEntries.set(entry.path, entry.sha);
						existingTargetModes.set(entry.path, entry.mode === '100755' ? '100755' : '100644');
					}
				}
			}
			const draftBranchExistsAndDiffers = Boolean(
				isPrMode && draftBranchCommitSha && draftBranchCommitSha !== ctx.remoteTree.commitSha,
			);
			let draftAheadOfBaseForPendingPr = draftBranchExistsAndDiffers;
			if (
				isPrMode &&
				mapping.direction !== 'pull-only' &&
				hasPendingPrFlag &&
				draftBranchExistsAndDiffers &&
				ctx.remoteTree.commitSha &&
				draftBranchCommitSha
			) {
				const cmp = await provider.compareCommits(
					target.owner,
					target.repo,
					ctx.remoteTree.commitSha,
					draftBranchCommitSha,
					{ verifySignatures: false },
				);
				if ((cmp.status === 'behind' || cmp.status === 'identical') && cmp.commits.length === 0 && !cmp.truncated) {
					draftAheadOfBaseForPendingPr = false;
				}
			}
			const shouldRetryPendingPr = Boolean(
				isPrMode && mapping.direction !== 'pull-only' && hasPendingPrFlag && draftAheadOfBaseForPendingPr,
			);

			// Build atomic remote commit changes (skipping files already up to date on an existing draft branch).
			const commitChanges: AtomicCommitFileChange[] = [];
			const nextTrackedFiles: Record<string, TrackedFileState> = {
				...(targetStateBefore?.files ?? {}),
				...promotedBaselines,
			};
			const baselineReplacedPaths = new Set<string>();
			const unchangedRefreshed = syncUnchangedTrackedFiles(
				nextTrackedFiles,
				plan.operations,
				ctx.localPrepared,
				mapping.encryption.enabled,
				nowIso,
			);
			const pushedRemoteShas = new Map<string, { plainSha: string; remoteBlobSha: string }>();
			const pushedDeletedRemoteShas = new Map<string, string>();
			const activeDraftPaths = new Set<string>();
			const prunedDraftPaths = new Set<string>();
			const resolvedBaseRemoteShas = new Map<string, string>();
			const resolvedDraftMetaUpdates = new Map<string, DraftBranchFileState>();
			const isDraftBranchUnchanged = (
				relPath: string,
				plainSha: string,
				remoteExistingSha: string | undefined,
			): boolean => {
				if (!isPrMode || !remoteExistingSha) {
					return false;
				}
				if (!mapping.encryption.enabled) {
					return remoteExistingSha === plainSha;
				}
				const recorded = prevDraftFiles[relPath];
				return Boolean(recorded && recorded.localPlainSha === plainSha && recorded.remoteBlobSha === remoteExistingSha);
			};

			if (mapping.direction !== 'pull-only') {
				for (const op of actionable) {
					const fullRemotePath = joinPosixPath(target.remotePath, op.path);
					const remoteExistingSha = existingTargetEntries.get(fullRemotePath);
					const existingMode =
						existingTargetModes.get(fullRemotePath) ?? ctx.remoteByRelativePath[op.path]?.mode ?? '100644';

					if (op.kind === 'push-create' || op.kind === 'push-update') {
						const local = ctx.localPrepared[op.path];
						if (!local) continue;
						activeDraftPaths.add(op.path);
						if (isDraftBranchUnchanged(op.path, local.outboundSha, remoteExistingSha)) {
							continue;
						}
						const payload = await this.encryptOutboundIfEnabled(local.outboundBytes, op.path, mapping, passphrase);
						const remoteBlobSha = await gitBlobSha1Hex(payload);
						commitChanges.push({
							operation: remoteExistingSha ? 'update' : 'create',
							path: fullRemotePath,
							content: payload,
							existingSha: remoteExistingSha,
							mode: existingMode,
						});
						pushedRemoteShas.set(op.path, { plainSha: local.outboundSha, remoteBlobSha });
					} else if (op.kind === 'push-rename' && op.previousPath) {
						const local = ctx.localPrepared[op.path];
						if (!local) continue;
						activeDraftPaths.add(op.path);
						const prevBaseSha = ctx.remoteByRelativePath[op.previousPath]?.sha;
						if (isPrMode && prevBaseSha) {
							activeDraftPaths.add(op.previousPath);
							pushedDeletedRemoteShas.set(op.previousPath, prevBaseSha);
						} else {
							prunedDraftPaths.add(op.previousPath);
						}
						const prevRemotePath = joinPosixPath(target.remotePath, op.previousPath);
						const prevSha = existingTargetEntries.get(prevRemotePath);
						const prevMode =
							existingTargetModes.get(prevRemotePath) ??
							ctx.remoteByRelativePath[op.previousPath]?.mode ??
							existingMode;
						if (!prevSha && isDraftBranchUnchanged(op.path, local.outboundSha, remoteExistingSha)) {
							continue;
						}
						const payload = await this.encryptOutboundIfEnabled(local.outboundBytes, op.path, mapping, passphrase);
						const remoteBlobSha = await gitBlobSha1Hex(payload);
						if (prevSha) {
							commitChanges.push({
								operation: 'rename',
								path: fullRemotePath,
								previousPath: prevRemotePath,
								content: payload,
								existingSha: prevSha,
								mode: prevMode,
							});
						} else {
							commitChanges.push({
								operation: remoteExistingSha ? 'update' : 'create',
								path: fullRemotePath,
								content: payload,
								existingSha: remoteExistingSha,
								mode: remoteExistingSha ? existingMode : prevMode,
							});
						}
						if (!isPrMode) {
							delete nextTrackedFiles[op.previousPath];
							baselineReplacedPaths.add(op.previousPath);
							baselineReplacedPaths.add(op.path);
						}
						pushedRemoteShas.set(op.path, { plainSha: local.outboundSha, remoteBlobSha });
					} else if (op.kind === 'push-delete') {
						activeDraftPaths.add(op.path);
						if (remoteExistingSha) {
							commitChanges.push({
								operation: 'delete',
								path: fullRemotePath,
								existingSha: remoteExistingSha,
							});
						}
						if (!isPrMode) {
							delete nextTrackedFiles[op.path];
							baselineReplacedPaths.add(op.path);
						} else {
							const baseRemoteSha = ctx.remoteByRelativePath[op.path]?.sha ?? remoteExistingSha;
							if (baseRemoteSha) {
								pushedDeletedRemoteShas.set(op.path, baseRemoteSha);
							}
						}
					} else if (op.kind === 'three-way-merge' || op.kind === 'conflict') {
						const resolution = resolvedActions.get(op.path);
						if (!resolution) continue;
						if (resolution.kind === 'delete-both') {
							if (ctx.hasWithheldDeleteHold && remoteExistingSha) {
								throw new Error(
									'Remote deletion is held while unmatched oversized, non-portable, or symlinked local files exist; add an ignore rule or rename the withheld file first.',
								);
							}
							activeDraftPaths.add(op.path);
							if (remoteExistingSha) {
								commitChanges.push({
									operation: 'delete',
									path: fullRemotePath,
									existingSha: remoteExistingSha,
								});
							}
							if (!isPrMode) {
								delete nextTrackedFiles[op.path];
								baselineReplacedPaths.add(op.path);
							} else {
								const baseRemoteSha = ctx.remoteByRelativePath[op.path]?.sha ?? remoteExistingSha;
								if (baseRemoteSha) {
									pushedDeletedRemoteShas.set(op.path, baseRemoteSha);
								}
							}
						} else if (resolution.pushBytes && resolution.pushPlainSha) {
							activeDraftPaths.add(op.path);
							const resolvedBaseKey = ctx.remoteByRelativePath[op.path]?.sha ?? '__deleted__';
							resolvedBaseRemoteShas.set(op.path, resolvedBaseKey);
							if (isDraftBranchUnchanged(op.path, resolution.pushPlainSha, remoteExistingSha)) {
								resolvedDraftMetaUpdates.set(op.path, {
									localPlainSha: resolution.pushPlainSha,
									remoteBlobSha:
										remoteExistingSha ?? prevDraftFiles[op.path]?.remoteBlobSha ?? resolution.pushPlainSha,
									resolvedBaseRemoteSha: resolvedBaseKey,
								});
								continue;
							}
							const payload = await this.encryptOutboundIfEnabled(resolution.pushBytes, op.path, mapping, passphrase);
							const remoteBlobSha = await gitBlobSha1Hex(payload);
							commitChanges.push({
								operation: remoteExistingSha ? 'update' : 'create',
								path: fullRemotePath,
								content: payload,
								existingSha: remoteExistingSha,
								mode: existingMode,
							});
							pushedRemoteShas.set(op.path, { plainSha: resolution.pushPlainSha, remoteBlobSha });
						}
					}
				}

				// M-2: Reconcile PR draft-branch entries that were withdrawn locally (deleted new draft note,
				// reverted edit, or resolved via "Use remote") so removed content never stays in the draft PR.
				if (isPrMode && Object.keys(prevDraftFiles).length > 0) {
					const opByPath = new Map(plan.operations.map((op) => [op.path, op]));
					for (const relPath of Object.keys(prevDraftFiles)) {
						if (activeDraftPaths.has(relPath) || prunedDraftPaths.has(relPath)) {
							continue;
						}
						const opForPath = opByPath.get(relPath);
						if (
							(stagedSet !== null && !stagedSet.has(relPath)) ||
							opForPath?.kind === 'unstaged-skip' ||
							opForPath?.kind === 'blocked-by-secret' ||
							opForPath?.kind === 'excluded-by-gate'
						) {
							continue;
						}
						const vaultPath = joinPosixPath(mapping.localFolder, relPath);
						if (!ctx.localPrepared[relPath] && this.deps.vault.fileExists(vaultPath)) {
							continue;
						}
						const baseInfo = ctx.remoteByRelativePath[relPath];
						if (!baseInfo && ctx.hasWithheldDeleteHold) {
							continue;
						}
						prunedDraftPaths.add(relPath);
						if (draftBranchCommitSha) {
							const fullRemotePath = joinPosixPath(target.remotePath, relPath);
							const draftSha = existingTargetEntries.get(fullRemotePath);
							if (!baseInfo) {
								if (
									draftSha &&
									!commitChanges.some((c) => c.path === fullRemotePath || c.previousPath === fullRemotePath)
								) {
									commitChanges.push({
										operation: 'delete',
										path: fullRemotePath,
										existingSha: draftSha,
									});
								}
							} else if (
								draftSha !== baseInfo.sha &&
								!commitChanges.some((c) => c.path === fullRemotePath)
							) {
								const baseRawBytes = await provider.readBlob(
									target.owner,
									target.repo,
									baseInfo.sha,
									baseInfo.fullRemotePath,
								);
								commitChanges.push({
									operation: draftSha ? 'update' : 'create',
									path: fullRemotePath,
									content: baseRawBytes,
									existingSha: draftSha,
									mode: baseInfo.mode ?? '100644',
								});
							}
						}
					}
				}
			}

			// Hard safety assertions: pull-only mappings never push, and withheld-file holds never delete/rename remotely.
			if (mapping.direction === 'pull-only' && commitChanges.length > 0) {
				throw new Error('Safety violation: pull-only mapping attempted to push remote changes.');
			}
			if (
				ctx.hasWithheldDeleteHold &&
				commitChanges.some((c) => c.operation === 'delete' || c.operation === 'rename')
			) {
				throw new Error(
					'Safety violation: remote deletion or rename attempted while unmatched withheld local files exist.',
				);
			}

			// Apply local vault mutations list prepared before remote commit check so PR-mode noops exit cleanly.
			let trackedFilesChangedWithoutDiskWrite = false;
			const localMutationOps: PlannedOperation[] = [];
			for (const op of actionable) {
				if (resolvedActions.has(op.path)) {
					const resolution = resolvedActions.get(op.path);
					if (!resolution) continue;
					const destVaultPath = joinPosixPath(mapping.localFolder, op.path);
					if (resolution.kind === 'delete-both') {
						if (this.deps.vault.fileExists(destVaultPath)) {
							localMutationOps.push(op);
						} else if (!isPrMode && nextTrackedFiles[op.path]) {
							delete nextTrackedFiles[op.path];
							baselineReplacedPaths.add(op.path);
							trackedFilesChangedWithoutDiskWrite = true;
						}
						continue;
					}
					const targetSha = await gitBlobSha1Hex(resolution.localBytes);
					const prepared = ctx.localPrepared[op.path];
					if (prepared && prepared.rawSha === targetSha && this.deps.vault.fileExists(destVaultPath)) {
						// Local bytes already match resolved content; skip redundant write and snapshot.
						if (resolution.pushBytes === null) {
							baselineReplacedPaths.add(op.path);
							const remoteInfo = ctx.remoteByRelativePath[op.path];
							if (remoteInfo) {
								const { outboundSha } = await computeOutboundPayloadForLocal(
									op.path,
									resolution.localBytes,
									mapping,
								);
								const prev = nextTrackedFiles[op.path];
								if (
									!prev ||
									prev.remoteBlobSha !== remoteInfo.sha ||
									prev.baseBlobSha !== remoteInfo.sha ||
									prev.localBlobSha !== outboundSha
								) {
									nextTrackedFiles[op.path] = {
										path: op.path,
										localBlobSha: outboundSha,
										remoteBlobSha: remoteInfo.sha,
										baseBlobSha: remoteInfo.sha,
										lastSyncedAt: this.now().toISOString(),
										encrypted: mapping.encryption.enabled,
									};
									trackedFilesChangedWithoutDiskWrite = true;
								}
							} else if (mapping.direction === 'pull-only' && nextTrackedFiles[op.path]) {
								delete nextTrackedFiles[op.path];
								trackedFilesChangedWithoutDiskWrite = true;
							}
						}
						continue;
					}
					localMutationOps.push(op);
					continue;
				}
				if (
					op.kind === 'pull-create' ||
					op.kind === 'pull-update' ||
					op.kind === 'pull-delete' ||
					op.kind === 'pull-rename'
				) {
					localMutationOps.push(op);
				}
			}

			// Compute updated draft branch records (consuming landed/stale records across all modes plus PR-mode updates).
			const buildUpdatedDraftBranches = (
				baseDrafts: TargetSyncState['draftBranches'],
				includeCommittedPushes: boolean,
				extraReplacedPaths?: ReadonlySet<string>,
			): { draftBranches: NonNullable<TargetSyncState['draftBranches']>; changed: boolean } => {
				const { draftBranches: out, changed: consumedChanged } = pruneConsumedDrafts(baseDrafts);
				let changed = consumedChanged;
				const replacedPaths = new Set<string>(baselineReplacedPaths);
				if (includeCommittedPushes && !isPrMode) {
					for (const relPath of pushedRemoteShas.keys()) {
						replacedPaths.add(relPath);
					}
				}
				if (extraReplacedPaths) {
					for (const relPath of extraReplacedPaths) {
						replacedPaths.add(relPath);
					}
				}
				for (const relPath of replacedPaths) {
					for (const [bName, bRecord] of Object.entries(out)) {
						if ((!isPrMode || bName !== targetBranch) && relPath in bRecord) {
							delete bRecord[relPath];
							changed = true;
							if (Object.keys(bRecord).length === 0) {
								delete out[bName];
							}
						}
					}
				}
				if (!isPrMode) {
					return { draftBranches: out, changed };
				}
				const branchRecord: Record<string, DraftBranchFileState> = { ...(out[targetBranch] ?? {}) };

				for (const relPath of prunedDraftPaths) {
					if (
						!pushedDeletedRemoteShas.has(relPath) &&
						!pushedRemoteShas.has(relPath) &&
						relPath in branchRecord
					) {
						delete branchRecord[relPath];
						changed = true;
					}
				}
				for (const [relPath, entry] of resolvedDraftMetaUpdates.entries()) {
					const existingEntry = branchRecord[relPath];
					const baseRemoteSha = nextTrackedFiles[relPath]?.remoteBlobSha || '__none__';
					if (
						!existingEntry ||
						existingEntry.deleted ||
						existingEntry.localPlainSha !== entry.localPlainSha ||
						existingEntry.remoteBlobSha !== entry.remoteBlobSha ||
						existingEntry.resolvedBaseRemoteSha !== entry.resolvedBaseRemoteSha ||
						existingEntry.baseRemoteSha !== baseRemoteSha
					) {
						branchRecord[relPath] = { ...entry, baseRemoteSha };
						changed = true;
					}
				}
				if (includeCommittedPushes) {
					for (const [relPath, shas] of pushedRemoteShas.entries()) {
						const resolvedBase = resolvedBaseRemoteShas.get(relPath);
						const baseRemoteSha = nextTrackedFiles[relPath]?.remoteBlobSha || '__none__';
						branchRecord[relPath] = {
							localPlainSha: shas.plainSha,
							remoteBlobSha: shas.remoteBlobSha,
							...(resolvedBase ? { resolvedBaseRemoteSha: resolvedBase } : {}),
							baseRemoteSha,
						};
						changed = true;
					}
				}
				for (const [relPath, baseRemoteSha] of pushedDeletedRemoteShas.entries()) {
					const existingEntry = branchRecord[relPath];
					if (!existingEntry || existingEntry.deleted !== true || existingEntry.remoteBlobSha !== baseRemoteSha) {
						branchRecord[relPath] = {
							localPlainSha: '',
							remoteBlobSha: baseRemoteSha,
							deleted: true,
						};
						changed = true;
					}
				}

				if (Object.keys(branchRecord).length > 0) {
					out[targetBranch] = branchRecord;
				} else if (targetBranch in out) {
					delete out[targetBranch];
					changed = true;
				}
				return { draftBranches: out, changed };
			};

			const { draftBranches: nextDraftBranchesEarly, changed: draftMetaChangedEarly } =
				buildUpdatedDraftBranches(targetStateBefore?.draftBranches, false);
			const stalePendingPrCleared = Boolean(hasPendingPrFlag && !draftAheadOfBaseForPendingPr);

			if (commitChanges.length === 0 && localMutationOps.length === 0 && !shouldRetryPendingPr) {
				const latest = this.deps.getPersistedData();
				const existingLatestTarget = latest.targetStates[target.id] ?? targetStateBefore;
				const nextPendingList = (existingLatestTarget?.pendingPrBranches ?? []).filter(
					(b) => !(stalePendingPrCleared && b === targetBranch),
				);
				const buildEarlyTargetState = (lastCommitSha: string | null): TargetSyncState => {
					const nextState: TargetSyncState = {
						...(existingLatestTarget ?? {}),
						targetId: target.id,
						lastCommitSha,
						lastSyncedAt: this.now().toISOString(),
						lastError: null,
						files: nextTrackedFiles,
					};
					if (Object.keys(nextDraftBranchesEarly).length > 0) {
						nextState.draftBranches = nextDraftBranchesEarly;
					} else {
						delete nextState.draftBranches;
					}
					if (nextPendingList.length > 0) {
						nextState.pendingPrBranches = nextPendingList;
					} else {
						delete nextState.pendingPrBranches;
					}
					return nextState;
				};

				const earlyCommitSha = isPrMode
					? (targetStateBefore?.lastCommitSha ?? ctx.remoteTree.commitSha ?? null)
					: (ctx.remoteTree.commitSha ?? targetStateBefore?.lastCommitSha ?? null);

				if (trackedFilesChangedWithoutDiskWrite) {
					await this.deps.savePersistedData({
						...latest,
						activeJournal: null,
						targetStates: {
							...latest.targetStates,
							[target.id]: buildEarlyTargetState(earlyCommitSha),
						},
					});
					const summaryMsg = `Synced ${target.owner}/${target.repo} (0 pushed, 0 pulled, ${resolvedActions.size} merged).`;
					await this.appendLog('info', summaryMsg, mapping.id, target.id);
					return {
						mappingId: mapping.id,
						targetId: target.id,
						status: 'synced',
						commitSha: ctx.remoteTree.commitSha,
						pullRequest: null,
						appliedPushes: 0,
						appliedPulls: 0,
						mergedFiles: resolvedActions.size,
						conflicts: [],
						secretFindings: [],
						snapshotDir: null,
						message: summaryMsg,
					};
				}
				if (
					hasPromotedBaselines ||
					unchangedRefreshed ||
					draftMetaChangedEarly ||
					stalePendingPrCleared ||
					earlyCommitSha !== (targetStateBefore?.lastCommitSha ?? null)
				) {
					await this.deps.savePersistedData({
						...latest,
						activeJournal: null,
						targetStates: {
							...latest.targetStates,
							[target.id]: buildEarlyTargetState(earlyCommitSha),
						},
					});
				} else {
					await this.deps.savePersistedData({
						...latest,
						activeJournal: null,
					});
				}
				return {
					mappingId: mapping.id,
					targetId: target.id,
					status: 'noop',
					commitSha: commitBaseCommitSha,
					pullRequest: null,
					appliedPushes: 0,
					appliedPulls: 0,
					mergedFiles: 0,
					conflicts: [],
					secretFindings: [],
					snapshotDir: null,
					message: isPrMode ? 'Draft branch is already up to date.' : 'Everything is already up to date.',
				};
			}

			let newCommitSha = ctx.remoteTree.commitSha;
			let pullRequest: PullRequestResult | null = null;

			if (commitChanges.length > 0) {
				journal = transitionJournal(journal, 'uploading_blobs', { nowIso: this.now().toISOString() });
				await saveJournal();

				const message =
					options.commitMessage?.trim() ||
					formatCommitMessage(
						persistedStart.settings.commitMessageTemplate,
						buildSummaryText(plan),
						mapping.label,
						nowIso,
					);

				ensureNotDisposed();
				if (isMappingRemoved()) {
					throw new Error(`Folder mapping "${mapping.label}" was removed while sync was running.`);
				}
				const commitRes = await provider.commitAtomicBatch({
					owner: target.owner,
					repo: target.repo,
					baseBranch: target.branch,
					targetBranch,
					createBranchIfMissing: isPrMode,
					baseCommitSha: commitBaseCommitSha,
					baseTreeSha: commitBaseTreeSha,
					message,
					changes: commitChanges,
				});

				newCommitSha = commitRes.commitSha;
				journal = transitionJournal(journal, 'committing_remote', {
					nowIso: this.now().toISOString(),
					newCommitSha,
				});
				const persistedForOwn = this.deps.getPersistedData();
				const existingTargetForOwn = persistedForOwn.targetStates[target.id] ?? {
					targetId: target.id,
					lastCommitSha: targetStateBefore?.lastCommitSha ?? null,
					lastSyncedAt: targetStateBefore?.lastSyncedAt ?? null,
					lastError: null,
					files: targetStateBefore?.files ?? {},
				};
				const persistedOwnShas = Array.from(
					new Set([...(existingTargetForOwn.ownCommitShas ?? []), newCommitSha]),
				).slice(-50);
				const prePrDrafts = buildUpdatedDraftBranches(existingTargetForOwn.draftBranches ?? targetStateBefore?.draftBranches, true).draftBranches;
				const prePrPending = isPrMode
					? Array.from(new Set([...(existingTargetForOwn.pendingPrBranches ?? []), targetBranch])).slice(-50)
					: existingTargetForOwn.pendingPrBranches;
				const nextTargetForOwn: TargetSyncState = {
					...existingTargetForOwn,
					files: {
						...existingTargetForOwn.files,
						...promotedBaselines,
					},
					ownCommitShas: persistedOwnShas,
				};
				if (Object.keys(prePrDrafts).length > 0) {
					nextTargetForOwn.draftBranches = prePrDrafts;
				} else {
					delete nextTargetForOwn.draftBranches;
				}
				if (prePrPending && prePrPending.length > 0) {
					nextTargetForOwn.pendingPrBranches = prePrPending;
				} else {
					delete nextTargetForOwn.pendingPrBranches;
				}
				await this.deps.savePersistedData({
					...persistedForOwn,
					activeJournal: journal,
					targetStates: {
						...persistedForOwn.targetStates,
						[target.id]: nextTargetForOwn,
					},
				});
			}

			if (isPrMode && (commitChanges.length > 0 || shouldRetryPendingPr)) {
				ensureNotDisposed();
				if (commitChanges.length === 0) {
					newCommitSha = commitBaseCommitSha;
					journal = transitionJournal(journal, 'uploading_blobs', { nowIso: this.now().toISOString() });
					journal = transitionJournal(journal, 'committing_remote', {
						nowIso: this.now().toISOString(),
						newCommitSha,
					});
				}
				journal = transitionJournal(journal, 'opening_pr', { nowIso: this.now().toISOString() });
				await saveJournal();
				const prSummary = commitChanges.length > 0 ? buildSummaryText(plan) : 'pending draft sync';
				const prTitle = target.prTitleTemplate
					.replace(/\{\{mapping\}\}/g, () => mapping.label)
					.replace(/\{\{summary\}\}/g, () => prSummary);
				const prBody = `Automated sync from GitWeave.\n\n- Mapping: ${mapping.label}\n- Changes: ${prSummary}\n- Commit: ${newCommitSha ?? ''}`;
				pullRequest = await provider.ensurePullRequest({
					owner: target.owner,
					repo: target.repo,
					headBranch: targetBranch,
					baseBranch: target.branch,
					title: prTitle,
					body: prBody,
				});
			}

			let snapshotDir: string | null = null;
			let appliedPulls = 0;
			const skippedMidSyncConflicts: string[] = [];

			const hasLocalChangedMidSync = async (relPath: string, vaultPath: string): Promise<boolean> => {
				const prepared = ctx.localPrepared[relPath];
				if (!prepared) {
					return this.deps.vault.fileExists(vaultPath);
				}
				if (!this.deps.vault.fileExists(vaultPath)) {
					return true;
				}
				const currentBytes = await this.deps.vault.readBinary(vaultPath);
				const currentSha = await gitBlobSha1Hex(currentBytes);
				return currentSha !== prepared.rawSha;
			};

			if (localMutationOps.length > 0) {
				ensureNotDisposed();
				const pathsToBackup = localMutationOps.flatMap((op) =>
					op.previousPath ? [op.path, op.previousPath] : [op.path],
				);
				snapshotDir = await createPreApplySnapshot(
					this.deps.vault,
					runId,
					mapping.localFolder,
					pathsToBackup,
					this.now().toISOString(),
					this.deps.isDisposed,
				);
				journal = transitionJournal(journal, 'applying_local', {
					nowIso: this.now().toISOString(),
					snapshotDir,
				});
				await saveJournal();

				const pendingWrittenHashes: Record<string, string> = {};
				let pendingWrittenCount = 0;
				const flushWrittenHashes = async (): Promise<void> => {
					if (!snapshotDir || pendingWrittenCount === 0) {
						return;
					}
					const batch = { ...pendingWrittenHashes };
					for (const key of Object.keys(pendingWrittenHashes)) {
						delete pendingWrittenHashes[key];
					}
					pendingWrittenCount = 0;
					await recordSnapshotWrittenFiles(this.deps.vault, snapshotDir, batch, this.deps.isDisposed);
				};
				const queueWrittenHash = async (relPath: string, writtenSha: string): Promise<void> => {
					pendingWrittenHashes[relPath] = writtenSha;
					pendingWrittenCount += 1;
					if (pendingWrittenCount >= 25) {
						await flushWrittenHashes();
					}
				};

				try {
				for (const op of localMutationOps) {
					ensureNotDisposed();
					if (hasMappedFolderMovedOrVanished() || isMappingRemoved()) {
						skippedMidSyncConflicts.push(op.path);
						await this.appendLog(
							'warn',
							`Skipped applying "${op.path}" because the mapping or mapped folder "${mapping.localFolder}" was renamed or removed while sync was running.`,
							mapping.id,
							target.id,
						);
						continue;
					}
					const destVaultPath = joinPosixPath(mapping.localFolder, op.path);

					if (resolvedActions.has(op.path)) {
						if ((await hasLocalChangedMidSync(op.path, destVaultPath)) || hasMappedFolderMovedOrVanished()) {
							skippedMidSyncConflicts.push(op.path);
							await this.appendLog(
								'warn',
								`Skipped applying "${op.path}" because local content or mapped folder changed while sync was running.`,
								mapping.id,
								target.id,
							);
							continue;
						}
						const resolution = resolvedActions.get(op.path);
						if (!resolution) continue;
						ensureNotDisposed();
						if (resolution.kind === 'delete-both') {
							if (this.deps.vault.fileExists(destVaultPath)) {
								await this.deps.vault.trashFile(destVaultPath);
							}
							if (!isPrMode) {
								delete nextTrackedFiles[op.path];
							}
						} else {
							await this.deps.vault.writeBinary(destVaultPath, resolution.localBytes);
							localFolderSeen = true;
							const writtenSha = await gitBlobSha1Hex(resolution.localBytes);
							await queueWrittenHash(op.path, writtenSha);
							if (resolution.pushBytes === null) {
								if (ctx.remoteByRelativePath[op.path]) {
									const remoteSha = ctx.remoteByRelativePath[op.path]?.sha ?? '';
									const { outboundSha } = await computeOutboundPayloadForLocal(
										op.path,
										resolution.localBytes,
										mapping,
									);
									nextTrackedFiles[op.path] = {
										path: op.path,
										localBlobSha: outboundSha,
										remoteBlobSha: remoteSha,
										baseBlobSha: remoteSha,
										lastSyncedAt: this.now().toISOString(),
										encrypted: mapping.encryption.enabled,
									};
								} else if (mapping.direction === 'pull-only') {
									delete nextTrackedFiles[op.path];
								}
							}
						}
						continue;
					}

					if (op.kind === 'pull-delete') {
						if ((await hasLocalChangedMidSync(op.path, destVaultPath)) || hasMappedFolderMovedOrVanished()) {
							skippedMidSyncConflicts.push(op.path);
							await this.appendLog(
								'warn',
								`Skipped deleting "${op.path}" because local content or mapped folder changed while sync was running.`,
								mapping.id,
								target.id,
							);
							continue;
						}
						ensureNotDisposed();
						await this.deps.vault.trashFile(destVaultPath);
						delete nextTrackedFiles[op.path];
						appliedPulls += 1;
						continue;
					}

					if (op.kind === 'pull-rename' && op.previousPath) {
						const prevVaultPath = joinPosixPath(mapping.localFolder, op.previousPath);
						if (
							(await hasLocalChangedMidSync(op.previousPath, prevVaultPath)) ||
							(await hasLocalChangedMidSync(op.path, destVaultPath)) ||
							hasMappedFolderMovedOrVanished()
						) {
							skippedMidSyncConflicts.push(op.path);
							await this.appendLog(
								'warn',
								`Skipped renaming "${op.previousPath}" to "${op.path}" because local content changed while sync was running.`,
								mapping.id,
								target.id,
							);
							continue;
						}
						if (this.deps.vault.fileExists(prevVaultPath)) {
							ensureNotDisposed();
							await this.deps.vault.renameFile(prevVaultPath, destVaultPath);
							localFolderSeen = true;
						} else {
							const remoteInfo = ctx.remoteByRelativePath[op.path];
							if (!remoteInfo) {
								continue;
							}
							await flushWrittenHashes();
							const rawBytes = await provider.readBlob(
								target.owner,
								target.repo,
								remoteInfo.sha,
								remoteInfo.fullRemotePath,
							);
							let bytes = await this.decryptRemoteBlobStrict(rawBytes, op.path, mapping, passphrase);
							if (mapping.transformProfile !== 'none') {
								const decoded = tryDecodeStrictUtf8Text(bytes);
								if (decoded !== null) {
									const reversed = transformMarkdownInbound(decoded, {
										profile: mapping.transformProfile,
										noteRelativePath: op.path,
										assetRemoteDir: mapping.assetRemoteDir,
									});
									if (reversed !== decoded) {
										bytes = utf8ToBytes(reversed);
									}
								}
							}
							ensureNotDisposed();
							if ((await hasLocalChangedMidSync(op.path, destVaultPath)) || hasMappedFolderMovedOrVanished()) {
								skippedMidSyncConflicts.push(op.path);
								await this.appendLog(
									'warn',
									`Skipped overwriting "${op.path}" because it was modified locally while downloading.`,
									mapping.id,
									target.id,
								);
								continue;
							}
							ensureNotDisposed();
							await this.deps.vault.writeBinary(destVaultPath, bytes);
							localFolderSeen = true;
						}
						delete nextTrackedFiles[op.previousPath];
						const remoteSha = ctx.remoteByRelativePath[op.path]?.sha ?? '';
						const localAfterBytes = await this.deps.vault.readBinary(destVaultPath);
						const writtenSha = await gitBlobSha1Hex(localAfterBytes);
						await queueWrittenHash(op.path, writtenSha);
						const { outboundSha } = await computeOutboundPayloadForLocal(op.path, localAfterBytes, mapping);
						nextTrackedFiles[op.path] = {
							path: op.path,
							localBlobSha: outboundSha,
							remoteBlobSha: remoteSha,
							baseBlobSha: remoteSha,
							lastSyncedAt: this.now().toISOString(),
							encrypted: mapping.encryption.enabled,
						};
						appliedPulls += 1;
						continue;
					}

					if (await hasLocalChangedMidSync(op.path, destVaultPath)) {
						skippedMidSyncConflicts.push(op.path);
						await this.appendLog(
							'warn',
							`Skipped overwriting "${op.path}" because it was modified locally during sync.`,
							mapping.id,
							target.id,
						);
						continue;
					}

					const remoteInfo = ctx.remoteByRelativePath[op.path];
					if (!remoteInfo) continue;
					await flushWrittenHashes();
					const rawBytes = await provider.readBlob(target.owner, target.repo, remoteInfo.sha, remoteInfo.fullRemotePath);
					let bytes = await this.decryptRemoteBlobStrict(rawBytes, op.path, mapping, passphrase);
					if (mapping.transformProfile !== 'none') {
						const decoded = tryDecodeStrictUtf8Text(bytes);
						if (decoded !== null) {
							const reversed = transformMarkdownInbound(decoded, {
								profile: mapping.transformProfile,
								noteRelativePath: op.path,
								assetRemoteDir: mapping.assetRemoteDir,
							});
							if (reversed !== decoded) {
								bytes = utf8ToBytes(reversed);
							}
						}
					}
					ensureNotDisposed();
					// Re-check immediately before writing so edits or folder renames during download are never overwritten.
					if ((await hasLocalChangedMidSync(op.path, destVaultPath)) || hasMappedFolderMovedOrVanished()) {
						skippedMidSyncConflicts.push(op.path);
						await this.appendLog(
							'warn',
							`Skipped overwriting "${op.path}" because it was modified locally while downloading.`,
							mapping.id,
							target.id,
						);
						continue;
					}
					ensureNotDisposed();
					await this.deps.vault.writeBinary(destVaultPath, bytes);
					localFolderSeen = true;
					const writtenSha = await gitBlobSha1Hex(bytes);
					await queueWrittenHash(op.path, writtenSha);
					const { outboundSha } = await computeOutboundPayloadForLocal(op.path, bytes, mapping);
					nextTrackedFiles[op.path] = {
						path: op.path,
						localBlobSha: outboundSha,
						remoteBlobSha: remoteInfo.sha,
						baseBlobSha: remoteInfo.sha,
						lastSyncedAt: this.now().toISOString(),
						encrypted: mapping.encryption.enabled,
					};
					appliedPulls += 1;
				}
				} finally {
					if (!this.deps.isDisposed?.()) {
						await flushWrittenHashes();
					}
				}
			}

			// Record deterministic Git blob SHAs from the exact committed payloads (avoids branch-head race).
			const skippedMidSyncSet = new Set(skippedMidSyncConflicts);
			const pulledReplacedPaths = new Set<string>();
			for (const op of localMutationOps) {
				if (skippedMidSyncSet.has(op.path)) {
					continue;
				}
				if (isPrMode) {
					const resolution = resolvedActions.get(op.path);
					if (resolution && (resolution.kind === 'delete-both' || resolution.pushBytes !== null)) {
						continue;
					}
				}
				pulledReplacedPaths.add(op.path);
				if (op.previousPath) {
					pulledReplacedPaths.add(op.previousPath);
				}
			}
			if (commitChanges.length > 0 && !isPrMode) {
				for (const [relPath, shas] of pushedRemoteShas.entries()) {
					if (skippedMidSyncSet.has(relPath)) {
						continue;
					}
					nextTrackedFiles[relPath] = {
						path: relPath,
						localBlobSha: shas.plainSha,
						remoteBlobSha: shas.remoteBlobSha,
						baseBlobSha: shas.remoteBlobSha,
						lastSyncedAt: this.now().toISOString(),
						encrypted: mapping.encryption.enabled,
					};
				}
			}
			const nextDraftBranches = buildUpdatedDraftBranches(
				targetStateBefore?.draftBranches,
				commitChanges.length > 0,
				pulledReplacedPaths,
			).draftBranches;

			const prevOwnShas =
				this.deps.getPersistedData().targetStates[target.id]?.ownCommitShas ??
				targetStateBefore?.ownCommitShas ??
				[];
			const nextOwnCommitShas =
				commitChanges.length > 0 && newCommitSha
					? Array.from(new Set([...prevOwnShas, newCommitSha])).slice(-50)
					: prevOwnShas;

			// Persist checkpoint. In PR mode keep target.branch lastCommitSha intact until PR merges.
			journal = transitionJournal(journal, 'checkpointed', { nowIso: this.now().toISOString() });
			const latestData = this.deps.getPersistedData();
			const existingPendingPr =
				latestData.targetStates[target.id]?.pendingPrBranches ?? targetStateBefore?.pendingPrBranches ?? [];
			const nextPendingPrBranches =
				isPrMode && (pullRequest !== null || !draftAheadOfBaseForPendingPr)
					? existingPendingPr.filter((b) => b !== targetBranch)
					: existingPendingPr;
			const trackedCommitSha =
				!isPrMode ? newCommitSha : (ctx.remoteTree.commitSha ?? targetStateBefore?.lastCommitSha ?? null);
			await this.deps.savePersistedData({
				...latestData,
				activeJournal: null,
				targetStates: {
					...latestData.targetStates,
					[target.id]: {
						targetId: target.id,
						lastCommitSha: trackedCommitSha,
						lastSyncedAt: this.now().toISOString(),
						lastError: null,
						files: nextTrackedFiles,
						...(nextOwnCommitShas.length > 0 ? { ownCommitShas: nextOwnCommitShas } : {}),
						...(Object.keys(nextDraftBranches).length > 0 ? { draftBranches: nextDraftBranches } : {}),
						...(nextPendingPrBranches.length > 0 ? { pendingPrBranches: nextPendingPrBranches } : {}),
					},
				},
			});

			// Post-checkpoint backup pruning and summary logging are best-effort so locked backup files
			// or a late unload never turn an already-completed sync into a reported failure.
			try {
				await pruneExpiredSnapshots(this.deps.vault, latestData.settings.backupRetentionDays, this.now().getTime());
			} catch (pruneError) {
				try {
					await this.appendLog(
						'warn',
						`Backup cleanup failed: ${pruneError instanceof Error ? pruneError.message : String(pruneError)}`,
						mapping.id,
						target.id,
					);
				} catch {
					// Ignore post-checkpoint log persistence errors.
				}
			}

			const summaryMsg =
				skippedMidSyncConflicts.length > 0
					? `Synced ${target.owner}/${target.repo} (${commitChanges.length} pushed, ${appliedPulls} pulled, ${resolvedActions.size} merged, ${skippedMidSyncConflicts.length} skipped due to concurrent local edits).`
					: `Synced ${target.owner}/${target.repo} (${commitChanges.length} pushed, ${appliedPulls} pulled, ${resolvedActions.size} merged).`;
			try {
				await this.appendLog('info', summaryMsg, mapping.id, target.id);
			} catch {
				// Ignore post-checkpoint log persistence errors.
			}

			return {
				mappingId: mapping.id,
				targetId: target.id,
				status: 'synced',
				commitSha: newCommitSha,
				pullRequest,
				appliedPushes: commitChanges.length,
				appliedPulls,
				mergedFiles: resolvedActions.size,
				conflicts: skippedMidSyncConflicts,
				secretFindings: [],
				snapshotDir,
				message: summaryMsg,
			};
		} catch (error) {
			const errMsg = error instanceof Error ? error.message : String(error);
			let rolledBackSnapshotDir: string | null = journal?.snapshotDir ?? null;
			if (this.deps.isDisposed?.()) {
				// Plugin instance was unloaded: yield exclusive vault and data.json ownership to the new instance's recovery.
				return {
					mappingId: mapping.id,
					targetId: target.id,
					status: 'aborted',
					commitSha: null,
					pullRequest: null,
					appliedPushes: 0,
					appliedPulls: 0,
					mergedFiles: 0,
					conflicts: [],
					secretFindings: [],
					snapshotDir: rolledBackSnapshotDir,
					message: errMsg,
				};
			}
			let rollbackErrorMsg: string | null = null;
			let rollbackSkippedMsg: string | null = null;
			if (journal && journal.phase !== 'checkpointed' && journal.phase !== 'rolled_back') {
				if (journal.phase !== 'failed') {
					journal = transitionJournal(journal, 'failed', {
						nowIso: this.now().toISOString(),
						error: errMsg,
					});
				}
				// Roll back partial local writes immediately so stale snapshots never overwrite future edits on restart.
				// Skip rollback if the mapped folder was deleted or renamed mid-sync so writeBinary never recreates a sparse folder.
				if (journal.snapshotDir) {
					const cleanMappedFolder = normalizePosixPath(mapping.localFolder);
					if (!localFolderSeen && cleanMappedFolder && !this.deps.vault.folderExists(cleanMappedFolder)) {
						// First pull failed before creating the mapped folder or writing any local files; nothing to roll back.
					} else if (hasMappedFolderMovedOrVanished()) {
						rollbackSkippedMsg = `Mapped folder "${mapping.localFolder}" was moved or deleted during sync`;
						await this.appendLog(
							'warn',
							`Automatic rollback skipped for snapshot "${journal.snapshotDir}": ${rollbackSkippedMsg}.`,
							mapping.id,
							target.id,
						);
					} else {
						try {
							await restoreSnapshot(
								this.deps.vault,
								journal.snapshotDir,
								mapping.localFolder,
								this.deps.isDisposed,
							);
						} catch (rollbackError) {
							rollbackErrorMsg =
								rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
							await this.appendLog(
								'error',
								`Rollback failed for snapshot "${journal.snapshotDir}": ${rollbackErrorMsg}`,
								mapping.id,
								target.id,
							);
						}
					}
				}
				journal = transitionJournal(journal, 'rolled_back', {
					nowIso: this.now().toISOString(),
					error: rollbackSkippedMsg
						? `${errMsg} (automatic rollback skipped: ${rollbackSkippedMsg})`
						: rollbackErrorMsg
							? `${errMsg} (rollback failed: ${rollbackErrorMsg})`
							: errMsg,
				});
			}
			const finalErrMsg = rollbackSkippedMsg
				? `${errMsg} (Automatic rollback skipped: ${rollbackSkippedMsg}. Backup snapshot kept at "${rolledBackSnapshotDir ?? ''}".)`
				: rollbackErrorMsg
					? `${errMsg} (Automatic rollback failed: ${rollbackErrorMsg}. Backup snapshot kept at "${rolledBackSnapshotDir ?? ''}".)`
					: errMsg;
			const latestData = this.deps.getPersistedData();
			const existingState = latestData.targetStates[target.id] ?? {
				targetId: target.id,
				lastCommitSha: null,
				lastSyncedAt: null,
				lastError: null,
				files: {},
			};
			await this.deps.savePersistedData({
				...latestData,
				activeJournal: null,
				targetStates: {
					...latestData.targetStates,
					[target.id]: {
						...existingState,
						lastError: finalErrMsg,
					},
				},
			});
			await this.appendLog('error', finalErrMsg, mapping.id, target.id);
			return {
				mappingId: mapping.id,
				targetId: target.id,
				status: 'error',
				commitSha: null,
				pullRequest: null,
				appliedPushes: 0,
				appliedPulls: 0,
				mergedFiles: 0,
				conflicts: [],
				secretFindings: [],
				snapshotDir: rolledBackSnapshotDir,
				message: finalErrMsg,
			};
		}
	}

	async recoverPendingJournal(): Promise<{ recovery: JournalRecoveryAction; restoredFiles: number } | null> {
		if (this.deps.isDisposed?.()) {
			return null;
		}
		const data = this.deps.getPersistedData();
		const active = data.activeJournal;
		if (!active) {
			return null;
		}
		const recovery = recoverFromJournal(active, this.now().toISOString());
		let restoredFiles = 0;

		if (recovery.action === 'restore-snapshot' && active.snapshotDir) {
			if (this.deps.isDisposed?.()) {
				return null;
			}
			const mapping = data.settings.mappings.find((m) => m.id === active.mappingId);
			if (mapping) {
				if (mapping.localFolder && !this.deps.vault.folderExists(mapping.localFolder)) {
					await this.appendLog(
						'warn',
						`Skipped journal snapshot restore "${active.snapshotDir}" because mapped folder "${mapping.localFolder}" no longer exists.`,
						active.mappingId,
						active.targetId,
					);
				} else {
					try {
						restoredFiles = await restoreSnapshot(
							this.deps.vault,
							active.snapshotDir,
							mapping.localFolder,
							this.deps.isDisposed,
						);
					} catch (restoreError) {
						if (this.deps.isDisposed?.()) {
							return null;
						}
						const msg = restoreError instanceof Error ? restoreError.message : String(restoreError);
						await this.appendLog(
							'error',
							`Journal snapshot restore failed for "${active.snapshotDir}": ${msg}`,
							active.mappingId,
							active.targetId,
						);
					}
				}
			}
		}

		if (this.deps.isDisposed?.()) {
			return null;
		}

		const latestData = this.deps.getPersistedData();
		await this.deps.savePersistedData({
			...latestData,
			activeJournal:
				latestData.activeJournal?.runId === active.runId ? null : latestData.activeJournal,
		});
		await this.appendLog(
			'warn',
			`Crash journal recovery: ${recovery.action} (${restoredFiles} file(s) restored).`,
			active.mappingId,
			active.targetId,
		);

		return { recovery, restoredFiles };
	}

	async fetchNoteHistory(
		mapping: FolderMapping,
		target: MappingTarget,
		vaultFilePath: string,
		limit = 20,
	): Promise<FileCommitEntry[]> {
		const relPath = stripPrefix(normalizePosixPath(vaultFilePath), mapping.localFolder);
		if (!relPath) {
			return [];
		}
		const remotePath = joinPosixPath(target.remotePath, relPath);
		const provider = await this.deps.getProvider(target.accountId);
		return provider.listFileHistory(target.owner, target.repo, target.branch, remotePath, limit);
	}

	private async readNoteRevisionBytes(
		mapping: FolderMapping,
		target: MappingTarget,
		commitSha: string,
		vaultFilePath: string,
	): Promise<Uint8Array> {
		const relPath = stripPrefix(normalizePosixPath(vaultFilePath), mapping.localFolder);
		if (!relPath) {
			throw new Error(`File "${vaultFilePath}" is outside mapping folder "${mapping.localFolder}".`);
		}
		const remotePath = joinPosixPath(target.remotePath, relPath);
		const provider = await this.deps.getProvider(target.accountId);
		const passphrase = await this.resolveE2eePassphrase(mapping);

		const rawBytes = await provider.readFileAtCommit(target.owner, target.repo, commitSha, remotePath);
		let bytes = await this.decryptRemoteBlobStrict(rawBytes, relPath, mapping, passphrase);
		if (mapping.transformProfile !== 'none') {
			const decoded = tryDecodeStrictUtf8Text(bytes);
			if (decoded !== null) {
				const reversed = transformMarkdownInbound(decoded, {
					profile: mapping.transformProfile,
					noteRelativePath: relPath,
					assetRemoteDir: mapping.assetRemoteDir,
				});
				if (reversed !== decoded) {
					bytes = utf8ToBytes(reversed);
				}
			}
		}
		return bytes;
	}

	async readNoteRevisionText(
		mapping: FolderMapping,
		target: MappingTarget,
		commitSha: string,
		vaultFilePath: string,
	): Promise<string> {
		const bytes = await this.readNoteRevisionBytes(mapping, target, commitSha, vaultFilePath);
		return tryDecodeStrictUtf8Text(bytes) ?? bytesToUtf8(bytes);
	}

	async restoreNoteRevision(
		mapping: FolderMapping,
		target: MappingTarget,
		commitSha: string,
		vaultFilePath: string,
		saveAsCopy = false,
	): Promise<{ targetPath: string; snapshotDir: string | null }> {
		const ensureNotDisposed = (): void => {
			if (this.deps.isDisposed?.()) {
				throw new Error('GitWeave restore aborted because the plugin instance was unloaded.');
			}
		};
		const cleanLocalFolder = normalizePosixPath(mapping.localFolder);
		const ensureMappedFolderPresent = (): void => {
			if (cleanLocalFolder && !this.deps.vault.folderExists(cleanLocalFolder)) {
				throw new Error(
					`Mapped folder "${cleanLocalFolder}" does not exist. Restore it before restoring note revisions.`,
				);
			}
		};
		ensureNotDisposed();
		ensureMappedFolderPresent();
		const contentBytes = await this.readNoteRevisionBytes(mapping, target, commitSha, vaultFilePath);
		ensureNotDisposed();
		ensureMappedFolderPresent();
		const cleanPath = normalizePosixPath(vaultFilePath);

		if (saveAsCopy) {
			const lastSlash = cleanPath.lastIndexOf('/');
			const lastDot = cleanPath.lastIndexOf('.');
			const hasExt = lastDot > lastSlash;
			const base = hasExt ? cleanPath.slice(0, lastDot) : cleanPath;
			const ext = hasExt ? cleanPath.slice(lastDot) : '';
			const shortSha = commitSha.slice(0, 7);
			const parentDir = lastSlash > 0 ? cleanPath.slice(0, lastSlash) : '';
			const existingLower = new Set(
				this.deps.vault.listFilesUnder(parentDir).map((entry) => entry.path.toLowerCase()),
			);
			let copyPath = `${base} (${shortSha})${ext}`;
			let suffix = 2;
			while (this.deps.vault.fileExists(copyPath) || existingLower.has(copyPath.toLowerCase())) {
				copyPath = `${base} (${shortSha}-${suffix})${ext}`;
				suffix += 1;
			}
			ensureNotDisposed();
			ensureMappedFolderPresent();
			await this.deps.vault.writeBinary(copyPath, contentBytes);
			return { targetPath: copyPath, snapshotDir: null };
		}

		const relPath = stripPrefix(cleanPath, mapping.localFolder) ?? cleanPath;
		ensureNotDisposed();
		ensureMappedFolderPresent();
		const snapshotDir = await createPreApplySnapshot(
			this.deps.vault,
			`restore-${commitSha.slice(0, 7)}`,
			mapping.localFolder,
			[relPath],
			this.now().toISOString(),
			this.deps.isDisposed,
		);
		ensureNotDisposed();
		ensureMappedFolderPresent();
		await this.deps.vault.writeBinary(cleanPath, contentBytes);
		return { targetPath: cleanPath, snapshotDir };
	}
}
