import { describe, expect, it } from 'vitest';
import { evaluatePrivacyGate } from '../src/privacy/frontmatter-gate';
import { scanForSecrets } from '../src/privacy/secret-scanner';
import { DEFAULT_PRIVACY_GATE } from '../src/util/settings-healer';

const SYNTHETIC_GITHUB = ['ghp', '_1234567890abcdefghij1234567890'].join('');
const SYNTHETIC_GH_REFRESH = ['ghr', '_1234567890abcdefghij1234567890'].join('');
const SYNTHETIC_OPENAI = ['sk-proj-', 'abcdefghijklmnopqrstuvwxyz1234567890'].join('');
const SYNTHETIC_ANTHROPIC = ['sk-ant-', 'api03-abcdefghijklmnopqrstuvwxyz123456'].join('');
const SYNTHETIC_AWS = ['AKIA', '1234567890ABCDEF'].join('');
const SYNTHETIC_AWS_TEMP = ['ASIA', '1234567890ABCDEF'].join('');
const SYNTHETIC_GOOGLE = ['AIza', 'SyAbCdEfGhIjKlMnOpQrStUvWxYz0123456'].join('');
const SYNTHETIC_PEM = ['-----BEGIN RSA ', 'PRIVATE KEY-----'].join('');
const SYNTHETIC_PGP = ['-----BEGIN PGP ', 'PRIVATE KEY BLOCK-----'].join('');

describe('pre-push secret guard', () => {
	it('blocks planted synthetic tokens, prefixed env vars, JSON secrets, and PGP keys without leaking raw values', () => {
		const content = [
			'# Config notes',
			`github = ${SYNTHETIC_GITHUB}`,
			`refresh = ${SYNTHETIC_GH_REFRESH}`,
			`openai = ${SYNTHETIC_OPENAI}`,
			`anthropic = ${SYNTHETIC_ANTHROPIC}`,
			`aws = ${SYNTHETIC_AWS}`,
			`aws_temp = ${SYNTHETIC_AWS_TEMP}`,
			`google = ${SYNTHETIC_GOOGLE}`,
			'MY_CUSTOM_API_KEY="live_9f8a7b6c5d4e3f2a1b0c9d8e7f"',
			'{"access_token": "tok_a1b2c3d4e5f6g7h8i9j0k1l2"}',
			SYNTHETIC_PEM,
			SYNTHETIC_PGP,
		].join('\n');

		const findings = scanForSecrets('notes/secrets.md', content);
		expect(findings.map((f) => f.ruleId)).toEqual(
			expect.arrayContaining([
				'github-pat',
				'openai-key',
				'anthropic-key',
				'aws-access-key',
				'google-api-key',
				'generic-secret-assignment',
				'private-key-pem',
			]),
		);
		// Ensure sk-ant-* does not double-report under openai-key
		const anthropicLineFindings = findings.filter((f) => f.line === 5);
		expect(anthropicLineFindings.map((f) => f.ruleId)).toEqual(['anthropic-key']);

		for (const finding of findings) {
			expect(finding.redactedPreview).not.toContain(SYNTHETIC_GITHUB);
			expect(finding.redactedPreview).not.toContain(SYNTHETIC_OPENAI);
			expect(finding.redactedPreview).not.toContain(SYNTHETIC_AWS);
			expect(finding.redactedPreview).not.toContain(SYNTHETIC_GOOGLE);
		}
	});

	it('passes clean notes and obvious placeholder documentation examples without false positives', () => {
		const clean = [
			'# API guide',
			'Set `api_key = "YOUR_API_KEY_EXAMPLE_PLACEHOLDER"` in your local environment.',
			'Regular note text with UUID 550e8400-e29b-41d4-a716-446655440000 and normal prose.',
		].join('\n');

		expect(scanForSecrets('docs/guide.md', clean)).toHaveLength(0);
	});

	it('honors rule allowlist and inline allow marker', () => {
		const text = `token = ${SYNTHETIC_GITHUB} # gitweave-allow-secret`;
		expect(scanForSecrets('notes/allow.md', text)).toHaveLength(0);
		expect(scanForSecrets('notes/allow2.md', `token = ${SYNTHETIC_GITHUB}`, ['github-pat'])).toHaveLength(0);
	});
});

describe('frontmatter and block privacy gate', () => {
	it('handles UTF-8 BOM, trailing spaces, inline comments, and ignores indented nested YAML keys', () => {
		const bomNote = '\uFEFF---  \nsync: false # local only\n...\nSecret';
		expect(evaluatePrivacyGate('a.md', bomNote, DEFAULT_PRIVACY_GATE).allowed).toBe(false);

		const nestedYaml = '---\nmetadata:\n  sync: false\n  private: true\n---\nPublic body';
		expect(evaluatePrivacyGate('nested.md', nestedYaml, DEFAULT_PRIVACY_GATE).allowed).toBe(true);
	});

	it('enforces publish: true opt-in mode when configured', () => {
		const optInGate = { ...DEFAULT_PRIVACY_GATE, requirePublishFrontmatter: true };
		expect(evaluatePrivacyGate('draft.md', '# Draft', optInGate).allowed).toBe(false);
		expect(evaluatePrivacyGate('post.md', '---\npublish: true\n---\n# Live', optInGate).allowed).toBe(true);
	});

	it('strips multiple private blocks per line and respects 4-backtick outer code fences', () => {
		const note = [
			'# Public note',
			'A %%private one %% middle %%private two %% end.',
			'<!-- gitweave:private -->',
			'Internal phone number: 555-0100',
			'<!-- /gitweave:private -->',
			'````md',
			'```',
			'%%private example inside nested fence%%',
			'```',
			'````',
		].join('\n');

		const res = evaluatePrivacyGate('pub.md', note, DEFAULT_PRIVACY_GATE);
		expect(res.allowed).toBe(true);
		expect(res.strippedBlockCount).toBe(3);
		expect(res.transformedContent).toContain('A  middle  end.');
		expect(res.transformedContent).not.toContain('555-0100');
		expect(res.transformedContent).toContain('%%private example inside nested fence%%');
	});
});
