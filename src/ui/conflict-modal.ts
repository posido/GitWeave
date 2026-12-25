import { Modal, Notice, type App } from 'obsidian';
import type { LocalePreference } from '../types';
import { translate, type TranslationKey } from '../i18n';
import type { ConflictResolutionChoice, ConflictResolutionItem } from '../sync/engine';
import { refocusIfFree } from './focus';

export interface ConflictModalOptions {
	app: App;
	locale: LocalePreference;
	conflicts: ConflictResolutionItem[];
	/** Answers to an earlier dialog. Text the user entered there is offered again. */
	earlierChoices?: Record<string, ConflictResolutionChoice>;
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

function markSelected(buttons: HTMLButtonElement[], selected: HTMLButtonElement | null): void {
	for (const button of buttons) {
		button.toggleClass('is-selected', button === selected);
		button.setAttribute('aria-pressed', String(button === selected));
	}
}

export class ConflictModal extends Modal {
	private readonly opts: ConflictModalOptions;
	private readonly resolutions = new Map<string, ConflictResolutionChoice>();
	private resolving = false;
	private isClosed = false;
	private isSettled = false;
	private showSettledNotice: ((paths: string[]) => void) | null = null;

	constructor(opts: ConflictModalOptions) {
		super(opts.app);
		this.opts = opts;
		for (const item of opts.conflicts) {
			const earlier = opts.earlierChoices?.[item.path];
			const isEditable = !item.isBinary && item.localExists && item.remoteExists;
			this.resolutions.set(
				item.path,
				bindChoiceVersions(
					item,
					isEditable && earlier?.kind === 'custom-text'
						? { kind: 'custom-text', text: earlier.text }
						: { kind: 'use-local' },
				),
			);
		}
	}

	/** Files with text that exists nowhere else, so the dialog must not close on its own. */
	get customTextPaths(): string[] {
		return Array.from(this.resolutions).flatMap(([path, choice]) => (choice.kind === 'custom-text' ? [path] : []));
	}

	/** The conflict is gone, so nothing can be applied any more. The text stays there to be copied. */
	showSettled(paths: string[]): void {
		if (!this.isSettled && !this.isClosed) {
			this.isSettled = true;
			this.showSettledNotice?.(paths);
		}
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

				const localBtn = controls.createEl('button', { text: translate(locale, 'conflictUseLocal') });
				const remoteBtn = controls.createEl('button', { text: translate(locale, 'conflictUseRemote') });
				interactiveButtons.push(localBtn, remoteBtn);
				markSelected([localBtn, remoteBtn], localBtn);

				localBtn.addEventListener('click', () => {
					this.resolutions.set(item.path, bindChoiceVersions(item, { kind: 'use-local' }));
					markSelected([localBtn, remoteBtn], localBtn);
					statusEl.setText(translate(locale, selectionStatusKey(item, 'local')));
				});

				remoteBtn.addEventListener('click', () => {
					this.resolutions.set(item.path, bindChoiceVersions(item, { kind: 'use-remote' }));
					markSelected([localBtn, remoteBtn], remoteBtn);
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

			const initial = this.resolutions.get(item.path);
			const keptText = initial?.kind === 'custom-text' ? initial.text : null;
			const statusEl = card.createDiv({
				cls: 'gitweave-op-reason',
				text: translate(locale, keptText === null ? 'conflictSelectedLocal' : 'conflictSelectedKept'),
				attr: { role: 'status' },
			});
			const textarea = card.createEl('textarea', {
				cls: 'gitweave-conflict-editor',
				attr: { rows: '10', 'aria-label': item.path },
			});
			textarea.value = keptText ?? item.localText;
			interactiveEditors.push(textarea);

			const localBtn = controls.createEl('button', { text: translate(locale, 'conflictUseLocal') });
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
				// Text that matches a version again is that version, not an edit worth keeping.
				if (textarea.value === item.localText) {
					this.resolutions.set(item.path, bindChoiceVersions(item, { kind: 'use-local' }));
					showSelection(localBtn, 'conflictSelectedLocal');
				} else if (textarea.value === item.remoteText) {
					this.resolutions.set(item.path, bindChoiceVersions(item, { kind: 'use-remote' }));
					showSelection(remoteBtn, 'conflictSelectedRemote');
				} else {
					this.resolutions.set(item.path, bindChoiceVersions(item, { kind: 'custom-text', text: textarea.value }));
					showSelection(null, 'conflictSelectedEdited');
				}
			});
			const showSelection = (selected: HTMLButtonElement | null, status: TranslationKey): void => {
				markSelected([localBtn, remoteBtn, bothBtn], selected);
				const text = translate(locale, status);
				// Screen readers announce every change here, so do not repeat it for each typed letter.
				if (statusEl.textContent !== text) {
					statusEl.setText(text);
				}
			};
			interactiveButtons.push(localBtn, remoteBtn, bothBtn);
			markSelected([localBtn, remoteBtn, bothBtn], keptText === null ? localBtn : null);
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
				btn.disabled = busy || this.isSettled;
			}
			for (const editor of interactiveEditors) {
				editor.disabled = busy;
			}
			refocusIfFree(busy, this.isSettled ? cancelBtn : applyBtn);
		};
		this.showSettledNotice = (paths) => {
			contentEl.prepend(
				contentEl.createDiv({
					cls: 'gitweave-alert is-warning',
					text: translate(locale, 'conflictSettled', { paths: paths.join(', ') }),
					attr: { role: 'alert' },
				}),
			);
			for (const editor of interactiveEditors) {
				editor.readOnly = true;
			}
			setBusy(this.resolving);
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
		this.showSettledNotice = null;
		this.contentEl.empty();
		this.opts.onModalClose?.();
	}
}
