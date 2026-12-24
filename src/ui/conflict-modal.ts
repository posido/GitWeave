import { Modal, Notice, type App } from 'obsidian';
import type { LocalePreference } from '../types';
import { translate } from '../i18n';
import type { ConflictResolutionChoice, ConflictResolutionItem } from '../sync/engine';

export interface ConflictModalOptions {
	app: App;
	locale: LocalePreference;
	conflicts: ConflictResolutionItem[];
	onResolve: (resolutions: Record<string, ConflictResolutionChoice>) => Promise<void>;
}

export class ConflictModal extends Modal {
	private readonly opts: ConflictModalOptions;
	private readonly resolutions = new Map<string, ConflictResolutionChoice>();

	constructor(opts: ConflictModalOptions) {
		super(opts.app);
		this.opts = opts;
		for (const item of opts.conflicts) {
			this.resolutions.set(item.path, { kind: 'use-local' });
		}
	}

	onOpen(): void {
		const { contentEl } = this;
		const { locale, conflicts } = this.opts;
		contentEl.empty();
		contentEl.addClass('gitweave-modal', 'gitweave-modal-wide');
		this.modalEl.addClass('gitweave-modal-wide');

		contentEl.createEl('h2', { cls: 'gitweave-modal-title', text: translate(locale, 'conflictTitle') });
		contentEl.createDiv({ cls: 'gitweave-muted', text: translate(locale, 'conflictDesc') });

		for (const item of conflicts) {
			const card = contentEl.createDiv({ cls: 'gitweave-conflict-card' });
			const header = card.createDiv({ cls: 'gitweave-conflict-header' });
			header.createSpan({ cls: 'gitweave-op-path', text: item.path });

			const controls = header.createDiv({ cls: 'gitweave-conflict-actions' });
			const isNonEditable = item.isBinary || !item.localExists || !item.remoteExists;

			if (isNonEditable) {
				const reasonKey = item.isBinary
					? 'conflictBinaryNotice'
					: !item.localExists
						? 'conflictLocalDeleted'
						: 'conflictRemoteDeleted';
				card.createDiv({ cls: 'gitweave-muted', text: translate(locale, reasonKey) });
				const statusEl = card.createDiv({
					cls: 'gitweave-op-reason',
					text: translate(locale, 'conflictSelectedLocal'),
				});

				const localBtn = controls.createEl('button', {
					cls: 'is-selected',
					text: translate(locale, 'conflictUseLocal'),
				});
				const remoteBtn = controls.createEl('button', {
					text: translate(locale, 'conflictUseRemote'),
				});

				localBtn.addEventListener('click', () => {
					this.resolutions.set(item.path, { kind: 'use-local' });
					localBtn.addClass('is-selected');
					remoteBtn.removeClass('is-selected');
					statusEl.setText(translate(locale, 'conflictSelectedLocal'));
				});

				remoteBtn.addEventListener('click', () => {
					this.resolutions.set(item.path, { kind: 'use-remote' });
					remoteBtn.addClass('is-selected');
					localBtn.removeClass('is-selected');
					statusEl.setText(translate(locale, 'conflictSelectedRemote'));
				});

				if (!item.isBinary) {
					const previewText = item.localExists ? item.localText : item.remoteText;
					const preview = card.createEl('textarea', {
						cls: 'gitweave-conflict-editor',
						attr: { rows: '6', readonly: 'true' },
					});
					preview.value = previewText;
				}
				continue;
			}

			const textarea = card.createEl('textarea', {
				cls: 'gitweave-conflict-editor',
				attr: { rows: '10' },
			});
			textarea.value = item.localText;
			textarea.addEventListener('input', () => {
				this.resolutions.set(item.path, { kind: 'custom-text', text: textarea.value });
			});

			const localBtn = controls.createEl('button', { text: translate(locale, 'conflictUseLocal') });
			localBtn.addEventListener('click', () => {
				textarea.value = item.localText;
				this.resolutions.set(item.path, { kind: 'use-local' });
			});

			const remoteBtn = controls.createEl('button', { text: translate(locale, 'conflictUseRemote') });
			remoteBtn.addEventListener('click', () => {
				textarea.value = item.remoteText;
				this.resolutions.set(item.path, { kind: 'use-remote' });
			});

			const bothBtn = controls.createEl('button', { text: translate(locale, 'conflictKeepBoth') });
			bothBtn.addEventListener('click', () => {
				const combined = `${item.localText}\n\n${item.remoteText}`;
				textarea.value = combined;
				this.resolutions.set(item.path, { kind: 'custom-text', text: combined });
			});
		}

		const footer = contentEl.createDiv({ cls: 'gitweave-modal-footer' });
		const cancelBtn = footer.createEl('button', { text: translate(locale, 'conflictCancel') });
		cancelBtn.addEventListener('click', () => this.close());

		const applyBtn = footer.createEl('button', {
			cls: 'mod-cta',
			text: translate(locale, 'conflictApply'),
		});
		applyBtn.addEventListener('click', () => {
			const result: Record<string, ConflictResolutionChoice> = {};
			for (const [path, choice] of this.resolutions.entries()) {
				result[path] = choice;
			}
			this.close();
			void this.opts.onResolve(result).catch((error: unknown) => {
				new Notice(error instanceof Error ? error.message : String(error));
			});
		});
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
