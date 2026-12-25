import { Modal, Notice, Setting, type App } from 'obsidian';
import type { FolderMapping, LocalePreference } from '../types';
import { translate } from '../i18n';
import type { IssueSyncSummary } from '../issues/issue-sync';
import type { RemoteIssue } from '../providers/provider';
import { readFocusKey, rerenderAfterSubmit, restoreFocus } from './focus';

export interface CreateIssueModalOptions {
	app: App;
	locale: LocalePreference;
	mappings: FolderMapping[];
	defaultTitle: string;
	defaultBody: string;
	requiresPlaintextConfirmation?: boolean;
	onCreate: (params: {
		mappingId: string;
		targetId: string;
		title: string;
		body: string;
		labels: string[];
	}) => Promise<RemoteIssue>;
}

export class CreateIssueModal extends Modal {
	private readonly opts: CreateIssueModalOptions;
	private mappingId: string;
	private targetId: string;
	private title: string;
	private body: string;
	private labelsText = '';
	private plaintextConfirmed = false;
	private busy = false;
	private isClosed = false;

	constructor(opts: CreateIssueModalOptions) {
		super(opts.app);
		this.opts = opts;
		const first = opts.mappings[0];
		this.mappingId = first?.id ?? '';
		this.targetId = first?.targets[0]?.id ?? '';
		this.title = opts.defaultTitle;
		this.body = opts.defaultBody;
	}

