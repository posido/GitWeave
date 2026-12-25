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

describe('permanent approvals of the secret guard', () => {
	const scan = (text: string, approved: string[] = [], path = 'a.md') => scanForSecrets(path, text, [], new Set(approved));
	const keysOf = (text: string, path?: string) => scan(text, [], path).map((finding) => finding.approvalKey ?? '');

	it('covers one credential in one note, wherever it stands there', () => {
		const note = `intro\ntoken = ${SYNTHETIC_GITHUB}`;
		const approved = keysOf(note);
		expect(approved).toHaveLength(1);
		expect(approved.join()).toMatch(/^[0-9a-f]{16}$/);
		expect(keysOf(note.replace('1234', '9876'))).not.toEqual(approved);
		expect(scan(note, approved)).toEqual([]);
		expect(scan(`more text\n\n- ${SYNTHETIC_GITHUB} # moved`, approved)).toEqual([]);
		expect(scan(note, approved, 'b.md')).toHaveLength(1);
		expect(scan(`${note}\naws = ${SYNTHETIC_AWS}`, approved).map((finding) => finding.ruleId)).toEqual(['aws-access-key']);
		expect(scan(note.replace('1234', '9876'), approved)).toHaveLength(1);
	});

	it('covers the whole credential, also where the rule recognizes only its first part', () => {
		const bot = (rest: string) => `auth_token: MTk4NjIyNDgzNDcxOTI1MjQ4.${rest}`;
		const approved = keysOf(bot('Cl2FMQ.ZnCjm1XVW7vRze4b7Cq4se7kKWs'));
		expect(approved).toHaveLength(1);
		expect(scan(bot('Cl2FMQ.ZnCjm1XVW7vRze4b7Cq4se7kKWs'), approved)).toEqual([]);
		expect(scan(bot('Cl2FMQ.AnotherSecretPart0000000000'), approved)).toHaveLength(1);
		const twice = `${bot('Cl2FMQ.ZnCjm1XVW7vRze4b7Cq4se7kKWs')} ${bot('Cl2FMQ.AnotherSecretPart0000000000')}`;
		expect(scan(twice, approved)).toHaveLength(1);
		// Text without an end cannot be approved for good.
		expect(scan(`token = ${SYNTHETIC_GITHUB}.${'x'.repeat(5000)}`).map((finding) => finding.approvalKey)).toEqual([undefined]);
	});

	it('does not extend to another private key, although all keys start with the same line', () => {
		const pem = (body: string) => `${SYNTHETIC_PEM}\n${body}\n-----END RSA PRIVATE KEY-----\nText`;
		const approved = keysOf(pem('MIIabc'));
		expect(scan(`above\n${pem('MIIabc')} below`, approved)).toEqual([]);
		expect(scan(pem('MIIxyz'), approved)).toHaveLength(1);
		expect(scan(`${SYNTHETIC_PEM}\nMIIabc`, approved)).toHaveLength(1);
		const bundle = (body: string) => `-----END CERTIFICATE-----${pem(body)}`;
		expect(scan(bundle('MIIabc'), keysOf(bundle('MIIabc')))).toEqual([]);
		expect(scan(bundle('MIIxyz'), keysOf(bundle('MIIabc')))).toHaveLength(1);
		const started = Date.now();
		expect(scan(SYNTHETIC_PEM.repeat(30000))).toHaveLength(1);
		expect(Date.now() - started).toBeLessThan(2000);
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

	it('keeps a note with a "private" entry local unless it clearly says no', () => {
		const isAllowed = (entry: string, body = '---\nBody') =>
			evaluatePrivacyGate('a.md', `---\ntitle: x\n${entry}\n${body}`, DEFAULT_PRIVACY_GATE).allowed;
		for (const entry of ['private:', 'private: ', 'private: # later', 'private: null', 'private: ~', 'private: ""', 'private: yes', 'private: ja', 'private: 1', 'private: n', 'Private: x', 'private: true']) {
			expect([entry, isAllowed(entry)]).toEqual([entry, false]);
		}
		for (const entry of ['private: false', 'private: False', 'private: "false"', 'private: no', 'private: No', 'private: nein', 'private: off', 'private: 0', 'privately: yes', 'title: private']) {
			expect([entry, isAllowed(entry)]).toEqual([entry, true]);
		}
		const json = (value: string) => evaluatePrivacyGate('a.md', `---\n{"private": ${value}}\n---\nBody`, DEFAULT_PRIVACY_GATE).allowed;
		expect([json('null'), json('""'), json('1'), json('false'), json('0')]).toEqual([false, false, false, true, true]);
		expect(evaluatePrivacyGate('a.md', '---\nprivate:\n---\nBody', DEFAULT_PRIVACY_GATE).reason).toBe(
			'Excluded because frontmatter "private:" is not set to "false"',
		);
	});

	it('understands every clear no for the exclude key, but does not guess from an empty one', () => {
		const isAllowed = (entry: string, key = 'sync') =>
			evaluatePrivacyGate('a.md', `---\n${entry}\n---\nBody`, { ...DEFAULT_PRIVACY_GATE, excludeFrontmatterKey: key }).allowed;
		expect(['sync: false', 'sync: no', 'sync: nein', 'sync: off', 'sync: 0', 'sync: exclude'].map((entry) => isAllowed(entry))).toEqual(
			Array(6).fill(false),
		);
		expect(['sync:', 'sync: true', 'sync: later'].map((entry) => isAllowed(entry))).toEqual([true, true, true]);
		expect(isAllowed('upload: no', 'upload')).toBe(false);
	});

	it('keeps a note local when an editor damaged its frontmatter', () => {
		const isAllowed = (text: string, key = 'sync') =>
			evaluatePrivacyGate('a.md', text, { ...DEFAULT_PRIVACY_GATE, excludeFrontmatterKey: key }).allowed;
		const damaged = [
			'\\---\n\nprivate: true\n\n\\---\n\nBody',
			'\\---\r\nprivate: true\r\n\\---\r\nBody',
			'\\-\\-\\-\ntitle: x\ntags:\n- a\n  b\n\nsync: false\n\\---\nBody',
			'***\n\n**private**: true\n\n***\n\nBody',
			'\u2014\nprivate: true\n\u2014\nBody',
			'\u2014-\nprivate: true',
			'\n---\nprivate: true\n---\nBody',
			' ---\nprivate: true\n---\nBody',
			'\u200B---\nprivate: true\n---\nBody',
			'--\nprivate: true\n--\nBody',
			'\\---\n\ntitle: x private: true\n\n\\---\n\nBody',
			'\\---\n\nprivate: only for me\n\n\\---\n\nBody',
			'---\ntitle: x\n\nprivate: true\n\nBody',
			'\\---\nsync: "false" title: x\n\\---\nBody',
			'\\---\nsync: false # local only\n\\---\nBody',
			'\\---\nsync: false #local\n\\---\nBody',
			'\\---\nsync: false gr\u00f6\u00dfe: 3\n\\---\nBody',
			'\\---\n{title: x, sync: false }\n\\---\nBody',
		];
		for (const text of damaged) expect([text, isAllowed(text)]).toEqual([text, false]);
		expect(isAllowed('\\---\n\nmy\\_sync: false\n\n\\---\n\nBody', 'my_sync')).toBe(false);
		expect(evaluatePrivacyGate('a.md', damaged[0] ?? '', DEFAULT_PRIVACY_GATE).reason).toBe(
			'Excluded because the frontmatter at the start of the note is damaged',
		);
		const ordinary = [
			'# Title\n\nprivate: true',
			'private: my thoughts\n\nBody',
			'***\n\nA sentence.\n\nprivate: true',
			'\\---\ntitle: x\n\\---\nprivate: true',
			'- private: true',
			'- \n- private: true',
			'---\n\n## 2026-12-25\n\n- Standup\n- Sync: discussed release plan',
			'***\n\nSync: discussed the release plan\n\nBody',
			'---\n\n- Sync: Monday\n- Private: call Anna',
			'---\n\n## Standup\n\nSync: Monday 10:30',
			'---\n\n## Standup\n\nSync: Monday #meeting',
			'***\n\nNext sync: see https://example.org',
			`***\nsync:${'x'.repeat(300000)} b`,
			'\\---\npublish: true\n\\---\nBody',
			`***\n${'a: b\n'.repeat(60)}private: true`,
			`${'\u2014'.repeat(200000)}x\nprivate: true`,
			'---\ntitle: x\n---\n\n---\nprivate: true\n---',
			'\\---\ntitle: x\ntags: y\n\\---\nBody',
			'\n\nBody\n\n---\nprivate: true\n---',
			'',
			'---',
		];
		for (const text of ordinary) expect([text, isAllowed(text)]).toEqual([text, true]);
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
