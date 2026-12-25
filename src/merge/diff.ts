export type DiffLineType = 'context' | 'add' | 'remove';

export interface DiffLine {
	type: DiffLineType;
	text: string;
	oldLineNumber: number | null;
	newLineNumber: number | null;
}

export interface DiffHunk {
	oldStart: number;
	oldCount: number;
	newStart: number;
	newCount: number;
	lines: DiffLine[];
}

export interface LineDiffResult {
	lines: DiffLine[];
	hunks: DiffHunk[];
	additions: number;
	deletions: number;
	identical: boolean;
	isBinary?: boolean;
}

const MAX_MYERS_COMBINED_LINES = 200_000;
const MAX_MYERS_EDIT_DISTANCE = 500;

function splitLines(text: string): string[] {
	if (text.length === 0) {
		return [];
	}
	return text.replace(/\r\n/g, '\n').split('\n');
}

function computeDiffFromArrays(a: readonly string[], b: readonly string[], contextLines: number): LineDiffResult {
	const rawLines =
		a.length + b.length > MAX_MYERS_COMBINED_LINES
			? fallbackLineDiff(a, b)
			: (myersLineDiffBounded(a, b) ?? fallbackLineDiff(a, b));

	let additions = 0;
	let deletions = 0;
	for (const line of rawLines) {
		if (line.type === 'add') {
			additions += 1;
		} else if (line.type === 'remove') {
			deletions += 1;
		}
	}

	const hunks = groupIntoHunks(rawLines, contextLines);
	return {
		lines: rawLines,
		hunks,
		additions,
		deletions,
		identical: additions === 0 && deletions === 0,
	};
}

/**
 * Computes a raw line diff where trailing newlines yield a final empty element
 * so 3-way merge span indexing preserves trailing newline transitions faithfully.
 */
export function computeRawLineDiff(beforeText: string, afterText: string, contextLines = 0): LineDiffResult {
	return computeDiffFromArrays(splitLines(beforeText), splitLines(afterText), contextLines);
}

/**
 * Computes a deterministic line-level diff using Myers' shortest edit script
 * bounded by MAX_MYERS_EDIT_DISTANCE so large divergent files never exhaust mobile RAM.
 */
export function computeLineDiff(beforeText: string, afterText: string, contextLines = 3): LineDiffResult {
	const normBefore = beforeText.replace(/\r\n/g, '\n');
	const normAfter = afterText.replace(/\r\n/g, '\n');
	const bothTerminatedOrEmpty =
		(normBefore.length === 0 || normBefore.endsWith('\n')) &&
		(normAfter.length === 0 || normAfter.endsWith('\n'));
	const splitTerminated = (norm: string): string[] =>
		norm.length === 0 ? [] : norm.slice(0, -1).split('\n');
	if (bothTerminatedOrEmpty) {
		return computeDiffFromArrays(splitTerminated(normBefore), splitTerminated(normAfter), contextLines);
	}
	// Only one side ends with a newline: do not show the end of file as an extra blank line, unless that
	// newline is the whole difference.
	const dropFinalNewline = (norm: string): string => (norm.endsWith('\n') ? norm.slice(0, -1) : norm);
	const onlyNewlineDiffers = dropFinalNewline(normBefore) === dropFinalNewline(normAfter);
	const split = (norm: string): string[] =>
		norm.length === 0 || onlyNewlineDiffers ? splitLines(norm) : dropFinalNewline(norm).split('\n');
	return computeDiffFromArrays(split(normBefore), split(normAfter), contextLines);
}

