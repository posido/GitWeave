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

function detectFenceLine(trimmed: string): { char: '`' | '~'; length: number; info: string } | null {
	const match = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
	if (!match) {
		return null;
	}
	const marker = match[1] ?? '';
	const char = marker[0] === '~' ? '~' : '`';
	return {
		char,
		length: marker.length,
		info: (match[2] ?? '').trim(),
	};
}

/**
 * Splits Markdown into fenced-code and plain-text segments respecting exact fence
 * length (>= 3) and empty closing info strings, then strips all HTML and Obsidian
 * private blocks outside code fences.
 */
export function stripPrivateBlocks(content: string): { text: string; count: number } {
	const normalized = content.replace(/\r\n/g, '\n');
	const lines = normalized.split('\n');
	const segments: Array<{ isCode: boolean; text: string }> = [];
	let buffer: string[] = [];
	let fence: FenceState | null = null;

	const flush = (isCode: boolean): void => {
		if (buffer.length > 0) {
			segments.push({ isCode, text: buffer.join('\n') });
			buffer = [];
		}
	};

	for (const line of lines) {
		const trimmed = line.trim();
		const parsedFence = detectFenceLine(trimmed);
		if (!fence && parsedFence) {
			flush(false);
			fence = { char: parsedFence.char, length: parsedFence.length };
			buffer.push(line);
			continue;
		}
		if (fence) {
			buffer.push(line);
			if (parsedFence && parsedFence.char === fence.char && parsedFence.length >= fence.length && parsedFence.info === '') {
				flush(true);
				fence = null;
			}
			continue;
		}
		buffer.push(line);
	}
	flush(fence !== null);

	let strippedCount = 0;
	const htmlBlockRegex = /<!--\s*gitweave:private\s*-->[\s\S]*?<!--\s*\/gitweave:private\s*-->/gi;
	const obsidianBlockRegex = /%%private\b[\s\S]*?%%/gi;

	const processed = segments.map((seg) => {
		if (seg.isCode) {
			return seg.text;
		}
		let chunk = seg.text;
		chunk = chunk.replace(htmlBlockRegex, () => {
			strippedCount += 1;
			return '';
		});
		chunk = chunk.replace(obsidianBlockRegex, () => {
			strippedCount += 1;
			return '';
		});
		// Collapse triple+ blank lines left behind by stripped block lines cleanly.
		chunk = chunk.replace(/\n{3,}/g, '\n\n');
		return chunk;
	});

	return { text: processed.join('\n'), count: strippedCount };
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
