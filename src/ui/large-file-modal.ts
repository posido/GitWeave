import { Modal, Notice, type App } from 'obsidian';
import type { LocalePreference, OversizedFileEntry } from '../types';
import { translate } from '../i18n';
import { getParentDirectory } from '../util/paths';
import { refocusIfFree } from './focus';

export interface LargeFileModalOptions {
	app: App;
	locale: LocalePreference;
	file: OversizedFileEntry;
	maxFileSizeMb: number;
	onAddIgnoreRule: (pattern: string) => Promise<{ filePath: string; added: boolean }>;
	onModalClose?: () => void;
}

export class LargeFileModal extends Modal {
	private readonly opts: LargeFileModalOptions;
	private busy = false;
	private isClosed = false;

	constructor(opts: LargeFileModalOptions) {
		super(opts.app);
		this.opts = opts;
	}

	onOpen(): void {
		this.isClosed = false;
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

		const buttons: HTMLButtonElement[] = [];
		const applyPattern = (pattern: string, pressed: HTMLButtonElement): void => {
			if (this.busy) {
				return;
			}
			this.busy = true;
			for (const btn of buttons) {
				btn.disabled = true;
			}
			void this.opts
				.onAddIgnoreRule(pattern)
				.then((res) => {
					new Notice(
						translate(locale, res.added ? 'largeFileRuleAdded' : 'largeFileRuleExists', {
							pattern,
							file: res.filePath,
						}),
					);
					if (!this.isClosed) {
						this.close();
					}
				})
				.catch((error: unknown) => {
					this.busy = false;
					for (const btn of buttons) {
						btn.disabled = false;
					}
					refocusIfFree(false, pressed);
					new Notice(error instanceof Error ? error.message : String(error));
				});
		};

		const actions = contentEl.createDiv({ cls: 'gitweave-op-list' });
		const exactPattern = `/${file.path}`;
		const exactBtn = actions.createEl('button', {
			cls: 'mod-cta',
			text: `${translate(locale, 'largeFileIgnoreExact')} (${file.path})`,
		});
		buttons.push(exactBtn);
		exactBtn.addEventListener('click', () => applyPattern(exactPattern, exactBtn));

		if (file.extension) {
			const extPattern = `**/*.${file.extension}`;
			const extBtn = actions.createEl('button', {
				text: translate(locale, 'largeFileIgnoreExt', { ext: file.extension }),
			});
			buttons.push(extBtn);
			extBtn.addEventListener('click', () => applyPattern(extPattern, extBtn));
		}

		const parentDir = getParentDirectory(file.path);
		if (parentDir) {
			const dirPattern = `/${parentDir}/**`;
			const dirBtn = actions.createEl('button', {
				text: translate(locale, 'largeFileIgnoreFolder', { folder: parentDir }),
			});
			buttons.push(dirBtn);
			dirBtn.addEventListener('click', () => applyPattern(dirPattern, dirBtn));
		}

		const footer = contentEl.createDiv({ cls: 'gitweave-modal-footer' });
		const cancelBtn = footer.createEl('button', { text: translate(locale, 'dryRunCancel') });
		cancelBtn.addEventListener('click', () => this.close());
	}

	onClose(): void {
		this.isClosed = true;
		this.contentEl.empty();
		this.opts.onModalClose?.();
	}
}
