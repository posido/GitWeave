import { Modal, Notice, Setting, type App } from 'obsidian';
import type { LocalePreference } from '../types';
import { translate } from '../i18n';
import type { CreateRepositoryParams, RemoteRepository } from '../providers/provider';
import { readFocusKey, rerenderAfterSubmit, restoreFocus } from './focus';

export interface CreateRepoModalOptions {
	app: App;
	locale: LocalePreference;
	defaultOwner?: string;
	onCreate: (params: CreateRepositoryParams) => Promise<RemoteRepository>;
	onCreated: (repo: RemoteRepository) => void;
}

export class CreateRepoModal extends Modal {
	private readonly opts: CreateRepoModalOptions;
	private owner: string;
	private name = 'obsidian-vault';
	private description: string;
	private isPrivate = true;
	private submitting = false;
	private isClosed = false;
	private statusMessage = '';

	constructor(opts: CreateRepoModalOptions) {
		super(opts.app);
		this.opts = opts;
		this.owner = opts.defaultOwner ?? '';
		this.description = translate(opts.locale, 'createRepoDefaultDesc');
	}

	onOpen(): void {
		this.isClosed = false;
		const { contentEl } = this;
		const { locale } = this.opts;
		const prevFocusKey = readFocusKey(contentEl);
		contentEl.empty();
		contentEl.addClass('gitweave-modal');

		contentEl.createEl('h2', {
			cls: 'gitweave-modal-title',
			text: translate(locale, 'createRepoTitle'),
		});

		let createBtn: HTMLButtonElement | null = null;
		const updateCreateBtnState = (): void => {
			if (createBtn) {
				createBtn.disabled = this.submitting || !this.name;
			}
		};

		new Setting(contentEl)
			.setName(translate(locale, 'createRepoOwner'))
			.setDesc(translate(locale, 'createRepoOwnerDesc'))
			.addText((text) => {
				text.setDisabled(this.submitting);
				text.setPlaceholder('your-org').setValue(this.owner).onChange((val) => {
					this.owner = val.trim();
				});
			});

		new Setting(contentEl).setName(translate(locale, 'createRepoName')).addText((text) => {
			text.setDisabled(this.submitting);
			text.setPlaceholder('my-obsidian-vault').setValue(this.name).onChange((val) => {
				this.name = val.trim();
				updateCreateBtnState();
			});
		});

		new Setting(contentEl).setName(translate(locale, 'createRepoDescription')).addText((text) => {
			text.setDisabled(this.submitting);
			text.setValue(this.description).onChange((val) => {
				this.description = val.trim();
			});
		});

		new Setting(contentEl)
			.setName(translate(locale, 'createRepoPrivate'))
			.setDesc(translate(locale, 'createRepoPrivateDesc'))
			.addToggle((toggle) => {
				toggle.toggleEl.setAttribute('data-focus-key', 'private-toggle');
				toggle.setDisabled(this.submitting);
				toggle.setValue(this.isPrivate).onChange((val) => {
					this.isPrivate = val;
					this.onOpen();
				});
			});

		if (!this.isPrivate) {
			contentEl.createDiv({
				cls: 'gitweave-alert is-danger',
				text: translate(locale, 'createRepoPublicWarning'),
			});
		}

		contentEl.createDiv({ cls: 'gitweave-muted', text: this.statusMessage, attr: { role: 'status' } });
		const footer = contentEl.createDiv({ cls: 'gitweave-modal-footer' });
		const cancelBtn = footer.createEl('button', {
			text: translate(locale, 'dryRunCancel'),
			attr: { 'data-focus-key': 'cancel' },
		});
		cancelBtn.addEventListener('click', () => this.close());

		createBtn = footer.createEl('button', {
			cls: 'mod-cta',
			text: translate(locale, 'createRepoSubmit'),
			attr: { 'data-focus-key': 'submit' },
		});
		updateCreateBtnState();
		createBtn.addEventListener('click', () => {
			if (this.submitting || !this.name) {
				return;
			}
			this.submitting = true;
			this.statusMessage = translate(locale, 'createRepoCreating');
			this.onOpen();
			void this.opts
				.onCreate({
					owner: this.owner || undefined,
					name: this.name,
					description: this.description || undefined,
					isPrivate: this.isPrivate,
				})
				.then((created) => {
					this.submitting = false;
					new Notice(translate(locale, 'createRepoCreated', { repo: created.fullName }));
					this.opts.onCreated(created);
					if (!this.isClosed) {
						this.close();
					}
				})
				.catch((error: unknown) => {
					this.submitting = false;
					this.statusMessage = error instanceof Error ? error.message : String(error);
					if (this.isClosed) {
						new Notice(this.statusMessage);
					} else {
						rerenderAfterSubmit(this.contentEl, () => this.onOpen());
					}
				});
		});

		restoreFocus(contentEl, prevFocusKey);
	}

	onClose(): void {
		this.isClosed = true;
		this.contentEl.empty();
	}
}
