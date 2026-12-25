import type {
	DeviceSyncState,
	DraftBranchFileState,
	EncryptionConfig,
	FolderMapping,
	GitWeavePersistedData,
	GitWeaveSettings,
	LocalePreference,
	MappingTarget,
	NotificationLevel,
	PrivacyGateConfig,
	ProviderAccount,
	ProviderKind,
	SyncDirection,
	SyncJournalEntry,
	SyncLogEntry,
	SyncSchedule,
	TargetSyncState,
	TransformProfile,
} from '../types';
import { isSafeRelativePath, normalizePosixPath } from './paths';

export const CURRENT_SCHEMA_VERSION = 1;

export const SAFETY_EXCLUDES: readonly string[] = [
	'_gitweave-backups/**',
	'.git/**',
	'.DS_Store',
	'Thumbs.db',
];

export function buildSafetyExcludes(configDir?: string): string[] {
	const base = [...SAFETY_EXCLUDES];
	const cleanConfigDir = configDir ? normalizePosixPath(configDir) : '';
	if (cleanConfigDir) {
		base.unshift(`${cleanConfigDir}/**`);
	}
	return Array.from(new Set(base));
}

export const DEFAULT_PRIVACY_GATE: PrivacyGateConfig = {
	enabled: true,
	secretScanEnabled: true,
	requirePublishFrontmatter: false,
	excludeFrontmatterKey: 'sync',
	stripPrivateBlocks: true,
	allowedRuleIds: [],
};

export const DEFAULT_ENCRYPTION: EncryptionConfig = {
	enabled: false,
	secretKeyId: '',
	saltBase64: '',
	kdfIterations: 600000,
};

export const DEFAULT_SETTINGS: GitWeaveSettings = {
	schemaVersion: CURRENT_SCHEMA_VERSION,
	locale: 'auto',
	notificationLevel: 'all',
	backupRetentionDays: 14,
	maxFileSizeMb: 25,
	commitMessageTemplate: 'Vault sync: {{summary}} ({{timestamp}})',
	globalExcludes: [...SAFETY_EXCLUDES],
	accounts: [],
	mappings: [],
};

export function createDefaultPersistedData(): GitWeavePersistedData {
	return {
		settings: {
			...DEFAULT_SETTINGS,
			globalExcludes: [...SAFETY_EXCLUDES],
			accounts: [],
			mappings: [],
		},
		targetStates: {},
		activeJournal: null,
		recentLogs: [],
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
	if (typeof value !== 'number' || !Number.isFinite(value)) {
		return fallback;
	}
	return Math.min(max, Math.max(min, Math.round(value)));
}

function asString(value: unknown, fallback: string): string {
	return typeof value === 'string' ? value : fallback;
}

function asBoolean(value: unknown, fallback: boolean): boolean {
	return typeof value === 'boolean' ? value : fallback;
}

function asEnum<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
	return typeof value === 'string' && (allowed as readonly string[]).includes(value)
		? (value as T)
		: fallback;
}

export function sanitizeSecretKeyId(rawId: string, fallback: string): string {
	const cleaned = rawId
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, '-')
		.replace(/-+/g, '-')
		.replace(/^-|-$/g, '');
	return cleaned || fallback;
}

/** Where a new passphrase waits until no sync is running that still encrypts with the old one. */
export function waitingPassphraseId(secretKeyId: string): string {
	return `${secretKeyId}-next`;
}

/** Whether two settings objects have the same content, no matter in which order their keys were written. */
export function isSameSettings(a: unknown, b: unknown): boolean {
	const serialize = (value: unknown): string =>
		JSON.stringify(value, (_key, item: unknown) =>
			item !== null && typeof item === 'object' && !Array.isArray(item)
				? Object.fromEntries(Object.entries(item).sort(([x], [y]) => (x < y ? -1 : 1)))
				: item,
		) ?? '';
	return serialize(a) === serialize(b);
}

export function getDefaultApiBaseUrl(kind: ProviderKind): string {
	switch (kind) {
		case 'github':
			return 'https://api.github.com';
		case 'gitlab':
			return 'https://gitlab.com/api/v4';
		case 'forgejo':
			return 'https://codeberg.org/api/v1';
	}
}

