import { Modal, Notice, Setting, type App } from 'obsidian';
import type {
	BranchSyncMode,
	FolderMapping,
	LocalePreference,
	MappingTarget,
	ProviderAccount,
	SyncDirection,
	SyncSchedule,
	TransformProfile,
} from '../types';
import { generateSaltBase64 } from '../crypto/e2ee';
import { translate } from '../i18n';
import { createForgeProvider } from '../providers/factory';
import type { RemoteRepository } from '../providers/provider';
import { isSafeRelativePath, normalizePosixPath } from '../util/paths';
import { DEFAULT_ENCRYPTION, DEFAULT_PRIVACY_GATE } from '../util/settings-healer';

export interface MappingModalOptions {
	app: App;
	locale: LocalePreference;
	accounts: ProviderAccount[];
	existing?: FolderMapping;
	onSave: (mapping: FolderMapping, e2eePassphraseInput: string) => Promise<void>;
}

function validateOptionalRelativePath(raw: string): { ok: boolean; normalized: string } {
	const trimmed = raw.trim().replace(/\/+$/, '');
	if (trimmed.length === 0) {
		return { ok: true, normalized: '' };
	}
	if (!isSafeRelativePath(trimmed)) {
		return { ok: false, normalized: trimmed };
	}
	return { ok: true, normalized: normalizePosixPath(trimmed) };
}

export class MappingModal extends Modal {
	private readonly opts: MappingModalOptions;
	private draft: FolderMapping;
	private target: MappingTarget;
	private rawLocalFolder: string;
	private rawRemotePath: string;
	private e2eePassphrase = '';
	private loadedRepos: RemoteRepository[] = [];
	private loadedBranches: string[] = [];
	private discoveryStatus = '';

	constructor(opts: MappingModalOptions) {
		super(opts.app);
		this.opts = opts;
		const id = opts.existing?.id ?? `map-${Date.now().toString(36)}`;
		const firstAccountId = opts.accounts[0]?.id ?? '';
		const existingTarget = opts.existing?.targets[0];

		this.target = existingTarget
			? { ...existingTarget }
			: {
				id: `tgt-${Date.now().toString(36)}`,
				accountId: firstAccountId,
				owner: '',
				repo: '',
				branch: 'main',
				remotePath: '',
				branchMode: 'direct',
				draftBranchPrefix: 'gitweave/sync',
				prTitleTemplate: 'Vault sync: {{mapping}}',
			};

		this.draft = opts.existing
			? {
				...opts.existing,
				privacyGate: { ...opts.existing.privacyGate, allowedRuleIds: [...opts.existing.privacyGate.allowedRuleIds] },
				encryption: { ...opts.existing.encryption },
				targets: [this.target, ...opts.existing.targets.slice(1)],
			}
			: {
				id,
				label: 'Vault notes',
				enabled: true,
				localFolder: '',
				targets: [this.target],
				direction: 'bidirectional',
				schedule: 'manual',
				intervalMinutes: 15,
				transformProfile: 'none',
				assetRemoteDir: 'assets',
				privacyGate: { ...DEFAULT_PRIVACY_GATE, allowedRuleIds: [] },
				encryption: {
					...DEFAULT_ENCRYPTION,
					secretKeyId: `gitweave-e2ee-${id.toLowerCase().replace(/[^a-z0-9-]/g, '-')}`,
				},
			};

		this.rawLocalFolder = this.draft.localFolder;
		this.rawRemotePath = this.target.remotePath;
	}

	private createSelectedProvider(): ReturnType<typeof createForgeProvider> {
		const account = this.opts.accounts.find((a) => a.id === this.target.accountId);
		if (!account) {
			throw new Error(translate(this.opts.locale, 'noticeAccountMissing', { id: this.target.accountId }));
		}
		const token = this.app.secretStorage.getSecret(account.secretKeyId);
		if (!token) {
			throw new Error(translate(this.opts.locale, 'noticeTokenMissing', { label: account.label }));
		}
		return createForgeProvider(account, token);
	}

