import { Modal, Notice, type App } from 'obsidian';
import type { LocalePreference } from '../types';
import { translate, type TranslationKey } from '../i18n';
import type { ConflictResolutionChoice, ConflictResolutionItem } from '../sync/engine';
import { refocusIfFree } from './focus';

export interface ConflictModalOptions {
	app: App;
	locale: LocalePreference;
	conflicts: ConflictResolutionItem[];
	onResolve: (resolutions: Record<string, ConflictResolutionChoice>) => Promise<boolean>;
	onModalClose?: () => void;
}

function bindChoiceVersions(
	item: ConflictResolutionItem,
	choice: ConflictResolutionChoice,
): ConflictResolutionChoice {
	return {
		...choice,
		expectedLocalRawSha: item.localRawSha,
		expectedRemoteBlobSha: item.remoteBlobSha,
	};
}

/** Choosing a side on which the file was deleted deletes the other copy, so say that. */
function selectionStatusKey(item: ConflictResolutionItem, side: 'local' | 'remote'): TranslationKey {
	if (side === 'local') {
		return item.localExists ? 'conflictSelectedLocal' : 'conflictSelectedDeleteRemote';
	}
	return item.remoteExists ? 'conflictSelectedRemote' : 'conflictSelectedDeleteLocal';
}

export class ConflictModal extends Modal {
	private readonly opts: ConflictModalOptions;
	private readonly resolutions = new Map<string, ConflictResolutionChoice>();
	private resolving = false;
	private isClosed = false;

	constructor(opts: ConflictModalOptions) {
		super(opts.app);
		this.opts = opts;
		for (const item of opts.conflicts) {
			this.resolutions.set(item.path, bindChoiceVersions(item, { kind: 'use-local' }));
		}
	}

	/** True while the dialog holds text that exists nowhere else, so it must not close on its own. */
	get hasCustomText(): boolean {
		return Array.from(this.resolutions.values()).some((choice) => choice.kind === 'custom-text');
	}