function resolveHealedId(
	explicitId: string,
	fallbackBase: string,
	used: Set<string>,
	reserved: Set<string>,
): string {
	if (explicitId && !used.has(explicitId)) {
		used.add(explicitId);
		return explicitId;
	}
	const base = explicitId || fallbackBase;
	if (!explicitId && !used.has(base) && !reserved.has(base)) {
		used.add(base);
		return base;
	}
	let suffix = 2;
	while (used.has(`${base}-${suffix}`) || reserved.has(`${base}-${suffix}`)) {
		suffix += 1;
	}
	const candidate = `${base}-${suffix}`;
	used.add(candidate);
	return candidate;
}

function healAccount(
	raw: unknown,
	index: number,
	usedAccountIds: Set<string>,
	reservedAccountIds: Set<string>,
	usedSecretKeyIds: Set<string>,
	reservedSecretKeyIds: ReadonlySet<string>,
): ProviderAccount | null {
	if (!isRecord(raw)) {
		return null;
	}
	const kind = asEnum<ProviderKind>(raw.kind, ['github', 'gitlab', 'forgejo'], 'github');
	const explicitId = asString(raw.id, '').trim();
	const id = resolveHealedId(
		explicitId,
		`acct-${index + 1}`,
		usedAccountIds,
		reservedAccountIds,
	);
	const label = asString(raw.label, '').trim() || `${kind}-${index + 1}`;
	const apiBaseUrl = asString(raw.apiBaseUrl, '').trim().replace(/\/+$/, '') || getDefaultApiBaseUrl(kind);
	const fallbackSecretId = sanitizeSecretKeyId(`gitweave-token-${id}`, `gitweave-token-${index + 1}`);
	const rawSecretKeyId = sanitizeSecretKeyId(asString(raw.secretKeyId, ''), fallbackSecretId);
	// Never let two accounts resolve the same stored token: a renamed duplicate may point at another host.
	const renamedDuplicate = explicitId !== '' && id !== explicitId;
	let secretKeyId = rawSecretKeyId;
	if (renamedDuplicate || usedSecretKeyIds.has(rawSecretKeyId)) {
		secretKeyId = fallbackSecretId;
		let suffix = 2;
		while (usedSecretKeyIds.has(secretKeyId) || reservedSecretKeyIds.has(secretKeyId)) {
			secretKeyId = `${fallbackSecretId}-${suffix}`;
			suffix += 1;
		}
	}
	usedSecretKeyIds.add(secretKeyId);
	return {
		id,
		kind,
		label,
		apiBaseUrl,
		secretKeyId,
		allowInsecureLocalhost: asBoolean(raw.allowInsecureLocalhost, false),
	};
}

interface DuplicateExplicitIds {
	accounts: Set<string>;
	mappings: Set<string>;
	targets: Set<string>;
}

function collectDuplicateExplicitIds(raw: unknown): DuplicateExplicitIds {
	const dupAccounts = new Set<string>();
	const dupMappings = new Set<string>();
	const dupTargets = new Set<string>();
	if (!isRecord(raw)) {
		return { accounts: dupAccounts, mappings: dupMappings, targets: dupTargets };
	}

	const seenAccounts = new Set<string>();
	if (Array.isArray(raw.accounts)) {
		for (const entry of raw.accounts) {
			if (!isRecord(entry)) continue;
			const id = asString(entry.id, '').trim();
			if (!id) continue;
			if (seenAccounts.has(id)) {
				dupAccounts.add(id);
			} else {
				seenAccounts.add(id);
			}
		}
	}

	const seenMappings = new Set<string>();
	const seenTargets = new Set<string>();
	if (Array.isArray(raw.mappings)) {
		for (const entry of raw.mappings) {
			if (!isRecord(entry)) continue;
			const mId = asString(entry.id, '').trim();
			if (mId) {
				if (seenMappings.has(mId)) {
					dupMappings.add(mId);
				} else {
					seenMappings.add(mId);
				}
			}
			if (Array.isArray(entry.targets)) {
				for (const rawTarget of entry.targets) {
					if (!isRecord(rawTarget)) continue;
					const tId = asString(rawTarget.id, '').trim();
					if (!tId) continue;
					if (seenTargets.has(tId)) {
						dupTargets.add(tId);
					} else {
						seenTargets.add(tId);
					}
				}
			}
		}
	}
	return { accounts: dupAccounts, mappings: dupMappings, targets: dupTargets };
}

