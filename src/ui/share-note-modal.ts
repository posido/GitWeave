import { Modal, Notice, Setting, type App } from 'obsidian';
import type { LocalePreference, ProviderAccount } from '../types';
import { translate } from '../i18n';
import type { NoteShareResult } from '../providers/provider';
import { readFocusKey, rerenderAfterSubmit, restoreFocus } from './focus';

export interface ShareNoteModalOptions {
	app: App;
	locale: LocalePreference;
	accounts: ProviderAccount[];
	defaultAccountId: string;
	defaultDescription: string;
	existingShareId?: string;
	existingAccountId?: string;
	/** The existing share is public, and an update keeps it that way. */
	existingIsPublic?: boolean;
	requiresPlaintextConfirmation?: boolean;
	onShare: (params: { accountId: string; description: string; isPublic: boolean }) => Promise<NoteShareResult>;
}

function isSafeShareLinkUrl(rawUrl: string): boolean {
	try {
		const parsed = new URL(rawUrl);
		if (parsed.protocol === 'https:') {
			return true;
		}
		if (parsed.protocol === 'http:') {
			const host = parsed.hostname.toLowerCase();
			return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
		}
		return false;
	} catch {
		return false;
	}
}

export class ShareNoteModal extends Modal {
	private readonly opts: ShareNoteModalOptions;
	private accountId: string;
	private description: string;
	private activeExistingShareId?: string;
	private activeExistingAccountId?: string;
	private activeExistingIsPublic: boolean;
	private isPublic = false;
	private plaintextConfirmed = false;
	private resultUrl = '';
	private busy = false;
	private isClosed = false;

	constructor(opts: ShareNoteModalOptions) {
		super(opts.app);
		this.opts = opts;
		this.accountId = opts.defaultAccountId;
		this.description = opts.defaultDescription;
		this.activeExistingShareId = opts.existingShareId;
		this.activeExistingAccountId = opts.existingAccountId;
		this.activeExistingIsPublic = opts.existingIsPublic ?? false;
	}

	private isUpdatingExisting(): boolean {
		return Boolean(
			this.activeExistingShareId &&
				this.activeExistingAccountId &&
				this.accountId === this.activeExistingAccountId,
		);
	}

	onOpen(): void {
		this.isClosed = false;
		const { contentEl } = this;
		const { locale, accounts, requiresPlaintextConfirmation } = this.opts;
		const prevFocusKey = readFocusKey(contentEl);
		const updatingExisting = this.isUpdatingExisting();
		contentEl.empty();
		contentEl.addClass('gitweave-modal');

		const updatesPublicShare = updatingExisting && this.activeExistingIsPublic;
		const [titleKey, noticeKey] = updatesPublicShare
			? (['shareTitlePublic', 'sharePublicWarning'] as const)
			: updatingExisting
				? (['shareTitleUpdate', 'shareKeepsVisibility'] as const)
				: (['shareTitle', 'shareUnlistedNotice'] as const);
		contentEl.createEl('h2', {
			cls: 'gitweave-modal-title',
			text: translate(locale, titleKey),
		});

		contentEl.createDiv({
			cls: updatesPublicShare ? 'gitweave-alert is-danger' : 'gitweave-muted',
			text: translate(locale, noticeKey),
		});

		new Setting(contentEl).setName(translate(locale, 'shareAccount')).addDropdown((dd) => {
			dd.selectEl.setAttribute('data-focus-key', 'share-account');
			for (const acct of accounts) {
				dd.addOption(acct.id, `${acct.label} (${acct.kind})`);
			}
			dd.setValue(this.accountId).onChange((val) => {
				this.accountId = val;
				this.isPublic = false;
				this.onOpen();
			});
		});

		new Setting(contentEl).setName(translate(locale, 'shareDescription')).addText((text) => {
			text.inputEl.setAttribute('data-focus-key', 'share-description');
			text.setValue(this.description).onChange((val) => {
				this.description = val;
			});
		});

		if (!updatingExisting) {
			new Setting(contentEl).setName(translate(locale, 'sharePublicToggle')).addToggle((toggle) => {
				toggle.toggleEl.setAttribute('data-focus-key', 'share-public');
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
				toggle.toggleEl.setAttribute('data-focus-key', 'share-e2ee');
				toggle.setValue(this.plaintextConfirmed).onChange((val) => {
					this.plaintextConfirmed = val;
					this.onOpen();
				});
			});
		}

		if (this.resultUrl) {
			const linkBox = contentEl.createDiv({ cls: 'gitweave-summary-bar' });
			if (isSafeShareLinkUrl(this.resultUrl)) {
				linkBox.createEl('a', {
					text: this.resultUrl,
					href: this.resultUrl,
					attr: { target: '_blank', rel: 'noopener noreferrer' },
				});
			} else {
				linkBox.createSpan({ text: this.resultUrl });
			}
		}

		const footer = contentEl.createDiv({ cls: 'gitweave-modal-footer' });
		const closeBtn = footer.createEl('button', { text: translate(locale, 'secretClose') });
		closeBtn.addEventListener('click', () => this.close());

		const submitBtn = footer.createEl('button', {
			cls: 'mod-cta',
			text: translate(
				locale,
				updatingExisting ? 'shareSubmitUpdate' : this.isPublic ? 'shareSubmitCreatePublic' : 'shareSubmitCreate',
			),
			attr: { 'data-focus-key': 'submit' },
		});
		submitBtn.disabled = this.busy || Boolean(requiresPlaintextConfirmation && !this.plaintextConfirmed);
		submitBtn.addEventListener('click', () => {
			if (this.busy || (requiresPlaintextConfirmation && !this.plaintextConfirmed)) {
				return;
			}
			this.busy = true;
			submitBtn.disabled = true;
			const submittedAccountId = this.accountId;
			const submittedAsPublic = this.isPublic;
			void this.opts
				.onShare({
					accountId: submittedAccountId,
					description: this.description.trim(),
					isPublic: submittedAsPublic,
				})
				.then((res) => {
					this.busy = false;
					this.resultUrl = res.url;
					this.activeExistingShareId = res.id;
					this.activeExistingAccountId = submittedAccountId;
					this.activeExistingIsPublic =
						res.isPublic ?? (res.updated ? this.activeExistingIsPublic : submittedAsPublic);
					this.isPublic = false;
					new Notice(
						translate(locale, res.updated ? 'shareDoneUpdated' : 'shareDoneCreated', {
							url: res.url,
						}),
					);
					if (!this.isClosed) {
						rerenderAfterSubmit(this.contentEl, () => this.onOpen());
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

		restoreFocus(contentEl, prevFocusKey);
	}

	onClose(): void {
		this.isClosed = true;
		this.contentEl.empty();
	}
}
