import { jiti, runPropertyModel } from './run-engine.mjs';

const { evaluatePrivacyGate } = await jiti.import('../../src/privacy/frontmatter-gate.ts');
const { scanForSecrets } = await jiti.import('../../src/privacy/secret-scanner.ts');
const { approveSecrets, readApprovedSecrets } = await jiti.import('../../src/privacy/secret-approvals.ts');

const FAKE_GITHUB = ['ghp', '_1234567890abcdefghij1234567890'].join('');
const FAKE_AWS = ['AKIA', '1234567890ABCDEF'].join('');
const FAKE_PEM = ['-----BEGIN ', 'PRIVATE KEY-----'].join('');

const HELD_BACK = ['sync-false', 'private-true', 'private-empty', 'private-other', 'damaged-header'];

function buildNote(s) {
	const parts = [];
	if (s.frontmatter === 'sync-false') {
		parts.push('---\nsync: false\n---');
	} else if (s.frontmatter === 'private-true') {
		parts.push('---\nprivate: true\n---');
	} else if (s.frontmatter === 'private-empty') {
		parts.push('---\nprivate:\n---');
	} else if (s.frontmatter === 'private-other') {
		parts.push('---\nprivate: ja\n---');
	} else if (s.frontmatter === 'private-false') {
		parts.push('---\nprivate: false\n---');
	} else if (s.frontmatter === 'damaged-header') {
		parts.push('\\---\n\nprivate: true\n\n\\---');
	} else if (s.frontmatter === 'publish-true') {
		parts.push('---\npublish: true\n---');
	}
	parts.push('# Public heading');
	if (s.hasPrivateBlock) {
		parts.push('%%private TOP_SECRET_INTERNAL_NOTE %%');
	}
	if (s.secretKind === 'github-pat') {
		parts.push(`token = ${FAKE_GITHUB}`);
	} else if (s.secretKind === 'aws-key') {
		parts.push(`aws = ${FAKE_AWS}`);
	} else if (s.secretKind === 'pem') {
		parts.push(FAKE_PEM);
	} else if (s.secretKind === 'placeholder') {
		parts.push('api_key = "YOUR_API_KEY_EXAMPLE_PLACEHOLDER_123456"');
	}
	return parts.join('\n');
}

function expectedGateAllowed(s) {
	if (HELD_BACK.includes(s.frontmatter)) return false;
	if (s.requirePublish && s.frontmatter !== 'publish-true') return false;
	return true;
}

/** Permanent approvals as the dialog stores them. Only one for this credential, repository and kind of upload counts. */
function approvedKeys(s, text) {
	const entries = new Map();
	const store = { getSecret: (id) => entries.get(id) ?? null, setSecret: (id, value) => entries.set(id, value) };
	const shown =
		s.approval === 'none'
			? []
			: s.approval === 'other-credential'
				? scanForSecrets('notes/sample.md', text.replace(/1234567890|(PRIVATE KEY-----)/g, '$10987654321'), [])
				: scanForSecrets('notes/sample.md', text, []);
	approveSecrets(
		store,
		s.approval === 'other-target' ? 'target-2' : 'target-1',
		s.approval === 'encrypted-only',
		shown.map((finding) => finding.approvalKey),
	);
	return readApprovedSecrets(store, 'target-1', false);
}

const REAL_SECRETS = ['github-pat', 'aws-key', 'pem'];

