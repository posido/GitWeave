import type {
	DryRunPlan,
	LocalePreference,
	PlannedOperation,
	PrivacyGateConfig,
	SecretFinding,
	SyncDirection,
	TrackedFileState,
} from '../types';
import { translate, type TranslationKey } from '../i18n';
import { evaluatePrivacyGate } from '../privacy/frontmatter-gate';
import { scanForSecrets, withOriginalLines } from '../privacy/secret-scanner';
import { hashTextDual32Hex } from '../util/encoding';
import { isSafeRelativePath, normalizePosixPath } from '../util/paths';

export interface LocalFileSnapshot {
	path: string;
	sha: string;
	byteLength: number;
	textContent?: string;
	/** Optional fallback text decoded from non-UTF-8 text-like files strictly for secret scanning. */
	secretScanText?: string;
	hasLossyOutboundTransform?: boolean;
}

export interface RemoteFileSnapshot {
	path: string;
	sha: string;
	byteLength: number;
}

export interface ReconcileInput {
	mappingId: string;
	targetId: string;
	targetLabel: string;
	direction: SyncDirection;
	localFolderExists: boolean;
	baseCommitSha: string | null;
	remoteCommitSha: string | null;
	baseFiles: Record<string, TrackedFileState>;
	localFiles: Record<string, LocalFileSnapshot>;
	remoteFiles: Record<string, RemoteFileSnapshot>;
	stagedPaths?: ReadonlySet<string> | null;
	privacyGate: PrivacyGateConfig;
	allowSecretsOverride?: boolean;
	approvedSecretFingerprints?: ReadonlySet<string>;
	/** Approval keys of findings that the user allowed for good. */
	approvedSecretKeys?: ReadonlySet<string>;
	/** Language of the reasons shown in the plan. Defaults to English. */
	locale?: LocalePreference;
}

type Translate = (key: TranslationKey, vars?: Record<string, string | number>) => string;

/** The privacy gate reports fixed English reasons; show them in the interface language. */
function translateGateReason(reason: string, t: Translate): string {
	if (reason === 'Excluded because frontmatter could not be parsed safely') {
		return t('planGateUnparsable');
	}
	if (reason === 'Skipped because frontmatter "publish: true" is required') {
		return t('planGatePublishRequired');
	}
	if (reason === 'Unclosed or ambiguous private block marker detected') {
		return t('planGateOpenPrivateBlock');
	}
	if (reason === 'Excluded because the frontmatter does not start with "---" in the first line') {
		return t('planGateDamagedFrontmatter');
	}
	const unclear = /^Excluded because frontmatter "([\s\S]*)" is not set to "false"$/.exec(reason);
	if (unclear) {
		return t('planGateUnclearPrivate', { entry: unclear[1] ?? '' });
	}
	const duplicate = /^Excluded because frontmatter contains conflicting duplicate "([\s\S]*)" keys$/.exec(reason);
	if (duplicate) {
		return t('planGateDuplicateKey', { key: duplicate[1] ?? '' });
	}
	const complex = /^Excluded because frontmatter "([\s\S]*)" uses multi-line or tagged YAML syntax/.exec(reason);
	if (complex) {
		return t('planGateComplexKey', { key: complex[1] ?? '' });
	}
	const entry = /^Excluded by frontmatter "([\s\S]*)"$/.exec(reason);
	if (entry) {
		return t('planGateFrontmatter', { entry: entry[1] ?? '' });
	}
	return reason;
}

/**
 * Computes a deterministic, secret-free approval fingerprint binding a secret finding
 * to its path, rule, line, redacted preview, and the full outbound content hash so
 * "Override once" never silently approves unseen or newly added secrets.
 */
export function computeSecretFindingFingerprint(
	path: string,
	finding: Pick<SecretFinding, 'ruleId' | 'line' | 'redactedPreview'>,
	transformedText: string,
): string {
	const contentHash = hashTextDual32Hex(transformedText);
	return `${path}\0${finding.ruleId}\0${finding.line}\0${finding.redactedPreview}\0${contentHash}`;
}