function myersLineDiffBounded(a: readonly string[], b: readonly string[]): DiffLine[] | null {
	const n = a.length;
	const m = b.length;
	const maxD = Math.min(n + m, MAX_MYERS_EDIT_DISTANCE);
	const v = new Map<number, number>();
	v.set(1, 0);
	const trace: Array<Map<number, number>> = [];

	let foundD = -1;
	for (let d = 0; d <= maxD; d += 1) {
		trace.push(new Map(v));
		for (let k = -d; k <= d; k += 2) {
			const vMinus = v.get(k - 1) ?? 0;
			const vPlus = v.get(k + 1) ?? 0;
			let x: number;
			if (k === -d || (k !== d && vMinus < vPlus)) {
				x = vPlus;
			} else {
				x = vMinus + 1;
			}
			let y = x - k;
			while (x < n && y < m && a[x] === b[y]) {
				x += 1;
				y += 1;
			}
			v.set(k, x);
			if (x >= n && y >= m) {
				foundD = d;
				break;
			}
		}
		if (foundD !== -1) {
			break;
		}
	}

	if (foundD === -1) {
		return null;
	}

	const edits: Array<{ type: DiffLineType; oldIdx: number | null; newIdx: number | null; text: string }> = [];
	let x = n;
	let y = m;

	for (let d = foundD; d >= 0; d -= 1) {
		const prevV = trace[d] ?? new Map<number, number>();
		const k = x - y;
		const vMinus = prevV.get(k - 1) ?? 0;
		const vPlus = prevV.get(k + 1) ?? 0;
		const prevK = k === -d || (k !== d && vMinus < vPlus) ? k + 1 : k - 1;
		const prevX = prevV.get(prevK) ?? 0;
		const prevY = prevX - prevK;

		while (x > prevX && y > prevY) {
			edits.push({ type: 'context', oldIdx: x, newIdx: y, text: a[x - 1] ?? '' });
			x -= 1;
			y -= 1;
		}

		if (d > 0) {
			if (x === prevX) {
				edits.push({ type: 'add', oldIdx: null, newIdx: y, text: b[y - 1] ?? '' });
				y -= 1;
			} else {
				edits.push({ type: 'remove', oldIdx: x, newIdx: null, text: a[x - 1] ?? '' });
				x -= 1;
			}
		}
	}

	edits.reverse();
	return edits.map((item) => ({
		type: item.type,
		text: item.text,
		oldLineNumber: item.oldIdx,
		newLineNumber: item.newIdx,
	}));
}

function fallbackLineDiff(a: readonly string[], b: readonly string[]): DiffLine[] {
	const result: DiffLine[] = [];
	let prefix = 0;
	while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
		result.push({
			type: 'context',
			text: a[prefix] ?? '',
			oldLineNumber: prefix + 1,
			newLineNumber: prefix + 1,
		});
		prefix += 1;
	}

	let suffix = 0;
	while (
		suffix < a.length - prefix &&
		suffix < b.length - prefix &&
		a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
	) {
		suffix += 1;
	}

	for (let i = prefix; i < a.length - suffix; i += 1) {
		result.push({ type: 'remove', text: a[i] ?? '', oldLineNumber: i + 1, newLineNumber: null });
	}
	for (let j = prefix; j < b.length - suffix; j += 1) {
		result.push({ type: 'add', text: b[j] ?? '', oldLineNumber: null, newLineNumber: j + 1 });
	}
	for (let k = 0; k < suffix; k += 1) {
		const oldIdx = a.length - suffix + k;
		const newIdx = b.length - suffix + k;
		result.push({
			type: 'context',
			text: a[oldIdx] ?? '',
			oldLineNumber: oldIdx + 1,
			newLineNumber: newIdx + 1,
		});
	}

	return result;
}

function groupIntoHunks(lines: readonly DiffLine[], contextLines: number): DiffHunk[] {
	const changedIndices: number[] = [];
	for (let i = 0; i < lines.length; i += 1) {
		if (lines[i]?.type !== 'context') {
			changedIndices.push(i);
		}
	}
	if (changedIndices.length === 0) {
		return [];
	}

	const ranges: Array<{ start: number; end: number }> = [];
	for (const idx of changedIndices) {
		const start = Math.max(0, idx - contextLines);
		const end = Math.min(lines.length - 1, idx + contextLines);
		const prev = ranges[ranges.length - 1];
		if (prev && start <= prev.end + 1) {
			prev.end = Math.max(prev.end, end);
		} else {
			ranges.push({ start, end });
		}
	}

	return ranges.map((range) => {
		const slice = lines.slice(range.start, range.end + 1);
		let oldStart = 0;
		let newStart = 0;
		let oldCount = 0;
		let newCount = 0;
		let foundOld = false;
		let foundNew = false;

		for (const item of slice) {
			if (item.oldLineNumber !== null) {
				if (!foundOld) {
					oldStart = item.oldLineNumber;
					foundOld = true;
				}
				oldCount += 1;
			}
			if (item.newLineNumber !== null) {
				if (!foundNew) {
					newStart = item.newLineNumber;
					foundNew = true;
				}
				newCount += 1;
			}
		}

		if (!foundOld) {
			for (let p = range.start - 1; p >= 0; p -= 1) {
				const prevOld = lines[p]?.oldLineNumber;
				if (prevOld !== null && prevOld !== undefined) {
					oldStart = prevOld;
					break;
				}
			}
		}
		if (!foundNew) {
			for (let p = range.start - 1; p >= 0; p -= 1) {
				const prevNew = lines[p]?.newLineNumber;
				if (prevNew !== null && prevNew !== undefined) {
					newStart = prevNew;
					break;
				}
			}
		}

		return {
			oldStart,
			oldCount,
			newStart,
			newCount,
			lines: slice,
		};
	});
}
