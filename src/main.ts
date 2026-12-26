import { Modal, Notice, Platform, Plugin, TFile, TFolder, type Menu, type TAbstractFile } from 'obsidian';
import type {
	FolderMapping,
	GitWeavePersistedData,
	GitWeaveSettings,
	LocalePreference,
	MappingTarget,
	OversizedFileEntry,
	PlannedOperation,
	ProviderAccount,
	SecretFinding,
	SyncJournalEntry,
	SyncLogEntry,
} from './types';
import { CHANGELOG_FOLDER, generateVaultChangelogNote } from './changelog/changelog-generator';
import { clearEncryptionKeyCache } from './crypto/e2ee';
import { formatLocalTime, translate, type TranslationKey } from './i18n';
import { buildIssueRepoFolder, syncRepositoryIssues } from './issues/issue-sync';
import { evaluatePrivacyGate, isExcludeValue, normalizeExcludeKey, stripLeadingFrontmatter } from './privacy/frontmatter-gate';
import { approveSecrets, clearApprovedSecrets, readApprovedSecrets } from './privacy/secret-approvals';
import { scanForSecrets, withOriginalLines } from './privacy/secret-scanner';
import { createForgeProvider } from './providers/factory';
import { ForgeHttpError, validateApiBaseUrl } from './providers/http';
import type { GitForgeProvider } from './providers/provider';
import { GitWeaveSettingTab, type GitWeaveSettingsPluginHost } from './settings';
import type { DeletedNote } from './sync/deleted-notes';
import {
	DRAFT_PASSPHRASE_CHANGED,
	GitWeaveSyncEngine,
	RECOVERY_ACTION_KEYS,
	type ConflictResolutionChoice,
	type DryRunContext,
	type SyncRunOptions,
} from './sync/engine';
import type { JournalRecoveryAction } from './sync/journal';
import { computePlanSummary } from './sync/reconciler';
import { IGNORE_FILE_NAME, ObsidianVaultAdapter } from './sync/snapshots';
import { transformMarkdownOutbound } from './transforms/markdown-pipeline';
import { ChangelogModal } from './ui/changelog-modal';
import { ConflictModal, isEnteredText } from './ui/conflict-modal';
import { DeletedNotesModal, type RestoredNotes } from './ui/deleted-notes-modal';
import { DryRunModal } from './ui/dry-run-modal';
import { CreateIssueModal, SyncIssuesModal } from './ui/issue-modal';
import { LargeFileModal } from './ui/large-file-modal';
import { SecretGuardModal } from './ui/secret-guard-modal';
import { ShareNoteModal } from './ui/share-note-modal';
import { SourceControlView, VIEW_TYPE_SOURCE_CONTROL, type SourceControlHost } from './ui/source-control-view';
import { GitWeaveStatusBar, type StatusBarState } from './ui/status-bar';
import { TimeMachineModal, type TimeMachineModalOptions } from './ui/time-machine-modal';
import { bytesToHex, decodeFallbackSecretScanText, tryDecodeStrictUtf8Text } from './util/encoding';
import {
	isHardExcludedPath,
	isPathExcludedByLayers,
	joinPosixPath,
	normalizePosixPath,
	parseIgnoreFile,
	stripPrefix,
} from './util/paths';
import {
	createDefaultPersistedData,
	DEFAULT_PRIVACY_GATE,
	healPersistedData,
	isSameSettings,
	sanitizeSecretKeyId,
	waitingPassphraseId,
} from './util/settings-healer';

const DEVICE_ID_KEY = 'gitweave-device-id';
const REMINDER_INTERVAL_MS = 10 * 60 * 1000;
const SCHEDULER_TICK_MS = 30 * 1000;

export default class GitWeavePlugin extends Plugin implements GitWeaveSettingsPluginHost, SourceControlHost {
	private persisted: GitWeavePersistedData = createDefaultPersistedData();
	settings: GitWeaveSettings = this.persisted.settings;
	private engine!: GitWeaveSyncEngine;
	private vaultAdapter!: ObsidianVaultAdapter;
	private statusBar: GitWeaveStatusBar | null = null;
	private lastStatusState: StatusBarState = 'ready';
	private lastStatusDetail?: string;
	private readonly onSaveTimers = new Map<string, number>();
	private readonly lastIntervalRunMs = new Map<string, number>();
	private syncQueue: Promise<void> = Promise.resolve();
	private persistedSaveQueue: Promise<void> = Promise.resolve();
	private readonly suppressedScopes = new Map<string, number>();
	private readonly recentNoteShares = new Map<
		TFile,
		{ id: string; accountId: string; filename: string; url: string; isPublic: boolean; savedToNote: boolean }
	>();
	private readonly activeTargetModals = new Map<string, Modal>();
	private readonly activeDryRunModals = new Map<string, Set<Modal>>();
	private readonly activeLargeFileModals = new Map<string, Set<Modal>>();
	private readonly activeTimeMachineModals = new Map<string, Set<Modal>>();
	private readonly activeDeletedNotesModals = new Set<DeletedNotesModal>();
	private isUnloaded = false;
	private runningSyncs = 0;
	private readonly pendingIntervalRuns = new Set<string>();
	/** Mappings whose change-triggered sync waits for other syncs and will still see the latest edits. */
	private readonly waitingOnSaveRuns = new Set<string>();
	private settingTab: GitWeaveSettingTab | null = null;
	/** Targets whose last sync failed or waits for the user, so that a later success elsewhere does not hide them. */
	private readonly targetProblems = new Map<string, 'error' | 'action-needed'>();
	/** Conflict dialogs that wait under a secret dialog, because their answers led to it. */
	private readonly conflictDialogsBelow = new WeakMap<Modal, ConflictModal>();
	/** Branch mode of the sync that opened the dialog of a target. A sync in the other mode does not answer it. */
	private readonly dialogBranchModes = new Map<string, MappingTarget['branchMode']>();
	/** What a target last asked the user, so scheduled syncs do not keep opening the same dialog. */
	private readonly askedAutomatically = new Map<string, { question: string; remindedAt: number }>();
	/** Whether the status bar shows a problem of a target, not of a recovery. */
	private showsTargetProblem = false;

