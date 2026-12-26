import { describe, expect, it } from 'vitest';
import type { FolderMapping, GitWeavePersistedData, MappingTarget, ProviderKind } from '../src/types';
import type { RequestUrlParam, RequestUrlResponse } from 'obsidian';
import { ForgejoProvider } from '../src/providers/forgejo';
import { GitHubProvider } from '../src/providers/github';
import { GitLabProvider } from '../src/providers/gitlab';
import { ForgeHttpError } from '../src/providers/http';
import type {
	AtomicCommitRequest,
	AtomicCommitResult,
	CommitFileChange,
	CommitPointer,
	FileCommitEntry,
	GitForgeProvider,
	RemoteBranchTree,
	RemoteTreeEntry,
} from '../src/providers/provider';
import { readCommitClaim } from '../src/sync/commit-claim';
import type { DeletedNote } from '../src/sync/deleted-notes';
import { GitWeaveSyncEngine } from '../src/sync/engine';
import { isSameNote, loadNoteHistoryPage, type NoteHistoryPage } from '../src/sync/note-history';
import { BACKUP_ROOT_DIR, type VaultFileEntry, type VaultStorageAdapter } from '../src/sync/snapshots';
import { bytesToUtf8, gitBlobSha1Hex, utf8ToBytes } from '../src/util/encoding';
import { stripPrefix } from '../src/util/paths';
import { createDefaultPersistedData, DEFAULT_ENCRYPTION, DEFAULT_PRIVACY_GATE } from '../src/util/settings-healer';

class MemoryVault implements VaultStorageAdapter {
	readonly files = new Map<string, Uint8Array>();
	readonly folders = new Set<string>(['', 'Notes']);

	folderExists(path: string): boolean {
		return this.folders.has(path);
	}
	fileExists(path: string): boolean {
		return this.files.has(path);
	}
	listFilesUnder(folder: string): VaultFileEntry[] {
		return [...this.files]
			.filter(([path]) => Boolean(stripPrefix(path, folder)))
			.map(([path, bytes]) => ({ path, size: bytes.byteLength, mtime: 1 }));
	}
	readBinary(path: string): Promise<Uint8Array> {
		const bytes = this.files.get(path);
		return bytes ? Promise.resolve(bytes) : Promise.reject(new Error(`Missing ${path}`));
	}
	writeBinary(path: string, data: Uint8Array): Promise<void> {
		this.files.set(path, data);
		return Promise.resolve();
	}
	ensureFolder(path: string): Promise<void> {
		this.folders.add(path);
		return Promise.resolve();
	}
	renameFile(from: string, to: string): Promise<void> {
		this.files.set(to, this.files.get(from) ?? new Uint8Array());
		this.files.delete(from);
		return Promise.resolve();
	}
	trashFile(path: string): Promise<void> {
		this.files.delete(path);
		return Promise.resolve();
	}
	text(path: string): string | undefined {
		const bytes = this.files.get(path);
		return bytes && bytesToUtf8(bytes);
	}
}

type Files = ReadonlyMap<string, { sha: string; bytes: Uint8Array }>;

/** A repository with one branch that answers like the real hosts, including how they report renames. */
class FakeHost {
	readonly commits: Array<CommitPointer & { files: Files }> = [];
	readonly requests: string[] = [];
	/** Servers before GitLab 18.10 follow renames in a file's history whatever the request says. */
	followsRenames = false;
	fail: ((request: string) => Error | undefined) | null = null;
	/** Paths that are symbolic links. */
	readonly links = new Set<string>();
	/** Most entries this server puts on one page. */
	maxPerPage = 100;

	constructor(readonly kind: ProviderKind) {}

	get provider(): GitForgeProvider {
		return this as unknown as GitForgeProvider;
	}

	private count(request: string): void {
		this.requests.push(request);
		const error = this.fail?.(request);
		if (error) {
			throw error;
		}
	}

	async commit(message: string, change: Record<string, string | Uint8Array | null>): Promise<string> {
		const files = new Map(this.commits.at(-1)?.files ?? []);
		for (const [path, content] of Object.entries(change)) {
			if (content === null) {
				files.delete(path);
			} else {
				const bytes = typeof content === 'string' ? utf8ToBytes(content) : content;
				files.set(path, { sha: await gitBlobSha1Hex(bytes), bytes });
			}
		}
		const index = this.commits.length;
		const sha = index.toString(16).padStart(40, '0');
		// One commit per hour.
		this.commits.push({ sha, message, dateIso: new Date(Date.UTC(2026, 0, 1, index)).toISOString(), files });
		return sha;
	}

	private indexOf(ref: string): number {
		return ref === 'main' ? this.commits.length - 1 : this.commits.findIndex((commit) => commit.sha === ref);
	}

	private changesAt(index: number): CommitFileChange[] {
		const before: Files = this.commits[index - 1]?.files ?? new Map();
		const after: Files = this.commits[index]?.files ?? new Map();
		const removed = [...before.keys()].filter((path) => !after.has(path));
		const changes: CommitFileChange[] = [];
		for (const [path, file] of after) {
			const old = before.get(path);
			if (old?.sha === file.sha) {
				continue;
			}
			const source = old || this.kind === 'forgejo'
				? undefined
				: removed.find((candidate) => isSameNote(before.get(candidate)?.bytes ?? new Uint8Array(), file.bytes));
			if (source === undefined) {
				changes.push({ path, status: old ? 'modified' : 'added' });
			} else {
				removed.splice(removed.indexOf(source), 1);
				changes.push({ path, status: 'renamed', previousPath: source });
			}
		}
		return [...changes, ...removed.map((path) => ({ path, status: 'removed' as const }))];
	}

	getRepositoryInfo(): Promise<unknown> {
		return Promise.resolve({ owner: 'me', name: 'vault', fullName: 'me/vault', defaultBranch: 'main', isPrivate: true });
	}

	compareCommits(): Promise<unknown> {
		return Promise.resolve({ status: 'ahead', commits: [], truncated: false });
	}

	async getBranchHeadTree(): Promise<RemoteBranchTree> {
		const head = this.commits.at(-1);
		return {
			branch: 'main',
			commitSha: head?.sha ?? null,
			treeSha: head?.sha ?? null,
			entries: head ? await this.getCommitTree('', '', head.sha) : [],
			isEmptyRepo: !head,
		};
	}

