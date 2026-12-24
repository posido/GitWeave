import { ItemView, setIcon, type WorkspaceLeaf } from 'obsidian';
import type {
	DryRunPlan,
	FolderMapping,
	LocalePreference,
	MappingTarget,
	OversizedFileEntry,
	PlannedOperation,
	SyncJournalEntry,
	SyncLogEntry,
} from '../types';
import { formatLocalTime, getOperationBadgeLabel, translate } from '../i18n';
import type { DryRunContext } from '../sync/engine';

export const VIEW_TYPE_SOURCE_CONTROL = 'gitweave-source-control';

export interface SourceControlHost {
	getLocale(): LocalePreference;
	getMappings(): FolderMapping[];
	getActiveJournal(): SyncJournalEntry | null;
	getRecentLogs(): SyncLogEntry[];
	computeDryRunForView(mappingId: string, targetId: string, stagedPaths: ReadonlySet<string> | null): Promise<DryRunContext | null>;
	openDryRunModal(mappingId: string, targetId: string, stagedPaths: ReadonlySet<string> | null): Promise<void>;
	runSyncFromView(params: {
		mappingId: string;
		targetId: string;
		stagedPaths: ReadonlySet<string> | null;
		commitMessage: string;
		pullRequestMode: boolean;
	}): Promise<void>;
	openFileDiffFromView(mappingId: string, targetId: string, ctx: DryRunContext, op: PlannedOperation): Promise<void>;
	openLargeFileModal(mappingId: string, file: OversizedFileEntry, onRuleAdded: () => void): void;
	recoverJournalFromView(): Promise<void>;
	openPluginSettings(): void;
}

function collectStagedPaths(ops: readonly PlannedOperation[], includeAllNonExcluded: boolean): Set<string> {
	const set = new Set<string>();
	for (const op of ops) {
		const include = includeAllNonExcluded
			? op.kind !== 'unchanged' && op.kind !== 'excluded-by-gate'
			: op.kind.startsWith('push-') || op.kind === 'three-way-merge';
		if (!include) {
			continue;
		}
		set.add(op.path);
		if (op.previousPath) {
			set.add(op.previousPath);
		}
	}
	return set;
}

export class SourceControlView extends ItemView {
	private readonly host: SourceControlHost;
	private selectedMappingId = '';
	private selectedTargetId = '';
	private commitMessage = '';
	private pullRequestMode: boolean | null = null;
	private stagedPaths: Set<string> | null = null;
	private lastContext: DryRunContext | null = null;
	private busy = false;
	private commitInputEl: HTMLInputElement | null = null;

	constructor(leaf: WorkspaceLeaf, host: SourceControlHost) {
		super(leaf);
		this.host = host;
	}

	getViewType(): string {
		return VIEW_TYPE_SOURCE_CONTROL;
	}

	getDisplayText(): string {
		return translate(this.host.getLocale(), 'viewTitle');
	}

	getIcon(): string {
		return 'git-branch';
	}

	onOpen(): Promise<void> {
		this.render();
		return Promise.resolve();
	}

	onClose(): Promise<void> {
		this.commitInputEl = null;
		this.contentEl.empty();
		return Promise.resolve();
	}

	refreshView(): void {
		if (this.commitInputEl && this.contentEl.ownerDocument.activeElement === this.commitInputEl) {
			return;
		}
		this.render();
	}

	private resolveSelection(): { mapping: FolderMapping | null; target: MappingTarget | null } {
		const mappings = this.host.getMappings();
		if (mappings.length === 0) {
			return { mapping: null, target: null };
		}
		const mapping = mappings.find((m) => m.id === this.selectedMappingId) ?? mappings[0] ?? null;
		if (!mapping) {
			return { mapping: null, target: null };
		}
		this.selectedMappingId = mapping.id;
		const target = mapping.targets.find((t) => t.id === this.selectedTargetId) ?? mapping.targets[0] ?? null;
		this.selectedTargetId = target?.id ?? '';
		return { mapping, target };
	}

