import { Modal, Notice, Setting, type App } from 'obsidian';
import type { LocalePreference, ProviderAccount, ProviderKind } from '../types';
import { translate } from '../i18n';
import { createForgeProvider } from '../providers/factory';
import { validateApiBaseUrl } from '../providers/http';
import { getDefaultApiBaseUrl } from '../util/settings-healer';
import { readFocusKey, rerenderAfterSubmit, restoreFocus } from './focus';

export interface AccountModalOptions {
	app: App;
	locale: LocalePreference;
	existing?: ProviderAccount;
	onSave: (account: ProviderAccount, tokenInput: string) => Promise<void>;
}

export class AccountModal extends Modal {
	private readonly opts: AccountModalOptions;
	private kind: ProviderKind;
	private label: string;
	private apiBaseUrl: string;
	private allowInsecureLocalhost: boolean;
	private tokenInput = '';
	private saving = false;
	private testReqSeq = 0;
	private isClosed = false;

	constructor(opts: AccountModalOptions) {
		super(opts.app);
		this.opts = opts;
		this.kind = opts.existing?.kind ?? 'github';
		this.label = opts.existing?.label ?? 'GitHub';
		this.apiBaseUrl = opts.existing?.apiBaseUrl ?? getDefaultApiBaseUrl(this.kind);
		this.allowInsecureLocalhost = opts.existing?.allowInsecureLocalhost ?? false;
	}

