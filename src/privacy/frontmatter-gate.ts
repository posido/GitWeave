import type { PrivacyGateConfig } from '../types';

export interface PrivacyGateResult {
	allowed: boolean;
	reason?: string;
	transformedContent: string;
	strippedBlockCount: number;
}

export interface ParsedFrontmatter {
	properties: Record<string, string | boolean>;
	bodyStartIndex: number;
}

function stripInlineYamlComment(rawVal: string): string {
	const trimmed = rawVal.trim();
	if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
		const quote = trimmed[0];
		const endQuote = trimmed.indexOf(quote ?? '"', 1);
		if (endQuote !== -1) {
			return trimmed.slice(1, endQuote).trim();
		}
		return trimmed.slice(1).trim();
	}
	const hashIdx = trimmed.indexOf('#');
	if (hashIdx !== -1 && (hashIdx === 0 || /\s/.test(trimmed[hashIdx - 1] ?? ''))) {
		return trimmed.slice(0, hashIdx).trim();
	}
	return trimmed;
}

export function parseFrontmatter(content: string): ParsedFrontmatter {
	const withoutBom = content.startsWith('\uFEFF') ? content.slice(1) : content;
	const normalized = withoutBom.replace(/\r\n/g, '\n');
	const openMatch = /^---[ \t]*\n/.exec(normalized);
	if (!openMatch) {
		return { properties: {}, bodyStartIndex: 0 };
	}

	const afterOpen = openMatch[0].length;
	const closeMatch = /\n(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(normalized.slice(afterOpen));
	if (!closeMatch || closeMatch.index === undefined) {
		return { properties: {}, bodyStartIndex: 0 };
	}

	const yamlBlock = normalized.slice(afterOpen, afterOpen + closeMatch.index);
	const properties: Record<string, string | boolean> = {};
	for (const line of yamlBlock.split('\n')) {
		// Parse only top-level unindented keys so nested YAML maps never override top-level gates.
		if (!line || /^[ \t]/.test(line)) {
			continue;
		}
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith('#')) {
			continue;
		}
		const colonIdx = trimmed.indexOf(':');
		if (colonIdx <= 0) {
			continue;
		}
		const key = trimmed.slice(0, colonIdx).trim().toLowerCase();
		const cleaned = stripInlineYamlComment(trimmed.slice(colonIdx + 1));
		const lower = cleaned.toLowerCase();
		if (lower === 'true') {
			properties[key] = true;
		} else if (lower === 'false') {
			properties[key] = false;
		} else {
			properties[key] = cleaned;
		}
	}

	return {
		properties,
		bodyStartIndex: afterOpen + closeMatch.index + closeMatch[0].length,
	};
}

interface FenceState {
	char: '`' | '~';
	length: number;
}

type PrivateBlockMode = 'none' | 'obsidian' | 'html';

const HTML_OPEN_RE = /^<!--\s*gitweave:private\s*-->/i;
const HTML_CLOSE_RE = /<!--\s*\/gitweave:private\s*-->/i;
const OBSIDIAN_OPEN_RE = /^%%private\b/i;

function detectOpeningFence(line: string): FenceState | null {
	const match = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
	if (!match) {
		return null;
	}
	const marker = match[1] ?? '';
	const rest = match[2] ?? '';
	const char = marker[0] === '~' ? '~' : '`';
	// Per CommonMark, a backtick code fence info string cannot contain backticks (inline code span).
	if (char === '`' && rest.includes('`')) {
		return null;
	}
	return { char, length: marker.length };
}

function isClosingFence(line: string, fence: FenceState): boolean {
	const match = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
	if (!match) {
		return false;
	}
	const marker = match[1] ?? '';
	const char = marker[0] === '~' ? '~' : '`';
	return char === fence.char && marker.length >= fence.length;
}

/**
 * Single-pass line-based state machine that tracks fenced code blocks outside
 * private regions, ignores fences inside private regions, detects unclosed
 * private blocks, and preserves original bytes untouched when nothing is stripped.
 */