function healTarget(
	raw: unknown,
	index: number,
	mappingId: string,
	usedTargetIds: Set<string>,
	reservedTargetIds: Set<string>,
	duplicateAccountIds: ReadonlySet<string>,
): MappingTarget | null {
	if (!isRecord(raw)) {
		return null;
	}
	const id = resolveHealedId(
		asString(raw.id, '').trim(),
		`${mappingId}-target-${index + 1}`,
		usedTargetIds,
		reservedTargetIds,
	);
	const rawAccountId = asString(raw.accountId, '').trim();
	const accountId = duplicateAccountIds.has(rawAccountId) ? '' : rawAccountId;
	const owner = asString(raw.owner, '').trim();
	const repo = asString(raw.repo, '').trim();
	const branch = asString(raw.branch, 'main').trim() || 'main';
	const remotePath = normalizePosixPath(asString(raw.remotePath, '').trim());
	const branchMode = asEnum(raw.branchMode, ['direct', 'pull-request'] as const, 'direct');
	const draftBranchPrefix = asString(raw.draftBranchPrefix, 'gitweave/sync').trim().replace(/^\/+|\/+$/g, '') || 'gitweave/sync';
	const prTitleTemplate = asString(raw.prTitleTemplate, 'Vault sync: {{mapping}}').trim() || 'Vault sync: {{mapping}}';

	return {
		id,
		accountId,
		owner,
		repo,
		branch,
		remotePath,
		branchMode,
		draftBranchPrefix,
		prTitleTemplate,
	};
}

function healPrivacyGate(raw: unknown): PrivacyGateConfig {
	if (!isRecord(raw)) {
		return { ...DEFAULT_PRIVACY_GATE, allowedRuleIds: [] };
	}
	const allowedRuleIds = Array.isArray(raw.allowedRuleIds)
		? raw.allowedRuleIds
			.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
			.map((item) => item.trim())
		: [];
	return {
		enabled: asBoolean(raw.enabled, DEFAULT_PRIVACY_GATE.enabled),
		secretScanEnabled: asBoolean(raw.secretScanEnabled, DEFAULT_PRIVACY_GATE.secretScanEnabled),
		requirePublishFrontmatter: asBoolean(raw.requirePublishFrontmatter, DEFAULT_PRIVACY_GATE.requirePublishFrontmatter),
		excludeFrontmatterKey:
			asString(raw.excludeFrontmatterKey, DEFAULT_PRIVACY_GATE.excludeFrontmatterKey)
				.trim()
				.replace(/[\s:]+$/, '') || 'sync',
		stripPrivateBlocks: asBoolean(raw.stripPrivateBlocks, DEFAULT_PRIVACY_GATE.stripPrivateBlocks),
		allowedRuleIds,
	};
}

function healEncryption(
	raw: unknown,
	mappingId: string,
	accountSecretKeyIds: ReadonlySet<string>,
): { encryption: EncryptionConfig; corruptedEnabled: boolean } {
	const fallbackSecretId = sanitizeSecretKeyId(`gitweave-e2ee-${mappingId}`, 'gitweave-e2ee-default');
	if (!isRecord(raw)) {
		return {
			encryption: {
				...DEFAULT_ENCRYPTION,
				secretKeyId: fallbackSecretId,
			},
			corruptedEnabled: false,
		};
	}
	const saltBase64 = asString(raw.saltBase64, '');
	const hasRawEnabled = raw.enabled !== undefined;
	const corruptedEnabled = hasRawEnabled && typeof raw.enabled !== 'boolean';
	const rawSecretKeyId = sanitizeSecretKeyId(asString(raw.secretKeyId, ''), fallbackSecretId);
	const enabled = corruptedEnabled
		? (raw.enabled !== 'false' && raw.enabled !== 0 && Boolean(raw.enabled)) || saltBase64.trim().length > 0
		: asBoolean(raw.enabled, false);
	return {
		encryption: {
			enabled,
			// A forge access token must never double as an encryption passphrase.
			secretKeyId: accountSecretKeyIds.has(rawSecretKeyId) ? fallbackSecretId : rawSecretKeyId,
			saltBase64,
			kdfIterations: clampNumber(raw.kdfIterations, 100000, 2000000, DEFAULT_ENCRYPTION.kdfIterations),
		},
		corruptedEnabled,
	};
}

