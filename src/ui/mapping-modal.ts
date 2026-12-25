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
import { generateSaltBase64, isValidSaltBase64 } from '../crypto/e2ee';
import { translate } from '../i18n';
import { createForgeProvider } from '../providers/factory';
import type { RemoteRepository } from '../providers/provider';
import { isSafeRelativePath, normalizePosixPath } from '../util/paths';
import { clearApprovedSecrets, readApprovedSecrets } from '../privacy/secret-approvals';
import { DEFAULT_ENCRYPTION, DEFAULT_PRIVACY_GATE } from '../util/settings-healer';
import { CreateRepoModal } from './create-repo-modal';
import { rerenderAfterSubmit } from './focus';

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

function createEmptyTarget(accountId: string, suffix: number): MappingTarget {
	return {
		id: `tgt-${Date.now().toString(36)}-${suffix}`,
		accountId,
		owner: '',
		repo: '',
		branch: 'main',
		remotePath: '',
		branchMode: 'direct',
		draftBranchPrefix: 'gitweave/sync',
		prTitleTemplate: 'Vault sync: {{mapping}}',
	};
}

export class MappingModal extends Modal {
	private readonly opts: MappingModalOptions;
	private draft: FolderMapping;
	private targets: MappingTarget[];
	private activeTargetIndex = 0;
	private rawLocalFolder: string;
	private rawAssetRemoteDir: string;
	private rawInterval: string;
	private rawRemotePaths: string[];
	private trustedAuthorsText: string;
	private e2eePassphrase = '';
	private loadedRepos: RemoteRepository[] = [];
	private loadedBranches: string[] = [];
	private discoveryStatus = '';
	private discoveryStatusEl: HTMLElement | null = null;
	private branchSelectSettingEl: HTMLElement | null = null;
	private nextTargetCounter = 1;
	private repoLoadSeq = 0;
	private branchLoadSeq = 0;
	private isClosed = false;
	private saving = false;
	private lastRenderedTargetId: string | null = null;
	private skipFocusedValueRestore = false;

	constructor(opts: MappingModalOptions) {
		super(opts.app);
		this.opts = opts;
		const id = opts.existing?.id ?? `map-${Date.now().toString(36)}`;
		const firstAccountId = opts.accounts[0]?.id ?? '';

		this.targets =
			opts.existing && opts.existing.targets.length > 0
				? opts.existing.targets.map((t) => ({ ...t }))
				: [createEmptyTarget(firstAccountId, 0)];

		this.draft = opts.existing
			? {
				...opts.existing,
				trustedCommitAuthors: [...opts.existing.trustedCommitAuthors],
				privacyGate: {
					...opts.existing.privacyGate,
					allowedRuleIds: [...opts.existing.privacyGate.allowedRuleIds],
				},
				encryption: { ...opts.existing.encryption },
				targets: this.targets,
			}
			: {
				id,
				label: translate(opts.locale, 'mappingDefaultLabel'),
				enabled: true,
				localFolder: '',
				targets: this.targets,
				direction: 'bidirectional',
				schedule: 'manual',
				intervalMinutes: 15,
				transformProfile: 'none',
				assetRemoteDir: 'assets',
				requirePrivateRepo: true,
				requireSignedCommits: false,
				trustedCommitAuthors: [],
				privacyGate: { ...DEFAULT_PRIVACY_GATE, allowedRuleIds: [] },
				encryption: {
					...DEFAULT_ENCRYPTION,
					secretKeyId: `gitweave-e2ee-${id.toLowerCase().replace(/[^a-z0-9-]/g, '-')}`,
				},
			};

		this.rawLocalFolder = this.draft.localFolder;
		this.rawAssetRemoteDir = this.draft.assetRemoteDir;
		this.rawInterval = String(this.draft.intervalMinutes);
		this.rawRemotePaths = this.targets.map((t) => t.remotePath);
		this.trustedAuthorsText = this.draft.trustedCommitAuthors.join(', ');
	}

