import { Modal, Notice, type App } from 'obsidian';
import type { LocalePreference, SecretFinding } from '../types';
import { translate, type TranslationKey } from '../i18n';

export interface SecretGuardModalOptions {
	app: App;
	locale: LocalePreference;
	findings: SecretFinding[];
	auditOnly?: boolean;
	onOverrideOnce?: () => Promise<void>;
	onModalClose?: () => void;
}

/** Token names such as "GitHub personal access token" are product terms; only descriptions are translated. */
const TRANSLATED_RULES: Readonly<Record<string, TranslationKey>> = {
	'private-key-pem': 'secretRulePrivateKey',
	'generic-secret-assignment': 'secretRuleInlineCredential',
	'unreadable-ignore-file': 'secretRuleUnreadableIgnore',
	'unreadable-markdown-encoding': 'secretRuleUnreadableMarkdown',
};

export class SecretGuardModal extends Modal {
	private readonly opts: SecretGuardModalOptions;

	constructor(opts: SecretGuardModalOptions) {
		super(opts.app);
		this.opts = opts;
	}

	onOpen(): void {
		const { contentEl } = this;
		const { locale, findings, auditOnly } = this.opts;
		contentEl.empty();
		contentEl.addClass('gitweave-modal');

		const banner = contentEl.createDiv({ cls: 'gitweave-alert is-danger' });
		banner.createDiv({
			cls: 'gitweave-alert-title',
			text: translate(locale, auditOnly ? 'secretAuditTitle' : 'secretTitle'),
		});
		banner.createDiv({
			text: translate(locale, auditOnly ? 'secretAuditDesc' : 'secretDesc'),
		});

		const list = contentEl.createDiv({ cls: 'gitweave-secret-list' });
		for (const finding of findings) {
			const row = list.createDiv({ cls: 'gitweave-secret-row' });
			const ruleKey = TRANSLATED_RULES[finding.ruleId];
			row.createDiv({
				cls: 'gitweave-secret-line',
				text: translate(locale, 'secretLineInfo', {
					path: finding.path,
					line: finding.line,
					rule: ruleKey ? translate(locale, ruleKey) : finding.ruleLabel,
					preview: finding.redactedPreview,
				}),
			});
		}

		const footer = contentEl.createDiv({ cls: 'gitweave-modal-footer' });
		const cancelBtn = footer.createEl('button', {
			cls: 'mod-cta',
			text: translate(locale, auditOnly ? 'secretClose' : 'secretCancel'),
		});
		cancelBtn.addEventListener('click', () => this.close());

		if (!auditOnly && this.opts.onOverrideOnce) {
			const overrideHandler = this.opts.onOverrideOnce;
			const overrideBtn = footer.createEl('button', {
				cls: 'mod-warning',
				text: translate(locale, 'secretOverride'),
			});
			overrideBtn.addEventListener('click', () => {
				this.close();
				void overrideHandler().catch((error: unknown) => {
					new Notice(error instanceof Error ? error.message : String(error));
				});
			});
		}
	}

	onClose(): void {
		this.contentEl.empty();
		this.opts.onModalClose?.();
	}
}