	getCommitTree(_o: string, _r: string, sha: string): Promise<RemoteTreeEntry[]> {
		this.count(`tree ${sha}`);
		const files = this.commits[this.indexOf(sha)]?.files ?? new Map();
		return Promise.resolve(
			[...(files as Files)].map(([path, file]) => ({
				path,
				sha: file.sha,
				size: file.bytes.byteLength,
				type: 'blob',
				mode: this.links.has(path) ? '120000' : '100644',
			})),
		);
	}

	async listCommitPage(_o: string, _r: string, ref: string, page: number, perPage: number): Promise<CommitPointer[]> {
		this.count(`list ${page}/${perPage}`);
		const reachable = this.commits.slice(0, this.indexOf(ref) + 1).reverse();
		return Promise.resolve(reachable.slice((page - 1) * perPage, page * perPage));
	}

	async getCommitChanges(_o: string, _r: string, sha: string): Promise<CommitFileChange[]> {
		this.count(`changes ${sha}`);
		return Promise.resolve(this.changesAt(this.indexOf(sha)));
	}

	async listFileHistory(
		_o: string,
		_r: string,
		ref: string,
		path: string,
		requested = 20,
		page = 1,
	): Promise<FileCommitEntry[]> {
		const limit = Math.min(requested, this.maxPerPage);
		this.count(`history ${path}`);
		const found: FileCommitEntry[] = [];
		let current = path;
		for (let index = this.indexOf(ref); index >= 0; index -= 1) {
			const commit = this.commits[index];
			const change = this.changesAt(index).find((item) => item.path === current || item.previousPath === current);
			if (!commit || !change) {
				continue;
			}
			found.push({
				sha: commit.sha,
				shortSha: commit.sha.slice(-7),
				message: commit.message,
				authorName: 'me',
				dateIso: commit.dateIso,
				url: '',
			});
			if (this.followsRenames && change.status === 'renamed' && change.previousPath) {
				current = change.previousPath;
			}
		}
		return Promise.resolve(found.slice((page - 1) * limit, page * limit));
	}

	async readFileAtCommit(_o: string, _r: string, sha: string, path: string): Promise<Uint8Array> {
		this.count(`read ${path}`);
		const file = this.commits[this.indexOf(sha)]?.files.get(path);
		if (!file) {
			throw new ForgeHttpError(404, path, 'Not found');
		}
		return Promise.resolve(file.bytes);
	}

	readBlob(_o: string, _r: string, sha: string): Promise<Uint8Array> {
		for (const commit of this.commits) {
			for (const file of commit.files.values()) {
				if (file.sha === sha) {
					return Promise.resolve(file.bytes);
				}
			}
		}
		return Promise.reject(new Error(`Missing blob ${sha}`));
	}

	async commitAtomicBatch(params: AtomicCommitRequest): Promise<AtomicCommitResult> {
		const change: Record<string, Uint8Array | null> = {};
		for (const item of params.changes) {
			if (item.operation === 'delete') {
				change[item.path] = null;
				continue;
			}
			if (item.previousPath) {
				change[item.previousPath] = null;
			}
			change[item.path] = item.content ?? new Uint8Array();
		}
		return { commitSha: await this.commit(params.message, change), branch: 'main', branchCreated: false };
	}
}

function setup(
	kind: ProviderKind = 'github',
	mappingOverrides: Partial<FolderMapping> = {},
	targetOverrides: Partial<MappingTarget> = {},
) {
	const host = new FakeHost(kind);
	const vault = new MemoryVault();
	const target: MappingTarget = {
		id: 't',
		accountId: 'a',
		owner: 'me',
		repo: 'vault',
		branch: 'main',
		remotePath: '',
		branchMode: 'direct',
		draftBranchPrefix: 'gitweave/sync',
		prTitleTemplate: '{{summary}}',
		...targetOverrides,
	};
	const mapping: FolderMapping = {
		id: 'm',
		label: 'Notes',
		enabled: true,
		localFolder: 'Notes',
		targets: [target],
		direction: 'bidirectional',
		schedule: 'manual',
		intervalMinutes: 15,
		transformProfile: 'none',
		assetRemoteDir: 'assets',
		requirePrivateRepo: true,
		requireSignedCommits: false,
		trustedCommitAuthors: [],
		privacyGate: { ...DEFAULT_PRIVACY_GATE },
		encryption: { ...DEFAULT_ENCRYPTION, secretKeyId: 'key' },
		...mappingOverrides,
	};
	let data: GitWeavePersistedData = createDefaultPersistedData();
	data.settings.mappings = [mapping];
	const engine = new GitWeaveSyncEngine({
		vault,
		getProvider: () => Promise.resolve(host.provider),
		getE2eePassphrase: () => Promise.resolve('correct horse battery'),
		getPersistedData: () => data,
		savePersistedData: (next) => {
			data = next;
			return Promise.resolve();
		},
	});
	return {
		host,
		vault,
		engine,
		mapping,
		target,
		addMapping: (added: FolderMapping) => data.settings.mappings.push(added),
		sync: async () => {
			const result = await engine.executeSync(mapping, target, { confirmedPlan: true });
			expect(result.status, result.message).toBe('synced');
		},
		find: (options = {}) => engine.findDeletedNotes(mapping, target, options),
		history: (path: string) => engine.loadNoteHistory(mapping, target, path),
	};
}

const encrypted = { encryption: { enabled: true, secretKeyId: 'key', saltBase64: '', kdfIterations: 100000 } };
const paths = (notes: readonly DeletedNote[]): string[] => notes.map((note) => note.path);
const messages = (page: NoteHistoryPage): string[] => page.entries.map((entry) => entry.message);
const LONG = 'one\ntwo\nthree\nfour\n';

describe('readCommitClaim', () => {
	const template = 'Vault sync: {{summary}} ({{timestamp}})';

	it('reads what a GitWeave commit did', () => {
		expect(readCommitClaim('Vault sync: +1, ~2 (2026-12-26 05:00)', template)).toEqual({ deletes: false, renames: false });
		expect(readCommitClaim('Vault sync: +1, -3 (2026-12-26 05:00)', template)).toEqual({ deletes: true, renames: false });
		expect(readCommitClaim('Vault sync: ->1, merge 2 (2026-12-26 05:00)', template)).toEqual({
			// Older versions counted a conflict that ended in a deletion only as merged.
			deletes: true,
			renames: true,
		});
		expect(readCommitClaim('[Notes] ~1', '[{{mapping}}] {{summary}}')).toEqual({ deletes: false, renames: false });
	});

	it('trusts no other message', () => {
		for (const message of [
			'Vault sync: +1 and cleanup (2026-12-26 05:00)',
			'Vault sync: sync (2026-12-26 05:00)',
			'Add +1 button',
			'Vault sync: +1 (2026-12-26 05:00)\n\nAlso removes old notes',
			'',
		]) {
			expect(readCommitClaim(message, template), message).toBeNull();
		}
		expect(readCommitClaim('Update notes', 'Update notes')).toBeNull();
	});
});

