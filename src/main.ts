import { Modal, Notice, Platform, Plugin, TFile, TFolder, type TAbstractFile } from 'obsidian';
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
import { formatLocalTime, translate } from './i18n';
import { buildIssueRepoFolder, syncRepositoryIssues } from './issues/issue-sync';
import { evaluatePrivacyGate, stripLeadingFrontmatter } from './privacy/frontmatter-gate';
import { scanForSecrets } from './privacy/secret-scanner';
import { createForgeProvider } from './providers/factory';
import { validateApiBaseUrl } from './providers/http';
import type { GitForgeProvider } from './providers/provider';
import { GitWeaveSettingTab, type GitWeaveSettingsPluginHost } from './settings';
import { GitWeaveSyncEngine, type DryRunContext, type SyncRunOptions } from './sync/engine';
import { computePlanSummary } from './sync/reconciler';
import { IGNORE_FILE_NAME, ObsidianVaultAdapter } from './sync/snapshots';
import { transformMarkdownOutbound } from './transforms/markdown-pipeline';
import { ChangelogModal } from './ui/changelog-modal';
import { ConflictModal } from './ui/conflict-modal';
import { DryRunModal } from './ui/dry-run-modal';
import { CreateIssueModal, SyncIssuesModal } from './ui/issue-modal';
import { LargeFileModal } from './ui/large-file-modal';
import { SecretGuardModal } from './ui/secret-guard-modal';
import { ShareNoteModal } from './ui/share-note-modal';
import { SourceControlView, VIEW_TYPE_SOURCE_CONTROL, type SourceControlHost } from './ui/source-control-view';
import { GitWeaveStatusBar, type StatusBarState } from './ui/status-bar';
import { TimeMachineModal } from './ui/time-machine-modal';
import { decodeFallbackSecretScanText, tryDecodeStrictUtf8Text } from './util/encoding';
import {
	isHardExcludedPath,
	isPathExcludedByLayers,
	joinPosixPath,
	normalizePosixPath,
	parseIgnoreFile,
	stripPrefix,
} from './util/paths';
import { createDefaultPersistedData, DEFAULT_PRIVACY_GATE, healPersistedData } from './util/settings-healer';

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
	private readonly recentNoteShares = new Map<TFile, { id: string; accountId: string; filename: string; url: string }>();
	private readonly activeTargetModals = new Map<string, Modal>();
	private readonly activeDryRunModals = new Map<string, Set<Modal>>();
	private readonly activeLargeFileModals = new Map<string, Set<Modal>>();
	private readonly activeTimeMachineModals = new Map<string, Set<Modal>>();
	private isUnloaded = false;

	async onload(): Promise<void> {
		const rawData: unknown = await this.loadData();
		if (this.isUnloaded) {
			return;
		}
		this.persisted = healPersistedData(rawData, this.app.vault.configDir);
		this.settings = this.persisted.settings;

		this.vaultAdapter = new ObsidianVaultAdapter(this.app, (paths, fn) =>
			this.withSuppressedWatchers(paths, fn),
		);
		this.engine = new GitWeaveSyncEngine({
			vault: this.vaultAdapter,
			getProvider: (accountId) => this.resolveProvider(accountId),
			getE2eePassphrase: (mapping) => Promise.resolve(this.app.secretStorage.getSecret(mapping.encryption.secretKeyId)),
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
						targetStates: Object.fromEntries(
							Object.entries(next.targetStates).filter(
								([targetId]) => liveTargetIds.has(targetId) || targetId in this.persisted.targetStates,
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
		});

		this.registerView(VIEW_TYPE_SOURCE_CONTROL, (leaf) => new SourceControlView(leaf, this));

		this.addSettingTab(new GitWeaveSettingTab(this.app, this));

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
		this.registerScheduler();

		this.app.workspace.onLayoutReady(() => {
			if (this.isUnloaded) {
				return;
			}
			this.registerVaultWatchers();
			void this.onWorkspaceReady();
		});
	}

	onunload(): void {
		this.isUnloaded = true;
		for (const timerId of this.onSaveTimers.values()) {
			window.clearTimeout(timerId);
		}
		this.onSaveTimers.clear();
		for (const modal of this.activeTargetModals.values()) {
			modal.close();
		}
		this.activeTargetModals.clear();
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
		this.recentNoteShares.clear();
		clearEncryptionKeyCache();
	}

	private enqueueSync<T>(task: () => Promise<T>): Promise<T> {
		const run = this.syncQueue.then(task, task);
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
				if (recovered) {
					this.notify(
						'warn',
						translate(this.settings.locale, 'noticeRecovered', {
							action: recovered.recovery.action,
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

	runUserAction(action: () => Promise<void>): void {
		void action().catch((err: unknown) => {
			if (this.isUnloaded) {
				return;
			}
			const message = err instanceof Error ? err.message : String(err);
			this.notify('error', message);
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
					this.notify('warn', translate(this.settings.locale, 'scNoMappingsTitle'));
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
				const hasPending = Boolean(this.persisted.activeJournal);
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
				if (!activeFile) {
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
				if (!activeFile) {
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
				const current = this.settings.mappings.find((m) => m.id === mappingId);
				if (current && current.enabled && current.schedule === 'on-save') {
					void this.syncMapping(current, 'auto', true);
				}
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
						const changed = await this.updateSettingsWith((current) => {
							let mutated = false;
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
						});
						if (changed && !this.isUnloaded) {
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
					if (nowMs - last >= intervalMs) {
						this.lastIntervalRunMs.set(mapping.id, nowMs);
						void this.syncMapping(mapping, 'auto', true);
					}
				}
			}, 30000),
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
	): Promise<boolean> {
		return this.enqueuePersistedSave(async () => {
			if (this.isUnloaded) {
				return false;
			}
			const patch = updater(this.settings);
			if (patch === null) {
				return false;
			}
			const nextSettings: GitWeaveSettings = {
				...this.settings,
				...patch,
			};
			const candidatePersisted: GitWeavePersistedData = {
				...this.persisted,
				settings: nextSettings,
			};
			await this.saveData(candidatePersisted);
			this.settings = nextSettings;
			this.persisted = candidatePersisted;
			if (this.isUnloaded) {
				return true;
			}
			this.updateStatusBar(this.lastStatusState, this.lastStatusDetail);
			this.refreshOpenSourceControlViews();
			return true;
		});
	}

	async updateSettings(patch: Partial<GitWeaveSettings>): Promise<void> {
		await this.updateSettingsWith(() => patch);
	}

	async saveAccount(account: ProviderAccount, tokenInput: string): Promise<void> {
		await this.enqueuePersistedSave(async () => {
			if (this.isUnloaded) {
				throw new Error('GitWeave plugin instance was unloaded; reopen settings to save.');
			}
			const prevAccount = this.settings.accounts.find((a) => a.id === account.id);
			const nextAccounts = prevAccount
				? this.settings.accounts.map((a) => (a.id === account.id ? account : a))
				: [...this.settings.accounts, account];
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
				this.app.secretStorage.setSecret(account.secretKeyId, tokenInput);
			}
			if (this.isUnloaded) {
				return;
			}
			if (accountRetargeted) {
				this.closeOrphanedTargetModals(nextMappings);
			}
			this.updateStatusBar(this.lastStatusState, this.lastStatusDetail);
			this.refreshOpenSourceControlViews();
		});
	}

	async deleteAccountAt(index: number): Promise<void> {
		await this.updateSettingsWith((current) => ({
			accounts: current.accounts.filter((_, i) => i !== index),
		}));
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
		for (const [targetId, modal] of Array.from(this.activeTargetModals.entries())) {
			if (!remainingTargetIds.has(targetId)) {
				this.activeTargetModals.delete(targetId);
				modal.close();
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
	}

	async saveMapping(mapping: FolderMapping, e2eePassphraseInput: string): Promise<void> {
		await this.enqueuePersistedSave(async () => {
			if (this.isUnloaded) {
				throw new Error('GitWeave plugin instance was unloaded; reopen settings to save.');
			}
			const prevMapping = this.settings.mappings.find((m) => m.id === mapping.id);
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
			if (e2eePassphraseInput) {
				this.app.secretStorage.setSecret(mapping.encryption.secretKeyId, e2eePassphraseInput);
				clearEncryptionKeyCache();
			}
			if (this.isUnloaded) {
				return;
			}
			this.closeOrphanedTargetModals(nextMappings);
			this.updateStatusBar(this.lastStatusState, this.lastStatusDetail);
			this.refreshOpenSourceControlViews();
		});
	}

	async deleteMappingAt(index: number): Promise<void> {
		await this.enqueuePersistedSave(async () => {
			if (this.isUnloaded) {
				return;
			}
			const nextMappings = this.settings.mappings.filter((_, i) => i !== index);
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
			if (this.isUnloaded) {
				return;
			}
			this.closeOrphanedTargetModals(nextMappings);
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
		return this.persisted.activeJournal;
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
		if (this.isUnloaded) {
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
				this.notify('error', error instanceof Error ? error.message : String(error));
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
		if (this.isUnloaded) {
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
			if (res) {
				this.notify(
					'info',
					translate(this.settings.locale, 'noticeRecoveryComplete', {
						action: res.recovery.action,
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
			this.notify('error', error instanceof Error ? error.message : String(error));
		}
	}

	// ---- Sync Execution Orchestration ----

	async syncAllEnabledMappings(): Promise<void> {
		const enabled = this.settings.mappings.filter((m) => m.enabled);
		if (enabled.length === 0) {
			this.notify('warn', translate(this.settings.locale, 'scNoMappingsTitle'));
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
			if (this.isUnloaded) {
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
				this.updateStatusBar('syncing');
				const syncResult = await this.engine.executeSync(livePair.mapping, livePair.target, options);
				return { result: syncResult, pausedLabel: null as string | null, missingTarget: false };
			});
			const { result, pausedLabel, missingTarget } = queued;

			if (!result || this.isUnloaded) {
				if (!this.isUnloaded && missingTarget && trigger === 'manual') {
					this.notify('warn', translate(this.settings.locale, 'scNoMappingsTitle'));
				} else if (!this.isUnloaded && pausedLabel && trigger === 'manual') {
					this.notify('warn', `${pausedLabel}: ${translate(this.settings.locale, 'statusPaused')}`);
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

			if (result.status === 'blocked-secret') {
				this.updateStatusBar('action-needed');
				const existingModal = this.activeTargetModals.get(target.id);
				if (existingModal) {
					if (trigger === 'auto') {
						return false;
					}
					existingModal.close();
				}
				const nextApproved = new Set<string>(options.approvedSecretFingerprints ?? []);
				for (const finding of result.secretFindings) {
					if (finding.fingerprint) {
						nextApproved.add(finding.fingerprint);
					}
				}
				const secretFindings = result.secretFindings;
				if (trigger === 'auto') {
					const modal = new SecretGuardModal({
						app: this.app,
						locale: this.settings.locale,
						findings: secretFindings,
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
					const modal = new SecretGuardModal({
						app: this.app,
						locale: this.settings.locale,
						findings: secretFindings,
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

			if (result.status === 'needs-conflict-resolution' && result.conflictItems) {
				this.updateStatusBar('action-needed');
				const existingModal = this.activeTargetModals.get(target.id);
				if (existingModal) {
					if (trigger === 'auto') {
						return false;
					}
					existingModal.close();
				}
				const conflictItems = result.conflictItems;
				if (trigger === 'auto') {
					const modal = new ConflictModal({
						app: this.app,
						locale: this.settings.locale,
						conflicts: conflictItems,
						onResolve: async (resolutions) => {
							return this.executeTargetWithModals(
								mapping,
								target,
								{
									...options,
									resolvedConflicts: {
										...(options.resolvedConflicts ?? {}),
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
						onResolve: async (resolutions) => {
							continued = true;
							try {
								const ok = await this.executeTargetWithModals(
									mapping,
									target,
									{
										...options,
										resolvedConflicts: {
											...(options.resolvedConflicts ?? {}),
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
				this.updateStatusBar('error');
				this.notify('error', result.message);
				return false;
			}

			const timeText = formatLocalTime(new Date(), this.settings.locale);
			this.updateStatusBar('synced', timeText);
			if (result.pullRequest) {
				this.notify(
					'info',
					`${result.message} PR #${result.pullRequest.number}: ${result.pullRequest.url}`,
				);
			} else if (result.status === 'synced') {
				this.notify('info', result.message);
			}
			return true;
		} catch (error) {
			if (this.isUnloaded) {
				return false;
			}
			this.updateStatusBar('error');
			this.notify('error', error instanceof Error ? error.message : String(error));
			return false;
		}
	}

	// ---- Note Share, Changelog & Issues ----

	private stripFrontmatterBlock(markdown: string): string {
		return stripLeadingFrontmatter(markdown);
	}

	private findMatchingMappingsForPath(cleanPath: string): FolderMapping[] {
		return this.settings.mappings.filter(
			(m) =>
				m.enabled &&
				m.targets.length > 0 &&
				(m.localFolder === '' || stripPrefix(cleanPath, m.localFolder) !== null),
		);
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
			this.notify('warn', translate(this.settings.locale, 'shareNoSupportedAccount'));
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
			this.notify('warn', translate(this.settings.locale, 'sharePrivacyBlocked'));
			return;
		}

		const transformed = transformMarkdownOutbound(gate.transformedContent, {
			profile: 'github-commonmark',
			noteRelativePath: cleanPath,
			assetRemoteDir: primaryMapping?.assetRemoteDir ?? 'assets',
		});

		const secrets = scanForSecrets(cleanPath, `${file.name}\n${transformed.content}`, gate.allowedRuleIds);
		if (secrets.length > 0) {
			this.notify('warn', translate(this.settings.locale, 'shareSecretBlocked', { count: secrets.length }));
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
		const validCachedShare =
			cachedShare && supportedAccounts.some((a) => a.id === cachedShare.accountId) ? cachedShare : undefined;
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
		const storedAccountId = fmShareId ? fmAccountId : validCachedShare?.accountId;
		const existingFilename = fmShareId ? fmFilename : validCachedShare?.filename;
		const defaultAccountId = storedAccountId ?? supportedAccounts[0]?.id ?? '';

		let currentShareId = existingShareId;
		let currentAccountId = storedAccountId;
		let currentFilename = existingFilename;

		new ShareNoteModal({
			app: this.app,
			locale: this.settings.locale,
			accounts: supportedAccounts,
			defaultAccountId,
			defaultDescription: file.basename,
			existingShareId: currentShareId,
			existingAccountId: currentAccountId,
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
				this.recentNoteShares.set(file, {
					id: shareResult.id,
					accountId,
					filename: file.name,
					url: shareResult.url,
				});
				try {
					await this.withSuppressedWatchers(cleanPath, () =>
						this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
							fm['gitweave_share_id'] = shareResult.id;
							fm['gitweave_share_account'] = accountId;
							fm['gitweave_share_filename'] = file.name;
							fm['gitweave_share_url'] = shareResult.url;
						}),
					);
				} catch (fmError: unknown) {
					if (!this.isUnloaded) {
						this.notify(
							'warn',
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
			this.notify('warn', translate(this.settings.locale, 'scNoMappingsTitle'));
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
					throw new Error(translate(this.settings.locale, 'scNoMappingsTitle'));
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
		if (this.isUnloaded) {
			return;
		}
		const mappings = this.settings.mappings.filter((m) => m.enabled && m.targets.length > 0);
		if (mappings.length === 0) {
			this.notify('warn', translate(this.settings.locale, 'scNoMappingsTitle'));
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
						throw new Error(translate(this.settings.locale, 'scNoMappingsTitle'));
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
			this.notify('warn', translate(this.settings.locale, 'scNoMappingsTitle'));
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
			this.notify('warn', translate(this.settings.locale, 'sharePrivacyBlocked'));
			return;
		}
		const bodyWithoutFm = this.stripFrontmatterBlock(gate.transformedContent);
		const transformed = transformMarkdownOutbound(bodyWithoutFm, {
			profile: 'github-commonmark',
			noteRelativePath: cleanPath,
			assetRemoteDir: (matched ?? privacyMappings[0])?.assetRemoteDir ?? 'assets',
			bodyOnly: true,
		});

		const secrets = scanForSecrets(cleanPath, `${file.basename}\n${transformed.content}`, gate.allowedRuleIds);
		if (secrets.length > 0) {
			this.notify('warn', translate(this.settings.locale, 'shareSecretBlocked', { count: secrets.length }));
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
					throw new Error(translate(this.settings.locale, 'scNoMappingsTitle'));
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
						this.notify(
							'warn',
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
		const mapping = this.settings.mappings.find(
			(m) => m.enabled && m.targets.length > 0 && (m.localFolder === '' || stripPrefix(cleanPath, m.localFolder) !== null),
		);
		const target = mapping?.targets[0];
		if (!mapping || !target) {
			this.notify('warn', translate(this.settings.locale, 'historyNoMapping'));
			return;
		}

		const currentText = await this.app.vault.cachedRead(file);
		if (this.isUnloaded) {
			return;
		}
		const initialLive = this.findMappingAndTarget(mapping.id, target.id);
		if (!initialLive || !initialLive.mapping.enabled) {
			this.notify('warn', translate(this.settings.locale, 'historyNoMapping'));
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
		const modal = new TimeMachineModal({
			app: this.app,
			locale: this.settings.locale,
			filePath: cleanPath,
			currentText,
			loadHistory: () => {
				const livePair = requireLivePair();
				return this.engine.fetchNoteHistory(livePair.mapping, livePair.target, cleanPath, 25);
			},
			loadRevisionText: (sha) => {
				const livePair = requireLivePair();
				return this.engine.readNoteRevisionText(livePair.mapping, livePair.target, sha, cleanPath);
			},
			restoreRevision: (sha, asCopy) =>
				this.enqueueSync(() => {
					const livePair = requireLivePair();
					return this.engine.restoreNoteRevision(livePair.mapping, livePair.target, sha, cleanPath, asCopy);
				}),
			onModalClose: () => {
				const set = this.activeTimeMachineModals.get(target.id);
				if (set) {
					set.delete(modal);
					if (set.size === 0) {
						this.activeTimeMachineModals.delete(target.id);
					}
				}
			},
		});
		let modalSet = this.activeTimeMachineModals.get(target.id);
		if (!modalSet) {
			modalSet = new Set<Modal>();
			this.activeTimeMachineModals.set(target.id, modalSet);
		}
		modalSet.add(modal);
		modal.open();
	}

	async scanAllMappedFoldersForSecrets(): Promise<void> {
		if (this.isUnloaded) {
			return;
		}
		try {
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
							redactedPreview: '<non-UTF-8 or binary ignore file>',
						});
					} else {
						folderPatterns.push(...parseIgnoreFile(rawIgnore));
					}
				}

				const files = this.vaultAdapter.listFilesUnder(mapping.localFolder);
				for (const entry of files) {
					if (this.isUnloaded) {
						return;
					}
					const relPath = mapping.localFolder ? stripPrefix(entry.path, mapping.localFolder) : entry.path;
					if (!relPath || relPath === IGNORE_FILE_NAME) continue;
					if (
						isPathExcludedByLayers(entry.path, this.settings.globalExcludes, folderPatterns, configDir) ||
						isPathExcludedByLayers(relPath, this.settings.globalExcludes, folderPatterns, configDir)
					) {
						continue;
					}
					if (entry.size > maxBytes) continue;

					const bytes = await this.vaultAdapter.readBinary(entry.path);
					if (this.isUnloaded) {
						return;
					}
					const rawText = tryDecodeStrictUtf8Text(bytes);
					if (rawText === null) {
						if (relPath.toLowerCase().endsWith('.md')) {
							findings.push({
								path: entry.path,
								line: 1,
								ruleId: 'unreadable-markdown-encoding',
								ruleLabel: 'Non-UTF-8 or NUL-containing Markdown (cannot verify privacy/secrets)',
								redactedPreview: '<non-UTF-8 or binary Markdown bytes>',
							});
						} else if (mapping.privacyGate.enabled && mapping.privacyGate.secretScanEnabled) {
							const fallbackText = decodeFallbackSecretScanText(relPath, bytes);
							if (fallbackText !== undefined) {
								findings.push(
									...scanForSecrets(entry.path, fallbackText, mapping.privacyGate.allowedRuleIds),
								);
							}
						}
						continue;
					}
					const gate = evaluatePrivacyGate(relPath, rawText, mapping.privacyGate);
					if (!gate.allowed) continue;

					const found = scanForSecrets(entry.path, gate.transformedContent, mapping.privacyGate.allowedRuleIds);
					findings.push(...found);
				}
			}

			if (this.isUnloaded) {
				return;
			}

			if (findings.length === 0) {
				this.notify('info', translate(this.settings.locale, 'secretScanClean'));
				return;
			}

			this.notify('warn', translate(this.settings.locale, 'secretScanFound', { count: findings.length }));
			new SecretGuardModal({
				app: this.app,
				locale: this.settings.locale,
				findings,
				auditOnly: true,
			}).open();
		} catch (err: unknown) {
			if (!this.isUnloaded) {
				const message = err instanceof Error ? err.message : String(err);
				this.notify('error', message);
			}
		}
	}
}
