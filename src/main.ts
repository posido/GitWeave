import { Notice, Platform, Plugin, TFile, TFolder, type TAbstractFile } from 'obsidian';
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
import { evaluatePrivacyGate } from './privacy/frontmatter-gate';
import { scanForSecrets } from './privacy/secret-scanner';
import { createForgeProvider } from './providers/factory';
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
import { bytesToUtf8, isLikelyBinary } from './util/encoding';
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
	private readonly suppressedScopes = new Map<string, number>();

	async onload(): Promise<void> {
		const rawData: unknown = await this.loadData();
		this.persisted = healPersistedData(rawData, this.app.vault.configDir);
		this.settings = this.persisted.settings;

		this.vaultAdapter = new ObsidianVaultAdapter(this.app);
		this.engine = new GitWeaveSyncEngine({
			vault: this.vaultAdapter,
			getProvider: (accountId) => this.resolveProvider(accountId),
			getE2eePassphrase: (mapping) => Promise.resolve(this.app.secretStorage.getSecret(mapping.encryption.secretKeyId)),
			getPersistedData: () => this.persisted,
			savePersistedData: async (next) => {
				this.persisted = next;
				this.settings = next.settings;
				await this.saveData(next);
				this.refreshOpenSourceControlViews();
			},
			getConfigDir: () => this.app.vault.configDir,
		});

		this.registerView(VIEW_TYPE_SOURCE_CONTROL, (leaf) => new SourceControlView(leaf, this));

		this.addSettingTab(new GitWeaveSettingTab(this.app, this));

		this.addRibbonIcon('git-branch', translate(this.settings.locale, 'ribbonTooltip'), () => {
			void this.openSourceControlView();
		});

		if (!Platform.isMobile) {
			const statusEl = this.addStatusBarItem();
			this.statusBar = new GitWeaveStatusBar(statusEl, () => {
				void this.openSourceControlView();
			});
			this.updateStatusBar('ready');
		}

		this.registerCommands();
		this.registerVaultWatchers();
		this.registerScheduler();

		this.app.workspace.onLayoutReady(() => {
			void this.onWorkspaceReady();
		});
	}

	onunload(): void {
		for (const timerId of this.onSaveTimers.values()) {
			window.clearTimeout(timerId);
		}
		this.onSaveTimers.clear();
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
		if (this.persisted.activeJournal) {
			try {
				const journalMapping = this.settings.mappings.find(
					(m) => m.id === this.persisted.activeJournal?.mappingId,
				);
				const scope = this.folderScope(journalMapping?.localFolder ?? '');
				const recovered = await this.enqueueSync(() =>
					this.withSuppressedWatchers(scope, () => this.engine.recoverPendingJournal()),
				);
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
				this.notify('error', error instanceof Error ? error.message : String(error));
			}
		}

		for (const mapping of this.settings.mappings) {
			if (mapping.enabled && mapping.schedule === 'on-startup') {
				await this.syncMapping(mapping);
			}
		}
	}

	private registerCommands(): void {
		this.addCommand({
			id: 'sync-all-active-mappings',
			name: translate(this.settings.locale, 'cmdSyncAll'),
			callback: () => {
				void this.syncAllEnabledMappings();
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
				void this.openDryRunModal(first.id, firstTarget.id, null);
			},
		});

		this.addCommand({
			id: 'open-source-control',
			name: translate(this.settings.locale, 'cmdOpenSourceControl'),
			callback: () => {
				void this.openSourceControlView();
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
				void this.openTimeMachineForFile(activeFile);
				return true;
			},
		});

		this.addCommand({
			id: 'scan-mapped-secrets',
			name: translate(this.settings.locale, 'cmdScanSecrets'),
			callback: () => {
				void this.scanAllMappedFoldersForSecrets();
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
					void this.recoverJournalFromView();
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
				void this.openShareNoteModalForFile(activeFile);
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
				void this.openCreateIssueModalForFile(activeFile);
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
				const current = this.settings.mappings.find((m) => m.id === mappingId);
				if (current && current.enabled && current.schedule === 'on-save') {
					void this.syncMapping(current);
				}
			}, 4000);
			this.onSaveTimers.set(mappingId, timerId);
		}
	}

	private registerVaultWatchers(): void {
		// Auto-heal folder mapping paths when the user renames a mapped folder or parent folder inside Obsidian.
		this.registerEvent(
			this.app.vault.on('rename', (file: TAbstractFile, oldPath: string) => {
				if (file instanceof TFolder) {
					const cleanOld = normalizePosixPath(oldPath);
					const cleanNew = normalizePosixPath(file.path);
					let changed = false;
					const nextMappings = this.settings.mappings.map((mapping) => {
						if (!mapping.localFolder) {
							return mapping;
						}
						if (mapping.localFolder === cleanOld) {
							changed = true;
							return { ...mapping, localFolder: cleanNew };
						}
						const nested = stripPrefix(mapping.localFolder, cleanOld);
						if (nested !== null) {
							changed = true;
							return { ...mapping, localFolder: joinPosixPath(cleanNew, nested) };
						}
						return mapping;
					});
					if (changed) {
						void this.updateSettings({ mappings: nextMappings }).then(() => {
							this.notify(
								'info',
								translate(this.settings.locale, 'noticeFolderRenamed', {
									oldPath: cleanOld,
									newPath: cleanNew,
								}),
							);
						});
					}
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
				if (file instanceof TFile) {
					this.scheduleOnSaveForPath(file.path);
				}
			}),
		);

		this.registerEvent(
			this.app.vault.on('create', (file: TAbstractFile) => {
				if (file instanceof TFile) {
					this.scheduleOnSaveForPath(file.path);
				}
			}),
		);

		this.registerEvent(
			this.app.vault.on('delete', (file: TAbstractFile) => {
				if (file instanceof TFile) {
					this.scheduleOnSaveForPath(file.path);
				}
			}),
		);
	}

	private registerScheduler(): void {
		this.registerInterval(
			window.setInterval(() => {
				const nowMs = Date.now();
				for (const mapping of this.settings.mappings) {
					if (!mapping.enabled || mapping.schedule !== 'interval') {
						continue;
					}
					const last = this.lastIntervalRunMs.get(mapping.id) ?? 0;
					const intervalMs = Math.max(1, mapping.intervalMinutes) * 60 * 1000;
					if (nowMs - last >= intervalMs) {
						this.lastIntervalRunMs.set(mapping.id, nowMs);
						void this.syncMapping(mapping);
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

	async updateSettings(patch: Partial<GitWeaveSettings>): Promise<void> {
		const nextSettings: GitWeaveSettings = {
			...this.settings,
			...patch,
		};
		this.settings = nextSettings;
		this.persisted = {
			...this.persisted,
			settings: nextSettings,
		};
		await this.saveData(this.persisted);
		this.updateStatusBar(this.lastStatusState, this.lastStatusDetail);
		this.refreshOpenSourceControlViews();
	}

	async saveAccount(account: ProviderAccount, tokenInput: string): Promise<void> {
		if (tokenInput) {
			this.app.secretStorage.setSecret(account.secretKeyId, tokenInput);
		}
		const exists = this.settings.accounts.some((a) => a.id === account.id);
		const nextAccounts = exists
			? this.settings.accounts.map((a) => (a.id === account.id ? account : a))
			: [...this.settings.accounts, account];
		await this.updateSettings({ accounts: nextAccounts });
	}

	async deleteAccountAt(index: number): Promise<void> {
		const nextAccounts = this.settings.accounts.filter((_, i) => i !== index);
		await this.updateSettings({ accounts: nextAccounts });
	}

	async saveMapping(mapping: FolderMapping, e2eePassphraseInput: string): Promise<void> {
		if (e2eePassphraseInput) {
			this.app.secretStorage.setSecret(mapping.encryption.secretKeyId, e2eePassphraseInput);
			clearEncryptionKeyCache();
		}
		const exists = this.settings.mappings.some((m) => m.id === mapping.id);
		const nextMappings = exists
			? this.settings.mappings.map((m) => (m.id === mapping.id ? mapping : m))
			: [...this.settings.mappings, mapping];
		await this.updateSettings({ mappings: nextMappings });
	}

	async deleteMappingAt(index: number): Promise<void> {
		const nextMappings = this.settings.mappings.filter((_, i) => i !== index);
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
		const nextSettings: GitWeaveSettings = {
			...this.settings,
			mappings: nextMappings,
		};
		this.settings = nextSettings;
		this.persisted = {
			...this.persisted,
			settings: nextSettings,
			targetStates: nextTargetStates,
		};
		await this.saveData(this.persisted);
		this.refreshOpenSourceControlViews();
	}

	async reorderMappings(oldIndex: number, newIndex: number): Promise<void> {
		const copy = [...this.settings.mappings];
		const [moved] = copy.splice(oldIndex, 1);
		if (!moved) {
			return;
		}
		copy.splice(newIndex, 0, moved);
		await this.updateSettings({ mappings: copy });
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
		const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_SOURCE_CONTROL)[0];
		if (existing) {
			await this.app.workspace.revealLeaf(existing);
			return;
		}
		const leaf = this.app.workspace.getRightLeaf(false);
		if (leaf) {
			await leaf.setViewState({ type: VIEW_TYPE_SOURCE_CONTROL, active: true });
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
	): Promise<DryRunContext | null> {
		const pair = this.findMappingAndTarget(mappingId, targetId);
		if (!pair) {
			return null;
		}
		try {
			return await this.engine.computeDryRun(pair.mapping, pair.target, { stagedPaths });
		} catch (error) {
			this.notify('error', error instanceof Error ? error.message : String(error));
			return null;
		}
	}

	async openDryRunModal(
		mappingId: string,
		targetId: string,
		stagedPaths: ReadonlySet<string> | null,
	): Promise<void> {
		const pair = this.findMappingAndTarget(mappingId, targetId);
		if (!pair) {
			return;
		}
		const ctx = await this.computeDryRunForView(mappingId, targetId, stagedPaths);
		if (!ctx) {
			return;
		}
		new DryRunModal({
			app: this.app,
			locale: this.settings.locale,
			plan: ctx.plan,
			loadDiff: (op) => this.engine.previewOperationDiff(pair.mapping, pair.target, ctx, op),
			onExecute: () => this.executeTargetWithModals(pair.mapping, pair.target, { stagedPaths }),
			onIgnoreLargeFile: (file) => {
				this.openLargeFileModal(pair.mapping.id, file, () => {
					this.refreshOpenSourceControlViews();
				});
			},
		}).open();
	}

	openLargeFileModal(mappingId: string, file: OversizedFileEntry, onRuleAdded: () => void): void {
		const mapping = this.settings.mappings.find((m) => m.id === mappingId);
		if (!mapping) {
			return;
		}
		new LargeFileModal({
			app: this.app,
			locale: this.settings.locale,
			file,
			maxFileSizeMb: this.settings.maxFileSizeMb,
			onAddIgnoreRule: async (pattern) => {
				const ignoreScope = joinPosixPath(mapping.localFolder, IGNORE_FILE_NAME);
				const result = await this.withSuppressedWatchers(ignoreScope, () =>
					this.engine.addIgnoreRuleForMapping(mapping, pattern),
				);
				onRuleAdded();
				return result;
			},
		}).open();
	}

	async openFileDiffFromView(
		mappingId: string,
		targetId: string,
		ctx: DryRunContext,
		op: PlannedOperation,
	): Promise<void> {
		const pair = this.findMappingAndTarget(mappingId, targetId);
		if (!pair) {
			return;
		}
		const singleOpPlan = {
			...ctx.plan,
			operations: [op],
			summary: computePlanSummary([op]),
		};
		const stagedSet = new Set<string>([op.path]);
		if (op.previousPath) {
			stagedSet.add(op.previousPath);
		}
		new DryRunModal({
			app: this.app,
			locale: this.settings.locale,
			plan: singleOpPlan,
			loadDiff: (targetOp) => this.engine.previewOperationDiff(pair.mapping, pair.target, ctx, targetOp),
			onExecute: () => this.executeTargetWithModals(pair.mapping, pair.target, { stagedPaths: stagedSet }),
		}).open();
	}

	async runSyncFromView(params: {
		mappingId: string;
		targetId: string;
		stagedPaths: ReadonlySet<string> | null;
		commitMessage: string;
		pullRequestMode: boolean;
	}): Promise<void> {
		const pair = this.findMappingAndTarget(params.mappingId, params.targetId);
		if (!pair) {
			return;
		}
		await this.executeTargetWithModals(pair.mapping, pair.target, {
			stagedPaths: params.stagedPaths,
			commitMessage: params.commitMessage,
			overrideBranchMode: params.pullRequestMode ? 'pull-request' : 'direct',
		});
	}

	async recoverJournalFromView(): Promise<void> {
		try {
			const journalMapping = this.settings.mappings.find(
				(m) => m.id === this.persisted.activeJournal?.mappingId,
			);
			const scope = this.folderScope(journalMapping?.localFolder ?? '');
			const res = await this.enqueueSync(() =>
				this.withSuppressedWatchers(scope, () => this.engine.recoverPendingJournal()),
			);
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
			await this.syncMapping(mapping);
		}
	}

	async syncMapping(mapping: FolderMapping): Promise<void> {
		for (const target of mapping.targets) {
			await this.executeTargetWithModals(mapping, target, {});
		}
	}

	private async executeTargetWithModals(
		mapping: FolderMapping,
		target: MappingTarget,
		options: SyncRunOptions,
	): Promise<void> {
		try {
			const scope = this.folderScope(mapping.localFolder);
			const result = await this.enqueueSync(async () => {
				this.updateStatusBar('syncing');
				return this.withSuppressedWatchers(scope, () => this.engine.executeSync(mapping, target, options));
			});

			if (result.status === 'blocked-secret') {
				this.updateStatusBar('action-needed');
				new SecretGuardModal({
					app: this.app,
					locale: this.settings.locale,
					findings: result.secretFindings,
					onOverrideOnce: () =>
						this.executeTargetWithModals(mapping, target, {
							...options,
							allowSecretsOverride: true,
						}),
				}).open();
				return;
			}

			if (result.status === 'needs-conflict-resolution' && result.conflictItems) {
				this.updateStatusBar('action-needed');
				new ConflictModal({
					app: this.app,
					locale: this.settings.locale,
					conflicts: result.conflictItems,
					onResolve: (resolutions) =>
						this.executeTargetWithModals(mapping, target, {
							...options,
							resolvedConflicts: resolutions,
						}),
				}).open();
				return;
			}

			if (result.status === 'error' || result.status === 'aborted') {
				this.updateStatusBar('error');
				this.notify('error', result.message);
				return;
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
		} catch (error) {
			this.updateStatusBar('error');
			this.notify('error', error instanceof Error ? error.message : String(error));
		}
	}

	// ---- Note Share, Changelog & Issues ----

	private stripFrontmatterBlock(markdown: string): string {
		const clean = markdown.startsWith('\uFEFF') ? markdown.slice(1) : markdown;
		return clean.replace(/^---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/, '').trimStart();
	}

	private findMatchingMappingsForPath(cleanPath: string): FolderMapping[] {
		return this.settings.mappings.filter(
			(m) =>
				m.enabled &&
				m.targets.length > 0 &&
				(m.localFolder === '' || stripPrefix(cleanPath, m.localFolder) !== null),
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
		const supportedAccounts = this.settings.accounts.filter(
			(a) => a.kind === 'github' || a.kind === 'gitlab',
		);
		if (supportedAccounts.length === 0) {
			this.notify('warn', translate(this.settings.locale, 'shareNoSupportedAccount'));
			return;
		}

		const cleanPath = normalizePosixPath(file.path);
		const matchingMappings = this.findMatchingMappingsForPath(cleanPath);
		const primaryMapping = matchingMappings[0];
		const rawText = await this.app.vault.cachedRead(file);

		const gate = this.evaluateAllMatchingPrivacyGates(cleanPath, rawText, matchingMappings);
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
		const existingShareId =
			typeof frontmatter?.['gitweave_share_id'] === 'string'
				? frontmatter['gitweave_share_id']
				: undefined;
		const storedAccountId =
			typeof frontmatter?.['gitweave_share_account'] === 'string' &&
			supportedAccounts.some((a) => a.id === frontmatter['gitweave_share_account'])
				? frontmatter['gitweave_share_account']
				: undefined;
		const existingFilename =
			typeof frontmatter?.['gitweave_share_filename'] === 'string'
				? frontmatter['gitweave_share_filename']
				: undefined;
		const defaultAccountId = storedAccountId ?? supportedAccounts[0]?.id ?? '';

		new ShareNoteModal({
			app: this.app,
			locale: this.settings.locale,
			accounts: supportedAccounts,
			defaultAccountId,
			defaultDescription: file.basename,
			existingShareId,
			existingAccountId: storedAccountId,
			requiresPlaintextConfirmation: gate.hasEncryptedMapping,
			onShare: async ({ accountId, description, isPublic }) => {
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
				const sameAccount = Boolean(existingShareId && storedAccountId && accountId === storedAccountId);
				const provider = await this.resolveProvider(accountId);
				const shareResult = await provider.upsertNoteShare({
					filename: file.name,
					previousFilename: sameAccount ? existingFilename : undefined,
					content: transformed.content,
					description: effectiveDesc,
					isPublic,
					existingId: sameAccount ? existingShareId : undefined,
				});
				await this.withSuppressedWatchers(cleanPath, () =>
					this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
						fm['gitweave_share_id'] = shareResult.id;
						fm['gitweave_share_account'] = accountId;
						fm['gitweave_share_filename'] = file.name;
						fm['gitweave_share_url'] = shareResult.url;
					}),
				);
				return shareResult;
			},
		}).open();
	}

	private openChangelogModal(): void {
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
				const pair = this.findMappingAndTarget(mappingId, targetId);
				if (!pair) {
					throw new Error(translate(this.settings.locale, 'scNoMappingsTitle'));
				}
				const provider = await this.resolveProvider(pair.target.accountId);
				const res = await this.withSuppressedWatchers(this.folderScope(CHANGELOG_FOLDER), () =>
					generateVaultChangelogNote({
						vault: this.vaultAdapter,
						provider,
						mapping: pair.mapping,
						target: pair.target,
						windowDays,
					}),
				);
				await this.app.workspace.openLinkText(res.filePath, '', false);
				return res;
			},
		}).open();
	}

	private openSyncIssuesModal(): void {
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
					const pair = this.findMappingAndTarget(mappingId, targetId);
					if (!pair) {
						throw new Error(translate(this.settings.locale, 'scNoMappingsTitle'));
					}
					const provider = await this.resolveProvider(pair.target.accountId);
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
						}),
					);
				}),
		}).open();
	}

	private async openCreateIssueModalForFile(file: TFile): Promise<void> {
		const mappings = this.settings.mappings.filter((m) => m.enabled && m.targets.length > 0);
		if (mappings.length === 0) {
			this.notify('warn', translate(this.settings.locale, 'scNoMappingsTitle'));
			return;
		}
		const cleanPath = normalizePosixPath(file.path);
		const matchingMappings = this.findMatchingMappingsForPath(cleanPath);
		const matched = matchingMappings[0];
		const orderedMappings = matched
			? [matched, ...mappings.filter((m) => m.id !== matched.id)]
			: mappings;
		const rawText = await this.app.vault.cachedRead(file);
		const gate = this.evaluateAllMatchingPrivacyGates(cleanPath, rawText, matchingMappings);
		if (!gate.allowed) {
			this.notify('warn', translate(this.settings.locale, 'sharePrivacyBlocked'));
			return;
		}
		const bodyWithoutFm = this.stripFrontmatterBlock(gate.transformedContent);
		const transformed = transformMarkdownOutbound(bodyWithoutFm, {
			profile: 'github-commonmark',
			noteRelativePath: cleanPath,
			assetRemoteDir: matched?.assetRemoteDir ?? 'assets',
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
				const pair = this.findMappingAndTarget(mappingId, targetId);
				if (!pair) {
					throw new Error(translate(this.settings.locale, 'scNoMappingsTitle'));
				}
				const targetRules = pair.mapping.privacyGate.allowedRuleIds.filter((id) =>
					gate.allowedRuleIds.includes(id),
				);
				const editedSecrets = scanForSecrets(cleanPath, `${title}\n${body}`, targetRules);
				if (editedSecrets.length > 0) {
					throw new Error(
						translate(this.settings.locale, 'shareSecretBlocked', { count: editedSecrets.length }),
					);
				}
				const provider = await this.resolveProvider(pair.target.accountId);
				// Enforce the public-repository safety lock on issue creation too.
				if (pair.mapping.requirePrivateRepo) {
					const repoInfo = await provider.getRepositoryInfo(pair.target.owner, pair.target.repo);
					if (!repoInfo.isPrivate) {
						throw new Error(
							translate(this.settings.locale, 'issueRepoNotPrivate', {
								repo: repoInfo.fullName,
								mapping: pair.mapping.label,
							}),
						);
					}
				}
				const issue = await provider.createIssue(pair.target.owner, pair.target.repo, {
					title,
					body,
					labels,
				});
				await this.withSuppressedWatchers(cleanPath, () =>
					this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
						fm['gitweave_issue'] = issue.number;
						fm['issue_state'] = issue.state;
						fm['issue_remote_state'] = issue.state;
						fm['issue_repo'] = `${pair.target.owner}/${pair.target.repo}`;
						fm['issue_url'] = issue.url;
					}),
				);
				return issue;
			},
		}).open();
	}

	// ---- Note Time-Machine & Secret Scan ----

	private async openTimeMachineForFile(file: TFile): Promise<void> {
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
		new TimeMachineModal({
			app: this.app,
			locale: this.settings.locale,
			filePath: cleanPath,
			currentText,
			loadHistory: () => this.engine.fetchNoteHistory(mapping, target, cleanPath, 25),
			loadRevisionText: (sha) => this.engine.readNoteRevisionText(mapping, target, sha, cleanPath),
			restoreRevision: (sha, asCopy) =>
				this.enqueueSync(() =>
					this.withSuppressedWatchers(this.folderScope(mapping.localFolder), () =>
						this.engine.restoreNoteRevision(mapping, target, sha, cleanPath, asCopy),
					),
				),
		}).open();
	}

	async scanAllMappedFoldersForSecrets(): Promise<void> {
		const findings: SecretFinding[] = [];
		const configDir = this.app.vault.configDir;
		const maxBytes = this.settings.maxFileSizeMb * 1024 * 1024;

		for (const mapping of this.settings.mappings) {
			if (!mapping.enabled) continue;
			const ignorePath = joinPosixPath(mapping.localFolder, IGNORE_FILE_NAME);
			const folderPatterns: string[] = [];
			if (this.vaultAdapter.fileExists(ignorePath)) {
				const rawIgnore = bytesToUtf8(await this.vaultAdapter.readBinary(ignorePath));
				folderPatterns.push(...parseIgnoreFile(rawIgnore));
			}

			const files = this.vaultAdapter.listFilesUnder(mapping.localFolder);
			for (const entry of files) {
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
				if (isLikelyBinary(bytes)) continue;
				const rawText = bytesToUtf8(bytes);
				const gate = evaluatePrivacyGate(relPath, rawText, mapping.privacyGate);
				if (!gate.allowed) continue;

				const found = scanForSecrets(entry.path, gate.transformedContent, mapping.privacyGate.allowedRuleIds);
				findings.push(...found);
			}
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
	}
}
