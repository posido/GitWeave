import type {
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
import { normalizePosixPath } from './paths';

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

function healAccount(raw: unknown, index: number): ProviderAccount | null {
	if (!isRecord(raw)) {
		return null;
	}
	const kind = asEnum<ProviderKind>(raw.kind, ['github', 'gitlab', 'forgejo'], 'github');
	const id = asString(raw.id, '').trim() || `acct-${index + 1}`;
	const label = asString(raw.label, '').trim() || `${kind}-${index + 1}`;
	const apiBaseUrl = asString(raw.apiBaseUrl, '').trim().replace(/\/+$/, '') || getDefaultApiBaseUrl(kind);
	const fallbackSecretId = sanitizeSecretKeyId(`gitweave-token-${id}`, `gitweave-token-${index + 1}`);
	const secretKeyId = sanitizeSecretKeyId(asString(raw.secretKeyId, ''), fallbackSecretId);
	return {
		id,
		kind,
		label,
		apiBaseUrl,
		secretKeyId,
		allowInsecureLocalhost: asBoolean(raw.allowInsecureLocalhost, false),
	};
}

function healTarget(raw: unknown, index: number): MappingTarget | null {
	if (!isRecord(raw)) {
		return null;
	}
	const id = asString(raw.id, '').trim() || `target-${index + 1}`;
	const accountId = asString(raw.accountId, '').trim();
	const owner = asString(raw.owner, '').trim();
	const repo = asString(raw.repo, '').trim();
	const branch = asString(raw.branch, 'main').trim() || 'main';
	const remotePath = normalizePosixPath(asString(raw.remotePath, ''));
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
		? raw.allowedRuleIds.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
		: [];
	return {
		enabled: asBoolean(raw.enabled, DEFAULT_PRIVACY_GATE.enabled),
		secretScanEnabled: asBoolean(raw.secretScanEnabled, DEFAULT_PRIVACY_GATE.secretScanEnabled),
		requirePublishFrontmatter: asBoolean(raw.requirePublishFrontmatter, DEFAULT_PRIVACY_GATE.requirePublishFrontmatter),
		excludeFrontmatterKey: asString(raw.excludeFrontmatterKey, DEFAULT_PRIVACY_GATE.excludeFrontmatterKey).trim() || 'sync',
		stripPrivateBlocks: asBoolean(raw.stripPrivateBlocks, DEFAULT_PRIVACY_GATE.stripPrivateBlocks),
		allowedRuleIds,
	};
}

function healEncryption(raw: unknown, mappingId: string): EncryptionConfig {
	const fallbackSecretId = sanitizeSecretKeyId(`gitweave-e2ee-${mappingId}`, 'gitweave-e2ee-default');
	if (!isRecord(raw)) {
		return {
			...DEFAULT_ENCRYPTION,
			secretKeyId: fallbackSecretId,
		};
	}
	return {
		enabled: asBoolean(raw.enabled, false),
		secretKeyId: sanitizeSecretKeyId(asString(raw.secretKeyId, ''), fallbackSecretId),
		saltBase64: asString(raw.saltBase64, ''),
		kdfIterations: clampNumber(raw.kdfIterations, 100000, 2000000, DEFAULT_ENCRYPTION.kdfIterations),
	};
}

function healMapping(raw: unknown, index: number): FolderMapping | null {
	if (!isRecord(raw)) {
		return null;
	}
	const id = asString(raw.id, '').trim() || `mapping-${index + 1}`;
	const label = asString(raw.label, '').trim() || `Mapping ${index + 1}`;
	const localFolder = normalizePosixPath(asString(raw.localFolder, ''));
	const rawTargets = Array.isArray(raw.targets) ? raw.targets : [];
	const targets: MappingTarget[] = [];
	for (let i = 0; i < rawTargets.length; i += 1) {
		const healed = healTarget(rawTargets[i], i);
		if (healed) {
			targets.push(healed);
		}
	}

	const trustedCommitAuthors = Array.isArray(raw.trustedCommitAuthors)
		? raw.trustedCommitAuthors
			.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
			.map((item) => item.trim())
		: [];

	return {
		id,
		label,
		enabled: asBoolean(raw.enabled, true),
		localFolder,
		targets,
		direction: asEnum<SyncDirection>(raw.direction, ['bidirectional', 'push-only', 'pull-only'], 'bidirectional'),
		schedule: asEnum<SyncSchedule>(raw.schedule, ['manual', 'interval', 'on-save', 'on-startup'], 'manual'),
		intervalMinutes: clampNumber(raw.intervalMinutes, 1, 1440, 15),
		transformProfile: asEnum<TransformProfile>(raw.transformProfile, ['none', 'github-commonmark', 'quartz-astro'], 'none'),
		assetRemoteDir: normalizePosixPath(asString(raw.assetRemoteDir, 'assets')) || 'assets',
		privacyGate: healPrivacyGate(raw.privacyGate),
		encryption: healEncryption(raw.encryption, id),
		requirePrivateRepo: asBoolean(raw.requirePrivateRepo, true),
		requireSignedCommits: asBoolean(raw.requireSignedCommits, false),
		trustedCommitAuthors,
	};
}

export function healSettings(raw: unknown, configDir?: string): GitWeaveSettings {
	const safetyExcludes = buildSafetyExcludes(configDir);
	if (!isRecord(raw)) {
		return {
			...DEFAULT_SETTINGS,
			globalExcludes: safetyExcludes,
			accounts: [],
			mappings: [],
		};
	}

	const rawExcludes = Array.isArray(raw.globalExcludes)
		? raw.globalExcludes.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
		: [];
	const mergedExcludes = Array.from(new Set([...safetyExcludes, ...rawExcludes]));

	const rawAccounts = Array.isArray(raw.accounts) ? raw.accounts : [];
	const accounts: ProviderAccount[] = [];
	for (let i = 0; i < rawAccounts.length; i += 1) {
		const healed = healAccount(rawAccounts[i], i);
		if (healed) {
			accounts.push(healed);
		}
	}

	const rawMappings = Array.isArray(raw.mappings) ? raw.mappings : [];
	const mappings: FolderMapping[] = [];
	for (let i = 0; i < rawMappings.length; i += 1) {
		const healed = healMapping(rawMappings[i], i);
		if (healed) {
			mappings.push(healed);
		}
	}

	return {
		schemaVersion: CURRENT_SCHEMA_VERSION,
		locale: asEnum<LocalePreference>(raw.locale, ['auto', 'en', 'de'], 'auto'),
		notificationLevel: asEnum<NotificationLevel>(raw.notificationLevel, ['all', 'errors-only', 'silent'], 'all'),
		backupRetentionDays: clampNumber(raw.backupRetentionDays, 1, 365, DEFAULT_SETTINGS.backupRetentionDays),
		maxFileSizeMb: clampNumber(raw.maxFileSizeMb, 1, 100, DEFAULT_SETTINGS.maxFileSizeMb),
		commitMessageTemplate: asString(raw.commitMessageTemplate, DEFAULT_SETTINGS.commitMessageTemplate).trim() || DEFAULT_SETTINGS.commitMessageTemplate,
		globalExcludes: mergedExcludes,
		accounts,
		mappings,
	};
}

function healTargetStates(raw: unknown): Record<string, TargetSyncState> {
	if (!isRecord(raw)) {
		return {};
	}
	const output: Record<string, TargetSyncState> = {};
	for (const [key, value] of Object.entries(raw)) {
		if (!isRecord(value)) {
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
			};
		}
		const ownCommitShas = Array.isArray(value.ownCommitShas)
			? value.ownCommitShas.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).slice(-50)
			: undefined;

		let draftBranches: TargetSyncState['draftBranches'];
		if (isRecord(value.draftBranches)) {
			const healedDrafts: Record<string, Record<string, { localPlainSha: string; remoteBlobSha: string }>> = {};
			for (const [branchName, branchFiles] of Object.entries(value.draftBranches)) {
				if (!isRecord(branchFiles)) continue;
				const entries: Record<string, { localPlainSha: string; remoteBlobSha: string }> = {};
				for (const [relPath, entry] of Object.entries(branchFiles)) {
					if (!isRecord(entry)) continue;
					const cleanRel = normalizePosixPath(relPath);
					const localPlainSha = asString(entry.localPlainSha, '');
					const remoteBlobSha = asString(entry.remoteBlobSha, '');
					if (cleanRel && localPlainSha && remoteBlobSha) {
						entries[cleanRel] = { localPlainSha, remoteBlobSha };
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

		output[key] = {
			targetId: asString(value.targetId, key),
			lastCommitSha: typeof value.lastCommitSha === 'string' ? value.lastCommitSha : null,
			lastSyncedAt: typeof value.lastSyncedAt === 'string' ? value.lastSyncedAt : null,
			lastError: typeof value.lastError === 'string' ? value.lastError : null,
			files,
			...(ownCommitShas && ownCommitShas.length > 0 ? { ownCommitShas } : {}),
			...(draftBranches ? { draftBranches } : {}),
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

export function healPersistedData(raw: unknown, configDir?: string): GitWeavePersistedData {
	if (!isRecord(raw)) {
		const defaults = createDefaultPersistedData();
		return {
			...defaults,
			settings: {
				...defaults.settings,
				globalExcludes: buildSafetyExcludes(configDir),
			},
		};
	}
	return {
		settings: healSettings(raw.settings ?? raw, configDir),
		targetStates: healTargetStates(raw.targetStates),
		activeJournal: healJournal(raw.activeJournal),
		recentLogs: healLogs(raw.recentLogs),
	};
}