describe('finding deleted notes', () => {
	it('lists a synced deletion with its date and restores the last version', async () => {
		const { host, vault, sync, find, engine, mapping, target } = setup();
		await vault.writeBinary('Notes/Ideas/plan.md', utf8ToBytes('first'));
		await vault.writeBinary('Notes/keep.md', utf8ToBytes('keep'));
		await sync();
		await vault.writeBinary('Notes/Ideas/plan.md', utf8ToBytes('second'));
		await sync();
		await vault.trashFile('Notes/Ideas/plan.md');
		await sync();

		const result = await find();
		expect(result).toMatchObject({ hasGaps: false, searchedSince: host.commits[0]?.dateIso });
		expect(paths(result.notes)).toEqual(['Ideas/plan.md']);
		expect(result.notes[0]?.deletedIn?.sha).toBe(host.commits[2]?.sha);

		expect(await engine.restoreDeletedNote(mapping, target, result.notes[0]!)).toBe('Notes/Ideas/plan.md');
		expect(vault.text('Notes/Ideas/plan.md')).toBe('second');
		expect([...vault.files.keys()].some((path) => path.startsWith(BACKUP_ROOT_DIR))).toBe(false);
		expect((await find()).notes).toEqual([]);
		await expect(engine.restoreDeletedNote(mapping, target, result.notes[0]!)).rejects.toThrow('already exists');

		await sync();
		expect(host.commits.at(-1)?.files.has('Ideas/plan.md')).toBe(true);
	});

	it('lists a note that was deleted since the last sync, and restoring it leaves nothing to sync', async () => {
		const { vault, sync, find, engine, mapping, target } = setup();
		await vault.writeBinary('Notes/a.md', utf8ToBytes('a'));
		await vault.writeBinary('Notes/b.md', utf8ToBytes('b'));
		await sync();
		await vault.trashFile('Notes/a.md');
		const { notes } = await find();
		expect(notes).toEqual([{ path: 'a.md', remotePath: 'a.md', isPending: true }]);
		await engine.restoreDeletedNote(mapping, target, notes[0]!);
		expect(vault.text('Notes/a.md')).toBe('a');
		expect((await engine.computeDryRun(mapping, target)).plan.operations.map((op) => op.kind)).toEqual([
			'unchanged',
			'unchanged',
		]);
	});

	it('does not offer files that never reached this vault, that are excluded, or that cannot be stored', async () => {
		const { host, vault, find } = setup('github', {}, { remotePath: 'docs' });
		await vault.writeBinary('Notes/gitweave.ignore', utf8ToBytes('Drafts/\n'));
		await vault.writeBinary('Notes/CASE.md', utf8ToBytes('x'));
		await host.commit('start', {
			'docs/case.md': 'x',
			'docs/Drafts/a.md': 'x',
			'docs/.hidden/a.md': 'x',
			'docs/what?.md': 'x',
			'docs/gone.md': 'gone',
			'elsewhere.md': 'x',
			'docs/new-on-host.md': 'new',
		});
		await host.commit('cleanup', {
			'docs/case.md': null,
			'docs/Drafts/a.md': null,
			'docs/.hidden/a.md': null,
			'docs/what?.md': null,
			'docs/gone.md': null,
			'elsewhere.md': null,
		});
		expect(paths((await find()).notes)).toEqual(['gone.md']);
	});

	it.each(['github', 'gitlab', 'forgejo'] as const)('does not mistake a rename for a deletion (%s)', async (kind) => {
		const { host, vault, find, sync } = setup(kind);
		await vault.writeBinary('Notes/old.md', utf8ToBytes(LONG));
		await vault.writeBinary('Notes/other.md', utf8ToBytes('other'));
		await sync();
		await vault.renameFile('Notes/old.md', 'Notes/new.md');
		await sync();
		expect(host.commits.at(-1)?.message).toContain('->1');
		expect((await find()).notes).toEqual([]);
	});

	it('marks a note whose name lives on in another folder and lists it last', async () => {
		const { host, find } = setup('forgejo');
		await host.commit('start', { 'a/moved.md': 'text', 'zz-gone.md': 'gone', 'x.md': 'x' });
		await host.commit('tidy up', { 'a/moved.md': null, 'b/moved.md': 'text', 'zz-gone.md': null });
		expect((await find()).notes.map((note) => [note.path, note.movedTo])).toEqual([
			['zz-gone.md', undefined],
			['a/moved.md', 'b/moved.md'],
		]);
	});

	it('lets the newest event decide when a note was deleted, recreated and deleted again', async () => {
		const { host, find, engine, mapping, target, vault } = setup();
		await host.commit('1', { 'a.md': 'old', 'x.md': 'x' });
		await host.commit('2', { 'a.md': null });
		await host.commit('3', { 'a.md': 'new' });
		const last = await host.commit('4', { 'a.md': null });
		const { notes } = await find();
		expect(notes.map((note) => note.deletedIn?.sha)).toEqual([last]);
		await engine.restoreDeletedNote(mapping, target, notes[0]!);
		expect(vault.text('Notes/a.md')).toBe('new');
	});

	it('skips commits that according to GitWeave deleted nothing', async () => {
		const { host, find } = setup();
		await host.commit('start', { 'a.md': 'a', 'b.md': 'b' });
		await host.commit('Vault sync: -1 (2026-01-01 10:00)', { 'a.md': null });
		for (let index = 0; index < 200; index += 1) {
			await host.commit('Vault sync: ~1 (2026-01-01 10:00)', { 'b.md': `b${index}` });
		}
		const result = await find();
		expect(paths(result.notes)).toEqual(['a.md']);
		expect(result.hasGaps).toBe(false);
		expect(host.requests.filter((request) => request.startsWith('changes'))).toHaveLength(2);
		expect(host.requests.length).toBeLessThan(15);
	});

	it('finds old deletions by comparing older versions, and says that it skipped commits', async () => {
		const { host, vault, find, engine, mapping, target } = setup();
		await host.commit('start', { 'old.md': 'v1', 'keep.md': 'k', 'renamed-from.md': 'same content' });
		for (let index = 0; index < 100; index += 1) {
			await host.commit('edit', { 'old.md': `v${index + 2}` });
		}
		await host.commit('drop', { 'old.md': null, 'renamed-from.md': null, 'renamed-to.md': 'same content' });
		for (let index = 0; index < 300; index += 1) {
			await host.commit('edit', { 'keep.md': `k${index}` });
		}
		const result = await find();
		expect(result.notes.map((note) => [note.path, note.movedTo])).toEqual([
			['old.md', undefined],
			['renamed-from.md', 'renamed-to.md'],
		]);
		expect(result.notes[0]?.deletedIn).toBeUndefined();
		expect(result.hasGaps).toBe(true);
		expect(host.requests.length).toBeLessThan(100);
		await engine.restoreDeletedNote(mapping, target, result.notes[0]!);
		expect(vault.text('Notes/old.md')).toBe('v101');

		const page = await engine.loadDeletedNoteHistory(mapping, target, result.notes[0]!);
		expect(page.entries[0]?.message).toBe('edit');
		expect(page.next).not.toBeNull();
	});

	it('compares whole versions where the host does not list the changes of a commit', async () => {
		const { host, find } = setup();
		await host.commit('start', { 'a.md': 'a', 'b.md': 'b' });
		const big = await host.commit('huge', { 'a.md': null });
		host.fail = (request) => (request === `changes ${big}` ? new ForgeHttpError(422, '', 'diff too large') : undefined);
		const { notes } = await find();
		expect(notes.map((note) => [note.path, note.lastSeenIn?.message])).toEqual([['a.md', 'start']]);
	});

	it('keeps what it found when the request limit is reached, and fails if it found nothing', async () => {
		const { host, find } = setup();
		await host.commit('start', { 'a.md': 'a', 'b.md': 'b', 'c.md': 'c' });
		await host.commit('drop b', { 'b.md': null });
		const newest = await host.commit('drop a', { 'a.md': null });
		host.fail = (request) =>
			request.startsWith('changes') && request !== `changes ${newest}`
				? new ForgeHttpError(429, '', 'Limit reached', true)
				: undefined;
		const partial = await find();
		expect(paths(partial.notes)).toEqual(['a.md']);
		expect(partial).toMatchObject({ hasGaps: true, stoppedBy: 'Limit reached' });
		host.fail = (request) => (request.startsWith('list') ? new ForgeHttpError(429, '', 'Limit reached', true) : undefined);
		await expect(find()).rejects.toThrow('Limit reached');
	});

	it('uses the answers that still arrive after the request limit is reached, and asks for nothing more', async () => {
		const { host, find } = setup();
		await host.commit('start', Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`n${index}.md`, `${index}`])));
		for (let index = 0; index < 12; index += 1) {
			await host.commit('drop', { [`n${index}.md`]: null });
		}
		const [refused] = host.commits.slice(-3);
		const answer = host.getCommitChanges.bind(host);
		host.getCommitChanges = async (owner, repo, sha) => {
			if (sha === refused?.sha) {
				throw new ForgeHttpError(429, '', 'Limit reached', true);
			}
			await new Promise((resolve) => setTimeout(resolve, 5));
			return answer(owner, repo, sha);
		};
		const result = await find();
		expect(paths(result.notes)).toEqual(['n11.md', 'n10.md']);
		expect(result.stoppedBy).toBe('Limit reached');
		const count = host.requests.length;
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(host.requests.length).toBe(count);
	});

	it('restores the last version although the changes of the last deletion cannot be read', async () => {
		const { host, vault, find, engine, mapping, target } = setup();
		await host.commit('create', { 'a.md': 'old', 'x.md': 'x' });
		await host.commit('delete', { 'a.md': null });
		await host.commit('recreate', { 'a.md': 'new' });
		const last = await host.commit('delete again', { 'a.md': null });
		host.fail = (request) => (request === `changes ${last}` ? new ForgeHttpError(422, '', 'diff too large') : undefined);
		const { notes } = await find();
		expect(notes.map((note) => [note.path, note.lastSeenIn?.message])).toEqual([['a.md', 'recreate']]);
		const versions = await engine.loadDeletedNoteHistory(mapping, target, notes[0]!);
		expect(messages(versions)).toEqual(['recreate', 'delete', 'create']);
		await engine.restoreDeletedNote(mapping, target, notes[0]!);
		expect(vault.text('Notes/a.md')).toBe('new');
	});

	it('stops when the dialog is closed', async () => {
		const { host, find } = setup();
		for (let index = 0; index < 30; index += 1) {
			await host.commit('edit', { 'a.md': String(index) });
		}
		let checks = 0;
		await expect(find({ isCancelled: () => (checks += 1) > 5 })).rejects.toThrow('cancelled');
		expect(host.requests.length).toBeLessThan(12);
	});

	it('needs the mapped folder, and handles an empty repository', async () => {
		const { vault, find } = setup();
		expect(await find()).toEqual({ notes: [], searchedSince: null, hasGaps: false });
		vault.folders.delete('Notes');
		await expect(find()).rejects.toThrow('does not exist');
	});

	it('names deletions from a conflict in the commit message, so the search finds them', async () => {
		const { host, vault, sync, find, engine, mapping, target } = setup();
		await vault.writeBinary('Notes/a.md', utf8ToBytes('a'));
		await vault.writeBinary('Notes/b.md', utf8ToBytes('b'));
		await sync();
		await host.commit('edit on host', { 'a.md': 'changed on host' });
		await vault.trashFile('Notes/a.md');
		await vault.writeBinary('Notes/b.md', utf8ToBytes('b2'));
		const result = await engine.executeSync(mapping, target, {
			resolvedConflicts: { 'a.md': { kind: 'use-local' } },
		});
		expect(result.status, result.message).toBe('synced');
		expect(host.commits.at(-1)?.message).toContain('~1, -1');
		expect(paths((await find()).notes)).toEqual(['a.md']);
	});
});

