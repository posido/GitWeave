import type { SecretFinding } from '../types';

interface SecretRule {
	id: string;
	label: string;
	regex: RegExp;
	checkValueEntropy?: boolean;
}

const SECRET_RULES: readonly SecretRule[] = [
	{
		id: 'github-pat',
		label: 'GitHub personal access token',
		regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
	},
	{
		id: 'github-fine-grained-pat',
		label: 'GitHub fine-grained token',
		regex: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
	},
	{
		id: 'gitlab-pat',
		label: 'GitLab access token',
		regex: /\b(?:glpat|glrt|gloas|gldt)-[A-Za-z0-9_-]{20,}\b/g,
	},
	{
		id: 'anthropic-key',
		label: 'Anthropic API key',
		regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
	},
	{
		id: 'openai-key',
		label: 'OpenAI API key',
		regex: /\bsk-(?!ant-)(?:proj-)?[A-Za-z0-9_-]{32,}\b/g,
	},
	{
		id: 'stripe-live-key',
		label: 'Stripe live key',
		regex: /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}\b/g,
	},
	{
		id: 'aws-access-key',
		label: 'AWS access key ID',
		regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
	},
	{
		id: 'google-api-key',
		label: 'Google API key',
		regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
	},
	{
		id: 'slack-token',
		label: 'Slack token',
		regex: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g,
	},
	{
		id: 'private-key-pem',
		label: 'Private key header',
		regex: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----/g,
	},
	{
		id: 'generic-secret-assignment',
		label: 'Inline credential assignment',
		regex: /(?:^|[^A-Za-z0-9])(?:[A-Za-z0-9_.-]*?(?:api[_-]?key|secret[_-]?key|access[_-]?token|private[_-]?key|client[_-]?secret|auth[_-]?token|db[_-]?password|secret[_-]?access[_-]?key))["']?\s*[:=]\s*["']?([A-Za-z0-9_/+=-]{20,})["']?/gi,
		checkValueEntropy: true,
	},
];

const PLACEHOLDER_EXACT = new Set([
	'example',
	'placeholder',
	'your_api_key',
	'your-api-key',
	'replace_me',
	'replace-me',
	'changeme',
	'dummy',
	'sample',
	'redacted',
]);

const PLACEHOLDER_DELIMITED_WORDS = new Set([
	'example',
	'placeholder',
	'changeme',
	'dummy',
	'sample',
	'redacted',
]);

function shannonEntropy(input: string): number {
	if (input.length === 0) {
		return 0;
	}
	const counts = new Map<string, number>();
	for (const ch of input) {
		counts.set(ch, (counts.get(ch) ?? 0) + 1);
	}
	let entropy = 0;
	for (const count of counts.values()) {
		const p = count / input.length;
		entropy -= p * Math.log2(p);
	}
	return entropy;
}

function isPlaceholderValue(value: string): boolean {
	const lower = value.toLowerCase();
	if (PLACEHOLDER_EXACT.has(lower)) {
		return true;
	}
	if (/^(?:x+|0+|\*+|\.+)$/.test(lower)) {
		return true;
	}
	// Match whole delimited segments (e.g. YOUR_API_KEY_EXAMPLE_PLACEHOLDER_123) without skipping real secrets containing substrings.
	const parts = lower.split(/[^a-z0-9]+/).filter((part) => part.length > 0);
	if (parts.length <= 1) {
		return false;
	}
	for (const part of parts) {
		if (PLACEHOLDER_DELIMITED_WORDS.has(part) || /^x{6,}$/.test(part)) {
			return true;
		}
	}
	const joined = parts.join('_');
	return joined.includes('your_api_key') || joined.includes('replace_me');
}

export function redactSecret(rawValue: string): string {
	const trimmed = rawValue.trim();
	if (trimmed.startsWith('-----BEGIN')) {
		return '-----BEGIN ***PRIVATE KEY***-----';
	}
	if (trimmed.length <= 8) {
		return '***';
	}
	const head = trimmed.slice(0, 4);
	const tail = trimmed.slice(-2);
	return `${head}***${tail}`;
}

export function scanForSecrets(
	path: string,
	content: string,
	allowedRuleIds: readonly string[] = [],
): SecretFinding[] {
	const allowed = new Set(allowedRuleIds);
	const findings: SecretFinding[] = [];
	const lines = content.split(/\r?\n/);

	for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
		const line = lines[lineIdx] ?? '';
		if (!line || line.includes('gitweave-allow-secret')) {
			continue;
		}

		const matchedCandidatesOnLine = new Set<string>();

		for (const rule of SECRET_RULES) {
			if (allowed.has(rule.id)) {
				continue;
			}
			const matcher = new RegExp(rule.regex.source, rule.regex.flags);
			let match = matcher.exec(line);
			while (match !== null) {
				const rawCandidate = (match[1] ?? match[0]).trim();
				if (rule.checkValueEntropy) {
					if (
						isPlaceholderValue(rawCandidate) ||
						shannonEntropy(rawCandidate) < 3.3 ||
						matchedCandidatesOnLine.has(rawCandidate)
					) {
						match = matcher.exec(line);
						continue;
					}
				}
				matchedCandidatesOnLine.add(rawCandidate);
				findings.push({
					path,
					line: lineIdx + 1,
					ruleId: rule.id,
					ruleLabel: rule.label,
					redactedPreview: redactSecret(rawCandidate),
				});
				match = matcher.exec(line);
			}
		}
	}

	return findings;
}
