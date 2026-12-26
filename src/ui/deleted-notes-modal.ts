import { Modal, Notice, Setting, type App } from 'obsidian';
import type { FolderMapping, LocalePreference } from '../types';
import { formatLocalDate, translate } from '../i18n';
import type { DeletedNote, DeletedNotesResult } from '../sync/deleted-notes';
import { getParentDirectory } from '../util/paths';
import { readFocusKey, refocusIfFree, restoreFocus } from './focus';

/** More rows would make the dialog slow. The filter reaches the others. */
const MAX_LISTED_ROWS = 200;

export interface RestoredNotes {
	restored: DeletedNote[];
	failures: Array<{ note: DeletedNote; error: string }>;
}

export interface DeletedNotesModalOptions {
	app: App;
	locale: LocalePreference;
	mappings: FolderMapping[];
	/** Mapping that is selected first. */
	mappingId?: string;
	/** Text the filter starts with. A leading slash matches from the mapped folder on, as in `/Projects/`. */
	filter?: string;
	search: (
		mappingId: string,
		targetId: string,
		hooks: { onProgress: (checkedCommits: number) => void; isCancelled: () => boolean },
	) => Promise<DeletedNotesResult>;
	restore: (
		mappingId: string,
		targetId: string,
		notes: readonly DeletedNote[],
		hooks: { onProgress: (done: number) => void; isCancelled: () => boolean },
	) => Promise<RestoredNotes>;
	openPreview: (mappingId: string, targetId: string, note: DeletedNote, onRestored: () => void) => void;
	onModalClose: () => void;
}

interface ListView {
	statusEl: HTMLElement;
	filterEl: HTMLInputElement;
	selectAllEl: HTMLInputElement;
	listEl: HTMLElement;
	restoreBtn: HTMLButtonElement;
}

export class DeletedNotesModal extends Modal {
	private readonly opts: DeletedNotesModalOptions;
	private mappingId: string;
	private targetId: string;
	private filter: string;
	private view: ListView | null = null;
	private result: DeletedNotesResult | null = null;
	private searchError: string | null = null;
	/** Remote paths of the ticked notes. */
	private readonly chosen = new Set<string>();
	private activeSearchId = 0;
	private restoring = false;
	private isClosed = false;

	constructor(opts: DeletedNotesModalOptions) {
		super(opts.app);
		this.opts = opts;
		const first = opts.mappings.find((mapping) => mapping.id === opts.mappingId) ?? opts.mappings[0];
		this.mappingId = first?.id ?? '';
		this.targetId = first?.targets[0]?.id ?? '';
		this.filter = opts.filter ?? '';
	}

	get selectedTargetId(): string {
		return this.targetId;
	}

	onOpen(): void {
		this.isClosed = false;
		const { contentEl } = this;
		const { locale, mappings } = this.opts;
		const focusKey = readFocusKey(contentEl);
		contentEl.empty();
		contentEl.addClass('gitweave-modal');
		contentEl.createEl('h2', { cls: 'gitweave-modal-title', text: translate(locale, 'deletedTitle') });
		contentEl.createDiv({ cls: 'gitweave-muted', text: translate(locale, 'deletedDesc') });

		const mapping = mappings.find((item) => item.id === this.mappingId);
		if (mappings.length > 1) {
			new Setting(contentEl).setName(translate(locale, 'scMappingLabel')).addDropdown((dd) => {
				dd.selectEl.setAttribute('data-focus-key', 'mapping');
				for (const item of mappings) {
					dd.addOption(item.id, item.label);
				}
				dd.setValue(this.mappingId).onChange((value) => {
					if (this.restoring) {
						dd.setValue(this.mappingId);
						return;
					}
					this.mappingId = value;
					this.targetId = mappings.find((item) => item.id === value)?.targets[0]?.id ?? '';
					this.filter = '';
					this.onOpen();
				});
			});
		}
		if (mapping && mapping.targets.length > 1) {
			new Setting(contentEl).setName(translate(locale, 'scTargetLabel')).addDropdown((dd) => {
				dd.selectEl.setAttribute('data-focus-key', 'target');
				for (const target of mapping.targets) {
					dd.addOption(target.id, `${target.owner}/${target.repo}@${target.branch}`);
				}
				dd.setValue(this.targetId).onChange((value) => {
					if (this.restoring) {
						dd.setValue(this.targetId);
						return;
					}
					this.targetId = value;
					this.onOpen();
				});
			});
		}

		const tools = contentEl.createDiv({ cls: 'gitweave-deleted-tools' });
		const selectAllLabel = tools.createEl('label', { cls: 'gitweave-pr-toggle' });
		const selectAllEl = selectAllLabel.createEl('input', { attr: { type: 'checkbox' } });
		selectAllLabel.createSpan({ text: translate(locale, 'deletedSelectAll') });
		selectAllEl.addEventListener('change', () => {
			for (const note of this.selectableNotes()) {
				if (selectAllEl.checked) {
					this.chosen.add(note.remotePath);
				} else {
					this.chosen.delete(note.remotePath);
				}
			}
			this.renderList();
		});
		const filterLabel = translate(locale, 'deletedFilter');
		const filterEl = tools.createEl('input', {
			cls: 'gitweave-deleted-filter',
			attr: { type: 'search', placeholder: filterLabel, 'aria-label': filterLabel },
		});
		filterEl.value = this.filter;
		filterEl.addEventListener('input', () => {
			this.filter = filterEl.value;
			this.renderList();
		});

		const listEl = contentEl.createDiv({ cls: 'gitweave-deleted-list' });
		const statusEl = contentEl.createDiv({ cls: 'gitweave-muted', attr: { role: 'status' } });

		const footer = contentEl.createDiv({ cls: 'gitweave-modal-footer' });
		const cancelBtn = footer.createEl('button', { text: translate(locale, 'dryRunCancel') });
		cancelBtn.addEventListener('click', () => this.close());
		const restoreBtn = footer.createEl('button', { cls: 'mod-cta' });
		restoreBtn.addEventListener('click', () => this.restoreChosen());

		this.view = { statusEl, filterEl, selectAllEl, listEl, restoreBtn };
		this.startSearch();
		restoreFocus(contentEl, focusKey);
	}