	onOpen(): void {
		this.isClosed = false;
		const { contentEl } = this;
		const { locale, existing } = this.opts;
		const prevFocusKey = readFocusKey(contentEl);
		contentEl.empty();
		contentEl.addClass('gitweave-modal');

		contentEl.createEl('h2', {
			cls: 'gitweave-modal-title',
			text: translate(locale, existing ? 'accountModalTitleEdit' : 'accountModalTitleAdd'),
		});

		new Setting(contentEl)
			.setName(translate(locale, 'accountProvider'))
			.addDropdown((dd) => {
				dd.selectEl.setAttribute('data-focus-key', 'kind');
				dd.addOption('github', 'GitHub');
				dd.addOption('gitlab', 'GitLab');
				dd.addOption('forgejo', 'Forgejo / Gitea');
				dd.setValue(this.kind);
				dd.setDisabled(this.saving);
				dd.onChange((val) => {
					const nextKind = val as ProviderKind;
					const usesDefaultUrl = this.apiBaseUrl.replace(/\/+$/, '') === getDefaultApiBaseUrl(this.kind);
					this.kind = nextKind;
					// A custom URL stays, but the default URL of the previous provider would never work.
					if (!existing || usesDefaultUrl) {
						this.apiBaseUrl = getDefaultApiBaseUrl(nextKind);
					}
					if (!existing) {
						this.label = nextKind === 'github' ? 'GitHub' : nextKind === 'gitlab' ? 'GitLab' : 'Forgejo';
					}
					this.onOpen();
				});
			});

		new Setting(contentEl)
			.setName(translate(locale, 'accountLabel'))
			.addText((text) => {
				text.setDisabled(this.saving);
				text.setValue(this.label).onChange((val) => {
					this.label = val.trim();
				});
			});

		new Setting(contentEl)
			.setName(translate(locale, 'accountApiBaseUrl'))
			.addText((text) => {
				text.setDisabled(this.saving);
				text.setValue(this.apiBaseUrl).onChange((val) => {
					this.apiBaseUrl = val.trim();
				});
			});

		new Setting(contentEl)
			.setName(translate(locale, 'accountToken'))
			.setDesc(translate(locale, 'accountTokenDesc'))
			.addText((text) => {
				text.inputEl.type = 'password';
				text.setDisabled(this.saving);
				text.setPlaceholder(
					translate(locale, existing ? 'accountTokenPlaceholderKeep' : 'accountTokenPlaceholderNew'),
				);
				text.setValue(this.tokenInput).onChange((val) => {
					this.tokenInput = val.trim();
				});
			});

		new Setting(contentEl)
			.setName(translate(locale, 'accountAllowLocalhost'))
			.addToggle((toggle) => {
				toggle.setDisabled(this.saving);
				toggle.setValue(this.allowInsecureLocalhost).onChange((val) => {
					this.allowInsecureLocalhost = val;
				});
			});

		const statusEl = contentEl.createDiv({ cls: 'gitweave-muted', attr: { role: 'status' } });
		const footer = contentEl.createDiv({ cls: 'gitweave-modal-footer' });

		const testBtn = footer.createEl('button', { text: translate(locale, 'accountTest') });
		testBtn.disabled = this.saving;
		testBtn.addEventListener('click', () => {
			if (this.saving) {
				return;
			}
			const reqSeq = ++this.testReqSeq;
			try {
				const normalizedUrl = validateApiBaseUrl(
					this.apiBaseUrl || getDefaultApiBaseUrl(this.kind),
					this.allowInsecureLocalhost,
				);
				// Send the stored token only to the host and provider it was saved for.
				const matchesStored =
					existing !== undefined &&
					existing.kind === this.kind &&
					existing.apiBaseUrl.trim().replace(/\/+$/, '') === normalizedUrl;
				const storedToken = matchesStored
					? (this.app.secretStorage.getSecret(existing.secretKeyId) ?? '')
					: '';
				const candidateToken = this.tokenInput || storedToken;
				if (!candidateToken) {
					statusEl.setText(
						translate(
							locale,
							existing && !matchesStored ? 'accountTokenRequiredOnRetarget' : 'accountTokenMissing',
						),
					);
					return;
				}
				statusEl.setText(translate(locale, 'accountTesting'));
				const tempAccount: ProviderAccount = {
					id: existing?.id ?? 'temp',
					kind: this.kind,
					label: this.label || this.kind,
					apiBaseUrl: normalizedUrl,
					secretKeyId: existing?.secretKeyId ?? 'gitweave-temp',
					allowInsecureLocalhost: this.allowInsecureLocalhost,
				};
				const provider = createForgeProvider(tempAccount, candidateToken);
				void provider
					.testConnection()
					.then((res) => {
						if (!this.isClosed && reqSeq === this.testReqSeq) {
							statusEl.setText(translate(locale, 'accountConnected', { user: res.username }));
						}
					})
					.catch((error: unknown) => {
						if (!this.isClosed && reqSeq === this.testReqSeq) {
							statusEl.setText(error instanceof Error ? error.message : String(error));
						}
					});
			} catch (error: unknown) {
				if (reqSeq === this.testReqSeq) {
					statusEl.setText(error instanceof Error ? error.message : String(error));
				}
			}
		});

		const saveBtn = footer.createEl('button', {
			cls: 'mod-cta',
			text: translate(locale, 'accountSave'),
			attr: { 'data-focus-key': 'submit' },
		});
		saveBtn.disabled = this.saving;
		saveBtn.addEventListener('click', () => {
			if (this.saving) {
				return;
			}
			let normalizedUrl: string;
			try {
				normalizedUrl = validateApiBaseUrl(
					this.apiBaseUrl || getDefaultApiBaseUrl(this.kind),
					this.allowInsecureLocalhost,
				);
			} catch (error: unknown) {
				new Notice(error instanceof Error ? error.message : String(error));
				return;
			}

			const id = existing?.id ?? `acct-${Date.now().toString(36)}`;
			const secretKeyId =
				existing?.secretKeyId ?? `gitweave-token-${id.toLowerCase().replace(/[^a-z0-9-]/g, '-')}`;
			const account: ProviderAccount = {
				id,
				kind: this.kind,
				label: this.label || this.kind,
				apiBaseUrl: normalizedUrl,
				secretKeyId,
				allowInsecureLocalhost: this.allowInsecureLocalhost,
			};
			this.saving = true;
			this.testReqSeq += 1;
			this.onOpen();
			void this.opts
				.onSave(account, this.tokenInput)
				.then(() => {
					this.saving = false;
					if (!this.isClosed) {
						this.close();
					}
				})
				.catch((error: unknown) => {
					this.saving = false;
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
		this.testReqSeq += 1;
		this.contentEl.empty();
	}
}