export function stripPrivateBlocks(content: string): { text: string; count: number; unclosed: boolean } {
	const hasCrlf = content.includes('\r\n');
	const normalized = hasCrlf ? content.replace(/\r\n/g, '\n') : content;
	const lines = normalized.split('\n');

	let fence: FenceState | null = null;
	let privateMode: PrivateBlockMode = 'none';
	let strippedCount = 0;
	const outLines: string[] = [];

	for (const line of lines) {
		if (privateMode === 'none') {
			if (fence !== null) {
				outLines.push(line);
				if (isClosingFence(line, fence)) {
					fence = null;
				}
				continue;
			}
			const openedFence = detectOpeningFence(line);
			if (openedFence) {
				fence = openedFence;
				outLines.push(line);
				continue;
			}
		}

		let pos = 0;
		let kept = '';
		let touched = privateMode !== 'none';

		while (pos < line.length) {
			if (privateMode === 'none') {
				if (line[pos] === '`') {
					let tickEnd = pos;
					while (tickEnd < line.length && line[tickEnd] === '`') {
						tickEnd += 1;
					}
					const tickRun = line.slice(pos, tickEnd);
					let searchFrom = tickEnd;
					let closedEnd = -1;
					while (searchFrom < line.length) {
						const idx = line.indexOf(tickRun, searchFrom);
						if (idx === -1) {
							break;
						}
						const beforeOk = idx === 0 || line[idx - 1] !== '`';
						const afterIdx = idx + tickRun.length;
						const afterOk = afterIdx >= line.length || line[afterIdx] !== '`';
						if (beforeOk && afterOk) {
							closedEnd = afterIdx;
							break;
						}
						searchFrom = idx + 1;
					}
					if (closedEnd !== -1) {
						kept += line.slice(pos, closedEnd);
						pos = closedEnd;
					} else {
						kept += tickRun;
						pos = tickEnd;
					}
					continue;
				}

				const slice = line.slice(pos);
				const htmlOpen = HTML_OPEN_RE.exec(slice);
				if (htmlOpen) {
					privateMode = 'html';
					touched = true;
					pos += htmlOpen[0].length;
					continue;
				}
				const obsOpen = OBSIDIAN_OPEN_RE.exec(slice);
				if (obsOpen) {
					privateMode = 'obsidian';
					touched = true;
					pos += obsOpen[0].length;
					continue;
				}

				kept += line[pos] ?? '';
				pos += 1;
				continue;
			}

			if (privateMode === 'html') {
				const slice = line.slice(pos);
				const closeMatch = HTML_CLOSE_RE.exec(slice);
				if (closeMatch && closeMatch.index !== undefined) {
					pos += closeMatch.index + closeMatch[0].length;
					privateMode = 'none';
					strippedCount += 1;
					touched = true;
				} else {
					pos = line.length;
				}
				continue;
			}

			// privateMode === 'obsidian'
			const closeIdx = line.indexOf('%%', pos);
			if (closeIdx !== -1) {
				pos = closeIdx + 2;
				privateMode = 'none';
				strippedCount += 1;
				touched = true;
			} else {
				pos = line.length;
			}
		}

		if (!touched || kept.trim().length > 0 || (privateMode === 'none' && line.trim().length === 0)) {
			outLines.push(kept);
		}
	}

	if (privateMode !== 'none') {
		return { text: content, count: strippedCount, unclosed: true };
	}

	if (strippedCount === 0) {
		return { text: content, count: 0, unclosed: false };
	}

	const collapsed = outLines.join('\n').replace(/\n{3,}/g, '\n\n');
	return {
		text: hasCrlf ? collapsed.replace(/\n/g, '\r\n') : collapsed,
		count: strippedCount,
		unclosed: false,
	};
}

export function evaluatePrivacyGate(
	path: string,
	content: string,
	config: PrivacyGateConfig,
): PrivacyGateResult {
	if (!config.enabled) {
		return {
			allowed: true,
			transformedContent: content,
			strippedBlockCount: 0,
		};
	}

	const isMarkdown = path.toLowerCase().endsWith('.md');
	if (!isMarkdown) {
		return {
			allowed: true,
			transformedContent: content,
			strippedBlockCount: 0,
		};
	}

	const { properties } = parseFrontmatter(content);
	const excludeKey = config.excludeFrontmatterKey.trim().toLowerCase() || 'sync';

	if (properties[excludeKey] === false || properties[excludeKey] === 'false' || properties[excludeKey] === 'exclude') {
		return {
			allowed: false,
			reason: `Excluded by frontmatter "${excludeKey}: false"`,
			transformedContent: content,
			strippedBlockCount: 0,
		};
	}

	if (properties.private === true) {
		return {
			allowed: false,
			reason: 'Excluded by frontmatter "private: true"',
			transformedContent: content,
			strippedBlockCount: 0,
		};
	}

	if (config.requirePublishFrontmatter && properties.publish !== true) {
		return {
			allowed: false,
			reason: 'Skipped because frontmatter "publish: true" is required',
			transformedContent: content,
			strippedBlockCount: 0,
		};
	}

	if (config.stripPrivateBlocks) {
		const stripped = stripPrivateBlocks(content);
		if (stripped.unclosed) {
			return {
				allowed: false,
				reason: 'Unclosed private block marker detected',
				transformedContent: content,
				strippedBlockCount: 0,
			};
		}
		return {
			allowed: true,
			transformedContent: stripped.text,
			strippedBlockCount: stripped.count,
		};
	}

	return {
		allowed: true,
		transformedContent: content,
		strippedBlockCount: 0,
	};
}