function healMapping(
	raw: unknown,
	index: number,
	usedMappingIds: Set<string>,
	reservedMappingIds: Set<string>,
	usedTargetIds: Set<string>,
	reservedTargetIds: Set<string>,
	duplicateAccountIds: ReadonlySet<string>,
	accountSecretKeyIds: ReadonlySet<string>,
): FolderMapping | null {
	if (!isRecord(raw)) {
		return null;
	}
	const id = resolveHealedId(
		asString(raw.id, '').trim(),
		`mapping-${index + 1}`,
		usedMappingIds,
		reservedMappingIds,
	);
	const label = asString(raw.label, '').trim() || `Mapping ${index + 1}`;
	const localFolder = normalizePosixPath(asString(raw.localFolder, ''));
	const rawTargets = Array.isArray(raw.targets) ? raw.targets : [];
	const targets: MappingTarget[] = [];
	for (let i = 0; i < rawTargets.length; i += 1) {
		const healed = healTarget(
			rawTargets[i],
			i,
			id,
			usedTargetIds,
			reservedTargetIds,
			duplicateAccountIds,
		);
		if (healed) {
			targets.push(healed);
		}
	}

	const trustedCommitAuthors = Array.isArray(raw.trustedCommitAuthors)
		? raw.trustedCommitAuthors
			.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
			.map((item) => item.trim())
		: [];

	const rawAssetDir = normalizePosixPath(asString(raw.assetRemoteDir, 'assets').trim());
	const assetRemoteDir = rawAssetDir && isSafeRelativePath(rawAssetDir) ? rawAssetDir : 'assets';
	const { encryption, corruptedEnabled } = healEncryption(raw.encryption, id, accountSecretKeyIds);

	return {
		id,
		label,
		enabled: corruptedEnabled ? false : asBoolean(raw.enabled, true),
		localFolder,
		targets,
		direction: asEnum<SyncDirection>(raw.direction, ['bidirectional', 'push-only', 'pull-only'], 'bidirectional'),
		schedule: asEnum<SyncSchedule>(raw.schedule, ['manual', 'interval', 'on-save', 'on-startup'], 'manual'),
		intervalMinutes: clampNumber(raw.intervalMinutes, 1, 1440, 15),
		transformProfile: asEnum<TransformProfile>(raw.transformProfile, ['none', 'github-commonmark', 'quartz-astro'], 'none'),
		assetRemoteDir,
		privacyGate: healPrivacyGate(raw.privacyGate),
		encryption,
		requirePrivateRepo: asBoolean(raw.requirePrivateRepo, true),
		requireSignedCommits: asBoolean(raw.requireSignedCommits, false),
		trustedCommitAuthors,
	};
}

