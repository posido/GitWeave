import { Modal, Notice, type App } from 'obsidian';
import type { DryRunPlan, LocalePreference, OversizedFileEntry, PlannedOperation } from '../types';
import { getOperationBadgeLabel, translate } from '../i18n';
import type { LineDiffResult } from '../merge/diff';

export interface DryRunModalOptions {
	app: App;
	locale: LocalePreference;
	plan: DryRunPlan;
	hasPendingDraftWork?: boolean;
	mappingEnabled?: boolean;
	additionalPullCount?: number;
	loadDiff: (op: PlannedOperation) => Promise<LineDiffResult>;
	onExecute: () => Promise<void>;
	onIgnoreLargeFile?: (file: OversizedFileEntry) => void;
	onModalClose?: () => void;
}

function renderDiffBox(
	container: HTMLElement,
	diff: LineDiffResult,
	emptyText: string,
	binaryText: string,
): void {
	container.empty();
	if (diff.isBinary) {
		container.createDiv({ cls: 'gitweave-muted', text: binaryText });
		return;
	}
	if (diff.identical || diff.hunks.length === 0) {
		container.createDiv({ cls: 'gitweave-muted', text: emptyText });
		return;
	}
	const stats = container.createDiv({ cls: 'gitweave-diff-stats' });
	stats.createSpan({ cls: 'gitweave-diff-stat-add', text: `+${diff.additions}` });
	stats.createSpan({ cls: 'gitweave-diff-stat-del', text: `-${diff.deletions}` });

	const table = container.createDiv({ cls: 'gitweave-diff-lines' });
	for (const hunk of diff.hunks) {
		table.createDiv({
			cls: 'gitweave-diff-hunk-header',
			text: `@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@`,
		});
		for (const line of hunk.lines) {
			const rowCls =
				line.type === 'add'
					? 'gitweave-diff-line is-add'
					: line.type === 'remove'
						? 'gitweave-diff-line is-remove'
						: 'gitweave-diff-line is-context';
			const prefix = line.type === 'add' ? '+' : line.type === 'remove' ? '-' : ' ';
			const row = table.createDiv({ cls: rowCls });
			row.createSpan({
				cls: 'gitweave-diff-ln',
				text: line.oldLineNumber !== null ? String(line.oldLineNumber) : '',
			});
			row.createSpan({
				cls: 'gitweave-diff-ln',
				text: line.newLineNumber !== null ? String(line.newLineNumber) : '',
			});
			row.createSpan({ cls: 'gitweave-diff-prefix', text: prefix });
			row.createSpan({ cls: 'gitweave-diff-text', text: line.text });
		}
	}
}

export class DryRunModal extends Modal {
	private readonly opts: DryRunModalOptions;

	constructor(opts: DryRunModalOptions) {
		super(opts.app);
		this.opts = opts;
	}