	private startSearch(): void {
		const searchId = ++this.activeSearchId;
		const isCancelled = (): boolean => this.isClosed || searchId !== this.activeSearchId;
		const { locale } = this.opts;
		this.result = null;
		this.searchError = null;
		this.chosen.clear();
		this.renderList();
		this.view?.statusEl.setText(translate(locale, 'deletedSearching'));
		void this.opts
			.search(this.mappingId, this.targetId, {
				isCancelled,
				onProgress: (count) => {
					if (!isCancelled()) {
						this.view?.statusEl.setText(translate(locale, 'deletedSearchingCount', { count }));
					}
				},
			})
			.then((result) => {
				if (!isCancelled()) {
					this.result = result;
					this.view?.statusEl.setText(this.describeCoverage(result));
					this.renderList();
				}
			})
			.catch((error: unknown) => {
				if (!isCancelled()) {
					this.view?.statusEl.setText('');
					this.searchError = error instanceof Error ? error.message : String(error);
					this.renderList();
				}
			});
	}

	private describeCoverage(result: DeletedNotesResult): string {
		const { locale } = this.opts;
		const parts: string[] = [];
		if (result.stoppedBy !== undefined) {
			parts.push(translate(locale, 'deletedStopped', { error: result.stoppedBy }));
		}
		if (result.searchedSince) {
			parts.push(translate(locale, 'deletedSearchedSince', { date: formatLocalDate(result.searchedSince, locale) }));
		}
		if (result.hasGaps && result.stoppedBy === undefined) {
			parts.push(translate(locale, 'deletedHasGaps'));
		}
		return parts.join(' ');
	}

	private matchingNotes(): DeletedNote[] {
		const needle = this.filter.trim().toLowerCase();
		return (this.result?.notes ?? []).filter((note) => {
			const path = `/${note.path.toLowerCase()}`;
			return needle.startsWith('/') ? path.startsWith(needle) : path.includes(needle);
		});
	}

	/** Notes that were only moved are left out, because restoring them creates duplicates. */
	private selectableNotes(): DeletedNote[] {
		return this.matchingNotes().filter((note) => note.movedTo === undefined);
	}

	private renderList(): void {
		const { view, result } = this;
		if (!view) {
			return;
		}
		const { locale } = this.opts;
		const { listEl } = view;
		const matching = this.matchingNotes();
		listEl.empty();
		if (this.searchError !== null) {
			listEl.createDiv({ cls: 'gitweave-alert is-danger', text: this.searchError });
		}
		if (result && matching.length === 0) {
			listEl.createDiv({
				cls: 'gitweave-empty-state',
				text: translate(locale, result.notes.length === 0 ? 'deletedEmpty' : 'deletedNoMatch'),
			});
		}
		for (const note of matching.slice(0, MAX_LISTED_ROWS)) {
			this.renderRow(listEl, note);
		}
		if (matching.length > MAX_LISTED_ROWS) {
			listEl.createDiv({
				cls: 'gitweave-muted',
				text: translate(locale, 'deletedMore', { count: matching.length - MAX_LISTED_ROWS }),
			});
		}
		this.updateControls();
	}