export function healSettings(
	raw: unknown,
	configDir?: string,
	persistedTargetStateKeys?: ReadonlySet<string>,
): GitWeaveSettings {
	const safetyExcludes = buildSafetyExcludes(configDir);
	if (!isRecord(raw)) {
		return {
			...DEFAULT_SETTINGS,
			globalExcludes: safetyExcludes,
			accounts: [],
			mappings: [],
		};
	}

	const duplicates = collectDuplicateExplicitIds(raw);

	const rawExcludes = Array.isArray(raw.globalExcludes)
		? raw.globalExcludes.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
		: [];
	const mergedExcludes = Array.from(new Set([...safetyExcludes, ...rawExcludes]));

	const rawAccounts = Array.isArray(raw.accounts) ? raw.accounts : [];
	const reservedAccountIds = new Set<string>();
	const reservedSecretKeyIds = new Set<string>();
	for (const entry of rawAccounts) {
		if (isRecord(entry)) {
			const explicitId = asString(entry.id, '').trim();
			if (explicitId) {
				reservedAccountIds.add(explicitId);
			}
			const explicitSecretKeyId = sanitizeSecretKeyId(asString(entry.secretKeyId, ''), '');
			if (explicitSecretKeyId) {
				reservedSecretKeyIds.add(explicitSecretKeyId);
			}
		}
	}
	const usedAccountIds = new Set<string>();
	const usedSecretKeyIds = new Set<string>();
	const accounts: ProviderAccount[] = [];
	for (let i = 0; i < rawAccounts.length; i += 1) {
		const healed = healAccount(
			rawAccounts[i],
			i,
			usedAccountIds,
			reservedAccountIds,
			usedSecretKeyIds,
			reservedSecretKeyIds,
		);
		if (healed) {
			accounts.push(healed);
		}
	}

	const rawMappings = Array.isArray(raw.mappings) ? raw.mappings : [];
	const reservedMappingIds = new Set<string>();
	const reservedTargetIds = new Set<string>(persistedTargetStateKeys ?? []);
	for (const entry of rawMappings) {
		if (!isRecord(entry)) {
			continue;
		}
		const explicitMappingId = asString(entry.id, '').trim();
		if (explicitMappingId) {
			reservedMappingIds.add(explicitMappingId);
		}
		if (Array.isArray(entry.targets)) {
			for (const rawTarget of entry.targets) {
				if (isRecord(rawTarget)) {
					const explicitTargetId = asString(rawTarget.id, '').trim();
					if (explicitTargetId) {
						reservedTargetIds.add(explicitTargetId);
					}
				}
			}
		}
	}
	const usedMappingIds = new Set<string>();
	const usedTargetIds = new Set<string>();
	const mappings: FolderMapping[] = [];
	for (let i = 0; i < rawMappings.length; i += 1) {
		const healed = healMapping(
			rawMappings[i],
			i,
			usedMappingIds,
			reservedMappingIds,
			usedTargetIds,
			reservedTargetIds,
			duplicates.accounts,
			usedSecretKeyIds,
		);
		if (healed) {
			mappings.push(healed);
		}
	}
	// Only a hand-edited file can hold an ID that is reserved for the waiting passphrase of a mapping.
	const waitingIds = new Set(mappings.map((mapping) => waitingPassphraseId(mapping.encryption.secretKeyId)));
	const freeSecretKeyId = (id: string): string => (waitingIds.has(id) ? `${id}-key` : id);

	return {
		schemaVersion: CURRENT_SCHEMA_VERSION,
		locale: asEnum<LocalePreference>(raw.locale, ['auto', 'en', 'de'], 'auto'),
		notificationLevel: asEnum<NotificationLevel>(raw.notificationLevel, ['all', 'errors-only', 'silent'], 'all'),
		backupRetentionDays: clampNumber(raw.backupRetentionDays, 1, 365, DEFAULT_SETTINGS.backupRetentionDays),
		maxFileSizeMb: clampNumber(raw.maxFileSizeMb, 1, 100, DEFAULT_SETTINGS.maxFileSizeMb),
		commitMessageTemplate: asString(raw.commitMessageTemplate, DEFAULT_SETTINGS.commitMessageTemplate).trim() || DEFAULT_SETTINGS.commitMessageTemplate,
		globalExcludes: mergedExcludes,
		accounts: accounts.map((account) => ({ ...account, secretKeyId: freeSecretKeyId(account.secretKeyId) })),
		mappings: mappings.map((mapping) => ({
			...mapping,
			encryption: { ...mapping.encryption, secretKeyId: freeSecretKeyId(mapping.encryption.secretKeyId) },
		})),
	};
}

