import { Modal, type App } from 'obsidian';

export interface ConfirmModalOptions {
	app: App;
	title: string;
	message: string;
	confirmText: string;
	cancelText: string;
	onConfirm: () => void;
}

/** Asks before something is removed that cannot be brought back. */
export class ConfirmModal extends Modal {
	private readonly opts: ConfirmModalOptions;

	constructor(opts: ConfirmModalOptions) {
		super(opts.app);
		this.opts = opts;
	}

	onOpen(): void {
		const { contentEl } = this;
		const { title, message, confirmText, cancelText, onConfirm } = this.opts;
		contentEl.empty();
		contentEl.addClass('gitweave-modal');
		contentEl.createEl('h2', { cls: 'gitweave-modal-title', text: title });
		contentEl.createDiv({ text: message });
		const footer = contentEl.createDiv({ cls: 'gitweave-modal-footer' });
		const cancelBtn = footer.createEl('button', { text: cancelText });
		cancelBtn.addEventListener('click', () => this.close());
		const confirmBtn = footer.createEl('button', { cls: 'mod-warning', text: confirmText });
		confirmBtn.addEventListener('click', () => {
			this.close();
			onConfirm();
		});
		// Enter must not delete anything by accident.
		cancelBtn.focus();
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
