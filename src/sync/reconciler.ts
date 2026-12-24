import type {
	DryRunPlan,
	PlannedOperation,
	PrivacyGateConfig,
	SecretFinding,
	SyncDirection,
	TrackedFileState,
} from '../types';
import { evaluatePrivacyGate } from '../privacy/frontmatter-gate';
import { scanForSecrets } from '../privacy/secret-scanner';
import { isSafeRelativePath, normalizePosixPath } from '../util/paths';

export interface LocalFileSnapshot {
	path: string;
	sha: string;
	byteLength: number;
	textContent?: string;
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

function detectRenames(operations: PlannedOperation[]): PlannedOperation[] {
	const pushDeletesBySha = new Map<string, PlannedOperation[]>();
	const pullDeletesBySha = new Map<string, PlannedOperation[]>();

	for (const op of operations) {
		if (op.kind === 'push-delete' && op.baseSha) {
			const list = pushDeletesBySha.get(op.baseSha) ?? [];
			list.push(op);
			pushDeletesBySha.set(op.baseSha, list);
		} else if (op.kind === 'pull-delete' && op.baseSha) {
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
			const matchedDelete = candidates?.find((del) => !consumedDeletes.has(del));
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
			const matchedDelete = candidates?.find((del) => !consumedDeletes.has(del));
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
 * 3. Concurrent divergent edits never emit silent overwrites (always three-way-merge or conflict).
 * 4. push-only never emits pull operations; pull-only never emits push operations.
 * 5. Files failing privacy gate or staged secret guard never enter outbound push operations.
 */
export function planSync(input: ReconcileInput): DryRunPlan {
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
				message: 'Mapped local folder is missing while tracked files exist. Aborting to prevent remote deletion.',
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
			message: `Unsafe relative path rejected: "${rawPath}".`,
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
	): PlannedOperation => {
		if (!remote) {
			return op;
		}
		const baseReason = op.reason ?? 'Excluded by privacy gate';
		return {
			...op,
			remoteSha: remote.sha,
			reason: `${baseReason}. Warning: a previously synced copy still exists on the remote repository (and in Git history).`,
		};
	};

	const checkPrivacyOnly = (
		path: string,
		local: LocalFileSnapshot,
	): { excludedOp: PlannedOperation | null; transformedText: string | undefined; strippedBlocks: number } => {
		if (local.textContent === undefined) {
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
					reason: gateResult.reason,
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
		if (
			transformedText === undefined ||
			!input.privacyGate.enabled ||
			!input.privacyGate.secretScanEnabled ||
			input.allowSecretsOverride
		) {
			return null;
		}
		const findings = scanForSecrets(path, transformedText, input.privacyGate.allowedRuleIds);
		if (findings.length > 0) {
			allSecretFindings.push(...findings);
			return {
				kind: 'blocked-by-secret',
				path,
				localSha: local.sha,
				byteDelta: 0,
				reason: `Blocked ${findings.length} potential secret finding(s).`,
				secretFindings: findings,
				strippedBlocks,
			};
		}
		return null;
	};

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
					rawOperations.push(attachRemoteRetentionNote(privacy.excludedOp, remote));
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
						rawOperations.push(attachRemoteRetentionNote(privacy.excludedOp, remote));
						continue;
					}
					if (privacy.strippedBlocks > 0) {
						rawOperations.push({
							kind: 'conflict',
							path,
							localSha: local.sha,
							remoteSha: remote.sha,
							baseSha: baseSha ?? undefined,
							byteDelta: remote.byteLength - local.byteLength,
							strippedBlocks: privacy.strippedBlocks,
							reason: 'Remote note changed while local note contains private blocks; review to avoid losing private text.',
						});
						continue;
					}
				}
				rawOperations.push({
					kind: local ? 'pull-update' : 'pull-create',
					path,
					localSha: localSha ?? undefined,
					remoteSha: remote.sha,
					baseSha: baseSha ?? undefined,
					byteDelta: remote.byteLength - (local?.byteLength ?? 0),
				});
			} else if (!remote && base && local) {
				const privacy = checkPrivacyOnly(path, local);
				if (privacy.excludedOp) {
					rawOperations.push(privacy.excludedOp);
					continue;
				}
				if (privacy.strippedBlocks > 0) {
					rawOperations.push({
						kind: 'conflict',
						path,
						localSha: local.sha,
						baseSha: baseSha ?? undefined,
						byteDelta: -local.byteLength,
						strippedBlocks: privacy.strippedBlocks,
						reason: 'Remote note was deleted while local note contains private blocks.',
					});
					continue;
				}
				rawOperations.push({
					kind: 'pull-delete',
					path,
					localSha: local.sha,
					baseSha: baseSha ?? undefined,
					byteDelta: -local.byteLength,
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
					rawOperations.push(attachRemoteRetentionNote(privacy.excludedOp, remote));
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
					rawOperations.push(attachRemoteRetentionNote(privacy.excludedOp, remote));
					continue;
				}
				if (privacy.strippedBlocks > 0) {
					if (remote) {
						rawOperations.push({
							kind: 'three-way-merge',
							path,
							localSha: local.sha,
							remoteSha: remote.sha,
							baseSha: baseSha ?? undefined,
							byteDelta: remote.byteLength - local.byteLength,
							strippedBlocks: privacy.strippedBlocks,
							reason: 'Remote note changed while local note contains private blocks; merging to preserve private text.',
						});
					} else {
						rawOperations.push({
							kind: 'conflict',
							path,
							localSha: local.sha,
							baseSha: baseSha ?? undefined,
							byteDelta: -local.byteLength,
							strippedBlocks: privacy.strippedBlocks,
							reason: 'Remote note was deleted while local note contains private blocks.',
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
				rawOperations.push(attachRemoteRetentionNote(privacy.excludedOp, remote));
				continue;
			}
			const secretOp = checkSecretGuard(path, local, privacy.transformedText, privacy.strippedBlocks);
			if (secretOp) {
				rawOperations.push(secretOp);
				continue;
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
					? 'Both local and remote changed since last sync; 3-way merge required.'
					: 'Binary file changed on both local and remote.',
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
					? 'File was modified locally and deleted remotely.'
					: 'File was deleted locally and modified remotely.',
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
