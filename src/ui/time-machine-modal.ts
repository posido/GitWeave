import { Modal, Notice, type App } from 'obsidian';
import type { LocalePreference } from '../types';
import { formatLocalDate, formatLocalDateTime, translate } from '../i18n';
import { computeLineDiff } from '../merge/diff';
import type { NoteHistoryCursor, NoteHistoryEntry, NoteHistoryPage } from '../sync/note-history';
import { BACKUP_ROOT_DIR } from '../sync/snapshots';
import { refocusIfFree } from './focus';

export interface TimeMachineModalOptions {
	app: App;
	locale: LocalePreference;
	filePath: string;
	/** `null` for a deleted note: its versions are shown as a whole, because there is nothing to compare. */
	currentText: string | null;
	loadHistory: (cursor?: NoteHistoryCursor) => Promise<NoteHistoryPage>;
	/** `null` if the file has no text to show. */
	loadRevisionText: (entry: NoteHistoryEntry) => Promise<string | null>;
	restoreRevision: (
		entry: NoteHistoryEntry,
		saveAsCopy: boolean,
	) => Promise<{ targetPath: string; snapshotDir: string | null }>;
	onModalClose?: () => void;
}

export class TimeMachineModal extends Modal {
	private readonly opts: TimeMachineModalOptions;
	private readonly listedShas = new Set<string>();
	private lastListed: NoteHistoryEntry | null = null;
	private activeRequestId = 0;
	private isClosed = false;
	private restoreInFlight = false;

	constructor(opts: TimeMachineModalOptions) {
		super(opts.app);
		this.opts = opts;
	}

	onOpen(): void {
		this.isClosed = false;
		this.listedShas.clear();
		this.lastListed = null;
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
		this.loadPage(listCol, previewCol);
	}

	private loadPage(listCol: HTMLElement, previewCol: HTMLElement, cursor?: NoteHistoryCursor): void {
		const { locale } = this.opts;
		const loadingEl = listCol.createDiv({ cls: 'gitweave-muted', text: translate(locale, 'historyLoading') });
		void this.opts
			.loadHistory(cursor)
			.then((page) => {
				if (this.isClosed) {
					return;
				}
				loadingEl.remove();
				let firstNewRow: HTMLElement | null = null;
				for (const entry of page.entries) {
					// New commits shift the pages, so a commit can come twice.
					if (this.listedShas.has(entry.sha)) {
						continue;
					}
					const isFirst = this.listedShas.size === 0;
					const rowEl = this.renderEntry(listCol, previewCol, entry);
					firstNewRow ??= rowEl;
					if (isFirst) {
						this.selectEntry(listCol, previewCol, entry, rowEl);
					}
				}
				if (page.renameCheckError) {
					listCol.createDiv({
						cls: 'gitweave-muted',
						text: translate(locale, 'historyRenameUnknown', { error: page.renameCheckError }),
					});
				}
				const { next } = page;
				if (next) {
					const moreBtn = listCol.createEl('button', {
						cls: 'gitweave-inline-btn',
						text: translate(locale, 'historyLoadMore'),
					});
					moreBtn.addEventListener('click', () => {
						moreBtn.remove();
						this.loadPage(listCol, previewCol, next);
					});
				} else if (this.listedShas.size === 0) {
					listCol.createDiv({ cls: 'gitweave-empty-state', text: translate(locale, 'historyEmpty') });
				}
				if (cursor) {
					firstNewRow?.focus({ preventScroll: true });
				}
			})
			.catch((error: unknown) => {
				if (this.isClosed) {
					return;
				}
				loadingEl.remove();
				const alertEl = listCol.createDiv({
					cls: 'gitweave-alert is-danger',
					text: error instanceof Error ? error.message : String(error),
				});
				if (cursor) {
					const retryBtn = listCol.createEl('button', {
						cls: 'gitweave-inline-btn',
						text: translate(locale, 'historyLoadMore'),
					});
					retryBtn.addEventListener('click', () => {
						alertEl.remove();
						retryBtn.remove();
						this.loadPage(listCol, previewCol, cursor);
					});
				}
			});
	}

	private renderEntry(listCol: HTMLElement, previewCol: HTMLElement, entry: NoteHistoryEntry): HTMLElement {
		const { locale } = this.opts;
		if (this.lastListed && this.lastListed.remotePath !== entry.remotePath) {
			listCol.createDiv({
				cls: 'gitweave-muted',
				text: translate(locale, 'historyRenamed', { path: entry.remotePath }),
			});
		}
		this.lastListed = entry;
		this.listedShas.add(entry.sha);
		const rowEl = listCol.createEl('button', {
			cls: 'gitweave-commit-item',
			attr: { type: 'button', 'aria-pressed': 'false' },
		});
		const top = rowEl.createSpan({ cls: 'gitweave-commit-top' });
		const leftMeta = top.createSpan({ cls: 'gitweave-commit-top-left' });
		leftMeta.createSpan({ cls: 'gitweave-commit-sha', text: entry.shortSha });
		if (entry.verified) {
			leftMeta.createSpan({ cls: 'gitweave-verified-pill', text: translate(locale, 'badgeVerified') });
		}
		top.createSpan({ cls: 'gitweave-commit-date', text: formatLocalDate(entry.dateIso, locale) });
		rowEl.createSpan({
			cls: 'gitweave-commit-msg',
			text: entry.message || translate(locale, 'historyNoMessage'),
		});
		rowEl.createSpan({ cls: 'gitweave-commit-author', text: entry.authorName });
		rowEl.addEventListener('click', () => {
			if (!this.restoreInFlight) {
				this.selectEntry(listCol, previewCol, entry, rowEl);
			}
		});
		return rowEl;
	}

