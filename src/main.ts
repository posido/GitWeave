import { Notice, Platform, Plugin, TFile, TFolder, type TAbstractFile } from 'obsidian';
import type {
	FolderMapping,
	GitWeavePersistedData,
	GitWeaveSettings,
	LocalePreference,
	MappingTarget,
	PlannedOperation,
	ProviderAccount,
	SecretFinding,
	SyncJournalEntry,
	SyncLogEntry,
} from './types';
import { clearEncryptionKeyCache } from './crypto/e2ee';
import { formatLocalTime, translate } from './i18n';
import { evaluatePrivacyGate } from './privacy/frontmatter-gate';
import { scanForSecrets } from './privacy/secret-scanner';
import { createForgeProvider } from './providers/factory';
import type { GitForgeProvider } from './providers/provider';
import { GitWeaveSettingTab, type GitWeaveSettingsPluginHost } from './settings';
import { GitWeaveSyncEngine, type DryRunContext, type SyncRunOptions } from './sync/engine';
import { computePlanSummary } from './sync/reconciler';
import { IGNORE_FILE_NAME, ObsidianVaultAdapter } from './sync/snapshots';
import { ConflictModal } from './ui/conflict-modal';
import { DryRunModal } from './ui/dry-run-modal';
import { SecretGuardModal } from './ui/secret-guard-modal';
import { SourceControlView, VIEW_TYPE_SOURCE_CONTROL, type SourceControlHost } from './ui/source-control-view';
import { GitWeaveStatusBar, type StatusBarState } from './ui/status-bar';
import { TimeMachineModal } from './ui/time-machine-modal';
import { bytesToUtf8, isLikelyBinary } from './util/encoding';
import {
	isHardExcludedPath,
	isPathExcluded,
	joinPosixPath,
	normalizePosixPath,
	parseIgnoreFile,
	stripPrefix,
} from './util/paths';
import { createDefaultPersistedData, healPersistedData } from './util/settings-healer';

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
	private localWriteSuppressionDepth = 0;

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

	private async withSuppressedWatchers<T>(task: () => Promise<T>): Promise<T> {
		this.localWriteSuppressionDepth += 1;
		try {
			return await task();
		} finally {
			this.localWriteSuppressionDepth = Math.max(0, this.localWriteSuppressionDepth - 1);
		}
	}

	private async onWorkspaceReady(): Promise<void> {
		if (this.persisted.activeJournal) {
			try {
				const recovered = await this.enqueueSync(() =>
					this.withSuppressedWatchers(() => this.engine.recoverPendingJournal()),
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
	}

	private scheduleOnSaveForPath(vaultPath: string): void {
		if (this.localWriteSuppressionDepth > 0) {
			return;
		}
		const cleanPath = normalizePosixPath(vaultPath);
		if (!cleanPath || isHardExcludedPath(cleanPath, this.app.vault.configDir)) {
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
			const res = await this.enqueueSync(() =>
				this.withSuppressedWatchers(() => this.engine.recoverPendingJournal()),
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
			const result = await this.enqueueSync(async () => {
				this.updateStatusBar('syncing');
				return this.withSuppressedWatchers(() => this.engine.executeSync(mapping, target, options));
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
					this.withSuppressedWatchers(() => this.engine.restoreNoteRevision(mapping, target, sha, cleanPath, asCopy)),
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
			const combinedExcludes = [...this.settings.globalExcludes, ...folderPatterns];

			const files = this.vaultAdapter.listFilesUnder(mapping.localFolder);
			for (const entry of files) {
				const relPath = mapping.localFolder ? stripPrefix(entry.path, mapping.localFolder) : entry.path;
				if (!relPath || relPath === IGNORE_FILE_NAME) continue;
				if (isHardExcludedPath(entry.path, configDir) || isHardExcludedPath(relPath, configDir)) continue;
				if (isPathExcluded(entry.path, combinedExcludes) || isPathExcluded(relPath, combinedExcludes)) continue;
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