describe('telling renames and deletions apart', () => {
	const moves = (notes: readonly DeletedNote[]) => notes.map((note) => [note.path, note.movedTo]);

	it('recognizes a note that was renamed or moved in the vault since the last sync', async () => {
		const { vault, sync, find } = setup();
		await vault.writeBinary('Notes/old name.md', utf8ToBytes(LONG));
		await vault.writeBinary('Notes/a/moved.md', utf8ToBytes('text'));
		await vault.writeBinary('Notes/gone.md', utf8ToBytes('gone'));
		await sync();
		await vault.renameFile('Notes/old name.md', 'Notes/new name.md');
		await vault.renameFile('Notes/a/moved.md', 'Notes/b/moved.md');
		await vault.trashFile('Notes/gone.md');
		await vault.writeBinary('Notes/unrelated.md', utf8ToBytes('something else'));
		const { notes } = await find();
		expect(moves(notes)).toEqual([
			['gone.md', undefined],
			['a/moved.md', 'b/moved.md'],
			['old name.md', 'new name.md'],
		]);
		expect(notes.every((note) => note.isPending)).toBe(true);
	});

	it.each([
		['Forgejo', 'forgejo', {}],
		['an encrypted mapping', 'github', encrypted],
	] as const)('compares contents where the host reports no renames: %s', async (_name, kind, overrides) => {
		const { host, vault, sync, find } = setup(kind, overrides);
		await vault.writeBinary('Notes/old.md', utf8ToBytes(LONG));
		await vault.writeBinary('Notes/other.md', utf8ToBytes('other'));
		await sync();
		await vault.trashFile('Notes/old.md');
		await vault.trashFile('Notes/other.md');
		await vault.writeBinary('Notes/new.md', utf8ToBytes(`${LONG}more\n`));
		await sync();
		expect(host.commits.at(-1)?.message).toContain('+1, -2');
		expect(moves((await find()).notes)).toEqual([
			['other.md', undefined],
			['old.md', 'new.md'],
		]);
	});

	it('follows a renamed note through later renames', async () => {
		const { host, find } = setup();
		await host.commit('create', { 'a.md': LONG });
		await host.commit('rename on the host', { 'a.md': null, 'b.md': LONG });
		await host.commit('Vault sync: ->1 (2026-01-01 10:00)', { 'b.md': null, 'c.md': LONG });
		expect(moves((await find()).notes)).toEqual([['a.md', 'c.md']]);
	});

	it('lists a note although new files have the same content', async () => {
		const { host, find } = setup();
		await host.commit('start', { 'Untitled.md': '', 'one.md': 'template', 'two.md': 'template', 'keep.md': 'k' });
		for (let index = 0; index < 100; index += 1) {
			await host.commit('edit', { 'keep.md': `a${index}` });
		}
		await host.commit('replace', {
			'Untitled.md': null,
			'one.md': null,
			'two.md': null,
			'scratch.md': '',
			'three.md': 'template',
		});
		for (let index = 0; index < 100; index += 1) {
			await host.commit('edit', { 'keep.md': `b${index}` });
		}
		expect(moves((await find()).notes)).toEqual([
			['two.md', undefined],
			['Untitled.md', undefined],
			['one.md', 'three.md'],
		]);
	});
});

