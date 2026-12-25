import type { SecretFinding } from '../types';
import { hashTextDual32Hex } from '../util/encoding';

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
		id: 'npm-token',
		label: 'npm access token',
		regex: /\bnpm_[A-Za-z0-9]{36}\b/g,
	},
	{
		id: 'huggingface-token',
		label: 'Hugging Face access token',
		regex: /\bhf_[A-Za-z0-9]{34,}\b/g,
	},
	{
		id: 'sendgrid-key',
		label: 'SendGrid API key',
		regex: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{30,}\b/g,
	},
	{
		id: 'jwt-token',
		label: 'JSON Web Token',
		regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{16,}\b/g,
	},
	{
		id: 'private-key-pem',
		label: 'Private key header',
		regex: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY(?: BLOCK)?-----/g,
	},
	{
		id: 'generic-secret-assignment',
		label: 'Inline credential assignment',
		regex: /(?:^|[^A-Za-z0-9])(?:[A-Za-z0-9_.-]{0,48}?(?:api[_-]?key|secret[_-]?key|access[_-]?token|private[_-]?key|client[_-]?secret|auth[_-]?token|db[_-]?password|password|passwd|secret[_-]?access[_-]?key))["']?\s*[:=]\s*["']?([A-Za-z0-9_/+=-]{20,})["']?/gi,
		checkValueEntropy: true,
	},
];

