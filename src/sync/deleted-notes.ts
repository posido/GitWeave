import { ForgeHttpError } from '../providers/http';
import type {
	CommitFileChange,
	CommitPointer,
	GitForgeProvider,
	RemoteBranchTree,
	RemoteTreeEntry,
} from '../providers/provider';
import { isSafeRelativePath, stripPrefix } from '../util/paths';
import { baseNameOf, extensionOf, isSameNote } from './note-history';

/** Commits whose changes are read one by one. */
const MAX_CHECKED_COMMITS = 60;
/** Commits that are listed to find the ones worth checking. */
const MAX_LISTED_COMMITS = 500;
/** Older versions of the repository that are compared with today's. */
const MAX_COMPARED_TREES = 12;
/** GitLab sends 100 files per request, so large repositories get fewer comparisons there. */
const MAX_GITLAB_TREE_REQUESTS = 300;
/** Files that are downloaded to recognize renames the host does not report. */
const MAX_COMPARED_FILES = 40;
/** Files missing in the vault that are downloaded to recognize renames since the last sync. */
const MAX_COMPARED_PENDING = 20;
/** New files that are compared with a missing one. */
const MAX_RENAME_CANDIDATES = 6;
const PARALLEL_REQUESTS = 4;
const EMPTY_BLOB_SHA = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';

export interface DeletedNote {
	/** Path inside the mapped folder. */
	path: string;
	remotePath: string;
	/** Commit that deleted the note, if that commit was checked. */
	deletedIn?: CommitPointer;
	/** Newest compared commit that still contains the note. */
	lastSeenIn?: CommitPointer;
	/** Deleted in the vault, but not yet on the host. */
	isPending?: boolean;
	/** Path of a file that took its place: the note was probably only moved or renamed. */
	movedTo?: string;
}

export interface DeletedNotesResult {
	notes: DeletedNote[];
	/** Date of the oldest commit that was looked at. */
	searchedSince: string | null;
	/** Some commits were skipped, so notes that existed only between them can be missing. */
	hasGaps: boolean;
	/** Why the search ended early. The notes found until then are listed. */
	stoppedBy?: string;
}

export interface DeletedNotesQuery {
	provider: GitForgeProvider;
	owner: string;
	repo: string;
	branch: string;
	/** Synced folder of the repository. */
	remoteFolder: string;
	commitMessageTemplate: string;
	/** Whether a path inside the mapped folder may be listed: it is synced and not in the vault. */
	isRestorable: (path: string) => boolean;
	/** Whether the file was in the vault at the last sync. */
	wasSynced: (path: string) => boolean;
	/** Files inside the mapped folder that were added since the last sync. */
	newLocalFiles: ReadonlyArray<{ path: string; size: number }>;
	readLocalFile: (path: string) => Promise<Uint8Array>;
	/** Decrypted content of a file at a commit. `null` if it cannot be read. */
	readContent: (commitSha: string, remotePath: string) => Promise<Uint8Array | null>;
	isEncrypted: boolean;
	onProgress?: (checkedCommits: number) => void;
	isCancelled?: () => boolean;
}

/** What a commit message by GitWeave says about files that lost their path. */
export interface CommitClaim {
	/** The commit deleted files, or may have done so. */
	deletes: boolean;
	renames: boolean;
}