	private activeTarget(): MappingTarget {
		const idx = Math.min(Math.max(0, this.activeTargetIndex), this.targets.length - 1);
		this.activeTargetIndex = idx;
		const target = this.targets[idx];
		if (!target) {
			const fallback = createEmptyTarget(this.opts.accounts[0]?.id ?? '', this.nextTargetCounter++);
			this.targets.push(fallback);
			this.rawRemotePaths.push('');
			this.activeTargetIndex = this.targets.length - 1;
			return fallback;
		}
		return target;
	}

	private createSelectedProvider(target: MappingTarget): ReturnType<typeof createForgeProvider> {
		const account = this.opts.accounts.find((a) => a.id === target.accountId);
		if (!account) {
			throw new Error(translate(this.opts.locale, 'noticeAccountMissing', { id: target.accountId }));
		}
		const token = this.app.secretStorage.getSecret(account.secretKeyId);
		if (!token) {
			throw new Error(translate(this.opts.locale, 'noticeTokenMissing', { label: account.label }));
		}
		return createForgeProvider(account, token);
	}

	private clearDiscoveryStatusInPlace(): void {
		this.discoveryStatus = '';
		if (this.discoveryStatusEl) {
			this.discoveryStatusEl.remove();
			this.discoveryStatusEl = null;
		}
	}

	private clearLoadedBranchesInPlace(): void {
		this.loadedBranches = [];
		if (this.branchSelectSettingEl) {
			this.branchSelectSettingEl.remove();
			this.branchSelectSettingEl = null;
		}
	}

