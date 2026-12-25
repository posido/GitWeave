import { afterEach, describe, expect, it, vi } from 'vitest';
import { Setting, type App } from 'obsidian';
import { de } from '../src/i18n/de';
import { en } from '../src/i18n/en';
import { evaluatePrivacyGate } from '../src/privacy/frontmatter-gate';
import type { ProviderAccount } from '../src/types';
import { MappingModal } from '../src/ui/mapping-modal';
import { DEFAULT_PRIVACY_GATE } from '../src/util/settings-healer';

const account: ProviderAccount = {
	id: 'acc-1',
	kind: 'github',
	label: 'GitHub',
	apiBaseUrl: 'https://api.github.com',
	secretKeyId: 'secret-1',
	allowInsecureLocalhost: false,
};

function fakeElement(): Record<string, unknown> {
	return {
		ownerDocument: { activeElement: null },
		empty: () => undefined,
		addClass: () => undefined,
		addEventListener: () => undefined,
		createEl: () => fakeElement(),
		createDiv: () => fakeElement(),
	};
}

/** Opens the mapping dialog and returns the help text shown under each setting, by setting name. */
function renderedDescriptions(locale: 'en' | 'de'): Map<string, string> {
	const names = new WeakMap<object, string>();
	const descriptions = new Map<string, string>();
	vi.spyOn(Setting.prototype, 'setName').mockImplementation(function (this: Setting, name) {
		names.set(this, typeof name === 'string' ? name : '');
		return this;
	});
	vi.spyOn(Setting.prototype, 'setDesc').mockImplementation(function (this: Setting, desc) {
		descriptions.set(names.get(this) ?? '', typeof desc === 'string' ? desc : '');
		return this;
	});
	const app = { secretStorage: { getSecret: () => null } } as unknown as App;
	const modal = new MappingModal({ app, locale, accounts: [account], onSave: async () => undefined });
	(modal as unknown as { contentEl: unknown }).contentEl = fakeElement();
	modal.onOpen();
	return descriptions;
}

describe('help texts in the folder mapping dialog', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it.each([
		['en', en],
		['de', de],
	] as const)('explains the target branch and "publish: true" (%s)', (locale, dict) => {
		const descriptions = renderedDescriptions(locale);

		const branchHelp = descriptions.get(dict.mappingBranch);
		expect(branchHelp).toBe(dict.mappingBranchDesc);
		// The text names the button, so a renamed button must not leave it behind.
		expect(branchHelp).toContain(`"${dict.mappingLoadBranches}"`);

		const publishHelp = descriptions.get(dict.mappingRequirePublish);
		expect(publishHelp).toBe(dict.mappingRequirePublishDesc);
		expect(publishHelp).toContain('publish: true');
	});

	it('describes what "publish: true" does', () => {
		const optIn = { ...DEFAULT_PRIVACY_GATE, requirePublishFrontmatter: true };
		const allowed = (path: string, text: string, gate = optIn) => evaluatePrivacyGate(path, text, gate).allowed;

		expect(allowed('a.md', '---\npublish: true\n---\nText')).toBe(true);
		expect(allowed('a.md', 'Text')).toBe(false);
		expect(allowed('a.md', '---\npublish: false\n---\nText')).toBe(false);
		expect(allowed('a.md', '---\npublish: true\nprivate: true\n---\nText')).toBe(false);
		expect(allowed('a.md', '---\npublish: true\nsync: false\n---\nText')).toBe(false);
		expect(allowed('board.canvas', '{}')).toBe(true);
		expect(allowed('a.md', 'Text', { ...optIn, enabled: false })).toBe(true);
	});
});
