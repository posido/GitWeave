import { Modal, Notice, Setting, type App } from 'obsidian';
import type { FolderMapping, LocalePreference } from '../types';
import { translate } from '../i18n';
import type { IssueSyncSummary } from '../issues/issue-sync';
import type { RemoteIssue } from '../providers/provider';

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
		const { contentEl } = this;
		const { locale, mappings } = this.opts;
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

		new Setting(contentEl).setName(translate(locale, 'issueTitleField')).addText((text) => {
			text.setValue(this.title).onChange((val) => {
				this.title = val.trim();
			});
		});

		new Setting(contentEl).setName(translate(locale, 'issueLabelsField')).addText((text) => {
			text.setPlaceholder('bug, obsidian').setValue(this.labelsText).onChange((val) => {
				this.labelsText = val;
			});
		});

		const bodyInput = contentEl.createEl('textarea', {
			cls: 'gitweave-conflict-editor',
			attr: { rows: '8' },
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
					this.onOpen();
				});
			});
		}

		const footer = contentEl.createDiv({ cls: 'gitweave-modal-footer' });
		const cancelBtn = footer.createEl('button', { text: translate(locale, 'dryRunCancel') });
		cancelBtn.addEventListener('click', () => this.close());

		const createBtn = footer.createEl('button', {
			cls: 'mod-cta',
			text: translate(locale, 'issueSubmit'),
		});
		createBtn.disabled =
			this.busy || !this.targetId || Boolean(this.opts.requiresPlaintextConfirmation && !this.plaintextConfirmed);
		createBtn.addEventListener('click', () => {
			if (
				this.busy ||
				!this.targetId ||
				!this.title ||
				(this.opts.requiresPlaintextConfirmation && !this.plaintextConfirmed)
			) {
				return;
			}
			this.busy = true;
			createBtn.disabled = true;
			const labels = this.labelsText
				.split(',')
				.map((s) => s.trim())
				.filter((s) => s.length > 0);
			void this.opts
				.onCreate({
					mappingId: this.mappingId,
					targetId: this.targetId,
					title: this.title,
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
					this.close();
				})
				.catch((error: unknown) => {
					this.busy = false;
					createBtn.disabled = false;
					new Notice(error instanceof Error ? error.message : String(error));
				});
		});
	}

	onClose(): void {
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

	constructor(opts: SyncIssuesModalOptions) {
		super(opts.app);
		this.opts = opts;
		const first = opts.mappings[0];
		this.mappingId = first?.id ?? '';
		this.targetId = first?.targets[0]?.id ?? '';
	}

	onOpen(): void {
		const { contentEl } = this;
		const { locale, mappings } = this.opts;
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
					const baseNotice = translate(locale, 'issueSyncedNotice', {
						folder: summary.folderPath,
						imported: summary.imported,
						updated: summary.updatedLocal,
						pushed: summary.pushedStates,
					});
					new Notice(
						summary.truncated
							? `${baseNotice}${translate(locale, 'issueTruncatedSuffix')}`
							: baseNotice,
					);
					this.close();
				})
				.catch((error: unknown) => {
					this.busy = false;
					syncBtn.disabled = false;
					new Notice(error instanceof Error ? error.message : String(error));
				});
		});
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
