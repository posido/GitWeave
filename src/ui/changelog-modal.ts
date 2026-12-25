import { Modal, Notice, Setting, type App } from 'obsidian';
import type { FolderMapping, LocalePreference } from '../types';
import { translate } from '../i18n';
import { readFocusKey, rerenderAfterSubmit, restoreFocus } from './focus';

export interface ChangelogModalOptions {
	app: App;
	locale: LocalePreference;
	mappings: FolderMapping[];
	onGenerate: (mappingId: string, targetId: string, windowDays: number) => Promise<{ filePath: string; commitCount: number }>;
}

export class ChangelogModal extends Modal {
	private readonly opts: ChangelogModalOptions;
	private mappingId: string;
	private targetId: string;
	private windowDays = 7;
	private busy = false;
	private isClosed = false;

	constructor(opts: ChangelogModalOptions) {
		super(opts.app);
		this.opts = opts;
		const first = opts.mappings[0];
		this.mappingId = first?.id ?? '';
		this.targetId = first?.targets[0]?.id ?? '';
	}

	onOpen(): void {
		this.isClosed = false;
		const { contentEl } = this;
		const { locale, mappings } = this.opts;
		const focusKey = readFocusKey(contentEl);
		contentEl.empty();
		contentEl.addClass('gitweave-modal');

		contentEl.createEl('h2', {
			cls: 'gitweave-modal-title',
			text: translate(locale, 'changelogTitle'),
		});

		const selectedMapping = mappings.find((m) => m.id === this.mappingId) ?? mappings[0];
		if (!selectedMapping) {
			contentEl.createDiv({ cls: 'gitweave-muted', text: translate(locale, 'scNoMappingsTitle') });
			return;
		}
		this.mappingId = selectedMapping.id;
		const selectedTarget =
			selectedMapping.targets.find((t) => t.id === this.targetId) ?? selectedMapping.targets[0];
		this.targetId = selectedTarget?.id ?? '';

		new Setting(contentEl).setName(translate(locale, 'scMappingLabel')).addDropdown((dd) => {
			dd.selectEl.setAttribute('data-focus-key', 'mapping');
			for (const mapping of mappings) {
				dd.addOption(mapping.id, mapping.label);
			}
			dd.setDisabled(this.busy);
			dd.setValue(this.mappingId).onChange((val) => {
				this.mappingId = val;
				const next = mappings.find((m) => m.id === val);
				this.targetId = next?.targets[0]?.id ?? '';
				this.onOpen();
			});
		});

		if (selectedMapping.targets.length > 1) {
			new Setting(contentEl).setName(translate(locale, 'scTargetLabel')).addDropdown((dd) => {
				for (const target of selectedMapping.targets) {
					dd.addOption(target.id, `${target.owner}/${target.repo}@${target.branch}`);
				}
				dd.setDisabled(this.busy);
				dd.setValue(this.targetId).onChange((val) => {
					this.targetId = val;
				});
			});
		}

		new Setting(contentEl).setName(translate(locale, 'changelogWindow')).addDropdown((dd) => {
			dd.addOption('7', translate(locale, 'changelogDays7'));
			dd.addOption('30', translate(locale, 'changelogDays30'));
			dd.addOption('90', translate(locale, 'changelogDays90'));
			dd.setDisabled(this.busy);
			dd.setValue(String(this.windowDays)).onChange((val) => {
				const parsed = Number.parseInt(val, 10);
				if (Number.isFinite(parsed) && parsed > 0) {
					this.windowDays = parsed;
				}
			});
		});

		const footer = contentEl.createDiv({ cls: 'gitweave-modal-footer' });
		const cancelBtn = footer.createEl('button', { text: translate(locale, 'dryRunCancel') });
		cancelBtn.addEventListener('click', () => this.close());

		const runBtn = footer.createEl('button', {
			cls: 'mod-cta',
			text: translate(locale, 'changelogGenerate'),
			attr: { 'data-focus-key': 'submit' },
		});
		runBtn.disabled = this.busy || !this.targetId;
		runBtn.addEventListener('click', () => {
			if (this.busy || !this.targetId) {
				return;
			}
			this.busy = true;
			this.onOpen();
			void this.opts
				.onGenerate(this.mappingId, this.targetId, this.windowDays)
				.then((res) => {
					this.busy = false;
					new Notice(
						translate(locale, 'changelogDone', {
							count: res.commitCount,
							path: res.filePath,
						}),
					);
					if (!this.isClosed) {
						this.close();
					}
				})
				.catch((error: unknown) => {
					this.busy = false;
					new Notice(error instanceof Error ? error.message : String(error));
					if (!this.isClosed) {
						rerenderAfterSubmit(this.contentEl, () => this.onOpen());
					}
				});
		});
		restoreFocus(contentEl, focusKey);
	}

	onClose(): void {
		this.isClosed = true;
		this.contentEl.empty();
	}
}
