import { isRefusal } from '../providers/http';
import type { CommitFileChange, FileCommitEntry, GitForgeProvider } from '../providers/provider';
import { tryDecodeStrictUtf8Text } from '../util/encoding';
import { isSafeRelativePath, stripPrefix } from '../util/paths';
import { mayRemovePaths } from './commit-claim';

export const NOTE_HISTORY_PAGE_SIZE = 25;

/** Names that one page follows back at most. Older ones come with the next page. */
const MAX_RENAMES_PER_PAGE = 5;

/** Commits that are checked for a rename at the same time. */
const PARALLEL_CHECKS = 5;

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
	commitMessageTemplate: string;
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
		const batch = listed.filter((entry) => entry.sha !== skipSha);
		const oldestSha = batch.at(-1)?.sha ?? cursor.oldestSha;
		const { renamedIn, previousPath, isShortPage, error } = await findRename(
			source,
			batch,
			remotePath,
			hasMore ? undefined : oldestSha,
		);
		// Older commits in the list belong to another note, or to a time when this one had the same name before.
		const own = renamedIn === undefined ? batch : batch.slice(0, batch.findIndex(({ sha }) => sha === renamedIn) + 1);
		entries.push(...own.map((entry) => ({ ...entry, remotePath })));
		if (previousPath === undefined || renamedIn === undefined) {
			const hasOlder = renamedIn === undefined && (hasMore || (isShortPage === true && batch.length > 0));
			return {
				entries,
				next: hasOlder ? { ...cursor, page: page + 1, oldestSha } : null,
				...(error === undefined ? {} : { renameCheckError: error }),
			};
		}
		cursor = { remotePath: previousPath, ref: renamedIn, page: 1, skipSha: renamedIn };
		if (entries.length >= limit || renames >= MAX_RENAMES_PER_PAGE) {
			return { entries, next: cursor };
		}
	}
}

interface RenameCheck {
	/** Newest commit that gave the note its current name. The history under this name ends there. */
	renamedIn?: string;
	/** What the note was called before, if that name belongs to the synced folder. */
	previousPath?: string;
	/** The last commit did not create the note, so the server sent fewer entries than asked for. */
	isShortPage?: boolean;
	/** Why a commit could not be checked. */
	error?: string;
}

/**
 * Finds the newest commit of `batch` that renamed the note. The list can go on behind it, because the note had
 * the same name before, or because the server follows renames without saying so. `lastSha` is the oldest commit
 * of a list that is complete.
 */
async function findRename(
	source: NoteHistorySource,
	batch: readonly FileCommitEntry[],
	remotePath: string,
	lastSha: string | undefined,
): Promise<RenameCheck> {
	const { provider, owner, repo, commitMessageTemplate } = source;
	const suspects = batch
		.filter(({ sha, message }) => sha !== lastSha && mayRemovePaths(message, commitMessageTemplate))
		.map(({ sha }) => sha);
	if (lastSha !== undefined) {
		suspects.push(lastSha);
	}
	const result: RenameCheck = {};
	for (let start = 0; start < suspects.length; start += PARALLEL_CHECKS) {
		const shas = suspects.slice(start, start + PARALLEL_CHECKS);
		const checks = await Promise.allSettled(shas.map((sha) => provider.getCommitChanges(owner, repo, sha)));
		for (const [index, check] of checks.entries()) {
			const sha = shas[index];
			try {
				if (check.status === 'rejected') {
					throw check.reason;
				}
				const previousPath = await findPreviousPath(source, sha ?? '', remotePath, check.value);
				if (previousPath !== null) {
					return { renamedIn: sha, previousPath };
				}
				const status = check.value.find((change) => change.path === remotePath)?.status;
				if (status === 'renamed' && (sha === lastSha || provider.kind === 'gitlab')) {
					return { renamedIn: sha };
				}
				result.isShortPage = sha === lastSha && status === 'modified';
			} catch (error: unknown) {
				// The versions found so far are still worth showing.
				result.error ??= error instanceof Error ? error.message : String(error);
				if (isRefusal(error)) {
					return result;
				}
			}
		}
	}
	return result;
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
