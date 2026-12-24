import type { TransformProfile } from '../types';
import { getParentDirectory, joinPosixPath, normalizePosixPath } from '../util/paths';

export interface MarkdownTransformOptions {
	profile: TransformProfile;
	noteRelativePath: string;
	assetRemoteDir: string;
	stripComments?: boolean;
}

export interface MarkdownTransformResult {
	content: string;
	rewrittenLinks: number;
	rewrittenEmbeds: number;
	referencedAssets: string[];
}

const IMAGE_EXTENSIONS = new Set([
	'png',
	'jpg',
	'jpeg',
	'gif',
	'webp',
	'svg',
	'avif',
	'bmp',
	'pdf',
]);

function encodeUriPath(posixPath: string): string {
	return posixPath
		.split('/')
		.map((segment) => encodeURIComponent(segment))
		.join('/');
}

function safeDecodeUri(uri: string): string {
	try {
		return decodeURIComponent(uri);
	} catch {
		return uri;
	}
}

function relativePathBetween(fromFile: string, toFile: string): string {
	const fromDir = getParentDirectory(fromFile);
	const fromParts = fromDir ? fromDir.split('/') : [];
	const toParts = normalizePosixPath(toFile).split('/');

	let common = 0;
	while (common < fromParts.length && common < toParts.length - 1 && fromParts[common] === toParts[common]) {
		common += 1;
	}

	const upCount = fromParts.length - common;
	const relParts: string[] = [];
	for (let i = 0; i < upCount; i += 1) {
		relParts.push('..');
	}
	for (let i = common; i < toParts.length; i += 1) {
		const part = toParts[i];
		if (part !== undefined) {
			relParts.push(part);
		}
	}
	return relParts.join('/');
}

function slugifyHeading(heading: string): string {
	return heading
		.trim()
		.toLowerCase()
		.replace(/[^\w\s-]/g, '')
		.replace(/\s+/g, '-');
}

function isAssetTarget(target: string): boolean {
	const clean = target.split('#')[0] ?? target;
	const dotIndex = clean.lastIndexOf('.');
	if (dotIndex === -1) {
		return false;
	}
	const ext = clean.slice(dotIndex + 1).toLowerCase();
	return IMAGE_EXTENSIONS.has(ext);
}

interface FenceState {
	char: '`' | '~';
	length: number;
}

function parseFence(trimmed: string): { char: '`' | '~'; length: number; info: string } | null {
	const match = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
	if (!match) {
		return null;
	}
	const marker = match[1] ?? '';
	return {
		char: marker[0] === '~' ? '~' : '`',
		length: marker.length,
		info: (match[2] ?? '').trim(),
	};
}

function mapOutsideInlineCode(line: string, transformPlain: (chunk: string) => string): string {
	const segments: string[] = [];
	let i = 0;
	let plainStart = 0;

	while (i < line.length) {
		if (line[i] === '`') {
			let tickCount = 0;
			while (i + tickCount < line.length && line[i + tickCount] === '`') {
				tickCount += 1;
			}
			const fence = '`'.repeat(tickCount);
			const closeIdx = line.indexOf(fence, i + tickCount);
			if (closeIdx !== -1) {
				if (i > plainStart) {
					segments.push(transformPlain(line.slice(plainStart, i)));
				}
				segments.push(line.slice(i, closeIdx + tickCount));
				i = closeIdx + tickCount;
				plainStart = i;
				continue;
			}
		}
		i += 1;
	}

	if (plainStart < line.length) {
		segments.push(transformPlain(line.slice(plainStart)));
	}
	return segments.join('');
}

