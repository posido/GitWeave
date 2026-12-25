import type { TransformProfile } from '../types';
import {
	buildClosingLinePrefixes,
	cloneCommonMarkStepperState,
	createCommonMarkStepperState,
	isOnlyExistingContainerPrefixAndWs,
	stepCommonMarkLine,
	type CommonMarkLineKind,
	type CommonMarkStepperState,
	type ContainerFrame,
} from '../util/markdown-sanitize';
import { getParentDirectory, joinPosixPath, normalizePosixPath } from '../util/paths';

export interface MarkdownTransformOptions {
	profile: TransformProfile;
	noteRelativePath: string;
	assetRemoteDir: string;
	stripComments?: boolean;
	bodyOnly?: boolean;
	/** Vault folder of the mapping; links written as full vault paths start with it. */
	localFolder?: string;
	/** Resolves a link text to a path inside the mapping, or `null` if it points elsewhere or to nothing. */
	resolveLink?: (linkpath: string) => string | null;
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

const MEDIA_ATTACHMENT_EXTENSIONS = new Set([
	'mp4',
	'webm',
	'mov',
	'mkv',
	'ogv',
	'3gp',
	'mp3',
	'wav',
	'm4a',
	'ogg',
	'flac',
]);

const DOCUMENT_NON_MD_EXTENSIONS = new Set([
	'canvas',
	'base',
	'csv',
	'doc',
	'docx',
	'epub',
	'html',
	'json',
	'odp',
	'ods',
	'odt',
	'ppt',
	'pptx',
	'rtf',
	'txt',
	'xls',
	'xlsx',
	'xml',
	'yaml',
	'yml',
	'zip',
]);

/** Normalizes a link path but keeps a leading `./`, which marks it as relative to the note. */
function cleanLinkPath(raw: string): string {
	const trimmed = raw.trim();
	const clean = normalizePosixPath(trimmed);
	return /^\.[\\/]/.test(trimmed) ? `./${clean}` : clean;
}

function encodeFragment(fragmentWithHash: string): string {
	return encodeURI(fragmentWithHash).replace(/[()]/g, (c) => (c === '(' ? '%28' : '%29'));
}

function encodeUriPath(posixPath: string): string {
	return posixPath
		.split('/')
		.map((segment) =>
			encodeURIComponent(segment).replace(/[()]/g, (c) => (c === '(' ? '%28' : '%29')),
		)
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

function extractLeafHeading(heading: string): string {
	const segments = heading
		.split('#')
		.map((segment) => segment.trim())
		.filter((segment) => segment.length > 0);
	return segments[segments.length - 1] ?? '';
}

function slugifyHeading(heading: string): string {
	const leaf = extractLeafHeading(heading);
	return leaf
		.toLowerCase()
		.replace(/[^\p{L}\p{M}\p{N}\p{Pc}\s-]/gu, '')
		.replace(/\s/g, '-');
}

function buildHeadingAnchor(rawHeading: string, preserveRawFragment: boolean): string {
	if (!rawHeading) {
		return '';
	}
	if (preserveRawFragment) {
		return encodeFragment(`#${rawHeading}`);
	}
	const slug = slugifyHeading(rawHeading);
	return slug ? `#${slug}` : '';
}

/**
 * Finds the path of a link target relative to the mapping root. Obsidian links can be the shortest
 * unique name, a path relative to the note, or a full vault path; only the vault knows which file is meant.
 */
function locateLinkTarget(
	cleanTarget: string,
	options: MarkdownTransformOptions,
): { path: string; isExact: boolean } {
	const resolved = options.resolveLink?.(cleanTarget);
	if (resolved) {
		return { path: resolved, isExact: true };
	}
	if (/^\.\.?\//.test(cleanTarget)) {
		const parts = getParentDirectory(options.noteRelativePath).split('/').filter(Boolean);
		for (const segment of cleanTarget.split('/')) {
			if (segment === '..' && parts.length > 0 && parts[parts.length - 1] !== '..') {
				parts.pop();
			} else if (segment !== '.') {
				// A link may leave the mapped folder; keep every further `..`.
				parts.push(segment);
			}
		}
		return { path: parts.join('/'), isExact: false };
	}
	const prefix = options.localFolder ? `${normalizePosixPath(options.localFolder)}/` : '';
	return {
		path: prefix && cleanTarget.startsWith(prefix) ? cleanTarget.slice(prefix.length) : cleanTarget,
		isExact: false,
	};
}

/** Bare attachment names without a known location are expected in the configured asset folder. */
function locateAttachment(cleanTarget: string, fileName: string, options: MarkdownTransformOptions): string {
	const located = locateLinkTarget(cleanTarget, options);
	return located.isExact || cleanTarget.includes('/')
		? located.path
		: joinPosixPath(options.assetRemoteDir, fileName);
}

function locateNote(cleanTarget: string, isNonMarkdown: boolean, options: MarkdownTransformOptions): string {
	const located = locateLinkTarget(cleanTarget, options);
	return located.isExact || isNonMarkdown || located.path.toLowerCase().endsWith('.md')
		? located.path
		: `${located.path}.md`;
}

function buildNoteUrl(
	cleanTarget: string,
	rawHeading: string,
	isNonMarkdown: boolean,
	options: MarkdownTransformOptions,
): string {
	const path = locateNote(cleanTarget, isNonMarkdown, options);
	// A note can be called `config.yaml.md`, so the located file decides what its fragment means.
	const anchor = buildHeadingAnchor(rawHeading, !path.toLowerCase().endsWith('.md'));
	return `${encodeUriPath(relativePathBetween(options.noteRelativePath, path))}${anchor}`;
}

function isAssetTarget(target: string): boolean {
	const clean = (target.split('#')[0] ?? target).trim();
	const dotIndex = clean.lastIndexOf('.');
	if (dotIndex === -1) {
		return false;
	}
	const ext = clean.slice(dotIndex + 1).toLowerCase();
	return IMAGE_EXTENSIONS.has(ext);
}

function isMediaAttachmentTarget(target: string): boolean {
	const clean = (target.split('#')[0] ?? target).trim();
	const dotIndex = clean.lastIndexOf('.');
	if (dotIndex === -1) {
		return false;
	}
	const ext = clean.slice(dotIndex + 1).toLowerCase();
	return MEDIA_ATTACHMENT_EXTENSIONS.has(ext);
}

function isDocumentNonMdTarget(target: string): boolean {
	const clean = (target.split('#')[0] ?? target).trim();
	const dotIndex = clean.lastIndexOf('.');
	if (dotIndex === -1) {
		return false;
	}
	const ext = clean.slice(dotIndex + 1).toLowerCase();
	return DOCUMENT_NON_MD_EXTENSIONS.has(ext);
}

function isBackslashEscaped(text: string, pos: number): boolean {
	let backslashes = 0;
	for (let p = pos - 1; p >= 0 && text[p] === '\\'; p -= 1) {
		backslashes += 1;
	}
	return (backslashes & 1) === 1;
}

interface BacktickRunIndex {
	byLength: Map<number, number[]>;
	cursors: Map<number, number>;
}

/**
 * Pre-indexes all maximal raw backtick runs in `[start, end)` by exact run length
 * so CommonMark §6.1 inline code span matching stays strictly O(N) even on inputs
 * with thousands of unmatched backtick runs of arbitrary lengths.
 */
function indexBacktickRuns(text: string, start: number, end: number): BacktickRunIndex {
	const byLength = new Map<number, number[]>();
	let i = start;
	while (i < end) {
		if (text[i] === '`') {
			let len = 1;
			while (i + len < end && text[i + len] === '`') {
				len += 1;
			}
			let list = byLength.get(len);
			if (!list) {
				list = [];
				byLength.set(len, list);
			}
			list.push(i);
			i += len;
			continue;
		}
		i += 1;
	}
	return { byLength, cursors: new Map<number, number>() };
}

function findNextClosingBacktickRun(index: BacktickRunIndex, length: number, minStart: number): number {
	const list = index.byLength.get(length);
	if (!list) {
		return -1;
	}
	let cursor = index.cursors.get(length) ?? 0;
	while (cursor < list.length && (list[cursor] ?? -1) < minStart) {
		cursor += 1;
	}
	index.cursors.set(length, cursor);
	return cursor < list.length ? (list[cursor] ?? -1) : -1;
}

function splitLeadingFrontmatter(
	content: string,
	bodyOnly = false,
): {
	prefix: string;
	rawPrefix: string;
	body: string;
	normalizedFull: string;
	hasCrlf: boolean;
	hasBareLf: boolean;
	bodyHasCrlf: boolean;
	bodyHasBareLf: boolean;
} {
	const hasCrlf = content.includes('\r\n');
	const hasBareLf = /(?:^|[^\r])\n/.test(content);
	const bom = content.startsWith('\uFEFF') ? '\uFEFF' : '';
	const withoutBom = bom ? content.slice(1) : content;
	const normalized = withoutBom.replace(/\r\n/g, '\n');
	const normalizedFull = `${bom}${normalized}`;
	if (bodyOnly) {
		return {
			prefix: bom,
			rawPrefix: bom,
			body: normalized,
			normalizedFull,
			hasCrlf,
			hasBareLf,
			bodyHasCrlf: hasCrlf,
			bodyHasBareLf: hasBareLf,
		};
	}
	const fmMatch = /^---[ \t]*\n(?:[\s\S]*?\n)??(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(normalized);
	if (!fmMatch) {
		return {
			prefix: bom,
			rawPrefix: bom,
			body: normalized,
			normalizedFull,
			hasCrlf,
			hasBareLf,
			bodyHasCrlf: hasCrlf,
			bodyHasBareLf: hasBareLf,
		};
	}
	const rawFmMatch = /^---[ \t]*\r?\n(?:[\s\S]*?\r?\n)??(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(withoutBom);
	const rawPrefix = `${bom}${rawFmMatch ? rawFmMatch[0] : fmMatch[0]}`;
	const rawBody = withoutBom.slice(rawFmMatch ? rawFmMatch[0].length : fmMatch[0].length);
	return {
		prefix: `${bom}${fmMatch[0]}`,
		rawPrefix,
		body: normalized.slice(fmMatch[0].length),
		normalizedFull,
		hasCrlf,
		hasBareLf,
		bodyHasCrlf: rawBody.includes('\r\n'),
		bodyHasBareLf: /(?:^|[^\r])\n/.test(rawBody),
	};
}

/**
 * Computes the exclusive end offset of a single inline-parsing block starting at
 * `lineStart` in strictly O(L) time with ZERO per-line state clones:
 * - ATX headings end at the end of their single line so stray backticks never cross blocks.
 * - Paragraphs advance one mutable `probe` copy through contiguous `'paragraph-cont'` lines
 *   and stop BEFORE any blank line, code fence, indented code block, ATX heading, Setext
 *   underline, thematic break, new list item, or blockquote change.
 */
function findInlineBlockScopeEnd(
	body: string,
	lineStart: number,
	firstLineKind: CommonMarkLineKind,
	mutableProbeAfterFirstLine: CommonMarkStepperState,
): number {
	const firstNl = body.indexOf('\n', lineStart);
	const firstFullEnd = firstNl === -1 ? body.length : firstNl + 1;
	if (firstLineKind === 'atx-heading' || firstNl === -1) {
		return firstFullEnd;
	}

	let curEnd = firstFullEnd;
	while (curEnd < body.length) {
		const nextNl = body.indexOf('\n', curEnd);
		const nextLineEnd = nextNl === -1 ? body.length : nextNl;
		const nextFullEnd = nextNl === -1 ? body.length : nextNl + 1;
		const nextLine = body.slice(curEnd, nextLineEnd);
		const nextKind = stepCommonMarkLine(mutableProbeAfterFirstLine, nextLine);
		if (nextKind !== 'paragraph-cont') {
			return curEnd;
		}
		curEnd = nextFullEnd;
	}

	return curEnd;
}

function isHorizontalWsOnly(text: string): boolean {
	for (let k = 0; k < text.length; k += 1) {
		const c = text[k];
		if (c !== ' ' && c !== '\t') {
			return false;
		}
	}
	return true;
}

function trimTrailingHorizontalWs(text: string): string {
	let end = text.length;
	while (end > 0 && (text[end - 1] === ' ' || text[end - 1] === '\t')) {
		end -= 1;
	}
	return end === text.length ? text : text.slice(0, end);
}

function leadingListIndentCols(containers: readonly CommonMarkStepperState['containers'][number][]): number {
	let cols = 0;
	for (const frame of containers) {
		if (frame.type !== 'list') {
			break;
		}
		cols += frame.indentCols;
	}
	return cols;
}

function maxContainerPrefixCols(containers: readonly CommonMarkStepperState['containers'][number][]): number {
	let cols = 0;
	for (const frame of containers) {
		cols += frame.type === 'quote' ? 2 : frame.indentCols;
	}
	return cols;
}

function containersEqual(
	a: readonly CommonMarkStepperState['containers'][number][],
	b: readonly CommonMarkStepperState['containers'][number][],
): boolean {
	if (a.length !== b.length) {
		return false;
	}
	for (let idx = 0; idx < a.length; idx += 1) {
		const fa = a[idx];
		const fb = b[idx];
		if (!fa || !fb || fa.type !== fb.type) {
			return false;
		}
		if (
			fa.type === 'list' &&
			fb.type === 'list' &&
			(fa.indentCols !== fb.indentCols || fa.emptyOnFirstLine !== fb.emptyOnFirstLine)
		) {
			return false;
		}
	}
	return true;
}

/**
 * Single-pass strictly O(N) stateful Obsidian comment (`%%...%%`) stripper powered
 * by the CommonMark 0.31.2 container/fence/block stepper:
 * - Accumulates completed lines in a `string[]` (zero cons-string flattening) and
 *   tracks an exact structural mirror (`currentStructuralLine`) where each removed
 *   comment is represented by a benign placeholder `'x'` at its exact source column,
 *   preserving list indentation, paragraph state, and container boundaries without
 *   allowing stripped comments to shift indentation or forge fences/code blocks.
 * - Preserves container indentation prefix before multi-line comments while skipping
 *   horizontal whitespace after the closing `%%` so tails stay in the right container
 *   without becoming 4-column indented code.
 * - Caches active paragraph scope end and backtick run index across repeated
 *   multi-line comments (including comment-only blocks) for provable O(N) runtime.
 * - `%%` inside fenced/indented code blocks or inline/multi-line code spans stays literal.
 * - Backticks and fence markers inside `%%...%%` comments are ignored; unclosed `%%`
 *   fails closed by stripping through EOF.
 */
function stripObsidianCommentsOutsideCode(body: string): string {
	const completedLines: string[] = [];
	let currentLine = '';
	let currentLineHasNonWs = false;
	let currentStructuralLine: string | null = null;
	let structuralHasHiddenContainers = false;
	const state = createCommonMarkStepperState(true);
	const hiddenFrames = new Set<ContainerFrame>();
	let cachedScopeEnd = 0;
	let cachedBtIndex: BacktickRunIndex | null = null;
	let cachedContainers: CommonMarkStepperState['containers'] = [];
	let i = 0;

	const stepAndRecordFrames = (lineToStep: string, markNewFramesHidden: boolean): void => {
		const existing = markNewFramesHidden ? new Set<ContainerFrame>(state.containers) : null;
		stepCommonMarkLine(state, lineToStep);
		if (existing !== null) {
			for (const frame of state.containers) {
				if (!existing.has(frame)) {
					hiddenFrames.add(frame);
				}
			}
		}
	};

	const appendSegment = (segment: string): void => {
		if (segment.length === 0) {
			return;
		}
		currentLine += segment;
		if (!currentLineHasNonWs && !isHorizontalWsOnly(segment)) {
			currentLineHasNonWs = true;
		}
		if (currentStructuralLine !== null) {
			currentStructuralLine += segment;
		}
	};

	const finishCurrentLine = (): void => {
		const emitted = currentLine;
		completedLines.push(`${emitted}\n`);
		stepAndRecordFrames(currentStructuralLine ?? emitted, structuralHasHiddenContainers);
		currentLine = '';
		currentLineHasNonWs = false;
		currentStructuralLine = null;
		structuralHasHiddenContainers = false;
	};

	const appendChunk = (chunk: string): void => {
		let nl = chunk.indexOf('\n');
		if (nl === -1) {
			appendSegment(chunk);
			return;
		}
		let start = 0;
		while (nl !== -1) {
			appendSegment(chunk.slice(start, nl));
			finishCurrentLine();
			start = nl + 1;
			nl = chunk.indexOf('\n', start);
		}
		if (start < chunk.length) {
			appendSegment(chunk.slice(start));
		}
	};

	const STRUCTURAL_PREFIX_CAP = 1100;

	const replayCommentInteriorLines = (firstNlPos: number, lastNlPos: number): void => {
		let cursor = firstNlPos + 1;
		while (cursor <= lastNlPos) {
			const nextBreak = body.indexOf('\n', cursor);
			const lineEnd = nextBreak === -1 || nextBreak > lastNlPos ? lastNlPos : nextBreak;
			const interiorLine = body.slice(cursor, lineEnd);
			if (isHorizontalWsOnly(interiorLine)) {
				stepAndRecordFrames('', true);
			} else {
				const prefixes = buildClosingLinePrefixes(state, interiorLine, hiddenFrames);
				stepAndRecordFrames(`${prefixes.structuralPrefix}x`, true);
			}
			if (nextBreak === -1 || nextBreak >= lastNlPos) {
				break;
			}
			cursor = nextBreak + 1;
		}
	};

	const skipHorizontalWs = (fromPos: number): number => {
		let p = fromPos;
		while (p < body.length && (body[p] === ' ' || body[p] === '\t')) {
			p += 1;
		}
		return p;
	};

	const scanInlineRange = (startPos: number, endPos: number, btIndex: BacktickRunIndex): number => {
		let pos = startPos;

		while (pos < endPos) {
			const ch = body[pos];
			if (ch === '`') {
				if (isBackslashEscaped(body, pos)) {
					appendSegment('`');
					pos += 1;
					continue;
				}
				let tickCount = 1;
				while (pos + tickCount < endPos && body[pos + tickCount] === '`') {
					tickCount += 1;
				}
				const closeIdx = findNextClosingBacktickRun(btIndex, tickCount, pos + tickCount);
				if (closeIdx !== -1) {
					appendChunk(body.slice(pos, closeIdx + tickCount));
					pos = closeIdx + tickCount;
					continue;
				}
				appendChunk(body.slice(pos, pos + tickCount));
				pos += tickCount;
				continue;
			}

			if (ch === '%' && body[pos + 1] === '%' && !isBackslashEscaped(body, pos)) {
				const closeComment = body.indexOf('%%', pos + 2);
				const commentEnd = closeComment !== -1 ? closeComment + 2 : body.length;
				const hasNewline = body.slice(pos, commentEnd).includes('\n');

				if (!hasNewline) {
					const nextNl = body.indexOf('\n', commentEnd);
					const lineSuffix = nextNl === -1 ? body.slice(commentEnd) : body.slice(commentEnd, nextNl);
					const suffixBlank = isHorizontalWsOnly(lineSuffix);
					const prefixContainerOnly = isOnlyExistingContainerPrefixAndWs(state, currentLine, hiddenFrames);
					if (suffixBlank && prefixContainerOnly) {
						const cap = Math.max(maxContainerPrefixCols(state.containers) + 8, STRUCTURAL_PREFIX_CAP);
						const structuralBase = currentStructuralLine ?? currentLine;
						const structuralPrefix =
							structuralBase.length <= cap
								? `${structuralBase}x${lineSuffix}`
								: `${structuralBase.slice(0, cap)}x`;
						stepAndRecordFrames(structuralPrefix, true);
						currentLine = '';
						currentLineHasNonWs = false;
						currentStructuralLine = null;
						structuralHasHiddenContainers = false;
						if (nextNl !== -1) {
							return nextNl + 1;
						}
						if (completedLines.length > 0 && pos > 0) {
							const prevIdx = completedLines.length - 1;
							const prev = completedLines[prevIdx] ?? '';
							if (prev.endsWith('\n')) {
								completedLines[prevIdx] = prev.slice(0, -1);
							}
						}
						return body.length;
					}
					if (suffixBlank) {
						currentStructuralLine = `${currentStructuralLine ?? currentLine}x${lineSuffix}`;
						currentLine = trimTrailingHorizontalWs(currentLine);
						pos = nextNl === -1 ? body.length : nextNl;
						continue;
					}
					if (currentLine.length === 0 || currentLine.endsWith(' ') || currentLine.endsWith('\t')) {
						const nextNonWs = skipHorizontalWs(commentEnd);
						currentStructuralLine = `${currentStructuralLine ?? currentLine}x${body.slice(commentEnd, nextNonWs)}`;
						pos = nextNonWs;
						continue;
					}
					currentStructuralLine = `${currentStructuralLine ?? currentLine}x`;
					pos = commentEnd;
					continue;
				}

				const linePrefix = currentLine;
				const structuralLinePrefix = currentStructuralLine ?? currentLine;
				const nextNl = body.indexOf('\n', commentEnd);
				const lineSuffix = nextNl === -1 ? body.slice(commentEnd) : body.slice(commentEnd, nextNl);
				const prefixEmpty = isOnlyExistingContainerPrefixAndWs(state, linePrefix, hiddenFrames);
				const suffixEmpty = isHorizontalWsOnly(lineSuffix);

				if (prefixEmpty && suffixEmpty) {
					const listCols = leadingListIndentCols(state.containers);
					const cap = Math.max(maxContainerPrefixCols(state.containers) + 8, STRUCTURAL_PREFIX_CAP);
					const structuralPrefix =
						currentStructuralLine !== null
							? currentStructuralLine.length <= cap
								? `${currentStructuralLine}x`
								: `${currentStructuralLine.slice(0, cap)}x`
							: linePrefix.length <= cap
								? `${linePrefix}x`
								: `${' '.repeat(listCols)}x`;
					stepAndRecordFrames(structuralPrefix, true);
					if (closeComment !== -1) {
						const firstNl = body.indexOf('\n', pos);
						const lastNl = body.lastIndexOf('\n', commentEnd - 1);
						if (firstNl !== -1 && lastNl > firstNl) {
							replayCommentInteriorLines(firstNl, lastNl);
						}
						const rawClosing = body.slice(lastNl + 1, Math.max(lastNl + 1, commentEnd - 2));
						const closing = buildClosingLinePrefixes(state, rawClosing, hiddenFrames);
						if (
							closing.openedNewContainer ||
							(firstNl !== -1 && lastNl > firstNl && !isHorizontalWsOnly(rawClosing))
						) {
							stepAndRecordFrames(`${closing.structuralPrefix}x`, true);
						}
					}
					currentLine = '';
					currentLineHasNonWs = false;
					currentStructuralLine = null;
					structuralHasHiddenContainers = false;
					if (nextNl !== -1) {
						return nextNl + 1;
					}
					if (completedLines.length > 0 && pos > 0) {
						const prevIdx = completedLines.length - 1;
						const prev = completedLines[prevIdx] ?? '';
						if (prev.endsWith('\n')) {
							completedLines[prevIdx] = prev.slice(0, -1);
						}
					}
					return body.length;
				}
				if (!prefixEmpty && suffixEmpty) {
					currentLine = trimTrailingHorizontalWs(linePrefix);
					currentStructuralLine = `${structuralLinePrefix}x`;
					if (nextNl !== -1) {
						finishCurrentLine();
						if (closeComment !== -1) {
							const firstNl = body.indexOf('\n', pos);
							const lastNl = body.lastIndexOf('\n', commentEnd - 1);
							if (firstNl !== -1 && lastNl > firstNl) {
								replayCommentInteriorLines(firstNl, lastNl);
							}
							const rawClosing = body.slice(lastNl + 1, Math.max(lastNl + 1, commentEnd - 2));
							const closing = buildClosingLinePrefixes(state, rawClosing, hiddenFrames);
							if (
								closing.openedNewContainer ||
								(firstNl !== -1 && lastNl > firstNl && !isHorizontalWsOnly(rawClosing))
							) {
								stepAndRecordFrames(`${closing.structuralPrefix}x`, true);
							}
						}
						return nextNl + 1;
					}
					return body.length;
				}
				if (prefixEmpty && !suffixEmpty) {
					// Step the comment's opening line and interior lines, then preserve visible closing-line containers while skipping post-`%%` horizontal whitespace.
					const hadSyntheticPrefix = currentStructuralLine !== null;
					const listCols = leadingListIndentCols(state.containers);
					const cap = Math.max(maxContainerPrefixCols(state.containers) + 8, STRUCTURAL_PREFIX_CAP);
					const openingStructural =
						currentStructuralLine !== null
							? currentStructuralLine.length <= cap
								? `${currentStructuralLine}x`
								: `${currentStructuralLine.slice(0, cap)}x`
							: linePrefix.length <= cap
								? `${linePrefix}x`
								: `${' '.repeat(listCols)}x`;
					stepAndRecordFrames(openingStructural, true);
					const firstNl = body.indexOf('\n', pos);
					const lastNl = body.lastIndexOf('\n', commentEnd - 1);
					if (firstNl !== -1 && lastNl > firstNl) {
						replayCommentInteriorLines(firstNl, lastNl);
					}
					const rawClosing = body.slice(lastNl + 1, Math.max(lastNl + 1, commentEnd - 2));
					const closing = buildClosingLinePrefixes(state, rawClosing, hiddenFrames);
					if (hadSyntheticPrefix || (linePrefix.length === 0 && closing.matchedExistingPrefix.length > 0)) {
						currentLine = closing.matchedExistingPrefix;
					}
					currentStructuralLine = `${closing.structuralPrefix}x `;
					structuralHasHiddenContainers = closing.openedNewContainer;
					return skipHorizontalWs(commentEnd);
				}
				currentLine = trimTrailingHorizontalWs(linePrefix);
				currentStructuralLine = `${structuralLinePrefix}x`;
				finishCurrentLine();
				const firstNl = body.indexOf('\n', pos);
				const lastNl = body.lastIndexOf('\n', commentEnd - 1);
				if (firstNl !== -1 && lastNl > firstNl) {
					replayCommentInteriorLines(firstNl, lastNl);
				}
				const rawClosing = body.slice(lastNl + 1, Math.max(lastNl + 1, commentEnd - 2));
				const closing = buildClosingLinePrefixes(state, rawClosing, hiddenFrames);
				currentLine = closing.matchedExistingPrefix;
				currentStructuralLine = `${closing.structuralPrefix}x `;
				structuralHasHiddenContainers = closing.openedNewContainer;
				return skipHorizontalWs(commentEnd);
			}

			let runEnd = pos + 1;
			while (runEnd < endPos && body[runEnd] !== '`' && body[runEnd] !== '%') {
				runEnd += 1;
			}
			appendChunk(body.slice(pos, runEnd));
			pos = runEnd;
		}

		return endPos;
	};

	while (i < body.length) {
		const nl = body.indexOf('\n', i);
		const lineEnd = nl === -1 ? body.length : nl;
		const nextPos = nl === -1 ? body.length : nl + 1;
		const line = body.slice(i, lineEnd);

		const probe = cloneCommonMarkStepperState(state);
		const kind = stepCommonMarkLine(probe, (currentStructuralLine ?? currentLine) + line);
		if (kind === 'code' || kind === 'blank' || kind === 'thematic-break' || kind === 'setext-underline') {
			cachedScopeEnd = 0;
			cachedBtIndex = null;
			appendSegment(line);
			if (nl !== -1) {
				finishCurrentLine();
			}
			i = nextPos;
			continue;
		}

		let scopeEnd: number;
		let btIndex: BacktickRunIndex;
		if (
			i < cachedScopeEnd &&
			cachedBtIndex !== null &&
			kind !== 'atx-heading' &&
			containersEqual(probe.containers, cachedContainers)
		) {
			scopeEnd = cachedScopeEnd;
			btIndex = cachedBtIndex;
		} else {
			const blockContainers = probe.containers.map((f) => (f.type === 'quote' ? { type: 'quote' as const } : { ...f }));
			scopeEnd = findInlineBlockScopeEnd(body, i, kind, probe);
			btIndex = indexBacktickRuns(body, i, scopeEnd);
			if (kind !== 'atx-heading') {
				cachedScopeEnd = scopeEnd;
				cachedBtIndex = btIndex;
				cachedContainers = blockContainers;
			} else {
				cachedScopeEnd = 0;
				cachedBtIndex = null;
			}
		}

		i = scanInlineRange(i, scopeEnd, btIndex);
	}

	if (currentLine.length > 0) {
		completedLines.push(currentLine);
	}
	return completedLines.join('');
}

interface ParagraphToken {
	kind: 'code' | 'plain';
	text: string;
}

/**
 * End of the `$...$` or `$$...$$` span that opens at `start`, or -1. As in Obsidian, inline math has no
 * space just inside the dollar signs, stays on one line, and is not followed by a digit (as in "$5 or $6").
 */
function findMathSpanEnd(text: string, start: number, end: number): number {
	if (text[start + 1] === '$') {
		const close = text.indexOf('$$', start + 2);
		return close === -1 || close + 2 > end ? -1 : close + 2;
	}
	if (start + 1 >= end || /\s/.test(text[start + 1] ?? ' ')) {
		return -1;
	}
	for (let i = start + 1; i < end && text[i] !== '\n'; i += 1) {
		if (text[i] === '$' && !isBackslashEscaped(text, i)) {
			return /\s/.test(text[i - 1] ?? ' ') || /\d/.test(text[i + 1] ?? '') ? -1 : i + 1;
		}
	}
	return -1;
}

function tokenizeParagraphOutsideInlineCode(text: string, start: number, end: number): ParagraphToken[] {
	const tokens: ParagraphToken[] = [];
	const btIndex = indexBacktickRuns(text, start, end);
	let i = start;
	let plainStart = start;

	while (i < end) {
		if (text[i] === '`') {
			if (isBackslashEscaped(text, i)) {
				i += 1;
				continue;
			}
			let tickCount = 1;
			while (i + tickCount < end && text[i + tickCount] === '`') {
				tickCount += 1;
			}
			const closeIdx = findNextClosingBacktickRun(btIndex, tickCount, i + tickCount);
			if (closeIdx !== -1) {
				if (i > plainStart) {
					tokens.push({ kind: 'plain', text: text.slice(plainStart, i) });
				}
				tokens.push({ kind: 'code', text: text.slice(i, closeIdx + tickCount) });
				i = closeIdx + tickCount;
				plainStart = i;
				continue;
			}
			i += tickCount;
			continue;
		}
		if (text[i] === '$' && !isBackslashEscaped(text, i)) {
			const mathEnd = findMathSpanEnd(text, i, end);
			if (mathEnd !== -1) {
				if (i > plainStart) {
					tokens.push({ kind: 'plain', text: text.slice(plainStart, i) });
				}
				tokens.push({ kind: 'code', text: text.slice(i, mathEnd) });
				i = mathEnd;
				plainStart = i;
				continue;
			}
			i += text[i + 1] === '$' ? 2 : 1;
			continue;
		}
		i += 1;
	}

	if (plainStart < end) {
		tokens.push({ kind: 'plain', text: text.slice(plainStart, end) });
	}
	return tokens;
}

function rewritePlainOutboundChunk(
	chunk: string,
	options: MarkdownTransformOptions,
	stats: { links: number; embeds: number; assets: Set<string> },
): string {
	let result = chunk;

	// Transform embeds ![[target|alt]] first.
	result = result.replace(/!\[\[([^\]\n]+)\]\]/g, (_match, rawInner: string) => {
		const parts = rawInner.split('|');
		const rawTarget = (parts[0] ?? '').replace(/\\$/, '').trim();
		const rawAlt = parts.slice(1).join('|').trim();
		if (!rawTarget) {
			return _match;
		}
		if (isAssetTarget(rawTarget)) {
			stats.embeds += 1;
			const hashIdx = rawTarget.indexOf('#');
			const assetPathPart = hashIdx === -1 ? rawTarget : rawTarget.slice(0, hashIdx);
			const fragmentPart = hashIdx === -1 ? '' : rawTarget.slice(hashIdx);
			const cleanTarget = cleanLinkPath(assetPathPart);
			const fileName = cleanTarget.includes('/') ? cleanTarget.slice(cleanTarget.lastIndexOf('/') + 1) : cleanTarget;
			// Preserve explicit vault subfolder paths so uploaded files match links; route bare filenames under assetRemoteDir.
			const remoteAssetPath = locateAttachment(cleanTarget, fileName, options);
			stats.assets.add(cleanTarget);
			const relUrl = encodeUriPath(relativePathBetween(options.noteRelativePath, remoteAssetPath));
			const alt = rawAlt && !/^\d+(?:x\d+)?$/.test(rawAlt) ? rawAlt : `${fileName}${fragmentPart}`;
			return `![${alt}](${relUrl}${fragmentPart ? encodeFragment(fragmentPart) : ''})`;
		}

		const hashIdx = rawTarget.indexOf('#');
		const notePathPart = hashIdx === -1 ? rawTarget : rawTarget.slice(0, hashIdx);
		const rawHeading = hashIdx === -1 ? '' : rawTarget.slice(hashIdx + 1);
		const noteTarget = cleanLinkPath(notePathPart);
		const isMediaAttachment = isMediaAttachmentTarget(noteTarget);
		const isDocNonMd = isDocumentNonMdTarget(noteTarget);
		const anchor = buildHeadingAnchor(rawHeading, isMediaAttachment);

		if (!noteTarget && rawHeading) {
			const leafHeading = extractLeafHeading(rawHeading);
			if (!anchor || !leafHeading) {
				return _match;
			}
			stats.embeds += 1;
			const label = rawAlt || leafHeading;
			return `[${label}](${anchor})`;
		}
		if (!noteTarget) {
			return _match;
		}
		stats.embeds += 1;

		if (isMediaAttachment) {
			const fileName = noteTarget.includes('/') ? noteTarget.slice(noteTarget.lastIndexOf('/') + 1) : noteTarget;
			const remoteMediaPath = locateAttachment(noteTarget, fileName, options);
			stats.assets.add(noteTarget);
			const relUrl = encodeUriPath(relativePathBetween(options.noteRelativePath, remoteMediaPath));
			const label = rawAlt || fileName;
			return `[${label}](${relUrl}${anchor})`;
		}

		const label = rawAlt || noteTarget.replace(/^\.\//, '');
		return `[${label}](${buildNoteUrl(noteTarget, rawHeading, isDocNonMd, options)})`;
	});

	// Transform wikilinks [[target|alias]].
	const withEmbeds = result;
	result = result.replace(/\[\[([^\]\n]+)\]\]/g, (_match, rawInner: string, offset: number) => {
		if (isBackslashEscaped(withEmbeds, offset)) {
			return _match;
		}
		const parts = rawInner.split('|');
		const rawTarget = (parts[0] ?? '').replace(/\\$/, '').trim();
		const rawAlias = parts.slice(1).join('|').trim();
		if (!rawTarget) {
			return _match;
		}
		const hashIdx = rawTarget.indexOf('#');
		const notePathPart = hashIdx === -1 ? rawTarget : rawTarget.slice(0, hashIdx);
		const rawHeading = hashIdx === -1 ? '' : rawTarget.slice(hashIdx + 1);
		const cleanNote = cleanLinkPath(notePathPart);
		const isAttachment = isAssetTarget(cleanNote) || isMediaAttachmentTarget(cleanNote);
		const isDocNonMd = isDocumentNonMdTarget(cleanNote);
		const anchor = buildHeadingAnchor(rawHeading, isAttachment);

		if (!cleanNote && rawHeading) {
			const leafHeading = extractLeafHeading(rawHeading);
			if (!anchor || !leafHeading) {
				return _match;
			}
			stats.links += 1;
			const label = rawAlias || leafHeading;
			return `[${label}](${anchor})`;
		}
		if (!cleanNote) {
			return _match;
		}
		stats.links += 1;

		const defaultLabel = cleanNote.includes('/') ? cleanNote.slice(cleanNote.lastIndexOf('/') + 1) : cleanNote;
		if (isAttachment) {
			const remoteAssetPath = locateAttachment(cleanNote, defaultLabel, options);
			stats.assets.add(cleanNote);
			const relUrl = encodeUriPath(relativePathBetween(options.noteRelativePath, remoteAssetPath));
			const label = rawAlias || defaultLabel;
			return `[${label}](${relUrl}${anchor})`;
		}

		const label = rawAlias || defaultLabel;
		return `[${label}](${buildNoteUrl(cleanNote, rawHeading, isDocNonMd, options)})`;
	});

	return result;
}

function convertCalloutLine(line: string): string {
	return line.replace(
		/^(\s*>\s*)\[!(note|tip|important|warning|caution)\](?:[+-](?=\s|$))?(.*)$/i,
		(_m, prefix: string, kind: string, rest: string) => {
			const upper = kind.toUpperCase();
			const trimmedRest = rest.trim();
			return trimmedRest ? `${prefix}[!${upper}]\n${prefix}**${trimmedRest}**` : `${prefix}[!${upper}]`;
		},
	);
}

function rewriteParagraphOutbound(
	body: string,
	start: number,
	end: number,
	options: MarkdownTransformOptions,
	stats: { links: number; embeds: number; assets: Set<string> },
	firstLineOpenedQuote: boolean,
): string {
	const tokens = tokenizeParagraphOutsideInlineCode(body, start, end);
	const convertCallouts = options.profile === 'github-commonmark' && firstLineOpenedQuote;
	if (!convertCallouts) {
		return tokens
			.map((tok) => (tok.kind === 'plain' ? rewritePlainOutboundChunk(tok.text, options, stats) : tok.text))
			.join('');
	}

	// Reassemble line by line so Obsidian callouts convert cleanly on the blockquote-opening line only,
	// even when titles contain inline `code`, while lines touching a multi-line inline code span are never split.
	let out = '';
	let currentLine = '';
	let lineTouchesMultilineCode = false;
	let lineIndex = 0;
	const flushLine = (withNewline: boolean): void => {
		const emitted =
			lineIndex === 0 && !lineTouchesMultilineCode ? convertCalloutLine(currentLine) : currentLine;
		out += withNewline ? `${emitted}\n` : emitted;
		currentLine = '';
		lineTouchesMultilineCode = false;
		lineIndex += 1;
	};

	for (const tok of tokens) {
		if (tok.kind === 'code') {
			if (tok.text.includes('\n')) {
				lineTouchesMultilineCode = true;
				const parts = tok.text.split('\n');
				for (let p = 0; p < parts.length; p += 1) {
					currentLine += parts[p] ?? '';
					if (p < parts.length - 1) {
						flushLine(true);
						lineTouchesMultilineCode = true;
					}
				}
			} else {
				currentLine += tok.text;
			}
			continue;
		}
		const rewritten = rewritePlainOutboundChunk(tok.text, options, stats);
		const parts = rewritten.split('\n');
		for (let p = 0; p < parts.length; p += 1) {
			currentLine += parts[p] ?? '';
			if (p < parts.length - 1) {
				flushLine(true);
			}
		}
	}
	if (currentLine.length > 0) {
		flushLine(false);
	}
	return out;
}

/** The formula that starts with `$$` at the start of a line in this block and ends in a later one, if there is one. */
function findOpenFormula(body: string, start: number, end: number): { start: number; end: number } | null {
	if (!body.slice(start, end).includes('$$')) {
		return null;
	}
	// Formulas that end inside the block are tokens of their own, so a `$$` in plain text is an open one.
	let opened = -1;
	let pos = start;
	for (const token of tokenizeParagraphOutsideInlineCode(body, start, end)) {
		const match = token.kind === 'plain' ? /^[ \t]*\$\$/m.exec(token.text) : null;
		if (match) {
			opened = pos + match.index;
			break;
		}
		pos += token.text.length;
	}
	const isOwnLine = opened === start || body[opened - 1] === '\n';
	const close = opened === -1 || !isOwnLine ? -1 : body.indexOf('$$', end);
	if (close === -1) {
		return null;
	}
	const nl = body.indexOf('\n', close);
	const lineEnd = nl === -1 ? body.length : nl;
	return body.slice(close + 2, lineEnd).trim() === ''
		? { start: opened, end: Math.min(lineEnd + 1, body.length) }
		: null;
}

function transformBodyOutsideFences(
	body: string,
	transformBlock: (text: string, start: number, end: number, firstLineOpenedQuote: boolean) => string,
): string {
	const chunks: string[] = [];
	const state = createCommonMarkStepperState(true);
	let i = 0;

	while (i < body.length) {
		const nl = body.indexOf('\n', i);
		const lineEnd = nl === -1 ? body.length : nl;
		const nextPos = nl === -1 ? body.length : nl + 1;
		const line = body.slice(i, lineEnd);

		const prevFrames = state.containers.slice();
		const kind = stepCommonMarkLine(state, line);
		// Compare frames, not depth: a line can close a list and open a quote at the same depth.
		const lastFrame = state.containers[state.containers.length - 1];
		const firstLineOpenedQuote = lastFrame?.type === 'quote' && !prevFrames.includes(lastFrame);
		if (
			kind === 'code' ||
			kind === 'html' ||
			kind === 'blank' ||
			kind === 'thematic-break' ||
			kind === 'setext-underline'
		) {
			chunks.push(body.slice(i, nextPos));
			i = nextPos;
			continue;
		}

		// Clone once per block in O(1) and step mutably to find scopeEnd in O(L).
		const probe = cloneCommonMarkStepperState(state);
		let scopeEnd = findInlineBlockScopeEnd(body, i, kind, probe);
		// Blank lines and list markers end a paragraph, but not a formula that began on a line of its own.
		const formula = findOpenFormula(body, i, scopeEnd);
		const textEnd = formula?.start ?? scopeEnd;
		if (textEnd > i) {
			chunks.push(transformBlock(body, i, textEnd, firstLineOpenedQuote));
		}
		if (formula) {
			chunks.push(body.slice(formula.start, formula.end));
			scopeEnd = formula.end;
		}

		// Advance `state` across remaining lines in `(nextPos, scopeEnd)` with zero clones.
		let replayPos = nextPos;
		while (replayPos < scopeEnd) {
			const rNl = body.indexOf('\n', replayPos);
			const rEnd = rNl === -1 || rNl >= scopeEnd ? scopeEnd : rNl;
			stepCommonMarkLine(state, body.slice(replayPos, rEnd));
			replayPos = rNl === -1 || rNl >= scopeEnd ? scopeEnd : rNl + 1;
		}
		i = scopeEnd;
	}

	return chunks.join('');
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

	const { prefix, rawPrefix, body, normalizedFull, hasCrlf, hasBareLf, bodyHasCrlf, bodyHasBareLf } =
		splitLeadingFrontmatter(content, options.bodyOnly === true);
	const uncommented = options.stripComments !== false ? stripObsidianCommentsOutsideCode(body) : body;
	const rewrittenBody = transformBodyOutsideFences(uncommented, (text, start, end, firstLineOpenedQuote) =>
		rewriteParagraphOutbound(text, start, end, options, stats, firstLineOpenedQuote),
	);
	const rewrittenLf = `${prefix}${rewrittenBody}`;
	if (rewrittenLf === normalizedFull) {
		return {
			content,
			rewrittenLinks: 0,
			rewrittenEmbeds: 0,
			referencedAssets: [],
		};
	}

	// Preserve raw frontmatter verbatim on mixed-EOL inputs and keep pure CRLF bodies in CRLF.
	// Truly mixed-EOL bodies are normalized to LF when rewritten because multi-line comment removal shifts line offsets.
	const finalBody = bodyHasCrlf && !bodyHasBareLf ? rewrittenBody.replace(/\n/g, '\r\n') : rewrittenBody;
	const outputContent =
		hasCrlf && !hasBareLf ? rewrittenLf.replace(/\n/g, '\r\n') : `${rawPrefix}${finalBody}`;
	return {
		content: outputContent,
		rewrittenLinks: stats.links,
		rewrittenEmbeds: stats.embeds,
		referencedAssets: Array.from(stats.assets),
	};
}

/** Writes bare embeds of files in the asset folder with their full path, as the inbound transform does. */
export function expandAssetEmbeds(markdown: string, options: MarkdownTransformOptions): string {
	if (options.profile === 'none' || !options.noteRelativePath.toLowerCase().endsWith('.md')) {
		return markdown;
	}
	const assetFolder = joinPosixPath(options.localFolder ?? '', options.assetRemoteDir);
	// Same scope as the inbound transform: frontmatter and code stay as they are.
	return rewriteTextOutsideCode(markdown, options, (text) =>
		text.replace(/!\[\[([^\]\n|#/]+)(#[^\]\n|]*)?\]\]/g, (match, name: string, hash: string | undefined) =>
			isAssetTarget(name) ? `![[${joinPosixPath(assetFolder, name.trim())}${hash ?? ''}]]` : match,
		),
	);
}

/** Applies `rewrite` to the note's text, but not to its frontmatter, code or math. Keeps the line endings. */
function rewriteTextOutsideCode(
	content: string,
	options: MarkdownTransformOptions,
	rewrite: (text: string) => string,
): string {
	const { prefix, rawPrefix, body, normalizedFull, hasCrlf, hasBareLf, bodyHasCrlf, bodyHasBareLf } =
		splitLeadingFrontmatter(content, options.bodyOnly === true);
	const rewrittenBody = transformBodyOutsideFences(body, (text, start, end) =>
		tokenizeParagraphOutsideInlineCode(text, start, end)
			.map((tok) => (tok.kind === 'code' ? tok.text : rewrite(tok.text)))
			.join(''),
	);
	const rewrittenLf = `${prefix}${rewrittenBody}`;
	if (rewrittenLf === normalizedFull) {
		return content;
	}
	// Preserve raw frontmatter verbatim on mixed-EOL inputs and keep pure CRLF bodies in CRLF.
	const finalBody = bodyHasCrlf && !bodyHasBareLf ? rewrittenBody.replace(/\n/g, '\r\n') : rewrittenBody;
	return hasCrlf && !hasBareLf ? rewrittenLf.replace(/\n/g, '\r\n') : `${rawPrefix}${finalBody}`;
}

/**
 * Inbound reverse transform for bidirectional sync when remote repos contain
 * standard Markdown asset embeds generated from Obsidian wikilink embeds.
 * Converts an image link ONLY when the outbound transform of the candidate
 * Obsidian embed reproduces the exact original Markdown link (preserving custom
 * alt text and explicit asset subfolders without creating broken paths).
 */
export function transformMarkdownInbound(
	content: string,
	options: MarkdownTransformOptions,
): string {
	if (options.profile === 'none' || !options.noteRelativePath.toLowerCase().endsWith('.md')) {
		return content;
	}

	const assetPrefix = `${normalizePosixPath(options.assetRemoteDir)}/`;
	const noteDir = getParentDirectory(normalizePosixPath(options.noteRelativePath));
	const baseParts = noteDir ? noteDir.split('/').filter(Boolean) : [];
	const resolveRelativeHrefToRepoPath = (decodedPath: string): string | null => {
		if (!decodedPath || decodedPath.startsWith('/')) {
			return null;
		}
		const parts = [...baseParts];
		for (const seg of decodedPath.split('/')) {
			if (!seg || seg === '.') {
				continue;
			}
			if (seg === '..') {
				if (parts.length === 0) {
					return null;
				}
				parts.pop();
				continue;
			}
			parts.push(seg);
		}
		return parts.length > 0 ? parts.join('/') : null;
	};

	return rewriteTextOutsideCode(content, options, (text) =>
		text.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (full, _alt: string, href: string) => {
			if (href.startsWith('http://') || href.startsWith('https://') || href.startsWith('data:')) {
				return full;
			}
			const hashIdx = href.indexOf('#');
			const rawUrlPath = hashIdx === -1 ? href : href.slice(0, hashIdx);
			const rawHash = hashIdx === -1 ? '' : href.slice(hashIdx);
			const decodedPath = safeDecodeUri(rawUrlPath);
			const decodedHash = rawHash ? safeDecodeUri(rawHash) : '';
			const resolvedRepoPath = resolveRelativeHrefToRepoPath(decodedPath);
			if (resolvedRepoPath && resolvedRepoPath.startsWith(assetPrefix)) {
				const assetName = resolvedRepoPath.slice(assetPrefix.length);
				if (assetName && !assetName.includes('/') && isAssetTarget(assetName)) {
					// The full path, because a bare name could mean another file, now or later.
					const candidate = `![[${joinPosixPath(options.localFolder ?? '', resolvedRepoPath)}${decodedHash}]]`;
					const roundtripped = rewritePlainOutboundChunk(candidate, options, {
						links: 0,
						embeds: 0,
						assets: new Set<string>(),
					});
					if (roundtripped === full) {
						return candidate;
					}
				}
			}
			return full;
		}),
	);
}
