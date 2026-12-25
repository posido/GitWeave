const SAFE_FENCE_LANGS = new Set([
	'text',
	'txt',
	'plain',
	'md',
	'markdown',
	'json',
	'jsonc',
	'yaml',
	'yml',
	'toml',
	'xml',
	'html',
	'css',
	'scss',
	'js',
	'jsx',
	'ts',
	'tsx',
	'py',
	'python',
	'rb',
	'go',
	'rs',
	'rust',
	'java',
	'kt',
	'c',
	'cpp',
	'cs',
	'csharp',
	'sh',
	'bash',
	'zsh',
	'powershell',
	'ps1',
	'sql',
	'diff',
	'patch',
	'graphql',
	'ini',
	'dockerfile',
	'makefile',
]);

export const MAX_REMOTE_MARKDOWN_CHARS = 200_000;
const MAX_CONTAINER_DEPTH = 64;

const HWS_RUN_RE = /^[\t \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]+/;
const LIST_MARKER_RE = /^(?:[-*+]|\d{1,9}[.)])(?:[\t \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]+|$)/;
const FOOTNOTE_DEF_RE = /^\[\^(?:\\[^\s]|[^\]\s\\])+\]:[\t \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]*/;
// Strict RFC 3986 autolinks only (excludes double quotes, backticks, spaces, and angle brackets).
const AUTOLINK_Y_RE = /<(?:https?:\/\/|mailto:)[a-zA-Z0-9._~:/?#[\]@!$&'()*+,;=%-]+>/iy;

const BLOCKED_HTML_TAGS = new Set([
	'img',
	'iframe',
	'video',
	'audio',
	'source',
	'object',
	'embed',
	'svg',
	'math',
	'script',
	'style',
	'link',
	'meta',
	'input',
	'form',
	'button',
	'select',
	'textarea',
	'option',
	'base',
	'frame',
	'frameset',
	'applet',
	'area',
	'map',
	'picture',
	'portal',
	'noscript',
	'template',
]);

const BLOCKED_HTML_ATTRS = new Set([
	'style',
	'src',
	'srcset',
	'poster',
	'background',
	'ping',
	'dynsrc',
	'lowsrc',
	'data',
	'codebase',
	'cite',
	'manifest',
	'archive',
	'hidden',
]);

const URI_HTML_ATTRS = new Set(['href', 'action', 'formaction', 'xlink:href']);

/**
 * Escapes inline Markdown control characters, Templater delimiters, and GitWeave
 * markers in untrusted remote metadata (commit messages, author names, issue titles, paths).
 */
export function escapeInlineMarkdownText(input: string): string {
	return input
		.replace(/[\r\n\t\u2028\u2029\u00a0]+/g, ' ')
		.replace(/[^\S ]+/g, '')
		.replace(/<%/g, '&lt;%')
		.replace(/%>/g, '%&gt;')
		.replace(/<!--\s*\/?gitweave:/gi, '&lt;!-- gitweave:')
		.replace(/([\\`*_~#[\]<>|])/g, '\\$1')
		.replace(/\$(?=[$=])/g, '\\$')
		.replace(/%{2,}/g, (run) => '\\%'.repeat(run.length))
		.trim();
}

function isDangerousUriValue(rawValue: string): boolean {
	const decoded = rawValue
		.replace(/&#x([0-9a-fA-F]{1,8});?/g, (_m, hex: string) => {
			const cp = Number.parseInt(hex, 16);
			return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
		})
		.replace(/&#([0-9]{1,8});?/g, (_m, dec: string) => {
			const cp = Number.parseInt(dec, 10);
			return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
		})
		.replace(/&colon;/gi, ':')
		.replace(/&tab;/gi, '\t')
		.replace(/&newline;/gi, '\n');

	let compact = '';
	for (let i = 0; i < decoded.length; i += 1) {
		const code = decoded.charCodeAt(i);
		if (code > 0x20 && code !== 0x7f) {
			compact += decoded[i] ?? '';
		}
	}
	return /^(?:javascript|vbscript|data):/i.test(compact);
}

function isAsciiWs(ch: string): boolean {
	return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

interface TagScanResult {
	status: 'valid' | 'malformed' | 'eof';
	endIndex: number;
	hasBlockedAttr: boolean;
}

/**
 * Strictly parses an opening or closing HTML tag starting at `nameEnd`.
 * Enters quote state ONLY directly after `=` plus optional whitespace, rejects
 * blank lines inside tags and non-CommonMark attribute name starts, and terminates
 * as malformed in linear time on stray quotes or unquoted `<`.
 */
function scanHtmlTagBody(input: string, nameEnd: number, isClosing: boolean): TagScanResult {
	const len = input.length;
	let p = nameEnd;
	let hasBlockedAttr = false;

	if (isClosing) {
		while (p < len && isAsciiWs(input[p] ?? '')) {
			if (input[p] === '\n' && input[p + 1] === '\n') {
				return { status: 'malformed', endIndex: p + 1, hasBlockedAttr: false };
			}
			p += 1;
		}
		if (p >= len) {
			return { status: 'eof', endIndex: len, hasBlockedAttr: false };
		}
		if (input[p] === '>') {
			return { status: 'valid', endIndex: p, hasBlockedAttr: false };
		}
		return { status: 'malformed', endIndex: p, hasBlockedAttr: false };
	}

	while (p < len) {
		while (p < len && isAsciiWs(input[p] ?? '')) {
			if (input[p] === '\n' && input[p + 1] === '\n') {
				return { status: 'malformed', endIndex: p + 1, hasBlockedAttr };
			}
			p += 1;
		}
		if (p >= len) {
			return { status: 'eof', endIndex: len, hasBlockedAttr };
		}
		const ch = input[p] ?? '';
		if (ch === '>') {
			return { status: 'valid', endIndex: p, hasBlockedAttr };
		}
		if (ch === '/') {
			if (p + 1 < len && input[p + 1] === '>') {
				return { status: 'valid', endIndex: p + 1, hasBlockedAttr };
			}
			p += 1;
			continue;
		}
		if (!/^[a-zA-Z_:]$/.test(ch)) {
			return { status: 'malformed', endIndex: p, hasBlockedAttr };
		}

		const attrStart = p;
		while (p < len) {
			const c = input[p] ?? '';
			if (isAsciiWs(c) || c === '=' || c === '/' || c === '>' || c === '"' || c === "'" || c === '<') {
				break;
			}
			p += 1;
		}
		if (p === attrStart) {
			return { status: 'malformed', endIndex: p, hasBlockedAttr };
		}
		const attrLower = input.slice(attrStart, p).toLowerCase();

		while (p < len && isAsciiWs(input[p] ?? '')) {
			if (input[p] === '\n' && input[p + 1] === '\n') {
				return { status: 'malformed', endIndex: p + 1, hasBlockedAttr };
			}
			p += 1;
		}

		let hasValue = false;
		let attrVal = '';
		if (p < len && input[p] === '=') {
			hasValue = true;
			p += 1;
			while (p < len && isAsciiWs(input[p] ?? '')) {
				if (input[p] === '\n' && input[p + 1] === '\n') {
					return { status: 'malformed', endIndex: p + 1, hasBlockedAttr };
				}
				p += 1;
			}
			if (p >= len) {
				return { status: 'eof', endIndex: len, hasBlockedAttr };
			}
			const q = input[p] ?? '';
			if (q === '"' || q === "'") {
				p += 1;
				const valStart = p;
				while (p < len && input[p] !== q) {
					if (input[p] === '\n' && input[p + 1] === '\n') {
						return { status: 'malformed', endIndex: p + 1, hasBlockedAttr };
					}
					p += 1;
				}
				if (p >= len) {
					return { status: 'eof', endIndex: len, hasBlockedAttr };
				}
				attrVal = input.slice(valStart, p);
				p += 1;
			} else if (q === '<' || q === '>') {
				return { status: 'malformed', endIndex: p, hasBlockedAttr };
			} else {
				const valStart = p;
				while (p < len) {
					const c = input[p] ?? '';
					if (isAsciiWs(c) || c === '>') {
						break;
					}
					if (c === '"' || c === "'" || c === '<') {
						return { status: 'malformed', endIndex: p, hasBlockedAttr };
					}
					p += 1;
				}
				attrVal = input.slice(valStart, p);
			}
		}

		if (BLOCKED_HTML_ATTRS.has(attrLower) || (hasValue && /^on[a-z]+$/.test(attrLower))) {
			hasBlockedAttr = true;
		} else if (hasValue && URI_HTML_ATTRS.has(attrLower) && isDangerousUriValue(attrVal)) {
			hasBlockedAttr = true;
		}
	}

	return { status: 'eof', endIndex: len, hasBlockedAttr };
}

/**
 * Single-pass linear-time O(N) raw HTML neutralizer.
 * Preserves ONLY strict RFC 3986 Markdown autolinks (`<https://...>`, `<http://...>`,
 * `<mailto:...>` without HTML attribute segments). Replaces single-line blocked media/
 * script/style/hidden/URI tags with a placeholder on pass 1, and escapes `<` to `&lt;`
 * on ALL other raw HTML tags, comments, declarations, multiline tags, malformed tags,
 * and unterminated tags so zero CommonMark Type 1-7 HTML blocks can ever form.
 */
function sanitizeRawHtmlTags(input: string, escapeOnly = false): string {
	let out = '';
	let i = 0;
	const len = input.length;

	while (i < len) {
		const lt = input.indexOf('<', i);
		if (lt === -1) {
			out += input.slice(i);
			break;
		}
		if (lt > i) {
			out += input.slice(i, lt);
		}
		i = lt;

		AUTOLINK_Y_RE.lastIndex = i;
		const autolink = AUTOLINK_Y_RE.exec(input);
		if (autolink) {
			const autolinkBody = autolink[0].slice(1, -1);
			const hasValidPercent = !/%(?![0-9a-fA-F]{2})/.test(autolinkBody);
			const hasValidBrackets =
				/^(?:https?:\/\/\[[0-9a-fA-F:.]+\](?:[:/?#][^[\]]*)?|(?:https?:\/\/|mailto:)[^[\]]+)$/i.test(
					autolinkBody,
				);
			const hasHtmlAttrSegment = autolinkBody.split(/[/?#&;']/).some((seg) => {
				const eqIdx = seg.indexOf('=');
				if (eqIdx <= 0) {
					return false;
				}
				const key = seg.slice(0, eqIdx).toLowerCase();
				return BLOCKED_HTML_ATTRS.has(key) || URI_HTML_ATTRS.has(key) || /^on[a-z]+$/.test(key);
			});
			if (!hasValidPercent || !hasValidBrackets || hasHtmlAttrSegment) {
				out += '&lt;';
				i += 1;
			} else {
				out += autolink[0];
				i += autolink[0].length;
			}
			continue;
		}

		const nextCh = input[i + 1] ?? '';
		if (nextCh === '!' || nextCh === '?') {
			out += '&lt;';
			i += 1;
			continue;
		}

		const isClosing = nextCh === '/';
		const nameStart = isClosing ? i + 2 : i + 1;
		const firstNameCh = input[nameStart] ?? '';
		if (!/^[a-zA-Z]$/.test(firstNameCh)) {
			out += isClosing ? '&lt;' : '<';
			i += 1;
			continue;
		}

		let nameEnd = nameStart + 1;
		while (nameEnd < len && /^[a-zA-Z0-9:-]$/.test(input[nameEnd] ?? '')) {
			nameEnd += 1;
		}
		if (nameEnd < len && !isAsciiWs(input[nameEnd] ?? '') && input[nameEnd] !== '/' && input[nameEnd] !== '>') {
			out += '&lt;';
			i += 1;
			continue;
		}

		const scanned = scanHtmlTagBody(input, nameEnd, isClosing);
		if (scanned.status === 'eof') {
			out += `&lt;${input.slice(i + 1).replace(/</g, '&lt;')}`;
			break;
		}
		if (scanned.status === 'malformed') {
			const advanceTo = Math.max(i + 1, scanned.endIndex);
			out += input.slice(i, advanceTo).replace(/</g, '&lt;');
			i = advanceTo;
			continue;
		}

		const rawTag = input.slice(i, scanned.endIndex + 1);
		const lowerName = input.slice(nameStart, nameEnd).toLowerCase();
		const isBlocked = BLOCKED_HTML_TAGS.has(lowerName) || (!isClosing && scanned.hasBlockedAttr);
		if (!escapeOnly && !rawTag.includes('\n') && isBlocked) {
			out += '[External HTML media removed]';
		} else {
			// Escape every non-autolink HTML tag (`<a>`, `<div>`, `<details>`, `<span>`, `<code>`, `<pre>`, multiline tags)
			// so zero CommonMark HTML blocks or raw DOM tags survive in untrusted remote content.
			out += rawTag.replace(/</g, '&lt;');
		}
		i = scanned.endIndex + 1;
	}

	return out;
}

function matchExistingContainerPrefix(
	containers: readonly ContainerFrame[],
	line: string,
): { matchedContainers: number; pos: number } {
	const cursor: ContainerCursor = { pos: 0, col: 0, virtualSpaces: 0 };
	let matchedContainers = 0;
	for (let idx = 0; idx < containers.length; idx += 1) {
		const frame = containers[idx];
		if (!frame) break;
		if (frame.type === 'quote') {
			const ws = peekAsciiWs(line, cursor);
			if (ws.cols <= 3 && line[ws.endPos] === '>') {
				cursor.pos = ws.endPos + 1;
				cursor.col = cursor.col - cursor.virtualSpaces + ws.cols + 1;
				cursor.virtualSpaces = 0;
				if (line[cursor.pos] === ' ') {
					cursor.pos += 1;
					cursor.col += 1;
				} else if (line[cursor.pos] === '\t') {
					const tabWidth = 4 - (cursor.col % 4);
					cursor.pos += 1;
					cursor.col += tabWidth;
					cursor.virtualSpaces = tabWidth - 1;
				}
				matchedContainers += 1;
			} else {
				break;
			}
		} else {
			if (isRestBlankAscii(line, cursor.pos)) {
				if (frame.emptyOnFirstLine) {
					break;
				}
				matchedContainers += 1;
				continue;
			}
			const ws = peekAsciiWs(line, cursor);
			if (ws.cols >= frame.indentCols) {
				consumeAsciiCols(line, cursor, frame.indentCols);
				matchedContainers += 1;
			} else {
				break;
			}
		}
	}
	return { matchedContainers, pos: cursor.pos };
}

function splitUnicodeLineContainers(
	line: string,
	initialDepth = 0,
	initialPrefixLen = 0,
): {
	prefix: string;
	rest: string;
	capped: boolean;
} {
	let prefix = initialPrefixLen > 0 ? line.slice(0, initialPrefixLen) : '';
	let rest = initialPrefixLen > 0 ? line.slice(initialPrefixLen) : line;
	let depth = initialDepth;

	while (depth < MAX_CONTAINER_DEPTH) {
		const ws = HWS_RUN_RE.exec(rest);
		if (ws) {
			prefix += ws[0];
			rest = rest.slice(ws[0].length);
		}
		if (rest.startsWith('>')) {
			const hasSep = rest.length > 1 && HWS_RUN_RE.test(rest[1] ?? '');
			const q = hasSep ? rest.slice(0, 2) : '>';
			prefix += q;
			rest = rest.slice(q.length);
			depth += 1;
			continue;
		}
		if (!isThematicBreakText(rest)) {
			const listM = LIST_MARKER_RE.exec(rest);
			if (listM) {
				prefix += listM[0];
				rest = rest.slice(listM[0].length);
				depth += 1;
				continue;
			}
		}
		const fnM = FOOTNOTE_DEF_RE.exec(rest);
		if (fnM) {
			prefix += fnM[0];
			rest = rest.slice(fnM[0].length);
			depth += 1;
			continue;
		}
		break;
	}

	const tailWs = HWS_RUN_RE.exec(rest);
	if (tailWs) {
		prefix += tailWs[0];
		rest = rest.slice(tailWs[0].length);
	}
	const capped =
		depth >= MAX_CONTAINER_DEPTH &&
		(rest.startsWith('>') ||
			(!isThematicBreakText(rest) && LIST_MARKER_RE.test(rest)) ||
			FOOTNOTE_DEF_RE.test(rest));
	return { prefix, rest, capped };
}

export type ContainerFrame = { type: 'quote' } | { type: 'list'; indentCols: number; emptyOnFirstLine: boolean };

interface ContainerCursor {
	pos: number;
	col: number;
	virtualSpaces: number;
}

function peekAsciiWs(line: string, cursor: ContainerCursor): { cols: number; endPos: number; hasTab: boolean } {
	let cols = cursor.virtualSpaces;
	let pos = cursor.pos;
	let col = cursor.col;
	let hasTab = false;
	while (pos < line.length) {
		const ch = line[pos];
		if (ch === ' ') {
			cols += 1;
			col += 1;
			pos += 1;
		} else if (ch === '\t') {
			hasTab = true;
			const tabWidth = 4 - (col % 4);
			cols += tabWidth;
			col += tabWidth;
			pos += 1;
		} else {
			break;
		}
	}
	return { cols, endPos: pos, hasTab };
}

function consumeAsciiCols(line: string, cursor: ContainerCursor, targetCols: number): void {
	let remaining = targetCols;
	if (cursor.virtualSpaces > 0) {
		const take = Math.min(cursor.virtualSpaces, remaining);
		cursor.virtualSpaces -= take;
		remaining -= take;
	}
	while (remaining > 0 && cursor.pos < line.length) {
		const ch = line[cursor.pos];
		if (ch === ' ') {
			cursor.pos += 1;
			cursor.col += 1;
			remaining -= 1;
		} else if (ch === '\t') {
			const tabWidth = 4 - (cursor.col % 4);
			cursor.pos += 1;
			cursor.col += tabWidth;
			if (tabWidth <= remaining) {
				remaining -= tabWidth;
			} else {
				cursor.virtualSpaces = tabWidth - remaining;
				remaining = 0;
			}
		} else {
			break;
		}
	}
}

function isRestBlankAscii(line: string, pos: number): boolean {
	for (let i = pos; i < line.length; i += 1) {
		const ch = line[i];
		if (ch !== ' ' && ch !== '\t') {
			return false;
		}
	}
	return true;
}

function isThematicBreakText(rest: string): boolean {
	const first = rest[0];
	if (first !== '*' && first !== '-' && first !== '_') {
		return false;
	}
	let count = 0;
	for (let i = 0; i < rest.length; i += 1) {
		const ch = rest[i];
		if (ch === first) {
			count += 1;
		} else if (ch !== ' ' && ch !== '\t') {
			return false;
		}
	}
	return count >= 3;
}

function isAsciiPunctuationCode(code: number): boolean {
	return (
		(code >= 0x21 && code <= 0x2f) ||
		(code >= 0x3a && code <= 0x40) ||
		(code >= 0x5b && code <= 0x60) ||
		(code >= 0x7b && code <= 0x7e)
	);
}

function consumeSpnl(buf: string, start: number): number {
	let p = start;
	while (p < buf.length && (buf[p] === ' ' || buf[p] === '\t')) {
		p += 1;
	}
	if (p < buf.length && buf[p] === '\n') {
		p += 1;
		while (p < buf.length && (buf[p] === ' ' || buf[p] === '\t')) {
			p += 1;
		}
	}
	return p;
}

function consumeSpaceAtEndOfLine(buf: string, start: number): number {
	let p = start;
	while (p < buf.length && (buf[p] === ' ' || buf[p] === '\t')) {
		p += 1;
	}
	if (p >= buf.length) {
		return p;
	}
	if (buf[p] === '\n') {
		return p + 1;
	}
	return -1;
}

function consumeLinkDestination(buf: string, start: number): number {
	if (start >= buf.length) {
		return -1;
	}
	if (buf[start] === '<') {
		let p = start + 1;
		while (p < buf.length) {
			const code = buf.charCodeAt(p);
			if (code === 0x0a || code === 0x0d || code === 0x00 || code === 0x3c) {
				return -1;
			}
			if (code === 0x5c) {
				if (p + 1 >= buf.length) {
					return -1;
				}
				const nextCode = buf.charCodeAt(p + 1);
				if (nextCode === 0x0a || nextCode === 0x0d || nextCode === 0x00) {
					return -1;
				}
				p += 2;
				continue;
			}
			if (code === 0x3e) {
				return p + 1;
			}
			p += 1;
		}
		return -1;
	}

	let p = start;
	let openParens = 0;
	while (p < buf.length) {
		const code = buf.charCodeAt(p);
		if (code <= 0x20 || code === 0x7f) {
			break;
		}
		if (code === 0x5c && p + 1 < buf.length && isAsciiPunctuationCode(buf.charCodeAt(p + 1))) {
			p += 2;
			continue;
		}
		if (code === 0x28) {
			openParens += 1;
			p += 1;
			continue;
		}
		if (code === 0x29) {
			if (openParens < 1) {
				return -1;
			}
			openParens -= 1;
			p += 1;
			continue;
		}
		p += 1;
	}
	if (p === start || openParens !== 0) {
		return -1;
	}
	return p;
}

function consumeLinkTitle(buf: string, start: number): number {
	if (start >= buf.length) {
		return -1;
	}
	const open = buf[start];
	if (open !== '"' && open !== "'" && open !== '(') {
		return -1;
	}
	const close = open === '(' ? ')' : open;
	let p = start + 1;
	while (p < buf.length) {
		const code = buf.charCodeAt(p);
		if (code === 0x00) {
			return -1;
		}
		if (code === 0x5c && p + 1 < buf.length) {
			if (buf.charCodeAt(p + 1) === 0x00) {
				return -1;
			}
			p += 2;
			continue;
		}
		const ch = buf[p];
		if (ch === close) {
			return p + 1;
		}
		if (open === '(' && ch === '(') {
			return -1;
		}
		p += 1;
	}
	return -1;
}

/**
 * Matches one CommonMark 0.31.2 §4.7 link reference definition starting at `startPos`
 * (including multi-line labels/titles, 999-character label limit, ASCII-punctuation-only
 * backslash escapes in unbraced destinations, and title-rewind fallback).
 */
function consumeOneLinkRefDef(buf: string, startPos: number): number {
	if (buf[startPos] !== '[') {
		return 0;
	}
	const maxInnerEnd = Math.min(buf.length, startPos + 1 + 999);
	let p = startPos + 1;
	let hasNonWs = false;
	let closeBracket = -1;
	while (p <= maxInnerEnd && p < buf.length) {
		const ch = buf[p] ?? '';
		if (ch === ']') {
			closeBracket = p;
			break;
		}
		if (ch === '[') {
			return 0;
		}
		if (ch === '\\') {
			if (p + 1 >= buf.length || p + 1 > maxInnerEnd) {
				return 0;
			}
			hasNonWs = true;
			p += 2;
			continue;
		}
		if (ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r') {
			hasNonWs = true;
		}
		p += 1;
	}
	if (closeBracket === -1 || !hasNonWs || buf[closeBracket + 1] !== ':') {
		return 0;
	}

	const destStart = consumeSpnl(buf, closeBracket + 2);
	const afterDest = consumeLinkDestination(buf, destStart);
	if (afterDest === -1) {
		return 0;
	}

	const beforeTitle = afterDest;
	const titleStart = consumeSpnl(buf, beforeTitle);
	if (titleStart > beforeTitle) {
		const afterTitle = consumeLinkTitle(buf, titleStart);
		if (afterTitle !== -1) {
			const lineEndAfterTitle = consumeSpaceAtEndOfLine(buf, afterTitle);
			if (lineEndAfterTitle !== -1) {
				return lineEndAfterTitle;
			}
		}
	}

	const lineEndAfterDest = consumeSpaceAtEndOfLine(buf, beforeTitle);
	return lineEndAfterDest !== -1 ? lineEndAfterDest : 0;
}

function stripLeadingLinkRefDefs(buf: string): string {
	let pos = 0;
	while (pos < buf.length && buf[pos] === '[') {
		const nextPos = consumeOneLinkRefDef(buf, pos);
		if (nextPos <= pos) {
			break;
		}
		pos = nextPos;
	}
	return pos === 0 ? buf : buf.slice(pos);
}

function buildContainerClosePrefix(containers: readonly ContainerFrame[], depth: number): string {
	let prefix = '';
	for (let i = 0; i < depth && i < containers.length; i += 1) {
		const frame = containers[i];
		if (!frame) continue;
		prefix += frame.type === 'quote' ? '> ' : ' '.repeat(frame.indentCols);
	}
	return prefix;
}

function escapeLeadingDataviewQuery(segment: string): string {
	return segment.replace(/^(\s*)(\$=|=(?!=))/, '$1\\$2');
}

/**
 * Single-pass linear-time O(M) image embed neutralizer with cached delimiter lookahead.
 * Converts inline external images (`http://`, `https://`, `//`) to `Image: [alt](url)`,
 * reference/shortcut image embeds to `Image: (alt)` (delimited on both sides so alt text
 * never splices into following characters), and escapes any remaining `![`.
 */
function neutralizeImagesOnLine(line: string): string {
	if (!line.includes('![')) {
		return line;
	}
	const len = line.length;
	let out = '';
	let i = 0;
	let cachedCloseBracket = -2;
	let cachedCloseParen = -2;
	let cachedCloseAngle = -2;
	const cachedTitleClose: Record<string, { pos: number; afterWs: number }> = {
		'"': { pos: -2, afterWs: -2 },
		"'": { pos: -2, afterWs: -2 },
		')': { pos: -2, afterWs: -2 },
	};

	const nextCharFrom = (ch: string, from: number, currentCache: number): number => {
		if (currentCache === -1) {
			return -1;
		}
		if (currentCache >= from) {
			return currentCache;
		}
		return line.indexOf(ch, from);
	};

	const nextTitleCloserFrom = (closer: string, from: number): { pos: number; afterWs: number } => {
		const cached = cachedTitleClose[closer] ?? { pos: -2, afterWs: -2 };
		if (cached.pos === -1 || cached.pos >= from) {
			return cached;
		}
		const pos = line.indexOf(closer, from);
		if (pos === -1) {
			const none = { pos: -1, afterWs: -1 };
			cachedTitleClose[closer] = none;
			return none;
		}
		let afterWs = pos + 1;
		while (afterWs < len && (line[afterWs] === ' ' || line[afterWs] === '\t')) {
			afterWs += 1;
		}
		const entry = { pos, afterWs };
		cachedTitleClose[closer] = entry;
		return entry;
	};

	while (i < len) {
		const bang = line.indexOf('![', i);
		if (bang === -1) {
			out += line.slice(i);
			break;
		}
		if (bang > i) {
			out += line.slice(i, bang);
		}

		cachedCloseBracket = nextCharFrom(']', bang + 2, cachedCloseBracket);
		if (cachedCloseBracket === -1) {
			out += line.slice(bang).replace(/!\[/g, '!\\[');
			break;
		}

		let k = bang + 2;
		let bracketDepth = 0;
		let closeBracket = -1;
		while (k < len) {
			const ch = line[k];
			if (ch === '\\' && k + 1 < len) {
				if (line[k + 1] === '!' && line[k + 2] === '[') {
					break;
				}
				k += 2;
				continue;
			}
			if (ch === '!' && line[k + 1] === '[') {
				break;
			}
			if (ch === '[') {
				bracketDepth += 1;
			} else if (ch === ']') {
				if (bracketDepth === 0) {
					closeBracket = k;
					break;
				}
				bracketDepth -= 1;
			}
			k += 1;
		}

		if (closeBracket === -1) {
			out += '!\\[';
			i = bang + 2;
			continue;
		}

		const alt = line.slice(bang + 2, closeBracket);
		const trimmedAlt = alt.trim();
		let altEnd = trimmedAlt.length;
		while (altEnd > 0 && (trimmedAlt[altEnd - 1] === '!' || trimmedAlt[altEnd - 1] === '\\')) {
			altEnd -= 1;
		}
		const cleanAlt = trimmedAlt.slice(0, altEnd).trim() || 'external image';
		const afterBracket = closeBracket + 1;

		// Case 1: inline image `![alt](url [title])`
		if (line[afterBracket] === '(') {
			cachedCloseParen = nextCharFrom(')', afterBracket + 1, cachedCloseParen);
			if (cachedCloseParen === -1) {
				out += line.slice(bang).replace(/!\[/g, '!\\[');
				break;
			}
			let p = afterBracket + 1;
			while (p < len && (line[p] === ' ' || line[p] === '\t')) {
				p += 1;
			}
			let url = '';
			if (line[p] === '<') {
				cachedCloseAngle = nextCharFrom('>', p + 1, cachedCloseAngle);
				if (cachedCloseAngle !== -1 && cachedCloseAngle < cachedCloseParen) {
					url = line.slice(p + 1, cachedCloseAngle);
					p = cachedCloseAngle + 1;
				}
			} else {
				const urlStart = p;
				while (
					p < len &&
					line[p] !== ' ' &&
					line[p] !== '\t' &&
					line[p] !== ')' &&
					line[p] !== '(' &&
					line[p] !== '<' &&
					line[p] !== '>' &&
					!(line[p] === '!' && line[p + 1] === '[')
				) {
					p += 1;
				}
				url = line.slice(urlStart, p);
			}

			let closeParen = -1;
			while (p < len && (line[p] === ' ' || line[p] === '\t')) {
				p += 1;
			}
			if (line[p] === ')') {
				closeParen = p;
			} else if (line[p] === '"' || line[p] === "'" || line[p] === '(') {
				const closer = line[p] === '(' ? ')' : (line[p] ?? '"');
				const titleCloser = nextTitleCloserFrom(closer, p + 1);
				if (titleCloser.pos !== -1 && line[titleCloser.afterWs] === ')') {
					closeParen = titleCloser.afterWs;
				}
			}

			if (closeParen !== -1 && /^(?:https?:)?\/\//i.test(url) && !/[\s()<>]/.test(url)) {
				out += `Image: [${cleanAlt}](${url})`;
				i = closeParen + 1;
				continue;
			}
			out += '!\\[';
			i = bang + 2;
			continue;
		}

		// Case 2: reference-style image `![alt][ref]` or `![alt] [ref]`
		let refPos = afterBracket;
		while (refPos < len && (line[refPos] === ' ' || line[refPos] === '\t')) {
			refPos += 1;
		}
		if (line[refPos] === '[') {
			cachedCloseBracket = nextCharFrom(']', refPos + 1, cachedCloseBracket);
			if (cachedCloseBracket !== -1) {
				out += `Image: (${cleanAlt})`;
				i = cachedCloseBracket + 1;
				continue;
			}
			out += line.slice(bang).replace(/!\[/g, '!\\[');
			break;
		}

		// Case 3: shortcut reference image `![alt]`
		if (alt.length > 0) {
			out += `Image: (${cleanAlt})`;
			i = afterBracket;
			continue;
		}

		out += '!\\[';
		i = bang + 2;
	}

	return out.replace(/!\[/g, '!\\[');
}

function startsInterruptingBlock(line: string, cursor: ContainerCursor): boolean {
	const ws = peekAsciiWs(line, cursor);
	const rest = line.slice(ws.endPos);
	if (rest.length === 0) {
		return true;
	}
	if (ws.cols > 3) {
		return false;
	}
	if (rest.startsWith('>')) {
		return true;
	}
	if (/^#{1,6}(?:[ \t]|$)/.test(rest)) {
		return true;
	}
	if (isThematicBreakText(rest)) {
		return true;
	}
	const fenceM = /^(`{3,}|~{3,})([\s\S]*)$/.exec(rest);
	if (fenceM) {
		const marker = fenceM[1] ?? '';
		const trailing = fenceM[2] ?? '';
		if (!(marker[0] === '`' && trailing.includes('`'))) {
			return true;
		}
	}
	// When a container already failed to match, lastMatchedContainer is never a paragraph,
	// so any valid bullet or ordered list marker (including 2., 10., or empty items) closes it.
	if (/^([-*+]|\d{1,9}[.)])(?:[ \t]|$)/.test(rest)) {
		return true;
	}
	return false;
}

export type CommonMarkLineKind =
	| 'code'
	| 'html'
	| 'blank'
	| 'thematic-break'
	| 'atx-heading'
	| 'setext-underline'
	| 'paragraph-start'
	| 'paragraph-cont';

export interface ParagraphLineNode {
	readonly prev: ParagraphLineNode | null;
	readonly text: string;
}

export interface CommonMarkStepperState {
	containers: ContainerFrame[];
	fence: { char: '`' | '~'; len: number; containerDepth: number } | null;
	inParagraph: boolean;
	paragraphHead: ParagraphLineNode | null;
	/**
	 * Set for the user's own notes: also track raw HTML blocks and footnote definitions. Untrusted remote
	 * Markdown never needs this, because its HTML tags are escaped first.
	 */
	trackHtmlAndFootnotes?: boolean;
	/** Open raw HTML block. `end` is `null` when the block ends at the next blank line. */
	htmlBlock?: { end: HtmlBlockEnd | null; containerDepth: number } | null;
}

const HTML_BLOCK_TAGS =
	'address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h1|h2|h3|h4|h5|h6|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul';
const HTML_BLOCK_TAG_START = new RegExp(`^</?(?:${HTML_BLOCK_TAGS})(?:[ \\t>]|/>|$)`, 'i');
const HTML_ATTRIBUTE = '[ \\t]+[A-Za-z_:][\\w.:-]*(?:[ \\t]*=[ \\t]*(?:[^ \\t"\'=<>`]+|\'[^\']*\'|"[^"]*"))?';
const HTML_SINGLE_TAG_LINE = new RegExp(
	`^(?:<[A-Za-z][A-Za-z0-9-]*(?:${HTML_ATTRIBUTE})*[ \\t]*/?>|</[A-Za-z][A-Za-z0-9-]*[ \\t]*>)[ \\t]*$`,
);
const FOOTNOTE_DEFINITION = /^\[\^[^\]\s]+\]:/;

const HTML_RAW_TAG_END = /<\/(?:script|pre|style|textarea)>/i;
/** Whether a line ends the raw HTML block it belongs to. This only finds block limits, tags are removed elsewhere. */
type HtmlBlockEnd = (line: string) => boolean;

/** CommonMark §4.6: how the raw HTML block that starts on this line ends, or `undefined` if none starts. */
function findHtmlBlockEnd(rest: string, canBeSingleTag: boolean): HtmlBlockEnd | null | undefined {
	if (!rest.startsWith('<')) {
		return undefined;
	}
	if (/^<(?:script|pre|style|textarea)(?:[ \t>]|$)/i.test(rest)) {
		return (line) => HTML_RAW_TAG_END.test(line);
	}
	if (rest.startsWith('<!--')) {
		return (line) => line.includes('-->');
	}
	if (rest.startsWith('<?')) {
		return (line) => line.includes('?>');
	}
	if (rest.startsWith('<![CDATA[')) {
		return (line) => line.includes(']]>');
	}
	if (/^<![A-Za-z]/.test(rest)) {
		return (line) => line.includes('>');
	}
	if (HTML_BLOCK_TAG_START.test(rest) || (canBeSingleTag && HTML_SINGLE_TAG_LINE.test(rest))) {
		return null;
	}
	return undefined;
}

function materializeParagraphText(head: ParagraphLineNode | null): string {
	const parts: string[] = [];
	let cur = head;
	while (cur !== null) {
		parts.push(cur.text);
		cur = cur.prev;
	}
	parts.reverse();
	return `${parts.join('\n')}\n`;
}

export function createCommonMarkStepperState(trackHtmlAndFootnotes = false): CommonMarkStepperState {
	return {
		containers: [],
		fence: null,
		inParagraph: false,
		paragraphHead: null,
		...(trackHtmlAndFootnotes ? { trackHtmlAndFootnotes, htmlBlock: null } : {}),
	};
}

export function cloneCommonMarkStepperState(state: CommonMarkStepperState): CommonMarkStepperState {
	return {
		containers: state.containers.map((frame) =>
			frame.type === 'quote' ? { type: 'quote' } : { ...frame },
		),
		fence: state.fence ? { ...state.fence } : null,
		inParagraph: state.inParagraph,
		paragraphHead: state.paragraphHead,
		...(state.trackHtmlAndFootnotes
			? {
					trackHtmlAndFootnotes: true,
					htmlBlock: state.htmlBlock ? { ...state.htmlBlock } : null,
				}
			: {}),
	};
}

export interface ClosingLinePrefixes {
	/** Canonical prefix for containers already open in `state` that matched on the closing line (safe to emit before a visible tail). */
	matchedExistingPrefix: string;
	/** Canonical prefix for `stepCommonMarkLine` (matched existing containers plus any Phase-2 quote/list containers opened by `rawLinePrefix`). */
	structuralPrefix: string;
	/** True iff `rawLinePrefix` opened at least one new Phase-2 quote/list container beyond the matched existing containers. */
	openedNewContainer: boolean;
}

/**
 * Returns true when `rawLinePrefix` consists strictly of markers matching already-open
 * CommonMark containers in `state.containers` plus horizontal whitespace, with no
 * new container opened and no remaining inline text.
 */
export function isOnlyExistingContainerPrefixAndWs(
	state: CommonMarkStepperState,
	rawLinePrefix: string,
	hiddenFrames?: ReadonlySet<ContainerFrame>,
): boolean {
	const { containers } = state;
	const cursor: ContainerCursor = { pos: 0, col: 0, virtualSpaces: 0 };
	for (let idx = 0; idx < containers.length; idx += 1) {
		const frame = containers[idx];
		if (!frame) break;
		if (hiddenFrames?.has(frame)) {
			continue;
		}
		if (frame.type === 'quote') {
			const ws = peekAsciiWs(rawLinePrefix, cursor);
			if (ws.cols <= 3 && rawLinePrefix[ws.endPos] === '>') {
				cursor.pos = ws.endPos + 1;
				cursor.col = cursor.col - cursor.virtualSpaces + ws.cols + 1;
				cursor.virtualSpaces = 0;
				if (rawLinePrefix[cursor.pos] === ' ') {
					cursor.pos += 1;
					cursor.col += 1;
				} else if (rawLinePrefix[cursor.pos] === '\t') {
					const tabWidth = 4 - (cursor.col % 4);
					cursor.pos += 1;
					cursor.col += tabWidth;
					cursor.virtualSpaces = tabWidth - 1;
				}
			} else {
				break;
			}
		} else {
			if (isRestBlankAscii(rawLinePrefix, cursor.pos)) {
				return true;
			}
			const ws = peekAsciiWs(rawLinePrefix, cursor);
			if (ws.cols >= frame.indentCols) {
				consumeAsciiCols(rawLinePrefix, cursor, frame.indentCols);
			} else {
				break;
			}
		}
	}
	return isRestBlankAscii(rawLinePrefix, cursor.pos);
}

/**
 * Matches `rawLinePrefix` (the source prefix before a closing `%%` on the final line of a
 * multi-line comment) against active `state.containers` (Phase 1) and any newly opened
 * CommonMark quote/list containers (Phase 2) using exact column/tab rules with zero
 * surplus leading indentation.
 */
export function buildClosingLinePrefixes(
	state: CommonMarkStepperState,
	rawLinePrefix: string,
	hiddenFrames?: ReadonlySet<ContainerFrame>,
): ClosingLinePrefixes {
	const { containers } = state;
	const probeLine = `${rawLinePrefix}x`;
	const cursor: ContainerCursor = { pos: 0, col: 0, virtualSpaces: 0 };
	let matchedExistingPrefix = '';
	let matchedPhase1Prefix = '';
	let matchedContainers = 0;

	for (let idx = 0; idx < containers.length; idx += 1) {
		const frame = containers[idx];
		if (!frame) break;
		if (frame.type === 'quote') {
			const ws = peekAsciiWs(probeLine, cursor);
			if (ws.cols <= 3 && probeLine[ws.endPos] === '>') {
				cursor.pos = ws.endPos + 1;
				cursor.col = cursor.col - cursor.virtualSpaces + ws.cols + 1;
				cursor.virtualSpaces = 0;
				if (probeLine[cursor.pos] === ' ') {
					cursor.pos += 1;
					cursor.col += 1;
				} else if (probeLine[cursor.pos] === '\t') {
					const tabWidth = 4 - (cursor.col % 4);
					cursor.pos += 1;
					cursor.col += tabWidth;
					cursor.virtualSpaces = tabWidth - 1;
				}
				matchedPhase1Prefix += '> ';
				if (!hiddenFrames?.has(frame)) {
					matchedExistingPrefix += '> ';
				}
				matchedContainers += 1;
			} else {
				break;
			}
		} else {
			const ws = peekAsciiWs(probeLine, cursor);
			if (ws.cols >= frame.indentCols) {
				consumeAsciiCols(probeLine, cursor, frame.indentCols);
				const indentStr = ' '.repeat(frame.indentCols);
				matchedPhase1Prefix += indentStr;
				if (!hiddenFrames?.has(frame)) {
					matchedExistingPrefix += indentStr;
				}
				matchedContainers += 1;
			} else {
				break;
			}
		}
	}

	if (
		state.fence === null &&
		state.inParagraph &&
		matchedContainers < containers.length &&
		!startsInterruptingBlock(probeLine, cursor)
	) {
		return {
			matchedExistingPrefix,
			structuralPrefix: matchedPhase1Prefix,
			openedNewContainer: false,
		};
	}

	let inParagraph = matchedContainers < containers.length ? false : state.inParagraph;
	let depth = matchedContainers;
	let structuralPrefix = matchedPhase1Prefix;
	let openedNewContainer = false;

	while (depth < MAX_CONTAINER_DEPTH) {
		const ws = peekAsciiWs(probeLine, cursor);
		if (ws.cols > 3 || ws.endPos >= probeLine.length) {
			break;
		}
		const rest = probeLine.slice(ws.endPos);
		if (rest.startsWith('>')) {
			cursor.pos = ws.endPos + 1;
			cursor.col = cursor.col - cursor.virtualSpaces + ws.cols + 1;
			cursor.virtualSpaces = 0;
			if (probeLine[cursor.pos] === ' ') {
				cursor.pos += 1;
				cursor.col += 1;
			} else if (probeLine[cursor.pos] === '\t') {
				const tabWidth = 4 - (cursor.col % 4);
				cursor.pos += 1;
				cursor.col += tabWidth;
				cursor.virtualSpaces = tabWidth - 1;
			}
			structuralPrefix += `${' '.repeat(ws.cols)}> `;
			depth += 1;
			openedNewContainer = true;
			inParagraph = false;
			continue;
		}

		const listMatch = /^([-*+]|(\d{1,9})[.)])([ \t]+|$)/.exec(rest);
		if (listMatch) {
			const markerText = listMatch[1] ?? '';
			const orderedDigits = listMatch[2];
			const afterMarkerPos = ws.endPos + markerText.length;
			const sepCursor: ContainerCursor = {
				pos: afterMarkerPos,
				col: cursor.col - cursor.virtualSpaces + ws.cols + markerText.length,
				virtualSpaces: 0,
			};
			const sepWs = peekAsciiWs(probeLine, sepCursor);
			const canInterruptParagraph = orderedDigits === undefined || Number.parseInt(orderedDigits, 10) === 1;
			if (inParagraph && !canInterruptParagraph) {
				break;
			}
			const spaceCols = sepWs.cols > 4 ? 1 : Math.max(1, sepWs.cols);
			cursor.pos = afterMarkerPos;
			cursor.col = sepCursor.col;
			cursor.virtualSpaces = 0;
			consumeAsciiCols(probeLine, cursor, spaceCols);
			structuralPrefix += `${' '.repeat(ws.cols)}${markerText}${' '.repeat(spaceCols)}`;
			depth += 1;
			openedNewContainer = true;
			inParagraph = false;
			continue;
		}

		break;
	}

	return {
		matchedExistingPrefix,
		structuralPrefix,
		openedNewContainer,
	};
}

/**
 * Advances a CommonMark 0.31.2 container/fence/block state machine by one line
 * (raw HTML blocks and footnotes only when `state.trackHtmlAndFootnotes` is set)
 * and returns the line's exact block classification.
 */
export function stepCommonMarkLine(
	state: CommonMarkStepperState,
	currentLine: string,
): CommonMarkLineKind {
	const { containers } = state;

	// Phase 1: match active CommonMark containers strictly using ASCII spaces and tabs.
	const cursor: ContainerCursor = { pos: 0, col: 0, virtualSpaces: 0 };
	let matchedContainers = 0;
	for (let idx = 0; idx < containers.length; idx += 1) {
		const frame = containers[idx];
		if (!frame) break;
		if (frame.type === 'quote') {
			const ws = peekAsciiWs(currentLine, cursor);
			if (ws.cols <= 3 && currentLine[ws.endPos] === '>') {
				cursor.pos = ws.endPos + 1;
				cursor.col = cursor.col - cursor.virtualSpaces + ws.cols + 1;
				cursor.virtualSpaces = 0;
				if (currentLine[cursor.pos] === ' ') {
					cursor.pos += 1;
					cursor.col += 1;
				} else if (currentLine[cursor.pos] === '\t') {
					const tabWidth = 4 - (cursor.col % 4);
					cursor.pos += 1;
					cursor.col += tabWidth;
					cursor.virtualSpaces = tabWidth - 1;
				}
				matchedContainers += 1;
			} else {
				break;
			}
		} else {
			if (isRestBlankAscii(currentLine, cursor.pos)) {
				// CommonMark §5.2: an empty list item terminates at a following blank line.
				if (frame.emptyOnFirstLine) {
					break;
				}
				matchedContainers += 1;
				continue;
			}
			const ws = peekAsciiWs(currentLine, cursor);
			if (ws.cols >= frame.indentCols) {
				consumeAsciiCols(currentLine, cursor, frame.indentCols);
				frame.emptyOnFirstLine = false;
				matchedContainers += 1;
			} else {
				break;
			}
		}
	}

	const startsHtmlOrFootnote = (): boolean => {
		if (!state.trackHtmlAndFootnotes) {
			return false;
		}
		const ws = peekAsciiWs(currentLine, cursor);
		const rest = currentLine.slice(ws.endPos);
		return ws.cols <= 3 && (FOOTNOTE_DEFINITION.test(rest) || findHtmlBlockEnd(rest, false) !== undefined);
	};

	// Handle CommonMark lazy paragraph continuation when container matching drops mid-paragraph.
	if (
		state.fence === null &&
		state.inParagraph &&
		matchedContainers < containers.length &&
		!startsInterruptingBlock(currentLine, cursor) &&
		!startsHtmlOrFootnote()
	) {
		const lazyWs = peekAsciiWs(currentLine, cursor);
		state.paragraphHead = { prev: state.paragraphHead, text: currentLine.slice(lazyWs.endPos) };
		return 'paragraph-cont';
	}

	if (matchedContainers < containers.length) {
		containers.length = matchedContainers;
		state.inParagraph = false;
		state.paragraphHead = null;
	}

	// If the fence's enclosing container ended, the fenced code block ended with it.
	if (state.fence !== null && containers.length < state.fence.containerDepth) {
		state.fence = null;
		state.inParagraph = false;
		state.paragraphHead = null;
	}

	if (state.fence !== null) {
		const ws = peekAsciiWs(currentLine, cursor);
		const restAfterWs = currentLine.slice(ws.endPos);
		const closeMatch = /^(`{3,}|~{3,})[ \t]*$/.exec(restAfterWs);
		const closeMarker = closeMatch?.[1] ?? '';
		const closeChar = closeMarker[0] === '~' ? '~' : '`';
		const isValidClose =
			closeMatch !== null &&
			ws.cols <= 3 &&
			closeChar === state.fence.char &&
			closeMarker.length >= state.fence.len;

		if (isValidClose) {
			state.fence = null;
		}
		return 'code';
	}

	if (state.htmlBlock && containers.length < state.htmlBlock.containerDepth) {
		state.htmlBlock = null;
	}
	if (state.htmlBlock) {
		const isBlank = isRestBlankAscii(currentLine, cursor.pos);
		const { end } = state.htmlBlock;
		if (end === null ? isBlank : end(currentLine.slice(cursor.pos))) {
			state.htmlBlock = null;
		}
		return isBlank ? 'blank' : 'html';
	}

	// Phase 2: open any new CommonMark containers (blockquotes / list items) up to MAX_CONTAINER_DEPTH.
	let openedNewContainer = false;
	while (containers.length < MAX_CONTAINER_DEPTH) {
		const ws = peekAsciiWs(currentLine, cursor);
		if (ws.cols > 3 || ws.endPos >= currentLine.length) {
			break;
		}
		const rest = currentLine.slice(ws.endPos);
		// CommonMark precedence: thematic break (`* * *`, `- - -`, `_ _ _`) beats list marker parsing.
		if (!state.inParagraph && isThematicBreakText(rest)) {
			break;
		}
		if (state.inParagraph && isThematicBreakText(rest) && !/^-+[ \t]*$/.test(rest)) {
			break;
		}

		if (rest.startsWith('>')) {
			cursor.pos = ws.endPos + 1;
			cursor.col = cursor.col - cursor.virtualSpaces + ws.cols + 1;
			cursor.virtualSpaces = 0;
			if (currentLine[cursor.pos] === ' ') {
				cursor.pos += 1;
				cursor.col += 1;
			} else if (currentLine[cursor.pos] === '\t') {
				const tabWidth = 4 - (cursor.col % 4);
				cursor.pos += 1;
				cursor.col += tabWidth;
				cursor.virtualSpaces = tabWidth - 1;
			}
			containers.push({ type: 'quote' });
			openedNewContainer = true;
			state.inParagraph = false;
			state.paragraphHead = null;
			continue;
		}

		const listMatch = /^([-*+]|(\d{1,9})[.)])([ \t]+|$)/.exec(rest);
		if (listMatch) {
			const markerText = listMatch[1] ?? '';
			const orderedDigits = listMatch[2];
			const afterMarkerPos = ws.endPos + markerText.length;
			const sepCursor: ContainerCursor = {
				pos: afterMarkerPos,
				col: cursor.col - cursor.virtualSpaces + ws.cols + markerText.length,
				virtualSpaces: 0,
			};
			const sepWs = peekAsciiWs(currentLine, sepCursor);
			const restAfterItemIsBlank = sepWs.endPos >= currentLine.length;

			// CommonMark §5.2: only non-empty bullet or ordered `1.`/`1)` markers can interrupt a paragraph.
			const canInterruptParagraph =
				!restAfterItemIsBlank && (orderedDigits === undefined || Number.parseInt(orderedDigits, 10) === 1);
			if (state.inParagraph && !canInterruptParagraph) {
				break;
			}

			const spaceCols = restAfterItemIsBlank || sepWs.cols > 4 ? 1 : Math.max(1, sepWs.cols);
			const indentCols = ws.cols + markerText.length + spaceCols;
			cursor.pos = afterMarkerPos;
			cursor.col = sepCursor.col;
			cursor.virtualSpaces = 0;
			if (!restAfterItemIsBlank) {
				consumeAsciiCols(currentLine, cursor, spaceCols);
			}
			containers.push({ type: 'list', indentCols, emptyOnFirstLine: restAfterItemIsBlank });
			openedNewContainer = true;
			state.inParagraph = false;
			state.paragraphHead = null;
			continue;
		}

		const footnoteMatch = state.trackHtmlAndFootnotes ? FOOTNOTE_DEFINITION.exec(rest) : null;
		if (footnoteMatch) {
			// Later paragraphs of a footnote are indented by four columns, like the content of a list item.
			cursor.pos = ws.endPos + footnoteMatch[0].length;
			cursor.col = cursor.col - cursor.virtualSpaces + ws.cols + footnoteMatch[0].length;
			cursor.virtualSpaces = 0;
			consumeAsciiCols(currentLine, cursor, peekAsciiWs(currentLine, cursor).cols);
			containers.push({ type: 'list', indentCols: 4, emptyOnFirstLine: false });
			openedNewContainer = true;
			state.inParagraph = false;
			state.paragraphHead = null;
			continue;
		}

		break;
	}

	const bodyWs = peekAsciiWs(currentLine, cursor);
	const bodyRest = currentLine.slice(bodyWs.endPos);

	if (bodyRest.length === 0) {
		state.inParagraph = false;
		state.paragraphHead = null;
		return 'blank';
	}

	if (state.trackHtmlAndFootnotes && bodyWs.cols <= 3) {
		const end = findHtmlBlockEnd(bodyRest, !state.inParagraph);
		if (end !== undefined) {
			if (end === null || !end(bodyRest)) {
				state.htmlBlock = { end, containerDepth: containers.length };
			}
			state.inParagraph = false;
			state.paragraphHead = null;
			return 'html';
		}
	}

	// Check opening fenced code block (0..3 columns of remaining ASCII indentation).
	const openFenceMatch = bodyWs.cols <= 3 ? /^(`{3,}|~{3,})([\s\S]*)$/.exec(bodyRest) : null;
	if (openFenceMatch) {
		const marker = openFenceMatch[1] ?? '';
		const trailing = openFenceMatch[2] ?? '';
		const char = marker[0] === '~' ? '~' : '`';
		if (!(char === '`' && trailing.includes('`'))) {
			state.fence = {
				char,
				len: marker.length,
				containerDepth: containers.length,
			};
			state.inParagraph = false;
			state.paragraphHead = null;
			return 'code';
		}
	}

	// Check CommonMark indented code block (4+ remaining columns when not continuing a paragraph).
	if (!state.inParagraph && bodyWs.cols >= 4) {
		state.paragraphHead = null;
		return 'code';
	}

	const isSetextCandidate =
		!openedNewContainer && state.inParagraph && bodyWs.cols <= 3 && /^(?:=+|-+)[ \t]*$/.test(bodyRest);
	const isAtxHeading = bodyWs.cols <= 3 && /^#{1,6}(?:[ \t]|$)/.test(bodyRest);
	const isThematicBreak = bodyWs.cols <= 3 && isThematicBreakText(bodyRest);

	if (isSetextCandidate) {
		// CommonMark §4.3 / §4.7: strip leading complete link reference definitions before
		// accepting a Setext underline; if nothing remains, `---` is a thematic break while
		// `===`, `--`, and `-` stay open as paragraph text.
		const remainder = stripLeadingLinkRefDefs(materializeParagraphText(state.paragraphHead));
		if (remainder.length > 0) {
			state.inParagraph = false;
			state.paragraphHead = null;
			return 'setext-underline';
		}
		if (isThematicBreak) {
			state.inParagraph = false;
			state.paragraphHead = null;
			return 'thematic-break';
		}
		state.paragraphHead = { prev: null, text: bodyRest };
		state.inParagraph = true;
		return 'paragraph-cont';
	}
	if (isAtxHeading) {
		state.inParagraph = false;
		state.paragraphHead = null;
		return 'atx-heading';
	}
	if (isThematicBreak) {
		state.inParagraph = false;
		state.paragraphHead = null;
		return 'thematic-break';
	}

	const wasInParagraph = state.inParagraph;
	state.inParagraph = true;
	state.paragraphHead = { prev: state.paragraphHead, text: bodyRest };
	return wasInParagraph && !openedNewContainer ? 'paragraph-cont' : 'paragraph-start';
}

/**
 * Shared CommonMark 0.31 container/fence walker (with no HTML-block states needed
 * because all non-autolink raw HTML tags are escaped to `&lt;`).
 * When `onLine` is provided, emits each line classified as `'code'` (fenced or indented)
 * or `'prose'`; always returns the closing fence string needed at EOF (or `null`).
 */
function walkCommonMarkBlocks(
	lines: readonly string[],
	onLine?: (line: string, kind: 'code' | 'prose') => void,
): string | null {
	const state = createCommonMarkStepperState();
	for (const currentLine of lines) {
		const kind = stepCommonMarkLine(state, currentLine);
		onLine?.(currentLine, kind === 'code' ? 'code' : 'prose');
	}
	if (state.fence !== null) {
		const closePrefix = buildContainerClosePrefix(state.containers, state.fence.containerDepth);
		return `${closePrefix}${state.fence.char.repeat(state.fence.len)}`;
	}
	return null;
}

/**
 * Neutralizes executable Obsidian plugin directives, Templater tags (including inside
 * code fences), inline and codeblock Dataview/DataviewJS queries, all non-autolink raw
 * HTML tags/comments/embeds, managed GitWeave HTML and Obsidian comment markers, and
 * remote tracking images inside untrusted remote Markdown in linear time, then closes
 * any unclosed fence based on the exact final sanitized text.
 */
export function sanitizeUntrustedRemoteMarkdown(markdown: string): string {
	let cut = MAX_REMOTE_MARKDOWN_CHARS;
	if (markdown.length > cut) {
		const code = markdown.charCodeAt(cut - 1);
		if (code >= 0xd800 && code <= 0xdbff) {
			cut -= 1;
		}
	}
	const truncatedInput =
		markdown.length > MAX_REMOTE_MARKDOWN_CHARS
			? `${markdown.slice(0, cut)}\n\n_[Remote content truncated at 200,000 characters by GitWeave.]_`
			: markdown;

	const preNormalized = truncatedInput
		.replace(/^\uFEFF/, '')
		.replace(/\r\n?|[\u2028\u2029]/g, '\n')
		.replace(/<%/g, '&lt;%')
		.replace(/%>/g, '%&gt;')
		.replace(/<!--\s*\/?gitweave:/gi, '&lt;!-- gitweave:')
		.replace(/%{2,}/g, (run) => '\\%'.repeat(run.length));
	const preSanitized = sanitizeRawHtmlTags(preNormalized, false).replace(/(`[\s>]*)(\$=|=(?!=))/g, '$1\\$2');

	// Phase A: statefully track container depth across lines and unconditionally neutralize
	// depth-cap tails, non-allowlisted fence languages, and leading Dataview queries.
	const phaseAState = createCommonMarkStepperState();
	const preLines = preSanitized.split('\n').map((line) => {
		const existing = matchExistingContainerPrefix(phaseAState.containers, line);
		const insideContinuingFence =
			phaseAState.fence !== null && existing.matchedContainers === phaseAState.containers.length;
		const uni = insideContinuingFence
			? splitUnicodeLineContainers(line)
			: splitUnicodeLineContainers(line, existing.matchedContainers, existing.pos);
		let nextLine = line;
		if (uni.capped) {
			const neutralizedTail = uni.rest
				.replace(/(`{3,}|~{3,})/g, '\\$1')
				.replace(/>/g, '\\>')
				.replace(/^\[\^/, '\\[^')
				.replace(/^(\s*)([-*+]|(\d{1,9})([.)]))/, (_m, s: string, m: string, d?: string, p?: string) =>
					d ? `${s}${d}\\${p ?? ''}` : `${s}\\${m}`,
				)
				.replace(/(^|[\s>])(\$=|=(?!=))/g, '$1\\$2');
			nextLine = `${uni.prefix}${neutralizedTail}`;
		} else {
			const uniFence = /^(`{3,}|~{3,})(\s*)(\S+)?([\s\S]*)$/.exec(uni.rest);
			if (uniFence) {
				const marker = uniFence[1] ?? '';
				const lang = (uniFence[3] ?? '').trim();
				const trailing = `${uniFence[2] ?? ''}${lang}${uniFence[4] ?? ''}`;
				const mChar = marker[0] === '~' ? '~' : '`';
				if (!(mChar === '`' && trailing.includes('`')) && lang.length > 0 && !SAFE_FENCE_LANGS.has(lang.toLowerCase())) {
					nextLine = `${uni.prefix}${marker}text`;
				}
			} else {
				const escapedRest = escapeLeadingDataviewQuery(uni.rest);
				if (escapedRest !== uni.rest) {
					nextLine = `${uni.prefix}${escapedRest}`;
				}
			}
		}
		stepCommonMarkLine(phaseAState, nextLine);
		return nextLine;
	});

	// Phase B: neutralize image embeds on prose lines and escape `![` on code lines.
	const out: string[] = [];
	walkCommonMarkBlocks(preLines, (line, kind) => {
		out.push(kind === 'code' ? line.replace(/!\[/g, '!\\[') : neutralizeImagesOnLine(line));
	});

	// Phase C: idempotent escape-only linear post-pass invariant so no rewrite boundary can splice a live token.
	const joined = out.join('\n');
	const postSanitized = sanitizeRawHtmlTags(
		joined
			.replace(/<%/g, '&lt;%')
			.replace(/%>/g, '%&gt;')
			.replace(/<!--\s*\/?gitweave:/gi, '&lt;!-- gitweave:')
			.replace(/%{2,}/g, (run) => '\\%'.repeat(run.length)),
		true,
	)
		.replace(/(`[\s>]*)(\$=|=(?!=))/g, '$1\\$2')
		.replace(/!\[/g, '!\\[');

	// Phase D: determine EOF fence closure strictly from the final post-processed text so nothing can invalidate it.
	const closer = walkCommonMarkBlocks(postSanitized.split('\n'));
	return closer !== null ? `${postSanitized}\n${closer}` : postSanitized;
}