	onOpen(): void {
		const { contentEl } = this;
		const { locale, accounts, existing } = this.opts;
		contentEl.empty();
		contentEl.addClass('gitweave-modal');

		contentEl.createEl('h2', {
			cls: 'gitweave-modal-title',
			text: translate(locale, existing ? 'mappingModalTitleEdit' : 'mappingModalTitleAdd'),
		});

		new Setting(contentEl).setName(translate(locale, 'mappingEnabled')).addToggle((toggle) => {
			toggle.setValue(this.draft.enabled).onChange((val) => {
				this.draft.enabled = val;
			});
		});

		new Setting(contentEl).setName(translate(locale, 'mappingLabel')).addText((text) => {
			text.setValue(this.draft.label).onChange((val) => {
				this.draft.label = val.trim();
			});
		});

		new Setting(contentEl)
			.setName(translate(locale, 'mappingLocalFolder'))
			.setDesc(translate(locale, 'mappingLocalFolderDesc'))
			.addText((text) => {
				text.setPlaceholder('Notes/blog').setValue(this.rawLocalFolder).onChange((val) => {
					this.rawLocalFolder = val;
				});
			});

		new Setting(contentEl)
			.setName(translate(locale, 'mappingAccount'))
			.addDropdown((dd) => {
				for (const acct of accounts) {
					dd.addOption(acct.id, `${acct.label} (${acct.kind})`);
				}
				dd.setValue(this.target.accountId).onChange((val) => {
					this.target.accountId = val;
					this.loadedRepos = [];
					this.loadedBranches = [];
				});
			})
			.addButton((btn) => {
				btn.setButtonText(translate(locale, 'mappingLoadRepos')).onClick(() => {
					this.discoveryStatus = translate(locale, 'mappingLoadingRepos');
					this.onOpen();
					try {
						const provider = this.createSelectedProvider();
						void provider
							.listRepositories()
							.then((repos) => {
								this.loadedRepos = repos;
								this.discoveryStatus = translate(locale, 'mappingReposLoaded', { count: repos.length });
								this.onOpen();
							})
							.catch((error: unknown) => {
								this.discoveryStatus = error instanceof Error ? error.message : String(error);
								this.onOpen();
							});
					} catch (error: unknown) {
						this.discoveryStatus = error instanceof Error ? error.message : String(error);
						this.onOpen();
					}
				});
			});

		if (this.loadedRepos.length > 0) {
			new Setting(contentEl).setName(translate(locale, 'mappingSelectRepo')).addDropdown((dd) => {
				dd.addOption('', translate(locale, 'mappingSelectRepo'));
				for (const repo of this.loadedRepos) {
					dd.addOption(repo.fullName, repo.fullName);
				}
				const currentFull = this.target.owner && this.target.repo ? `${this.target.owner}/${this.target.repo}` : '';
				dd.setValue(currentFull).onChange((val) => {
					const found = this.loadedRepos.find((r) => r.fullName === val);
					if (found) {
						this.target.owner = found.owner;
						this.target.repo = found.name;
						this.target.branch = found.defaultBranch || this.target.branch;
						this.loadedBranches = [];
						this.onOpen();
					}
				});
			});
		}

		new Setting(contentEl).setName(translate(locale, 'mappingOwner')).addText((text) => {
			text.setPlaceholder('posido').setValue(this.target.owner).onChange((val) => {
				this.target.owner = val.trim();
			});
		});

		new Setting(contentEl).setName(translate(locale, 'mappingRepo')).addText((text) => {
			text.setPlaceholder('my-vault').setValue(this.target.repo).onChange((val) => {
				this.target.repo = val.trim();
			});
		});

		new Setting(contentEl)
			.setName(translate(locale, 'mappingBranch'))
			.addText((text) => {
				text.setValue(this.target.branch).onChange((val) => {
					this.target.branch = val.trim() || 'main';
				});
			})
			.addButton((btn) => {
				btn.setButtonText(translate(locale, 'mappingLoadBranches')).onClick(() => {
					if (!this.target.owner || !this.target.repo) {
						new Notice(translate(locale, 'mappingValidationAccountRepo'));
						return;
					}
					this.discoveryStatus = translate(locale, 'mappingLoadingBranches');
					this.onOpen();
					try {
						const provider = this.createSelectedProvider();
						void provider
							.listBranches(this.target.owner, this.target.repo)
							.then((branches) => {
								this.loadedBranches = branches;
								this.discoveryStatus = translate(locale, 'mappingBranchesLoaded', { count: branches.length });
								this.onOpen();
							})
							.catch((error: unknown) => {
								this.discoveryStatus = error instanceof Error ? error.message : String(error);
								this.onOpen();
							});
					} catch (error: unknown) {
						this.discoveryStatus = error instanceof Error ? error.message : String(error);
						this.onOpen();
					}
				});
			});

		if (this.loadedBranches.length > 0) {
			new Setting(contentEl).setName(translate(locale, 'mappingSelectBranch')).addDropdown((dd) => {
				for (const branch of this.loadedBranches) {
					dd.addOption(branch, branch);
				}
				dd.setValue(this.target.branch).onChange((val) => {
					this.target.branch = val;
					this.onOpen();
				});
			});
		}

		if (this.discoveryStatus) {
			contentEl.createDiv({ cls: 'gitweave-muted', text: this.discoveryStatus });
		}

		new Setting(contentEl).setName(translate(locale, 'mappingRemotePath')).addText((text) => {
			text.setPlaceholder('docs/notes').setValue(this.rawRemotePath).onChange((val) => {
				this.rawRemotePath = val;
			});
		});

		new Setting(contentEl).setName(translate(locale, 'mappingDirection')).addDropdown((dd) => {
			dd.addOption('bidirectional', translate(locale, 'dirBidirectional'));
			dd.addOption('push-only', translate(locale, 'dirPushOnly'));
			dd.addOption('pull-only', translate(locale, 'dirPullOnly'));
			dd.setValue(this.draft.direction).onChange((val) => {
				this.draft.direction = val as SyncDirection;
			});
		});

		new Setting(contentEl).setName(translate(locale, 'mappingSchedule')).addDropdown((dd) => {
			dd.addOption('manual', translate(locale, 'schedManual'));
			dd.addOption('interval', translate(locale, 'schedInterval'));
			dd.addOption('on-save', translate(locale, 'schedOnSave'));
			dd.addOption('on-startup', translate(locale, 'schedOnStartup'));
			dd.setValue(this.draft.schedule).onChange((val) => {
				this.draft.schedule = val as SyncSchedule;
			});
		});

		new Setting(contentEl).setName(translate(locale, 'mappingInterval')).addText((text) => {
			text.inputEl.type = 'number';
			text.setValue(String(this.draft.intervalMinutes)).onChange((val) => {
				const parsed = Number.parseInt(val, 10);
				if (Number.isFinite(parsed) && parsed >= 1) {
					this.draft.intervalMinutes = Math.min(1440, parsed);
				}
			});
		});

		new Setting(contentEl).setName(translate(locale, 'mappingBranchMode')).addDropdown((dd) => {
			dd.addOption('direct', translate(locale, 'branchDirect'));
			dd.addOption('pull-request', translate(locale, 'branchPullRequest'));
			dd.setValue(this.target.branchMode).onChange((val) => {
				this.target.branchMode = val as BranchSyncMode;
			});
		});

		new Setting(contentEl).setName(translate(locale, 'mappingDraftPrefix')).addText((text) => {
			text.setPlaceholder('gitweave/sync').setValue(this.target.draftBranchPrefix).onChange((val) => {
				this.target.draftBranchPrefix = val.trim() || 'gitweave/sync';
			});
		});

		new Setting(contentEl).setName(translate(locale, 'mappingTransform')).addDropdown((dd) => {
			dd.addOption('none', translate(locale, 'transformNone'));
			dd.addOption('github-commonmark', translate(locale, 'transformGithub'));
			dd.addOption('quartz-astro', translate(locale, 'transformQuartz'));
			dd.setValue(this.draft.transformProfile).onChange((val) => {
				this.draft.transformProfile = val as TransformProfile;
			});
		});

		new Setting(contentEl).setName(translate(locale, 'mappingAssetDir')).addText((text) => {
			text.setValue(this.draft.assetRemoteDir).onChange((val) => {
				this.draft.assetRemoteDir = normalizePosixPath(val) || 'assets';
			});
		});

		new Setting(contentEl).setName(translate(locale, 'mappingPrivacyEnabled')).addToggle((t) => {
			t.setValue(this.draft.privacyGate.enabled).onChange((val) => {
				this.draft.privacyGate.enabled = val;
			});
		});

		new Setting(contentEl).setName(translate(locale, 'mappingSecretScan')).addToggle((t) => {
			t.setValue(this.draft.privacyGate.secretScanEnabled).onChange((val) => {
				this.draft.privacyGate.secretScanEnabled = val;
			});
		});

		new Setting(contentEl).setName(translate(locale, 'mappingRequirePublish')).addToggle((t) => {
			t.setValue(this.draft.privacyGate.requirePublishFrontmatter).onChange((val) => {
				this.draft.privacyGate.requirePublishFrontmatter = val;
			});
		});

		new Setting(contentEl).setName(translate(locale, 'mappingExcludeKey')).addText((text) => {
			text.setPlaceholder('sync').setValue(this.draft.privacyGate.excludeFrontmatterKey).onChange((val) => {
				this.draft.privacyGate.excludeFrontmatterKey = val.trim() || 'sync';
			});
		});

		new Setting(contentEl).setName(translate(locale, 'mappingStripPrivate')).addToggle((t) => {
			t.setValue(this.draft.privacyGate.stripPrivateBlocks).onChange((val) => {
				this.draft.privacyGate.stripPrivateBlocks = val;
			});
		});

		new Setting(contentEl).setName(translate(locale, 'mappingE2eeEnabled')).addToggle((t) => {
			t.setValue(this.draft.encryption.enabled).onChange((val) => {
				this.draft.encryption.enabled = val;
				if (val && !this.draft.encryption.saltBase64) {
					this.draft.encryption.saltBase64 = generateSaltBase64();
				}
			});
		});

		const hasStoredPassphrase = Boolean(this.app.secretStorage.getSecret(this.draft.encryption.secretKeyId));
		new Setting(contentEl)
			.setName(translate(locale, 'mappingE2eePassphrase'))
			.setDesc(translate(locale, 'mappingE2eePassphraseDesc'))
			.addText((text) => {
				text.inputEl.type = 'password';
				text.setPlaceholder(
					translate(locale, hasStoredPassphrase ? 'mappingE2eePlaceholderKeep' : 'mappingE2eePlaceholder'),
				);
				text.setValue(this.e2eePassphrase).onChange((val) => {
					this.e2eePassphrase = val;
				});
			});

		const footer = contentEl.createDiv({ cls: 'gitweave-modal-footer' });
		const saveBtn = footer.createEl('button', {
			cls: 'mod-cta',
			text: translate(locale, 'mappingSave'),
		});
		saveBtn.addEventListener('click', () => {
			if (!this.target.accountId || !this.target.owner || !this.target.repo) {
				new Notice(translate(locale, 'mappingValidationAccountRepo'));
				return;
			}
			const localCheck = validateOptionalRelativePath(this.rawLocalFolder);
			const remoteCheck = validateOptionalRelativePath(this.rawRemotePath);
			if (!localCheck.ok || !remoteCheck.ok) {
				new Notice(translate(locale, 'mappingValidationInvalidPath'));
				return;
			}
			if (this.draft.encryption.enabled) {
				const existingPass = this.app.secretStorage.getSecret(this.draft.encryption.secretKeyId);
				if (!this.e2eePassphrase && !existingPass) {
					new Notice(translate(locale, 'mappingValidationE2eePassphrase'));
					return;
				}
			}

			const updatedTarget: MappingTarget = {
				...this.target,
				remotePath: remoteCheck.normalized,
			};
			const updated: FolderMapping = {
				...this.draft,
				localFolder: localCheck.normalized,
				targets: [updatedTarget, ...this.draft.targets.slice(1)],
			};
			void this.opts
				.onSave(updated, this.e2eePassphrase)
				.then(() => this.close())
				.catch((error: unknown) => {
					new Notice(error instanceof Error ? error.message : String(error));
				});
		});
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
