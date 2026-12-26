import type { CommitFileChange, FileCommitEntry, GitForgeProvider } from '../providers/provider';
import { tryDecodeStrictUtf8Text } from '../util/encoding';
import { isSafeRelativePath, stripPrefix } from '../util/paths';

export const NOTE_HISTORY_PAGE_SIZE = 25;

/** Names that one page follows back at most. Older ones come with the next page. */
const MAX_RENAMES_PER_PAGE = 5;

/** Removed files per commit that are compared with a new note to find its earlier name. */
const MAX_RENAME_CANDIDATES = 6;

export interface NoteHistoryEntry extends FileCommitEntry {
	/** Path of the note in the repository at this commit. */
	remotePath: string;
}

/** Where the next page of a note's history starts. */
export interface NoteHistoryCursor {
	remotePath: string;
	/** Branch or commit whose history is read. */
	ref: string;
	page: number;
	/** Commit that belongs to the newer name of the note and was already listed there. */
	skipSha?: string;
	/** Oldest commit that was listed for this path so far. */
	oldestSha?: string;
}

export interface NoteHistoryPage {
	entries: NoteHistoryEntry[];
	next: NoteHistoryCursor | null;
	/** Why it is unknown whether the note had another name before these commits. */
	renameCheckError?: string;
}

export interface NoteHistorySource {
	provider: GitForgeProvider;
	owner: string;
	repo: string;
	/** Synced folder of the repository. A note that came from elsewhere starts its history here. */
	remoteFolder: string;
	isEncrypted: boolean;
	/** Decrypted content of a file at a commit. `null` if it cannot be read. */
	readContent: (commitSha: string, remotePath: string) => Promise<Uint8Array | null>;
}

/** One page of a note's versions, newest first, across its earlier names. */
export async function loadNoteHistoryPage(
	source: NoteHistorySource,
	start: NoteHistoryCursor,
	limit = NOTE_HISTORY_PAGE_SIZE,
): Promise<NoteHistoryPage> {
	const { provider, owner, repo } = source;
	const entries: NoteHistoryEntry[] = [];
	let cursor = start;
	for (let renames = 0; ; renames += 1) {
		const { remotePath, ref, page, skipSha } = cursor;
		const listed = await provider.listFileHistory(owner, repo, ref, remotePath, limit, page);
		const hasMore = listed.length >= limit;
		let batch = listed.filter((entry) => entry.sha !== skipSha);
		const oldestSha = batch.at(-1)?.sha ?? cursor.oldestSha;
		let previousPath: string | null = null;
		let renamedIn: string | undefined;
		let hasOlder = hasMore;
		let renameCheckError: string | undefined;
		if (oldestSha && (!hasMore || provider.kind === 'gitlab')) {
			try {
				renamedIn = oldestSha;
				let changes = await provider.getCommitChanges(owner, repo, oldestSha);
				if (provider.kind === 'gitlab' && !changes.some((change) => change.path === remotePath)) {
					// This server followed the rename without saying so: the list continues under the earlier name.
					const own = await cutAtRename(source, batch, remotePath);
					if (own) {
						batch = own.batch;
						changes = own.changes;
						renamedIn = batch.at(-1)?.sha;
						hasOlder = false;
					}
				}
				const status = changes.find((change) => change.path === remotePath)?.status;
				if (status === 'renamed') {
					// Whatever such a server lists from here on belongs to the earlier name.
					hasOlder = false;
				} else if (status === 'modified' && batch.length > 0) {
					// This was not the note's first commit, so the server sent fewer entries than asked for.
					hasOlder = true;
				}
				if (renamedIn) {
					previousPath = await findPreviousPath(source, renamedIn, remotePath, changes);
				}
			} catch (error: unknown) {
				// The versions found so far are still worth showing.
				renameCheckError = error instanceof Error ? error.message : String(error);
			}
		}
		entries.push(...batch.map((entry) => ({ ...entry, remotePath })));
		if (previousPath && renamedIn) {
			cursor = { remotePath: previousPath, ref: renamedIn, page: 1, skipSha: renamedIn };
		} else {
			return {
				entries,
				next: hasOlder ? { ...cursor, page: page + 1, oldestSha } : null,
				...(renameCheckError ? { renameCheckError } : {}),
			};
		}
		if (entries.length >= limit || renames >= MAX_RENAMES_PER_PAGE) {
			return { entries, next: cursor };
		}
	}
}