	private async loadPlan(mapping: FolderMapping, target: MappingTarget): Promise<void> {
		this.busy = true;
		this.render();
		try {
			const ctx = await this.host.computeDryRunForView(mapping.id, target.id, null);
			this.lastContext = ctx;
			if (ctx) {
				this.stagedPaths = collectStagedPaths(ctx.plan.operations, false);
			}
		} finally {
			this.busy = false;
			this.render();
		}
	}

	private render(): void {
		const { contentEl } = this;
		const locale = this.host.getLocale();
		this.commitInputEl = null;
		contentEl.empty();
		contentEl.addClass('gitweave-sc-root');

		const header = contentEl.createDiv({ cls: 'gitweave-sc-header' });
		const titleRow = header.createDiv({ cls: 'gitweave-sc-title-row' });
		const iconSlot = titleRow.createSpan({ cls: 'gitweave-sc-icon' });
		setIcon(iconSlot, 'git-branch');
		titleRow.createSpan({ cls: 'gitweave-sc-title', text: translate(locale, 'pluginName') });

		const journal = this.host.getActiveJournal();
		if (journal && journal.phase !== 'checkpointed' && journal.phase !== 'rolled_back') {
			const banner = contentEl.createDiv({ cls: 'gitweave-alert is-warning' });
			banner.createDiv({ cls: 'gitweave-alert-title', text: translate(locale, 'scRecoveryTitle') });
			banner.createDiv({
				text: translate(locale, 'scRecoveryDesc', { phase: journal.phase }),
			});
			const recoverBtn = banner.createEl('button', {
				cls: 'mod-cta gitweave-recovery-btn',
				text: translate(locale, 'scRecoverNow'),
			});
			recoverBtn.addEventListener('click', () => {
				void this.host.recoverJournalFromView().then(() => this.render());
			});
		}

		const { mapping, target } = this.resolveSelection();
		if (!mapping || !target) {
			const emptyCard = contentEl.createDiv({ cls: 'gitweave-empty-card' });
			emptyCard.createDiv({ cls: 'gitweave-empty-title', text: translate(locale, 'scNoMappingsTitle') });
			emptyCard.createDiv({ cls: 'gitweave-muted', text: translate(locale, 'scNoMappingsDesc') });
			const openBtn = emptyCard.createEl('button', {
				cls: 'mod-cta',
				text: translate(locale, 'scOpenSettings'),
			});
			openBtn.addEventListener('click', () => this.host.openPluginSettings());
			return;
		}

		const selectors = contentEl.createDiv({ cls: 'gitweave-sc-selectors' });
		const mapSelect = selectors.createEl('select', {
			cls: 'dropdown gitweave-select',
			attr: { 'aria-label': translate(locale, 'scMappingLabel') },
		});
		for (const item of this.host.getMappings()) {
			const opt = mapSelect.createEl('option', {
				value: item.id,
				text: item.enabled ? item.label : `${item.label} (${translate(locale, 'statusPaused')})`,
			});
			if (item.id === mapping.id) {
				opt.selected = true;
			}
		}
		mapSelect.addEventListener('change', () => {
			this.selectedMappingId = mapSelect.value;
			this.selectedTargetId = '';
			this.lastContext = null;
			this.stagedPaths = null;
			this.pullRequestMode = null;
			this.render();
		});

		if (mapping.targets.length > 1) {
			const targetSelect = selectors.createEl('select', {
				cls: 'dropdown gitweave-select',
				attr: { 'aria-label': translate(locale, 'scTargetLabel') },
			});
			for (const candidate of mapping.targets) {
				const opt = targetSelect.createEl('option', {
					value: candidate.id,
					text: `${candidate.owner}/${candidate.repo}@${candidate.branch}`,
				});
				if (candidate.id === target.id) {
					opt.selected = true;
				}
			}
			targetSelect.addEventListener('change', () => {
				this.selectedTargetId = targetSelect.value;
				this.lastContext = null;
				this.stagedPaths = null;
				this.pullRequestMode = null;
				this.render();
			});
		}

		const targetLabel = `${target.owner}/${target.repo}@${target.branch}`;
		const metaBar = contentEl.createDiv({ cls: 'gitweave-sc-meta' });
		metaBar.createSpan({ cls: 'gitweave-branch-pill', text: targetLabel });
		if (mapping.encryption.enabled) {
			metaBar.createSpan({ cls: 'gitweave-e2ee-pill', text: 'E2EE' });
		}
		if (mapping.privacyGate.enabled && mapping.privacyGate.secretScanEnabled) {
			metaBar.createSpan({ cls: 'gitweave-guard-pill', text: translate(locale, 'settingsSecretGuardBadge') });
		}

		const commitBox = contentEl.createDiv({ cls: 'gitweave-sc-commit-box' });
		const msgInput = commitBox.createEl('input', {
			cls: 'gitweave-commit-input',
			attr: {
				type: 'text',
				placeholder: translate(locale, 'scCommitPlaceholder'),
			},
		});
		this.commitInputEl = msgInput;
		msgInput.value = this.commitMessage;
		msgInput.addEventListener('input', () => {
			this.commitMessage = msgInput.value;
		});

		const effectivePrMode = this.pullRequestMode ?? target.branchMode === 'pull-request';
		const prToggleLabel = commitBox.createEl('label', { cls: 'gitweave-pr-toggle' });
		const prCheckbox = prToggleLabel.createEl('input', { attr: { type: 'checkbox' } });
		prCheckbox.checked = effectivePrMode;
		prCheckbox.addEventListener('change', () => {
			this.pullRequestMode = prCheckbox.checked;
		});
		prToggleLabel.createSpan({ text: translate(locale, 'scPullRequestMode') });

		const actions = contentEl.createDiv({ cls: 'gitweave-sc-actions' });
		const refreshBtn = actions.createEl('button', {
			cls: 'gitweave-btn',
			text: translate(locale, 'scRefresh'),
		});
		refreshBtn.disabled = this.busy;
		refreshBtn.addEventListener('click', () => {
			void this.loadPlan(mapping, target);
		});

		const dryRunBtn = actions.createEl('button', {
			cls: 'gitweave-btn',
			text: translate(locale, 'scDryRun'),
		});
		dryRunBtn.disabled = this.busy;
		dryRunBtn.addEventListener('click', () => {
			void this.host.openDryRunModal(mapping.id, target.id, this.stagedPaths);
		});

		const syncBtn = actions.createEl('button', {
			cls: 'mod-cta gitweave-btn',
			text: translate(locale, 'scSyncNow'),
		});
		syncBtn.disabled = this.busy || !mapping.enabled;
		syncBtn.addEventListener('click', () => {
			this.busy = true;
			this.render();
			void this.host
				.runSyncFromView({
					mappingId: mapping.id,
					targetId: target.id,
					stagedPaths: this.stagedPaths,
					commitMessage: this.commitMessage,
					pullRequestMode: effectivePrMode,
				})
				.finally(() => {
					this.busy = false;
					this.commitMessage = '';
					this.lastContext = null;
					this.stagedPaths = null;
					this.pullRequestMode = null;
					this.render();
				});
		});

		const changesHeader = contentEl.createDiv({ cls: 'gitweave-section-header' });
		changesHeader.createSpan({ text: translate(locale, 'scStagedHeading') });
		if (this.lastContext) {
			const stageTools = changesHeader.createDiv({ cls: 'gitweave-stage-tools' });
			const allBtn = stageTools.createEl('button', {
				cls: 'gitweave-link-btn',
				text: translate(locale, 'scSelectAll'),
			});
			allBtn.addEventListener('click', () => {
				this.stagedPaths = collectStagedPaths(this.lastContext?.plan.operations ?? [], true);
				this.render();
			});
			const noneBtn = stageTools.createEl('button', {
				cls: 'gitweave-link-btn',
				text: translate(locale, 'scSelectNone'),
			});
			noneBtn.addEventListener('click', () => {
				this.stagedPaths = new Set();
				this.render();
			});
		}

		this.renderChangesList(contentEl, locale, mapping, target, this.lastContext?.plan ?? null);

		const logs = this.host.getRecentLogs().slice(-6).reverse();
		if (logs.length > 0) {
			const logHeader = contentEl.createDiv({ cls: 'gitweave-section-header' });
			logHeader.createSpan({ text: translate(locale, 'scRecentActivity') });
			const logList = contentEl.createDiv({ cls: 'gitweave-log-list' });
			for (const entry of logs) {
				const row = logList.createDiv({ cls: `gitweave-log-row is-${entry.level}` });
				row.createSpan({ cls: 'gitweave-log-time', text: formatLocalTime(entry.timestamp, locale) });
				row.createSpan({ cls: 'gitweave-log-msg', text: entry.message });
			}
		}
	}