const MAX_SCAN_WINDOW = 16_384;
// Longer than common JSON Web Tokens, so one is always seen whole by at least one window.
const SCAN_WINDOW_OVERLAP = 8192;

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
	if (/^(?:x+|0+)$/.test(lower)) {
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

/**
 * Gives findings the line numbers of the note itself. The scanned text can lack private blocks and frontmatter,
 * so its lines are looked up in the note one after another.
 */
export function withOriginalLines<T extends { line: number }>(
	findings: readonly T[],
	original: string,
	scanned: string,
): T[] {
	if (findings.length === 0 || original === scanned) {
		return [...findings];
	}
	const originalLines = original.split(/\r?\n/);
	// Private blocks were not scanned, so an equal line inside one is not the finding.
	let blockEnd = '';
	const isPrivate = originalLines.map((line) => {
		if (blockEnd) {
			blockEnd = line.includes(blockEnd) ? '' : blockEnd;
			return true;
		}
		const start = /%%private\b|<!--\s*gitweave:private\s*-->/.exec(line);
		if (start) {
			const end = start[0].startsWith('%') ? '%%' : '/gitweave:private';
			blockEnd = line.includes(end, start.index + start[0].length) ? '' : end;
		}
		return start !== null && blockEnd !== '';
	});
	const scannedLines = scanned.split(/\r?\n/);
	/** 0-based line in the note, or -1 for a line that was rewritten or only partly removed. */
	const exact: number[] = [];
	let next = 0;
	for (const line of scannedLines) {
		const isMatch = (candidate: string, index: number): boolean => index >= next && candidate === line;
		const visible = originalLines.findIndex((candidate, index) => isMatch(candidate, index) && !isPrivate[index]);
		const found = visible === -1 ? originalLines.findIndex(isMatch) : visible;
		exact.push(found);
		next = found === -1 ? next : found + 1;
	}
	const lineOf = (index: number): number => {
		const known = exact[index];
		if (known === undefined || known !== -1) {
			return (known ?? index) + 1;
		}
		// Of the lines between its known neighbors, a rewritten line comes from the most similar one.
		const from = Math.max(-1, ...exact.slice(0, index)) + 1;
		const to = exact.slice(index + 1).find((line) => line !== -1) ?? originalLines.length;
		let best = Math.min(from, originalLines.length - 1);
		let bestScore = -1;
		for (let i = from; i < to; i += 1) {
			const score = isPrivate[i] ? 0 : commonEnds(originalLines[i] ?? '', scannedLines[index] ?? '');
			if (score > bestScore) {
				best = i;
				bestScore = score;
			}
		}
		return best + 1;
	};
	return findings.map((finding) => ({ ...finding, line: lineOf(finding.line - 1) }));
}

/** Number of equal characters at the start and the end of both texts. */
function commonEnds(a: string, b: string): number {
	const max = Math.min(a.length, b.length);
	let start = 0;
	while (start < max && a[start] === b[start]) {
		start += 1;
	}
	let end = 0;
	while (end < max - start && a[a.length - 1 - end] === b[b.length - 1 - end]) {
		end += 1;
	}
	return start + end;
}

const MAX_APPROVED_LENGTH = 4096;

/**
 * What a permanent approval covers. Rules often match only the first part of a credential, so this takes everything
 * up to the next space or quote. For private keys they match only the header, which all keys share, so this takes the
 * key as well. Returns `null` for text without an end, which cannot be approved for good.
 */
function approvedText(ruleId: string, lines: readonly string[], lineIdx: number, start: number): string | null {
	const firstLine = (lines[lineIdx] ?? '').slice(start);
	if (ruleId !== 'private-key-pem') {
		const text = /^[^\s"'`]*/.exec(firstLine.slice(0, MAX_APPROVED_LENGTH + 1))?.[0] ?? '';
		return text.length > MAX_APPROVED_LENGTH ? null : text;
	}
	const text = [firstLine];
	for (let i = lineIdx + 1; !text.at(-1)?.includes('-----END') && i < lines.length; i += 1) {
		const line = lines[i] ?? '';
		if (line.includes('-----BEGIN')) {
			break;
		}
		text.push(line);
	}
	return text.join('\n');
}

export function scanForSecrets(
	path: string,
	content: string,
	allowedRuleIds: readonly string[] = [],
	approvedKeys?: ReadonlySet<string>,
): SecretFinding[] {
	const allowed = new Set(allowedRuleIds);
	const findings: SecretFinding[] = [];
	const lines = content.split(/\r?\n/);

	for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
		const line = lines[lineIdx] ?? '';
		if (!line || line.includes('gitweave-allow-secret')) {
			continue;
		}

		const matchedOnLine = new Set<string>();
		let hasKeyHeader = false;
		const step = MAX_SCAN_WINDOW - SCAN_WINDOW_OVERLAP;

		for (let offset = 0; offset < line.length; offset += step) {
			const windowText = line.length > MAX_SCAN_WINDOW ? line.slice(offset, offset + MAX_SCAN_WINDOW) : line;
			for (const rule of SECRET_RULES) {
				if (allowed.has(rule.id)) {
					continue;
				}
				const matcher = new RegExp(rule.regex.source, rule.regex.flags);
				let match = matcher.exec(windowText);
				while (match !== null) {
					// A match cut off by the window end that starts in the overlap is seen whole by the next window.
					if (
						offset + MAX_SCAN_WINDOW < line.length &&
						match.index >= step &&
						match.index + match[0].length === windowText.length
					) {
						match = matcher.exec(windowText);
						continue;
					}
					const rawCandidate = (match[1] ?? match[0]).trim();
					if (rule.checkValueEntropy) {
						if (isPlaceholderValue(rawCandidate) || shannonEntropy(rawCandidate) < 3.3) {
							match = matcher.exec(windowText);
							continue;
						}
					}
					if (rule.id === 'private-key-pem') {
						// The finding for the first header already covers the rest of the line.
						if (hasKeyHeader) {
							break;
						}
						hasKeyHeader = true;
					}
					const start = offset + match.index + match[0].indexOf(rawCandidate);
					const approved = approvedText(rule.id, lines, lineIdx, start);
					const credential = approved ?? rawCandidate;
					if (!matchedOnLine.has(credential)) {
						matchedOnLine.add(credential);
						const approvalKey =
							approved === null ? undefined : hashTextDual32Hex(`${path}\0${rule.id}\0${approved}`);
						if (approvalKey === undefined || !approvedKeys?.has(approvalKey)) {
							findings.push({
								path,
								line: lineIdx + 1,
								ruleId: rule.id,
								ruleLabel: rule.label,
								redactedPreview: redactSecret(rawCandidate),
								approvalKey,
							});
						}
					}
					match = matcher.exec(windowText);
				}
			}
			if (offset + MAX_SCAN_WINDOW >= line.length) {
				break;
			}
		}
	}

	return findings;
}