/** The commits of `batch` that changed the note under its current name, and what the oldest of them changed. */
async function cutAtRename(
	source: NoteHistorySource,
	batch: readonly FileCommitEntry[],
	remotePath: string,
): Promise<{ batch: FileCommitEntry[]; changes: CommitFileChange[] } | null> {
	let own: { batch: FileCommitEntry[]; changes: CommitFileChange[] } | null = null;
	let from = 0;
	let to = batch.length - 1;
	while (from < to) {
		const middle = Math.floor((from + to) / 2);
		const changes = await source.provider.getCommitChanges(source.owner, source.repo, batch[middle]?.sha ?? '');
		if (changes.some((change) => change.path === remotePath)) {
			own = { batch: batch.slice(0, middle + 1), changes };
			from = middle + 1;
		} else {
			to = middle;
		}
	}
	return own;
}

/** What the note was called before a commit gave it its current name. `null` if the commit created it. */
async function findPreviousPath(
	source: NoteHistorySource,
	commitSha: string,
	remotePath: string,
	changes: readonly CommitFileChange[],
): Promise<string | null> {
	const isInScope = (path: string | undefined): path is string =>
		path !== undefined &&
		path !== remotePath &&
		isSafeRelativePath(path) &&
		Boolean(stripPrefix(path, source.remoteFolder));
	const own = changes.find((change) => change.path === remotePath && change.status !== 'removed');
	if (own?.status === 'renamed') {
		return isInScope(own.previousPath) ? own.previousPath : null;
	}
	// Forgejo reports no renames, and no host recognizes them between encrypted files.
	if (own?.status !== 'added' || (source.provider.kind !== 'forgejo' && !source.isEncrypted)) {
		return null;
	}
	const candidates = changes
		.filter((change) => change.status === 'removed')
		.map((change) => change.path)
		.filter((path) => isInScope(path) && extensionOf(path) === extensionOf(remotePath))
		.sort((a, b) => Number(baseNameOf(b) === baseNameOf(remotePath)) - Number(baseNameOf(a) === baseNameOf(remotePath)))
		.slice(0, MAX_RENAME_CANDIDATES);
	const content = candidates.length > 0 ? await source.readContent(commitSha, remotePath) : null;
	if (!content || content.byteLength === 0) {
		return null;
	}
	for (const path of candidates) {
		const versions = await source.provider.listFileHistory(source.owner, source.repo, commitSha, path, 2);
		const lastSha = versions.find((entry) => entry.sha !== commitSha)?.sha;
		const previous = lastSha ? await source.readContent(lastSha, path) : null;
		if (previous && isSameNote(previous, content)) {
			return path;
		}
	}
	return null;
}

/** Git's own rule for renames: at least half of the content stayed the same. */
export function isSameNote(before: Uint8Array, after: Uint8Array): boolean {
	if (before.byteLength === after.byteLength && before.every((byte, index) => byte === after[index])) {
		return true;
	}
	const beforeText = tryDecodeStrictUtf8Text(before);
	const afterText = tryDecodeStrictUtf8Text(after);
	if (beforeText === null || afterText === null) {
		return false;
	}
	const beforeLines = countLines(beforeText);
	const afterLines = countLines(afterText);
	const total = (lines: ReadonlyMap<string, number>): number => [...lines.values()].reduce((sum, count) => sum + count, 0);
	const shared = [...beforeLines].reduce((sum, [line, count]) => sum + Math.min(count, afterLines.get(line) ?? 0), 0);
	return shared > 0 && shared * 2 >= Math.max(total(beforeLines), total(afterLines));
}

/** How often each line occurs, without empty ones and the marks around frontmatter. */
function countLines(text: string): Map<string, number> {
	const counts = new Map<string, number>();
	for (const line of text.split('\n').map((item) => item.trim())) {
		if (line !== '' && line !== '---') {
			counts.set(line, (counts.get(line) ?? 0) + 1);
		}
	}
	return counts;
}

export function baseNameOf(path: string): string {
	return path.slice(path.lastIndexOf('/') + 1);
}

export function extensionOf(path: string): string {
	const name = baseNameOf(path);
	const dot = name.lastIndexOf('.');
	return dot > 0 ? name.slice(dot).toLowerCase() : '';
}