describe('completeness of the search', () => {
	it('admits gaps when the host does not list the changes of many commits', async () => {
		const { host, find } = setup();
		await host.commit('start', Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`n${index}.md`, `${index}`])));
		for (let index = 0; index < 20; index += 1) {
			await host.commit('drop', { [`n${index}.md`]: null });
		}
		host.fail = (request) => (request.startsWith('changes') ? new ForgeHttpError(500, '', 'broken') : undefined);
		const { notes, hasGaps } = await find();
		expect(notes.length).toBeGreaterThanOrEqual(12);
		expect(hasGaps).toBe(true);
	});

	it('finds a deletion that a commit message conceals', async () => {
		const { host, find } = setup();
		await host.commit('start', { 'a.md': 'a', 'b.md': 'b' });
		await host.commit('Vault sync: +1 (2026-01-01 10:00)', { 'a.md': null, 'c.md': 'c' });
		await host.commit('Vault sync: ~1 (2026-01-01 11:00)', { 'b.md': 'b2' });
		expect(paths((await find()).notes)).toEqual(['a.md']);
	});

	it('does not offer symbolic links, for which hosts send the content of another file', async () => {
		const { host, find } = setup();
		await host.commit('start', { 'link.md': 'target.md', 'a.md': 'a', 'b.md': 'b' });
		await host.commit('Vault sync: ~1 (2026-01-01 10:00)', { 'b.md': 'b2' });
		await host.commit('cleanup', { 'link.md': null, 'a.md': null });
		host.links.add('link.md');
		expect(paths((await find()).notes)).toEqual(['a.md']);
	});

	it('recognizes symbolic links also if every commit was checked, with few additional requests', async () => {
		const { host, find } = setup();
		await host.commit('start', { 'link.md': 'target.md', 'a.md': 'a', 'b.md': 'b', 'keep.md': 'k' });
		host.links.add('link.md').add('late.md');
		await host.commit('drop a', { 'a.md': null });
		await host.commit('drop link', { 'link.md': null });
		await host.commit('add', { 'late.md': 'target.md', 'c.md': 'c' });
		await host.commit('drop the rest', { 'late.md': null, 'b.md': null, 'c.md': null });
		host.requests.length = 0;
		expect(paths((await find()).notes)).toEqual(['b.md', 'c.md', 'a.md']);
		// Today's files, and those before the first and the last deletion.
		expect(host.requests.filter((request) => request.startsWith('tree'))).toHaveLength(3);
	});

	it('still lists the notes if the check for symbolic links fails', async () => {
		const { host, find } = setup();
		const first = await host.commit('start', { 'a.md': 'a', 'b.md': 'b' });
		await host.commit('drop', { 'a.md': null });
		host.fail = (request) => (request === `tree ${first}` ? new ForgeHttpError(500, '', 'broken') : undefined);
		expect(paths((await find()).notes)).toEqual(['a.md']);
	});
});

