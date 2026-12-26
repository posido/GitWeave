import type {
	DraftBranchFileState,
	DryRunPlan,
	FolderMapping,
	GitWeavePersistedData,
	LocalePreference,
	MappingTarget,
	OversizedFileEntry,
	PlannedOperation,
	PullRequestResult,
	SecretFinding,
	SyncExecutionResult,
	TargetSyncState,
	TrackedFileState,
} from '../types';
import {
	decryptWithPassphrase,
	encryptWithPassphrase,
	ENVELOPE_OVERHEAD_BYTES,
	isEncryptedEnvelope,
} from '../crypto/e2ee';
import { translate, type TranslationKey } from '../i18n';
import { computeLineDiff, type LineDiffResult } from '../merge/diff';
import { mergeThreeWay, type ConflictHunk } from '../merge/three-way';
import { evaluatePrivacyGate } from '../privacy/frontmatter-gate';
import { scanForSecrets, withOriginalLines } from '../privacy/secret-scanner';
import type {
	AtomicCommitFileChange,
	FileCommitEntry,
	GitForgeProvider,
	RemoteBranchTree,
} from '../providers/provider';
import { ForgeHttpError } from '../providers/http';
import {
	expandAssetEmbeds,
	transformMarkdownInbound,
	transformMarkdownOutbound,
	type MarkdownTransformOptions,
} from '../transforms/markdown-pipeline';
import {
	bytesToHex,
	bytesToUtf8,
	decodeFallbackSecretScanText,
	gitBlobSha1Hex,
	isLfsPointer,
	tryDecodeStrictUtf8Text,
	utf8ToBytes,
} from '../util/encoding';
import {
	findFolderClashes,
	findPathCollisions,
	getParentDirectory,
	isPathExcludedByLayers,
	isSafeRelativePath,
	joinPosixPath,
	normalizePosixPath,
	parseIgnoreFile,
	stripPrefix,
} from '../util/paths';
import {
	findDeletedNotes,
	type DeletedNote,
	type DeletedNotesQuery,
	type DeletedNotesResult,
} from './deleted-notes';
import { createJournalEntry, recoverFromJournal, transitionJournal, type JournalRecoveryAction } from './journal';
import { loadNoteHistoryPage, type NoteHistoryCursor, type NoteHistoryPage } from './note-history';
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
	hasSnapshotFiles,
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
	/** Approval keys of findings that the user allowed for good in this repository. */
	getApprovedSecretKeys?: (mapping: FolderMapping, target: MappingTarget) => ReadonlySet<string>;
	getPersistedData: () => GitWeavePersistedData;
	savePersistedData: (next: GitWeavePersistedData) => Promise<void>;
	getConfigDir?: () => string;
	isDisposed?: () => boolean;
	now?: () => Date;
	/** Resolves an Obsidian link text to a vault path the way Obsidian does, or `null` if nothing matches. */
	resolveLinkpath?: (linkpath: string, sourcePath: string) => string | null;
}

/** Own commits are recognized without a signature check, so keep more of them than a comparison can return. */
const MAX_OWN_COMMIT_SHAS = 500;

export interface LocalPreparedFile {
	relativePath: string;
	vaultPath: string;
	rawBytes: Uint8Array;
	rawSha: string;
	outboundBytes: Uint8Array;
	outboundSha: string;
	textContent?: string;
	/** Value for `TrackedFileState.localRawKey`. */
	rawKey: string;
	/** False if replacing the note with its remote version would lose private blocks or Obsidian syntax. */
	isReplaceable: boolean;
}

/** Marks draft entries whose upload was encrypted with a passphrase that is no longer used. */
export const DRAFT_PASSPHRASE_CHANGED = 'passphrase-changed';

/** Marks skipped remote files that are Git LFS pointers instead of the real content. */
const LFS_HELD_PREFIX = 'lfs:';

export const RECOVERY_ACTION_KEYS: Readonly<Record<JournalRecoveryAction['action'], TranslationKey>> = {
	none: 'recoveryNone',
	'discard-uncommitted': 'recoveryDiscarded',
	'keep-remote-commit': 'recoveryKeptCommit',
	'restore-snapshot': 'recoveryRestored',
};

/** At most `limit` items: the first ones, then some spread evenly over the rest. */
function pickSpread<T>(items: readonly T[], limit: number): T[] {
	if (items.length <= limit) {
		return [...items];
	}
	const head = Math.floor(limit / 2);
	const step = (items.length - head) / (limit - head);
	return items.filter((_, index) => index < head || Math.floor((index - head) % step) === 0).slice(0, limit);
}

/** A remote file that may show whether the passphrase is right. */
interface PassphraseProbe {
	path: string;
	sha: string;
	size: number;
	fullRemotePath: string;
}

export interface DryRunContext {
	plan: DryRunPlan;
	/** Fingerprint of the mapping settings that shape uploaded notes. */
	renderKey: string;
	/** Files of the mapping that rewritten links may point to. */
	publishedPaths?: ReadonlySet<string>;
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
	/** Commit to keep as the signature baseline when this sync did not check newer remote commits. */
	unverifiedSinceCommitSha?: string | null;
	/** The stored sync state as far as it still applies to the mapped folder. */
	trackedState?: TargetSyncState;
	/** Whether ignore rules keep this path out of the sync. */
	isIgnored?: (relPath: string) => boolean;
}

/** Symbolic links and submodules: entries that only point to content stored elsewhere. */
function isGitLinkMode(mode: string | undefined): boolean {
	return mode === '120000' || mode === '160000';
}

/** A blob equal to its plaintext was uploaded before encryption was turned on. */
function isTrackedCiphertext(tracked: TrackedFileState | undefined): boolean {
	return tracked !== undefined && tracked.encrypted && tracked.remoteBlobSha !== tracked.localBlobSha;
}

/** Whether the local file is the one from the last sync, judged by its bytes or by what it would upload. */
function isUntouchedSinceSync(prepared: LocalPreparedFile, tracked: TrackedFileState | undefined): boolean {
	return (
		tracked !== undefined &&
		(tracked.localRawKey === prepared.rawKey || tracked.localBlobSha === prepared.outboundSha)
	);
}

function matchesDraftEntry(entry: DraftBranchFileState, prepared: LocalPreparedFile): boolean {
	return entry.localPlainSha === prepared.outboundSha || entry.localRawKey === prepared.rawKey;
}

/**
 * The local SHA the planner compares with the remote. An untouched note counts as the remote version it was
 * synced with. Its rendered upload is no measure: links are resolved in the current vault, so the same note
 * can render differently on another device or another day.
 */
function plannedLocalSha(
	mapping: FolderMapping,
	prepared: LocalPreparedFile,
	tracked: TrackedFileState | undefined,
	remoteSha: string | undefined,
): string {
	const encrypts = mapping.encryption.enabled;
	const syncedSha = tracked ? tracked.remoteBlobSha || tracked.baseBlobSha : '';
	if (tracked && syncedSha && isUntouchedSinceSync(prepared, tracked)) {
		const isStoredAsConfigured = encrypts
			? isTrackedCiphertext(tracked) && !tracked.reencrypt
			: !isTrackedCiphertext(tracked);
		// A file that still has to be encrypted, decrypted or encrypted again is uploaded only while the host
		// holds the old version. If it changed there, another device was faster and its version is pulled.
		if (isStoredAsConfigured || mapping.direction === 'pull-only' || remoteSha !== syncedSha) {
			return syncedSha;
		}
	}
	// The marker never equals a remote SHA: ciphertext cannot be compared with the local plaintext.
	return encrypts && mapping.direction !== 'pull-only' ? `plaintext:${prepared.outboundSha}` : prepared.outboundSha;
}

/** Gives text the line endings of `reference`: editors and merges work on LF, but CRLF notes should stay CRLF. */
function matchLineEndings(text: string, reference: string): string {
	const usesOnlyCrlf = /\r\n/.test(reference) && !/(^|[^\r])\n/.test(reference);
	const normalized = text.replace(/\r\n/g, '\n');
	return usesOnlyCrlf ? normalized.replace(/\n/g, '\r\n') : normalized;
}