	onOpen(): void {
		this.isClosed = false;
		const prevRenderedTargetId = this.lastRenderedTargetId;
		const skipValueRestore = this.skipFocusedValueRestore;
		this.skipFocusedValueRestore = false;
		this.discoveryStatusEl = null;
		this.branchSelectSettingEl = null;
		const { contentEl } = this;
		const activeEl = contentEl.ownerDocument.activeElement;
		const focusedControl =
			activeEl && ['INPUT', 'SELECT', 'BUTTON'].includes(activeEl.tagName) && contentEl.contains(activeEl)
				? activeEl
				: null;
		const focusedInput =
			focusedControl?.tagName === 'INPUT' ? (focusedControl as HTMLInputElement) : null;
		const focusedItem = focusedControl?.closest('.setting-item') ?? null;
		const focusedSettingName = focusedItem?.querySelector('.setting-item-name')?.textContent ?? null;
		// Buttons share a row with other controls, so remember which one of its kind had focus.
		const focusedControlIndex =
			focusedControl && focusedItem
				? Array.from(focusedItem.querySelectorAll(focusedControl.tagName)).indexOf(focusedControl)
				: -1;
		const focusedRawValue = focusedInput ? focusedInput.value : null;
		const focusedSelStart = focusedInput ? focusedInput.selectionStart : null;
		const focusedSelEnd = focusedInput ? focusedInput.selectionEnd : null;
		const { locale, accounts, existing } = this.opts;
		const target = this.activeTarget();
		this.lastRenderedTargetId = target.id;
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

		// Multi-forge target selector and add/remove controls (Feature 2).
		new Setting(contentEl).setName(translate(locale, 'mappingTargetSection')).setHeading();

		const targetSetting = new Setting(contentEl)
			.setName(translate(locale, 'mappingActiveTarget'))
			.addDropdown((dd) => {
				for (let i = 0; i < this.targets.length; i += 1) {
					const item = this.targets[i];
					if (!item) continue;
					const repoDisplay =
						item.owner && item.repo ? `${item.owner}/${item.repo}@${item.branch}` : `#${i + 1}`;
					dd.addOption(String(i), `#${i + 1}: ${repoDisplay}`);
				}
				dd.setValue(String(this.activeTargetIndex)).onChange((val) => {
					const parsed = Number.parseInt(val, 10);
					if (Number.isFinite(parsed) && parsed >= 0 && parsed < this.targets.length) {
						this.activeTargetIndex = parsed;
						this.repoLoadSeq += 1;
						this.branchLoadSeq += 1;
						this.loadedRepos = [];
						this.loadedBranches = [];
						this.discoveryStatus = '';
						this.onOpen();
					}
				});
			})
			.addButton((btn) => {
				btn.setButtonText(translate(locale, 'mappingAddTarget')).onClick(() => {
					const nextAccount = accounts[0]?.id ?? target.accountId;
					this.targets.push(createEmptyTarget(nextAccount, this.nextTargetCounter++));
					this.rawRemotePaths.push('');
					this.activeTargetIndex = this.targets.length - 1;
					this.repoLoadSeq += 1;
					this.branchLoadSeq += 1;
					this.loadedRepos = [];
					this.loadedBranches = [];
					this.discoveryStatus = '';
					this.onOpen();
				});
			});

		if (this.targets.length > 1) {
			targetSetting.addButton((btn) => {
				btn.setButtonText(translate(locale, 'mappingRemoveTarget')).onClick(() => {
					if (this.targets.length <= 1) {
						return;
					}
					this.targets.splice(this.activeTargetIndex, 1);
					this.rawRemotePaths.splice(this.activeTargetIndex, 1);
					this.activeTargetIndex = Math.max(0, this.activeTargetIndex - 1);
					this.repoLoadSeq += 1;
					this.branchLoadSeq += 1;
					this.loadedRepos = [];
					this.loadedBranches = [];
					this.discoveryStatus = '';
					this.onOpen();
				});
			});
		}

		new Setting(contentEl)
			.setName(translate(locale, 'mappingAccount'))
			.addDropdown((dd) => {
				for (const acct of accounts) {
					dd.addOption(acct.id, `${acct.label} (${acct.kind})`);
				}
				dd.setValue(target.accountId).onChange((val) => {
					target.accountId = val;
					this.repoLoadSeq += 1;
					this.branchLoadSeq += 1;
					this.loadedRepos = [];
					this.loadedBranches = [];
					this.discoveryStatus = '';
					this.onOpen();
				});
			})
			.addButton((btn) => {
				btn.setButtonText(translate(locale, 'mappingLoadRepos')).onClick(() => {
					const reqId = ++this.repoLoadSeq;
					this.discoveryStatus = translate(locale, 'mappingLoadingRepos');
					this.onOpen();
					try {
						const provider = this.createSelectedProvider(target);
						void provider
							.listRepositories()
							.then((repos) => {
								if (this.isClosed || reqId !== this.repoLoadSeq) {
									return;
								}
								this.loadedRepos = repos;
								this.discoveryStatus = translate(locale, 'mappingReposLoaded', { count: repos.length });
								this.onOpen();
							})
							.catch((error: unknown) => {
								if (this.isClosed || reqId !== this.repoLoadSeq) {
									return;
								}
								this.discoveryStatus = error instanceof Error ? error.message : String(error);
								this.onOpen();
							});
					} catch (error: unknown) {
						this.discoveryStatus = error instanceof Error ? error.message : String(error);
						this.onOpen();
					}
				});
			})
			.addButton((btn) => {
				btn.setButtonText(translate(locale, 'mappingCreateRepo')).onClick(() => {
					try {
						const provider = this.createSelectedProvider(target);
						const origTargetId = target.id;
						const origAccountId = target.accountId;
						const origOwner = target.owner;
						const origRepo = target.repo;
						const origBranch = target.branch;
						new CreateRepoModal({
							app: this.app,
							locale,
							defaultOwner: target.owner || undefined,
							onCreate: (params) => provider.createRepository(params),
							onCreated: (created) => {
								const currentTarget = this.activeTarget();
								if (
									this.isClosed ||
									currentTarget.id !== origTargetId ||
									currentTarget.accountId !== origAccountId ||
									currentTarget.owner !== origOwner ||
									currentTarget.repo !== origRepo ||
									currentTarget.branch !== origBranch
								) {
									return;
								}
								currentTarget.owner = created.owner;
								currentTarget.repo = created.name;
								currentTarget.branch = created.defaultBranch || 'main';
								if (!created.isPrivate && this.draft.requirePrivateRepo) {
									new Notice(translate(locale, 'mappingPublicLockStillOn'));
								}
								this.repoLoadSeq += 1;
								this.branchLoadSeq += 1;
								this.discoveryStatus = '';
								this.loadedRepos = [
									created,
									...this.loadedRepos.filter((r) => r.fullName !== created.fullName),
								];
								this.loadedBranches = [];
								this.skipFocusedValueRestore = true;
								this.onOpen();
							},
						}).open();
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
					const visBadge = translate(locale, repo.isPrivate ? 'badgePrivate' : 'badgePublic');
					dd.addOption(repo.fullName, `${repo.fullName} [${visBadge}]`);
				}
				const currentFull = target.owner && target.repo ? `${target.owner}/${target.repo}` : '';
				dd.setValue(currentFull).onChange((val) => {
					const found = this.loadedRepos.find((r) => r.fullName === val);
					if (found) {
						target.owner = found.owner;
						target.repo = found.name;
						target.branch = found.defaultBranch || target.branch;
						if (!found.isPrivate && this.draft.requirePrivateRepo) {
							new Notice(translate(locale, 'mappingPublicRepoSelected'));
						}
						this.branchLoadSeq += 1;
						this.loadedBranches = [];
						this.discoveryStatus = '';
						this.skipFocusedValueRestore = true;
						this.onOpen();
					}
				});
			});
		}

		new Setting(contentEl).setName(translate(locale, 'mappingOwner')).addText((text) => {
			text.setPlaceholder('your-username').setValue(target.owner).onChange((val) => {
				target.owner = val.trim();
				this.branchLoadSeq += 1;
				this.clearLoadedBranchesInPlace();
				this.clearDiscoveryStatusInPlace();
			});
		});

		new Setting(contentEl).setName(translate(locale, 'mappingRepo')).addText((text) => {
			text.setPlaceholder('my-vault').setValue(target.repo).onChange((val) => {
				target.repo = val.trim();
				this.branchLoadSeq += 1;
				this.clearLoadedBranchesInPlace();
				this.clearDiscoveryStatusInPlace();
			});
		});

		new Setting(contentEl)
			.setName(translate(locale, 'mappingBranch'))
			.setDesc(translate(locale, 'mappingBranchDesc'))
			.addText((text) => {
				text.setValue(target.branch).onChange((val) => {
					target.branch = val.trim() || 'main';
				});
			})
			.addButton((btn) => {
				btn.setButtonText(translate(locale, 'mappingLoadBranches')).onClick(() => {
					if (!target.owner || !target.repo) {
						new Notice(translate(locale, 'mappingValidationAccountRepo'));
						return;
					}
					const reqId = ++this.branchLoadSeq;
					this.discoveryStatus = translate(locale, 'mappingLoadingBranches');
					this.onOpen();
					try {
						const provider = this.createSelectedProvider(target);
						void provider
							.listBranches(target.owner, target.repo)
							.then((branches) => {
								if (this.isClosed || reqId !== this.branchLoadSeq) {
									return;
								}
								this.loadedBranches = branches;
								this.discoveryStatus = translate(locale, 'mappingBranchesLoaded', { count: branches.length });
								this.onOpen();
							})
							.catch((error: unknown) => {
								if (this.isClosed || reqId !== this.branchLoadSeq) {
									return;
								}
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
			const branchSelectSetting = new Setting(contentEl)
				.setName(translate(locale, 'mappingSelectBranch'))
				.addDropdown((dd) => {
					for (const branch of this.loadedBranches) {
						dd.addOption(branch, branch);
					}
					dd.setValue(target.branch).onChange((val) => {
						target.branch = val;
						this.skipFocusedValueRestore = true;
						this.onOpen();
					});
				});
			this.branchSelectSettingEl = branchSelectSetting.settingEl;
		}

		if (this.discoveryStatus) {
			this.discoveryStatusEl = contentEl.createDiv({
				cls: 'gitweave-muted',
				text: this.discoveryStatus,
				attr: { role: 'status' },
			});
		}

		new Setting(contentEl).setName(translate(locale, 'mappingRemotePath')).addText((text) => {
			const idx = this.activeTargetIndex;
			text.setPlaceholder('docs/notes').setValue(this.rawRemotePaths[idx] ?? '').onChange((val) => {
				this.rawRemotePaths[idx] = val;
			});
		});

		new Setting(contentEl).setName(translate(locale, 'mappingBranchMode')).addDropdown((dd) => {
			dd.addOption('direct', translate(locale, 'branchDirect'));
			dd.addOption('pull-request', translate(locale, 'branchPullRequest'));
			dd.setValue(target.branchMode).onChange((val) => {
				target.branchMode = val as BranchSyncMode;
			});
		});

		new Setting(contentEl).setName(translate(locale, 'mappingDraftPrefix')).addText((text) => {
			text.setPlaceholder('gitweave/sync').setValue(target.draftBranchPrefix).onChange((val) => {
				target.draftBranchPrefix = val.trim() || 'gitweave/sync';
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
			text.setValue(this.rawInterval).onChange((val) => {
				this.rawInterval = val.trim();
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

		new Setting(contentEl)
			.setName(translate(locale, 'mappingAssetDir'))
			.setDesc(translate(locale, 'mappingAssetDirDesc'))
			.addText((text) => {
				text.setValue(this.rawAssetRemoteDir).onChange((val) => {
					this.rawAssetRemoteDir = val;
				});
			});

		// Feature 1: Public-repository safety lock (default enabled).
		new Setting(contentEl)
			.setName(translate(locale, 'mappingRequirePrivate'))
			.setDesc(translate(locale, 'mappingRequirePrivateDesc'))
			.addToggle((t) => {
				t.setValue(this.draft.requirePrivateRepo).onChange((val) => {
					this.draft.requirePrivateRepo = val;
				});
			});

		// Feature 4: Commit signature verification and trusted author pull guards.
		new Setting(contentEl)
			.setName(translate(locale, 'mappingRequireSigned'))
			.setDesc(translate(locale, 'mappingRequireSignedDesc'))
			.addToggle((t) => {
				t.setValue(this.draft.requireSignedCommits).onChange((val) => {
					this.draft.requireSignedCommits = val;
				});
			});

		new Setting(contentEl)
			.setName(translate(locale, 'mappingTrustedAuthors'))
			.setDesc(translate(locale, 'mappingTrustedAuthorsDesc'))
			.addText((text) => {
				text.setPlaceholder('alice, bob').setValue(this.trustedAuthorsText).onChange((val) => {
					this.trustedAuthorsText = val;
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

		const savedTargets = this.opts.existing?.targets ?? [];
		const approvedCount = savedTargets.reduce((sum, { id }) => sum + readApprovedSecrets(this.app.secretStorage, id, true).size, 0);
		if (approvedCount > 0) {
			const approvals = new Setting(contentEl)
				.setName(translate(locale, 'mappingApprovedSecrets'))
				.setDesc(translate(locale, 'mappingApprovedSecretsDesc', { count: approvedCount }));
			approvals.addButton((btn) => {
				btn.setButtonText(translate(locale, 'mappingApprovedSecretsReset')).onClick(() => {
					savedTargets.forEach(({ id }) => clearApprovedSecrets(this.app.secretStorage, id));
					approvals.setDesc(translate(locale, 'mappingApprovedSecretsDesc', { count: 0 }));
					btn.setDisabled(true);
				});
			});
		}

		new Setting(contentEl)
			.setName(translate(locale, 'mappingRequirePublish'))
			.setDesc(translate(locale, 'mappingRequirePublishDesc'))
			.addToggle((t) => {
				t.setValue(this.draft.privacyGate.requirePublishFrontmatter).onChange((val) => {
					this.draft.privacyGate.requirePublishFrontmatter = val;
				});
			});

		new Setting(contentEl)
			.setName(translate(locale, 'mappingExcludeKey'))
			.setDesc(translate(locale, 'mappingExcludeKeyDesc'))
			.addText((text) => {
				text.setPlaceholder('sync').setValue(this.draft.privacyGate.excludeFrontmatterKey).onChange((val) => {
					this.draft.privacyGate.excludeFrontmatterKey = val.trim().replace(/[\s:]+$/, '') || 'sync';
				});
			});

		new Setting(contentEl).setName(translate(locale, 'mappingStripPrivate')).addToggle((t) => {
			t.setValue(this.draft.privacyGate.stripPrivateBlocks).onChange((val) => {
				this.draft.privacyGate.stripPrivateBlocks = val;
			});
		});

		new Setting(contentEl)
			.setName(translate(locale, 'mappingE2eeEnabled'))
			.setDesc(translate(locale, 'mappingE2eeDesc'))
			.addToggle((t) => {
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
			attr: { 'data-focus-key': 'submit' },
		});
		saveBtn.disabled = this.saving;
		saveBtn.addEventListener('click', () => {
			if (this.saving) {
				return;
			}
			// Keep an unchanged folder as stored: Obsidian allows names that start with a space.
			const localCheck =
				this.opts.existing && this.rawLocalFolder === this.opts.existing.localFolder
					? { ok: true, normalized: this.rawLocalFolder }
					: validateOptionalRelativePath(this.rawLocalFolder);
			if (!localCheck.ok) {
				new Notice(translate(locale, 'mappingValidationInvalidPath'));
				return;
			}
			const assetCheck = validateOptionalRelativePath(this.rawAssetRemoteDir);
			if (!assetCheck.ok) {
				new Notice(translate(locale, 'mappingValidationAssetDir'));
				return;
			}
			const intervalMinutes = Number(this.rawInterval);
			if (!Number.isInteger(intervalMinutes) || intervalMinutes < 1 || intervalMinutes > 1440) {
				new Notice(translate(locale, 'mappingValidationInterval'));
				return;
			}

			const existingMapping = this.opts.existing;
			const localFolderChanged = Boolean(
				existingMapping && localCheck.normalized !== normalizePosixPath(existingMapping.localFolder),
			);
			const usedTargetIds = new Set<string>(existingMapping ? existingMapping.targets.map((t) => t.id) : []);
			const normalizedTargets: MappingTarget[] = [];
			const seenTuples = new Set<string>();
			for (let i = 0; i < this.targets.length; i += 1) {
				const item = this.targets[i];
				if (!item) continue;
				if (!item.owner || !item.repo || !this.opts.accounts.some((a) => a.id === item.accountId)) {
					new Notice(translate(locale, 'mappingValidationAccountRepo'));
					return;
				}
				const remoteCheck = validateOptionalRelativePath(this.rawRemotePaths[i] ?? item.remotePath);
				if (!remoteCheck.ok) {
					new Notice(translate(locale, 'mappingValidationInvalidPath'));
					return;
				}
				const normalizedBranch = item.branch.trim() || 'main';
				const normalizedRemotePath = remoteCheck.normalized;
				const prevTarget = existingMapping?.targets.find((t) => t.id === item.id);
				const targetRetargeted = Boolean(
					prevTarget &&
						(localFolderChanged ||
							item.accountId !== prevTarget.accountId ||
							item.owner.trim().toLowerCase() !== prevTarget.owner.trim().toLowerCase() ||
							item.repo.trim().toLowerCase() !== prevTarget.repo.trim().toLowerCase() ||
							normalizedBranch !== (prevTarget.branch.trim() || 'main') ||
							normalizedRemotePath !== normalizePosixPath(prevTarget.remotePath)),
				);
				const duplicateId = normalizedTargets.some((t) => t.id === item.id);
				let targetId = item.id;
				if (targetRetargeted || duplicateId) {
					let nextId = `tgt-${Date.now().toString(36)}-${this.nextTargetCounter++}`;
					while (usedTargetIds.has(nextId)) {
						nextId = `tgt-${Date.now().toString(36)}-${this.nextTargetCounter++}`;
					}
					targetId = nextId;
				}
				usedTargetIds.add(targetId);
				const normalizedTarget: MappingTarget = {
					...item,
					id: targetId,
					branch: normalizedBranch,
					remotePath: normalizedRemotePath,
					// Same normalization as on load, or the branch name would change after a restart.
					draftBranchPrefix: item.draftBranchPrefix.trim().replace(/^\/+|\/+$/g, '') || 'gitweave/sync',
				};
				const dedupeKey = `${normalizedTarget.accountId}:${normalizedTarget.owner.toLowerCase()}/${normalizedTarget.repo.toLowerCase()}@${normalizedTarget.branch}:${normalizedTarget.remotePath}`;
				if (seenTuples.has(dedupeKey)) {
					new Notice(translate(locale, 'mappingValidationDuplicateTarget'));
					return;
				}
				seenTuples.add(dedupeKey);
				normalizedTargets.push(normalizedTarget);
			}

			if (this.draft.encryption.enabled) {
				const existingPass = this.app.secretStorage.getSecret(this.draft.encryption.secretKeyId);
				if (!this.e2eePassphrase && !existingPass) {
					new Notice(translate(locale, 'mappingValidationE2eePassphrase'));
					return;
				}
			}

			const trustedCommitAuthors = Array.from(
				new Set(
					this.trustedAuthorsText
						.split(',')
						.map((entry) => entry.trim())
						.filter((entry) => entry.length > 0),
				),
			);

			if (trustedCommitAuthors.length > 0) {
				const hasGitLabTarget = normalizedTargets.some((t) => {
					const acct = this.opts.accounts.find((a) => a.id === t.accountId);
					return acct?.kind === 'gitlab';
				});
				if (hasGitLabTarget) {
					new Notice(translate(locale, 'mappingValidationTrustedAuthorsGitLab'));
					return;
				}
			}

			const updated: FolderMapping = {
				...this.draft,
				label: this.draft.label || translate(locale, 'mappingDefaultLabel'),
				localFolder: localCheck.normalized,
				intervalMinutes,
				assetRemoteDir: assetCheck.normalized || 'assets',
				privacyGate: {
					...this.draft.privacyGate,
					excludeFrontmatterKey:
						this.draft.privacyGate.excludeFrontmatterKey.trim().replace(/[\s:]+$/, '') || 'sync',
				},
				trustedCommitAuthors,
				encryption:
					this.draft.encryption.enabled && !isValidSaltBase64(this.draft.encryption.saltBase64)
						? { ...this.draft.encryption, saltBase64: generateSaltBase64() }
						: { ...this.draft.encryption },
				targets: normalizedTargets,
			};
			this.saving = true;
			saveBtn.disabled = true;
			void this.opts
				.onSave(updated, this.e2eePassphrase)
				.then(() => {
					this.saving = false;
					if (!this.isClosed) {
						this.close();
					}
				})
				.catch((error: unknown) => {
					this.saving = false;
					new Notice(error instanceof Error ? error.message : String(error));
					if (!this.isClosed) {
						rerenderAfterSubmit(this.contentEl, () => this.onOpen());
					}
				});
		});

		if (focusedSettingName) {
			const sameTarget = prevRenderedTargetId === target.id;
			const programmaticNames = [
				translate(locale, 'mappingOwner'),
				translate(locale, 'mappingRepo'),
				translate(locale, 'mappingBranch'),
			];
			const skipThisField = skipValueRestore && programmaticNames.includes(focusedSettingName);
			const items = contentEl.querySelectorAll('.setting-item');
			for (const itemEl of Array.from(items)) {
				if (itemEl.querySelector('.setting-item-name')?.textContent === focusedSettingName) {
					if (focusedControl && !focusedInput) {
						const controlEl = itemEl.querySelectorAll<HTMLSelectElement | HTMLButtonElement>(
							focusedControl.tagName,
						)[focusedControlIndex];
						if (controlEl && !controlEl.disabled) {
							controlEl.focus({ preventScroll: true });
						}
						break;
					}
					const inputEl = itemEl.querySelector('input');
					if (inputEl && !inputEl.disabled) {
						if (sameTarget && !skipThisField && focusedRawValue !== null && inputEl.type !== 'checkbox') {
							inputEl.value = focusedRawValue;
						}
						inputEl.focus({ preventScroll: true });
						if (focusedSelStart !== null && focusedSelEnd !== null && inputEl.type !== 'checkbox') {
							const maxPos = inputEl.value.length;
							inputEl.setSelectionRange(
								Math.min(focusedSelStart, maxPos),
								Math.min(focusedSelEnd, maxPos),
							);
						}
					}
					break;
				}
			}
		}
	}

	onClose(): void {
		this.isClosed = true;
		this.lastRenderedTargetId = null;
		this.skipFocusedValueRestore = false;
		this.discoveryStatusEl = null;
		this.branchSelectSettingEl = null;
		this.repoLoadSeq += 1;
		this.branchLoadSeq += 1;
		this.contentEl.empty();
	}
}