function transformInlineLine(
	rawLine: string,
	options: MarkdownTransformOptions,
	stats: { links: number; embeds: number; assets: Set<string> },
): string {
	// Convert Obsidian callouts at full-line level before inline-code splitting so titles containing `code` stay intact.
	let line = rawLine;
	if (options.profile === 'github-commonmark') {
		line = line.replace(
			/^(\s*>\s*)\[!(note|tip|important|warning|caution)\](.*)$/i,
			(_m, prefix: string, kind: string, rest: string) => {
				const upper = kind.toUpperCase();
				const trimmedRest = rest.trim();
				return trimmedRest ? `${prefix}[!${upper}]\n${prefix}**${trimmedRest}**` : `${prefix}[!${upper}]`;
			},
		);
	}

	return mapOutsideInlineCode(line, (chunk) => {
		let result = chunk;

		if (options.stripComments !== false) {
			result = result.replace(/%%[\s\S]*?%%/g, '');
		}

		// Transform embeds ![[target|alt]] first.
		result = result.replace(/!\[\[([^\]]+)\]\]/g, (_match, rawInner: string) => {
			const parts = rawInner.split('|');
			const rawTarget = (parts[0] ?? '').trim();
			const rawAlt = (parts[1] ?? '').trim();
			if (!rawTarget) {
				return _match;
			}
			stats.embeds += 1;

			if (isAssetTarget(rawTarget)) {
				const cleanTarget = normalizePosixPath(rawTarget);
				const fileName = cleanTarget.includes('/') ? cleanTarget.slice(cleanTarget.lastIndexOf('/') + 1) : cleanTarget;
				// Preserve explicit vault subfolder paths so uploaded files match links; route bare filenames under assetRemoteDir.
				const remoteAssetPath = cleanTarget.includes('/')
					? cleanTarget
					: joinPosixPath(options.assetRemoteDir, fileName);
				stats.assets.add(cleanTarget);
				const relUrl = encodeUriPath(relativePathBetween(options.noteRelativePath, remoteAssetPath));
				const alt = rawAlt && !/^\d+(?:x\d+)?$/.test(rawAlt) ? rawAlt : fileName;
				return `![${alt}](${relUrl})`;
			}

			const [notePathPart, headingPart] = rawTarget.split('#');
			const noteTarget = normalizePosixPath(notePathPart ?? '');
			const withExt = noteTarget.toLowerCase().endsWith('.md') ? noteTarget : `${noteTarget}.md`;
			const relUrl = encodeUriPath(relativePathBetween(options.noteRelativePath, withExt));
			const anchor = headingPart ? `#${slugifyHeading(headingPart)}` : '';
			const label = rawAlt || noteTarget;
			return `[${label}](${relUrl}${anchor})`;
		});

		// Transform wikilinks [[target|alias]].
		result = result.replace(/\[\[([^\]]+)\]\]/g, (_match, rawInner: string) => {
			const parts = rawInner.split('|');
			const rawTarget = (parts[0] ?? '').trim();
			const rawAlias = (parts[1] ?? '').trim();
			if (!rawTarget) {
				return _match;
			}
			stats.links += 1;

			const [notePathPart, headingPart] = rawTarget.split('#');
			const cleanNote = normalizePosixPath(notePathPart ?? '');
			const anchor = headingPart ? `#${slugifyHeading(headingPart)}` : '';

			if (!cleanNote && headingPart) {
				const label = rawAlias || headingPart;
				return `[${label}](${anchor})`;
			}

			const withExt =
				cleanNote.toLowerCase().endsWith('.md') || isAssetTarget(cleanNote)
					? cleanNote
					: `${cleanNote}.md`;
			const relUrl = encodeUriPath(relativePathBetween(options.noteRelativePath, withExt));
			const defaultLabel = cleanNote.includes('/') ? cleanNote.slice(cleanNote.lastIndexOf('/') + 1) : cleanNote;
			const label = rawAlias || defaultLabel;
			return `[${label}](${relUrl}${anchor})`;
		});

		return result;
	});
}

