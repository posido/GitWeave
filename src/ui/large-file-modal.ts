import { Modal, Notice, type App } from 'obsidian';
import type { LocalePreference, OversizedFileEntry } from '../types';
import { translate } from '../i18n';
import { getParentDirectory } from '../util/paths';

export interface LargeFileModalOptions {
	app: App;
	locale: LocalePreference;
	file: OversizedFileEntry;
	maxFileSizeMb: number;
	onAddIgnoreRule: (pattern: string) => Promise<{ filePath: string; added: boolean }>;
}

export class LargeFileModal extends Modal {
	private readonly opts: LargeFileModalOptions;

	constructor(opts: LargeFileModalOptions) {
		super(opts.app);
		this.opts = opts;
	}

	onOpen(): void {
		const { contentEl } = this;
		const { locale, file, maxFileSizeMb } = this.opts;
		contentEl.empty();
		contentEl.addClass('gitweave-modal');

		contentEl.createEl('h2', {
			cls: 'gitweave-modal-title',
			text: translate(locale, 'largeFileTitle'),
		});

		const sizeMb = (file.sizeBytes / (1024 * 1024)).toFixed(1);
		contentEl.createDiv({
			cls: 'gitweave-muted',
			text: translate(locale, 'largeFileDesc', {
				path: file.path,
				size: sizeMb,
				limit: maxFileSizeMb,
			}),
		});

		const applyPattern = (pattern: string): void => {
			void this.opts
				.onAddIgnoreRule(pattern)
				.then((res) => {
					new Notice(
						translate(locale, res.added ? 'largeFileRuleAdded' : 'largeFileRuleExists', {
							pattern,
							file: res.filePath,
						}),
					);
					this.close();
				})
				.catch((error: unknown) => {
					new Notice(error instanceof Error ? error.message : String(error));
				});
		};

		const escapeLeadingSpecial = (pattern: string): string =>
			pattern.startsWith('#') || pattern.startsWith('!') ? `\\${pattern}` : pattern;

		const actions = contentEl.createDiv({ cls: 'gitweave-op-list' });
		const exactPattern = escapeLeadingSpecial(file.path);
		const exactBtn = actions.createEl('button', {
			cls: 'mod-cta',
			text: `${translate(locale, 'largeFileIgnoreExact')} (${file.path})`,
		});
		exactBtn.addEventListener('click', () => applyPattern(exactPattern));

		if (file.extension) {
			const extPattern = `**/*.${file.extension}`;
			const extBtn = actions.createEl('button', {
				text: translate(locale, 'largeFileIgnoreExt', { ext: file.extension }),
			});
			extBtn.addEventListener('click', () => applyPattern(extPattern));
		}

		const parentDir = getParentDirectory(file.path);
		if (parentDir) {
			const dirPattern = escapeLeadingSpecial(`${parentDir}/**`);
			const dirBtn = actions.createEl('button', {
				text: translate(locale, 'largeFileIgnoreFolder', { folder: parentDir }),
			});
			dirBtn.addEventListener('click', () => applyPattern(dirPattern));
		}

		const footer = contentEl.createDiv({ cls: 'gitweave-modal-footer' });
		const cancelBtn = footer.createEl('button', { text: translate(locale, 'dryRunCancel') });
		cancelBtn.addEventListener('click', () => this.close());
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
