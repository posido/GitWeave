import { describe, expect, it, vi } from 'vitest';
import { Modal, type RequestUrlParam, type RequestUrlResponse } from 'obsidian';
import type { FolderMapping, GitWeavePersistedData, MappingTarget, ProviderAccount, PullRequestResult } from '../src/types';
import { buildVaultChangelogMarkdown, generateVaultChangelogNote } from '../src/changelog/changelog-generator';
import { decryptWithPassphrase, encryptWithPassphrase, isEncryptedEnvelope } from '../src/crypto/e2ee';
import { de } from '../src/i18n/de';
import { en } from '../src/i18n/en';
import { formatLocalTime } from '../src/i18n';
import {
	formatIssueNoteMarkdown,
	mergeIssueNotePreservingUserContent,
	parseIssueFrontmatter,
	syncRepositoryIssues,
} from '../src/issues/issue-sync';
import GitWeavePlugin from '../src/main';
import { computeLineDiff } from '../src/merge/diff';
import { mergeThreeWay } from '../src/merge/three-way';
import { approveSecrets, clearApprovedSecrets, readApprovedSecrets } from '../src/privacy/secret-approvals';
import { scanForSecrets, withOriginalLines } from '../src/privacy/secret-scanner';
import { ForgejoProvider } from '../src/providers/forgejo';
import { GitHubProvider } from '../src/providers/github';
import { GitLabProvider } from '../src/providers/gitlab';
import { ForgeHttpError, scrubSecretsFromText, validateApiBaseUrl } from '../src/providers/http';
import type {
	AtomicCommitRequest,
	AtomicCommitResult,
	BranchCommitDetail,
	CommitComparisonResult,
	CommitFileChange,
	CommitPointer,
	ConnectionTestResult,
	CreateIssueParams,
	CreateRepositoryParams,
	EnsurePullRequestParams,
	FileCommitEntry,
	GitForgeProvider,
	NoteShareResult,
	RemoteBranchTree,
	RemoteIssue,
	RemoteRepository,
	RemoteTreeEntry,
	UpsertNoteShareParams,
} from '../src/providers/provider';
import { GitWeaveSyncEngine, type SyncEngineDependencies } from '../src/sync/engine';
import { createJournalEntry, recoverFromJournal, transitionJournal } from '../src/sync/journal';
import { restoreSnapshot, type VaultFileEntry, type VaultStorageAdapter } from '../src/sync/snapshots';
import {
	expandAssetEmbeds,
	transformMarkdownInbound,
	transformMarkdownOutbound,
} from '../src/transforms/markdown-pipeline';
import { ConflictModal } from '../src/ui/conflict-modal';
import { SecretGuardModal } from '../src/ui/secret-guard-modal';
import { bytesToUtf8, decodeFallbackSecretScanText, gitBlobSha1Hex, utf8ToBytes } from '../src/util/encoding';
import {
	findPathCollisions,
	isPathExcluded,
	isPathExcludedByLayers,
	matchesGlob,
	normalizePosixPath,
	stripPrefix,
} from '../src/util/paths';
import {
	createDefaultPersistedData,
	DEFAULT_ENCRYPTION,
	DEFAULT_PRIVACY_GATE,
	healPersistedData,
} from '../src/util/settings-healer';

function jsonResponse(status: number, data: unknown, headers: Record<string, string> = {}): RequestUrlResponse {
	const text = JSON.stringify(data);
	const buf = Buffer.from(text, 'utf8');
	const ab = new Uint8Array(buf.byteLength);
	ab.set(buf);
	return { status, headers, text, json: data, arrayBuffer: ab.buffer };
}

function parseJsonBody(body: string | ArrayBuffer | undefined): Record<string, unknown> {
	return JSON.parse(typeof body === 'string' ? body : '{}') as Record<string, unknown>;
}

const noSleep = () => Promise.resolve();

class MemoryVault implements VaultStorageAdapter {
	readonly files = new Map<string, Uint8Array>();
	readonly folders = new Set<string>(['']);
	readonly trashed: string[] = [];
	writeCount = 0;

	folderExists(folderPath: string): boolean {
		const clean = normalizePosixPath(folderPath);
		return clean === '' || this.folders.has(clean);
	}

	fileExists(filePath: string): boolean {
		return this.files.has(normalizePosixPath(filePath));
	}

	listFilesUnder(folderPath: string): VaultFileEntry[] {
		const clean = normalizePosixPath(folderPath);
		const out: VaultFileEntry[] = [];
		for (const [path, bytes] of this.files.entries()) {
			const rel = stripPrefix(path, clean);
			if (rel !== null && rel.length > 0) {
				out.push({ path, size: bytes.byteLength, mtime: Date.now() });
			}
		}
		return out;
	}

	readBinary(filePath: string): Promise<Uint8Array> {
		const clean = normalizePosixPath(filePath);
		const bytes = this.files.get(clean);
		if (!bytes) return Promise.reject(new Error(`Missing ${clean}`));
		return Promise.resolve(new Uint8Array(bytes));
	}

	writeBinary(filePath: string, data: Uint8Array): Promise<void> {
		const clean = normalizePosixPath(filePath);
		if (this.folders.has(clean)) return Promise.reject(new Error(`Folder already exists: ${clean}`));
		const parts = clean.split('/');
		let dir = '';
		for (let i = 0; i < parts.length - 1; i += 1) {
			const seg = parts[i] ?? '';
			dir = dir ? `${dir}/${seg}` : seg;
			this.folders.add(dir);
		}
		this.files.set(clean, new Uint8Array(data));
		this.writeCount += 1;
		return Promise.resolve();
	}

	ensureFolder(folderPath: string): Promise<void> {
		const clean = normalizePosixPath(folderPath);
		if (clean) {
			let dir = '';
			for (const seg of clean.split('/')) {
				dir = dir ? `${dir}/${seg}` : seg;
				this.folders.add(dir);
			}
		}
		return Promise.resolve();
	}

	renameFile(oldPath: string, newPath: string): Promise<void> {
		const cleanOld = normalizePosixPath(oldPath);
		const cleanNew = normalizePosixPath(newPath);
		const data = this.files.get(cleanOld);
		if (!data) return Promise.reject(new Error(`Missing ${cleanOld}`));
		this.files.delete(cleanOld);
		this.files.set(cleanNew, data);
		return Promise.resolve();
	}

	trashFile(filePath: string): Promise<void> {
		const clean = normalizePosixPath(filePath);
		this.files.delete(clean);
		this.folders.delete(clean);
		this.trashed.push(clean);
		return Promise.resolve();
	}
}

class MockProvider implements GitForgeProvider {
	readonly kind = 'github' as const;
	isPrivate = true;
	readonly branches = new Map<
		string,
		{ commitSha: string; files: Map<string, { sha: string; bytes: Uint8Array; mode?: string }> }
	>();
	readonly blobs = new Map<string, Uint8Array>();
	readonly commitCalls: AtomicCommitRequest[] = [];
	recentCommits: BranchCommitDetail[] = [];
	compareResult?: CommitComparisonResult;
	issues = new Map<number, RemoteIssue>();
	failOnPullRequest = false;
	prCallCount = 0;
	onCommitHook?: () => Promise<void>;
	private counter = 0;

	constructor() {
		this.branches.set('main', { commitSha: 'base-0', files: new Map() });
	}

	async seedRemoteFile(
		branch: string,
		path: string,
		content: string,
		commitSha = 'remote-1',
		mode?: string,
	): Promise<string> {
		const bytes = utf8ToBytes(content);
		const sha = await gitBlobSha1Hex(bytes);
		this.blobs.set(sha, bytes);
		const existing = this.branches.get(branch) ?? { commitSha, files: new Map() };
		existing.commitSha = commitSha;
		existing.files.set(path, { sha, bytes, ...(mode ? { mode } : {}) });
		this.branches.set(branch, existing);
		return sha;
	}

	testConnection(): Promise<ConnectionTestResult> {
		return Promise.resolve({ ok: true, username: 'posido', rateLimitRemaining: 5000, message: 'ok' });
	}

	listRepositories(): Promise<RemoteRepository[]> {
		return Promise.resolve([]);
	}

	getRepositoryInfo(owner: string, repo: string): Promise<RemoteRepository> {
		return Promise.resolve({
			owner,
			name: repo,
			fullName: `${owner}/${repo}`,
			defaultBranch: 'main',
			isPrivate: this.isPrivate,
		});
	}

	createRepository(params: CreateRepositoryParams): Promise<RemoteRepository> {
		return Promise.resolve({
			owner: params.owner || 'posido',
			name: params.name,
			fullName: `${params.owner || 'posido'}/${params.name}`,
			defaultBranch: 'main',
			isPrivate: params.isPrivate ?? true,
		});
	}

	listBranches(): Promise<string[]> {
		return Promise.resolve(Array.from(this.branches.keys()));
	}

	getBranchHeadTree(_o: string, _r: string, branch: string): Promise<RemoteBranchTree> {
		const b = this.branches.get(branch);
		if (!b) {
			return Promise.resolve({ branch, commitSha: null, treeSha: null, entries: [], isEmptyRepo: true });
		}
		return Promise.resolve({
			branch,
			commitSha: b.commitSha,
			treeSha: b.commitSha,
			entries: Array.from(b.files.entries()).map(([path, info]) => ({
				path,
				sha: info.sha,
				size: info.bytes.byteLength,
				type: 'blob' as const,
				...(info.mode ? { mode: info.mode } : {}),
			})),
			isEmptyRepo: false,
		});
	}

	readBlob(_o: string, _r: string, blobSha: string): Promise<Uint8Array> {
		const found = this.blobs.get(blobSha);
		if (!found) return Promise.reject(new ForgeHttpError(404, '/git/blobs', `Missing blob ${blobSha}`));
		return Promise.resolve(new Uint8Array(found));
	}

	async commitAtomicBatch(params: AtomicCommitRequest): Promise<AtomicCommitResult> {
		this.commitCalls.push(params);
		const baseBranch = this.branches.get(params.baseBranch);
		const existingTarget = this.branches.get(params.targetBranch);
		const nextFiles = new Map(existingTarget?.files ?? baseBranch?.files ?? []);
		for (const change of params.changes) {
			if (change.operation === 'delete') {
				nextFiles.delete(change.path);
				continue;
			}
			if (change.operation === 'rename' && change.previousPath) {
				nextFiles.delete(change.previousPath);
			}
			const bytes = change.content ?? new Uint8Array();
			const sha = await gitBlobSha1Hex(bytes);
			this.blobs.set(sha, new Uint8Array(bytes));
			nextFiles.set(change.path, {
				sha,
				bytes: new Uint8Array(bytes),
				...(change.mode ? { mode: change.mode } : {}),
			});
		}
		this.counter += 1;
		const commitSha = `own-commit-${this.counter}`;
		this.branches.set(params.targetBranch, { commitSha, files: nextFiles });
		if (this.onCommitHook) {
			await this.onCommitHook();
		}
		return { commitSha, branch: params.targetBranch, branchCreated: !existingTarget };
	}

	ensurePullRequest(params: EnsurePullRequestParams): Promise<PullRequestResult> {
		this.prCallCount += 1;
		if (this.failOnPullRequest) {
			return Promise.reject(new Error('Simulated PR failure'));
		}
		return Promise.resolve({
			number: 1,
			url: `https://github.com/${params.owner}/${params.repo}/pull/1`,
			title: params.title,
			branch: params.headBranch,
			created: true,
		});
	}

	listFileHistory(): Promise<FileCommitEntry[]> {
		return Promise.resolve([]);
	}

	listCommitPage(): Promise<CommitPointer[]> {
		return Promise.resolve([]);
	}

	getCommitTree(): Promise<RemoteTreeEntry[]> {
		return Promise.resolve([]);
	}

	getCommitChanges(): Promise<CommitFileChange[]> {
		return Promise.resolve([]);
	}

	listRecentBranchCommits(): Promise<BranchCommitDetail[]> {
		return Promise.resolve(this.recentCommits);
	}

	compareCommits(_o: string, _r: string, baseSha: string, headSha: string): Promise<CommitComparisonResult> {
		if (this.compareResult) {
			return Promise.resolve(this.compareResult);
		}
		if (baseSha === headSha) {
			return Promise.resolve({ status: 'identical', commits: [], truncated: false });
		}
		return Promise.resolve({ status: 'ahead', commits: [...this.recentCommits], truncated: false });
	}

	readFileAtCommit(): Promise<Uint8Array> {
		return Promise.resolve(new Uint8Array());
	}

	upsertNoteShare(params: UpsertNoteShareParams): Promise<NoteShareResult> {
		return Promise.resolve({
			id: params.existingId ?? 'share-1',
			url: 'https://gist.github.com/share-1',
			updated: Boolean(params.existingId),
		});
	}

	listIssues(_o: string, _r: string, state: 'open' | 'closed' | 'all' = 'open'): Promise<RemoteIssue[]> {
		return Promise.resolve(
			Array.from(this.issues.values()).filter((i) => state === 'all' || i.state === state),
		);
	}

	getIssue(_o: string, _r: string, issueNumber: number): Promise<RemoteIssue | null> {
		return Promise.resolve(this.issues.get(issueNumber) ?? null);
	}

	createIssue(_o: string, _r: string, params: CreateIssueParams): Promise<RemoteIssue> {
		return Promise.resolve({
			number: 1,
			title: params.title,
			body: params.body,
			state: 'open',
			labels: params.labels ?? [],
			url: 'https://github.com/posido/vault/issues/1',
			author: 'posido',
			updatedAt: '2026-12-24T10:00:00Z',
		});
	}

	updateIssueState(_o: string, _r: string, issueNumber: number, state: 'open' | 'closed'): Promise<RemoteIssue> {
		const existing = this.issues.get(issueNumber);
		return Promise.resolve({
			number: issueNumber,
			title: existing?.title ?? `Issue ${issueNumber}`,
			body: existing?.body ?? '',
			state,
			labels: existing?.labels ?? [],
			url: `https://github.com/posido/vault/issues/${issueNumber}`,
			author: 'posido',
			updatedAt: '2026-12-24T10:00:00Z',
		});
	}
}

function makeMapping(overrides: Partial<FolderMapping> = {}, targetOverrides: Partial<MappingTarget> = {}) {
	const target: MappingTarget = {
		id: 'tgt-1',
		accountId: 'acct-1',
		owner: 'posido',
		repo: 'vault',
		branch: 'main',
		remotePath: '',
		branchMode: 'direct',
		draftBranchPrefix: 'gitweave/sync',
		prTitleTemplate: 'Vault sync: {{mapping}}',
		...targetOverrides,
	};
	const mapping: FolderMapping = {
		id: 'map-1',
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
		encryption: { ...DEFAULT_ENCRYPTION, secretKeyId: 'gitweave-e2ee-map-1' },
		...overrides,
	};
	return { mapping, target };
}


const SALT = Buffer.from(new Uint8Array(16).fill(7)).toString('base64');
const encrypted = (overrides: Partial<FolderMapping['encryption']> = {}): FolderMapping['encryption'] => ({
	...DEFAULT_ENCRYPTION,
	enabled: true,
	secretKeyId: 'k',
	saltBase64: SALT,
	kdfIterations: 100000,
	...overrides,
});

class Device {
	data: GitWeavePersistedData;
	passphrase = 'correct horse';
	readonly vault = new MemoryVault();
	readonly engine: GitWeaveSyncEngine;

	constructor(
		public pair: ReturnType<typeof makeMapping>,
		readonly provider: MockProvider,
		deps: Partial<SyncEngineDependencies> = {},
	) {
		const base = createDefaultPersistedData();
		this.data = { ...base, settings: { ...base.settings, locale: 'en', mappings: [pair.mapping] } };
		this.engine = new GitWeaveSyncEngine({
			vault: this.vault,
			getProvider: () => Promise.resolve(provider),
			getE2eePassphrase: () => Promise.resolve(this.passphrase),
			getPersistedData: () => this.data,
			savePersistedData: (next) => {
				this.data = next;
				return Promise.resolve();
			},
			...deps,
		});
		void this.vault.ensureFolder(pair.mapping.localFolder);
	}

	configure(overrides: Partial<FolderMapping>): void {
		this.pair = { ...this.pair, mapping: { ...this.pair.mapping, ...overrides } };
		this.data = { ...this.data, settings: { ...this.data.settings, mappings: [this.pair.mapping] } };
	}

	write(path: string, text: string): Promise<void> {
		return this.vault.writeBinary(`Notes/${path}`, utf8ToBytes(text));
	}

	async read(path: string): Promise<string> {
		return bytesToUtf8(await this.vault.readBinary(`Notes/${path}`));
	}

	sync(options: Parameters<GitWeaveSyncEngine['executeSync']>[2] = {}) {
		return this.engine.executeSync(this.pair.mapping, this.pair.target, options);
	}

	plan(options: Parameters<GitWeaveSyncEngine['computeDryRun']>[2] = {}) {
		return this.engine.computeDryRun(this.pair.mapping, this.pair.target, options);
	}

	get state() {
		return this.data.targetStates[this.pair.target.id];
	}
}

const remoteText = (provider: MockProvider, path: string, branch = 'main'): string =>
	bytesToUtf8(provider.branches.get(branch)?.files.get(path)?.bytes ?? new Uint8Array());
const remotePaths = (provider: MockProvider, branch = 'main'): string[] =>
	Array.from(provider.branches.get(branch)?.files.keys() ?? []).sort();
const commitDetail = (sha: string, overrides: Partial<BranchCommitDetail> = {}): BranchCommitDetail => ({
	sha,
	shortSha: sha.slice(0, 7),
	message: 'm',
	authorName: 'Alice',
	authorUsername: 'alice',
	committerUsername: 'alice',
	dateIso: '2026-12-24T08:00:00Z',
	url: '',
	verified: true,
	files: [],
	...overrides,
});

describe('final review: encryption', () => {
	it('encrypts files that were uploaded before encryption was turned on', async () => {
		const device = new Device(makeMapping(), new MockProvider());
		await device.write('a.md', 'readable');
		await device.sync();
		expect(remoteText(device.provider, 'a.md')).toBe('readable');

		device.configure({ encryption: encrypted() });
		expect((await device.sync()).appliedPushes).toBe(1);
		expect(isEncryptedEnvelope(device.provider.branches.get('main')?.files.get('a.md')?.bytes ?? new Uint8Array())).toBe(true);
		expect(device.state?.files['a.md']?.encrypted).toBe(true);
		expect((await device.sync()).status).toBe('noop');
		expect(await device.read('a.md')).toBe('readable');
	});

	it('replaces an untracked plaintext copy, also when an older version recorded it as encrypted', async () => {
		const provider = new MockProvider();
		await provider.seedRemoteFile('main', 'a.md', 'same');
		const device = new Device(makeMapping({ encryption: encrypted() }), provider);
		await device.write('a.md', 'same');
		expect((await device.sync()).appliedPushes).toBe(1);
		expect(remoteText(provider, 'a.md')).not.toContain('same');

		const sha = await provider.seedRemoteFile('main', 'b.md', 'legacy', 'remote-9');
		await device.write('b.md', 'legacy');
		const state = device.state;
		if (!state) throw new Error('missing state');
		device.data = {
			...device.data,
			targetStates: {
				'tgt-1': {
					...state,
					files: {
						...state.files,
						'b.md': { path: 'b.md', localBlobSha: sha, remoteBlobSha: sha, baseBlobSha: sha, lastSyncedAt: '', encrypted: true },
					},
				},
			},
		};
		await device.sync();
		expect(remoteText(provider, 'b.md')).not.toContain('legacy');
	});

	it('uploads nothing with a wrong passphrase and names the file', async () => {
		const provider = new MockProvider();
		const first = new Device(makeMapping({ encryption: encrypted() }), provider);
		await first.write('a.md', 'from first');
		await first.sync();
		const second = new Device(makeMapping({ encryption: encrypted() }), provider);
		second.passphrase = 'typo';
		await second.write('b.md', 'from second');
		const failed = await second.sync();
		expect(failed.status).toBe('error');
		expect(failed.message).toMatch(/Could not decrypt "a\.md": wrong passphrase/);
		expect(remotePaths(provider)).toEqual(['a.md']);

		second.passphrase = 'correct horse';
		expect((await second.sync()).status).toBe('synced');
		expect((await first.sync()).status).toBe('synced');
		expect(await first.read('b.md')).toBe('from second');
	});

	it('leaves the plaintext README of a new repository alone and keeps syncing', async () => {
		const provider = new MockProvider();
		await provider.seedRemoteFile('main', 'README.md', '# vault');
		const device = new Device(makeMapping({ encryption: encrypted() }), provider);
		await device.write('a.md', 'note');
		const first = await device.sync();
		expect(first.status).toBe('synced');
		expect(first.message).toContain('README.md');
		expect(device.vault.fileExists('Notes/README.md')).toBe(false);
		expect((await device.sync()).status).toBe('noop');
		const held = (await device.plan()).plan.operations.find((op) => op.path === 'README.md');
		expect(held?.kind).toBe('excluded-by-gate');
		expect(held?.reason).toContain('not encrypted');
		expect(healPersistedData(JSON.parse(JSON.stringify(device.data))).targetStates['tgt-1']?.heldRemoteFiles).toEqual(
			device.state?.heldRemoteFiles,
		);
	});

	it('still refuses plaintext that replaces an encrypted tracked file', async () => {
		const provider = new MockProvider();
		const device = new Device(makeMapping({ encryption: encrypted() }), provider);
		await device.write('a.md', 'secret');
		await device.sync();
		await provider.seedRemoteFile('main', 'a.md', 'tampered', 'remote-2');
		const result = await device.sync();
		expect(result.status).toBe('error');
		expect(result.message).toContain('was replaced by an unencrypted version');
		expect(result.message).not.toContain('turn it off');
		expect(await device.read('a.md')).toBe('secret');
	});

	it('never writes ciphertext into notes when encryption is off', async () => {
		const provider = new MockProvider();
		const writer = new Device(makeMapping({ encryption: encrypted() }), provider);
		await writer.write('a.md', 'secret');
		await writer.sync();
		const reader = new Device(makeMapping(), provider);
		expect((await reader.sync()).message).toContain('a.md');
		expect(reader.vault.fileExists('Notes/a.md')).toBe(false);
	});

	it('checks that a renamed encrypted file is readable before renaming the note', async () => {
		const provider = new MockProvider();
		const device = new Device(makeMapping({ encryption: encrypted() }), provider);
		await device.write('a.md', 'body');
		await device.sync();
		const files = provider.branches.get('main')?.files;
		const entry = files?.get('a.md');
		if (!files || !entry) throw new Error('missing remote file');
		files.delete('a.md');
		files.set('b.md', entry);
		provider.branches.set('main', { commitSha: 'remote-2', files });
		expect((await device.sync()).message).toMatch(/Could not decrypt "b\.md"/);
		expect(await device.read('a.md')).toBe('body');
	});

	it('explains a failed decryption', async () => {
		const envelope = await encryptWithPassphrase(utf8ToBytes('x'), 'a.md', 'right', SALT, 100000);
		await expect(decryptWithPassphrase(envelope, 'a.md', 'wrong')).rejects.toThrow(/"a\.md": wrong passphrase/);
	});
});