	async onload(): Promise<void> {
		const rawData: unknown = await this.loadData();
		if (this.isUnloaded) {
			return;
		}
		this.persisted = healPersistedData(rawData, this.app.vault.configDir, this.resolveDeviceId());
		this.settings = this.persisted.settings;

		this.vaultAdapter = new ObsidianVaultAdapter(
			this.app,
			(paths, fn) => this.withSuppressedWatchers(paths, fn),
			() => this.settings.locale,
		);
		this.engine = new GitWeaveSyncEngine({
			vault: this.vaultAdapter,
			getProvider: (accountId) => this.resolveProvider(accountId),
			getE2eePassphrase: (mapping) => Promise.resolve(this.app.secretStorage.getSecret(mapping.encryption.secretKeyId)),
			getApprovedSecretKeys: (mapping, target) =>
				readApprovedSecrets(this.app.secretStorage, target.id, mapping.encryption.enabled),
			getPersistedData: () => this.persisted,
			savePersistedData: (next) =>
				this.enqueuePersistedSave(async () => {
					if (this.isUnloaded) {
						throw new Error('GitWeave plugin instance was unloaded.');
					}
					// Drop states of targets that were deleted or retargeted while a sync was still running.
					const liveTargetIds = new Set(
						this.persisted.settings.mappings.flatMap((m) => m.targets.map((t) => t.id)),
					);
					const merged: GitWeavePersistedData = {
						...next,
						settings: this.persisted.settings,
						targetStates: this.keepRenamedFolders(
							Object.fromEntries(
								Object.entries(next.targetStates).filter(
									([targetId]) => liveTargetIds.has(targetId) || targetId in this.persisted.targetStates,
								),
							),
						),
					};
					await this.saveData(merged);
					this.persisted = merged;
					this.settings = merged.settings;
					if (!this.isUnloaded) {
						this.refreshOpenSourceControlViews();
					}
				}),
			getConfigDir: () => this.app.vault.configDir,
			isDisposed: () => this.isUnloaded,
			resolveLinkpath: (linkpath, sourcePath) =>
				this.app.metadataCache.getFirstLinkpathDest(linkpath, sourcePath)?.path ?? null,
		});

		this.registerView(VIEW_TYPE_SOURCE_CONTROL, (leaf) => new SourceControlView(leaf, this));

		this.settingTab = new GitWeaveSettingTab(this.app, this);
		this.addSettingTab(this.settingTab);

		this.addRibbonIcon('git-branch', translate(this.settings.locale, 'ribbonTooltip'), () => {
			this.runUserAction(() => this.openSourceControlView());
		});

		if (!Platform.isMobile) {
			const statusEl = this.addStatusBarItem();
			this.statusBar = new GitWeaveStatusBar(statusEl, () => {
				this.runUserAction(() => this.openSourceControlView());
			});
			this.updateStatusBar('ready');
		}

		this.registerCommands();
		this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => this.addMenuItems(menu, file)));

		this.app.workspace.onLayoutReady(() => {
			if (this.isUnloaded) {
				return;
			}
			this.registerVaultWatchers();
			void this.onWorkspaceReady();
			// Not before the vault is loaded: files Obsidian has not listed yet would look deleted.
			this.registerScheduler();
		});
	}

	onunload(): void {
		this.isUnloaded = true;
		for (const timerId of this.onSaveTimers.values()) {
			window.clearTimeout(timerId);
		}
		this.onSaveTimers.clear();
		for (const targetId of Array.from(this.activeTargetModals.keys())) {
			this.closeTargetDialogs(targetId);
		}
		for (const modalSet of this.activeDryRunModals.values()) {
			for (const modal of Array.from(modalSet)) {
				modal.close();
			}
		}
		this.activeDryRunModals.clear();
		for (const modalSet of this.activeLargeFileModals.values()) {
			for (const modal of Array.from(modalSet)) {
				modal.close();
			}
		}
		this.activeLargeFileModals.clear();
		for (const modalSet of this.activeTimeMachineModals.values()) {
			for (const modal of Array.from(modalSet)) {
				modal.close();
			}
		}
		this.activeTimeMachineModals.clear();
		for (const modal of Array.from(this.activeDeletedNotesModals)) {
			modal.close();
		}
		this.recentNoteShares.clear();
		clearEncryptionKeyCache();
	}

	/** Random ID kept in this device's app storage, never in the synced settings file. */
	private resolveDeviceId(): string {
		const stored: unknown = this.app.loadLocalStorage(DEVICE_ID_KEY);
		if (typeof stored === 'string' && stored.length > 0) {
			return stored;
		}
		const random = new Uint8Array(8);
		crypto.getRandomValues(random);
		const created = bytesToHex(random);
		this.app.saveLocalStorage(DEVICE_ID_KEY, created);
		return created;
	}

	/** Another program, usually a file sync service, replaced `data.json` while Obsidian was running. */
	async onExternalSettingsChange(): Promise<void> {
		await this.enqueuePersistedSave(async () => {
			const raw: unknown = await this.loadData();
			if (this.isUnloaded || raw === null || typeof raw !== 'object') {
				return;
			}
			const incoming = healPersistedData(raw, this.app.vault.configDir, this.persisted.deviceId);
			// Take over the settings, but keep the sync states and logs that describe this running device.
			this.persisted = {
				...this.persisted,
				settings: incoming.settings,
				targetStates: this.computePrunedTargetStates(incoming.settings.mappings),
				otherDevices: incoming.otherDevices ?? this.persisted.otherDevices,
			};
			this.settings = incoming.settings;
			this.closeOrphanedTargetModals(incoming.settings.mappings);
			this.refreshStatusBar();
			this.refreshOpenSourceControlViews();
			// Rows of an open settings tab would otherwise save the old values back.
			this.settingTab?.update();
		});
	}

	private enqueueSync<T>(task: () => Promise<T>): Promise<T> {
		const tracked = async (): Promise<T> => {
			this.runningSyncs += 1;
			try {
				await this.applyWaitingPassphrases();
				return await task();
			} finally {
				this.runningSyncs -= 1;
			}
		};
		const run = this.syncQueue.then(tracked, tracked);
		this.syncQueue = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	private enqueuePersistedSave<T>(task: () => Promise<T>): Promise<T> {
		const run = this.persistedSaveQueue.then(task, task);
		this.persistedSaveQueue = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	private isPathSuppressed(cleanPath: string): boolean {
		if (this.suppressedScopes.size === 0) {
			return false;
		}
		if (this.suppressedScopes.has('*') || this.suppressedScopes.has(cleanPath)) {
			return true;
		}
		for (const scope of this.suppressedScopes.keys()) {
			if (scope.endsWith('/') && cleanPath.startsWith(scope)) {
				return true;
			}
		}
		return false;
	}

	private folderScope(folder: string): string {
		const clean = normalizePosixPath(folder);
		return clean ? `${clean}/` : '*';
	}

	private async withSuppressedWatchers<T>(scopes: string | readonly string[], task: () => Promise<T>): Promise<T> {
		const list = typeof scopes === 'string' ? [scopes] : scopes;
		for (const scope of list) {
			this.suppressedScopes.set(scope, (this.suppressedScopes.get(scope) ?? 0) + 1);
		}
		try {
			return await task();
		} finally {
			for (const scope of list) {
				const next = (this.suppressedScopes.get(scope) ?? 1) - 1;
				if (next <= 0) {
					this.suppressedScopes.delete(scope);
				} else {
					this.suppressedScopes.set(scope, next);
				}
			}
		}
	}

	private async onWorkspaceReady(): Promise<void> {
		if (this.isUnloaded) {
			return;
		}
		if (this.persisted.activeJournal) {
			try {
				const recovered = await this.enqueueSync(() => {
					if (this.isUnloaded) {
						return Promise.resolve(null);
					}
					return this.engine.recoverPendingJournal();
				});
				if (this.isUnloaded) {
					return;
				}
				if (recovered?.failure) {
					this.tell(this.describeRecoveryFailure(recovered.failure));
				} else if (recovered) {
					this.notify(
						'warn',
						translate(this.settings.locale, 'noticeRecovered', {
							action: this.describeRecoveryAction(recovered.recovery.action),
							count: recovered.restoredFiles,
						}),
					);
				}
			} catch (error) {
				if (this.isUnloaded) {
					return;
				}
				this.notify('error', error instanceof Error ? error.message : String(error));
			}
		}

		for (const mapping of this.settings.mappings) {
			if (this.isUnloaded) {
				return;
			}
			if (mapping.enabled && mapping.schedule === 'on-startup') {
				await this.syncMapping(mapping, 'auto', true);
			}
		}
	}

	private describeRecoveryAction(action: JournalRecoveryAction['action']): string {
		return translate(this.settings.locale, RECOVERY_ACTION_KEYS[action]);
	}

	private describeRecoveryFailure(failure: { message: string; snapshotDir: string }): string {
		return translate(this.settings.locale, 'noticeRecoveryFailed', {
			error: failure.message,
			backup: failure.snapshotDir,
		});
	}

	runUserAction(action: () => Promise<void>): void {
		void action().catch((err: unknown) => {
			if (this.isUnloaded) {
				return;
			}
			this.tell(err instanceof Error ? err.message : String(err));
		});
	}

	private registerCommands(): void {
		this.addCommand({
			id: 'sync-all-active-mappings',
			name: translate(this.settings.locale, 'cmdSyncAll'),
			callback: () => {
				this.runUserAction(() => this.syncAllEnabledMappings());
			},
		});

		this.addCommand({
			id: 'preview-sync-plan',
			name: translate(this.settings.locale, 'cmdDryRun'),
			callback: () => {
				const first = this.settings.mappings.find((m) => m.enabled && m.targets.length > 0);
				const firstTarget = first?.targets[0];
				if (!first || !firstTarget) {
					this.tellNoActiveMapping();
					return;
				}
				this.runUserAction(() => this.openDryRunModal(first.id, firstTarget.id, null));
			},
		});

		this.addCommand({
			id: 'open-source-control',
			name: translate(this.settings.locale, 'cmdOpenSourceControl'),
			callback: () => {
				this.runUserAction(() => this.openSourceControlView());
			},
		});

		this.addCommand({
			id: 'open-note-history',
			name: translate(this.settings.locale, 'cmdOpenHistory'),
			checkCallback: (checking: boolean) => {
				const activeFile = this.app.workspace.getActiveFile();
				if (!activeFile) {
					return false;
				}
				if (checking) {
					return true;
				}
				this.runUserAction(() => this.openTimeMachineForFile(activeFile));
				return true;
			},
		});

		this.addCommand({
			id: 'restore-deleted-notes',
			name: translate(this.settings.locale, 'cmdRestoreDeleted'),
			callback: () => this.openDeletedNotesModal(),
		});

		this.addCommand({
			id: 'scan-mapped-secrets',
			name: translate(this.settings.locale, 'cmdScanSecrets'),
			callback: () => {
				this.runUserAction(() => this.scanAllMappedFoldersForSecrets());
			},
		});

		this.addCommand({
			id: 'recover-interrupted-sync',
			name: translate(this.settings.locale, 'cmdRecoverJournal'),
			checkCallback: (checking: boolean) => {
				const hasPending = Boolean(this.getActiveJournal());
				if (checking) {
					return hasPending;
				}
				if (hasPending) {
					this.runUserAction(() => this.recoverJournalFromView());
				}
				return hasPending;
			},
		});

		this.addCommand({
			id: 'share-active-note',
			name: translate(this.settings.locale, 'cmdShareNote'),
			checkCallback: (checking: boolean) => {
				const activeFile = this.app.workspace.getActiveFile();
				if (activeFile?.extension !== 'md') {
					return false;
				}
				if (checking) {
					return true;
				}
				this.runUserAction(() => this.openShareNoteModalForFile(activeFile));
				return true;
			},
		});

		this.addCommand({
			id: 'generate-vault-changelog',
			name: translate(this.settings.locale, 'cmdGenerateChangelog'),
			callback: () => {
				this.openChangelogModal();
			},
		});

		this.addCommand({
			id: 'sync-repository-issues',
			name: translate(this.settings.locale, 'cmdSyncIssues'),
			callback: () => {
				this.openSyncIssuesModal();
			},
		});

		this.addCommand({
			id: 'create-issue-from-note',
			name: translate(this.settings.locale, 'cmdCreateIssue'),
			checkCallback: (checking: boolean) => {
				const activeFile = this.app.workspace.getActiveFile();
				if (activeFile?.extension !== 'md') {
					return false;
				}
				if (checking) {
					return true;
				}
				this.runUserAction(() => this.openCreateIssueModalForFile(activeFile));
				return true;
			},
		});
	}

	/** Adds the actions for a file or folder to its context menu. */
	private addMenuItems(menu: Menu, file: TAbstractFile): void {
		const path = normalizePosixPath(file.path);
		const mappings = this.findMatchingMappingsForPath(path);
		const [mapping] = mappings;
		if (this.isUnloaded || !mapping || isHardExcludedPath(path, this.app.vault.configDir)) {
			return;
		}
		const addItem = (key: TranslationKey, icon: string, action: () => Promise<void> | void): void => {
			menu.addItem((item) =>
				item
					.setSection('gitweave')
					.setTitle(translate(this.settings.locale, key))
					.setIcon(icon)
					.onClick(() => this.runUserAction(async () => action())),
			);
		};
		if (file instanceof TFolder) {
			const folder = stripPrefix(path, mapping.localFolder);
			addItem('menuRestoreDeleted', 'archive-restore', () =>
				this.openDeletedNotesModal(mapping.id, folder ? `/${folder}/` : ''),
			);
			return;
		}
		if (!(file instanceof TFile)) {
			return;
		}
		addItem('menuHistory', 'history', () => this.openTimeMachineForFile(file));
		if (file.extension !== 'md') {
			return;
		}
		if (this.settings.accounts.some((account) => account.kind === 'github' || account.kind === 'gitlab')) {
			addItem('menuShare', 'share-2', () => this.openShareNoteModalForFile(file));
		}
		// Without the privacy gate, a mapping uploads the note whatever its frontmatter says.
		if (mappings.some((item) => !item.privacyGate.enabled)) {
			return;
		}
		const frontmatter: Record<string, unknown> = this.app.metadataCache.getFileCache(file)?.frontmatter ?? {};
		const keys = [...new Set(mappings.map((item) => normalizeExcludeKey(item.privacyGate.excludeFrontmatterKey)))];
		const excludedBy = Object.keys(frontmatter).filter(
			(key) => keys.includes(key.toLowerCase()) && isExcludeValue(frontmatter[key]),
		);
		if (excludedBy.length > 0) {
			addItem('menuInclude', 'refresh-cw', () => this.setNoteExclusion(file, excludedBy, false));
		} else if (frontmatter['private'] === undefined || isExcludeValue(frontmatter['private'])) {
			addItem('menuExclude', 'refresh-cw-off', () => this.setNoteExclusion(file, keys, true));
		}
	}

	/** Sets the frontmatter keys that keep a note out of the sync, or removes them. */
	private async setNoteExclusion(file: TFile, keys: readonly string[], isExcluded: boolean): Promise<void> {
		await this.app.fileManager.processFrontMatter(file, (frontmatter: Record<string, unknown>) => {
			for (const key of keys) {
				// The same key in other letters would count as a duplicate.
				const existing = Object.keys(frontmatter).filter((name) => name.toLowerCase() === key.toLowerCase());
				for (const name of existing) {
					delete frontmatter[name];
				}
				if (isExcluded) {
					frontmatter[existing[0] ?? key] = false;
				}
			}
		});
		this.tell(
			translate(this.settings.locale, isExcluded ? 'menuExcluded' : 'menuIncluded', {
				note: file.basename,
				key: keys.join(', '),
			}),
		);
	}

	private scheduleOnSaveForPath(vaultPath: string): void {
		const cleanPath = normalizePosixPath(vaultPath);
		if (!cleanPath || this.isPathSuppressed(cleanPath) || isHardExcludedPath(cleanPath, this.app.vault.configDir)) {
			return;
		}
		const affected = this.settings.mappings.filter(
			(m) =>
				m.enabled &&
				m.schedule === 'on-save' &&
				(m.localFolder === '' || stripPrefix(cleanPath, m.localFolder) !== null),
		);
		for (const mapping of affected) {
			const existingTimer = this.onSaveTimers.get(mapping.id);
			if (existingTimer !== undefined) {
				window.clearTimeout(existingTimer);
			}
			const mappingId = mapping.id;
			const timerId = window.setTimeout(() => {
				this.onSaveTimers.delete(mappingId);
				if (this.isUnloaded) {
					return;
				}
				if (this.waitingOnSaveRuns.has(mappingId)) {
					return;
				}
				this.waitingOnSaveRuns.add(mappingId);
				void this.syncQueue.then(() => {
					this.waitingOnSaveRuns.delete(mappingId);
					const current = this.settings.mappings.find((m) => m.id === mappingId);
					if (!this.isUnloaded && current && current.enabled && current.schedule === 'on-save') {
						return this.syncMapping(current, 'auto', true);
					}
					return undefined;
				});
			}, 4000);
			this.onSaveTimers.set(mappingId, timerId);
		}
	}

	private registerVaultWatchers(): void {
		// Auto-heal folder mapping paths when the user renames a mapped folder or parent folder inside Obsidian.
		this.registerEvent(
			this.app.vault.on('rename', (file: TAbstractFile, oldPath: string) => {
				if (this.isUnloaded) {
					return;
				}
				if (file instanceof TFolder) {
					const cleanOld = normalizePosixPath(oldPath);
					const cleanNew = normalizePosixPath(file.path);
					this.runUserAction(async () => {
						let mutated = false;
						const changed = await this.updateSettingsWith((current) => {
							const nextMappings = current.mappings.map((mapping) => {
								if (!mapping.localFolder) {
									return mapping;
								}
								if (mapping.localFolder === cleanOld) {
									mutated = true;
									return { ...mapping, localFolder: cleanNew };
								}
								const nested = stripPrefix(mapping.localFolder, cleanOld);
								if (nested !== null) {
									mutated = true;
									return { ...mapping, localFolder: joinPosixPath(cleanNew, nested) };
								}
								return mapping;
							});
							return mutated ? { mappings: nextMappings } : null;
						}, { from: cleanOld, to: cleanNew });
						if (changed && mutated && !this.isUnloaded) {
							// Rows of an open settings tab still hold the old folder and could not be saved anymore.
							this.settingTab?.update();
							this.notify(
								'info',
								translate(this.settings.locale, 'noticeFolderRenamed', {
									oldPath: cleanOld,
									newPath: cleanNew,
								}),
							);
						}
					});
					return;
				}
				if (file instanceof TFile) {
					this.scheduleOnSaveForPath(oldPath);
					this.scheduleOnSaveForPath(file.path);
				}
			}),
		);

		this.registerEvent(
			this.app.vault.on('modify', (file: TAbstractFile) => {
				if (!this.isUnloaded && file instanceof TFile) {
					this.scheduleOnSaveForPath(file.path);
				}
			}),
		);

		this.registerEvent(
			this.app.vault.on('create', (file: TAbstractFile) => {
				if (!this.isUnloaded && file instanceof TFile) {
					this.scheduleOnSaveForPath(file.path);
				}
			}),
		);

		this.registerEvent(
			this.app.vault.on('delete', (file: TAbstractFile) => {
				if (this.isUnloaded) {
					return;
				}
				if (file instanceof TFile) {
					this.recentNoteShares.delete(file);
					this.scheduleOnSaveForPath(file.path);
				} else if (file instanceof TFolder) {
					const prefix = `${normalizePosixPath(file.path)}/`;
					for (const cachedFile of this.recentNoteShares.keys()) {
						if (normalizePosixPath(cachedFile.path).startsWith(prefix)) {
							this.recentNoteShares.delete(cachedFile);
						}
					}
				}
			}),
		);
	}

	private registerScheduler(): void {
		this.registerInterval(
			window.setInterval(() => {
				if (this.isUnloaded) {
					return;
				}
				const nowMs = Date.now();
				for (const mapping of this.settings.mappings) {
					if (!mapping.enabled || mapping.schedule !== 'interval') {
						continue;
					}
					const last = this.lastIntervalRunMs.get(mapping.id) ?? 0;
					const intervalMs = Math.max(1, mapping.intervalMinutes) * 60 * 1000;
					// Skip a tick while the previous run still waits or works, so slow syncs do not pile up.
					// Timers fire a few milliseconds early or late, so take the tick closest to the interval.
					if (nowMs - last >= intervalMs - SCHEDULER_TICK_MS / 2 && !this.pendingIntervalRuns.has(mapping.id)) {
						this.lastIntervalRunMs.set(mapping.id, nowMs);
						this.pendingIntervalRuns.add(mapping.id);
						void this.syncMapping(mapping, 'auto', true).finally(() => {
							this.pendingIntervalRuns.delete(mapping.id);
						});
					}
				}
			}, SCHEDULER_TICK_MS),
		);
	}

	private resolveProvider(accountId: string): Promise<GitForgeProvider> {
		const account = this.settings.accounts.find((a) => a.id === accountId);
		if (!account) {
			return Promise.reject(
				new Error(translate(this.settings.locale, 'noticeAccountMissing', { id: accountId })),
			);
		}
		const token = this.app.secretStorage.getSecret(account.secretKeyId);
		if (!token) {
			return Promise.reject(
				new Error(translate(this.settings.locale, 'noticeTokenMissing', { label: account.label })),
			);
		}
		return Promise.resolve(createForgeProvider(account, token));
	}

	private updateStatusBar(state: StatusBarState, detail?: string): void {
		this.lastStatusState = state;
		this.lastStatusDetail = detail;
		this.statusBar?.update(state, this.settings.locale, detail);
	}

	private notify(level: 'info' | 'warn' | 'error', message: string): void {
		const pref = this.settings.notificationLevel;
		if (pref === 'silent') {
			return;
		}
		if (pref === 'errors-only' && level === 'info') {
			return;
		}
		new Notice(`GitWeave: ${message}`);
	}

	/** Answers a direct user command. Unlike sync notices, these always appear. */
	private tell(message: string): void {
		new Notice(`GitWeave: ${message}`);
	}

	/** Tells the user when a manual command comes before Obsidian has listed all files. */
	private isVaultReady(announce: boolean): boolean {
		if (this.app.workspace.layoutReady) {
			return true;
		}
		if (announce) {
			this.tell(translate(this.settings.locale, 'noticeVaultLoading'));
		}
		return false;
	}

	private refreshOpenSourceControlViews(): void {
		const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_SOURCE_CONTROL);
		for (const leaf of leaves) {
			if (leaf.view instanceof SourceControlView) {
				leaf.view.refreshView();
			}
		}
	}

	// ---- Settings Host API ----

	private async updateSettingsWith(
		updater: (current: GitWeaveSettings) => Partial<GitWeaveSettings> | null,
		/** A folder that was renamed with all its files, so the sync states stay valid. */
		renamedFolder?: { from: string; to: string },
	): Promise<boolean> {
		return this.enqueuePersistedSave(async () => {
			if (this.isUnloaded) {
				return false;
			}
			const patch = updater(this.settings);
			const targetStates = renamedFolder
				? this.moveTargetStates(patch?.mappings ?? this.settings.mappings, renamedFolder)
				: this.persisted.targetStates;
			if (patch === null && targetStates === this.persisted.targetStates) {
				return false;
			}
			const nextSettings: GitWeaveSettings = {
				...this.settings,
				...patch,
			};
			const candidatePersisted: GitWeavePersistedData = {
				...this.persisted,
				settings: nextSettings,
				targetStates,
			};
			await this.saveData(candidatePersisted);
			this.settings = nextSettings;
			this.persisted = candidatePersisted;
			if (this.isUnloaded) {
				return true;
			}
			this.refreshStatusBar();
			this.refreshOpenSourceControlViews();
			return true;
		});
	}

	/**
	 * The engine prepares its data before a save waits in the queue. If the user renamed the mapped folder in
	 * between, the stored state already names the new folder, and the older copy must not undo that.
	 */
	private keepRenamedFolders(
		targetStates: GitWeavePersistedData['targetStates'],
	): GitWeavePersistedData['targetStates'] {
		const next = { ...targetStates };
		for (const mapping of this.persisted.settings.mappings) {
			for (const target of mapping.targets) {
				const state = next[target.id];
				if (state && this.persisted.targetStates[target.id]?.localFolder === mapping.localFolder) {
					next[target.id] = { ...state, localFolder: mapping.localFolder };
				}
			}
		}
		return next;
	}

	/**
	 * Lets sync states follow a renamed folder. The mapping may name the new folder already, if another device
	 * renamed it and shared its settings, and the user now does the same here.
	 */
	private moveTargetStates(
		nextMappings: readonly FolderMapping[],
		renamed: { from: string; to: string },
	): GitWeavePersistedData['targetStates'] {
		const moved: GitWeavePersistedData['targetStates'] = {};
		for (const mapping of nextMappings) {
			const oldFolder = this.settings.mappings.find((m) => m.id === mapping.id)?.localFolder;
			for (const target of mapping.targets) {
				const state = this.persisted.targetStates[target.id];
				const stateFolder = state?.localFolder ?? oldFolder;
				const inside = stateFolder ? stripPrefix(stateFolder, renamed.from) : null;
				if (
					state &&
					inside !== null &&
					stateFolder !== mapping.localFolder &&
					joinPosixPath(renamed.to, inside) === mapping.localFolder
				) {
					moved[target.id] = { ...state, localFolder: mapping.localFolder };
				}
			}
		}
		return Object.keys(moved).length > 0
			? { ...this.persisted.targetStates, ...moved }
			: this.persisted.targetStates;
	}

	async updateSettings(patch: Partial<GitWeaveSettings>): Promise<void> {
		await this.updateSettingsWith(() => patch);
	}

	async saveAccount(account: ProviderAccount, tokenInput: string, openedFrom?: ProviderAccount): Promise<void> {
		await this.enqueuePersistedSave(async () => {
			if (this.isUnloaded) {
				throw new Error('GitWeave plugin instance was unloaded; reopen settings to save.');
			}
			const prevAccount = this.settings.accounts.find((a) => a.id === account.id);
			if (openedFrom && !isSameSettings(prevAccount, openedFrom)) {
				throw new Error(translate(this.settings.locale, 'accountChangedMeanwhile'));
			}
			const normalizedPrevUrl = prevAccount
				? prevAccount.apiBaseUrl.trim().replace(/\/+$/, '')
				: '';
			const normalizedNextUrl = validateApiBaseUrl(account.apiBaseUrl, account.allowInsecureLocalhost);
			const accountRetargeted = Boolean(
				prevAccount &&
					(prevAccount.kind !== account.kind || normalizedPrevUrl !== normalizedNextUrl),
			);
			// Never carry a stored token over to a different host or provider.
			if (accountRetargeted && !tokenInput) {
				throw new Error(translate(this.settings.locale, 'accountTokenRequiredOnRetarget'));
			}
			// A new key ID also protects other devices that share these settings but still hold the old token.
			const savedAccount: ProviderAccount = accountRetargeted
				? {
						...account,
						secretKeyId: sanitizeSecretKeyId(
							`gitweave-token-${account.id}-${Date.now().toString(36)}`,
							account.secretKeyId,
						),
					}
				: account;
			const nextAccounts = prevAccount
				? this.settings.accounts.map((a) => (a.id === account.id ? savedAccount : a))
				: [...this.settings.accounts, savedAccount];
			let nextMappings = this.settings.mappings;
			if (accountRetargeted) {
				const reservedIds = new Set<string>(Object.keys(this.persisted.targetStates));
				for (const existing of this.settings.mappings) {
					for (const target of existing.targets) {
						reservedIds.add(target.id);
					}
				}
				let freshCounter = 1;
				nextMappings = this.settings.mappings.map((mapping) => {
					let mappingChanged = false;
					const rotatedTargets = mapping.targets.map((target) => {
						if (target.accountId !== account.id) {
							return target;
						}
						mappingChanged = true;
						let candidate = `tgt-${Date.now().toString(36)}-${freshCounter++}`;
						while (reservedIds.has(candidate)) {
							candidate = `tgt-${Date.now().toString(36)}-${freshCounter++}`;
						}
						reservedIds.add(candidate);
						return { ...target, id: candidate };
					});
					return mappingChanged ? { ...mapping, targets: rotatedTargets } : mapping;
				});
			}
			const nextTargetStates = accountRetargeted
				? this.computePrunedTargetStates(nextMappings)
				: this.persisted.targetStates;
			const nextSettings: GitWeaveSettings = {
				...this.settings,
				accounts: nextAccounts,
				mappings: nextMappings,
			};
			const candidatePersisted: GitWeavePersistedData = {
				...this.persisted,
				settings: nextSettings,
				targetStates: nextTargetStates,
			};
			await this.saveData(candidatePersisted);
			this.settings = nextSettings;
			this.persisted = candidatePersisted;
			if (tokenInput) {
				this.app.secretStorage.setSecret(savedAccount.secretKeyId, tokenInput);
			}
			if (prevAccount && prevAccount.secretKeyId !== savedAccount.secretKeyId) {
				this.forgetToken(prevAccount.secretKeyId);
			}
			if (this.isUnloaded) {
				return;
			}
			if (accountRetargeted) {
				this.closeOrphanedTargetModals(nextMappings);
			}
			this.refreshStatusBar();
			this.refreshOpenSourceControlViews();
		});
	}

	async deleteAccount(accountId: string): Promise<void> {
		const removed = this.settings.accounts.find((a) => a.id === accountId);
		const saved = await this.updateSettingsWith((current) => ({
			accounts: current.accounts.filter((a) => a.id !== accountId),
		}));
		if (saved && removed) {
			this.forgetToken(removed.secretKeyId);
		}
	}

	/** Obsidian's secret storage has no delete, so overwrite the token unless another account still uses it. */
	private forgetToken(secretKeyId: string): void {
		if (!this.settings.accounts.some((a) => a.secretKeyId === secretKeyId)) {
			this.app.secretStorage.setSecret(secretKeyId, '');
		}
	}

	private computePrunedTargetStates(
		nextMappings: readonly FolderMapping[],
	): GitWeavePersistedData['targetStates'] {
		const remainingTargetIds = new Set<string>();
		for (const mapping of nextMappings) {
			for (const target of mapping.targets) {
				remainingTargetIds.add(target.id);
			}
		}
		const nextTargetStates: GitWeavePersistedData['targetStates'] = {};
		for (const [targetId, state] of Object.entries(this.persisted.targetStates)) {
			if (remainingTargetIds.has(targetId)) {
				nextTargetStates[targetId] = state;
			}
		}
		return nextTargetStates;
	}

	private closeOrphanedTargetModals(nextMappings: readonly FolderMapping[]): void {
		const remainingTargetIds = new Set<string>();
		const remainingMappingIds = new Set<string>();
		for (const mapping of nextMappings) {
			remainingMappingIds.add(mapping.id);
			for (const target of mapping.targets) {
				remainingTargetIds.add(target.id);
			}
		}
		for (const targetId of new Set([...this.activeTargetModals.keys(), ...this.askedAutomatically.keys()])) {
			if (!remainingTargetIds.has(targetId)) {
				this.closeTargetDialogs(targetId);
				this.askedAutomatically.delete(targetId);
				this.dialogBranchModes.delete(targetId);
			}
		}
		for (const [targetId, modalSet] of Array.from(this.activeDryRunModals.entries())) {
			if (!remainingTargetIds.has(targetId)) {
				this.activeDryRunModals.delete(targetId);
				for (const modal of Array.from(modalSet)) {
					modal.close();
				}
			}
		}
		for (const [mappingId, modalSet] of Array.from(this.activeLargeFileModals.entries())) {
			if (!remainingMappingIds.has(mappingId)) {
				this.activeLargeFileModals.delete(mappingId);
				for (const modal of Array.from(modalSet)) {
					modal.close();
				}
			}
		}
		for (const [targetId, modalSet] of Array.from(this.activeTimeMachineModals.entries())) {
			if (!remainingTargetIds.has(targetId)) {
				this.activeTimeMachineModals.delete(targetId);
				for (const modal of Array.from(modalSet)) {
					modal.close();
				}
			}
		}
		for (const modal of Array.from(this.activeDeletedNotesModals)) {
			if (!remainingTargetIds.has(modal.selectedTargetId)) {
				modal.close();
			}
		}
	}

	async saveMapping(
		mapping: FolderMapping,
		e2eePassphraseInput: string,
		openedFrom?: FolderMapping,
	): Promise<void> {
		const replacesPassphrase = await this.persistMapping(mapping, e2eePassphraseInput, openedFrom);
		if (!replacesPassphrase) {
			return;
		}
		// A running sync would record its files as encrypted with the old passphrase and undo the change, so the
		// new one waits for it. The dialog need not. Every queued sync applies waiting passphrases first.
		const isSyncRunning = this.runningSyncs > 0;
		const change = this.enqueueSync(() => Promise.resolve());
		if (isSyncRunning) {
			this.tell(translate(this.settings.locale, 'noticePassphraseWaiting'));
			this.runUserAction(() => change);
		} else {
			await change;
		}
	}

	/** Takes over new passphrases that waited for a sync. They are stored, so they also survive a restart. */
	private async applyWaitingPassphrases(): Promise<void> {
		const { secretStorage } = this.app;
		const secretKeyIds = new Set(this.settings.mappings.map((m) => m.encryption.secretKeyId));
		for (const secretKeyId of secretKeyIds) {
			if (!secretStorage.getSecret(waitingPassphraseId(secretKeyId))) {
				continue;
			}
			await this.enqueuePersistedSave(async () => {
				const passphrase = secretStorage.getSecret(waitingPassphraseId(secretKeyId));
				if (this.isUnloaded || !passphrase) {
					return;
				}
				let { targetStates } = this.persisted;
				for (const mapping of this.settings.mappings) {
					if (mapping.encryption.secretKeyId === secretKeyId) {
						targetStates = this.markForReencryption(targetStates, mapping);
					}
				}
				const candidatePersisted: GitWeavePersistedData = { ...this.persisted, targetStates };
				await this.saveData(candidatePersisted);
				if (this.isUnloaded) {
					// The next plugin instance may have read the settings before this save, so let it start over.
					return;
				}
				this.persisted = candidatePersisted;
				secretStorage.setSecret(secretKeyId, passphrase);
				secretStorage.setSecret(waitingPassphraseId(secretKeyId), '');
				clearEncryptionKeyCache();
			});
		}
	}

	/** Returns whether the passphrase replaces another one, and therefore waits until no sync is running. */
	private storePassphrase(secretKeyId: string, passphrase: string): boolean {
		const { secretStorage } = this.app;
		const stored = secretStorage.getSecret(secretKeyId);
		if (stored && stored !== passphrase) {
			secretStorage.setSecret(waitingPassphraseId(secretKeyId), passphrase);
			return true;
		}
		secretStorage.setSecret(secretKeyId, passphrase);
		// Entering the current passphrase again takes back a change that is still waiting.
		if (secretStorage.getSecret(waitingPassphraseId(secretKeyId))) {
			secretStorage.setSecret(waitingPassphraseId(secretKeyId), '');
		}
		clearEncryptionKeyCache();
		return false;
	}

	private async persistMapping(
		mapping: FolderMapping,
		e2eePassphraseInput: string,
		openedFrom: FolderMapping | undefined,
	): Promise<boolean> {
		return this.enqueuePersistedSave(async () => {
			if (this.isUnloaded) {
				throw new Error('GitWeave plugin instance was unloaded; reopen settings to save.');
			}
			const prevMapping = this.settings.mappings.find((m) => m.id === mapping.id);
			if (openedFrom && !isSameSettings(prevMapping, openedFrom)) {
				throw new Error(translate(this.settings.locale, 'mappingChangedMeanwhile'));
			}
			const reservedIds = new Set<string>(Object.keys(this.persisted.targetStates));
			const otherMappingTargetIds = new Set<string>();
			for (const existing of this.settings.mappings) {
				for (const target of existing.targets) {
					reservedIds.add(target.id);
					if (existing.id !== mapping.id) {
						otherMappingTargetIds.add(target.id);
					}
				}
			}
			const localFolderChanged = Boolean(
				prevMapping && normalizePosixPath(mapping.localFolder) !== normalizePosixPath(prevMapping.localFolder),
			);
			let freshCounter = 1;
			const seenTargetIds = new Set<string>();
			const safeTargets = mapping.targets.map((target) => {
				const prevTarget = prevMapping?.targets.find((t) => t.id === target.id);
				const retargeted = Boolean(
					prevTarget &&
						(localFolderChanged ||
							target.accountId !== prevTarget.accountId ||
							target.owner.trim().toLowerCase() !== prevTarget.owner.trim().toLowerCase() ||
							target.repo.trim().toLowerCase() !== prevTarget.repo.trim().toLowerCase() ||
							(target.branch.trim() || 'main') !== (prevTarget.branch.trim() || 'main') ||
							normalizePosixPath(target.remotePath) !== normalizePosixPath(prevTarget.remotePath)),
				);
				const collides =
					otherMappingTargetIds.has(target.id) ||
					seenTargetIds.has(target.id) ||
					(!prevTarget && Object.prototype.hasOwnProperty.call(this.persisted.targetStates, target.id));
				let targetId = target.id;
				if (retargeted || collides) {
					let candidate = `tgt-${Date.now().toString(36)}-${freshCounter++}`;
					while (reservedIds.has(candidate) || seenTargetIds.has(candidate)) {
						candidate = `tgt-${Date.now().toString(36)}-${freshCounter++}`;
					}
					targetId = candidate;
				}
				reservedIds.add(targetId);
				seenTargetIds.add(targetId);
				return targetId === target.id ? target : { ...target, id: targetId };
			});
			const sanitizedMapping: FolderMapping = {
				...mapping,
				targets: safeTargets,
			};
			const nextMappings = prevMapping
				? this.settings.mappings.map((m) => (m.id === mapping.id ? sanitizedMapping : m))
				: [...this.settings.mappings, sanitizedMapping];
			const nextTargetStates = this.computePrunedTargetStates(nextMappings);
			const nextSettings: GitWeaveSettings = {
				...this.settings,
				mappings: nextMappings,
			};
			const candidatePersisted: GitWeavePersistedData = {
				...this.persisted,
				settings: nextSettings,
				targetStates: nextTargetStates,
			};
			await this.saveData(candidatePersisted);
			this.settings = nextSettings;
			this.persisted = candidatePersisted;
			this.forgetApprovals(prevMapping, sanitizedMapping);
			const replacesPassphrase = e2eePassphraseInput
				? this.storePassphrase(mapping.encryption.secretKeyId, e2eePassphraseInput)
				: false;
			if (this.isUnloaded) {
				return replacesPassphrase;
			}
			this.closeOrphanedTargetModals(nextMappings);
			this.refreshStatusBar();
			this.refreshOpenSourceControlViews();
			return replacesPassphrase;
		});
	}

	/** Permanent approvals belong to one repository, so they end with the target that points to it. */
	private forgetApprovals(before: FolderMapping | undefined, after: FolderMapping | undefined): void {
		for (const { id } of before?.targets ?? []) {
			if (!after?.targets.some((target) => target.id === id)) {
				clearApprovedSecrets(this.app.secretStorage, id);
			}
		}
	}

	/** After a passphrase change the next sync uploads every file again, so one passphrase opens them all. */
	private markForReencryption(
		targetStates: GitWeavePersistedData['targetStates'],
		mapping: FolderMapping,
	): GitWeavePersistedData['targetStates'] {
		const next = { ...targetStates };
		for (const target of mapping.targets) {
			const state = next[target.id];
			if (!state) {
				continue;
			}
			next[target.id] = {
				...state,
				files: Object.fromEntries(
					Object.entries(state.files).map(([path, file]) => [
						path,
						file.encrypted ? { ...file, reencrypt: true } : file,
					]),
				),
				...(state.draftBranches
					? {
							draftBranches: Object.fromEntries(
								Object.entries(state.draftBranches).map(([branch, entries]) => [
									branch,
									Object.fromEntries(
										Object.entries(entries).map(([path, entry]) => [
											path,
											entry.deleted
												? entry
												: { ...entry, localPlainSha: DRAFT_PASSPHRASE_CHANGED, localRawKey: undefined },
										]),
									),
								]),
							),
						}
					: {}),
			};
		}
		return next;
	}

	async deleteMapping(mappingId: string): Promise<void> {
		await this.enqueuePersistedSave(async () => {
			if (this.isUnloaded) {
				return;
			}
			const removed = this.settings.mappings.find((m) => m.id === mappingId);
			const nextMappings = this.settings.mappings.filter((m) => m.id !== mappingId);
			const nextTargetStates = this.computePrunedTargetStates(nextMappings);
			const nextSettings: GitWeaveSettings = {
				...this.settings,
				mappings: nextMappings,
			};
			const candidatePersisted: GitWeavePersistedData = {
				...this.persisted,
				settings: nextSettings,
				targetStates: nextTargetStates,
			};
			await this.saveData(candidatePersisted);
			this.settings = nextSettings;
			this.persisted = candidatePersisted;
			this.forgetApprovals(removed, undefined);
			if (removed && !nextMappings.some((m) => m.encryption.secretKeyId === removed.encryption.secretKeyId)) {
				// Nothing else can use this passphrase: a new mapping gets a new ID.
				const { secretKeyId } = removed.encryption;
				for (const id of [secretKeyId, waitingPassphraseId(secretKeyId)]) {
					if (this.app.secretStorage.getSecret(id)) {
						this.app.secretStorage.setSecret(id, '');
					}
				}
			}
			if (this.isUnloaded) {
				return;
			}
			this.closeOrphanedTargetModals(nextMappings);
			this.refreshStatusBar();
			this.refreshOpenSourceControlViews();
		});
	}

	async reorderMappings(oldIndex: number, newIndex: number): Promise<void> {
		await this.updateSettingsWith((current) => {
			const copy = [...current.mappings];
			const [moved] = copy.splice(oldIndex, 1);
			if (!moved) {
				return null;
			}
			copy.splice(newIndex, 0, moved);
			return { mappings: copy };
		});
	}

	openPluginSettings(): void {
		// Guarded runtime shortcut into Obsidian's internal settings tab manager; degrades safely to a no-op if unavailable.
		const settingManager = (
			this.app as unknown as { setting?: { open?: () => void; openTabById?: (id: string) => void } }
		).setting;
		if (
			settingManager &&
			typeof settingManager.open === 'function' &&
			typeof settingManager.openTabById === 'function'
		) {
			settingManager.open();
			settingManager.openTabById(this.manifest.id);
		}
	}

	// ---- Source Control Host API ----

	getLocale(): LocalePreference {
		return this.settings.locale;
	}

	getMappings(): FolderMapping[] {
		return this.settings.mappings;
	}

	getActiveJournal(): SyncJournalEntry | null {
		// While a sync runs here, its own journal is unfinished but not interrupted.
		return this.runningSyncs > 0 ? null : this.persisted.activeJournal;
	}

	getRecentLogs(): SyncLogEntry[] {
		return this.persisted.recentLogs;
	}

	async openSourceControlView(): Promise<void> {
		if (this.isUnloaded) {
			return;
		}
		const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_SOURCE_CONTROL)[0];
		if (existing) {
			await this.app.workspace.revealLeaf(existing);
			return;
		}
		const leaf = this.app.workspace.getRightLeaf(false);
		if (leaf) {
			await leaf.setViewState({ type: VIEW_TYPE_SOURCE_CONTROL, active: true });
			if (this.isUnloaded) {
				return;
			}
			await this.app.workspace.revealLeaf(leaf);
		}
	}

	private missingMappingError(mappings: readonly FolderMapping[], mappingId: string): Error {
		const label = mappings.find((m) => m.id === mappingId)?.label ?? mappingId;
		return new Error(translate(this.settings.locale, 'syncMappingRemoved', { mapping: label }));
	}

	private findMappingAndTarget(mappingId: string, targetId: string): { mapping: FolderMapping; target: MappingTarget } | null {
		const mapping = this.settings.mappings.find((m) => m.id === mappingId);
		const target = mapping?.targets.find((t) => t.id === targetId);
		if (!mapping || !target) {
			return null;
		}
		return { mapping, target };
	}

	async computeDryRunForView(
		mappingId: string,
		targetId: string,
		stagedPaths: ReadonlySet<string> | null,
		pullRequestMode?: boolean,
	): Promise<DryRunContext | null> {
		if (this.isUnloaded || !this.isVaultReady(true)) {
			return null;
		}
		const pair = this.findMappingAndTarget(mappingId, targetId);
		if (!pair) {
			return null;
		}
		try {
			const overrideBranchMode =
				pullRequestMode === undefined ? undefined : pullRequestMode ? 'pull-request' : 'direct';
			return await this.engine.computeDryRun(pair.mapping, pair.target, {
				stagedPaths,
				overrideBranchMode,
			});
		} catch (error) {
			if (!this.isUnloaded) {
				this.tell(error instanceof Error ? error.message : String(error));
			}
			return null;
		}
	}

	async openDryRunModal(
		mappingId: string,
		targetId: string,
		stagedPaths: ReadonlySet<string> | null,
		pullRequestMode?: boolean,
		commitMessage?: string,
		onSyncCompleted?: () => void,
		shouldOpen?: () => boolean,
	): Promise<void> {
		if (this.isUnloaded) {
			return;
		}
		const pair = this.findMappingAndTarget(mappingId, targetId);
		if (!pair) {
			return;
		}
		const ctx = await this.computeDryRunForView(mappingId, targetId, stagedPaths, pullRequestMode);
		if (!ctx || this.isUnloaded || (shouldOpen && !shouldOpen())) {
			return;
		}
		const livePair = this.findMappingAndTarget(mappingId, targetId);
		if (!livePair) {
			return;
		}
		const overrideBranchMode =
			pullRequestMode === undefined ? undefined : pullRequestMode ? 'pull-request' : 'direct';
		const remappedOps =
			stagedPaths === null
				? ctx.plan.operations
				: ctx.plan.operations.map((op) =>
						(op.kind === 'conflict' ||
							op.kind === 'three-way-merge' ||
							op.kind === 'blocked-by-secret') &&
						!stagedPaths.has(op.path)
							? { ...op, kind: 'unstaged-skip' as const, byteDelta: 0 }
							: op,
					);
		const displayPlan =
			stagedPaths === null
				? ctx.plan
				: {
						...ctx.plan,
						operations: remappedOps,
						secretFindings: ctx.plan.secretFindings.filter((f) => stagedPaths.has(f.path)),
						summary: computePlanSummary(remappedOps),
					};
		const modal = new DryRunModal({
			app: this.app,
			locale: this.settings.locale,
			plan: displayPlan,
			hasPendingDraftWork: ctx.hasPendingDraftWork,
			mappingEnabled: livePair.mapping.enabled,
			loadDiff: (op) => {
				if (this.isUnloaded) {
					return Promise.reject(new Error('GitWeave plugin instance was unloaded.'));
				}
				const currentPair = this.findMappingAndTarget(mappingId, targetId);
				if (!currentPair) {
					return Promise.reject(new Error(translate(this.settings.locale, 'scNoMappingsTitle')));
				}
				return this.engine.previewOperationDiff(currentPair.mapping, currentPair.target, ctx, op);
			},
			onExecute: async () => {
				const ok = await this.executeTargetWithModals(
					livePair.mapping,
					livePair.target,
					{
						stagedPaths,
						confirmedPlan: true,
						overrideBranchMode,
						...(commitMessage ? { commitMessage } : {}),
					},
					'manual',
					true,
				);
				if (ok) {
					onSyncCompleted?.();
				}
			},
			onIgnoreLargeFile: (file) => {
				this.openLargeFileModal(livePair.mapping.id, file, () => {
					this.refreshOpenSourceControlViews();
				});
			},
			onModalClose: () => {
				const set = this.activeDryRunModals.get(targetId);
				if (set) {
					set.delete(modal);
					if (set.size === 0) {
						this.activeDryRunModals.delete(targetId);
					}
				}
			},
		});
		let dryRunSet = this.activeDryRunModals.get(targetId);
		if (!dryRunSet) {
			dryRunSet = new Set<Modal>();
			this.activeDryRunModals.set(targetId, dryRunSet);
		}
		dryRunSet.add(modal);
		modal.open();
	}

	openLargeFileModal(mappingId: string, file: OversizedFileEntry, onRuleAdded: () => void): void {
		if (this.isUnloaded) {
			return;
		}
		const mapping = this.settings.mappings.find((m) => m.id === mappingId);
		if (!mapping) {
			return;
		}
		const modal = new LargeFileModal({
			app: this.app,
			locale: this.settings.locale,
			file,
			maxFileSizeMb: this.settings.maxFileSizeMb,
			onAddIgnoreRule: async (pattern) => {
				if (this.isUnloaded) {
					throw new Error('GitWeave plugin instance was unloaded.');
				}
				const liveMapping = this.settings.mappings.find((m) => m.id === mappingId);
				if (!liveMapping) {
					throw new Error(translate(this.settings.locale, 'scNoMappingsTitle'));
				}
				const result = await this.engine.addIgnoreRuleForMapping(liveMapping, pattern);
				if (!this.isUnloaded) {
					onRuleAdded();
				}
				return result;
			},
			onModalClose: () => {
				const set = this.activeLargeFileModals.get(mappingId);
				if (set) {
					set.delete(modal);
					if (set.size === 0) {
						this.activeLargeFileModals.delete(mappingId);
					}
				}
			},
		});
		let largeSet = this.activeLargeFileModals.get(mappingId);
		if (!largeSet) {
			largeSet = new Set<Modal>();
			this.activeLargeFileModals.set(mappingId, largeSet);
		}
		largeSet.add(modal);
		modal.open();
	}

	async openFileDiffFromView(
		mappingId: string,
		targetId: string,
		ctx: DryRunContext,
		op: PlannedOperation,
		pullRequestMode?: boolean,
		commitMessage?: string,
		onSyncCompleted?: () => void,
	): Promise<void> {
		if (this.isUnloaded) {
			return;
		}
		const pair = this.findMappingAndTarget(mappingId, targetId);
		if (!pair) {
			return;
		}
		const stagedSet = new Set<string>([op.path]);
		if (op.previousPath) {
			stagedSet.add(op.previousPath);
		}
		const singleOpPlan = {
			...ctx.plan,
			operations: [op],
			secretFindings: ctx.plan.secretFindings.filter((f) => stagedSet.has(f.path)),
			oversizedFiles: (ctx.plan.oversizedFiles ?? []).filter((f) => stagedSet.has(f.path)),
			summary: computePlanSummary([op]),
		};
		const overrideBranchMode =
			pullRequestMode === undefined ? undefined : pullRequestMode ? 'pull-request' : 'direct';
		const additionalPullCount = ctx.plan.operations.filter(
			(item) => item !== op && item.kind.startsWith('pull-'),
		).length;
		const modal = new DryRunModal({
			app: this.app,
			locale: this.settings.locale,
			plan: singleOpPlan,
			mappingEnabled: pair.mapping.enabled,
			additionalPullCount,
			loadDiff: (targetOp) => {
				if (this.isUnloaded) {
					return Promise.reject(new Error('GitWeave plugin instance was unloaded.'));
				}
				const currentPair = this.findMappingAndTarget(mappingId, targetId);
				if (!currentPair) {
					return Promise.reject(new Error(translate(this.settings.locale, 'scNoMappingsTitle')));
				}
				return this.engine.previewOperationDiff(currentPair.mapping, currentPair.target, ctx, targetOp);
			},
			onExecute: async () => {
				const ok = await this.executeTargetWithModals(
					pair.mapping,
					pair.target,
					{
						stagedPaths: stagedSet,
						overrideBranchMode,
						...(commitMessage ? { commitMessage } : {}),
					},
					'manual',
					true,
				);
				if (ok) {
					onSyncCompleted?.();
				}
			},
			onModalClose: () => {
				const set = this.activeDryRunModals.get(targetId);
				if (set) {
					set.delete(modal);
					if (set.size === 0) {
						this.activeDryRunModals.delete(targetId);
					}
				}
			},
		});
		let dryRunSet = this.activeDryRunModals.get(targetId);
		if (!dryRunSet) {
			dryRunSet = new Set<Modal>();
			this.activeDryRunModals.set(targetId, dryRunSet);
		}
		dryRunSet.add(modal);
		modal.open();
	}

	async runSyncFromView(params: {
		mappingId: string;
		targetId: string;
		stagedPaths: ReadonlySet<string> | null;
		commitMessage: string;
		pullRequestMode: boolean;
	}): Promise<boolean> {
		const pair = this.findMappingAndTarget(params.mappingId, params.targetId);
		if (!pair) {
			return false;
		}
		return this.executeTargetWithModals(
			pair.mapping,
			pair.target,
			{
				stagedPaths: params.stagedPaths,
				commitMessage: params.commitMessage,
				overrideBranchMode: params.pullRequestMode ? 'pull-request' : 'direct',
			},
			'manual',
			true,
		);
	}

	async recoverJournalFromView(): Promise<void> {
		if (this.isUnloaded || !this.isVaultReady(true)) {
			return;
		}
		try {
			const res = await this.enqueueSync(() => {
				if (this.isUnloaded) {
					return Promise.resolve(null);
				}
				return this.engine.recoverPendingJournal();
			});
			if (this.isUnloaded) {
				return;
			}
			if (res?.failure) {
				this.updateStatusBar('error');
				this.tell(this.describeRecoveryFailure(res.failure));
			} else if (res) {
				this.tell(
					translate(this.settings.locale, 'noticeRecoveryComplete', {
						action: this.describeRecoveryAction(res.recovery.action),
						count: res.restoredFiles,
					}),
				);
				this.updateStatusBar('ready');
			}
		} catch (error) {
			if (this.isUnloaded) {
				return;
			}
			this.updateStatusBar('error');
			this.tell(error instanceof Error ? error.message : String(error));
		}
	}

	// ---- Sync Execution Orchestration ----

	private tellNoActiveMapping(): void {
		this.tell(
			translate(
				this.settings.locale,
				this.settings.mappings.length > 0 ? 'noticeAllMappingsPaused' : 'scNoMappingsTitle',
			),
		);
	}

	async syncAllEnabledMappings(): Promise<void> {
		const enabled = this.settings.mappings.filter((m) => m.enabled);
		if (enabled.length === 0) {
			this.tellNoActiveMapping();
			return;
		}
		for (const mapping of enabled) {
			await this.syncMapping(mapping, 'manual', true);
		}
	}

	async syncMapping(
		mapping: FolderMapping,
		trigger: 'manual' | 'auto' = 'manual',
		requireEnabled = trigger === 'auto',
	): Promise<void> {
		for (const target of mapping.targets) {
			await this.executeTargetWithModals(mapping, target, {}, trigger, requireEnabled);
		}
	}

	private async executeTargetWithModals(
		mapping: FolderMapping,
		target: MappingTarget,
		options: SyncRunOptions,
		trigger: 'manual' | 'auto' = 'manual',
		requireEnabled = trigger === 'auto',
	): Promise<boolean> {
		try {
			if (this.isUnloaded || !this.isVaultReady(trigger === 'manual')) {
				return false;
			}
			// Always resolve fresh mapping/target inside the queue so privacy/E2EE/folder updates apply immediately.
			const queued = await this.enqueueSync(async () => {
				if (this.isUnloaded) {
					return { result: null, pausedLabel: null as string | null, missingTarget: false };
				}
				const livePair = this.findMappingAndTarget(mapping.id, target.id);
				if (!livePair) {
					return { result: null, pausedLabel: null as string | null, missingTarget: true };
				}
				if (requireEnabled && !livePair.mapping.enabled) {
					return { result: null, pausedLabel: livePair.mapping.label, missingTarget: false };
				}
				this.showsTargetProblem = false;
				this.updateStatusBar('syncing');
				const syncResult = await this.engine.executeSync(livePair.mapping, livePair.target, options);
				return { result: syncResult, pausedLabel: null as string | null, missingTarget: false, livePair };
			});
			const { result, pausedLabel, missingTarget } = queued;

			if (!result || this.isUnloaded) {
				if (!this.isUnloaded && missingTarget && trigger === 'manual') {
					this.tell(translate(this.settings.locale, 'syncMappingRemoved', { mapping: mapping.label }));
				} else if (!this.isUnloaded && pausedLabel && trigger === 'manual') {
					this.tell(`${pausedLabel}: ${translate(this.settings.locale, 'statusPaused')}`);
				}
				return false;
			}

			if (
				(result.status === 'blocked-secret' || result.status === 'needs-conflict-resolution') &&
				!this.findMappingAndTarget(mapping.id, target.id)
			) {
				this.updateStatusBar('ready');
				return false;
			}

			const syncedMapping = queued.livePair?.mapping ?? mapping;
			const syncedTarget = queued.livePair?.target ?? target;
			let askedBefore: { question: string; remindedAt: number } | undefined;
			// If the user closed the dialog, scheduled syncs do not open it again for the same files.
			if (result.status === 'blocked-secret' || result.status === 'needs-conflict-resolution') {
				const question = JSON.stringify([
					result.status,
					...result.conflicts,
					...result.secretFindings.map((finding) => `${finding.path}\n${finding.ruleId}\n${finding.redactedPreview}`),
				]);
				// A scheduled sync knows neither the options nor the answers behind an open dialog, so it never replaces one.
				if (
					trigger === 'auto' &&
					(this.activeTargetModals.has(target.id) || this.askedAutomatically.get(target.id)?.question === question)
				) {
					this.showTargetResult(target.id, 'action-needed');
					this.remindWithoutStatusBar(target.id, `${mapping.label}: ${result.message}`);
					return false;
				}
				askedBefore = this.askedAutomatically.get(target.id);
				this.askedAutomatically.set(target.id, { question, remindedAt: Date.now() });
				this.dialogBranchModes.set(target.id, options.overrideBranchMode ?? syncedTarget.branchMode);
			}

			if (result.status === 'blocked-secret') {
				this.showTargetResult(target.id, 'action-needed');
				// A conflict dialog holds the decisions that led here. It stays below and is there again afterwards.
				const openDialog = this.activeTargetModals.get(target.id);
				const conflictBelow =
					openDialog instanceof ConflictModal ? openDialog : openDialog && this.conflictDialogsBelow.get(openDialog);
				if (openDialog !== conflictBelow) {
					openDialog?.close();
				}
				const showSecretModal = (modal: SecretGuardModal): void => {
					if (conflictBelow) {
						this.conflictDialogsBelow.set(modal, conflictBelow);
					}
					this.activeTargetModals.set(target.id, modal);
					modal.open();
				};
				const forgetSecretModal = (modal: SecretGuardModal): void => {
					if (this.activeTargetModals.get(target.id) !== modal) {
						return;
					}
					if (conflictBelow?.isStillShown) {
						this.activeTargetModals.set(target.id, conflictBelow);
						if (askedBefore) {
							this.askedAutomatically.set(target.id, askedBefore);
						}
					} else {
						this.activeTargetModals.delete(target.id);
					}
				};
				const nextApproved = new Set<string>(options.approvedSecretFingerprints ?? []);
				for (const finding of result.secretFindings) {
					if (finding.fingerprint) {
						nextApproved.add(finding.fingerprint);
					}
				}
				const secretFindings = result.secretFindings;
				const approvalKeys = secretFindings.flatMap((finding) => finding.approvalKey ?? []);
				const allowAlways = {
					// Without a checksum for every finding, the push would stop again right away.
					...(approvalKeys.length === secretFindings.length
						? {
								onAllowAlways: (): void =>
									approveSecrets(
										this.app.secretStorage,
										target.id,
										syncedMapping.encryption.enabled,
										approvalKeys,
									),
							}
						: {}),
					destination: this.describeTarget(syncedTarget),
				};
				if (trigger === 'auto') {
					const modal = new SecretGuardModal({
						app: this.app,
						locale: this.settings.locale,
						findings: secretFindings,
						...allowAlways,
						onOverrideOnce: async () => {
							await this.executeTargetWithModals(
								mapping,
								target,
								{
									...options,
									approvedSecretFingerprints: nextApproved,
								},
								'manual',
								requireEnabled,
							);
						},
						onModalClose: () => {
							forgetSecretModal(modal);
						},
					});
					showSecretModal(modal);
					return false;
				}
				return await new Promise<boolean>((resolveModal) => {
					let continued = false;
					const modal = new SecretGuardModal({
						app: this.app,
						locale: this.settings.locale,
						findings: secretFindings,
						...allowAlways,
						onOverrideOnce: async () => {
							continued = true;
							try {
								const ok = await this.executeTargetWithModals(
									mapping,
									target,
									{
										...options,
										approvedSecretFingerprints: nextApproved,
									},
									'manual',
									requireEnabled,
								);
								resolveModal(ok);
							} catch {
								resolveModal(false);
							}
						},
						onModalClose: () => {
							forgetSecretModal(modal);
							queueMicrotask(() => {
								if (!continued) {
									resolveModal(false);
								}
							});
						},
					});
					showSecretModal(modal);
				});
			}

			if (result.status === 'needs-conflict-resolution' && result.conflictItems) {
				this.showTargetResult(target.id, 'action-needed');
				const closed = this.closeTargetDialogs(target.id);
				const earlierChoices = { ...options.resolvedConflicts, ...closed.choices };
				const conflictItems = result.conflictItems;
				if (trigger === 'auto') {
					const modal = new ConflictModal({
						app: this.app,
						locale: this.settings.locale,
						conflicts: conflictItems,
						earlierChoices,
						earlierTexts: closed.texts,
						onResolve: async (resolutions) => {
							return this.executeTargetWithModals(
								mapping,
								target,
								{
									...options,
									resolvedConflicts: {
										...earlierChoices,
										...resolutions,
									},
								},
								'manual',
								requireEnabled,
							);
						},
						onModalClose: () => {
							if (this.activeTargetModals.get(target.id) === modal) {
								this.activeTargetModals.delete(target.id);
							}
						},
					});
					this.activeTargetModals.set(target.id, modal);
					modal.open();
					return false;
				}
				return await new Promise<boolean>((resolveModal) => {
					let continued = false;
					const modal = new ConflictModal({
						app: this.app,
						locale: this.settings.locale,
						conflicts: conflictItems,
						earlierChoices,
						earlierTexts: closed.texts,
						onResolve: async (resolutions) => {
							continued = true;
							try {
								const ok = await this.executeTargetWithModals(
									mapping,
									target,
									{
										...options,
										resolvedConflicts: {
											...earlierChoices,
											...resolutions,
										},
									},
									'manual',
									requireEnabled,
								);
								if (ok) {
									resolveModal(true);
									return true;
								}
								if (this.activeTargetModals.get(target.id) === modal) {
									continued = false;
								} else {
									resolveModal(false);
								}
								return false;
							} catch (error) {
								if (this.activeTargetModals.get(target.id) === modal) {
									continued = false;
									throw error;
								}
								resolveModal(false);
								return false;
							}
						},
						onModalClose: () => {
							if (this.activeTargetModals.get(target.id) === modal) {
								this.activeTargetModals.delete(target.id);
							}
							queueMicrotask(() => {
								if (!continued) {
									resolveModal(false);
								}
							});
						},
					});
					this.activeTargetModals.set(target.id, modal);
					modal.open();
				});
			}

			if (result.status === 'error' || result.status === 'aborted') {
				this.showTargetResult(target.id, 'error');
				this.notify('error', result.message);
				return false;
			}

			this.showTargetResult(target.id, 'synced');
			const unusedTexts = (result.unusedResolutions ?? []).filter((path) =>
				isEnteredText(options.resolvedConflicts?.[path]),
			);
			const answeredDialog = this.activeTargetModals.get(target.id);
			if (trigger === 'auto') {
				this.closeSettledDialog(syncedMapping, syncedTarget);
			} else if (unusedTexts.length > 0) {
				const dialog =
					answeredDialog instanceof ConflictModal
						? answeredDialog
						: this.openTextsToCopy(target.id, options.resolvedConflicts ?? {});
				dialog.showSettled(unusedTexts);
			}
			if (result.pullRequest) {
				this.notify(
					'info',
					`${result.message} PR #${result.pullRequest.number}: ${result.pullRequest.url}`,
				);
			} else if (result.status === 'synced') {
				this.notify('info', result.message);
			} else if (trigger === 'manual') {
				this.notify('info', `${mapping.label}: ${result.message}`);
			}
			return true;
		} catch (error) {
			if (this.isUnloaded) {
				return false;
			}
			this.showTargetResult(target.id, 'error');
			this.notify('error', error instanceof Error ? error.message : String(error));
			return false;
		}
	}

	/** Forgets problems of paused and removed targets, because no later sync would clear them. */
	private forgetInactiveProblems(exceptPausedTargetId?: string): void {
		const syncedTargetIds = new Set(
			this.settings.mappings.flatMap((m) =>
				m.targets.filter((t) => m.enabled || t.id === exceptPausedTargetId).map((t) => t.id),
			),
		);
		for (const id of Array.from(this.targetProblems.keys())) {
			if (!syncedTargetIds.has(id)) {
				this.targetProblems.delete(id);
			}
		}
	}

	/** Mobile has no status bar, so a mapping that waits for an answer says so now and then. */
	private remindWithoutStatusBar(targetId: string, message: string): void {
		const asked = this.askedAutomatically.get(targetId);
		if (!this.statusBar && asked && Date.now() - asked.remindedAt >= REMINDER_INTERVAL_MS) {
			this.askedAutomatically.set(targetId, { ...asked, remindedAt: Date.now() });
			this.notify('warn', message);
		}
	}

	/** Shows the last status again after the settings changed. */
	private refreshStatusBar(): void {
		this.forgetInactiveProblems();
		if (this.showsTargetProblem) {
			this.showTargetProblems('ready');
		} else {
			this.updateStatusBar(this.lastStatusState, this.lastStatusDetail);
		}
	}

	private showTargetProblems(otherwise: 'ready' | 'synced'): void {
		const problems = Array.from(this.targetProblems.values());
		this.showsTargetProblem = problems.length > 0;
		if (problems.length > 0) {
			this.updateStatusBar(problems.includes('error') ? 'error' : 'action-needed');
		} else if (otherwise === 'synced') {
			this.updateStatusBar('synced', formatLocalTime(new Date(), this.settings.locale));
		} else {
			this.updateStatusBar('ready');
		}
	}

	/** Names a target so that two mirrors of a repository on different hosts can be told apart. */
	private describeTarget(target: MappingTarget): string {
		const { accounts } = this.settings;
		const account = accounts.find(({ id }) => id === target.accountId);
		const isAmbiguous = accounts.some(({ id, label }) => id !== account?.id && label === account?.label);
		const host = account && `${account.label}${isAmbiguous ? ` (${account.apiBaseUrl})` : ''}: `;
		return `${host ?? ''}${target.owner}/${target.repo}@${target.branch}`;
	}

	/** Closes the dialogs of a target and returns what the user entered in them. */
	private closeTargetDialogs(targetId: string): {
		choices: Record<string, ConflictResolutionChoice>;
		texts: Record<string, string>;
	} {
		const top = this.activeTargetModals.get(targetId);
		const below = top && this.conflictDialogsBelow.get(top);
		const conflictDialog = top instanceof ConflictModal ? top : below;
		const entered = {
			choices: conflictDialog?.enteredChoices ?? {},
			texts: conflictDialog?.enteredTexts ?? {},
		};
		this.activeTargetModals.delete(targetId);
		top?.close();
		below?.close();
		return entered;
	}

	/** The user closed the dialog while its answers were on their way, and then the sync could not use the text. */
	private openTextsToCopy(targetId: string, earlierChoices: Record<string, ConflictResolutionChoice>): ConflictModal {
		const modal = new ConflictModal({
			app: this.app,
			locale: this.settings.locale,
			conflicts: [],
			earlierChoices,
			onResolve: () => Promise.resolve(false),
			onModalClose: () => {
				if (this.activeTargetModals.get(targetId) === modal) {
					this.activeTargetModals.delete(targetId);
				}
			},
		});
		if (!this.activeTargetModals.has(targetId)) {
			this.activeTargetModals.set(targetId, modal);
		}
		modal.open();
		return modal;
	}

	/** The question of an open dialog is settled once a scheduled sync gets through without asking it. */
	private closeSettledDialog(mapping: FolderMapping, target: MappingTarget): void {
		const top = this.activeTargetModals.get(target.id);
		if (!top || (this.dialogBranchModes.get(target.id) ?? target.branchMode) !== target.branchMode) {
			return;
		}
		const conflictDialog = top instanceof ConflictModal ? top : this.conflictDialogsBelow.get(top);
		if (top !== conflictDialog) {
			top.close();
		}
		// Closing the secret dialog brought back the question of the dialog below, which is settled as well.
		this.askedAutomatically.delete(target.id);
		const enteredPaths = Object.keys(conflictDialog?.enteredTexts ?? {});
		if (conflictDialog?.isStillShown && enteredPaths.length > 0) {
			conflictDialog.showSettled(enteredPaths);
			return;
		}
		conflictDialog?.close();
		this.tell(translate(this.settings.locale, 'dialogSettled', { mapping: mapping.label }));
	}

	private showTargetResult(targetId: string, result: 'synced' | 'error' | 'action-needed'): void {
		if (result === 'synced') {
			this.targetProblems.delete(targetId);
			this.askedAutomatically.delete(targetId);
		} else {
			this.targetProblems.set(targetId, result);
		}
		this.forgetInactiveProblems(targetId);
		this.showTargetProblems(result === 'synced' ? 'synced' : 'ready');
	}

	// ---- Note Share, Changelog & Issues ----

	private stripFrontmatterBlock(markdown: string): string {
		return stripLeadingFrontmatter(markdown);
	}

	/** Active mappings that contain the path. The one for the innermost folder comes first. */
	private findMatchingMappingsForPath(cleanPath: string): FolderMapping[] {
		return this.settings.mappings
			.filter(
				(m) =>
					m.enabled &&
					m.targets.length > 0 &&
					(m.localFolder === '' || stripPrefix(cleanPath, m.localFolder) !== null),
			)
			.sort((a, b) => b.localFolder.length - a.localFolder.length);
	}

	private findAllMappingsContainingPath(cleanPath: string): FolderMapping[] {
		return this.settings.mappings.filter(
			(m) => m.localFolder === '' || stripPrefix(cleanPath, m.localFolder) !== null,
		);
	}

	private evaluateAllMatchingPrivacyGates(
		cleanPath: string,
		rawText: string,
		matchingMappings: readonly FolderMapping[],
	): { allowed: boolean; transformedContent: string; allowedRuleIds: string[]; hasEncryptedMapping: boolean } {
		if (matchingMappings.length === 0) {
			const gate = evaluatePrivacyGate(cleanPath, rawText, DEFAULT_PRIVACY_GATE);
			return {
				allowed: gate.allowed,
				transformedContent: gate.transformedContent,
				allowedRuleIds: [...DEFAULT_PRIVACY_GATE.allowedRuleIds],
				hasEncryptedMapping: false,
			};
		}

		let currentContent = rawText;
		let allowedRuleIntersection: Set<string> | null = null;
		let hasEncryptedMapping = false;

		for (const mapping of matchingMappings) {
			if (mapping.encryption.enabled) {
				hasEncryptedMapping = true;
			}
			const gate = evaluatePrivacyGate(cleanPath, currentContent, mapping.privacyGate);
			if (!gate.allowed) {
				return {
					allowed: false,
					transformedContent: rawText,
					allowedRuleIds: [],
					hasEncryptedMapping,
				};
			}
			currentContent = gate.transformedContent;
			const nextRules = new Set(mapping.privacyGate.allowedRuleIds);
			if (allowedRuleIntersection === null) {
				allowedRuleIntersection = nextRules;
			} else {
				const intersection = new Set<string>();
				for (const ruleId of allowedRuleIntersection) {
					if (nextRules.has(ruleId)) {
						intersection.add(ruleId);
					}
				}
				allowedRuleIntersection = intersection;
			}
		}

		return {
			allowed: true,
			transformedContent: currentContent,
			allowedRuleIds: Array.from(allowedRuleIntersection ?? []),
			hasEncryptedMapping,
		};
	}

	private async openShareNoteModalForFile(file: TFile): Promise<void> {
		if (this.isUnloaded) {
			return;
		}
		const supportedAccounts = this.settings.accounts.filter(
			(a) => a.kind === 'github' || a.kind === 'gitlab',
		);
		if (supportedAccounts.length === 0) {
			this.tell(translate(this.settings.locale, 'shareNoSupportedAccount'));
			return;
		}

		const cleanPath = normalizePosixPath(file.path);
		const matchingMappings = this.findMatchingMappingsForPath(cleanPath);
		const privacyMappings = this.findAllMappingsContainingPath(cleanPath);
		const primaryMapping = matchingMappings[0] ?? privacyMappings[0];
		const rawText = await this.app.vault.cachedRead(file);
		if (this.isUnloaded) {
			return;
		}

		const gate = this.evaluateAllMatchingPrivacyGates(cleanPath, rawText, privacyMappings);
		if (!gate.allowed) {
			this.tell(translate(this.settings.locale, 'sharePrivacyBlocked'));
			return;
		}

		const transformed = transformMarkdownOutbound(gate.transformedContent, {
			profile: 'github-commonmark',
			noteRelativePath: cleanPath,
			assetRemoteDir: primaryMapping?.assetRemoteDir ?? 'assets',
		});

		const secrets = [
			...scanForSecrets(cleanPath, file.name, gate.allowedRuleIds),
			...withOriginalLines(
				scanForSecrets(cleanPath, transformed.content, gate.allowedRuleIds),
				rawText,
				transformed.content,
			),
		];
		if (secrets.length > 0) {
			this.tell(translate(this.settings.locale, 'shareSecretBlocked', { count: secrets.length }));
			new SecretGuardModal({
				app: this.app,
				locale: this.settings.locale,
				findings: secrets,
				auditOnly: true,
			}).open();
			return;
		}

		const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter;
		const cachedShare = this.recentNoteShares.get(file);
		// If the share was written to the note and is gone from it now, the user removed it on purpose.
		const wasUnlinked = Boolean(
			cachedShare?.savedToNote &&
				!rawText
					.split(/\r?\n/)
					.some((line) => line.startsWith('gitweave_share_id:') && line.includes(cachedShare.id)),
		);
		const validCachedShare =
			cachedShare && !wasUnlinked && supportedAccounts.some((a) => a.id === cachedShare.accountId)
				? cachedShare
				: undefined;
		const fmShareId =
			typeof frontmatter?.['gitweave_share_id'] === 'string' && frontmatter['gitweave_share_id'].trim().length > 0
				? frontmatter['gitweave_share_id'].trim()
				: undefined;
		const fmAccountId =
			typeof frontmatter?.['gitweave_share_account'] === 'string' &&
			supportedAccounts.some((a) => a.id === frontmatter['gitweave_share_account'])
				? frontmatter['gitweave_share_account']
				: undefined;
		const fmFilename =
			typeof frontmatter?.['gitweave_share_filename'] === 'string'
				? frontmatter['gitweave_share_filename']
				: undefined;

		const existingShareId = fmShareId ?? validCachedShare?.id;
		const existingIsPublic = fmShareId
			? frontmatter?.['gitweave_share_public'] === true
			: (validCachedShare?.isPublic ?? false);
		const storedAccountId = fmShareId ? fmAccountId : validCachedShare?.accountId;
		const existingFilename = fmShareId ? fmFilename : validCachedShare?.filename;
		const defaultAccountId = storedAccountId ?? supportedAccounts[0]?.id ?? '';

		let currentShareId = existingShareId;
		let currentAccountId = storedAccountId;
		let currentFilename = existingFilename;
		let currentIsPublic = existingIsPublic;

		new ShareNoteModal({
			app: this.app,
			locale: this.settings.locale,
			accounts: supportedAccounts,
			defaultAccountId,
			defaultDescription: file.basename,
			existingShareId: currentShareId,
			existingAccountId: currentAccountId,
			existingIsPublic,
			requiresPlaintextConfirmation: gate.hasEncryptedMapping,
			onShare: async ({ accountId, description, isPublic }) => {
				if (this.isUnloaded) {
					throw new Error('GitWeave plugin instance was unloaded.');
				}
				const effectiveDesc = description || file.basename;
				const shareSecrets = scanForSecrets(
					cleanPath,
					`${file.name}\n${effectiveDesc}\n${transformed.content}`,
					gate.allowedRuleIds,
				);
				if (shareSecrets.length > 0) {
					throw new Error(
						translate(this.settings.locale, 'shareSecretBlocked', { count: shareSecrets.length }),
					);
				}
				const sameAccount = Boolean(currentShareId && currentAccountId && accountId === currentAccountId);
				const provider = await this.resolveProvider(accountId);
				if (this.isUnloaded) {
					throw new Error('GitWeave plugin instance was unloaded.');
				}
				const shareResult = await provider.upsertNoteShare({
					filename: file.name,
					previousFilename: sameAccount ? currentFilename : undefined,
					content: transformed.content,
					description: effectiveDesc,
					isPublic,
					existingId: sameAccount ? currentShareId : undefined,
				});
				if (this.isUnloaded) {
					return shareResult;
				}
				// Record remote share identity immediately (and in plugin cache) so retries or reopened modals update in place even if local frontmatter fails.
				currentShareId = shareResult.id;
				currentAccountId = accountId;
				currentFilename = file.name;
				// An update keeps the visibility the share was created with.
				currentIsPublic = shareResult.isPublic ?? (shareResult.updated ? currentIsPublic : isPublic);
				const isPublicShare = currentIsPublic;
				const cacheEntry = {
					id: shareResult.id,
					accountId,
					filename: file.name,
					url: shareResult.url,
					isPublic: isPublicShare,
				};
				this.recentNoteShares.set(file, { ...cacheEntry, savedToNote: false });
				try {
					await this.withSuppressedWatchers(cleanPath, () =>
						this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
							fm['gitweave_share_id'] = shareResult.id;
							fm['gitweave_share_account'] = accountId;
							fm['gitweave_share_filename'] = file.name;
							fm['gitweave_share_url'] = shareResult.url;
							if (isPublicShare) {
								fm['gitweave_share_public'] = true;
							} else {
								delete fm['gitweave_share_public'];
							}
						}),
					);
					this.recentNoteShares.set(file, { ...cacheEntry, savedToNote: true });
				} catch (fmError: unknown) {
					if (!this.isUnloaded) {
						this.tell(
							translate(this.settings.locale, 'shareFrontmatterWarning', {
								url: shareResult.url,
								error: fmError instanceof Error ? fmError.message : String(fmError),
							}),
						);
					}
				}
				return shareResult;
			},
		}).open();
	}

	private openChangelogModal(): void {
		if (this.isUnloaded) {
			return;
		}
		const mappings = this.settings.mappings.filter((m) => m.enabled && m.targets.length > 0);
		if (mappings.length === 0) {
			this.tellNoActiveMapping();
			return;
		}
		new ChangelogModal({
			app: this.app,
			locale: this.settings.locale,
			mappings,
			onGenerate: async (mappingId, targetId, windowDays) => {
				if (this.isUnloaded) {
					throw new Error('GitWeave plugin instance was unloaded.');
				}
				const pair = this.findMappingAndTarget(mappingId, targetId);
				if (!pair) {
					throw this.missingMappingError(mappings, mappingId);
				}
				const provider = await this.resolveProvider(pair.target.accountId);
				if (this.isUnloaded) {
					throw new Error('GitWeave plugin instance was unloaded.');
				}
				const res = await this.withSuppressedWatchers(this.folderScope(CHANGELOG_FOLDER), () =>
					generateVaultChangelogNote({
						vault: this.vaultAdapter,
						provider,
						mapping: pair.mapping,
						target: pair.target,
						windowDays,
						locale: this.settings.locale,
						isDisposed: () => this.isUnloaded,
					}),
				);
				if (!this.isUnloaded) {
					await this.app.workspace.openLinkText(res.filePath, '', false);
				}
				return res;
			},
		}).open();
	}

	private openSyncIssuesModal(): void {
		if (this.isUnloaded || !this.isVaultReady(true)) {
			return;
		}
		const mappings = this.settings.mappings.filter((m) => m.enabled && m.targets.length > 0);
		if (mappings.length === 0) {
			this.tellNoActiveMapping();
			return;
		}
		new SyncIssuesModal({
			app: this.app,
			locale: this.settings.locale,
			mappings,
			onSync: (mappingId, targetId, includeClosed) =>
				this.enqueueSync(async () => {
					if (this.isUnloaded) {
						throw new Error('GitWeave plugin instance was unloaded.');
					}
					const pair = this.findMappingAndTarget(mappingId, targetId);
					if (!pair) {
						throw this.missingMappingError(mappings, mappingId);
					}
					const provider = await this.resolveProvider(pair.target.accountId);
					if (this.isUnloaded) {
						throw new Error('GitWeave plugin instance was unloaded.');
					}
					const issuesScope = this.folderScope(
						buildIssueRepoFolder(pair.mapping.localFolder, pair.target.owner, pair.target.repo),
					);
					return this.withSuppressedWatchers(issuesScope, () =>
						syncRepositoryIssues({
							vault: this.vaultAdapter,
							provider,
							mapping: pair.mapping,
							target: pair.target,
							includeClosed,
							locale: this.settings.locale,
							isDisposed: () => this.isUnloaded,
							hasFolderMoved: () => {
								const live = this.findMappingAndTarget(mappingId, targetId);
								return (
									!live ||
									normalizePosixPath(live.mapping.localFolder) !==
										normalizePosixPath(pair.mapping.localFolder)
								);
							},
						}),
					);
				}),
		}).open();
	}

	private async openCreateIssueModalForFile(file: TFile): Promise<void> {
		if (this.isUnloaded) {
			return;
		}
		const mappings = this.settings.mappings.filter((m) => m.enabled && m.targets.length > 0);
		if (mappings.length === 0) {
			this.tellNoActiveMapping();
			return;
		}
		const cleanPath = normalizePosixPath(file.path);
		const matchingMappings = this.findMatchingMappingsForPath(cleanPath);
		const privacyMappings = this.findAllMappingsContainingPath(cleanPath);
		const matched = matchingMappings[0];
		const orderedMappings = matched
			? [matched, ...mappings.filter((m) => m.id !== matched.id)]
			: mappings;
		const rawText = await this.app.vault.cachedRead(file);
		if (this.isUnloaded) {
			return;
		}
		const gate = this.evaluateAllMatchingPrivacyGates(cleanPath, rawText, privacyMappings);
		if (!gate.allowed) {
			this.tell(translate(this.settings.locale, 'sharePrivacyBlocked'));
			return;
		}
		const bodyWithoutFm = this.stripFrontmatterBlock(gate.transformedContent);
		const transformed = transformMarkdownOutbound(bodyWithoutFm, {
			profile: 'github-commonmark',
			noteRelativePath: cleanPath,
			assetRemoteDir: (matched ?? privacyMappings[0])?.assetRemoteDir ?? 'assets',
			bodyOnly: true,
		});

		const secrets = [
			...scanForSecrets(cleanPath, file.basename, gate.allowedRuleIds),
			...withOriginalLines(
				scanForSecrets(cleanPath, transformed.content, gate.allowedRuleIds),
				rawText,
				transformed.content,
			),
		];
		if (secrets.length > 0) {
			this.tell(translate(this.settings.locale, 'shareSecretBlocked', { count: secrets.length }));
			new SecretGuardModal({
				app: this.app,
				locale: this.settings.locale,
				findings: secrets,
				auditOnly: true,
			}).open();
			return;
		}

		new CreateIssueModal({
			app: this.app,
			locale: this.settings.locale,
			mappings: orderedMappings,
			defaultTitle: file.basename,
			defaultBody: transformed.content,
			requiresPlaintextConfirmation: gate.hasEncryptedMapping,
			onCreate: async ({ mappingId, targetId, title, body, labels }) => {
				if (this.isUnloaded) {
					throw new Error('GitWeave plugin instance was unloaded.');
				}
				const pair = this.findMappingAndTarget(mappingId, targetId);
				if (!pair) {
					throw this.missingMappingError(mappings, mappingId);
				}
				const targetRules = pair.mapping.privacyGate.allowedRuleIds.filter((id) =>
					gate.allowedRuleIds.includes(id),
				);
				const editedSecrets = scanForSecrets(
					cleanPath,
					`${title}\n${labels.join(', ')}\n${body}`,
					targetRules,
				);
				if (editedSecrets.length > 0) {
					throw new Error(
						translate(this.settings.locale, 'shareSecretBlocked', { count: editedSecrets.length }),
					);
				}
				const provider = await this.resolveProvider(pair.target.accountId);
				if (this.isUnloaded) {
					throw new Error('GitWeave plugin instance was unloaded.');
				}
				// Enforce the public-repository safety lock on issue creation too.
				if (pair.mapping.requirePrivateRepo) {
					const repoInfo = await provider.getRepositoryInfo(pair.target.owner, pair.target.repo);
					if (this.isUnloaded) {
						throw new Error('GitWeave plugin instance was unloaded.');
					}
					if (!repoInfo.isPrivate) {
						throw new Error(
							translate(this.settings.locale, 'issueRepoNotPrivate', {
								repo: repoInfo.fullName,
								mapping: pair.mapping.label,
							}),
						);
					}
				}
				if (this.isUnloaded) {
					throw new Error('GitWeave plugin instance was unloaded.');
				}
				const issue = await provider.createIssue(pair.target.owner, pair.target.repo, {
					title,
					body,
					labels,
				});
				if (this.isUnloaded) {
					return issue;
				}
				try {
					await this.withSuppressedWatchers(cleanPath, () =>
						this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
							fm['gitweave_issue'] = issue.number;
							fm['issue_state'] = issue.state;
							fm['issue_remote_state'] = issue.state;
							fm['issue_repo'] = `${pair.target.owner}/${pair.target.repo}`;
							fm['issue_url'] = issue.url;
						}),
					);
				} catch (fmError: unknown) {
					if (!this.isUnloaded) {
						this.tell(
							translate(this.settings.locale, 'issueFrontmatterWarning', {
								number: issue.number,
								url: issue.url,
								error: fmError instanceof Error ? fmError.message : String(fmError),
							}),
						);
					}
				}
				return issue;
			},
		}).open();
	}

	// ---- Note Time-Machine & Secret Scan ----

	private async openTimeMachineForFile(file: TFile): Promise<void> {
		if (this.isUnloaded) {
			return;
		}
		const cleanPath = normalizePosixPath(file.path);
		const [mapping] = this.findMatchingMappingsForPath(cleanPath);
		const target = mapping?.targets[0];
		if (!mapping || !target) {
			this.tell(translate(this.settings.locale, 'historyNoMapping'));
			return;
		}

		const currentText = await this.app.vault.cachedRead(file);
		if (this.isUnloaded) {
			return;
		}
		const initialLive = this.findMappingAndTarget(mapping.id, target.id);
		if (!initialLive || !initialLive.mapping.enabled) {
			this.tell(translate(this.settings.locale, 'historyNoMapping'));
			return;
		}
		const requireLivePair = (): { mapping: FolderMapping; target: MappingTarget } => {
			if (this.isUnloaded) {
				throw new Error('GitWeave plugin instance was unloaded.');
			}
			const live = this.findMappingAndTarget(mapping.id, target.id);
			if (!live || !live.mapping.enabled) {
				throw new Error(translate(this.settings.locale, 'historyNoMapping'));
			}
			return live;
		};
		this.openTimeMachineModal(target.id, {
			filePath: cleanPath,
			currentText: this.engine.normalizeForHistory(mapping, cleanPath, currentText),
			loadHistory: async (cursor) => {
				const livePair = requireLivePair();
				return this.engine.loadNoteHistory(livePair.mapping, livePair.target, cleanPath, cursor);
			},
			loadRevisionText: async (entry) => {
				const livePair = requireLivePair();
				return this.engine.readNoteRevisionText(livePair.mapping, livePair.target, entry.sha, entry.remotePath);
			},
			restoreRevision: async (entry, asCopy) => {
				const restored = await this.enqueueSync(() => {
					const livePair = requireLivePair();
					return this.engine.restoreNoteRevision(
						livePair.mapping,
						livePair.target,
						entry.sha,
						cleanPath,
						asCopy,
						entry.remotePath,
					);
				});
				// GitWeave ignores its own writes, but a restored note is a change the user wants to sync.
				this.scheduleOnSaveForPath(restored.targetPath);
				return restored;
			},
		});
	}

	/** Opens the dialog and remembers it, so it closes when its target is removed. */
	private openTimeMachineModal(
		targetId: string,
		options: Omit<TimeMachineModalOptions, 'app' | 'locale' | 'onModalClose'>,
	): void {
		const modal = new TimeMachineModal({
			app: this.app,
			locale: this.settings.locale,
			...options,
			onModalClose: () => {
				const set = this.activeTimeMachineModals.get(targetId);
				set?.delete(modal);
				if (set?.size === 0) {
					this.activeTimeMachineModals.delete(targetId);
				}
			},
		});
		const modalSet = this.activeTimeMachineModals.get(targetId) ?? new Set<Modal>();
		modalSet.add(modal);
		this.activeTimeMachineModals.set(targetId, modalSet);
		modal.open();
	}

	// ---- Deleted Notes ----

	openDeletedNotesModal(mappingId?: string, filter?: string): void {
		if (this.isUnloaded || !this.isVaultReady(true)) {
			return;
		}
		const mappings = this.settings.mappings.filter((m) => m.enabled && m.targets.length > 0);
		if (mappings.length === 0) {
			this.tellNoActiveMapping();
			return;
		}
		const requirePair = (id: string, targetId: string): { mapping: FolderMapping; target: MappingTarget } => {
			if (this.isUnloaded) {
				throw new Error('GitWeave plugin instance was unloaded.');
			}
			const pair = this.findMappingAndTarget(id, targetId);
			if (!pair) {
				throw this.missingMappingError(mappings, id);
			}
			return pair;
		};
		const modal = new DeletedNotesModal({
			app: this.app,
			locale: this.settings.locale,
			mappings,
			mappingId,
			filter,
			search: async (id, targetId, hooks) => {
				const { mapping, target } = requirePair(id, targetId);
				return this.engine.findDeletedNotes(mapping, target, {
					onProgress: hooks.onProgress,
					isCancelled: () => this.isUnloaded || hooks.isCancelled(),
				});
			},
			restore: async (id, targetId, notes, hooks) => {
				const restoredPaths: string[] = [];
				const outcome = await this.enqueueSync(async () => {
					const restored: DeletedNote[] = [];
					const failures: RestoredNotes['failures'] = [];
					for (const [index, note] of notes.entries()) {
						if (this.isUnloaded || hooks.isCancelled()) {
							break;
						}
						try {
							const { mapping, target } = requirePair(id, targetId);
							restoredPaths.push(await this.engine.restoreDeletedNote(mapping, target, note));
							restored.push(note);
						} catch (error: unknown) {
							failures.push({ note, error: error instanceof Error ? error.message : String(error) });
							if (error instanceof ForgeHttpError && error.isRateLimit) {
								failures.push(...notes.slice(index + 1).map((rest) => ({ note: rest, error: error.message })));
								break;
							}
						}
						hooks.onProgress(index + 1);
					}
					return { restored, failures };
				});
				for (const path of restoredPaths) {
					// GitWeave ignores its own writes, but a restored note is a change the user wants to sync.
					this.scheduleOnSaveForPath(path);
				}
				return outcome;
			},
			openPreview: (id, targetId, note, onRestored) => {
				const vaultPath = joinPosixPath(requirePair(id, targetId).mapping.localFolder, note.path);
				this.openTimeMachineModal(targetId, {
					filePath: vaultPath,
					currentText: null,
					loadHistory: async (cursor) => {
						const { mapping, target } = requirePair(id, targetId);
						return this.engine.loadDeletedNoteHistory(mapping, target, note, cursor);
					},
					loadRevisionText: async (entry) => {
						const { mapping, target } = requirePair(id, targetId);
						return this.engine.readNoteRevisionText(mapping, target, entry.sha, entry.remotePath);
					},
					restoreRevision: async (entry) => {
						const targetPath = await this.enqueueSync(() => {
							const { mapping, target } = requirePair(id, targetId);
							return this.engine.restoreDeletedNote(mapping, target, note, entry);
						});
						this.scheduleOnSaveForPath(targetPath);
						onRestored();
						return { targetPath, snapshotDir: null };
					},
				});
			},
			onModalClose: () => this.activeDeletedNotesModals.delete(modal),
		});
		this.activeDeletedNotesModals.add(modal);
		modal.open();
	}

	async scanAllMappedFoldersForSecrets(): Promise<void> {
		if (this.isUnloaded || !this.isVaultReady(true)) {
			return;
		}
		try {
			if (!this.settings.mappings.some((m) => m.enabled)) {
				this.tellNoActiveMapping();
				return;
			}
			const findings: SecretFinding[] = [];
			const configDir = this.app.vault.configDir;
			const maxBytes = this.settings.maxFileSizeMb * 1024 * 1024;

			for (const mapping of this.settings.mappings) {
				if (this.isUnloaded) {
					return;
				}
				if (!mapping.enabled) continue;
				const ignorePath = joinPosixPath(mapping.localFolder, IGNORE_FILE_NAME);
				const folderPatterns: string[] = [];
				if (this.vaultAdapter.fileExists(ignorePath)) {
					const rawIgnore = tryDecodeStrictUtf8Text(await this.vaultAdapter.readBinary(ignorePath));
					if (this.isUnloaded) {
						return;
					}
					if (rawIgnore === null) {
						findings.push({
							path: ignorePath,
							line: 1,
							ruleId: 'unreadable-ignore-file',
							ruleLabel: 'Non-UTF-8 or NUL-containing gitweave.ignore (exclusion rules could not be read)',
							redactedPreview: translate(this.settings.locale, 'secretPreviewUnreadable'),
						});
					} else {
						folderPatterns.push(...parseIgnoreFile(rawIgnore));
					}
				}

				const approvals = mapping.targets.map((target) =>
					readApprovedSecrets(this.app.secretStorage, target.id, mapping.encryption.enabled),
				);
				const files = this.vaultAdapter.listFilesUnder(mapping.localFolder);
				for (const entry of files) {
					if (this.isUnloaded) {
						return;
					}
					const relPath = mapping.localFolder ? stripPrefix(entry.path, mapping.localFolder) : entry.path;
					if (!relPath || relPath === IGNORE_FILE_NAME) continue;
					if (
						isPathExcludedByLayers(entry.path, this.settings.globalExcludes, [], configDir) ||
						isPathExcludedByLayers(relPath, this.settings.globalExcludes, folderPatterns, configDir)
					) {
						continue;
					}
					if (entry.size > maxBytes) continue;

					const bytes = await this.vaultAdapter.readBinary(entry.path);
					if (this.isUnloaded) {
						return;
					}
					// Approvals belong to the path inside the mapping, while the dialog shows the path in the vault.
					const scan = (text: string): SecretFinding[] =>
						scanForSecrets(relPath, text, mapping.privacyGate.allowedRuleIds).map((finding) => ({
							...finding,
							path: entry.path,
							isAlwaysAllowed: approvals.every((keys) => keys.has(finding.approvalKey ?? '')),
						}));
					const rawText = tryDecodeStrictUtf8Text(bytes);
					if (rawText === null) {
						if (relPath.toLowerCase().endsWith('.md')) {
							findings.push({
								path: entry.path,
								line: 1,
								ruleId: 'unreadable-markdown-encoding',
								ruleLabel: 'Non-UTF-8 or NUL-containing Markdown (cannot verify privacy/secrets)',
								redactedPreview: translate(this.settings.locale, 'secretPreviewUnreadable'),
							});
						} else {
							const fallbackText = decodeFallbackSecretScanText(relPath, bytes);
							if (fallbackText !== undefined) {
								findings.push(...scan(fallbackText));
							}
						}
						continue;
					}
					const gate = evaluatePrivacyGate(relPath, rawText, mapping.privacyGate);
					if (!gate.allowed) continue;

					const found = scan(gate.transformedContent);
					findings.push(...withOriginalLines(found, rawText, gate.transformedContent));
				}
			}

			if (this.isUnloaded) {
				return;
			}

			if (findings.length === 0) {
				this.tell(translate(this.settings.locale, 'secretScanClean'));
				return;
			}

			// Mappings can overlap, and then the same note is scanned more than once.
			const uniqueFindings = Array.from(
				findings
					.reduce((unique, finding) => {
						const key = JSON.stringify([finding.path, finding.line, finding.ruleId, finding.redactedPreview]);
						const other = unique.get(key);
						// It stops a sync as long as one of the mappings has not allowed it.
						const isAlwaysAllowed = finding.isAlwaysAllowed && (other?.isAlwaysAllowed ?? true);
						return unique.set(key, { ...finding, isAlwaysAllowed });
					}, new Map<string, SecretFinding>())
					.values(),
			);
			this.tell(translate(this.settings.locale, 'secretScanFound', { count: uniqueFindings.length }));
			new SecretGuardModal({
				app: this.app,
				locale: this.settings.locale,
				findings: uniqueFindings,
				auditOnly: true,
			}).open();
		} catch (err: unknown) {
			if (!this.isUnloaded) {
				const message = err instanceof Error ? err.message : String(err);
				this.tell(message);
			}
		}
	}
}
