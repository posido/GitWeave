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
	malformed?: boolean;
	complexKeys?: ReadonlySet<string>;
	duplicateKeys?: ReadonlySet<string>;
}

function collectDuplicateJsonRootKeys(jsonText: string): Set<string> {
	const seen = new Set<string>();
	const duplicates = new Set<string>();
	let depth = 0;
	let i = 0;
	const len = jsonText.length;
	while (i < len) {
		const ch = jsonText[i];
		if (ch === '"') {
			const start = i;
			i += 1;
			while (i < len) {
				if (jsonText[i] === '\\') {
					i += 2;
					continue;
				}
				if (jsonText[i] === '"') {
					i += 1;
					break;
				}
				i += 1;
			}
			if (depth === 1) {
				let next = i;
				while (next < len && /\s/.test(jsonText[next] ?? '')) {
					next += 1;
				}
				if (jsonText[next] === ':') {
					const decoded: unknown = JSON.parse(jsonText.slice(start, i));
					if (typeof decoded === 'string') {
						const normKey = decoded.trim().toLowerCase();
						if (normKey) {
							if (seen.has(normKey)) {
								duplicates.add(normKey);
							} else {
								seen.add(normKey);
							}
						}
					}
				}
			}
			continue;
		}
		if (ch === '{' || ch === '[') {
			depth += 1;
		} else if (ch === '}' || ch === ']') {
			depth -= 1;
		}
		i += 1;
	}
	return duplicates;
}

const BLOCK_SCALAR_HEADER_RE = /^[|>](?:[+-]?[1-9]?|[1-9][+-])(?:[ \t]+#.*)?$/;

interface ConsumedYamlProps {
	hasTag: boolean;
	hasAnchor: boolean;
	rest: string;
	malformed: boolean;
}

function consumeLeadingYamlProperties(raw: string): ConsumedYamlProps {
	let s = raw;
	let hasTag = false;
	let hasAnchor = false;
	while (s.startsWith('!') || s.startsWith('&')) {
		if (s[0] === '!') {
			if (hasTag) {
				return { hasTag, hasAnchor, rest: s, malformed: true };
			}
			hasTag = true;
			if (s[1] === '<') {
				const closeGt = s.indexOf('>', 2);
				if (closeGt <= 2 || /\s/.test(s.slice(2, closeGt))) {
					return { hasTag, hasAnchor, rest: s, malformed: true };
				}
				const afterIdx = closeGt + 1;
				if (afterIdx < s.length && s[afterIdx] !== ' ' && s[afterIdx] !== '\t') {
					return { hasTag, hasAnchor, rest: s, malformed: true };
				}
				s = trimStartSpacesAndTabs(s.slice(afterIdx));
			} else {
				let end = 1;
				while (end < s.length && !/[\s,[\]{}]/.test(s[end] ?? '')) {
					end += 1;
				}
				if (end < s.length && s[end] !== ' ' && s[end] !== '\t') {
					return { hasTag, hasAnchor, rest: s, malformed: true };
				}
				s = trimStartSpacesAndTabs(s.slice(end));
			}
		} else {
			if (hasAnchor) {
				return { hasTag, hasAnchor, rest: s, malformed: true };
			}
			hasAnchor = true;
			let end = 1;
			while (end < s.length && !/[\s,[\]{}]/.test(s[end] ?? '')) {
				end += 1;
			}
			if (end === 1 || (end < s.length && s[end] !== ' ' && s[end] !== '\t')) {
				return { hasTag, hasAnchor, rest: s, malformed: true };
			}
			s = trimStartSpacesAndTabs(s.slice(end));
		}
	}
	return { hasTag, hasAnchor, rest: s, malformed: false };
}

function consumeYamlDoubleQuoteEscape(text: string, backslashIdx: number): number {
	const nextIdx = backslashIdx + 1;
	if (nextIdx >= text.length) {
		return nextIdx;
	}
	const esc = text[nextIdx] ?? '';
	if (/^[0abt\tnvfre "/\\N_LP]$/.test(esc)) {
		return nextIdx + 1;
	}
	if (esc === 'x') {
		return /^[0-9A-Fa-f]{2}/.test(text.slice(nextIdx + 1)) ? nextIdx + 3 : -1;
	}
	if (esc === 'u') {
		return /^[0-9A-Fa-f]{4}/.test(text.slice(nextIdx + 1)) ? nextIdx + 5 : -1;
	}
	if (esc === 'U') {
		const hex = /^[0-9A-Fa-f]{8}/.exec(text.slice(nextIdx + 1))?.[0];
		return hex !== undefined && Number.parseInt(hex, 16) <= 0x10ffff ? nextIdx + 9 : -1;
	}
	return -1;
}

function classifyPlainOrAliasYamlValue(rawNoCommentAscii: string): { malformed: boolean; isAlias: boolean } {
	const props = consumeLeadingYamlProperties(rawNoCommentAscii);
	if (props.malformed) {
		return { malformed: true, isAlias: false };
	}
	const afterProps = props.rest;
	if (afterProps.startsWith('*')) {
		if (props.hasTag || props.hasAnchor) {
			return { malformed: true, isAlias: false };
		}
		return /^\*[^\s,[\]{}]+$/.test(afterProps)
			? { malformed: false, isAlias: true }
			: { malformed: true, isAlias: false };
	}
	if (
		afterProps.startsWith('&') ||
		afterProps.startsWith('!') ||
		/^(?:[@`%|>,\]}["'[{]|[-?:](?:[ \t]|$))/.test(afterProps)
	) {
		return { malformed: true, isAlias: false };
	}
	return { malformed: false, isAlias: false };
}

function parseBlockScalarContentCol(rawHeaderAscii: string, parentCol: number): number | null {
	const cIdx = rawHeaderAscii.startsWith('#') ? 0 : rawHeaderAscii.search(/[ \t]#/);
	const noComment = cIdx === -1 ? rawHeaderAscii : trimEndSpacesAndTabs(rawHeaderAscii.slice(0, cIdx));
	const lastWs = Math.max(noComment.lastIndexOf(' '), noComment.lastIndexOf('\t'));
	const headerToken = lastWs === -1 ? noComment : noComment.slice(lastWs + 1);
	const digitMatch = /([1-9])/.exec(headerToken);
	return digitMatch ? parentCol + Number(digitMatch[1]) : null;
}

interface YamlFlowFrame {
	bracket: '[' | '{';
	sawColon: boolean;
	hasContent: boolean;
	explicitQuestion: boolean;
	crossedLine: boolean;
	crossedLineBeforeColon: boolean;
}

function advanceYamlFlowOrQuoteLine(
	segment: string,
	flowStack: YamlFlowFrame[],
	initialQuoteChar: '"' | "'" | null,
	initialFlowTokenStart: boolean,
	initialJustClosedJsonNode = false,
	initialJustClosedAlias = false,
	initialEndedPlainByComment = false,
	initialNodeHasTag = false,
	initialNodeHasAnchor = false,
	allowTailAfterClose = false,
): {
	quoteChar: '"' | "'" | null;
	flowTokenStart: boolean;
	justClosedJsonNode: boolean;
	justClosedAlias: boolean;
	endedPlainByComment: boolean;
	nodeHasTag: boolean;
	nodeHasAnchor: boolean;
	malformed: boolean;
	closedEndIndex?: number;
} {
	const fail = {
		quoteChar: null as '"' | "'" | null,
		flowTokenStart: false,
		justClosedJsonNode: false,
		justClosedAlias: false,
		endedPlainByComment: false,
		nodeHasTag: false,
		nodeHasAnchor: false,
		malformed: true,
	};
	let quoteChar = initialQuoteChar;
	let flowTokenStart = initialFlowTokenStart;
	let justClosedJsonNode = initialJustClosedJsonNode;
	let justClosedAlias = initialJustClosedAlias;
	let endedPlainByComment = initialEndedPlainByComment;
	let nodeHasTag = initialNodeHasTag;
	let nodeHasAnchor = initialNodeHasAnchor;
	let i = 0;
	const len = segment.length;
	while (i < len) {
		const ch = segment[i];
		if (quoteChar === '"') {
			if (ch === '\\') {
				const nextI = consumeYamlDoubleQuoteEscape(segment, i);
				if (nextI === -1) {
					return fail;
				}
				i = nextI;
				continue;
			}
			if (ch === '"') {
				quoteChar = null;
				flowTokenStart = false;
				justClosedJsonNode = true;
				justClosedAlias = false;
				endedPlainByComment = false;
				nodeHasTag = false;
				nodeHasAnchor = false;
				i += 1;
				if (flowStack.length === 0) {
					const tail = segment.slice(i);
					const tailAscii = trimSpacesAndTabs(tail);
					if (tailAscii.length > 0 && !(tailAscii.startsWith('#') && /^[ \t]/.test(tail))) {
						return fail;
					}
					return {
						quoteChar: null,
						flowTokenStart: false,
						justClosedJsonNode: false,
						justClosedAlias: false,
						endedPlainByComment: false,
						nodeHasTag: false,
						nodeHasAnchor: false,
						malformed: false,
					};
				}
				continue;
			}
			i += 1;
			continue;
		}
		if (quoteChar === "'") {
			if (ch === "'") {
				if (segment[i + 1] === "'") {
					i += 2;
					continue;
				}
				quoteChar = null;
				flowTokenStart = false;
				justClosedJsonNode = true;
				justClosedAlias = false;
				endedPlainByComment = false;
				nodeHasTag = false;
				nodeHasAnchor = false;
				i += 1;
				if (flowStack.length === 0) {
					const tail = segment.slice(i);
					const tailAscii = trimSpacesAndTabs(tail);
					if (tailAscii.length > 0 && !(tailAscii.startsWith('#') && /^[ \t]/.test(tail))) {
						return fail;
					}
					return {
						quoteChar: null,
						flowTokenStart: false,
						justClosedJsonNode: false,
						justClosedAlias: false,
						endedPlainByComment: false,
						nodeHasTag: false,
						nodeHasAnchor: false,
						malformed: false,
					};
				}
				continue;
			}
			i += 1;
			continue;
		}
		if (ch === ' ' || ch === '\t') {
			i += 1;
			continue;
		}
		if (ch === '#' && (i === 0 || segment[i - 1] === ' ' || segment[i - 1] === '\t')) {
			if (flowStack.length > 0 && !flowTokenStart && !justClosedJsonNode && !justClosedAlias) {
				endedPlainByComment = true;
			}
			break;
		}
		if (ch === '?' && flowTokenStart && (i + 1 >= len || /[ \t,[\]{}]/.test(segment[i + 1] ?? ''))) {
			const top = flowStack[flowStack.length - 1];
			if (top?.sawColon || top?.hasContent || nodeHasTag || nodeHasAnchor) {
				return fail;
			}
			if (top) {
				top.hasContent = true;
				top.explicitQuestion = true;
			}
			justClosedJsonNode = false;
			justClosedAlias = false;
			endedPlainByComment = false;
			nodeHasTag = false;
			nodeHasAnchor = false;
			i += 1;
			continue;
		}
		if ((ch === '!' || ch === '&') && flowTokenStart) {
			const top = flowStack[flowStack.length - 1];
			if (ch === '!') {
				if (nodeHasTag) {
					return fail;
				}
				nodeHasTag = true;
			} else {
				if (nodeHasAnchor || i + 1 >= len || /[ \t,[\]{}]/.test(segment[i + 1] ?? '')) {
					return fail;
				}
				nodeHasAnchor = true;
			}
			if (ch === '!' && segment[i + 1] === '<') {
				const closeGt = segment.indexOf('>', i + 2);
				if (
					closeGt <= i + 2 ||
					/\s/.test(segment.slice(i + 2, closeGt)) ||
					(closeGt + 1 < len && !/[ \t,\]}]/.test(segment[closeGt + 1] ?? ''))
				) {
					return fail;
				}
				i = closeGt + 1;
				if (top) {
					top.hasContent = true;
				}
				justClosedJsonNode = false;
				justClosedAlias = false;
				endedPlainByComment = false;
				continue;
			}
			while (i < len && !/[ \t,[\]{}]/.test(segment[i] ?? '')) {
				i += 1;
			}
			if (segment[i] === '[' || segment[i] === '{') {
				return fail;
			}
			if (top) {
				top.hasContent = true;
			}
			justClosedJsonNode = false;
			justClosedAlias = false;
			endedPlainByComment = false;
			continue;
		}
		if ((ch === '"' || ch === "'") && flowTokenStart) {
			const top = flowStack[flowStack.length - 1];
			if (top) {
				top.hasContent = true;
			}
			quoteChar = ch;
			flowTokenStart = false;
			justClosedJsonNode = false;
			justClosedAlias = false;
			endedPlainByComment = false;
			nodeHasTag = false;
			nodeHasAnchor = false;
			i += 1;
			continue;
		}
		if (ch === '[' || ch === '{') {
			if (flowStack.length > 0 && !flowTokenStart) {
				return fail;
			}
			const parentTop = flowStack[flowStack.length - 1];
			if (parentTop) {
				parentTop.hasContent = true;
			}
			flowStack.push({
				bracket: ch,
				sawColon: false,
				hasContent: false,
				explicitQuestion: false,
				crossedLine: false,
				crossedLineBeforeColon: false,
			});
			flowTokenStart = true;
			justClosedJsonNode = false;
			justClosedAlias = false;
			endedPlainByComment = false;
			nodeHasTag = false;
			nodeHasAnchor = false;
			i += 1;
			continue;
		}
		if (ch === ']' || ch === '}') {
			const top = flowStack.pop();
			if (!top || (ch === ']' && top.bracket !== '[') || (ch === '}' && top.bracket !== '{')) {
				return fail;
			}
			if (top.crossedLine) {
				const parent = flowStack[flowStack.length - 1];
				if (parent) {
					parent.crossedLine = true;
					if (!parent.sawColon) {
						parent.crossedLineBeforeColon = true;
					}
				}
			}
			flowTokenStart = false;
			justClosedJsonNode = flowStack.length > 0;
			justClosedAlias = false;
			endedPlainByComment = false;
			nodeHasTag = false;
			nodeHasAnchor = false;
			i += 1;
			if (flowStack.length === 0) {
				if (allowTailAfterClose) {
					return {
						quoteChar: null,
						flowTokenStart: false,
						justClosedJsonNode: false,
						justClosedAlias: false,
						endedPlainByComment: false,
						nodeHasTag: false,
						nodeHasAnchor: false,
						malformed: false,
						closedEndIndex: i,
					};
				}
				const tail = segment.slice(i);
				const tailAscii = trimSpacesAndTabs(tail);
				if (tailAscii.length > 0 && !(tailAscii.startsWith('#') && /^[ \t]/.test(tail))) {
					return fail;
				}
				return {
					quoteChar: null,
					flowTokenStart: false,
					justClosedJsonNode: false,
					justClosedAlias: false,
					endedPlainByComment: false,
					nodeHasTag: false,
					nodeHasAnchor: false,
					malformed: false,
				};
			}
			continue;
		}
		if (ch === ',') {
			const top = flowStack[flowStack.length - 1];
			if (!top || !top.hasContent) {
				return fail;
			}
			top.hasContent = false;
			top.sawColon = false;
			top.explicitQuestion = false;
			top.crossedLineBeforeColon = false;
			flowTokenStart = true;
			justClosedJsonNode = false;
			justClosedAlias = false;
			endedPlainByComment = false;
			nodeHasTag = false;
			nodeHasAnchor = false;
			i += 1;
			continue;
		}
		if (ch === ':' && (justClosedJsonNode || i + 1 >= len || /[ \t,[\]{}]/.test(segment[i + 1] ?? ''))) {
			const top = flowStack[flowStack.length - 1];
			if (!top || top.sawColon || (top.bracket === '[' && !top.explicitQuestion && top.crossedLineBeforeColon)) {
				return fail;
			}
			top.sawColon = true;
			top.hasContent = true;
			flowTokenStart = true;
			justClosedJsonNode = false;
			justClosedAlias = false;
			endedPlainByComment = false;
			nodeHasTag = false;
			nodeHasAnchor = false;
			i += 1;
			continue;
		}
		if (justClosedJsonNode || justClosedAlias || endedPlainByComment) {
			return fail;
		}
		const top = flowStack[flowStack.length - 1];
		if (flowTokenStart) {
			if (ch === '*') {
				if (nodeHasTag || nodeHasAnchor) {
					return fail;
				}
				let end = i + 1;
				while (end < len && !/[ \t,[\]{}]/.test(segment[end] ?? '')) {
					end += 1;
				}
				if (end === i + 1) {
					return fail;
				}
				if (top) {
					top.hasContent = true;
				}
				flowTokenStart = false;
				justClosedJsonNode = false;
				justClosedAlias = true;
				nodeHasTag = false;
				nodeHasAnchor = false;
				i = end;
				continue;
			}
			if (ch !== undefined && /[@`%|>#]/.test(ch)) {
				return fail;
			}
			if (ch === '-' && (i + 1 >= len || /[ \t,[\]{}]/.test(segment[i + 1] ?? ''))) {
				return fail;
			}
		}
		if (top) {
			top.hasContent = true;
		}
		flowTokenStart = false;
		justClosedJsonNode = false;
		justClosedAlias = false;
		nodeHasTag = false;
		nodeHasAnchor = false;
		i += 1;
	}
	const eolTop = flowStack[flowStack.length - 1];
	if (eolTop) {
		eolTop.crossedLine = true;
		if (eolTop.hasContent && !eolTop.sawColon) {
			eolTop.crossedLineBeforeColon = true;
		}
	}
	return {
		quoteChar,
		flowTokenStart,
		justClosedJsonNode,
		justClosedAlias,
		endedPlainByComment,
		nodeHasTag,
		nodeHasAnchor,
		malformed: false,
	};
}

function stripInlineYamlComment(rawVal: string): string {
	const trimmed = rawVal.trim();
	if (trimmed.startsWith('"')) {
		let i = 1;
		while (i < trimmed.length) {
			if (trimmed[i] === '\\') {
				i += 2;
				continue;
			}
			if (trimmed[i] === '"') {
				return trimmed.slice(1, i).trim();
			}
			i += 1;
		}
		return trimmed.slice(1).trim();
	}
	if (trimmed.startsWith("'")) {
		let out = '';
		let i = 1;
		while (i < trimmed.length) {
			if (trimmed[i] === "'") {
				if (trimmed[i + 1] === "'") {
					out += "'";
					i += 2;
					continue;
				}
				return out.trim();
			}
			out += trimmed[i] ?? '';
			i += 1;
		}
		return out.trim();
	}
	if (trimmed.startsWith('#')) {
		return '';
	}
	const commentIdx = trimmed.search(/\s#/);
	if (commentIdx !== -1) {
		return trimmed.slice(0, commentIdx).trim();
	}
	return trimmed;
}

export function stripLeadingFrontmatter(markdown: string): string {
	const clean = markdown.startsWith('\uFEFF') ? markdown.slice(1) : markdown;
	return clean
		.replace(/^---[ \t]*(?:\r\n?|\n)(?:[\s\S]*?(?:\r\n?|\n))??(?:---|\.\.\.)[ \t]*(?:\r\n?|\n|$)/, '')
		.trimStart();
}

function trimStartSpacesAndTabs(str: string): string {
	let start = 0;
	while (start < str.length && (str[start] === ' ' || str[start] === '\t')) {
		start += 1;
	}
	return start === 0 ? str : str.slice(start);
}

function trimEndSpacesAndTabs(str: string): string {
	let end = str.length;
	while (end > 0 && (str[end - 1] === ' ' || str[end - 1] === '\t')) {
		end -= 1;
	}
	return end === str.length ? str : str.slice(0, end);
}

function trimSpacesAndTabs(str: string): string {
	let start = 0;
	let end = str.length;
	while (start < end && (str[start] === ' ' || str[start] === '\t')) {
		start += 1;
	}
	while (end > start && (str[end - 1] === ' ' || str[end - 1] === '\t')) {
		end -= 1;
	}
	return start === 0 && end === str.length ? str : str.slice(start, end);
}

const DEFAULT_UNCLOSED_GATE_KEYS = new Set(['private', 'publish', 'sync']);

function matchLowercasePrefixEnd(source: string, startIdx: number, normalizedKey: string): number {
	const target = normalizedKey.replace(/ς/g, 'σ');
	const targetLen = target.length;
	let end = startIdx;
	let foldedLen = 0;
	while (end < source.length && foldedLen < targetLen) {
		const cp = source.codePointAt(end);
		if (cp === undefined) {
			return -1;
		}
		const ch = String.fromCodePoint(cp);
		const low = ch.toLowerCase().replace(/ς/g, 'σ');
		if (
			foldedLen + low.length > targetLen ||
			target.slice(foldedLen, foldedLen + low.length) !== low
		) {
			return -1;
		}
		foldedLen += low.length;
		end += ch.length;
	}
	if (foldedLen !== targetLen) {
		return -1;
	}
	return source.slice(startIdx, end).toLowerCase() === normalizedKey ? end : -1;
}

type PendingUnclosedKeyKind = 'none' | 'quoted' | 'plain';

function scanUnclosedGateOrEscapedKeyLine(
	line: string,
	normalizedGateKeys: readonly string[],
): { matched: boolean; pendingKey: PendingUnclosedKeyKind } {
	let i = 0;
	const len = line.length;
	let tokenStart = true;
	let justClosedJsonNode = false;
	let afterExplicitQuestion = false;
	let noCloseGt = false;
	const checkTrailingColonOrExplicit = (afterIdx: number): boolean => {
		let k = afterIdx;
		while (k < len && /\s/.test(line[k] ?? '')) {
			k += 1;
		}
		if (k < len && line[k] === ':') {
			return true;
		}
		if (afterExplicitQuestion && (k >= len || (line[k] === '#' && k > afterIdx))) {
			return true;
		}
		return false;
	};
	const isOnlyWhitespaceOrComment = (afterIdx: number): boolean => {
		let k = afterIdx;
		while (k < len && /\s/.test(line[k] ?? '')) {
			k += 1;
		}
		return k >= len || (line[k] === '#' && k > afterIdx);
	};
	while (i < len) {
		const ch = line[i];
		if (ch !== undefined && /\s/.test(ch)) {
			i += 1;
			continue;
		}
		if (ch === '#' && (i === 0 || /\s/.test(line[i - 1] ?? ''))) {
			break;
		}
		if (ch === '{' || ch === '[' || ch === ',') {
			tokenStart = true;
			justClosedJsonNode = false;
			afterExplicitQuestion = false;
			i += 1;
			continue;
		}
		if (ch === ']' || ch === '}') {
			tokenStart = false;
			justClosedJsonNode = true;
			afterExplicitQuestion = false;
			i += 1;
			continue;
		}
		if ((ch === '-' || ch === '?') && tokenStart && (i + 1 >= len || /\s/.test(line[i + 1] ?? ''))) {
			justClosedJsonNode = false;
			if (ch === '?') {
				afterExplicitQuestion = true;
			}
			i += 1;
			continue;
		}
		if (ch === ':' && (justClosedJsonNode || i + 1 >= len || /[\s,[\]{}]/.test(line[i + 1] ?? ''))) {
			tokenStart = true;
			justClosedJsonNode = false;
			afterExplicitQuestion = false;
			i += 1;
			continue;
		}
		if ((ch === '!' || ch === '&') && tokenStart) {
			if (ch === '!' && line[i + 1] === '<' && !noCloseGt) {
				const closeGt = line.indexOf('>', i + 2);
				if (closeGt !== -1) {
					i = closeGt + 1;
					justClosedJsonNode = false;
					continue;
				}
				noCloseGt = true;
			}
			while (i < len && !/[\s,[\]{}]/.test(line[i] ?? '')) {
				i += 1;
			}
			justClosedJsonNode = false;
			continue;
		}
		if (ch === '"' && tokenStart) {
			let j = i + 1;
			let sawEscape = false;
			let closed = false;
			while (j < len) {
				if (line[j] === '\\') {
					sawEscape = true;
					j += 2;
					continue;
				}
				if (line[j] === '"') {
					closed = true;
					j += 1;
					break;
				}
				j += 1;
			}
			if (closed) {
				const isCandidate =
					sawEscape || normalizedGateKeys.includes(line.slice(i + 1, j - 1).trim().toLowerCase());
				if (isCandidate) {
					if (checkTrailingColonOrExplicit(j)) {
						return { matched: true, pendingKey: 'none' };
					}
					if (isOnlyWhitespaceOrComment(j)) {
						return { matched: false, pendingKey: 'quoted' };
					}
				}
			}
			tokenStart = false;
			justClosedJsonNode = closed;
			afterExplicitQuestion = false;
			i = closed ? j : len;
			continue;
		}
		if (ch === "'" && tokenStart) {
			let j = i + 1;
			let sawEscapedQuote = false;
			let closed = false;
			while (j < len) {
				if (line[j] === "'") {
					if (line[j + 1] === "'") {
						sawEscapedQuote = true;
						j += 2;
						continue;
					}
					closed = true;
					j += 1;
					break;
				}
				j += 1;
			}
			if (closed) {
				const isCandidate =
					sawEscapedQuote || normalizedGateKeys.includes(line.slice(i + 1, j - 1).trim().toLowerCase());
				if (isCandidate) {
					if (checkTrailingColonOrExplicit(j)) {
						return { matched: true, pendingKey: 'none' };
					}
					if (isOnlyWhitespaceOrComment(j)) {
						return { matched: false, pendingKey: 'quoted' };
					}
				}
			}
			tokenStart = false;
			justClosedJsonNode = closed;
			afterExplicitQuestion = false;
			i = closed ? j : len;
			continue;
		}
		if (tokenStart) {
			for (const gk of normalizedGateKeys) {
				const prefixEnd = matchLowercasePrefixEnd(line, i, gk);
				if (prefixEnd !== -1) {
					if (checkTrailingColonOrExplicit(prefixEnd)) {
						return { matched: true, pendingKey: 'none' };
					}
					if (isOnlyWhitespaceOrComment(prefixEnd)) {
						return { matched: false, pendingKey: 'plain' };
					}
				}
			}
		}
		tokenStart = false;
		justClosedJsonNode = false;
		afterExplicitQuestion = false;
		i += 1;
	}
	return { matched: false, pendingKey: 'none' };
}

export function parseFrontmatter(content: string, gateKeys?: ReadonlySet<string>): ParsedFrontmatter {
	const withoutBom = content.startsWith('\uFEFF') ? content.slice(1) : content;
	const normalized = withoutBom.replace(/\r\n?/g, '\n');
	const openMatch = /^---[ \t]*\n/.exec(normalized);
	if (!openMatch) {
		if (/^---[ \t]*[\u2028\u2029]/.test(normalized)) {
			return { properties: {}, bodyStartIndex: 0, malformed: true };
		}
		return { properties: {}, bodyStartIndex: 0 };
	}

	const afterOpen = openMatch[0].length;
	const afterSlice = normalized.slice(afterOpen);
	const immediateClose = /^(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(afterSlice);
	if (immediateClose) {
		return { properties: {}, bodyStartIndex: afterOpen + immediateClose[0].length };
	}

	const effectiveGateKeys = gateKeys ?? DEFAULT_UNCLOSED_GATE_KEYS;
	const normalizedGateKeyList = Array.from(effectiveGateKeys)
		.map((k) => k.trim().replace(/[\s:]+$/, '').toLowerCase())
		.filter((k) => k.length > 0);
	const normalizedGateKeySet = new Set(normalizedGateKeyList);
	const closeMatch = /\n(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(afterSlice);
	if (!closeMatch || closeMatch.index === undefined) {
		const headLines = afterSlice.split('\n');
		let pendingUnclosedKey: PendingUnclosedKeyKind = 'none';
		let crossedBlankWithPendingKey = false;
		for (const headLine of headLines) {
			const trimmedHead = headLine.trim();
			if (crossedBlankWithPendingKey) {
				if (isMarkdownBlank(headLine) || trimmedHead.startsWith('#')) {
					continue;
				}
				if (
					(pendingUnclosedKey === 'quoted' && trimmedHead.startsWith(':')) ||
					(pendingUnclosedKey === 'plain' && /^:(?:$|[\s,[\]{}])/.test(trimmedHead))
				) {
					return { properties: {}, bodyStartIndex: 0, malformed: true };
				}
				break;
			}
			if (/[\u2028\u2029]/.test(headLine)) {
				return { properties: {}, bodyStartIndex: 0, malformed: true };
			}
			if (isMarkdownBlank(headLine)) {
				if (pendingUnclosedKey !== 'none') {
					crossedBlankWithPendingKey = true;
					continue;
				}
				break;
			}
			if (trimmedHead.startsWith('#')) {
				continue;
			}
			if (
				(pendingUnclosedKey === 'quoted' && trimmedHead.startsWith(':')) ||
				(pendingUnclosedKey === 'plain' && /^:(?:$|[\s,[\]{}])/.test(trimmedHead))
			) {
				return { properties: {}, bodyStartIndex: 0, malformed: true };
			}
			if (/^\?(?:\s|$)/.test(trimmedHead)) {
				return { properties: {}, bodyStartIndex: 0, malformed: true };
			}
			const scan = scanUnclosedGateOrEscapedKeyLine(headLine, normalizedGateKeyList);
			if (scan.matched) {
				return { properties: {}, bodyStartIndex: 0, malformed: true };
			}
			pendingUnclosedKey = scan.pendingKey;
		}
		return { properties: {}, bodyStartIndex: 0 };
	}

	const yamlBlock = normalized.slice(afterOpen, afterOpen + closeMatch.index);
	const bodyStartIndex = afterOpen + closeMatch.index + closeMatch[0].length;
	if (/[\u2028\u2029]/.test(yamlBlock)) {
		return { properties: {}, bodyStartIndex, malformed: true };
	}
	const yamlLines = yamlBlock.split('\n');

	// Skip leading blank and `#` comment lines before checking for Obsidian JSON frontmatter.
	const firstNonCommentIdx = yamlLines.findIndex((line) => {
		const t = trimSpacesAndTabs(line);
		return t.length > 0 && !t.startsWith('#');
	});
	const effectiveBlock = (() => {
		if (firstNonCommentIdx < 0) return '';
		const joined = yamlLines.slice(firstNonCommentIdx).join('\n');
		let start = 0;
		let end = joined.length;
		while (start < end && (joined[start] === ' ' || joined[start] === '\t' || joined[start] === '\n')) {
			start += 1;
		}
		while (end > start && (joined[end - 1] === ' ' || joined[end - 1] === '\t' || joined[end - 1] === '\n')) {
			end -= 1;
		}
		return joined.slice(start, end);
	})();

	if (effectiveBlock.startsWith('{')) {
		try {
			const parsedJson: unknown = JSON.parse(effectiveBlock);
			if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
				return { properties: {}, bodyStartIndex, malformed: true };
			}
			const properties: Record<string, string | boolean> = {};
			const complexKeys = new Set<string>();
			const duplicateKeys = collectDuplicateJsonRootKeys(effectiveBlock);
			for (const [rawKey, rawVal] of Object.entries(parsedJson as Record<string, unknown>)) {
				const key = rawKey.trim().toLowerCase();
				if (!key) continue;
				if (key === 'publish') {
					if (rawKey.toLowerCase() !== 'publish' || (typeof rawVal === 'string' && /[^\S \t]/.test(rawVal))) {
						complexKeys.add(key);
					}
				}
				if (typeof rawVal === 'boolean') {
					properties[key] = rawVal;
				} else if (typeof rawVal === 'string') {
					const lower = rawVal.trim().toLowerCase();
					properties[key] = lower === 'true' ? true : lower === 'false' ? false : rawVal.trim();
				} else if (typeof rawVal === 'number') {
					properties[key] = String(rawVal);
				} else if (rawVal === null) {
					properties[key] = '';
				} else {
					complexKeys.add(key);
				}
			}
			return {
				properties,
				bodyStartIndex,
				...(complexKeys.size > 0 ? { complexKeys } : {}),
				...(duplicateKeys.size > 0 ? { duplicateKeys } : {}),
			};
		} catch {
			return { properties: {}, bodyStartIndex, malformed: true };
		}
	}

	const properties: Record<string, string | boolean> = {};
	const complexKeys = new Set<string>();
	const seenYamlRootKeys = new Set<string>();
	const duplicateKeys = new Set<string>();
	const colonGateKeys = normalizedGateKeyList
		.filter((k) => k.includes(':'))
		.sort((a, b) => b.length - a.length);
	let rootIndentCols: number | null = null;
	let sawBareRootScalar = false;
	let currentRootKey: string | null = null;
	let currentRootAllowsIndentedBlock = false;
	let currentRootAllowsZeroIndentSeq = false;
	let currentRootIsBlockScalar = false;
	let currentRootBlockScalarContentCol: number | null = null;
	let currentRootBlockScalarMaxBlankSpaces = 0;
	let currentRootClosedScalarOrFlow = false;
	type NestedYamlFrame =
		| { kind: 'map'; col: number; allowsSameColSeq: boolean; awaitingExplicitValue: boolean }
		| { kind: 'seq'; col: number }
		| { kind: 'plain-scalar'; parentCol: number }
		| { kind: 'closed-scalar'; parentCol: number }
		| { kind: 'block-scalar'; parentCol: number; contentCol: number | null; maxLeadingBlankSpaces: number };
	const nestedFrames: NestedYamlFrame[] = [];
	let hasRootNestedChild = false;
	const flowStack: YamlFlowFrame[] = [];
	let openQuoteChar: '"' | "'" | null = null;
	let flowTokenStart = true;
	let flowJustClosedJsonNode = false;
	let flowJustClosedAlias = false;
	let flowEndedPlainByComment = false;
	let flowNodeHasTag = false;
	let flowNodeHasAnchor = false;
	let pendingBlockHasTag = false;
	let pendingBlockHasAnchor = false;
	let openFlowOrQuoteIsNested = false;
	let openFlowParentCol = 0;
	const stripInlineAsciiComment = (text: string): string => {
		const idx = text.startsWith('#') ? 0 : text.search(/[ \t]#/);
		return idx === -1 ? text : trimEndSpacesAndTabs(text.slice(0, idx));
	};
	const scanNestedYamlLine = (rawLine: string, lineIndentCols: number): boolean => {
		const restAfterIndent = trimStartSpacesAndTabs(rawLine);
		let poppedCollection = false;
		while (nestedFrames.length > 0) {
			const top = nestedFrames[nestedFrames.length - 1];
			if (!top) break;
			if (top.kind === 'block-scalar') {
				if (lineIndentCols > top.parentCol) {
					return false;
				}
				nestedFrames.pop();
				continue;
			}
			if (top.kind === 'plain-scalar') {
				if (lineIndentCols > top.parentCol) {
					const lineAscii = trimSpacesAndTabs(rawLine);
					const noComment = stripInlineAsciiComment(lineAscii);
					if (/:(?:[ \t]|$)/.test(noComment)) {
						return true;
					}
					if (noComment !== lineAscii) {
						nestedFrames[nestedFrames.length - 1] = {
							kind: 'closed-scalar',
							parentCol: top.parentCol,
						};
					}
					return false;
				}
				nestedFrames.pop();
				continue;
			}
			if (top.kind === 'closed-scalar') {
				if (lineIndentCols > top.parentCol) {
					return true;
				}
				nestedFrames.pop();
				continue;
			}
			if (lineIndentCols < top.col) {
				nestedFrames.pop();
				poppedCollection = true;
				continue;
			}
			const below = nestedFrames.length >= 2 ? nestedFrames[nestedFrames.length - 2] : undefined;
			if (
				top.kind === 'seq' &&
				lineIndentCols === top.col &&
				below?.kind === 'map' &&
				below.col === top.col &&
				!/^-(?:[ \t]|$)/.test(restAfterIndent)
			) {
				nestedFrames.pop();
				continue;
			}
			break;
		}
		if (poppedCollection) {
			const newTop = nestedFrames[nestedFrames.length - 1];
			if (newTop && (newTop.kind === 'map' || newTop.kind === 'seq') && newTop.col < lineIndentCols) {
				return true;
			}
		}
		if (hasRootNestedChild && nestedFrames.length === 0) {
			return true;
		}
		let curCol = lineIndentCols;
		let rest = restAfterIndent;
		let consumedIndicator = false;
		let lastIndicatorCol = lineIndentCols;
		let sawTabAfterIndicator = /^ *\t/.test(rawLine);
		while (/^[-?:](?:[ \t]|$)/.test(rest)) {
			if (sawTabAfterIndicator) {
				return true;
			}
			const ind = rest[0] === '?' ? '?' : rest[0] === ':' ? ':' : '-';
			const top = nestedFrames[nestedFrames.length - 1];
			if (ind === '-') {
				if (top && top.kind === 'seq' && top.col === curCol) {
					// Next item in current sequence.
				} else if (top && top.kind === 'map' && top.col === curCol && top.allowsSameColSeq) {
					top.allowsSameColSeq = false;
					nestedFrames.push({ kind: 'seq', col: curCol });
				} else if (!top || ((top.kind === 'seq' || top.kind === 'map') && curCol > top.col)) {
					if (top && top.kind === 'map') {
						top.allowsSameColSeq = false;
					}
					nestedFrames.push({ kind: 'seq', col: curCol });
					hasRootNestedChild = true;
				} else {
					return true;
				}
			} else if (ind === '?') {
				if (top && top.kind === 'map' && top.col === curCol) {
					top.allowsSameColSeq = true;
					top.awaitingExplicitValue = true;
				} else if (!top || ((top.kind === 'seq' || top.kind === 'map') && curCol > top.col)) {
					if (top && top.kind === 'map') {
						top.allowsSameColSeq = false;
					}
					nestedFrames.push({
						kind: 'map',
						col: curCol,
						allowsSameColSeq: true,
						awaitingExplicitValue: true,
					});
					hasRootNestedChild = true;
				} else {
					return true;
				}
			} else {
				if (!top || top.kind !== 'map' || top.col !== curCol || !top.awaitingExplicitValue) {
					return true;
				}
				top.allowsSameColSeq = true;
				top.awaitingExplicitValue = false;
			}
			consumedIndicator = true;
			lastIndicatorCol = curCol;
			pendingBlockHasTag = false;
			pendingBlockHasAnchor = false;
			const afterInd = rest.slice(1);
			const ws = /^[ \t]*/.exec(afterInd)?.[0] ?? '';
			if (ws.includes('\t')) {
				sawTabAfterIndicator = true;
			}
			curCol += 1 + measureColsFrom(ws, curCol + 1);
			rest = afterInd.slice(ws.length);
		}
		if (!rest || rest.startsWith('#')) {
			return false;
		}
		const restAsciiTrimmed = trimSpacesAndTabs(rest);
		const restNoComment = stripInlineAsciiComment(restAsciiTrimmed);
		const restNoCommentProps = consumeLeadingYamlProperties(restNoComment);
		if (restNoCommentProps.malformed) {
			return true;
		}
		if (
			(restNoCommentProps.hasTag || restNoCommentProps.hasAnchor) &&
			restNoCommentProps.rest === '' &&
			!/[^\S \t]/.test(restNoComment)
		) {
			const top = nestedFrames[nestedFrames.length - 1];
			if (!consumedIndicator && top && (top.kind === 'map' || top.kind === 'seq') && curCol <= top.col) {
				return true;
			}
			if (
				(pendingBlockHasTag && restNoCommentProps.hasTag) ||
				(pendingBlockHasAnchor && restNoCommentProps.hasAnchor)
			) {
				return true;
			}
			pendingBlockHasTag = pendingBlockHasTag || restNoCommentProps.hasTag;
			pendingBlockHasAnchor = pendingBlockHasAnchor || restNoCommentProps.hasAnchor;
			return false;
		}
		const restRawProps = consumeLeadingYamlProperties(rest);
		if (restRawProps.malformed) {
			return true;
		}
		const lineNodeHasTag = restRawProps.hasTag;
		const lineNodeHasAnchor = restRawProps.hasAnchor;
		if ((restRawProps.hasTag || restRawProps.hasAnchor) && /^[[{"']/.test(restRawProps.rest)) {
			rest = restRawProps.rest;
		}
		let isNestedMapping = false;
		let nestedVal = '';
		if (rest.startsWith('"') || rest.startsWith("'")) {
			const q = rest[0] === '"' ? '"' : "'";
			let closeQ = -1;
			let j = 1;
			while (j < rest.length) {
				if (q === '"' && rest[j] === '\\') {
					if (j + 1 >= rest.length) {
						break;
					}
					const nextJ = consumeYamlDoubleQuoteEscape(rest, j);
					if (nextJ === -1) {
						return true;
					}
					j = nextJ;
					continue;
				}
				if (q === "'" && rest[j] === "'" && rest[j + 1] === "'") {
					j += 2;
					continue;
				}
				if (rest[j] === q) {
					closeQ = j;
					break;
				}
				j += 1;
			}
			if (closeQ !== -1) {
				const afterQ = trimStartSpacesAndTabs(rest.slice(closeQ + 1));
				if (/^:(?:[ \t]|$)/.test(afterQ)) {
					isNestedMapping = true;
					nestedVal = trimStartSpacesAndTabs(afterQ.slice(1));
				}
			}
		} else if (rest.startsWith('[') || rest.startsWith('{')) {
			const keyFlowStack: YamlFlowFrame[] = [];
			const keyFlowRes = advanceYamlFlowOrQuoteLine(
				rest,
				keyFlowStack,
				null,
				true,
				false,
				false,
				false,
				false,
				false,
				true,
			);
			if (
				!keyFlowRes.malformed &&
				keyFlowRes.quoteChar === null &&
				keyFlowStack.length === 0 &&
				keyFlowRes.closedEndIndex !== undefined
			) {
				const afterFlow = trimStartSpacesAndTabs(rest.slice(keyFlowRes.closedEndIndex));
				if (/^:(?:[ \t]|$)/.test(afterFlow)) {
					isNestedMapping = true;
					nestedVal = trimStartSpacesAndTabs(afterFlow.slice(1));
				}
			}
		} else {
			const keyHead = stripInlineAsciiComment(rest);
			const keyProps = consumeLeadingYamlProperties(keyHead);
			if (keyProps.malformed) {
				return true;
			}
			const keyColonMatch = /:(?:[ \t]|$)/.exec(keyProps.rest);
			if (keyColonMatch) {
				const rawKeyBeforeColon = keyProps.rest.slice(0, keyColonMatch.index);
				const isValidNestedAliasKey =
					!keyProps.hasTag &&
					!keyProps.hasAnchor &&
					rawKeyBeforeColon.length > 0 &&
					/[ \t]$/.test(rawKeyBeforeColon) &&
					/^\*[^\s,[\]{}]+$/.test(trimEndSpacesAndTabs(rawKeyBeforeColon));
				if (!isValidNestedAliasKey && /^(?:[@`%|>,\]}*&!]|[-?:](?:[ \t]|$))/.test(keyProps.rest)) {
					return true;
				}
				const colonOffsetInRest = keyHead.length - keyProps.rest.length + keyColonMatch.index;
				isNestedMapping = true;
				nestedVal = trimStartSpacesAndTabs(rest.slice(colonOffsetInRest + 1));
			}
		}
		if (isNestedMapping) {
			if (sawTabAfterIndicator) {
				return true;
			}
			pendingBlockHasTag = false;
			pendingBlockHasAnchor = false;
			const top = nestedFrames[nestedFrames.length - 1];
			let mapFrame: { kind: 'map'; col: number; allowsSameColSeq: boolean; awaitingExplicitValue: boolean };
			if (top && top.kind === 'map' && top.col === curCol) {
				top.allowsSameColSeq = false;
				top.awaitingExplicitValue = false;
				mapFrame = top;
			} else if (!top || ((top.kind === 'seq' || top.kind === 'map') && curCol > top.col)) {
				if (top && top.kind === 'map') {
					top.allowsSameColSeq = false;
				}
				mapFrame = { kind: 'map', col: curCol, allowsSameColSeq: false, awaitingExplicitValue: false };
				nestedFrames.push(mapFrame);
				hasRootNestedChild = true;
			} else {
				return true;
			}
			const valParentCol = curCol;
			const nestedValAscii = trimEndSpacesAndTabs(nestedVal);
			const nestedValNoComment = stripInlineAsciiComment(nestedValAscii);
			const nestedRawProps = consumeLeadingYamlProperties(nestedValAscii);
			if (nestedRawProps.malformed) {
				return true;
			}
			const nestedNoCommentProps = consumeLeadingYamlProperties(nestedValNoComment);
			if (nestedNoCommentProps.malformed) {
				return true;
			}
			if (BLOCK_SCALAR_HEADER_RE.test(nestedNoCommentProps.rest) && !/[^\S \t]/.test(nestedValNoComment)) {
				nestedFrames.push({
					kind: 'block-scalar',
					parentCol: valParentCol,
					contentCol: parseBlockScalarContentCol(nestedNoCommentProps.rest, valParentCol),
					maxLeadingBlankSpaces: 0,
				});
				return false;
			}
			if (
				nestedValNoComment === '' ||
				((nestedNoCommentProps.hasTag || nestedNoCommentProps.hasAnchor) &&
					nestedNoCommentProps.rest === '' &&
					!/[^\S \t]/.test(nestedValNoComment))
			) {
				if (nestedNoCommentProps.hasTag || nestedNoCommentProps.hasAnchor) {
					pendingBlockHasTag = nestedNoCommentProps.hasTag;
					pendingBlockHasAnchor = nestedNoCommentProps.hasAnchor;
				}
				mapFrame.allowsSameColSeq = true;
				return false;
			}
			const afterNestedTags =
				(nestedRawProps.hasTag || nestedRawProps.hasAnchor) && /^[[{"']/.test(nestedRawProps.rest)
					? nestedRawProps.rest
					: nestedValAscii;
			if (afterNestedTags.startsWith('"') || afterNestedTags.startsWith("'")) {
				const qChar = afterNestedTags[0] === '"' ? '"' : "'";
				const step = advanceYamlFlowOrQuoteLine(
					afterNestedTags.slice(1),
					flowStack,
					qChar,
					false,
					false,
					false,
					false,
					false,
					false,
				);
				if (step.malformed) {
					return true;
				}
				openQuoteChar = step.quoteChar;
				flowTokenStart = step.flowTokenStart;
				flowJustClosedJsonNode = step.justClosedJsonNode;
				flowJustClosedAlias = step.justClosedAlias;
				flowEndedPlainByComment = step.endedPlainByComment;
				flowNodeHasTag = step.nodeHasTag;
				flowNodeHasAnchor = step.nodeHasAnchor;
				if (openQuoteChar !== null || flowStack.length > 0) {
					openFlowOrQuoteIsNested = true;
					openFlowParentCol = valParentCol;
				} else {
					nestedFrames.push({ kind: 'closed-scalar', parentCol: valParentCol });
				}
				return false;
			}
			if (afterNestedTags.startsWith('[') || afterNestedTags.startsWith('{')) {
				const step = advanceYamlFlowOrQuoteLine(
					afterNestedTags,
					flowStack,
					null,
					true,
					false,
					false,
					false,
					false,
					false,
				);
				if (step.malformed) {
					return true;
				}
				openQuoteChar = step.quoteChar;
				flowTokenStart = step.flowTokenStart;
				flowJustClosedJsonNode = step.justClosedJsonNode;
				flowJustClosedAlias = step.justClosedAlias;
				flowEndedPlainByComment = step.endedPlainByComment;
				flowNodeHasTag = step.nodeHasTag;
				flowNodeHasAnchor = step.nodeHasAnchor;
				if (openQuoteChar !== null || flowStack.length > 0) {
					openFlowOrQuoteIsNested = true;
					openFlowParentCol = valParentCol;
				} else {
					nestedFrames.push({ kind: 'closed-scalar', parentCol: valParentCol });
				}
				return false;
			}
			const nestedCls = classifyPlainOrAliasYamlValue(nestedValNoComment);
			if (nestedCls.malformed || (!nestedCls.isAlias && /:(?:[ \t]|$)/.test(nestedNoCommentProps.rest))) {
				return true;
			}
			nestedFrames.push({
				kind: nestedCls.isAlias || nestedValNoComment !== nestedValAscii ? 'closed-scalar' : 'plain-scalar',
				parentCol: valParentCol,
			});
			return false;
		}
		if ((pendingBlockHasTag && lineNodeHasTag) || (pendingBlockHasAnchor && lineNodeHasAnchor)) {
			return true;
		}
		const hadPendingProps = pendingBlockHasTag || pendingBlockHasAnchor;
		pendingBlockHasTag = false;
		pendingBlockHasAnchor = false;
		const top = nestedFrames[nestedFrames.length - 1];
		if (!consumedIndicator && top && (top.kind === 'map' || top.kind === 'seq') && curCol <= top.col) {
			return true;
		}
		if (top && top.kind === 'map' && curCol > top.col) {
			top.allowsSameColSeq = false;
		}
		const topCol = top && (top.kind === 'map' || top.kind === 'seq') ? top.col : (rootIndentCols ?? 0);
		const valParentCol = consumedIndicator ? lastIndicatorCol : topCol;
		hasRootNestedChild = true;
		const valAscii = trimEndSpacesAndTabs(rest);
		const valNoComment = stripInlineAsciiComment(valAscii);
		const valNoCommentProps = consumeLeadingYamlProperties(valNoComment);
		if (valNoCommentProps.malformed) {
			return true;
		}
		if (BLOCK_SCALAR_HEADER_RE.test(valNoCommentProps.rest) && !/[^\S \t]/.test(valNoComment)) {
			nestedFrames.push({
				kind: 'block-scalar',
				parentCol: valParentCol,
				contentCol: parseBlockScalarContentCol(valNoCommentProps.rest, valParentCol),
				maxLeadingBlankSpaces: 0,
			});
			return false;
		}
		if (valAscii.startsWith('"') || valAscii.startsWith("'")) {
			const qChar = valAscii[0] === '"' ? '"' : "'";
			const step = advanceYamlFlowOrQuoteLine(
				valAscii.slice(1),
				flowStack,
				qChar,
				false,
				false,
				false,
				false,
				false,
				false,
			);
			if (step.malformed) {
				return true;
			}
			openQuoteChar = step.quoteChar;
			flowTokenStart = step.flowTokenStart;
			flowJustClosedJsonNode = step.justClosedJsonNode;
			flowJustClosedAlias = step.justClosedAlias;
			flowEndedPlainByComment = step.endedPlainByComment;
			flowNodeHasTag = step.nodeHasTag;
			flowNodeHasAnchor = step.nodeHasAnchor;
			if (openQuoteChar !== null || flowStack.length > 0) {
				openFlowOrQuoteIsNested = true;
				openFlowParentCol = valParentCol;
			} else {
				nestedFrames.push({ kind: 'closed-scalar', parentCol: valParentCol });
			}
			return false;
		}
		if (valAscii.startsWith('[') || valAscii.startsWith('{')) {
			const step = advanceYamlFlowOrQuoteLine(valAscii, flowStack, null, true, false, false, false, false, false);
			if (step.malformed) {
				return true;
			}
			openQuoteChar = step.quoteChar;
			flowTokenStart = step.flowTokenStart;
			flowJustClosedJsonNode = step.justClosedJsonNode;
			flowJustClosedAlias = step.justClosedAlias;
			flowEndedPlainByComment = step.endedPlainByComment;
			flowNodeHasTag = step.nodeHasTag;
			flowNodeHasAnchor = step.nodeHasAnchor;
			if (openQuoteChar !== null || flowStack.length > 0) {
				openFlowOrQuoteIsNested = true;
				openFlowParentCol = valParentCol;
			} else {
				nestedFrames.push({ kind: 'closed-scalar', parentCol: valParentCol });
			}
			return false;
		}
		const valCls = classifyPlainOrAliasYamlValue(valNoComment);
		if (valCls.malformed || (valCls.isAlias && hadPendingProps)) {
			return true;
		}
		nestedFrames.push({
			kind: valCls.isAlias || valNoComment !== valAscii ? 'closed-scalar' : 'plain-scalar',
			parentCol: valParentCol,
		});
		return false;
	};
	for (let lineIdx = 0; lineIdx < yamlLines.length; lineIdx += 1) {
		const line = yamlLines[lineIdx] ?? '';
		if (/^(?:---|\.\.\.)(?:[ \t]|$)/.test(line)) {
			return { properties: {}, bodyStartIndex, malformed: true };
		}
		const lineAsciiTrimmed = trimSpacesAndTabs(line);
		if (openQuoteChar !== null || flowStack.length > 0) {
			if (!lineAsciiTrimmed) {
				continue;
			}
			if (openQuoteChar === null && lineAsciiTrimmed.startsWith('#')) {
				if (flowStack.length > 0 && !flowTokenStart && !flowJustClosedJsonNode && !flowJustClosedAlias) {
					flowEndedPlainByComment = true;
				}
				continue;
			}
			const quoteFlowLeadingSpaces = /^ */.exec(line)?.[0].length ?? 0;
			if (rootIndentCols !== null) {
				const parentCol = openFlowOrQuoteIsNested ? openFlowParentCol : rootIndentCols;
				if (openQuoteChar !== null && quoteFlowLeadingSpaces <= parentCol) {
					return { properties: {}, bodyStartIndex, malformed: true };
				}
				if (
					openQuoteChar === null &&
					(quoteFlowLeadingSpaces < parentCol ||
						(quoteFlowLeadingSpaces === parentCol &&
							!(flowStack.length === 1 && /^[\]}](?:[ \t]+#.*)?$/.test(lineAsciiTrimmed))))
				) {
					return { properties: {}, bodyStartIndex, malformed: true };
				}
			}
			const step = advanceYamlFlowOrQuoteLine(
				lineAsciiTrimmed,
				flowStack,
				openQuoteChar,
				flowTokenStart,
				flowJustClosedJsonNode,
				flowJustClosedAlias,
				flowEndedPlainByComment,
				flowNodeHasTag,
				flowNodeHasAnchor,
			);
			if (step.malformed) {
				return { properties: {}, bodyStartIndex, malformed: true };
			}
			openQuoteChar = step.quoteChar;
			flowTokenStart = step.flowTokenStart;
			flowJustClosedJsonNode = step.justClosedJsonNode;
			flowJustClosedAlias = step.justClosedAlias;
			flowEndedPlainByComment = step.endedPlainByComment;
			flowNodeHasTag = step.nodeHasTag;
			flowNodeHasAnchor = step.nodeHasAnchor;
			if (openQuoteChar === null && flowStack.length === 0) {
				flowJustClosedAlias = false;
				flowEndedPlainByComment = false;
				flowNodeHasTag = false;
				flowNodeHasAnchor = false;
				if (openFlowOrQuoteIsNested) {
					nestedFrames.push({ kind: 'closed-scalar', parentCol: openFlowParentCol });
				} else {
					currentRootKey = null;
					currentRootAllowsIndentedBlock = false;
					currentRootAllowsZeroIndentSeq = false;
					currentRootIsBlockScalar = false;
					currentRootBlockScalarContentCol = null;
					currentRootBlockScalarMaxBlankSpaces = 0;
					currentRootClosedScalarOrFlow = true;
				}
				openFlowOrQuoteIsNested = false;
			}
			continue;
		}
		if (currentRootIsBlockScalar && rootIndentCols !== null) {
			const blockLeadingSpaces = /^ */.exec(line)?.[0].length ?? 0;
			if (/^ *$/.test(line)) {
				if (currentRootBlockScalarContentCol === null) {
					currentRootBlockScalarMaxBlankSpaces = Math.max(currentRootBlockScalarMaxBlankSpaces, line.length);
				}
				continue;
			}
			if (currentRootBlockScalarContentCol === null) {
				if (blockLeadingSpaces > rootIndentCols) {
					if (currentRootBlockScalarMaxBlankSpaces > blockLeadingSpaces) {
						return { properties: {}, bodyStartIndex, malformed: true };
					}
					currentRootBlockScalarContentCol = blockLeadingSpaces;
					continue;
				}
				currentRootIsBlockScalar = false;
				currentRootAllowsIndentedBlock = false;
				currentRootClosedScalarOrFlow = true;
				currentRootBlockScalarContentCol = null;
				currentRootBlockScalarMaxBlankSpaces = 0;
				if (!lineAsciiTrimmed || lineAsciiTrimmed.startsWith('#')) {
					continue;
				}
			} else if (blockLeadingSpaces >= currentRootBlockScalarContentCol) {
				continue;
			} else {
				currentRootIsBlockScalar = false;
				currentRootAllowsIndentedBlock = false;
				currentRootClosedScalarOrFlow = true;
				currentRootBlockScalarContentCol = null;
				currentRootBlockScalarMaxBlankSpaces = 0;
				if (!lineAsciiTrimmed || lineAsciiTrimmed.startsWith('#')) {
					continue;
				}
			}
		} else if (currentRootAllowsIndentedBlock && !currentRootIsBlockScalar && rootIndentCols !== null) {
			const topBlock = nestedFrames[nestedFrames.length - 1];
			if (topBlock && topBlock.kind === 'block-scalar') {
				const blockLeadingSpaces = /^ */.exec(line)?.[0].length ?? 0;
				if (/^ *$/.test(line)) {
					if (topBlock.contentCol === null) {
						topBlock.maxLeadingBlankSpaces = Math.max(topBlock.maxLeadingBlankSpaces, line.length);
					}
					continue;
				}
				if (topBlock.contentCol === null) {
					if (blockLeadingSpaces > topBlock.parentCol) {
						if (topBlock.maxLeadingBlankSpaces > blockLeadingSpaces) {
							return { properties: {}, bodyStartIndex, malformed: true };
						}
						topBlock.contentCol = blockLeadingSpaces;
						continue;
					}
					nestedFrames[nestedFrames.length - 1] = { kind: 'closed-scalar', parentCol: topBlock.parentCol };
					if (!lineAsciiTrimmed || lineAsciiTrimmed.startsWith('#')) {
						continue;
					}
				} else if (blockLeadingSpaces >= topBlock.contentCol) {
					continue;
				} else {
					nestedFrames[nestedFrames.length - 1] = { kind: 'closed-scalar', parentCol: topBlock.parentCol };
					if (!lineAsciiTrimmed || lineAsciiTrimmed.startsWith('#')) {
						continue;
					}
				}
			}
		}
		if (!lineAsciiTrimmed || lineAsciiTrimmed.startsWith('#')) {
			if (lineAsciiTrimmed.startsWith('#')) {
				const topNested = nestedFrames[nestedFrames.length - 1];
				if (topNested && topNested.kind === 'plain-scalar') {
					nestedFrames[nestedFrames.length - 1] = {
						kind: 'closed-scalar',
						parentCol: topNested.parentCol,
					};
				}
				if (!currentRootAllowsIndentedBlock && !currentRootIsBlockScalar && rootIndentCols !== null) {
					currentRootClosedScalarOrFlow = true;
				}
			}
			continue;
		}
		const leadingWs = /^[ \t]*/.exec(line)?.[0] ?? '';
		const leadingSpaces = /^ */.exec(line)?.[0].length ?? 0;
		const indentCols = measureCols(leadingWs);
		if (leadingWs.includes('\t')) {
			const isValidRootPlainCont =
				rootIndentCols !== null &&
				leadingSpaces > rootIndentCols &&
				!currentRootAllowsIndentedBlock &&
				!currentRootClosedScalarOrFlow;
			const isValidNestedValueStart =
				rootIndentCols !== null &&
				leadingSpaces > rootIndentCols &&
				currentRootAllowsIndentedBlock &&
				!currentRootIsBlockScalar;
			if (!isValidRootPlainCont && !isValidNestedValueStart) {
				return { properties: {}, bodyStartIndex, malformed: true };
			}
		}
		if (rootIndentCols !== null && indentCols < rootIndentCols) {
			return { properties: {}, bodyStartIndex, malformed: true };
		}
		if (rootIndentCols !== null && indentCols > rootIndentCols) {
			const withoutComment = stripInlineAsciiComment(lineAsciiTrimmed);
			if (
				!currentRootAllowsIndentedBlock &&
				(currentRootClosedScalarOrFlow || /:(?:[ \t]|$)/.test(withoutComment))
			) {
				return { properties: {}, bodyStartIndex, malformed: true };
			}
			if (!currentRootAllowsIndentedBlock && /[ \t]#/.test(lineAsciiTrimmed)) {
				currentRootClosedScalarOrFlow = true;
			}
			if (!currentRootAllowsIndentedBlock && currentRootKey) {
				complexKeys.add(currentRootKey);
			}
			if (currentRootAllowsIndentedBlock && !currentRootIsBlockScalar) {
				if (scanNestedYamlLine(line, leadingWs.includes('\t') ? leadingSpaces : indentCols)) {
					return { properties: {}, bodyStartIndex, malformed: true };
				}
			}
			// Skip nested YAML maps or continuations deeper than the document's root mapping indentation.
			continue;
		}
		if (/^-(?:[ \t]|$)/.test(lineAsciiTrimmed)) {
			if (rootIndentCols !== null) {
				if (!currentRootAllowsZeroIndentSeq) {
					return { properties: {}, bodyStartIndex, malformed: true };
				}
				currentRootKey = null;
				currentRootIsBlockScalar = false;
				currentRootBlockScalarContentCol = null;
				currentRootBlockScalarMaxBlankSpaces = 0;
				currentRootClosedScalarOrFlow = false;
				if (scanNestedYamlLine(line, indentCols)) {
					return { properties: {}, bodyStartIndex, malformed: true };
				}
				continue;
			}
			if (
				/:(?:[ \t]|$)/.test(stripInlineAsciiComment(lineAsciiTrimmed)) ||
				/^-[ \t]+["'][^"']*["'][ \t]*:(?:[ \t]|$)/.test(lineAsciiTrimmed) ||
				/^(?:-[ \t]+)+(?:(?:!\S{0,256}|&\S{1,256})[ \t]+)*[[{]/.test(lineAsciiTrimmed)
			) {
				return { properties: {}, bodyStartIndex, malformed: true };
			}
			sawBareRootScalar = true;
			currentRootKey = null;
			currentRootClosedScalarOrFlow = false;
			currentRootBlockScalarContentCol = null;
			currentRootBlockScalarMaxBlankSpaces = 0;
			nestedFrames.length = 0;
			hasRootNestedChild = false;
			pendingBlockHasTag = false;
			pendingBlockHasAnchor = false;
			continue;
		}
		nestedFrames.length = 0;
		hasRootNestedChild = false;
		pendingBlockHasTag = false;
		pendingBlockHasAnchor = false;
		if (/^(?:\?(?:[ \t]|$)|:(?:[ \t]|$)|[!&*[{@`%|>,\]}])/.test(lineAsciiTrimmed)) {
			return { properties: {}, bodyStartIndex, malformed: true };
		}
		let colonIdx: number;
		if (lineAsciiTrimmed.startsWith('"')) {
			const closeQuote = lineAsciiTrimmed.indexOf('"', 1);
			const afterQuote = closeQuote === -1 ? '' : trimStartSpacesAndTabs(lineAsciiTrimmed.slice(closeQuote + 1));
			if (
				closeQuote === -1 ||
				lineAsciiTrimmed.slice(1, closeQuote).includes('\\') ||
				!/^:(?:[ \t]|$)/.test(afterQuote)
			) {
				return { properties: {}, bodyStartIndex, malformed: true };
			}
			colonIdx = closeQuote + 1 + lineAsciiTrimmed.slice(closeQuote + 1).indexOf(':');
		} else if (lineAsciiTrimmed.startsWith("'")) {
			const closeQuote = lineAsciiTrimmed.indexOf("'", 1);
			const afterQuote = closeQuote === -1 ? '' : trimStartSpacesAndTabs(lineAsciiTrimmed.slice(closeQuote + 1));
			if (
				closeQuote === -1 ||
				lineAsciiTrimmed[closeQuote + 1] === "'" ||
				!/^:(?:[ \t]|$)/.test(afterQuote)
			) {
				return { properties: {}, bodyStartIndex, malformed: true };
			}
			colonIdx = closeQuote + 1 + lineAsciiTrimmed.slice(closeQuote + 1).indexOf(':');
		} else {
			const keySearchSlice = stripInlineAsciiComment(lineAsciiTrimmed);
			const stdColonMatch = /:(?:[ \t]|$)/.exec(keySearchSlice);
			let matchedColonKeyIdx = -1;
			if (colonGateKeys.length > 0) {
				for (const gk of colonGateKeys) {
					const prefixEnd = matchLowercasePrefixEnd(keySearchSlice, 0, gk);
					if (prefixEnd !== -1) {
						const afterGk = keySearchSlice.slice(prefixEnd);
						const strictMatch = /^[ \t]*:(?:[ \t]|$)/.exec(afterGk);
						if (strictMatch) {
							matchedColonKeyIdx = prefixEnd + strictMatch[0].indexOf(':');
							break;
						}
						if (!stdColonMatch) {
							const compactMatch = /^[ \t]*:/.exec(afterGk);
							if (compactMatch) {
								matchedColonKeyIdx = prefixEnd + compactMatch[0].length - 1;
								break;
							}
						}
					}
				}
			}
			if (matchedColonKeyIdx !== -1) {
				colonIdx = matchedColonKeyIdx;
			} else if (stdColonMatch && stdColonMatch.index > 0) {
				colonIdx = stdColonMatch.index;
			} else {
				const fallbackColon = keySearchSlice.indexOf(':');
				const fallbackCandidateKey =
					fallbackColon > 0
						? keySearchSlice.slice(0, fallbackColon).trim().replace(/^["']|["']$/g, '').trim().toLowerCase()
						: '';
				colonIdx = normalizedGateKeySet.has(fallbackCandidateKey) ? fallbackColon : -1;
			}
			if (colonIdx <= 0) {
				if (rootIndentCols !== null) {
					return { properties: {}, bodyStartIndex, malformed: true };
				}
				sawBareRootScalar = true;
				currentRootKey = null;
				currentRootAllowsIndentedBlock = false;
				currentRootAllowsZeroIndentSeq = false;
				currentRootIsBlockScalar = false;
				currentRootBlockScalarContentCol = null;
				currentRootBlockScalarMaxBlankSpaces = 0;
				currentRootClosedScalarOrFlow = false;
				continue;
			}
		}
		if (sawBareRootScalar) {
			return { properties: {}, bodyStartIndex, malformed: true };
		}
		if (colonIdx + 1 < lineAsciiTrimmed.length && /^[^\S \t]/.test(lineAsciiTrimmed.slice(colonIdx + 1))) {
			return { properties: {}, bodyStartIndex, malformed: true };
		}
		if (rootIndentCols === null) {
			rootIndentCols = indentCols;
		}
		// Unquote YAML keys so `"private": true` or `'sync': false` are recognized.
		const rawKeySlice = lineAsciiTrimmed.slice(0, colonIdx);
		const rawKeyTrimmed = rawKeySlice.trim();
		const key = rawKeyTrimmed.replace(/^["']|["']$/g, '').trim().toLowerCase();
		if (key === '<<') {
			return { properties: {}, bodyStartIndex, malformed: true };
		}
		if (key) {
			if (seenYamlRootKeys.has(key)) {
				duplicateKeys.add(key);
			} else {
				seenYamlRootKeys.add(key);
			}
		}
		const isCompactColon = colonIdx + 1 < lineAsciiTrimmed.length && !/[ \t]/.test(lineAsciiTrimmed[colonIdx + 1] ?? '');
		const rawValSlice = lineAsciiTrimmed.slice(colonIdx + 1);
		const rawAfterColon = trimSpacesAndTabs(rawValSlice);
		const commentStripped = stripInlineYamlComment(rawAfterColon);
		const hadTrailingComma = commentStripped.endsWith(',');
		const cleaned = (hadTrailingComma ? commentStripped.slice(0, -1) : commentStripped).trim();
		if (key === 'publish') {
			const valNoSpaceLead = rawValSlice.replace(/^[ \t]+/, '');
			const valSpaceCommentIdx = valNoSpaceLead.startsWith('#') ? 0 : valNoSpaceLead.search(/[ \t]#/);
			const valBeforeSpaceComment =
				valSpaceCommentIdx === -1 ? valNoSpaceLead : valNoSpaceLead.slice(0, valSpaceCommentIdx);
			const isValidPublishKey = /^(?:publish|"publish"|'publish')$/i.test(rawKeyTrimmed);
			if (
				isCompactColon ||
				hadTrailingComma ||
				!isValidPublishKey ||
				/[^\S \t]/.test(rawKeySlice) ||
				/[^\S \t]/.test(valBeforeSpaceComment) ||
				/^[ \t]*[^\S \t]/.test(line) ||
				(valSpaceCommentIdx === -1 && /[^\S \t][ \t]*$/.test(line))
			) {
				complexKeys.add(key);
			}
		}
		const rawRootProps = consumeLeadingYamlProperties(rawAfterColon);
		if (rawRootProps.malformed) {
			return { properties: {}, bodyStartIndex, malformed: true };
		}
		const afterTags =
			(rawRootProps.hasTag || rawRootProps.hasAnchor) && /^[[{"']/.test(rawRootProps.rest)
				? rawRootProps.rest
				: rawAfterColon;
		if (afterTags.startsWith('"') || afterTags.startsWith("'")) {
			const quoteChar = afterTags[0] === '"' ? '"' : "'";
			const step = advanceYamlFlowOrQuoteLine(
				afterTags.slice(1),
				flowStack,
				quoteChar,
				false,
				false,
				false,
				false,
				false,
				false,
			);
			if (step.malformed) {
				return { properties: {}, bodyStartIndex, malformed: true };
			}
			openQuoteChar = step.quoteChar;
			flowTokenStart = step.flowTokenStart;
			flowJustClosedJsonNode = step.justClosedJsonNode;
			flowJustClosedAlias = step.justClosedAlias;
			flowEndedPlainByComment = step.endedPlainByComment;
			flowNodeHasTag = step.nodeHasTag;
			flowNodeHasAnchor = step.nodeHasAnchor;
			openFlowOrQuoteIsNested = false;
			openFlowParentCol = rootIndentCols;
			if (
				openQuoteChar !== null ||
				(quoteChar === '"' && afterTags.includes('\\')) ||
				afterTags !== rawAfterColon
			) {
				complexKeys.add(key);
			}
			currentRootKey = null;
			currentRootAllowsIndentedBlock = false;
			currentRootAllowsZeroIndentSeq = false;
			currentRootIsBlockScalar = false;
			currentRootBlockScalarContentCol = null;
			currentRootBlockScalarMaxBlankSpaces = 0;
			currentRootClosedScalarOrFlow = openQuoteChar === null;
		} else if (afterTags.startsWith('[') || afterTags.startsWith('{')) {
			complexKeys.add(key);
			const step = advanceYamlFlowOrQuoteLine(afterTags, flowStack, null, true, false, false, false, false, false);
			if (step.malformed) {
				return { properties: {}, bodyStartIndex, malformed: true };
			}
			openQuoteChar = step.quoteChar;
			flowTokenStart = step.flowTokenStart;
			flowJustClosedJsonNode = step.justClosedJsonNode;
			flowJustClosedAlias = step.justClosedAlias;
			flowEndedPlainByComment = step.endedPlainByComment;
			flowNodeHasTag = step.nodeHasTag;
			flowNodeHasAnchor = step.nodeHasAnchor;
			openFlowOrQuoteIsNested = false;
			openFlowParentCol = rootIndentCols;
			currentRootKey = null;
			currentRootAllowsIndentedBlock = false;
			currentRootAllowsZeroIndentSeq = false;
			currentRootIsBlockScalar = false;
			currentRootBlockScalarContentCol = null;
			currentRootBlockScalarMaxBlankSpaces = 0;
			currentRootClosedScalarOrFlow = openQuoteChar === null && flowStack.length === 0;
		} else {
			const asciiWithoutComment = stripInlineAsciiComment(rawAfterColon);
			const asciiProps = consumeLeadingYamlProperties(asciiWithoutComment);
			if (asciiProps.malformed) {
				return { properties: {}, bodyStartIndex, malformed: true };
			}
			const isEmptyVal = asciiWithoutComment === '';
			const isBlockScalar = BLOCK_SCALAR_HEADER_RE.test(asciiProps.rest) && !/[^\S \t]/.test(asciiWithoutComment);
			const isTagOrAnchorOnly =
				(asciiProps.hasTag || asciiProps.hasAnchor) &&
				asciiProps.rest === '' &&
				!/[^\S \t]/.test(asciiWithoutComment);
			if (isTagOrAnchorOnly) {
				pendingBlockHasTag = asciiProps.hasTag;
				pendingBlockHasAnchor = asciiProps.hasAnchor;
			}
			let isRootAlias = false;
			if (!isEmptyVal && !isBlockScalar && !isTagOrAnchorOnly) {
				const rootCls = classifyPlainOrAliasYamlValue(asciiWithoutComment);
				if (rootCls.malformed) {
					return { properties: {}, bodyStartIndex, malformed: true };
				}
				isRootAlias = rootCls.isAlias;
			}
			currentRootKey = key || null;
			currentRootAllowsIndentedBlock = isEmptyVal || isBlockScalar || isTagOrAnchorOnly;
			currentRootAllowsZeroIndentSeq = isEmptyVal || isTagOrAnchorOnly;
			currentRootIsBlockScalar = isBlockScalar;
			currentRootBlockScalarContentCol = isBlockScalar
				? parseBlockScalarContentCol(asciiProps.rest, rootIndentCols)
				: null;
			currentRootBlockScalarMaxBlankSpaces = 0;
			currentRootClosedScalarOrFlow =
				!isEmptyVal &&
				!isBlockScalar &&
				!isTagOrAnchorOnly &&
				(isRootAlias || asciiWithoutComment !== rawAfterColon);
			if (/^[!&*|>[\]{}]/.test(rawAfterColon)) {
				complexKeys.add(key);
			} else if (isEmptyVal) {
				for (let nextIdx = lineIdx + 1; nextIdx < yamlLines.length; nextIdx += 1) {
					const nextLine = yamlLines[nextIdx] ?? '';
					const nextTrimmed = trimSpacesAndTabs(nextLine);
					if (!nextTrimmed || nextTrimmed.startsWith('#')) {
						continue;
					}
					const nextIndentCols = measureCols(/^[ \t]*/.exec(nextLine)?.[0] ?? '');
					if (
						nextIndentCols > rootIndentCols ||
						/^-(?:[ \t]|$)/.test(nextTrimmed) ||
						nextTrimmed.indexOf(':') <= 0
					) {
						complexKeys.add(key);
					}
					break;
				}
			}
		}
		const lower = cleaned.toLowerCase();
		if (lower === 'true') {
			properties[key] = true;
		} else if (lower === 'false') {
			properties[key] = false;
		} else {
			properties[key] = cleaned;
		}
	}

	if (openQuoteChar !== null || flowStack.length > 0) {
		return { properties: {}, bodyStartIndex, malformed: true };
	}

	return {
		properties,
		bodyStartIndex,
		...(complexKeys.size > 0 ? { complexKeys } : {}),
		...(duplicateKeys.size > 0 ? { duplicateKeys } : {}),
	};
}

const CLEAR_NO_WORDS = new Set(['no', 'off', '0', 'nein']);

function isClearNo(value: string | boolean | undefined): boolean {
	return value === false || (typeof value === 'string' && CLEAR_NO_WORDS.has(value.toLowerCase()));
}

/** What editors turn the line "---" into: escaped, indented, another kind of rule, or typographic dashes. */
function isDelimiterLike(line: string): boolean {
	const marks = line.replace(/[\s\\\u200B-\u200D\u2060\uFEFF]/g, '');
	return /^(?:-{2,}|[*_]{3,})$/.test(marks) || (/^[-\u2013\u2014]+$/.test(marks) && /[\u2013\u2014]/.test(marks));
}

const MAX_DAMAGED_FRONTMATTER_LINES = 50;
const MAX_FRONTMATTER_LINE_LENGTH = 1000;

/** A single word, optionally followed by a comment or the next key. Anything longer is prose. */
function looksLikeEntryValue(text: string): boolean {
	const [value = '', next] = text.trim().split(/\s+/, 2);
	// "#word" is a tag in prose. It only starts a comment after a value that is clearly a yes or no.
	const isComment = next === '#' || (next?.startsWith('#') && /^["']?(?:true|false|yes|no|on|off|ja|nein|[01])["']?$/i.test(value));
	return next === undefined || isComment || /^(?:[},]+|[^\s:]+:)$/.test(next);
}

/**
 * True when a note starts with something that was meant as frontmatter but is not, and that has an entry which can
 * keep the note local. Such a note looks protected to its author, although Obsidian and GitWeave see plain text.
 */
function hasDamagedFrontmatter(content: string, excludeKeys: string[]): boolean {
	const lines = content.split(/\r\n?|[\n\u2028\u2029]/);
	const openIndex = lines.findIndex((line) => line.replace(/[\s\u200B-\u200D\u2060\uFEFF]/g, '') !== '');
	if (openIndex < 0 || !isDelimiterLike(lines[openIndex] ?? '')) {
		return false;
	}
	const names = ['private', ...excludeKeys].map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
	const quotes = '["\'*_`]*';
	const privateLine = new RegExp(`^[\\s{]*${quotes}private${quotes}\\s*:`, 'i');
	// Elsewhere in a line, or for other keys, only a single word after the colon looks like an entry and not like prose.
	const key = new RegExp(`(?:^|[\\s"'*_\`{,])(?:${names})${quotes}\\s*:`, 'gi');
	const hasEntry = (line: string): boolean =>
		line.length <= MAX_FRONTMATTER_LINE_LENGTH &&
		Array.from(line.matchAll(key)).some((match) => looksLikeEntryValue(line.slice(match.index + match[0].length)));
	for (const rawLine of lines.slice(openIndex + 1, openIndex + 1 + MAX_DAMAGED_FRONTMATTER_LINES)) {
		const line = rawLine.replace(/\\/g, '');
		if (isDelimiterLike(rawLine)) {
			return false;
		}
		const isListItem = /^\s*[-*+]\s/.test(line);
		if (!isListItem && (privateLine.test(line) || hasEntry(line))) {
			return true;
		}
		// Blank lines, entries, comments, list items and indented lines can belong to frontmatter. Other text cannot.
		if (line.trim() !== '' && !isListItem && !line.includes(':') && !/^[\s#]/.test(line)) {
			return false;
		}
	}
	return false;
}

interface FenceState {
	char: '`' | '~';
	length: number;
	quoteDepth: number;
	listIndentCols: number;
	hasContainerOrIndent: boolean;
	sawPrivateMarker: boolean;
	htmlPrivateOpenDepth: number;
	obsidianPrivateOpenDepth: number;
}

type PrivateBlockMode = 'none' | 'obsidian' | 'html';

const HTML_OPEN_RE = /^<!--\s*gitweave:private\s*-->/i;
const HTML_OPEN_ANYWHERE_RE = /<!--\s*gitweave:private\s*-->/i;
const HTML_CLOSE_RE = /<!--\s*\/gitweave:private\s*-->/i;
const HTML_CLOSE_START_RE = /^<!--\s*\/gitweave:private\s*-->/i;
const OBSIDIAN_OPEN_RE = /^%%private\b/i;
const OBSIDIAN_OPEN_ANYWHERE_RE = /%%private\b/i;
const OBSIDIAN_PAIR_CLOSE_RE = /^%%[ \t]*\/private\b/i;
const OBSIDIAN_PAIR_CLOSE_ANYWHERE_RE = /%%[ \t]*\/private\b/i;

function hasAnyPrivateMarker(text: string): boolean {
	return (
		HTML_OPEN_ANYWHERE_RE.test(text) ||
		HTML_CLOSE_RE.test(text) ||
		OBSIDIAN_OPEN_ANYWHERE_RE.test(text) ||
		OBSIDIAN_PAIR_CLOSE_ANYWHERE_RE.test(text)
	);
}

/**
 * Strictly O(N) detector for HTML private markers split across line breaks
 * (including blockquote-prefixed continuations like `> <!--\n> gitweave:private\n> -->`).
 * Line-based stripping cannot match a split marker, so the caller fails closed.
 */
function hasMultilineHtmlPrivateMarker(text: string): boolean {
	const len = text.length;
	let pos = 0;
	while (pos < len) {
		const idx = text.indexOf('<!--', pos);
		if (idx === -1) {
			return false;
		}
		let p = idx + 4;
		let sawLineBreak = false;
		while (p < len) {
			const ch = text[p] ?? '';
			if (ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029') {
				sawLineBreak = true;
				p += 1;
			} else if (/\s/.test(ch)) {
				p += 1;
			} else if (sawLineBreak && ch === '>') {
				p += 1;
			} else {
				break;
			}
		}
		let tokenLen = 0;
		const head17 = text.slice(p, p + 17).toLowerCase();
		if (head17.startsWith('gitweave:private')) {
			tokenLen = 16;
		} else if (head17 === '/gitweave:private') {
			tokenLen = 17;
		}
		if (tokenLen === 0) {
			pos = p;
			continue;
		}
		p += tokenLen;
		let sawLineBreakAfterToken = false;
		while (p < len) {
			const ch = text[p] ?? '';
			if (ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029') {
				sawLineBreak = true;
				sawLineBreakAfterToken = true;
				p += 1;
			} else if (/\s/.test(ch)) {
				p += 1;
			} else if (sawLineBreakAfterToken && ch === '>') {
				p += 1;
			} else {
				break;
			}
		}
		if (sawLineBreak && text.startsWith('-->', p)) {
			return true;
		}
		pos = p;
	}
	return false;
}

function measureColsFrom(segment: string, startCol: number): number {
	let cols = startCol;
	for (let i = 0; i < segment.length; i += 1) {
		if (segment[i] === '\t') {
			cols = cols + 4 - (cols % 4);
		} else {
			cols += 1;
		}
	}
	return cols - startCol;
}

function measureCols(segment: string): number {
	return measureColsFrom(segment, 0);
}

const GFM_TABLE_DELIM_RE = /^\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*(?:\|[ \t]*)?$/;
const FOOTNOTE_DEF_START_RE = /^\[\^[^\]\s]+\]:[ \t]*/;
const MAX_CONTAINER_NESTING_DEPTH = 64;

function countGfmTableCells(row: string): number {
	let trimmed = trimSpacesAndTabs(row);
	if (trimmed.length === 0) {
		return 0;
	}
	if (trimmed.startsWith('|')) {
		trimmed = trimmed.slice(1);
	}
	if (trimmed.endsWith('|') && !isPrecededByOddBackslashes(trimmed, trimmed.length - 1)) {
		trimmed = trimmed.slice(0, -1);
	}
	let cells = 1;
	for (let i = 0; i < trimmed.length; i += 1) {
		if (trimmed[i] === '|' && !isPrecededByOddBackslashes(trimmed, i)) {
			cells += 1;
		}
	}
	return cells;
}

interface PrefixListFrame {
	quoteDepth: number;
	indentCols: number;
	emptyIndentCols: number;
	preCols: number;
}

function stripContainerPrefixes(line: string): {
	rest: string;
	quoteDepth: number;
	hasContainer: boolean;
	hasListMarker: boolean;
	indentCols: number;
	leadingWs: string;
	hasQuoteIndentOverflow: boolean;
	hasInlineContainerOverflow: boolean;
	exceededContainerDepth: boolean;
	listFrames: PrefixListFrame[];
} {
	let tbChar = '';
	let tbCount = 0;
	let tbEarliestStart = line.length + 1;
	let tbLatestStart = -1;
	for (let k = line.length - 1; k >= 0; k -= 1) {
		const c = line[k];
		if (c === ' ' || c === '\t') {
			continue;
		}
		if (c === '-' || c === '*' || c === '_') {
			if (tbChar === '') {
				tbChar = c;
				tbCount = 1;
			} else if (tbChar === c) {
				tbCount += 1;
			} else {
				break;
			}
			if (tbCount === 3) {
				tbLatestStart = k;
			}
			if (tbCount >= 3) {
				tbEarliestStart = k;
			}
		} else {
			break;
		}
	}

	let idx = 0;
	let col = 0;
	let pendingSpaces = 0;
	let quoteDepth = 0;
	let hasContainer = false;
	let hasListMarker = false;
	let indentCols = 0;
	let frameBaseCols = 0;
	let sawListIndentOverflow = false;
	let hasQuoteIndentOverflow = false;
	let hasInlineContainerOverflow = false;
	let exceededContainerDepth = false;
	let listMarkerCount = 0;
	const listFrames: PrefixListFrame[] = [];
	while (idx < line.length) {
		let scanIdx = idx;
		let scanCol = col;
		let wsCols = pendingSpaces;
		while (scanIdx < line.length && (line[scanIdx] === ' ' || line[scanIdx] === '\t')) {
			if (line[scanIdx] === '\t') {
				const tabW = 4 - (scanCol % 4);
				wsCols += tabW;
				scanCol += tabW;
			} else {
				wsCols += 1;
				scanCol += 1;
			}
			scanIdx += 1;
		}
		if (scanIdx < line.length && line[scanIdx] === '>') {
			if (quoteDepth + listMarkerCount >= MAX_CONTAINER_NESTING_DEPTH) {
				exceededContainerDepth = true;
				break;
			}
			if (listFrames.length > 0 && wsCols >= 4) {
				hasInlineContainerOverflow = true;
			}
			if (wsCols >= 4 || sawListIndentOverflow) {
				hasQuoteIndentOverflow = true;
			}
			scanIdx += 1;
			scanCol += 1;
			if (scanIdx < line.length && line[scanIdx] === ' ') {
				scanIdx += 1;
				scanCol += 1;
				pendingSpaces = 0;
			} else if (scanIdx < line.length && line[scanIdx] === '\t') {
				const tabW = 4 - (scanCol % 4);
				scanIdx += 1;
				scanCol += tabW;
				pendingSpaces = tabW - 1;
			} else {
				pendingSpaces = 0;
			}
			quoteDepth += 1;
			hasContainer = true;
			indentCols = 0;
			frameBaseCols = 0;
			sawListIndentOverflow = false;
			idx = scanIdx;
			col = scanCol;
			continue;
		}
		if (tbCount >= 3 && scanIdx >= tbEarliestStart && scanIdx <= tbLatestStart) {
			break;
		}
		const listM = /^(?:[-*+]|\d{1,9}[.)])([ \t]+)/.exec(line.slice(scanIdx));
		if (listM) {
			if (quoteDepth + listMarkerCount >= MAX_CONTAINER_NESTING_DEPTH) {
				exceededContainerDepth = true;
				break;
			}
			listMarkerCount += 1;
			const markerLen = listM[0].length - (listM[1]?.length ?? 0);
			const afterMarkerCol = scanCol + markerLen;
			const postCols = measureColsFrom(listM[1] ?? '', afterMarkerCol);
			if (wsCols >= 4) {
				sawListIndentOverflow = true;
				if (listFrames.length > 0) {
					hasInlineContainerOverflow = true;
				}
			}
			const effectivePostCols = postCols >= 5 ? 1 : postCols;
			const frameIndentCols = frameBaseCols + wsCols + markerLen + effectivePostCols;
			const emptyIndentCols = frameBaseCols + wsCols + markerLen + 1;
			if (!hasInlineContainerOverflow) {
				listFrames.push({ quoteDepth, indentCols: frameIndentCols, emptyIndentCols, preCols: wsCols });
			}
			hasContainer = true;
			hasListMarker = true;
			indentCols += wsCols + markerLen + postCols;
			frameBaseCols = frameIndentCols;
			idx = scanIdx + listM[0].length;
			col = afterMarkerCol + postCols;
			pendingSpaces = 0;
			if (postCols >= 5) {
				break;
			}
			continue;
		}
		break;
	}
	const restSlice = line.slice(idx);
	const leadingWs = /^[ \t]*/.exec(restSlice)?.[0] ?? '';
	indentCols += pendingSpaces + measureColsFrom(leadingWs, col);
	return {
		rest: restSlice.slice(leadingWs.length),
		quoteDepth,
		hasContainer,
		hasListMarker,
		indentCols,
		leadingWs,
		hasQuoteIndentOverflow,
		hasInlineContainerOverflow,
		exceededContainerDepth,
		listFrames,
	};
}

const ORDERED_PRIVATE_MARKER_RE =
	/<!--\s*(\/)?gitweave:private\s*-->|%%(?:([ \t]*\/)private\b(?:[ \t]*%%)?|private\b)|%%/gi;

function updateFencePrivateMarkerBalance(
	line: string,
	fence: FenceState,
	hasPriorStripped: boolean,
): boolean {
	ORDERED_PRIVATE_MARKER_RE.lastIndex = 0;
	let underflow = false;
	let match = ORDERED_PRIVATE_MARKER_RE.exec(line);
	while (match !== null) {
		const token = match[0] ?? '';
		if (token === '%%') {
			if (fence.obsidianPrivateOpenDepth > 0) {
				fence.obsidianPrivateOpenDepth -= 1;
			}
			match = ORDERED_PRIVATE_MARKER_RE.exec(line);
			continue;
		}
		fence.sawPrivateMarker = true;
		if (token.startsWith('<!--')) {
			if (match[1] !== undefined) {
				fence.htmlPrivateOpenDepth -= 1;
				if (fence.htmlPrivateOpenDepth < 0) {
					if (hasPriorStripped) {
						underflow = true;
					}
					fence.htmlPrivateOpenDepth = 0;
				}
			} else {
				fence.htmlPrivateOpenDepth += 1;
			}
		} else if (match[2] !== undefined) {
			fence.obsidianPrivateOpenDepth -= 1;
			if (fence.obsidianPrivateOpenDepth < 0) {
				if (hasPriorStripped) {
					underflow = true;
				}
				fence.obsidianPrivateOpenDepth = 0;
			}
		} else {
			fence.obsidianPrivateOpenDepth += 1;
		}
		match = ORDERED_PRIVATE_MARKER_RE.exec(line);
	}
	return underflow;
}

function measureFenceContainerPrefix(
	line: string,
	maxQuoteDepth: number,
): {
	quoteDepth: number;
	indentCols: number;
	afterWsCol: number;
	hasContent: boolean;
	rest: string;
	hasQuoteIndentOverflow: boolean;
} {
	let idx = 0;
	let col = 0;
	let pendingSpaces = 0;
	let quoteDepth = 0;
	let hasQuoteIndentOverflow = false;
	while (quoteDepth < maxQuoteDepth && idx < line.length) {
		let scanIdx = idx;
		let scanCol = col;
		let wsCols = pendingSpaces;
		while (scanIdx < line.length && (line[scanIdx] === ' ' || line[scanIdx] === '\t')) {
			if (line[scanIdx] === '\t') {
				const tabW = 4 - (scanCol % 4);
				wsCols += tabW;
				scanCol += tabW;
			} else {
				wsCols += 1;
				scanCol += 1;
			}
			scanIdx += 1;
		}
		if (scanIdx >= line.length || line[scanIdx] !== '>') {
			break;
		}
		if (wsCols >= 4) {
			hasQuoteIndentOverflow = true;
		}
		scanIdx += 1;
		scanCol += 1;
		if (scanIdx < line.length && line[scanIdx] === ' ') {
			scanIdx += 1;
			scanCol += 1;
			pendingSpaces = 0;
		} else if (scanIdx < line.length && line[scanIdx] === '\t') {
			const tabW = 4 - (scanCol % 4);
			scanIdx += 1;
			scanCol += tabW;
			pendingSpaces = tabW - 1;
		} else {
			pendingSpaces = 0;
		}
		quoteDepth += 1;
		idx = scanIdx;
		col = scanCol;
	}
	const restSlice = line.slice(idx);
	const leadingWs = /^[ \t]*/.exec(restSlice)?.[0] ?? '';
	const leadingWsCols = measureColsFrom(leadingWs, col);
	const afterWs = restSlice.slice(leadingWs.length);
	return {
		quoteDepth,
		indentCols: pendingSpaces + leadingWsCols,
		afterWsCol: col + leadingWsCols,
		hasContent: !isMarkdownBlank(afterWs),
		rest: afterWs,
		hasQuoteIndentOverflow,
	};
}

function isMarkdownBlank(str: string): boolean {
	return /^[ \t]*$/.test(str);
}

function lineOffsetAfterQuotes(line: string, maxQuoteDepth: number): number {
	let offset = 0;
	let quoteDepth = 0;
	while (quoteDepth < maxQuoteDepth && offset < line.length) {
		const quoteM = /^[ \t]*>[ \t]?/.exec(line.slice(offset));
		if (!quoteM) {
			break;
		}
		quoteDepth += 1;
		offset += quoteM[0].length;
	}
	return offset;
}

function isPrecededByOddBackslashes(str: string, index: number): boolean {
	let count = 0;
	for (let k = index - 1; k >= 0 && str[k] === '\\'; k -= 1) {
		count += 1;
	}
	return (count & 1) === 1;
}

interface BacktickRunPos {
	lineIdx: number;
	col: number;
	length: number;
}

interface CachedTokenPos {
	searchedFromLine: number;
	searchedFromCol: number;
	foundLine: number;
	foundCol: number;
}

interface ParagraphBacktickIndex {
	endLine: number;
	quoteDepth: number;
	runs: BacktickRunPos[];
	byLength: Map<number, BacktickRunPos[]>;
	cursors: Map<number, number>;
	maxTickLine: number;
	maxTickCol: number;
	noDoubleQuoteFromLine: number;
	noDoubleQuoteFromCol: number;
	noSingleQuoteFromLine: number;
	noSingleQuoteFromCol: number;
	noPiCloseFromLine: number;
	noPiCloseFromCol: number;
	noCdataCloseFromLine: number;
	noCdataCloseFromCol: number;
	noDeclGtFromLine: number;
	noDeclGtFromCol: number;
	noLinkTitleDoubleQFromLine: number;
	noLinkTitleDoubleQFromCol: number;
	noLinkTitleSingleQFromLine: number;
	noLinkTitleSingleQFromCol: number;
	noLinkTitleParenFromLine: number;
	noLinkTitleParenFromCol: number;
	noSingleDollarFromLine: number;
	noSingleDollarFromCol: number;
	noDoubleDollarFromLine: number;
	noDoubleDollarFromCol: number;
	noCommentCloseFromLine: number;
	noCommentCloseFromCol: number;
	cachedCommentClose: CachedTokenPos | null;
	cachedPiClose: CachedTokenPos | null;
	cachedCdataClose: CachedTokenPos | null;
	cachedDeclGt: CachedTokenPos | null;
}

interface StringHtmlScanCache {
	noCommentEndFrom: number;
	noPiEndFrom: number;
	noCdataEndFrom: number;
	noDeclEndFrom: number;
	noDoubleQFrom: number;
	noSingleQFrom: number;
	noLinkTitleDoubleQFrom: number;
	noLinkTitleSingleQFrom: number;
	noLinkTitleParenFrom: number;
	noSingleDollarFrom: number;
	noDoubleDollarFrom: number;
}

function createStringHtmlScanCache(): StringHtmlScanCache {
	return {
		noCommentEndFrom: Number.POSITIVE_INFINITY,
		noPiEndFrom: Number.POSITIVE_INFINITY,
		noCdataEndFrom: Number.POSITIVE_INFINITY,
		noDeclEndFrom: Number.POSITIVE_INFINITY,
		noDoubleQFrom: Number.POSITIVE_INFINITY,
		noSingleQFrom: Number.POSITIVE_INFINITY,
		noLinkTitleDoubleQFrom: Number.POSITIVE_INFINITY,
		noLinkTitleSingleQFrom: Number.POSITIVE_INFINITY,
		noLinkTitleParenFrom: Number.POSITIVE_INFINITY,
		noSingleDollarFrom: Number.POSITIVE_INFINITY,
		noDoubleDollarFrom: Number.POSITIVE_INFINITY,
	};
}

function isPosAtOrAfter(line: number, col: number, boundLine: number, boundCol: number): boolean {
	return line > boundLine || (line === boundLine && col >= boundCol);
}

function indexOfBefore(str: string, token: string, from: number, limit: number): number {
	if (limit >= str.length) {
		return str.indexOf(token, from);
	}
	const first = token[0];
	for (let k = from; k < limit; k += 1) {
		if (str[k] === first && (token.length === 1 || str.startsWith(token, k))) {
			return k;
		}
	}
	return -1;
}

const ATX_HEADING_RE = /^#{1,6}(?:[ \t]+|$)/;
const THEMATIC_BREAK_RE = /^(?:\*[ \t]*){3,}$|^(?:-[ \t]*){3,}$|^(?:_[ \t]*){3,}$/;
const SETEXT_UNDERLINE_RE = /^(?:=+|-+)[ \t]*$/;
const NON_ONE_ORDERED_MARKER_RE = /^(?!0{0,8}1[.)](?:[ \t]|$))\d{1,9}[.)][ \t]+/;
const HTML_BLOCK_TYPE1_START_RE = /^<(?:pre|script|style|textarea)(?:[ \t>]|$)/i;
const HTML_BLOCK_TYPE1_END_RE = /<\/(?:pre|script|style|textarea)>/i;
const HTML_BLOCK_TYPE6_RE =
	/^<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h1|h2|h3|h4|h5|h6|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|source|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[ \t>]|\/?>|$)/i;
// CommonMark 0.31.2 / GFM 0.29 §4.6 HTML Block Types 1-4 & 6 (Type 5 `<![CDATA[` is case-sensitive and checked via `startsWith`; Type 7 never interrupts a paragraph).
const HTML_INTERRUPT_BLOCK_RE =
	/^<(?:(?:pre|script|style|textarea)(?:[ \t>]|$)|!--(?!\s*\/?gitweave:private\s*-->)|\?|![a-zA-Z]|\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h1|h2|h3|h4|h5|h6|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|source|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[ \t>]|\/?>|$))/i;

function isHtmlInterruptingBlock(rest: string): boolean {
	return rest.startsWith('<![CDATA[') || HTML_INTERRUPT_BLOCK_RE.test(rest);
}

function matchesHtmlBlockEndCondition(blockType: 1 | 2 | 3 | 4 | 5, rest: string): boolean {
	if (blockType === 1) {
		return HTML_BLOCK_TYPE1_END_RE.test(rest);
	}
	if (blockType === 2) {
		return rest.includes('-->');
	}
	if (blockType === 3) {
		return rest.includes('?>');
	}
	if (blockType === 4) {
		return rest.includes('>');
	}
	return rest.includes(']]>');
}
// CommonMark §6.5 single-line URI and email autolinks (control chars <= 0x20 rejected by matchAutolinkLength).
const AUTOLINK_INLINE_RE =
	/^<(?:[a-zA-Z][a-zA-Z0-9+.-]{1,31}:[^ <>]*|[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*)>/;

function matchAutolinkLength(tail: string): number {
	const m = AUTOLINK_INLINE_RE.exec(tail);
	if (!m) {
		return -1;
	}
	const token = m[0];
	for (let k = 1; k < token.length - 1; k += 1) {
		if (token.charCodeAt(k) <= 0x20) {
			return -1;
		}
	}
	return token.length;
}

function isAsciiLetter(code: number): boolean {
	return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagNameChar(code: number): boolean {
	return isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 45;
}

function isAttrNameStart(code: number): boolean {
	return isAsciiLetter(code) || code === 95 || code === 58;
}

function isAttrNameChar(code: number): boolean {
	return isAttrNameStart(code) || (code >= 48 && code <= 57) || code === 46 || code === 45;
}

function isHtmlWs(ch: string): boolean {
	return ch === ' ' || ch === '\t' || ch === '\n';
}

/**
 * Deterministic linear-time CommonMark §6.5/§6.6 inline autolink, HTML comment, or
 * HTML tag matcher within a single string (used by private-block backtick analysis
 * and Type 7 HTML block checks). Returns the exclusive end offset when matched, or `-1`.
 */
function matchInlineHtmlTagInString(text: string, start: number, cache: StringHtmlScanCache): number {
	if (text[start] !== '<') {
		return -1;
	}
	const tail = text.slice(start);
	if (tail.startsWith('<!-->')) {
		return start + 5;
	}
	if (tail.startsWith('<!--->')) {
		return start + 6;
	}
	if (tail.startsWith('<!--')) {
		if (start + 4 >= cache.noCommentEndFrom) {
			return -1;
		}
		const endComment = indexOfBefore(text, '-->', start + 4, cache.noCommentEndFrom);
		if (endComment === -1) {
			cache.noCommentEndFrom = Math.min(cache.noCommentEndFrom, start + 4);
			return -1;
		}
		return endComment + 3;
	}
	const autoLen = matchAutolinkLength(tail);
	if (autoLen !== -1) {
		return start + autoLen;
	}
	const len = text.length;
	if (start + 1 >= len) {
		return -1;
	}
	if (tail.startsWith('<?')) {
		if (start + 2 >= cache.noPiEndFrom) {
			return -1;
		}
		const endPi = indexOfBefore(text, '?>', start + 2, cache.noPiEndFrom);
		if (endPi === -1) {
			cache.noPiEndFrom = Math.min(cache.noPiEndFrom, start + 2);
			return -1;
		}
		return endPi + 2;
	}
	if (tail.startsWith('<![CDATA[')) {
		if (start + 9 >= cache.noCdataEndFrom) {
			return -1;
		}
		const endCdata = indexOfBefore(text, ']]>', start + 9, cache.noCdataEndFrom);
		if (endCdata === -1) {
			cache.noCdataEndFrom = Math.min(cache.noCdataEndFrom, start + 9);
			return -1;
		}
		return endCdata + 3;
	}
	if (text[start + 1] === '!' && start + 2 < len && isAsciiLetter(text.charCodeAt(start + 2))) {
		if (start + 3 >= cache.noDeclEndFrom) {
			return -1;
		}
		const endDecl = indexOfBefore(text, '>', start + 3, cache.noDeclEndFrom);
		if (endDecl === -1) {
			cache.noDeclEndFrom = Math.min(cache.noDeclEndFrom, start + 3);
			return -1;
		}
		return endDecl + 1;
	}
	// Closing tag: </tagName ws*>
	if (text[start + 1] === '/') {
		let i = start + 2;
		if (i >= len || !isAsciiLetter(text.charCodeAt(i))) {
			return -1;
		}
		i += 1;
		while (i < len && isTagNameChar(text.charCodeAt(i))) {
			i += 1;
		}
		while (i < len && isHtmlWs(text[i] ?? '')) {
			i += 1;
		}
		return i < len && text[i] === '>' ? i + 1 : -1;
	}
	// Opening tag: <tagName (ws+ attrName (ws* = ws* attrVal)?)* ws* /?>
	let i = start + 1;
	if (!isAsciiLetter(text.charCodeAt(i))) {
		return -1;
	}
	i += 1;
	while (i < len && isTagNameChar(text.charCodeAt(i))) {
		i += 1;
	}
	while (i < len) {
		const wsStart = i;
		while (i < len && isHtmlWs(text[i] ?? '')) {
			i += 1;
		}
		if (i >= len) {
			return -1;
		}
		if (text[i] === '>') {
			return i + 1;
		}
		if (text[i] === '/' && i + 1 < len && text[i + 1] === '>') {
			return i + 2;
		}
		if (i === wsStart || !isAttrNameStart(text.charCodeAt(i))) {
			return -1;
		}
		i += 1;
		while (i < len && isAttrNameChar(text.charCodeAt(i))) {
			i += 1;
		}
		let look = i;
		while (look < len && isHtmlWs(text[look] ?? '')) {
			look += 1;
		}
		if (look < len && text[look] === '=') {
			i = look + 1;
			while (i < len && isHtmlWs(text[i] ?? '')) {
				i += 1;
			}
			if (i >= len) {
				return -1;
			}
			const q = text[i];
			if (q === '"' || q === "'") {
				const noQFrom = q === '"' ? cache.noDoubleQFrom : cache.noSingleQFrom;
				if (i + 1 >= noQFrom) {
					return -1;
				}
				const closeQ = indexOfBefore(text, q, i + 1, noQFrom);
				if (closeQ === -1) {
					if (q === '"') {
						cache.noDoubleQFrom = Math.min(cache.noDoubleQFrom, i + 1);
					} else {
						cache.noSingleQFrom = Math.min(cache.noSingleQFrom, i + 1);
					}
					return -1;
				}
				i = closeQ + 1;
			} else {
				const valStart = i;
				while (i < len) {
					const ch = text[i] ?? '';
					if (isHtmlWs(ch) || ch === '"' || ch === "'" || ch === '=' || ch === '<' || ch === '>' || ch === '`') {
						break;
					}
					i += 1;
				}
				if (i === valStart) {
					return -1;
				}
			}
		}
	}
	return -1;
}

function isStandaloneType7HtmlTagLine(rest: string): boolean {
	if (!rest.startsWith('<') || rest.startsWith('<!--') || rest.startsWith('<?') || rest.startsWith('<!')) {
		return false;
	}
	if (matchAutolinkLength(rest) !== -1) {
		return false;
	}
	const end = matchInlineHtmlTagInString(rest, 0, createStringHtmlScanCache());
	if (end === -1) {
		return false;
	}
	return /^[ \t]*$/.test(rest.slice(end));
}

/**
 * Deterministic linear-time CommonMark §6.5/§6.6 inline autolink or HTML tag matcher
 * across lines of a single paragraph `[startLine .. paraIndex.endLine)`. Strips up to
 * `paraIndex.quoteDepth` blockquote prefixes on continuation lines and caches missing
 * terminator bounds on `paraIndex` so adversarial unclosed constructs stay O(N).
 */
function matchInlineHtmlTagOrAutolink(
	lines: readonly string[],
	startLine: number,
	startCol: number,
	paraIndex: ParagraphBacktickIndex,
): { endLine: number; endCol: number; hasPrivateMarker: boolean; hasBacktickAndPipe: boolean } | null {
	const firstLine = lines[startLine] ?? '';
	if (firstLine[startCol] !== '<') {
		return null;
	}
	const tail = firstLine.slice(startCol);
	if (tail.startsWith('<!--')) {
		return null;
	}
	const autoLen = matchAutolinkLength(tail);
	if (autoLen !== -1) {
		const autoSlice = tail.slice(0, autoLen);
		return {
			endLine: startLine,
			endCol: startCol + autoLen,
			hasPrivateMarker: hasAnyPrivateMarker(autoSlice),
			hasBacktickAndPipe: autoSlice.includes('`') && hasUnescapedPipe(autoSlice),
		};
	}

	const endLineLimit = paraIndex.endLine;
	const quoteDepth = paraIndex.quoteDepth;
	const inspectChunk = (
		fromLine: number,
		fromCol: number,
		toLine: number,
		toCol: number,
	): { hasPrivateMarker: boolean; hasBacktickAndPipe: boolean } => {
		let hasPrivateMarker = false;
		let hasTick = false;
		let hasPipe = false;
		for (let ln = fromLine; ln <= toLine; ln += 1) {
			const txt = lines[ln] ?? '';
			const s = ln === fromLine ? fromCol : lineOffsetAfterQuotes(txt, quoteDepth);
			const e = ln === toLine ? toCol : txt.length;
			const seg = txt.slice(s, e);
			if (!hasPrivateMarker && hasAnyPrivateMarker(seg)) {
				hasPrivateMarker = true;
			}
			if (!hasTick && seg.includes('`')) {
				hasTick = true;
			}
			if (!hasPipe && hasUnescapedPipe(seg)) {
				hasPipe = true;
			}
		}
		return { hasPrivateMarker, hasBacktickAndPipe: hasTick && (hasPipe || toLine > fromLine) };
	};

	const findTokenAcrossLines = (
		token: string,
		fromLine: number,
		fromCol: number,
		boundLine: number,
		boundCol: number,
	): { line: number; col: number } | null => {
		for (let ln = fromLine; ln < endLineLimit && ln <= boundLine; ln += 1) {
			const txt = lines[ln] ?? '';
			const startAt = ln === fromLine ? fromCol : lineOffsetAfterQuotes(txt, quoteDepth);
			const limit = ln === boundLine ? boundCol : txt.length;
			const idx = indexOfBefore(txt, token, startAt, limit);
			if (idx !== -1) {
				return { line: ln, col: idx };
			}
		}
		return null;
	};

	if (tail.startsWith('<?')) {
		if (isPosAtOrAfter(startLine, startCol + 2, paraIndex.noPiCloseFromLine, paraIndex.noPiCloseFromCol)) {
			return null;
		}
		const found = findTokenAcrossLines(
			'?>',
			startLine,
			startCol + 2,
			paraIndex.noPiCloseFromLine,
			paraIndex.noPiCloseFromCol,
		);
		if (!found) {
			paraIndex.noPiCloseFromLine = startLine;
			paraIndex.noPiCloseFromCol = startCol + 2;
			return null;
		}
		const endCol = found.col + 2;
		const info = inspectChunk(startLine, startCol, found.line, endCol);
		return {
			endLine: found.line,
			endCol,
			hasPrivateMarker: info.hasPrivateMarker,
			hasBacktickAndPipe: info.hasBacktickAndPipe,
		};
	}
	if (tail.startsWith('<![CDATA[')) {
		if (isPosAtOrAfter(startLine, startCol + 9, paraIndex.noCdataCloseFromLine, paraIndex.noCdataCloseFromCol)) {
			return null;
		}
		const found = findTokenAcrossLines(
			']]>',
			startLine,
			startCol + 9,
			paraIndex.noCdataCloseFromLine,
			paraIndex.noCdataCloseFromCol,
		);
		if (!found) {
			paraIndex.noCdataCloseFromLine = startLine;
			paraIndex.noCdataCloseFromCol = startCol + 9;
			return null;
		}
		const endCol = found.col + 3;
		const info = inspectChunk(startLine, startCol, found.line, endCol);
		return {
			endLine: found.line,
			endCol,
			hasPrivateMarker: info.hasPrivateMarker,
			hasBacktickAndPipe: info.hasBacktickAndPipe,
		};
	}
	if (tail.length >= 3 && tail[1] === '!' && isAsciiLetter(tail.charCodeAt(2))) {
		if (isPosAtOrAfter(startLine, startCol + 3, paraIndex.noDeclGtFromLine, paraIndex.noDeclGtFromCol)) {
			return null;
		}
		const found = findTokenAcrossLines(
			'>',
			startLine,
			startCol + 3,
			paraIndex.noDeclGtFromLine,
			paraIndex.noDeclGtFromCol,
		);
		if (!found) {
			paraIndex.noDeclGtFromLine = startLine;
			paraIndex.noDeclGtFromCol = startCol + 3;
			return null;
		}
		const endCol = found.col + 1;
		const info = inspectChunk(startLine, startCol, found.line, endCol);
		return {
			endLine: found.line,
			endCol,
			hasPrivateMarker: info.hasPrivateMarker,
			hasBacktickAndPipe: info.hasBacktickAndPipe,
		};
	}

	let curLine = startLine;
	let curCol = startCol + 1;

	const skipWsAcrossLines = (): boolean => {
		let moved = false;
		while (curLine < endLineLimit) {
			const txt = lines[curLine] ?? '';
			while (curCol < txt.length && (txt[curCol] === ' ' || txt[curCol] === '\t')) {
				curCol += 1;
				moved = true;
			}
			if (curCol >= txt.length) {
				if (curLine + 1 < endLineLimit) {
					curLine += 1;
					curCol = lineOffsetAfterQuotes(lines[curLine] ?? '', quoteDepth);
					moved = true;
					continue;
				}
				break;
			}
			break;
		}
		return moved;
	};

	// Closing tag: </tagName ws*>
	if (curCol < firstLine.length && firstLine[curCol] === '/') {
		curCol += 1;
		if (curCol >= firstLine.length || !isAsciiLetter(firstLine.charCodeAt(curCol))) {
			return null;
		}
		curCol += 1;
		while (curCol < firstLine.length && isTagNameChar(firstLine.charCodeAt(curCol))) {
			curCol += 1;
		}
		skipWsAcrossLines();
		const endTxt = lines[curLine] ?? '';
		if (curLine < endLineLimit && curCol < endTxt.length && endTxt[curCol] === '>') {
			const endCol = curCol + 1;
			const info = inspectChunk(startLine, startCol, curLine, endCol);
			return {
				endLine: curLine,
				endCol,
				hasPrivateMarker: info.hasPrivateMarker,
				hasBacktickAndPipe: info.hasBacktickAndPipe,
			};
		}
		return null;
	}

	// Opening tag: <tagName (ws+ attrName (ws* = ws* attrVal)?)* ws* /?>
	if (curCol >= firstLine.length || !isAsciiLetter(firstLine.charCodeAt(curCol))) {
		return null;
	}
	curCol += 1;
	while (curCol < firstLine.length && isTagNameChar(firstLine.charCodeAt(curCol))) {
		curCol += 1;
	}

	while (curLine < endLineLimit) {
		const hadWs = skipWsAcrossLines();
		if (curLine >= endLineLimit) {
			return null;
		}
		const txt = lines[curLine] ?? '';
		if (curCol >= txt.length) {
			return null;
		}
		if (txt[curCol] === '>') {
			const endCol = curCol + 1;
			const info = inspectChunk(startLine, startCol, curLine, endCol);
			return {
				endLine: curLine,
				endCol,
				hasPrivateMarker: info.hasPrivateMarker,
				hasBacktickAndPipe: info.hasBacktickAndPipe,
			};
		}
		if (txt[curCol] === '/' && curCol + 1 < txt.length && txt[curCol + 1] === '>') {
			const endCol = curCol + 2;
			const info = inspectChunk(startLine, startCol, curLine, endCol);
			return {
				endLine: curLine,
				endCol,
				hasPrivateMarker: info.hasPrivateMarker,
				hasBacktickAndPipe: info.hasBacktickAndPipe,
			};
		}
		if (!hadWs || !isAttrNameStart(txt.charCodeAt(curCol))) {
			return null;
		}
		curCol += 1;
		while (curCol < txt.length && isAttrNameChar(txt.charCodeAt(curCol))) {
			curCol += 1;
		}
		const savedLine = curLine;
		const savedCol = curCol;
		skipWsAcrossLines();
		const eqTxt = lines[curLine] ?? '';
		if (curLine < endLineLimit && curCol < eqTxt.length && eqTxt[curCol] === '=') {
			curCol += 1;
			skipWsAcrossLines();
			if (curLine >= endLineLimit) {
				return null;
			}
			const valTxt = lines[curLine] ?? '';
			if (curCol >= valTxt.length) {
				return null;
			}
			const q = valTxt[curCol];
			if (q === '"' || q === "'") {
				const boundLine = q === '"' ? paraIndex.noDoubleQuoteFromLine : paraIndex.noSingleQuoteFromLine;
				const boundCol = q === '"' ? paraIndex.noDoubleQuoteFromCol : paraIndex.noSingleQuoteFromCol;
				if (isPosAtOrAfter(curLine, curCol + 1, boundLine, boundCol)) {
					return null;
				}
				const foundQ = findTokenAcrossLines(q, curLine, curCol + 1, boundLine, boundCol);
				if (!foundQ) {
					if (q === '"') {
						paraIndex.noDoubleQuoteFromLine = curLine;
						paraIndex.noDoubleQuoteFromCol = curCol + 1;
					} else {
						paraIndex.noSingleQuoteFromLine = curLine;
						paraIndex.noSingleQuoteFromCol = curCol + 1;
					}
					return null;
				}
				curLine = foundQ.line;
				curCol = foundQ.col + 1;
			} else {
				const valStart = curCol;
				while (curCol < valTxt.length) {
					const ch = valTxt[curCol] ?? '';
					if (
						ch === ' ' ||
						ch === '\t' ||
						ch === '"' ||
						ch === "'" ||
						ch === '=' ||
						ch === '<' ||
						ch === '>' ||
						ch === '`'
					) {
						break;
					}
					curCol += 1;
				}
				if (curCol === valStart) {
					return null;
				}
			}
		} else {
			curLine = savedLine;
			curCol = savedCol;
		}
	}
	return null;
}

/**
 * Checks whether an inline link resource starting right after `](` across lines of
 * `[startLine .. paraIndex.endLine)` parses as a valid CommonMark §6.3 `(dest title)`
 * and contains a backtick (which could shift code-span parity between CommonMark and
 * our linear backtick scanner).
 */
function inlineLinkResourceHasBacktick(
	lines: readonly string[],
	startLine: number,
	startCol: number,
	paraIndex: ParagraphBacktickIndex,
): boolean {
	if (
		paraIndex.maxTickLine < startLine ||
		(paraIndex.maxTickLine === startLine && paraIndex.maxTickCol < startCol)
	) {
		return false;
	}
	const endLineLimit = paraIndex.endLine;
	const quoteDepth = paraIndex.quoteDepth;
	let curLine = startLine;
	let curCol = startCol;
	let sawBacktick = false;

	const skipWs = (): boolean => {
		let moved = false;
		while (curLine < endLineLimit) {
			const txt = lines[curLine] ?? '';
			while (curCol < txt.length && (txt[curCol] === ' ' || txt[curCol] === '\t')) {
				curCol += 1;
				moved = true;
			}
			if (curCol >= txt.length) {
				if (curLine + 1 < endLineLimit) {
					curLine += 1;
					curCol = lineOffsetAfterQuotes(lines[curLine] ?? '', quoteDepth);
					moved = true;
					continue;
				}
				break;
			}
			break;
		}
		return moved;
	};

	skipWs();
	if (curLine >= endLineLimit) {
		return false;
	}
	const destLine = lines[curLine] ?? '';
	if (curCol >= destLine.length) {
		return false;
	}
	if (destLine[curCol] === ')') {
		return false;
	}

	// Optional destination (must not span lines)
	const firstDestCh = destLine[curCol];
	if (firstDestCh === '<') {
		const destEnd = consumeLinkDefDestination(destLine, curCol);
		if (destEnd === -1) {
			return false;
		}
		if (destLine.slice(curCol, destEnd).includes('`')) {
			sawBacktick = true;
		}
		curCol = destEnd;
	} else {
		let p = curCol;
		let openParens = 0;
		while (p < destLine.length) {
			const code = destLine.charCodeAt(p);
			if (code <= 0x20 || code === 0x7f) {
				break;
			}
			if (code === 0x5c && p + 1 < destLine.length && isAsciiPunctuationCode(destLine.charCodeAt(p + 1))) {
				if (destLine.charCodeAt(p + 1) === 0x60) {
					sawBacktick = true;
				}
				p += 2;
				continue;
			}
			if (code === 0x60) {
				sawBacktick = true;
			}
			if (code === 0x28) {
				openParens += 1;
				if (openParens > 32) {
					return true;
				}
				p += 1;
				continue;
			}
			if (code === 0x29) {
				if (openParens === 0) {
					break;
				}
				openParens -= 1;
				p += 1;
				continue;
			}
			p += 1;
		}
		if (openParens !== 0) {
			return false;
		}
		curCol = p;
	}

	const hadWsAfterDest = skipWs();
	if (curLine >= endLineLimit) {
		return false;
	}
	let txt = lines[curLine] ?? '';
	if (curCol < txt.length && txt[curCol] === ')') {
		return sawBacktick;
	}

	// Optional title (requires whitespace after destination)
	if (!hadWsAfterDest || curCol >= txt.length) {
		return false;
	}
	const openTitle = txt[curCol];
	if (openTitle !== '"' && openTitle !== "'" && openTitle !== '(') {
		return false;
	}
	const closeTitle = openTitle === '(' ? ')' : openTitle;
	const boundLine =
		openTitle === '"'
			? paraIndex.noLinkTitleDoubleQFromLine
			: openTitle === "'"
				? paraIndex.noLinkTitleSingleQFromLine
				: paraIndex.noLinkTitleParenFromLine;
	const boundCol =
		openTitle === '"'
			? paraIndex.noLinkTitleDoubleQFromCol
			: openTitle === "'"
				? paraIndex.noLinkTitleSingleQFromCol
				: paraIndex.noLinkTitleParenFromCol;
	const titleStartLine = curLine;
	const titleStartCol = curCol + 1;
	if (isPosAtOrAfter(titleStartLine, titleStartCol, boundLine, boundCol)) {
		return false;
	}
	curCol += 1;
	let closedTitle = false;
	while (curLine < endLineLimit && curLine <= boundLine) {
		const tLine = lines[curLine] ?? '';
		const colLimit = curLine === boundLine ? Math.min(tLine.length, boundCol) : tLine.length;
		while (curCol < colLimit) {
			const code = tLine.charCodeAt(curCol);
			if (code === 0x00) {
				return false;
			}
			if (code === 0x5c && curCol + 1 < tLine.length) {
				if (tLine.charCodeAt(curCol + 1) === 0x00) {
					return false;
				}
				if (tLine.charCodeAt(curCol + 1) === 0x60) {
					sawBacktick = true;
				}
				curCol += 2;
				continue;
			}
			const ch = tLine[curCol];
			if (ch === '`') {
				sawBacktick = true;
			}
			if (ch === closeTitle) {
				curCol += 1;
				closedTitle = true;
				break;
			}
			if (openTitle === '(' && ch === '(') {
				return false;
			}
			curCol += 1;
		}
		if (closedTitle) {
			break;
		}
		if (curLine === boundLine) {
			break;
		}
		curLine += 1;
		curCol = curLine < endLineLimit ? lineOffsetAfterQuotes(lines[curLine] ?? '', quoteDepth) : 0;
	}
	if (!closedTitle) {
		if (openTitle === '"') {
			paraIndex.noLinkTitleDoubleQFromLine = titleStartLine;
			paraIndex.noLinkTitleDoubleQFromCol = titleStartCol;
		} else if (openTitle === "'") {
			paraIndex.noLinkTitleSingleQFromLine = titleStartLine;
			paraIndex.noLinkTitleSingleQFromCol = titleStartCol;
		} else {
			paraIndex.noLinkTitleParenFromLine = titleStartLine;
			paraIndex.noLinkTitleParenFromCol = titleStartCol;
		}
		return false;
	}

	skipWs();
	if (curLine >= endLineLimit) {
		return false;
	}
	txt = lines[curLine] ?? '';
	return curCol < txt.length && txt[curCol] === ')' ? sawBacktick : false;
}

function inlineLinkResourceHasBacktickInString(
	text: string,
	start: number,
	maxTickOffset: number,
	cache: StringHtmlScanCache,
): boolean {
	if (start > maxTickOffset) {
		return false;
	}
	const len = text.length;
	let p = start;
	let sawBacktick = false;
	while (p < len && isHtmlWs(text[p] ?? '')) {
		p += 1;
	}
	if (p >= len || text[p] === ')') {
		return false;
	}
	if (text[p] === '<') {
		const destEnd = consumeLinkDefDestination(text, p);
		if (destEnd === -1) {
			return false;
		}
		if (text.slice(p, destEnd).includes('`')) {
			sawBacktick = true;
		}
		p = destEnd;
	} else {
		let openParens = 0;
		while (p < len) {
			const code = text.charCodeAt(p);
			if (code <= 0x20 || code === 0x7f) {
				break;
			}
			if (code === 0x5c && p + 1 < len && isAsciiPunctuationCode(text.charCodeAt(p + 1))) {
				if (text.charCodeAt(p + 1) === 0x60) {
					sawBacktick = true;
				}
				p += 2;
				continue;
			}
			if (code === 0x60) {
				sawBacktick = true;
			}
			if (code === 0x28) {
				openParens += 1;
				if (openParens > 32) {
					return true;
				}
				p += 1;
				continue;
			}
			if (code === 0x29) {
				if (openParens === 0) {
					break;
				}
				openParens -= 1;
				p += 1;
				continue;
			}
			p += 1;
		}
		if (openParens !== 0) {
			return false;
		}
	}
	const wsStart = p;
	while (p < len && isHtmlWs(text[p] ?? '')) {
		p += 1;
	}
	if (p < len && text[p] === ')') {
		return sawBacktick;
	}
	if (p === wsStart || p >= len) {
		return false;
	}
	const openTitle = text[p];
	if (openTitle !== '"' && openTitle !== "'" && openTitle !== '(') {
		return false;
	}
	const closeTitle = openTitle === '(' ? ')' : openTitle;
	const bound =
		openTitle === '"'
			? cache.noLinkTitleDoubleQFrom
			: openTitle === "'"
				? cache.noLinkTitleSingleQFrom
				: cache.noLinkTitleParenFrom;
	const titleStart = p + 1;
	if (titleStart >= bound) {
		return false;
	}
	const scanLimit = Math.min(len, bound);
	p = titleStart;
	let closedTitle = false;
	while (p < scanLimit) {
		const code = text.charCodeAt(p);
		if (code === 0x00) {
			return false;
		}
		if (code === 0x5c && p + 1 < len) {
			if (text.charCodeAt(p + 1) === 0x00) {
				return false;
			}
			if (text.charCodeAt(p + 1) === 0x60) {
				sawBacktick = true;
			}
			p += 2;
			continue;
		}
		const ch = text[p];
		if (ch === '`') {
			sawBacktick = true;
		}
		if (ch === closeTitle) {
			p += 1;
			closedTitle = true;
			break;
		}
		if (openTitle === '(' && ch === '(') {
			return false;
		}
		p += 1;
	}
	if (!closedTitle) {
		if (openTitle === '"') {
			cache.noLinkTitleDoubleQFrom = Math.min(cache.noLinkTitleDoubleQFrom, titleStart);
		} else if (openTitle === "'") {
			cache.noLinkTitleSingleQFrom = Math.min(cache.noLinkTitleSingleQFrom, titleStart);
		} else {
			cache.noLinkTitleParenFrom = Math.min(cache.noLinkTitleParenFrom, titleStart);
		}
		return false;
	}
	while (p < len && isHtmlWs(text[p] ?? '')) {
		p += 1;
	}
	return p < len && text[p] === ')' ? sawBacktick : false;
}

/**
 * Checks whether a full reference link label starting right after unescaped `][`
 * across `[startLine .. paraIndex.endLine)` parses as a valid CommonMark §4.7/§6.3
 * link label (<= 999 chars, non-empty, no unescaped `[`) and contains a backtick.
 * Because unescaped `[` and `]` terminate immediately, scans across multiple `][`
 * are strictly disjoint and O(N) total.
 */
function referenceLinkLabelHasBacktick(
	lines: readonly string[],
	startLine: number,
	startCol: number,
	paraIndex: ParagraphBacktickIndex,
): boolean {
	if (
		paraIndex.maxTickLine < startLine ||
		(paraIndex.maxTickLine === startLine && paraIndex.maxTickCol < startCol)
	) {
		return false;
	}
	const endLineLimit = paraIndex.endLine;
	const quoteDepth = paraIndex.quoteDepth;
	let curLine = startLine;
	let curCol = startCol;
	let chars = 0;
	let hasNonWs = false;
	let sawBacktick = false;
	while (curLine < endLineLimit && chars <= 999) {
		const txt = lines[curLine] ?? '';
		while (curCol < txt.length && chars <= 999) {
			const ch = txt[curCol] ?? '';
			if (ch === ']') {
				return hasNonWs && sawBacktick;
			}
			if (ch === '[') {
				return false;
			}
			if (ch === '\\') {
				if (curCol + 1 >= txt.length) {
					chars += 1;
					if (chars > 999) {
						return false;
					}
					hasNonWs = true;
					curCol += 1;
					continue;
				}
				chars += 2;
				if (chars > 999) {
					return false;
				}
				hasNonWs = true;
				if (txt[curCol + 1] === '`') {
					sawBacktick = true;
				}
				curCol += 2;
				continue;
			}
			chars += 1;
			if (chars > 999) {
				return false;
			}
			if (ch === '`') {
				sawBacktick = true;
			}
			if (ch !== ' ' && ch !== '\t') {
				hasNonWs = true;
			}
			curCol += 1;
		}
		if (curLine + 1 >= endLineLimit) {
			return false;
		}
		chars += 1;
		curLine += 1;
		curCol = lineOffsetAfterQuotes(lines[curLine] ?? '', quoteDepth);
	}
	return false;
}

function referenceLinkLabelHasBacktickInString(
	text: string,
	start: number,
	maxTickOffset: number,
): boolean {
	if (start > maxTickOffset) {
		return false;
	}
	const limit = Math.min(text.length, start + 999);
	let p = start;
	let hasNonWs = false;
	let sawBacktick = false;
	while (p <= limit && p < text.length) {
		const ch = text[p] ?? '';
		if (ch === ']') {
			return hasNonWs && sawBacktick;
		}
		if (ch === '[') {
			return false;
		}
		if (ch === '\\') {
			if (p + 1 >= text.length || p + 1 > limit) {
				return false;
			}
			hasNonWs = true;
			if (text[p + 1] === '`') {
				sawBacktick = true;
			}
			p += 2;
			continue;
		}
		if (p === limit) {
			return false;
		}
		if (ch === '`') {
			sawBacktick = true;
		}
		if (ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r') {
			hasNonWs = true;
		}
		p += 1;
	}
	return false;
}

function hasUnescapedPipe(text: string): boolean {
	for (let i = 0; i < text.length; i += 1) {
		if (text[i] === '|' && !isPrecededByOddBackslashes(text, i)) {
			return true;
		}
	}
	return false;
}

function hasPairedPrivateBlockInSpan(text: string): boolean {
	return (
		(HTML_OPEN_ANYWHERE_RE.test(text) && HTML_CLOSE_RE.test(text)) ||
		/%%private\b[\s\S]*%%/i.test(text)
	);
}

/**
 * Checks whether an unescaped `$` or `$$` math opener at `(startLine, startCol)`
 * has a matching closing delimiter in `[startLine .. paraIndex.endLine)` with a
 * backtick inside (or display `$$` spanning across a backtick), using exact cached
 * exhaustion bounds so worst-case scanning stays O(N).
 */
function mathSpanHasBacktick(
	lines: readonly string[],
	startLine: number,
	startCol: number,
	paraIndex: ParagraphBacktickIndex,
): boolean {
	if (
		paraIndex.maxTickLine < startLine ||
		(paraIndex.maxTickLine === startLine && paraIndex.maxTickCol <= startCol)
	) {
		return false;
	}
	const firstLine = lines[startLine] ?? '';
	const isDouble = firstLine[startCol + 1] === '$';
	const searchStartCol = startCol + (isDouble ? 2 : 1);
	const boundLine = isDouble ? paraIndex.noDoubleDollarFromLine : paraIndex.noSingleDollarFromLine;
	const boundCol = isDouble ? paraIndex.noDoubleDollarFromCol : paraIndex.noSingleDollarFromCol;
	if (isPosAtOrAfter(startLine, searchStartCol, boundLine, boundCol)) {
		return false;
	}
	const endLineLimit = paraIndex.endLine;
	const quoteDepth = paraIndex.quoteDepth;
	let sawBacktick = false;
	for (let ln = startLine; ln < endLineLimit && ln <= boundLine; ln += 1) {
		const txt = lines[ln] ?? '';
		const colStart = ln === startLine ? searchStartCol : lineOffsetAfterQuotes(txt, quoteDepth);
		const colLimit = ln === boundLine ? Math.min(txt.length, boundCol) : txt.length;
		let col = colStart;
		while (col < colLimit) {
			const ch = txt[col];
			if (ch === '\\' && col + 1 < txt.length) {
				if (txt[col + 1] === '`') {
					sawBacktick = true;
				}
				col += 2;
				continue;
			}
			if (ch === '`') {
				sawBacktick = true;
				col += 1;
				continue;
			}
			if (ch === '$') {
				if (isDouble) {
					if (col + 1 < txt.length && txt[col + 1] === '$') {
						return sawBacktick;
					}
					col += 1;
					continue;
				}
				return sawBacktick;
			}
			col += 1;
		}
	}
	if (isDouble) {
		paraIndex.noDoubleDollarFromLine = startLine;
		paraIndex.noDoubleDollarFromCol = searchStartCol;
		return sawBacktick;
	}
	paraIndex.noSingleDollarFromLine = startLine;
	paraIndex.noSingleDollarFromCol = searchStartCol;
	return false;
}

function mathSpanHasBacktickInString(
	text: string,
	start: number,
	maxTickOffset: number,
	cache: StringHtmlScanCache,
): boolean {
	if (start >= maxTickOffset) {
		return false;
	}
	const isDouble = text[start + 1] === '$';
	const searchStart = start + (isDouble ? 2 : 1);
	const bound = isDouble ? cache.noDoubleDollarFrom : cache.noSingleDollarFrom;
	if (searchStart >= bound) {
		return false;
	}
	const scanLimit = Math.min(text.length, bound);
	let sawBacktick = false;
	let p = searchStart;
	while (p < scanLimit) {
		const ch = text[p];
		if (ch === '\\' && p + 1 < text.length) {
			if (text[p + 1] === '`') {
				sawBacktick = true;
			}
			p += 2;
			continue;
		}
		if (ch === '`') {
			sawBacktick = true;
			p += 1;
			continue;
		}
		if (ch === '$') {
			if (isDouble) {
				if (p + 1 < text.length && text[p + 1] === '$') {
					return sawBacktick;
				}
				p += 1;
				continue;
			}
			return sawBacktick;
		}
		p += 1;
	}
	if (isDouble) {
		cache.noDoubleDollarFrom = Math.min(cache.noDoubleDollarFrom, searchStart);
		return sawBacktick;
	}
	cache.noSingleDollarFrom = Math.min(cache.noSingleDollarFrom, searchStart);
	return false;
}

/**
 * Checks whether an unescaped Obsidian wikilink `[[...]]` starting at `start`
 * (right after `[[`) closes on the same line without nested brackets and contains
 * a backtick. Disjoint O(N) because any unescaped `[` or `]` terminates immediately.
 */
function wikilinkHasBacktick(str: string, start: number): boolean {
	let sawBacktick = false;
	let p = start;
	while (p < str.length) {
		const ch = str[p];
		if (ch === '\n' || ch === '\r' || ch === '[') {
			return false;
		}
		if (ch === '\\' && p + 1 < str.length) {
			if (str[p + 1] === '`') {
				sawBacktick = true;
			}
			p += 2;
			continue;
		}
		if (ch === '`') {
			sawBacktick = true;
			p += 1;
			continue;
		}
		if (ch === ']') {
			return str[p + 1] === ']' ? sawBacktick : false;
		}
		p += 1;
	}
	return false;
}

/**
 * Checks whether `str` at `pos` starts a GFM §6.9 bare-URL / extended autolink
 * (`http://`, `https://`, `ftp://`, `www.`, `mailto:`, `xmpp:`) and scans to the
 * next ASCII whitespace/control character or `<`, reporting the exclusive end offset
 * and whether any backtick appeared inside the span. Callers track the last scanned
 * end offset so every character is scanned at most once (strictly O(N)).
 */
function scanBareGfmAutolinkEnd(str: string, pos: number): { end: number; hasBacktick: boolean } | null {
	if (pos > 0 && isAsciiLetter(str.charCodeAt(pos - 1))) {
		return null;
	}
	if (!/^(?:https?:\/\/|ftp:\/\/|www\.|mailto:|xmpp:)/i.test(str.slice(pos, pos + 8))) {
		return null;
	}
	let end = pos;
	let hasBacktick = false;
	while (end < str.length) {
		const code = str.charCodeAt(end);
		if (code <= 0x20 || code === 0x3c) {
			break;
		}
		if (code === 0x60) {
			hasBacktick = true;
		}
		end += 1;
	}
	return { end, hasBacktick };
}

interface PrivateParaChunk {
	lineIdx: number;
	colOffset: number;
	text: string;
}

function hasBacktickInRange(
	paraIndex: ParagraphBacktickIndex,
	fromLine: number,
	fromCol: number,
	toLine: number,
	toCol: number,
): boolean {
	if (fromLine > toLine || (fromLine === toLine && fromCol >= toCol)) {
		return false;
	}
	const runs = paraIndex.runs;
	let lo = 0;
	let hi = runs.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		const run = runs[mid];
		if (!run) {
			break;
		}
		const runEndCol = run.col + run.length;
		if (run.lineIdx < fromLine || (run.lineIdx === fromLine && runEndCol <= fromCol)) {
			lo = mid + 1;
		} else {
			hi = mid;
		}
	}
	const first = runs[lo];
	if (!first) {
		return false;
	}
	return first.lineIdx < toLine || (first.lineIdx === toLine && first.col < toCol);
}

/**
 * Checks whether any non-backtick inline construct (`<tag>`, `<!--`, `<?`, `<![CDATA[`,
 * `<!A`, `$...$`, `$$...$$`, `[[...]]`, `](...)`, `][...]`, or bare GFM URL) opened inside
 * the private paragraph segments crosses `(closeLineIdx, closeAbsEndCol)` into the public
 * paragraph tail and consumes a backtick after `closeAbsEndCol`. Uses exact cached bounds
 * and terminator positions on `paraIndex` plus O(log R) backtick range queries so worst-case
 * scanning stays O(N).
 */
function privateConstructCrossesCloseWithBacktick(
	lines: readonly string[],
	segments: readonly PrivateParaChunk[],
	closeLineIdx: number,
	closeAbsEndCol: number,
	paraIndex: ParagraphBacktickIndex,
	checkHtmlComment: boolean,
): boolean {
	const endLineLimit = paraIndex.endLine;
	const quoteDepth = paraIndex.quoteDepth;

	const findTokenFrom = (
		token: string,
		fromLine: number,
		fromCol: number,
		boundLine: number,
		boundCol: number,
	): { line: number; col: number } | null => {
		for (let ln = fromLine; ln < endLineLimit && ln <= boundLine; ln += 1) {
			const txt = lines[ln] ?? '';
			const startAt = ln === fromLine ? fromCol : lineOffsetAfterQuotes(txt, quoteDepth);
			const limit = ln === boundLine ? boundCol : txt.length;
			const idx = indexOfBefore(txt, token, startAt, limit);
			if (idx !== -1) {
				return { line: ln, col: idx };
			}
		}
		return null;
	};

	const findCachedToken = (
		token: '-->' | '?>' | ']]>' | '>',
		fromLine: number,
		fromCol: number,
	): { line: number; col: number } | null => {
		const boundLine =
			token === '-->'
				? paraIndex.noCommentCloseFromLine
				: token === '?>'
					? paraIndex.noPiCloseFromLine
					: token === ']]>'
						? paraIndex.noCdataCloseFromLine
						: paraIndex.noDeclGtFromLine;
		const boundCol =
			token === '-->'
				? paraIndex.noCommentCloseFromCol
				: token === '?>'
					? paraIndex.noPiCloseFromCol
					: token === ']]>'
						? paraIndex.noCdataCloseFromCol
						: paraIndex.noDeclGtFromCol;
		if (isPosAtOrAfter(fromLine, fromCol, boundLine, boundCol)) {
			return null;
		}
		const cached =
			token === '-->'
				? paraIndex.cachedCommentClose
				: token === '?>'
					? paraIndex.cachedPiClose
					: token === ']]>'
						? paraIndex.cachedCdataClose
						: paraIndex.cachedDeclGt;
		if (
			cached !== null &&
			isPosAtOrAfter(fromLine, fromCol, cached.searchedFromLine, cached.searchedFromCol) &&
			isPosAtOrAfter(cached.foundLine, cached.foundCol, fromLine, fromCol)
		) {
			return { line: cached.foundLine, col: cached.foundCol };
		}
		const found = findTokenFrom(token, fromLine, fromCol, boundLine, boundCol);
		if (!found) {
			if (token === '-->') {
				paraIndex.noCommentCloseFromLine = fromLine;
				paraIndex.noCommentCloseFromCol = fromCol;
			} else if (token === '?>') {
				paraIndex.noPiCloseFromLine = fromLine;
				paraIndex.noPiCloseFromCol = fromCol;
			} else if (token === ']]>') {
				paraIndex.noCdataCloseFromLine = fromLine;
				paraIndex.noCdataCloseFromCol = fromCol;
			} else {
				paraIndex.noDeclGtFromLine = fromLine;
				paraIndex.noDeclGtFromCol = fromCol;
			}
			return null;
		}
		const entry: CachedTokenPos = {
			searchedFromLine: fromLine,
			searchedFromCol: fromCol,
			foundLine: found.line,
			foundCol: found.col,
		};
		if (token === '-->') {
			paraIndex.cachedCommentClose = entry;
		} else if (token === '?>') {
			paraIndex.cachedPiClose = entry;
		} else if (token === ']]>') {
			paraIndex.cachedCdataClose = entry;
		} else {
			paraIndex.cachedDeclGt = entry;
		}
		return found;
	};

	const inlineLinkCrossesWithBacktick = (startLine: number, startCol: number): boolean => {
		let curLine = startLine;
		let curCol = startCol;
		let sawTickAfterClose = false;
		const skipWs = (): boolean => {
			let moved = false;
			while (curLine < endLineLimit) {
				const txt = lines[curLine] ?? '';
				while (curCol < txt.length && (txt[curCol] === ' ' || txt[curCol] === '\t')) {
					curCol += 1;
					moved = true;
				}
				if (curCol >= txt.length) {
					if (curLine + 1 < endLineLimit) {
						curLine += 1;
						curCol = lineOffsetAfterQuotes(lines[curLine] ?? '', quoteDepth);
						moved = true;
						continue;
					}
					break;
				}
				break;
			}
			return moved;
		};
		skipWs();
		if (curLine >= endLineLimit) return false;
		const destLine = lines[curLine] ?? '';
		if (curCol >= destLine.length || destLine[curCol] === ')') return false;
		if (destLine[curCol] === '<') {
			const destEnd = consumeLinkDefDestination(destLine, curCol);
			if (destEnd === -1) return false;
			if (
				curLine > closeLineIdx ||
				(curLine === closeLineIdx && destEnd > closeAbsEndCol)
			) {
				const s = curLine === closeLineIdx ? Math.max(curCol, closeAbsEndCol) : curCol;
				if (destLine.slice(s, destEnd).includes('`')) {
					sawTickAfterClose = true;
				}
			}
			curCol = destEnd;
		} else {
			let p = curCol;
			let openParens = 0;
			while (p < destLine.length) {
				const code = destLine.charCodeAt(p);
				if (code <= 0x20 || code === 0x7f) break;
				if (code === 0x5c && p + 1 < destLine.length && isAsciiPunctuationCode(destLine.charCodeAt(p + 1))) {
					if (destLine.charCodeAt(p + 1) === 0x60 && isPosAtOrAfter(curLine, p + 1, closeLineIdx, closeAbsEndCol)) {
						sawTickAfterClose = true;
					}
					p += 2;
					continue;
				}
				if (code === 0x60 && isPosAtOrAfter(curLine, p, closeLineIdx, closeAbsEndCol)) {
					sawTickAfterClose = true;
				}
				if (code === 0x28) {
					openParens += 1;
					if (openParens > 32) return true;
					p += 1;
					continue;
				}
				if (code === 0x29) {
					if (openParens === 0) break;
					openParens -= 1;
					p += 1;
					continue;
				}
				p += 1;
			}
			if (openParens !== 0) return false;
			curCol = p;
		}
		const hadWsAfterDest = skipWs();
		if (curLine >= endLineLimit) return false;
		let txt = lines[curLine] ?? '';
		if (curCol < txt.length && txt[curCol] === ')') {
			return isPosAtOrAfter(curLine, curCol + 1, closeLineIdx, closeAbsEndCol + 1) && sawTickAfterClose;
		}
		if (!hadWsAfterDest || curCol >= txt.length) return false;
		const openTitle = txt[curCol];
		if (openTitle !== '"' && openTitle !== "'" && openTitle !== '(') return false;
		const closeTitle = openTitle === '(' ? ')' : openTitle;
		const boundLine =
			openTitle === '"'
				? paraIndex.noLinkTitleDoubleQFromLine
				: openTitle === "'"
					? paraIndex.noLinkTitleSingleQFromLine
					: paraIndex.noLinkTitleParenFromLine;
		const boundCol =
			openTitle === '"'
				? paraIndex.noLinkTitleDoubleQFromCol
				: openTitle === "'"
					? paraIndex.noLinkTitleSingleQFromCol
					: paraIndex.noLinkTitleParenFromCol;
		const titleStartLine = curLine;
		const titleStartCol = curCol + 1;
		if (isPosAtOrAfter(titleStartLine, titleStartCol, boundLine, boundCol)) return false;
		curCol += 1;
		let closedTitle = false;
		while (curLine < endLineLimit && curLine <= boundLine) {
			const tLine = lines[curLine] ?? '';
			const colLimit = curLine === boundLine ? Math.min(tLine.length, boundCol) : tLine.length;
			while (curCol < colLimit) {
				const code = tLine.charCodeAt(curCol);
				if (code === 0x00) return false;
				if (code === 0x5c && curCol + 1 < tLine.length) {
					if (tLine.charCodeAt(curCol + 1) === 0x00) return false;
					if (tLine.charCodeAt(curCol + 1) === 0x60 && isPosAtOrAfter(curLine, curCol + 1, closeLineIdx, closeAbsEndCol)) {
						sawTickAfterClose = true;
					}
					curCol += 2;
					continue;
				}
				const c = tLine[curCol];
				if (c === '`' && isPosAtOrAfter(curLine, curCol, closeLineIdx, closeAbsEndCol)) {
					sawTickAfterClose = true;
				}
				if (c === closeTitle) {
					curCol += 1;
					closedTitle = true;
					break;
				}
				if (openTitle === '(' && c === '(') return false;
				curCol += 1;
			}
			if (closedTitle || curLine === boundLine) break;
			curLine += 1;
			curCol = curLine < endLineLimit ? lineOffsetAfterQuotes(lines[curLine] ?? '', quoteDepth) : 0;
		}
		if (!closedTitle) {
			if (openTitle === '"') {
				paraIndex.noLinkTitleDoubleQFromLine = titleStartLine;
				paraIndex.noLinkTitleDoubleQFromCol = titleStartCol;
			} else if (openTitle === "'") {
				paraIndex.noLinkTitleSingleQFromLine = titleStartLine;
				paraIndex.noLinkTitleSingleQFromCol = titleStartCol;
			} else {
				paraIndex.noLinkTitleParenFromLine = titleStartLine;
				paraIndex.noLinkTitleParenFromCol = titleStartCol;
			}
			return false;
		}
		skipWs();
		if (curLine >= endLineLimit) return false;
		txt = lines[curLine] ?? '';
		return (
			curCol < txt.length &&
			txt[curCol] === ')' &&
			isPosAtOrAfter(curLine, curCol + 1, closeLineIdx, closeAbsEndCol + 1) &&
			sawTickAfterClose
		);
	};

	const refLabelCrossesWithBacktick = (startLine: number, startCol: number): boolean => {
		let curLine = startLine;
		let curCol = startCol;
		let chars = 0;
		let hasNonWs = false;
		let sawTickAfterClose = false;
		while (curLine < endLineLimit && chars <= 999) {
			const txt = lines[curLine] ?? '';
			while (curCol < txt.length && chars <= 999) {
				const c = txt[curCol] ?? '';
				if (c === ']') {
					return (
						hasNonWs &&
						sawTickAfterClose &&
						isPosAtOrAfter(curLine, curCol + 1, closeLineIdx, closeAbsEndCol + 1)
					);
				}
				if (c === '[') return false;
				if (c === '\\') {
					if (curCol + 1 >= txt.length) {
						chars += 1;
						if (chars > 999) return false;
						hasNonWs = true;
						curCol += 1;
						continue;
					}
					chars += 2;
					if (chars > 999) return false;
					hasNonWs = true;
					if (txt[curCol + 1] === '`' && isPosAtOrAfter(curLine, curCol + 1, closeLineIdx, closeAbsEndCol)) {
						sawTickAfterClose = true;
					}
					curCol += 2;
					continue;
				}
				chars += 1;
				if (chars > 999) return false;
				if (c === '`' && isPosAtOrAfter(curLine, curCol, closeLineIdx, closeAbsEndCol)) {
					sawTickAfterClose = true;
				}
				if (c !== ' ' && c !== '\t') hasNonWs = true;
				curCol += 1;
			}
			if (curLine + 1 >= endLineLimit) return false;
			chars += 1;
			curLine += 1;
			curCol = lineOffsetAfterQuotes(lines[curLine] ?? '', quoteDepth);
		}
		return false;
	};

	let skipRemainingComment = false;
	let skipRemainingPi = false;
	let skipRemainingCdata = false;
	let skipRemainingDecl = false;
	let skipUntilLine = -1;
	let skipUntilCol = -1;

	for (const seg of segments) {
		const segLineIdx = seg.lineIdx;
		if (segLineIdx < skipUntilLine) {
			continue;
		}
		const segColOffset = seg.colOffset;
		const segText = seg.text;
		const segLine = lines[segLineIdx] ?? '';
		let segTicksByLen: Map<number, number[]> | null = null;
		let segTickCursors: Map<number, number> | null = null;
		if (segText.includes('`')) {
			segTicksByLen = new Map<number, number[]>();
			segTickCursors = new Map<number, number>();
			let ti = 0;
			while (ti < segText.length) {
				if (segText[ti] === '`') {
					let tEnd = ti + 1;
					while (tEnd < segText.length && segText[tEnd] === '`') {
						tEnd += 1;
					}
					const tLen = tEnd - ti;
					let list = segTicksByLen.get(tLen);
					if (!list) {
						list = [];
						segTicksByLen.set(tLen, list);
					}
					list.push(ti);
					ti = tEnd;
					continue;
				}
				ti += 1;
			}
		}
		let bareUrlScannedTo = -1;
		let rel = 0;
		if (segLineIdx === skipUntilLine && skipUntilCol > segColOffset) {
			rel = Math.min(segText.length, skipUntilCol - segColOffset);
		}
		while (rel < segText.length) {
			const ch = segText[rel];
			const absCol = segColOffset + rel;
			if (ch === '\\') {
				if (rel + 1 < segText.length && isAsciiPunctuationCode(segText.charCodeAt(rel + 1))) {
					rel += 2;
				} else {
					rel += 1;
				}
				continue;
			}
			if (ch === '`' && segTicksByLen !== null && segTickCursors !== null) {
				let tickEnd = rel + 1;
				while (tickEnd < segText.length && segText[tickEnd] === '`') {
					tickEnd += 1;
				}
				const tickLen = tickEnd - rel;
				const list = segTicksByLen.get(tickLen);
				let cursor = segTickCursors.get(tickLen) ?? 0;
				let closeRel = -1;
				if (list) {
					while (cursor < list.length) {
						const cand = list[cursor] ?? -1;
						if (cand >= tickEnd) {
							closeRel = cand;
							segTickCursors.set(tickLen, cursor + 1);
							break;
						}
						cursor += 1;
					}
					if (closeRel === -1) {
						segTickCursors.set(tickLen, cursor);
					}
				}
				rel = closeRel !== -1 ? closeRel + tickLen : tickEnd;
				continue;
			}
			if (ch === '<') {
				if (
					segLine.startsWith('<!--', absCol) &&
					!segLine.startsWith('<!-->', absCol) &&
					!segLine.startsWith('<!--->', absCol)
				) {
					if (checkHtmlComment && !skipRemainingComment) {
						const found = findCachedToken('-->', segLineIdx, absCol + 4);
						if (found) {
							const endCol = found.col + 3;
							if (found.line > closeLineIdx || (found.line === closeLineIdx && endCol > closeAbsEndCol)) {
								if (hasBacktickInRange(paraIndex, closeLineIdx, closeAbsEndCol, found.line, endCol)) {
									return true;
								}
								skipRemainingComment = true;
							} else if (found.line === segLineIdx && endCol > absCol) {
								rel = Math.min(segText.length, endCol - segColOffset);
								continue;
							} else if (found.line > segLineIdx) {
								skipUntilLine = found.line;
								skipUntilCol = endCol;
								break;
							}
						}
					}
				} else if (segLine.startsWith('<?', absCol)) {
					if (!skipRemainingPi) {
						const found = findCachedToken('?>', segLineIdx, absCol + 2);
						if (found) {
							const endCol = found.col + 2;
							if (found.line > closeLineIdx || (found.line === closeLineIdx && endCol > closeAbsEndCol)) {
								if (hasBacktickInRange(paraIndex, closeLineIdx, closeAbsEndCol, found.line, endCol)) {
									return true;
								}
								skipRemainingPi = true;
							} else if (found.line === segLineIdx && endCol > absCol) {
								rel = Math.min(segText.length, endCol - segColOffset);
								continue;
							} else if (found.line > segLineIdx) {
								skipUntilLine = found.line;
								skipUntilCol = endCol;
								break;
							}
						}
					}
				} else if (segLine.startsWith('<![CDATA[', absCol)) {
					if (!skipRemainingCdata) {
						const found = findCachedToken(']]>', segLineIdx, absCol + 9);
						if (found) {
							const endCol = found.col + 3;
							if (found.line > closeLineIdx || (found.line === closeLineIdx && endCol > closeAbsEndCol)) {
								if (hasBacktickInRange(paraIndex, closeLineIdx, closeAbsEndCol, found.line, endCol)) {
									return true;
								}
								skipRemainingCdata = true;
							} else if (found.line === segLineIdx && endCol > absCol) {
								rel = Math.min(segText.length, endCol - segColOffset);
								continue;
							} else if (found.line > segLineIdx) {
								skipUntilLine = found.line;
								skipUntilCol = endCol;
								break;
							}
						}
					}
				} else if (
					segLine.length >= absCol + 3 &&
					segLine[absCol + 1] === '!' &&
					isAsciiLetter(segLine.charCodeAt(absCol + 2))
				) {
					if (!skipRemainingDecl) {
						const found = findCachedToken('>', segLineIdx, absCol + 3);
						if (found) {
							const endCol = found.col + 1;
							if (found.line > closeLineIdx || (found.line === closeLineIdx && endCol > closeAbsEndCol)) {
								if (hasBacktickInRange(paraIndex, closeLineIdx, closeAbsEndCol, found.line, endCol)) {
									return true;
								}
								skipRemainingDecl = true;
							} else if (found.line === segLineIdx && endCol > absCol) {
								rel = Math.min(segText.length, endCol - segColOffset);
								continue;
							} else if (found.line > segLineIdx) {
								skipUntilLine = found.line;
								skipUntilCol = endCol;
								break;
							}
						}
					}
				} else {
					const tagMatch = matchInlineHtmlTagOrAutolink(lines, segLineIdx, absCol, paraIndex);
					if (tagMatch !== null) {
						if (
							tagMatch.endLine > closeLineIdx ||
							(tagMatch.endLine === closeLineIdx && tagMatch.endCol > closeAbsEndCol)
						) {
							if (
								hasBacktickInRange(
									paraIndex,
									closeLineIdx,
									closeAbsEndCol,
									tagMatch.endLine,
									tagMatch.endCol,
								)
							) {
								return true;
							}
						} else if (tagMatch.endLine === segLineIdx && tagMatch.endCol > absCol) {
							rel = Math.min(segText.length, tagMatch.endCol - segColOffset);
							continue;
						} else if (tagMatch.endLine > segLineIdx) {
							skipUntilLine = tagMatch.endLine;
							skipUntilCol = tagMatch.endCol;
							break;
						}
					}
				}
			} else if (
				ch === '$' &&
				(absCol === 0 || segLine[absCol - 1] !== '$' || isPrecededByOddBackslashes(segLine, absCol - 1))
			) {
				const isDouble = segLine[absCol + 1] === '$';
				const searchStartCol = absCol + (isDouble ? 2 : 1);
				const boundLine = isDouble ? paraIndex.noDoubleDollarFromLine : paraIndex.noSingleDollarFromLine;
				const boundCol = isDouble ? paraIndex.noDoubleDollarFromCol : paraIndex.noSingleDollarFromCol;
				if (!isPosAtOrAfter(segLineIdx, searchStartCol, boundLine, boundCol)) {
					let sawTickAfterClose = false;
					let closedLine = -1;
					let closedEndCol = -1;
					for (let ln = segLineIdx; ln < endLineLimit && ln <= boundLine && closedLine === -1; ln += 1) {
						const txt = lines[ln] ?? '';
						const colStart = ln === segLineIdx ? searchStartCol : lineOffsetAfterQuotes(txt, quoteDepth);
						const colLimit = ln === boundLine ? Math.min(txt.length, boundCol) : txt.length;
						let col = colStart;
						while (col < colLimit) {
							const c = txt[col];
							if (c === '\\' && col + 1 < txt.length) {
								if (txt[col + 1] === '`' && isPosAtOrAfter(ln, col + 1, closeLineIdx, closeAbsEndCol)) {
									sawTickAfterClose = true;
								}
								col += 2;
								continue;
							}
							if (c === '`' && isPosAtOrAfter(ln, col, closeLineIdx, closeAbsEndCol)) {
								sawTickAfterClose = true;
								col += 1;
								continue;
							}
							if (c === '$') {
								if (isDouble) {
									if (col + 1 < txt.length && txt[col + 1] === '$') {
										closedLine = ln;
										closedEndCol = col + 2;
										break;
									}
									col += 1;
									continue;
								}
								closedLine = ln;
								closedEndCol = col + 1;
								break;
							}
							col += 1;
						}
					}
					if (closedLine !== -1) {
						if (closedLine > closeLineIdx || (closedLine === closeLineIdx && closedEndCol > closeAbsEndCol)) {
							if (sawTickAfterClose) {
								return true;
							}
						} else {
							const closeTxt = lines[closedLine] ?? '';
							const canSkipClosedMath =
								isDouble ||
								(absCol + 1 < segLine.length &&
									segLine[absCol + 1] !== ' ' &&
									segLine[absCol + 1] !== '\t' &&
									closedEndCol >= 2 &&
									closeTxt[closedEndCol - 2] !== ' ' &&
									closeTxt[closedEndCol - 2] !== '\t' &&
									!(closedEndCol < closeTxt.length && /[0-9]/.test(closeTxt[closedEndCol] ?? '')));
							if (canSkipClosedMath) {
								if (closedLine === segLineIdx && closedEndCol > absCol) {
									rel = Math.min(segText.length, closedEndCol - segColOffset);
									continue;
								}
								if (closedLine > segLineIdx) {
									skipUntilLine = closedLine;
									skipUntilCol = closedEndCol;
									break;
								}
							}
						}
					} else if (isDouble) {
						paraIndex.noDoubleDollarFromLine = segLineIdx;
						paraIndex.noDoubleDollarFromCol = searchStartCol;
						if (sawTickAfterClose) return true;
					} else {
						paraIndex.noSingleDollarFromLine = segLineIdx;
						paraIndex.noSingleDollarFromCol = searchStartCol;
					}
				}
			} else if (ch === '[' && segLine[absCol + 1] === '[' && segLineIdx === closeLineIdx) {
				let sawTickAfterClose = false;
				let p = absCol + 2;
				while (p < segLine.length) {
					const c = segLine[p];
					if (c === '\n' || c === '\r' || c === '[') break;
					if (c === '\\' && p + 1 < segLine.length) {
						if (segLine[p + 1] === '`' && p + 1 >= closeAbsEndCol) sawTickAfterClose = true;
						p += 2;
						continue;
					}
					if (c === '`' && p >= closeAbsEndCol) sawTickAfterClose = true;
					if (c === ']') {
						if (segLine[p + 1] === ']' && p + 2 > closeAbsEndCol && sawTickAfterClose) {
							return true;
						}
						break;
					}
					p += 1;
				}
			} else if (ch === ']') {
				if (segLine[absCol + 1] === '(') {
					if (inlineLinkCrossesWithBacktick(segLineIdx, absCol + 2)) return true;
				} else if (segLine[absCol + 1] === '[') {
					if (refLabelCrossesWithBacktick(segLineIdx, absCol + 2)) return true;
				}
			} else if (
				segLineIdx === closeLineIdx &&
				absCol >= bareUrlScannedTo &&
				(ch === 'h' ||
					ch === 'H' ||
					ch === 'f' ||
					ch === 'F' ||
					ch === 'w' ||
					ch === 'W' ||
					ch === 'm' ||
					ch === 'M' ||
					ch === 'x' ||
					ch === 'X')
			) {
				const urlSpan = scanBareGfmAutolinkEnd(segLine, absCol);
				if (urlSpan !== null) {
					bareUrlScannedTo = urlSpan.end;
					if (urlSpan.end > closeAbsEndCol && segLine.slice(closeAbsEndCol, urlSpan.end).includes('`')) {
						return true;
					}
				}
			}
			rel += 1;
		}
	}
	return false;
}

function isAsciiPunctuationCode(code: number): boolean {
	return (
		(code >= 0x21 && code <= 0x2f) ||
		(code >= 0x3a && code <= 0x40) ||
		(code >= 0x5b && code <= 0x60) ||
		(code >= 0x7b && code <= 0x7e)
	);
}

function consumeLinkDefSpnl(buf: string, start: number): number {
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

function consumeLinkDefSpaceToEol(buf: string, start: number): number {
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

function consumeLinkDefDestination(buf: string, start: number): number {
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

function consumeLinkDefTitle(buf: string, start: number): number {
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
	const destStart = consumeLinkDefSpnl(buf, closeBracket + 2);
	const afterDest = consumeLinkDefDestination(buf, destStart);
	if (afterDest === -1) {
		return 0;
	}
	const beforeTitle = afterDest;
	const titleStart = consumeLinkDefSpnl(buf, beforeTitle);
	if (titleStart > beforeTitle) {
		const afterTitle = consumeLinkDefTitle(buf, titleStart);
		if (afterTitle !== -1) {
			const lineEndAfterTitle = consumeLinkDefSpaceToEol(buf, afterTitle);
			if (lineEndAfterTitle !== -1) {
				return lineEndAfterTitle;
			}
		}
	}
	const lineEndAfterDest = consumeLinkDefSpaceToEol(buf, beforeTitle);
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

function computeFirstLeadingQuoteOverflowDepth(
	stack: readonly { quoteDepth: number; indentCols: number }[],
	footnoteQuoteDepth: number,
	footnoteBaseIndent: number,
	line: string,
	maxQuoteDepth: number,
): number {
	if (maxQuoteDepth <= 0) {
		return Number.POSITIVE_INFINITY;
	}
	const levelIndents: number[] = [];
	let idx = 0;
	let col = 0;
	let pendingSpaces = 0;
	for (let d = 0; d < maxQuoteDepth; d += 1) {
		let scanIdx = idx;
		let scanCol = col;
		let wsCols = pendingSpaces;
		while (scanIdx < line.length && (line[scanIdx] === ' ' || line[scanIdx] === '\t')) {
			if (line[scanIdx] === '\t') {
				const tabW = 4 - (scanCol % 4);
				wsCols += tabW;
				scanCol += tabW;
			} else {
				wsCols += 1;
				scanCol += 1;
			}
			scanIdx += 1;
		}
		if (scanIdx >= line.length || line[scanIdx] !== '>') {
			break;
		}
		levelIndents.push(wsCols);
		scanIdx += 1;
		scanCol += 1;
		if (scanIdx < line.length && line[scanIdx] === ' ') {
			scanIdx += 1;
			scanCol += 1;
			pendingSpaces = 0;
		} else if (scanIdx < line.length && line[scanIdx] === '\t') {
			const tabW = 4 - (scanCol % 4);
			scanIdx += 1;
			scanCol += tabW;
			pendingSpaces = tabW - 1;
		} else {
			pendingSpaces = 0;
		}
		idx = scanIdx;
		col = scanCol;
	}
	if (levelIndents.length === 0) {
		return Number.POSITIVE_INFINITY;
	}
	let si = 0;
	let shallowerContainerExited = false;
	for (let d = 0; d < levelIndents.length; d += 1) {
		const indentAtD = levelIndents[d] ?? 0;
		const exitedBeforeD = shallowerContainerExited;
		let activeList = 0;
		if (!exitedBeforeD) {
			while (si < stack.length) {
				const fr = stack[si];
				if (!fr || fr.quoteDepth > d) {
					break;
				}
				si += 1;
				if (fr.quoteDepth < d) {
					continue;
				}
				if (indentAtD < fr.indentCols) {
					shallowerContainerExited = true;
					break;
				}
				activeList = Math.max(activeList, fr.indentCols);
			}
		}
		let fnIndent = 0;
		if (!exitedBeforeD && footnoteBaseIndent > 0 && footnoteQuoteDepth === d) {
			if (indentAtD >= footnoteBaseIndent) {
				fnIndent = footnoteBaseIndent;
			} else {
				shallowerContainerExited = true;
			}
		}
		const base = Math.max(activeList, fnIndent);
		if (indentAtD >= base + 4) {
			return d;
		}
	}
	return Number.POSITIVE_INFINITY;
}

function hasExitedShallowerListFrame(
	stack: readonly { quoteDepth: number; indentCols: number }[],
	line: string,
	maxQuoteDepth: number,
	footnoteQuoteDepth = 0,
	footnoteBaseIndent = 0,
): boolean {
	const overflowDepth = computeFirstLeadingQuoteOverflowDepth(
		stack,
		footnoteQuoteDepth,
		footnoteBaseIndent,
		line,
		maxQuoteDepth,
	);
	let cachedQuoteDepth = -1;
	let cachedPre: ReturnType<typeof measureFenceContainerPrefix> | null = null;
	for (let i = 0; i < stack.length; i += 1) {
		const frame = stack[i];
		if (!frame || frame.quoteDepth >= maxQuoteDepth) break;
		if (frame.quoteDepth > overflowDepth) {
			return true;
		}
		if (cachedPre === null || cachedQuoteDepth !== frame.quoteDepth) {
			cachedQuoteDepth = frame.quoteDepth;
			cachedPre = measureFenceContainerPrefix(line, frame.quoteDepth);
		}
		if (cachedPre.quoteDepth < frame.quoteDepth || (cachedPre.hasContent && cachedPre.indentCols < frame.indentCols)) {
			return true;
		}
	}
	return false;
}

function hasFootnoteExited(
	stack: readonly { quoteDepth: number; indentCols: number }[],
	footnoteQuoteDepth: number,
	footnoteBaseIndent: number,
	line: string,
): boolean {
	if (footnoteBaseIndent <= 0) {
		return false;
	}
	if (hasExitedShallowerListFrame(stack, line, footnoteQuoteDepth, footnoteQuoteDepth, footnoteBaseIndent)) {
		return true;
	}
	if (
		computeFirstLeadingQuoteOverflowDepth(stack, footnoteQuoteDepth, footnoteBaseIndent, line, footnoteQuoteDepth) <
		footnoteQuoteDepth
	) {
		return true;
	}
	const fnPre = measureFenceContainerPrefix(line, footnoteQuoteDepth);
	return fnPre.quoteDepth < footnoteQuoteDepth || (fnPre.hasContent && fnPre.indentCols < footnoteBaseIndent);
}

function peekActiveListIndent(
	stack: readonly { quoteDepth: number; indentCols: number }[],
	line: string,
	targetQuoteDepth: number,
	footnoteQuoteDepth = 0,
	footnoteBaseIndent = 0,
): number {
	const overflowDepth = computeFirstLeadingQuoteOverflowDepth(
		stack,
		footnoteQuoteDepth,
		footnoteBaseIndent,
		line,
		Math.max(targetQuoteDepth, footnoteQuoteDepth),
	);
	let activeIndent = 0;
	let cachedQuoteDepth = -1;
	let cachedPre: ReturnType<typeof measureFenceContainerPrefix> | null = null;
	let checkedFootnote = false;
	let footnoteExited = false;
	for (let i = 0; i < stack.length; i += 1) {
		const frame = stack[i];
		if (!frame || frame.quoteDepth > targetQuoteDepth) break;
		if (frame.quoteDepth > overflowDepth) {
			break;
		}
		if (footnoteBaseIndent > 0 && frame.quoteDepth > footnoteQuoteDepth) {
			if (!checkedFootnote) {
				checkedFootnote = true;
				if (footnoteQuoteDepth > overflowDepth) {
					footnoteExited = true;
				} else {
					const fnPre = measureFenceContainerPrefix(line, footnoteQuoteDepth);
					footnoteExited =
						fnPre.quoteDepth < footnoteQuoteDepth || (fnPre.hasContent && fnPre.indentCols < footnoteBaseIndent);
				}
			}
			if (footnoteExited) {
				break;
			}
		}
		if (cachedPre === null || cachedQuoteDepth !== frame.quoteDepth) {
			cachedQuoteDepth = frame.quoteDepth;
			cachedPre = measureFenceContainerPrefix(line, frame.quoteDepth);
		}
		if (
			cachedPre.quoteDepth < frame.quoteDepth ||
			(cachedPre.hasContent
				? cachedPre.indentCols < frame.indentCols
				: frame.quoteDepth === targetQuoteDepth && cachedPre.indentCols < frame.indentCols)
		) {
			break;
		}
		if (frame.quoteDepth === targetQuoteDepth) {
			activeIndent = frame.indentCols;
		}
	}
	return activeIndent;
}

function pruneExitedListStack(
	stack: { quoteDepth: number; indentCols: number; emptyOnFirstLine: boolean }[],
	line: string,
	updateEmptyOnContent = true,
	footnoteQuoteDepth = 0,
	footnoteBaseIndent = 0,
): void {
	const maxStackQ = stack.length > 0 ? (stack[stack.length - 1]?.quoteDepth ?? 0) : 0;
	const overflowDepth = computeFirstLeadingQuoteOverflowDepth(
		stack,
		footnoteQuoteDepth,
		footnoteBaseIndent,
		line,
		Math.max(maxStackQ, footnoteQuoteDepth),
	);
	let cachedQuoteDepth = -1;
	let cachedPre: ReturnType<typeof measureFenceContainerPrefix> | null = null;
	let checkedFootnote = false;
	let footnoteExited = false;
	for (let i = 0; i < stack.length; i += 1) {
		const frame = stack[i];
		if (!frame) continue;
		if (frame.quoteDepth > overflowDepth) {
			stack.length = i;
			return;
		}
		if (footnoteBaseIndent > 0 && frame.quoteDepth > footnoteQuoteDepth) {
			if (!checkedFootnote) {
				checkedFootnote = true;
				if (footnoteQuoteDepth > overflowDepth) {
					footnoteExited = true;
				} else {
					const fnPre = measureFenceContainerPrefix(line, footnoteQuoteDepth);
					footnoteExited =
						fnPre.quoteDepth < footnoteQuoteDepth || (fnPre.hasContent && fnPre.indentCols < footnoteBaseIndent);
				}
			}
			if (footnoteExited) {
				stack.length = i;
				return;
			}
		}
		if (cachedPre === null || cachedQuoteDepth !== frame.quoteDepth) {
			cachedQuoteDepth = frame.quoteDepth;
			cachedPre = measureFenceContainerPrefix(line, frame.quoteDepth);
		}
		if (cachedPre.quoteDepth < frame.quoteDepth || (cachedPre.hasContent && cachedPre.indentCols < frame.indentCols)) {
			stack.length = i;
			return;
		}
		if (updateEmptyOnContent && cachedPre.hasContent) {
			frame.emptyOnFirstLine = false;
		}
	}
}

function findEnclosingContainerIndent(
	stack: readonly { quoteDepth: number; indentCols: number }[],
	footnoteQuoteDepth: number,
	footnoteBaseIndent: number,
	line: string,
	targetQuoteDepth: number,
): number {
	const activeList = peekActiveListIndent(stack, line, targetQuoteDepth, footnoteQuoteDepth, footnoteBaseIndent);
	let fnIndent = 0;
	if (
		footnoteBaseIndent > 0 &&
		footnoteQuoteDepth === targetQuoteDepth &&
		!hasExitedShallowerListFrame(stack, line, footnoteQuoteDepth, footnoteQuoteDepth, footnoteBaseIndent) &&
		computeFirstLeadingQuoteOverflowDepth(stack, footnoteQuoteDepth, footnoteBaseIndent, line, footnoteQuoteDepth) >=
			footnoteQuoteDepth
	) {
		const fnPre = measureFenceContainerPrefix(line, footnoteQuoteDepth);
		if (
			fnPre.quoteDepth === footnoteQuoteDepth &&
			(!fnPre.hasContent || fnPre.indentCols >= footnoteBaseIndent)
		) {
			fnIndent = footnoteBaseIndent;
		}
	}
	return Math.max(activeList, fnIndent);
}

interface EnclosingContainerCtx {
	stack: readonly { quoteDepth: number; indentCols: number }[];
	footnoteQuoteDepth: number;
	footnoteBaseIndent: number;
}

function hasLeadingQuoteIndentOverflow(
	line: string,
	quoteDepth: number,
	enclosingCtx: EnclosingContainerCtx,
): boolean {
	return (
		computeFirstLeadingQuoteOverflowDepth(
			enclosingCtx.stack,
			enclosingCtx.footnoteQuoteDepth,
			enclosingCtx.footnoteBaseIndent,
			line,
			quoteDepth,
		) < quoteDepth
	);
}

function hasRelativeQuoteIndentOverflow(
	line: string,
	quoteDepth: number,
	enclosingCtx: EnclosingContainerCtx,
	hasInlineOverflow?: boolean,
): boolean {
	if (hasInlineOverflow ?? stripContainerPrefixes(line).hasInlineContainerOverflow) {
		return true;
	}
	return hasLeadingQuoteIndentOverflow(line, quoteDepth, enclosingCtx);
}

function canLineOpenFenceInContext(
	line: string,
	inParagraph: boolean,
	paraQuoteDepth: number,
	paraBaseIndentCols: number,
	allowAnyIndent: boolean,
	activeListIndent = 0,
	enclosingCtx?: EnclosingContainerCtx,
): FenceState | null {
	const candidate = detectOpeningFence(line, allowAnyIndent, activeListIndent);
	if (!candidate) {
		return null;
	}
	if (!allowAnyIndent && enclosingCtx !== undefined) {
		const strip = stripContainerPrefixes(line);
		if (strip.exceededContainerDepth) {
			return null;
		}
		if (hasRelativeQuoteIndentOverflow(line, candidate.quoteDepth, enclosingCtx, strip.hasInlineContainerOverflow)) {
			return null;
		}
		if (strip.hasListMarker) {
			const lastFrame = strip.listFrames[strip.listFrames.length - 1];
			if (lastFrame && lastFrame.quoteDepth === strip.quoteDepth && strip.indentCols >= lastFrame.indentCols + 4) {
				return null;
			}
			let lastCheckedQ = -1;
			for (const frame of strip.listFrames) {
				if (frame.quoteDepth !== lastCheckedQ) {
					lastCheckedQ = frame.quoteDepth;
					const base = findEnclosingContainerIndent(
						enclosingCtx.stack,
						enclosingCtx.footnoteQuoteDepth,
						enclosingCtx.footnoteBaseIndent,
						line,
						frame.quoteDepth,
					);
					if (frame.preCols > base + 3) {
						return null;
					}
				}
			}
		}
	}
	if (!inParagraph) {
		return candidate;
	}
	const prefix = measureFenceContainerPrefix(line, paraQuoteDepth);
	const matchedAllQuotes = prefix.quoteDepth === paraQuoteDepth;
	const effectiveBase =
		enclosingCtx !== undefined
			? findEnclosingContainerIndent(
					enclosingCtx.stack,
					enclosingCtx.footnoteQuoteDepth,
					enclosingCtx.footnoteBaseIndent,
					line,
					prefix.quoteDepth,
				)
			: matchedAllQuotes && prefix.indentCols >= paraBaseIndentCols
				? Math.max(paraBaseIndentCols, activeListIndent)
				: activeListIndent;
	if (!allowAnyIndent && prefix.indentCols >= effectiveBase + 4) {
		return null;
	}
	if (matchedAllQuotes && prefix.indentCols >= paraBaseIndentCols && NON_ONE_ORDERED_MARKER_RE.test(prefix.rest)) {
		return null;
	}
	return candidate;
}

function isParagraphInterruptingLine(
	nextLine: string,
	startQuoteDepth: number,
	baseIndentCols: number,
	allowAnyIndentFence: boolean,
	enclosingCtx?: EnclosingContainerCtx,
): boolean {
	const prefix = measureFenceContainerPrefix(nextLine, startQuoteDepth);
	if (enclosingCtx !== undefined && hasLeadingQuoteIndentOverflow(nextLine, prefix.quoteDepth, enclosingCtx)) {
		return false;
	}
	if (!prefix.hasContent) {
		return true;
	}
	const matchedAllQuotes = prefix.quoteDepth === startQuoteDepth;
	if (enclosingCtx !== undefined && prefix.quoteDepth > 0) {
		let checkedDepth = -1;
		let checkedIndent = 0;
		for (let i = enclosingCtx.stack.length - 1; i >= 0; i -= 1) {
			const frame = enclosingCtx.stack[i];
			if (!frame || frame.quoteDepth >= prefix.quoteDepth) continue;
			if (checkedDepth !== frame.quoteDepth) {
				checkedDepth = frame.quoteDepth;
				checkedIndent = measureFenceContainerPrefix(nextLine, frame.quoteDepth).indentCols;
			}
			if (checkedIndent < frame.indentCols) {
				return true;
			}
		}
		if (
			enclosingCtx.footnoteBaseIndent > 0 &&
			enclosingCtx.footnoteQuoteDepth < prefix.quoteDepth &&
			measureFenceContainerPrefix(nextLine, enclosingCtx.footnoteQuoteDepth).indentCols <
				enclosingCtx.footnoteBaseIndent
		) {
			return true;
		}
	}
	const activeBase =
		enclosingCtx !== undefined
			? findEnclosingContainerIndent(
					enclosingCtx.stack,
					enclosingCtx.footnoteQuoteDepth,
					enclosingCtx.footnoteBaseIndent,
					nextLine,
					prefix.quoteDepth,
				)
			: matchedAllQuotes && prefix.indentCols >= baseIndentCols
				? baseIndentCols
				: 0;
	if (prefix.indentCols >= activeBase + 4) {
		return false;
	}
	if (
		(!matchedAllQuotes || (baseIndentCols > 0 && prefix.indentCols < baseIndentCols)) &&
		/^(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/.test(prefix.rest)
	) {
		return true;
	}
	if (
		canLineOpenFenceInContext(
			nextLine,
			true,
			startQuoteDepth,
			baseIndentCols,
			allowAnyIndentFence,
			activeBase,
			enclosingCtx,
		) !== null
	) {
		return true;
	}
	if (prefix.rest.startsWith('>')) {
		return true;
	}
	if (ATX_HEADING_RE.test(prefix.rest) || THEMATIC_BREAK_RE.test(prefix.rest)) {
		return true;
	}
	if (matchedAllQuotes && prefix.indentCols >= baseIndentCols && SETEXT_UNDERLINE_RE.test(prefix.rest)) {
		return true;
	}
	if (/^[-*+][ \t]+[^ \t]/.test(prefix.rest) || /^0{0,8}1[.)][ \t]+[^ \t]/.test(prefix.rest)) {
		return true;
	}
	if (isHtmlInterruptingBlock(prefix.rest)) {
		return true;
	}
	if (FOOTNOTE_DEF_START_RE.test(prefix.rest)) {
		return true;
	}
	return false;
}

function computeParagraphScopeEnd(
	lines: readonly string[],
	startLine: number,
	allowAnyIndentFence: boolean,
	isIndentedCodeStart = false,
	inheritedQuoteDepth?: number,
	inheritedBaseIndentCols?: number,
	enclosingCtx?: EnclosingContainerCtx,
	isContinuationStart = false,
): number {
	if (isIndentedCodeStart) {
		return startLine + 1;
	}
	const firstLine = lines[startLine] ?? '';
	if (
		inheritedQuoteDepth === undefined &&
		detectOpeningFence(firstLine, allowAnyIndentFence) !== null
	) {
		return startLine + 1;
	}
	const rawStartPrefix = stripContainerPrefixes(firstLine);
	let startPrefix = rawStartPrefix;
	const startQuoteOverflow =
		enclosingCtx !== undefined
			? hasRelativeQuoteIndentOverflow(
					firstLine,
					rawStartPrefix.quoteDepth,
					enclosingCtx,
					rawStartPrefix.hasInlineContainerOverflow,
				)
			: rawStartPrefix.hasQuoteIndentOverflow || rawStartPrefix.hasInlineContainerOverflow;
	const startFnMatch = !startQuoteOverflow ? FOOTNOTE_DEF_START_RE.exec(rawStartPrefix.rest) : null;
	if (startFnMatch) {
		const fnRest = rawStartPrefix.rest.slice(startFnMatch[0].length);
		if (inheritedQuoteDepth === undefined && detectOpeningFence(fnRest, true) !== null) {
			return startLine + 1;
		}
		const fnInner = stripContainerPrefixes(fnRest);
		startPrefix = {
			...fnInner,
			quoteDepth: rawStartPrefix.quoteDepth + fnInner.quoteDepth,
			indentCols:
				fnInner.quoteDepth > 0 ? fnInner.indentCols : rawStartPrefix.indentCols + 4 + fnInner.indentCols,
			hasContainer: true,
			hasListMarker: rawStartPrefix.hasListMarker || fnInner.hasListMarker,
		};
	}
	if (
		inheritedQuoteDepth === undefined &&
		(isMarkdownBlank(startPrefix.rest) ||
			ATX_HEADING_RE.test(startPrefix.rest) ||
			THEMATIC_BREAK_RE.test(startPrefix.rest) ||
			isHtmlInterruptingBlock(startPrefix.rest))
	) {
		return startLine + 1;
	}
	const quoteDepth = inheritedQuoteDepth ?? startPrefix.quoteDepth;
	const baseIndentCols = inheritedBaseIndentCols ?? (startPrefix.hasListMarker ? startPrefix.indentCols : 0);
	let end = startLine + 1;
	while (end < lines.length) {
		const nextLine = lines[end] ?? '';
		if (isParagraphInterruptingLine(nextLine, quoteDepth, baseIndentCols, allowAnyIndentFence, enclosingCtx)) {
			break;
		}
		const nextPre = measureFenceContainerPrefix(nextLine, quoteDepth);
		if (
			nextPre.quoteDepth === quoteDepth &&
			nextPre.indentCols >= baseIndentCols &&
			nextPre.indentCols <= baseIndentCols + 3 &&
			GFM_TABLE_DELIM_RE.test(nextPre.rest) &&
			(nextPre.rest.includes('|') || nextPre.rest.includes(':'))
		) {
			const prevRaw = lines[end - 1] ?? '';
			const prevPre = measureFenceContainerPrefix(prevRaw, quoteDepth);
			const prevHeader = !isContinuationStart && end - 1 === startLine ? startPrefix.rest : prevPre.rest;
			const headerCells = countGfmTableCells(prevHeader);
			if (headerCells > 0 && headerCells === countGfmTableCells(nextPre.rest)) {
				break;
			}
		}
		end += 1;
	}
	return end;
}

function buildParagraphBacktickIndex(
	lines: readonly string[],
	startLine: number,
	endLine: number,
	quoteDepth: number,
): ParagraphBacktickIndex {
	const runs: BacktickRunPos[] = [];
	const byLength = new Map<number, BacktickRunPos[]>();
	let maxTickLine = -1;
	let maxTickCol = -1;
	for (let lineIdx = startLine; lineIdx < endLine; lineIdx += 1) {
		const line = lines[lineIdx] ?? '';
		let col = 0;
		while (col < line.length) {
			if (line[col] === '`') {
				let endCol = col + 1;
				while (endCol < line.length && line[endCol] === '`') {
					endCol += 1;
				}
				const len = endCol - col;
				const run: BacktickRunPos = { lineIdx, col, length: len };
				runs.push(run);
				let list = byLength.get(len);
				if (!list) {
					list = [];
					byLength.set(len, list);
				}
				list.push(run);
				maxTickLine = lineIdx;
				maxTickCol = col;
				col = endCol;
				continue;
			}
			col += 1;
		}
	}
	return {
		endLine,
		quoteDepth,
		runs,
		byLength,
		cursors: new Map<number, number>(),
		maxTickLine,
		maxTickCol,
		noDoubleQuoteFromLine: endLine,
		noDoubleQuoteFromCol: 0,
		noSingleQuoteFromLine: endLine,
		noSingleQuoteFromCol: 0,
		noPiCloseFromLine: endLine,
		noPiCloseFromCol: 0,
		noCdataCloseFromLine: endLine,
		noCdataCloseFromCol: 0,
		noDeclGtFromLine: endLine,
		noDeclGtFromCol: 0,
		noLinkTitleDoubleQFromLine: endLine,
		noLinkTitleDoubleQFromCol: 0,
		noLinkTitleSingleQFromLine: endLine,
		noLinkTitleSingleQFromCol: 0,
		noLinkTitleParenFromLine: endLine,
		noLinkTitleParenFromCol: 0,
		noSingleDollarFromLine: endLine,
		noSingleDollarFromCol: 0,
		noDoubleDollarFromLine: endLine,
		noDoubleDollarFromCol: 0,
		noCommentCloseFromLine: endLine,
		noCommentCloseFromCol: 0,
		cachedCommentClose: null,
		cachedPiClose: null,
		cachedCdataClose: null,
		cachedDeclGt: null,
	};
}

function findNextParagraphBacktickRun(
	index: ParagraphBacktickIndex,
	length: number,
	minLineIdx: number,
	minColOnMinLine: number,
): BacktickRunPos | null {
	const list = index.byLength.get(length);
	if (!list) {
		return null;
	}
	let cursor = index.cursors.get(length) ?? 0;
	while (cursor < list.length) {
		const item = list[cursor];
		if (
			item !== undefined &&
			(item.lineIdx > minLineIdx || (item.lineIdx === minLineIdx && item.col >= minColOnMinLine))
		) {
			index.cursors.set(length, cursor + 1);
			return item;
		}
		cursor += 1;
	}
	index.cursors.set(length, cursor);
	return null;
}

/**
 * Analyzes private content strictly preceding a close marker in O(|text|) time
 * to determine whether any unmatched backtick run or multi-line inline code span
 * could pair across the close marker into the rest of the paragraph.
 */
function analyzePrivateBeforeClose(text: string): { hadUnmatched: boolean; hadMultiline: boolean } {
	const byLength = new Map<number, number[]>();
	const cursors = new Map<number, number>();
	let maxTickOffset = -1;
	let i = 0;
	while (i < text.length) {
		if (text[i] === '`') {
			let end = i + 1;
			while (end < text.length && text[end] === '`') {
				end += 1;
			}
			const len = end - i;
			let list = byLength.get(len);
			if (!list) {
				list = [];
				byLength.set(len, list);
			}
			list.push(i);
			maxTickOffset = i;
			i = end;
			continue;
		}
		i += 1;
	}
	const htmlCache = createStringHtmlScanCache();
	let bareUrlScannedTo = -1;
	let hadUnmatched = false;
	let hadMultiline = false;
	let pos = 0;
	while (pos < text.length) {
		if (text[pos] === '\\' && pos + 1 < text.length && (text[pos + 1] === '`' || text[pos + 1] === '\\')) {
			pos += 2;
			continue;
		}
		if (text[pos] === '<' && !isPrecededByOddBackslashes(text, pos)) {
			const tagEnd = matchInlineHtmlTagInString(text, pos, htmlCache);
			if (tagEnd !== -1) {
				const tagSlice = text.slice(pos, tagEnd);
				if (tagSlice.includes('`') && (tagSlice.includes('\n') || hasUnescapedPipe(tagSlice))) {
					hadUnmatched = true;
				}
				pos = tagEnd;
				continue;
			}
		}
		if (
			text[pos] === '$' &&
			(pos === 0 || text[pos - 1] !== '$' || isPrecededByOddBackslashes(text, pos - 1)) &&
			!isPrecededByOddBackslashes(text, pos)
		) {
			if (mathSpanHasBacktickInString(text, pos, maxTickOffset, htmlCache)) {
				hadUnmatched = true;
			}
		}
		if (
			text[pos] === '[' &&
			text[pos + 1] === '[' &&
			!isPrecededByOddBackslashes(text, pos) &&
			wikilinkHasBacktick(text, pos + 2)
		) {
			hadUnmatched = true;
		}
		if (text[pos] === ']' && !isPrecededByOddBackslashes(text, pos)) {
			if (text[pos + 1] === '(') {
				if (inlineLinkResourceHasBacktickInString(text, pos + 2, maxTickOffset, htmlCache)) {
					hadUnmatched = true;
				}
			} else if (text[pos + 1] === '[') {
				if (referenceLinkLabelHasBacktickInString(text, pos + 2, maxTickOffset)) {
					hadUnmatched = true;
				}
			}
		}
		if (pos >= bareUrlScannedTo) {
			const ch = text[pos];
			if (
				ch === 'h' ||
				ch === 'H' ||
				ch === 'f' ||
				ch === 'F' ||
				ch === 'w' ||
				ch === 'W' ||
				ch === 'm' ||
				ch === 'M' ||
				ch === 'x' ||
				ch === 'X'
			) {
				const urlSpan = scanBareGfmAutolinkEnd(text, pos);
				if (urlSpan !== null) {
					bareUrlScannedTo = urlSpan.end;
					if (urlSpan.hasBacktick) {
						hadUnmatched = true;
					}
				}
			}
		}
		if (text[pos] === '`') {
			let tickEnd = pos + 1;
			while (tickEnd < text.length && text[tickEnd] === '`') {
				tickEnd += 1;
			}
			const len = tickEnd - pos;
			const list = byLength.get(len);
			let cursor = cursors.get(len) ?? 0;
			let closeRun = -1;
			if (list) {
				while (cursor < list.length) {
					const cand = list[cursor] ?? -1;
					if (cand >= tickEnd) {
						closeRun = cand;
						cursors.set(len, cursor + 1);
						break;
					}
					cursor += 1;
				}
				if (closeRun === -1) {
					cursors.set(len, cursor);
				}
			}
			if (closeRun !== -1) {
				const spanBody = text.slice(tickEnd, closeRun);
				if (spanBody.includes('\n')) {
					hadMultiline = true;
				} else if (hasUnescapedPipe(spanBody)) {
					hadUnmatched = true;
				}
				pos = closeRun + len;
				continue;
			}
			hadUnmatched = true;
			pos = tickEnd;
			continue;
		}
		pos += 1;
	}
	return { hadUnmatched, hadMultiline };
}

function detectOpeningFence(line: string, allowAnyIndent = false, activeListIndent = 0): FenceState | null {
	const { rest, quoteDepth, hasContainer, hasListMarker, indentCols, leadingWs } = stripContainerPrefixes(line);
	if (!allowAnyIndent && !hasListMarker && indentCols > activeListIndent + 3) {
		return null;
	}
	const match = /^(`{3,}|~{3,})([\s\S]*)$/.exec(rest);
	if (!match) {
		return null;
	}
	const marker = match[1] ?? '';
	const trailing = match[2] ?? '';
	const char = marker[0] === '~' ? '~' : '`';
	// Per CommonMark, a backtick code fence info string cannot contain backticks (inline code span).
	if (char === '`' && trailing.includes('`')) {
		return null;
	}
	const fence: FenceState = {
		char,
		length: marker.length,
		quoteDepth,
		listIndentCols: hasListMarker || (allowAnyIndent && indentCols > 0) ? indentCols : activeListIndent,
		hasContainerOrIndent: hasContainer || leadingWs.length > 0 || activeListIndent > 0,
		sawPrivateMarker: false,
		htmlPrivateOpenDepth: 0,
		obsidianPrivateOpenDepth: 0,
	};
	return fence;
}

function isClosingFence(line: string, fence: FenceState): boolean {
	const { rest, quoteDepth, hasListMarker, indentCols } = stripContainerPrefixes(line);
	if (hasListMarker || quoteDepth !== fence.quoteDepth) {
		return false;
	}
	if (fence.listIndentCols > 0) {
		if (indentCols < fence.listIndentCols || indentCols > fence.listIndentCols + 3) {
			return false;
		}
	} else if (indentCols > 3) {
		return false;
	}
	const match = /^(`{3,}|~{3,})[ \t]*$/.exec(rest);
	if (!match) {
		return false;
	}
	const marker = match[1] ?? '';
	const char = marker[0] === '~' ? '~' : '`';
	return char === fence.char && marker.length >= fence.length;
}

/**
 * Single-pass line-based state machine that tracks fenced code blocks (including
 * inside lists and blockquotes) and multiline inline code spans outside private
 * regions, tracks code fences inside private regions and fails closed if a
 * private block ends while an inner fence is open or on unclosed or ambiguous
 * private markers, and preserves original bytes untouched when nothing is
 * stripped.
 */
export function stripPrivateBlocks(content: string): { text: string; count: number; unclosed: boolean } {
	const hasBom = content.startsWith('\uFEFF');
	const hasCrlf = content.includes('\r\n');
	const withoutBom = hasBom ? content.slice(1) : content;
	if (/[\u2028\u2029]/.test(withoutBom) && hasAnyPrivateMarker(withoutBom)) {
		return { text: content, count: 0, unclosed: true };
	}
	if (hasMultilineHtmlPrivateMarker(withoutBom)) {
		return { text: content, count: 0, unclosed: true };
	}
	const normalized = withoutBom.replace(/\r\n?/g, '\n');

	let fmPrefix = '';
	let bodyNormalized = normalized;
	if (/^---[ \t]*\n/.test(normalized)) {
		const parsedFm = parseFrontmatter(content);
		if (parsedFm.malformed) {
			if (hasAnyPrivateMarker(normalized)) {
				return { text: content, count: 0, unclosed: true };
			}
		} else if (parsedFm.bodyStartIndex > 0) {
			fmPrefix = normalized.slice(0, parsedFm.bodyStartIndex);
			if (hasAnyPrivateMarker(fmPrefix)) {
				return { text: content, count: 0, unclosed: true };
			}
			bodyNormalized = normalized.slice(parsedFm.bodyStartIndex);
		}
	}
	if (bodyNormalized.length === 0 || !hasAnyPrivateMarker(bodyNormalized)) {
		return { text: content, count: 0, unclosed: false };
	}
	const lines = bodyNormalized.split('\n');

	let fence: FenceState | null = null;
	let outerFenceFrames: { quoteDepth: number; indentCols: number }[] = [];
	let everOpenedContainerOrIndentedFence = false;
	let failClosedAmbiguousPrivate = false;
	let outsideHtmlCommentOpen = false;
	let outsideObsidianCommentOpen = false;
	let activeOuterHtmlBlockType: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 = 0;
	let activeOuterHtmlBlockQuoteDepth = 0;
	let activeOuterHtmlBlockListIndent = 0;
	let activeOuterHtmlBlockListFrames: { quoteDepth: number; indentCols: number }[] = [];
	let strippedSinceBlank = false;
	let stickyCommentAmbiguity = false;
	let pendingOuterType67Desync = false;
	let sawObsidianOpenInInlineSpan = false;
	let htmlOpenInlineSpanLine = -1;
	let obsOpenInlineSpanLine = -1;
	let inOuterParagraph = false;
	let outerParaStartQuoteDepth = 0;
	let outerParaBaseIndentCols = 0;
	let outerParaLines: string[] = [];
	let inOuterGfmTable = false;
	let outerTableQuoteDepth = 0;
	let outerTableBaseIndentCols = 0;
	let outerTableFrames: { quoteDepth: number; indentCols: number }[] = [];
	let outerFootnoteBaseIndent = 0;
	let outerFootnoteQuoteDepth = 0;
	const outerListStack: { quoteDepth: number; indentCols: number; emptyOnFirstLine: boolean }[] = [];
	let sourceContainerListStack: { quoteDepth: number; indentCols: number; emptyOnFirstLine: boolean }[] = [];
	let sourceContainerFootnoteBaseIndent = 0;
	let sourceContainerFootnoteQuoteDepth = 0;
	let sourceContainerParaOpen = false;
	let sourceContainerParaQuoteDepth = 0;
	let sourceContainerParaBaseIndentCols = 0;
	let sourceContainerParaLines: string[] = [];
	let sourceContainerParaStartLineIdx = -1;
	let sourceContainerParaIsSyntheticHtmlOpener = false;
	let lastSourceParaLineIdx = -1;
	let sourceInGfmTable = false;
	let sourceTableQuoteDepth = 0;
	let sourceTableBaseIndentCols = 0;
	let sourceTableFrames: { quoteDepth: number; indentCols: number }[] = [];
	let sourceHtmlBlockType: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 = 0;
	let sourceHtmlBlockQuoteDepth = 0;
	let sourceHtmlBlockListIndent = 0;
	let sourceHtmlBlockListFrames: { quoteDepth: number; indentCols: number }[] = [];
	let pendingOuterSynCloseAmbiguity = false;
	let pendingOuterSynCloseQuoteDepth = 0;
	let pendingOuterSynCloseBaseIndentCols = 0;
	const outerParaIndexRef: { current: ParagraphBacktickIndex | null } = { current: null };
	let outerTableProbeIndex: ParagraphBacktickIndex | null = null;
	let ambiguousTableTagEndLine = -1;
	let outerParaHadMultilineSpan = false;
	let sawUnmatchedOuterTickSinceBlankOrFence = false;
	let activeOuterSpanClose: BacktickRunPos | null = null;
	let activeOuterHtmlTagEnd: { lineIdx: number; col: number } | null = null;
	let privateMode: PrivateBlockMode = 'none';
	let privateInnerFence: FenceState | null = null;
	let privateInnerFenceFrames: { quoteDepth: number; indentCols: number }[] = [];
	let privateInnerFenceIsPseudoInPara = false;
	let activePrivateHtmlBlockType: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 = 0;
	let activePrivateHtmlBlockQuoteDepth = 0;
	let activePrivateHtmlBlockListIndent = 0;
	let activePrivateHtmlBlockListFrames: { quoteDepth: number; indentCols: number }[] = [];
	let inPrivateGfmTable = false;
	let privateTableQuoteDepth = 0;
	let privateTableBaseIndentCols = 0;
	let privateTableFrames: { quoteDepth: number; indentCols: number }[] = [];
	let privateFootnoteBaseIndent = 0;
	let privateFootnoteQuoteDepth = 0;
	let privateListStack: { quoteDepth: number; indentCols: number; emptyOnFirstLine: boolean }[] = [];
	let privateParaOpen = false;
	let privateParaIsSyntheticHtmlOpener = false;
	let privateParaStartLineIdx = -1;
	let privateParaLines: string[] = [];
	let lastPrivateParaLineIdx = -1;
	let privateParaChunks: PrivateParaChunk[] = [];
	let privateParaStartQuoteDepth = 0;
	let privateParaBaseIndentCols = 0;
	let privateHadDroppedUnmatchedTick = false;
	let htmlPrivateRegionSawPercent = false;
	let htmlPrivateRegionSawTick = false;
	let obsidianBlockHasContent = false;
	let innerObsidianOpenInHtml = false;
	let innerObsidianHasContentInHtml = false;
	let strippedCount = 0;
	let gapFollowsStrippedLine = false;
	const outLines: string[] = [];

	const isQuoteOverflowInCtx = (
		sourceLine: string,
		strip: ReturnType<typeof stripContainerPrefixes>,
		enclosingCtx: EnclosingContainerCtx,
	): boolean =>
		hasRelativeQuoteIndentOverflow(sourceLine, strip.quoteDepth, enclosingCtx, strip.hasInlineContainerOverflow);

	const snapshotHtmlBlockContainerFrames = (
		listStack: { quoteDepth: number; indentCols: number }[],
		footnoteQuoteDepth: number,
		footnoteBaseIndent: number,
	): { quoteDepth: number; indentCols: number }[] => {
		const frames = listStack.map((frame) => ({
			quoteDepth: frame.quoteDepth,
			indentCols: frame.indentCols,
		}));
		if (footnoteBaseIndent > 0) {
			const insertAt = frames.findIndex((frame) => frame.quoteDepth > footnoteQuoteDepth);
			const fnFrame = { quoteDepth: footnoteQuoteDepth, indentCols: footnoteBaseIndent };
			if (insertAt >= 0) {
				frames.splice(insertAt, 0, fnFrame);
			} else {
				frames.push(fnFrame);
			}
		}
		return frames;
	};
	const hasExitedStoredHtmlListFrames = (
		targetLine: string,
		frames: { quoteDepth: number; indentCols: number }[],
		targetQuoteDepth = 0,
	): boolean => {
		const maxQ = frames.reduce((acc, frame) => Math.max(acc, frame.quoteDepth), targetQuoteDepth);
		const overflowDepth = computeFirstLeadingQuoteOverflowDepth(frames, 0, 0, targetLine, maxQ);
		if (targetQuoteDepth > overflowDepth) {
			return true;
		}
		return frames.some((frame) => {
			if (frame.quoteDepth > overflowDepth) {
				return true;
			}
			const fPre = measureFenceContainerPrefix(targetLine, frame.quoteDepth);
			return fPre.quoteDepth < frame.quoteDepth || (fPre.hasContent && fPre.indentCols < frame.indentCols);
		});
	};
	const getPrivateContainerIndent = (
		sourceLine: string,
		strip: ReturnType<typeof stripContainerPrefixes>,
	): number => {
		const baseContainer = findEnclosingContainerIndent(
			privateListStack,
			privateFootnoteQuoteDepth,
			privateFootnoteBaseIndent,
			sourceLine,
			strip.quoteDepth,
		);
		const privCtx: EnclosingContainerCtx = {
			stack: privateListStack,
			footnoteQuoteDepth: privateFootnoteQuoteDepth,
			footnoteBaseIndent: privateFootnoteBaseIndent,
		};
		if (strip.listFrames.length > 0 && !isQuoteOverflowInCtx(sourceLine, strip, privCtx)) {
			let running = baseContainer;
			let sawFirstAtTarget = false;
			for (const frame of strip.listFrames) {
				if (frame.quoteDepth !== strip.quoteDepth) {
					continue;
				}
				if (!sawFirstAtTarget) {
					sawFirstAtTarget = true;
					if (frame.preCols > baseContainer + 3) {
						break;
					}
				}
				running = Math.max(running, frame.indentCols);
			}
			return running;
		}
		return baseContainer;
	};

	const matchRawHtmlBlockStartSyntax = (rest: string, inPara: boolean): 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 => {
		if (HTML_OPEN_RE.test(rest) || HTML_CLOSE_START_RE.test(rest)) {
			return 0;
		}
		if (HTML_BLOCK_TYPE1_START_RE.test(rest)) {
			return 1;
		}
		if (rest.startsWith('<!--')) {
			return 2;
		}
		if (rest.startsWith('<?')) {
			return 3;
		}
		if (/^<![a-zA-Z]/.test(rest)) {
			return 4;
		}
		if (rest.startsWith('<![CDATA[')) {
			return 5;
		}
		if (HTML_BLOCK_TYPE6_RE.test(rest)) {
			return 6;
		}
		if (!inPara && isStandaloneType7HtmlTagLine(rest)) {
			return 7;
		}
		return 0;
	};

	const detectPrivateHtmlBlockStart = (
		sourceLine: string,
		strip: ReturnType<typeof stripContainerPrefixes>,
		inPara: boolean,
		containerIndent: number,
	): 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 => {
		const privCtx: EnclosingContainerCtx = {
			stack: privateListStack,
			footnoteQuoteDepth: privateFootnoteQuoteDepth,
			footnoteBaseIndent: privateFootnoteBaseIndent,
		};
		if (isQuoteOverflowInCtx(sourceLine, strip, privCtx)) {
			return 0;
		}
		const maxIndent = inPara
			? Math.max(containerIndent, privateParaBaseIndentCols) + 3
			: containerIndent + 3;
		if (strip.indentCols > maxIndent) {
			return 0;
		}
		return matchRawHtmlBlockStartSyntax(strip.rest, inPara);
	};

	const isPrivateNonParaLeaf = (
		sourceLine: string,
		strip: ReturnType<typeof stripContainerPrefixes>,
		closedBySetext: boolean,
		inPrivateHtmlBlock: boolean,
		inTable: boolean,
	): boolean => {
		const privCtx: EnclosingContainerCtx = {
			stack: privateListStack,
			footnoteQuoteDepth: privateFootnoteQuoteDepth,
			footnoteBaseIndent: privateFootnoteBaseIndent,
		};
		const containerIndent = getPrivateContainerIndent(sourceLine, strip);
		const isIndentedCode = strip.indentCols >= containerIndent + 4;
		return (
			closedBySetext ||
			inPrivateHtmlBlock ||
			inTable ||
			isQuoteOverflowInCtx(sourceLine, strip, privCtx) ||
			ATX_HEADING_RE.test(strip.rest) ||
			THEMATIC_BREAK_RE.test(strip.rest) ||
			isIndentedCode ||
			/^(?:[-*+]|\d{1,9}[.)])$/.test(strip.rest) ||
			/^\[\^[^\]\s]+\]:[ \t]*$/.test(strip.rest) ||
			detectPrivateHtmlBlockStart(sourceLine, strip, false, containerIndent) !== 0
		);
	};

	const pushStripListFrames = (
		stack: { quoteDepth: number; indentCols: number; emptyOnFirstLine: boolean }[],
		sourceLine: string,
		strip: ReturnType<typeof stripContainerPrefixes>,
		footnoteQuoteDepth: number,
		footnoteBaseIndent: number,
	): void => {
		const ctx: EnclosingContainerCtx = { stack, footnoteQuoteDepth, footnoteBaseIndent };
		if (strip.listFrames.length === 0 || hasLeadingQuoteIndentOverflow(sourceLine, strip.quoteDepth, ctx)) {
			return;
		}
		let lastCheckedQuoteDepth = -1;
		for (const frame of strip.listFrames) {
			if (frame.quoteDepth !== lastCheckedQuoteDepth) {
				lastCheckedQuoteDepth = frame.quoteDepth;
				const activeBase = findEnclosingContainerIndent(
					stack,
					footnoteQuoteDepth,
					footnoteBaseIndent,
					sourceLine,
					frame.quoteDepth,
				);
				if (frame.preCols > activeBase + 3) {
					break;
				}
			}
			const top = stack[stack.length - 1];
			if (!top || top.quoteDepth !== frame.quoteDepth || top.indentCols !== frame.indentCols) {
				stack.push({
					quoteDepth: frame.quoteDepth,
					indentCols: frame.indentCols,
					emptyOnFirstLine: false,
				});
			}
		}
	};

	const closeListAndFootnoteAboveQuoteDepth = (
		stack: { quoteDepth: number; indentCols: number; emptyOnFirstLine: boolean }[],
		matchedQuoteDepth: number,
		isOuter: boolean,
	): void => {
		while (stack.length > 0) {
			const top = stack[stack.length - 1];
			if (!top) break;
			if (top.quoteDepth > matchedQuoteDepth || (top.quoteDepth === matchedQuoteDepth && top.emptyOnFirstLine)) {
				stack.pop();
			} else {
				break;
			}
		}
		if (isOuter) {
			if (outerFootnoteBaseIndent > 0 && outerFootnoteQuoteDepth > matchedQuoteDepth) {
				outerFootnoteBaseIndent = 0;
			}
		} else if (privateFootnoteBaseIndent > 0 && privateFootnoteQuoteDepth > matchedQuoteDepth) {
			privateFootnoteBaseIndent = 0;
		}
	};

	const updatePrivateListStackForLine = (
		sourceLine: string,
		strip: ReturnType<typeof stripContainerPrefixes>,
	): void => {
		const privFnExited = hasFootnoteExited(
			privateListStack,
			privateFootnoteQuoteDepth,
			privateFootnoteBaseIndent,
			sourceLine,
		);
		pruneExitedListStack(
			privateListStack,
			sourceLine,
			true,
			privateFootnoteQuoteDepth,
			privateFootnoteBaseIndent,
		);
		if (privFnExited) {
			privateFootnoteBaseIndent = 0;
		}
		const privCtx: EnclosingContainerCtx = {
			stack: privateListStack,
			footnoteQuoteDepth: privateFootnoteQuoteDepth,
			footnoteBaseIndent: privateFootnoteBaseIndent,
		};
		const leadingQuoteOverflow = hasLeadingQuoteIndentOverflow(sourceLine, strip.quoteDepth, privCtx);
		const quoteOverflow = strip.hasInlineContainerOverflow || leadingQuoteOverflow;
		if (isMarkdownBlank(strip.rest)) {
			if (strip.hasListMarker && !leadingQuoteOverflow && strip.listFrames.length > 0) {
				let lastCheckedQ = -1;
				for (let fi = 0; fi < strip.listFrames.length; fi += 1) {
					const fr = strip.listFrames[fi];
					if (!fr) continue;
					if (fr.quoteDepth !== lastCheckedQ) {
						lastCheckedQ = fr.quoteDepth;
						const base = findEnclosingContainerIndent(
							privateListStack,
							privateFootnoteQuoteDepth,
							privateFootnoteBaseIndent,
							sourceLine,
							fr.quoteDepth,
						);
						if (fr.preCols > base + 3) {
							break;
						}
					}
					if (
						fi < strip.listFrames.length - 1 ||
						strip.hasInlineContainerOverflow ||
						fr.quoteDepth < strip.quoteDepth
					) {
						const top = privateListStack[privateListStack.length - 1];
						if (!top || top.quoteDepth !== fr.quoteDepth || top.indentCols !== fr.indentCols) {
							privateListStack.push({
								quoteDepth: fr.quoteDepth,
								indentCols: fr.indentCols,
								emptyOnFirstLine: false,
							});
						}
					} else {
						privateListStack.push({
							quoteDepth: fr.quoteDepth,
							indentCols: fr.emptyIndentCols,
							emptyOnFirstLine: true,
						});
					}
				}
			} else {
				closeListAndFootnoteAboveQuoteDepth(privateListStack, strip.quoteDepth, false);
			}
			return;
		}
		if (strip.hasListMarker) {
			pushStripListFrames(
				privateListStack,
				sourceLine,
				strip,
				privateFootnoteQuoteDepth,
				privateFootnoteBaseIndent,
			);
		}
		const topPrivList = privateListStack[privateListStack.length - 1];
		const activePrivListIndent =
			topPrivList && topPrivList.quoteDepth === strip.quoteDepth ? topPrivList.indentCols : 0;
		const activePrivFnIndent =
			privateFootnoteBaseIndent > 0 && strip.quoteDepth === privateFootnoteQuoteDepth
				? privateFootnoteBaseIndent
				: 0;
		const updatedBase = Math.max(activePrivListIndent, activePrivFnIndent);
		const isBareEmpty =
			!quoteOverflow &&
			/^(?:[-*+]|\d{1,9}[.)])$/.test(strip.rest) &&
			strip.indentCols <= updatedBase + 3;
		if (isBareEmpty) {
			privateListStack.push({
				quoteDepth: strip.quoteDepth,
				indentCols: strip.indentCols + strip.rest.length + 1,
				emptyOnFirstLine: true,
			});
		}
	};

	const ensureOuterParaIndex = (
		lineIdx: number,
		isIndentedCodeLine: boolean,
		overrideQuoteDepth?: number,
		overrideBaseIndentCols?: number,
		isContinuationStart?: boolean,
	): ParagraphBacktickIndex => {
		const quoteMismatch =
			overrideQuoteDepth !== undefined &&
			outerParaIndexRef.current !== null &&
			outerParaIndexRef.current.quoteDepth !== overrideQuoteDepth;
		if (outerParaIndexRef.current === null || lineIdx >= outerParaIndexRef.current.endLine || quoteMismatch) {
			const inheritedQ = overrideQuoteDepth ?? (inOuterParagraph ? outerParaStartQuoteDepth : undefined);
			const inheritedIndent = overrideBaseIndentCols ?? (inOuterParagraph ? outerParaBaseIndentCols : undefined);
			const isContLine = isContinuationStart ?? (inOuterParagraph && outerParaLines.length > 1);
			const enclosingCtx =
				privateMode === 'none'
					? {
							stack: outerListStack,
							footnoteQuoteDepth: outerFootnoteQuoteDepth,
							footnoteBaseIndent: outerFootnoteBaseIndent,
						}
					: {
							stack: privateListStack,
							footnoteQuoteDepth: privateFootnoteQuoteDepth,
							footnoteBaseIndent: privateFootnoteBaseIndent,
						};
			const scopeEnd = computeParagraphScopeEnd(
				lines,
				lineIdx,
				false,
				isIndentedCodeLine,
				inheritedQ,
				inheritedIndent,
				enclosingCtx,
				isContLine,
			);
			const paraQuoteDepth = inheritedQ ?? stripContainerPrefixes(lines[lineIdx] ?? '').quoteDepth;
			outerParaIndexRef.current = buildParagraphBacktickIndex(lines, lineIdx, scopeEnd, paraQuoteDepth);
			outerParaHadMultilineSpan = false;
		}
		return outerParaIndexRef.current;
	};

	const recordPrivateParaStart = (
		sourceLine: string,
		startLineIdx: number,
		overrideQuoteDepth?: number,
		overrideBaseIndent?: number,
	): void => {
		const p = stripContainerPrefixes(sourceLine);
		privateParaStartQuoteDepth = overrideQuoteDepth ?? p.quoteDepth;
		privateParaBaseIndentCols = overrideBaseIndent ?? getPrivateContainerIndent(sourceLine, p);
		privateParaStartLineIdx = startLineIdx;
	};

	const makePrivateChunk = (lineIdx: number, segment: string, segPos: number): PrivateParaChunk => {
		if (segPos !== 0 || privateParaStartQuoteDepth <= 0) {
			return { lineIdx, colOffset: segPos, text: segment };
		}
		const qOff = lineOffsetAfterQuotes(segment, privateParaStartQuoteDepth);
		return qOff > 0
			? { lineIdx, colOffset: qOff, text: segment.slice(qOff) }
			: { lineIdx, colOffset: 0, text: segment };
	};

	const lineHasPseudoFenceParityToken = (text: string): boolean =>
		text.includes('`') ||
		text.includes('<') ||
		text.includes('$') ||
		text.includes('[[') ||
		text.includes('](') ||
		text.includes('][');

	const matchesSyntheticHtmlAmbiguityLine = (
		targetLine: string,
		quoteDepth: number,
		baseIndentCols: number,
		strip: ReturnType<typeof stripContainerPrefixes>,
	): boolean => {
		const synPre = measureFenceContainerPrefix(targetLine, quoteDepth);
		const synIsNonOneOrdered = NON_ONE_ORDERED_MARKER_RE.test(synPre.rest);
		const synIsBareEmptyList =
			/^(?:[-*+]|\d{1,9}[.)])$/.test(synPre.rest) ||
			(strip.hasListMarker && isMarkdownBlank(strip.rest));
		const synIsGfmDelim =
			GFM_TABLE_DELIM_RE.test(synPre.rest) &&
			(synPre.rest.includes('|') || synPre.rest.includes(':'));
		const synIsType7Html =
			isStandaloneType7HtmlTagLine(synPre.rest) || isStandaloneType7HtmlTagLine(strip.rest);
		const synIsSetext =
			SETEXT_UNDERLINE_RE.test(synPre.rest) && !THEMATIC_BREAK_RE.test(synPre.rest);
		const synIsIndentedCode = synPre.indentCols >= baseIndentCols + 4;
		return (
			synIsNonOneOrdered ||
			synIsBareEmptyList ||
			synIsGfmDelim ||
			synIsType7Html ||
			synIsSetext ||
			synIsIndentedCode
		);
	};

	const pushSourceLineToPrivatePara = (
		targetLineIdx: number,
		isFirstLine: boolean,
		startedFootnoteOnLine = false,
	): void => {
		if (targetLineIdx === lastPrivateParaLineIdx) {
			return;
		}
		const rawLine = lines[targetLineIdx] ?? '';
		let rawSeg: string;
		if (isFirstLine) {
			const outerRest = stripContainerPrefixes(rawLine).rest;
			if (startedFootnoteOnLine) {
				const fnM = FOOTNOTE_DEF_START_RE.exec(outerRest);
				rawSeg = fnM ? stripContainerPrefixes(outerRest.slice(fnM[0].length)).rest : outerRest;
			} else {
				rawSeg = outerRest;
			}
		} else {
			rawSeg = measureFenceContainerPrefix(rawLine, privateParaStartQuoteDepth).rest;
		}
		privateParaLines.push(trimStartSpacesAndTabs(rawSeg));
		lastPrivateParaLineIdx = targetLineIdx;
	};

	const flushPrivateParaChunksBeforeDrop = (): void => {
		if (privateParaChunks.length > 0 && !privateHadDroppedUnmatchedTick) {
			const droppedText = privateParaChunks.map((c) => c.text).join('\n');
			if (droppedText.includes('`')) {
				const st = analyzePrivateBeforeClose(droppedText);
				if (st.hadUnmatched || st.hadMultiline) {
					privateHadDroppedUnmatchedTick = true;
				}
			}
		}
		privateParaChunks = [];
	};

	const checkPrivateCloseBacktickAmbiguity = (
		lineIdx: number,
		beforeClose: string,
		beforeCloseStartPos: number,
		closeAbsEndCol: number,
		startedPrivateHtmlHere: boolean,
		lineBeganPrivate: boolean,
	): void => {
		if (failClosedAmbiguousPrivate) {
			return;
		}
		if (activePrivateHtmlBlockType !== 0) {
			const tailAfterClose = (lines[lineIdx] ?? '').slice(closeAbsEndCol);
			if (
				activePrivateHtmlBlockType === 1 ||
				activePrivateHtmlBlockType === 2 ||
				activePrivateHtmlBlockType === 3 ||
				activePrivateHtmlBlockType === 4 ||
				activePrivateHtmlBlockType === 5
			) {
				const htmlBefore =
					beforeCloseStartPos === 0
						? startedPrivateHtmlHere
							? stripContainerPrefixes(beforeClose).rest
							: measureFenceContainerPrefix(beforeClose, activePrivateHtmlBlockQuoteDepth).rest
						: beforeClose;
				if (!matchesHtmlBlockEndCondition(activePrivateHtmlBlockType, htmlBefore)) {
					failClosedAmbiguousPrivate = true;
					return;
				}
				if (tailAfterClose.includes('`') || hasAnyPrivateMarker(tailAfterClose)) {
					failClosedAmbiguousPrivate = true;
					return;
				}
			} else {
				if (tailAfterClose.includes('`') || hasAnyPrivateMarker(tailAfterClose)) {
					failClosedAmbiguousPrivate = true;
					return;
				}
				for (let ln = lineIdx + 1; ln < lines.length; ln += 1) {
					const nextLine = lines[ln] ?? '';
					const nextPre = measureFenceContainerPrefix(nextLine, activePrivateHtmlBlockQuoteDepth);
					if (
						!nextPre.hasContent ||
						hasExitedStoredHtmlListFrames(
							nextLine,
							activePrivateHtmlBlockListFrames,
							activePrivateHtmlBlockQuoteDepth,
						) ||
						nextPre.quoteDepth < activePrivateHtmlBlockQuoteDepth ||
						nextPre.indentCols < activePrivateHtmlBlockListIndent
					) {
						break;
					}
					if (
						nextLine.includes('`') ||
						detectOpeningFence(nextLine, true) !== null ||
						hasAnyPrivateMarker(nextLine)
					) {
						failClosedAmbiguousPrivate = true;
						return;
					}
				}
			}
		}
		const cleanChunk = makePrivateChunk(lineIdx, beforeClose, beforeCloseStartPos);
		const cleanBefore = cleanChunk.text;
		const htmlPctTickAmbiguous =
			privateMode === 'html' &&
			htmlPrivateRegionSawPercent &&
			(htmlPrivateRegionSawTick || cleanBefore.includes('`'));
		if (
			activePrivateHtmlBlockType !== 0 &&
			!inOuterParagraph &&
			!privateParaOpen &&
			privateParaChunks.length === 0 &&
			!privateHadDroppedUnmatchedTick &&
			!htmlPctTickAmbiguous
		) {
			return;
		}
		if (
			!privateHadDroppedUnmatchedTick &&
			!htmlPctTickAmbiguous &&
			privateParaChunks.length === 0 &&
			cleanBefore.length === 0
		) {
			if (!inOuterParagraph && privateParaOpen) {
				ensureOuterParaIndex(
					lineIdx,
					false,
					privateParaStartQuoteDepth,
					privateParaBaseIndentCols,
					privateParaStartLineIdx >= 0 && privateParaStartLineIdx < lineIdx,
				);
			}
			return;
		}
		const inheritPrivatePara = !inOuterParagraph && (privateParaOpen || privateParaChunks.length > 0);
		let overrideQuoteDepth: number | undefined;
		let overrideBaseIndentCols: number | undefined;
		if (inheritPrivatePara) {
			overrideQuoteDepth = privateParaStartQuoteDepth;
			overrideBaseIndentCols = privateParaBaseIndentCols;
		} else if (!inOuterParagraph) {
			const closeLine = lines[lineIdx] ?? '';
			const closeStrip = stripContainerPrefixes(closeLine);
			overrideQuoteDepth = closeStrip.quoteDepth;
			overrideBaseIndentCols = getPrivateContainerIndent(closeLine, closeStrip);
		}
		const isCloseLineContinuation =
			(inOuterParagraph && (lineBeganPrivate || outerParaLines.length > 1)) ||
			(inheritPrivatePara && privateParaStartLineIdx >= 0 && privateParaStartLineIdx < lineIdx);
		const paraIdx = ensureOuterParaIndex(
			lineIdx,
			false,
			overrideQuoteDepth,
			overrideBaseIndentCols,
			isCloseLineContinuation,
		);
		const hasTickAfterInPara =
			paraIdx.maxTickLine > lineIdx || (paraIdx.maxTickLine === lineIdx && paraIdx.maxTickCol >= closeAbsEndCol);
		if (!hasTickAfterInPara) {
			return;
		}
		if (privateHadDroppedUnmatchedTick || htmlPctTickAmbiguous) {
			failClosedAmbiguousPrivate = true;
			return;
		}
		const allSegments: PrivateParaChunk[] =
			cleanBefore.length > 0 ? [...privateParaChunks, cleanChunk] : privateParaChunks;
		if (
			allSegments.length > 0 &&
			privateConstructCrossesCloseWithBacktick(
				lines,
				allSegments,
				lineIdx,
				closeAbsEndCol,
				paraIdx,
				privateMode === 'obsidian',
			)
		) {
			failClosedAmbiguousPrivate = true;
			return;
		}
		const privateBeforeText =
			privateParaChunks.length > 0
				? `${privateParaChunks.map((c) => c.text).join('\n')}\n${cleanBefore}`
				: cleanBefore;
		if (!privateBeforeText.includes('`')) {
			return;
		}
		const beforeState = analyzePrivateBeforeClose(privateBeforeText);
		if (beforeState.hadUnmatched || beforeState.hadMultiline) {
			failClosedAmbiguousPrivate = true;
		}
	};

	for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
		const line = lines[lineIdx] ?? '';
		const wasOuterBeforeLine = privateMode === 'none';
		const prevInOuterParagraph: boolean = inOuterParagraph;
		const prevOuterParaStartQuoteDepth = outerParaStartQuoteDepth;
		const prevOuterParaBaseIndentCols = outerParaBaseIndentCols;
		const prevOuterParaLinesLen = outerParaLines.length;
		let outerParaStateReplaced = false;
		let isCurrentLineIndentedCode = false;
		let lineInOuterHtmlBlock = false;
		let lastClosedPrivateParaOpen = false;
		let lastClosedPrivateParaIsSyntheticHtmlOpener = false;
		let lastClosedPrivateParaLines: string[] = [];
		let lastClosedPrivateParaLastLineIdx = -1;
		let lastClosedPrivateParaStartLineIdx = -1;
		let lastClosedPrivateParaQuoteDepth = 0;
		let lastClosedPrivateParaBaseIndentCols = 0;
		let lastClosedPrivateInTable = false;
		let lastClosedPrivateTableQuoteDepth = 0;
		let lastClosedPrivateTableBaseIndentCols = 0;
		let lastClosedPrivateTableFrames: { quoteDepth: number; indentCols: number }[] = [];
		let lastClosedPrivateFootnoteBaseIndent = 0;
		let lastClosedPrivateFootnoteQuoteDepth = 0;
		let lastClosedPrivateStartedFootnoteNonPara = false;
		let lastClosedPrivateListStack: { quoteDepth: number; indentCols: number; emptyOnFirstLine: boolean }[] | null =
			null;
		let sourceLineInHtmlBlock = false;
		let sourceLineClosedParaBySetext = false;
		let lineClosedPrivateParaBySetext = false;
		let lineStartedPrivateFootnoteNonPara = false;
		let lineStartedOuterFootnoteNonPara = false;
		let startedPrivateFootnoteOnThisLine = false;
		let startedPrivateFootnoteQuoteDepth = 0;
		let startedPrivateFootnoteBaseIndent = 0;
		let startedPrivateHtmlOnThisLine = false;
		let startedPrivateTableOnThisLine = false;
		let startedOuterHtmlOnThisLine = false;
		let startedOuterHtmlFromFootnote = false;
		let startedOuterHtmlLineRest = '';
		const lineStrip = stripContainerPrefixes(line);
		if (
			lineStrip.exceededContainerDepth ||
			outerListStack.length > MAX_CONTAINER_NESTING_DEPTH ||
			privateListStack.length > MAX_CONTAINER_NESTING_DEPTH
		) {
			return { text: content, count: 0, unclosed: true };
		}
		let sourceContainerIndentBeforeLine = 0;
		if (privateMode === 'none') {
			const outerFenceContinues =
				fence !== null &&
				(() => {
					const fp = measureFenceContainerPrefix(line, fence.quoteDepth);
					const exitedQ = fence.quoteDepth > 0 && fp.quoteDepth < fence.quoteDepth;
					const exitedL = fence.listIndentCols > 0 && fp.hasContent && fp.indentCols < fence.listIndentCols;
					return (
						!exitedQ &&
						!exitedL &&
						!hasExitedStoredHtmlListFrames(line, outerFenceFrames, fence.quoteDepth)
					);
				})();
			if (outerFenceContinues) {
				sourceContainerParaOpen = false;
				sourceContainerParaLines = [];
				lastSourceParaLineIdx = -1;
				sourceContainerParaStartLineIdx = -1;
				sourceContainerParaIsSyntheticHtmlOpener = false;
				sourceInGfmTable = false;
				sourceTableFrames = [];
				pendingOuterSynCloseAmbiguity = false;
			} else if (isMarkdownBlank(line)) {
				sourceContainerParaOpen = false;
				sourceContainerParaLines = [];
				lastSourceParaLineIdx = -1;
				sourceContainerParaStartLineIdx = -1;
				sourceContainerParaIsSyntheticHtmlOpener = false;
				sourceInGfmTable = false;
				sourceTableFrames = [];
				pendingOuterSynCloseAmbiguity = false;
				if (sourceHtmlBlockType === 6 || sourceHtmlBlockType === 7 || sourceHtmlBlockQuoteDepth > 0) {
					sourceHtmlBlockType = 0;
					sourceHtmlBlockQuoteDepth = 0;
					sourceHtmlBlockListIndent = 0;
					sourceHtmlBlockListFrames = [];
				}
				while (sourceContainerListStack.length > 0) {
					const top = sourceContainerListStack[sourceContainerListStack.length - 1];
					if (!top) break;
					if (top.quoteDepth > 0 || top.emptyOnFirstLine) {
						sourceContainerListStack.pop();
					} else {
						break;
					}
				}
				if (sourceContainerFootnoteBaseIndent > 0 && sourceContainerFootnoteQuoteDepth > 0) {
					sourceContainerFootnoteBaseIndent = 0;
				}
			} else {
				const computeSourceBaseBeforeLine = (): number =>
					findEnclosingContainerIndent(
						sourceContainerListStack,
						sourceContainerFootnoteQuoteDepth,
						sourceContainerFootnoteBaseIndent,
						line,
						lineStrip.quoteDepth,
					);
				if (sourceHtmlBlockType !== 0) {
					const shbPre = measureFenceContainerPrefix(line, sourceHtmlBlockQuoteDepth);
					if (
						hasExitedStoredHtmlListFrames(line, sourceHtmlBlockListFrames, sourceHtmlBlockQuoteDepth) ||
						shbPre.quoteDepth < sourceHtmlBlockQuoteDepth ||
						(shbPre.hasContent && shbPre.indentCols < sourceHtmlBlockListIndent) ||
						((sourceHtmlBlockType === 6 || sourceHtmlBlockType === 7) && !shbPre.hasContent)
					) {
						sourceHtmlBlockType = 0;
						sourceHtmlBlockQuoteDepth = 0;
						sourceHtmlBlockListIndent = 0;
						sourceHtmlBlockListFrames = [];
					} else {
						sourceLineInHtmlBlock = true;
						sourceContainerParaOpen = false;
						sourceContainerParaLines = [];
						lastSourceParaLineIdx = -1;
						sourceContainerParaStartLineIdx = -1;
						sourceContainerParaIsSyntheticHtmlOpener = false;
						sourceInGfmTable = false;
						sourceTableFrames = [];
						pendingOuterSynCloseAmbiguity = false;
						const srcHtmlFnExited = hasFootnoteExited(
							sourceContainerListStack,
							sourceContainerFootnoteQuoteDepth,
							sourceContainerFootnoteBaseIndent,
							line,
						);
						pruneExitedListStack(
							sourceContainerListStack,
							line,
							true,
							sourceContainerFootnoteQuoteDepth,
							sourceContainerFootnoteBaseIndent,
						);
						if (srcHtmlFnExited) {
							sourceContainerFootnoteBaseIndent = 0;
						}
						sourceContainerIndentBeforeLine = computeSourceBaseBeforeLine();
						if (
							(sourceHtmlBlockType === 1 ||
								sourceHtmlBlockType === 2 ||
								sourceHtmlBlockType === 3 ||
								sourceHtmlBlockType === 4 ||
								sourceHtmlBlockType === 5) &&
							matchesHtmlBlockEndCondition(sourceHtmlBlockType, shbPre.rest)
						) {
							sourceHtmlBlockType = 0;
							sourceHtmlBlockQuoteDepth = 0;
							sourceHtmlBlockListIndent = 0;
							sourceHtmlBlockListFrames = [];
						}
					}
				}
				if (!sourceLineInHtmlBlock) {
					if (sourceInGfmTable) {
						const stPre = measureFenceContainerPrefix(line, sourceTableQuoteDepth);
						const exitedSourceTable =
							hasExitedStoredHtmlListFrames(line, sourceTableFrames, sourceTableQuoteDepth) ||
							!stPre.hasContent ||
							stPre.quoteDepth < sourceTableQuoteDepth ||
							stPre.indentCols < sourceTableBaseIndentCols ||
							stPre.indentCols >= sourceTableBaseIndentCols + 4 ||
							stPre.rest.startsWith('>') ||
							ATX_HEADING_RE.test(stPre.rest) ||
							THEMATIC_BREAK_RE.test(stPre.rest) ||
							/^(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/.test(stPre.rest) ||
							FOOTNOTE_DEF_START_RE.test(stPre.rest) ||
							isHtmlInterruptingBlock(stPre.rest) ||
							isStandaloneType7HtmlTagLine(stPre.rest);
						if (exitedSourceTable) {
							sourceInGfmTable = false;
							sourceTableFrames = [];
						} else {
							sourceContainerParaOpen = false;
							sourceContainerParaLines = [];
							lastSourceParaLineIdx = -1;
							sourceContainerParaStartLineIdx = -1;
							sourceContainerParaIsSyntheticHtmlOpener = false;
							pendingOuterSynCloseAmbiguity = false;
							sourceContainerIndentBeforeLine = computeSourceBaseBeforeLine();
						}
					}
					if (!sourceInGfmTable) {
						if (sourceContainerParaOpen && sourceContainerParaIsSyntheticHtmlOpener) {
							if (
								matchesSyntheticHtmlAmbiguityLine(
									line,
									sourceContainerParaQuoteDepth,
									sourceContainerParaBaseIndentCols,
									lineStrip,
								)
							) {
								failClosedAmbiguousPrivate = true;
							}
							sourceContainerParaIsSyntheticHtmlOpener = false;
						}
						if (pendingOuterSynCloseAmbiguity) {
							if (
								matchesSyntheticHtmlAmbiguityLine(
									line,
									pendingOuterSynCloseQuoteDepth,
									pendingOuterSynCloseBaseIndentCols,
									lineStrip,
								)
							) {
								failClosedAmbiguousPrivate = true;
							}
							pendingOuterSynCloseAmbiguity = false;
						}
						const sourceEnclosingCtx: EnclosingContainerCtx = {
							stack: sourceContainerListStack,
							footnoteQuoteDepth: sourceContainerFootnoteQuoteDepth,
							footnoteBaseIndent: sourceContainerFootnoteBaseIndent,
						};
						const spPre = sourceContainerParaOpen
							? measureFenceContainerPrefix(line, sourceContainerParaQuoteDepth)
							: null;
						const spOverflow =
							spPre !== null &&
							hasLeadingQuoteIndentOverflow(line, sourceContainerParaQuoteDepth, sourceEnclosingCtx);
						const isSourceSetextCandidate =
							sourceContainerParaOpen &&
							spPre !== null &&
							!spOverflow &&
							spPre.quoteDepth === sourceContainerParaQuoteDepth &&
							spPre.indentCols >= sourceContainerParaBaseIndentCols &&
							spPre.indentCols <= sourceContainerParaBaseIndentCols + 3 &&
							SETEXT_UNDERLINE_RE.test(spPre.rest);
						if (isSourceSetextCandidate && spPre !== null) {
							sourceContainerIndentBeforeLine = computeSourceBaseBeforeLine();
							const srcRem =
								sourceContainerParaLines.length === 0
									? ''
									: stripLeadingLinkRefDefs(sourceContainerParaLines.join('\n'));
							if (srcRem.length === 0) {
								everOpenedContainerOrIndentedFence = true;
								sawUnmatchedOuterTickSinceBlankOrFence = true;
							}
							if (srcRem.length > 0 || THEMATIC_BREAK_RE.test(spPre.rest)) {
								sourceLineClosedParaBySetext = true;
								sourceContainerParaOpen = false;
								sourceContainerParaLines = [];
								lastSourceParaLineIdx = -1;
								sourceContainerParaStartLineIdx = -1;
								sourceContainerParaIsSyntheticHtmlOpener = false;
							} else if (/^-[ \t]*$/.test(spPre.rest)) {
								sourceContainerParaOpen = false;
								sourceContainerParaLines = [];
								lastSourceParaLineIdx = -1;
								sourceContainerParaStartLineIdx = -1;
								sourceContainerParaIsSyntheticHtmlOpener = false;
								sourceContainerListStack.push({
									quoteDepth: sourceContainerParaQuoteDepth,
									indentCols: spPre.indentCols + 2,
									emptyOnFirstLine: true,
								});
							} else {
								sourceContainerParaOpen = true;
								sourceContainerParaStartLineIdx = lineIdx;
								sourceContainerParaIsSyntheticHtmlOpener = false;
								sourceContainerParaLines = [trimStartSpacesAndTabs(spPre.rest)];
								lastSourceParaLineIdx = lineIdx;
							}
						} else if (
							sourceContainerParaOpen &&
							spPre !== null &&
							!isParagraphInterruptingLine(
								line,
								sourceContainerParaQuoteDepth,
								sourceContainerParaBaseIndentCols,
								false,
								sourceEnclosingCtx,
							)
						) {
							sourceContainerIndentBeforeLine = computeSourceBaseBeforeLine();
							const isSrcGfmDelimRow =
								!spOverflow &&
								spPre.quoteDepth === sourceContainerParaQuoteDepth &&
								spPre.indentCols >= sourceContainerParaBaseIndentCols &&
								spPre.indentCols <= sourceContainerParaBaseIndentCols + 3 &&
								GFM_TABLE_DELIM_RE.test(spPre.rest) &&
								(spPre.rest.includes('|') || spPre.rest.includes(':'));
							const prevSrcHeader =
								sourceContainerParaLines[sourceContainerParaLines.length - 1] ?? '';
							const isSrcTableStart =
								isSrcGfmDelimRow &&
								countGfmTableCells(prevSrcHeader) > 0 &&
								countGfmTableCells(prevSrcHeader) === countGfmTableCells(spPre.rest);
							if (isSrcTableStart) {
								sourceInGfmTable = true;
								sourceTableQuoteDepth = sourceContainerParaQuoteDepth;
								sourceTableBaseIndentCols = sourceContainerParaBaseIndentCols;
								sourceTableFrames = snapshotHtmlBlockContainerFrames(
									sourceContainerListStack,
									sourceContainerFootnoteQuoteDepth,
									sourceContainerFootnoteBaseIndent,
								);
								sourceContainerParaOpen = false;
								sourceContainerParaLines = [];
								lastSourceParaLineIdx = -1;
								sourceContainerParaStartLineIdx = -1;
								sourceContainerParaIsSyntheticHtmlOpener = false;
							} else {
								sourceContainerParaLines.push(trimStartSpacesAndTabs(spPre.rest));
								lastSourceParaLineIdx = lineIdx;
							}
						} else {
							sourceContainerParaOpen = false;
							sourceContainerParaLines = [];
							lastSourceParaLineIdx = -1;
							sourceContainerParaStartLineIdx = -1;
							sourceContainerParaIsSyntheticHtmlOpener = false;
							const srcFnExited = hasFootnoteExited(
								sourceContainerListStack,
								sourceContainerFootnoteQuoteDepth,
								sourceContainerFootnoteBaseIndent,
								line,
							);
							pruneExitedListStack(
								sourceContainerListStack,
								line,
								true,
								sourceContainerFootnoteQuoteDepth,
								sourceContainerFootnoteBaseIndent,
							);
							if (isMarkdownBlank(lineStrip.rest) && !lineStrip.hasListMarker) {
								while (sourceContainerListStack.length > 0) {
									const top = sourceContainerListStack[sourceContainerListStack.length - 1];
									if (!top) break;
									if (
										top.quoteDepth > lineStrip.quoteDepth ||
										(top.quoteDepth === lineStrip.quoteDepth && top.emptyOnFirstLine)
									) {
										sourceContainerListStack.pop();
									} else {
										break;
									}
								}
								if (
									srcFnExited ||
									(sourceContainerFootnoteBaseIndent > 0 &&
										sourceContainerFootnoteQuoteDepth > lineStrip.quoteDepth)
								) {
									sourceContainerFootnoteBaseIndent = 0;
								}
								sourceContainerIndentBeforeLine = computeSourceBaseBeforeLine();
							} else {
								if (srcFnExited) {
									sourceContainerFootnoteBaseIndent = 0;
								}
								sourceContainerIndentBeforeLine = computeSourceBaseBeforeLine();
								const srcLeadingOverflowBeforePush = hasLeadingQuoteIndentOverflow(line, lineStrip.quoteDepth, {
									stack: sourceContainerListStack,
									footnoteQuoteDepth: sourceContainerFootnoteQuoteDepth,
									footnoteBaseIndent: sourceContainerFootnoteBaseIndent,
								});
								if (lineStrip.hasListMarker) {
									if (isMarkdownBlank(lineStrip.rest)) {
										if (!srcLeadingOverflowBeforePush && lineStrip.listFrames.length > 0) {
											let lastCheckedQ = -1;
											for (let fi = 0; fi < lineStrip.listFrames.length; fi += 1) {
												const fr = lineStrip.listFrames[fi];
												if (!fr) continue;
												if (fr.quoteDepth !== lastCheckedQ) {
													lastCheckedQ = fr.quoteDepth;
													const base = findEnclosingContainerIndent(
														sourceContainerListStack,
														sourceContainerFootnoteQuoteDepth,
														sourceContainerFootnoteBaseIndent,
														line,
														fr.quoteDepth,
													);
													if (fr.preCols > base + 3) {
														break;
													}
												}
												if (
													fi < lineStrip.listFrames.length - 1 ||
													lineStrip.hasInlineContainerOverflow ||
													fr.quoteDepth < lineStrip.quoteDepth
												) {
													const top = sourceContainerListStack[sourceContainerListStack.length - 1];
													if (!top || top.quoteDepth !== fr.quoteDepth || top.indentCols !== fr.indentCols) {
														sourceContainerListStack.push({
															quoteDepth: fr.quoteDepth,
															indentCols: fr.indentCols,
															emptyOnFirstLine: false,
														});
													}
												} else {
													sourceContainerListStack.push({
														quoteDepth: fr.quoteDepth,
														indentCols: fr.emptyIndentCols,
														emptyOnFirstLine: true,
													});
												}
											}
										}
									} else {
										pushStripListFrames(
											sourceContainerListStack,
											line,
											lineStrip,
											sourceContainerFootnoteQuoteDepth,
											sourceContainerFootnoteBaseIndent,
										);
									}
								}
								const curSourceListIndent =
									sourceContainerListStack.length > 0 &&
									sourceContainerListStack[sourceContainerListStack.length - 1]?.quoteDepth ===
										lineStrip.quoteDepth
										? (sourceContainerListStack[sourceContainerListStack.length - 1]?.indentCols ?? 0)
										: 0;
								const curSourceBase =
									sourceContainerFootnoteBaseIndent > 0 &&
									lineStrip.quoteDepth === sourceContainerFootnoteQuoteDepth
										? Math.max(curSourceListIndent, sourceContainerFootnoteBaseIndent)
										: curSourceListIndent;
								const srcCtxAfterPush: EnclosingContainerCtx = {
									stack: sourceContainerListStack,
									footnoteQuoteDepth: sourceContainerFootnoteQuoteDepth,
									footnoteBaseIndent: sourceContainerFootnoteBaseIndent,
								};
								const srcLineQuoteOverflow = isQuoteOverflowInCtx(line, lineStrip, srcCtxAfterPush);
								const isBareEmptyInSource =
									!srcLineQuoteOverflow &&
									/^(?:[-*+]|\d{1,9}[.)])$/.test(lineStrip.rest) &&
									lineStrip.indentCols <= curSourceBase + 3;
								if (isBareEmptyInSource) {
									sourceContainerListStack.push({
										quoteDepth: lineStrip.quoteDepth,
										indentCols: lineStrip.indentCols + lineStrip.rest.length + 1,
										emptyOnFirstLine: true,
									});
								} else if (!isMarkdownBlank(lineStrip.rest)) {
									const srcFnMatch =
										!srcLineQuoteOverflow &&
										lineStrip.indentCols <= curSourceBase + 3
											? FOOTNOTE_DEF_START_RE.exec(lineStrip.rest)
											: null;
									if (srcFnMatch) {
										const srcFnRest = lineStrip.rest.slice(srcFnMatch[0].length);
										const srcFnInner = stripContainerPrefixes(srcFnRest);
										if (srcFnInner.exceededContainerDepth) {
											return { text: content, count: 0, unclosed: true };
										}
										const srcFnLeaf = srcFnInner.rest;
										if (sourceContainerFootnoteBaseIndent > 0 || FOOTNOTE_DEF_START_RE.test(srcFnLeaf)) {
											failClosedAmbiguousPrivate = true;
										}
										const srcFnHasOverflow =
											srcFnInner.hasQuoteIndentOverflow || srcFnInner.hasInlineContainerOverflow;
										sourceContainerFootnoteQuoteDepth = lineStrip.quoteDepth;
										sourceContainerFootnoteBaseIndent = curSourceBase + 4;
										const fnLeafQuoteDepth = lineStrip.quoteDepth + srcFnInner.quoteDepth;
										let fnLeafBaseIndent =
											srcFnInner.quoteDepth > 0 ? 0 : sourceContainerFootnoteBaseIndent;
										const srcFnLeadingOverflow = hasLeadingQuoteIndentOverflow(
											srcFnRest,
											srcFnInner.quoteDepth,
											{ stack: [], footnoteQuoteDepth: 0, footnoteBaseIndent: 0 },
										);
										if (srcFnInner.hasListMarker && !srcFnLeadingOverflow) {
											const fnIsTrailingEmpty = isMarkdownBlank(srcFnLeaf);
											const frames = srcFnInner.listFrames;
											let lastCheckedQ = -1;
											for (let fi = 0; fi < frames.length; fi += 1) {
												const frame = frames[fi];
												if (!frame) continue;
												if (frame.quoteDepth !== lastCheckedQ) {
													lastCheckedQ = frame.quoteDepth;
													if (frame.preCols > 3) {
														break;
													}
												}
												const absQuoteDepth = lineStrip.quoteDepth + frame.quoteDepth;
												const isLastEmpty =
													fnIsTrailingEmpty &&
													fi === frames.length - 1 &&
													!srcFnInner.hasInlineContainerOverflow &&
													frame.quoteDepth === srcFnInner.quoteDepth;
												const frameCols = isLastEmpty ? frame.emptyIndentCols : frame.indentCols;
												const absIndentCols =
													frame.quoteDepth === 0
														? sourceContainerFootnoteBaseIndent + frameCols
														: frameCols;
												const topAfter =
													sourceContainerListStack[sourceContainerListStack.length - 1];
												if (
													isLastEmpty ||
													!topAfter ||
													topAfter.quoteDepth !== absQuoteDepth ||
													topAfter.indentCols !== absIndentCols
												) {
													sourceContainerListStack.push({
														quoteDepth: absQuoteDepth,
														indentCols: absIndentCols,
														emptyOnFirstLine: isLastEmpty,
													});
												}
												if (absQuoteDepth === fnLeafQuoteDepth) {
													fnLeafBaseIndent = Math.max(fnLeafBaseIndent, absIndentCols);
												}
											}
										}
										const srcFnRelBase =
											srcFnInner.quoteDepth === 0
												? fnLeafBaseIndent - sourceContainerFootnoteBaseIndent
												: fnLeafBaseIndent;
										const srcFnLeafIsIndentedCode =
											!isMarkdownBlank(srcFnLeaf) && srcFnInner.indentCols >= srcFnRelBase + 4;
										const srcFnNonBlockLeaf = srcFnHasOverflow || srcFnLeafIsIndentedCode;
										const srcFnHtmlType = !srcFnNonBlockLeaf
											? matchRawHtmlBlockStartSyntax(srcFnLeaf, false)
											: 0;
										const srcFnIsBareEmptyList =
											!srcFnNonBlockLeaf && /^(?:[-*+]|\d{1,9}[.)])$/.test(srcFnLeaf);
										if (srcFnIsBareEmptyList) {
											const absIndentCols =
												srcFnInner.quoteDepth === 0
													? sourceContainerFootnoteBaseIndent +
														srcFnInner.indentCols +
														srcFnLeaf.length +
														1
													: srcFnInner.indentCols + srcFnLeaf.length + 1;
											sourceContainerListStack.push({
												quoteDepth: fnLeafQuoteDepth,
												indentCols: absIndentCols,
												emptyOnFirstLine: true,
											});
											fnLeafBaseIndent = Math.max(fnLeafBaseIndent, absIndentCols);
										}
										if (srcFnHtmlType !== 0) {
											sourceLineInHtmlBlock = true;
											if (
												!(
													(srcFnHtmlType === 1 ||
														srcFnHtmlType === 2 ||
														srcFnHtmlType === 3 ||
														srcFnHtmlType === 4 ||
														srcFnHtmlType === 5) &&
													matchesHtmlBlockEndCondition(srcFnHtmlType, srcFnLeaf)
												)
											) {
												sourceHtmlBlockType = srcFnHtmlType;
												sourceHtmlBlockQuoteDepth = fnLeafQuoteDepth;
												sourceHtmlBlockListIndent = fnLeafBaseIndent;
												sourceHtmlBlockListFrames = snapshotHtmlBlockContainerFrames(
													sourceContainerListStack,
													sourceContainerFootnoteQuoteDepth,
													sourceContainerFootnoteBaseIndent,
												);
											}
										} else if (
											!srcFnNonBlockLeaf &&
											!isMarkdownBlank(srcFnLeaf) &&
											!ATX_HEADING_RE.test(srcFnLeaf) &&
											!THEMATIC_BREAK_RE.test(srcFnLeaf) &&
											!srcFnIsBareEmptyList &&
											detectOpeningFence(srcFnRest, true) === null
										) {
											const synFn = HTML_OPEN_RE.test(srcFnLeaf) || HTML_CLOSE_START_RE.test(srcFnLeaf);
											sourceContainerParaOpen = true;
											sourceContainerParaQuoteDepth = fnLeafQuoteDepth;
											sourceContainerParaBaseIndentCols = fnLeafBaseIndent;
											sourceContainerParaStartLineIdx = lineIdx;
											sourceContainerParaIsSyntheticHtmlOpener = synFn;
											sourceContainerParaLines = synFn ? [] : [trimStartSpacesAndTabs(srcFnLeaf)];
											lastSourceParaLineIdx = synFn ? -1 : lineIdx;
										}
									} else if (
										!srcLineQuoteOverflow &&
										lineStrip.indentCols < curSourceBase + 4 &&
										!ATX_HEADING_RE.test(lineStrip.rest) &&
										!THEMATIC_BREAK_RE.test(lineStrip.rest) &&
										detectOpeningFence(line, false, curSourceBase) === null
									) {
										const shType = matchRawHtmlBlockStartSyntax(lineStrip.rest, false);
										if (shType !== 0) {
											sourceLineInHtmlBlock = true;
											if (
												!(
													(shType === 1 ||
														shType === 2 ||
														shType === 3 ||
														shType === 4 ||
														shType === 5) &&
													matchesHtmlBlockEndCondition(shType, lineStrip.rest)
												)
											) {
												sourceHtmlBlockType = shType;
												sourceHtmlBlockQuoteDepth = lineStrip.quoteDepth;
												sourceHtmlBlockListIndent = curSourceBase;
												sourceHtmlBlockListFrames = snapshotHtmlBlockContainerFrames(
													sourceContainerListStack,
													sourceContainerFootnoteQuoteDepth,
													sourceContainerFootnoteBaseIndent,
												);
											}
										} else {
											const synHtml =
												HTML_OPEN_RE.test(lineStrip.rest) || HTML_CLOSE_START_RE.test(lineStrip.rest);
											sourceContainerParaOpen = true;
											sourceContainerParaQuoteDepth = lineStrip.quoteDepth;
											sourceContainerParaBaseIndentCols = curSourceBase;
											sourceContainerParaStartLineIdx = lineIdx;
											sourceContainerParaIsSyntheticHtmlOpener = synHtml;
											sourceContainerParaLines = synHtml ? [] : [trimStartSpacesAndTabs(lineStrip.rest)];
											lastSourceParaLineIdx = synHtml ? -1 : lineIdx;
										}
									}
								}
							}
						}
					}
				}
			}
		}
		const activeFnBase = privateMode === 'none' ? outerFootnoteBaseIndent : privateFootnoteBaseIndent;
		const activeFnQuote = privateMode === 'none' ? outerFootnoteQuoteDepth : privateFootnoteQuoteDepth;
		const activeStackForLine = privateMode === 'none' ? outerListStack : privateListStack;
		const outerEnclosingIndentBeforeLine =
			privateMode === 'none'
				? findEnclosingContainerIndent(
						outerListStack,
						outerFootnoteQuoteDepth,
						outerFootnoteBaseIndent,
						line,
						lineStrip.quoteDepth,
					)
				: 0;
		const firstFrameAtLineDepth = lineStrip.listFrames.find((f) => f.quoteDepth === lineStrip.quoteDepth);
		const linePreMarkerIndentCols =
			firstFrameAtLineDepth !== undefined ? firstFrameAtLineDepth.preCols : lineStrip.indentCols;
		const enclosingActive = findEnclosingContainerIndent(
			activeStackForLine,
			activeFnQuote,
			activeFnBase,
			line,
			lineStrip.quoteDepth,
		);
		const lineActiveListIndent =
			lineStrip.hasListMarker && linePreMarkerIndentCols <= enclosingActive + 3
				? lineStrip.indentCols
				: enclosingActive;
		const sourceContainerIndent =
			privateMode === 'none'
				? findEnclosingContainerIndent(
						sourceContainerListStack,
						sourceContainerFootnoteQuoteDepth,
						sourceContainerFootnoteBaseIndent,
						line,
						lineStrip.quoteDepth,
					)
				: 0;
		if (
			privateMode === 'none' &&
			!isMarkdownBlank(line) &&
			sourceContainerIndentBeforeLine > outerEnclosingIndentBeforeLine &&
			linePreMarkerIndentCols >= outerEnclosingIndentBeforeLine + 4 &&
			linePreMarkerIndentCols <= sourceContainerIndentBeforeLine + 3 &&
			(hasAnyPrivateMarker(line) ||
				detectOpeningFence(line, true) !== null ||
				matchRawHtmlBlockStartSyntax(lineStrip.rest, false) !== 0)
		) {
			failClosedAmbiguousPrivate = true;
		}
		const activeCtx: EnclosingContainerCtx = {
			stack: activeStackForLine,
			footnoteQuoteDepth: activeFnQuote,
			footnoteBaseIndent: activeFnBase,
		};
		const lineHasActiveQuoteOverflow = isQuoteOverflowInCtx(line, lineStrip, activeCtx);
		const htmlMarkerBaseIndent = Math.max(lineActiveListIndent, sourceContainerIndent);
		const lineStartsWithPrivateHtmlMarker =
			!lineHasActiveQuoteOverflow &&
			lineStrip.indentCols <= htmlMarkerBaseIndent + 3 &&
			(HTML_OPEN_RE.test(lineStrip.rest) || HTML_CLOSE_START_RE.test(lineStrip.rest));
		let lineStartsWithPrivateHtmlInFootnote = false;
		if (!lineHasActiveQuoteOverflow && lineStrip.indentCols <= htmlMarkerBaseIndent + 3) {
			const fnLineMatch = FOOTNOTE_DEF_START_RE.exec(lineStrip.rest);
			if (fnLineMatch) {
				const fnInner = stripContainerPrefixes(lineStrip.rest.slice(fnLineMatch[0].length));
				let fnRelBase = 0;
				let lastQ = -1;
				for (const f of fnInner.listFrames) {
					if (f.quoteDepth !== lastQ) {
						lastQ = f.quoteDepth;
						if (f.preCols > 3) {
							break;
						}
					}
					if (f.quoteDepth === fnInner.quoteDepth) {
						fnRelBase = f.indentCols;
					}
				}
				if (
					!fnInner.hasQuoteIndentOverflow &&
					!fnInner.hasInlineContainerOverflow &&
					fnInner.indentCols <= fnRelBase + 3 &&
					(HTML_OPEN_RE.test(fnInner.rest) || HTML_CLOSE_START_RE.test(fnInner.rest))
				) {
					lineStartsWithPrivateHtmlInFootnote = true;
				}
			}
		}
		const lineStartsSyntheticHtmlMarker = lineStartsWithPrivateHtmlMarker || lineStartsWithPrivateHtmlInFootnote;
		if (privateMode !== 'none') {
			let endedType67InPrivate = false;
			if (activeOuterHtmlBlockType !== 0) {
				const hbPrefix = measureFenceContainerPrefix(line, activeOuterHtmlBlockQuoteDepth);
				const exitedHtmlContainer =
					hasExitedStoredHtmlListFrames(line, activeOuterHtmlBlockListFrames, activeOuterHtmlBlockQuoteDepth) ||
					hbPrefix.quoteDepth < activeOuterHtmlBlockQuoteDepth ||
					(hbPrefix.hasContent && hbPrefix.indentCols < activeOuterHtmlBlockListIndent);
				if (exitedHtmlContainer) {
					failClosedAmbiguousPrivate = true;
					activeOuterHtmlBlockType = 0;
					activeOuterHtmlBlockListIndent = 0;
					activeOuterHtmlBlockListFrames = [];
				} else if ((activeOuterHtmlBlockType === 6 || activeOuterHtmlBlockType === 7) && !hbPrefix.hasContent) {
					activeOuterHtmlBlockType = 0;
					activeOuterHtmlBlockListIndent = 0;
					activeOuterHtmlBlockListFrames = [];
					everOpenedContainerOrIndentedFence = true;
					pendingOuterType67Desync = true;
					endedType67InPrivate = true;
				}
			}
			lineInOuterHtmlBlock = activeOuterHtmlBlockType !== 0;
			if (privateInnerFence === null && activePrivateHtmlBlockType !== 0) {
				const phbPrefix = measureFenceContainerPrefix(line, activePrivateHtmlBlockQuoteDepth);
				const exitedStoredFrame = hasExitedStoredHtmlListFrames(
					line,
					activePrivateHtmlBlockListFrames,
					activePrivateHtmlBlockQuoteDepth,
				);
				const exitedPrivateHtml =
					exitedStoredFrame ||
					phbPrefix.quoteDepth < activePrivateHtmlBlockQuoteDepth ||
					(phbPrefix.hasContent && phbPrefix.indentCols < activePrivateHtmlBlockListIndent);
				if (exitedPrivateHtml) {
					activePrivateHtmlBlockType = 0;
					activePrivateHtmlBlockListIndent = 0;
					activePrivateHtmlBlockListFrames = [];
				} else if ((activePrivateHtmlBlockType === 6 || activePrivateHtmlBlockType === 7) && !phbPrefix.hasContent) {
					activePrivateHtmlBlockType = 0;
					activePrivateHtmlBlockListIndent = 0;
					activePrivateHtmlBlockListFrames = [];
				}
			}
			let justClosedPrivateInnerFence = false;
			let justClosedPrivatePseudoFence = false;
			if (privateInnerFence !== null) {
				const containerPrefix = measureFenceContainerPrefix(line, privateInnerFence.quoteDepth);
				const exitedQuote =
					privateInnerFence.quoteDepth > 0 && containerPrefix.quoteDepth < privateInnerFence.quoteDepth;
				const exitedList =
					privateInnerFence.listIndentCols > 0 &&
					containerPrefix.hasContent &&
					containerPrefix.indentCols < privateInnerFence.listIndentCols;
				const isBlankInPrivatePara =
					isMarkdownBlank(line) ||
					(privateParaOpen && !measureFenceContainerPrefix(line, privateParaStartQuoteDepth).hasContent);
				let resetOuterAfterPrivateFence = true;
				if (
					privateInnerFenceIsPseudoInPara &&
					privateParaOpen &&
					!isBlankInPrivatePara &&
					isParagraphInterruptingLine(line, privateParaStartQuoteDepth, privateParaBaseIndentCols, false, {
						stack: privateListStack,
						footnoteQuoteDepth: privateFootnoteQuoteDepth,
						footnoteBaseIndent: privateFootnoteBaseIndent,
					})
				) {
					failClosedAmbiguousPrivate = true;
				}
				const exitedStoredFrame = hasExitedStoredHtmlListFrames(
					line,
					privateInnerFenceFrames,
					privateInnerFence.quoteDepth,
				);
				if (!privateInnerFenceIsPseudoInPara && (exitedQuote || exitedList || exitedStoredFrame)) {
					failClosedAmbiguousPrivate = true;
					privateInnerFence = detectOpeningFence(line, true);
					privateInnerFenceFrames = [];
					privateInnerFenceIsPseudoInPara = false;
					inPrivateGfmTable = false;
					privateTableFrames = [];
					inOuterGfmTable = false;
					outerTableFrames = [];
					privateFootnoteBaseIndent = 0;
					privateParaOpen = false;
					privateParaLines = [];
					lastPrivateParaLineIdx = -1;
					privateParaStartLineIdx = -1;
					privateParaStartQuoteDepth = 0;
					privateParaBaseIndentCols = 0;
					flushPrivateParaChunksBeforeDrop();
				} else if (isClosingFence(line, privateInnerFence)) {
					if (lineStrip.hasQuoteIndentOverflow || containerPrefix.hasQuoteIndentOverflow) {
						failClosedAmbiguousPrivate = true;
					}
					if (privateInnerFenceIsPseudoInPara && lineHasPseudoFenceParityToken(line)) {
						privateHadDroppedUnmatchedTick = true;
					}
					const wasPseudoFence = privateInnerFenceIsPseudoInPara;
					privateInnerFence = null;
					privateInnerFenceFrames = [];
					privateInnerFenceIsPseudoInPara = false;
					justClosedPrivateInnerFence = true;
					justClosedPrivatePseudoFence = wasPseudoFence;
					privateParaChunks = [];
					if (wasPseudoFence) {
						resetOuterAfterPrivateFence = false;
						if (privateParaOpen) {
							pushSourceLineToPrivatePara(lineIdx, false);
						}
					} else {
						privateParaOpen = false;
						privateParaLines = [];
						lastPrivateParaLineIdx = -1;
						privateParaStartLineIdx = -1;
						privateParaStartQuoteDepth = 0;
						privateParaBaseIndentCols = 0;
					}
					obsidianBlockHasContent = true;
				} else if (isBlankInPrivatePara) {
					if (privateInnerFenceIsPseudoInPara) {
						privateInnerFence = null;
						privateInnerFenceFrames = [];
						privateInnerFenceIsPseudoInPara = false;
						if (isMarkdownBlank(line)) {
							closeListAndFootnoteAboveQuoteDepth(privateListStack, 0, false);
						} else {
							updatePrivateListStackForLine(line, lineStrip);
						}
					}
					privateHadDroppedUnmatchedTick = false;
					inPrivateGfmTable = false;
					privateTableFrames = [];
					inOuterGfmTable = false;
					outerTableFrames = [];
					privateParaOpen = false;
					privateParaIsSyntheticHtmlOpener = false;
					privateParaLines = [];
					lastPrivateParaLineIdx = -1;
					privateParaStartLineIdx = -1;
					privateParaStartQuoteDepth = 0;
					privateParaBaseIndentCols = 0;
				} else if (privateInnerFenceIsPseudoInPara) {
					resetOuterAfterPrivateFence = false;
					if (lineHasPseudoFenceParityToken(line)) {
						privateHadDroppedUnmatchedTick = true;
					}
					if (privateParaOpen) {
						pushSourceLineToPrivatePara(lineIdx, false);
					}
				}
				if (resetOuterAfterPrivateFence) {
					outerParaIndexRef.current = null;
					outerParaHadMultilineSpan = false;
					sawUnmatchedOuterTickSinceBlankOrFence = false;
					inOuterParagraph = false;
					outerParaLines = [];
				}
			} else if (activeOuterHtmlBlockType !== 0 || activePrivateHtmlBlockType !== 0) {
				if (detectOpeningFence(line, true) !== null) {
					failClosedAmbiguousPrivate = true;
				}
				inPrivateGfmTable = false;
				privateTableFrames = [];
				inOuterGfmTable = false;
				outerTableFrames = [];
				privateParaOpen = false;
				privateParaIsSyntheticHtmlOpener = false;
				privateParaLines = [];
				lastPrivateParaLineIdx = -1;
				privateParaStartLineIdx = -1;
				privateParaStartQuoteDepth = 0;
				privateParaBaseIndentCols = 0;
			} else {
				const privEnclosingCtx: EnclosingContainerCtx = {
					stack: privateListStack,
					footnoteQuoteDepth: privateFootnoteQuoteDepth,
					footnoteBaseIndent: privateFootnoteBaseIndent,
				};
				const privParaCandidate = privateParaOpen && !isMarkdownBlank(line);
				const privInterruptsAnyIndent =
					privParaCandidate &&
					isParagraphInterruptingLine(
						line,
						privateParaStartQuoteDepth,
						privateParaBaseIndentCols,
						true,
						privEnclosingCtx,
					);
				const privInterruptsStrict =
					privParaCandidate &&
					isParagraphInterruptingLine(
						line,
						privateParaStartQuoteDepth,
						privateParaBaseIndentCols,
						false,
						privEnclosingCtx,
					);
				const isLazyContInPrivatePara = privParaCandidate && !privInterruptsAnyIndent;
				if (
					privateFootnoteBaseIndent > 0 &&
					!isMarkdownBlank(line) &&
					!isLazyContInPrivatePara &&
					hasFootnoteExited(privateListStack, privateFootnoteQuoteDepth, privateFootnoteBaseIndent, line)
				) {
					pruneExitedListStack(
						privateListStack,
						line,
						true,
						privateFootnoteQuoteDepth,
						privateFootnoteBaseIndent,
					);
					privateFootnoteBaseIndent = 0;
				}
				if (privateParaOpen && privateParaIsSyntheticHtmlOpener) {
					if (
						!isMarkdownBlank(line) &&
						matchesSyntheticHtmlAmbiguityLine(
							line,
							privateParaStartQuoteDepth,
							privateParaBaseIndentCols,
							lineStrip,
						)
					) {
						failClosedAmbiguousPrivate = true;
					}
					privateParaIsSyntheticHtmlOpener = false;
				}
				const hadPrivateParaBeforeFence = privateParaOpen;
				const privFenceContainerIndent = getPrivateContainerIndent(line, lineStrip);
				privateInnerFence = detectOpeningFence(line, true);
				if (privateInnerFence !== null) {
					if (lineStrip.hasQuoteIndentOverflow) {
						failClosedAmbiguousPrivate = true;
					}
					privateInnerFenceIsPseudoInPara = hadPrivateParaBeforeFence && !privInterruptsStrict;
					if (
						!privateInnerFenceIsPseudoInPara &&
						!isQuoteOverflowInCtx(line, lineStrip, {
							stack: privateListStack,
							footnoteQuoteDepth: privateFootnoteQuoteDepth,
							footnoteBaseIndent: privateFootnoteBaseIndent,
						}) &&
						lineStrip.indentCols <= privFenceContainerIndent + 3
					) {
						privateInnerFence.listIndentCols = privFenceContainerIndent;
					}
					if (!privateInnerFenceIsPseudoInPara) {
						updatePrivateListStackForLine(line, lineStrip);
						privateInnerFenceFrames = snapshotHtmlBlockContainerFrames(
							privateListStack,
							privateFootnoteQuoteDepth,
							privateFootnoteBaseIndent,
						);
					} else {
						privateInnerFenceFrames = [];
					}
					if (
						privateInnerFenceIsPseudoInPara &&
						(lineHasPseudoFenceParityToken(line) ||
							privateParaChunks.some((c) => lineHasPseudoFenceParityToken(c.text)))
					) {
						privateHadDroppedUnmatchedTick = true;
					}
					flushPrivateParaChunksBeforeDrop();
					inPrivateGfmTable = false;
					privateTableFrames = [];
					if (privateInnerFenceIsPseudoInPara) {
						pushSourceLineToPrivatePara(lineIdx, false);
					} else {
						privateParaOpen = false;
						privateParaLines = [];
						lastPrivateParaLineIdx = -1;
						privateParaStartLineIdx = -1;
						privateParaStartQuoteDepth = 0;
						privateParaBaseIndentCols = 0;
						outerParaIndexRef.current = null;
						outerParaHadMultilineSpan = false;
						sawUnmatchedOuterTickSinceBlankOrFence = false;
						inOuterParagraph = false;
						inOuterGfmTable = false;
						outerTableFrames = [];
						outerParaLines = [];
					}
				} else {
					if (isMarkdownBlank(line)) {
						inPrivateGfmTable = false;
						privateTableFrames = [];
						privateParaOpen = false;
						privateParaLines = [];
						lastPrivateParaLineIdx = -1;
						privateParaStartLineIdx = -1;
						privateParaStartQuoteDepth = 0;
						privateParaBaseIndentCols = 0;
						privateParaChunks = [];
						privateHadDroppedUnmatchedTick = false;
						closeListAndFootnoteAboveQuoteDepth(privateListStack, 0, false);
						outerParaIndexRef.current = null;
						outerParaHadMultilineSpan = false;
						sawUnmatchedOuterTickSinceBlankOrFence = false;
						inOuterParagraph = false;
						inOuterGfmTable = false;
						outerTableFrames = [];
						outerParaLines = [];
					} else if (privInterruptsAnyIndent) {
						const intPre = measureFenceContainerPrefix(line, privateParaStartQuoteDepth);
						const isPotentialLazyNonOneOrdered =
							intPre.quoteDepth === privateParaStartQuoteDepth &&
							privateParaBaseIndentCols > 0 &&
							intPre.indentCols < privateParaBaseIndentCols &&
							NON_ONE_ORDERED_MARKER_RE.test(intPre.rest);
						if (!isPotentialLazyNonOneOrdered) {
							const isSetextInterrupt =
								intPre.quoteDepth === privateParaStartQuoteDepth &&
								intPre.indentCols >= privateParaBaseIndentCols &&
								intPre.indentCols <= privateParaBaseIndentCols + 3 &&
								SETEXT_UNDERLINE_RE.test(intPre.rest);
							if (isSetextInterrupt) {
								const remainder =
									privateParaLines.length === 0 ? '' : stripLeadingLinkRefDefs(privateParaLines.join('\n'));
								if (remainder.length > 0 || THEMATIC_BREAK_RE.test(intPre.rest)) {
									lineClosedPrivateParaBySetext = true;
								}
							}
							flushPrivateParaChunksBeforeDrop();
							inPrivateGfmTable = false;
							privateTableFrames = [];
							privateParaOpen = false;
							privateParaLines = [];
							lastPrivateParaLineIdx = -1;
							privateParaStartLineIdx = -1;
							privateParaStartQuoteDepth = 0;
							privateParaBaseIndentCols = 0;
							outerParaIndexRef.current = null;
							outerParaHadMultilineSpan = false;
							sawUnmatchedOuterTickSinceBlankOrFence = false;
							inOuterParagraph = false;
							inOuterGfmTable = false;
							outerTableFrames = [];
							outerParaLines = [];
						} else {
							updatePrivateListStackForLine(line, lineStrip);
							privateParaBaseIndentCols = getPrivateContainerIndent(line, lineStrip);
							if (
								FOOTNOTE_DEF_START_RE.test(lineStrip.rest) ||
								matchRawHtmlBlockStartSyntax(lineStrip.rest, false) !== 0 ||
								ATX_HEADING_RE.test(lineStrip.rest) ||
								THEMATIC_BREAK_RE.test(lineStrip.rest) ||
								/^(?:[-*+]|\d{1,9}[.)])$/.test(lineStrip.rest) ||
								isMarkdownBlank(lineStrip.rest) ||
								lineStrip.indentCols >= privateParaBaseIndentCols + 4 ||
								lineStrip.rest.startsWith('[')
							) {
								failClosedAmbiguousPrivate = true;
							}
						}
					} else if (privateParaOpen) {
						const tblPre = measureFenceContainerPrefix(line, privateParaStartQuoteDepth);
						const isGfmDelimRow =
							!hasLeadingQuoteIndentOverflow(line, privateParaStartQuoteDepth, {
								stack: privateListStack,
								footnoteQuoteDepth: privateFootnoteQuoteDepth,
								footnoteBaseIndent: privateFootnoteBaseIndent,
							}) &&
							tblPre.quoteDepth === privateParaStartQuoteDepth &&
							tblPre.indentCols >= privateParaBaseIndentCols &&
							tblPre.indentCols <= privateParaBaseIndentCols + 3 &&
							GFM_TABLE_DELIM_RE.test(tblPre.rest) &&
							(tblPre.rest.includes('|') || tblPre.rest.includes(':'));
						if (isGfmDelimRow) {
							const lastChunk =
								privateParaChunks.length > 0 ? privateParaChunks[privateParaChunks.length - 1] : undefined;
							let prevHeaderText = '';
							let rawHeaderLine = '';
							if (lastChunk !== undefined) {
								rawHeaderLine = lines[lastChunk.lineIdx] ?? '';
								const qOff = lineOffsetAfterQuotes(rawHeaderLine, privateParaStartQuoteDepth);
								prevHeaderText =
									privateParaChunks.length === 1 && lastChunk.colOffset <= qOff
										? stripContainerPrefixes(rawHeaderLine).rest
										: lastChunk.text;
							} else if (lineIdx > 0) {
								rawHeaderLine = lines[lineIdx - 1] ?? '';
								prevHeaderText = stripContainerPrefixes(rawHeaderLine).rest;
							}
							const headerCells = countGfmTableCells(prevHeaderText);
							const rawHeaderCells = countGfmTableCells(stripContainerPrefixes(rawHeaderLine).rest);
							const delimCells = countGfmTableCells(tblPre.rest);
							if (headerCells > 0 && headerCells === delimCells && rawHeaderCells === delimCells) {
								if (privateParaChunks.some((c) => lineHasPseudoFenceParityToken(c.text))) {
									privateHadDroppedUnmatchedTick = true;
								}
								flushPrivateParaChunksBeforeDrop();
								privateTableQuoteDepth = privateParaStartQuoteDepth;
								privateTableBaseIndentCols = privateParaBaseIndentCols;
								privateTableFrames = snapshotHtmlBlockContainerFrames(
									privateListStack,
									privateFootnoteQuoteDepth,
									privateFootnoteBaseIndent,
								);
								privateParaOpen = false;
								privateParaLines = [];
								lastPrivateParaLineIdx = -1;
								privateParaStartLineIdx = -1;
								privateParaStartQuoteDepth = 0;
								privateParaBaseIndentCols = 0;
								inPrivateGfmTable = true;
								startedPrivateTableOnThisLine = true;
								outerParaIndexRef.current = null;
								outerParaHadMultilineSpan = false;
								sawUnmatchedOuterTickSinceBlankOrFence = false;
								inOuterParagraph = false;
								inOuterGfmTable = false;
								outerTableFrames = [];
								outerParaLines = [];
							}
						}
					}
					if (!isMarkdownBlank(line) && !privateParaOpen && !lineClosedPrivateParaBySetext && !startedPrivateTableOnThisLine) {
						updatePrivateListStackForLine(line, lineStrip);
					}
					if (
						!isMarkdownBlank(line) &&
						!lineClosedPrivateParaBySetext &&
						!(privateParaOpen && lineStrip.hasListMarker) &&
						!isQuoteOverflowInCtx(line, lineStrip, {
							stack: privateListStack,
							footnoteQuoteDepth: privateFootnoteQuoteDepth,
							footnoteBaseIndent: privateFootnoteBaseIndent,
						}) &&
						lineStrip.indentCols <= getPrivateContainerIndent(line, lineStrip) + 3
					) {
						const fnMatch = FOOTNOTE_DEF_START_RE.exec(lineStrip.rest);
						if (fnMatch) {
							const fnRest = lineStrip.rest.slice(fnMatch[0].length);
							const fnInnerStrip = stripContainerPrefixes(fnRest);
							if (fnInnerStrip.exceededContainerDepth) {
								return { text: content, count: 0, unclosed: true };
							}
							if (
								detectOpeningFence(fnRest, true) !== null ||
								FOOTNOTE_DEF_START_RE.test(fnInnerStrip.rest)
							) {
								failClosedAmbiguousPrivate = true;
							}
							const fnInnerHasOverflow =
								fnInnerStrip.hasQuoteIndentOverflow || fnInnerStrip.hasInlineContainerOverflow;
							flushPrivateParaChunksBeforeDrop();
							privateParaOpen = false;
							privateParaLines = [];
							lastPrivateParaLineIdx = -1;
							privateParaStartLineIdx = -1;
							privateParaStartQuoteDepth = 0;
							privateParaBaseIndentCols = 0;
							if (privateFootnoteBaseIndent > 0) {
								failClosedAmbiguousPrivate = true;
							}
							privateFootnoteBaseIndent = getPrivateContainerIndent(line, lineStrip) + 4;
							privateFootnoteQuoteDepth = lineStrip.quoteDepth;
							const fnLeafQuoteDepth = lineStrip.quoteDepth + fnInnerStrip.quoteDepth;
							let fnLeafBaseIndent = fnInnerStrip.quoteDepth > 0 ? 0 : privateFootnoteBaseIndent;
							const fnInnerLeadingOverflow = hasLeadingQuoteIndentOverflow(
								fnRest,
								fnInnerStrip.quoteDepth,
								{ stack: [], footnoteQuoteDepth: 0, footnoteBaseIndent: 0 },
							);
							if (fnInnerStrip.hasListMarker && !fnInnerLeadingOverflow) {
								const fnIsTrailingEmpty = isMarkdownBlank(fnInnerStrip.rest);
								const frames = fnInnerStrip.listFrames;
								let lastCheckedQ = -1;
								for (let fi = 0; fi < frames.length; fi += 1) {
									const frame = frames[fi];
									if (!frame) continue;
									if (frame.quoteDepth !== lastCheckedQ) {
										lastCheckedQ = frame.quoteDepth;
										if (frame.preCols > 3) {
											break;
										}
									}
									const absQuoteDepth = lineStrip.quoteDepth + frame.quoteDepth;
									const isLastEmpty =
										fnIsTrailingEmpty &&
										fi === frames.length - 1 &&
										!fnInnerStrip.hasInlineContainerOverflow &&
										frame.quoteDepth === fnInnerStrip.quoteDepth;
									const frameCols = isLastEmpty ? frame.emptyIndentCols : frame.indentCols;
									const absIndentCols =
										frame.quoteDepth === 0 ? privateFootnoteBaseIndent + frameCols : frameCols;
									const topAfter = privateListStack[privateListStack.length - 1];
									if (
										isLastEmpty ||
										!topAfter ||
										topAfter.quoteDepth !== absQuoteDepth ||
										topAfter.indentCols !== absIndentCols
									) {
										privateListStack.push({
											quoteDepth: absQuoteDepth,
											indentCols: absIndentCols,
											emptyOnFirstLine: isLastEmpty,
										});
									}
									if (absQuoteDepth === fnLeafQuoteDepth) {
										fnLeafBaseIndent = Math.max(fnLeafBaseIndent, absIndentCols);
									}
								}
							}
							const privFnRelBase =
								fnInnerStrip.quoteDepth === 0
									? fnLeafBaseIndent - privateFootnoteBaseIndent
									: fnLeafBaseIndent;
							const privFnLeafIsIndentedCode =
								!isMarkdownBlank(fnInnerStrip.rest) && fnInnerStrip.indentCols >= privFnRelBase + 4;
							const privFnNonBlockLeaf = fnInnerHasOverflow || privFnLeafIsIndentedCode;
							if (!privFnNonBlockLeaf && matchRawHtmlBlockStartSyntax(fnInnerStrip.rest, false) !== 0) {
								failClosedAmbiguousPrivate = true;
							}
							const fnIsBareEmptyList =
								!privFnNonBlockLeaf && /^(?:[-*+]|\d{1,9}[.)])$/.test(fnInnerStrip.rest);
							if (
								privFnNonBlockLeaf ||
								ATX_HEADING_RE.test(fnInnerStrip.rest) ||
								THEMATIC_BREAK_RE.test(fnInnerStrip.rest) ||
								fnIsBareEmptyList ||
								isMarkdownBlank(fnInnerStrip.rest)
							) {
								everOpenedContainerOrIndentedFence = true;
								lineStartedPrivateFootnoteNonPara = true;
							}
							if (fnIsBareEmptyList) {
								const absIndentCols =
									fnInnerStrip.quoteDepth === 0
										? privateFootnoteBaseIndent +
											fnInnerStrip.indentCols +
											fnInnerStrip.rest.length +
											1
										: fnInnerStrip.indentCols + fnInnerStrip.rest.length + 1;
								privateListStack.push({
									quoteDepth: fnLeafQuoteDepth,
									indentCols: absIndentCols,
									emptyOnFirstLine: true,
								});
								fnLeafBaseIndent = Math.max(fnLeafBaseIndent, absIndentCols);
							}
							startedPrivateFootnoteOnThisLine = true;
							startedPrivateFootnoteQuoteDepth = fnLeafQuoteDepth;
							startedPrivateFootnoteBaseIndent = fnLeafBaseIndent;
							inPrivateGfmTable = false;
							privateTableFrames = [];
							outerParaIndexRef.current = null;
							outerParaHadMultilineSpan = false;
							sawUnmatchedOuterTickSinceBlankOrFence = false;
							inOuterParagraph = false;
							inOuterGfmTable = false;
							outerTableFrames = [];
							outerParaLines = [];
						}
					}
					if (!isMarkdownBlank(line) && !lineClosedPrivateParaBySetext) {
						if (lineStrip.hasQuoteIndentOverflow) {
							if (!privateParaOpen) {
								everOpenedContainerOrIndentedFence = true;
							}
							if (matchRawHtmlBlockStartSyntax(lineStrip.rest, privateParaOpen) !== 0) {
								failClosedAmbiguousPrivate = true;
							}
						}
						const privContainerIndent = getPrivateContainerIndent(line, lineStrip);
						const startedPrivateHtml =
							privateParaOpen && lineStrip.hasListMarker
								? 0
								: detectPrivateHtmlBlockStart(line, lineStrip, privateParaOpen, privContainerIndent);
						if (startedPrivateHtml !== 0) {
							activePrivateHtmlBlockType = startedPrivateHtml;
							activePrivateHtmlBlockQuoteDepth = lineStrip.quoteDepth;
							activePrivateHtmlBlockListIndent = privContainerIndent;
							activePrivateHtmlBlockListFrames = snapshotHtmlBlockContainerFrames(
								privateListStack,
								privateFootnoteQuoteDepth,
								privateFootnoteBaseIndent,
							);
							startedPrivateHtmlOnThisLine = true;
							inPrivateGfmTable = false;
							privateTableFrames = [];
							inOuterGfmTable = false;
							outerTableFrames = [];
							privateParaOpen = false;
							privateParaLines = [];
							lastPrivateParaLineIdx = -1;
							privateParaStartLineIdx = -1;
							privateParaStartQuoteDepth = 0;
							privateParaBaseIndentCols = 0;
						} else if (inPrivateGfmTable && !startedPrivateTableOnThisLine) {
							const tblContPre = measureFenceContainerPrefix(line, privateTableQuoteDepth);
							const exitedPrivateTable =
								hasExitedStoredHtmlListFrames(line, privateTableFrames, privateTableQuoteDepth) ||
								!tblContPre.hasContent ||
								tblContPre.quoteDepth < privateTableQuoteDepth ||
								tblContPre.indentCols < privateTableBaseIndentCols ||
								tblContPre.indentCols >= privateTableBaseIndentCols + 4 ||
								tblContPre.rest.startsWith('>') ||
								ATX_HEADING_RE.test(tblContPre.rest) ||
								THEMATIC_BREAK_RE.test(tblContPre.rest) ||
								/^(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/.test(tblContPre.rest) ||
								FOOTNOTE_DEF_START_RE.test(tblContPre.rest);
							if (exitedPrivateTable) {
								inPrivateGfmTable = false;
								privateTableFrames = [];
								inOuterGfmTable = false;
								outerTableFrames = [];
							}
						}
					}
				}
			}
			if (endedType67InPrivate) {
				sawUnmatchedOuterTickSinceBlankOrFence = true;
			}
			if (justClosedPrivateInnerFence) {
				if (justClosedPrivatePseudoFence && inOuterParagraph) {
					outerParaLines.push(measureFenceContainerPrefix(line, outerParaStartQuoteDepth).rest);
				}
				gapFollowsStrippedLine = true;
				strippedSinceBlank = true;
				continue;
			}
		} else {
			if (fence !== null) {
				const containerPrefix = measureFenceContainerPrefix(line, fence.quoteDepth);
				const exitedQuote = fence.quoteDepth > 0 && containerPrefix.quoteDepth < fence.quoteDepth;
				const exitedList =
					fence.listIndentCols > 0 &&
					containerPrefix.hasContent &&
					containerPrefix.indentCols < fence.listIndentCols;
				if (exitedQuote || exitedList || hasExitedStoredHtmlListFrames(line, outerFenceFrames, fence.quoteDepth)) {
					if (fence.sawPrivateMarker) {
						failClosedAmbiguousPrivate = true;
					}
					fence = null;
					outerFenceFrames = [];
				} else {
					outLines.push(line);
					gapFollowsStrippedLine = false;
					if (isClosingFence(line, fence)) {
						if ((fence.hasContainerOrIndent || everOpenedContainerOrIndentedFence) && fence.sawPrivateMarker) {
							failClosedAmbiguousPrivate = true;
						}
						strippedSinceBlank = false;
						fence = null;
						outerFenceFrames = [];
					} else if (hasAnyPrivateMarker(line) || (fence.obsidianPrivateOpenDepth > 0 && line.includes('%%'))) {
						if (updateFencePrivateMarkerBalance(line, fence, strippedCount > 0)) {
							failClosedAmbiguousPrivate = true;
						}
						if (
							(fence.hasContainerOrIndent || everOpenedContainerOrIndentedFence) &&
							fence.sawPrivateMarker
						) {
							failClosedAmbiguousPrivate = true;
						}
					}
					continue;
				}
			}
			if (activeOuterSpanClose === null && activeOuterHtmlTagEnd === null) {
				if (lineIdx <= ambiguousTableTagEndLine && hasAnyPrivateMarker(line)) {
					failClosedAmbiguousPrivate = true;
				}
				if (activeOuterHtmlBlockType !== 0) {
					const hbPrefix = measureFenceContainerPrefix(line, activeOuterHtmlBlockQuoteDepth);
					if (
						hasExitedStoredHtmlListFrames(line, activeOuterHtmlBlockListFrames, activeOuterHtmlBlockQuoteDepth) ||
						hbPrefix.quoteDepth < activeOuterHtmlBlockQuoteDepth ||
						(hbPrefix.hasContent && hbPrefix.indentCols < activeOuterHtmlBlockListIndent) ||
						((activeOuterHtmlBlockType === 6 || activeOuterHtmlBlockType === 7) && !hbPrefix.hasContent)
					) {
						activeOuterHtmlBlockType = 0;
						activeOuterHtmlBlockListIndent = 0;
						activeOuterHtmlBlockListFrames = [];
					}
				}
				const fenceLinePrefix = lineStrip;
				const fenceActiveListIndent = fenceLinePrefix.hasListMarker
					? 0
					: lineActiveListIndent;
				const outerFenceEnclosingCtx: EnclosingContainerCtx = {
					stack: outerListStack,
					footnoteQuoteDepth: outerFootnoteQuoteDepth,
					footnoteBaseIndent: outerFootnoteBaseIndent,
				};
				const openedFence =
					activeOuterHtmlBlockType === 0
						? canLineOpenFenceInContext(
								line,
								inOuterParagraph,
								outerParaStartQuoteDepth,
								outerParaBaseIndentCols,
								false,
								fenceActiveListIndent,
								outerFenceEnclosingCtx,
							)
						: null;
				if (openedFence) {
					const fenceFnExited = hasFootnoteExited(
						outerListStack,
						outerFootnoteQuoteDepth,
						outerFootnoteBaseIndent,
						line,
					);
					pruneExitedListStack(outerListStack, line, true, outerFootnoteQuoteDepth, outerFootnoteBaseIndent);
					if (fenceFnExited) {
						outerFootnoteBaseIndent = 0;
					}
					if (fenceLinePrefix.hasListMarker) {
						pushStripListFrames(
							outerListStack,
							line,
							fenceLinePrefix,
							outerFootnoteQuoteDepth,
							outerFootnoteBaseIndent,
						);
					}
					if (openedFence.listIndentCols > 0) {
						const topAfter = outerListStack[outerListStack.length - 1];
						if (
							!topAfter ||
							topAfter.quoteDepth !== openedFence.quoteDepth ||
							topAfter.indentCols !== openedFence.listIndentCols
						) {
							outerListStack.push({
								quoteDepth: openedFence.quoteDepth,
								indentCols: openedFence.listIndentCols,
								emptyOnFirstLine: false,
							});
						}
					}
					inOuterParagraph = false;
					inOuterGfmTable = false;
					outerTableFrames = [];
					outerParaLines = [];
					outerParaIndexRef.current = null;
					outerParaHadMultilineSpan = false;
					sourceContainerParaOpen = false;
					sourceContainerParaLines = [];
					lastSourceParaLineIdx = -1;
					sourceContainerParaStartLineIdx = -1;
					sourceContainerParaIsSyntheticHtmlOpener = false;
					sourceInGfmTable = false;
					sourceTableFrames = [];
					pendingOuterSynCloseAmbiguity = false;
					if (!openedFence.hasContainerOrIndent) {
						sawUnmatchedOuterTickSinceBlankOrFence = false;
					}
					activeOuterSpanClose = null;
					if (outsideHtmlCommentOpen || outsideObsidianCommentOpen) {
						openedFence.hasContainerOrIndent = true;
						stickyCommentAmbiguity = true;
					}
					openedFence.htmlPrivateOpenDepth = 0;
					openedFence.obsidianPrivateOpenDepth = 0;
					if (updateFencePrivateMarkerBalance(line, openedFence, strippedCount > 0)) {
						failClosedAmbiguousPrivate = true;
					}
					fence = openedFence;
					outerFenceFrames = snapshotHtmlBlockContainerFrames(
						outerListStack,
						outerFootnoteQuoteDepth,
						outerFootnoteBaseIndent,
					);
					if (openedFence.hasContainerOrIndent) {
						everOpenedContainerOrIndentedFence = true;
					}
					if ((openedFence.hasContainerOrIndent || everOpenedContainerOrIndentedFence) && openedFence.sawPrivateMarker) {
						failClosedAmbiguousPrivate = true;
					}
					outLines.push(line);
					gapFollowsStrippedLine = false;
					continue;
				}
				if (isMarkdownBlank(line)) {
					inOuterParagraph = false;
					inOuterGfmTable = false;
					outerTableFrames = [];
					outerTableProbeIndex = null;
					ambiguousTableTagEndLine = -1;
					outerParaLines = [];
					outerParaIndexRef.current = null;
					outerParaHadMultilineSpan = false;
					sawUnmatchedOuterTickSinceBlankOrFence = false;
					pendingOuterType67Desync = false;
					strippedSinceBlank = false;
					if ((outsideHtmlCommentOpen && activeOuterHtmlBlockType !== 2) || outsideObsidianCommentOpen) {
						stickyCommentAmbiguity = true;
						everOpenedContainerOrIndentedFence = true;
					}
					closeListAndFootnoteAboveQuoteDepth(outerListStack, 0, true);
				} else if (activeOuterHtmlBlockType === 0) {
					const outerEnclosingCtx: EnclosingContainerCtx = {
						stack: outerListStack,
						footnoteQuoteDepth: outerFootnoteQuoteDepth,
						footnoteBaseIndent: outerFootnoteBaseIndent,
					};
					const isLazyContInOuterPara =
						inOuterParagraph &&
						!isParagraphInterruptingLine(
							line,
							outerParaStartQuoteDepth,
							outerParaBaseIndentCols,
							false,
							outerEnclosingCtx,
						);
					if (
						outerFootnoteBaseIndent > 0 &&
						!isLazyContInOuterPara &&
						hasFootnoteExited(outerListStack, outerFootnoteQuoteDepth, outerFootnoteBaseIndent, line)
					) {
						pruneExitedListStack(
							outerListStack,
							line,
							!isMarkdownBlank(lineStrip.rest),
							outerFootnoteQuoteDepth,
							outerFootnoteBaseIndent,
						);
						outerFootnoteBaseIndent = 0;
					}
					if (inOuterGfmTable) {
						const outerTblPre = measureFenceContainerPrefix(line, outerTableQuoteDepth);
						const exitedOuterTable =
							hasExitedStoredHtmlListFrames(line, outerTableFrames, outerTableQuoteDepth) ||
							!outerTblPre.hasContent ||
							outerTblPre.quoteDepth < outerTableQuoteDepth ||
							outerTblPre.indentCols < outerTableBaseIndentCols ||
							outerTblPre.indentCols >= outerTableBaseIndentCols + 4 ||
							outerTblPre.rest.startsWith('>') ||
							ATX_HEADING_RE.test(outerTblPre.rest) ||
							THEMATIC_BREAK_RE.test(outerTblPre.rest) ||
							/^(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/.test(outerTblPre.rest) ||
							FOOTNOTE_DEF_START_RE.test(outerTblPre.rest) ||
							isHtmlInterruptingBlock(outerTblPre.rest) ||
							isStandaloneType7HtmlTagLine(outerTblPre.rest);
						if (exitedOuterTable) {
							inOuterGfmTable = false;
							outerTableFrames = [];
							outerTableProbeIndex = null;
						}
					}
					if (outerParaIndexRef.current !== null && lineIdx >= outerParaIndexRef.current.endLine) {
						outerParaIndexRef.current = null;
						outerParaHadMultilineSpan = false;
					}
					const paraPre = inOuterParagraph ? measureFenceContainerPrefix(line, outerParaStartQuoteDepth) : null;
					const paraOverflow =
						paraPre !== null &&
						hasLeadingQuoteIndentOverflow(line, outerParaStartQuoteDepth, outerEnclosingCtx);
					const isSetextCandidate =
						inOuterParagraph &&
						paraPre !== null &&
						!paraOverflow &&
						paraPre.quoteDepth === outerParaStartQuoteDepth &&
						paraPre.indentCols >= outerParaBaseIndentCols &&
						paraPre.indentCols <= outerParaBaseIndentCols + 3 &&
						SETEXT_UNDERLINE_RE.test(paraPre.rest);
					if (inOuterGfmTable) {
						inOuterParagraph = false;
						outerParaLines = [];
					} else if (isSetextCandidate && paraPre !== null) {
						const remainder = stripLeadingLinkRefDefs(outerParaLines.join('\n'));
						outerParaStateReplaced = true;
						if (remainder.length === 0) {
							everOpenedContainerOrIndentedFence = true;
							sawUnmatchedOuterTickSinceBlankOrFence = true;
						}
						if (remainder.length > 0 || THEMATIC_BREAK_RE.test(paraPre.rest)) {
							inOuterParagraph = false;
							outerParaLines = [];
							outerParaIndexRef.current = null;
							outerParaHadMultilineSpan = false;
						} else if (/^-[ \t]*$/.test(paraPre.rest)) {
							inOuterParagraph = false;
							outerParaLines = [];
							outerParaIndexRef.current = null;
							outerParaHadMultilineSpan = false;
							outerListStack.push({
								quoteDepth: outerParaStartQuoteDepth,
								indentCols: paraPre.indentCols + 2,
								emptyOnFirstLine: true,
							});
						} else {
							inOuterParagraph = true;
							outerParaLines = [paraPre.rest];
						}
					} else {
						const lp = fenceLinePrefix;
						const continuingExistingPara = isLazyContInOuterPara;
						if (continuingExistingPara) {
							const contPre = measureFenceContainerPrefix(line, outerParaStartQuoteDepth);
							const isOuterGfmDelimRow =
								!paraOverflow &&
								contPre.quoteDepth === outerParaStartQuoteDepth &&
								contPre.indentCols >= outerParaBaseIndentCols &&
								contPre.indentCols <= outerParaBaseIndentCols + 3 &&
								GFM_TABLE_DELIM_RE.test(contPre.rest) &&
								(contPre.rest.includes('|') || contPre.rest.includes(':'));
							const prevOuterHeader = outerParaLines[outerParaLines.length - 1] ?? '';
							const isOuterTableStart =
								isOuterGfmDelimRow &&
								countGfmTableCells(prevOuterHeader) > 0 &&
								countGfmTableCells(prevOuterHeader) === countGfmTableCells(contPre.rest);
							if (isOuterTableStart) {
								outerParaStateReplaced = true;
								inOuterParagraph = false;
								outerParaLines = [];
								outerParaIndexRef.current = null;
								outerParaHadMultilineSpan = false;
								inOuterGfmTable = true;
								outerTableQuoteDepth = outerParaStartQuoteDepth;
								outerTableBaseIndentCols = outerParaBaseIndentCols;
								outerTableFrames = snapshotHtmlBlockContainerFrames(
									outerListStack,
									outerFootnoteQuoteDepth,
									outerFootnoteBaseIndent,
								);
							} else {
								inOuterParagraph = true;
								outerParaLines.push(contPre.rest);
								if (
									(strippedSinceBlank ||
										outerParaStartQuoteDepth > 0 ||
										outerParaBaseIndentCols > 0 ||
										outerListStack.length > 0 ||
										outerFootnoteBaseIndent > 0 ||
										lp.hasContainer) &&
									((contPre.quoteDepth === outerParaStartQuoteDepth &&
										contPre.indentCols <= outerParaBaseIndentCols + 3 &&
										isStandaloneType7HtmlTagLine(contPre.rest)) ||
										(lp.indentCols <= 3 && isStandaloneType7HtmlTagLine(lp.rest)))
								) {
									everOpenedContainerOrIndentedFence = true;
									sawUnmatchedOuterTickSinceBlankOrFence = true;
									pendingOuterType67Desync = true;
								}
							}
						} else if (isMarkdownBlank(lp.rest)) {
							inOuterParagraph = false;
							outerParaLines = [];
							if (lp.hasListMarker) {
								pruneExitedListStack(outerListStack, line, true, outerFootnoteQuoteDepth, outerFootnoteBaseIndent);
								const outerBlankLeadingOverflow = hasLeadingQuoteIndentOverflow(line, lp.quoteDepth, {
									stack: outerListStack,
									footnoteQuoteDepth: outerFootnoteQuoteDepth,
									footnoteBaseIndent: outerFootnoteBaseIndent,
								});
								if (!outerBlankLeadingOverflow && lp.listFrames.length > 0) {
									let lastCheckedQ = -1;
									for (let fi = 0; fi < lp.listFrames.length; fi += 1) {
										const fr = lp.listFrames[fi];
										if (!fr) continue;
										if (fr.quoteDepth !== lastCheckedQ) {
											lastCheckedQ = fr.quoteDepth;
											const base = findEnclosingContainerIndent(
												outerListStack,
												outerFootnoteQuoteDepth,
												outerFootnoteBaseIndent,
												line,
												fr.quoteDepth,
											);
											if (fr.preCols > base + 3) {
												isCurrentLineIndentedCode = true;
												break;
											}
										}
										if (
											fi < lp.listFrames.length - 1 ||
											lp.hasInlineContainerOverflow ||
											fr.quoteDepth < lp.quoteDepth
										) {
											const top = outerListStack[outerListStack.length - 1];
											if (!top || top.quoteDepth !== fr.quoteDepth || top.indentCols !== fr.indentCols) {
												outerListStack.push({
													quoteDepth: fr.quoteDepth,
													indentCols: fr.indentCols,
													emptyOnFirstLine: false,
												});
											}
										} else {
											outerListStack.push({
												quoteDepth: fr.quoteDepth,
												indentCols: fr.emptyIndentCols,
												emptyOnFirstLine: true,
											});
										}
									}
								}
							} else {
								pruneExitedListStack(outerListStack, line, false, outerFootnoteQuoteDepth, outerFootnoteBaseIndent);
								closeListAndFootnoteAboveQuoteDepth(outerListStack, lp.quoteDepth, true);
							}
						} else {
							pruneExitedListStack(outerListStack, line, true, outerFootnoteQuoteDepth, outerFootnoteBaseIndent);
							const outerNonBlankOverflow = isQuoteOverflowInCtx(line, lp, {
								stack: outerListStack,
								footnoteQuoteDepth: outerFootnoteQuoteDepth,
								footnoteBaseIndent: outerFootnoteBaseIndent,
							});
							if (lp.hasListMarker) {
								pushStripListFrames(
									outerListStack,
									line,
									lp,
									outerFootnoteQuoteDepth,
									outerFootnoteBaseIndent,
								);
							}
							const effectiveListIndent =
								outerListStack.length > 0 &&
								outerListStack[outerListStack.length - 1]?.quoteDepth === lp.quoteDepth
									? (outerListStack[outerListStack.length - 1]?.indentCols ?? 0)
									: 0;
							const effectiveContainerIndent =
								outerFootnoteBaseIndent > 0 && lp.quoteDepth === outerFootnoteQuoteDepth
									? Math.max(effectiveListIndent, outerFootnoteBaseIndent)
									: effectiveListIndent;
							const isBareEmptyListMarker =
								!outerNonBlankOverflow &&
								/^(?:[-*+]|\d{1,9}[.)])$/.test(lp.rest) &&
								lp.indentCols <= effectiveContainerIndent + 3;
							if (isBareEmptyListMarker) {
								inOuterParagraph = false;
								outerParaLines = [];
								outerListStack.push({
									quoteDepth: lp.quoteDepth,
									indentCols: lp.indentCols + lp.rest.length + 1,
									emptyOnFirstLine: true,
								});
							} else {
								const outerFnMatch =
									!outerNonBlankOverflow && lp.indentCols <= effectiveContainerIndent + 3
										? FOOTNOTE_DEF_START_RE.exec(lp.rest)
										: null;
								const matchesHtmlStartSyntax =
									!outerNonBlankOverflow &&
									lp.indentCols <= effectiveContainerIndent + 3 &&
									!HTML_OPEN_RE.test(lp.rest) &&
									!HTML_CLOSE_START_RE.test(lp.rest);
								let candidateHtmlBlock: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 = 0;
								if (matchesHtmlStartSyntax) {
									if (HTML_BLOCK_TYPE1_START_RE.test(lp.rest)) {
										candidateHtmlBlock = 1;
									} else if (lp.rest.startsWith('<!--')) {
										candidateHtmlBlock = 2;
									} else if (lp.rest.startsWith('<?')) {
										candidateHtmlBlock = 3;
									} else if (/^<![a-zA-Z]/.test(lp.rest)) {
										candidateHtmlBlock = 4;
									} else if (lp.rest.startsWith('<![CDATA[')) {
										candidateHtmlBlock = 5;
									} else if (HTML_BLOCK_TYPE6_RE.test(lp.rest)) {
										candidateHtmlBlock = 6;
									} else if (isStandaloneType7HtmlTagLine(lp.rest)) {
										if (strippedSinceBlank) {
											everOpenedContainerOrIndentedFence = true;
											sawUnmatchedOuterTickSinceBlankOrFence = true;
											pendingOuterType67Desync = true;
										}
										candidateHtmlBlock = 7;
									}
								}
								let startedHtmlBlock: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 = 0;
								if (candidateHtmlBlock !== 0) {
									if (outsideHtmlCommentOpen || outsideObsidianCommentOpen) {
										everOpenedContainerOrIndentedFence = true;
										sawUnmatchedOuterTickSinceBlankOrFence = true;
										stickyCommentAmbiguity = true;
									} else {
										startedHtmlBlock = candidateHtmlBlock;
									}
								}
								if (lp.hasQuoteIndentOverflow || lp.hasInlineContainerOverflow) {
									everOpenedContainerOrIndentedFence = true;
								}
								if (startedHtmlBlock !== 0) {
									activeOuterHtmlBlockType = startedHtmlBlock;
									activeOuterHtmlBlockQuoteDepth = lp.quoteDepth;
									activeOuterHtmlBlockListIndent = effectiveContainerIndent;
									activeOuterHtmlBlockListFrames = snapshotHtmlBlockContainerFrames(
										outerListStack,
										outerFootnoteQuoteDepth,
										outerFootnoteBaseIndent,
									);
									startedOuterHtmlOnThisLine = true;
									startedOuterHtmlLineRest = lp.rest;
									inOuterParagraph = false;
									outerParaLines = [];
									outerParaIndexRef.current = null;
									outerParaHadMultilineSpan = false;
								} else if (outerFnMatch) {
									const outerFnRest = lp.rest.slice(outerFnMatch[0].length);
									const outerFnInner = stripContainerPrefixes(outerFnRest);
									if (outerFnInner.exceededContainerDepth) {
										return { text: content, count: 0, unclosed: true };
									}
									const outerFnLeaf = outerFnInner.rest;
									if (outerFootnoteBaseIndent > 0 || FOOTNOTE_DEF_START_RE.test(outerFnLeaf)) {
										failClosedAmbiguousPrivate = true;
									}
									const outerFnHasOverflow =
										outerFnInner.hasQuoteIndentOverflow || outerFnInner.hasInlineContainerOverflow;
									outerFootnoteQuoteDepth = lp.quoteDepth;
									outerFootnoteBaseIndent = effectiveContainerIndent + 4;
									const fnLeafQuoteDepth = lp.quoteDepth + outerFnInner.quoteDepth;
									let fnLeafBaseIndent = outerFnInner.quoteDepth > 0 ? 0 : outerFootnoteBaseIndent;
									const outerFnLeadingOverflow = hasLeadingQuoteIndentOverflow(
										outerFnRest,
										outerFnInner.quoteDepth,
										{ stack: [], footnoteQuoteDepth: 0, footnoteBaseIndent: 0 },
									);
									if (outerFnInner.hasListMarker && !outerFnLeadingOverflow) {
										const fnIsTrailingEmpty = isMarkdownBlank(outerFnLeaf);
										const frames = outerFnInner.listFrames;
										let lastCheckedQ = -1;
										for (let fi = 0; fi < frames.length; fi += 1) {
											const frame = frames[fi];
											if (!frame) continue;
											if (frame.quoteDepth !== lastCheckedQ) {
												lastCheckedQ = frame.quoteDepth;
												if (frame.preCols > 3) {
													break;
												}
											}
											const absQuoteDepth = lp.quoteDepth + frame.quoteDepth;
											const isLastEmpty =
												fnIsTrailingEmpty &&
												fi === frames.length - 1 &&
												!outerFnInner.hasInlineContainerOverflow &&
												frame.quoteDepth === outerFnInner.quoteDepth;
											const frameCols = isLastEmpty ? frame.emptyIndentCols : frame.indentCols;
											const absIndentCols =
												frame.quoteDepth === 0 ? outerFootnoteBaseIndent + frameCols : frameCols;
											const topAfter = outerListStack[outerListStack.length - 1];
											if (
												isLastEmpty ||
												!topAfter ||
												topAfter.quoteDepth !== absQuoteDepth ||
												topAfter.indentCols !== absIndentCols
											) {
												outerListStack.push({
													quoteDepth: absQuoteDepth,
													indentCols: absIndentCols,
													emptyOnFirstLine: isLastEmpty,
												});
											}
											if (absQuoteDepth === fnLeafQuoteDepth) {
												fnLeafBaseIndent = Math.max(fnLeafBaseIndent, absIndentCols);
											}
										}
									}
									const outerFnRelBase =
										outerFnInner.quoteDepth === 0
											? fnLeafBaseIndent - outerFootnoteBaseIndent
											: fnLeafBaseIndent;
									const outerFnLeafIsIndentedCode =
										!isMarkdownBlank(outerFnLeaf) && outerFnInner.indentCols >= outerFnRelBase + 4;
									const outerFnNonBlockLeaf = outerFnHasOverflow || outerFnLeafIsIndentedCode;
									const outerFnHtmlType = !outerFnNonBlockLeaf
										? matchRawHtmlBlockStartSyntax(outerFnLeaf, false)
										: 0;
									const outerFnIsBareEmptyList =
										!outerFnNonBlockLeaf && /^(?:[-*+]|\d{1,9}[.)])$/.test(outerFnLeaf);
									const outerFnIsNonPara =
										outerFnNonBlockLeaf ||
										ATX_HEADING_RE.test(outerFnLeaf) ||
										THEMATIC_BREAK_RE.test(outerFnLeaf) ||
										outerFnHtmlType !== 0 ||
										isHtmlInterruptingBlock(outerFnLeaf) ||
										isStandaloneType7HtmlTagLine(outerFnLeaf) ||
										outerFnIsBareEmptyList;
									if (outerFnIsBareEmptyList) {
										const absIndentCols =
											outerFnInner.quoteDepth === 0
												? outerFootnoteBaseIndent + outerFnInner.indentCols + outerFnLeaf.length + 1
												: outerFnInner.indentCols + outerFnLeaf.length + 1;
										outerListStack.push({
											quoteDepth: fnLeafQuoteDepth,
											indentCols: absIndentCols,
											emptyOnFirstLine: true,
										});
										fnLeafBaseIndent = Math.max(fnLeafBaseIndent, absIndentCols);
									}
									if (outerFnIsNonPara || detectOpeningFence(outerFnRest, true) !== null) {
										everOpenedContainerOrIndentedFence = true;
									}
									if (outerFnHtmlType !== 0) {
										if (outsideHtmlCommentOpen || outsideObsidianCommentOpen) {
											everOpenedContainerOrIndentedFence = true;
											sawUnmatchedOuterTickSinceBlankOrFence = true;
											stickyCommentAmbiguity = true;
										} else {
											if (outerFnHtmlType === 7 && strippedSinceBlank) {
												everOpenedContainerOrIndentedFence = true;
												sawUnmatchedOuterTickSinceBlankOrFence = true;
												pendingOuterType67Desync = true;
											}
											activeOuterHtmlBlockType = outerFnHtmlType;
											activeOuterHtmlBlockQuoteDepth = fnLeafQuoteDepth;
											activeOuterHtmlBlockListIndent = fnLeafBaseIndent;
											activeOuterHtmlBlockListFrames = snapshotHtmlBlockContainerFrames(
												outerListStack,
												outerFootnoteQuoteDepth,
												outerFootnoteBaseIndent,
											);
											startedOuterHtmlOnThisLine = true;
											startedOuterHtmlFromFootnote = true;
											startedOuterHtmlLineRest = outerFnLeaf;
										}
										inOuterParagraph = false;
										outerParaLines = [];
										outerParaIndexRef.current = null;
										outerParaHadMultilineSpan = false;
									} else if (isMarkdownBlank(outerFnRest) || isMarkdownBlank(outerFnLeaf) || outerFnIsNonPara) {
										if (outerFnNonBlockLeaf) {
											isCurrentLineIndentedCode = true;
										}
										lineStartedOuterFootnoteNonPara = true;
										inOuterParagraph = false;
										outerParaLines = [];
									} else {
										inOuterParagraph = true;
										outerParaStartQuoteDepth = fnLeafQuoteDepth;
										outerParaBaseIndentCols = fnLeafBaseIndent;
										outerParaLines = [outerFnLeaf];
									}
								} else if (outerNonBlankOverflow || lp.indentCols >= effectiveContainerIndent + 4) {
									if (lp.hasListMarker) {
										everOpenedContainerOrIndentedFence = true;
									}
									isCurrentLineIndentedCode = true;
									inOuterParagraph = false;
									outerParaLines = [];
								} else if (
									ATX_HEADING_RE.test(lp.rest) ||
									THEMATIC_BREAK_RE.test(lp.rest) ||
									isHtmlInterruptingBlock(lp.rest)
								) {
									inOuterParagraph = false;
									outerParaLines = [];
								} else {
									inOuterParagraph = true;
									outerParaStartQuoteDepth = lp.quoteDepth;
									outerParaBaseIndentCols = effectiveContainerIndent;
									outerParaLines = [lp.rest];
								}
							}
						}
					}
					if (
						prevInOuterParagraph &&
						!inOuterParagraph &&
						((outsideHtmlCommentOpen && activeOuterHtmlBlockType !== 2) || outsideObsidianCommentOpen)
					) {
						stickyCommentAmbiguity = true;
						everOpenedContainerOrIndentedFence = true;
					}
				}
				if (activeOuterHtmlBlockType !== 0) {
					lineInOuterHtmlBlock = true;
					if (line.includes('`') && hasAnyPrivateMarker(line)) {
						failClosedAmbiguousPrivate = true;
					}
				}
			} else if (inOuterParagraph) {
				outerParaLines.push(measureFenceContainerPrefix(line, outerParaStartQuoteDepth).rest);
			}
		}

		let pos = 0;
		let outerBareUrlScannedTo = -1;
		let kept = '';
		let touched = privateMode !== 'none';

		if (privateMode === 'none' && activeOuterHtmlTagEnd !== null) {
			if (lineIdx < activeOuterHtmlTagEnd.lineIdx) {
				outLines.push(line);
				gapFollowsStrippedLine = false;
				continue;
			}
			kept += line.slice(0, activeOuterHtmlTagEnd.col);
			pos = activeOuterHtmlTagEnd.col;
			activeOuterHtmlTagEnd = null;
		} else if (privateMode === 'none' && activeOuterSpanClose !== null) {
			if (lineIdx < activeOuterSpanClose.lineIdx) {
				if (hasAnyPrivateMarker(line)) {
					failClosedAmbiguousPrivate = true;
				}
				if (line.includes('<!--') || line.includes('%%')) {
					everOpenedContainerOrIndentedFence = true;
				}
				outLines.push(line);
				gapFollowsStrippedLine = false;
				continue;
			}
			const closeEndCol = activeOuterSpanClose.col + activeOuterSpanClose.length;
			const insideTail = line.slice(0, activeOuterSpanClose.col);
			if (hasAnyPrivateMarker(insideTail)) {
				failClosedAmbiguousPrivate = true;
			}
			if (insideTail.includes('<!--') || insideTail.includes('%%')) {
				everOpenedContainerOrIndentedFence = true;
			}
			kept += line.slice(0, closeEndCol);
			pos = closeEndCol;
			activeOuterSpanClose = null;
		}

		while (pos < line.length) {
			if (privateMode === 'none') {
				if (outsideHtmlCommentOpen) {
					const endIdx = line.indexOf('-->', pos);
					const chunk = endIdx === -1 ? line.slice(pos) : line.slice(pos, endIdx + 3);
					if (hasAnyPrivateMarker(chunk)) {
						failClosedAmbiguousPrivate = true;
					}
					if (activeOuterHtmlBlockType !== 2 && chunk.includes('`')) {
						sawUnmatchedOuterTickSinceBlankOrFence = true;
						stickyCommentAmbiguity = true;
					}
					kept += chunk;
					if (endIdx === -1) {
						pos = line.length;
					} else {
						pos = endIdx + 3;
						outsideHtmlCommentOpen = false;
					}
					continue;
				}
				if (outsideObsidianCommentOpen) {
					const endIdx = line.indexOf('%%', pos);
					const chunk = endIdx === -1 ? line.slice(pos) : line.slice(pos, endIdx + 2);
					if (
						hasAnyPrivateMarker(chunk) ||
						(endIdx !== -1 &&
							(OBSIDIAN_OPEN_RE.test(line.slice(endIdx)) || OBSIDIAN_PAIR_CLOSE_RE.test(line.slice(endIdx))))
					) {
						failClosedAmbiguousPrivate = true;
					}
					if (chunk.includes('`')) {
						sawUnmatchedOuterTickSinceBlankOrFence = true;
						stickyCommentAmbiguity = true;
					}
					kept += chunk;
					if (endIdx === -1) {
						pos = line.length;
					} else {
						pos = endIdx + 2;
						outsideObsidianCommentOpen = false;
					}
					continue;
				}
				// Respect backslash-escaped backticks/backslashes so \` never opens a fake code span shielding a private block.
				if (line[pos] === '\\' && pos + 1 < line.length && (line[pos + 1] === '`' || line[pos + 1] === '\\')) {
					kept += line.slice(pos, pos + 2);
					pos += 2;
					continue;
				}
				if (line[pos] === '`' && !lineInOuterHtmlBlock) {
					const paraIdx = ensureOuterParaIndex(lineIdx, isCurrentLineIndentedCode || inOuterGfmTable);
					let tickEnd = pos + 1;
					while (tickEnd < line.length && line[tickEnd] === '`') {
						tickEnd += 1;
					}
					const tickLen = tickEnd - pos;
					const matchPos = findNextParagraphBacktickRun(paraIdx, tickLen, lineIdx, tickEnd);
					if (matchPos === null) {
						sawUnmatchedOuterTickSinceBlankOrFence = true;
						kept += line.slice(pos, tickEnd);
						pos = tickEnd;
					} else if (matchPos.lineIdx === lineIdx) {
						const closedEnd = matchPos.col + tickLen;
						const spanBody = line.slice(tickEnd, matchPos.col);
						if (hasUnescapedPipe(spanBody)) {
							sawUnmatchedOuterTickSinceBlankOrFence = true;
						}
						if (hasAnyPrivateMarker(spanBody)) {
							if (
								outerParaHadMultilineSpan ||
								sawUnmatchedOuterTickSinceBlankOrFence ||
								stickyCommentAmbiguity ||
								pendingOuterType67Desync ||
								hasUnescapedPipe(spanBody) ||
								hasPairedPrivateBlockInSpan(spanBody)
							) {
								failClosedAmbiguousPrivate = true;
							}
							if (HTML_OPEN_ANYWHERE_RE.test(spanBody) && htmlOpenInlineSpanLine === -1) {
								htmlOpenInlineSpanLine = lineIdx;
							}
							if (HTML_CLOSE_RE.test(spanBody) && htmlOpenInlineSpanLine !== -1 && lineIdx > htmlOpenInlineSpanLine) {
								failClosedAmbiguousPrivate = true;
							}
							if (OBSIDIAN_OPEN_ANYWHERE_RE.test(spanBody)) {
								sawObsidianOpenInInlineSpan = true;
								if (obsOpenInlineSpanLine === -1) {
									obsOpenInlineSpanLine = lineIdx;
								}
							}
							if (
								OBSIDIAN_PAIR_CLOSE_ANYWHERE_RE.test(spanBody) &&
								obsOpenInlineSpanLine !== -1 &&
								lineIdx > obsOpenInlineSpanLine
							) {
								failClosedAmbiguousPrivate = true;
							}
						}
						if (
							/%%(?![ \t]*\/?private\b)/i.test(spanBody) &&
							obsOpenInlineSpanLine !== -1 &&
							lineIdx > obsOpenInlineSpanLine
						) {
							failClosedAmbiguousPrivate = true;
						}
						kept += line.slice(pos, closedEnd);
						pos = closedEnd;
					} else {
						outerParaHadMultilineSpan = true;
						const firstTail = line.slice(tickEnd);
						if (hasAnyPrivateMarker(firstTail)) {
							failClosedAmbiguousPrivate = true;
						}
						if (firstTail.includes('<!--') || firstTail.includes('%%')) {
							everOpenedContainerOrIndentedFence = true;
						}
						kept += line.slice(pos);
						pos = line.length;
						activeOuterSpanClose = matchPos;
					}
					continue;
				}

				const slice = line.slice(pos);
				const htmlOpen = HTML_OPEN_RE.exec(slice);
				if (htmlOpen) {
					pendingOuterSynCloseAmbiguity = false;
					privateMode = 'html';
					privateInnerFence = null;
					privateInnerFenceFrames = [];
					privateInnerFenceIsPseudoInPara = false;
					activePrivateHtmlBlockType = 0;
					activePrivateHtmlBlockQuoteDepth = 0;
					activePrivateHtmlBlockListIndent = 0;
					activePrivateHtmlBlockListFrames = [];
					inPrivateGfmTable = false;
					privateTableQuoteDepth = 0;
					privateTableBaseIndentCols = 0;
					privateTableFrames = [];
					if (lastClosedPrivateListStack !== null) {
						privateFootnoteBaseIndent = lastClosedPrivateFootnoteBaseIndent;
						privateFootnoteQuoteDepth = lastClosedPrivateFootnoteQuoteDepth;
						privateListStack = lastClosedPrivateListStack.map((frame) => ({ ...frame }));
					} else if (sourceContainerListStack.length > 0 || sourceContainerFootnoteBaseIndent > 0) {
						if (sourceContainerFootnoteBaseIndent > outerFootnoteBaseIndent) {
							privateFootnoteBaseIndent = sourceContainerFootnoteBaseIndent;
							privateFootnoteQuoteDepth = sourceContainerFootnoteQuoteDepth;
						} else {
							privateFootnoteBaseIndent = outerFootnoteBaseIndent;
							privateFootnoteQuoteDepth = outerFootnoteQuoteDepth;
						}
						privateListStack = (
							sourceContainerIndent >= outerEnclosingIndentBeforeLine &&
							sourceContainerListStack.length >= outerListStack.length
								? sourceContainerListStack
								: outerListStack
						).map((frame) => ({ ...frame }));
					} else {
						privateFootnoteBaseIndent = outerFootnoteBaseIndent;
						privateFootnoteQuoteDepth = outerFootnoteQuoteDepth;
						privateListStack = outerListStack.map((frame) => ({ ...frame }));
					}
					privateParaChunks = [];
					privateHadDroppedUnmatchedTick = false;
					privateParaIsSyntheticHtmlOpener = false;
					privateParaLines = [];
					lastPrivateParaLineIdx = -1;
					if (lastClosedPrivateInTable) {
						privateParaOpen = false;
						privateParaStartLineIdx = -1;
						privateParaStartQuoteDepth = 0;
						privateParaBaseIndentCols = 0;
						inPrivateGfmTable = true;
						privateTableQuoteDepth = lastClosedPrivateTableQuoteDepth;
						privateTableBaseIndentCols = lastClosedPrivateTableBaseIndentCols;
						privateTableFrames = lastClosedPrivateTableFrames.slice();
					} else if (sourceInGfmTable || inOuterGfmTable) {
						privateParaOpen = false;
						privateParaStartLineIdx = -1;
						privateParaStartQuoteDepth = 0;
						privateParaBaseIndentCols = 0;
						inPrivateGfmTable = true;
						privateTableQuoteDepth = sourceInGfmTable ? sourceTableQuoteDepth : outerTableQuoteDepth;
						privateTableBaseIndentCols = sourceInGfmTable ? sourceTableBaseIndentCols : outerTableBaseIndentCols;
						privateTableFrames = (sourceInGfmTable ? sourceTableFrames : outerTableFrames).slice();
					} else if (lastClosedPrivateParaOpen) {
						privateParaOpen = true;
						privateParaIsSyntheticHtmlOpener =
							lastClosedPrivateParaIsSyntheticHtmlOpener || lineStartsSyntheticHtmlMarker;
						privateParaStartLineIdx = lastClosedPrivateParaStartLineIdx;
						privateParaStartQuoteDepth = lastClosedPrivateParaQuoteDepth;
						privateParaBaseIndentCols = lastClosedPrivateParaBaseIndentCols;
						if (!lineStartsSyntheticHtmlMarker) {
							privateParaLines = lastClosedPrivateParaLines.slice();
							lastPrivateParaLineIdx = lastClosedPrivateParaLastLineIdx;
							if (lastPrivateParaLineIdx !== lineIdx) {
								pushSourceLineToPrivatePara(lineIdx, false);
							}
						}
					} else if (wasOuterBeforeLine) {
						if (sourceContainerParaOpen) {
							privateParaOpen = true;
							privateParaIsSyntheticHtmlOpener =
								sourceContainerParaIsSyntheticHtmlOpener || lineStartsSyntheticHtmlMarker;
							privateParaStartLineIdx =
								sourceContainerParaStartLineIdx >= 0 ? sourceContainerParaStartLineIdx : lineIdx;
							privateParaStartQuoteDepth = sourceContainerParaQuoteDepth;
							privateParaBaseIndentCols = sourceContainerParaBaseIndentCols;
							if (!lineStartsSyntheticHtmlMarker) {
								privateParaLines = sourceContainerParaLines.slice();
								lastPrivateParaLineIdx = lastSourceParaLineIdx;
								if (lastPrivateParaLineIdx !== lineIdx) {
									pushSourceLineToPrivatePara(lineIdx, false);
								}
							}
						} else {
							privateParaOpen = false;
							privateParaStartLineIdx = -1;
							privateParaStartQuoteDepth = 0;
							privateParaBaseIndentCols = 0;
							if (
								inOuterParagraph &&
								(isCurrentLineIndentedCode || lineStrip.indentCols >= sourceContainerIndent + 4)
							) {
								failClosedAmbiguousPrivate = true;
							}
						}
					} else if (
						!sourceLineInHtmlBlock &&
						!lineInOuterHtmlBlock &&
						!lineStartedOuterFootnoteNonPara &&
						!lastClosedPrivateStartedFootnoteNonPara &&
						!isMarkdownBlank(lineStrip.rest) &&
						!isPrivateNonParaLeaf(line, lineStrip, lineClosedPrivateParaBySetext || sourceLineClosedParaBySetext, false, false)
					) {
						privateParaOpen = true;
						privateParaIsSyntheticHtmlOpener = lineStartsSyntheticHtmlMarker;
						recordPrivateParaStart(
							line,
							lineIdx,
							startedPrivateFootnoteOnThisLine ? startedPrivateFootnoteQuoteDepth : undefined,
							startedPrivateFootnoteOnThisLine ? startedPrivateFootnoteBaseIndent : undefined,
						);
						if (!lineStartsSyntheticHtmlMarker) {
							pushSourceLineToPrivatePara(lineIdx, true, startedPrivateFootnoteOnThisLine);
						}
					} else {
						privateParaOpen = false;
						privateParaStartLineIdx = -1;
						privateParaStartQuoteDepth = 0;
						privateParaBaseIndentCols = 0;
					}
					htmlPrivateRegionSawPercent = false;
					htmlPrivateRegionSawTick = false;
					innerObsidianOpenInHtml = false;
					innerObsidianHasContentInHtml = false;
					touched = true;
					pos += htmlOpen[0].length;
					continue;
				}
				const obsOpen = OBSIDIAN_OPEN_RE.exec(slice);
				if (obsOpen) {
					pendingOuterSynCloseAmbiguity = false;
					privateMode = 'obsidian';
					privateInnerFence = null;
					privateInnerFenceFrames = [];
					privateInnerFenceIsPseudoInPara = false;
					activePrivateHtmlBlockType = 0;
					activePrivateHtmlBlockQuoteDepth = 0;
					activePrivateHtmlBlockListIndent = 0;
					activePrivateHtmlBlockListFrames = [];
					inPrivateGfmTable = false;
					privateTableQuoteDepth = 0;
					privateTableBaseIndentCols = 0;
					privateTableFrames = [];
					if (lastClosedPrivateListStack !== null) {
						privateFootnoteBaseIndent = lastClosedPrivateFootnoteBaseIndent;
						privateFootnoteQuoteDepth = lastClosedPrivateFootnoteQuoteDepth;
						privateListStack = lastClosedPrivateListStack.map((frame) => ({ ...frame }));
					} else if (sourceContainerListStack.length > 0 || sourceContainerFootnoteBaseIndent > 0) {
						if (sourceContainerFootnoteBaseIndent > outerFootnoteBaseIndent) {
							privateFootnoteBaseIndent = sourceContainerFootnoteBaseIndent;
							privateFootnoteQuoteDepth = sourceContainerFootnoteQuoteDepth;
						} else {
							privateFootnoteBaseIndent = outerFootnoteBaseIndent;
							privateFootnoteQuoteDepth = outerFootnoteQuoteDepth;
						}
						privateListStack = (
							sourceContainerIndent >= outerEnclosingIndentBeforeLine &&
							sourceContainerListStack.length >= outerListStack.length
								? sourceContainerListStack
								: outerListStack
						).map((frame) => ({ ...frame }));
					} else {
						privateFootnoteBaseIndent = outerFootnoteBaseIndent;
						privateFootnoteQuoteDepth = outerFootnoteQuoteDepth;
						privateListStack = outerListStack.map((frame) => ({ ...frame }));
					}
					privateParaChunks = [];
					privateHadDroppedUnmatchedTick = false;
					privateParaIsSyntheticHtmlOpener = false;
					privateParaLines = [];
					lastPrivateParaLineIdx = -1;
					if (lastClosedPrivateInTable) {
						privateParaOpen = false;
						privateParaStartLineIdx = -1;
						privateParaStartQuoteDepth = 0;
						privateParaBaseIndentCols = 0;
						inPrivateGfmTable = true;
						privateTableQuoteDepth = lastClosedPrivateTableQuoteDepth;
						privateTableBaseIndentCols = lastClosedPrivateTableBaseIndentCols;
						privateTableFrames = lastClosedPrivateTableFrames.slice();
					} else if (sourceInGfmTable || inOuterGfmTable) {
						privateParaOpen = false;
						privateParaStartLineIdx = -1;
						privateParaStartQuoteDepth = 0;
						privateParaBaseIndentCols = 0;
						inPrivateGfmTable = true;
						privateTableQuoteDepth = sourceInGfmTable ? sourceTableQuoteDepth : outerTableQuoteDepth;
						privateTableBaseIndentCols = sourceInGfmTable ? sourceTableBaseIndentCols : outerTableBaseIndentCols;
						privateTableFrames = (sourceInGfmTable ? sourceTableFrames : outerTableFrames).slice();
					} else if (lastClosedPrivateParaOpen) {
						privateParaOpen = true;
						privateParaIsSyntheticHtmlOpener =
							lastClosedPrivateParaIsSyntheticHtmlOpener || lineStartsSyntheticHtmlMarker;
						privateParaStartLineIdx = lastClosedPrivateParaStartLineIdx;
						privateParaStartQuoteDepth = lastClosedPrivateParaQuoteDepth;
						privateParaBaseIndentCols = lastClosedPrivateParaBaseIndentCols;
						if (!lineStartsSyntheticHtmlMarker) {
							privateParaLines = lastClosedPrivateParaLines.slice();
							lastPrivateParaLineIdx = lastClosedPrivateParaLastLineIdx;
							if (lastPrivateParaLineIdx !== lineIdx) {
								pushSourceLineToPrivatePara(lineIdx, false);
							}
						}
					} else if (wasOuterBeforeLine) {
						if (sourceContainerParaOpen) {
							privateParaOpen = true;
							privateParaIsSyntheticHtmlOpener =
								sourceContainerParaIsSyntheticHtmlOpener || lineStartsSyntheticHtmlMarker;
							privateParaStartLineIdx =
								sourceContainerParaStartLineIdx >= 0 ? sourceContainerParaStartLineIdx : lineIdx;
							privateParaStartQuoteDepth = sourceContainerParaQuoteDepth;
							privateParaBaseIndentCols = sourceContainerParaBaseIndentCols;
							if (!lineStartsSyntheticHtmlMarker) {
								privateParaLines = sourceContainerParaLines.slice();
								lastPrivateParaLineIdx = lastSourceParaLineIdx;
								if (lastPrivateParaLineIdx !== lineIdx) {
									pushSourceLineToPrivatePara(lineIdx, false);
								}
							}
						} else {
							privateParaOpen = false;
							privateParaStartLineIdx = -1;
							privateParaStartQuoteDepth = 0;
							privateParaBaseIndentCols = 0;
							if (
								inOuterParagraph &&
								(isCurrentLineIndentedCode || lineStrip.indentCols >= sourceContainerIndent + 4)
							) {
								failClosedAmbiguousPrivate = true;
							}
						}
					} else if (
						!sourceLineInHtmlBlock &&
						!lineInOuterHtmlBlock &&
						!lineStartedOuterFootnoteNonPara &&
						!lastClosedPrivateStartedFootnoteNonPara &&
						!isMarkdownBlank(lineStrip.rest) &&
						!isPrivateNonParaLeaf(line, lineStrip, lineClosedPrivateParaBySetext || sourceLineClosedParaBySetext, false, false)
					) {
						privateParaOpen = true;
						privateParaIsSyntheticHtmlOpener = lineStartsSyntheticHtmlMarker;
						recordPrivateParaStart(
							line,
							lineIdx,
							startedPrivateFootnoteOnThisLine ? startedPrivateFootnoteQuoteDepth : undefined,
							startedPrivateFootnoteOnThisLine ? startedPrivateFootnoteBaseIndent : undefined,
						);
						if (!lineStartsSyntheticHtmlMarker) {
							pushSourceLineToPrivatePara(lineIdx, true, startedPrivateFootnoteOnThisLine);
						}
					} else {
						privateParaOpen = false;
						privateParaStartLineIdx = -1;
						privateParaStartQuoteDepth = 0;
						privateParaBaseIndentCols = 0;
					}
					obsidianBlockHasContent = false;
					touched = true;
					pos += obsOpen[0].length;
					continue;
				}
				if (OBSIDIAN_PAIR_CLOSE_RE.test(slice) || HTML_CLOSE_START_RE.test(slice)) {
					failClosedAmbiguousPrivate = true;
				}
				const escapedAngle = line[pos] === '<' && isPrecededByOddBackslashes(line, pos);
				if (!escapedAngle && slice.startsWith('<!-->')) {
					kept += '<!-->';
					pos += 5;
					continue;
				}
				if (!escapedAngle && slice.startsWith('<!--->')) {
					kept += '<!--->';
					pos += 6;
					continue;
				}
				if (!escapedAngle && slice.startsWith('<!--')) {
					outsideHtmlCommentOpen = true;
					kept += '<!--';
					pos += 4;
					continue;
				}
				if (slice.startsWith('%%')) {
					if (sawObsidianOpenInInlineSpan) {
						failClosedAmbiguousPrivate = true;
					}
					outsideObsidianCommentOpen = true;
					kept += '%%';
					pos += 2;
					continue;
				}
				if (!lineInOuterHtmlBlock && line[pos] === '<' && !escapedAngle) {
					const paraIdx = ensureOuterParaIndex(lineIdx, isCurrentLineIndentedCode || inOuterGfmTable);
					const tagMatch = matchInlineHtmlTagOrAutolink(lines, lineIdx, pos, paraIdx);
					if (tagMatch !== null) {
						if (tagMatch.hasPrivateMarker) {
							failClosedAmbiguousPrivate = true;
						}
						if (tagMatch.hasBacktickAndPipe) {
							sawUnmatchedOuterTickSinceBlankOrFence = true;
						}
						if (tagMatch.endLine === lineIdx) {
							kept += line.slice(pos, tagMatch.endCol);
							pos = tagMatch.endCol;
						} else {
							kept += line.slice(pos);
							pos = line.length;
							activeOuterHtmlTagEnd = { lineIdx: tagMatch.endLine, col: tagMatch.endCol };
						}
						continue;
					}
					if (inOuterGfmTable) {
						if (outerTableProbeIndex === null || lineIdx >= outerTableProbeIndex.endLine) {
							const probeEnd = computeParagraphScopeEnd(
								lines,
								lineIdx,
								false,
								false,
								outerTableQuoteDepth,
								outerTableBaseIndentCols,
								{
									stack: outerListStack,
									footnoteQuoteDepth: outerFootnoteQuoteDepth,
									footnoteBaseIndent: outerFootnoteBaseIndent,
								},
							);
							outerTableProbeIndex = buildParagraphBacktickIndex(
								lines,
								lineIdx,
								probeEnd,
								outerTableQuoteDepth,
							);
						}
						const probeMatch = matchInlineHtmlTagOrAutolink(lines, lineIdx, pos, outerTableProbeIndex);
						if (probeMatch !== null && probeMatch.endLine > lineIdx) {
							if (probeMatch.hasPrivateMarker) {
								failClosedAmbiguousPrivate = true;
							}
							if (probeMatch.hasBacktickAndPipe) {
								sawUnmatchedOuterTickSinceBlankOrFence = true;
								if (probeMatch.endLine > ambiguousTableTagEndLine) {
									ambiguousTableTagEndLine = probeMatch.endLine;
								}
							}
						}
					}
				}
				if (
					!lineInOuterHtmlBlock &&
					line[pos] === '$' &&
					(pos === 0 || line[pos - 1] !== '$' || isPrecededByOddBackslashes(line, pos - 1)) &&
					!isPrecededByOddBackslashes(line, pos)
				) {
					const paraIdx = ensureOuterParaIndex(lineIdx, isCurrentLineIndentedCode || inOuterGfmTable);
					if (mathSpanHasBacktick(lines, lineIdx, pos, paraIdx)) {
						sawUnmatchedOuterTickSinceBlankOrFence = true;
					}
				}
				if (
					!lineInOuterHtmlBlock &&
					line[pos] === '[' &&
					line[pos + 1] === '[' &&
					!isPrecededByOddBackslashes(line, pos) &&
					wikilinkHasBacktick(line, pos + 2)
				) {
					sawUnmatchedOuterTickSinceBlankOrFence = true;
				}
				if (!lineInOuterHtmlBlock && line[pos] === ']' && !isPrecededByOddBackslashes(line, pos)) {
					if (line[pos + 1] === '(') {
						const paraIdx = ensureOuterParaIndex(lineIdx, isCurrentLineIndentedCode || inOuterGfmTable);
						if (inlineLinkResourceHasBacktick(lines, lineIdx, pos + 2, paraIdx)) {
							sawUnmatchedOuterTickSinceBlankOrFence = true;
						}
					} else if (line[pos + 1] === '[') {
						const paraIdx = ensureOuterParaIndex(lineIdx, isCurrentLineIndentedCode || inOuterGfmTable);
						if (referenceLinkLabelHasBacktick(lines, lineIdx, pos + 2, paraIdx)) {
							sawUnmatchedOuterTickSinceBlankOrFence = true;
						}
					}
				}
				if (!lineInOuterHtmlBlock && pos >= outerBareUrlScannedTo) {
					const ch = line[pos];
					if (
						ch === 'h' ||
						ch === 'H' ||
						ch === 'f' ||
						ch === 'F' ||
						ch === 'w' ||
						ch === 'W' ||
						ch === 'm' ||
						ch === 'M' ||
						ch === 'x' ||
						ch === 'X'
					) {
						const urlSpan = scanBareGfmAutolinkEnd(line, pos);
						if (urlSpan !== null) {
							outerBareUrlScannedTo = urlSpan.end;
							if (urlSpan.hasBacktick) {
								sawUnmatchedOuterTickSinceBlankOrFence = true;
							}
						}
					}
				}

				kept += line[pos] ?? '';
				pos += 1;
				continue;
			}

			if (privateMode === 'html') {
				const slice = line.slice(pos);
				const closeMatch = HTML_CLOSE_RE.exec(slice);
				const beforeClose = closeMatch && closeMatch.index !== undefined ? slice.slice(0, closeMatch.index) : slice;
				if (beforeClose.includes('%%')) {
					htmlPrivateRegionSawPercent = true;
				}
				if (beforeClose.includes('`')) {
					htmlPrivateRegionSawTick = true;
				}
				if (HTML_OPEN_ANYWHERE_RE.test(beforeClose)) {
					failClosedAmbiguousPrivate = true;
				}
				let scanPos = 0;
				while (scanPos < beforeClose.length) {
					if (!innerObsidianOpenInHtml) {
						const rest = beforeClose.slice(scanPos);
						const innerOpen = OBSIDIAN_OPEN_RE.exec(rest);
						if (innerOpen) {
							innerObsidianOpenInHtml = true;
							innerObsidianHasContentInHtml = false;
							scanPos += innerOpen[0].length;
							continue;
						}
						if (OBSIDIAN_PAIR_CLOSE_RE.test(rest)) {
							failClosedAmbiguousPrivate = true;
						}
						scanPos += 1;
						continue;
					}
					const nextPct = beforeClose.indexOf('%%', scanPos);
					if (nextPct === -1) {
						if (beforeClose.slice(scanPos).trim().length > 0) {
							innerObsidianHasContentInHtml = true;
						}
						break;
					}
					const innerTail = beforeClose.slice(nextPct);
					if (OBSIDIAN_OPEN_RE.test(innerTail)) {
						failClosedAmbiguousPrivate = true;
					}
					if (beforeClose.slice(scanPos, nextPct).trim().length > 0) {
						innerObsidianHasContentInHtml = true;
					}
					if (!innerObsidianHasContentInHtml) {
						failClosedAmbiguousPrivate = true;
					}
					if (OBSIDIAN_PAIR_CLOSE_RE.test(innerTail)) {
						const pm = /^%%[ \t]*\/private[ \t]*%%/i.exec(innerTail);
						if (pm) {
							scanPos = nextPct + pm[0].length;
						} else {
							failClosedAmbiguousPrivate = true;
							scanPos = nextPct + 2;
						}
					} else {
						scanPos = nextPct + 2;
					}
					innerObsidianOpenInHtml = false;
					innerObsidianHasContentInHtml = false;
				}
				if (closeMatch && closeMatch.index !== undefined) {
					const closeRelEnd = closeMatch.index + closeMatch[0].length;
					if (innerObsidianOpenInHtml || privateInnerFence !== null) {
						failClosedAmbiguousPrivate = true;
					} else {
						checkPrivateCloseBacktickAmbiguity(
							lineIdx,
							beforeClose,
							pos,
							pos + closeRelEnd,
							startedPrivateHtmlOnThisLine,
							!wasOuterBeforeLine,
						);
					}
					const startedParaOnCloseLine =
						!privateParaOpen &&
						privateInnerFence === null &&
						!isMarkdownBlank(beforeClose) &&
						!isMarkdownBlank(lineStrip.rest) &&
						!lineStartedPrivateFootnoteNonPara &&
						!isPrivateNonParaLeaf(
							line,
							lineStrip,
							lineClosedPrivateParaBySetext,
							activePrivateHtmlBlockType !== 0,
							inPrivateGfmTable,
						);
					if (startedParaOnCloseLine) {
						recordPrivateParaStart(
							line,
							lineIdx,
							startedPrivateFootnoteOnThisLine ? startedPrivateFootnoteQuoteDepth : undefined,
							startedPrivateFootnoteOnThisLine ? startedPrivateFootnoteBaseIndent : undefined,
						);
						privateParaOpen = true;
						privateParaIsSyntheticHtmlOpener = lineStartsSyntheticHtmlMarker;
						privateParaLines = [];
						lastPrivateParaLineIdx = -1;
						if (!lineStartsSyntheticHtmlMarker) {
							pushSourceLineToPrivatePara(lineIdx, true, startedPrivateFootnoteOnThisLine);
						}
					} else if (
						privateParaOpen &&
						!isMarkdownBlank(beforeClose) &&
						!(lineIdx === privateParaStartLineIdx && lineStartsSyntheticHtmlMarker)
					) {
						pushSourceLineToPrivatePara(lineIdx, false);
					}
					if (
						privateParaOpen &&
						lineIdx !== privateParaStartLineIdx &&
						lineStartsSyntheticHtmlMarker &&
						isMarkdownBlank(kept) &&
						isMarkdownBlank(beforeClose)
					) {
						if (inOuterParagraph || !isMarkdownBlank(line.slice(pos + closeRelEnd))) {
							pendingOuterSynCloseAmbiguity = true;
							pendingOuterSynCloseQuoteDepth = inOuterParagraph
								? outerParaStartQuoteDepth
								: lineStrip.quoteDepth;
							pendingOuterSynCloseBaseIndentCols = inOuterParagraph
								? outerParaBaseIndentCols
								: getPrivateContainerIndent(line, lineStrip);
						}
						privateParaOpen = false;
						privateParaIsSyntheticHtmlOpener = false;
						privateParaLines = [];
						lastPrivateParaLineIdx = -1;
						privateParaStartLineIdx = -1;
						privateParaStartQuoteDepth = 0;
						privateParaBaseIndentCols = 0;
					} else if (
						lineIdx === privateParaStartLineIdx &&
						privateParaIsSyntheticHtmlOpener &&
						privateParaLines.length === 0 &&
						isMarkdownBlank(kept) &&
						isMarkdownBlank(line.slice(pos + closeRelEnd))
					) {
						privateParaOpen = false;
						privateParaIsSyntheticHtmlOpener = false;
						privateParaStartLineIdx = -1;
					}
					lastClosedPrivateParaOpen = privateParaOpen;
					lastClosedPrivateParaIsSyntheticHtmlOpener = privateParaIsSyntheticHtmlOpener;
					lastClosedPrivateParaLines = privateParaLines.slice();
					lastClosedPrivateParaLastLineIdx = lastPrivateParaLineIdx;
					lastClosedPrivateParaStartLineIdx = privateParaStartLineIdx;
					lastClosedPrivateParaQuoteDepth = privateParaStartQuoteDepth;
					lastClosedPrivateParaBaseIndentCols = privateParaBaseIndentCols;
					lastClosedPrivateInTable = inPrivateGfmTable;
					lastClosedPrivateTableQuoteDepth = privateTableQuoteDepth;
					lastClosedPrivateTableBaseIndentCols = privateTableBaseIndentCols;
					lastClosedPrivateTableFrames = privateTableFrames.slice();
					lastClosedPrivateFootnoteBaseIndent = privateFootnoteBaseIndent;
					lastClosedPrivateFootnoteQuoteDepth = privateFootnoteQuoteDepth;
					lastClosedPrivateStartedFootnoteNonPara = lineStartedPrivateFootnoteNonPara;
					lastClosedPrivateListStack = privateListStack.map((frame) => ({ ...frame }));
					sourceContainerListStack = privateListStack.map((frame) => ({ ...frame }));
					sourceContainerFootnoteBaseIndent = privateFootnoteBaseIndent;
					sourceContainerFootnoteQuoteDepth = privateFootnoteQuoteDepth;
					sourceContainerParaOpen = privateParaOpen;
					sourceContainerParaIsSyntheticHtmlOpener = privateParaIsSyntheticHtmlOpener;
					sourceContainerParaLines = privateParaLines.slice();
					sourceContainerParaStartLineIdx = privateParaStartLineIdx;
					lastSourceParaLineIdx = lastPrivateParaLineIdx;
					sourceContainerParaQuoteDepth = privateParaStartQuoteDepth;
					sourceContainerParaBaseIndentCols = privateParaBaseIndentCols;
					sourceInGfmTable = inPrivateGfmTable;
					sourceTableQuoteDepth = privateTableQuoteDepth;
					sourceTableBaseIndentCols = privateTableBaseIndentCols;
					sourceTableFrames = privateTableFrames.slice();
					// Types 1-5 have already met their end condition here; otherwise the close check failed closed.
					if (activePrivateHtmlBlockType === 6 || activePrivateHtmlBlockType === 7) {
						sourceHtmlBlockType = activePrivateHtmlBlockType;
						sourceHtmlBlockQuoteDepth = activePrivateHtmlBlockQuoteDepth;
						sourceHtmlBlockListIndent = activePrivateHtmlBlockListIndent;
						sourceHtmlBlockListFrames = activePrivateHtmlBlockListFrames.slice();
					} else {
						sourceHtmlBlockType = 0;
						sourceHtmlBlockQuoteDepth = 0;
						sourceHtmlBlockListIndent = 0;
						sourceHtmlBlockListFrames = [];
					}
					privateInnerFence = null;
					privateInnerFenceFrames = [];
					privateInnerFenceIsPseudoInPara = false;
					activePrivateHtmlBlockType = 0;
					activePrivateHtmlBlockQuoteDepth = 0;
					activePrivateHtmlBlockListIndent = 0;
					activePrivateHtmlBlockListFrames = [];
					inPrivateGfmTable = false;
					privateTableFrames = [];
					privateFootnoteBaseIndent = 0;
					privateFootnoteQuoteDepth = 0;
					privateListStack = [];
					privateParaOpen = false;
					privateParaIsSyntheticHtmlOpener = false;
					privateParaLines = [];
					lastPrivateParaLineIdx = -1;
					privateParaStartLineIdx = -1;
					privateParaStartQuoteDepth = 0;
					privateParaBaseIndentCols = 0;
					privateParaChunks = [];
					privateHadDroppedUnmatchedTick = false;
					htmlPrivateRegionSawPercent = false;
					htmlPrivateRegionSawTick = false;
					innerObsidianOpenInHtml = false;
					innerObsidianHasContentInHtml = false;
					pos += closeRelEnd;
					privateMode = 'none';
					strippedCount += 1;
					touched = true;
				} else {
					if (privateInnerFence === null && !isMarkdownBlank(slice) && !isMarkdownBlank(lineStrip.rest)) {
						if (
							!privateParaOpen &&
							!lineStartedPrivateFootnoteNonPara &&
							!isPrivateNonParaLeaf(
								line,
								lineStrip,
								lineClosedPrivateParaBySetext,
								activePrivateHtmlBlockType !== 0,
								inPrivateGfmTable,
							)
						) {
							recordPrivateParaStart(
								line,
								lineIdx,
								startedPrivateFootnoteOnThisLine ? startedPrivateFootnoteQuoteDepth : undefined,
								startedPrivateFootnoteOnThisLine ? startedPrivateFootnoteBaseIndent : undefined,
							);
							privateParaOpen = true;
							privateParaIsSyntheticHtmlOpener = lineStartsSyntheticHtmlMarker;
							privateParaLines = [];
							lastPrivateParaLineIdx = -1;
							if (!lineStartsSyntheticHtmlMarker) {
								pushSourceLineToPrivatePara(lineIdx, true, startedPrivateFootnoteOnThisLine);
							}
						} else if (
							privateParaOpen &&
							!(lineIdx === privateParaStartLineIdx && lineStartsSyntheticHtmlMarker)
						) {
							pushSourceLineToPrivatePara(lineIdx, false);
						}
						if (privateParaOpen) {
							privateParaChunks.push(makePrivateChunk(lineIdx, slice, pos));
						}
					}
					pos = line.length;
				}
				continue;
			}

			// privateMode === 'obsidian'
			const closeIdx = line.indexOf('%%', pos);
			if (closeIdx !== -1) {
				const consumed = line.slice(pos, closeIdx);
				const closeTail = line.slice(closeIdx);
				if (HTML_OPEN_ANYWHERE_RE.test(consumed) || HTML_CLOSE_RE.test(consumed)) {
					failClosedAmbiguousPrivate = true;
				}
				if (OBSIDIAN_OPEN_RE.test(closeTail)) {
					failClosedAmbiguousPrivate = true;
				}
				if (consumed.trim().length > 0) {
					obsidianBlockHasContent = true;
				}
				if (!obsidianBlockHasContent) {
					failClosedAmbiguousPrivate = true;
				}
				let nextPos = closeIdx + 2;
				if (OBSIDIAN_PAIR_CLOSE_RE.test(closeTail)) {
					const pairMatch = /^%%[ \t]*\/private[ \t]*%%/i.exec(closeTail);
					if (pairMatch) {
						nextPos = closeIdx + pairMatch[0].length;
					} else {
						failClosedAmbiguousPrivate = true;
					}
				}
				if (privateInnerFence !== null) {
					failClosedAmbiguousPrivate = true;
				} else {
					checkPrivateCloseBacktickAmbiguity(
						lineIdx,
						consumed,
						pos,
						nextPos,
						startedPrivateHtmlOnThisLine,
						!wasOuterBeforeLine,
					);
				}
				const startedParaOnObsCloseLine =
					!privateParaOpen &&
					privateInnerFence === null &&
					!isMarkdownBlank(lineStrip.rest) &&
					!lineStartedPrivateFootnoteNonPara &&
					!isPrivateNonParaLeaf(
						line,
						lineStrip,
						lineClosedPrivateParaBySetext,
						activePrivateHtmlBlockType !== 0,
						inPrivateGfmTable,
					);
				if (startedParaOnObsCloseLine) {
					recordPrivateParaStart(
						line,
						lineIdx,
						startedPrivateFootnoteOnThisLine ? startedPrivateFootnoteQuoteDepth : undefined,
						startedPrivateFootnoteOnThisLine ? startedPrivateFootnoteBaseIndent : undefined,
					);
					privateParaOpen = true;
					privateParaIsSyntheticHtmlOpener = lineStartsSyntheticHtmlMarker;
					privateParaLines = [];
					lastPrivateParaLineIdx = -1;
					if (!lineStartsSyntheticHtmlMarker) {
						pushSourceLineToPrivatePara(lineIdx, true, startedPrivateFootnoteOnThisLine);
					}
				} else if (
					privateParaOpen &&
					!(lineIdx === privateParaStartLineIdx && lineStartsSyntheticHtmlMarker)
				) {
					pushSourceLineToPrivatePara(lineIdx, false);
				}
				lastClosedPrivateParaOpen = privateParaOpen;
				lastClosedPrivateParaIsSyntheticHtmlOpener = privateParaIsSyntheticHtmlOpener;
				lastClosedPrivateParaLines = privateParaLines.slice();
				lastClosedPrivateParaLastLineIdx = lastPrivateParaLineIdx;
				lastClosedPrivateParaStartLineIdx = privateParaStartLineIdx;
				lastClosedPrivateParaQuoteDepth = privateParaStartQuoteDepth;
				lastClosedPrivateParaBaseIndentCols = privateParaBaseIndentCols;
				lastClosedPrivateInTable = inPrivateGfmTable;
				lastClosedPrivateTableQuoteDepth = privateTableQuoteDepth;
				lastClosedPrivateTableBaseIndentCols = privateTableBaseIndentCols;
				lastClosedPrivateTableFrames = privateTableFrames.slice();
				lastClosedPrivateFootnoteBaseIndent = privateFootnoteBaseIndent;
				lastClosedPrivateFootnoteQuoteDepth = privateFootnoteQuoteDepth;
				lastClosedPrivateStartedFootnoteNonPara = lineStartedPrivateFootnoteNonPara;
				lastClosedPrivateListStack = privateListStack.map((frame) => ({ ...frame }));
				sourceContainerListStack = privateListStack.map((frame) => ({ ...frame }));
				sourceContainerFootnoteBaseIndent = privateFootnoteBaseIndent;
				sourceContainerFootnoteQuoteDepth = privateFootnoteQuoteDepth;
				sourceContainerParaOpen = privateParaOpen;
				sourceContainerParaIsSyntheticHtmlOpener = privateParaIsSyntheticHtmlOpener;
				sourceContainerParaLines = privateParaLines.slice();
				sourceContainerParaStartLineIdx = privateParaStartLineIdx;
				lastSourceParaLineIdx = lastPrivateParaLineIdx;
				sourceContainerParaQuoteDepth = privateParaStartQuoteDepth;
				sourceContainerParaBaseIndentCols = privateParaBaseIndentCols;
				sourceInGfmTable = inPrivateGfmTable;
				sourceTableQuoteDepth = privateTableQuoteDepth;
				sourceTableBaseIndentCols = privateTableBaseIndentCols;
				sourceTableFrames = privateTableFrames.slice();
				// Types 1-5 have already met their end condition here; otherwise the close check failed closed.
				if (activePrivateHtmlBlockType === 6 || activePrivateHtmlBlockType === 7) {
					sourceHtmlBlockType = activePrivateHtmlBlockType;
					sourceHtmlBlockQuoteDepth = activePrivateHtmlBlockQuoteDepth;
					sourceHtmlBlockListIndent = activePrivateHtmlBlockListIndent;
					sourceHtmlBlockListFrames = activePrivateHtmlBlockListFrames.slice();
				} else {
					sourceHtmlBlockType = 0;
					sourceHtmlBlockQuoteDepth = 0;
					sourceHtmlBlockListIndent = 0;
					sourceHtmlBlockListFrames = [];
				}
				privateInnerFence = null;
				privateInnerFenceFrames = [];
				privateInnerFenceIsPseudoInPara = false;
				activePrivateHtmlBlockType = 0;
				activePrivateHtmlBlockQuoteDepth = 0;
				activePrivateHtmlBlockListIndent = 0;
				activePrivateHtmlBlockListFrames = [];
				inPrivateGfmTable = false;
				privateTableFrames = [];
				privateFootnoteBaseIndent = 0;
				privateFootnoteQuoteDepth = 0;
				privateListStack = [];
				privateParaOpen = false;
				privateParaIsSyntheticHtmlOpener = false;
				privateParaLines = [];
				lastPrivateParaLineIdx = -1;
				privateParaStartLineIdx = -1;
				privateParaStartQuoteDepth = 0;
				privateParaBaseIndentCols = 0;
				privateParaChunks = [];
				privateHadDroppedUnmatchedTick = false;
				pos = nextPos;
				privateMode = 'none';
				obsidianBlockHasContent = false;
				strippedCount += 1;
				touched = true;
			} else {
				const consumed = line.slice(pos);
				if (privateInnerFence === null && !isMarkdownBlank(consumed) && !isMarkdownBlank(lineStrip.rest)) {
					if (
						!privateParaOpen &&
						!lineStartedPrivateFootnoteNonPara &&
						!isPrivateNonParaLeaf(
							line,
							lineStrip,
							lineClosedPrivateParaBySetext,
							activePrivateHtmlBlockType !== 0,
							inPrivateGfmTable,
						)
					) {
						recordPrivateParaStart(
							line,
							lineIdx,
							startedPrivateFootnoteOnThisLine ? startedPrivateFootnoteQuoteDepth : undefined,
							startedPrivateFootnoteOnThisLine ? startedPrivateFootnoteBaseIndent : undefined,
						);
						privateParaOpen = true;
						privateParaIsSyntheticHtmlOpener = lineStartsSyntheticHtmlMarker;
						privateParaLines = [];
						lastPrivateParaLineIdx = -1;
						if (!lineStartsSyntheticHtmlMarker) {
							pushSourceLineToPrivatePara(lineIdx, true, startedPrivateFootnoteOnThisLine);
						}
					} else if (
						privateParaOpen &&
						!(lineIdx === privateParaStartLineIdx && lineStartsSyntheticHtmlMarker)
					) {
						pushSourceLineToPrivatePara(lineIdx, false);
					}
					if (privateParaOpen) {
						privateParaChunks.push(makePrivateChunk(lineIdx, consumed, pos));
					}
				}
				if (HTML_OPEN_ANYWHERE_RE.test(consumed) || HTML_CLOSE_RE.test(consumed)) {
					failClosedAmbiguousPrivate = true;
				}
				if (consumed.trim().length > 0) {
					obsidianBlockHasContent = true;
				}
				pos = line.length;
			}
		}

		if (((lineInOuterHtmlBlock && !wasOuterBeforeLine) || lineStartsSyntheticHtmlMarker) && kept.includes('`')) {
			if (hasAnyPrivateMarker(kept)) {
				failClosedAmbiguousPrivate = true;
			}
			if (lineStartsSyntheticHtmlMarker) {
				stickyCommentAmbiguity = true;
				everOpenedContainerOrIndentedFence = true;
			}
		}
		if (
			privateMode !== 'none' &&
			(activePrivateHtmlBlockType === 1 ||
				activePrivateHtmlBlockType === 2 ||
				activePrivateHtmlBlockType === 3 ||
				activePrivateHtmlBlockType === 4 ||
				activePrivateHtmlBlockType === 5)
		) {
			const phbRest = startedPrivateHtmlOnThisLine
				? lineStrip.rest
				: measureFenceContainerPrefix(line, activePrivateHtmlBlockQuoteDepth).rest;
			if (matchesHtmlBlockEndCondition(activePrivateHtmlBlockType, phbRest)) {
				activePrivateHtmlBlockType = 0;
				activePrivateHtmlBlockListIndent = 0;
				activePrivateHtmlBlockListFrames = [];
			}
		}

		if (
			activeOuterHtmlBlockType === 1 ||
			activeOuterHtmlBlockType === 2 ||
			activeOuterHtmlBlockType === 3 ||
			activeOuterHtmlBlockType === 4 ||
			activeOuterHtmlBlockType === 5
		) {
			const hbRest = startedOuterHtmlOnThisLine
				? startedOuterHtmlLineRest
				: measureFenceContainerPrefix(line, activeOuterHtmlBlockQuoteDepth).rest;
			const sourceEnds = matchesHtmlBlockEndCondition(activeOuterHtmlBlockType, hbRest);
			if (touched) {
				const keptHbRest = !isMarkdownBlank(kept)
					? startedOuterHtmlOnThisLine
						? startedOuterHtmlFromFootnote
							? (() => {
									const keptOuterRest = stripContainerPrefixes(kept).rest;
									const keptFnM = FOOTNOTE_DEF_START_RE.exec(keptOuterRest);
									return keptFnM
										? stripContainerPrefixes(keptOuterRest.slice(keptFnM[0].length)).rest
										: keptOuterRest;
								})()
							: stripContainerPrefixes(kept).rest
						: measureFenceContainerPrefix(kept, activeOuterHtmlBlockQuoteDepth).rest
					: '';
				const keptEnds = matchesHtmlBlockEndCondition(activeOuterHtmlBlockType, keptHbRest);
				if (sourceEnds !== keptEnds) {
					failClosedAmbiguousPrivate = true;
				}
				if (sourceEnds || keptEnds) {
					activeOuterHtmlBlockType = 0;
					activeOuterHtmlBlockListIndent = 0;
					activeOuterHtmlBlockListFrames = [];
				}
			} else if (sourceEnds) {
				activeOuterHtmlBlockType = 0;
				activeOuterHtmlBlockListIndent = 0;
				activeOuterHtmlBlockListFrames = [];
			}
		}

		if (wasOuterBeforeLine && touched && !outerParaStateReplaced) {
			if (isMarkdownBlank(kept)) {
				inOuterParagraph = prevInOuterParagraph;
				outerParaStartQuoteDepth = prevOuterParaStartQuoteDepth;
				outerParaBaseIndentCols = prevOuterParaBaseIndentCols;
				outerParaLines.length = prevOuterParaLinesLen;
			} else if (inOuterParagraph && outerParaLines.length > prevOuterParaLinesLen) {
				const keptRest = prevInOuterParagraph
					? measureFenceContainerPrefix(kept, outerParaStartQuoteDepth).rest
					: stripContainerPrefixes(kept).rest;
				outerParaLines[outerParaLines.length - 1] = keptRest;
			}
		} else if (!wasOuterBeforeLine && inOuterParagraph) {
			outerParaLines.push(measureFenceContainerPrefix(line, outerParaStartQuoteDepth).rest);
		}

		if (touched) {
			strippedSinceBlank = true;
		}

		if (!touched || !isMarkdownBlank(kept) || (privateMode === 'none' && isMarkdownBlank(line))) {
			if (isMarkdownBlank(kept) && isMarkdownBlank(line)) {
				if (!gapFollowsStrippedLine || outLines.length === 0 || !isMarkdownBlank(outLines[outLines.length - 1] ?? '')) {
					outLines.push(kept);
				}
			} else {
				outLines.push(kept);
				gapFollowsStrippedLine = false;
			}
		} else {
			gapFollowsStrippedLine = true;
		}
	}

	if (
		privateMode !== 'none' ||
		failClosedAmbiguousPrivate ||
		(fence !== null && fence.sawPrivateMarker) ||
		((strippedCount > 0 || sawObsidianOpenInInlineSpan) && outsideObsidianCommentOpen)
	) {
		return { text: content, count: strippedCount, unclosed: true };
	}

	if (strippedCount === 0) {
		return { text: content, count: 0, unclosed: false };
	}

	const collapsed = `${hasBom ? '\uFEFF' : ''}${fmPrefix}${outLines.join('\n')}`;
	return {
		text: hasCrlf ? collapsed.replace(/\n/g, '\r\n') : collapsed,
		count: strippedCount,
		unclosed: false,
	};
}

/** The configured frontmatter key as the gate compares it: lower case and without a typed colon. */
export function normalizeExcludeKey(key: string): string {
	return key.trim().replace(/[\s:]+$/, '').toLowerCase() || 'sync';
}

/** Whether this value of the exclude key keeps a note out of the sync. */
export function isExcludeValue(value: unknown): boolean {
	// Obsidian reads `0` as a number.
	const text = typeof value === 'number' ? String(value) : value;
	return text === false || (typeof text === 'string' && (isClearNo(text) || /^(?:false|exclude)$/i.test(text)));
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

	const excludeKey = normalizeExcludeKey(config.excludeFrontmatterKey);
	const parsedFrontmatter = parseFrontmatter(content, new Set(['private', 'publish', 'sync', excludeKey]));
	if (parsedFrontmatter.malformed) {
		return {
			allowed: false,
			reason: 'Excluded because frontmatter could not be parsed safely',
			transformedContent: content,
			strippedBlockCount: 0,
		};
	}
	const { properties } = parsedFrontmatter;
	if (parsedFrontmatter.bodyStartIndex === 0 && hasDamagedFrontmatter(content, ['sync', excludeKey])) {
		return {
			allowed: false,
			reason: 'Excluded because the frontmatter at the start of the note is damaged',
			transformedContent: content,
			strippedBlockCount: 0,
		};
	}

	const hasDuplicatePublish =
		config.requirePublishFrontmatter && Boolean(parsedFrontmatter.duplicateKeys?.has('publish'));
	if (
		parsedFrontmatter.duplicateKeys?.has('private') ||
		parsedFrontmatter.duplicateKeys?.has(excludeKey) ||
		hasDuplicatePublish
	) {
		const dupKey = parsedFrontmatter.duplicateKeys?.has('private')
			? 'private'
			: parsedFrontmatter.duplicateKeys?.has(excludeKey)
				? excludeKey
				: 'publish';
		return {
			allowed: false,
			reason: `Excluded because frontmatter contains conflicting duplicate "${dupKey}" keys`,
			transformedContent: content,
			strippedBlockCount: 0,
		};
	}

	const hasComplexPublish =
		config.requirePublishFrontmatter && Boolean(parsedFrontmatter.complexKeys?.has('publish'));
	if (
		parsedFrontmatter.complexKeys?.has('private') ||
		parsedFrontmatter.complexKeys?.has(excludeKey) ||
		hasComplexPublish
	) {
		const complexKey = parsedFrontmatter.complexKeys?.has('private')
			? 'private'
			: parsedFrontmatter.complexKeys?.has(excludeKey)
				? excludeKey
				: 'publish';
		return {
			allowed: false,
			reason: `Excluded because frontmatter "${complexKey}" uses multi-line or tagged YAML syntax that cannot be evaluated safely`,
			transformedContent: content,
			strippedBlockCount: 0,
		};
	}

	const excludeValue = properties[excludeKey];
	if (isExcludeValue(excludeValue)) {
		return {
			allowed: false,
			reason: `Excluded by frontmatter "${excludeKey}: ${String(excludeValue)}"`,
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

	// An empty or unusual value is most likely meant as private, so only a clear no lets the note leave the vault.
	if (properties.private !== undefined && !isClearNo(properties.private)) {
		return {
			allowed: false,
			reason: `Excluded because frontmatter "${`private: ${properties.private}`.trim()}" is not set to "false"`,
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
				reason: 'Unclosed or ambiguous private block marker detected',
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