function healTargetStates(
	raw: unknown,
	duplicateTargetIds: ReadonlySet<string>,
): Record<string, TargetSyncState> {
	if (!isRecord(raw)) {
		return {};
	}
	const output: Record<string, TargetSyncState> = {};
	for (const [key, value] of Object.entries(raw)) {
		if (duplicateTargetIds.has(key) || !isRecord(value)) {
			continue;
		}
		const rawFiles = isRecord(value.files) ? value.files : {};
		const files: TargetSyncState['files'] = {};
		for (const [filePath, fileState] of Object.entries(rawFiles)) {
			if (!isRecord(fileState)) {
				continue;
			}
			const cleanPath = normalizePosixPath(asString(fileState.path, filePath));
			if (!cleanPath) {
				continue;
			}
			files[cleanPath] = {
				path: cleanPath,
				localBlobSha: asString(fileState.localBlobSha, ''),
				remoteBlobSha: asString(fileState.remoteBlobSha, ''),
				baseBlobSha: asString(fileState.baseBlobSha, ''),
				lastSyncedAt: asString(fileState.lastSyncedAt, ''),
				encrypted: asBoolean(fileState.encrypted, false),
				...(typeof fileState.localRawKey === 'string' && fileState.localRawKey
					? { localRawKey: fileState.localRawKey }
					: {}),
				...(fileState.reencrypt === true ? { reencrypt: true } : {}),
			};
		}
		const ownCommitShas = Array.isArray(value.ownCommitShas)
			? value.ownCommitShas.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).slice(-500)
			: undefined;

		let draftBranches: TargetSyncState['draftBranches'];
		if (isRecord(value.draftBranches)) {
			const healedDrafts: NonNullable<TargetSyncState['draftBranches']> = {};
			for (const [branchName, branchFiles] of Object.entries(value.draftBranches)) {
				if (!isRecord(branchFiles)) continue;
				const entries: Record<string, DraftBranchFileState> = {};
				for (const [relPath, entry] of Object.entries(branchFiles)) {
					if (!isRecord(entry)) continue;
					const cleanRel = normalizePosixPath(relPath);
					const localPlainSha = asString(entry.localPlainSha, '');
					const remoteBlobSha = asString(entry.remoteBlobSha, '');
					const deleted = asBoolean(entry.deleted, false);
					const resolvedBaseRemoteSha = asString(entry.resolvedBaseRemoteSha, '').trim();
					const baseRemoteSha = asString(entry.baseRemoteSha, '').trim();
					if (cleanRel && deleted && remoteBlobSha) {
						entries[cleanRel] = { localPlainSha: '', remoteBlobSha, deleted: true };
					} else if (cleanRel && localPlainSha && remoteBlobSha) {
						entries[cleanRel] = {
							localPlainSha,
							remoteBlobSha,
							...(resolvedBaseRemoteSha ? { resolvedBaseRemoteSha } : {}),
							...(baseRemoteSha ? { baseRemoteSha } : {}),
							...(typeof entry.localRawKey === 'string' && entry.localRawKey
								? { localRawKey: entry.localRawKey }
								: {}),
						};
					}
				}
				if (Object.keys(entries).length > 0) {
					healedDrafts[branchName] = entries;
				}
			}
			if (Object.keys(healedDrafts).length > 0) {
				draftBranches = healedDrafts;
			}
		}

		const pendingPrBranches = Array.isArray(value.pendingPrBranches)
			? Array.from(
				new Set(
					value.pendingPrBranches
						.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
						.map((s) => s.trim()),
				),
			).slice(0, 50)
			: undefined;

		const heldRemoteFiles: Record<string, string> = {};
		if (isRecord(value.heldRemoteFiles)) {
			for (const [heldPath, heldKey] of Object.entries(value.heldRemoteFiles)) {
				if (heldPath && typeof heldKey === 'string' && heldKey) {
					heldRemoteFiles[heldPath] = heldKey;
				}
			}
		}

		output[key] = {
			targetId: key,
			...(typeof value.localFolder === 'string' ? { localFolder: normalizePosixPath(value.localFolder) } : {}),
			lastCommitSha: typeof value.lastCommitSha === 'string' ? value.lastCommitSha : null,
			lastSyncedAt: typeof value.lastSyncedAt === 'string' ? value.lastSyncedAt : null,
			lastError: typeof value.lastError === 'string' ? value.lastError : null,
			files,
			...(ownCommitShas && ownCommitShas.length > 0 ? { ownCommitShas } : {}),
			...(draftBranches ? { draftBranches } : {}),
			...(pendingPrBranches && pendingPrBranches.length > 0 ? { pendingPrBranches } : {}),
			...(typeof value.lastVerifiedCommitSha === 'string' || value.lastVerifiedCommitSha === null
				? { lastVerifiedCommitSha: value.lastVerifiedCommitSha }
				: {}),
			...(Object.keys(heldRemoteFiles).length > 0 ? { heldRemoteFiles } : {}),
		};
	}
	return output;
}