describe('final review: deletions and unusual names', () => {
	it('does not delete the remote for an emptied folder until the plan was confirmed', async () => {
		const device = new Device(makeMapping({ localFolder: '' }), new MockProvider());
		await device.vault.writeBinary('a.md', utf8ToBytes('a'));
		await device.vault.writeBinary('b.md', utf8ToBytes('b'));
		await device.sync();
		await device.vault.trashFile('a.md');
		await device.vault.trashFile('b.md');
		const blocked = await device.sync();
		expect(blocked.status).toBe('aborted');
		expect(blocked.message).toContain('2 synced files would be deleted');
		expect(remotePaths(device.provider)).toEqual(['a.md', 'b.md']);
		expect((await device.sync({ confirmedPlan: true })).status).toBe('synced');
		expect(remotePaths(device.provider)).toEqual([]);
	});

	it('finds names that differ only in case or Unicode form', () => {
		const find = (remote: string[], local: string[], tracked: string[] = [], unchanged = true) => {
			const found = findPathCollisions({
				remotePaths: remote,
				localPaths: local,
				trackedPaths: new Set(tracked),
				canReplaceLocally: () => unchanged,
			});
			return { remote: Object.fromEntries(found.remote), local: Array.from(found.local.keys()) };
		};
		expect(find(['README.md'], ['readme.md'])).toEqual({ remote: { 'README.md': 'case' }, local: ['readme.md'] });
		expect(find(['A.md', 'a.md'], [])).toEqual({ remote: { 'a.md': 'case' }, local: [] });
		expect(find(['Docs/a.md', 'docs/b.md'], ['docs/b.md'], ['docs/b.md'])).toEqual({ remote: { 'Docs/a.md': 'case' }, local: [] });
		expect(find(['Todo.md'], ['todo.md'], ['todo.md'])).toEqual({ remote: {}, local: [] });
		expect(find(['Todo.md'], ['todo.md'], ['todo.md'], false)).toEqual({ remote: { 'Todo.md': 'case' }, local: ['todo.md'] });
		expect(find(['Reise\u00a0Plan.md', 'u\u0308.md'], [])).toEqual({
			remote: { 'Reise\u00a0Plan.md': 'unicode', 'u\u0308.md': 'unicode' },
			local: [],
		});
		// 0.1.0 tracked such names although Obsidian stores them under another one.
		expect(find(['Reise\u00a0Plan.md'], ['Reise Plan.md'], ['Reise\u00a0Plan.md'])).toEqual({
			remote: { 'Reise\u00a0Plan.md': 'unicode' },
			local: ['Reise Plan.md'],
		});
		expect(find(['note.md'], ['Note.md'], ['note.md'])).toEqual({ remote: {}, local: [] });
		expect(find(['A.md', 'a.md'], ['A.md', 'a.md'])).toEqual({ remote: {}, local: [] });
	});

	it('reports clashing and non-portable names instead of failing or staying silent', async () => {
		const provider = new MockProvider();
		await provider.seedRemoteFile('main', 'README.md', 'remote');
		await provider.seedRemoteFile('main', 'aux.md', 'reserved');
		const device = new Device(makeMapping(), provider);
		await device.write('readme.md', 'local');
		await device.write('What is X?.md', 'question');
		await device.write('ok.md', 'ok');
		expect((await device.sync()).status).toBe('synced');
		expect(remotePaths(provider)).toEqual(['README.md', 'aux.md', 'ok.md']);
		expect(device.vault.fileExists('Notes/README.md')).toBe(false);
		const { operations } = (await device.plan()).plan;
		const reasonOf = (path: string) => operations.find((op) => op.path === path)?.reason ?? '';
		expect(reasonOf('README.md')).toContain('upper and lower case');
		expect(reasonOf('readme.md')).toContain('upper and lower case');
		expect(reasonOf('What is X?.md')).toContain('not allowed on every operating system');
		expect(reasonOf('aux.md')).toContain('cannot be stored on every device');
	});

	it('applies a rename in case together with an edit, deleting the old name first', async () => {
		const provider = new MockProvider();
		await provider.seedRemoteFile('main', 'todo.md', 'one');
		const device = new Device(makeMapping(), provider);
		await device.sync();
		provider.branches.get('main')?.files.delete('todo.md');
		await provider.seedRemoteFile('main', 'Todo.md', 'two', 'remote-2');
		const order: string[] = [];
		const { vault } = device;
		const trash = vault.trashFile.bind(vault);
		const write = vault.writeBinary.bind(vault);
		vault.trashFile = (path) => {
			order.push(`trash ${path}`);
			return trash(path);
		};
		vault.writeBinary = (path, bytes) => {
			if (!path.startsWith('_gitweave')) order.push(`write ${path}`);
			return write(path, bytes);
		};
		expect((await device.sync()).status).toBe('synced');
		expect(order).toEqual(['trash Notes/todo.md', 'write Notes/Todo.md']);
	});

	it('is not blocked by a tracked name that is reserved today', async () => {
		const device = new Device(makeMapping(), new MockProvider());
		await device.write('a.md', 'a');
		await device.sync();
		const state = device.state;
		if (!state) throw new Error('missing state');
		const old = { path: 'LPT0.md', localBlobSha: 'x', remoteBlobSha: 'x', baseBlobSha: 'x', lastSyncedAt: '', encrypted: false };
		device.data = { ...device.data, targetStates: { 'tgt-1': { ...state, files: { ...state.files, 'LPT0.md': old } } } };
		await device.write('a.md', 'b');
		expect((await device.sync()).status).toBe('synced');
	});

	it('treats a folder rule without a trailing slash like gitignore does', () => {
		for (const rule of ['/Private', 'Journal/Private', 'Private/*', 'Private', 'Private/']) {
			const path = rule.startsWith('Journal') ? 'Journal/Private/2026/x.md' : 'Private/2026/x.md';
			expect(isPathExcluded(path, [rule])).toBe(true);
		}
		expect(isPathExcluded('Private.md', ['/Private'])).toBe(false);
		expect(isPathExcluded('x/Private/a.md', ['/Private'])).toBe(false);
		// A `!` rule re-includes only what it names.
		expect(isPathExcluded('docs/secret.md', ['docs/*', '!/docs'])).toBe(true);
		expect(isPathExcluded('docs/open.md', ['docs/*', '!docs/open.md'])).toBe(false);
	});

	it('applies folder rules to the path inside the mapping only and never syncs generated changelogs', async () => {
		const device = new Device(makeMapping({ localFolder: 'Drafts/Blog' }), new MockProvider());
		await device.vault.writeBinary('Drafts/Blog/gitweave.ignore', utf8ToBytes('Drafts/\n*.pdf\n!/handbook.pdf\n'));
		await device.vault.writeBinary('Drafts/Blog/a.md', utf8ToBytes('a'));
		await device.vault.writeBinary('Drafts/Blog/handbook.pdf', utf8ToBytes('%PDF-'));
		await device.vault.writeBinary('Drafts/Blog/Drafts/x.md', utf8ToBytes('x'));
		await device.sync();
		expect(remotePaths(device.provider)).toEqual(['a.md', 'gitweave.ignore', 'handbook.pdf']);
		expect(isPathExcludedByLayers('_gitweave-changelogs/changelog-2026-12-24-b.md', [], [])).toBe(true);
	});

	it('keeps the original extension so the large-file rule matches', async () => {
		const device = new Device(makeMapping(), new MockProvider());
		device.data = { ...device.data, settings: { ...device.data.settings, maxFileSizeMb: 0.00001 } };
		await device.write('IMG_0042.MOV', 'x'.repeat(50));
		const file = (await device.plan()).plan.oversizedFiles?.[0];
		expect(file?.extension).toBe('MOV');
		expect(isPathExcluded('IMG_0042.MOV', [`**/*.${file?.extension ?? ''}`])).toBe(true);
	});
});

