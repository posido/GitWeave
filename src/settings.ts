import {
	PluginSettingTab,
	type App,
	type Plugin,
	type SettingDefinitionItem,
	type SettingGroupItem,
} from 'obsidian';
import type {
	FolderMapping,
	GitWeaveSettings,
	ProviderAccount,
	SyncDirection,
} from './types';
import { translate } from './i18n';
import { AccountModal } from './ui/account-modal';
import { ConfirmModal } from './ui/confirm-modal';
import { MappingModal } from './ui/mapping-modal';
import { buildSafetyExcludes } from './util/settings-healer';

export interface GitWeaveSettingsPluginHost {
	readonly settings: GitWeaveSettings;
	updateSettings(patch: Partial<GitWeaveSettings>): Promise<void>;
	saveAccount(account: ProviderAccount, tokenInput: string, openedFrom?: ProviderAccount): Promise<void>;
	deleteAccount(accountId: string): Promise<void>;
	saveMapping(mapping: FolderMapping, e2eePassphraseInput: string, openedFrom?: FolderMapping): Promise<void>;
	deleteMapping(mappingId: string): Promise<void>;
	reorderMappings(oldIndex: number, newIndex: number): Promise<void>;
	openSourceControlView(): Promise<void>;
	openDeletedNotesModal(): void;
	scanAllMappedFoldersForSecrets(): Promise<void>;
	runUserAction(action: () => Promise<void>): void;
}

function directionLabel(locale: GitWeaveSettings['locale'], direction: SyncDirection): string {
	switch (direction) {
		case 'bidirectional':
			return translate(locale, 'dirBidirectional');
		case 'push-only':
			return translate(locale, 'dirPushOnly');
		case 'pull-only':
			return translate(locale, 'dirPullOnly');
	}
}

/**
 * Obsidian 1.13+ declarative settings tab.
 * Implements getSettingDefinitions() exclusively so every setting is indexed
 * in Obsidian's global settings search with zero deprecated display() warnings.
 */
export class GitWeaveSettingTab extends PluginSettingTab {
	private readonly host: GitWeaveSettingsPluginHost;

	constructor(app: App, plugin: GitWeaveSettingsPluginHost & Plugin) {
		super(app, plugin);
		this.host = plugin;
	}

	getControlValue(key: string): unknown {
		const settings = this.host.settings;
		switch (key) {
			case 'locale':
				return settings.locale;
			case 'notificationLevel':
				return settings.notificationLevel;
			case 'commitMessageTemplate':
				return settings.commitMessageTemplate;
			case 'backupRetentionDays':
				return settings.backupRetentionDays;
			case 'maxFileSizeMb':
				return settings.maxFileSizeMb;
			case 'globalExcludesText':
				return settings.globalExcludes.join('\n');
			default:
				return undefined;
		}
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		switch (key) {
			case 'locale':
				if (value === 'auto' || value === 'en' || value === 'de') {
					await this.host.updateSettings({ locale: value });
					this.update();
				}
				break;
			case 'notificationLevel':
				if (value === 'all' || value === 'errors-only' || value === 'silent') {
					await this.host.updateSettings({ notificationLevel: value });
				}
				break;
			case 'commitMessageTemplate':
				if (typeof value === 'string' && value.trim().length > 0) {
					await this.host.updateSettings({ commitMessageTemplate: value.trim() });
				}
				break;
			case 'backupRetentionDays':
				if (typeof value === 'number' && Number.isFinite(value)) {
					await this.host.updateSettings({
						backupRetentionDays: Math.min(365, Math.max(1, Math.round(value))),
					});
				}
				break;
			case 'maxFileSizeMb':
				if (typeof value === 'number' && Number.isFinite(value)) {
					await this.host.updateSettings({
						maxFileSizeMb: Math.min(100, Math.max(1, Math.round(value))),
					});
				}
				break;
			case 'globalExcludesText':
				if (typeof value === 'string') {
					const userLines = value
						.split(/\r?\n/)
						.map((line) => line.trim())
						.filter((line) => line.length > 0);
					const safety = buildSafetyExcludes(this.app.vault.configDir);
					await this.host.updateSettings({
						globalExcludes: Array.from(new Set([...safety, ...userLines])),
					});
				}
				break;
		}
	}