function healJournal(raw: unknown): SyncJournalEntry | null {
	if (!isRecord(raw)) {
		return null;
	}
	const runId = asString(raw.runId, '').trim();
	const mappingId = asString(raw.mappingId, '').trim();
	const targetId = asString(raw.targetId, '').trim();
	if (!runId || !mappingId || !targetId) {
		return null;
	}
	const phase = asEnum(
		raw.phase,
		['idle', 'planned', 'uploading_blobs', 'committing_remote', 'opening_pr', 'applying_local', 'checkpointed', 'failed', 'rolled_back'] as const,
		'failed',
	);
	return {
		runId,
		mappingId,
		targetId,
		phase,
		startedAt: asString(raw.startedAt, ''),
		updatedAt: asString(raw.updatedAt, ''),
		baseCommitSha: typeof raw.baseCommitSha === 'string' ? raw.baseCommitSha : null,
		newCommitSha: typeof raw.newCommitSha === 'string' ? raw.newCommitSha : null,
		snapshotDir: typeof raw.snapshotDir === 'string' ? raw.snapshotDir : null,
		plannedOperationCount: clampNumber(raw.plannedOperationCount, 0, 100000, 0),
		error: typeof raw.error === 'string' ? raw.error : null,
	};
}

function healLogs(raw: unknown): SyncLogEntry[] {
	if (!Array.isArray(raw)) {
		return [];
	}
	const logs: SyncLogEntry[] = [];
	for (const entry of raw.slice(-200)) {
		if (!isRecord(entry)) {
			continue;
		}
		logs.push({
			timestamp: asString(entry.timestamp, ''),
			level: asEnum(entry.level, ['info', 'warn', 'error'] as const, 'info'),
			mappingId: typeof entry.mappingId === 'string' ? entry.mappingId : undefined,
			targetId: typeof entry.targetId === 'string' ? entry.targetId : undefined,
			message: asString(entry.message, ''),
		});
	}
	return logs;
}

const MAX_OTHER_DEVICES = 10;

/** States written before 0.1.1 do not name their folder; they belong to the folder configured now. */
function withLocalFolders(
	targetStates: Record<string, TargetSyncState>,
	mappings: readonly FolderMapping[],
): Record<string, TargetSyncState> {
	const folderByTarget = new Map(
		mappings.flatMap((m) => m.targets.map((target): [string, string] => [target.id, m.localFolder])),
	);
	return Object.fromEntries(
		Object.entries(targetStates).map(([targetId, state]) => {
			const folder = state.localFolder ?? folderByTarget.get(targetId);
			return [targetId, folder === undefined ? state : { ...state, localFolder: folder }];
		}),
	);
}

/**
 * Splits the stored sync states into those of this device and those of others. A file sync service may
 * deliver a `data.json` written elsewhere; its baselines describe the other device's files, and using
 * them here would turn every note this device lacks into a deletion on the host.
 */
function splitDeviceStates(
	raw: Record<string, unknown>,
	deviceId: string | undefined,
): { own: Record<string, unknown>; others: Record<string, unknown> } {
	const storedDeviceId = asString(raw.deviceId, '');
	const others = isRecord(raw.otherDevices) ? { ...raw.otherDevices } : {};
	const topLevel = { targetStates: raw.targetStates, activeJournal: raw.activeJournal };
	if (!deviceId || !storedDeviceId || storedDeviceId === deviceId) {
		return { own: topLevel, others };
	}
	const own = isRecord(others[deviceId]) ? others[deviceId] : {};
	delete others[deviceId];
	others[storedDeviceId] = topLevel;
	return { own, others };
}