describe('syncing after a restore', () => {
	const deletedOnBothSides = async () => {
		const context = setup();
		const { host, vault, sync } = context;
		await vault.writeBinary('Notes/a.md', utf8ToBytes('a'));
		await vault.writeBinary('Notes/b.md', utf8ToBytes('b'));
		await sync();
		await vault.trashFile('Notes/a.md');
		await host.commit('drop on host', { 'a.md': null });
		return { ...context, note: (await context.find()).notes[0]! };
	};

	it('uploads a note again that was deleted in the vault and on the host', async () => {
		const { host, vault, sync, engine, mapping, target, note } = await deletedOnBothSides();
		await engine.restoreDeletedNote(mapping, target, note);
		await sync();
		expect(vault.text('Notes/a.md')).toBe('a');
		expect(host.commits.at(-1)?.files.has('a.md')).toBe(true);
	});

	it('notices that another device deleted the note on the host after the search', async () => {
		const { host, vault, find, sync, engine, mapping, target } = setup();
		await vault.writeBinary('Notes/a.md', utf8ToBytes('a'));
		await vault.writeBinary('Notes/b.md', utf8ToBytes('b'));
		await sync();
		await vault.trashFile('Notes/a.md');
		const [note] = (await find()).notes;
		expect(note?.isPending).toBe(true);
		await host.commit('drop on host', { 'a.md': null });
		expect(messages(await engine.loadDeletedNoteHistory(mapping, target, note!))).toHaveLength(1);
		await engine.restoreDeletedNote(mapping, target, note!);
		await sync();
		expect(vault.text('Notes/a.md')).toBe('a');
		expect(host.commits.at(-1)?.files.has('a.md')).toBe(true);
	});

	it('keeps the note in the vault although another mapping contains it as well', async () => {
		const { host, vault, engine, mapping, target, addMapping, sync } = setup();
		vault.folders.add('Notes/Sub');
		const innerTarget = { ...target, id: 'inner', remotePath: 'Sub' };
		const inner = { ...mapping, id: 'inner', localFolder: 'Notes/Sub', targets: [innerTarget] };
		addMapping(inner);
		await vault.writeBinary('Notes/Sub/a.md', utf8ToBytes('a'));
		await vault.writeBinary('Notes/Sub/b.md', utf8ToBytes('b'));
		await sync();
		// The outer mapping already uploaded both notes, so there is nothing left to do.
		expect((await engine.executeSync(inner, innerTarget)).status).toBe('noop');
		await vault.trashFile('Notes/Sub/a.md');
		await host.commit('drop on host', { 'Sub/a.md': null });
		const [note] = (await engine.findDeletedNotes(inner, innerTarget)).notes;
		await engine.restoreDeletedNote(inner, innerTarget, note!);
		await sync();
		await engine.executeSync(inner, innerTarget);
		expect(vault.text('Notes/Sub/a.md')).toBe('a');
		expect(host.commits.at(-1)?.files.has('Sub/a.md')).toBe(true);
	});

	it('restores a chosen version the same way, and never over an existing file', async () => {
		const { host, vault, sync, engine, mapping, target, note } = await deletedOnBothSides();
		const [version] = (await engine.loadDeletedNoteHistory(mapping, target, note)).entries;
		await vault.writeBinary('Notes/a.md', utf8ToBytes('written meanwhile'));
		await expect(engine.restoreDeletedNote(mapping, target, note, version)).rejects.toThrow('already exists');
		expect(vault.text('Notes/a.md')).toBe('written meanwhile');
		await vault.trashFile('Notes/a.md');
		await engine.restoreDeletedNote(mapping, target, note, version);
		await sync();
		expect(vault.text('Notes/a.md')).toBe('a');
		expect(host.commits.at(-1)?.files.has('a.md')).toBe(true);
	});
});

describe('files that appear during a restore', () => {
	it('are not replaced', async () => {
		const { host, vault, find, engine, mapping, target } = setup();
		await host.commit('start', { 'a.md': 'a', 'b.md': 'b' });
		await host.commit('drop', { 'a.md': null });
		const [note] = (await find()).notes;
		const read = host.readFileAtCommit.bind(host);
		host.readFileAtCommit = async (...args) => {
			await vault.writeBinary('Notes/a.md', utf8ToBytes('written meanwhile'));
			return read(...args);
		};
		await expect(engine.restoreDeletedNote(mapping, target, note!)).rejects.toThrow('already exists');
		expect(vault.text('Notes/a.md')).toBe('written meanwhile');
	});
});

describe('restoring deleted notes from encrypted repositories', () => {
	it('decrypts the last version', async () => {
		const { host, vault, sync, find, engine, mapping, target } = setup('github', encrypted);
		await vault.writeBinary('Notes/secret.md', utf8ToBytes('hidden text'));
		await vault.writeBinary('Notes/keep.md', utf8ToBytes('keep'));
		await sync();
		await vault.trashFile('Notes/secret.md');
		await sync();
		expect(host.commits.at(-1)?.files.has('secret.md')).toBe(false);
		const { notes } = await find();
		expect(paths(notes)).toEqual(['secret.md']);
		await engine.restoreDeletedNote(mapping, target, notes[0]!);
		expect(vault.text('Notes/secret.md')).toBe('hidden text');
	});
});