/** Reads the summary in a commit message that GitWeave wrote. `null` for any other commit. */
export function readCommitClaim(message: string, template: string): CommitClaim | null {
	const start = template.indexOf('{{summary}}');
	if (start === -1) {
		return null;
	}
	const toPattern = (text: string): string =>
		text
			.split(/\{\{(?:mapping|timestamp|summary)\}\}/)
			.map((fixed) => fixed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
			.join('.*');
	const part = '(?:->|[+~-]|merge )\\d+';
	const pattern = new RegExp(
		`^${toPattern(template.slice(0, start))}(${part}(?:, ${part})*)${toPattern(template.slice(start + '{{summary}}'.length))}$`,
	);
	const summary = pattern.exec(message.trim())?.[1];
	if (summary === undefined) {
		return null;
	}
	const parts = summary.split(', ');
	return {
		// Up to version 0.1.3, a file that was deleted to resolve a conflict counted only as merged.
		deletes: parts.some((item) => /^(?:-|merge )\d/.test(item)),
		renames: parts.some((item) => item.startsWith('->')),
	};
}

/**
 * Finds files that the repository no longer contains. Recent commits are checked one by one, except those that
 * deleted nothing according to GitWeave's own message. Beyond that, and as a second look at the skipped
 * commits, older versions of the repository are compared with today's at growing distances.
 */
export async function findDeletedNotes(query: DeletedNotesQuery): Promise<DeletedNotesResult> {
	const head = await query.provider.getBranchHeadTree(query.owner, query.repo, query.branch);
	return new DeletedNotesSearch(query, head).run();
}

/** Files that appeared while others went missing. Each of them can take the place of only one missing file. */
class NewFiles {
	private readonly free: Map<string, { size?: number; sha?: string }>;
	private readonly byName = new Map<string, string[]>();
	private readonly bySha = new Map<string, string[]>();

	constructor(files: Iterable<{ path: string; size?: number; sha?: string }>) {
		this.free = new Map([...files].map((file) => [file.path, file]));
		for (const [path, { sha }] of this.free) {
			addToList(this.byName, baseNameOf(path), path);
			if (sha !== undefined) {
				addToList(this.bySha, sha, path);
			}
		}
	}

	/** Takes the file with the same name as `path`, preferably one that also has the content `sha`. */
	takeSameName(path: string, sha?: string): string | undefined {
		const named = this.available(this.byName.get(baseNameOf(path)));
		return this.take(named.find((candidate) => this.free.get(candidate)?.sha === sha) ?? named[0]);
	}

	takeSameContent(sha: string): string | undefined {
		return this.take(this.available(this.bySha.get(sha))[0]);
	}

	/** Returns `false` if another missing file was faster. */
	claim(path: string): boolean {
		return this.free.delete(path);
	}

	/** Files of the same type as `path`. Those with a similar size come first, if sizes are known. */
	listSimilar(path: string, size: number): string[] {
		const distance = (candidate: string): number => Math.abs((this.free.get(candidate)?.size ?? size) - size);
		return [...this.free.keys()]
			.filter((candidate) => extensionOf(candidate) === extensionOf(path))
			.sort((a, b) => distance(a) - distance(b))
			.slice(0, MAX_RENAME_CANDIDATES);
	}

	get isEmpty(): boolean {
		return this.free.size === 0;
	}

	private available(paths: readonly string[] = []): string[] {
		return paths.filter((path) => this.free.has(path));
	}

	private take(path: string | undefined): string | undefined {
		if (path !== undefined) {
			this.free.delete(path);
		}
		return path;
	}
}

function addToList(lists: Map<string, string[]>, key: string, path: string): void {
	const list = lists.get(key);
	if (list) {
		list.push(path);
	} else {
		lists.set(key, [path]);
	}
}

/** What the host sent about the commits, by position in the commit list. The newest commit has position 0. */
interface CommitEvidence {
	changes: Map<number, CommitFileChange[]>;
	/** Checked commits whose changes the host did not send. */
	unreadable: Set<number>;
	/** Commits whose complete file list is compared. */
	points: Map<number, CommitPointer>;
	trees: Map<number, ReadonlyMap<string, RemoteTreeEntry>>;
}

/** Files that a commit removed, and new ones that may have taken their place. */
interface UnclearRemovals {
	position: number;
	removed: string[];
	added: NewFiles;
}

class DeletedNotesSearch {
	private readonly query: DeletedNotesQuery;
	private readonly head: RemoteBranchTree;
	private readonly headFiles: ReadonlyMap<string, RemoteTreeEntry>;
	private readonly notes = new Map<string, DeletedNote>();
	/** Remote paths whose fate is known. The newest event decides. */
	private readonly settled: Set<string>;
	/** New remote path of a file that was probably moved, by its old one. */
	private readonly successors = new Map<string, string>();
	/** Symbolic links and submodules. Hosts answer with the content of another file for them. */
	private readonly linkPaths = new Set<string>();
	private readonly commits: CommitPointer[] = [];
	private searchedSince: string | null = null;
	private hasGaps = false;
	private checkedCommits = 0;
	private comparedFiles = 0;

	constructor(query: DeletedNotesQuery, head: RemoteBranchTree) {
		this.query = query;
		this.head = head;
		this.headFiles = readableFiles(head.entries);
		this.settled = new Set(head.entries.map((entry) => entry.path));
	}

	async run(): Promise<DeletedNotesResult> {
		let stoppedBy: string | undefined;
		try {
			if (this.head.commitSha) {
				await this.collectPending(this.head.commitSha);
				await this.searchCommits(await this.listSuspects(this.head.commitSha));
			}
		} catch (error: unknown) {
			this.ensureNotCancelled();
			if (this.notes.size === 0) {
				throw error;
			}
			this.hasGaps = true;
			stoppedBy = error instanceof Error ? error.message : String(error);
		}
		this.markMoved();
		return {
			notes: [...this.notes.values()].filter((note) => !this.linkPaths.has(note.remotePath)).sort(compareNotes),
			searchedSince: this.searchedSince,
			hasGaps: this.hasGaps,
			...(stoppedBy === undefined ? {} : { stoppedBy }),
		};
	}

	private ensureNotCancelled(): void {
		if (this.query.isCancelled?.()) {
			throw new Error('The search for deleted notes was cancelled.');
		}
	}

	/** Requests run in parallel and finish in any order, so the count only goes up. */
	private reportProgress(checkedCommits: number): void {
		this.checkedCommits = Math.max(this.checkedCommits, checkedCommits);
		this.query.onProgress?.(this.checkedCommits);
	}

	/** Path inside the mapped folder, or `null` if the file must not be listed. */
	private toListedPath(remotePath: string): string | null {
		const path = isSafeRelativePath(remotePath) ? stripPrefix(remotePath, this.query.remoteFolder) : null;
		return path && this.query.isRestorable(path) ? path : null;
	}

	/** Files that are missing in the vault, but still on the host. */
	private async collectPending(headSha: string): Promise<void> {
		const { newLocalFiles, readLocalFile } = this.query;
		const newFiles = new NewFiles(newLocalFiles);
		const unmatched: DeletedNote[] = [];
		for (const remotePath of this.headFiles.keys()) {
			const path = this.toListedPath(remotePath);
			if (!path || !this.query.wasSynced(path)) {
				continue;
			}
			const note: DeletedNote = { path, remotePath, isPending: true };
			this.notes.set(remotePath, note);
			const movedTo = newFiles.takeSameName(path);
			if (movedTo === undefined) {
				unmatched.push(note);
			} else {
				note.movedTo = movedTo;
			}
		}
		await forEachInParallel(unmatched.slice(0, MAX_COMPARED_PENDING), async (note) => {
			const movedTo = await this.findRenamed(headSha, note.remotePath, newFiles, readLocalFile);
			if (movedTo !== undefined) {
				note.movedTo = movedTo;
			}
		});
	}

	/** Takes the one of `newFiles` that has the content of a file that is missing since `lastSha`. */
	private async findRenamed(
		lastSha: string,
		remotePath: string,
		newFiles: NewFiles,
		readNewFile: (path: string) => Promise<Uint8Array | null>,
	): Promise<string | undefined> {
		if (newFiles.listSimilar(remotePath, 0).length === 0) {
			return undefined;
		}
		const before = await this.readForComparison(() => this.query.readContent(lastSha, remotePath));
		if (!before || before.byteLength === 0) {
			return undefined;
		}
		for (const path of newFiles.listSimilar(remotePath, before.byteLength)) {
			const after = await this.readForComparison(() => readNewFile(path));
			if (after && isSameNote(before, after) && newFiles.claim(path)) {
				return path;
			}
		}
		return undefined;
	}

	/** A file that cannot be read matches nothing, so the search goes on without it. */
	private async readForComparison(read: () => Promise<Uint8Array | null>): Promise<Uint8Array | null> {
		this.ensureNotCancelled();
		try {
			return await read();
		} catch (error: unknown) {
			if (isRefusal(error)) {
				throw error;
			}
			return null;
		}
	}

	/** Reads a file of a checked commit while the budget for such downloads lasts. */
	private async readCommitted(commitSha: string, remotePath: string): Promise<Uint8Array | null> {
		if (this.comparedFiles >= MAX_COMPARED_FILES) {
			return null;
		}
		this.comparedFiles += 1;
		return this.query.readContent(commitSha, remotePath);
	}

	/** Fills `commits` and returns the positions of those that may have deleted something. */
	private async listSuspects(headSha: string): Promise<number[]> {
		const { provider, owner, repo, commitMessageTemplate } = this.query;
		// Forgejo returns at most 50 commits per page.
		const perPage = provider.kind === 'forgejo' ? 50 : 100;
		const suspects: number[] = [];
		for (let page = 1; this.commits.length < MAX_LISTED_COMMITS && suspects.length <= MAX_CHECKED_COMMITS; page += 1) {
			this.ensureNotCancelled();
			const listed = await provider.listCommitPage(owner, repo, headSha, page, perPage);
			for (const commit of listed) {
				const claim = readCommitClaim(commit.message, commitMessageTemplate);
				if (!claim || claim.deletes || claim.renames) {
					suspects.push(this.commits.length);
				}
				this.commits.push(commit);
			}
			if (listed.length < perPage) {
				break;
			}
		}
		return suspects;
	}

	private async searchCommits(suspects: readonly number[]): Promise<void> {
		const checked = suspects.slice(0, MAX_CHECKED_COMMITS);
		const evidence: CommitEvidence = { changes: new Map(), unreadable: new Set(), points: new Map(), trees: new Map() };
		let unclear: UnclearRemovals[];
		let oldest: CommitPointer | undefined;
		let isComplete = false;
		try {
			await this.loadChanges(checked, evidence);
			oldest = await this.planComparisons(suspects[MAX_CHECKED_COMMITS] ?? this.commits.length, checked.length, evidence);
			await this.loadTrees(evidence);
			isComplete = true;
		} finally {
			unclear = this.collectEvidence(checked, evidence, isComplete);
		}
		this.searchedSince = oldest?.dateIso ?? null;
		await this.findLinks(evidence);
		// Forgejo reports no renames, and no host recognizes them between encrypted files.
		if (this.query.provider.kind === 'forgejo' || this.query.isEncrypted) {
			await this.compareContents(unclear);
		}
	}

	private async loadChanges(positions: readonly number[], evidence: CommitEvidence): Promise<void> {
		const { provider, owner, repo } = this.query;
		await forEachInParallel(positions, async (position) => {
			this.ensureNotCancelled();
			try {
				const sha = this.commits[position]?.sha ?? '';
				evidence.changes.set(position, await provider.getCommitChanges(owner, repo, sha));
			} catch (error: unknown) {
				if (isRefusal(error)) {
					throw error;
				}
				evidence.unreadable.add(position);
			}
			this.reportProgress(evidence.changes.size);
		});
	}

	/**
	 * Goes through the evidence from the newest commit to the oldest, because the newest event decides about a
	 * path. If the search ended early, the first commit without evidence is the end: an older deletion could be
	 * outdated by what happened there.
	 */
	private collectEvidence(checked: readonly number[], evidence: CommitEvidence, isComplete: boolean): UnclearRemovals[] {
		const { changes, unreadable, points, trees } = evidence;
		const toCheck = new Set(checked);
		const unclear: UnclearRemovals[] = [];
		let newer = this.headFiles;
		for (const position of [...new Set([...checked, ...points.keys()])].sort((a, b) => a - b)) {
			const commit = this.commits[position] ?? points.get(position);
			if (!commit) {
				continue;
			}
			// The files as this commit left them say more about what came later than its own changes do.
			const tree = trees.get(position);
			if (tree) {
				this.collectMissing(commit, tree, newer);
				newer = tree;
			}
			if (!toCheck.has(position)) {
				continue;
			}
			const found = changes.get(position);
			if (found) {
				this.searchedSince = commit.dateIso;
				unclear.push({ position, ...this.collectRemoved(commit, found) });
			} else if (!isComplete && !(unreadable.has(position) && trees.has(position + 1))) {
				break;
			}
		}
		return unclear;
	}

	/**
	 * The changes of a commit do not tell whether a deleted file was a symbolic link, but older file lists do. The
	 * list from right before the oldest deletion usually contains all other deleted files as well.
	 */
	private async findLinks({ trees }: CommitEvidence): Promise<void> {
		const { provider, owner, repo } = this.query;
		const isSeen = (path: string): boolean =>
			this.linkPaths.has(path) || [...trees.values()].some((tree) => tree.has(path));
		const positions = new Map(this.commits.map((commit, position) => [commit.sha, position]));
		let open = [...this.notes.values()]
			.flatMap(({ remotePath, deletedIn }) =>
				deletedIn && !isSeen(remotePath) ? [{ remotePath, position: positions.get(deletedIn.sha) ?? 0 }] : [],
			)
			.sort((a, b) => b.position - a.position);
		for (let count = 0; open[0] && count < this.maxTrees; count += 1) {
			this.ensureNotCancelled();
			const { position } = open[0];
			const before = this.commits[position + 1];
			let entries: RemoteTreeEntry[] = [];
			try {
				entries = before ? await provider.getCommitTree(owner, repo, before.sha) : [];
			} catch (error: unknown) {
				if (isRefusal(error)) {
					throw error;
				}
			}
			this.addLinks(entries);
			const listed = new Set(entries.map((entry) => entry.path));
			open = open.filter((note) => note.position !== position && !listed.has(note.remotePath));
		}
	}

	private addLinks(entries: readonly RemoteTreeEntry[]): void {
		for (const entry of entries) {
			if (isLink(entry)) {
				this.linkPaths.add(entry.path);
			}
		}
	}

	/** How many complete file lists may be loaded for one purpose. */
	private get maxTrees(): number {
		const requestsPerTree = this.query.provider.kind === 'gitlab' ? Math.ceil((this.head.entries.length + 1) / 100) : 1;
		return Math.max(3, Math.min(MAX_COMPARED_TREES, Math.floor(MAX_GITLAB_TREE_REQUESTS / requestsPerTree)));
	}

	private async compareContents(unclear: readonly UnclearRemovals[]): Promise<void> {
		await forEachInParallel(unclear, async ({ position, removed, added }) => {
			const sha = this.commits[position]?.sha;
			const lastSha = this.commits[position + 1]?.sha;
			for (const remotePath of sha && lastSha ? removed : []) {
				if (this.comparedFiles >= MAX_COMPARED_FILES) {
					return;
				}
				this.comparedFiles += 1;
				const movedTo = await this.findRenamed(lastSha ?? '', remotePath, added, (path) =>
					this.readCommitted(sha ?? '', path),
				);
				if (movedTo !== undefined) {
					this.successors.set(remotePath, movedTo);
				}
			}
		});
	}

	/** Lists what a commit deleted. Returns the files that may just as well have been renamed. */
	private collectRemoved(
		commit: CommitPointer,
		changes: readonly CommitFileChange[],
	): { removed: string[]; added: NewFiles } {
		const claim = readCommitClaim(commit.message, this.query.commitMessageTemplate);
		// GitWeave counts a rename only if the content is the same, so nothing is lost with the old path.
		const hasOnlyRenames = claim !== null && !claim.deletes;
		const added = new NewFiles(changes.filter((change) => change.status === 'added'));
		const removed: string[] = [];
		for (const change of changes) {
			const oldPath = change.status === 'removed' ? change.path : change.previousPath;
			if (oldPath === undefined || this.settled.has(oldPath)) {
				continue;
			}
			this.settled.add(oldPath);
			const path = this.toListedPath(oldPath);
			if (!path) {
				continue;
			}
			const successor = change.status === 'removed' ? added.takeSameName(oldPath) : change.path;
			if (successor !== undefined) {
				this.successors.set(oldPath, successor);
			}
			if (!hasOnlyRenames) {
				this.notes.set(oldPath, { path, remotePath: oldPath, deletedIn: commit });
				if (successor === undefined) {
					removed.push(oldPath);
				}
			}
		}
		return { removed: added.isEmpty ? [] : removed, added };
	}

	/**
	 * Picks the older versions of the repository that are compared: from position `checkedUntil` on, right before
	 * the unreadable commits, and a few in the range where commits were skipped because of their message. Returns
	 * the oldest commit that the search covers.
	 */
	private async planComparisons(
		checkedUntil: number,
		checkedCount: number,
		{ unreadable, points }: CommitEvidence,
	): Promise<CommitPointer | undefined> {
		const { provider, owner, repo } = this.query;
		const { maxTrees } = this;
		const addPoint = async (position: number): Promise<boolean> => {
			this.ensureNotCancelled();
			const commit =
				this.commits[position] ??
				(await provider.listCommitPage(owner, repo, this.head.commitSha ?? '', position + 1, 1))[0];
			if (commit) {
				points.set(position, commit);
			}
			return commit !== undefined;
		};
		for (const position of [...unreadable].sort((a, b) => a - b).slice(0, maxTrees)) {
			await addPoint(position + 1);
		}
		this.hasGaps ||= unreadable.size > maxTrees;
		// Large repositories on GitLab need so many requests per tree that they do without the second look.
		const secondLooks = checkedCount < checkedUntil ? Math.min(4, maxTrees - 3) : 0;
		for (let count = 0, position = checkedUntil - 1; position > 0 && count < secondLooks; count += 1) {
			await addPoint(position);
			position = Math.floor(position / 2);
		}
		let position = checkedUntil;
		let oldest = -1;
		// The first request behind the listed commits also tells whether the list was complete.
		for (let count = 0; count < maxTrees && (await addPoint(position)); count += 1) {
			oldest = position;
			position += Math.max(1, Math.floor(position / 2));
		}
		if (oldest !== -1 && !points.has(position) && oldest < this.commits.length - 1) {
			oldest = this.commits.length - 1;
			await addPoint(oldest);
		}
		this.hasGaps ||= oldest !== -1;
		return points.get(oldest) ?? this.commits.at(-1);
	}

	private async loadTrees({ points, trees }: CommitEvidence): Promise<void> {
		const { provider, owner, repo } = this.query;
		const newestFirst = [...points].sort(([a], [b]) => a - b);
		await forEachInParallel(newestFirst, async ([position, { sha }]) => {
			this.ensureNotCancelled();
			const entries = await provider.getCommitTree(owner, repo, sha);
			trees.set(position, readableFiles(entries));
			this.addLinks(entries);
			this.reportProgress(position + 1);
		});
	}

	private collectMissing(
		commit: CommitPointer,
		tree: ReadonlyMap<string, RemoteTreeEntry>,
		newer: ReadonlyMap<string, RemoteTreeEntry>,
	): void {
		const appeared = new NewFiles([...newer.values()].filter((entry) => !tree.has(entry.path)));
		for (const [remotePath, entry] of tree) {
			if (this.settled.has(remotePath)) {
				continue;
			}
			this.settled.add(remotePath);
			const path = this.toListedPath(remotePath);
			if (!path) {
				continue;
			}
			this.notes.set(remotePath, { path, remotePath, lastSeenIn: commit });
			// Empty files are all the same, so only their name says something.
			const successor =
				appeared.takeSameName(remotePath, entry.sha) ??
				(entry.sha === EMPTY_BLOB_SHA ? undefined : appeared.takeSameContent(entry.sha));
			if (successor !== undefined) {
				this.successors.set(remotePath, successor);
			}
		}
	}

	/** Follows moved files to where they are today, or to where they were deleted. */
	private markMoved(): void {
		for (const [oldPath, firstPath] of this.successors) {
			const note = this.notes.get(oldPath);
			const seen = new Set([oldPath]);
			let current: string | undefined = firstPath;
			while (current !== undefined && !this.headFiles.has(current) && !seen.has(current)) {
				seen.add(current);
				const next: string | undefined = this.successors.get(current);
				if (next === undefined) {
					break;
				}
				current = next;
			}
			if (note && current !== undefined && current !== oldPath && (this.headFiles.has(current) || this.notes.has(current))) {
				note.movedTo = stripPrefix(current, this.query.remoteFolder) || current;
			}
		}
	}
}

/** The host refuses further requests, so trying another way is pointless. */
function isRefusal(error: unknown): boolean {
	return (
		error instanceof ForgeHttpError && (error.isRateLimit || error.status === 401 || error.status === 403)
	);
}

function isLink(entry: RemoteTreeEntry): boolean {
	return entry.type === 'commit' || entry.mode === '120000' || entry.mode === '160000';
}

/** Files with content of their own, without symbolic links and submodules. */
function readableFiles(entries: readonly RemoteTreeEntry[]): Map<string, RemoteTreeEntry> {
	return new Map(
		entries
			.filter((entry) => entry.type === 'blob' && !isLink(entry))
			.map((entry) => [entry.path, entry]),
	);
}

/** Pending deletions first, then the latest ones. Notes that were probably only moved come last. */
function compareNotes(a: DeletedNote, b: DeletedNote): number {
	const rank = (note: DeletedNote): number => (note.movedTo === undefined ? (note.isPending ? 0 : 1) : 2);
	const time = (note: DeletedNote): number => Date.parse((note.deletedIn ?? note.lastSeenIn)?.dateIso ?? '') || 0;
	return rank(a) - rank(b) || time(b) - time(a) || a.path.localeCompare(b.path);
}

/** After a failure, no new item is started, and the requests that already run are awaited for their results. */
async function forEachInParallel<T>(items: readonly T[], run: (item: T) => Promise<void>): Promise<void> {
	const queue = [...items];
	const work = async (): Promise<void> => {
		try {
			for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
				await run(item);
			}
		} finally {
			queue.length = 0;
		}
	};
	const outcomes = await Promise.allSettled(Array.from({ length: PARALLEL_REQUESTS }, work));
	const failed = outcomes.find((outcome) => outcome.status === 'rejected');
	if (failed) {
		throw failed.reason;
	}
}