	onOpen(): void {
		const { contentEl } = this;
		const { locale, plan } = this.opts;
		contentEl.empty();
		contentEl.addClass('gitweave-modal');

		contentEl.createEl('h2', {
			cls: 'gitweave-modal-title',
			text: `${translate(locale, 'dryRunTitle')}: ${plan.targetLabel}`,
		});

		if (plan.aborted) {
			const alertBox = contentEl.createDiv({ cls: 'gitweave-alert is-danger' });
			alertBox.createDiv({ cls: 'gitweave-alert-title', text: translate(locale, 'dryRunAbortTitle') });
			alertBox.createDiv({ text: plan.aborted.message });
			const footer = contentEl.createDiv({ cls: 'gitweave-modal-footer' });
			const closeBtn = footer.createEl('button', { text: translate(locale, 'dryRunCancel') });
			closeBtn.addEventListener('click', () => this.close());
			return;
		}

		const pushCount =
			plan.summary.pushCreates +
			plan.summary.pushUpdates +
			plan.summary.pushDeletes +
			plan.summary.pushRenames;
		const pullCount =
			plan.summary.pullCreates +
			plan.summary.pullUpdates +
			plan.summary.pullDeletes +
			plan.summary.pullRenames;

		contentEl.createDiv({
			cls: 'gitweave-summary-bar',
			text: translate(locale, 'dryRunSummary', {
				push: pushCount,
				pull: pullCount,
				merge: plan.summary.merges,
				conflicts: plan.summary.conflicts,
				blocked: plan.summary.blockedBySecret,
			}),
		});

		const visibleOps = plan.operations.filter((op) => op.kind !== 'unchanged');
		const actionableOps = visibleOps.filter(
			(op) => op.kind !== 'excluded-by-gate' && op.kind !== 'unstaged-skip' && op.kind !== 'blocked-by-secret',
		);
		const canExecute =
			this.opts.mappingEnabled !== false &&
			(actionableOps.length > 0 || Boolean(this.opts.hasPendingDraftWork)) &&
			plan.summary.blockedBySecret === 0;

		const extraPulls = this.opts.additionalPullCount ?? 0;
		if (canExecute && extraPulls > 0) {
			contentEl.createDiv({
				cls: 'gitweave-alert is-warning',
				text: translate(locale, 'dryRunSingleFilePullNotice', { count: extraPulls }),
			});
		}

		// Only notes that GitWeave uploaded before; other excluded entries are explained by their own reason.
		const excludedWithRemote = visibleOps.filter(
			(op) => op.kind === 'excluded-by-gate' && Boolean(op.remoteSha && op.localSha && op.baseSha),
		);
		if (excludedWithRemote.length > 0) {
			contentEl.createDiv({
				cls: 'gitweave-alert is-warning',
				text: translate(locale, 'excludedRemoteWarning', { count: excludedWithRemote.length }),
			});
		}
		if (visibleOps.length === 0) {
			contentEl.createDiv({ cls: 'gitweave-empty-state', text: translate(locale, 'dryRunEmpty') });
		} else {
			const listEl = contentEl.createDiv({ cls: 'gitweave-op-list' });
			for (const op of visibleOps) {
				const itemEl = listEl.createDiv({ cls: 'gitweave-op-item' });
				const headerEl = itemEl.createDiv({ cls: 'gitweave-op-row' });
				headerEl.createSpan({
					cls: `gitweave-badge is-${op.kind}`,
					text: getOperationBadgeLabel(locale, op.kind),
				});
				headerEl.createSpan({
					cls: 'gitweave-op-path',
					text: op.previousPath ? `${op.previousPath} -> ${op.path}` : op.path,
				});

				if (op.kind !== 'excluded-by-gate' && op.kind !== 'unstaged-skip') {
					const diffContainer = itemEl.createDiv({ cls: 'gitweave-diff-container is-hidden' });
					const diffBtn = headerEl.createEl('button', {
						cls: 'gitweave-inline-btn',
						text: translate(locale, 'dryRunViewDiff'),
						attr: { 'aria-expanded': 'false' },
					});
					let loaded = false;
					diffBtn.addEventListener('click', () => {
						const hidden = diffContainer.hasClass('is-hidden');
						diffContainer.toggleClass('is-hidden', !hidden);
						diffBtn.setAttribute('aria-expanded', String(hidden));
						if (hidden && !loaded) {
							loaded = true;
							diffContainer.setText(translate(locale, 'dryRunDiffLoading'));
							void this.opts
								.loadDiff(op)
								.then((diff) => {
									renderDiffBox(
										diffContainer,
										diff,
										translate(locale, 'dryRunDiffIdentical'),
										translate(locale, 'dryRunDiffBinary'),
									);
								})
								.catch((error: unknown) => {
									loaded = false;
									diffContainer.setText(error instanceof Error ? error.message : String(error));
								});
						}
					});
				}

				if (op.reason) {
					itemEl.createDiv({ cls: 'gitweave-op-reason', text: op.reason });
				}
			}
		}

		const oversized = plan.oversizedFiles ?? [];
		if (oversized.length > 0) {
			const oversizedHeader = contentEl.createDiv({ cls: 'gitweave-section-header' });
			oversizedHeader.createSpan({ text: translate(locale, 'scOversizedHeading') });
			const oversizedList = contentEl.createDiv({ cls: 'gitweave-op-list' });
			for (const entry of oversized) {
				const row = oversizedList.createDiv({ cls: 'gitweave-op-row' });
				row.createSpan({
					cls: 'gitweave-badge is-oversized',
					text: translate(locale, 'badgeOversized'),
				});
				const sizeMb = (entry.sizeBytes / (1024 * 1024)).toFixed(1);
				row.createSpan({
					cls: 'gitweave-op-path',
					text: `${entry.path} (${sizeMb} MB)`,
				});
				if (this.opts.onIgnoreLargeFile) {
					const ignoreBtn = row.createEl('button', {
						cls: 'gitweave-inline-btn',
						text: translate(locale, 'scIgnoreRuleAction'),
					});
					ignoreBtn.addEventListener('click', () => {
						this.opts.onIgnoreLargeFile?.(entry);
					});
				}
			}
		}

		const footer = contentEl.createDiv({ cls: 'gitweave-modal-footer' });
		const cancelBtn = footer.createEl('button', { text: translate(locale, 'dryRunCancel') });
		cancelBtn.addEventListener('click', () => this.close());

		const execBtn = footer.createEl('button', {
			cls: 'mod-cta',
			text: translate(locale, 'dryRunExecute'),
		});
		execBtn.disabled = !canExecute;
		execBtn.addEventListener('click', () => {
			if (!canExecute) {
				return;
			}
			this.close();
			void this.opts.onExecute().catch((error: unknown) => {
				new Notice(error instanceof Error ? error.message : String(error));
			});
		});
	}

	onClose(): void {
		this.contentEl.empty();
		this.opts.onModalClose?.();
	}
}