	private selectEntry(
		listCol: HTMLElement,
		previewCol: HTMLElement,
		entry: NoteHistoryEntry,
		rowEl: HTMLElement,
	): void {
		const requestId = ++this.activeRequestId;
		listCol.querySelectorAll('.gitweave-commit-item').forEach((el) => {
			el.removeClass('is-selected');
			el.setAttribute('aria-pressed', 'false');
		});
		rowEl.addClass('is-selected');
		rowEl.setAttribute('aria-pressed', 'true');
		previewCol.empty();
		previewCol.createDiv({ cls: 'gitweave-muted', text: translate(this.opts.locale, 'dryRunDiffLoading') });

		void this.opts
			.loadRevisionText(entry)
			.then((text) => {
				if (!this.isClosed && requestId === this.activeRequestId) {
					previewCol.empty();
					this.renderRevision(previewCol, entry, text);
				}
			})
			.catch((error: unknown) => {
				if (!this.isClosed && requestId === this.activeRequestId) {
					previewCol.setText(error instanceof Error ? error.message : String(error));
				}
			});
	}

	private renderRevision(previewCol: HTMLElement, entry: NoteHistoryEntry, text: string | null): void {
		const { locale, currentText } = this.opts;
		const meta = previewCol.createDiv({ cls: 'gitweave-history-meta' });
		meta.createSpan({ cls: 'gitweave-commit-sha', text: entry.shortSha });
		if (entry.verified) {
			meta.createSpan({ cls: 'gitweave-verified-pill', text: translate(locale, 'badgeVerified') });
		}
		meta.createSpan({ text: `${entry.authorName} - ${formatLocalDateTime(entry.dateIso, locale)}` });

		const actions = previewCol.createDiv({ cls: 'gitweave-history-actions' });
		const buttons = [
			actions.createEl('button', { cls: 'mod-cta', text: translate(locale, 'historyRestore') }),
		];
		if (currentText !== null) {
			buttons.push(actions.createEl('button', { text: translate(locale, 'historySaveCopy') }));
		}
		buttons.forEach((button, index) => {
			button.disabled = this.restoreInFlight;
			button.addEventListener('click', () => this.restore(entry, index === 1, buttons, button));
		});

		if (text === null) {
			previewCol.createDiv({ cls: 'gitweave-empty-state', text: translate(locale, 'historyNoPreview') });
		} else if (currentText === null) {
			if (text === '') {
				previewCol.createDiv({ cls: 'gitweave-empty-state', text: translate(locale, 'historyEmptyFile') });
			} else {
				previewCol.createDiv({ cls: 'gitweave-diff-lines gitweave-plain-text', text });
			}
		} else {
			this.renderDiff(previewCol, currentText, text);
		}
	}

	private renderDiff(previewCol: HTMLElement, currentText: string, text: string): void {
		const diff = computeLineDiff(currentText, text);
		const diffBox = previewCol.createDiv({ cls: 'gitweave-diff-lines' });
		if (diff.identical) {
			diffBox.createDiv({ cls: 'gitweave-muted', text: translate(this.opts.locale, 'dryRunDiffIdentical') });
			return;
		}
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

	private restore(
		entry: NoteHistoryEntry,
		saveAsCopy: boolean,
		buttons: readonly HTMLButtonElement[],
		clicked: HTMLButtonElement,
	): void {
		if (this.restoreInFlight) {
			return;
		}
		const { locale } = this.opts;
		const setBusy = (busy: boolean): void => {
			this.restoreInFlight = busy;
			for (const button of buttons) {
				button.disabled = busy;
			}
		};
		setBusy(true);
		void this.opts
			.restoreRevision(entry, saveAsCopy)
			.then(({ targetPath, snapshotDir }) => {
				if (saveAsCopy) {
					new Notice(translate(locale, 'historyCopySavedNotice', { path: targetPath }));
				} else if (this.opts.currentText === null) {
					new Notice(
						translate(locale, 'historyRestoredNewNotice', {
							path: targetPath,
							date: formatLocalDate(entry.dateIso, locale),
						}),
					);
				} else {
					new Notice(
						translate(locale, 'historyRestoredNotice', {
							sha: entry.shortSha,
							backup: snapshotDir ?? BACKUP_ROOT_DIR,
						}),
					);
				}
				if (!this.isClosed) {
					this.close();
				}
			})
			.catch((error: unknown) => {
				new Notice(error instanceof Error ? error.message : String(error));
			})
			.finally(() => {
				setBusy(false);
				refocusIfFree(false, clicked);
			});
	}

	onClose(): void {
		this.isClosed = true;
		this.activeRequestId += 1;
		this.contentEl.empty();
		this.opts.onModalClose?.();
	}
}