function emptySummary(): DryRunPlan['summary'] {
	return {
		pushCreates: 0,
		pushUpdates: 0,
		pushDeletes: 0,
		pushRenames: 0,
		pullCreates: 0,
		pullUpdates: 0,
		pullDeletes: 0,
		pullRenames: 0,
		merges: 0,
		conflicts: 0,
		excludedByGate: 0,
		blockedBySecret: 0,
		unstagedSkips: 0,
		unchanged: 0,
	};
}

export function computePlanSummary(operations: readonly PlannedOperation[]): DryRunPlan['summary'] {
	const summary = emptySummary();
	for (const op of operations) {
		switch (op.kind) {
			case 'push-create':
				summary.pushCreates += 1;
				break;
			case 'push-update':
				summary.pushUpdates += 1;
				break;
			case 'push-delete':
				summary.pushDeletes += 1;
				break;
			case 'push-rename':
				summary.pushRenames += 1;
				break;
			case 'pull-create':
				summary.pullCreates += 1;
				break;
			case 'pull-update':
				summary.pullUpdates += 1;
				break;
			case 'pull-delete':
				summary.pullDeletes += 1;
				break;
			case 'pull-rename':
				summary.pullRenames += 1;
				break;
			case 'three-way-merge':
				summary.merges += 1;
				break;
			case 'conflict':
				summary.conflicts += 1;
				break;
			case 'excluded-by-gate':
				summary.excludedByGate += 1;
				break;
			case 'blocked-by-secret':
				summary.blockedBySecret += 1;
				break;
			case 'unstaged-skip':
				summary.unstagedSkips += 1;
				break;
			case 'unchanged':
				summary.unchanged += 1;
				break;
		}
	}
	return summary;
}

