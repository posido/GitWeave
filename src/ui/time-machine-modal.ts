import { Modal, Notice, type App } from 'obsidian';
import type { LocalePreference } from '../types';
import { formatLocalDate, formatLocalDateTime, translate } from '../i18n';
import { computeLineDiff } from '../merge/diff';
import type { FileCommitEntry } from '../providers/provider';
import { BACKUP_ROOT_DIR } from '../sync/snapshots';
import { refocusIfFree } from './focus';

export interface TimeMachineModalOptions {
	app: App;
	locale: LocalePreference;
	filePath: string;
	currentText: string;
	loadHistory: () => Promise<FileCommitEntry[]>;
	loadRevisionText: (commitSha: string) => Promise<string>;
	restoreRevision: (commitSha: string, saveAsCopy: boolean) => Promise<{ targetPath: string; snapshotDir: string | null }>;
	onModalClose?: () => void;
}

export class TimeMachineModal extends Modal {
	private readonly opts: TimeMachineModalOptions;
	private activeRequestId = 0;
	private isClosed = false;
	private restoreInFlight = false;

	constructor(opts: TimeMachineModalOptions) {
		super(opts.app);
		this.opts = opts;
	}

	onOpen(): void {
		this.isClosed = false;
		const { contentEl } = this;
		const { locale, filePath } = this.opts;
		contentEl.empty();
		contentEl.addClass('gitweave-modal', 'gitweave-modal-wide');
		this.modalEl.addClass('gitweave-modal-wide');

		contentEl.createEl('h2', {
			cls: 'gitweave-modal-title',
			text: `${translate(locale, 'historyTitle')}: ${filePath}`,
		});

		const body = contentEl.createDiv({ cls: 'gitweave-history-layout' });
		const listCol = body.createDiv({ cls: 'gitweave-history-list' });
		const previewCol = body.createDiv({ cls: 'gitweave-history-preview' });

		listCol.createDiv({ cls: 'gitweave-muted', text: translate(locale, 'historyLoading') });

		void this.opts
			.loadHistory()
			.then((commits) => {
				if (this.isClosed) {
					return;
				}
				listCol.empty();
				if (commits.length === 0) {
					listCol.createDiv({ cls: 'gitweave-empty-state', text: translate(locale, 'historyEmpty') });
					return;
				}

				const selectCommit = (commit: FileCommitEntry, rowEl: HTMLElement): void => {
					const requestId = ++this.activeRequestId;
					listCol.querySelectorAll('.gitweave-commit-item').forEach((el) => {
						el.removeClass('is-selected');
						el.setAttribute('aria-pressed', 'false');
					});
					rowEl.addClass('is-selected');
					rowEl.setAttribute('aria-pressed', 'true');
					previewCol.empty();
					previewCol.createDiv({ cls: 'gitweave-muted', text: translate(locale, 'dryRunDiffLoading') });

					void this.opts
						.loadRevisionText(commit.sha)
						.then((revText) => {
							if (this.isClosed || requestId !== this.activeRequestId) {
								return;
							}
							previewCol.empty();
							const meta = previewCol.createDiv({ cls: 'gitweave-history-meta' });
							meta.createSpan({ cls: 'gitweave-commit-sha', text: commit.shortSha });
							if (commit.verified) {
								meta.createSpan({
									cls: 'gitweave-verified-pill',
									text: translate(locale, 'badgeVerified'),
								});
							}
							meta.createSpan({ text: `${commit.authorName} - ${formatLocalDateTime(commit.dateIso, locale)}` });

							const actions = previewCol.createDiv({ cls: 'gitweave-history-actions' });
							const restoreBtn = actions.createEl('button', {
								cls: 'mod-cta',
								text: translate(locale, 'historyRestore'),
							});
							const copyBtn = actions.createEl('button', {
								text: translate(locale, 'historySaveCopy'),
							});
							restoreBtn.disabled = this.restoreInFlight;
							copyBtn.disabled = this.restoreInFlight;
							restoreBtn.addEventListener('click', () => {
								if (this.restoreInFlight) {
									return;
								}
								this.restoreInFlight = true;
								restoreBtn.disabled = true;
								copyBtn.disabled = true;
								void this.opts
									.restoreRevision(commit.sha, false)
									.then((res) => {
										new Notice(
											translate(locale, 'historyRestoredNotice', {
												sha: commit.shortSha,
												backup: res.snapshotDir ?? BACKUP_ROOT_DIR,
											}),
										);
										if (!this.isClosed) {
											this.close();
										}
									})
									.catch((error: unknown) => {
										new Notice(error instanceof Error ? error.message : String(error));
									})
									.finally(() => {
										this.restoreInFlight = false;
										restoreBtn.disabled = false;
										copyBtn.disabled = false;
										refocusIfFree(false, restoreBtn);
									});
							});

							copyBtn.addEventListener('click', () => {
								if (this.restoreInFlight) {
									return;
								}
								this.restoreInFlight = true;
								restoreBtn.disabled = true;
								copyBtn.disabled = true;
								void this.opts
									.restoreRevision(commit.sha, true)
									.then((res) => {
										new Notice(
											translate(locale, 'historyCopySavedNotice', {
												path: res.targetPath,
											}),
										);
										if (!this.isClosed) {
											this.close();
										}
									})
									.catch((error: unknown) => {
										new Notice(error instanceof Error ? error.message : String(error));
									})
									.finally(() => {
										this.restoreInFlight = false;
										restoreBtn.disabled = false;
										copyBtn.disabled = false;
										refocusIfFree(false, copyBtn);
									});
							});

							const diff = computeLineDiff(this.opts.currentText, revText);
							const diffBox = previewCol.createDiv({ cls: 'gitweave-diff-lines' });
							if (diff.identical) {
								diffBox.createDiv({ cls: 'gitweave-muted', text: translate(locale, 'dryRunDiffIdentical') });
							} else {
								for (const hunk of diff.hunks) {
									diffBox.createDiv({
										cls: 'gitweave-diff-hunk-header',
										text: `@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@`,
									});
									for (const line of hunk.lines) {
										const cls =
											line.type === 'add'
												? 'gitweave-diff-line is-add'
												: line.type === 'remove'
													? 'gitweave-diff-line is-remove'
													: 'gitweave-diff-line is-context';
										const row = diffBox.createDiv({ cls });
										row.createSpan({
											cls: 'gitweave-diff-prefix',
											text: line.type === 'add' ? '+' : line.type === 'remove' ? '-' : ' ',
										});
										row.createSpan({ cls: 'gitweave-diff-text', text: line.text });
									}
								}
							}
						})
						.catch((error: unknown) => {
							if (this.isClosed || requestId !== this.activeRequestId) {
								return;
							}
							previewCol.setText(error instanceof Error ? error.message : String(error));
						});
				};

				for (let idx = 0; idx < commits.length; idx += 1) {
					const commit = commits[idx];
					if (!commit) continue;
					const rowEl = listCol.createEl('button', {
						cls: 'gitweave-commit-item',
						attr: { type: 'button', 'aria-pressed': 'false' },
					});
					const top = rowEl.createSpan({ cls: 'gitweave-commit-top' });
					const leftMeta = top.createSpan({ cls: 'gitweave-commit-top-left' });
					leftMeta.createSpan({ cls: 'gitweave-commit-sha', text: commit.shortSha });
					if (commit.verified) {
						leftMeta.createSpan({
							cls: 'gitweave-verified-pill',
							text: translate(locale, 'badgeVerified'),
						});
					}
					top.createSpan({
						cls: 'gitweave-commit-date',
						text: formatLocalDate(commit.dateIso, locale),
					});
					rowEl.createSpan({
						cls: 'gitweave-commit-msg',
						text: commit.message || translate(locale, 'historyNoMessage'),
					});
					rowEl.createSpan({ cls: 'gitweave-commit-author', text: commit.authorName });
					rowEl.addEventListener('click', () => {
						if (this.restoreInFlight) {
							return;
						}
						selectCommit(commit, rowEl);
					});
					if (idx === 0) {
						selectCommit(commit, rowEl);
					}
				}
			})
			.catch((error: unknown) => {
				if (this.isClosed) {
					return;
				}
				listCol.empty();
				listCol.createDiv({
					cls: 'gitweave-alert is-danger',
					text: error instanceof Error ? error.message : String(error),
				});
			});
	}

	onClose(): void {
		this.isClosed = true;
		this.activeRequestId += 1;
		this.contentEl.empty();
		this.opts.onModalClose?.();
	}
}
