import { Modal, Notice, Setting, type App } from 'obsidian';
import type { LocalePreference } from '../types';
import { translate } from '../i18n';
import type { CreateRepositoryParams, RemoteRepository } from '../providers/provider';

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
	private description = 'Obsidian vault synchronized with GitWeave';
	private isPrivate = true;
	private submitting = false;

	constructor(opts: CreateRepoModalOptions) {
		super(opts.app);
		this.opts = opts;
		this.owner = opts.defaultOwner ?? '';
	}

	onOpen(): void {
		const { contentEl } = this;
		const { locale } = this.opts;
		contentEl.empty();
		contentEl.addClass('gitweave-modal');

		contentEl.createEl('h2', {
			cls: 'gitweave-modal-title',
			text: translate(locale, 'createRepoTitle'),
		});

		new Setting(contentEl)
			.setName(translate(locale, 'createRepoOwner'))
			.setDesc(translate(locale, 'createRepoOwnerDesc'))
			.addText((text) => {
				text.setPlaceholder('posido').setValue(this.owner).onChange((val) => {
					this.owner = val.trim();
				});
			});

		new Setting(contentEl).setName(translate(locale, 'createRepoName')).addText((text) => {
			text.setPlaceholder('my-obsidian-vault').setValue(this.name).onChange((val) => {
				this.name = val.trim();
			});
		});

		new Setting(contentEl).setName(translate(locale, 'createRepoDescription')).addText((text) => {
			text.setValue(this.description).onChange((val) => {
				this.description = val.trim();
			});
		});

		new Setting(contentEl)
			.setName(translate(locale, 'createRepoPrivate'))
			.setDesc(translate(locale, 'createRepoPrivateDesc'))
			.addToggle((toggle) => {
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

		const statusEl = contentEl.createDiv({ cls: 'gitweave-muted' });
		const footer = contentEl.createDiv({ cls: 'gitweave-modal-footer' });
		const cancelBtn = footer.createEl('button', { text: translate(locale, 'dryRunCancel') });
		cancelBtn.addEventListener('click', () => this.close());

		const createBtn = footer.createEl('button', {
			cls: 'mod-cta',
			text: translate(locale, 'createRepoSubmit'),
		});
		createBtn.disabled = this.submitting;
		createBtn.addEventListener('click', () => {
			if (this.submitting) {
				return;
			}
			this.submitting = true;
			createBtn.disabled = true;
			statusEl.setText(translate(locale, 'createRepoCreating'));
			void this.opts
				.onCreate({
					owner: this.owner || undefined,
					name: this.name,
					description: this.description || undefined,
					isPrivate: this.isPrivate,
				})
				.then((created) => {
					new Notice(translate(locale, 'createRepoCreated', { repo: created.fullName }));
					this.opts.onCreated(created);
					this.close();
				})
				.catch((error: unknown) => {
					this.submitting = false;
					createBtn.disabled = false;
					statusEl.setText(error instanceof Error ? error.message : String(error));
				});
		});
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