function syncUnchangedTrackedFiles(
	trackedFiles: Record<string, TrackedFileState>,
	operations: readonly PlannedOperation[],
	localPrepared: Record<string, LocalPreparedFile>,
	remoteFiles: DryRunContext['remoteByRelativePath'],
	encryptionEnabled: boolean,
	nowIso: string,
): boolean {
	let changed = false;
	for (const op of operations) {
		if (op.kind === 'excluded-by-gate' && localPrepared[op.path] && !remoteFiles[op.path] && trackedFiles[op.path]) {
			// The copy on the host is gone and the note stays. Once it is no longer excluded, it is a new note, not
			// one that somebody deleted on the host.
			delete trackedFiles[op.path];
			changed = true;
		}
		if (op.kind !== 'unchanged') {
			continue;
		}
		const local = localPrepared[op.path];
		if (local && op.remoteSha) {
			const existing = trackedFiles[op.path];
			const isSameRemote = existing?.remoteBlobSha === op.remoteSha && existing.baseBlobSha === op.remoteSha;
			if (isSameRemote && existing?.localRawKey === local.rawKey) {
				continue;
			}
			trackedFiles[op.path] = {
				path: op.path,
				localBlobSha: local.outboundSha,
				remoteBlobSha: op.remoteSha,
				baseBlobSha: op.remoteSha,
				lastSyncedAt: nowIso,
				encrypted:
					op.remoteSha !== local.outboundSha && (isSameRemote ? Boolean(existing?.encrypted) : encryptionEnabled),
				localRawKey: local.rawKey,
				...(isSameRemote && existing?.reencrypt ? { reencrypt: true } : {}),
			};
			changed = true;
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
	/** Why the planner could not decide on its own. */
	reason?: string;
}

export type ConflictResolutionChoice =
	| { kind: 'use-local'; expectedLocalRawSha?: string | null; expectedRemoteBlobSha?: string | null }
	| { kind: 'use-remote'; expectedLocalRawSha?: string | null; expectedRemoteBlobSha?: string | null }
	/** `fromBoth` marks text that GitWeave put together from both versions, not text the user wrote. */
	| { kind: 'custom-text'; text: string; fromBoth?: boolean; expectedLocalRawSha?: string | null; expectedRemoteBlobSha?: string | null };

export interface SyncRunOptions {
	stagedPaths?: ReadonlySet<string> | null;
	commitMessage?: string;
	allowSecretsOverride?: boolean;
	approvedSecretFingerprints?: ReadonlySet<string>;
	overrideBranchMode?: 'direct' | 'pull-request';
	draftBranchName?: string;
	resolvedConflicts?: Record<string, ConflictResolutionChoice>;
	/** Set when the user reviewed the plan, so deleting every synced file is intentional. */
	confirmedPlan?: boolean;
}

export interface SyncExecutionWithConflicts extends SyncExecutionResult {
	conflictItems?: ConflictResolutionItem[];
	/** Paths the user decided on whose conflict or file had changed by then, so the decision had no effect. */
	unusedResolutions?: string[];
}

/** Identifies a logged problem. Hosts can name a later time on every attempt, which is still the same problem. */
function describeProblem(level: string, message: string): string {
	return `${level}: ${message.replace(/\b\d{1,2}:\d{2}\b/g, '')}`;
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

function buildSummaryText(summary: DryRunPlan['summary']): string {
	const parts: string[] = [];
	if (summary.pushCreates > 0) parts.push(`+${summary.pushCreates}`);
	if (summary.pushUpdates > 0) parts.push(`~${summary.pushUpdates}`);
	if (summary.pushRenames > 0) parts.push(`->${summary.pushRenames}`);
	if (summary.pushDeletes > 0) parts.push(`-${summary.pushDeletes}`);
	if (summary.merges > 0) parts.push(`merge ${summary.merges}`);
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
	transform: MarkdownTransformOptions,
): Promise<{
	outboundBytes: Uint8Array;
	outboundSha: string;
	textContent?: string;
	secretScanText?: string;
	hasLossyOutboundTransform: boolean;
	isReplaceable: boolean;
}> {
	const textContent = tryDecodeStrictUtf8Text(rawBytes) ?? undefined;
	const secretScanText = textContent === undefined ? decodeFallbackSecretScanText(relPath, rawBytes) : undefined;
	let outboundBytes = rawBytes;
	let hasLossyOutboundTransform = false;
	let isReplaceable = true;
	if (textContent !== undefined) {
		const gate = evaluatePrivacyGate(relPath, textContent, mapping.privacyGate);
		isReplaceable = gate.allowed && gate.strippedBlockCount === 0;
		const transformed = transformMarkdownOutbound(gate.transformedContent, transform);
		if (mapping.transformProfile !== 'none' && gate.allowed) {
			const roundtripped = transformMarkdownInbound(transformed.content, transform);
			// The round trip writes embeds with their full path. That is the same image, so nothing is lost.
			hasLossyOutboundTransform =
				roundtripped.replace(/\r\n/g, '\n') !==
				expandAssetEmbeds(gate.transformedContent, transform).replace(/\r\n/g, '\n');
		}
		outboundBytes = transformed.content === textContent ? rawBytes : utf8ToBytes(transformed.content);
	}
	const outboundSha = await gitBlobSha1Hex(outboundBytes);
	return {
		outboundBytes,
		outboundSha,
		textContent,
		secretScanText,
		hasLossyOutboundTransform,
		isReplaceable: isReplaceable && !hasLossyOutboundTransform,
	};
}

/** A version of a note that the host has no readable content for. */
class UnreadableRevisionError extends Error {
	/** The file does not exist at that commit. */
	readonly isMissing: boolean;

	constructor(message: string, isMissing = false) {
		super(message);
		this.name = 'UnreadableRevisionError';
		this.isMissing = isMissing;
	}
}

export class GitWeaveSyncEngine {
	private readonly deps: SyncEngineDependencies;
	/** Passphrase that opened a remote file, per target, so it is checked only once per session. */
	private readonly provenPassphrases = new Map<string, string>();
	/** IVs of encrypted uploads per target until they are committed, so a retry can continue where it stopped. */
	private readonly uploadIvs = new Map<string, Map<string, Uint8Array>>();
	/** Warnings and errors that the previous and the current sync of a target logged. */
	private readonly loggedProblems = new Map<string, { previous: Set<string>; current: Set<string> }>();

	constructor(deps: SyncEngineDependencies) {
		this.deps = deps;
	}

	private now(): Date {
		return this.deps.now ? this.deps.now() : new Date();
	}

	private locale(): LocalePreference {
		return this.deps.getPersistedData().settings.locale;
	}

	private t(key: TranslationKey, vars?: Record<string, string | number>): string {
		return translate(this.locale(), key, vars);
	}

	/** State of a target, without its file records if they were made under another folder name. */
	private usableTargetState(
		state: TargetSyncState | undefined,
		mapping: FolderMapping,
	): TargetSyncState | undefined {
		if (
			state?.localFolder === undefined ||
			normalizePosixPath(state.localFolder) === normalizePosixPath(mapping.localFolder)
		) {
			return state;
		}
		const next: TargetSyncState = { ...state, files: {} };
		delete next.draftBranches;
		return next;
	}

	private transformOptions(
		mapping: FolderMapping,
		relPath: string,
		publishedPaths?: ReadonlySet<string>,
	): MarkdownTransformOptions {
		const { resolveLinkpath } = this.deps;
		const sourcePath = joinPosixPath(mapping.localFolder, relPath);
		return {
			profile: mapping.transformProfile,
			noteRelativePath: relPath,
			assetRemoteDir: mapping.assetRemoteDir,
			localFolder: mapping.localFolder,
			...(resolveLinkpath
				? {
						resolveLink: (linkpath: string): string | null => {
							const vaultPath = resolveLinkpath(linkpath, sourcePath);
							const path = vaultPath === null ? null : stripPrefix(vaultPath, mapping.localFolder);
							// Backups and excluded notes must not lend their paths to published links.
							return path && (!publishedPaths || publishedPaths.has(path)) ? path : null;
						},
					}
				: {}),
		};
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
		// A scheduled sync that waits for the user meets the same problem every time. Keep only its latest entry.
		const problems = level === 'info' || !targetId ? undefined : this.loggedProblems.get(targetId);
		const problem = describeProblem(level, message);
		const repeated = problems?.previous.has(problem)
			? data.recentLogs
					.filter((log) => log.targetId === targetId && describeProblem(log.level, log.message) === problem)
					.at(-1)
			: undefined;
		problems?.current.add(problem);
		const kept = data.recentLogs.filter((log) => log !== repeated);
		const nextLogs = [
			...kept.slice(-199),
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
			throw new Error(this.t('syncPassphraseMissing', { mapping: mapping.label }));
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
			// Never write ciphertext into a note after encryption was turned off.
			if (isEncryptedEnvelope(bytes)) {
				throw new Error(this.t('syncRemoteEncrypted', { path: relPath, mapping: mapping.label }));
			}
			return bytes;
		}
		if (!passphrase) {
			throw new Error(this.t('syncPassphraseMissing', { mapping: mapping.label }));
		}
		// Reject unencrypted remote blobs to prevent plaintext downgrade attacks.
		if (!isEncryptedEnvelope(bytes)) {
			throw new Error(this.t('syncRemoteNotEncrypted', { path: relPath, mapping: mapping.label }));
		}
		try {
			return await decryptWithPassphrase(
				bytes,
				relPath,
				passphrase,
				mapping.encryption.saltBase64 || undefined,
				mapping.encryption.kdfIterations,
			);
		} catch {
			throw new Error(this.t('syncDecryptFailed', { path: relPath }));
		}
	}

	/**
	 * Like `decryptRemoteBlobStrict`, but reads plaintext of files that were never encrypted: another device
	 * may have edited them before encryption was turned on there.
	 */
	private async openRemoteBlob(
		bytes: Uint8Array,
		relPath: string,
		mapping: FolderMapping,
		passphrase: string | null,
		tracked: TrackedFileState | undefined,
	): Promise<Uint8Array> {
		if (mapping.encryption.enabled && tracked && !isTrackedCiphertext(tracked) && !isEncryptedEnvelope(bytes)) {
			return bytes;
		}
		return this.decryptRemoteBlobStrict(bytes, relPath, mapping, passphrase);
	}

	/** Remote files whose encryption does not match the mapping are left alone until they change. */
	private heldRemoteKey(mapping: FolderMapping, blobSha: string): string {
		return `${mapping.encryption.enabled ? 'plaintext' : 'encrypted'}:${blobSha}`;
	}

	/** Key under which a downloaded file is remembered as skipped, or `null` if it can be synced. */
	private heldKeyForBlob(
		mapping: FolderMapping,
		bytes: Uint8Array,
		blobSha: string,
		tracked: TrackedFileState | undefined,
	): string | null {
		if (isLfsPointer(bytes)) {
			return `${LFS_HELD_PREFIX}${blobSha}`;
		}
		return !tracked && isEncryptedEnvelope(bytes) !== mapping.encryption.enabled
			? this.heldRemoteKey(mapping, blobSha)
			: null;
	}

	/**
	 * Decrypts a remote file before anything is uploaded. Otherwise a mistyped or outdated passphrase would
	 * publish files that no other device can read.
	 */
	private async assertPassphraseMatchesRemote(
		provider: GitForgeProvider,
		mapping: FolderMapping,
		target: MappingTarget,
		passphrase: string | null,
		remoteFiles: readonly PassphraseProbe[],
		syncedFiles: Record<string, TrackedFileState>,
	): Promise<void> {
		if (!passphrase) {
			return;
		}
		const notesFirst = (file: PassphraseProbe): number => (file.path.toLowerCase().endsWith('.md') ? 0 : 1);
		const bySize = [...remoteFiles].sort((a, b) => notesFirst(a) - notesFirst(b) || a.size - b.size);
		/** Whether the passphrase opens one of the files. Throws if it opens none, `false` if none is encrypted. */
		const opensOneOf = async (files: readonly PassphraseProbe[], maxFailures: number): Promise<boolean> => {
			// Do not read a whole repository of unencrypted files just to find an encrypted one.
			const candidates = pickSpread(files, mapping.direction === 'push-only' ? 50 : 500);
			let failures = 0;
			let firstFailure: Error | undefined;
			for (const file of candidates) {
				if (this.deps.isDisposed?.()) {
					throw new Error('GitWeave sync aborted because the plugin instance was unloaded.');
				}
				const raw = await provider.readBlob(target.owner, target.repo, file.sha, file.fullRemotePath);
				if (!isEncryptedEnvelope(raw)) {
					continue;
				}
				try {
					await this.decryptRemoteBlobStrict(raw, file.path, mapping, passphrase);
					return true;
				} catch (error) {
					firstFailure ??= error instanceof Error ? error : new Error(String(error));
					failures += 1;
					if (failures >= maxFailures) {
						break;
					}
				}
			}
			if (firstFailure !== undefined) {
				throw firstFailure;
			}
			return false;
		};

		// Files that changed since the last sync come first: another device may have changed the passphrase.
		const changed = bySize.filter((file) => {
			const synced = syncedFiles[file.path];
			return synced !== undefined && synced.remoteBlobSha !== file.sha;
		});
		// A file this device synced with the current passphrase settles the question on its own.
		const known = bySize.filter((file) => {
			const synced = syncedFiles[file.path];
			return isTrackedCiphertext(synced) && !synced?.reencrypt && synced?.remoteBlobSha === file.sha;
		});
		// A single foreign file may be damaged or renamed on the host, so try a few of them.
		const foreign = bySize.filter((file) => !syncedFiles[file.path]);
		if (
			(await opensOneOf(changed, 5)) ||
			this.provenPassphrases.get(target.id) === passphrase ||
			(await opensOneOf(known, 1)) ||
			(await opensOneOf(foreign, 5))
		) {
			this.provenPassphrases.set(target.id, passphrase);
		}
	}

	private async encryptOutboundIfEnabled(
		bytes: Uint8Array,
		relPath: string,
		mapping: FolderMapping,
		passphrase: string | null,
		targetId: string,
	): Promise<Uint8Array> {
		if (!mapping.encryption.enabled) {
			return bytes;
		}
		if (!passphrase) {
			throw new Error(this.t('syncPassphraseMissing', { mapping: mapping.label }));
		}
		const ivStore = this.uploadIvs.get(targetId) ?? new Map<string, Uint8Array>();
		this.uploadIvs.set(targetId, ivStore);
		return encryptWithPassphrase(
			bytes,
			relPath,
			passphrase,
			mapping.encryption.saltBase64 || undefined,
			mapping.encryption.kdfIterations,
			ivStore,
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
		const storedState = data.targetStates[target.id];
		const targetState: TargetSyncState = this.usableTargetState(storedState, mapping) ?? {
			targetId: target.id,
			lastCommitSha: null,
			lastSyncedAt: null,
			lastError: null,
			files: {},
		};
		const renderKey = (
			await gitBlobSha1Hex(
				utf8ToBytes(
					JSON.stringify([
						mapping.transformProfile,
						mapping.assetRemoteDir,
						normalizePosixPath(mapping.localFolder),
						mapping.privacyGate,
					]),
				),
			)
		).slice(0, 12);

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
			renderKey,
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
					this.t('abortNotPrivate', { repo: repoInfo.fullName, mapping: mapping.label }),
				);
			}
		}

		const localFolderExists = this.deps.vault.folderExists(mapping.localFolder);
		const syncedFolder = normalizePosixPath(storedState?.localFolder ?? mapping.localFolder);
		const wasFolderRenamed = syncedFolder !== normalizePosixPath(mapping.localFolder);
		const trackedInOldFolder = wasFolderRenamed ? Object.keys(storedState?.files ?? {}) : [];
		if (
			wasFolderRenamed &&
			(!localFolderExists ||
				trackedInOldFolder.some(
					(path) =>
						this.deps.vault.fileExists(joinPosixPath(syncedFolder, path)) &&
						!this.deps.vault.fileExists(joinPosixPath(mapping.localFolder, path)),
				))
		) {
			// Another device renamed the folder and shared its settings, but the files have not moved here yet.
			return makeAbortedContext(
				'MISSING_LOCAL_FOLDER',
				this.t('abortFolderRenamedElsewhere', { oldFolder: syncedFolder, newFolder: mapping.localFolder }),
			);
		}
		const ignoreFilePath = joinPosixPath(mapping.localFolder, IGNORE_FILE_NAME);
		let localExcludes: string[] = [];
		if (localFolderExists && this.deps.vault.fileExists(ignoreFilePath)) {
			const rawIgnore = await this.deps.vault.readBinary(ignoreFilePath);
			const decodedIgnore = tryDecodeStrictUtf8Text(rawIgnore);
			if (decodedIgnore === null) {
				return makeAbortedContext(
					'INVALID_IGNORE_FILE',
					this.t('abortIgnoreFile', { path: ignoreFilePath }),
				);
			}
			localExcludes = parseIgnoreFile(decodedIgnore);
		}
		const maxBytes = settings.maxFileSizeMb * 1024 * 1024;
		const maxRemoteBytes = maxBytes + (mapping.encryption.enabled ? ENVELOPE_OVERHEAD_BYTES : 0);

		const localPrepared: Record<string, LocalPreparedFile> = {};
		const localSnapshots: Record<string, LocalFileSnapshot> = {};
		const oversizedFiles: OversizedFileEntry[] = [];
		// Paths skipped locally (oversized, non-portable filename, or symlinked on the remote) must be withheld from remote/base to prevent push-delete or overwrite.
		const withheldPaths = new Set<string>();
		const unmatchedWithheldPaths = new Set<string>();
		const localPathsSeen: string[] = [];
		const withheldReports = new Map<string, PlannedOperation>();
		const reportWithheld = (
			path: string,
			reasonKey: TranslationKey,
			shas: { localSha?: string; remoteSha?: string } = {},
		): void => {
			withheldReports.set(path, {
				kind: 'excluded-by-gate',
				path,
				...shas,
				byteDelta: 0,
				reason: this.t(reasonKey),
			});
		};
		const withholdLocal = (path: string): void => {
			withheldPaths.add(path);
			if (localPrepared[path] && !targetState.files[path]) {
				unmatchedWithheldPaths.add(path);
			}
			delete localPrepared[path];
			delete localSnapshots[path];
		};

		const localFiles: Array<{ relPath: string; vaultPath: string; rawBytes: Uint8Array }> = [];
		if (localFolderExists) {
			const entries = this.deps.vault.listFilesUnder(mapping.localFolder);
			for (const entry of entries) {
				const relPath = stripPrefix(entry.path, mapping.localFolder);
				if (!relPath) {
					continue;
				}
				localPathsSeen.push(relPath);
				if (
					isPathExcludedByLayers(entry.path, settings.globalExcludes, [], cfgDir) ||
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
						reportWithheld(relPath, 'planNonPortableLocal');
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
					const extension = dotIdx > 0 ? baseName.slice(dotIdx + 1) : '';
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

				localFiles.push({
					relPath,
					vaultPath: entry.path,
					rawBytes: await this.deps.vault.readBinary(entry.path),
				});
			}
		}

		// Rewriting links needs to know all published files first.
		const publishedLocalPaths =
			mapping.transformProfile === 'none'
				? []
				: localFiles
						.filter(({ relPath, rawBytes }) => {
							if (!relPath.toLowerCase().endsWith('.md')) {
								return true;
							}
							const text = tryDecodeStrictUtf8Text(rawBytes);
							return text === null
								? !mapping.privacyGate.enabled
								: evaluatePrivacyGate(relPath, text, mapping.privacyGate).allowed;
						})
						.map(({ relPath }) => relPath);
		const publishedLocalSet = new Set(publishedLocalPaths);
		for (const { relPath, vaultPath, rawBytes } of localFiles) {
			const rawSha = await gitBlobSha1Hex(rawBytes);
			const {
				outboundBytes,
				outboundSha,
				textContent,
				secretScanText,
				hasLossyOutboundTransform,
				isReplaceable,
			} = await computeOutboundPayloadForLocal(
				relPath,
				rawBytes,
				mapping,
				this.transformOptions(mapping, relPath, publishedLocalSet),
			);
			localPrepared[relPath] = {
				relativePath: relPath,
				vaultPath,
				rawBytes,
				rawSha,
				outboundBytes,
				outboundSha,
				textContent,
				rawKey: `${rawSha}:${renderKey}`,
				isReplaceable,
			};
			localSnapshots[relPath] = {
				path: relPath,
				sha: outboundSha,
				byteLength: outboundBytes.byteLength,
				textContent,
				...(secretScanText !== undefined ? { secretScanText } : {}),
				hasLossyOutboundTransform,
			};
		}
		// Files that moved along with the renamed folder keep their records. A missing one may still be on its
		// way, so it must not count as deleted.
		for (const path of trackedInOldFolder) {
			const record = storedState?.files[path];
			if (record && localPrepared[path]?.outboundSha === record.localBlobSha) {
				targetState.files[path] = record;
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
				this.t('abortBranchMissing', { branch: target.branch, target: targetLabel }),
				remoteTree,
				oversizedFiles,
			);
		}

		const effectiveBranchMode = options.overrideBranchMode ?? target.branchMode;
		const targetBranch =
			effectiveBranchMode === 'pull-request'
				? options.draftBranchName?.trim() || `${target.draftBranchPrefix}-${slugifyBranchSegment(mapping.label)}`
				: target.branch;
		const isPrMode = effectiveBranchMode === 'pull-request' && targetBranch !== target.branch;
		if (isPrMode && mapping.direction !== 'pull-only' && remoteTree.commitSha === null) {
			return makeAbortedContext(
				'BASE_BRANCH_MISSING',
				this.t('abortBaseBranchMissing', { branch: target.branch, target: targetLabel }),
				remoteTree,
				oversizedFiles,
			);
		}

		// Commits that a push-only sync skipped still have to be checked once the mapping pulls again.
		const hasCommitGuard = mapping.requireSignedCommits || mapping.trustedCommitAuthors.length > 0;
		const verifiedCommitSha =
			targetState.lastVerifiedCommitSha !== undefined
				? targetState.lastVerifiedCommitSha
				: targetState.lastCommitSha;
		const unverifiedSinceCommitSha =
			hasCommitGuard &&
			mapping.direction === 'push-only' &&
			remoteTree.commitSha !== null &&
			remoteTree.commitSha !== verifiedCommitSha &&
			// Our own commit on top does not make the unchecked commits below it verified.
			(targetState.lastVerifiedCommitSha !== undefined ||
				!targetState.ownCommitShas?.includes(remoteTree.commitSha))
				? verifiedCommitSha
				: undefined;

		// Feature 4: Optional commit signature verification and trusted-author guard before pulling.
		if (
			mapping.direction !== 'push-only' &&
			remoteTree.commitSha &&
			remoteTree.commitSha !== verifiedCommitSha &&
			hasCommitGuard
		) {
			const guardAbortCode = mapping.requireSignedCommits ? 'UNVERIFIED_COMMIT' : 'UNTRUSTED_COMMIT_AUTHOR';
			let commitsToVerify: FileCommitEntry[];

			if (verifiedCommitSha !== null) {
				const comparison = await provider.compareCommits(
					target.owner,
					target.repo,
					verifiedCommitSha,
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
						this.t('abortRangeUnverified', {
							range: `${verifiedCommitSha.slice(0, 7)}..${remoteTree.commitSha.slice(0, 7)}`,
							status: `${comparison.status}${comparison.truncated ? ', truncated' : ''}`,
						}),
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
						this.t('abortHistoryUnavailable', { sha: remoteTree.commitSha.slice(0, 7) }),
						remoteTree,
						oversizedFiles,
					);
				}
				if (recent.length > 50) {
					return makeAbortedContext(
						guardAbortCode,
						this.t('abortHistoryTooLong'),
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
						this.t('abortCommitUnverified', { sha: commit.shortSha, author: commit.authorName }),
						remoteTree,
						oversizedFiles,
					);
				}
				if (allowedAuthors.size > 0) {
					if (commit.verified !== true) {
						return makeAbortedContext(
							'UNTRUSTED_COMMIT_AUTHOR',
							this.t('abortTrustNeedsSignature', { sha: commit.shortSha }),
							remoteTree,
							oversizedFiles,
						);
					}
					const verifiedAuthor = commit.authorUsername?.trim().toLowerCase() ?? '';
					if (!verifiedAuthor || !allowedAuthors.has(verifiedAuthor)) {
						return makeAbortedContext(
							'UNTRUSTED_COMMIT_AUTHOR',
							this.t('abortUntrustedAuthor', {
								sha: commit.shortSha,
								author: commit.authorUsername || commit.authorName,
							}),
							remoteTree,
							oversizedFiles,
						);
					}
					const committerLogin = commit.committerUsername?.trim().toLowerCase() ?? '';
					const committerAllowed =
						commit.committerUsername !== undefined &&
						committerLogin.length > 0 &&
						(allowedAuthors.has(committerLogin) ||
							// Only GitHub reserves this login for its web interface; elsewhere anyone can register it.
							(provider.kind === 'github' && committerLogin === 'web-flow'));
					if (!committerAllowed) {
						return makeAbortedContext(
							'UNTRUSTED_COMMIT_AUTHOR',
							this.t('abortUntrustedCommitter', {
								sha: commit.shortSha,
								committer: commit.committerUsername || 'unknown',
							}),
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
				const unsafeRelPath = stripPrefix(item.path, target.remotePath);
				if (
					unsafeRelPath &&
					!isPathExcludedByLayers(unsafeRelPath, settings.globalExcludes, localExcludes, cfgDir) &&
					!withheldReports.has(unsafeRelPath)
				) {
					reportWithheld(unsafeRelPath, 'planNonPortableRemote', { remoteSha: item.sha });
				}
				continue;
			}
			// A symlink at or above the remote folder hides its real content: syncing would replace the link or empty the vault.
			if (isGitLinkMode(item.mode) && target.remotePath && stripPrefix(target.remotePath, item.path) !== null) {
				return makeAbortedContext(
					'REMOTE_PATH_IS_SYMLINK',
					this.t('abortSymlinkedRoot', { folder: target.remotePath, target: targetLabel, link: item.path }),
					remoteTree,
					oversizedFiles,
				);
			}
			const relPath = stripPrefix(item.path, target.remotePath);
			if (!relPath || !isSafeRelativePath(relPath)) {
				continue;
			}
			if (isGitLinkMode(item.mode)) {
				remoteSymlinkPaths.add(relPath);
			}
			if (withheldPaths.has(relPath)) {
				continue;
			}
			// Withhold symlinks and submodules so they are never pulled, deleted, or overwritten as regular files.
			if (isGitLinkMode(item.mode)) {
				if (localPrepared[relPath]) {
					reportWithheld(relPath, 'planBelowSymlink');
				}
				withholdLocal(relPath);
				continue;
			}
			const fullLocalDest = joinPosixPath(mapping.localFolder, relPath);
			if (
				isPathExcludedByLayers(relPath, settings.globalExcludes, localExcludes, cfgDir) ||
				isPathExcludedByLayers(fullLocalDest, settings.globalExcludes, [], cfgDir)
			) {
				continue;
			}
			if (
				!targetState.files[relPath] &&
				targetState.heldRemoteFiles?.[relPath] === this.heldRemoteKey(mapping, item.sha)
			) {
				reportWithheld(
					relPath,
					mapping.encryption.enabled ? 'planRemotePlaintext' : 'planRemoteEncrypted',
					{ remoteSha: item.sha },
				);
				withholdLocal(relPath);
				continue;
			}
			if (targetState.heldRemoteFiles?.[relPath] === `${LFS_HELD_PREFIX}${item.sha}`) {
				reportWithheld(relPath, 'planRemoteLfs', { remoteSha: item.sha });
				withholdLocal(relPath);
				continue;
			}
			if (mapping.direction !== 'push-only' && item.size > maxRemoteBytes && targetState.files[relPath]?.remoteBlobSha !== item.sha) {
				reportWithheld(relPath, 'planRemoteTooLarge', { remoteSha: item.sha });
				withholdLocal(relPath);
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
				if (localPrepared[relPath]) {
					reportWithheld(relPath, 'planBelowSymlink');
				}
				withholdLocal(relPath);
			}
		}

		const collisions = findPathCollisions({
			remotePaths: Object.keys(remoteSnapshots),
			localPaths: localPathsSeen,
			trackedPaths: new Set(Object.keys(targetState.files)),
			canReplaceLocally: (path) => {
				const prepared = localPrepared[path];
				return (
					mapping.direction !== 'push-only' &&
					prepared?.isReplaceable === true &&
					isUntouchedSinceSync(prepared, targetState.files[path])
				);
			},
		});
		for (const [path, reason] of collisions.remote) {
			reportWithheld(path, reason === 'case' ? 'planCaseClash' : 'planUnicodeClash', {
				remoteSha: remoteSnapshots[path]?.sha,
			});
			withheldPaths.add(path);
			delete remoteSnapshots[path];
			delete remoteByRelativePath[path];
		}
		for (const [path, reason] of collisions.local) {
			if (localPrepared[path]) {
				reportWithheld(path, reason === 'case' ? 'planCaseClash' : 'planUnicodeClashLocal', {
					localSha: localSnapshots[path]?.sha,
				});
			}
			withholdLocal(path);
		}

		// A file on one side and a folder of that name on the other cannot both exist. Uploading the file would
		// replace the whole folder on the host. It is fine if this sync removes one of them anyway.
		const allRemotePaths = remoteTree.entries.flatMap((entry) => stripPrefix(entry.path, target.remotePath) || []);
		const remotePathSet = new Set(allRemotePaths);
		const localPathSet = new Set(localPathsSeen);
		const willBeTrashedHere = (path: string): boolean => {
			const prepared = localPrepared[path];
			return (
				mapping.direction !== 'push-only' &&
				!remotePathSet.has(path) &&
				prepared?.isReplaceable === true &&
				isUntouchedSinceSync(prepared, targetState.files[path])
			);
		};
		const willBeDeletedOnHost = (path: string): boolean => {
			const tracked = targetState.files[path];
			const remote = remoteSnapshots[path];
			return (
				mapping.direction !== 'pull-only' &&
				!localPathSet.has(path) &&
				tracked !== undefined &&
				remote !== undefined &&
				unmatchedWithheldPaths.size === 0 &&
				(!options.stagedPaths || options.stagedPaths.has(path)) &&
				(mapping.direction === 'push-only' || tracked.remoteBlobSha === remote.sha)
			);
		};
		// Names are compared without regard to case, so one side may already hold both of them. Then nothing new
		// is in the way there, and files that both sides have keep syncing.
		const withholdClash = (localPath: string, remotePath: string): void => {
			const hostHasLocalFolder = (): boolean => {
				// The local folder that has the name of the remote file, for a local path inside it.
				const folder = localPath.length > remotePath.length ? localPath.slice(0, remotePath.length + 1) : '';
				return folder !== '' && allRemotePaths.some((path) => path.startsWith(folder));
			};
			if (localPrepared[localPath] && !remotePathSet.has(localPath) && !hostHasLocalFolder()) {
				reportWithheld(localPath, 'planFolderClash', { localSha: localSnapshots[localPath]?.sha });
				withholdLocal(localPath);
			}
			const remote = remoteSnapshots[remotePath];
			if (remote && !localPathSet.has(remotePath)) {
				reportWithheld(remotePath, 'planFolderClash', { remoteSha: remote.sha });
				withheldPaths.add(remotePath);
				delete remoteSnapshots[remotePath];
				delete remoteByRelativePath[remotePath];
			}
		};
		// Files that are skipped for another reason, such as an ignore rule, are in the way just the same.
		const folderClashes = [
			...findFolderClashes(localPathsSeen, allRemotePaths).map(({ file, below }) => ({ local: file, remote: below })),
			...findFolderClashes(allRemotePaths, localPathsSeen).map(({ file, below }) => ({ local: below, remote: file })),
		];
		// Withholding a new local file also holds deletions on the host, which can turn others into a clash.
		for (let heldBefore = -1; heldBefore !== unmatchedWithheldPaths.size; ) {
			heldBefore = unmatchedWithheldPaths.size;
			for (const { local, remote } of folderClashes) {
				if (!willBeTrashedHere(local) && !willBeDeletedOnHost(remote)) {
					withholdClash(local, remote);
				}
			}
		}

		for (const [path, prepared] of Object.entries(localPrepared)) {
			const snapshot = localSnapshots[path];
			if (snapshot) {
				localSnapshots[path] = {
					...snapshot,
					sha: plannedLocalSha(mapping, prepared, targetState.files[path], remoteSnapshots[path]?.sha),
				};
			}
		}

		const baseFilesForReconcile: Record<string, TrackedFileState> = {};
		for (const [path, fileState] of Object.entries(targetState.files)) {
			// A name that became invalid after it was synced must not block the whole plan.
			if (withheldPaths.has(path) || !isSafeRelativePath(path)) {
				continue;
			}
			baseFilesForReconcile[path] = {
				...fileState,
				baseBlobSha: fileState.remoteBlobSha || fileState.baseBlobSha,
			};
		}
		if (mapping.encryption.enabled && mapping.direction !== 'pull-only') {
			// An unencrypted remote file with the same content is replaced by its encrypted version.
			for (const [path, prepared] of Object.entries(localPrepared)) {
				const remoteSha = remoteSnapshots[path]?.sha;
				if (remoteSha !== undefined && remoteSha === prepared.outboundSha) {
					baseFilesForReconcile[path] = {
						path,
						localBlobSha: prepared.outboundSha,
						remoteBlobSha: remoteSha,
						baseBlobSha: remoteSha,
						lastSyncedAt: '',
						encrypted: false,
					};
				}
			}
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
				// The record of an excluded note is dropped once its copy on the host is gone. Its draft stays known,
				// because the user still has to hear about it.
				const local = localPrepared[relPath];
				const isExcludedNote =
					existingTracked === undefined &&
					local?.textContent !== undefined &&
					!evaluatePrivacyGate(relPath, local.textContent, mapping.privacyGate).allowed;
				if (
					draftEntry.baseRemoteSha !== undefined &&
					draftEntry.baseRemoteSha !== trackedRemoteSha &&
					!isExcludedNote
				) {
					consumedDraftEntries.push({ branch: draftBranchName, path: relPath });
					continue;
				}
				const remoteItem = remoteByRelativePath[relPath];
				if (remoteItem && remoteItem.sha === draftEntry.remoteBlobSha) {
					consumedDraftEntries.push({ branch: draftBranchName, path: relPath });
					const isCiphertext = mapping.encryption.enabled && remoteItem.sha !== draftEntry.localPlainSha;
					const promoted: TrackedFileState = {
						path: relPath,
						localBlobSha: draftEntry.localPlainSha,
						remoteBlobSha: remoteItem.sha,
						baseBlobSha: remoteItem.sha,
						lastSyncedAt: targetState.lastSyncedAt ?? '',
						encrypted: isCiphertext,
						...(draftEntry.localRawKey ? { localRawKey: draftEntry.localRawKey } : {}),
						...(draftEntry.localPlainSha === DRAFT_PASSPHRASE_CHANGED ? { reencrypt: true } : {}),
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
					const prepared = localPrepared[relPath];
					const snapshot = localSnapshots[relPath];
					if (
						prepared &&
						snapshot &&
						(isCiphertext || (!mapping.encryption.enabled && remoteItem.sha === draftEntry.localPlainSha)) &&
						matchesDraftEntry(draftEntry, prepared)
					) {
						localSnapshots[relPath] = { ...snapshot, sha: remoteItem.sha };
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
			approvedSecretKeys: this.deps.getApprovedSecretKeys?.(mapping, target),
			locale: settings.locale,
		});
		const heldOperations: PlannedOperation[] =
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
								reason: this.t('planDeletionHeld'),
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
								reason: this.t('planDeletionHeld'),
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
		// A note excluded after its upload to a draft branch would still reach the base branch with the merge.
		const landedDrafts = new Set(consumedDraftEntries.map((entry) => `${entry.branch}\n${entry.path}`));
		const noteDraftCopy = (op: PlannedOperation): PlannedOperation => {
			if (op.kind !== 'excluded-by-gate' || op.remoteSha !== undefined || !localPrepared[op.path]) {
				return op;
			}
			for (const [branch, entries] of Object.entries(targetState.draftBranches ?? {})) {
				const entry = entries[op.path];
				if (entry && !entry.deleted && !landedDrafts.has(`${branch}\n${op.path}`)) {
					const reason = (op.reason ?? this.t('planGateDefault')).replace(/\.$/, '');
					return {
						...op,
						remoteSha: entry.remoteBlobSha,
						baseSha: entry.remoteBlobSha,
						reason: this.t('planDraftCopyRemains', { reason, branch }),
					};
				}
			}
			return op;
		};
		const plannedPaths = new Set(heldOperations.map((op) => op.path));
		const guardedOperations = [
			...heldOperations.map(noteDraftCopy),
			...Array.from(withheldReports.values()).filter((op) => !plannedPaths.has(op.path)),
		];
		const plan: DryRunPlan = {
			...rawPlan,
			operations: guardedOperations,
			summary: computePlanSummary(guardedOperations),
			oversizedFiles,
		};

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
			renderKey,
			publishedPaths: new Set([...publishedLocalPaths, ...Object.keys(remoteByRelativePath)]),
			remoteTree,
			localPrepared,
			remoteByRelativePath,
			hasWithheldDeleteHold: unmatchedWithheldPaths.size > 0,
			localFolderExistedAtPlan: localFolderExists,
			hasPendingDraftWork,
			promotedBaselines,
			consumedDraftEntries,
			unverifiedSinceCommitSha,
			...(storedState ? { trackedState: targetState } : {}),
			isIgnored: (relPath) =>
				isPathExcludedByLayers(relPath, settings.globalExcludes, localExcludes, cfgDir) ||
				isPathExcludedByLayers(joinPosixPath(mapping.localFolder, relPath), settings.globalExcludes, [], cfgDir),
		};
	}

	async addIgnoreRuleForMapping(
		mapping: FolderMapping,
		pattern: string,
	): Promise<{ filePath: string; added: boolean }> {
		return appendIgnoreRule(this.deps.vault, mapping.localFolder, pattern, this.deps.isDisposed, this.locale());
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
			let decrypted: Uint8Array;
			if (!op.kind.startsWith('push-')) {
				const syncedPath = op.kind === 'pull-rename' && op.previousPath ? op.previousPath : remoteRelPath;
				const tracked = this.deps.getPersistedData().targetStates[target.id]?.files[syncedPath];
				// The sync will skip these files and list them with the same reason.
				if (isLfsPointer(rawRemote)) {
					throw new Error(this.t('planRemoteLfs'));
				}
				if (this.heldKeyForBlob(mapping, rawRemote, remoteInfo.sha, tracked) !== null) {
					throw new Error(this.t(mapping.encryption.enabled ? 'planRemotePlaintext' : 'planRemoteEncrypted'));
				}
				decrypted = await this.openRemoteBlob(rawRemote, remoteRelPath, mapping, passphrase, tracked);
			} else if (mapping.encryption.enabled && !isEncryptedEnvelope(rawRemote)) {
				// The upload replaces a file from before encryption was turned on; show that content as is.
				decrypted = rawRemote;
			} else {
				try {
					decrypted = await this.decryptRemoteBlobStrict(rawRemote, remoteRelPath, mapping, passphrase);
				} catch {
					throw new Error(this.t('previewRemoteUnreadable', { path: remoteRelPath }));
				}
			}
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
						? transformMarkdownInbound(remoteText, this.transformOptions(mapping, op.path, context.publishedPaths))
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
		/** Records confirmed while preparing the upload. They are kept even if the sync fails later. */
		const refreshedBaselines: Record<string, TrackedFileState> = {};
		const usedResolutions = new Set<string>();
		const unusedResolutions = (): string[] =>
			Object.keys(options.resolvedConflicts ?? {}).filter((path) => !usedResolutions.has(path));
		this.loggedProblems.set(target.id, {
			previous: this.loggedProblems.get(target.id)?.current ?? new Set(),
			current: new Set(),
		});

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
			this.deps
				.getPersistedData()
				.settings.mappings.some((m) => m.id === mapping.id && m.targets.some((item) => item.id === target.id));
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

			// Read once, before the plan: if the user renames the folder meanwhile, this run still means the old one.
			const localFolderAtStart = this.deps.getPersistedData().targetStates[target.id]?.localFolder;

			const ctx = await this.computeDryRun(mapping, target, {
				stagedPaths: options.stagedPaths,
				allowSecretsOverride: options.allowSecretsOverride,
				approvedSecretFingerprints: options.approvedSecretFingerprints,
				overrideBranchMode: options.overrideBranchMode,
				draftBranchName: options.draftBranchName,
			});
			localFolderSeen = Boolean(ctx.localFolderExistedAtPlan);
			const { plan, trackedState: targetStateBefore } = ctx;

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
					this.t('syncSecretBlocked', { count: plan.secretFindings.length }),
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
					message: this.t('syncSecretBlocked', { count: plan.secretFindings.length }),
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

			const actionableSummary = computePlanSummary(actionable);

			const persistedStart = this.deps.getPersistedData();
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

			// An empty folder is far more often a fresh or half-copied vault than a wish to delete everything,
			// so deleting all synced files needs a plan the user has seen. Deletions that already wait on the
			// draft branch were confirmed before.
			const plannedDeletes = plan.operations.filter(
				(op) => op.kind === 'push-delete' && prevDraftFiles[op.path]?.deleted !== true,
			).length;
			const needsReviewedPlan = !options.confirmedPlan && !options.stagedPaths;
			const abortForReview = async (message: string): Promise<SyncExecutionWithConflicts> => {
				await this.appendLog('error', message, mapping.id, target.id);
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
					message,
				};
			};
			if (plannedDeletes > 1 && Object.keys(ctx.localPrepared).length === 0 && needsReviewedPlan) {
				return await abortForReview(this.t('abortEmptyVault', { count: plannedDeletes, mapping: mapping.label }));
			}

			const promotedBaselines = ctx.promotedBaselines ?? {};
			const trackedBefore = (path: string): TrackedFileState | undefined =>
				promotedBaselines[path] ?? targetStateBefore?.files[path];
			const consumedDraftEntries = ctx.consumedDraftEntries ?? [];
			const hasPromotedBaselines = Object.keys(promotedBaselines).length > 0;
			const heldRemoteFiles = new Map<string, string>();
			const applySyncMarkers = (state: TargetSyncState): TargetSyncState => {
				// If the user renamed the folder during this sync, the plugin already updated the stored folder.
				const storedFolder = this.deps.getPersistedData().targetStates[target.id]?.localFolder;
				const next: TargetSyncState = {
					...state,
					localFolder:
						storedFolder !== undefined && storedFolder !== localFolderAtStart ? storedFolder : mapping.localFolder,
				};
				if (ctx.unverifiedSinceCommitSha !== undefined) {
					next.lastVerifiedCommitSha = ctx.unverifiedSinceCommitSha;
				} else {
					delete next.lastVerifiedCommitSha;
				}
				const held: Record<string, string> = {};
				for (const [path, key] of [...Object.entries(state.heldRemoteFiles ?? {}), ...heldRemoteFiles]) {
					// Forget files that are tracked by now. A tracked file can still turn into an LFS pointer.
					if (!state.files[path] || key.startsWith(LFS_HELD_PREFIX)) {
						held[path] = key;
					}
				}
				if (Object.keys(held).length > 0) {
					next.heldRemoteFiles = held;
				} else {
					delete next.heldRemoteFiles;
				}
				return next;
			};
			const withHeldNotice = (message: string): string =>
				heldRemoteFiles.size > 0
					? this.t('syncRemoteHeld', {
							message,
							count: heldRemoteFiles.size,
							paths: Array.from(heldRemoteFiles.keys()).slice(0, 5).join(', '),
						})
					: message;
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
					ctx.remoteByRelativePath,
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
							[target.id]: applySyncMarkers(nextNoopTarget),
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
					message: this.t('syncUpToDate'),
					unusedResolutions: unusedResolutions(),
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
				if (mapping.privacyGate.secretScanEnabled && !options.allowSecretsOverride) {
					const found = scanForSecrets(
						relPath,
						gate.transformedContent,
						mapping.privacyGate.allowedRuleIds,
						this.deps.getApprovedSecretKeys?.(mapping, target),
					)
						.map((finding) => ({
							...finding,
							fingerprint: computeSecretFindingFingerprint(relPath, finding, gate.transformedContent),
						}))
						.filter((finding) => !options.approvedSecretFingerprints?.has(finding.fingerprint));
					if (found.length > 0) {
						postMergeSecretFindings.push(...withOriginalLines(found, text, gate.transformedContent));
						return { pushBytes: null, pushPlainSha: null };
					}
				}
				const transformed = transformMarkdownOutbound(
					gate.transformedContent,
					this.transformOptions(mapping, relPath, ctx.publishedPaths),
				);
				const bytes = utf8ToBytes(transformed.content);
				return { pushBytes: bytes, pushPlainSha: await gitBlobSha1Hex(bytes) };
			};

			let passphraseProven = false;
			const plaintextRemotePaths = new Set<string>();
			for (const op of actionable) {
				if (op.kind !== 'three-way-merge' && op.kind !== 'conflict') {
					continue;
				}

				const localFile = ctx.localPrepared[op.path];
				const remoteInfo = ctx.remoteByRelativePath[op.path];
				let remoteBytes: Uint8Array | null = null;
				if (remoteInfo) {
					const rawRemote = await provider.readBlob(target.owner, target.repo, remoteInfo.sha, remoteInfo.fullRemotePath);
					const heldKey = this.heldKeyForBlob(
						mapping,
						rawRemote,
						remoteInfo.sha,
						targetStateBefore?.files[op.path],
					);
					if (heldKey !== null) {
						heldRemoteFiles.set(op.path, heldKey);
						continue;
					}
					remoteBytes = await this.openRemoteBlob(rawRemote, op.path, mapping, passphrase, trackedBefore(op.path));
					if (isEncryptedEnvelope(rawRemote)) {
						passphraseProven = true;
					} else {
						plaintextRemotePaths.add(op.path);
					}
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
					const needsEncryption = mapping.encryption.enabled && plaintextRemotePaths.has(op.path);
					if (remotePlainSha !== null && out.pushPlainSha === remotePlainSha && !needsEncryption) {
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
				const draftEntry = prevDraftFiles[op.path];
				if (
					!userChoice &&
					isPrMode &&
					localFile &&
					draftEntry &&
					!draftEntry.deleted &&
					matchesDraftEntry(draftEntry, localFile) &&
					draftEntry.resolvedBaseRemoteSha === (remoteInfo?.sha ?? '__deleted__')
				) {
					// Already resolved on the open draft branch against this exact base-branch revision.
					const mayUpload =
						mapping.direction !== 'pull-only' &&
						(localFile.textContent === undefined ||
							evaluatePrivacyGate(op.path, localFile.textContent, mapping.privacyGate).allowed);
					resolvedActions.set(op.path, {
						kind: 'write-bytes',
						localBytes: localFile.rawBytes,
						pushBytes: mayUpload ? localFile.outboundBytes : null,
						pushPlainSha: mayUpload ? localFile.outboundSha : null,
					});
					continue;
				}
				if (userChoice) {
					usedResolutions.add(op.path);
					if (userChoice.kind === 'use-local') {
						if (!localFile) {
							resolvedActions.set(op.path, { kind: 'delete-both' });
						} else if (localFile.textContent === undefined) {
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
									? transformMarkdownInbound(
											decodedRemote,
											this.transformOptions(mapping, op.path, ctx.publishedPaths),
										)
									: decodedRemote;
							resolvedActions.set(op.path, {
								kind: 'write-bytes',
								localBytes: localRestored === decodedRemote ? remoteBytes : utf8ToBytes(localRestored),
								pushBytes: null,
								pushPlainSha: null,
							});
						}
					} else {
						const chosenText = matchLineEndings(
							userChoice.text,
							localFile?.textContent ?? decodedRemote ?? userChoice.text,
						);
						const out = omitRedundantDirectPush(await prepareResolvedTextOutbound(op.path, chosenText));
						resolvedActions.set(op.path, {
							kind: 'write-bytes',
							localBytes: utf8ToBytes(chosenText),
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
					remoteText = transformMarkdownInbound(
						remoteText,
						this.transformOptions(mapping, op.path, ctx.publishedPaths),
					);
				}
				if (
					mapping.direction === 'pull-only' &&
					localFile?.textContent !== undefined &&
					remoteBytes &&
					!isBinary &&
					localFile.textContent === remoteText
				) {
					// Only the rendering of links changed since the last sync; there is nothing to decide.
					resolvedActions.set(op.path, {
						kind: 'write-bytes',
						localBytes: localFile.rawBytes,
						pushBytes: null,
						pushPlainSha: null,
					});
					continue;
				}

				// Fetch base text even if remoteInfo is absent (e.g. remote delete vs local edit).
				let baseText = '';
				let baseUnavailable = false;
				const trackedBase = trackedBefore(op.path);
				const baseBlobSha = trackedBase?.remoteBlobSha;
				const inboundText = (text: string): string =>
					mapping.transformProfile === 'none'
						? text
						: transformMarkdownInbound(text, this.transformOptions(mapping, op.path, ctx.publishedPaths));
				if (!isBinary && baseBlobSha) {
					let rawBase: Uint8Array | null = null;
					try {
						rawBase = await provider.readBlob(
							target.owner,
							target.repo,
							baseBlobSha,
							joinPosixPath(target.remotePath, op.path),
						);
					} catch (error) {
						// Only a version the host no longer has is really gone. Anything else may work on a retry,
						// which is better than asking the user about a note that would merge cleanly.
						const isGone =
							error instanceof ForgeHttpError &&
							(error.status === 404 ||
								// Forgejo and Gitea answer 400 for a blob they do not have.
								(provider.kind === 'forgejo' && error.status === 400));
						if (!isGone) {
							throw error;
						}
					}
					try {
						if (rawBase === null) {
							throw new Error('The last synced version is no longer on the host.');
						}
						const decBase = await this.openRemoteBlob(rawBase, op.path, mapping, passphrase, trackedBase);
						const decodedBase = tryDecodeStrictUtf8Text(decBase);
						if (decodedBase === null) {
							isBinary = true;
						} else {
							baseText = inboundText(decodedBase);
						}
					} catch {
						// After a passphrase change the old version is unreadable, but an untouched note still shows it.
						const localBase =
							localFile && isUntouchedSinceSync(localFile, trackedBase)
								? tryDecodeStrictUtf8Text(localFile.outboundBytes)
								: null;
						if (localBase === null) {
							baseUnavailable = true;
						} else {
							baseText = inboundText(localBase);
						}
					}
				}

				if (
					!isBinary &&
					!baseUnavailable &&
					baseBlobSha &&
					localFile &&
					isUntouchedSinceSync(localFile, trackedBase) &&
					expandAssetEmbeds(localText, this.transformOptions(mapping, op.path)) === baseText
				) {
					// Nobody edited the note here and the last synced version has all of its text, so follow the host.
					resolvedActions.set(
						op.path,
						remoteBytes
							? {
									kind: 'write-bytes',
									localBytes: remoteText === decodedRemote ? remoteBytes : utf8ToBytes(remoteText),
									pushBytes: null,
									pushPlainSha: null,
								}
							: { kind: 'delete-both' },
					);
					continue;
				}

				if (op.kind === 'three-way-merge' && !isBinary && !baseUnavailable && localFile && remoteBytes) {
					const merged = mergeThreeWay(baseText, localText, remoteText);
					if (merged.clean) {
						const mergedText = matchLineEndings(merged.mergedText, localText);
						const out = omitRedundantDirectPush(
							await prepareResolvedTextOutbound(op.path, mergedText),
						);
						resolvedActions.set(op.path, {
							kind: 'write-bytes',
							localBytes: utf8ToBytes(mergedText),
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
							reason: op.reason,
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
						reason: op.reason,
					});
				}
			}

			// The same goes for a remote folder that somebody emptied or renamed. Some notes only turn out here to
			// follow the host without asking.
			const plannedTrashes = plan.operations.filter(
				(op) =>
					op.kind === 'pull-delete' ||
					(resolvedActions.get(op.path)?.kind === 'delete-both' && !options.resolvedConflicts?.[op.path]),
			).length;
			if (plannedTrashes > 1 && Object.keys(ctx.remoteByRelativePath).length === 0 && needsReviewedPlan) {
				return await abortForReview(this.t('abortEmptyRemote', { count: plannedTrashes, mapping: mapping.label }));
			}

			if (postMergeSecretFindings.length > 0) {
				await this.appendLog(
					'warn',
					this.t('syncSecretBlockedMerged', { count: postMergeSecretFindings.length }),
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
					message: this.t('syncSecretBlockedMerged', { count: postMergeSecretFindings.length }),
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
					message: this.t('syncNeedsResolution', { count: conflictItems.length }),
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

			let hasRefreshedBaselines = false;
			let draftBranchCommitSha: string | null = null;
			const draftFiles: PassphraseProbe[] = [];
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
						const path = stripPrefix(entry.path, target.remotePath);
						if (path && !isGitLinkMode(entry.mode)) {
							draftFiles.push({ path, sha: entry.sha, size: entry.size, fullRemotePath: entry.path });
						}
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
			let shouldRetryPendingPr = Boolean(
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
				ctx.remoteByRelativePath,
				mapping.encryption.enabled,
				nowIso,
			);
			const pushedRemoteShas = new Map<string, { plainSha: string; remoteBlobSha: string; rawKey: string }>();
			const trackUpload = (
				path: string,
				uploaded: { plainSha: string; remoteBlobSha: string; rawKey: string },
			): TrackedFileState => ({
				path,
				localBlobSha: uploaded.plainSha,
				remoteBlobSha: uploaded.remoteBlobSha,
				baseBlobSha: uploaded.remoteBlobSha,
				lastSyncedAt: this.now().toISOString(),
				encrypted: mapping.encryption.enabled,
				localRawKey: uploaded.rawKey,
			});
			const pushedDeletedRemoteShas = new Map<string, string>();
			const activeDraftPaths = new Set<string>();
			const prunedDraftPaths = new Set<string>();
			const resolvedBaseRemoteShas = new Map<string, string>();
			const resolvedDraftMetaUpdates = new Map<string, DraftBranchFileState>();
			const isDraftBranchUnchanged = (
				relPath: string,
				plainSha: string,
				remoteExistingSha: string | undefined,
				rawKey: string,
			): boolean => {
				if (!isPrMode || !remoteExistingSha) {
					return false;
				}
				if (!mapping.encryption.enabled && remoteExistingSha === plainSha) {
					return true;
				}
				const recorded = prevDraftFiles[relPath];
				return Boolean(
					recorded &&
						!recorded.deleted &&
						(recorded.localPlainSha === plainSha || recorded.localRawKey === rawKey) &&
						recorded.remoteBlobSha === remoteExistingSha &&
						(recorded.remoteBlobSha !== recorded.localPlainSha) === mapping.encryption.enabled,
				);
			};

			/**
			 * Another device with the same push-only mapping may have uploaded this very content. Encrypted files
			 * differ on every upload, so only the decrypted content shows that nothing has to be sent.
			 */
			const isAlreadyOnHost = async (op: PlannedOperation, local: LocalPreparedFile): Promise<boolean> => {
				const remoteInfo = ctx.remoteByRelativePath[op.path];
				if (
					isPrMode ||
					mapping.direction !== 'push-only' ||
					!mapping.encryption.enabled ||
					!remoteInfo ||
					trackedBefore(op.path)?.remoteBlobSha === remoteInfo.sha ||
					// Another size means other content. GitLab does not report sizes.
					(remoteInfo.size > 0 && remoteInfo.size !== local.outboundBytes.byteLength + ENVELOPE_OVERHEAD_BYTES)
				) {
					return false;
				}
				const raw = await provider.readBlob(target.owner, target.repo, remoteInfo.sha, remoteInfo.fullRemotePath);
				if (!isEncryptedEnvelope(raw)) {
					return false;
				}
				let plain: Uint8Array;
				try {
					plain = await this.decryptRemoteBlobStrict(raw, op.path, mapping, passphrase);
				} catch {
					// Encrypted with another passphrase: the check before the upload reports that.
					return false;
				}
				passphraseProven = true;
				if ((await gitBlobSha1Hex(plain)) !== local.outboundSha) {
					return false;
				}
				const record: TrackedFileState = {
					path: op.path,
					localBlobSha: local.outboundSha,
					remoteBlobSha: remoteInfo.sha,
					baseBlobSha: remoteInfo.sha,
					lastSyncedAt: this.now().toISOString(),
					encrypted: true,
					localRawKey: local.rawKey,
				};
				nextTrackedFiles[op.path] = record;
				refreshedBaselines[op.path] = record;
				baselineReplacedPaths.add(op.path);
				hasRefreshedBaselines = true;
				return true;
			};

			// Changes the draft branch seems to contain already although GitWeave has no record of pushing them.
			const unrecordedDraftPaths: string[] = [];
			// Files to delete that the draft branch does not have: deleted there already, or added after it began.
			const missingDraftPaths: string[] = [];
			const noteMissingOnDraft = (relPath: string): void => {
				if (
					draftBranchExistsAndDiffers &&
					ctx.remoteByRelativePath[relPath] &&
					prevDraftFiles[relPath]?.deleted !== true
				) {
					missingDraftPaths.push(relPath);
				}
			};
			const throwDraftBehind = (path: string): never => {
				throw new Error(this.t('syncDraftBehind', { branch: targetBranch, base: target.branch, path }));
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
						if (isDraftBranchUnchanged(op.path, local.outboundSha, remoteExistingSha, local.rawKey)) {
							if (!prevDraftFiles[op.path] && remoteExistingSha) {
								unrecordedDraftPaths.push(op.path);
								resolvedDraftMetaUpdates.set(op.path, {
									localPlainSha: local.outboundSha,
									remoteBlobSha: remoteExistingSha,
									localRawKey: local.rawKey,
								});
							}
							continue;
						}
						if (await isAlreadyOnHost(op, local)) {
							continue;
						}
						const payload = await this.encryptOutboundIfEnabled(
							local.outboundBytes,
							op.path,
							mapping,
							passphrase,
							target.id,
						);
						const remoteBlobSha = await gitBlobSha1Hex(payload);
						commitChanges.push({
							operation: remoteExistingSha ? 'update' : 'create',
							path: fullRemotePath,
							content: payload,
							existingSha: remoteExistingSha,
							mode: existingMode,
						});
						pushedRemoteShas.set(op.path, {
							plainSha: local.outboundSha,
							remoteBlobSha,
							rawKey: local.rawKey,
						});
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
						if (!prevSha) {
							noteMissingOnDraft(op.previousPath);
						}
						const targetUnchanged = isDraftBranchUnchanged(
							op.path,
							local.outboundSha,
							remoteExistingSha,
							local.rawKey,
						);
						if (!prevSha && targetUnchanged) {
							continue;
						}
						// GitLab and Forgejo refuse to move a file onto an existing one, so remove the old path separately.
						const splitRename = Boolean(prevSha && remoteExistingSha);
						if (splitRename) {
							commitChanges.push({ operation: 'delete', path: prevRemotePath, existingSha: prevSha });
							if (targetUnchanged) {
								continue;
							}
						}
						const payload = await this.encryptOutboundIfEnabled(
							local.outboundBytes,
							op.path,
							mapping,
							passphrase,
							target.id,
						);
						const remoteBlobSha = await gitBlobSha1Hex(payload);
						if (prevSha && !splitRename) {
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
						pushedRemoteShas.set(op.path, {
							plainSha: local.outboundSha,
							remoteBlobSha,
							rawKey: local.rawKey,
						});
					} else if (op.kind === 'push-delete') {
						activeDraftPaths.add(op.path);
						if (remoteExistingSha) {
							commitChanges.push({
								operation: 'delete',
								path: fullRemotePath,
								existingSha: remoteExistingSha,
							});
						} else {
							noteMissingOnDraft(op.path);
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
								throw new Error(this.t('planDeletionHeld'));
							}
							activeDraftPaths.add(op.path);
							if (remoteExistingSha) {
								// The commit message names every deletion, which lets the search for deleted notes find it.
								actionableSummary.pushDeletes += 1;
								commitChanges.push({
									operation: 'delete',
									path: fullRemotePath,
									existingSha: remoteExistingSha,
								});
							} else {
								noteMissingOnDraft(op.path);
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
							const rawKey = `${await gitBlobSha1Hex(resolution.localBytes)}:${ctx.renderKey}`;
							if (isDraftBranchUnchanged(op.path, resolution.pushPlainSha, remoteExistingSha, rawKey)) {
								resolvedDraftMetaUpdates.set(op.path, {
									localRawKey: rawKey,
									localPlainSha: resolution.pushPlainSha,
									remoteBlobSha:
										remoteExistingSha ?? prevDraftFiles[op.path]?.remoteBlobSha ?? resolution.pushPlainSha,
									resolvedBaseRemoteSha: resolvedBaseKey,
								});
								continue;
							}
							const payload = await this.encryptOutboundIfEnabled(
								resolution.pushBytes,
								op.path,
								mapping,
								passphrase,
								target.id,
							);
							const remoteBlobSha = await gitBlobSha1Hex(payload);
							commitChanges.push({
								operation: remoteExistingSha ? 'update' : 'create',
								path: fullRemotePath,
								content: payload,
								existingSha: remoteExistingSha,
								mode: existingMode,
							});
							pushedRemoteShas.set(op.path, { plainSha: resolution.pushPlainSha, remoteBlobSha, rawKey });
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
									actionableSummary.pushDeletes += 1;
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

			const [firstUnrecordedPath = missingDraftPaths[0]] = unrecordedDraftPaths;
			if (
				firstUnrecordedPath !== undefined &&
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
				if (cmp.status === 'behind' || cmp.status === 'identical') {
					throwDraftBehind(firstUnrecordedPath);
				}
				if (cmp.status !== 'ahead') {
					// The draft lacks some base commits. If it knew the file once, the file was deleted there.
					for (const relPath of missingDraftPaths) {
						const history = await provider.listFileHistory(
							target.owner,
							target.repo,
							targetBranch,
							joinPosixPath(target.remotePath, relPath),
							1,
						);
						if (history.length === 0) {
							throwDraftBehind(relPath);
						}
					}
				}
				shouldRetryPendingPr = true;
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
							hasRefreshedBaselines = true;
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
									this.transformOptions(mapping, op.path, ctx.publishedPaths),
								);
								const prev = nextTrackedFiles[op.path];
								if (
									!prev ||
									prev.remoteBlobSha !== remoteInfo.sha ||
									prev.baseBlobSha !== remoteInfo.sha ||
									prev.localBlobSha !== outboundSha ||
									prev.localRawKey !== prepared.rawKey
								) {
									nextTrackedFiles[op.path] = {
										path: op.path,
										localBlobSha: outboundSha,
										remoteBlobSha: remoteInfo.sha,
										baseBlobSha: remoteInfo.sha,
										lastSyncedAt: this.now().toISOString(),
										encrypted: mapping.encryption.enabled && !plaintextRemotePaths.has(op.path),
										localRawKey: prepared.rawKey,
									};
									hasRefreshedBaselines = true;
								}
							} else if (mapping.direction === 'pull-only' && nextTrackedFiles[op.path]) {
								delete nextTrackedFiles[op.path];
								hasRefreshedBaselines = true;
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

			// Free a name before it is written again, so a file renamed only in case works on every file system.
			localMutationOps.sort((a, b) => Number(b.kind === 'pull-delete') - Number(a.kind === 'pull-delete'));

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
						existingEntry.localRawKey !== entry.localRawKey ||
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
							localRawKey: shas.rawKey,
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
					return applySyncMarkers(nextState);
				};

				const earlyCommitSha = ctx.remoteTree.commitSha ?? targetStateBefore?.lastCommitSha ?? null;

				if (
					hasPromotedBaselines ||
					unchangedRefreshed ||
					hasRefreshedBaselines ||
					draftMetaChangedEarly ||
					stalePendingPrCleared ||
					heldRemoteFiles.size > 0 ||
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
				const upToDateMessage = withHeldNotice(this.t(isPrMode ? 'syncDraftUpToDate' : 'syncUpToDate'));
				if (heldRemoteFiles.size > 0) {
					await this.appendLog('warn', upToDateMessage, mapping.id, target.id);
				}
				return {
					mappingId: mapping.id,
					targetId: target.id,
					// Newly skipped files must be announced, and only results of this kind show their message.
					status: heldRemoteFiles.size > 0 ? 'synced' : 'noop',
					commitSha: commitBaseCommitSha,
					pullRequest: null,
					appliedPushes: 0,
					appliedPulls: 0,
					mergedFiles: 0,
					conflicts: [],
					secretFindings: [],
					snapshotDir: null,
					message: upToDateMessage,
					unusedResolutions: unusedResolutions(),
				};
			}

			let newCommitSha = ctx.remoteTree.commitSha;
			let pullRequest: PullRequestResult | null = null;

			if (
				mapping.encryption.enabled &&
				!passphraseProven &&
				commitChanges.some((change) => change.content !== undefined)
			) {
				const syncedFiles = { ...(targetStateBefore?.files ?? {}), ...promotedBaselines };
				const maxProbeBytes = persistedStart.settings.maxFileSizeMb * 1024 * 1024 + ENVELOPE_OVERHEAD_BYTES;
				// Files that another device put on an open draft branch count too: they will end up in the repository.
				// Older versions of tracked files say nothing, they may still use the previous passphrase.
				const baseShas = new Set(ctx.remoteTree.entries.map((entry) => entry.sha));
				const isPassphraseChanging = Object.values(syncedFiles).some((file) => file.reencrypt);
				const draftProbes = isPassphraseChanging
					? []
					: draftFiles.filter(
							(file) =>
								!baseShas.has(file.sha) &&
								!prevDraftFiles[file.path] &&
								!syncedFiles[file.path] &&
								!ctx.isIgnored?.(file.path),
						);
				const probes = [
					...Object.entries(ctx.remoteByRelativePath).map(([path, info]) => ({ path, ...info })),
					...draftProbes,
				];
				// Files over the size limit are not downloaded for this either, unless there is nothing else.
				const probesInLimit = probes.filter((file) => file.size <= maxProbeBytes);
				await this.assertPassphraseMatchesRemote(
					provider,
					mapping,
					target,
					passphrase,
					probesInLimit.length > 0 ? probesInLimit : probes.sort((a, b) => a.size - b.size).slice(0, 1),
					syncedFiles,
				);
			}

			if (commitChanges.length > 0) {
				journal = transitionJournal(journal, 'uploading_blobs', { nowIso: this.now().toISOString() });
				await saveJournal();

				const message =
					options.commitMessage?.trim() ||
					formatCommitMessage(
						persistedStart.settings.commitMessageTemplate,
						buildSummaryText(actionableSummary),
						mapping.label,
						nowIso,
					);

				ensureNotDisposed();
				if (isMappingRemoved()) {
					throw new Error(this.t('syncMappingRemoved', { mapping: mapping.label }));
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
				this.uploadIvs.delete(target.id);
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
					localFolder: mapping.localFolder,
				};
				const persistedOwnShas = Array.from(
					new Set([...(existingTargetForOwn.ownCommitShas ?? []), newCommitSha]),
				).slice(-MAX_OWN_COMMIT_SHAS);
				const prePrDrafts = buildUpdatedDraftBranches(existingTargetForOwn.draftBranches ?? targetStateBefore?.draftBranches, true).draftBranches;
				const prePrPending = isPrMode
					? Array.from(new Set([...(existingTargetForOwn.pendingPrBranches ?? []), targetBranch])).slice(-50)
					: existingTargetForOwn.pendingPrBranches;
				// If a download fails after this commit, the next sync must still know what was uploaded. Merged notes
				// are left out: their local file is not written yet.
				const uploadedFiles: Record<string, TrackedFileState> = {
					...existingTargetForOwn.files,
					...promotedBaselines,
					...refreshedBaselines,
				};
				if (!isPrMode) {
					for (const op of actionable) {
						if (op.kind === 'push-delete') {
							delete uploadedFiles[op.path];
						} else if (op.kind === 'push-create' || op.kind === 'push-update' || op.kind === 'push-rename') {
							const uploaded = pushedRemoteShas.get(op.path);
							if (op.previousPath) {
								delete uploadedFiles[op.previousPath];
							}
							if (uploaded) {
								uploadedFiles[op.path] = trackUpload(op.path, uploaded);
							}
						}
					}
				}
				const nextTargetForOwn: TargetSyncState = {
					...existingTargetForOwn,
					files: uploadedFiles,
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
				if (provider.kind === 'forgejo') {
					for (const change of commitChanges) {
						if (change.operation === 'create' && change.mode === '100755') {
							await this.appendLog('warn', this.t('logExecutableLost', { path: change.path }), mapping.id, target.id);
						}
					}
				}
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
				const prSummary = commitChanges.length > 0 ? buildSummaryText(actionableSummary) : 'pending draft sync';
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
			const deferredDownloads: string[] = [];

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

				// Recorded before each write. A crash in between must not make our own text look like an edit of the
				// user, which the recovery would keep as an extra `.recovered` file.
				const recordHashes = async (hashes: Record<string, string>): Promise<void> => {
					if (snapshotDir) {
						await recordSnapshotWrittenFiles(this.deps.vault, snapshotDir, hashes, this.deps.isDisposed);
					}
				};
				const knownHashes: Record<string, string> = {};
				for (const op of localMutationOps) {
					const resolution = resolvedActions.get(op.path);
					const moved =
						op.kind === 'pull-rename' && op.previousPath ? ctx.localPrepared[op.previousPath] : undefined;
					if (resolution?.kind === 'write-bytes') {
						knownHashes[op.path] = await gitBlobSha1Hex(resolution.localBytes);
					} else if (moved) {
						knownHashes[op.path] = moved.rawSha;
					}
				}
				await recordHashes(knownHashes);

				/** Moving the last file out of a folder leaves the folder, which would block a file of that name. */
				const trashEmptyFolder = async (vaultPath: string): Promise<void> => {
					// Most file systems ignore case, so a folder `Todo` blocks a file `todo` as well.
					const siblings = this.deps.vault.listSubfolders?.(getParentDirectory(vaultPath)) ?? [vaultPath];
					for (const folder of siblings) {
						if (
							folder.toLowerCase() === vaultPath.toLowerCase() &&
							this.deps.vault.folderExists(folder) &&
							this.deps.vault.listFilesUnder(folder).length === 0
						) {
							await this.deps.vault.trashFile(folder);
						}
					}
				};

				/** Returns `null` once the host's request limit is reached; the next sync continues from there. */
				const downloadOrDefer = async (
					path: string,
					info: { sha: string; fullRemotePath: string },
				): Promise<Uint8Array | null> => {
					if (deferredDownloads.length === 0) {
						try {
							return await provider.readBlob(target.owner, target.repo, info.sha, info.fullRemotePath);
						} catch (error) {
							if (!(error instanceof ForgeHttpError) || !error.isRateLimit) {
								throw error;
							}
						}
					}
					deferredDownloads.push(path);
					return null;
				};

				for (const op of localMutationOps) {
					ensureNotDisposed();
					if (hasMappedFolderMovedOrVanished() || isMappingRemoved()) {
						skippedMidSyncConflicts.push(op.path);
						await this.appendLog(
							'warn',
							this.t('logFolderMoved', { path: op.path, folder: mapping.localFolder }),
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
								this.t('logLocalChanged', { path: op.path }),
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
							if (resolution.pushBytes === null) {
								if (ctx.remoteByRelativePath[op.path]) {
									const remoteSha = ctx.remoteByRelativePath[op.path]?.sha ?? '';
									const { outboundSha } = await computeOutboundPayloadForLocal(
										op.path,
										resolution.localBytes,
										mapping,
										this.transformOptions(mapping, op.path, ctx.publishedPaths),
									);
									nextTrackedFiles[op.path] = {
										path: op.path,
										localBlobSha: outboundSha,
										remoteBlobSha: remoteSha,
										baseBlobSha: remoteSha,
										lastSyncedAt: this.now().toISOString(),
										encrypted: mapping.encryption.enabled && !plaintextRemotePaths.has(op.path),
										localRawKey: `${writtenSha}:${ctx.renderKey}`,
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
								this.t('logLocalChanged', { path: op.path }),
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
								this.t('logLocalChanged', { path: op.path }),
								mapping.id,
								target.id,
							);
							continue;
						}
						const renamedInfo = ctx.remoteByRelativePath[op.path];
						if (mapping.encryption.enabled && renamedInfo) {
							// The path is bound into the envelope: make sure the file is readable under its new name.
							const renamedBytes = await downloadOrDefer(op.path, renamedInfo);
							if (renamedBytes === null) {
								continue;
							}
							await this.openRemoteBlob(
								renamedBytes,
								op.path,
								mapping,
								passphrase,
								trackedBefore(op.previousPath),
							);
							if (!isEncryptedEnvelope(renamedBytes)) {
								plaintextRemotePaths.add(op.path);
							}
							ensureNotDisposed();
						}
						if (this.deps.vault.fileExists(prevVaultPath)) {
							ensureNotDisposed();
							await trashEmptyFolder(destVaultPath);
							await this.deps.vault.renameFile(prevVaultPath, destVaultPath);
							localFolderSeen = true;
						} else {
							const remoteInfo = ctx.remoteByRelativePath[op.path];
							if (!remoteInfo) {
								continue;
							}
							const rawBytes = await downloadOrDefer(op.path, remoteInfo);
							if (rawBytes === null) {
								continue;
							}
							let bytes = await this.openRemoteBlob(
								rawBytes,
								op.path,
								mapping,
								passphrase,
								trackedBefore(op.previousPath),
							);
							if (mapping.transformProfile !== 'none') {
								const decoded = tryDecodeStrictUtf8Text(bytes);
								if (decoded !== null) {
									const reversed = transformMarkdownInbound(
										decoded,
										this.transformOptions(mapping, op.path, ctx.publishedPaths),
									);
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
									this.t('logLocalChanged', { path: op.path }),
									mapping.id,
									target.id,
								);
								continue;
							}
							ensureNotDisposed();
							await recordHashes({ [op.path]: await gitBlobSha1Hex(bytes) });
							await trashEmptyFolder(destVaultPath);
							await this.deps.vault.writeBinary(destVaultPath, bytes);
							localFolderSeen = true;
						}
						delete nextTrackedFiles[op.previousPath];
						const remoteSha = ctx.remoteByRelativePath[op.path]?.sha ?? '';
						const localAfterBytes = await this.deps.vault.readBinary(destVaultPath);
						const writtenSha = await gitBlobSha1Hex(localAfterBytes);
						if (writtenSha !== knownHashes[op.path]) {
							// Obsidian updated links in the note while renaming it.
							await recordHashes({ [op.path]: writtenSha });
						}
						const { outboundSha } = await computeOutboundPayloadForLocal(
							op.path,
							localAfterBytes,
							mapping,
							this.transformOptions(mapping, op.path, ctx.publishedPaths),
						);
						nextTrackedFiles[op.path] = {
							path: op.path,
							localBlobSha: outboundSha,
							remoteBlobSha: remoteSha,
							baseBlobSha: remoteSha,
							lastSyncedAt: this.now().toISOString(),
							encrypted: mapping.encryption.enabled && !plaintextRemotePaths.has(op.path),
							localRawKey: `${writtenSha}:${ctx.renderKey}`,
						};
						appliedPulls += 1;
						continue;
					}

					if (await hasLocalChangedMidSync(op.path, destVaultPath)) {
						skippedMidSyncConflicts.push(op.path);
						await this.appendLog(
							'warn',
							this.t('logLocalChanged', { path: op.path }),
							mapping.id,
							target.id,
						);
						continue;
					}

					const remoteInfo = ctx.remoteByRelativePath[op.path];
					if (!remoteInfo) continue;
					const rawBytes = await downloadOrDefer(op.path, remoteInfo);
					if (rawBytes === null) {
						continue;
					}
					const heldKey = this.heldKeyForBlob(
						mapping,
						rawBytes,
						remoteInfo.sha,
						targetStateBefore?.files[op.path],
					);
					if (heldKey !== null) {
						heldRemoteFiles.set(op.path, heldKey);
						continue;
					}
					let bytes = await this.openRemoteBlob(rawBytes, op.path, mapping, passphrase, trackedBefore(op.path));
					if (mapping.transformProfile !== 'none') {
						const decoded = tryDecodeStrictUtf8Text(bytes);
						if (decoded !== null) {
							const reversed = transformMarkdownInbound(
								decoded,
								this.transformOptions(mapping, op.path, ctx.publishedPaths),
							);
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
							this.t('logLocalChanged', { path: op.path }),
							mapping.id,
							target.id,
						);
						continue;
					}
					ensureNotDisposed();
					const writtenSha = await gitBlobSha1Hex(bytes);
					await recordHashes({ [op.path]: writtenSha });
					await trashEmptyFolder(destVaultPath);
					await this.deps.vault.writeBinary(destVaultPath, bytes);
					localFolderSeen = true;
					const { outboundSha } = await computeOutboundPayloadForLocal(
						op.path,
						bytes,
						mapping,
						this.transformOptions(mapping, op.path, ctx.publishedPaths),
					);
					nextTrackedFiles[op.path] = {
						path: op.path,
						localBlobSha: outboundSha,
						remoteBlobSha: remoteInfo.sha,
						baseBlobSha: remoteInfo.sha,
						lastSyncedAt: this.now().toISOString(),
						encrypted: mapping.encryption.enabled && isEncryptedEnvelope(rawBytes),
						localRawKey: `${writtenSha}:${ctx.renderKey}`,
					};
					appliedPulls += 1;
				}
			}

			// Record deterministic Git blob SHAs from the exact committed payloads (avoids branch-head race).
			const skippedMidSyncSet = new Set([...skippedMidSyncConflicts, ...deferredDownloads]);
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
					nextTrackedFiles[relPath] = trackUpload(relPath, shas);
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
					? Array.from(new Set([...prevOwnShas, newCommitSha])).slice(-MAX_OWN_COMMIT_SHAS)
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
					[target.id]: applySyncMarkers({
						...(targetStateBefore?.heldRemoteFiles
							? { heldRemoteFiles: targetStateBefore.heldRemoteFiles }
							: {}),
						targetId: target.id,
						lastCommitSha: trackedCommitSha,
						lastSyncedAt: this.now().toISOString(),
						lastError: null,
						files: nextTrackedFiles,
						...(nextOwnCommitShas.length > 0 ? { ownCommitShas: nextOwnCommitShas } : {}),
						...(Object.keys(nextDraftBranches).length > 0 ? { draftBranches: nextDraftBranches } : {}),
						...(nextPendingPrBranches.length > 0 ? { pendingPrBranches: nextPendingPrBranches } : {}),
					}),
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
						this.t('logBackupCleanup', {
							error: pruneError instanceof Error ? pruneError.message : String(pruneError),
						}),
						mapping.id,
						target.id,
					);
				} catch {
					// Ignore post-checkpoint log persistence errors.
				}
			}

			const writtenPaths = new Set(localMutationOps.map((op) => op.path));
			const mergedFiles = Array.from(resolvedActions).filter(
				([path, resolution]) =>
					writtenPaths.has(path) || (resolution.kind === 'write-bytes' && resolution.pushBytes !== null),
			).length;
			const doneMsg = withHeldNotice(
				this.t(skippedMidSyncConflicts.length > 0 ? 'syncDoneWithSkips' : 'syncDone', {
					repo: `${target.owner}/${target.repo}`,
					pushed: commitChanges.length,
					pulled: appliedPulls,
					merged: mergedFiles,
					skipped: skippedMidSyncConflicts.length,
				}),
			);
			const summaryMsg =
				deferredDownloads.length > 0
					? this.t('syncDownloadsDeferred', { message: doneMsg, count: deferredDownloads.length })
					: doneMsg;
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
				mergedFiles,
				conflicts: skippedMidSyncConflicts,
				secretFindings: [],
				snapshotDir,
				message: summaryMsg,
				unusedResolutions: [
					...unusedResolutions(),
					// The file changed while the sync was running. Unless the text went to the host, it is nowhere.
					...skippedMidSyncConflicts.filter((path) => {
						const action = resolvedActions.get(path);
						return usedResolutions.has(path) && action?.kind === 'write-bytes' && action.pushBytes === null;
					}),
				],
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
							this.t('logRestoreSkipped', { backup: journal.snapshotDir, folder: mapping.localFolder }),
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
								this.locale(),
							);
						} catch (rollbackError) {
							rollbackErrorMsg =
								rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
							await this.appendLog(
								'error',
								this.t('logRestoreFailed', { backup: journal.snapshotDir, error: rollbackErrorMsg }),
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
				? this.t('syncRollbackSkipped', {
						error: errMsg,
						folder: mapping.localFolder,
						backup: rolledBackSnapshotDir ?? '',
					})
				: rollbackErrorMsg
					? this.t('syncRollbackFailed', {
							error: errMsg,
							reason: rollbackErrorMsg,
							backup: rolledBackSnapshotDir ?? '',
						})
					: errMsg;
			const latestData = this.deps.getPersistedData();
			const existingState = latestData.targetStates[target.id] ?? {
				targetId: target.id,
				lastCommitSha: null,
				lastSyncedAt: null,
				lastError: null,
				files: {},
				localFolder: mapping.localFolder,
			};
			await this.deps.savePersistedData({
				...latestData,
				activeJournal: null,
				targetStates: {
					...latestData.targetStates,
					[target.id]: {
						...existingState,
						files: { ...existingState.files, ...refreshedBaselines },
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

	async recoverPendingJournal(): Promise<{
		recovery: JournalRecoveryAction;
		restoredFiles: number;
		/** Set when the backup could not be restored; the files are still in `snapshotDir`. */
		failure?: { message: string; snapshotDir: string };
	} | null> {
		if (this.deps.isDisposed?.()) {
			return null;
		}
		const data = this.deps.getPersistedData();
		const active = data.activeJournal;
		if (!active) {
			return null;
		}
		let recovery = recoverFromJournal(active, this.now().toISOString());
		let restoredFiles = 0;
		let failure: { message: string; snapshotDir: string } | undefined;

		if (recovery.action === 'restore-snapshot' && active.snapshotDir) {
			if (this.deps.isDisposed?.()) {
				return null;
			}
			const mapping = data.settings.mappings.find((m) => m.id === active.mappingId);
			if (mapping) {
				const isFolderMissing =
					mapping.localFolder !== '' && !this.deps.vault.folderExists(mapping.localFolder);
				if (isFolderMissing && !hasSnapshotFiles(this.deps.vault, active.snapshotDir)) {
					// The sync was about to create the folder with its first download, so nothing was lost.
					recovery = {
						...recovery,
						action: active.newCommitSha ? 'keep-remote-commit' : 'discard-uncommitted',
					};
				} else if (isFolderMissing) {
					failure = {
						message: this.t('recoveryFolderMissing', { folder: mapping.localFolder }),
						snapshotDir: active.snapshotDir,
					};
					await this.appendLog(
						'warn',
						this.t('logRestoreSkipped', { backup: active.snapshotDir, folder: mapping.localFolder }),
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
							this.locale(),
						);
					} catch (restoreError) {
						if (this.deps.isDisposed?.()) {
							return null;
						}
						const msg = restoreError instanceof Error ? restoreError.message : String(restoreError);
						failure = { message: msg, snapshotDir: active.snapshotDir };
						await this.appendLog(
							'error',
							this.t('logRestoreFailed', { backup: active.snapshotDir, error: msg }),
							active.mappingId,
							active.targetId,
						);
					}
				}
			} else {
				failure = { message: this.t('recoveryMappingMissing'), snapshotDir: active.snapshotDir };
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
			failure
				? this.t('noticeRecoveryFailed', { error: failure.message, backup: failure.snapshotDir })
				: this.t('noticeRecovered', {
						action: this.t(RECOVERY_ACTION_KEYS[recovery.action]),
						count: restoredFiles,
					}),
			active.mappingId,
			active.targetId,
		);

		return { recovery, restoredFiles, ...(failure ? { failure } : {}) };
	}

	/** Versions of a note, newest first, including those from before it was renamed. */
	async loadNoteHistory(
		mapping: FolderMapping,
		target: MappingTarget,
		vaultFilePath: string,
		cursor?: NoteHistoryCursor,
	): Promise<NoteHistoryPage> {
		const relPath = stripPrefix(normalizePosixPath(vaultFilePath), mapping.localFolder);
		if (!relPath) {
			return { entries: [], next: null };
		}
		const remotePath = joinPosixPath(target.remotePath, relPath);
		return this.loadHistoryPage(mapping, target, cursor ?? { remotePath, ref: target.branch, page: 1 });
	}

	private async loadHistoryPage(
		mapping: FolderMapping,
		target: MappingTarget,
		cursor: NoteHistoryCursor,
	): Promise<NoteHistoryPage> {
		return loadNoteHistoryPage(
			{
				provider: await this.deps.getProvider(target.accountId),
				owner: target.owner,
				repo: target.repo,
				remoteFolder: target.remotePath,
				isEncrypted: mapping.encryption.enabled,
				commitMessageTemplate: this.deps.getPersistedData().settings.commitMessageTemplate,
				readContent: (commitSha, remotePath) =>
					this.readRevisionBytesOrNull(mapping, target, commitSha, remotePath),
			},
			cursor,
		);
	}

	/** Files that were deleted on the host, or in the vault since the last sync. */
	async findDeletedNotes(
		mapping: FolderMapping,
		target: MappingTarget,
		options: Pick<DeletedNotesQuery, 'onProgress' | 'isCancelled'> = {},
	): Promise<DeletedNotesResult> {
		const { vault } = this.deps;
		const localFolder = normalizePosixPath(mapping.localFolder);
		if (localFolder && !vault.folderExists(localFolder)) {
			throw new Error(this.t('deletedFolderMissing', { folder: localFolder }));
		}
		const { settings, targetStates } = this.deps.getPersistedData();
		const configDir = this.configDir();
		const ignoreFilePath = joinPosixPath(localFolder, IGNORE_FILE_NAME);
		const localExcludes = vault.fileExists(ignoreFilePath)
			? parseIgnoreFile(tryDecodeStrictUtf8Text(await vault.readBinary(ignoreFilePath)) ?? '')
			: [];
		// Obsidian composes Unicode names, and most file systems ignore case.
		const toComparable = (path: string): string => path.normalize('NFC').toLowerCase();
		const localFiles = vault.listFilesUnder(localFolder);
		const localPaths = new Set(localFiles.map((entry) => toComparable(entry.path)));
		const syncedFiles = this.usableTargetState(targetStates[target.id], mapping)?.files ?? {};
		const wasSynced = (path: string): boolean => Object.prototype.hasOwnProperty.call(syncedFiles, path);
		return findDeletedNotes({
			provider: await this.deps.getProvider(target.accountId),
			owner: target.owner,
			repo: target.repo,
			branch: target.branch,
			remoteFolder: target.remotePath,
			commitMessageTemplate: settings.commitMessageTemplate,
			isRestorable: (path) => {
				const vaultPath = joinPosixPath(localFolder, path);
				return (
					!localPaths.has(toComparable(vaultPath)) &&
					!isPathExcludedByLayers(path, settings.globalExcludes, localExcludes, configDir) &&
					!isPathExcludedByLayers(vaultPath, settings.globalExcludes, [], configDir)
				);
			},
			wasSynced,
			newLocalFiles: localFiles.flatMap((entry) => {
				const path = stripPrefix(entry.path, localFolder);
				return path && !wasSynced(path) ? [{ path, size: entry.size }] : [];
			}),
			readLocalFile: (path) => vault.readBinary(joinPosixPath(localFolder, path)),
			readContent: (commitSha, remotePath) => this.readRevisionBytesOrNull(mapping, target, commitSha, remotePath),
			isEncrypted: mapping.encryption.enabled,
			...options,
		});
	}

	/** Versions of a deleted note, newest first. The commit that deleted it is left out. */
	async loadDeletedNoteHistory(
		mapping: FolderMapping,
		target: MappingTarget,
		note: DeletedNote,
		cursor?: NoteHistoryCursor,
	): Promise<NoteHistoryPage> {
		if (cursor) {
			return this.loadHistoryPage(mapping, target, cursor);
		}
		const { remotePath, deletedIn, lastSeenIn } = note;
		if (deletedIn) {
			return this.loadHistoryPage(mapping, target, { remotePath, ref: deletedIn.sha, page: 1, skipSha: deletedIn.sha });
		}
		const provider = await this.deps.getProvider(target.accountId);
		const [latest] = await provider.listFileHistory(target.owner, target.repo, target.branch, remotePath, 1);
		if (!latest && lastSeenIn) {
			return this.loadHistoryPage(mapping, target, { remotePath, ref: lastSeenIn.sha, page: 1 });
		}
		// The commit that deleted or renamed the note is listed too, but it has no version to show.
		const isDeletion = latest !== undefined && !(await this.existsOnHost(target, latest.sha, remotePath));
		return this.loadHistoryPage(mapping, target, {
			remotePath,
			ref: target.branch,
			page: 1,
			...(isDeletion ? { skipSha: latest.sha } : {}),
		});
	}

	/**
	 * Writes a deleted note back into the vault and returns its path there. Without a `version`, the last one is
	 * used.
	 */
	async restoreDeletedNote(
		mapping: FolderMapping,
		target: MappingTarget,
		note: DeletedNote,
		version?: { sha: string; remotePath: string },
	): Promise<string> {
		const { vault } = this.deps;
		const vaultPath = joinPosixPath(mapping.localFolder, note.path);
		const ensureMissing = (): void => {
			this.ensureCanRestore(mapping);
			if (vault.fileExists(vaultPath)) {
				throw new Error(this.t('deletedNoteExists', { path: vaultPath }));
			}
		};
		const restore = async (sha: string, remotePath: string): Promise<string> => {
			const bytes = await this.readRevisionBytes(mapping, target, sha, remotePath);
			// Another device can have deleted the note on the host since the search.
			const isOnHost = note.isPending === true && (await this.existsOnHost(target, target.branch, note.remotePath));
			// A sync or the user can have created the file during the download.
			ensureMissing();
			await vault.writeBinary(vaultPath, bytes);
			await this.forgetDeletion(vaultPath, target, isOnHost);
			return vaultPath;
		};
		ensureMissing();
		if (version) {
			return restore(version.sha, version.remotePath);
		}
		const { deletedIn, lastSeenIn, remotePath } = note;
		const provider = await this.deps.getProvider(target.accountId);
		const versions = await provider.listFileHistory(
			target.owner,
			target.repo,
			deletedIn?.sha ?? target.branch,
			remotePath,
			3,
		);
		const shas = versions.map((entry) => entry.sha).filter((sha) => sha !== deletedIn?.sha);
		for (const sha of lastSeenIn ? [...shas, lastSeenIn.sha] : shas) {
			try {
				return await restore(sha, remotePath);
			} catch (error: unknown) {
				// The newest commit can be the one that deleted the note.
				if (!(error instanceof UnreadableRevisionError && error.isMissing)) {
					throw error;
				}
			}
		}
		throw new Error(this.t('deletedNoteUnreadable', { path: vaultPath }));
	}

	private async existsOnHost(target: MappingTarget, ref: string, remotePath: string): Promise<boolean> {
		const provider = await this.deps.getProvider(target.accountId);
		try {
			await provider.readFileAtCommit(target.owner, target.repo, ref, remotePath);
			return true;
		} catch (error: unknown) {
			if (error instanceof ForgeHttpError && error.status === 404) {
				return false;
			}
			throw error;
		}
	}

	/**
	 * Makes the next sync treat a restored note as new. If it still counted as synced, a deletion on the host that
	 * did not arrive here yet would move it to the trash again.
	 */
	private async forgetDeletion(vaultPath: string, target: MappingTarget, isOnHost: boolean): Promise<void> {
		const data = this.deps.getPersistedData();
		const targetStates = { ...data.targetStates };
		let isChanged = false;
		// A mapping for the whole vault or for an outer folder syncs the note too.
		for (const { localFolder, targets } of data.settings.mappings) {
			const path = stripPrefix(vaultPath, localFolder);
			for (const { id } of path ? targets : []) {
				const state = targetStates[id];
				if (!path || !state || (id === target.id && isOnHost) || !Object.keys(state.files).includes(path)) {
					continue;
				}
				const files = { ...state.files };
				delete files[path];
				targetStates[id] = { ...state, files };
				isChanged = true;
			}
		}
		if (isChanged) {
			await this.deps.savePersistedData({ ...data, targetStates });
		}
	}

	private async readRevisionBytesOrNull(
		mapping: FolderMapping,
		target: MappingTarget,
		commitSha: string,
		remotePath: string,
	): Promise<Uint8Array | null> {
		try {
			return await this.readRevisionBytes(mapping, target, commitSha, remotePath);
		} catch (error: unknown) {
			if (error instanceof UnreadableRevisionError) {
				return null;
			}
			throw error;
		}
	}

	private async readRevisionBytes(
		mapping: FolderMapping,
		target: MappingTarget,
		commitSha: string,
		remotePath: string,
	): Promise<Uint8Array> {
		const relPath = stripPrefix(remotePath, target.remotePath);
		if (!relPath) {
			throw new Error(this.t('errVaultFileMissing', { path: remotePath }));
		}
		const provider = await this.deps.getProvider(target.accountId);
		const passphrase = await this.resolveE2eePassphrase(mapping);

		let rawBytes: Uint8Array;
		try {
			rawBytes = await provider.readFileAtCommit(target.owner, target.repo, commitSha, remotePath);
		} catch (error: unknown) {
			if (error instanceof ForgeHttpError && error.status === 404) {
				throw new UnreadableRevisionError(this.t('historyRevisionMissing'), true);
			}
			throw error;
		}
		if (isLfsPointer(rawBytes)) {
			throw new UnreadableRevisionError(this.t('historyRevisionLfs'));
		}
		if (!mapping.encryption.enabled && isEncryptedEnvelope(rawBytes)) {
			throw new UnreadableRevisionError(this.t('historyRevisionEncrypted', { mapping: mapping.label }));
		}
		// Revisions from before encryption was turned on are plaintext.
		let bytes = rawBytes;
		if (isEncryptedEnvelope(rawBytes)) {
			try {
				bytes = await this.decryptRemoteBlobStrict(rawBytes, relPath, mapping, passphrase);
			} catch {
				throw new UnreadableRevisionError(this.t('historyRevisionEncrypted', { mapping: mapping.label }));
			}
		}
		if (mapping.transformProfile !== 'none') {
			const decoded = tryDecodeStrictUtf8Text(bytes);
			if (decoded !== null) {
				const reversed = transformMarkdownInbound(decoded, this.transformOptions(mapping, relPath));
				if (reversed !== decoded) {
					bytes = utf8ToBytes(reversed);
				}
			}
		}
		return bytes;
	}

	/** The note as a downloaded revision would show it, so a comparison lists only real edits. */
	normalizeForHistory(mapping: FolderMapping, vaultFilePath: string, text: string): string {
		const relPath = stripPrefix(normalizePosixPath(vaultFilePath), mapping.localFolder);
		return relPath ? expandAssetEmbeds(text, this.transformOptions(mapping, relPath)) : text;
	}

	/** Text of a file at a commit, or `null` if it is not a text file. */
	async readNoteRevisionText(
		mapping: FolderMapping,
		target: MappingTarget,
		commitSha: string,
		remotePath: string,
	): Promise<string | null> {
		const bytes = await this.readRevisionBytes(mapping, target, commitSha, remotePath);
		return tryDecodeStrictUtf8Text(bytes) ?? (/\.md$/i.test(remotePath) ? bytesToUtf8(bytes) : null);
	}

	private ensureCanRestore(mapping: FolderMapping): void {
		if (this.deps.isDisposed?.()) {
			throw new Error('GitWeave restore aborted because the plugin instance was unloaded.');
		}
		const folder = normalizePosixPath(mapping.localFolder);
		if (folder && !this.deps.vault.folderExists(folder)) {
			throw new Error(this.t('recoveryFolderMissing', { folder }));
		}
	}

	async restoreNoteRevision(
		mapping: FolderMapping,
		target: MappingTarget,
		commitSha: string,
		vaultFilePath: string,
		saveAsCopy = false,
		/** Path of the note in the repository at that commit, if it had another name then. */
		revisionRemotePath?: string,
	): Promise<{ targetPath: string; snapshotDir: string | null }> {
		this.ensureCanRestore(mapping);
		const cleanPath = normalizePosixPath(vaultFilePath);
		const relPath = stripPrefix(cleanPath, mapping.localFolder);
		if (!relPath) {
			throw new Error(this.t('errVaultFileMissing', { path: vaultFilePath }));
		}
		const contentBytes = await this.readRevisionBytes(
			mapping,
			target,
			commitSha,
			revisionRemotePath ?? joinPosixPath(target.remotePath, relPath),
		);
		this.ensureCanRestore(mapping);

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
			this.ensureCanRestore(mapping);
			await this.deps.vault.writeBinary(copyPath, contentBytes);
			return { targetPath: copyPath, snapshotDir: null };
		}

		// A deleted note has no current version to back up.
		const snapshotDir = this.deps.vault.fileExists(cleanPath)
			? await createPreApplySnapshot(
					this.deps.vault,
					`restore-${commitSha.slice(0, 7)}`,
					mapping.localFolder,
					[relPath],
					this.now().toISOString(),
					this.deps.isDisposed,
				)
			: null;
		this.ensureCanRestore(mapping);
		await this.deps.vault.writeBinary(cleanPath, contentBytes);
		return { targetPath: cleanPath, snapshotDir };
	}
}
