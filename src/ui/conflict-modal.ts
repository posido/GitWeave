import { Modal, Notice, type App } from 'obsidian';
import type { LocalePreference } from '../types';
import { translate, type TranslationKey } from '../i18n';
import type { ConflictResolutionChoice, ConflictResolutionItem } from '../sync/engine';
import { refocusIfFree } from './focus';

export interface ConflictModalOptions {
	app: App;
	locale: LocalePreference;
	conflicts: ConflictResolutionItem[];
	/** Answers to an earlier dialog. They are offered again, and text for other files stays visible. */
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

function isEditable(item: ConflictResolutionItem): boolean {
	return !item.isBinary && item.localExists && item.remoteExists;
}

/** Whether a choice holds text that the user typed, unlike text that GitWeave put together from both versions. */
export function isEnteredText(
	choice: ConflictResolutionChoice | undefined,
): choice is Extract<ConflictResolutionChoice, { kind: 'custom-text' }> {
	return choice?.kind === 'custom-text' && !choice.fromBoth;
}

function bothVersions(item: ConflictResolutionItem): Extract<ConflictResolutionChoice, { kind: 'custom-text' }> {
	return { kind: 'custom-text', text: `${item.localText}\n\n${item.remoteText}`, fromBoth: true };
}

/** Takes over the answer from an earlier dialog, adjusted to the versions that are in conflict now. */
function initialChoice(
	item: ConflictResolutionItem,
	earlier: ConflictResolutionChoice | undefined,
): ConflictResolutionChoice {
	if (earlier?.kind === 'custom-text' && !earlier.fromBoth) {
		return { kind: 'custom-text', text: earlier.text };
	}
	if (!earlier || !isEditable(item)) {
		// Taking the remote side can mean deleting the file by now, so nobody gets that without choosing it.
		return { kind: 'use-local' };
	}
	return earlier.kind === 'custom-text' ? bothVersions(item) : { kind: earlier.kind };
}

/** A text field returns every line break as LF. */
function asFieldValue(text: string): string {
	return text.replace(/\r\n?/g, '\n');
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
			this.resolutions.set(
				item.path,
				bindChoiceVersions(item, initialChoice(item, opts.earlierChoices?.[item.path])),
			);
		}
	}

	/** Text the user entered here or in an earlier dialog. It exists nowhere else. */
	get enteredTexts(): Record<string, ConflictResolutionChoice> {
		const all = { ...this.opts.earlierChoices, ...Object.fromEntries(this.resolutions) };
		return Object.fromEntries(Object.entries(all).filter(([, choice]) => isEnteredText(choice)));
	}

	/** The entered text was not used, and nothing can be applied any more. It stays there to be copied. */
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
			const canEdit = isEditable(item);
			const initial = this.resolutions.get(item.path);
			const keptText = isEnteredText(initial) ? initial.text : null;

			if (!canEdit) {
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
			}
			const statusEl = card.createDiv({ cls: 'gitweave-op-reason', attr: { role: 'status' } });
			// A binary file has nothing to show, except text that was entered before the file became binary.
			const editor =
				item.isBinary && keptText === null
					? null
					: card.createEl('textarea', {
							cls: 'gitweave-conflict-editor',
							attr: { rows: canEdit ? '10' : '6', 'aria-label': item.path, ...(canEdit ? {} : { readonly: 'true' }) },
						});

			const options: { text: string; select: () => void }[] = [];
			const buttons: HTMLButtonElement[] = [];
			const showSelection = (selected: HTMLButtonElement | null, status: TranslationKey): void => {
				for (const button of buttons) {
					button.toggleClass('is-selected', button === selected);
					button.setAttribute('aria-pressed', String(button === selected));
				}
				const text = translate(locale, status);
				// Screen readers announce every change here, so do not repeat it for each typed letter.
				if (statusEl.textContent !== text) {
					statusEl.setText(text);
				}
			};
			const addOption = (
				label: TranslationKey,
				status: TranslationKey,
				choice: ConflictResolutionChoice,
				text: string,
			): (() => void) => {
				const button = controls.createEl('button', { text: translate(locale, label) });
				const select = (): void => {
					this.resolutions.set(item.path, bindChoiceVersions(item, choice));
					if (editor) {
						editor.value = text;
					}
					showSelection(button, status);
				};
				button.addEventListener('click', select);
				buttons.push(button);
				options.push({ text: asFieldValue(text), select });
				return select;
			};
			const localText = item.localExists ? item.localText : item.remoteText;
			const remoteText = item.remoteExists ? item.remoteText : item.localText;
			const selectLocal = addOption('conflictUseLocal', selectionStatusKey(item, 'local'), { kind: 'use-local' }, localText);
			const selectRemote = addOption('conflictUseRemote', selectionStatusKey(item, 'remote'), { kind: 'use-remote' }, remoteText);
			let selectInitial = initial?.kind === 'use-remote' ? selectRemote : selectLocal;
			if (canEdit) {
				const both = bothVersions(item);
				const selectBoth = addOption('conflictKeepBoth', 'conflictSelectedBoth', both, both.text);
				if (initial?.kind === 'custom-text') {
					selectInitial = selectBoth;
				}
			}
			if (keptText !== null) {
				const choice: ConflictResolutionChoice = { kind: 'custom-text', text: keptText };
				selectInitial = addOption('conflictUseEntered', 'conflictSelectedKept', choice, keptText);
			}
			selectInitial();
			interactiveButtons.push(...buttons);
			if (editor && canEdit) {
				interactiveEditors.push(editor);
				editor.addEventListener('input', () => {
					// Text that matches a version again is that version, not an edit worth keeping.
					const known = options.find((option) => option.text === editor.value);
					if (known) {
						known.select();
						return;
					}
					this.resolutions.set(item.path, bindChoiceVersions(item, { kind: 'custom-text', text: editor.value }));
					showSelection(null, 'conflictSelectedEdited');
				});
			}
		}

		// Files that an earlier round settled are not in conflict here, but their text is not applied yet either.
		for (const [path, choice] of Object.entries(this.enteredTexts)) {
			if (this.resolutions.has(path) || !isEnteredText(choice)) {
				continue;
			}
			const card = contentEl.createDiv({ cls: 'gitweave-conflict-card' });
			card.createSpan({ cls: 'gitweave-op-path', text: path });
			card.createDiv({ cls: 'gitweave-op-reason', text: translate(locale, 'conflictSelectedEarlier') });
			card.createEl('textarea', {
				cls: 'gitweave-conflict-editor',
				attr: { rows: '6', 'aria-label': path, readonly: 'true' },
			}).value = choice.text;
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
			const { activeElement } = contentEl.ownerDocument;
			const losesFocus = interactiveButtons.some((button) => button === activeElement);
			for (const editor of interactiveEditors) {
				editor.readOnly = true;
			}
			cancelBtn.setText(translate(locale, 'secretClose'));
			setBusy(this.resolving);
			// It stands next to the disabled button, and scrolls into view for someone typing further up.
			const notice = contentEl.createDiv({
				cls: 'gitweave-alert is-warning',
				text: translate(locale, 'conflictSettled', { paths: paths.join(', ') }),
				attr: { role: 'alert' },
			});
			contentEl.insertBefore(notice, footer);
			notice.scrollIntoView({ block: 'nearest' });
			if (losesFocus) {
				cancelBtn.focus({ preventScroll: true });
			}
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
					if (ok && !this.isSettled) {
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