	onOpen(): void {
		this.isClosed = false;
		const { contentEl } = this;
		const { locale, mappings } = this.opts;
		const focusKey = readFocusKey(contentEl);
		contentEl.empty();
		contentEl.addClass('gitweave-modal');

		contentEl.createEl('h2', {
			cls: 'gitweave-modal-title',
			text: translate(locale, 'issueCreateTitle'),
		});

		const selectedMapping = mappings.find((m) => m.id === this.mappingId) ?? mappings[0];
		if (!selectedMapping) {
			contentEl.createDiv({ cls: 'gitweave-muted', text: translate(locale, 'scNoMappingsTitle') });
			return;
		}
		this.mappingId = selectedMapping.id;
		const selectedTarget =
			selectedMapping.targets.find((t) => t.id === this.targetId) ?? selectedMapping.targets[0];
		this.targetId = selectedTarget?.id ?? '';

		new Setting(contentEl).setName(translate(locale, 'scMappingLabel')).addDropdown((dd) => {
			dd.selectEl.setAttribute('data-focus-key', 'mapping');
			for (const mapping of mappings) {
				dd.addOption(mapping.id, mapping.label);
			}
			dd.setValue(this.mappingId).onChange((val) => {
				this.mappingId = val;
				const next = mappings.find((m) => m.id === val);
				this.targetId = next?.targets[0]?.id ?? '';
				this.onOpen();
			});
		});

		let createBtn: HTMLButtonElement | null = null;
		const updateCreateBtnState = (): void => {
			if (createBtn) {
				createBtn.disabled =
					this.busy ||
					!this.targetId ||
					!this.title.trim() ||
					Boolean(this.opts.requiresPlaintextConfirmation && !this.plaintextConfirmed);
			}
		};

		if (selectedMapping.targets.length > 1) {
			new Setting(contentEl).setName(translate(locale, 'scTargetLabel')).addDropdown((dd) => {
				for (const target of selectedMapping.targets) {
					dd.addOption(target.id, `${target.owner}/${target.repo}`);
				}
				dd.setValue(this.targetId).onChange((val) => {
					this.targetId = val;
					updateCreateBtnState();
				});
			});
		}

		new Setting(contentEl).setName(translate(locale, 'issueTitleField')).addText((text) => {
			text.inputEl.setAttribute('data-focus-key', 'issue-title');
			text.setValue(this.title).onChange((val) => {
				this.title = val;
				updateCreateBtnState();
			});
		});

		new Setting(contentEl).setName(translate(locale, 'issueLabelsField')).addText((text) => {
			text.inputEl.setAttribute('data-focus-key', 'issue-labels');
			text.setPlaceholder('bug, obsidian').setValue(this.labelsText).onChange((val) => {
				this.labelsText = val;
			});
		});

		contentEl.createDiv({ cls: 'setting-item-name', text: translate(locale, 'issueBodyField') });
		const bodyInput = contentEl.createEl('textarea', {
			cls: 'gitweave-conflict-editor',
			attr: { rows: '8', 'aria-label': translate(locale, 'issueBodyField'), 'data-focus-key': 'issue-body' },
		});
		bodyInput.value = this.body;
		bodyInput.addEventListener('input', () => {
			this.body = bodyInput.value;
		});

		if (this.opts.requiresPlaintextConfirmation) {
			contentEl.createDiv({
				cls: 'gitweave-alert is-warning',
				text: translate(locale, 'shareE2eeWarning'),
			});
			new Setting(contentEl).setName(translate(locale, 'shareE2eeConfirm')).addToggle((toggle) => {
				toggle.setValue(this.plaintextConfirmed).onChange((val) => {
					this.plaintextConfirmed = val;
					updateCreateBtnState();
				});
			});
		}

		const footer = contentEl.createDiv({ cls: 'gitweave-modal-footer' });
		const cancelBtn = footer.createEl('button', { text: translate(locale, 'dryRunCancel') });
		cancelBtn.addEventListener('click', () => this.close());

		createBtn = footer.createEl('button', {
			cls: 'mod-cta',
			text: translate(locale, 'issueSubmit'),
			attr: { 'data-focus-key': 'submit' },
		});
		const submitBtn = createBtn;
		updateCreateBtnState();
		submitBtn.addEventListener('click', () => {
			if (
				this.busy ||
				!this.targetId ||
				!this.title.trim() ||
				(this.opts.requiresPlaintextConfirmation && !this.plaintextConfirmed)
			) {
				return;
			}
			this.busy = true;
			submitBtn.disabled = true;
			const labels = this.labelsText
				.split(',')
				.map((s) => s.trim())
				.filter((s) => s.length > 0);
			void this.opts
				.onCreate({
					mappingId: this.mappingId,
					targetId: this.targetId,
					title: this.title.trim(),
					body: this.body,
					labels,
				})
				.then((issue) => {
					new Notice(
						translate(locale, 'issueCreatedNotice', {
							number: issue.number,
							url: issue.url,
						}),
					);
					this.busy = false;
					if (!this.isClosed) {
						this.close();
					}
				})
				.catch((error: unknown) => {
					this.busy = false;
					new Notice(error instanceof Error ? error.message : String(error));
					if (!this.isClosed) {
						rerenderAfterSubmit(this.contentEl, () => this.onOpen());
					}
				});
		});
		restoreFocus(contentEl, focusKey);
	}

	onClose(): void {
		this.isClosed = true;
		this.contentEl.empty();
	}
}

export interface SyncIssuesModalOptions {
	app: App;
	locale: LocalePreference;
	mappings: FolderMapping[];
	onSync: (mappingId: string, targetId: string, includeClosed: boolean) => Promise<IssueSyncSummary>;
}

export class SyncIssuesModal extends Modal {
	private readonly opts: SyncIssuesModalOptions;
	private mappingId: string;
	private targetId: string;
	private includeClosed = false;
	private busy = false;
	private isClosed = false;

	constructor(opts: SyncIssuesModalOptions) {
		super(opts.app);
		this.opts = opts;
		const first = opts.mappings[0];
		this.mappingId = first?.id ?? '';
		this.targetId = first?.targets[0]?.id ?? '';
	}

