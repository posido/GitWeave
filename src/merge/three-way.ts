import { computeRawLineDiff } from './diff';

export interface ConflictHunk {
	id: string;
	baseLines: string[];
	localLines: string[];
	remoteLines: string[];
}

export interface ThreeWayMergeResult {
	clean: boolean;
	mergedText: string;
	conflicts: ConflictHunk[];
}

interface EditSpan {
	baseStart: number;
	baseEnd: number;
	replacement: string[];
}

function splitLines(text: string): string[] {
	if (text.length === 0) {
		return [];
	}
	return text.replace(/\r\n/g, '\n').split('\n');
}

function pushLines(target: string[], lines: readonly string[]): void {
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i];
		if (line !== undefined) {
			target.push(line);
		}
	}
}

function extractEditSpans(baseText: string, modifiedText: string): EditSpan[] {
	const diff = computeRawLineDiff(baseText, modifiedText, 0);
	const spans: EditSpan[] = [];

	let baseCursor = 0;
	let current: EditSpan | null = null;

	const flush = (): void => {
		if (current) {
			spans.push(current);
			current = null;
		}
	};

	for (const line of diff.lines) {
		if (line.type === 'context') {
			flush();
			baseCursor += 1;
		} else if (line.type === 'remove') {
			if (!current) {
				current = { baseStart: baseCursor, baseEnd: baseCursor + 1, replacement: [] };
			} else {
				current.baseEnd = baseCursor + 1;
			}
			baseCursor += 1;
		} else {
			if (!current) {
				current = { baseStart: baseCursor, baseEnd: baseCursor, replacement: [line.text] };
			} else {
				current.replacement.push(line.text);
			}
		}
	}
	flush();
	return spans;
}

function arraysEqual(left: readonly string[], right: readonly string[]): boolean {
	if (left.length !== right.length) {
		return false;
	}
	for (let i = 0; i < left.length; i += 1) {
		if (left[i] !== right[i]) {
			return false;
		}
	}
	return true;
}

function applySpansToRegion(
	baseLines: readonly string[],
	regionStart: number,
	regionEnd: number,
	spans: readonly EditSpan[],
): string[] {
	const out: string[] = [];
	let cursor = regionStart;
	for (const span of spans) {
		while (cursor < span.baseStart) {
			const line = baseLines[cursor];
			if (line !== undefined) {
				out.push(line);
			}
			cursor += 1;
		}
		for (const rep of span.replacement) {
			out.push(rep);
		}
		cursor = span.baseEnd;
	}
	while (cursor < regionEnd) {
		const line = baseLines[cursor];
		if (line !== undefined) {
			out.push(line);
		}
		cursor += 1;
	}
	return out;
}

function spansOverlap(a: EditSpan, b: EditSpan): boolean {
	if (a.baseStart === a.baseEnd && b.baseStart === b.baseEnd) {
		return a.baseStart === b.baseStart;
	}
	return a.baseStart < b.baseEnd && b.baseStart < a.baseEnd;
}

/**
 * Pure zero-dependency 3-way line merge.
 * Cleanly merges non-overlapping edits and identical concurrent edits; emits
 * structured conflict hunks and standard Git conflict markers on true overlaps.
 */