	private confirmDelete(
		messageKey: 'confirmDeleteAccount' | 'confirmDeleteMapping',
		label: string,
		remove: () => Promise<void>,
	): void {
		const { locale } = this.host.settings;
		new ConfirmModal({
			app: this.app,
			title: translate(locale, 'confirmDeleteTitle', { label }),
			message: translate(locale, messageKey),
			confirmText: translate(locale, 'confirmDelete'),
			cancelText: translate(locale, 'dryRunCancel'),
			onConfirm: () => {
				this.host.runUserAction(async () => {
					await remove();
					this.update();
				});
			},
		}).open();
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		const settings = this.host.settings;
		const locale = settings.locale;

		const accountItems: SettingGroupItem[] = settings.accounts.map((account) => {
			const hasSecret = Boolean(this.app.secretStorage.getSecret(account.secretKeyId));
			const tokenStatus = translate(locale, hasSecret ? 'settingsTokenStored' : 'settingsTokenMissing');
			return {
				name: `${account.label} (${account.kind})`,
				desc: `${account.apiBaseUrl} - ${tokenStatus}`,
				action: () => {
					new AccountModal({
						app: this.app,
						locale,
						existing: account,
						onSave: async (updated, tokenInput) => {
							await this.host.saveAccount(updated, tokenInput, account);
							this.update();
						},
					}).open();
				},
			};
		});

		const mappingItems: SettingGroupItem[] = settings.mappings.map((mapping) => {
			const targetSummary = mapping.targets
				.map((t) => `${t.owner}/${t.repo}@${t.branch}${t.branchMode === 'pull-request' ? ' (PR)' : ''}`)
				.join(', ');
			const flags: string[] = [directionLabel(locale, mapping.direction)];
			if (mapping.privacyGate.secretScanEnabled) {
				flags.push(translate(locale, 'settingsSecretGuardBadge'));
			}
			if (mapping.encryption.enabled) {
				flags.push('E2EE');
			}
			if (!mapping.enabled) {
				flags.push(translate(locale, 'statusPaused'));
			}
			return {
				name: mapping.label,
				desc: `${mapping.localFolder || translate(locale, 'settingsEntireVault')} -> ${targetSummary || translate(locale, 'settingsNoTargets')} [${flags.join(', ')}]`,
				action: () => {
					new MappingModal({
						app: this.app,
						locale,
						accounts: settings.accounts,
						existing: mapping,
						onSave: async (updated, passphrase) => {
							await this.host.saveMapping(updated, passphrase, mapping);
							this.update();
						},
					}).open();
				},
			};
		});

		return [
			{
				type: 'group',
				items: [
					{
						name: translate(locale, 'settingsLanguage'),
						desc: translate(locale, 'settingsLanguageDesc'),
						control: {
							type: 'dropdown',
							key: 'locale',
							options: {
								auto: translate(locale, 'langAuto'),
								en: translate(locale, 'langEn'),
								de: translate(locale, 'langDe'),
							},
						},
					},
					{
						name: translate(locale, 'settingsNotifications'),
						desc: translate(locale, 'settingsNotificationsDesc'),
						control: {
							type: 'dropdown',
							key: 'notificationLevel',
							options: {
								all: translate(locale, 'notifAll'),
								'errors-only': translate(locale, 'notifErrors'),
								silent: translate(locale, 'notifSilent'),
							},
						},
					},
					{
						name: translate(locale, 'settingsCommitTemplate'),
						desc: translate(locale, 'settingsCommitTemplateDesc'),
						control: {
							type: 'text',
							key: 'commitMessageTemplate',
							placeholder: 'Vault sync: {{summary}} ({{timestamp}})',
							validate: (value: string) =>
								value.trim().length > 0 ? undefined : translate(locale, 'settingsCommitTemplateRequired'),
						},
					},
				],
			},
			{
				type: 'list',
				heading: translate(locale, 'settingsGroupAccounts'),
				emptyState: translate(locale, 'settingsAccountsEmpty'),
				items: accountItems,
				addItem: {
					name: translate(locale, 'settingsAddAccount'),
					action: () => {
						new AccountModal({
							app: this.app,
							locale,
							onSave: async (created, tokenInput) => {
								await this.host.saveAccount(created, tokenInput);
								this.update();
							},
						}).open();
					},
				},
				onDelete: (index) => {
					// Resolve the row now: a second quick press must not hit the entry that moves up.
					const account = settings.accounts[index];
					if (!account) {
						return;
					}
					this.confirmDelete('confirmDeleteAccount', account.label, () => this.host.deleteAccount(account.id));
				},
			},
			{
				type: 'list',
				heading: translate(locale, 'settingsGroupMappings'),
				emptyState: translate(locale, 'settingsMappingsEmpty'),
				items: mappingItems,
				addItem: {
					name: translate(locale, 'settingsAddMapping'),
					action: () => {
						new MappingModal({
							app: this.app,
							locale,
							accounts: settings.accounts,
							onSave: async (created, passphrase) => {
								await this.host.saveMapping(created, passphrase);
								this.update();
							},
						}).open();
					},
				},
				onDelete: (index) => {
					const mapping = settings.mappings[index];
					if (!mapping) {
						return;
					}
					this.confirmDelete('confirmDeleteMapping', mapping.label, () => this.host.deleteMapping(mapping.id));
				},
				onReorder: (oldIndex, newIndex) => {
					this.host.runUserAction(async () => {
						await this.host.reorderMappings(oldIndex, newIndex);
						this.update();
					});
				},
			},
			{
				type: 'group',
				heading: translate(locale, 'settingsGroupSafety'),
				items: [
					{
						name: translate(locale, 'settingsBackupRetention'),
						desc: translate(locale, 'settingsBackupRetentionDesc'),
						control: {
							type: 'number',
							key: 'backupRetentionDays',
							min: 1,
							max: 365,
							step: 1,
						},
					},
					{
						name: translate(locale, 'settingsMaxFileSize'),
						desc: translate(locale, 'settingsMaxFileSizeDesc'),
						control: {
							type: 'number',
							key: 'maxFileSizeMb',
							min: 1,
							max: 100,
							step: 1,
						},
					},
					{
						name: translate(locale, 'settingsExcludes'),
						desc: translate(locale, 'settingsExcludesDesc'),
						control: {
							type: 'textarea',
							key: 'globalExcludesText',
							rows: 5,
						},
					},
				],
			},
			{
				type: 'group',
				heading: translate(locale, 'settingsActionsGroup'),
				items: [
					{
						name: translate(locale, 'settingsOpenSourceControl'),
						action: () => {
							this.host.runUserAction(() => this.host.openSourceControlView());
						},
					},
					{
						name: translate(locale, 'cmdRestoreDeleted'),
						action: () => {
							this.host.openDeletedNotesModal();
						},
					},
					{
						name: translate(locale, 'settingsScanSecrets'),
						action: () => {
							void this.host.scanAllMappedFoldersForSecrets();
						},
					},
					{
						name: translate(locale, 'settingsSponsor'),
						desc: translate(locale, 'settingsSponsorDesc'),
						action: () => {
							window.open('https://github.com/sponsors/posido', '_blank', 'noopener,noreferrer');
						},
					},
				],
			},
		];
	}
}
