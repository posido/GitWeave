import type {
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
import { bytesToHex, bytesToUtf8, gitBlobSha1Hex, isLikelyBinary, utf8ToBytes } from '../util/encoding';
import {
	isPathExcludedByLayers,
	isSafeRelativePath,
	joinPosixPath,
	normalizePosixPath,
	parseIgnoreFile,
	stripPrefix,
} from '../util/paths';
import { createJournalEntry, recoverFromJournal, transitionJournal, type JournalRecoveryAction } from './journal';
import { computePlanSummary, planSync, type LocalFileSnapshot, type RemoteFileSnapshot } from './reconciler';
import {
	appendIgnoreRule,
	createPreApplySnapshot,
	IGNORE_FILE_NAME,
	pruneExpiredSnapshots,
	recordSnapshotWrittenFile,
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
	remoteByRelativePath: Record<string, { fullRemotePath: string; sha: string; size: number }>;
}

export interface ConflictResolutionItem {
	path: string;
	isBinary: boolean;
	localExists: boolean;
	remoteExists: boolean;
	baseText: string;
	localText: string;
	remoteText: string;
	mergedTextWithMarkers: string;
	hunks: ConflictHunk[];
}

export type ConflictResolutionChoice =
	| { kind: 'use-local' }
	| { kind: 'use-remote' }
	| { kind: 'custom-text'; text: string };

export interface SyncRunOptions {
	stagedPaths?: ReadonlySet<string> | null;
	commitMessage?: string;
	allowSecretsOverride?: boolean;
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
		.replace(/\{\{summary\}\}/g, summary)
		.replace(/\{\{mapping\}\}/g, mappingLabel)
		.replace(/\{\{timestamp\}\}/g, nowIso.slice(0, 16).replace('T', ' '));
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
): Promise<{ outboundBytes: Uint8Array; outboundSha: string; textContent?: string }> {
	const binary = isLikelyBinary(rawBytes);
	const textContent = binary ? undefined : bytesToUtf8(rawBytes);
	let outboundBytes = rawBytes;
	if (textContent !== undefined) {
		const gate = evaluatePrivacyGate(relPath, textContent, mapping.privacyGate);
		const transformed = transformMarkdownOutbound(gate.transformedContent, {
			profile: mapping.transformProfile,
			noteRelativePath: relPath,
			assetRemoteDir: mapping.assetRemoteDir,
		});
		outboundBytes = utf8ToBytes(transformed.content);
	}
	const outboundSha = await gitBlobSha1Hex(outboundBytes);
	return { outboundBytes, outboundSha, textContent };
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
		await this.deps.savePersistedData({
			...data,
			recentLogs: nextLogs,
		});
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
		options: { stagedPaths?: ReadonlySet<string> | null; allowSecretsOverride?: boolean } = {},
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
			localExcludes = parseIgnoreFile(bytesToUtf8(rawIgnore));
		}
		const maxBytes = settings.maxFileSizeMb * 1024 * 1024;

		const localPrepared: Record<string, LocalPreparedFile> = {};
		const localSnapshots: Record<string, LocalFileSnapshot> = {};
		const oversizedFiles: OversizedFileEntry[] = [];
		// Paths skipped locally (oversized or non-portable filename) must be withheld from remote/base to prevent push-delete or overwrite.
		const withheldPaths = new Set<string>();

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
					continue;
				}

				const rawBytes = await this.deps.vault.readBinary(entry.path);
				const rawSha = await gitBlobSha1Hex(rawBytes);
				const { outboundBytes, outboundSha, textContent } = await computeOutboundPayloadForLocal(
					relPath,
					rawBytes,
					mapping,
				);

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
				};
			}
		}

		const remoteTree = await provider.getBranchHeadTree(target.owner, target.repo, target.branch);

		// Feature 4: Optional commit signature verification and trusted-author guard before pulling.
		if (
			mapping.direction !== 'push-only' &&
			remoteTree.commitSha &&
			remoteTree.commitSha !== targetState.lastCommitSha &&
			(mapping.requireSignedCommits || mapping.trustedCommitAuthors.length > 0)
		) {
			const recent = await provider.listRecentBranchCommits(target.owner, target.repo, remoteTree.commitSha, {
				limit: 50,
				includeFiles: false,
			});
			if (recent.length === 0) {
				return makeAbortedContext(
					mapping.requireSignedCommits ? 'UNVERIFIED_COMMIT' : 'UNTRUSTED_COMMIT_AUTHOR',
					`Unable to verify remote commit history at ${remoteTree.commitSha.slice(0, 7)}; aborting pull for safety.`,
					remoteTree,
					oversizedFiles,
				);
			}

			const commitsToVerify = [];
			let reachedBase = targetState.lastCommitSha === null;
			for (const commit of recent) {
				if (targetState.lastCommitSha && commit.sha === targetState.lastCommitSha) {
					reachedBase = true;
					break;
				}
				commitsToVerify.push(commit);
			}

			if (!reachedBase && recent.length >= 50) {
				return makeAbortedContext(
					mapping.requireSignedCommits ? 'UNVERIFIED_COMMIT' : 'UNTRUSTED_COMMIT_AUTHOR',
					'Remote branch advanced by more than 50 commits since last sync; verify commit history manually before pulling.',
					remoteTree,
					oversizedFiles,
				);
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
					const verifiedUsername = commit.authorUsername?.trim().toLowerCase() ?? '';
					if (!verifiedUsername || !allowedAuthors.has(verifiedUsername)) {
						return makeAbortedContext(
							'UNTRUSTED_COMMIT_AUTHOR',
							`Remote commit ${commit.shortSha} has unverified or untrusted author "${commit.authorUsername || commit.authorName}".`,
							remoteTree,
							oversizedFiles,
						);
					}
				}
			}
		}

		const remoteSnapshots: Record<string, RemoteFileSnapshot> = {};
		const remoteByRelativePath: Record<string, { fullRemotePath: string; sha: string; size: number }> = {};

		for (const item of remoteTree.entries) {
			// Validate raw remote path before normalizing or stripping prefixes.
			if (!isSafeRelativePath(item.path)) {
				continue;
			}
			const relPath = stripPrefix(item.path, target.remotePath);
			if (!relPath || !isSafeRelativePath(relPath) || withheldPaths.has(relPath)) {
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
			};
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

		const plan: DryRunPlan = {
			...planSync({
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
			}),
			oversizedFiles,
		};

		return {
			plan,
			remoteTree,
			localPrepared,
			remoteByRelativePath,
		};
	}

	async addIgnoreRuleForMapping(
		mapping: FolderMapping,
		pattern: string,
	): Promise<{ filePath: string; added: boolean }> {
		return appendIgnoreRule(this.deps.vault, mapping.localFolder, pattern);
	}

	async previewOperationDiff(
		mapping: FolderMapping,
		target: MappingTarget,
		context: DryRunContext,
		op: PlannedOperation,
	): Promise<LineDiffResult> {
		const provider = await this.deps.getProvider(target.accountId);
		const passphrase = await this.resolveE2eePassphrase(mapping);
		const local = context.localPrepared[op.path];
		const remoteInfo = context.remoteByRelativePath[op.path];

		let remoteText = '';
		if (remoteInfo) {
			const rawRemote = await provider.readBlob(target.owner, target.repo, remoteInfo.sha, remoteInfo.fullRemotePath);
			const decrypted = await this.decryptRemoteBlobStrict(rawRemote, op.path, mapping, passphrase);
			if (!isLikelyBinary(decrypted)) {
				remoteText = bytesToUtf8(decrypted);
			}
		}

		const localText = local?.textContent ?? '';
		if (op.kind.startsWith('pull-')) {
			return computeLineDiff(localText, remoteText);
		}
		return computeLineDiff(remoteText, localText);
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
			});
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

			const actionable = plan.operations.filter(
				(op) => op.kind !== 'unchanged' && op.kind !== 'excluded-by-gate' && op.kind !== 'unstaged-skip',
			);

			const persistedStart = this.deps.getPersistedData();
			const targetStateBefore = persistedStart.targetStates[target.id];

			// Persist baseline on noop if targetState lacks matching unchanged files or commit SHA.
			if (actionable.length === 0) {
				const baselineFiles: Record<string, TrackedFileState> = { ...(targetStateBefore?.files ?? {}) };
				let baselineChanged = (targetStateBefore?.lastCommitSha ?? null) !== ctx.remoteTree.commitSha;
				for (const op of plan.operations) {
					if (op.kind !== 'unchanged' || !op.remoteSha) continue;
					const local = ctx.localPrepared[op.path];
					const existing = baselineFiles[op.path];
					if (!existing || existing.remoteBlobSha !== op.remoteSha || (local && existing.localBlobSha !== local.outboundSha)) {
						baselineFiles[op.path] = {
							path: op.path,
							localBlobSha: local?.outboundSha ?? op.localSha ?? op.remoteSha,
							remoteBlobSha: op.remoteSha,
							baseBlobSha: op.remoteSha,
							lastSyncedAt: nowIso,
							encrypted: mapping.encryption.enabled,
						};
						baselineChanged = true;
					}
				}
				if (baselineChanged) {
					await this.deps.savePersistedData({
						...persistedStart,
						targetStates: {
							...persistedStart.targetStates,
							[target.id]: {
								targetId: target.id,
								lastCommitSha: ctx.remoteTree.commitSha,
								lastSyncedAt: nowIso,
								lastError: null,
								files: baselineFiles,
							},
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
				const gate = evaluatePrivacyGate(relPath, text, mapping.privacyGate);
				if (!gate.allowed) {
					return { pushBytes: null, pushPlainSha: null };
				}
				if (mapping.privacyGate.enabled && mapping.privacyGate.secretScanEnabled && !options.allowSecretsOverride) {
					const found = scanForSecrets(relPath, gate.transformedContent, mapping.privacyGate.allowedRuleIds);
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

				const isBinary =
					(localFile !== undefined && localFile.textContent === undefined) ||
					(remoteBytes !== null && isLikelyBinary(remoteBytes));

				const userChoice = options.resolvedConflicts?.[op.path];
				if (userChoice) {
					if (userChoice.kind === 'use-local') {
						if (!localFile) {
							resolvedActions.set(op.path, { kind: 'delete-both' });
						} else if (isBinary || localFile.textContent === undefined) {
							resolvedActions.set(op.path, {
								kind: 'write-bytes',
								localBytes: localFile.rawBytes,
								pushBytes: localFile.outboundBytes,
								pushPlainSha: localFile.outboundSha,
							});
						} else {
							const out = await prepareResolvedTextOutbound(op.path, localFile.textContent);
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
						} else if (isBinary) {
							resolvedActions.set(op.path, {
								kind: 'write-bytes',
								localBytes: remoteBytes,
								pushBytes: null,
								pushPlainSha: null,
							});
						} else {
							const remoteTextRaw = bytesToUtf8(remoteBytes);
							const localRestored =
								mapping.transformProfile !== 'none'
									? transformMarkdownInbound(remoteTextRaw, {
										profile: mapping.transformProfile,
										noteRelativePath: op.path,
										assetRemoteDir: mapping.assetRemoteDir,
									})
									: remoteTextRaw;
							resolvedActions.set(op.path, {
								kind: 'write-bytes',
								localBytes: utf8ToBytes(localRestored),
								pushBytes: null,
								pushPlainSha: null,
							});
						}
					} else {
						const out = await prepareResolvedTextOutbound(op.path, userChoice.text);
						resolvedActions.set(op.path, {
							kind: 'write-bytes',
							localBytes: utf8ToBytes(userChoice.text),
							pushBytes: out.pushBytes,
							pushPlainSha: out.pushPlainSha,
						});
					}
					continue;
				}

				const localText = localFile?.textContent ?? '';
				let remoteText = !isBinary && remoteBytes ? bytesToUtf8(remoteBytes) : '';
				if (!isBinary && remoteText && mapping.transformProfile !== 'none') {
					remoteText = transformMarkdownInbound(remoteText, {
						profile: mapping.transformProfile,
						noteRelativePath: op.path,
						assetRemoteDir: mapping.assetRemoteDir,
					});
				}

				// Fetch base text even if remoteInfo is absent (e.g. remote delete vs local edit).
				let baseText = '';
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
						if (!isLikelyBinary(decBase)) {
							baseText = bytesToUtf8(decBase);
							if (mapping.transformProfile !== 'none') {
								baseText = transformMarkdownInbound(baseText, {
									profile: mapping.transformProfile,
									noteRelativePath: op.path,
									assetRemoteDir: mapping.assetRemoteDir,
								});
							}
						}
					} catch {
						baseText = '';
					}
				}

				if (op.kind === 'three-way-merge' && !isBinary && localFile && remoteBytes) {
					const merged = mergeThreeWay(baseText, localText, remoteText);
					if (merged.clean) {
						const out = await prepareResolvedTextOutbound(op.path, merged.mergedText);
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

			const effectiveBranchMode = options.overrideBranchMode ?? target.branchMode;
			const targetBranch =
				effectiveBranchMode === 'pull-request'
					? options.draftBranchName?.trim() || `${target.draftBranchPrefix}-${slugifyBranchSegment(mapping.label)}`
					: target.branch;

			// In PR mode, inspect existing draft branch head so subsequent PR pushes fast-forward cleanly.
			let commitBaseCommitSha = ctx.remoteTree.commitSha;
			let commitBaseTreeSha = ctx.remoteTree.treeSha;
			let existingTargetEntries = new Map<string, string>();
			for (const entry of ctx.remoteTree.entries) {
				existingTargetEntries.set(entry.path, entry.sha);
			}

			if (effectiveBranchMode === 'pull-request' && targetBranch !== target.branch) {
				const draftTree = await provider.getBranchHeadTree(target.owner, target.repo, targetBranch);
				if (draftTree.commitSha) {
					commitBaseCommitSha = draftTree.commitSha;
					commitBaseTreeSha = draftTree.treeSha;
					existingTargetEntries = new Map<string, string>();
					for (const entry of draftTree.entries) {
						existingTargetEntries.set(entry.path, entry.sha);
					}
				}
			}

			// Build atomic remote commit changes (skipping files already up to date on an existing draft branch).
			const commitChanges: AtomicCommitFileChange[] = [];
			const nextTrackedFiles: Record<string, TrackedFileState> = {
				...(targetStateBefore?.files ?? {}),
			};
			const pushedRemoteShas = new Map<string, { plainSha: string; remoteBlobSha: string }>();
			const prevDraftFiles = targetStateBefore?.draftBranches?.[targetBranch] ?? {};
			const isDraftBranchUnchanged = (
				relPath: string,
				plainSha: string,
				remoteExistingSha: string | undefined,
			): boolean => {
				if (effectiveBranchMode !== 'pull-request' || !remoteExistingSha) {
					return false;
				}
				if (!mapping.encryption.enabled) {
					return remoteExistingSha === plainSha;
				}
				const recorded = prevDraftFiles[relPath];
				return Boolean(recorded && recorded.localPlainSha === plainSha && recorded.remoteBlobSha === remoteExistingSha);
			};

			for (const op of actionable) {
				const fullRemotePath = joinPosixPath(target.remotePath, op.path);
				const remoteExistingSha = existingTargetEntries.get(fullRemotePath);

				if (op.kind === 'push-create' || op.kind === 'push-update') {
					const local = ctx.localPrepared[op.path];
					if (!local) continue;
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
					});
					pushedRemoteShas.set(op.path, { plainSha: local.outboundSha, remoteBlobSha });
				} else if (op.kind === 'push-rename' && op.previousPath) {
					const local = ctx.localPrepared[op.path];
					if (!local) continue;
					const prevRemotePath = joinPosixPath(target.remotePath, op.previousPath);
					const prevSha = existingTargetEntries.get(prevRemotePath);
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
						});
					} else {
						commitChanges.push({
							operation: remoteExistingSha ? 'update' : 'create',
							path: fullRemotePath,
							content: payload,
							existingSha: remoteExistingSha,
						});
					}
					if (effectiveBranchMode === 'direct') {
						delete nextTrackedFiles[op.previousPath];
					}
					pushedRemoteShas.set(op.path, { plainSha: local.outboundSha, remoteBlobSha });
				} else if (op.kind === 'push-delete') {
					if (remoteExistingSha) {
						commitChanges.push({
							operation: 'delete',
							path: fullRemotePath,
							existingSha: remoteExistingSha,
						});
					}
					if (effectiveBranchMode === 'direct') {
						delete nextTrackedFiles[op.path];
					}
				} else if (op.kind === 'three-way-merge' || op.kind === 'conflict') {
					const resolution = resolvedActions.get(op.path);
					if (!resolution) continue;
					if (resolution.kind === 'delete-both') {
						if (remoteExistingSha) {
							commitChanges.push({
								operation: 'delete',
								path: fullRemotePath,
								existingSha: remoteExistingSha,
							});
						}
						if (effectiveBranchMode === 'direct') {
							delete nextTrackedFiles[op.path];
						}
					} else if (resolution.pushBytes && resolution.pushPlainSha) {
						if (isDraftBranchUnchanged(op.path, resolution.pushPlainSha, remoteExistingSha)) {
							continue;
						}
						const payload = await this.encryptOutboundIfEnabled(resolution.pushBytes, op.path, mapping, passphrase);
						const remoteBlobSha = await gitBlobSha1Hex(payload);
						commitChanges.push({
							operation: remoteExistingSha ? 'update' : 'create',
							path: fullRemotePath,
							content: payload,
							existingSha: remoteExistingSha,
						});
						pushedRemoteShas.set(op.path, { plainSha: resolution.pushPlainSha, remoteBlobSha });
					}
				}
			}

			// Apply local vault mutations list prepared before remote commit check so PR-mode noops exit cleanly.
			const localMutationOps = actionable.filter(
				(op) =>
					op.kind === 'pull-create' ||
					op.kind === 'pull-update' ||
					op.kind === 'pull-delete' ||
					op.kind === 'pull-rename' ||
					resolvedActions.has(op.path),
			);

			if (commitChanges.length === 0 && localMutationOps.length === 0) {
				const latest = this.deps.getPersistedData();
				await this.deps.savePersistedData({
					...latest,
					activeJournal: null,
				});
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
					message: 'Draft branch is already up to date.',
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

				const commitRes = await provider.commitAtomicBatch({
					owner: target.owner,
					repo: target.repo,
					baseBranch: target.branch,
					targetBranch,
					createBranchIfMissing: effectiveBranchMode === 'pull-request',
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
				await saveJournal();

				if (effectiveBranchMode === 'pull-request' && targetBranch !== target.branch) {
					journal = transitionJournal(journal, 'opening_pr', { nowIso: this.now().toISOString() });
					await saveJournal();
					const prTitle = target.prTitleTemplate
						.replace(/\{\{mapping\}\}/g, mapping.label)
						.replace(/\{\{summary\}\}/g, buildSummaryText(plan));
					const prBody = `Automated sync from GitWeave.\n\n- Mapping: ${mapping.label}\n- Changes: ${buildSummaryText(plan)}\n- Commit: ${newCommitSha}`;
					pullRequest = await provider.ensurePullRequest({
						owner: target.owner,
						repo: target.repo,
						headBranch: targetBranch,
						baseBranch: target.branch,
						title: prTitle,
						body: prBody,
					});
				}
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
				const pathsToBackup = localMutationOps.flatMap((op) =>
					op.previousPath ? [op.path, op.previousPath] : [op.path],
				);
				snapshotDir = await createPreApplySnapshot(
					this.deps.vault,
					runId,
					mapping.localFolder,
					pathsToBackup,
					this.now().toISOString(),
				);
				journal = transitionJournal(journal, 'applying_local', {
					nowIso: this.now().toISOString(),
					snapshotDir,
				});
				await saveJournal();

				for (const op of localMutationOps) {
					const destVaultPath = joinPosixPath(mapping.localFolder, op.path);

					if (resolvedActions.has(op.path)) {
						if (await hasLocalChangedMidSync(op.path, destVaultPath)) {
							skippedMidSyncConflicts.push(op.path);
							await this.appendLog(
								'warn',
								`Skipped overwriting "${op.path}" because it was edited while sync was running.`,
								mapping.id,
								target.id,
							);
							continue;
						}
						const resolution = resolvedActions.get(op.path);
						if (!resolution) continue;
						if (resolution.kind === 'delete-both') {
							if (this.deps.vault.fileExists(destVaultPath)) {
								await this.deps.vault.trashFile(destVaultPath);
							}
						} else {
							await this.deps.vault.writeBinary(destVaultPath, resolution.localBytes);
							const writtenSha = await gitBlobSha1Hex(resolution.localBytes);
							await recordSnapshotWrittenFile(this.deps.vault, snapshotDir, op.path, writtenSha);
							if (resolution.pushBytes === null && ctx.remoteByRelativePath[op.path]) {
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
							}
						}
						continue;
					}

					if (op.kind === 'pull-delete') {
						if (await hasLocalChangedMidSync(op.path, destVaultPath)) {
							skippedMidSyncConflicts.push(op.path);
							await this.appendLog(
								'warn',
								`Skipped deleting "${op.path}" because it was edited while sync was running.`,
								mapping.id,
								target.id,
							);
							continue;
						}
						await this.deps.vault.trashFile(destVaultPath);
						delete nextTrackedFiles[op.path];
						appliedPulls += 1;
						continue;
					}

					if (op.kind === 'pull-rename' && op.previousPath) {
						const prevVaultPath = joinPosixPath(mapping.localFolder, op.previousPath);
						if (await hasLocalChangedMidSync(op.previousPath, prevVaultPath)) {
							skippedMidSyncConflicts.push(op.path);
							await this.appendLog(
								'warn',
								`Skipped renaming "${op.previousPath}" because it was edited while sync was running.`,
								mapping.id,
								target.id,
							);
							continue;
						}
						if (this.deps.vault.fileExists(prevVaultPath)) {
							await this.deps.vault.renameFile(prevVaultPath, destVaultPath);
						} else {
							const remoteInfo = ctx.remoteByRelativePath[op.path];
							if (remoteInfo) {
								const rawBytes = await provider.readBlob(
									target.owner,
									target.repo,
									remoteInfo.sha,
									remoteInfo.fullRemotePath,
								);
								let bytes = await this.decryptRemoteBlobStrict(rawBytes, op.path, mapping, passphrase);
								if (!isLikelyBinary(bytes) && mapping.transformProfile !== 'none') {
									const reversed = transformMarkdownInbound(bytesToUtf8(bytes), {
										profile: mapping.transformProfile,
										noteRelativePath: op.path,
										assetRemoteDir: mapping.assetRemoteDir,
									});
									bytes = utf8ToBytes(reversed);
								}
								await this.deps.vault.writeBinary(destVaultPath, bytes);
							}
						}
						delete nextTrackedFiles[op.previousPath];
						const remoteSha = ctx.remoteByRelativePath[op.path]?.sha ?? '';
						const localAfterBytes = await this.deps.vault.readBinary(destVaultPath);
						const writtenSha = await gitBlobSha1Hex(localAfterBytes);
						await recordSnapshotWrittenFile(this.deps.vault, snapshotDir, op.path, writtenSha);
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
					const rawBytes = await provider.readBlob(target.owner, target.repo, remoteInfo.sha, remoteInfo.fullRemotePath);
					let bytes = await this.decryptRemoteBlobStrict(rawBytes, op.path, mapping, passphrase);
					if (!isLikelyBinary(bytes) && mapping.transformProfile !== 'none') {
						const reversed = transformMarkdownInbound(bytesToUtf8(bytes), {
							profile: mapping.transformProfile,
							noteRelativePath: op.path,
							assetRemoteDir: mapping.assetRemoteDir,
						});
						bytes = utf8ToBytes(reversed);
					}
					await this.deps.vault.writeBinary(destVaultPath, bytes);
					const writtenSha = await gitBlobSha1Hex(bytes);
					await recordSnapshotWrittenFile(this.deps.vault, snapshotDir, op.path, writtenSha);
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
			}

			// Record deterministic Git blob SHAs from the exact committed payloads (avoids branch-head race).
			const nextDraftBranches: NonNullable<TargetSyncState['draftBranches']> = {
				...(targetStateBefore?.draftBranches ?? {}),
			};
			if (commitChanges.length > 0 && effectiveBranchMode === 'direct') {
				for (const [relPath, shas] of pushedRemoteShas.entries()) {
					nextTrackedFiles[relPath] = {
						path: relPath,
						localBlobSha: shas.plainSha,
						remoteBlobSha: shas.remoteBlobSha,
						baseBlobSha: shas.remoteBlobSha,
						lastSyncedAt: this.now().toISOString(),
						encrypted: mapping.encryption.enabled,
					};
				}
			} else if (commitChanges.length > 0 && effectiveBranchMode === 'pull-request') {
				const branchRecord = { ...(nextDraftBranches[targetBranch] ?? {}) };
				for (const [relPath, shas] of pushedRemoteShas.entries()) {
					branchRecord[relPath] = {
						localPlainSha: shas.plainSha,
						remoteBlobSha: shas.remoteBlobSha,
					};
				}
				nextDraftBranches[targetBranch] = branchRecord;
			}

			const prevOwnShas = targetStateBefore?.ownCommitShas ?? [];
			const nextOwnCommitShas =
				commitChanges.length > 0 && newCommitSha
					? Array.from(new Set([...prevOwnShas, newCommitSha])).slice(-50)
					: prevOwnShas;

			// Persist checkpoint. In PR mode keep target.branch lastCommitSha intact until PR merges.
			journal = transitionJournal(journal, 'checkpointed', { nowIso: this.now().toISOString() });
			const latestData = this.deps.getPersistedData();
			const trackedCommitSha =
				effectiveBranchMode === 'direct' ? newCommitSha : (ctx.remoteTree.commitSha ?? targetStateBefore?.lastCommitSha ?? null);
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
					},
				},
			});

			await pruneExpiredSnapshots(this.deps.vault, latestData.settings.backupRetentionDays, this.now().getTime());

			const summaryMsg =
				skippedMidSyncConflicts.length > 0
					? `Synced ${target.owner}/${target.repo} (${commitChanges.length} pushed, ${appliedPulls} pulled, ${resolvedActions.size} merged, ${skippedMidSyncConflicts.length} skipped due to concurrent local edits).`
					: `Synced ${target.owner}/${target.repo} (${commitChanges.length} pushed, ${appliedPulls} pulled, ${resolvedActions.size} merged).`;
			await this.appendLog('info', summaryMsg, mapping.id, target.id);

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
			if (journal && journal.phase !== 'checkpointed' && journal.phase !== 'rolled_back') {
				if (journal.phase !== 'failed') {
					journal = transitionJournal(journal, 'failed', {
						nowIso: this.now().toISOString(),
						error: errMsg,
					});
				}
				// Roll back partial local writes immediately so stale snapshots never overwrite future edits on restart.
				if (journal.snapshotDir) {
					try {
						await restoreSnapshot(this.deps.vault, journal.snapshotDir, mapping.localFolder);
					} catch {
						// Keep snapshot path recorded in error result if rollback itself fails.
					}
				}
				journal = transitionJournal(journal, 'rolled_back', {
					nowIso: this.now().toISOString(),
					error: errMsg,
				});
			}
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
						lastError: errMsg,
					},
				},
			});
			await this.appendLog('error', errMsg, mapping.id, target.id);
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
				message: errMsg,
			};
		}
	}

	async recoverPendingJournal(): Promise<{ recovery: JournalRecoveryAction; restoredFiles: number } | null> {
		const data = this.deps.getPersistedData();
		const active = data.activeJournal;
		if (!active) {
			return null;
		}
		const recovery = recoverFromJournal(active, this.now().toISOString());
		let restoredFiles = 0;

		if (recovery.action === 'restore-snapshot' && active.snapshotDir) {
			const mapping = data.settings.mappings.find((m) => m.id === active.mappingId);
			if (mapping) {
				restoredFiles = await restoreSnapshot(this.deps.vault, active.snapshotDir, mapping.localFolder);
			}
		}

		await this.deps.savePersistedData({
			...data,
			activeJournal: null,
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

	async readNoteRevisionText(
		mapping: FolderMapping,
		target: MappingTarget,
		commitSha: string,
		vaultFilePath: string,
	): Promise<string> {
		const relPath = stripPrefix(normalizePosixPath(vaultFilePath), mapping.localFolder);
		if (!relPath) {
			throw new Error(`File "${vaultFilePath}" is outside mapping folder "${mapping.localFolder}".`);
		}
		const remotePath = joinPosixPath(target.remotePath, relPath);
		const provider = await this.deps.getProvider(target.accountId);
		const passphrase = await this.resolveE2eePassphrase(mapping);

		const rawBytes = await provider.readFileAtCommit(target.owner, target.repo, commitSha, remotePath);
		const bytes = await this.decryptRemoteBlobStrict(rawBytes, relPath, mapping, passphrase);
		let text = bytesToUtf8(bytes);
		if (mapping.transformProfile !== 'none') {
			text = transformMarkdownInbound(text, {
				profile: mapping.transformProfile,
				noteRelativePath: relPath,
				assetRemoteDir: mapping.assetRemoteDir,
			});
		}
		return text;
	}

	async restoreNoteRevision(
		mapping: FolderMapping,
		target: MappingTarget,
		commitSha: string,
		vaultFilePath: string,
		saveAsCopy = false,
	): Promise<{ targetPath: string; snapshotDir: string | null }> {
		const content = await this.readNoteRevisionText(mapping, target, commitSha, vaultFilePath);
		const cleanPath = normalizePosixPath(vaultFilePath);

		if (saveAsCopy) {
			const lastSlash = cleanPath.lastIndexOf('/');
			const lastDot = cleanPath.lastIndexOf('.');
			const hasExt = lastDot > lastSlash;
			const base = hasExt ? cleanPath.slice(0, lastDot) : cleanPath;
			const ext = hasExt ? cleanPath.slice(lastDot) : '';
			const copyPath = `${base} (${commitSha.slice(0, 7)})${ext}`;
			await this.deps.vault.writeBinary(copyPath, utf8ToBytes(content));
			return { targetPath: copyPath, snapshotDir: null };
		}

		const relPath = stripPrefix(cleanPath, mapping.localFolder) ?? cleanPath;
		const snapshotDir = await createPreApplySnapshot(
			this.deps.vault,
			`restore-${commitSha.slice(0, 7)}`,
			mapping.localFolder,
			[relPath],
			this.now().toISOString(),
		);
		await this.deps.vault.writeBinary(cleanPath, utf8ToBytes(content));
		return { targetPath: cleanPath, snapshotDir };
	}
}