	onOpen(): void {
		this.isClosed = false;
		const { contentEl } = this;
		const { locale, conflicts } = this.opts;
		contentEl.empty();
		contentEl.addClass('gitweave-modal', 'gitweave-modal-wide');
		this.modalEl.addClass('gitweave-modal-wide');

		contentEl.createEl('h2', { cls: 'gitweave-modal-title', text: translate(locale, 'conflictTitle') });
		contentEl.createDiv({ cls: 'gitweave-muted', text: translate(locale, 'conflictDesc') });

		const interactiveButtons: HTMLButtonElement[] = [];
		const interactiveEditors: HTMLTextAreaElement[] = [];

		for (const item of conflicts) {
			const card = contentEl.createDiv({ cls: 'gitweave-conflict-card' });
			const header = card.createDiv({ cls: 'gitweave-conflict-header' });
			header.createSpan({ cls: 'gitweave-op-path', text: item.path });

			const controls = header.createDiv({ cls: 'gitweave-conflict-actions' });
			const isNonEditable = item.isBinary || !item.localExists || !item.remoteExists;

			if (isNonEditable) {
				const reasonKey = !item.localExists
					? 'conflictLocalDeleted'
					: !item.remoteExists
						? 'conflictRemoteDeleted'
						: 'conflictBinaryNotice';
				const bothExist = item.localExists && item.remoteExists;
				card.createDiv({
					cls: 'gitweave-muted',
					// The planner knows more, for example that an unedited note is kept because of private blocks.
					text: bothExist ? translate(locale, reasonKey) : (item.reason ?? translate(locale, reasonKey)),
				});
				const statusEl = card.createDiv({
					cls: 'gitweave-op-reason',
					text: translate(locale, selectionStatusKey(item, 'local')),
					attr: { role: 'status' },
				});

				const localBtn = controls.createEl('button', {
					cls: 'is-selected',
					text: translate(locale, 'conflictUseLocal'),
				});
				const remoteBtn = controls.createEl('button', {
					text: translate(locale, 'conflictUseRemote'),
				});
				interactiveButtons.push(localBtn, remoteBtn);

				localBtn.addEventListener('click', () => {
					this.resolutions.set(item.path, bindChoiceVersions(item, { kind: 'use-local' }));
					localBtn.addClass('is-selected');
					remoteBtn.removeClass('is-selected');
					statusEl.setText(translate(locale, selectionStatusKey(item, 'local')));
				});

				remoteBtn.addEventListener('click', () => {
					this.resolutions.set(item.path, bindChoiceVersions(item, { kind: 'use-remote' }));
					remoteBtn.addClass('is-selected');
					localBtn.removeClass('is-selected');
					statusEl.setText(translate(locale, selectionStatusKey(item, 'remote')));
				});

				if (!item.isBinary) {
					const previewText = item.localExists ? item.localText : item.remoteText;
					const preview = card.createEl('textarea', {
						cls: 'gitweave-conflict-editor',
						attr: { rows: '6', readonly: 'true', 'aria-label': item.path },
					});
					preview.value = previewText;
				}
				continue;
			}

			const statusEl = card.createDiv({
				cls: 'gitweave-op-reason',
				text: translate(locale, 'conflictSelectedLocal'),
				attr: { role: 'status' },
			});
			const textarea = card.createEl('textarea', {
				cls: 'gitweave-conflict-editor',
				attr: { rows: '10', 'aria-label': item.path },
			});
			textarea.value = item.localText;
			interactiveEditors.push(textarea);

			const localBtn = controls.createEl('button', {
				cls: 'is-selected',
				text: translate(locale, 'conflictUseLocal'),
			});
			localBtn.addEventListener('click', () => {
				textarea.value = item.localText;
				this.resolutions.set(item.path, bindChoiceVersions(item, { kind: 'use-local' }));
				showSelection(localBtn, 'conflictSelectedLocal');
			});

			const remoteBtn = controls.createEl('button', { text: translate(locale, 'conflictUseRemote') });
			remoteBtn.addEventListener('click', () => {
				textarea.value = item.remoteText;
				this.resolutions.set(item.path, bindChoiceVersions(item, { kind: 'use-remote' }));
				showSelection(remoteBtn, 'conflictSelectedRemote');
			});

			const bothBtn = controls.createEl('button', { text: translate(locale, 'conflictKeepBoth') });
			bothBtn.addEventListener('click', () => {
				const combined = `${item.localText}\n\n${item.remoteText}`;
				textarea.value = combined;
				this.resolutions.set(item.path, bindChoiceVersions(item, { kind: 'custom-text', text: combined }));
				showSelection(bothBtn, 'conflictSelectedBoth');
			});
			textarea.addEventListener('input', () => {
				this.resolutions.set(item.path, bindChoiceVersions(item, { kind: 'custom-text', text: textarea.value }));
				showSelection(null, 'conflictSelectedEdited');
			});
			const showSelection = (selected: HTMLButtonElement | null, status: TranslationKey): void => {
				for (const button of [localBtn, remoteBtn, bothBtn]) {
					button.toggleClass('is-selected', button === selected);
				}
				const text = translate(locale, status);
				// Screen readers announce every change here, so do not repeat it for each typed letter.
				if (statusEl.textContent !== text) {
					statusEl.setText(text);
				}
			};
			interactiveButtons.push(localBtn, remoteBtn, bothBtn);
		}

		const footer = contentEl.createDiv({ cls: 'gitweave-modal-footer' });
		const cancelBtn = footer.createEl('button', { text: translate(locale, 'conflictCancel') });
		cancelBtn.addEventListener('click', () => this.close());

		const applyBtn = footer.createEl('button', {
			cls: 'mod-cta',
			text: translate(locale, 'conflictApply'),
		});
		interactiveButtons.push(applyBtn);
		const setBusy = (busy: boolean): void => {
			this.resolving = busy;
			for (const btn of interactiveButtons) {
				btn.disabled = busy;
			}
			for (const editor of interactiveEditors) {
				editor.disabled = busy;
			}
			refocusIfFree(busy, applyBtn);
		};
		applyBtn.addEventListener('click', () => {
			if (this.resolving) {
				return;
			}
			const result: Record<string, ConflictResolutionChoice> = {};
			for (const [path, choice] of this.resolutions.entries()) {
				result[path] = choice;
			}
			setBusy(true);
			void this.opts
				.onResolve(result)
				.then((ok) => {
					if (ok) {
						if (!this.isClosed) {
							this.close();
						}
						return;
					}
					if (!this.isClosed) {
						setBusy(false);
					}
				})
				.catch((error: unknown) => {
					new Notice(error instanceof Error ? error.message : String(error));
					if (!this.isClosed) {
						setBusy(false);
					}
				});
		});
	}

	onClose(): void {
		this.isClosed = true;
		this.contentEl.empty();
		this.opts.onModalClose?.();
	}
}