export function transformMarkdownOutbound(
	content: string,
	options: MarkdownTransformOptions,
): MarkdownTransformResult {
	if (options.profile === 'none' || !options.noteRelativePath.toLowerCase().endsWith('.md')) {
		return {
			content,
			rewrittenLinks: 0,
			rewrittenEmbeds: 0,
			referencedAssets: [],
		};
	}

	const stats = {
		links: 0,
		embeds: 0,
		assets: new Set<string>(),
	};

	const normalized = content.replace(/\r\n/g, '\n');
	const lines = normalized.split('\n');
	const outLines: string[] = [];
	let fence: FenceState | null = null;
	let inFrontmatter = false;
	let inMultilineComment = false;

	for (let idx = 0; idx < lines.length; idx += 1) {
		const line = lines[idx] ?? '';
		const trimmed = line.trim();

		if (idx === 0 && trimmed === '---') {
			inFrontmatter = true;
			outLines.push(line);
			continue;
		}
		if (inFrontmatter) {
			outLines.push(line);
			if (trimmed === '---' || trimmed === '...') {
				inFrontmatter = false;
			}
			continue;
		}

		const parsedFence = parseFence(trimmed);
		if (!fence && !inMultilineComment && parsedFence) {
			fence = { char: parsedFence.char, length: parsedFence.length };
			outLines.push(line);
			continue;
		}
		if (fence) {
			outLines.push(line);
			if (parsedFence && parsedFence.char === fence.char && parsedFence.length >= fence.length && parsedFence.info === '') {
				fence = null;
			}
			continue;
		}

		if (inMultilineComment) {
			const endIdx = line.indexOf('%%');
			if (endIdx !== -1) {
				inMultilineComment = false;
				const remainder = line.slice(endIdx + 2);
				if (remainder.trim().length > 0) {
					outLines.push(transformInlineLine(remainder, options, stats));
				}
			}
			continue;
		}

		const transformed = transformInlineLine(line, options, stats);
		if (options.stripComments !== false) {
			const unclosedCommentIdx = transformed.indexOf('%%');
			if (unclosedCommentIdx !== -1 && !transformed.includes('`')) {
				inMultilineComment = true;
				const before = transformed.slice(0, unclosedCommentIdx).trimEnd();
				if (before.length > 0) {
					outLines.push(before);
				}
				continue;
			}
		}

		outLines.push(transformed);
	}

	return {
		content: outLines.join('\n'),
		rewrittenLinks: stats.links,
		rewrittenEmbeds: stats.embeds,
		referencedAssets: Array.from(stats.assets),
	};
}

/**
 * Inbound reverse transform for bidirectional sync when remote repos contain
 * standard Markdown asset embeds generated from Obsidian wikilink embeds.
 * Preserves frontmatter, fenced code blocks, and inline code spans untouched.
 */
export function transformMarkdownInbound(
	content: string,
	options: MarkdownTransformOptions,
): string {
	if (options.profile === 'none' || !options.noteRelativePath.toLowerCase().endsWith('.md')) {
		return content;
	}

	const normalized = content.replace(/\r\n/g, '\n');
	const lines = normalized.split('\n');
	const outLines: string[] = [];
	let fence: FenceState | null = null;
	let inFrontmatter = false;
	const assetPrefix = `${normalizePosixPath(options.assetRemoteDir)}/`;

	for (let idx = 0; idx < lines.length; idx += 1) {
		const line = lines[idx] ?? '';
		const trimmed = line.trim();

		if (idx === 0 && trimmed === '---') {
			inFrontmatter = true;
			outLines.push(line);
			continue;
		}
		if (inFrontmatter) {
			outLines.push(line);
			if (trimmed === '---' || trimmed === '...') {
				inFrontmatter = false;
			}
			continue;
		}

		const parsedFence = parseFence(trimmed);
		if (!fence && parsedFence) {
			fence = { char: parsedFence.char, length: parsedFence.length };
			outLines.push(line);
			continue;
		}
		if (fence) {
			outLines.push(line);
			if (parsedFence && parsedFence.char === fence.char && parsedFence.length >= fence.length && parsedFence.info === '') {
				fence = null;
			}
			continue;
		}

		const converted = mapOutsideInlineCode(line, (chunk) =>
			chunk.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (full, _alt: string, href: string) => {
				if (href.startsWith('http://') || href.startsWith('https://') || href.startsWith('data:')) {
					return full;
				}
				const decoded = safeDecodeUri(href).replace(/^(?:\.\.\/)+/, '');
				if (decoded.startsWith(assetPrefix)) {
					const assetName = decoded.slice(assetPrefix.length);
					if (assetName && isAssetTarget(assetName)) {
						return `![[${assetName}]]`;
					}
				}
				return full;
			}),
		);

		outLines.push(converted);
	}

	return outLines.join('\n');
}