describe('final review: pull requests, guards and merges', () => {
	const prPair = (overrides: Partial<FolderMapping> = {}) => makeMapping(overrides, { branchMode: 'pull-request' });
	const DRAFT = 'gitweave/sync-notes';

	it('says so when the draft branch is too old to carry a deletion', async () => {
		const provider = new MockProvider();
		await provider.seedRemoteFile('main', 'old.md', 'old');
		const device = new Device(prPair(), provider);
		await device.sync();
		await device.write('mine.md', 'mine');
		await device.sync();
		await provider.seedRemoteFile('main', 'X.md', 'new on main', 'remote-2');
		await device.sync();
		await device.vault.trashFile('Notes/X.md');
		provider.compareResult = { status: 'diverged', commits: [], truncated: false };
		const result = await device.sync();
		expect(result.status).toBe('error');
		expect(result.message).toContain(`"${DRAFT}" is older than "main"`);

		// The same holds for a rename and for a deletion chosen in the conflict dialog.
		await device.write('Y.md', 'new on main');
		expect((await device.sync()).message).toContain('is older than "main"');
		await device.vault.trashFile('Notes/Y.md');
		await provider.seedRemoteFile('main', 'X.md', 'changed on main', 'remote-3');
		const resolved = await device.sync({ resolvedConflicts: { 'X.md': { kind: 'use-local' } } });
		expect(resolved.message).toContain('is older than "main"');
	});

	it('accepts a deletion that is already on the draft branch', async () => {
		const provider = new MockProvider();
		await provider.seedRemoteFile('main', 'X.md', 'x');
		await provider.seedRemoteFile('main', 'keep.md', 'k');
		await provider.seedRemoteFile(DRAFT, 'keep.md', 'k', 'draft-1');
		const device = new Device(prPair(), provider);
		await device.sync();
		await device.vault.trashFile('Notes/X.md');
		for (const status of ['ahead', 'diverged'] as const) {
			provider.compareResult = { status, commits: [], truncated: false };
			provider.listFileHistory = () => Promise.resolve(status === 'diverged' ? [commitDetail('d')] : []);
			device.data = { ...device.data, targetStates: { 'tgt-1': { ...device.state!, draftBranches: {}, pendingPrBranches: [] } } };
			expect((await device.sync()).status, status).toBe('synced');
			expect(device.state?.draftBranches?.[DRAFT]?.['X.md']?.deleted).toBe(true);
			expect((await device.sync()).status, status).toBe('noop');
		}
		expect(provider.commitCalls).toHaveLength(0);
	});

	it('keeps syncing while confirmed deletions wait on the draft branch', async () => {
		const provider = new MockProvider();
		for (const name of ['a.md', 'b.md', 'c.md']) await provider.seedRemoteFile('main', name, name);
		const device = new Device(prPair(), provider);
		await device.sync();
		for (const name of ['a.md', 'b.md', 'c.md']) await device.vault.trashFile(`Notes/${name}`);
		expect((await device.sync()).message).toContain('"Notes" is empty');
		expect((await device.sync({ confirmedPlan: true })).status).toBe('synced');
		expect((await device.sync()).status).toBe('noop');
	});

	it('does not drop a change that a merged draft branch already contained', async () => {
		const provider = new MockProvider();
		await provider.seedRemoteFile('main', 'a.md', 'v3');
		await provider.seedRemoteFile(DRAFT, 'a.md', 'v2', 'draft-old');
		const device = new Device(prPair(), provider);
		await device.sync();
		await device.write('a.md', 'v2');
		provider.compareResult = { status: 'behind', commits: [], truncated: false };
		expect((await device.sync()).message).toContain('is older than');
		provider.compareResult = { status: 'diverged', commits: [], truncated: false };
		const result = await device.sync();
		expect(result.status).toBe('synced');
		expect(provider.prCallCount).toBe(1);
		expect((await device.sync()).status).toBe('noop');
	});

	it('splits a rename onto a file that is already on the draft branch', async () => {
		const provider = new MockProvider();
		await provider.seedRemoteFile('main', 'A.md', 'text');
		const device = new Device(prPair(), provider);
		await device.sync();
		await device.write('B.md', 'text');
		await device.sync();
		await device.vault.trashFile('Notes/A.md');
		expect((await device.sync()).status).toBe('synced');
		expect(provider.commitCalls.at(-1)?.changes.map((c) => `${c.operation} ${c.path}`)).toEqual(['delete A.md']);
		expect(remotePaths(provider, DRAFT)).toEqual(['B.md']);
	});

	it('asks for a direct sync first when the base branch does not exist', async () => {
		const provider = new MockProvider();
		provider.branches.clear();
		const device = new Device(prPair(), provider);
		await device.write('a.md', 'a');
		expect((await device.plan()).plan.aborted?.code).toBe('BASE_BRANCH_MISSING');
		expect((await device.sync()).status).toBe('aborted');
		expect(provider.commitCalls).toHaveLength(0);
	});

	it('checks commits that arrived while the mapping only pushed', async () => {
		const provider = new MockProvider();
		await provider.seedRemoteFile('main', 'a.md', 'a', 'c1');
		provider.recentCommits = [commitDetail('c1')];
		const device = new Device(makeMapping({ requireSignedCommits: true }), provider);
		expect((await device.sync()).status).toBe('synced');
		device.configure({ direction: 'push-only' });
		await provider.seedRemoteFile('main', 'evil.md', 'evil', 'c2');
		await device.write('b.md', 'b');
		expect((await device.sync()).status).toBe('synced');
		expect(device.state?.lastVerifiedCommitSha).toBe('c1');
		await device.write('b.md', 'b2');
		expect((await device.sync()).status).toBe('synced');
		expect(device.state?.lastVerifiedCommitSha).toBe('c1');
		const healed = healPersistedData(JSON.parse(JSON.stringify(device.data)));
		expect(healed.targetStates['tgt-1']?.lastVerifiedCommitSha).toBe('c1');

		device.configure({ direction: 'bidirectional' });
		provider.recentCommits = [commitDetail('c2', { verified: false }), commitDetail('own-commit-1', { verified: false })];
		expect((await device.plan()).plan.aborted?.code).toBe('UNVERIFIED_COMMIT');
		provider.recentCommits = [
			commitDetail('c2'),
			commitDetail('own-commit-1', { verified: false }),
			commitDetail('own-commit-2', { verified: false }),
		];
		expect((await device.sync()).status).toBe('synced');
		expect(device.state?.lastVerifiedCommitSha).toBeUndefined();
	});

	it('accepts the web-flow committer only on GitHub', async () => {
		for (const [kind, code] of [['github', undefined], ['forgejo', 'UNTRUSTED_COMMIT_AUTHOR']] as const) {
			const provider = new MockProvider();
			Object.defineProperty(provider, 'kind', { value: kind });
			await provider.seedRemoteFile('main', 'a.md', 'a', 'c1');
			provider.recentCommits = [commitDetail('c1', { committerUsername: 'web-flow' })];
			const device = new Device(makeMapping({ trustedCommitAuthors: ['alice'] }), provider);
			expect((await device.plan()).plan.aborted?.code).toBe(code);
		}
	});

	it('stops when only the target was replaced during the sync', async () => {
		const provider = new MockProvider();
		const device = new Device(makeMapping(), provider);
		await device.write('a.md', 'a');
		const tree = provider.getBranchHeadTree.bind(provider);
		provider.getBranchHeadTree = (o, r, b) => {
			const moved = { ...device.pair.mapping, targets: [{ ...device.pair.target, id: 'tgt-2', repo: 'other' }] };
			device.data = { ...device.data, settings: { ...device.data.settings, mappings: [moved] } };
			return tree(o, r, b);
		};
		const result = await device.sync();
		expect(result.status).toBe('error');
		expect(provider.commitCalls).toHaveLength(0);
	});

	it('keeps CRLF line endings after a clean merge', async () => {
		const provider = new MockProvider();
		await provider.seedRemoteFile('main', 'a.md', 'one\r\ntwo\r\nthree\r\nfour\r\n');
		const device = new Device(makeMapping(), provider);
		await device.sync();
		await device.write('a.md', 'ONE\r\ntwo\r\nthree\r\nfour\r\n');
		await provider.seedRemoteFile('main', 'a.md', 'one\r\ntwo\r\nthree\r\nFOUR\r\n', 'remote-2');
		expect((await device.sync()).status).toBe('synced');
		expect(await device.read('a.md')).toBe('ONE\r\ntwo\r\nthree\r\nFOUR\r\n');
		expect(remoteText(provider, 'a.md')).toBe('ONE\r\ntwo\r\nthree\r\nFOUR\r\n');
	});

	it('counts only staged work in the commit message', async () => {
		const provider = new MockProvider();
		await provider.seedRemoteFile('main', 'a.md', 'a');
		await provider.seedRemoteFile('main', 'b.md', 'b');
		const device = new Device(makeMapping(), provider);
		await device.sync();
		await device.write('a.md', 'a2');
		await device.write('b.md', 'local');
		await provider.seedRemoteFile('main', 'b.md', 'remote', 'remote-2');
		await device.sync({ stagedPaths: new Set(['a.md']) });
		expect(provider.commitCalls.at(-1)?.message).toMatch(/^Vault sync: ~1 \(/);
	});

	it('scans for secrets even when the privacy gate is off', async () => {
		const pair = makeMapping({ privacyGate: { ...DEFAULT_PRIVACY_GATE, enabled: false, secretScanEnabled: true } });
		const device = new Device(pair, new MockProvider());
		await device.write('a.md', 'token ghp_aB3dE6gH9jK2mN5pQ8sT1vW4xY7zA0cF3hJ6');
		expect((await device.sync()).status).toBe('blocked-secret');
		device.configure({ privacyGate: { ...DEFAULT_PRIVACY_GATE, enabled: false, secretScanEnabled: false } });
		expect((await device.sync()).status).toBe('synced');
	});

	it('speaks German when the interface does', async () => {
		const device = new Device(makeMapping(), new MockProvider());
		device.data = { ...device.data, settings: { ...device.data.settings, locale: 'de' } };
		await device.write('a.md', '---\nprivate: true\n---\n');
		await device.write('b.md', 'b');
		expect((await device.sync()).message).toBe('posido/vault synchronisiert (1 gesendet, 0 empfangen, 0 zusammengeführt).');
		expect((await device.plan()).plan.operations.find((op) => op.path === 'a.md')?.reason).toBe(
			'Durch Frontmatter "private: true" ausgeschlossen',
		);
		const placeholders = (text: string) => (text.match(/\{\{\w+\}\}/g) ?? []).sort();
		for (const key of Object.keys(en) as Array<keyof typeof en>) {
			expect(placeholders(de[key]), key).toEqual(placeholders(en[key]));
		}
	});

	it('reports a backup that could not be restored', async () => {
		const device = new Device(makeMapping(), new MockProvider());
		await device.vault.writeBinary('_gitweave-backups/run/manifest.json', utf8ToBytes('{"layoutVersion":2}'));
		await device.vault.writeBinary('_gitweave-backups/run/files/a.md', utf8ToBytes('before'));
		device.data = {
			...device.data,
			activeJournal: {
				...createJournalEntry({ runId: 'r', mappingId: 'map-1', targetId: 'tgt-1', baseCommitSha: null, plannedOperationCount: 1, nowIso: '' }),
				phase: 'applying_local',
				snapshotDir: '_gitweave-backups/run',
			},
		};
		device.vault.writeBinary = () => Promise.reject(new Error('file is locked'));
		const result = await device.engine.recoverPendingJournal();
		expect(result?.failure).toEqual({ message: 'file is locked', snapshotDir: '_gitweave-backups/run' });
	});

	it('does not call a pushed commit discarded', () => {
		let entry = createJournalEntry({ runId: 'r', mappingId: 'm', targetId: 't', baseCommitSha: null, plannedOperationCount: 1, nowIso: '' });
		entry = transitionJournal(entry, 'uploading_blobs', { nowIso: '' });
		entry = transitionJournal(entry, 'committing_remote', { nowIso: '', newCommitSha: 'c' });
		expect(recoverFromJournal(entry, '').action).toBe('keep-remote-commit');
	});
});

const storedState = (path: string) => ({
	targetId: 'tgt-1',
	lastCommitSha: 'c',
	lastSyncedAt: null,
	lastError: null,
	files: { [path]: { path, localBlobSha: 'x', remoteBlobSha: 'x', baseBlobSha: 'x', lastSyncedAt: '', encrypted: true } },
});
const stored = (deviceId: string | undefined, path: string) => {
	const base = createDefaultPersistedData();
	return {
		...base,
		settings: { ...base.settings, mappings: [makeMapping().mapping] },
		targetStates: { 'tgt-1': storedState(path) },
		...(deviceId ? { deviceId } : {}),
	};
};

const makePlugin = (persisted: GitWeavePersistedData, secrets = new Map<string, string>()) => {
	const notices: string[] = [];
	const plugin = Object.create(GitWeavePlugin.prototype) as GitWeavePlugin & Record<string, unknown>;
	Object.assign(plugin, {
		settings: persisted.settings,
		persisted,
		persistedSaveQueue: Promise.resolve(),
		syncQueue: Promise.resolve(),
		runningSyncs: 0,
		targetProblems: new Map(),
		askedAutomatically: new Map(),
		activeTargetModals: new Map(),
		dialogBranchModes: new Map(),
		conflictDialogsBelow: new WeakMap(),
		isUnloaded: false,
		saveData: () => Promise.resolve(),
		updateStatusBar: () => undefined,
		refreshOpenSourceControlViews: () => undefined,
		closeOrphanedTargetModals: () => undefined,
		tell: (message: string) => notices.push(message),
		app: {
			vault: { configDir: '.obsidian' },
			workspace: { layoutReady: false },
			secretStorage: {
				getSecret: (id: string) => secrets.get(id) ?? null,
				setSecret: (id: string, value: string) => secrets.set(id, value),
			},
		},
	});
	return { plugin, notices, secrets };
};

describe('final review: devices, accounts and startup', () => {
	it('keeps the sync state of each device apart when data.json is shared', () => {
		const onB = healPersistedData(stored('A', 'from-a.md'), undefined, 'B');
		expect(onB.targetStates).toEqual({});
		expect(Object.keys(onB.otherDevices ?? {})).toEqual(['A']);
		const afterB = { ...onB, targetStates: { 'tgt-1': storedState('from-b.md') } };
		const backOnA = healPersistedData(JSON.parse(JSON.stringify(afterB)), undefined, 'A');
		expect(Object.keys(backOnA.targetStates['tgt-1']?.files ?? {})).toEqual(['from-a.md']);
		expect(Object.keys(backOnA.otherDevices?.B?.targetStates['tgt-1']?.files ?? {})).toEqual(['from-b.md']);
		// Data written by 0.1.0 has no device ID and is adopted.
		expect(healPersistedData(stored(undefined, 'a.md'), undefined, 'A').targetStates['tgt-1']).toBeDefined();
	});

	it('takes over settings changed by a sync service but keeps its own sync state', async () => {
		const { plugin } = makePlugin(stored('A', 'mine.md'));
		const incoming = stored('B', 'theirs.md');
		const second = makeMapping({ id: 'map-2', label: 'Added elsewhere' }, { id: 'tgt-2' }).mapping;
		Object.assign(plugin, {
			loadData: () =>
				Promise.resolve({ ...incoming, settings: { ...incoming.settings, mappings: [...incoming.settings.mappings, second] } }),
		});
		await plugin.onExternalSettingsChange();
		expect(plugin.settings.mappings.map((m) => m.label)).toEqual(['Notes', 'Added elsewhere']);
		const persisted = (plugin as unknown as { persisted: GitWeavePersistedData }).persisted;
		expect(Object.keys(persisted.targetStates['tgt-1']?.files ?? {})).toEqual(['mine.md']);
		expect(Object.keys(persisted.otherDevices ?? {})).toEqual(['B']);
	});

	it('does not sync before the vault is loaded', async () => {
		const { plugin, notices } = makePlugin(stored('A', 'a.md'));
		Object.assign(plugin, { engine: { executeSync: () => Promise.reject(new Error('must not run')) } });
		await plugin.syncAllEnabledMappings();
		expect(notices).toEqual([en.noticeVaultLoading]);
	});

	it('marks files for a new upload after the passphrase changed', async () => {
		const secrets = new Map([['gitweave-e2ee-map-1', 'old']]);
		const { plugin } = makePlugin(stored('A', 'a.md'), secrets);
		const mapping = { ...makeMapping().mapping, encryption: encrypted({ secretKeyId: 'gitweave-e2ee-map-1' }) };
		const flag = () =>
			(plugin as unknown as { persisted: GitWeavePersistedData }).persisted.targetStates['tgt-1']?.files['a.md']?.reencrypt;
		await plugin.saveMapping(mapping, 'old');
		expect(flag()).toBeUndefined();

		// A running sync still records files as encrypted with the old passphrase, so the change waits for it.
		let finishSync: () => void = () => undefined;
		Object.assign(plugin, { syncQueue: new Promise<void>((resolve) => (finishSync = resolve)) });
		const saving = plugin.saveMapping(mapping, 'new');
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(secrets.get('gitweave-e2ee-map-1')).toBe('old');
		finishSync();
		await saving;
		expect(flag()).toBe(true);
		expect(secrets.get('gitweave-e2ee-map-1')).toBe('new');
	});

	it('ties sync states to their folder, so a folder renamed on one device deletes nothing on another', async () => {
		const provider = new MockProvider();
		for (const name of ['a.md', 'b.md', 'c.md']) await provider.seedRemoteFile('main', name, name);
		const device = new Device(makeMapping(), provider);
		await device.sync();
		expect(device.state?.localFolder).toBe('Notes');
		// The other device renamed the folder; here only part of the renamed folder has arrived.
		device.configure({ localFolder: 'Docs' });
		const early = await device.sync();
		expect(early.status).toBe('aborted');
		expect(early.message).toContain('"Notes" to "Docs"');
		await device.vault.writeBinary('Docs/a.md', utf8ToBytes('a.md'));
		expect((await device.sync()).status).toBe('aborted');
		for (const path of Array.from(device.vault.files.keys())) if (path.startsWith('Notes/')) device.vault.files.delete(path);
		device.vault.folders.delete('Notes');
		expect((await device.plan()).plan.operations.some((op) => op.kind === 'push-delete')).toBe(false);
		expect((await device.sync()).status).toBe('synced');
		expect(remotePaths(provider)).toEqual(['a.md', 'b.md', 'c.md']);
		expect(device.vault.fileExists('Docs/b.md')).toBe(true);
		expect(device.state?.localFolder).toBe('Docs');

		// Renaming inside Obsidian moves the files too, so the state stays valid.
		const { plugin } = makePlugin(healPersistedData(stored('A', 'a.md'), undefined, 'A'));
		const rename = plugin as unknown as {
			updateSettingsWith: (update: unknown, renamed: { from: string; to: string }) => Promise<boolean>;
			persisted: GitWeavePersistedData;
		};
		expect(rename.persisted.targetStates['tgt-1']?.localFolder).toBe('Notes');
		const moved = makeMapping({ localFolder: 'Docs' }).mapping;
		await rename.updateSettingsWith(() => ({ mappings: [moved] }), { from: 'Notes', to: 'Docs' });
		expect(rename.persisted.targetStates['tgt-1']?.localFolder).toBe('Docs');

		// The mapping can name the new folder already, if another device renamed it first.
		const late = makePlugin(healPersistedData(stored('A', 'a.md'), undefined, 'A')).plugin as unknown as typeof rename;
		late.persisted = { ...late.persisted, settings: { ...late.persisted.settings, mappings: [moved] } };
		Object.assign(late, { settings: late.persisted.settings });
		expect(await late.updateSettingsWith(() => null, { from: 'Other', to: 'Docs' })).toBe(false);
		expect(await late.updateSettingsWith(() => null, { from: 'Notes', to: 'Docs' })).toBe(true);
		expect(late.persisted.targetStates['tgt-1']?.localFolder).toBe('Docs');
		expect(Object.keys(late.persisted.targetStates['tgt-1']?.files ?? {})).toEqual(['a.md']);
	});

	it('answers recovery and secret scans before the vault is loaded instead of running them', async () => {
		const { plugin, notices } = makePlugin(stored('A', 'a.md'));
		Object.assign(plugin, { engine: { recoverPendingJournal: () => Promise.reject(new Error('must not run')) } });
		await plugin.recoverJournalFromView();
		await plugin.scanAllMappedFoldersForSecrets();
		expect(notices).toEqual([en.noticeVaultLoading, en.noticeVaultLoading]);
	});

	it('removes the token of a deleted account and deletes entries by ID', async () => {
		const account = (id: string): ProviderAccount => ({
			id,
			kind: 'github',
			label: id,
			apiBaseUrl: 'https://api.github.com',
			secretKeyId: `token-${id}`,
			allowInsecureLocalhost: false,
		});
		const base = stored('A', 'a.md');
		const { plugin, secrets } = makePlugin(
			{ ...base, settings: { ...base.settings, accounts: [account('one'), account('two')] } },
			new Map([['token-one', 'pat-1'], ['token-two', 'pat-2']]),
		);
		await Promise.all([plugin.deleteAccount('one'), plugin.deleteAccount('one')]);
		expect(plugin.settings.accounts.map((a) => a.id)).toEqual(['two']);
		expect(Object.fromEntries(secrets)).toEqual({ 'token-one': '', 'token-two': 'pat-2' });
	});

	it('does not call a running sync interrupted', () => {
		const journal = createJournalEntry({ runId: 'r', mappingId: 'm', targetId: 't', baseCommitSha: null, plannedOperationCount: 1, nowIso: '' });
		const { plugin } = makePlugin({ ...stored('A', 'a.md'), activeJournal: journal });
		expect(plugin.getActiveJournal()).toBe(journal);
		Object.assign(plugin, { runningSyncs: 1 });
		expect(plugin.getActiveJournal()).toBeNull();
	});
});

describe('final review: Markdown', () => {
	const options = { profile: 'github-commonmark' as const, noteRelativePath: 'posts/b.md', assetRemoteDir: 'assets' };
	const out = (text: string, extra: Partial<Parameters<typeof transformMarkdownOutbound>[1]> = {}) =>
		transformMarkdownOutbound(text, { ...options, ...extra }).content;

	it('strips comments in footnotes and after fence-like lines inside HTML', () => {
		const footnote = out('Text[^1].\n\n[^1]: First.\n\n    %% private remark %%\n    See [[posts/a]].\n');
		expect(footnote).not.toContain('private remark');
		expect(footnote).toContain('    See [a](a.md).');
		for (const html of ['<pre>\n~~~~ tank ~~~~\n</pre>', '<div>\n```\n</div>', '<!--\n```\n-->', '<b>\n~~~']) {
			const result = out(`${html}\n\n%% private remark %%\n\n[[posts/a]]\n`);
			expect(result, html).not.toContain('private remark');
			expect(result, html).toContain('[a](a.md)');
		}
		// Real code keeps its text.
		expect(out('```\n%% kept %%\n```\n')).toContain('%% kept %%');
		expect(out('para\n\n    %% kept %%\n')).toContain('%% kept %%');
	});

	it('resolves links the way Obsidian does', () => {
		const files = ['posts/a.md', 'index.md', 'img/x.png', 'posts/deep/Unique.md'];
		const resolveLink = (link: string): string | null =>
			files.find((f) => f === link || f === `${link}.md` || f.endsWith(`/${link}`) || f.endsWith(`/${link}.md`)) ?? null;
		expect(out('[[a]] [[Unique#Part]] ![[x.png]]\n', { resolveLink })).toBe(
			'[a](a.md) [Unique](deep/Unique.md#part) ![x.png](../img/x.png)\n',
		);
		expect(out('[[Blog/posts/a]] ![[Blog/img/x.png]]\n', { localFolder: 'Blog' })).toBe('[a](a.md) ![x.png](../img/x.png)\n');
		expect(out('[[../index]] [[./a]]\n')).toBe('[index](../index.md) [a](a.md)\n');
		expect(out('![[missing.png]]\n', { resolveLink })).toBe('![missing.png](../assets/missing.png)\n');
		const pushed = out('![[pic.png]]\n', { resolveLink: () => 'assets/pic.png' });
		expect(transformMarkdownInbound(pushed, { ...options, resolveLink: () => 'assets/pic.png' })).toBe('![[assets/pic.png]]\n');
	});

	it('keeps links stable that leave the mapping, are ambiguous, or sit in raw HTML', () => {
		expect(out('[[../../Wiki/x]] ![[../../Wiki/p.png]]\n')).toBe('[x](../../Wiki/x.md) ![p.png](../../Wiki/p.png)\n');
		const pushed = '![pic.png](../assets/pic.png)\n';
		const resolveLink = () => 'assets/pic.png';
		expect(transformMarkdownInbound(pushed, { ...options, resolveLink })).toBe('![[assets/pic.png]]\n');
		expect(transformMarkdownInbound(pushed, { ...options, resolveLink, localFolder: 'Blog' })).toBe('![[Blog/assets/pic.png]]\n');
		const html = '<pre>\nUse [[Note]] here\n\n    [[1, 2]]\n</pre>\n';
		expect(out(`${html}\n[[posts/a]]\n`)).toBe(`${html}\n[a](a.md)\n`);
		expect(out('[[config.yaml#Basic usage]]\n', { resolveLink: () => 'config.yaml.md' })).toBe(
			'[config.yaml](../config.yaml.md#basic-usage)\n',
		);
		expect(out('[[config.yaml#Basic usage]]\n', { resolveLink: () => 'config.yaml' })).toBe(
			'[config.yaml](../config.yaml#Basic%20usage)\n',
		);
	});

	it('leaves math alone and does not append .md to other documents', () => {
		expect(out('$[[x]]$ and $$[[y]]$$ but $5 [[posts/a]] or $6\n')).toBe('$[[x]]$ and $$[[y]]$$ but $5 [a](a.md) or $6\n');
		expect(out('[[posts/report.docx]] ![[doc.pdf #page=2]]\n')).toBe('[report.docx](report.docx) ![doc.pdf#page=2](../assets/doc.pdf#page=2)\n');
	});
});

describe('final review: issues, changelog, scanner and diff', () => {
	const issue = (overrides: Partial<RemoteIssue> = {}): RemoteIssue => ({
		number: 5,
		title: 'Bug',
		body: 'text',
		state: 'open',
		labels: [],
		url: 'https://github.com/posido/vault/issues/5',
		author: 'a',
		updatedAt: '',
		...overrides,
	});

	it('does not append the issue again when one marker is missing', () => {
		const note = formatIssueNoteMarkdown(issue(), 'posido/vault').replace('<!-- gitweave:issue-start -->\n', '');
		const once = mergeIssueNotePreservingUserContent(note, issue(), 'posido/vault');
		expect(mergeIssueNotePreservingUserContent(once, issue(), 'posido/vault')).toBe(once);
	});

	it('understands hand-edited states and never overwrites unknown ones', async () => {
		const parse = (value: string) => parseIssueFrontmatter(`---\ngitweave_issue: 5\nissue_state: ${value}\n---\n`);
		expect(parse('Closed')?.state).toBe('closed');
		expect(parse('closed # done')?.state).toBe('closed');
		expect(parse('"open"')?.state).toBe('open');
		expect(parse('later')).toMatchObject({ state: null, hasUnknownState: true });

		const { mapping, target } = makeMapping();
		const vault = new MemoryVault();
		const provider = new MockProvider();
		provider.issues.set(5, issue());
		await vault.ensureFolder('Notes');
		await syncRepositoryIssues({ vault, provider, mapping, target });
		const path = vault.listFilesUnder('Notes')[0]?.path ?? '';
		const edited = bytesToUtf8(await vault.readBinary(path)).replace('issue_state: open', 'issue_state: later');
		await vault.writeBinary(path, utf8ToBytes(edited));
		expect(await syncRepositoryIssues({ vault, provider, mapping, target })).toMatchObject({
			skipped: 0,
			unknownStatePaths: [path],
		});
		expect(bytesToUtf8(await vault.readBinary(path))).toBe(edited);
	});

	it('updates notes of issues closed on the host and reports refused changes', async () => {
		const { mapping, target } = makeMapping();
		const vault = new MemoryVault();
		const provider = new MockProvider();
		provider.issues.set(5, issue());
		await vault.ensureFolder('Notes');
		await syncRepositoryIssues({ vault, provider, mapping, target });
		const path = vault.listFilesUnder('Notes')[0]?.path ?? '';
		provider.issues.set(5, issue({ state: 'closed' }));
		await syncRepositoryIssues({ vault, provider, mapping, target });
		const closed = bytesToUtf8(await vault.readBinary(path));
		expect(closed).toContain('issue_state: closed');
		expect(closed).toContain('issue_remote_state: closed');

		await vault.writeBinary(path, utf8ToBytes(closed.replace('issue_state: closed', 'issue_state: open')));
		provider.updateIssueState = () => Promise.reject(new Error('403 Forbidden'));
		expect(await syncRepositoryIssues({ vault, provider, mapping, target })).toMatchObject({
			skipped: 1,
			failedStates: 1,
			firstStateError: '403 Forbidden',
		});
	});

	it('lists only files of the mapped folder and links names with # safely', () => {
		const note = buildVaultChangelogMarkdown({
			mappingLabel: 'L',
			localFolder: 'Notes',
			remotePath: 'vault',
			targetLabel: 'o/r@main',
			windowDays: 7,
			generatedIso: '2026-12-24T09:30:00.000Z',
			commits: [
				commitDetail('c1', {
					files: [
						{ path: 'vault/a.md', status: 'added' },
						{ path: 'website/index.md', status: 'added' },
						{ path: 'vault/C# basics.md', status: 'added' },
					],
				}),
			],
		});
		expect(note).toContain('[[Notes/a]]');
		expect(note).not.toContain('website');
		expect(note).not.toContain('[[Notes/C#');
	});

	it('finds a long web token across a scan window boundary', () => {
		const part = (length: number) => 'aB3dE6gH9jK2mN5p'.repeat(Math.ceil(length / 16)).slice(0, length);
		const token = `eyJ${part(40)}.eyJ${part(1300)}.${part(60)}`;
		for (const start of [15000, 15400, 16300]) {
			const found = scanForSecrets('a.json', `${'x '.repeat(start / 2)}"id_token":"${token}"${' '.repeat(20000)}`);
			expect(found.some((f) => f.ruleId === 'jwt-token'), String(start)).toBe(true);
		}
	});

	it('does not show a missing final newline as a removed line', () => {
		const diff = computeLineDiff('a\n', 'a\nb');
		expect([diff.additions, diff.deletions]).toEqual([1, 0]);
		expect(computeLineDiff('a\n', 'a').identical).toBe(false);
	});
});

describe('final review: providers', () => {
	const base = (apiBaseUrl: string, transport: (req: RequestUrlParam) => Promise<RequestUrlResponse>) => ({
		apiBaseUrl,
		token: 'tok',
		sleep: noSleep,
		transport,
	});

	it('bypasses HTTP caches when reading and rejects a bare # or ? in the base URL', async () => {
		const seen: Array<string | undefined> = [];
		const github = new GitHubProvider(
			base('https://api.github.com', (req) => {
				seen.push(req.headers?.['Cache-Control']);
				return Promise.resolve(jsonResponse(200, req.method === 'GET' ? [] : { number: 1, html_url: '', title: '', state: 'open' }));
			}),
		);
		await github.listFileHistory('o', 'r', 'main', 'a.md');
		await github.createIssue('o', 'r', { title: 't', body: '' });
		expect(seen).toEqual(['no-cache', undefined]);
		expect(() => validateApiBaseUrl('https://git.example.com/api/v1#')).toThrow(/fragments/);
		expect(() => validateApiBaseUrl('https://git.example.com/api/v1?')).toThrow(/query/);
	});

	it('shows an empty history for notes without commits', async () => {
		const answer = (status: number) => () => Promise.resolve(jsonResponse(status, { message: 'nope' }));
		const forgejoWith = (branchStatus: number) =>
			new ForgejoProvider(
				base('https://git.example.com/api/v1', (req) => answer(req.url.includes('/branches/') ? branchStatus : 404)()),
			);
		const github = new GitHubProvider(base('https://api.github.com', answer(409)));
		expect(await forgejoWith(200).listFileHistory('o', 'r', 'main', 'a.md')).toEqual([]);
		await expect(forgejoWith(404).listFileHistory('o', 'r', 'main', 'a.md')).rejects.toThrow(/404/);
		expect(await github.listFileHistory('o', 'r', 'main', 'a.md')).toEqual([]);
	});

	it('uses organization labels on Forgejo', async () => {
		let body: Record<string, unknown> = {};
		const forgejo = new ForgejoProvider(
			base('https://git.example.com/api/v1', (req) => {
				if (req.url.includes('/orgs/acme/labels')) return Promise.resolve(jsonResponse(200, [{ id: 9, name: 'bug' }]));
				if (req.url.includes('/labels')) return Promise.resolve(jsonResponse(200, [{ id: 3, name: 'docs' }]));
				body = parseJsonBody(req.body);
				return Promise.resolve(jsonResponse(201, { number: 1, title: 't', state: 'open', html_url: '' }));
			}),
		);
		await forgejo.createIssue('acme', 'r', { title: 't', body: '', labels: ['Bug', 'docs'] });
		expect(body.labels).toEqual([9, 3]);

		const withoutOrgScope = new ForgejoProvider(
			base('https://git.example.com/api/v1', (req) =>
				Promise.resolve(req.url.includes('/orgs/') ? jsonResponse(403, {}) : jsonResponse(200, [])),
			),
		);
		await expect(withoutOrgScope.createIssue('acme', 'r', { title: 't', body: '', labels: ['bug'] })).rejects.toThrow(
			/organization: read/,
		);
	});

	it('reads single issues and treats missing ones as gone', async () => {
		const respond = (status: number) => () =>
			Promise.resolve(jsonResponse(status, { number: 5, iid: 5, title: 't', state: 'closed', html_url: '', web_url: '' }));
		const providers = (status: number) => [
			new GitHubProvider(base('https://api.github.com', respond(status))),
			new GitLabProvider(base('https://gitlab.com/api/v4', respond(status))),
			new ForgejoProvider(base('https://git.example.com/api/v1', respond(status))),
		];
		for (const provider of providers(200)) {
			expect(await provider.getIssue('o', 'r', 5)).toMatchObject({ number: 5, state: 'closed' });
		}
		for (const provider of providers(404)) {
			expect(await provider.getIssue('o', 'r', 5)).toBeNull();
		}
	});

	it('reads GitLab namespaces directly and trusts signatures GitLab made itself', async () => {
		const urls: string[] = [];
		const gitlab = new GitLabProvider(
			base('https://gitlab.com/api/v4', (req) => {
				urls.push(req.url);
				if (req.url.endsWith('/user')) return Promise.resolve(jsonResponse(200, { username: 'me' }));
				if (req.url.endsWith('/namespaces/dev')) return Promise.resolve(jsonResponse(200, { id: 7, path: 'dev', full_path: 'dev' }));
				if (req.url.endsWith('/signature')) return Promise.resolve(jsonResponse(200, { verification_status: 'verified_system' }));
				if (req.url.includes('/repository/commits?')) return Promise.resolve(jsonResponse(200, [{ id: 'c1', title: 't' }]));
				return Promise.resolve(
					jsonResponse(201, { path: 'n', path_with_namespace: 'dev/n', visibility: 'private', namespace: { full_path: 'dev' } }),
				);
			}),
		);
		expect((await gitlab.createRepository({ name: 'n', owner: 'dev' })).owner).toBe('dev');
		expect(urls.some((u) => u.includes('search='))).toBe(false);
		expect((await gitlab.listFileHistory('o', 'r', 'main', 'a.md'))[0]?.verified).toBe(true);
	});
});

describe('final review, round 2: encryption changes on several devices', () => {
	/** Two devices that share one encrypted repository. */
	const twoDevices = async (encryptFirst: boolean) => {
		const provider = new MockProvider();
		const make = () => new Device(makeMapping(encryptFirst ? { encryption: encrypted() } : {}), provider);
		const a = make();
		const b = make();
		await a.write('note.md', 'v1');
		await a.write('gone.md', 'delete me');
		await a.write('private.md', 'shared\n\n%%private\nmine\n%%\n');
		await a.sync();
		await b.sync();
		await b.write('private.md', 'shared\n\n%%private\nonly on b\n%%\n');
		return { provider, a, b };
	};
	const changePassphrase = (device: Device): void => {
		const state = device.state!;
		device.passphrase = 'new passphrase';
		const files = Object.fromEntries(Object.entries(state.files).map(([path, file]) => [path, { ...file, reencrypt: true }]));
		device.data = { ...device.data, targetStates: { 'tgt-1': { ...state, files } } };
	};
	const editOnA = async (a: Device): Promise<void> => {
		await a.write('note.md', 'v2 from a');
		await a.write('private.md', 'shared and extended\n\n%%private\nmine\n%%\n');
		await a.vault.trashFile('Notes/gone.md');
		expect((await a.sync()).status).toBe('synced');
	};
	const expectCleanPull = async (provider: MockProvider, b: Device): Promise<void> => {
		const commits = provider.commitCalls.length;
		const result = await b.sync();
		expect(result.conflicts).toEqual([]);
		expect(result.status).toBe('synced');
		expect(await b.read('note.md')).toBe('v2 from a');
		expect(await b.read('private.md')).toBe('shared and extended\n\n%%private\nonly on b\n%%\n');
		expect(b.vault.fileExists('Notes/gone.md')).toBe(false);
		expect(provider.commitCalls).toHaveLength(commits);
		expect((await b.sync()).status).toBe('noop');
	};

	it('pulls cleanly when encryption is turned on, or off, on the second device later', async () => {
		const { provider, a, b } = await twoDevices(false);
		a.configure({ encryption: encrypted() });
		await editOnA(a);
		b.configure({ encryption: encrypted() });
		await expectCleanPull(provider, b);

		const off = await twoDevices(true);
		off.a.configure({ encryption: { ...DEFAULT_ENCRYPTION, secretKeyId: 'k' } });
		await editOnA(off.a);
		expect(remoteText(off.provider, 'note.md')).toBe('v2 from a');
		off.b.configure({ encryption: { ...DEFAULT_ENCRYPTION, secretKeyId: 'k' } });
		await expectCleanPull(off.provider, off.b);
	});

	it('pulls cleanly when the new passphrase is entered on the second device later', async () => {
		const { provider, a, b } = await twoDevices(true);
		changePassphrase(a);
		await editOnA(a);
		for (const { bytes } of provider.branches.get('main')?.files.values() ?? []) {
			expect(isEncryptedEnvelope(bytes)).toBe(true);
		}
		expect(Object.values(a.state?.files ?? {}).some((file) => file.reencrypt)).toBe(false);
		changePassphrase(b);
		await expectCleanPull(provider, b);
	});

	it('takes over a plaintext edit made before the other device knew about the encryption', async () => {
		for (const alsoEditedLocally of [false, true]) {
			const { provider, a, b } = await twoDevices(false);
			a.configure({ encryption: encrypted() });
			await b.write('note.md', 'v1\nb');
			await b.sync();
			if (alsoEditedLocally) await a.write('note.md', 'a\nv1');
			const first = await a.sync();
			expect(first.status, first.message).toBe('synced');
			await a.sync();
			expect(await a.read('note.md')).toBe(alsoEditedLocally ? 'a\nv1\nb' : 'v1\nb');
			for (const [path, { bytes }] of provider.branches.get('main')?.files ?? []) {
				expect(isEncryptedEnvelope(bytes), path).toBe(true);
			}
			expect((await a.sync()).status).toBe('noop');
		}
	});

	it('finds a wrong passphrase behind plaintext files and is not fooled by one renamed file', async () => {
		const { provider, a } = await twoDevices(true);
		for (let i = 0; i < 6; i += 1) await provider.seedRemoteFile('main', `LICENSE-${i}`, 'x', 'remote-9');
		const typo = new Device(makeMapping({ encryption: encrypted() }), provider);
		typo.passphrase = 'typo';
		await typo.write('mine.md', 'mine');
		const commits = provider.commitCalls.length;
		expect((await typo.sync()).message).toContain('wrong passphrase');
		expect(provider.commitCalls).toHaveLength(commits);

		const files = provider.branches.get('main')!.files;
		files.set('renamed.md', files.get('note.md')!);
		files.delete('note.md');
		const pusher = new Device(makeMapping({ encryption: encrypted(), direction: 'push-only' }), provider);
		await pusher.write('mine.md', 'mine');
		expect((await pusher.sync()).status).toBe('synced');
		expect(a.passphrase).toBe(pusher.passphrase);
	});

	it('shows old revisions and previews without advice that would decrypt the repository', async () => {
		const { provider, a } = await twoDevices(true);
		provider.readFileAtCommit = () => Promise.resolve(utf8ToBytes('before encryption'));
		expect(await a.engine.readNoteRevisionText(a.pair.mapping, a.pair.target, 'c', 'note.md')).toBe('before encryption');
		const blob = provider.branches.get('main')!.files.get('note.md')!.bytes;
		provider.readFileAtCommit = () => Promise.resolve(blob);
		a.configure({ encryption: { ...DEFAULT_ENCRYPTION, secretKeyId: 'k' } });
		await expect(a.engine.readNoteRevisionText(a.pair.mapping, a.pair.target, 'c', 'note.md')).rejects.toThrow(
			'This version cannot be decrypted',
		);
		const ctx = await a.plan();
		const op = ctx.plan.operations.find((item) => item.path === 'note.md')!;
		expect(op.kind).toBe('push-update');
		await expect(a.engine.previewOperationDiff(a.pair.mapping, a.pair.target, ctx, op)).rejects.toThrow(
			'stored with other encryption settings',
		);
	});

	it('announces files it skipped because of their encryption once', async () => {
		const { provider } = await twoDevices(true);
		const plain = new Device(makeMapping(), provider);
		await plain.write('note.md', 'v1');
		await plain.write('gone.md', 'delete me');
		await plain.write('private.md', 'shared');
		const commits = provider.commitCalls.length;
		const first = await plain.sync();
		expect(first.status).toBe('synced');
		expect(first.message).toContain('Skipped 3 remote file(s)');
		expect(plain.data.recentLogs.at(-1)?.message).toContain('Skipped 3 remote file(s)');
		expect((await plain.sync()).status).toBe('noop');
		expect(provider.commitCalls).toHaveLength(commits);
	});
});

describe('final review, round 2: links and unchanged notes', () => {
	const linked = (overrides: Partial<FolderMapping> = {}) => {
		const provider = new MockProvider();
		const device: Device = new Device(makeMapping({ transformProfile: 'github-commonmark', ...overrides }), provider, {
			resolveLinkpath: (link, source) => {
				const paths = Array.from(device.vault.files.keys());
				const dir = source.slice(0, source.lastIndexOf('/') + 1);
				const names = [link, `${link}.md`];
				return (
					paths.find((path) => names.some((name) => path === dir + name)) ??
					paths.find((path) => names.some((name) => path === name || path.endsWith(`/${name}`))) ??
					null
				);
			},
		});
		return { provider, device };
	};

	it('does not upload or question a note only because its links render differently now', async () => {
		for (const direction of ['bidirectional', 'pull-only'] as const) {
			const { provider, device } = linked({ direction });
			await provider.seedRemoteFile('main', 'a.md', 'see [[Unique]]\n');
			expect((await device.sync()).status).toBe('synced');
			const commits = provider.commitCalls.length;
			await device.vault.writeBinary('Notes/deep/Unique.md', utf8ToBytes('target'));
			const { operations } = (await device.plan()).plan;
			expect(operations.find((op) => op.path === 'a.md')?.kind, direction).toBe('unchanged');
			await device.sync();
			expect(provider.commitCalls.slice(commits).flatMap((c) => c.changes.map((change) => change.path))).not.toContain('a.md');
		}
		// An edited note is rendered with the current links.
		const { provider, device } = linked();
		await device.write('a.md', 'see [[Unique]]\n');
		await device.write('deep/Unique.md', 'target');
		await device.sync();
		expect(remoteText(provider, 'a.md')).toBe('see [Unique](deep/Unique.md)\n');
	});

	it('refreshes baselines from older versions of a pull-only mapping without a conflict', async () => {
		const { provider, device } = linked({ direction: 'pull-only' });
		await provider.seedRemoteFile('main', 'a.md', 'see [[Unique]]\n');
		await device.sync();
		const file = device.state!.files['a.md']!;
		device.data = {
			...device.data,
			targetStates: { 'tgt-1': { ...device.state!, files: { 'a.md': { ...file, localRawKey: undefined, localBlobSha: 'old rendering' } } } },
		};
		const result = await device.sync();
		expect(result.conflicts).toEqual([]);
		expect(result.status).toBe('noop');
		expect(device.state?.files['a.md']?.localRawKey).toBe(file.localRawKey);
	});

	it('never links to backups or excluded notes', async () => {
		const { provider, device } = linked();
		await device.vault.writeBinary('Notes/_gitweave-backups/run/files/posts/a.md', utf8ToBytes('old'));
		await device.write('Health/Private/Diagnosis.md', '---\nprivate: true\n---\nx');
		await device.write('ignored/Plan.md', 'x');
		await device.write('gitweave.ignore', 'ignored/\n');
		await device.write('b.md', '[[a]] [[Diagnosis]] [[Plan]]\n');
		await device.sync();
		expect(remoteText(provider, 'b.md')).toBe('[a](a.md) [Diagnosis](Diagnosis.md) [Plan](Plan.md)\n');
	});

	it('uploads again when the render settings change', async () => {
		const { provider, device } = linked({ transformProfile: 'none' });
		await device.write('a.md', '[[b]]\n');
		await device.write('b.md', 'b');
		await device.sync();
		device.configure({ transformProfile: 'github-commonmark' });
		await device.sync();
		expect(remoteText(provider, 'a.md')).toBe('[b](b.md)\n');
	});
});

describe('final review, round 2: smaller fixes', () => {
	it('applies ignore rules level by level like git', () => {
		const included = (path: string, rules: string[]): boolean => !isPathExcluded(path, rules);
		const manual = ['/*', '!/foo', '/foo/*', '!/foo/bar'];
		expect(['foo/bar/x.md', 'foo/bar/deep/y.md'].every((path) => included(path, manual))).toBe(true);
		expect(['foo/a.md', 'other/a.md', 'a.md'].some((path) => included(path, manual))).toBe(false);
		expect(included('Public/a.md', ['/*', '!/Public'])).toBe(true);
		const journal = ['Journal/*', '!Journal', '!Journal/public.md'];
		expect(included('Journal/diary.md', journal)).toBe(false);
		expect(included('Journal/public.md', journal)).toBe(true);
		expect(included('Private/public.md', ['Private/', '!Private/public.md'])).toBe(true);
		expect(included('docs/a.md', ['docs/**', '!docs/'])).toBe(false);
	});

	it('rolls back a rename in case on file systems that ignore case', async () => {
		class CaseInsensitiveVault extends MemoryVault {
			override writeBinary(filePath: string, data: Uint8Array): Promise<void> {
				const clash = Array.from(this.files.keys()).some(
					(path) => path !== filePath && path.toLowerCase() === filePath.toLowerCase(),
				);
				return clash ? Promise.reject(new Error('File already exists.')) : super.writeBinary(filePath, data);
			}
		}
		const provider = new MockProvider();
		const device = new Device(makeMapping(), provider);
		Object.assign(device, { vault: new CaseInsensitiveVault() });
		Object.assign((device.engine as unknown as { deps: SyncEngineDependencies }).deps, { vault: device.vault });
		await device.vault.ensureFolder('Notes');
		await device.write('todo.md', 'one');
		await device.write('z.md', 'z');
		await device.sync();
		provider.branches.get('main')!.files.delete('todo.md');
		await provider.seedRemoteFile('main', 'Todo.md', 'two', 'remote-2');
		const broken = await provider.seedRemoteFile('main', 'z.md', 'z2', 'remote-2');
		provider.blobs.delete(broken);
		const result = await device.sync();
		expect(result.status).toBe('error');
		expect(result.message).not.toContain('rollback failed');
		expect(await device.read('todo.md')).toBe('one');
		expect(device.vault.fileExists('Notes/Todo.md')).toBe(false);
	});

	it('withholds a rename in case if the old note has private text', async () => {
		const provider = new MockProvider();
		const device = new Device(makeMapping(), provider);
		await device.write('todo.md', 'one\n\n%%private\nmine\n%%\n');
		await device.sync();
		provider.branches.get('main')!.files.delete('todo.md');
		await provider.seedRemoteFile('main', 'Todo.md', 'two', 'remote-2');
		expect((await device.sync()).conflicts).toEqual([]);
		expect(await device.read('todo.md')).toContain('mine');
		expect(device.vault.fileExists('Notes/Todo.md')).toBe(false);
	});

	it('keeps CRLF when a conflict is resolved by hand', async () => {
		const provider = new MockProvider();
		const device = new Device(makeMapping(), provider);
		await device.write('a.md', 'one\r\ntwo\r\n');
		await device.sync();
		await device.write('a.md', 'local\r\ntwo\r\n');
		await provider.seedRemoteFile('main', 'a.md', 'remote\r\ntwo\r\n', 'remote-2');
		expect((await device.sync()).conflicts).toEqual(['a.md']);
		await device.sync({ resolvedConflicts: { 'a.md': { kind: 'custom-text', text: 'local\r\nremote\ntwo\n' } } });
		expect(await device.read('a.md')).toBe('local\r\nremote\r\ntwo\r\n');
		expect(remoteText(provider, 'a.md')).toBe('local\r\nremote\r\ntwo\r\n');
	});

	it('claims an earlier upload only for notes it uploaded', async () => {
		const provider = new MockProvider();
		await provider.seedRemoteFile('main', 'a.md', 'from a colleague');
		const device = new Device(makeMapping(), provider);
		await device.write('a.md', '---\nprivate: true\n---\nmine');
		await device.write('b.md', 'b');
		await device.sync();
		await device.write('b.md', '---\nprivate: true\n---\nb');
		const reasonOf = async (path: string) => (await device.plan()).plan.operations.find((op) => op.path === path)?.reason;
		expect(await reasonOf('a.md')).toContain('A file with this name exists in the remote repository');
		expect(await reasonOf('b.md')).toContain('also exists in the remote repository');
	});

	it('writes changelogs with the local date, lists moved-out notes and keeps the old report if the branch is gone', async () => {
		const markdown = buildVaultChangelogMarkdown({
			mappingLabel: 'L',
			localFolder: 'Notes',
			remotePath: 'vault',
			targetLabel: 'o/r@main',
			windowDays: 7,
			generatedIso: '2026-12-24T23:30:00Z',
			dateStamp: '2026-12-25',
			commits: [
				commitDetail('c', { files: [{ path: 'archive/old.md', previousPath: 'vault/old.md', status: 'renamed' }] }),
			],
		});
		expect(markdown).toContain('2026-12-25');
		expect(markdown).toContain('- `vault/old.md`');

		const provider = new MockProvider();
		const vault = new MemoryVault();
		const { mapping, target } = makeMapping();
		const now = new Date(2026, 11, 25, 0, 30);
		const { filePath } = await generateVaultChangelogNote({ vault, provider, mapping, target, windowDays: 7, now });
		expect(filePath).toContain('changelog-2026-12-25-');
		const writes = vault.writeCount;
		provider.branches.clear();
		await expect(
			generateVaultChangelogNote({ vault, provider, mapping, target, windowDays: 7, now, locale: 'en' }),
		).rejects.toThrow('No changelog was written');
		expect(vault.writeCount).toBe(writes);
	});

	it('shows a removed blank line', () => {
		expect(computeLineDiff('\n', 'x')).toMatchObject({ additions: 1, deletions: 1 });
		expect(computeLineDiff('', 'x')).toMatchObject({ additions: 1, deletions: 0 });
		expect(computeLineDiff('a\n', 'a\nb')).toMatchObject({ additions: 1, deletions: 0 });
	});
});

describe('final review, round 3', () => {
	const rateLimited = () => new ForgeHttpError(403, '/git/blobs', 'The host\'s request limit is reached (HTTP 403).', true);

	it('lets a new passphrase wait for a running sync without holding back or undoing other changes', async () => {
		const secrets = new Map([['gitweave-e2ee-map-1', 'old']]);
		const { plugin, notices } = makePlugin(stored('A', 'a.md'), secrets);
		const mapping = { ...makeMapping().mapping, encryption: encrypted({ secretKeyId: 'gitweave-e2ee-map-1' }) };
		let finishSync: () => void = () => undefined;
		const running = new Promise<void>((resolve) => (finishSync = resolve));
		Object.assign(plugin, { syncQueue: running, runningSyncs: 1 });
		await plugin.saveMapping({ ...mapping, label: 'Renamed' }, 'new');
		expect(plugin.settings.mappings[0]?.label).toBe('Renamed');
		expect(notices).toEqual([en.noticePassphraseWaiting]);
		expect(secrets.get('gitweave-e2ee-map-1')).toBe('old');
		await plugin.deleteMapping('map-1');
		finishSync();
		await (plugin as unknown as { syncQueue: Promise<void> }).syncQueue;
		expect(plugin.settings.mappings).toEqual([]);
		// Neither the old nor the waiting passphrase of a deleted mapping stays behind.
		expect(Array.from(secrets.values()).filter(Boolean)).toEqual([]);
	});

	it('does not write a dialog back over settings that changed meanwhile', async () => {
		const { plugin } = makePlugin(stored('A', 'a.md'));
		const opened = plugin.settings.mappings[0]!;
		await plugin.saveMapping({ ...opened, label: 'First' }, '', opened);
		await expect(plugin.saveMapping({ ...opened, label: 'Second' }, '', opened)).rejects.toThrow(en.mappingChangedMeanwhile);
		expect(plugin.settings.mappings[0]?.label).toBe('First');
	});

	it('keeps showing a failed target after another one succeeded', () => {
		const { plugin } = makePlugin(stored('A', 'a.md'));
		const shown: string[] = [];
		Object.assign(plugin, { updateStatusBar: (status: string) => shown.push(status) });
		const show = (id: string, result: string) =>
			(plugin as unknown as { showTargetResult: (id: string, result: string) => void }).showTargetResult(id, result);
		show('tgt-1', 'error');
		show('tgt-2', 'synced');
		show('tgt-1', 'synced');
		expect(shown).toEqual(['error', 'error', 'synced']);
	});

	it('lists a secret once when mappings overlap', async () => {
		const base = stored('A', 'a.md');
		const all = makeMapping({ id: 'map-2', localFolder: '' }, { id: 'tgt-2' }).mapping;
		const { plugin, notices } = makePlugin({ ...base, settings: { ...base.settings, mappings: [...base.settings.mappings, all] } });
		const vault = new MemoryVault();
		await vault.writeBinary('Notes/a.md', utf8ToBytes(`token ghp_${'a1B2'.repeat(9)}\n`));
		Object.assign(plugin, { vaultAdapter: vault });
		(plugin.app as unknown as { workspace: { layoutReady: boolean } }).workspace.layoutReady = true;
		await plugin.scanAllMappedFoldersForSecrets();
		expect(notices).toEqual([en.secretScanFound.replace('{{count}}', '1')]);

		// It counts as always allowed only once no mapping stops at it any more.
		const marks: unknown[] = [];
		const open = vi.spyOn(Modal.prototype, 'open').mockImplementation(function (this: Modal) {
			const { findings } = (this as unknown as { opts: { findings: { isAlwaysAllowed?: boolean }[] } }).opts;
			marks.push(...findings.map((finding) => finding.isAlwaysAllowed));
		});
		const allow = (targetId: string, path: string) =>
			approveSecrets(
				plugin.app.secretStorage,
				targetId,
				false,
				scanForSecrets(path, `token ghp_${'a1B2'.repeat(9)}\n`).flatMap((finding) => finding.approvalKey ?? []),
			);
		try {
			allow('tgt-2', 'Notes/a.md');
			await plugin.scanAllMappedFoldersForSecrets();
			allow('tgt-1', 'a.md');
			await plugin.scanAllMappedFoldersForSecrets();
		} finally {
			open.mockRestore();
		}
		expect(marks).toEqual([false, true]);
	});

	it('keeps its baselines when the folder is renamed while a sync looks for changes', async () => {
		const provider = new MockProvider();
		const device = new Device(makeMapping(), provider);
		await device.write('a.md', 'a');
		await device.sync();
		const readTree = provider.getBranchHeadTree.bind(provider);
		provider.getBranchHeadTree = (owner, repo, branch) => {
			provider.getBranchHeadTree = readTree;
			device.data = {
				...device.data,
				settings: { ...device.data.settings, mappings: [{ ...device.pair.mapping, localFolder: 'Docs' }] },
				targetStates: { 'tgt-1': { ...device.state!, localFolder: 'Docs' } },
			};
			return readTree(owner, repo, branch);
		};
		await provider.seedRemoteFile('main', 'a.md', 'a', 'remote-2');
		await device.sync();
		expect(device.state?.localFolder).toBe('Docs');
		expect(Object.keys(device.state?.files ?? {})).toEqual(['a.md']);

		// A save prepared before the rename must not bring the old folder back either.
		const { plugin } = makePlugin(healPersistedData(stored('A', 'a.md'), undefined, 'A'));
		const keep = (plugin as unknown as { keepRenamedFolders: (s: GitWeavePersistedData['targetStates']) => GitWeavePersistedData['targetStates'] });
		expect(keep.keepRenamedFolders({ 'tgt-1': { ...storedState('a.md'), localFolder: 'Old' } })['tgt-1']?.localFolder).toBe('Notes');
	});

	it('notices that another device changed the passphrase before it uploads with the old one', async () => {
		const provider = new MockProvider();
		const make = () => new Device(makeMapping({ encryption: encrypted() }), provider);
		const a = make();
		const b = make();
		await a.write('a.md', 'a');
		await a.sync();
		await b.sync();
		await b.write('b.md', 'b');
		expect((await b.sync()).status).toBe('synced');
		await a.sync();
		a.passphrase = 'new passphrase';
		const files = Object.fromEntries(Object.entries(a.state!.files).map(([path, file]) => [path, { ...file, reencrypt: true }]));
		a.data = { ...a.data, targetStates: { 'tgt-1': { ...a.state!, files } } };
		expect((await a.sync()).status).toBe('synced');

		await b.write('new.md', 'new');
		const commits = provider.commitCalls.length;
		expect((await b.sync()).message).toContain('enter the new one here');
		expect(provider.commitCalls).toHaveLength(commits);
	});

	it('checks the passphrase against files on an open draft branch', async () => {
		const provider = new MockProvider();
		const make = () => new Device(makeMapping({ encryption: encrypted() }, { branchMode: 'pull-request' }), provider);
		await provider.seedRemoteFile('main', 'README.md', 'plain');
		const a = make();
		await a.write('a.md', 'a');
		expect((await a.sync()).status).toBe('synced');
		const typo = make();
		typo.passphrase = 'typo';
		await typo.write('b.md', 'b');
		const commits = provider.commitCalls.length;
		expect((await typo.sync()).message).toContain('wrong passphrase');
		expect(provider.commitCalls).toHaveLength(commits);
	});

	it('encrypts a merged draft again after a passphrase change without blocking later uploads', async () => {
		const provider = new MockProvider();
		await provider.seedRemoteFile('main', 'README.md', 'plain');
		const device = new Device(makeMapping({ encryption: encrypted() }, { branchMode: 'pull-request' }), provider);
		await device.write('x.md', 'x');
		await device.sync();
		const draft = 'gitweave/sync-notes';
		const entry = device.state!.draftBranches![draft]!['x.md']!;
		device.passphrase = 'new passphrase';
		device.data = {
			...device.data,
			targetStates: {
				'tgt-1': {
					...device.state!,
					draftBranches: { [draft]: { 'x.md': { ...entry, localPlainSha: 'passphrase-changed', localRawKey: undefined } } },
				},
			},
		};
		provider.branches.set('main', { commitSha: 'merged', files: new Map(provider.branches.get(draft)!.files) });
		provider.branches.delete(draft);
		const first = await device.sync();
		expect(first.status, first.message).toBe('synced');
		await device.write('y.md', 'y');
		const second = await device.sync();
		expect(second.status, second.message).toBe('synced');
	});

	it('follows the host in pull-only mappings when nobody edited the note here', async () => {
		const provider = new MockProvider();
		const device = new Device(makeMapping({ direction: 'pull-only', transformProfile: 'github-commonmark' }), provider);
		await provider.seedRemoteFile('main', 'a.md', 'see [[Unique]]\n\nold\n');
		await provider.seedRemoteFile('main', 'gone.md', 'see [[Unique]]\n');
		await device.sync();
		await provider.seedRemoteFile('main', 'a.md', 'see [[Unique]]\n\nnew\n', 'remote-2');
		provider.branches.get('main')!.files.delete('gone.md');
		const result = await device.sync();
		expect(result.conflicts).toEqual([]);
		expect(result.status).toBe('synced');
		expect(await device.read('a.md')).toBe('see [[Unique]]\n\nnew\n');
		expect(device.vault.fileExists('Notes/gone.md')).toBe(false);
		expect((await device.sync()).status).toBe('noop');
	});

	it('leaves a file alone that was renamed only in case on the host of a push-only mapping', async () => {
		const provider = new MockProvider();
		const device = new Device(makeMapping({ direction: 'push-only' }), provider);
		await device.write('todo.md', 'one');
		await device.sync();
		const files = provider.branches.get('main')!.files;
		files.set('Todo.md', files.get('todo.md')!);
		files.delete('todo.md');
		await device.sync();
		expect(remotePaths(provider)).toEqual(['Todo.md']);
	});

	it('explains a plaintext file of a new repository in the preview without a security alarm', async () => {
		const provider = new MockProvider();
		await provider.seedRemoteFile('main', 'README.md', 'plain');
		const device = new Device(makeMapping({ encryption: encrypted() }), provider);
		const ctx = await device.plan();
		const op = ctx.plan.operations.find((item) => item.path === 'README.md')!;
		await expect(device.engine.previewOperationDiff(device.pair.mapping, device.pair.target, ctx, op)).rejects.toThrow(
			en.planRemotePlaintext,
		);
	});

	it('warns about uploaded notes that a changed privacy setting excludes', async () => {
		const provider = new MockProvider();
		const device = new Device(makeMapping(), provider);
		await device.write('a.md', 'a');
		await device.sync();
		device.configure({ privacyGate: { ...DEFAULT_PRIVACY_GATE, requirePublishFrontmatter: true } });
		const op = (await device.plan()).plan.operations.find((item) => item.path === 'a.md');
		expect(op?.kind).toBe('excluded-by-gate');
		expect(op?.reason).toContain('also exists in the remote repository');
		expect((await device.sync()).status).toBe('noop');
		expect(remotePaths(provider)).toEqual(['a.md']);
	});

	it('does not download files above the size limit', async () => {
		const provider = new MockProvider();
		await provider.seedRemoteFile('main', 'video.mp4', 'x'.repeat(1_100_000));
		await provider.seedRemoteFile('main', 'a.md', 'a');
		const device = new Device(makeMapping(), provider);
		device.data = { ...device.data, settings: { ...device.data.settings, maxFileSizeMb: 1 } };
		await device.sync();
		expect(device.vault.fileExists('Notes/a.md')).toBe(true);
		expect(device.vault.fileExists('Notes/video.mp4')).toBe(false);
		expect((await device.plan()).plan.operations.find((op) => op.path === 'video.mp4')?.reason).toBe(en.planRemoteTooLarge);
	});

	it('keeps downloaded files when the request limit is reached and continues with the next sync', async () => {
		const provider = new MockProvider();
		const names = ['a.md', 'b.md', 'c.md', 'd.md'];
		for (const name of names) await provider.seedRemoteFile('main', name, name);
		const device = new Device(makeMapping(), provider);
		const readBlob = provider.readBlob.bind(provider);
		let reads = 0;
		provider.readBlob = (owner, repo, sha) => {
			reads += 1;
			return reads > 2 ? Promise.reject(rateLimited()) : readBlob(owner, repo, sha);
		};
		const first = await device.sync();
		expect(first.status).toBe('synced');
		expect(first.message).toContain('2 file(s) are still missing');
		expect(reads).toBe(3);
		expect(device.vault.trashed).toEqual([]);
		provider.readBlob = readBlob;
		expect((await device.sync()).appliedPulls).toBe(2);
		for (const name of names) expect(await device.read(name)).toBe(name);
		expect(provider.commitCalls).toHaveLength(0);
	});

	it('opens excluded folders only for rules that name a path inside them', () => {
		expect(isPathExcluded('Private/diary.md', ['/*', '!*.md'])).toBe(true);
		expect(isPathExcluded('top.md', ['/*', '!*.md'])).toBe(false);
		expect(isPathExcluded('Private/README.md', ['Private/', '!README.md'])).toBe(true);
		expect(isPathExcluded('deep/note.md', ['*', '!*/', '!*.md'])).toBe(false);
		expect(isPathExcluded('Private/public.md', ['Private/', '!Private/public.md'])).toBe(false);
	});

	it('restores the backups even if a created file cannot be removed', async () => {
		const provider = new MockProvider();
		const device = new Device(makeMapping(), provider);
		await device.write('b.md', 'mine');
		await device.sync();
		await provider.seedRemoteFile('main', 'a.md', 'created', 'remote-2');
		await provider.seedRemoteFile('main', 'b.md', 'theirs', 'remote-2');
		provider.blobs.delete(await provider.seedRemoteFile('main', 'z.md', 'broken', 'remote-2'));
		device.vault.trashFile = () => Promise.reject(new Error('file is open'));
		const result = await device.sync();
		expect(result.message).toContain('file is open');
		expect(await device.read('b.md')).toBe('mine');
	});

	it('looks up open issue notes that the list does not contain and names those without an issue', async () => {
		const { mapping, target } = makeMapping();
		const vault = new MemoryVault();
		const provider = new MockProvider();
		const issue = (number: number): RemoteIssue => ({
			number, title: `Issue ${number}`, body: '', state: 'open', labels: [], url: `https://github.com/posido/vault/issues/${number}`, author: 'a', updatedAt: '',
		});
		provider.issues.set(5, issue(5));
		provider.issues.set(6, issue(6));
		await vault.ensureFolder('Notes');
		await syncRepositoryIssues({ vault, provider, mapping, target });
		const paths = vault.listFilesUnder('Notes').map((f) => f.path);
		provider.issues.set(5, { ...issue(5), state: 'closed' });
		provider.issues.delete(6);
		for (let i = 100; i < 160; i += 1) provider.issues.set(i, issue(i));
		const summary = await syncRepositoryIssues({ vault, provider, mapping, target });
		expect(summary.truncated).toBe(true);
		expect(bytesToUtf8(await vault.readBinary(paths.find((p) => p.includes('issue-5'))!))).toContain('issue_state: closed');
		expect(summary.missingIssuePaths).toEqual([paths.find((p) => p.includes('issue-6'))]);
	});

	it('leaves escaped wikilinks alone and keeps pulled embeds unambiguous', async () => {
		const options = { profile: 'github-commonmark' as const, noteRelativePath: 'b.md', assetRemoteDir: 'assets' };
		expect(transformMarkdownOutbound('Write \\[[Note]] to link [[Note]]\n', options).content).toBe(
			'Write \\[[Note]] to link [Note](Note.md)\n',
		);
		const provider = new MockProvider();
		await provider.seedRemoteFile('main', 'posts/b.md', '![pic.png](../assets/pic.png)\n\none\n');
		await provider.seedRemoteFile('main', 'assets/pic.png', 'right');
		const device: Device = new Device(makeMapping({ transformProfile: 'github-commonmark' }), provider, {
			resolveLinkpath: (link) =>
				['Notes/posts/pic.png', 'Notes/assets/pic.png'].find(
					(path) => device.vault.fileExists(path) && (path === link || path.endsWith(`/${link}`)),
				) ?? null,
		});
		await device.sync();
		await provider.seedRemoteFile('main', 'posts/pic.png', 'other', 'remote-2');
		await device.sync();
		await provider.seedRemoteFile('main', 'posts/b.md', '![pic.png](../assets/pic.png)\n\ntwo\n', 'remote-3');
		expect((await device.sync()).conflicts).toEqual([]);
		expect(await device.read('posts/b.md')).toBe('![[Notes/assets/pic.png]]\n\ntwo\n');
		await device.write('posts/b.md', '![[Notes/assets/pic.png]]\n\nthree\n');
		await device.sync();
		expect(remoteText(provider, 'posts/b.md')).toBe('![pic.png](../assets/pic.png)\n\nthree\n');
	});

	describe('GitHub uploads', () => {
		const setup = () => {
			const requests: Array<{ kind: string; body: Record<string, unknown> }> = [];
			let failTrees: RequestUrlResponse | null = null;
			const github = new GitHubProvider({
				apiBaseUrl: 'https://api.github.com',
				token: 'tok',
				sleep: noSleep,
				transport: (req) => {
					const kind = `${req.method} ${req.url.replace(/^.*\/repos\/o\/[^/]+\//, '')}`;
					const body = parseJsonBody(req.body);
					requests.push({ kind, body });
					if (kind === 'POST git/trees' && failTrees) return Promise.resolve(failTrees);
					if (kind.startsWith('GET')) return Promise.resolve(jsonResponse(200, { ref: 'refs/heads/main', object: { sha: 'c1' } }));
					return Promise.resolve(jsonResponse(201, { sha: `${kind.split('/').pop()}-${requests.length}` }));
				},
			});
			const commit = (repo: string, changes: AtomicCommitRequest['changes']) =>
				github.commitAtomicBatch({
					owner: 'o', repo, baseBranch: 'main', targetBranch: 'main', createBranchIfMissing: false,
					baseCommitSha: 'c1', baseTreeSha: 't1', message: 'm', changes,
				});
			const count = (kind: string) => requests.filter((r) => r.kind === kind).length;
			return { requests, commit, count, setTreeFailure: (response: RequestUrlResponse | null) => (failTrees = response) };
		};
		const binary = new Uint8Array([0, 159, 146, 150]);

		it('sends text inside the tree and chains large batches', async () => {
			const { requests, commit, count } = setup();
			const text = 'line\r\n\ufeffümlaut 🎄\n';
			await commit('many', [
				{ operation: 'delete', path: 'old.md' },
				...Array.from({ length: 900 }, (_, i) => ({ operation: 'create' as const, path: `n${i}.md`, content: utf8ToBytes(`${text}${i}`) })),
				{ operation: 'create', path: 'empty.md', content: new Uint8Array() },
				{ operation: 'create', path: 'p.png', content: binary },
			]);
			expect(count('POST git/blobs')).toBe(2);
			const trees = requests.filter((r) => r.kind === 'POST git/trees').map((r) => r.body);
			expect(trees).toHaveLength(3);
			expect(trees[0]?.base_tree).toBe('t1');
			expect(String(trees[1]?.base_tree)).toMatch(/^trees-/);
			const entries = trees.flatMap((t) => t.tree as Array<Record<string, unknown>>);
			expect(entries[0]).toMatchObject({ path: 'old.md', sha: null });
			expect(entries.find((e) => e.path === 'n7.md')).toEqual({ path: 'n7.md', mode: '100644', type: 'blob', content: `${text}7` });
			expect(entries).toHaveLength(903);
		});

		it('does not send binary files again after the request limit was reached', async () => {
			const { commit, count, setTreeFailure } = setup();
			const change = [{ operation: 'create' as const, path: 'p.png', content: binary }];
			setTreeFailure(jsonResponse(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0' }));
			await expect(commit('limit', change)).rejects.toMatchObject({ isRateLimit: true });
			setTreeFailure(jsonResponse(422, { message: 'bad object' }));
			await expect(commit('limit', change)).rejects.toMatchObject({ isRateLimit: false });
			expect(count('POST git/blobs')).toBe(1);
			setTreeFailure(null);
			await commit('limit', change);
			expect(count('POST git/blobs')).toBe(2);
		});

		it('tells request limits from missing permissions', async () => {
			const status = async (response: RequestUrlResponse) => {
				const provider = new GitHubProvider({
					apiBaseUrl: 'https://api.github.com', token: 'tok', sleep: noSleep, transport: () => Promise.resolve(response),
				});
				return provider.readBlob('o', 'r', 'a'.repeat(40)).then(() => null, (error: ForgeHttpError) => error);
			};
			expect((await status(jsonResponse(403, { message: 'Resource not accessible' })))?.isRateLimit).toBe(false);
			const limited = await status(jsonResponse(403, { message: 'slow down' }, { 'retry-after': '90' }));
			expect(limited?.isRateLimit).toBe(true);
			expect(limited?.message).toMatch(/Try again after \d\d:\d\d\./);
		});
	});
});

describe('final review, round 4: sync', () => {
	const pullRequest = { overrideBranchMode: 'pull-request' as const };
	const removeRemote = (provider: MockProvider, commitSha: string, ...paths: string[]) => {
		const files = new Map(provider.branches.get('main')?.files ?? []);
		for (const path of paths) files.delete(path);
		provider.branches.set('main', { commitSha, files });
	};
	const opFor = async (device: Device, path: string) => (await device.plan()).plan.operations.find((op) => op.path === path);

	it('keeps records of notes that a file sync moved, and does not wait for an old folder with other files', async () => {
		const provider = new MockProvider();
		const device = new Device(makeMapping(), provider);
		await device.write('a.md', 'a');
		await device.write('b.md', 'b');
		await device.sync();
		device.configure({ localFolder: 'Docs' });
		await device.vault.renameFile('Notes/a.md', 'Docs/a.md');
		await device.vault.ensureFolder('Docs');
		expect((await device.sync()).message).toContain('"Notes" to "Docs"');
		await device.vault.renameFile('Notes/b.md', 'Docs/b.md');
		await device.write('new.md', 'belongs to a new folder with the old name');
		await provider.seedRemoteFile('main', 'a.md', 'a, edited on the host', 'remote-2');
		const result = await device.sync();
		expect(result.status).toBe('synced');
		expect(bytesToUtf8(await device.vault.readBinary('Docs/a.md'))).toBe('a, edited on the host');
		expect(remotePaths(provider)).toEqual(['a.md', 'b.md']);
	});

	it('checks the passphrase only against draft files of other devices', async () => {
		const provider = new MockProvider();
		const device = new Device(makeMapping({ encryption: encrypted() }), provider);
		await device.write('x.md', 'one');
		await device.sync(pullRequest);
		provider.branches.set('main', { ...provider.branches.get('gitweave/sync-notes')!, commitSha: 'merged' });
		await device.write('x.md', 'two');
		await device.sync();
		// The passphrase changes while the kept draft branch still has the old version of the note.
		device.passphrase = 'new passphrase';
		device.data = {
			...device.data,
			targetStates: {
				'tgt-1': {
					...device.state!,
					files: { 'x.md': { ...device.state!.files['x.md']!, reencrypt: true } },
				},
			},
		};
		expect((await device.sync(pullRequest)).status).toBe('synced');

		// Files of another mapping in the same repository say nothing either.
		const shared = new MockProvider();
		const other = new Device(makeMapping({ encryption: encrypted() }), shared);
		other.passphrase = 'of the other mapping';
		await other.write('work/x.md', 'work');
		await other.sync();
		const root = new Device(makeMapping({ encryption: encrypted() }), shared);
		await root.vault.writeBinary('Notes/gitweave.ignore', utf8ToBytes('work/\n'));
		await root.write('a.md', 'a');
		expect((await root.sync(pullRequest)).status).toBe('synced');
		await root.write('b.md', 'b');
		expect((await root.sync(pullRequest)).status).toBe('synced');
	});

	it('remembers its upload if a download fails after the commit', async () => {
		const provider = new MockProvider();
		const device = new Device(makeMapping(), provider);
		await device.write('a.md', 'v1');
		await device.write('gone.md', 'x');
		await device.sync();
		await provider.seedRemoteFile('main', 'pull.md', 'from the host', 'remote-2');
		await device.write('a.md', 'v2');
		await device.write('new.md', 'new');
		await device.vault.trashFile('Notes/gone.md');
		const readBlob = provider.readBlob.bind(provider);
		provider.readBlob = () => Promise.reject(new Error('connection lost'));
		expect((await device.sync()).status).toBe('error');
		provider.readBlob = readBlob;
		await device.write('a.md', 'v3');
		await device.vault.trashFile('Notes/new.md');
		const result = await device.sync();
		expect(result.status).toBe('synced');
		expect(remoteText(provider, 'a.md')).toBe('v3');
		expect(remotePaths(provider)).toEqual(['a.md', 'pull.md']);
		expect(device.vault.fileExists('Notes/new.md')).toBe(false);
	});

	it('does not upload the same encrypted content again from a second push-only device', async () => {
		const provider = new MockProvider();
		const mapping = () => makeMapping({ encryption: encrypted(), direction: 'push-only' });
		const first = new Device(mapping(), provider);
		const second = new Device(mapping(), provider);
		for (const device of [first, second]) {
			await device.write('a.md', 'same');
			await device.write('b.md', 'same too');
		}
		await first.sync();
		expect((await second.sync()).status).toBe('noop');
		expect((await first.sync()).status).toBe('noop');
		expect(provider.commitCalls).toHaveLength(1);
		await second.write('a.md', 'edited');
		await first.write('a.md', 'edited');
		await second.sync();
		await first.sync();
		expect(provider.commitCalls).toHaveLength(2);
		// A device with a lower size limit does not download a larger file just to compare it.
		first.data = { ...first.data, settings: { ...first.data.settings, maxFileSizeMb: 1 } };
		await second.write('a.md', 'x'.repeat(1024 * 1024 + 100));
		await second.sync();
		const read: string[] = [];
		const readBlob = provider.readBlob.bind(provider);
		provider.readBlob = (o, r, sha) => {
			read.push(sha);
			return readBlob(o, r, sha);
		};
		const larger = provider.branches.get('main')?.files.get('a.md')?.sha;
		await first.write('b.md', 'same tOO');
		await first.sync();
		expect(read).not.toContain(larger);

		// If there is nothing smaller, a mistyped passphrase still has to show up before the upload.
		const large = new MockProvider();
		const desktop = new Device(mapping(), large);
		await desktop.write('rec.txt', 'x'.repeat(1024 * 1024 + 100));
		await desktop.sync();
		const phone = new Device(mapping(), large);
		phone.data = { ...phone.data, settings: { ...phone.data.settings, maxFileSizeMb: 1 } };
		phone.passphrase = 'typo';
		await phone.write('memo.txt', 'memo');
		expect((await phone.sync()).message).toContain('wrong passphrase');
	});

	it('produces the same encrypted bytes on a retry, but not for changed content', async () => {
		const provider = new MockProvider();
		const device = new Device(makeMapping({ encryption: encrypted() }), provider);
		await device.write('a.md', 'a');
		await device.write('b.md', 'b');
		const sent: string[][] = [];
		const commit = provider.commitAtomicBatch.bind(provider);
		let fail = true;
		provider.commitAtomicBatch = async (request) => {
			sent.push(await Promise.all(request.changes.map((change) => gitBlobSha1Hex(change.content!))));
			if (fail) throw new ForgeHttpError(403, '/git/blobs', 'limit', true);
			return commit(request);
		};
		await device.sync();
		await device.write('b.md', 'b2');
		fail = false;
		await device.sync();
		expect(sent[1]?.[0]).toBe(sent[0]?.[0]);
		expect(sent[1]?.[1]).not.toBe(sent[0]?.[1]);
		const store = new Map<string, Uint8Array>();
		const seal = (text: string, path = 'a.md') => encryptWithPassphrase(utf8ToBytes(text), path, 'p', SALT, 100000, store);
		expect(await seal('x')).toEqual(await seal('x'));
		await seal('y');
		await seal('x', 'b.md');
		expect(new Set(Array.from(store.values(), (iv) => iv.join())).size).toBe(3);
	});

	it('lets a large remote file stop only downloads, not uploads', async () => {
		const provider = new MockProvider();
		await provider.seedRemoteFile('main', 'data.csv', 'x'.repeat(1024 * 1024 + 10));
		const device = new Device(makeMapping({ direction: 'push-only' }), provider);
		device.data = { ...device.data, settings: { ...device.data.settings, maxFileSizeMb: 1 } };
		await device.write('data.csv', 'small');
		expect((await device.sync()).appliedPushes).toBe(1);

		// The envelope is a little larger than the file that was within the limit.
		const encryptedMapping = () => makeMapping({ encryption: encrypted() });
		const shared = new MockProvider();
		const [writer, reader] = [new Device(encryptedMapping(), shared), new Device(encryptedMapping(), shared)];
		for (const each of [writer, reader]) each.data = { ...each.data, settings: { ...each.data.settings, maxFileSizeMb: 1 } };
		await writer.write('full.txt', 'x'.repeat(1024 * 1024));
		await writer.sync();
		await reader.sync();
		expect(reader.vault.fileExists('Notes/full.txt')).toBe(true);
	});

	it('asks before an empty remote folder empties the vault', async () => {
		const provider = new MockProvider();
		const device = new Device(makeMapping(), provider);
		await device.write('a.md', 'a');
		await device.write('b.md', 'b');
		await device.sync();
		removeRemote(provider, 'remote-2', 'a.md', 'b.md');
		const blocked = await device.sync();
		expect(blocked.status).toBe('aborted');
		expect(blocked.message).toContain('2 synced files would be moved to the trash here');
		expect(await device.read('a.md')).toBe('a');
		// Notes edited here, or with private blocks, are not trashed. They only need an answer.
		await device.write('a.md', 'a2');
		await device.write('b.md', 'b2');
		expect((await device.sync()).status).toBe('needs-conflict-resolution');
		await device.write('a.md', 'a');
		await device.write('b.md', 'b');
		expect((await device.sync({ confirmedPlan: true })).appliedPulls).toBe(2);
		const second = new Device(makeMapping(), new MockProvider());
		for (const name of ['a.md', 'b.md']) await second.write(name, `${name}\n%%private\nmine\n%%\n`);
		await second.sync();
		removeRemote(second.provider, 'remote-2', 'a.md', 'b.md');
		expect((await second.sync()).status).toBe('needs-conflict-resolution');
	});

	it('handles a file on one side and a folder of the same name on the other', async () => {
		const provider = new MockProvider();
		const device = new Device(makeMapping(), provider);
		await device.write('todo/a.md', 'a');
		await device.write('keep.md', 'k');
		await device.sync();
		removeRemote(provider, 'remote-2', 'todo/a.md');
		await provider.seedRemoteFile('main', 'todo', 'now a file', 'remote-3');
		expect((await device.sync()).status).toBe('synced');
		expect(await device.read('todo')).toBe('now a file');

		// Uploading this file would replace a folder that this device has never seen.
		await provider.seedRemoteFile('main', 'plan/x.md', 'x', 'remote-4');
		await device.write('plan', 'a local file');
		await device.sync();
		expect(remoteText(provider, 'plan/x.md')).toBe('x');
		expect((await opFor(device, 'plan'))?.reason).toBe(en.planFolderClash);
		expect((await opFor(device, 'plan/x.md'))?.reason).toBe(en.planFolderClash);
	});

	it('leaves submodules and Git LFS files alone', async () => {
		const provider = new MockProvider();
		await provider.seedRemoteFile('main', 'Shared', '', 'remote-1', '160000');
		const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\nsize 5\n`;
		await provider.seedRemoteFile('main', 'photo.png', pointer);
		const device = new Device(makeMapping(), provider);
		await device.write('Shared/a.md', 'from the submodule');
		const result = await device.sync();
		expect(result.message).toContain('photo.png');
		expect(provider.commitCalls).toHaveLength(0);
		expect(device.vault.fileExists('Notes/photo.png')).toBe(false);
		expect((await opFor(device, 'Shared/a.md'))?.reason).toBe(en.planBelowSymlink);
		expect((await opFor(device, 'photo.png'))?.reason).toBe(en.planRemoteLfs);

		// A synced file that moves to LFS later must not be replaced by its pointer.
		const second = new Device(makeMapping(), new MockProvider());
		await second.write('img.png', 'real image');
		await second.sync();
		await second.provider.seedRemoteFile('main', 'img.png', pointer, 'remote-2');
		await second.sync();
		expect(await second.read('img.png')).toBe('real image');
		expect((await second.sync()).status).toBe('noop');
	});

	it('brings host changes to excluded notes that were not edited here, but never deletes them', async () => {
		for (const direction of ['bidirectional', 'pull-only'] as const) {
			const provider = new MockProvider();
			await provider.seedRemoteFile('main', 'a.md', '---\nprivate: true\n---\nv1');
			const device = new Device(makeMapping({ direction }), provider);
			await device.sync();
			await provider.seedRemoteFile('main', 'a.md', '---\nprivate: true\n---\nv2', 'remote-2');
			expect((await opFor(device, 'a.md'))?.reason).toContain('those changes are applied here');
			expect((await device.sync()).status).toBe('synced');
			expect(await device.read('a.md')).toContain('v2');
			expect(provider.commitCalls).toHaveLength(0);
			await device.write('a.md', '---\nprivate: true\n---\nmine');
			await provider.seedRemoteFile('main', 'a.md', '---\nprivate: true\n---\nv3', 'remote-3');
			await device.sync();
			expect(await device.read('a.md')).toContain('mine');
			removeRemote(provider, 'remote-4', 'a.md');
			await device.sync();
			expect(await device.read('a.md')).toContain('mine');
		}
	});

	it('warns that a note excluded later is still in the draft branch', async () => {
		const device = new Device(makeMapping(), new MockProvider());
		await device.write('a.md', 'a');
		await device.sync(pullRequest);
		await device.write('a.md', '---\nprivate: true\n---\na');
		const op = (await device.plan(pullRequest)).plan.operations.find((item) => item.path === 'a.md');
		expect(op?.reason).toContain('still in the draft branch "gitweave/sync-notes"');
		expect(op?.remoteSha).toBeDefined();
	});

	it('moves the verified commit forward while a draft is open', async () => {
		const provider = new MockProvider();
		const device = new Device(makeMapping({ requireSignedCommits: true }), provider);
		await device.write('a.md', 'a');
		provider.recentCommits = [commitDetail('base-0')];
		await device.sync(pullRequest);
		provider.recentCommits = [commitDetail('remote-9')];
		provider.branches.set('main', { ...provider.branches.get('main')!, commitSha: 'remote-9' });
		await device.sync(pullRequest);
		expect(device.state?.lastCommitSha).toBe('remote-9');
	});

	it('reports a failed download of the last synced version instead of a conflict', async () => {
		const provider = new MockProvider();
		const device = new Device(makeMapping(), provider);
		await device.write('a.md', 'one\ntwo\nthree\nfour\n');
		await device.sync();
		const base = device.state!.files['a.md']!.remoteBlobSha;
		await device.write('a.md', 'ONE\ntwo\nthree\nfour\n');
		await provider.seedRemoteFile('main', 'a.md', 'one\ntwo\nthree\nFOUR\n', 'remote-2');
		const readBlob = provider.readBlob.bind(provider);
		provider.readBlob = (o, r, sha) =>
			sha === base ? Promise.reject(new ForgeHttpError(502, '/git/blobs', 'bad gateway')) : readBlob(o, r, sha);
		expect((await device.sync()).status).toBe('error');
		provider.readBlob = readBlob;
		expect((await device.sync()).status).toBe('synced');
		expect(remoteText(provider, 'a.md')).toBe('ONE\ntwo\nthree\nFOUR\n');
	});

	it('knows its own writes after a crash and leaves no recovered copies', async () => {
		const provider = new MockProvider();
		let disposed = false;
		const device = new Device(makeMapping(), provider, { isDisposed: () => disposed });
		for (const name of ['a.md', 'b.md']) await device.write(name, 'one\ntwo\nthree\n');
		await device.sync();
		for (const name of ['a.md', 'b.md']) {
			await device.write(name, 'ONE\ntwo\nthree\n');
			await provider.seedRemoteFile('main', name, 'one\ntwo\nTHREE\n', 'remote-2');
		}
		const write = device.vault.writeBinary.bind(device.vault);
		device.vault.writeBinary = async (path, data) => {
			await write(path, data);
			if (path === 'Notes/a.md') disposed = true;
		};
		await device.sync();
		device.vault.writeBinary = write;
		disposed = false;
		const snapshotDir = device.data.activeJournal?.snapshotDir ?? '';
		expect(await device.read('a.md')).toBe('ONE\ntwo\nTHREE\n');
		await restoreSnapshot(device.vault, snapshotDir, 'Notes');
		expect(await device.read('a.md')).toBe('ONE\ntwo\nthree\n');
		expect(Array.from(device.vault.files.keys()).filter((path) => path.includes('.recovered'))).toEqual([]);
	});

	it('says what really happened after a failed or needless recovery', async () => {
		const device = new Device(makeMapping(), new MockProvider());
		const applying = (snapshotDir: string) =>
			transitionJournal(
				createJournalEntry({ runId: 'r', mappingId: 'map-1', targetId: 'tgt-1', baseCommitSha: null, plannedOperationCount: 1, nowIso: '' }),
				'applying_local',
				{ nowIso: '', snapshotDir },
			);
		device.vault.folders.delete('Notes');
		await device.vault.writeBinary('_gitweave-backups/r/manifest.json', utf8ToBytes('{}'));
		device.data = { ...device.data, activeJournal: applying('_gitweave-backups/r') };
		const needless = await device.engine.recoverPendingJournal();
		expect(needless?.failure).toBeUndefined();
		expect(needless?.recovery.action).toBe('discard-uncommitted');

		await device.vault.writeBinary('_gitweave-backups/r/files/a.md', utf8ToBytes('a'));
		device.data = { ...device.data, activeJournal: applying('_gitweave-backups/r') };
		expect((await device.engine.recoverPendingJournal())?.failure).toBeDefined();
		expect(device.data.recentLogs.map((log) => log.message).join('\n')).not.toContain(en.recoveryRestored);
	});

	it('pulls an edited image line without a conflict', async () => {
		const provider = new MockProvider();
		const device = new Device(makeMapping({ transformProfile: 'github-commonmark' }), provider);
		await device.write('assets/pic.png', 'png');
		await device.write('note.md', 'text\n\n![[pic.png]]\n');
		await device.sync();
		const uploaded = remoteText(provider, 'note.md');
		expect(uploaded).toContain('![pic.png](assets/pic.png)');
		await provider.seedRemoteFile('main', 'note.md', uploaded.replace('(assets/pic.png)', '(assets/pic.png) new caption'), 'remote-2');
		expect((await device.sync()).status).toBe('synced');
		expect(await device.read('note.md')).toBe('text\n\n![[Notes/assets/pic.png]] new caption\n');
	});
});

describe('final review, round 4: rules, text and hosts', () => {
	it('opens an excluded folder only for a rule that names it', () => {
		const excluded = (path: string, ...rules: string[]) => isPathExcluded(path, rules);
		expect(excluded('Private/README.md', 'Private/', '!**/README.md')).toBe(true);
		expect(excluded('Private/a.md', '/*', '!**/*.md')).toBe(true);
		expect(excluded('Private/README.md', 'Private/', '!*/README.md')).toBe(true);
		expect(excluded('Private/public.md', 'Private\\', '!Private\\public.md')).toBe(false);
		expect(excluded('Private/public.md', 'Private/', '!Private/public.md')).toBe(false);
		expect(matchesGlob('a*b.tmp', 'a*.tmp')).toBe(true);
	});

	it('scans UTF-16 text without a byte order mark in any script', () => {
		const token = `ghp_${'a1B2'.repeat(9)}`;
		const text = `${'Заметка '.repeat(60)}\n${token}\n`;
		const utf16 = new Uint8Array(new Uint16Array(Array.from(text, (ch) => ch.charCodeAt(0))).buffer);
		expect(decodeFallbackSecretScanText('notes.txt', utf16)).toContain(token);
		expect(decodeFallbackSecretScanText('notes.dat', utf16)).toContain(token);
		// One stray zero byte does not make ASCII text UTF-16.
		expect(decodeFallbackSecretScanText('notes.txt', utf8ToBytes(`x\0${token} padding`))).toContain(token);
	});

	it('merges separate edits in notes with more than 2,000 lines', () => {
		const lines = Array.from({ length: 3000 }, (_, i) => `line ${i}`);
		const edit = (...at: number[]) => lines.map((line, i) => (at.includes(i) ? `${line}!` : line)).join('\n');
		const merged = mergeThreeWay(lines.join('\n'), edit(10, 2900), edit(1500));
		expect(merged.clean).toBe(true);
		expect(merged.mergedText).toBe(edit(10, 1500, 2900));
	});

	it('expands embeds only in text and keeps formulas with blank lines', () => {
		const options = { profile: 'github-commonmark' as const, noteRelativePath: 'a.md', assetRemoteDir: 'assets', localFolder: 'Notes' };
		const text = '---\nbanner: "![[b.png]]"\n---\n`![[c.png]]` ![[d.png]]\n\n```\n![[e.png]]\n```\n';
		expect(expandAssetEmbeds(text, options)).toBe(text.replace('![[d.png]]', '![[Notes/assets/d.png]]'));
		const formula = '$$\nf(x) = [[x]]\n\ng(x) = 1\n$$\n';
		expect(transformMarkdownOutbound(`${formula}\n[[x]]\n`, options).content).toBe(`${formula}\n[x](x.md)\n`);
		expect(transformMarkdownOutbound('$$\n\n[[x]]\n', options).content).toBe('$$\n\n[x](x.md)\n');
	});

	it('reports secrets at their line in the note', async () => {
		const token = `ghp_${'a1B2'.repeat(9)}`;
		const note = `intro\n%%private\none\n\ntwo\n%%\n\nkey ${token}\n`;
		const device = new Device(makeMapping(), new MockProvider());
		await device.write('a.md', note);
		expect((await device.sync()).secretFindings.map((finding) => finding.line)).toEqual([8]);
		expect(withOriginalLines([{ line: 2 }, { line: 3 }], 'a\nx\nb [[c]]\nd', 'a\nb [c](c.md)\nd')).toEqual([{ line: 3 }, { line: 4 }]);
	});

	it('redacts tokens but not ordinary words, and names a realistic wait', async () => {
		expect(scrubSecretsFromText('re-authorization or token refresh.', '')).toBe('re-authorization or token refresh.');
		expect(scrubSecretsFromText('bad token abc123def456', '')).toBe('bad [REDACTED_AUTH]');
		const response = jsonResponse(403, { message: 'You have exceeded a secondary rate limit' }, {
			'x-ratelimit-remaining': '4200', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3000),
		});
		const github = new GitHubProvider({ apiBaseUrl: 'https://api.github.com', token: 't', sleep: noSleep, transport: () => Promise.resolve(response) });
		await expect(github.readBlob('o', 'r', 'a'.repeat(40))).rejects.toThrow('in about a minute');
	});

	it('treats internal GitHub repositories as not private and lists submodules', async () => {
		const github = new GitHubProvider({
			apiBaseUrl: 'https://api.github.com', token: 't', sleep: noSleep,
			transport: (request) => {
				const url = (request ).url;
				if (url.includes('/git/trees/')) {
					return Promise.resolve(jsonResponse(200, { sha: 't', truncated: false, tree: [{ path: 'Shared', type: 'commit', sha: 's', mode: '160000' }] }));
				}
				if (url.includes('/git/') || url.includes('/branches/')) {
					return Promise.resolve(jsonResponse(200, { object: { sha: 'c' }, sha: 'c', tree: { sha: 't' }, commit: { sha: 'c', commit: { tree: { sha: 't' } } } }));
				}
				return Promise.resolve(jsonResponse(200, { name: 'r', full_name: 'o/r', private: true, visibility: 'internal', owner: { login: 'o' } }));
			},
		});
		expect((await github.getRepositoryInfo('o', 'r')).isPrivate).toBe(false);
		expect((await github.getBranchHeadTree('o', 'r', 'main')).entries).toEqual([
			{ path: 'Shared', sha: 's', size: 0, type: 'commit', mode: '160000' },
		]);
	});

	it('shares a note again after its share was deleted on the host', async () => {
		const answer = (request: RequestUrlParam | string) => {
			const { method, url } = request as RequestUrlParam;
			if (method !== 'POST') return Promise.resolve(jsonResponse(404, { message: 'Not Found' }));
			return Promise.resolve(jsonResponse(201, url.includes('gists') ? { id: 'new', html_url: 'https://x/new' } : { id: 9, web_url: 'https://x/9' }));
		};
		const params = { filename: 'a.md', content: 'x', description: 'd', isPublic: false, existingId: 'old' };
		const options = { token: 't', sleep: noSleep, transport: answer };
		expect(await new GitHubProvider({ ...options, apiBaseUrl: 'https://api.github.com' }).upsertNoteShare(params)).toMatchObject({ id: 'new', updated: false });
		expect(await new GitLabProvider({ ...options, apiBaseUrl: 'https://gitlab.com/api/v4' }).upsertNoteShare(params)).toMatchObject({ id: '9', updated: false });
	});

	it('leaves out confidential GitLab issues and accepts compressed revisions', async () => {
		const urls: string[] = [];
		const gitlab = new GitLabProvider({
			apiBaseUrl: 'https://gitlab.com/api/v4', token: 't', sleep: noSleep,
			transport: (request) => {
				const { url } = request;
				urls.push(url);
				if (url.includes('/raw')) {
					return Promise.resolve({ ...jsonResponse(200, 'a longer text'), headers: { 'content-length': '4', 'content-encoding': 'gzip' } });
				}
				const item = { iid: 5, title: 'T', state: 'opened', web_url: '', confidential: true };
				return Promise.resolve(jsonResponse(200, url.includes('/issues/5') ? item : []));
			},
		});
		await gitlab.listIssues('o', 'r');
		await gitlab.listIssuesPage('o', 'r');
		expect(urls.every((url) => url.includes('confidential=false'))).toBe(true);
		expect(await gitlab.getIssue('o', 'r', 5)).toBeNull();
		expect((await gitlab.readFileAtCommit('o', 'r', 'c', 'a.md')).byteLength).toBeGreaterThan(4);
	});
});

describe('final review, round 4: issues and changelog', () => {
	const issue = (number: number, overrides: Partial<RemoteIssue> = {}): RemoteIssue => ({
		number, title: `Bug ${number}`, body: '', state: 'open', labels: [], url: `https://github.com/posido/vault/issues/${number}`, author: 'a', updatedAt: '', ...overrides,
	});
	const setup = () => {
		const provider = new MockProvider();
		const vault = new MemoryVault();
		void vault.ensureFolder('Notes');
		const { mapping, target } = makeMapping();
		const run = (extra: Partial<Parameters<typeof syncRepositoryIssues>[0]> = {}) =>
			syncRepositoryIssues({ vault, provider, mapping, target, ...extra });
		const notes = () => Array.from(vault.files.keys()).filter((path) => path.includes('/Issues/'));
		return { provider, vault, run, notes };
	};

	it('writes one note for an issue that is listed twice', async () => {
		const { provider, run, notes } = setup();
		provider.listIssues = () => Promise.resolve([issue(7), issue(7)]);
		await run();
		expect(notes()).toHaveLength(1);
		await expect(run()).resolves.toBeDefined();
	});

	it('does not change the state of an issue that moved to another repository', async () => {
		const { provider, vault, run, notes } = setup();
		provider.issues.set(12, issue(12));
		await run();
		const path = notes()[0]!;
		const closed = bytesToUtf8(await vault.readBinary(path)).replace('issue_state: open', 'issue_state: closed');
		await vault.writeBinary(path, utf8ToBytes(closed));
		provider.issues.clear();
		provider.getIssue = () => Promise.resolve(issue(3));
		provider.updateIssueState = () => Promise.reject(new Error('must not be called'));
		const summary = await run();
		expect(summary.missingIssuePaths).toEqual([path]);
		expect(bytesToUtf8(await vault.readBinary(path))).toBe(closed);
	});

	it('checks every unlisted note in turn', async () => {
		const { provider, run, notes } = setup();
		for (let i = 1; i <= 120; i += 1) {
			provider.issues.set(i, issue(i));
			provider.listIssues = () => Promise.resolve([issue(i)]);
			await run();
		}
		expect(notes()).toHaveLength(120);
		provider.listIssues = () => Promise.resolve([]);
		const checked = new Set<number>();
		provider.getIssue = (_o, _r, number) => {
			checked.add(number);
			return Promise.resolve(issue(number));
		};
		for (const second of [0, 50, 100]) await run({ now: new Date(second * 1000) });
		expect(checked.size).toBe(120);
	});

	it('uses the chosen language and folder names that Obsidian can show', async () => {
		const { provider, vault, run, notes } = setup();
		provider.issues.set(1, issue(1));
		const { target } = makeMapping({}, { owner: '.tools' });
		await run({ target, locale: 'de' });
		expect(notes()[0]).toContain('/_x2eztools__vault/');
		expect(bytesToUtf8(await vault.readBinary(notes()[0]!))).toContain(de.issueNoDescription);
	});

	it('dates commits by the calendar day of the user', () => {
		const date = new Date(2026, 11, 25, 0, 30);
		const markdown = buildVaultChangelogMarkdown({
			mappingLabel: 'L', targetLabel: 'o/r@main', windowDays: 7, generatedIso: date.toISOString(), dateStamp: '2026-12-25',
			localFolder: 'Notes', remotePath: '', commits: [commitDetail('abcdef1', { dateIso: date.toISOString() })],
		});
		expect(markdown).toContain('(2026-12-25, Alice');
	});
});

describe('final review, round 4: settings and dialogs', () => {
	const mapping = (overrides: Partial<FolderMapping> = {}) => ({
		...makeMapping().mapping, encryption: encrypted({ secretKeyId: 'k1' }), ...overrides,
	});
	const withMappings = (...mappings: FolderMapping[]) => {
		const base = stored('A', 'a.md');
		return { ...base, settings: { ...base.settings, mappings } };
	};
	type Internals = {
		persisted: GitWeavePersistedData;
		enqueueSync: (task: () => Promise<void>) => Promise<void>;
	};

	it('applies a waiting passphrase after a restart and before the next queued sync', async () => {
		const secrets = new Map([['k1', 'old']]);
		const shared = { ...mapping(), id: 'map-2', targets: [{ ...makeMapping().target, id: 'tgt-2' }] };
		const data: GitWeavePersistedData = withMappings(mapping(), shared);
		data.targetStates = { 'tgt-1': storedState('a.md'), 'tgt-2': storedState('b.md') };
		const first = makePlugin(data, secrets).plugin;
		Object.assign(first, { syncQueue: new Promise(() => undefined), runningSyncs: 1 });
		await first.saveMapping(mapping(), 'new');
		expect(secrets.get('k1')).toBe('old');

		const { plugin } = makePlugin(data, secrets);
		const internals = plugin as unknown as Internals;
		let seen: string | undefined;
		await internals.enqueueSync(() => {
			seen = secrets.get('k1');
			return Promise.resolve();
		});
		expect(seen).toBe('new');
		// Every mapping that uses this passphrase has to upload its files again.
		const { targetStates } = internals.persisted;
		expect(targetStates['tgt-1']?.files['a.md']?.reencrypt).toBe(true);
		expect(targetStates['tgt-2']?.files['b.md']?.reencrypt).toBe(true);
	});

	it('takes back a waiting passphrase when the current one is entered again', async () => {
		const secrets = new Map([['k1', 'old']]);
		const { plugin } = makePlugin(withMappings(mapping()), secrets);
		Object.assign(plugin, { syncQueue: new Promise(() => undefined), runningSyncs: 1 });
		await plugin.saveMapping(mapping(), 'new');
		await plugin.saveMapping(mapping(), 'old');
		expect(Array.from(secrets.values()).filter(Boolean)).toEqual(['old']);
	});

	it('notices accounts that changed meanwhile, but not a different order of keys', async () => {
		const account: ProviderAccount = {
			id: 'acct-1', kind: 'github', label: 'GitHub', apiBaseUrl: 'https://api.github.com', secretKeyId: 't', allowInsecureLocalhost: false,
		};
		const base = withMappings(mapping());
		const { plugin } = makePlugin({ ...base, settings: { ...base.settings, accounts: [{ ...account, label: 'Moved' }] } });
		await expect(plugin.saveAccount({ ...account, label: 'Mine' }, '', account)).rejects.toThrow(en.accountChangedMeanwhile);
		const reordered = Object.fromEntries(Object.entries(mapping()).reverse()) as unknown as FolderMapping;
		await plugin.saveMapping({ ...mapping(), label: 'New' }, '', reordered);
		expect(plugin.settings.mappings[0]?.label).toBe('New');
	});

	it('clears the status of a mapping that was paused or deleted', async () => {
		const { plugin } = makePlugin(withMappings(mapping()));
		const shown: string[] = [];
		Object.assign(plugin, { updateStatusBar: (status: string) => shown.push(status), lastStatusState: 'error' });
		(plugin as unknown as { showTargetResult: (id: string, result: string) => void }).showTargetResult('tgt-1', 'error');
		await plugin.saveMapping({ ...mapping(), label: 'Still active' }, '');
		await plugin.saveMapping({ ...mapping(), enabled: false }, '');
		expect(shown).toEqual(['error', 'error', 'ready']);
	});

	it('does not reopen a dismissed dialog on scheduled syncs and answers a manual sync', async () => {
		const { plugin } = makePlugin(withMappings(mapping()));
		const notices: string[] = [];
		let result: Record<string, unknown> = {
			status: 'needs-conflict-resolution', conflicts: ['a.md'], conflictItems: [], secretFindings: [], message: '',
		};
		const open = vi.spyOn(Modal.prototype, 'open');
		Object.assign(plugin, {
			engine: { executeSync: () => Promise.resolve(result) },
			notify: (_level: string, message: string) => notices.push(message),
		});
		(plugin.app as unknown as { workspace: { layoutReady: boolean } }).workspace.layoutReady = true;
		const dialogs = (plugin as unknown as { activeTargetModals: Map<string, unknown> }).activeTargetModals;
		const autoSync = async () => {
			await plugin.syncMapping(mapping(), 'auto');
			return open.mock.calls.length;
		};
		expect(await autoSync()).toBe(1);
		expect(await autoSync()).toBe(1);
		dialogs.clear();
		expect(await autoSync()).toBe(1);
		result = { ...result, conflicts: ['a.md', 'b.md'] };
		expect(await autoSync()).toBe(2);
		dialogs.clear();
		result = { status: 'noop', conflicts: [], secretFindings: [], message: en.syncUpToDate };
		expect(await autoSync()).toBe(2);
		expect(notices).toEqual([]);
		open.mockRestore();
		await plugin.syncMapping(mapping(), 'manual');
		expect(notices).toEqual([`Notes: ${en.syncUpToDate}`]);
	});
});

describe('final review, round 5', () => {
	const removeRemote = (provider: MockProvider, commitSha: string, ...paths: string[]) => {
		const files = new Map(provider.branches.get('main')?.files ?? []);
		for (const path of paths) files.delete(path);
		provider.branches.set('main', { commitSha, files });
	};
	const reasonOf = async (device: Device, path: string, options: Parameters<Device['plan']>[0] = {}) =>
		(await device.plan(options)).plan.operations.find((op) => op.path === path)?.reason;

	it('never uploads an excluded note, also when its host version is no longer text', async () => {
		const provider = new MockProvider();
		await provider.seedRemoteFile('main', 'a.md', '---\nprivate: true\n---\nv1');
		const device = new Device(makeMapping(), provider);
		await device.sync();
		const bytes = new Uint8Array([0xe4, 0x20, 0xf6, 0x0a]);
		const sha = await gitBlobSha1Hex(bytes);
		provider.blobs.set(sha, bytes);
		provider.branches.set('main', { commitSha: 'remote-2', files: new Map([['a.md', { sha, bytes }]]) });
		expect((await device.sync()).status).toBe('needs-conflict-resolution');
		await device.sync({ resolvedConflicts: { 'a.md': { kind: 'use-local' } } });
		expect(provider.commitCalls).toHaveLength(0);
	});

	it('uploads a note again that is no longer excluded after its host copy was deleted', async () => {
		const provider = new MockProvider();
		const device = new Device(makeMapping(), provider);
		await device.write('a.md', 'text');
		await device.write('b.md', 'b');
		await device.sync();
		await device.write('a.md', '---\nprivate: true\n---\ntext');
		removeRemote(provider, 'remote-2', 'a.md');
		await device.sync();
		await device.write('a.md', 'text');
		expect((await device.sync()).appliedPushes).toBe(1);
		expect(await device.read('a.md')).toBe('text');
		expect(remotePaths(provider)).toEqual(['a.md', 'b.md']);
	});

	it('never replaces a folder on the host that still has files', async () => {
		const provider = new MockProvider();
		await provider.seedRemoteFile('main', 'plan/ignored.log', 'x');
		const device = new Device(makeMapping(), provider);
		await device.vault.writeBinary('Notes/gitweave.ignore', utf8ToBytes('*.log\n'));
		await device.write('plan', 'a file');
		await device.sync();
		expect(remotePaths(provider)).toContain('plan/ignored.log');
		expect(remotePaths(provider)).not.toContain('plan');
		expect(await reasonOf(device, 'plan')).toBe(en.planFolderClash);

		const second = new Device(makeMapping(), new MockProvider());
		await second.write('todo/x.md', 'x');
		await second.sync();
		await second.vault.trashFile('Notes/todo/x.md');
		second.vault.folders.delete('Notes/todo');
		await second.write('todo', 'a file');
		expect(await reasonOf(second, 'todo', { stagedPaths: new Set(['todo']) })).toBe(en.planFolderClash);
		expect((await second.sync()).status).toBe('synced');
		expect(remotePaths(second.provider)).toEqual(['todo']);
	});

	it('moves a note out of the folder whose name it takes, and sees names in another case', async () => {
		const provider = new MockProvider();
		const device = new Device(makeMapping(), provider);
		await device.write('todo/a.md', 'same');
		await device.write('keep.md', 'k');
		await device.sync();
		removeRemote(provider, 'remote-2', 'todo/a.md');
		await provider.seedRemoteFile('main', 'todo', 'same', 'remote-3');
		expect((await device.sync()).status).toBe('synced');
		expect(await device.read('todo')).toBe('same');

		await provider.seedRemoteFile('main', 'plan/a.md', 'a', 'remote-4');
		await device.write('Plan', 'a file');
		await device.sync();
		expect(remotePaths(provider)).not.toContain('Plan');
		expect(await reasonOf(device, 'Plan')).toBe(en.planFolderClash);
	});

	it('keeps syncing files whose clashing names both sides already have', async () => {
		const provider = new MockProvider();
		const device = new Device(makeMapping(), provider);
		await device.write('Todo', 'file');
		await device.write('todo/a.md', 'note');
		await device.sync();
		await provider.seedRemoteFile('main', 'todo/a.md', 'edited on the host', 'remote-2');
		await device.write('Todo', 'edited here');
		expect((await device.sync()).status).toBe('synced');
		expect(remoteText(provider, 'Todo')).toBe('edited here');
		expect(await device.read('todo/a.md')).toBe('edited on the host');

		// The host has a file next to the folder. It stays there, and the notes in the folder keep syncing.
		await device.write('docs/a.md', 'a');
		await device.sync();
		await provider.seedRemoteFile('main', 'Docs', 'x', 'remote-3');
		await device.write('docs/a.md', 'a2');
		await device.write('docs/sub/new.md', 'new');
		await device.sync();
		expect(remoteText(provider, 'docs/a.md')).toBe('a2');
		expect(remotePaths(provider)).toContain('docs/sub/new.md');
		expect(await reasonOf(device, 'Docs')).toBe(en.planFolderClash);
		expect(device.vault.fileExists('Notes/Docs')).toBe(false);
	});

	it('keeps warning about a draft after the copy on the base branch was deleted', async () => {
		const provider = new MockProvider();
		const device = new Device(makeMapping(), provider);
		await device.write('a.md', 'v1');
		await device.write('b.md', 'b');
		await device.sync();
		await device.write('a.md', 'v2');
		await device.sync({ overrideBranchMode: 'pull-request' });
		await device.write('a.md', '---\nprivate: true\n---\nv2');
		removeRemote(provider, 'remote-2', 'a.md');
		await device.sync();
		await device.sync();
		expect(await reasonOf(device, 'a.md')).toContain('still in the draft branch');
	});

	it('reserves the names of waiting passphrases', () => {
		const idsOf = (...ids: string[]) => {
			const mappings = ids.map((secretKeyId, i) => ({ id: `m${i}`, targets: [], encryption: { enabled: true, secretKeyId } }));
			return healPersistedData({ settings: { mappings } }).settings.mappings.map((m) => m.encryption.secretKeyId);
		};
		expect(idsOf('x', 'x-next')).toEqual(['x', 'x-next-key']);
		expect(idsOf('x-next')).toEqual(['x-next']);
	});

	it('asks about a note whose last synced version Forgejo no longer has', async () => {
		const provider = new MockProvider();
		Object.assign(provider, { kind: 'forgejo' });
		const device = new Device(makeMapping(), provider);
		await device.write('a.md', 'one');
		await device.sync();
		const base = device.state?.files['a.md']?.remoteBlobSha;
		await device.write('a.md', 'two');
		await provider.seedRemoteFile('main', 'a.md', 'three', 'remote-2');
		const readBlob = provider.readBlob.bind(provider);
		provider.readBlob = (o, r, sha) =>
			sha === base ? Promise.reject(new ForgeHttpError(400, '/git/blobs', 'object does not exist')) : readBlob(o, r, sha);
		expect((await device.sync()).status).toBe('needs-conflict-resolution');
	});

	it('uploads nothing while the passphrase could not be checked, and finds rare encrypted files', async () => {
		const provider = new MockProvider();
		const writer = new Device(makeMapping({ encryption: encrypted() }), provider);
		for (let i = 0; i < 40; i += 1) await writer.write(`long-${i}.md`, 'x'.repeat(200));
		await writer.sync();
		for (let i = 0; i < 700; i += 1) await provider.seedRemoteFile('main', `n${i}.md`, `${i}`, 'remote-2');
		const device = new Device(makeMapping({ encryption: encrypted() }), provider);
		device.passphrase = 'typo';
		await device.write('mine.md', 'mine');
		expect((await device.sync()).message).toContain('wrong passphrase');
		const readBlob = provider.readBlob.bind(provider);
		provider.readBlob = () => Promise.reject(new ForgeHttpError(403, '/git/blobs', 'limit', true));
		expect((await device.sync()).status).toBe('error');
		provider.readBlob = readBlob;
		expect(remotePaths(provider)).not.toContain('mine.md');
	});

	it('names the folder of records saved by an unfinished first sync', async () => {
		const provider = new MockProvider();
		await provider.seedRemoteFile('main', 'pull.md', 'x');
		const device = new Device(makeMapping(), provider);
		await device.write('a.md', 'a');
		provider.readBlob = () => Promise.reject(new Error('connection lost'));
		expect((await device.sync()).status).toBe('error');
		expect(Object.keys(device.state?.files ?? {})).toEqual(['a.md']);
		expect(device.state?.localFolder).toBe('Notes');
	});

	it('opens an excluded folder only if the exception reaches it without a wildcard', () => {
		const excluded = (path: string, ...rules: string[]) => isPathExcluded(path, rules);
		expect(excluded('Work/Secret/diary.md', 'Secret/', '!Work/**/*.md')).toBe(true);
		expect(excluded('Work/Secret/diary.md', '!Work/**/*.md', 'Secret/')).toBe(true);
		expect(excluded('Private/Secret/a.md', 'Private/', 'Secret/', '!Private/**/*.md')).toBe(true);
		expect(excluded('Private/a.md', 'Private/', '!Private/*.md')).toBe(false);
		expect(excluded('Work/Secret/a.md', 'Secret/', '!Work/Secret/a.md')).toBe(false);
		expect(excluded('Work/a.md', '*.md', '!Work/**/*.md')).toBe(false);
		expect(excluded('Work/Sub/a.md', '/*', '!/Work')).toBe(false);
	});

	it('finds secrets in UTF-16 text with characters that end in a zero byte', () => {
		const token = `ghp_${'a1B2'.repeat(9)}`;
		const text = `${'最一言　漢字かな'.repeat(60)}\n${token}\n`;
		const utf16 = new Uint8Array(new Uint16Array(Array.from(text, (ch) => ch.charCodeAt(0))).buffer);
		expect(decodeFallbackSecretScanText('notes.txt', utf16)).toContain(token);
		// A script can carry a compressed payload.
		const payload = new Uint8Array(41501).map((_, i) => (i * 31) % 256);
		payload.set(utf8ToBytes(`#!/bin/sh\nexport T=${token}\n${'# text\n'.repeat(200)}`));
		expect(decodeFallbackSecretScanText('setup.run', payload)).toContain(token);
		// Zero bytes at the start of an ASCII log are padding, not UTF-16.
		const padded = new Uint8Array(402);
		padded.set(utf8ToBytes(`${'plain text '.repeat(12)}\n${token}`), 201);
		expect(decodeFallbackSecretScanText('server.log', padded)).toContain(token);
		expect(decodeFallbackSecretScanText('data.bin2', new Uint8Array(4096).map((_, i) => (i * 7) % 251))).toBeUndefined();
	});

	it('pairs formula markers wherever they start', () => {
		const options = { profile: 'github-commonmark' as const, noteRelativePath: 'a.md', assetRemoteDir: 'assets' };
		const convert = (text: string) => transformMarkdownOutbound(text, options).content;
		expect(convert('Formula:\n$$\na\n\n$$\n\nSee [[Note]].\n\n$$\nc\n$$\n')).toBe(
			'Formula:\n$$\na\n\n$$\n\nSee [Note](Note.md).\n\n$$\nc\n$$\n',
		);
		const aligned = '$$\\begin{aligned}\na &= [[b]]\n\\end{aligned}\n$$\n';
		expect(convert(`${aligned}\nSee [[Note]].\n\n$$\nc\n$$\n`)).toBe(`${aligned}\nSee [Note](Note.md).\n\n$$\nc\n$$\n`);
		const withList = '$$\\begin{aligned}\na &= [[b]]\n+ c\n\\end{aligned}\n$$\n';
		expect(convert(`${withList}\nSee [[Note]].\n\n$$\nc\n$$\n`)).toBe(`${withList}\nSee [Note](Note.md).\n\n$$\nc\n$$\n`);
		expect(convert('[[a]]:\n$$\nf(x) = [[x]]\n\ng(x) = 1\n$$\n[[b]]\n')).toBe('[a](a.md):\n$$\nf(x) = [[x]]\n\ng(x) = 1\n$$\n[b](b.md)\n');
	});

	it('points at the uploaded line, not at the same line in a private block', () => {
		const original = 'a\n%%private\nkey\n%%\nkey\n';
		expect(withOriginalLines([{ line: 2 }], original, 'a\nkey\n')).toEqual([{ line: 5 }]);
		const linked = '---\ntags: [ops]\n---\nDeploy via [[Runbook]] with key\n';
		expect(withOriginalLines([{ line: 1 }], linked, 'Deploy via [Runbook](Runbook.md) with key\n')).toEqual([{ line: 4 }]);
	});

	it('keeps issue folders of repositories such as .github and notes in another language', async () => {
		const provider = new MockProvider();
		const vault = new MemoryVault();
		await vault.ensureFolder('Notes');
		const { mapping, target } = makeMapping({}, { repo: '.github' });
		provider.issues.set(1, {
			number: 1, title: 'T', body: '', state: 'open', labels: [], url: 'https://github.com/posido/.github/issues/1', author: 'a', updatedAt: '',
		});
		const run = (locale: 'de' | 'en') => syncRepositoryIssues({ vault, provider, mapping, target, locale });
		await run('de');
		expect(Array.from(vault.files.keys()).some((path) => path.startsWith('Notes/Issues/posido__.github/'))).toBe(true);
		expect((await run('en')).updatedLocal).toBe(0);

		// Moved to another repository, where it has the same number.
		provider.listIssues = () => Promise.resolve([]);
		provider.getIssue = () => Promise.resolve({ ...provider.issues.get(1)!, url: 'https://github.com/posido/other/issues/1' });
		expect((await run('de')).missingIssuePaths).toHaveLength(1);
	});

	it('takes the visibility of a share from the host', async () => {
		const options = (body: Record<string, unknown>) => ({ token: 't', sleep: noSleep, transport: () => Promise.resolve(jsonResponse(200, body)) });
		const params = { filename: 'a.md', content: 'x', description: 'd', existingId: 'old' };
		const github = new GitHubProvider({ ...options({ id: 'old', html_url: 'u', public: true }), apiBaseUrl: 'https://api.github.com' });
		const gitlab = new GitLabProvider({ ...options({ id: 1, web_url: 'u', visibility: 'internal' }), apiBaseUrl: 'https://gitlab.com/api/v4' });
		expect((await github.upsertNoteShare(params)).isPublic).toBe(true);
		expect((await gitlab.upsertNoteShare(params)).isPublic).toBe(true);
	});

	it('leaves a waiting passphrase to the next plugin instance if it is unloaded meanwhile', async () => {
		const secrets = new Map([['k1', 'old'], ['k1-next', 'new']]);
		const base = stored('A', 'a.md');
		const mapping = { ...makeMapping().mapping, encryption: encrypted({ secretKeyId: 'k1' }) };
		const { plugin } = makePlugin({ ...base, settings: { ...base.settings, mappings: [mapping] } }, secrets);
		Object.assign(plugin, {
			saveData: () => {
				Object.assign(plugin, { isUnloaded: true });
				return Promise.resolve();
			},
		});
		await (plugin as unknown as { applyWaitingPassphrases: () => Promise<void> }).applyWaitingPassphrases();
		expect(Object.fromEntries(secrets)).toEqual({ k1: 'old', 'k1-next': 'new' });
	});
});

describe('live test of 0.1.1 in Obsidian', () => {
	/** Just enough of Obsidian's element helpers to click through a dialog. */
	class FakeElement {
		readonly children: FakeElement[] = [];
		readonly classes = new Set<string>();
		readonly listeners = new Map<string, () => void>();
		readonly attributes = new Map<string, string>();
		text = '';
		value = '';
		disabled = false;
		readOnly = false;
		parent: FakeElement | null = null;
		readonly ownerDocument = { activeElement: null, body: null };
		constructor(readonly tag = 'div') {}
		createEl(tag: string, options: { cls?: string; text?: string; attr?: Record<string, string> } = {}): FakeElement {
			const child = new FakeElement(tag);
			child.parent = this;
			child.text = options.text ?? '';
			Object.entries(options.attr ?? {}).forEach(([name, value]) => child.setAttribute(name, value));
			if (options.cls) child.addClass(...options.cls.split(' '));
			this.children.push(child);
			return child;
		}
		createDiv(options?: { cls?: string; text?: string }): FakeElement {
			return this.createEl('div', options);
		}
		createSpan(options?: { cls?: string; text?: string }): FakeElement {
			return this.createEl('span', options);
		}
		addClass(...names: string[]): void {
			names.forEach((name) => this.classes.add(name));
		}
		removeClass(name: string): void {
			this.classes.delete(name);
		}
		toggleClass(name: string, on: boolean): void {
			if (on) this.classes.add(name);
			else this.classes.delete(name);
		}
		focus(): void {
			// Focus is checked in the browser harness.
		}
		setText(text: string): void {
			this.text = text;
		}
		get textContent(): string {
			return this.text;
		}
		empty(): void {
			this.children.length = 0;
		}
		setAttribute(name: string, value: string): void {
			this.attributes.set(name, value);
		}
		remove(): void {
			this.parent?.children.splice(this.parent.children.indexOf(this), 1);
		}
		insertBefore(child: FakeElement, next: FakeElement): void {
			this.children.splice(this.children.indexOf(child), 1);
			this.children.splice(this.children.indexOf(next), 0, child);
		}
		scrollIntoView(): void {
			// Scrolling is checked in the browser harness.
		}
		addEventListener(type: string, listener: () => void): void {
			this.listeners.set(type, listener);
		}
		all(): FakeElement[] {
			return this.children.flatMap((child) => [child, ...child.all()]);
		}
	}

	const conflictOn = (path: string, remoteText = 'theirs') =>
		({
			path, isBinary: false, localExists: true, remoteExists: true, localText: 'mine', remoteText,
			baseText: 'base', localRawSha: 'l', remoteBlobSha: remoteText, hunks: [],
		}) as never;
	const drive = (modal: Modal) => {
		const content = modal.contentEl as unknown as FakeElement;
		const find = (text: string) => content.all().find((el) => el.tag === 'button' && el.text === text);
		const editor = () => content.all().find((el) => el.tag === 'textarea');
		return {
			modal,
			click: (text: string) => find(text)?.listeners.get('click')?.(),
			isDisabled: (text: string) => find(text)?.disabled,
			editor,
			clickIn: (card: number, text: string) =>
				content.all().filter((el) => el.tag === 'button' && el.text === text)[card]?.listeners.get('click')?.(),
			typeInto: (card: number, text: string) => {
				const target = content.all().filter((el) => el.tag === 'textarea')[card];
				if (target) target.value = text;
				target?.listeners.get('input')?.();
			},
			type: (text: string) => {
				const target = editor();
				if (target) target.value = text;
				target?.listeners.get('input')?.();
			},
			selected: () => content.all().filter((el) => el.classes.has('is-selected')).map((el) => el.text),
			pressed: () => content.all().filter((el) => el.attributes.get('aria-pressed') === 'true').map((el) => el.text),
			status: () => content.all().find((el) => el.attributes.get('role') === 'status')?.text,
			alert: () => content.children.find((el) => el.attributes.get('role') === 'alert')?.text,
			says: () => content.all().map((el) => el.text).join('\n'),
			texts: () => content.all().filter((el) => el.tag === 'textarea').map((el) => el.value),
		};
	};
	type Choices = NonNullable<ConstructorParameters<typeof ConflictModal>[0]['earlierChoices']>;
	const openTextConflict = (earlierChoices?: Choices, item: object = {}) => {
		const modal = new ConflictModal({
			app: {} as never,
			locale: 'en',
			conflicts: [{ ...(conflictOn('a.md') as object), ...item } as never],
			earlierChoices,
			onResolve: () => Promise.resolve(true),
		});
		Object.assign(modal, { contentEl: new FakeElement(), modalEl: new FakeElement() });
		modal.onOpen();
		return drive(modal);
	};

	const activeMapping = () => makeMapping({ schedule: 'interval', intervalMinutes: 1 }).mapping;
	const activePlugin = () => {
		const base = createDefaultPersistedData();
		const { plugin } = makePlugin({ ...base, settings: { ...base.settings, mappings: [activeMapping()] } });
		(plugin.app as unknown as { workspace: { layoutReady: boolean } }).workspace.layoutReady = true;
		return plugin;
	};

	it('shows which version of a note the conflict dialog will use', () => {
		const dialog = openTextConflict();
		expect(dialog.selected()).toEqual([en.conflictUseLocal]);
		expect(dialog.pressed()).toEqual([en.conflictUseLocal]);
		expect(dialog.status()).toBe(en.conflictSelectedLocal);
		dialog.click(en.conflictUseRemote);
		expect(dialog.pressed()).toEqual([en.conflictUseRemote]);
		expect(dialog.selected()).toEqual([en.conflictUseRemote]);
		expect(dialog.status()).toBe(en.conflictSelectedRemote);
		dialog.click(en.conflictKeepBoth);
		expect(dialog.selected()).toEqual([en.conflictKeepBoth]);
		expect(dialog.status()).toBe(en.conflictSelectedBoth);
		dialog.type('my own text');
		expect(dialog.selected()).toEqual([en.conflictUseEntered]);
		expect(dialog.status()).toBe(en.conflictSelectedEdited);
		// Typing a version back in is not an edit.
		dialog.type('theirs');
		expect(dialog.selected()).toEqual([en.conflictUseRemote]);
		dialog.type('mine');
		expect(dialog.selected()).toEqual([en.conflictUseLocal]);
		expect((dialog.modal as ConflictModal).enteredTexts).toEqual({});
		// Text put together from both versions can be made again, so it counts as no edit either.
		dialog.click(en.conflictKeepBoth);
		expect((dialog.modal as ConflictModal).enteredTexts).toEqual({});
		// A text field turns CRLF into LF.
		const windows = openTextConflict(undefined, { localText: 'a\r\nb' });
		windows.type('other');
		windows.type('a\nb');
		expect(windows.selected()).toEqual([en.conflictUseLocal]);
	});

	it('offers answers from an earlier dialog again when the conflict changed', () => {
		const mine: Choices = { 'a.md': { kind: 'custom-text', text: 'my merge' } };
		const dialog = openTextConflict(mine);
		expect(dialog.editor()?.value).toBe('my merge');
		expect(dialog.selected()).toEqual([en.conflictUseEntered]);
		expect(dialog.status()).toBe(en.conflictSelectedKept);
		// Looking at the new versions does not cost the text.
		dialog.type('my corrected merge');
		dialog.click(en.conflictUseRemote);
		expect(dialog.editor()?.value).toBe('theirs');
		expect((dialog.modal as ConflictModal).enteredTexts).toEqual({ 'a.md': 'my corrected merge' });
		expect((dialog.modal as ConflictModal).enteredChoices).toEqual({});
		dialog.click(en.conflictUseEntered);
		expect(dialog.editor()?.value).toBe('my corrected merge');
		expect((dialog.modal as ConflictModal).enteredChoices).toMatchObject({ 'a.md': { text: 'my corrected merge' } });

		expect(openTextConflict({ 'a.md': { kind: 'use-remote' } }).selected()).toEqual([en.conflictUseRemote]);
		const both = openTextConflict({ 'a.md': { kind: 'custom-text', text: 'old', fromBoth: true } }, { remoteText: 'newer' });
		expect(both.selected()).toEqual([en.conflictKeepBoth]);
		expect(both.editor()?.value).toBe('mine\n\nnewer');

		// The host deleted the file meanwhile: the text is still there, but "use remote" would now delete the note.
		const deleted = { remoteExists: false, remoteText: '' };
		expect(openTextConflict(mine, deleted).selected()).toEqual([en.conflictUseEntered]);
		expect(openTextConflict(mine, deleted).texts()).toEqual(['my merge']);
		const plain = openTextConflict({ 'a.md': { kind: 'use-remote' } }, deleted);
		expect([plain.selected(), plain.pressed()]).toEqual([[en.conflictUseLocal], [en.conflictUseLocal]]);
		expect(openTextConflict(mine, { isBinary: true }).texts()).toEqual(['my merge']);
		expect(openTextConflict(undefined, { isBinary: true }).texts()).toEqual([]);
	});

	it('still shows text for files that an earlier round settled', () => {
		const dialog = openTextConflict({ 'b.md': { kind: 'custom-text', text: 'for b' }, 'c.md': { kind: 'use-remote' } });
		expect(dialog.texts()).toEqual(['mine', 'for b']);
		expect(Object.keys((dialog.modal as ConflictModal).enteredTexts)).toEqual(['b.md']);
	});

	/** A plugin whose dialogs really open and close, with the sync results under control. */
	const withDialogs = async (run: (tools: {
		sync: (result: Record<string, unknown>, trigger?: 'auto' | 'manual') => Promise<boolean>;
		next: (result: Record<string, unknown>) => void;
		opened: ReturnType<typeof drive>[];
		closed: Modal[];
		notices: string[];
		passed: string[];
		allowed: (isEncrypted?: boolean) => string;
		viewSync: (mode: 'direct' | 'pull-request') => Promise<boolean>;
	}) => Promise<void>, mapping: FolderMapping = activeMapping()) => {
		const base = createDefaultPersistedData();
		const { plugin, notices } = makePlugin({ ...base, settings: { ...base.settings, locale: 'en', mappings: [mapping] } });
		const errors: string[] = [];
		const passed: string[] = [];
		(plugin.app as unknown as { workspace: { layoutReady: boolean } }).workspace.layoutReady = true;
		const opened: ReturnType<typeof drive>[] = [];
		const closed: Modal[] = [];
		const open = vi.spyOn(Modal.prototype, 'open').mockImplementation(function (this: Modal) {
			Object.assign(this, { contentEl: new FakeElement(), modalEl: new FakeElement() });
			void this.onOpen();
			opened.push(drive(this));
		});
		const close = vi.spyOn(Modal.prototype, 'close').mockImplementation(function (this: Modal) {
			closed.push(this);
			this.onClose();
		});
		let result: Record<string, unknown> = {};
		const next = (value: Record<string, unknown>) => {
			result = { conflicts: [], secretFindings: [], message: '', ...value };
		};
		Object.assign(plugin, {
			engine: { executeSync: () => Promise.resolve(result) },
			notify: (level: string, message: string) => (level === 'error' ? errors : passed).push(message),
		});
		type Execute = (m: FolderMapping, t: MappingTarget, options: object, trigger: string) => Promise<boolean>;
		const execute = (plugin as unknown as { executeTargetWithModals: Execute }).executeTargetWithModals.bind(plugin);
		try {
			await run({
				next, opened, closed, notices, passed,
				allowed: (isEncrypted = false) => Array.from(readApprovedSecrets(plugin.app.secretStorage, 'tgt-1', isEncrypted)).join(),
				sync: (value, trigger = 'auto') => {
					next(value);
					return plugin.syncMapping(mapping, trigger) as unknown as Promise<boolean>;
				},
				viewSync: (mode) => execute(mapping, mapping.targets[0]!, { overrideBranchMode: mode }, 'manual'),
			});
		} finally {
			open.mockRestore();
			close.mockRestore();
		}
		expect(errors).toEqual([]);
	};
	const leak = (path: string) => ({
		status: 'blocked-secret',
		secretFindings: [{ path, line: 1, ruleId: 'r', ruleLabel: 'Token', redactedPreview: '***', fingerprint: `f-${path}`, approvalKey: `k-${path}` }],
	});
	const conflict = (...paths: string[]) => ({
		status: 'needs-conflict-resolution', conflicts: paths, conflictItems: paths.map((path) => conflictOn(path)),
	});
	const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

	it('closes a dialog once a scheduled sync settles its question, and says so', () =>
		withDialogs(async ({ sync, opened, closed, notices }) => {
			await sync(conflict('a.md'));
			await sync(conflict('a.md'));
			expect([opened.length, closed.length]).toEqual([1, 0]);
			await sync({ status: 'noop' }, 'manual');
			expect(closed).toHaveLength(0);
			await sync({ status: 'noop' });
			expect(closed).toHaveLength(1);
			expect(notices).toEqual(['Notes: The open dialog was closed because there is nothing left to decide.']);
		}));

	it('settles a waiting manual sync when a scheduled sync closes its dialog', () =>
		withDialogs(async ({ sync, next, viewSync, opened, closed }) => {
			next(conflict('a.md'));
			const waiting = viewSync('direct');
			await settle();
			expect(opened).toHaveLength(1);
			await sync({ status: 'noop' });
			expect(closed).toHaveLength(1);
			await expect(waiting).resolves.toBe(false);
		}));

	it('keeps a dialog of the other branch mode open, because the scheduled sync did not answer it', () =>
		withDialogs(async ({ sync, next, viewSync, opened, closed }) => {
			next(conflict('a.md'));
			void viewSync('pull-request');
			await settle();
			expect(opened).toHaveLength(1);
			await sync({ status: 'synced' });
			await sync({ status: 'noop' });
			expect(closed).toHaveLength(0);
		}));

	it('keeps text the user entered when the conflict is gone, and does not pretend to apply it', () =>
		withDialogs(async ({ sync, opened, closed }) => {
			await sync(conflict('a.md'));
			opened[0]?.type('half a sentence');
			await sync({ status: 'synced' });
			expect(closed).toHaveLength(0);
			expect(opened[0]?.alert()).toContain('did not use the text you entered for a.md');
			expect(opened[0]?.isDisabled(en.conflictApply)).toBe(true);
			expect(opened[0]?.isDisabled(en.secretClose)).toBe(false);
			expect(opened[0]?.editor()).toMatchObject({ value: 'half a sentence', readOnly: true, disabled: false });
			// A new question must not take the text away either.
			await sync(conflict('b.md'));
			expect([opened.length, closed.length]).toEqual([1, 0]);
		}));

	it('says so when the conflict disappeared right before the text was applied', () =>
		withDialogs(async ({ next, viewSync, opened, closed, passed }) => {
			next(conflict('a.md'));
			const waiting = viewSync('direct');
			await settle();
			opened[0]?.type('my merge');
			next({ status: 'synced', message: 'done', unusedResolutions: ['a.md'] });
			opened[0]?.click(en.conflictApply);
			await settle();
			expect(closed).toHaveLength(0);
			expect(opened[0]?.alert()).toContain('did not use the text you entered');
			expect(opened[0]?.isDisabled(en.conflictApply)).toBe(true);
			// The sync itself went through, so it is reported as done.
			expect(passed).toEqual(['done']);
			await expect(waiting).resolves.toBe(true);
		}));

	it('carries entered text into the next dialog when the host changed again', () =>
		withDialogs(async ({ sync, next, opened }) => {
			await sync(conflict('a.md'));
			opened[0]?.type('my merge');
			next({ ...conflict('a.md'), conflictItems: [conflictOn('a.md', 'newer')] });
			opened[0]?.click(en.conflictApply);
			await settle();
			expect(opened).toHaveLength(2);
			expect(opened[1]?.editor()?.value).toBe('my merge');
			expect(opened[1]?.status()).toBe(en.conflictSelectedKept);
		}));

	it('never replaces an open dialog on a scheduled sync, whatever that one would ask', () =>
		withDialogs(async ({ sync, opened, closed }) => {
			await sync(conflict('a.md'));
			opened[0]?.click(en.conflictUseRemote);
			await sync(conflict('a.md', 'b.md'));
			await sync(leak('c.md'));
			expect([opened.length, closed.length]).toEqual([1, 0]);
			expect(opened[0]?.selected()).toEqual([en.conflictUseRemote]);
		}));

	it('puts the secret dialog on top of the conflict dialog, so canceling it keeps the entered text', () =>
		withDialogs(async ({ sync, next, opened, closed }) => {
			await sync(conflict('a.md'));
			opened[0]?.type('text with a token');
			next(leak('a.md'));
			opened[0]?.click(en.conflictApply);
			await settle();
			expect(opened).toHaveLength(2);
			expect(closed).toHaveLength(0);
			await sync(conflict('a.md'));
			expect(opened).toHaveLength(2);
			opened[1]?.click(en.secretCancel);
			await settle();
			expect(closed).toEqual([opened[1]?.modal]);
			expect(opened[0]?.editor()?.value).toBe('text with a token');
			expect(opened[0]?.isDisabled(en.conflictApply)).toBe(false);
			// The conflict dialog is known again, so nothing opens a second one.
			await sync(conflict('a.md'));
			expect(opened).toHaveLength(2);

			next(leak('a.md'));
			opened[0]?.click(en.conflictApply);
			await settle();
			next({ status: 'synced' });
			opened[2]?.click(en.secretOverride);
			await settle();
			expect(closed).toEqual([opened[1]?.modal, opened[2]?.modal, opened[0]?.modal]);
		}));

	it('keeps typed text while the user looks at another version', () =>
		withDialogs(async ({ sync, opened, closed }) => {
			await sync(conflict('a.md'));
			opened[0]?.type('half a sentence');
			opened[0]?.click(en.conflictUseRemote);
			await sync({ status: 'noop' });
			expect(closed).toHaveLength(0);
			expect(opened[0]?.alert()).toContain('a.md');
			expect(opened[0]?.editor()?.value).toBe('half a sentence');
			expect(opened[0]?.selected()).toEqual([en.conflictUseEntered]);
		}));

	it('keeps the conflict dialog known when one secret dialog replaces another', () =>
		withDialogs(async ({ sync, next, viewSync, opened, closed }) => {
			await sync(conflict('a.md'));
			opened[0]?.type('text with a token');
			next(leak('a.md'));
			opened[0]?.click(en.conflictApply);
			await settle();
			void viewSync('direct');
			await settle();
			expect(closed).toEqual([opened[1]?.modal]);
			opened[2]?.click(en.secretCancel);
			await settle();
			// Closed by the user, so the next scheduled sync does not ask again, and the conflict dialog can be settled.
			await sync(conflict('a.md'));
			expect(opened).toHaveLength(3);
			await sync({ status: 'noop' });
			expect(opened[0]?.alert()).toContain('a.md');
		}));

	it('settles the conflict dialog together with the secret dialog on top of it', () =>
		withDialogs(async ({ sync, next, opened, closed }) => {
			await sync(conflict('a.md'));
			opened[0]?.type('text with a token');
			next(leak('a.md'));
			opened[0]?.click(en.conflictApply);
			await settle();
			await sync({ status: 'noop' });
			await settle();
			expect(closed).toEqual([opened[1]?.modal]);
			expect(opened[0]?.alert()).toContain('a.md');
			expect(opened[0]?.isDisabled(en.conflictApply)).toBe(true);
			// The question is settled, so a new conflict in the same file is asked again.
			opened[0]?.click(en.secretClose);
			await sync(conflict('a.md'));
			expect(opened).toHaveLength(3);
		}));

	it('shows unused text again when the dialog was closed while its answers were on their way', () =>
		withDialogs(async ({ sync, next, opened }) => {
			await sync(conflict('a.md'));
			opened[0]?.type('my merge');
			next({ status: 'synced', unusedResolutions: ['a.md'] });
			opened[0]?.click(en.conflictApply);
			opened[0]?.click(en.conflictCancel);
			await settle();
			expect(opened).toHaveLength(2);
			expect(opened[1]?.texts()).toEqual(['my merge']);
			expect(opened[1]?.alert()).toContain('a.md');
		}));

	it('switches back to typed text only where the text was meant to be used', () =>
		withDialogs(async ({ sync, next, opened }) => {
			await sync(conflict('a.md', 'b.md'));
			const editors = () => opened[0]?.texts();
			opened[0]?.type('for a');
			opened[0]?.typeInto(1, 'for b');
			opened[0]?.clickIn(1, en.conflictUseRemote);
			next({ status: 'synced', unusedResolutions: ['a.md'] });
			opened[0]?.click(en.conflictApply);
			await settle();
			expect(editors()).toEqual(['for a', 'theirs']);
		}));

	it('tells mirrors of a repository apart in the secret dialog', () => {
		const base = createDefaultPersistedData();
		const account = (id: string, label: string, apiBaseUrl: string): ProviderAccount => ({
			id, kind: 'forgejo', label, apiBaseUrl, secretKeyId: id, allowInsecureLocalhost: false,
		});
		const describe = (accounts: ProviderAccount[]) => {
			const { plugin } = makePlugin({ ...base, settings: { ...base.settings, accounts } });
			const { target } = makeMapping({}, { accountId: 'a' });
			return (plugin as unknown as { describeTarget: (target: MappingTarget) => string }).describeTarget(target);
		};
		const first = account('a', 'Forgejo', 'https://codeberg.org/api/v1');
		expect(describe([first, account('b', 'Home', 'https://git.home/api/v1')])).toBe('Forgejo: posido/vault@main');
		expect(describe([first, account('b', 'Forgejo', 'https://git.home/api/v1')])).toBe(
			'Forgejo (https://codeberg.org/api/v1): posido/vault@main',
		);
	});

	it('remembers a permanent approval as a checksum and then pushes', () =>
		withDialogs(async ({ sync, next, opened, closed, allowed, passed }) => {
			await sync(leak('a.md'));
			expect(opened[0]?.modal).toBeInstanceOf(SecretGuardModal);
			next({ status: 'synced', message: 'pushed' });
			expect(opened[0]?.says()).toContain('Upload to: posido/vault@main');
			opened[0]?.click(en.secretAllowAlways);
			await settle();
			expect(allowed()).toBe('k-a.md');
			expect(passed).toEqual(['pushed']);
			expect(closed).toHaveLength(1);
			await sync(leak('b.md'));
			opened[1]?.click(en.secretOverride);
			await settle();
			expect(allowed()).toBe('k-a.md');
		}));

	it('reports decisions that no conflict needed any more', async () => {
		const provider = new MockProvider();
		const device = new Device(makeMapping(), provider);
		await device.write('a.md', 'one');
		await device.sync();
		const resolvedConflicts = { 'a.md': { kind: 'custom-text' as const, text: 'late' } };
		expect(await device.sync({ resolvedConflicts })).toMatchObject({ status: 'noop', unusedResolutions: ['a.md'] });
		await device.write('b.md', 'two');
		expect(await device.sync({ resolvedConflicts })).toMatchObject({ status: 'synced', unusedResolutions: ['a.md'] });
		await device.write('a.md', 'mine');
		await provider.seedRemoteFile('main', 'a.md', 'theirs');
		expect(await device.sync({ resolvedConflicts })).toMatchObject({ status: 'synced', unusedResolutions: [] });
		expect(await device.read('a.md')).toBe('late');
	});

	it('logs a warning that repeats on every scheduled sync only once', async () => {
		const provider = new MockProvider();
		const device = new Device(makeMapping(), provider);
		await device.write('token.md', `token ghp_${'a1B2c3D4e5F6'.repeat(3)}`);
		const warnings = () => device.data.recentLogs.filter((log) => log.level === 'warn');
		expect((await device.sync()).status).toBe('blocked-secret');
		expect((await device.sync()).status).toBe('blocked-secret');
		expect(warnings()).toHaveLength(1);
		// The sync in between has nothing to transfer and logs nothing, but the problem was gone.
		await device.vault.trashFile('Notes/token.md');
		expect((await device.sync()).status).toBe('noop');
		await device.write('token.md', `token ghp_${'a1B2c3D4e5F6'.repeat(3)}`);
		expect((await device.sync()).status).toBe('blocked-secret');
		expect(warnings()).toHaveLength(2);
	});

	it('gives an approval under encryption only for encrypted uploads', () =>
		withDialogs(
			async ({ sync, next, opened, allowed }) => {
				await sync(leak('a.md'));
				next({ status: 'synced' });
				opened[0]?.click(en.secretAllowAlways);
				await settle();
				expect([allowed(), allowed(true)]).toEqual(['', 'k-a.md']);
			},
			{ ...activeMapping(), encryption: encrypted() },
		));

	it('uploads credentials that were allowed for good until they change', async () => {
		const secrets = new Map<string, string>();
		const store = { getSecret: (id: string) => secrets.get(id) ?? null, setSecret: (id: string, value: string) => void secrets.set(id, value) };
		const provider = new MockProvider();
		const device = new Device(makeMapping(), provider, {
			getApprovedSecretKeys: (mapping, target) => readApprovedSecrets(store, target.id, mapping.encryption.enabled),
		});
		const token = `ghp_${'a1B2c3D4e5F6'.repeat(3)}`;
		await device.write('a.md', `key ${token}`);
		const { secretFindings } = await device.sync();
		const keys = secretFindings.flatMap((finding) => finding.approvalKey ?? []);
		approveSecrets(store, 'another-target', false, keys);
		expect((await device.sync()).status).toBe('blocked-secret');
		approveSecrets(store, device.pair.target.id, false, keys);
		expect(Array.from(secrets.values()).join()).toMatch(/^[0-9a-f]{16},[0-9a-f]{16}$/);
		expect((await device.sync()).status).toBe('synced');
		await device.write('a.md', `Edited.\n\nThe key is ${token} now.`);
		expect((await device.sync()).status).toBe('synced');
		// Merged text is checked separately, and approvals count there as well.
		await provider.seedRemoteFile('main', 'a.md', `Edited.\n\nThe key is ${token} now.\n\nHost`);
		await device.write('a.md', `Mine.\n\nThe key is ${token} now.`);
		const resolvedConflicts = { 'a.md': { kind: 'custom-text' as const, text: `Merged ${token}` } };
		expect((await device.sync({ resolvedConflicts })).status).toBe('synced');
		await device.write('b.md', `key ${token}`);
		expect((await device.sync()).secretFindings.map((finding) => finding.path)).toEqual(['b.md']);
		clearApprovedSecrets(store, device.pair.target.id);
		await device.write('a.md', `key ${token}`);
		expect((await device.sync()).secretFindings.map((finding) => finding.path)).toEqual(['a.md', 'b.md']);
	});

	it('ends permanent approvals with the repository, the mapping, or the encryption they were given for', async () => {
		const base = createDefaultPersistedData();
		const { plugin, secrets } = makePlugin({ ...base, settings: { ...base.settings, mappings: [activeMapping()] } });
		const store = plugin.app.secretStorage;
		const read = (id: string, isEncrypted = false) => Array.from(readApprovedSecrets(store, id, isEncrypted));
		approveSecrets(store, 'tgt-1', false, ['k1', 'k2', 'k1']);
		approveSecrets(store, 'tgt-1', true, ['k3']);
		// Given for encrypted uploads, so it does not count for readable ones.
		expect([read('tgt-1'), read('tgt-1', true)]).toEqual([['k1', 'k2'], ['k1', 'k2', 'k3']]);
		await plugin.saveMapping({ ...activeMapping(), label: 'Renamed' }, '');
		expect(read('tgt-1')).toEqual(['k1', 'k2']);
		const [target] = activeMapping().targets;
		await plugin.saveMapping({ ...activeMapping(), targets: [{ ...target!, repo: 'other' }] }, '');
		expect(Array.from(secrets.values()).filter(Boolean)).toEqual([]);
		const moved = plugin.settings.mappings[0]?.targets[0]?.id ?? '';
		approveSecrets(store, moved, false, ['k4']);
		await plugin.deleteMapping('map-1');
		expect([read(moved), Array.from(secrets.values()).filter(Boolean)]).toEqual([[], []]);
	});

	it('leaves nothing readable when a mapping moves to a new repository together with encryption', async () => {
		const [readable, fresh] = [new MockProvider(), new MockProvider()];
		let provider = readable;
		const deps = { getProvider: () => Promise.resolve(provider) };
		const [first, second] = [new Device(makeMapping(), readable, deps), new Device(makeMapping(), readable, deps)];
		for (const name of ['a.md', 'b.md', 'c.md']) await first.write(name, `text of ${name}`);
		await first.sync();
		await second.sync();
		provider = fresh;
		for (const device of [first, second]) {
			const { plugin } = makePlugin(device.data);
			const { mapping, target } = device.pair;
			await plugin.saveMapping({ ...mapping, encryption: encrypted(), targets: [{ ...target, repo: 'fresh' }] }, 'correct horse');
			const saved = plugin.settings.mappings[0]!;
			expect(saved.targets[0]?.id).not.toBe(target.id);
			device.data = (plugin as unknown as { persisted: GitWeavePersistedData }).persisted;
			device.pair = { mapping: saved, target: saved.targets[0]! };
			expect(['synced', 'noop']).toContain((await device.sync()).status);
			for (const name of ['a.md', 'b.md', 'c.md']) {
				expect(await device.read(name)).toBe(`text of ${name}`);
				expect(isEncryptedEnvelope(fresh.branches.get('main')?.files.get(name)?.bytes ?? new Uint8Array())).toBe(true);
			}
		}
		expect(remotePaths(fresh)).toEqual(['a.md', 'b.md', 'c.md']);
		expect(remoteText(readable, 'a.md')).toBe('text of a.md');
	});

	it('returns entered text when the note changed while the sync was running', async () => {
		const provider = new MockProvider();
		const device = new Device(makeMapping({ direction: 'pull-only' }), provider);
		await provider.seedRemoteFile('main', 'a.md', 'one');
		await device.sync();
		await device.write('a.md', 'mine');
		await provider.seedRemoteFile('main', 'a.md', 'theirs');
		const snapshot = device.vault.writeBinary.bind(device.vault);
		vi.spyOn(device.vault, 'writeBinary').mockImplementation(async (path, bytes) => {
			await snapshot(path, bytes);
			if (path.startsWith('_gitweave-backups/')) await snapshot('Notes/a.md', utf8ToBytes('typed meanwhile'));
		});
		const resolvedConflicts = { 'a.md': { kind: 'custom-text' as const, text: 'merged' } };
		expect(await device.sync({ resolvedConflicts })).toMatchObject({ status: 'synced', conflicts: ['a.md'], unusedResolutions: ['a.md'] });
		expect(await device.read('a.md')).toBe('typed meanwhile');
	});

	it('treats a limit with a later time as the same problem', async () => {
		const device = new Device(makeMapping(), new MockProvider());
		let minute = 10;
		vi.spyOn(device.provider, 'getBranchHeadTree').mockImplementation(() =>
			Promise.reject(new Error(`The host's request limit is reached (HTTP 429). Try again after 14:${minute++}.`)),
		);
		await device.sync();
		await device.sync();
		expect(device.data.recentLogs.map((log) => log.message.slice(-6))).toEqual(['14:11.']);
	});

	it('names the same time for the whole wait at a request limit', async () => {
		const start = Date.UTC(2026, 11, 25, 12, 0, 0);
		const now = vi.spyOn(Date, 'now').mockReturnValue(start);
		try {
			const response = jsonResponse(403, { message: 'API rate limit exceeded' }, {
				'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(start / 1000 + 2500),
			});
			const github = new GitHubProvider({ apiBaseUrl: 'https://api.github.com', token: 't', sleep: noSleep, transport: () => Promise.resolve(response) });
			const message = () => github.readBlob('o', 'r', 'a'.repeat(40)).then(() => '', (error: Error) => error.message);
			const first = await message();
			expect(first).toContain(`Try again after ${formatLocalTime(new Date(start + 42 * 60 * 1000), 'en')}.`);
			now.mockReturnValue(start + 10 * 60 * 1000);
			expect(await message()).toBe(first);
		} finally {
			now.mockRestore();
		}
	});

	it('keeps a one-minute interval although timers fire a little early', () => {
		const plugin = activePlugin();
		let tick: () => void = () => undefined;
		vi.stubGlobal('window', { setInterval: (callback: () => void) => ((tick = callback), 1) });
		const now = vi.spyOn(Date, 'now');
		const runs: number[] = [];
		Object.assign(plugin, {
			lastIntervalRunMs: new Map(),
			pendingIntervalRuns: new Set(),
			registerInterval: () => undefined,
			syncMapping: () => (runs.push(Date.now()), { finally: (done: () => void) => done() }),
		});
		const start = 1_000_000;
		try {
			(plugin as unknown as { registerScheduler: () => void }).registerScheduler();
			for (const offset of [0, 29_995, 59_990, 89_985, 119_980]) {
				now.mockReturnValue(start + offset);
				tick();
			}
		} finally {
			now.mockRestore();
			vi.unstubAllGlobals();
		}
		expect(runs.map((ms) => ms - start)).toEqual([0, 59_990, 119_980]);
	});
});