	onOpen(): void {
		this.isClosed = false;
		const { contentEl } = this;
		const { locale, mappings } = this.opts;
		const focusKey = readFocusKey(contentEl);
		contentEl.empty();
		contentEl.addClass('gitweave-modal');

		contentEl.createEl('h2', {
			cls: 'gitweave-modal-title',
			text: translate(locale, 'issueSyncTitle'),
		});

		const selectedMapping = mappings.find((m) => m.id === this.mappingId) ?? mappings[0];
		if (!selectedMapping) {
			contentEl.createDiv({ cls: 'gitweave-muted', text: translate(locale, 'scNoMappingsTitle') });
			return;
		}
		this.mappingId = selectedMapping.id;
		const selectedTarget =
			selectedMapping.targets.find((t) => t.id === this.targetId) ?? selectedMapping.targets[0];
		this.targetId = selectedTarget?.id ?? '';

		new Setting(contentEl).setName(translate(locale, 'scMappingLabel')).addDropdown((dd) => {
			dd.selectEl.setAttribute('data-focus-key', 'mapping');
			for (const mapping of mappings) {
				dd.addOption(mapping.id, mapping.label);
			}
			dd.setValue(this.mappingId).onChange((val) => {
				this.mappingId = val;
				const next = mappings.find((m) => m.id === val);
				this.targetId = next?.targets[0]?.id ?? '';
				this.onOpen();
			});
		});

		if (selectedMapping.targets.length > 1) {
			new Setting(contentEl).setName(translate(locale, 'scTargetLabel')).addDropdown((dd) => {
				for (const target of selectedMapping.targets) {
					dd.addOption(target.id, `${target.owner}/${target.repo}`);
				}
				dd.setValue(this.targetId).onChange((val) => {
					this.targetId = val;
				});
			});
		}

		new Setting(contentEl).setName(translate(locale, 'issueIncludeClosed')).addToggle((toggle) => {
			toggle.setValue(this.includeClosed).onChange((val) => {
				this.includeClosed = val;
			});
		});

		const footer = contentEl.createDiv({ cls: 'gitweave-modal-footer' });
		const cancelBtn = footer.createEl('button', { text: translate(locale, 'dryRunCancel') });
		cancelBtn.addEventListener('click', () => this.close());

		const syncBtn = footer.createEl('button', {
			cls: 'mod-cta',
			text: translate(locale, 'issueSyncSubmit'),
			attr: { 'data-focus-key': 'submit' },
		});
		syncBtn.disabled = this.busy || !this.targetId;
		syncBtn.addEventListener('click', () => {
			if (this.busy || !this.targetId) {
				return;
			}
			this.busy = true;
			syncBtn.disabled = true;
			void this.opts
				.onSync(this.mappingId, this.targetId, this.includeClosed)
				.then((summary) => {
					let noticeText = translate(locale, 'issueSyncedNotice', {
						folder: summary.folderPath,
						imported: summary.imported,
						updated: summary.updatedLocal,
						pushed: summary.pushedStates,
					});
					const failed = summary.failedStates ?? 0;
					if (summary.skipped > failed) {
						noticeText += translate(locale, 'issueSkippedSuffix', { count: summary.skipped - failed });
					}
					const unknownStatePaths = summary.unknownStatePaths ?? [];
					if (unknownStatePaths.length > 0) {
						noticeText += translate(locale, 'issueUnknownStateSuffix', {
							count: unknownStatePaths.length,
							path: unknownStatePaths[0] ?? '',
						});
					}
					const missingIssuePaths = summary.missingIssuePaths ?? [];
					if (missingIssuePaths.length > 0) {
						noticeText += translate(locale, 'issueMissingSuffix', {
							count: missingIssuePaths.length,
							path: missingIssuePaths[0] ?? '',
						});
					}
					if (summary.truncated) {
						noticeText += translate(locale, 'issueTruncatedSuffix');
					}
					if (failed > 0) {
						// Last, because the host's error text may end without a period.
						noticeText += translate(locale, 'issueFailedSuffix', {
							count: failed,
							error: summary.firstStateError ?? '',
						});
					}
					new Notice(noticeText);
					this.busy = false;
					if (!this.isClosed) {
						this.close();
					}
				})
				.catch((error: unknown) => {
					this.busy = false;
					new Notice(error instanceof Error ? error.message : String(error));
					if (!this.isClosed) {
						rerenderAfterSubmit(this.contentEl, () => this.onOpen());
					}
				});
		});
		restoreFocus(contentEl, focusKey);
	}

	onClose(): void {
		this.isClosed = true;
		this.contentEl.empty();
	}
}