/** `todo/a.md` and `todo` cannot be renamed into each other: one needs a folder where the other is a file. */
function isNestedPath(a: string, b: string): boolean {
	return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function detectRenames(operations: PlannedOperation[]): PlannedOperation[] {
	const pushDeletesBySha = new Map<string, PlannedOperation[]>();
	const pullDeletesBySha = new Map<string, PlannedOperation[]>();

	for (const op of operations) {
		if (op.kind === 'push-delete' && op.baseSha && op.remoteSha === op.baseSha) {
			const list = pushDeletesBySha.get(op.baseSha) ?? [];
			list.push(op);
			pushDeletesBySha.set(op.baseSha, list);
		} else if (op.kind === 'pull-delete' && op.baseSha && op.localSha === op.baseSha) {
			const list = pullDeletesBySha.get(op.baseSha) ?? [];
			list.push(op);
			pullDeletesBySha.set(op.baseSha, list);
		}
	}

	const consumedDeletes = new Set<PlannedOperation>();
	const result: PlannedOperation[] = [];

	for (const op of operations) {
		if (op.kind === 'push-create' && op.localSha) {
			const candidates = pushDeletesBySha.get(op.localSha);
			const matchedDelete = candidates?.find((del) => !consumedDeletes.has(del) && !isNestedPath(del.path, op.path));
			if (matchedDelete) {
				consumedDeletes.add(matchedDelete);
				result.push({
					...op,
					kind: 'push-rename',
					previousPath: matchedDelete.path,
					baseSha: matchedDelete.baseSha,
				});
				continue;
			}
		}
		if (op.kind === 'pull-create' && op.remoteSha) {
			const candidates = pullDeletesBySha.get(op.remoteSha);
			const matchedDelete = candidates?.find((del) => !consumedDeletes.has(del) && !isNestedPath(del.path, op.path));
			if (matchedDelete) {
				consumedDeletes.add(matchedDelete);
				result.push({
					...op,
					kind: 'pull-rename',
					previousPath: matchedDelete.path,
					baseSha: matchedDelete.baseSha,
				});
				continue;
			}
		}
		result.push(op);
	}

	return result.filter((op) => !consumedDeletes.has(op));
}

/**
 * Pure deterministic 3-tree sync reconciler.
 * Guarantees:
 * 1. Missing mapped local folder with existing base history aborts instead of wiping remote.
 * 2. Unsafe raw paths (leading '/', '..', control chars, reserved Windows names) abort before normalization.
 * 3. In bidirectional sync, concurrent divergent edits never emit silent overwrites (always three-way-merge or conflict); one-way push-only and pull-only mappings disclose divergent replacements via operation reasons.
 * 4. push-only never emits pull operations; pull-only never emits push operations.
 * 5. Files failing privacy gate or staged secret guard never enter outbound push operations.
 */
export function planSync(input: ReconcileInput): DryRunPlan {
	const t: Translate = (key, vars) => translate(input.locale ?? 'en', key, vars);
	const trackedCount = Object.keys(input.baseFiles).length;
	const localCount = Object.keys(input.localFiles).length;

	if (!input.localFolderExists && trackedCount > 0 && localCount === 0 && input.direction !== 'pull-only') {
		return {
			mappingId: input.mappingId,
			targetId: input.targetId,
			targetLabel: input.targetLabel,
			baseCommitSha: input.baseCommitSha,
			remoteCommitSha: input.remoteCommitSha,
			operations: [],
			secretFindings: [],
			aborted: {
				code: 'MISSING_LOCAL_FOLDER',
				message: t('planMissingFolder'),
			},
			summary: emptySummary(),
		};
	}

	// Validate raw keys BEFORE normalizing so unsafe paths like '/etc/passwd' are rejected cleanly.
	const baseMap = new Map<string, TrackedFileState>();
	const localMap = new Map<string, LocalFileSnapshot>();
	const remoteMap = new Map<string, RemoteFileSnapshot>();
	const allPaths = new Set<string>();

	const rejectInvalid = (rawPath: string): DryRunPlan => ({
		mappingId: input.mappingId,
		targetId: input.targetId,
		targetLabel: input.targetLabel,
		baseCommitSha: input.baseCommitSha,
		remoteCommitSha: input.remoteCommitSha,
		operations: [],
		secretFindings: [],
		aborted: {
			code: 'INVALID_PATH',
			message: t('planUnsafePath', { path: rawPath }),
		},
		summary: emptySummary(),
	});

	for (const [rawKey, value] of Object.entries(input.baseFiles)) {
		if (!isSafeRelativePath(rawKey)) {
			return rejectInvalid(rawKey);
		}
		const clean = normalizePosixPath(rawKey);
		baseMap.set(clean, value);
		allPaths.add(clean);
	}
	for (const [rawKey, value] of Object.entries(input.localFiles)) {
		if (!isSafeRelativePath(rawKey)) {
			return rejectInvalid(rawKey);
		}
		const clean = normalizePosixPath(rawKey);
		localMap.set(clean, value);
		allPaths.add(clean);
	}
	for (const [rawKey, value] of Object.entries(input.remoteFiles)) {
		if (!isSafeRelativePath(rawKey)) {
			return rejectInvalid(rawKey);
		}
		const clean = normalizePosixPath(rawKey);
		remoteMap.set(clean, value);
		allPaths.add(clean);
	}

	const sortedPaths = Array.from(allPaths).sort();
	const rawOperations: PlannedOperation[] = [];
	const allSecretFindings: SecretFinding[] = [];

	const isStaged = (path: string): boolean => {
		if (!input.stagedPaths) {
			return true;
		}
		return input.stagedPaths.has(path);
	};

	const attachRemoteRetentionNote = (
		op: PlannedOperation,
		remote: RemoteFileSnapshot | undefined,
		base: TrackedFileState | undefined,
	): PlannedOperation => {
		if (!remote) {
			return op;
		}
		const reason = (op.reason ?? t('planGateDefault')).replace(/\.$/, '');
		return {
			...op,
			remoteSha: remote.sha,
			...(base ? { baseSha: base.baseBlobSha } : {}),
			reason: t(base ? 'planRemoteCopyRemains' : 'planRemoteTwinExists', { reason }),
		};
	};

	const checkPrivacyOnly = (
		path: string,
		local: LocalFileSnapshot,
	): { excludedOp: PlannedOperation | null; transformedText: string | undefined; strippedBlocks: number } => {
		if (local.textContent === undefined) {
			if (input.privacyGate.enabled && path.toLowerCase().endsWith('.md')) {
				return {
					excludedOp: {
						kind: 'excluded-by-gate',
						path,
						localSha: local.sha,
						byteDelta: 0,
						reason: t('planGateNotUtf8'),
					},
					transformedText: undefined,
					strippedBlocks: 0,
				};
			}
			return { excludedOp: null, transformedText: undefined, strippedBlocks: 0 };
		}
		const gateResult = evaluatePrivacyGate(path, local.textContent, input.privacyGate);
		if (!gateResult.allowed) {
			return {
				excludedOp: {
					kind: 'excluded-by-gate',
					path,
					localSha: local.sha,
					byteDelta: 0,
					reason: gateResult.reason === undefined ? undefined : translateGateReason(gateResult.reason, t),
				},
				transformedText: undefined,
				strippedBlocks: 0,
			};
		}
		return {
			excludedOp: null,
			transformedText: gateResult.transformedContent,
			strippedBlocks: gateResult.strippedBlockCount,
		};
	};

	const checkSecretGuard = (
		path: string,
		local: LocalFileSnapshot,
		transformedText: string | undefined,
		strippedBlocks: number,
	): PlannedOperation | null => {
		const scanText = transformedText ?? local.secretScanText;
		if (
			scanText === undefined ||
			!input.privacyGate.secretScanEnabled ||
			input.allowSecretsOverride
		) {
			return null;
		}
		const rawFindings = scanForSecrets(path, scanText, input.privacyGate.allowedRuleIds, input.approvedSecretKeys);
		const unapproved = rawFindings
			.map((finding) => ({
				...finding,
				fingerprint: computeSecretFindingFingerprint(path, finding, scanText),
			}))
			.filter((finding) => !input.approvedSecretFingerprints?.has(finding.fingerprint));
		if (unapproved.length > 0) {
			const shown = withOriginalLines(unapproved, local.textContent ?? scanText, scanText);
			allSecretFindings.push(...shown);
			return {
				kind: 'blocked-by-secret',
				path,
				localSha: local.sha,
				byteDelta: 0,
				reason: t('planSecretBlocked', { count: unapproved.length }),
				secretFindings: shown,
				strippedBlocks,
			};
		}
		return null;
	};

	/**
	 * The privacy gate decides about uploads. If nobody edited an excluded note since the last sync, changes from
	 * the host still have to arrive. A deletion on the host does not count: the note may be excluded for good and
	 * its old copy cleaned up there.
	 */
	const mergeIntoExcluded = (
		excludedOp: PlannedOperation,
		local: LocalFileSnapshot,
		remote: RemoteFileSnapshot,
		base: TrackedFileState | undefined,
		kind: 'three-way-merge' | 'conflict',
	): PlannedOperation | null =>
		base && local.textContent !== undefined
			? {
					...excludedOp,
					kind,
					remoteSha: remote.sha,
					baseSha: base.baseBlobSha,
					byteDelta: remote.byteLength - local.byteLength,
					reason: t('planGateRemoteChanged', {
						reason: (excludedOp.reason ?? t('planGateDefault')).replace(/\.$/, ''),
					}),
				}
			: null;

	for (const path of sortedPaths) {
		const base = baseMap.get(path);
		const local = localMap.get(path);
		const remote = remoteMap.get(path);

		const baseSha = base?.baseBlobSha ?? null;
		const localSha = local?.sha ?? null;
		const remoteSha = remote?.sha ?? null;

		const localChanged = localSha !== baseSha;
		const remoteChanged = remoteSha !== baseSha;

		if (localSha === remoteSha) {
			if (local && base && input.direction !== 'pull-only') {
				// A changed privacy setting can exclude a note that is already on the host.
				const { excludedOp } = checkPrivacyOnly(path, local);
				if (excludedOp) {
					rawOperations.push(attachRemoteRetentionNote(excludedOp, remote, base));
					continue;
				}
			}
			rawOperations.push({
				kind: 'unchanged',
				path,
				localSha: localSha ?? undefined,
				remoteSha: remoteSha ?? undefined,
				baseSha: baseSha ?? undefined,
				byteDelta: 0,
			});
			continue;
		}

		// Push-only direction
		if (input.direction === 'push-only') {
			if (local && (!remote || localSha !== remoteSha)) {
				const privacy = checkPrivacyOnly(path, local);
				if (privacy.excludedOp) {
					rawOperations.push(attachRemoteRetentionNote(privacy.excludedOp, remote, base));
					continue;
				}
				if (!isStaged(path)) {
					rawOperations.push({
						kind: 'unstaged-skip',
						path,
						localSha: local.sha,
						remoteSha: remoteSha ?? undefined,
						baseSha: baseSha ?? undefined,
						byteDelta: 0,
					});
					continue;
				}
				const secretOp = checkSecretGuard(path, local, privacy.transformedText, privacy.strippedBlocks);
				if (secretOp) {
					rawOperations.push(secretOp);
					continue;
				}
				rawOperations.push({
					kind: remote ? 'push-update' : 'push-create',
					path,
					localSha: local.sha,
					remoteSha: remoteSha ?? undefined,
					baseSha: baseSha ?? undefined,
					byteDelta: local.byteLength - (remote?.byteLength ?? 0),
					strippedBlocks: privacy.strippedBlocks,
					...(remote && remoteChanged
						? {
								reason: localChanged
									? t('planPushOnlyOverwriteDiverged')
									: t('planPushOnlyOverwrite'),
							}
						: {}),
				});
			} else if (!local && base && remote) {
				if (!isStaged(path)) {
					rawOperations.push({
						kind: 'unstaged-skip',
						path,
						remoteSha: remote.sha,
						baseSha: baseSha ?? undefined,
						byteDelta: 0,
					});
					continue;
				}
				rawOperations.push({
					kind: 'push-delete',
					path,
					remoteSha: remote.sha,
					baseSha: baseSha ?? undefined,
					byteDelta: -remote.byteLength,
					...(remoteChanged
						? { reason: t('planPushOnlyDelete') }
						: {}),
				});
			} else {
				rawOperations.push({
					kind: 'unchanged',
					path,
					remoteSha: remoteSha ?? undefined,
					baseSha: baseSha ?? undefined,
					byteDelta: 0,
				});
			}
			continue;
		}

		// Pull-only direction
		if (input.direction === 'pull-only') {
			if (remote && (!local || remoteSha !== localSha)) {
				if (local) {
					const privacy = checkPrivacyOnly(path, local);
					if (privacy.excludedOp) {
						rawOperations.push(
							(!localChanged ? mergeIntoExcluded(privacy.excludedOp, local, remote, base, 'conflict') : null) ??
								attachRemoteRetentionNote(privacy.excludedOp, remote, base),
						);
						continue;
					}
					if (!remoteChanged && base?.localBlobSha === local.sha) {
						rawOperations.push({
							kind: 'unchanged',
							path,
							localSha: local.sha,
							remoteSha: remote.sha,
							baseSha: baseSha ?? undefined,
							byteDelta: 0,
						});
						continue;
					}
					if (privacy.strippedBlocks > 0 || local.hasLossyOutboundTransform) {
						rawOperations.push({
							kind: 'conflict',
							path,
							localSha: local.sha,
							remoteSha: remote.sha,
							baseSha: baseSha ?? undefined,
							byteDelta: remote.byteLength - local.byteLength,
							strippedBlocks: privacy.strippedBlocks > 0 ? privacy.strippedBlocks : undefined,
							reason:
								privacy.strippedBlocks > 0
									? t('planPrivateBlocksRemoteChanged')
									: t('planNativeSyntaxRemoteChanged'),
						});
						continue;
					}
				}
				const localUserModified =
					local !== undefined &&
					(base === undefined || (base.localBlobSha !== local.sha && base.remoteBlobSha !== local.sha));
				rawOperations.push({
					kind: local ? 'pull-update' : 'pull-create',
					path,
					localSha: localSha ?? undefined,
					remoteSha: remote.sha,
					baseSha: baseSha ?? undefined,
					byteDelta: remote.byteLength - (local?.byteLength ?? 0),
					...(local && localUserModified
						? {
								reason: remoteChanged
									? t('planPullOnlyOverwriteChanged')
									: t('planPullOnlyReset'),
							}
						: {}),
				});
			} else if (!remote && base && local) {
				const privacy = checkPrivacyOnly(path, local);
				if (privacy.excludedOp) {
					rawOperations.push(privacy.excludedOp);
					continue;
				}
				if (privacy.strippedBlocks > 0 || local.hasLossyOutboundTransform) {
					rawOperations.push({
						kind: 'conflict',
						path,
						localSha: local.sha,
						baseSha: baseSha ?? undefined,
						byteDelta: -local.byteLength,
						strippedBlocks: privacy.strippedBlocks > 0 ? privacy.strippedBlocks : undefined,
						reason:
							privacy.strippedBlocks > 0
								? t('planPrivateBlocksRemoteDeleted')
								: t('planNativeSyntaxRemoteDeletedPullOnly'),
					});
					continue;
				}
				const localUserModified = base.localBlobSha !== local.sha && base.remoteBlobSha !== local.sha;
				rawOperations.push({
					kind: 'pull-delete',
					path,
					localSha: local.sha,
					baseSha: baseSha ?? undefined,
					byteDelta: -local.byteLength,
					...(localUserModified
						? {
								reason:
									t('planPullOnlyTrash'),
							}
						: {}),
				});
			} else {
				rawOperations.push({
					kind: 'unchanged',
					path,
					localSha: localSha ?? undefined,
					baseSha: baseSha ?? undefined,
					byteDelta: 0,
				});
			}
			continue;
		}

		// Bidirectional 3-tree reconciliation
		if (localChanged && !remoteChanged) {
			if (local) {
				const privacy = checkPrivacyOnly(path, local);
				if (privacy.excludedOp) {
					rawOperations.push(attachRemoteRetentionNote(privacy.excludedOp, remote, base));
					continue;
				}
				if (!isStaged(path)) {
					rawOperations.push({
						kind: 'unstaged-skip',
						path,
						localSha: local.sha,
						remoteSha: remoteSha ?? undefined,
						baseSha: baseSha ?? undefined,
						byteDelta: 0,
					});
					continue;
				}
				const secretOp = checkSecretGuard(path, local, privacy.transformedText, privacy.strippedBlocks);
				if (secretOp) {
					rawOperations.push(secretOp);
					continue;
				}
				rawOperations.push({
					kind: remote ? 'push-update' : 'push-create',
					path,
					localSha: local.sha,
					remoteSha: remoteSha ?? undefined,
					baseSha: baseSha ?? undefined,
					byteDelta: local.byteLength - (remote?.byteLength ?? 0),
					strippedBlocks: privacy.strippedBlocks,
				});
			} else if (remote) {
				if (!isStaged(path)) {
					rawOperations.push({
						kind: 'unstaged-skip',
						path,
						remoteSha: remote.sha,
						baseSha: baseSha ?? undefined,
						byteDelta: 0,
					});
					continue;
				}
				rawOperations.push({
					kind: 'push-delete',
					path,
					remoteSha: remote.sha,
					baseSha: baseSha ?? undefined,
					byteDelta: -remote.byteLength,
				});
			}
			continue;
		}

		if (!localChanged && remoteChanged) {
			if (local) {
				const privacy = checkPrivacyOnly(path, local);
				if (privacy.excludedOp) {
					rawOperations.push(
						(remote ? mergeIntoExcluded(privacy.excludedOp, local, remote, base, 'three-way-merge') : null) ??
							attachRemoteRetentionNote(privacy.excludedOp, remote, base),
					);
					continue;
				}
				if (privacy.strippedBlocks > 0 || local.hasLossyOutboundTransform) {
					if (remote) {
						rawOperations.push({
							kind: 'three-way-merge',
							path,
							localSha: local.sha,
							remoteSha: remote.sha,
							baseSha: baseSha ?? undefined,
							byteDelta: remote.byteLength - local.byteLength,
							strippedBlocks: privacy.strippedBlocks > 0 ? privacy.strippedBlocks : undefined,
							reason:
								privacy.strippedBlocks > 0
									? t('planPrivateBlocksMerge')
									: t('planNativeSyntaxMerge'),
						});
					} else {
						rawOperations.push({
							kind: 'conflict',
							path,
							localSha: local.sha,
							baseSha: baseSha ?? undefined,
							byteDelta: -local.byteLength,
							strippedBlocks: privacy.strippedBlocks > 0 ? privacy.strippedBlocks : undefined,
							reason:
								privacy.strippedBlocks > 0
									? t('planPrivateBlocksRemoteDeleted')
									: t('planNativeSyntaxRemoteDeleted'),
						});
					}
					continue;
				}
			}
			if (remote) {
				rawOperations.push({
					kind: local ? 'pull-update' : 'pull-create',
					path,
					localSha: localSha ?? undefined,
					remoteSha: remote.sha,
					baseSha: baseSha ?? undefined,
					byteDelta: remote.byteLength - (local?.byteLength ?? 0),
				});
			} else if (local) {
				rawOperations.push({
					kind: 'pull-delete',
					path,
					localSha: local.sha,
					baseSha: baseSha ?? undefined,
					byteDelta: -local.byteLength,
				});
			}
			continue;
		}

		// Both local and remote changed differently since base -> NEVER silently overwrite!
		if (local) {
			const privacy = checkPrivacyOnly(path, local);
			if (privacy.excludedOp) {
				rawOperations.push(attachRemoteRetentionNote(privacy.excludedOp, remote, base));
				continue;
			}
			// Intentionally only scan diverged files when staged so unstaged diverged notes never block pushing
			// staged clean files (Round-2 L-3). Unstaged merge/conflict ops stay visible for Source Control staging
			// (reconciler.check.mjs `no-silent-overwrite-on-divergence`) and are skipped in engine.ts executeSync (RECHECK-21).
			if (isStaged(path)) {
				const secretOp = checkSecretGuard(path, local, privacy.transformedText, privacy.strippedBlocks);
				if (secretOp) {
					rawOperations.push(secretOp);
					continue;
				}
			}
		}

		if (local && remote) {
			const isText = local.textContent !== undefined;
			rawOperations.push({
				kind: isText ? 'three-way-merge' : 'conflict',
				path,
				localSha: local.sha,
				remoteSha: remote.sha,
				baseSha: baseSha ?? undefined,
				byteDelta: remote.byteLength - local.byteLength,
				reason: isText
					? t('planBothChangedText')
					: t('planBothChangedBinary'),
			});
		} else {
			rawOperations.push({
				kind: 'conflict',
				path,
				localSha: localSha ?? undefined,
				remoteSha: remoteSha ?? undefined,
				baseSha: baseSha ?? undefined,
				byteDelta: 0,
				reason: local
					? t('planLocalEditRemoteDelete')
					: t('planLocalDeleteRemoteEdit'),
			});
		}
	}

	const operations = detectRenames(rawOperations);
	return {
		mappingId: input.mappingId,
		targetId: input.targetId,
		targetLabel: input.targetLabel,
		baseCommitSha: input.baseCommitSha,
		remoteCommitSha: input.remoteCommitSha,
		operations,
		secretFindings: allSecretFindings,
		aborted: null,
		summary: computePlanSummary(operations),
	};
}
