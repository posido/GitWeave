import { Modal, Notice, Setting, type App } from 'obsidian';
import type { LocalePreference, ProviderAccount } from '../types';
import { translate } from '../i18n';
import type { NoteShareResult } from '../providers/provider';

export interface ShareNoteModalOptions {
	app: App;
	locale: LocalePreference;
	accounts: ProviderAccount[];
	defaultAccountId: string;
	defaultDescription: string;
	existingShareId?: string;
	existingAccountId?: string;
	requiresPlaintextConfirmation?: boolean;
	onShare: (params: { accountId: string; description: string; isPublic: boolean }) => Promise<NoteShareResult>;
}

export class ShareNoteModal extends Modal {
	private readonly opts: ShareNoteModalOptions;
	private accountId: string;
	private description: string;
	private isPublic = false;
	private plaintextConfirmed = false;
	private resultUrl = '';
	private busy = false;

	constructor(opts: ShareNoteModalOptions) {
		super(opts.app);
		this.opts = opts;
		this.accountId = opts.defaultAccountId;
		this.description = opts.defaultDescription;
	}

	private isUpdatingExisting(): boolean {
		return Boolean(
			this.opts.existingShareId &&
				this.opts.existingAccountId &&
				this.accountId === this.opts.existingAccountId,
		);
	}

	onOpen(): void {
		const { contentEl } = this;
		const { locale, accounts, requiresPlaintextConfirmation } = this.opts;
		const updatingExisting = this.isUpdatingExisting();
		contentEl.empty();
		contentEl.addClass('gitweave-modal');

		contentEl.createEl('h2', {
			cls: 'gitweave-modal-title',
			text: translate(locale, 'shareTitle'),
		});

		contentEl.createDiv({
			cls: 'gitweave-muted',
			text: translate(locale, 'shareUnlistedNotice'),
		});

		new Setting(contentEl).setName(translate(locale, 'shareAccount')).addDropdown((dd) => {
			for (const acct of accounts) {
				dd.addOption(acct.id, `${acct.label} (${acct.kind})`);
			}
			dd.setValue(this.accountId).onChange((val) => {
				this.accountId = val;
				this.onOpen();
			});
		});

		new Setting(contentEl).setName(translate(locale, 'shareDescription')).addText((text) => {
			text.setValue(this.description).onChange((val) => {
				this.description = val.trim();
			});
		});

		if (!updatingExisting) {
			new Setting(contentEl).setName(translate(locale, 'sharePublicToggle')).addToggle((toggle) => {
				toggle.setValue(this.isPublic).onChange((val) => {
					this.isPublic = val;
					this.onOpen();
				});
			});
			if (this.isPublic) {
				contentEl.createDiv({
					cls: 'gitweave-alert is-danger',
					text: translate(locale, 'sharePublicWarning'),
				});
			}
		}

		if (requiresPlaintextConfirmation) {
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

		if (this.resultUrl) {
			const linkBox = contentEl.createDiv({ cls: 'gitweave-summary-bar' });
			linkBox.createEl('a', {
				text: this.resultUrl,
				href: this.resultUrl,
				attr: { target: '_blank', rel: 'noopener noreferrer' },
			});
		}

		const footer = contentEl.createDiv({ cls: 'gitweave-modal-footer' });
		const closeBtn = footer.createEl('button', { text: translate(locale, 'secretClose') });
		closeBtn.addEventListener('click', () => this.close());

		const submitBtn = footer.createEl('button', {
			cls: 'mod-cta',
			text: translate(locale, updatingExisting ? 'shareSubmitUpdate' : 'shareSubmitCreate'),
		});
		submitBtn.disabled = this.busy || Boolean(requiresPlaintextConfirmation && !this.plaintextConfirmed);
		submitBtn.addEventListener('click', () => {
			if (this.busy || (requiresPlaintextConfirmation && !this.plaintextConfirmed)) {
				return;
			}
			this.busy = true;
			submitBtn.disabled = true;
			void this.opts
				.onShare({
					accountId: this.accountId,
					description: this.description,
					isPublic: this.isPublic,
				})
				.then((res) => {
					this.busy = false;
					this.resultUrl = res.url;
					new Notice(
						translate(locale, res.updated ? 'shareDoneUpdated' : 'shareDoneCreated', {
							url: res.url,
						}),
					);
					this.onOpen();
				})
				.catch((error: unknown) => {
					this.busy = false;
					submitBtn.disabled = false;
					new Notice(error instanceof Error ? error.message : String(error));
				});
		});
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