describe('note history across renames', () => {
	it.each([
		['github', {}],
		['gitlab', {}],
		['forgejo', {}],
		['github', encrypted],
		['forgejo', encrypted],
	] as const)('continues under the earlier names (%s, %o)', async (kind, overrides) => {
		const { vault, sync, history, engine, mapping, target } = setup(kind, overrides);
		await vault.writeBinary('Notes/first.md', utf8ToBytes(LONG));
		await vault.writeBinary('Notes/other.md', utf8ToBytes('other'));
		await sync();
		await vault.renameFile('Notes/first.md', 'Notes/Sub/second.md');
		await sync();
		await vault.writeBinary('Notes/Sub/second.md', utf8ToBytes(`${LONG}five\n`));
		await sync();
		await vault.renameFile('Notes/Sub/second.md', 'Notes/third.md');
		await sync();

		const page = await history('Notes/third.md');
		expect(page.entries.map((entry) => entry.remotePath)).toEqual([
			'third.md',
			'Sub/second.md',
			'Sub/second.md',
			'first.md',
		]);
		expect(page.next).toBeNull();
		const oldest = page.entries.at(-1)!;
		expect(await engine.readNoteRevisionText(mapping, target, oldest.sha, oldest.remotePath)).toBe(LONG);
		const restored = await engine.restoreNoteRevision(
			mapping,
			target,
			oldest.sha,
			'Notes/third.md',
			false,
			oldest.remotePath,
		);
		expect(restored.targetPath).toBe('Notes/third.md');
		expect(restored.snapshotDir).not.toBeNull();
		expect(vault.text('Notes/third.md')).toBe(LONG);
		expect(vault.fileExists('Notes/first.md')).toBe(false);
	});

	it.each([
		['github', false, false],
		['gitlab', false, false],
		['gitlab', true, false],
		['forgejo', false, false],
		['github', false, true],
	] as const)('goes through a name that the note had twice (%s, follows: %s, encrypted: %s)', async (kind, follows, enabled) => {
		const { host, vault, sync, history } = setup(kind, enabled ? encrypted : {});
		host.followsRenames = follows;
		await vault.writeBinary('Notes/a.md', utf8ToBytes(LONG));
		await vault.writeBinary('Notes/other.md', utf8ToBytes('other'));
		await sync();
		await vault.renameFile('Notes/a.md', 'Notes/b.md');
		await sync();
		await vault.writeBinary('Notes/b.md', utf8ToBytes(`${LONG}five\n`));
		await sync();
		await vault.renameFile('Notes/b.md', 'Notes/a.md');
		await sync();
		await vault.writeBinary('Notes/a.md', utf8ToBytes(`${LONG}six\n`));
		await sync();
		const page = await history('Notes/a.md');
		expect(page.entries.map((entry) => entry.remotePath)).toEqual(['a.md', 'a.md', 'b.md', 'b.md', 'a.md']);
		expect(new Set(page.entries.map((entry) => entry.sha)).size).toBe(5);
		expect(page.next).toBeNull();
	});

	it('keeps the versions from before a note was deleted and restored', async () => {
		const { host, history } = setup();
		await host.commit('create', { 'a.md': LONG, 'x.md': 'x' });
		await host.commit('drop', { 'a.md': null });
		await host.commit('restore', { 'a.md': LONG });
		expect(messages(await history('Notes/a.md'))).toEqual(['restore', 'drop', 'create']);
	});

	it('asks for the changes of a GitWeave commit only if it removed something', async () => {
		const { host, vault, sync, history } = setup();
		for (let index = 0; index < 8; index += 1) {
			await vault.writeBinary('Notes/a.md', utf8ToBytes(`${LONG}${index}\n`));
			await sync();
		}
		host.requests.length = 0;
		expect((await history('Notes/a.md')).entries).toHaveLength(8);
		expect(host.requests.filter((request) => request.startsWith('changes'))).toHaveLength(1);
	});

	it('splits the history of a server that follows renames without saying so', async () => {
		const { host, history } = setup('gitlab');
		host.followsRenames = true;
		await host.commit('create', { 'a.md': LONG });
		await host.commit('edit a', { 'a.md': `${LONG}x\n` });
		await host.commit('rename', { 'a.md': null, 'b.md': `${LONG}x\n` });
		await host.commit('edit b', { 'b.md': `${LONG}y\n` });
		await host.commit('edit b again', { 'b.md': `${LONG}z\n` });
		const page = await history('Notes/b.md');
		expect(page.entries.map((entry) => [entry.message, entry.remotePath])).toEqual([
			['edit b again', 'b.md'],
			['edit b', 'b.md'],
			['rename', 'b.md'],
			['edit a', 'a.md'],
			['create', 'a.md'],
		]);
	});

	it('loads older versions page by page, also when a page ends at the rename', async () => {
		const { host } = setup();
		await host.commit('create', { 'a.md': LONG });
		await host.commit('edit a', { 'a.md': `${LONG}x\n` });
		await host.commit('rename', { 'a.md': null, 'b.md': `${LONG}x\n` });
		await host.commit('edit b', { 'b.md': `${LONG}y\n` });
		const source = {
			provider: host.provider,
			owner: 'me',
			repo: 'vault',
			remoteFolder: '',
			isEncrypted: false,
			commitMessageTemplate: 'Vault sync: {{summary}} ({{timestamp}})',
			readContent: () => Promise.resolve(null),
		};
		for (const limit of [1, 2, 3, 4, 25]) {
			const seen: string[] = [];
			let page = await loadNoteHistoryPage(source, { remotePath: 'b.md', ref: 'main', page: 1 }, limit);
			seen.push(...messages(page));
			for (let guard = 0; page.next && guard < 10; guard += 1) {
				page = await loadNoteHistoryPage(source, page.next, limit);
				seen.push(...messages(page));
			}
			expect(seen, `limit ${limit}`).toEqual(['edit b', 'rename', 'edit a', 'create']);
		}
	});

	it('ends where a note came from outside the synced folder, also if the server follows the rename', async () => {
		const { host, history } = setup('gitlab', {}, { remotePath: 'docs' });
		host.followsRenames = true;
		await host.commit('create', { 'private/a.md': LONG });
		for (let index = 0; index < 20; index += 1) {
			await host.commit(`private ${index}`, { 'private/a.md': `${LONG}${index}\n` });
		}
		await host.commit('move in', { 'private/a.md': null, 'docs/a.md': `${LONG}19\n` });
		for (let index = 0; index < 9; index += 1) {
			await host.commit(`docs ${index}`, { 'docs/a.md': `${LONG}d${index}\n` });
		}
		const page = await history('Notes/a.md');
		expect(page.entries).toHaveLength(10);
		expect(page.entries.at(-1)?.message).toBe('move in');
		expect(page.next).toBeNull();
	});

	it('counts repeated lines when it compares notes', () => {
		const tasks = (line: string): Uint8Array => utf8ToBytes(`# Tasks\n${`- ${line}\n`.repeat(200)}`);
		expect(isSameNote(tasks('old task'), tasks('new task'))).toBe(false);
		expect(isSameNote(tasks('old task'), utf8ToBytes(`# Done\n${'- old task\n'.repeat(150)}`))).toBe(true);
	});

	it('goes on when a server sends smaller pages than asked for', async () => {
		const { host, engine, mapping, target } = setup('forgejo');
		host.maxPerPage = 2;
		await host.commit('create', { 'a.md': '0' });
		for (let index = 1; index < 5; index += 1) {
			await host.commit(`edit ${index}`, { 'a.md': `${index}` });
		}
		const listed: string[] = [];
		for (let page = await engine.loadNoteHistory(mapping, target, 'Notes/a.md'); ; ) {
			listed.push(...messages(page));
			if (!page.next) {
				break;
			}
			page = await engine.loadNoteHistory(mapping, target, 'Notes/a.md', page.next);
		}
		expect(listed).toEqual(['edit 4', 'edit 3', 'edit 2', 'edit 1', 'create']);
	});

	it('does not attach the history of an unrelated or outside file', async () => {
		const forgejo = setup('forgejo');
		await forgejo.host.commit('create', { 'a.md': 'completely different' });
		await forgejo.host.commit('replace', { 'a.md': null, 'b.md': LONG });
		expect(messages(await forgejo.history('Notes/b.md'))).toEqual(['replace']);

		const github = setup('github', {}, { remotePath: 'docs' });
		await github.host.commit('create', { 'private/a.md': LONG });
		await github.host.commit('move in', { 'private/a.md': null, 'docs/a.md': LONG });
		expect(messages(await github.history('Notes/a.md'))).toEqual(['move in']);
		await github.host.commit('move out', { 'docs/a.md': null, 'private/a.md': LONG });
		await github.host.commit('move in again', { 'private/a.md': null, 'docs/a.md': LONG });
		const page = await github.history('Notes/a.md');
		expect(messages(page)).toEqual(['move in again']);
		expect(page.next).toBeNull();
	});

	it('still shows the versions when the rename check fails', async () => {
		const { host, history } = setup();
		await host.commit('create', { 'a.md': LONG });
		host.fail = (request) => (request.startsWith('changes') ? new Error('too many files') : undefined);
		const page = await history('Notes/a.md');
		expect(messages(page)).toEqual(['create']);
		expect(page).toMatchObject({ next: null, renameCheckError: 'too many files' });
	});

	it('explains versions without readable content', async () => {
		const { host, engine, mapping, target } = setup();
		await host.commit('create', {
			'a.md': 'a',
			'image.png': new Uint8Array([137, 80, 78, 71, 0, 1, 2]),
			'big.pdf': 'version https://git-lfs.github.com/spec/v1\noid sha256:1\nsize 1\n',
		});
		const gone = await host.commit('drop', { 'a.md': null });
		await expect(engine.readNoteRevisionText(mapping, target, gone, 'a.md')).rejects.toThrow('deleted or renamed');
		expect(await engine.readNoteRevisionText(mapping, target, gone, 'image.png')).toBeNull();
		await expect(engine.restoreNoteRevision(mapping, target, gone, 'Notes/big.pdf')).rejects.toThrow('Git LFS');
	});
});

