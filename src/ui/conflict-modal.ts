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
	/** Text the user entered in an earlier dialog, also where another answer is selected by now. */
	earlierTexts?: Record<string, string>;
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
	/** Files whose text was not used, once nothing can be applied any more. */
	private settledPaths: string[] | null = null;
	/** The last text the user typed for each file in conflict. It is kept while they look at another version. */
	private readonly typedTexts = new Map<string, string>();
	private showSettledNotice: ((paths: string[]) => void) | null = null;

	constructor(opts: ConflictModalOptions) {
		super(opts.app);
		this.opts = opts;
		for (const item of opts.conflicts) {
			const choice = initialChoice(item, opts.earlierChoices?.[item.path]);
			this.resolutions.set(item.path, bindChoiceVersions(item, choice));
			const typed = isEnteredText(choice) ? choice.text : opts.earlierTexts?.[item.path];
			if (typed !== undefined) {
				this.typedTexts.set(item.path, typed);
			}
		}
	}

	/** Not called `isOpen`, because Obsidian's dialogs have a field of that name. */
	get isStillShown(): boolean {
		return !this.isClosed;
	}

	/** Answers with entered text that are selected here, or that an earlier dialog left for other files. */
	get enteredChoices(): Record<string, ConflictResolutionChoice> {
		const all = { ...this.opts.earlierChoices, ...Object.fromEntries(this.resolutions) };
		return Object.fromEntries(Object.entries(all).filter(([, choice]) => isEnteredText(choice)));
	}

	/** All text the user entered. It exists nowhere else, so the dialog must not close on its own. */
	get enteredTexts(): Record<string, string> {
		const chosen = Object.entries(this.enteredChoices).flatMap(([path, choice]) =>
			isEnteredText(choice) ? [[path, choice.text] as const] : [],
		);
		return Object.fromEntries([...chosen, ...this.typedTexts]);
	}

	/** The entered text was not used, and nothing can be applied any more. It stays there to be copied. */
	showSettled(paths: string[]): void {
		if (!this.settledPaths && !this.isClosed) {
			this.settledPaths = paths;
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

		const buttonGroups: HTMLButtonElement[][] = [];
		const interactiveEditors: HTMLTextAreaElement[] = [];
		const showTypedTexts = new Map<string, () => void>();

		for (const item of conflicts) {
			const card = contentEl.createDiv({ cls: 'gitweave-conflict-card' });
			const header = card.createDiv({ cls: 'gitweave-conflict-header' });
			header.createSpan({ cls: 'gitweave-op-path', text: item.path });

			const controls = header.createDiv({ cls: 'gitweave-conflict-actions' });
			const canEdit = isEditable(item);
			const initial = this.resolutions.get(item.path);
			const hasTypedText = this.typedTexts.has(item.path);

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
				item.isBinary && !hasTypedText
					? null
					: card.createEl('textarea', {
							cls: 'gitweave-conflict-editor',
							attr: { rows: canEdit ? '10' : '6', 'aria-label': item.path, ...(canEdit ? {} : { readonly: 'true' }) },
						});

			const buttons: HTMLButtonElement[] = [];
			buttonGroups.push(buttons);
			const versions: { text: string; select: () => void }[] = [];
			const showSelection = (selected: HTMLButtonElement, status: TranslationKey): void => {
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
			const addButton = (label: TranslationKey, onClick: () => void): HTMLButtonElement => {
				const button = controls.createEl('button', { text: translate(locale, label) });
				button.addEventListener('click', onClick);
				buttons.push(button);
				return button;
			};
			const addVersion = (
				label: TranslationKey,
				status: TranslationKey,
				choice: ConflictResolutionChoice,
				text: string,
			): (() => void) => {
				const select = (): void => {
					this.resolutions.set(item.path, bindChoiceVersions(item, choice));
					if (editor) {
						editor.value = text;
					}
					showSelection(button, status);
				};
				const button = addButton(label, select);
				versions.push({ text: asFieldValue(text), select });
				return select;
			};
			let typedButton: HTMLButtonElement | null = null;
			const selectTyped = (status: TranslationKey): void => {
				const text = this.typedTexts.get(item.path) ?? '';
				this.resolutions.set(item.path, bindChoiceVersions(item, { kind: 'custom-text', text }));
				if (editor && editor.value !== asFieldValue(text)) {
					editor.value = text;
				}
				typedButton ??= addButton('conflictUseEntered', () => selectTyped('conflictSelectedEdited'));
				showSelection(typedButton, status);
			};

			const localText = item.localExists ? item.localText : item.remoteText;
			const remoteText = item.remoteExists ? item.remoteText : item.localText;
			const selectLocal = addVersion('conflictUseLocal', selectionStatusKey(item, 'local'), { kind: 'use-local' }, localText);
			const selectRemote = addVersion('conflictUseRemote', selectionStatusKey(item, 'remote'), { kind: 'use-remote' }, remoteText);
			let selectInitial = initial?.kind === 'use-remote' ? selectRemote : selectLocal;
			if (canEdit) {
				const both = bothVersions(item);
				const selectBoth = addVersion('conflictKeepBoth', 'conflictSelectedBoth', both, both.text);
				if (initial?.kind === 'custom-text') {
					selectInitial = selectBoth;
				}
			}
			if (hasTypedText) {
				selectTyped('conflictSelectedKept');
			}
			if (!isEnteredText(initial)) {
				selectInitial();
			}
			showTypedTexts.set(item.path, () => {
				if (this.typedTexts.has(item.path)) {
					selectTyped('conflictSelectedEdited');
				}
			});
			if (editor && canEdit) {
				interactiveEditors.push(editor);
				editor.addEventListener('input', () => {
					// Text that matches a version again is that version, not an edit worth keeping.
					const version = versions.find(({ text }) => text === editor.value);
					if (version) {
						this.typedTexts.delete(item.path);
						if (typedButton) {
							buttons.splice(buttons.indexOf(typedButton), 1);
							typedButton.remove();
							typedButton = null;
						}
						version.select();
						return;
					}
					this.typedTexts.set(item.path, editor.value);
					selectTyped('conflictSelectedEdited');
				});
			}
		}

		// Files that an earlier round settled are not in conflict here, but their text is not applied yet either.
		for (const [path, choice] of Object.entries(this.enteredChoices)) {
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
		buttonGroups.push([applyBtn]);
		const setBusy = (busy: boolean): void => {
			this.resolving = busy;
			for (const btn of buttonGroups.flat()) {
				btn.disabled = busy || this.settledPaths !== null;
			}
			for (const editor of interactiveEditors) {
				editor.disabled = busy;
			}
			refocusIfFree(busy, this.settledPaths ? cancelBtn : applyBtn);
		};
		this.showSettledNotice = (paths) => {
			const { activeElement } = contentEl.ownerDocument;
			const losesFocus = buttonGroups.flat().some((button) => button === activeElement);
			// The user is asked to copy their text, so show it even if they were looking at another version.
			paths.forEach((path) => showTypedTexts.get(path)?.());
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
		if (this.settledPaths) {
			this.showSettledNotice(this.settledPaths);
		}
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
					if (ok && !this.settledPaths) {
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
