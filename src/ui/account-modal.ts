import { Modal, Notice, Setting, type App } from 'obsidian';
import type { LocalePreference, ProviderAccount, ProviderKind } from '../types';
import { translate } from '../i18n';
import { createForgeProvider } from '../providers/factory';
import { validateApiBaseUrl } from '../providers/http';
import { getDefaultApiBaseUrl } from '../util/settings-healer';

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

	constructor(opts: AccountModalOptions) {
		super(opts.app);
		this.opts = opts;
		this.kind = opts.existing?.kind ?? 'github';
		this.label = opts.existing?.label ?? 'GitHub';
		this.apiBaseUrl = opts.existing?.apiBaseUrl ?? getDefaultApiBaseUrl(this.kind);
		this.allowInsecureLocalhost = opts.existing?.allowInsecureLocalhost ?? false;
	}

	onOpen(): void {
		const { contentEl } = this;
		const { locale, existing } = this.opts;
		contentEl.empty();
		contentEl.addClass('gitweave-modal');

		contentEl.createEl('h2', {
			cls: 'gitweave-modal-title',
			text: translate(locale, existing ? 'accountModalTitleEdit' : 'accountModalTitleAdd'),
		});

		new Setting(contentEl)
			.setName(translate(locale, 'accountProvider'))
			.addDropdown((dd) => {
				dd.addOption('github', 'GitHub');
				dd.addOption('gitlab', 'GitLab');
				dd.addOption('forgejo', 'Forgejo / Gitea');
				dd.setValue(this.kind);
				dd.onChange((val) => {
					const nextKind = val as ProviderKind;
					this.kind = nextKind;
					if (!existing) {
						this.apiBaseUrl = getDefaultApiBaseUrl(nextKind);
						this.label = nextKind === 'github' ? 'GitHub' : nextKind === 'gitlab' ? 'GitLab' : 'Forgejo';
					}
					this.onOpen();
				});
			});

		new Setting(contentEl)
			.setName(translate(locale, 'accountLabel'))
			.addText((text) => {
				text.setValue(this.label).onChange((val) => {
					this.label = val.trim();
				});
			});

		new Setting(contentEl)
			.setName(translate(locale, 'accountApiBaseUrl'))
			.addText((text) => {
				text.setValue(this.apiBaseUrl).onChange((val) => {
					this.apiBaseUrl = val.trim();
				});
			});

		new Setting(contentEl)
			.setName(translate(locale, 'accountToken'))
			.setDesc(translate(locale, 'accountTokenDesc'))
			.addText((text) => {
				text.inputEl.type = 'password';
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
				toggle.setValue(this.allowInsecureLocalhost).onChange((val) => {
					this.allowInsecureLocalhost = val;
				});
			});

		const statusEl = contentEl.createDiv({ cls: 'gitweave-muted' });
		const footer = contentEl.createDiv({ cls: 'gitweave-modal-footer' });

		const testBtn = footer.createEl('button', { text: translate(locale, 'accountTest') });
		testBtn.addEventListener('click', () => {
			const candidateToken =
				this.tokenInput || (existing ? (this.app.secretStorage.getSecret(existing.secretKeyId) ?? '') : '');
			if (!candidateToken) {
				statusEl.setText(translate(locale, 'accountTokenMissing'));
				return;
			}
			statusEl.setText(translate(locale, 'accountTesting'));
			try {
				const normalizedUrl = validateApiBaseUrl(
					this.apiBaseUrl || getDefaultApiBaseUrl(this.kind),
					this.allowInsecureLocalhost,
				);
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
						statusEl.setText(translate(locale, 'accountConnected', { user: res.username }));
					})
					.catch((error: unknown) => {
						statusEl.setText(error instanceof Error ? error.message : String(error));
					});
			} catch (error: unknown) {
				statusEl.setText(error instanceof Error ? error.message : String(error));
			}
		});

		const saveBtn = footer.createEl('button', {
			cls: 'mod-cta',
			text: translate(locale, 'accountSave'),
		});
		saveBtn.addEventListener('click', () => {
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
			void this.opts
				.onSave(account, this.tokenInput)
				.then(() => {
					this.close();
				})
				.catch((error: unknown) => {
					new Notice(error instanceof Error ? error.message : String(error));
				});
		});
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
