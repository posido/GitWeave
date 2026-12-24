import { describe, expect, it } from 'vitest';
import { computeLineDiff } from '../src/merge/diff';
import { mergeThreeWay } from '../src/merge/three-way';

describe('line diff and pure 3-way merge', () => {
	it('computes accurate additions, deletions, and hunks', () => {
		const diff = computeLineDiff('a\nb\nc\nd', 'a\nb-edited\nc\nd\ne');
		expect(diff.identical).toBe(false);
		expect(diff.additions).toBe(2);
		expect(diff.deletions).toBe(1);
		expect(diff.hunks.length).toBeGreaterThanOrEqual(1);
	});

	it('cleanly merges non-overlapping concurrent edits', () => {
		const base = 'line 1\nline 2\nline 3\nline 4\nline 5';
		const local = 'line 1 local\nline 2\nline 3\nline 4\nline 5';
		const remote = 'line 1\nline 2\nline 3\nline 4\nline 5 remote';

		const merged = mergeThreeWay(base, local, remote);
		expect(merged.clean).toBe(true);
		expect(merged.conflicts).toHaveLength(0);
		expect(merged.mergedText).toBe('line 1 local\nline 2\nline 3\nline 4\nline 5 remote');
	});

	it('cleanly merges identical concurrent edits without false conflict', () => {
		const base = 'alpha\nbeta';
		const edited = 'alpha\nbeta updated';
		const merged = mergeThreeWay(base, edited, edited);
		expect(merged.clean).toBe(true);
		expect(merged.mergedText).toBe(edited);
	});

	it('emits structured conflict hunk and Git markers on overlapping edits', () => {
		const base = 'title\nbody\nfooter';
		const local = 'title\nlocal body\nfooter';
		const remote = 'title\nremote body\nfooter';

		const merged = mergeThreeWay(base, local, remote);
		expect(merged.clean).toBe(false);
		expect(merged.conflicts).toHaveLength(1);
		expect(merged.conflicts[0]?.localLines).toEqual(['local body']);
		expect(merged.conflicts[0]?.remoteLines).toEqual(['remote body']);
		expect(merged.mergedText).toContain('<<<<<<< LOCAL');
		expect(merged.mergedText).toContain('>>>>>>> REMOTE');
	});
});