describe('host requests', () => {
	const respond = (json: unknown, status = 200, headers: Record<string, string> = {}): RequestUrlResponse => ({
		status,
		headers,
		json,
		text: JSON.stringify(json),
		arrayBuffer: new ArrayBuffer(0),
	});
	const make = (kind: ProviderKind, answer: (url: string) => RequestUrlResponse) => {
		const urls: string[] = [];
		const options = {
			apiBaseUrl: 'https://host.test/api',
			token: 't',
			sleep: () => Promise.resolve(),
			transport: (param: RequestUrlParam) => {
				urls.push(param.url.replace('https://host.test/api', ''));
				return Promise.resolve(answer(param.url));
			},
		};
		const provider: GitForgeProvider =
			kind === 'github'
				? new GitHubProvider(options)
				: kind === 'gitlab'
					? new GitLabProvider(options)
					: new ForgejoProvider(options);
		return { provider, urls };
	};
	const SHA = 'a'.repeat(40);

	it('reads one page of commits', async () => {
		const github = make('github', () =>
			respond([{ sha: SHA, html_url: '', commit: { message: 'm', author: { name: 'n', date: '2026-01-01T00:00:00Z' } } }]),
		);
		expect(await github.provider.listCommitPage('o', 'r', SHA, 3, 50)).toMatchObject([
			{ sha: SHA, message: 'm', dateIso: '2026-01-01T00:00:00Z' },
		]);
		expect(github.urls).toEqual([`/repos/o/r/commits?sha=${SHA}&per_page=50&page=3`]);

		const gitlab = make('gitlab', () => respond([]));
		expect(await gitlab.provider.listCommitPage('o', 'r', SHA, 3, 50)).toEqual([]);
		expect(gitlab.urls).toEqual([`/projects/o%2Fr/repository/commits?ref_name=${SHA}&per_page=50&page=3`]);

		const forgejo = make('forgejo', () => respond({}, 404));
		expect(await forgejo.provider.listCommitPage('o', 'r', SHA, 3, 50)).toEqual([]);
		expect(forgejo.urls[0]).toContain(`/repos/o/r/commits?sha=${SHA}&limit=50&page=3`);
	});

	it('tells GitLab not to follow renames and passes the page on', async () => {
		for (const kind of ['github', 'gitlab', 'forgejo'] as const) {
			const { provider, urls } = make(kind, () => respond([]));
			await provider.listFileHistory('o', 'r', 'main', 'a b.md', 25, 2);
			expect(urls[0]).toContain('path=a%20b.md');
			expect(urls[0]).toContain('page=2');
			expect(urls[0]?.includes('follow=false')).toBe(kind === 'gitlab');
		}
	});

	it('reads the files and the changes of a commit', async () => {
		const github = make('github', (url) =>
			url.includes('/git/trees/')
				? respond({ sha: SHA, truncated: false, tree: [{ path: 'a.md', type: 'blob', mode: '100644', sha: SHA, size: 1 }] })
				: respond({ files: [{ filename: 'b.md', previous_filename: 'a.md', status: 'renamed' }] }),
		);
		expect(await github.provider.getCommitTree('o', 'r', SHA)).toMatchObject([{ path: 'a.md', type: 'blob' }]);
		expect(await github.provider.getCommitChanges('o', 'r', SHA)).toEqual([
			{ path: 'b.md', status: 'renamed', previousPath: 'a.md' },
		]);

		const forgejo = make('forgejo', () =>
			respond({ sha: SHA, files: [{ filename: 'a.md', status: 'removed' }, { filename: 'b.md', status: 'added' }] }),
		);
		expect(await forgejo.provider.getCommitChanges('o', 'r', SHA)).toEqual([
			{ path: 'a.md', status: 'removed' },
			{ path: 'b.md', status: 'added' },
		]);
		// Without a status, a deletion would pass for an edit.
		for (const files of [undefined, [{ filename: 'a.md' }]]) {
			const old = make('forgejo', () => respond({ sha: SHA, files }));
			await expect(old.provider.getCommitChanges('o', 'r', SHA)).rejects.toThrow('did not report');
		}
	});

	it('reports a missing commit instead of an empty history on Forgejo', async () => {
		const { provider, urls } = make('forgejo', () => respond({ message: 'gone' }, 404));
		await expect(provider.listFileHistory('o', 'r', SHA, 'a.md')).rejects.toThrow();
		expect(urls[1]).toBe(`/repos/o/r/git/commits/${SHA}`);
	});
});