	private renderChangesList(
		container: HTMLElement,
		locale: LocalePreference,
		mapping: FolderMapping,
		target: MappingTarget,
		plan: DryRunPlan | null,
	): void {
		const list = container.createDiv({ cls: 'gitweave-change-list' });
		if (!plan) {
			list.createDiv({ cls: 'gitweave-muted', text: translate(locale, 'scNeedsRefresh') });
			return;
		}
		if (plan.aborted) {
			list.createDiv({ cls: 'gitweave-alert is-danger', text: plan.aborted.message });
			return;
		}

		const visible = plan.operations.filter((op) => op.kind !== 'unchanged');
		const oversized = plan.oversizedFiles ?? [];
		const excludedWithRemote = visible.filter((op) => op.kind === 'excluded-by-gate' && Boolean(op.remoteSha));
		if (excludedWithRemote.length > 0) {
			list.createDiv({
				cls: 'gitweave-alert is-warning',
				text: translate(locale, 'excludedRemoteWarning', { count: excludedWithRemote.length }),
			});
		}
		if (visible.length === 0) {
			list.createDiv({ cls: 'gitweave-muted', text: translate(locale, 'scCleanState') });
		}

		for (const op of visible) {
			const row = list.createDiv({ cls: 'gitweave-change-row' });
			const isOutbound = op.kind.startsWith('push-') || op.kind === 'three-way-merge';
			if (isOutbound) {
				const checkWrap = row.createEl('label', { cls: 'gitweave-check-wrap' });
				const cb = checkWrap.createEl('input', {
					cls: 'gitweave-stage-checkbox',
					attr: { type: 'checkbox' },
				});
				cb.checked = this.stagedPaths === null || this.stagedPaths.has(op.path);
				cb.addEventListener('change', () => {
					const next = new Set(this.stagedPaths ?? []);
					if (cb.checked) {
						next.add(op.path);
						if (op.previousPath) {
							next.add(op.previousPath);
						}
					} else {
						next.delete(op.path);
						if (op.previousPath) {
							next.delete(op.previousPath);
						}
					}
					this.stagedPaths = next;
				});
			}

			row.createSpan({
				cls: `gitweave-badge is-${op.kind}`,
				text: getOperationBadgeLabel(locale, op.kind),
			});

			const pathBtn = row.createEl('button', {
				cls: 'gitweave-file-btn',
				text: op.previousPath ? `${op.previousPath} -> ${op.path}` : op.path,
			});
			pathBtn.addEventListener('click', () => {
				if (this.lastContext) {
					void this.host.openFileDiffFromView(mapping.id, target.id, this.lastContext, op);
				}
			});
		}

		if (oversized.length > 0) {
			const oversizedHeader = container.createDiv({ cls: 'gitweave-section-header' });
			oversizedHeader.createSpan({ text: translate(locale, 'scOversizedHeading') });
			const oversizedList = container.createDiv({ cls: 'gitweave-change-list' });
			for (const entry of oversized) {
				const row = oversizedList.createDiv({ cls: 'gitweave-change-row' });
				row.createSpan({
					cls: 'gitweave-badge is-oversized',
					text: translate(locale, 'badgeOversized'),
				});
				const sizeMb = (entry.sizeBytes / (1024 * 1024)).toFixed(1);
				row.createSpan({
					cls: 'gitweave-op-path',
					text: `${entry.path} (${sizeMb} MB)`,
				});
				const ignoreBtn = row.createEl('button', {
					cls: 'gitweave-inline-btn',
					text: translate(locale, 'scIgnoreRuleAction'),
				});
				ignoreBtn.addEventListener('click', () => {
					this.host.openLargeFileModal(mapping.id, entry, () => {
						void this.loadPlan(mapping, target);
					});
				});
			}
		}
	}
}