function evaluatePrivacy(s) {
	if (s.evaluated) {
		throw new Error('privacy state already evaluated');
	}
	const content = buildNote(s);
	const gate = evaluatePrivacyGate('notes/sample.md', content, {
		enabled: true,
		secretScanEnabled: true,
		requirePublishFrontmatter: s.requirePublish,
		excludeFrontmatterKey: 'sync',
		stripPrivateBlocks: true,
		allowedRuleIds: [],
	});
	const findings = gate.allowed ? scanForSecrets('notes/sample.md', gate.transformedContent, [], approvedKeys(s, gate.transformedContent)) : [];
	const leakedPrivateText = gate.allowed && gate.transformedContent.includes('TOP_SECRET_INTERNAL_NOTE');
	const leakedRawSecret = findings.some((f) => f.redactedPreview.includes(FAKE_GITHUB) || f.redactedPreview.includes(FAKE_AWS));
	return {
		...s,
		evaluated: true,
		gateAllowed: gate.allowed,
		strippedCount: gate.strippedBlockCount,
		secretDetected: findings.length > 0,
		leakedPrivateText,
		leakedRawSecret,
	};
}

const initStates = [];
for (const frontmatter of ['none', 'publish-true', 'private-false', ...HELD_BACK]) {
	for (const hasPrivateBlock of [false, true]) {
		for (const secretKind of ['none', 'github-pat', 'aws-key', 'pem', 'placeholder']) {
			for (const requirePublish of [false, true]) {
				for (const approval of ['none', 'same', 'other-credential', 'other-target', 'encrypted-only']) {
					initStates.push({
						evaluated: false,
						frontmatter,
						hasPrivateBlock,
						secretKind,
						requirePublish,
						approval,
						gateAllowed: false,
						strippedCount: 0,
						secretDetected: false,
						leakedPrivateText: false,
						leakedRawSecret: false,
					});
				}
			}
		}
	}
}

runPropertyModel({
	name: 'gitweave privacy gate and secret scanner',
	assumptions: [
		'Covers representative synthetic GitHub PAT, AWS key, PEM header, and placeholder control values',
		'A permanent approval was given for this finding, for another credential, for another target, or for encrypted uploads',
		'Evaluates all combinations of frontmatter rules, private blocks, and requirePublishFrontmatter',
	],
	refuses: 'throw',
	init: () => initStates,
	terminal: (s) => s.evaluated,
	actions: [
		{
			name: 'evaluatePrivacy',
			pre: (s) => !s.evaluated,
			apply: evaluatePrivacy,
			post: [
				(_b, a) => a.evaluated === true || 'evaluated must become true',
				(b, a) => a.gateAllowed === expectedGateAllowed(b) || 'gateAllowed mismatch',
				(b, a) => a.strippedCount === (expectedGateAllowed(b) && b.hasPrivateBlock ? 1 : 0) || 'strippedCount mismatch',
				(b, a) => {
					const expectSecret = expectedGateAllowed(b) && REAL_SECRETS.includes(b.secretKind) && b.approval !== 'same';
					return a.secretDetected === expectSecret || 'secretDetected mismatch';
				},
				(_b, a) => a.leakedPrivateText === false || 'private block text leaked',
				(_b, a) => a.leakedRawSecret === false || 'raw secret leaked into preview',
			],
		},
	],
	invariants: [
		{
			name: 'excluded-notes-blocked',
			holds: (s) => !s.evaluated || !HELD_BACK.includes(s.frontmatter) || s.gateAllowed === false,
		},
		{
			name: 'private-blocks-never-leak',
			holds: (s) => !s.evaluated || !s.leakedPrivateText,
		},
		{
			name: 'real-secrets-flagged-unless-approved',
			holds: (s) => {
				if (!s.evaluated || !s.gateAllowed) return true;
				if (REAL_SECRETS.includes(s.secretKind) && s.approval !== 'same') {
					return s.secretDetected === true || `missed ${s.secretKind} with approval ${s.approval}`;
				}
				return s.secretDetected === false || `false positive on ${s.secretKind}`;
			},
		},
		{
			name: 'previews-always-redacted',
			holds: (s) => !s.evaluated || !s.leakedRawSecret,
		},
	],
	liveness: [
		{
			name: 'every-note-evaluated',
			from: (s) => !s.evaluated,
			to: (s) => s.evaluated,
		},
	],
});