export function healPersistedData(
	raw: unknown,
	configDir?: string,
	deviceId?: string,
): GitWeavePersistedData {
	if (!isRecord(raw)) {
		const defaults = createDefaultPersistedData();
		return {
			...defaults,
			...(deviceId ? { deviceId } : {}),
			settings: {
				...defaults.settings,
				globalExcludes: buildSafetyExcludes(configDir),
			},
		};
	}
	const rawSettings = raw.settings ?? raw;
	const duplicates = collectDuplicateExplicitIds(rawSettings);
	const { own, others } = splitDeviceStates(raw, deviceId);
	const persistedTargetStateKeys = new Set<string>(
		isRecord(own.targetStates) ? Object.keys(own.targetStates) : [],
	);
	const healedJournal = healJournal(own.activeJournal);
	const recentLogs = healLogs(raw.recentLogs);
	const warnLogs: SyncLogEntry[] = [];
	const droppedStateIds = isRecord(own.targetStates)
		? Object.keys(own.targetStates).filter((key) => duplicates.targets.has(key))
		: [];
	if (droppedStateIds.length > 0) {
		warnLogs.push({
			timestamp: new Date().toISOString(),
			level: 'warn',
			message: `Dropped ambiguous target state(s) for duplicate target ID(s): ${droppedStateIds.join(', ')}.`,
		});
	}
	const dropJournal = Boolean(
		healedJournal &&
			(duplicates.targets.has(healedJournal.targetId) || duplicates.mappings.has(healedJournal.mappingId)),
	);
	if (dropJournal && healedJournal) {
		const snapNote = healedJournal.snapshotDir ? ` (snapshot: ${healedJournal.snapshotDir})` : '';
		warnLogs.push({
			timestamp: new Date().toISOString(),
			level: 'warn',
			mappingId: healedJournal.mappingId,
			targetId: healedJournal.targetId,
			message: `Dropped ambiguous active journal "${healedJournal.runId}" due to duplicate ID(s)${snapNote}.`,
		});
	}
	const safeJournal = dropJournal ? null : healedJournal;
	if (isRecord(rawSettings) && Array.isArray(rawSettings.mappings)) {
		for (const entry of rawSettings.mappings) {
			if (
				isRecord(entry) &&
				isRecord(entry.encryption) &&
				entry.encryption.enabled !== undefined &&
				typeof entry.encryption.enabled !== 'boolean'
			) {
				const mappingLabel = asString(entry.label, '').trim() || asString(entry.id, '').trim() || 'mapping';
				warnLogs.push({
					timestamp: new Date().toISOString(),
					level: 'warn',
					message: `Paused mapping "${mappingLabel}" because encryption.enabled was corrupted (non-boolean).`,
				});
			}
		}
	}
	const settings = healSettings(rawSettings, configDir, persistedTargetStateKeys);
	const liveTargetIds = new Set(settings.mappings.flatMap((m) => m.targets.map((target) => target.id)));
	const otherDevices: Record<string, DeviceSyncState> = {};
	for (const [otherId, otherState] of Object.entries(others).slice(-MAX_OTHER_DEVICES)) {
		if (!isRecord(otherState)) {
			continue;
		}
		otherDevices[otherId] = {
			targetStates: withLocalFolders(
				Object.fromEntries(
					Object.entries(healTargetStates(otherState.targetStates, duplicates.targets)).filter(([targetId]) =>
						liveTargetIds.has(targetId),
					),
				),
				settings.mappings,
			),
			activeJournal: healJournal(otherState.activeJournal),
		};
	}
	return {
		settings,
		targetStates: withLocalFolders(healTargetStates(own.targetStates, duplicates.targets), settings.mappings),
		activeJournal: safeJournal,
		recentLogs: [...recentLogs, ...warnLogs].slice(-200),
		...(deviceId ? { deviceId } : {}),
		...(Object.keys(otherDevices).length > 0 ? { otherDevices } : {}),
	};
}
