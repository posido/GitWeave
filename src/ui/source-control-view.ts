import { ItemView, Notice, setIcon, type WorkspaceLeaf } from 'obsidian';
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
import { formatLocalTime, getOperationBadgeLabel, translate, type TranslationKey } from '../i18n';
import type { DryRunContext } from '../sync/engine';
import { readFocusKey, restoreFocus } from './focus';

export const VIEW_TYPE_SOURCE_CONTROL = 'gitweave-source-control';

export interface SourceControlHost {
	getLocale(): LocalePreference;
	getMappings(): FolderMapping[];
	getActiveJournal(): SyncJournalEntry | null;
	getRecentLogs(): SyncLogEntry[];
	computeDryRunForView(
		mappingId: string,
		targetId: string,
		stagedPaths: ReadonlySet<string> | null,
		pullRequestMode?: boolean,
	): Promise<DryRunContext | null>;
	openDryRunModal(
		mappingId: string,
		targetId: string,
		stagedPaths: ReadonlySet<string> | null,
		pullRequestMode?: boolean,
		commitMessage?: string,
		onSyncCompleted?: () => void,
		shouldOpen?: () => boolean,
	): Promise<void>;
	runSyncFromView(params: {
		mappingId: string;
		targetId: string;
		stagedPaths: ReadonlySet<string> | null;
		commitMessage: string;
		pullRequestMode: boolean;
	}): Promise<boolean>;
	openFileDiffFromView(
		mappingId: string,
		targetId: string,
		ctx: DryRunContext,
		op: PlannedOperation,
		pullRequestMode?: boolean,
		commitMessage?: string,
		onSyncCompleted?: () => void,
	): Promise<void>;
	openLargeFileModal(mappingId: string, file: OversizedFileEntry, onRuleAdded: () => void): void;
	recoverJournalFromView(): Promise<void>;
	openPluginSettings(): void;
}

const JOURNAL_PHASE_KEYS: Readonly<Record<SyncJournalEntry['phase'], TranslationKey>> = {
	idle: 'phasePlanned',
	planned: 'phasePlanned',
	uploading_blobs: 'phaseUploading',
	committing_remote: 'phaseCommitted',
	opening_pr: 'phaseOpeningPr',
	applying_local: 'phaseApplying',
	checkpointed: 'phaseApplying',
	failed: 'phaseFailed',
	rolled_back: 'phaseFailed',
};

function isStageableOperation(op: PlannedOperation): boolean {
	return (
		op.kind.startsWith('push-') ||
		op.kind === 'three-way-merge' ||
		op.kind === 'conflict' ||
		op.kind === 'blocked-by-secret'
	);
}

function collectStagedPaths(ops: readonly PlannedOperation[]): Set<string> {
	const set = new Set<string>();
	for (const op of ops) {
		if (!isStageableOperation(op)) {
			continue;
		}
		set.add(op.path);
		if (op.previousPath) {
			set.add(op.previousPath);
		}
	}
	return set;
}

function buildSelectionConfigSignature(mapping: FolderMapping, target: MappingTarget): string {
	return JSON.stringify([
		mapping.localFolder,
		mapping.direction,
		mapping.transformProfile,
		mapping.assetRemoteDir,
		mapping.requirePrivateRepo,
		mapping.requireSignedCommits,
		mapping.trustedCommitAuthors,
		mapping.privacyGate,
		mapping.encryption.enabled,
		mapping.encryption.saltBase64,
		target.accountId,
		target.owner,
		target.repo,
		target.branch,
		target.remotePath,
		target.branchMode,
		target.draftBranchPrefix,
	]);
}