export function mergeThreeWay(baseText: string, localText: string, remoteText: string): ThreeWayMergeResult {
	const normalizedBase = baseText.replace(/\r\n/g, '\n');
	const normalizedLocal = localText.replace(/\r\n/g, '\n');
	const normalizedRemote = remoteText.replace(/\r\n/g, '\n');

	if (normalizedLocal === normalizedRemote) {
		return { clean: true, mergedText: normalizedLocal, conflicts: [] };
	}
	if (normalizedLocal === normalizedBase) {
		return { clean: true, mergedText: normalizedRemote, conflicts: [] };
	}
	if (normalizedRemote === normalizedBase) {
		return { clean: true, mergedText: normalizedLocal, conflicts: [] };
	}

	const baseLines = splitLines(normalizedBase);
	const localSpans = extractEditSpans(normalizedBase, normalizedLocal);
	const remoteSpans = extractEditSpans(normalizedBase, normalizedRemote);

	const mergedLines: string[] = [];
	const conflicts: ConflictHunk[] = [];

	let baseCursor = 0;
	let li = 0;
	let ri = 0;

	while (li < localSpans.length || ri < remoteSpans.length) {
		const lSpan = localSpans[li];
		const rSpan = remoteSpans[ri];

		if (lSpan && (!rSpan || (lSpan.baseEnd <= rSpan.baseStart && !spansOverlap(lSpan, rSpan)))) {
			while (baseCursor < lSpan.baseStart) {
				mergedLines.push(baseLines[baseCursor] ?? '');
				baseCursor += 1;
			}
			pushLines(mergedLines, lSpan.replacement);
			baseCursor = lSpan.baseEnd;
			li += 1;
			continue;
		}

		if (rSpan && (!lSpan || (rSpan.baseEnd <= lSpan.baseStart && !spansOverlap(lSpan, rSpan)))) {
			while (baseCursor < rSpan.baseStart) {
				mergedLines.push(baseLines[baseCursor] ?? '');
				baseCursor += 1;
			}
			pushLines(mergedLines, rSpan.replacement);
			baseCursor = rSpan.baseEnd;
			ri += 1;
			continue;
		}

		// Overlapping cluster: collect all transitively overlapping local and remote spans.
		if (!lSpan || !rSpan) {
			break;
		}
		let regionStart = Math.min(lSpan.baseStart, rSpan.baseStart);
		let regionEnd = Math.max(lSpan.baseEnd, rSpan.baseEnd);
		const clusterLocal: EditSpan[] = [lSpan];
		const clusterRemote: EditSpan[] = [rSpan];
		li += 1;
		ri += 1;

		let expanded = true;
		while (expanded) {
			expanded = false;
			const nextL = localSpans[li];
			if (nextL && nextL.baseStart <= regionEnd) {
				clusterLocal.push(nextL);
				regionStart = Math.min(regionStart, nextL.baseStart);
				regionEnd = Math.max(regionEnd, nextL.baseEnd);
				li += 1;
				expanded = true;
			}
			const nextR = remoteSpans[ri];
			if (nextR && nextR.baseStart <= regionEnd) {
				clusterRemote.push(nextR);
				regionStart = Math.min(regionStart, nextR.baseStart);
				regionEnd = Math.max(regionEnd, nextR.baseEnd);
				ri += 1;
				expanded = true;
			}
		}

		while (baseCursor < regionStart) {
			mergedLines.push(baseLines[baseCursor] ?? '');
			baseCursor += 1;
		}

		const localOut = applySpansToRegion(baseLines, regionStart, regionEnd, clusterLocal);
		const remoteOut = applySpansToRegion(baseLines, regionStart, regionEnd, clusterRemote);

		if (arraysEqual(localOut, remoteOut)) {
			pushLines(mergedLines, localOut);
		} else {
			const sharedTrailingEol =
				regionEnd === baseLines.length &&
				localOut.length >= 2 &&
				remoteOut.length >= 2 &&
				localOut[localOut.length - 1] === '' &&
				remoteOut[remoteOut.length - 1] === '';
			const conflictLocal = sharedTrailingEol ? localOut.slice(0, -1) : localOut;
			const conflictRemote = sharedTrailingEol ? remoteOut.slice(0, -1) : remoteOut;
			const conflictId = `conflict-${conflicts.length + 1}`;
			const baseRegion = baseLines.slice(regionStart, regionEnd);
			conflicts.push({
				id: conflictId,
				baseLines: baseRegion,
				localLines: conflictLocal,
				remoteLines: conflictRemote,
			});
			mergedLines.push('<<<<<<< LOCAL');
			pushLines(mergedLines, conflictLocal);
			mergedLines.push('=======');
			pushLines(mergedLines, conflictRemote);
			mergedLines.push('>>>>>>> REMOTE');
			if (sharedTrailingEol) {
				mergedLines.push('');
			}
		}

		baseCursor = regionEnd;
	}

	while (baseCursor < baseLines.length) {
		mergedLines.push(baseLines[baseCursor] ?? '');
		baseCursor += 1;
	}

	return {
		clean: conflicts.length === 0,
		mergedText: mergedLines.join('\n'),
		conflicts,
	};
}