	private renderRow(listEl: HTMLElement, note: DeletedNote): void {
		const row = listEl.createDiv({ cls: 'gitweave-change-row' });
		const checkWrap = row.createEl('label', { cls: 'gitweave-check-wrap' });
		const checkbox = checkWrap.createEl('input', { attr: { type: 'checkbox', 'aria-label': note.path } });
		checkbox.checked = this.chosen.has(note.remotePath);
		checkbox.disabled = this.restoring;
		checkbox.addEventListener('change', () => {
			if (checkbox.checked) {
				this.chosen.add(note.remotePath);
			} else {
				this.chosen.delete(note.remotePath);
			}
			this.updateControls();
		});
		const folder = getParentDirectory(note.path);
		const openBtn = row.createEl('button', {
			cls: 'gitweave-file-btn gitweave-deleted-btn',
			attr: { type: 'button' },
		});
		openBtn.createSpan({ text: folder ? note.path.slice(folder.length + 1) : note.path });
		openBtn.createSpan({
			cls: 'gitweave-muted',
			text: [folder, this.describeDeletion(note)].filter((part) => part !== '').join(' · '),
		});
		openBtn.addEventListener('click', () => {
			if (!this.restoring) {
				this.opts.openPreview(this.mappingId, this.targetId, note, () => this.dropNotes([note]));
			}
		});
	}

	private describeDeletion(note: DeletedNote): string {
		const { locale } = this.opts;
		if (note.movedTo !== undefined) {
			return translate(locale, 'deletedMoved', { path: note.movedTo });
		}
		if (note.isPending) {
			return translate(locale, 'deletedPending');
		}
		return note.deletedIn
			? translate(locale, 'deletedOn', { date: formatLocalDate(note.deletedIn.dateIso, locale) })
			: translate(locale, 'deletedLastSeen', { date: formatLocalDate(note.lastSeenIn?.dateIso ?? '', locale) });
	}

	private updateControls(): void {
		const { view, restoring, chosen } = this;
		if (!view) {
			return;
		}
		const selectable = this.selectableNotes();
		view.selectAllEl.checked = selectable.length > 0 && selectable.every((note) => chosen.has(note.remotePath));
		view.selectAllEl.disabled = restoring || selectable.length === 0;
		view.restoreBtn.disabled = restoring || chosen.size === 0;
		if (!restoring) {
			view.restoreBtn.setText(translate(this.opts.locale, 'deletedRestore', { count: chosen.size }));
		}
	}

	private dropNotes(gone: readonly DeletedNote[]): void {
		const paths = new Set(gone.map((note) => note.remotePath));
		for (const path of paths) {
			this.chosen.delete(path);
		}
		if (this.result) {
			this.result = { ...this.result, notes: this.result.notes.filter((note) => !paths.has(note.remotePath)) };
		}
		if (!this.isClosed) {
			this.renderList();
		}
	}

	private restoreChosen(): void {
		const notes = (this.result?.notes ?? []).filter((note) => this.chosen.has(note.remotePath));
		if (this.restoring || notes.length === 0) {
			return;
		}
		const { locale } = this.opts;
		const showProgress = (done: number): void => {
			this.view?.restoreBtn.setText(translate(locale, 'deletedRestoring', { done, count: notes.length }));
		};
		this.restoring = true;
		this.renderList();
		showProgress(0);
		void this.opts
			.restore(this.mappingId, this.targetId, notes, { onProgress: showProgress, isCancelled: () => this.isClosed })
			.then(({ restored, failures }) => {
				this.restoring = false;
				const [failure] = failures;
				if (failure) {
					new Notice(
						translate(locale, 'deletedRestoreFailed', {
							count: restored.length,
							failed: failures.length,
							path: failure.note.path,
							error: failure.error,
						}),
					);
				} else if (restored.length > 0) {
					new Notice(translate(locale, 'deletedRestored', { count: restored.length }));
				}
				if (!failure && !this.isClosed) {
					this.close();
				} else {
					this.dropNotes(restored);
				}
			})
			.catch((error: unknown) => {
				this.restoring = false;
				new Notice(error instanceof Error ? error.message : String(error));
				if (!this.isClosed) {
					this.renderList();
				}
			})
			.finally(() => {
				if (this.view && !this.isClosed) {
					refocusIfFree(false, this.view.restoreBtn);
				}
			});
	}

	onClose(): void {
		this.isClosed = true;
		this.activeSearchId += 1;
		this.view = null;
		this.contentEl.empty();
		this.opts.onModalClose();
	}
}