export class SourceControlView extends ItemView {
	private readonly host: SourceControlHost;
	private selectedMappingId = '';
	private selectedTargetId = '';
	private selectedConfigSignature = '';
	private commitMessage = '';
	private pullRequestMode: boolean | null = null;
	private stagedPaths: Set<string> | null = null;
	private lastContext: DryRunContext | null = null;
	private busy = false;
	private runInFlight = false;
	private openingModal = false;
	private modalOpenSeq = 0;
	private planLoadSeq = 0;
	private isClosed = false;
	private commitInputEl: HTMLInputElement | null = null;
	/** Control to focus again once it is enabled; actions disable their own button while they run. */
	private pendingFocusKey: string | null = null;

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
		this.isClosed = false;
		this.render();
		return Promise.resolve();
	}

	onClose(): Promise<void> {
		this.isClosed = true;
		this.busy = false;
		this.planLoadSeq += 1;
		this.commitInputEl = null;
		this.contentEl.empty();
		return Promise.resolve();
	}

	refreshView(): void {
		this.render();
	}

	private resolveSelection(): { mapping: FolderMapping | null; target: MappingTarget | null } {
		const prevMappingId = this.selectedMappingId;
		const prevTargetId = this.selectedTargetId;
		const resetTransientState = (): void => {
			this.planLoadSeq += 1;
			// Clear only plan-load busy state; keep runInFlight locked until an active sync or recovery finishes.
			this.busy = this.runInFlight;
			this.commitMessage = '';
			this.lastContext = null;
			this.stagedPaths = null;
			this.pullRequestMode = null;
		};

		const mappings = this.host.getMappings();
		if (mappings.length === 0) {
			if (prevMappingId || prevTargetId || this.selectedConfigSignature) {
				this.selectedMappingId = '';
				this.selectedTargetId = '';
				this.selectedConfigSignature = '';
				resetTransientState();
			}
			return { mapping: null, target: null };
		}
		// A mapping can lose its targets, for example with its account. It must not hide the other mappings.
		const selected = mappings.find((m) => m.id === this.selectedMappingId);
		const mapping =
			(selected && selected.targets.length > 0 ? selected : mappings.find((m) => m.targets.length > 0)) ??
			selected ??
			mappings[0] ??
			null;
		if (!mapping) {
			if (prevMappingId || prevTargetId || this.selectedConfigSignature) {
				this.selectedMappingId = '';
				this.selectedTargetId = '';
				this.selectedConfigSignature = '';
				resetTransientState();
			}
			return { mapping: null, target: null };
		}
		this.selectedMappingId = mapping.id;
		const mappingChanged = Boolean(prevMappingId && prevMappingId !== mapping.id);
		const effectivePrevTargetId = mappingChanged ? '' : prevTargetId;
		const target = mapping.targets.find((t) => t.id === effectivePrevTargetId) ?? mapping.targets[0] ?? null;
		this.selectedTargetId = target?.id ?? '';
		const targetChanged = Boolean(prevTargetId && !mappingChanged && prevTargetId !== this.selectedTargetId);
		const nextSignature = target ? buildSelectionConfigSignature(mapping, target) : '';
		const configChanged = Boolean(
			this.selectedConfigSignature &&
				!mappingChanged &&
				!targetChanged &&
				this.selectedConfigSignature !== nextSignature,
		);
		this.selectedConfigSignature = nextSignature;
		if (mappingChanged || targetChanged || configChanged) {
			resetTransientState();
		}
		return { mapping, target };
	}

	private getEffectivePrMode(target: MappingTarget): boolean {
		return this.pullRequestMode ?? target.branchMode === 'pull-request';
	}

	private async loadPlan(mapping: FolderMapping, target: MappingTarget): Promise<void> {
		const reqSeq = ++this.planLoadSeq;
		const reqMappingId = mapping.id;
		const reqTargetId = target.id;
		const reqPrMode = this.getEffectivePrMode(target);
		this.busy = true;
		this.render();
		try {
			const ctx = await this.host.computeDryRunForView(reqMappingId, reqTargetId, null, reqPrMode);
			if (
				reqSeq !== this.planLoadSeq ||
				this.selectedMappingId !== reqMappingId ||
				this.selectedTargetId !== reqTargetId
			) {
				return;
			}
			this.lastContext = ctx;
			if (ctx) {
				const stageable = collectStagedPaths(ctx.plan.operations);
				this.stagedPaths = stageable.size > 0 ? stageable : null;
			} else {
				this.stagedPaths = null;
			}
		} catch (err: unknown) {
			if (reqSeq === this.planLoadSeq && !this.isClosed) {
				new Notice(err instanceof Error ? err.message : String(err));
			}
		} finally {
			if (reqSeq === this.planLoadSeq) {
				this.busy = this.runInFlight;
				this.render();
			}
		}
	}

	private render(): void {
		if (this.isClosed) {
			return;
		}
		const { contentEl } = this;
		const locale = this.host.getLocale();
		const activeEl = contentEl.ownerDocument.activeElement;
		const hadCommitFocus = Boolean(this.commitInputEl && activeEl === this.commitInputEl);
		const prevSelStart = hadCommitFocus ? (this.commitInputEl?.selectionStart ?? null) : null;
		const prevSelEnd = hadCommitFocus ? (this.commitInputEl?.selectionEnd ?? null) : null;
		if (hadCommitFocus) {
			this.pendingFocusKey = null;
		} else {
			const focusKey = readFocusKey(contentEl);
			const ownerDocument = contentEl.ownerDocument;
			if (focusKey) {
				this.pendingFocusKey = focusKey;
			} else if (activeEl && activeEl !== ownerDocument.body) {
				// The user moved on to another control, so do not pull focus back.
				this.pendingFocusKey = null;
			}
		}
		this.commitInputEl = null;
		const { mapping, target } = this.resolveSelection();
		const uiLocked = this.busy || this.runInFlight || this.openingModal;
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
				text: translate(locale, 'scRecoveryDesc', { phase: translate(locale, JOURNAL_PHASE_KEYS[journal.phase]) }),
			});
			const recoverBtn = banner.createEl('button', {
				cls: 'mod-cta gitweave-recovery-btn',
				text: translate(locale, 'scRecoverNow'),
				attr: { 'data-focus-key': 'recover' },
			});
			recoverBtn.disabled = uiLocked;
			recoverBtn.addEventListener('click', () => {
				if (this.busy || this.runInFlight || this.openingModal) {
					return;
				}
				this.runInFlight = true;
				this.busy = true;
				this.render();
				void this.host
					.recoverJournalFromView()
					.catch((err: unknown) => {
						new Notice(err instanceof Error ? err.message : String(err));
					})
					.finally(() => {
						this.runInFlight = false;
						this.busy = false;
						this.planLoadSeq += 1;
						this.lastContext = null;
						this.stagedPaths = null;
						this.render();
					});
			});
		}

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
			attr: { 'aria-label': translate(locale, 'scMappingLabel'), 'data-focus-key': 'map-select' },
		});
		mapSelect.disabled = uiLocked;
		for (const item of this.host.getMappings()) {
			const opt = mapSelect.createEl('option', {
				value: item.id,
				text: item.enabled ? item.label : `${item.label} (${translate(locale, 'statusPaused')})`,
			});
			opt.disabled = item.targets.length === 0;
			if (item.id === mapping.id) {
				opt.selected = true;
			}
		}
		mapSelect.addEventListener('change', () => {
			if (this.busy || this.openingModal) {
				return;
			}
			this.planLoadSeq += 1;
			this.commitMessage = '';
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
				attr: { 'aria-label': translate(locale, 'scTargetLabel'), 'data-focus-key': 'target-select' },
			});
			targetSelect.disabled = uiLocked;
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
				if (this.busy || this.openingModal) {
					return;
				}
				this.planLoadSeq += 1;
				this.commitMessage = '';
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
		if (mapping.privacyGate.secretScanEnabled) {
			metaBar.createSpan({ cls: 'gitweave-guard-pill', text: translate(locale, 'settingsSecretGuardBadge') });
		}

		const commitBox = contentEl.createDiv({ cls: 'gitweave-sc-commit-box' });
		const msgInput = commitBox.createEl('input', {
			cls: 'gitweave-commit-input',
			attr: {
				type: 'text',
				placeholder: translate(locale, 'scCommitPlaceholder'),
				'aria-label': translate(locale, 'scCommitPlaceholder'),
			},
		});
		this.commitInputEl = msgInput;
		msgInput.value = this.commitMessage;
		msgInput.disabled = uiLocked;
		msgInput.addEventListener('input', () => {
			this.commitMessage = msgInput.value;
		});

		const prToggleLabel = commitBox.createEl('label', { cls: 'gitweave-pr-toggle' });
		const prCheckbox = prToggleLabel.createEl('input', {
			attr: { type: 'checkbox', 'data-focus-key': 'pr-toggle' },
		});
		prCheckbox.checked = this.getEffectivePrMode(target);
		prCheckbox.disabled = uiLocked;
		prCheckbox.addEventListener('change', () => {
			if (this.busy || this.openingModal) {
				return;
			}
			this.pullRequestMode = prCheckbox.checked;
			const hadPlan = this.lastContext !== null;
			this.lastContext = null;
			this.stagedPaths = null;
			if (hadPlan) {
				void this.loadPlan(mapping, target);
			} else {
				this.render();
			}
		});
		prToggleLabel.createSpan({ text: translate(locale, 'scPullRequestMode') });

		const actions = contentEl.createDiv({ cls: 'gitweave-sc-actions' });
		const refreshBtn = actions.createEl('button', {
			cls: 'gitweave-btn',
			text: translate(locale, 'scRefresh'),
			attr: { 'data-focus-key': 'refresh' },
		});
		refreshBtn.disabled = uiLocked;
		refreshBtn.addEventListener('click', () => {
			if (this.busy || this.openingModal) {
				return;
			}
			void this.loadPlan(mapping, target);
		});

		const dryRunBtn = actions.createEl('button', {
			cls: 'gitweave-btn',
			text: translate(locale, 'scDryRun'),
			attr: { 'data-focus-key': 'dry-run' },
		});
		dryRunBtn.disabled = uiLocked;
		dryRunBtn.addEventListener('click', () => {
			if (this.busy || this.openingModal) {
				return;
			}
			const seqBefore = this.planLoadSeq;
			this.resolveSelection();
			if (seqBefore !== this.planLoadSeq) {
				this.render();
				return;
			}
			this.openingModal = true;
			const myModalSeq = ++this.modalOpenSeq;
			const openSeq = this.planLoadSeq;
			const submittedMessage = this.commitMessage;
			const submittedStagedPaths = this.stagedPaths;
			const submittedPrMode = this.getEffectivePrMode(target);
			this.render();
			void this.host
				.openDryRunModal(
					mapping.id,
					target.id,
					submittedStagedPaths,
					submittedPrMode,
					submittedMessage,
					() => {
						if (openSeq === this.planLoadSeq) {
							if (this.commitMessage === submittedMessage) {
								this.commitMessage = '';
							}
							this.lastContext = null;
							this.stagedPaths = null;
							this.pullRequestMode = null;
							this.render();
						}
					},
					() => {
						this.resolveSelection();
						return (
							!this.isClosed &&
							openSeq === this.planLoadSeq &&
							this.stagedPaths === submittedStagedPaths &&
							this.getEffectivePrMode(target) === submittedPrMode
						);
					},
				)
				.catch((err: unknown) => {
					new Notice(err instanceof Error ? err.message : String(err));
				})
				.finally(() => {
					if (myModalSeq === this.modalOpenSeq) {
						this.openingModal = false;
					}
					this.render();
				});
		});

		const syncBtn = actions.createEl('button', {
			cls: 'mod-cta gitweave-btn',
			text: translate(locale, 'scSyncNow'),
			attr: { 'data-focus-key': 'sync-now' },
		});
		syncBtn.disabled = uiLocked || !mapping.enabled;
		syncBtn.addEventListener('click', () => {
			if (this.busy || this.runInFlight || this.openingModal) {
				return;
			}
			const seqBefore = this.planLoadSeq;
			this.resolveSelection();
			if (seqBefore !== this.planLoadSeq) {
				this.render();
				return;
			}
			const runPrMode = this.getEffectivePrMode(target);
			const submittedMessage = this.commitMessage;
			const submittedStagedPaths = this.stagedPaths;
			const runSeq = ++this.planLoadSeq;
			this.runInFlight = true;
			this.busy = true;
			this.render();
			void this.host
				.runSyncFromView({
					mappingId: mapping.id,
					targetId: target.id,
					stagedPaths: submittedStagedPaths,
					commitMessage: submittedMessage,
					pullRequestMode: runPrMode,
				})
				.then(
					(completed) => {
						this.runInFlight = false;
						if (runSeq === this.planLoadSeq) {
							this.busy = false;
							if (completed) {
								if (this.commitMessage === submittedMessage) {
									this.commitMessage = '';
								}
								this.lastContext = null;
								this.stagedPaths = null;
								this.pullRequestMode = null;
							}
							this.render();
						} else {
							this.busy = false;
							this.refreshView();
						}
					},
					(err: unknown) => {
						this.runInFlight = false;
						this.busy = false;
						// A failed sync must be reported even when the view was closed meanwhile.
						new Notice(err instanceof Error ? err.message : String(err));
						if (runSeq === this.planLoadSeq) {
							this.render();
						} else {
							this.refreshView();
						}
					},
				);
		});

		const changesHeader = contentEl.createDiv({ cls: 'gitweave-section-header' });
		changesHeader.createSpan({ text: translate(locale, 'scStagedHeading') });
		if (this.lastContext) {
			const stageTools = changesHeader.createDiv({ cls: 'gitweave-stage-tools' });
			const allBtn = stageTools.createEl('button', {
				cls: 'gitweave-link-btn',
				text: translate(locale, 'scSelectAll'),
				attr: { 'data-focus-key': 'select-all' },
			});
			allBtn.disabled = uiLocked;
			allBtn.addEventListener('click', () => {
				if (this.busy || this.openingModal) {
					return;
				}
				this.stagedPaths = collectStagedPaths(this.lastContext?.plan.operations ?? []);
				this.render();
			});
			const noneBtn = stageTools.createEl('button', {
				cls: 'gitweave-link-btn',
				text: translate(locale, 'scSelectNone'),
				attr: { 'data-focus-key': 'select-none' },
			});
			noneBtn.disabled = uiLocked;
			noneBtn.addEventListener('click', () => {
				if (this.busy || this.openingModal) {
					return;
				}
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

		if (hadCommitFocus && this.commitInputEl && !this.commitInputEl.disabled) {
			this.commitInputEl.focus({ preventScroll: true });
			if (prevSelStart !== null && prevSelEnd !== null) {
				const maxPos = this.commitInputEl.value.length;
				this.commitInputEl.setSelectionRange(Math.min(prevSelStart, maxPos), Math.min(prevSelEnd, maxPos));
			}
		} else if (restoreFocus(contentEl, this.pendingFocusKey)) {
			this.pendingFocusKey = null;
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
		// Only notes that GitWeave uploaded before; other excluded entries are explained by their own reason.
		const excludedWithRemote = visible.filter(
			(op) => op.kind === 'excluded-by-gate' && Boolean(op.remoteSha && op.localSha && op.baseSha),
		);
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
			if (op.kind === 'excluded-by-gate' && op.reason) {
				list.createDiv({ cls: 'gitweave-op-reason', text: op.reason });
			}
			const isOutbound = isStageableOperation(op);
			if (isOutbound) {
				const checkWrap = row.createEl('label', { cls: 'gitweave-check-wrap' });
				const cb = checkWrap.createEl('input', {
					cls: 'gitweave-stage-checkbox',
					attr: { type: 'checkbox', 'data-focus-key': `stage:${op.path}`, 'aria-label': op.path },
				});
				cb.checked = this.stagedPaths === null || this.stagedPaths.has(op.path);
				cb.disabled = this.busy || this.openingModal;
				cb.addEventListener('change', () => {
					if (this.busy || this.openingModal) {
						return;
					}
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
				attr: { 'data-focus-key': `diff:${op.path}` },
			});
			pathBtn.disabled = this.busy || this.openingModal;
			pathBtn.addEventListener('click', () => {
				if (this.lastContext && !this.busy && !this.openingModal) {
					const seqBefore = this.planLoadSeq;
					this.resolveSelection();
					if (seqBefore !== this.planLoadSeq || !this.lastContext) {
						this.render();
						return;
					}
					const activeCtx = this.lastContext;
					this.openingModal = true;
					const myModalSeq = ++this.modalOpenSeq;
					const openSeq = this.planLoadSeq;
					const submittedMessage = this.commitMessage;
					this.render();
					void this.host
						.openFileDiffFromView(
							mapping.id,
							target.id,
							activeCtx,
							op,
							this.getEffectivePrMode(target),
							submittedMessage,
							() => {
								if (openSeq === this.planLoadSeq) {
									if (this.commitMessage === submittedMessage) {
										this.commitMessage = '';
									}
									this.lastContext = null;
									this.stagedPaths = null;
									this.pullRequestMode = null;
									void this.loadPlan(mapping, target);
								}
							},
						)
						.catch((err: unknown) => {
							new Notice(err instanceof Error ? err.message : String(err));
						})
						.finally(() => {
							if (myModalSeq === this.modalOpenSeq) {
								this.openingModal = false;
							}
							this.render();
						});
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
					attr: { 'data-focus-key': `ignore:${entry.path}` },
				});
				ignoreBtn.disabled = this.busy || this.openingModal;
				ignoreBtn.addEventListener('click', () => {
					if (this.busy || this.openingModal) {
						return;
					}
					this.host.openLargeFileModal(mapping.id, entry, () => {
						void this.loadPlan(mapping, target);
					});
				});
			}
		}
	}
}
