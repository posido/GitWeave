import { describe, expect, it } from 'vitest';
import type {
	FolderMapping,
	GitWeavePersistedData,
	MappingTarget,
	PullRequestResult,
} from '../src/types';
import { generateSaltBase64 } from '../src/crypto/e2ee';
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
import { GitWeaveSyncEngine } from '../src/sync/engine';
import {
	BACKUP_ROOT_DIR,
	createPreApplySnapshot,
	recordSnapshotWrittenFile,
	restoreSnapshot,
	type VaultFileEntry,
	type VaultStorageAdapter,
} from '../src/sync/snapshots';
import { bytesToUtf8, gitBlobSha1Hex, utf8ToBytes } from '../src/util/encoding';
import { normalizePosixPath, stripPrefix } from '../src/util/paths';
import { createDefaultPersistedData, DEFAULT_ENCRYPTION, DEFAULT_PRIVACY_GATE } from '../src/util/settings-healer';

class InMemoryVault implements VaultStorageAdapter {
	readonly files = new Map<string, Uint8Array>();
	readonly folders = new Set<string>(['']);
	readonly trashed: string[] = [];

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
		const data = this.files.get(clean);
		if (!data) {
			return Promise.reject(new Error(`Missing file ${clean}`));
		}
		return Promise.resolve(new Uint8Array(data));
	}

	writeBinary(filePath: string, data: Uint8Array): Promise<void> {
		const clean = normalizePosixPath(filePath);
		const parts = clean.split('/');
		let dir = '';
		for (let i = 0; i < parts.length - 1; i += 1) {
			const seg = parts[i] ?? '';
			dir = dir ? `${dir}/${seg}` : seg;
			this.folders.add(dir);
		}
		this.files.set(clean, new Uint8Array(data));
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
		const existing = this.files.get(cleanOld);
		if (!existing) {
			return Promise.reject(new Error(`Missing ${cleanOld}`));
		}
		this.files.delete(cleanOld);
		this.files.set(cleanNew, existing);
		return Promise.resolve();
	}

	trashFile(filePath: string): Promise<void> {
		const clean = normalizePosixPath(filePath);
		this.files.delete(clean);
		this.trashed.push(clean);
		return Promise.resolve();
	}
}

class InMemoryForgeProvider implements GitForgeProvider {
	readonly kind = 'github' as const;
	private commitCounter = 0;
	readonly branches = new Map<string, { commitSha: string; files: Map<string, { sha: string; bytes: Uint8Array }> }>();
	readonly blobs = new Map<string, Uint8Array>();
	readonly commits = new Map<string, { sha: string; message: string; snapshot: Map<string, Uint8Array> }>();
	readonly pullRequests: PullRequestResult[] = [];
	readonly commitRequests: AtomicCommitRequest[] = [];

	constructor() {
		this.branches.set('main', { commitSha: 'init-0', files: new Map() });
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
			isPrivate: true,
		});
	}

	createRepository(params: CreateRepositoryParams): Promise<RemoteRepository> {
		const owner = params.owner || 'posido';
		return Promise.resolve({
			owner,
			name: params.name,
			fullName: `${owner}/${params.name}`,
			defaultBranch: 'main',
			isPrivate: params.isPrivate ?? true,
		});
	}

	listBranches(): Promise<string[]> {
		return Promise.resolve(Array.from(this.branches.keys()));
	}

	getBranchHeadTree(_o: string, _r: string, branch: string): Promise<RemoteBranchTree> {
		const state = this.branches.get(branch);
		if (!state) {
			return Promise.resolve({ branch, commitSha: null, treeSha: null, entries: [], isEmptyRepo: true });
		}
		const entries = Array.from(state.files.entries()).map(([path, info]) => ({
			path,
			sha: info.sha,
			size: info.bytes.byteLength,
			type: 'blob' as const,
		}));
		return Promise.resolve({
			branch,
			commitSha: state.commitSha,
			treeSha: state.commitSha,
			entries,
			isEmptyRepo: false,
		});
	}

	readBlob(_o: string, _r: string, blobSha: string): Promise<Uint8Array> {
		const found = this.blobs.get(blobSha);
		if (!found) {
			return Promise.reject(new Error(`Missing blob ${blobSha}`));
		}
		return Promise.resolve(new Uint8Array(found));
	}

	async commitAtomicBatch(params: AtomicCommitRequest): Promise<AtomicCommitResult> {
		this.commitRequests.push(params);
		const baseBranchState = this.branches.get(params.baseBranch);
		const existingTarget = this.branches.get(params.targetBranch);
		const branchCreated = !existingTarget;
		const nextFiles = new Map(existingTarget?.files ?? baseBranchState?.files ?? []);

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
			nextFiles.set(change.path, { sha, bytes: new Uint8Array(bytes) });
		}

		this.commitCounter += 1;
		const commitSha = `commit-${this.commitCounter}`;
		this.branches.set(params.targetBranch, { commitSha, files: nextFiles });
		const snap = new Map<string, Uint8Array>();
		for (const [k, v] of nextFiles.entries()) {
			snap.set(k, new Uint8Array(v.bytes));
		}
		this.commits.set(commitSha, { sha: commitSha, message: params.message, snapshot: snap });
		return { commitSha, branch: params.targetBranch, branchCreated };
	}

	ensurePullRequest(params: EnsurePullRequestParams): Promise<PullRequestResult> {
		const existing = this.pullRequests.find((pr) => pr.branch === params.headBranch);
		if (existing) {
			return Promise.resolve({ ...existing, created: false });
		}
		const pr: PullRequestResult = {
			number: this.pullRequests.length + 1,
			url: `https://github.com/${params.owner}/${params.repo}/pull/${this.pullRequests.length + 1}`,
			title: params.title,
			branch: params.headBranch,
			created: true,
		};
		this.pullRequests.push(pr);
		return Promise.resolve(pr);
	}

	listFileHistory(_o: string, _r: string, _b: string, remotePath: string): Promise<FileCommitEntry[]> {
		const entries: FileCommitEntry[] = [];
		for (const commit of Array.from(this.commits.values()).reverse()) {
			if (commit.snapshot.has(remotePath)) {
				entries.push({
					sha: commit.sha,
					shortSha: commit.sha,
					message: commit.message,
					authorName: 'posido',
					dateIso: '2026-12-24T08:00:00Z',
					url: `https://github.com/posido/vault/commit/${commit.sha}`,
				});
			}
		}
		return Promise.resolve(entries);
	}

	readFileAtCommit(_o: string, _r: string, commitSha: string, remotePath: string): Promise<Uint8Array> {
		const commit = this.commits.get(commitSha);
		const file = commit?.snapshot.get(remotePath);
		if (!file) {
			return Promise.reject(new Error(`Missing ${remotePath} at ${commitSha}`));
		}
		return Promise.resolve(new Uint8Array(file));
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
		return Promise.resolve([]);
	}

	compareCommits(_o: string, _r: string, baseSha: string, headSha: string): Promise<CommitComparisonResult> {
		if (baseSha === headSha) {
			return Promise.resolve({ status: 'identical', commits: [], truncated: false });
		}
		return Promise.resolve({ status: 'ahead', commits: [], truncated: false });
	}

	upsertNoteShare(params: UpsertNoteShareParams): Promise<NoteShareResult> {
		return Promise.resolve({
			id: params.existingId ?? 'share-1',
			url: 'https://gist.github.com/share-1',
			updated: Boolean(params.existingId),
		});
	}

	listIssues(): Promise<RemoteIssue[]> {
		return Promise.resolve([]);
	}

	getIssue(): Promise<null> {
		return Promise.resolve(null);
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
			updatedAt: '2026-12-24T08:00:00Z',
		});
	}

	updateIssueState(_o: string, _r: string, issueNumber: number, state: 'open' | 'closed'): Promise<RemoteIssue> {
		return Promise.resolve({
			number: issueNumber,
			title: `Issue #${issueNumber}`,
			body: '',
			state,
			labels: [],
			url: `https://github.com/posido/vault/issues/${issueNumber}`,
			author: 'posido',
			updatedAt: '2026-12-24T08:00:00Z',
		});
	}
}

function makeMappingAndTarget(overrides: Partial<FolderMapping> = {}, targetOverrides: Partial<MappingTarget> = {}) {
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

describe('two-device sync engine integration', () => {
	it('syncs GWV2 E2EE notes across two devices without sharing salt, merges edits, and restores from Time-Machine', async () => {
		const remote = new InMemoryForgeProvider();
		const { mapping: mappingA, target } = makeMappingAndTarget({
			encryption: {
				enabled: true,
				secretKeyId: 'gitweave-e2ee-map-1',
				saltBase64: '',
				kdfIterations: 100000,
			},
		});
		const { mapping: mappingB } = makeMappingAndTarget({
			encryption: {
				enabled: true,
				secretKeyId: 'gitweave-e2ee-map-1',
				saltBase64: generateSaltBase64(),
				kdfIterations: 100000,
			},
		});

		const vaultA = new InMemoryVault();
		await vaultA.ensureFolder('Notes');
		let dataA: GitWeavePersistedData = createDefaultPersistedData();
		const engineA = new GitWeaveSyncEngine({
			vault: vaultA,
			getProvider: () => Promise.resolve(remote),
			getE2eePassphrase: () => Promise.resolve('shared-device-passphrase'),
			getPersistedData: () => dataA,
			savePersistedData: (next) => {
				dataA = next;
				return Promise.resolve();
			},
		});

		const vaultB = new InMemoryVault();
		await vaultB.ensureFolder('Notes');
		let dataB: GitWeavePersistedData = createDefaultPersistedData();
		const engineB = new GitWeaveSyncEngine({
			vault: vaultB,
			getProvider: () => Promise.resolve(remote),
			getE2eePassphrase: () => Promise.resolve('shared-device-passphrase'),
			getPersistedData: () => dataB,
			savePersistedData: (next) => {
				dataB = next;
				return Promise.resolve();
			},
		});

		// Device A creates a note and syncs (GWV2 ciphertext on remote)
		await vaultA.writeBinary('Notes/plan.md', utf8ToBytes('Line 1\nLine 2\nLine 3\nLine 4'));
		const pushA = await engineA.executeSync(mappingA, target);
		expect(pushA.status).toBe('synced');
		expect(pushA.appliedPushes).toBe(1);

		const remoteBlob = remote.branches.get('main')?.files.get('plan.md')?.bytes;
		expect(remoteBlob).toBeDefined();
		expect(bytesToUtf8((remoteBlob ?? new Uint8Array()).slice(0, 4))).toBe('GWV2');
		expect(bytesToUtf8(remoteBlob ?? new Uint8Array())).not.toContain('Line 1');

		// Device B pulls and decrypts using passphrase alone (independent of saltBase64)
		const pullB = await engineB.executeSync(mappingB, target);
		expect(pullB.status).toBe('synced');
		expect(pullB.appliedPulls).toBe(1);
		expect(bytesToUtf8(await vaultB.readBinary('Notes/plan.md'))).toBe('Line 1\nLine 2\nLine 3\nLine 4');

		// Non-overlapping concurrent edits auto-merge cleanly
		await vaultA.writeBinary('Notes/plan.md', utf8ToBytes('Line 1 (Device A)\nLine 2\nLine 3\nLine 4'));
		expect((await engineA.executeSync(mappingA, target)).status).toBe('synced');

		await vaultB.writeBinary('Notes/plan.md', utf8ToBytes('Line 1\nLine 2\nLine 3\nLine 4 (Device B)'));
		const mergeB = await engineB.executeSync(mappingB, target);
		expect(mergeB.status).toBe('synced');
		expect(mergeB.mergedFiles).toBe(1);
		expect(bytesToUtf8(await vaultB.readBinary('Notes/plan.md'))).toBe(
			'Line 1 (Device A)\nLine 2\nLine 3\nLine 4 (Device B)',
		);

		// Note Time-Machine fetches commit history & restores initial commit with visible _gitweave-backups snapshot
		const { entries: history } = await engineB.loadNoteHistory(mappingB, target, 'Notes/plan.md');
		expect(history.length).toBeGreaterThanOrEqual(2);
		const firstCommit = history[history.length - 1];
		expect(firstCommit).toBeDefined();
		const restored = await engineB.restoreNoteRevision(mappingB, target, firstCommit?.sha ?? '', 'Notes/plan.md', false);
		expect(restored.snapshotDir).toContain(`${BACKUP_ROOT_DIR}/`);
		expect(bytesToUtf8(await vaultB.readBinary('Notes/plan.md'))).toBe('Line 1\nLine 2\nLine 3\nLine 4');
	});

	it('rejects unencrypted remote payloads when E2EE is enabled (prevents downgrade attacks)', async () => {
		const remote = new InMemoryForgeProvider();
		const plain = utf8ToBytes('# Tampered unencrypted note');
		await remote.commitAtomicBatch({
			owner: 'posido',
			repo: 'vault',
			baseBranch: 'main',
			targetBranch: 'main',
			createBranchIfMissing: false,
			baseCommitSha: 'init-0',
			baseTreeSha: 'init-0',
			message: 'Inject plaintext',
			changes: [{ operation: 'create', path: 'tampered.md', content: plain }],
		});

		const { mapping, target } = makeMappingAndTarget({
			encryption: {
				enabled: true,
				secretKeyId: 'gitweave-e2ee-map-1',
				saltBase64: '',
				kdfIterations: 100000,
			},
		});
		const vault = new InMemoryVault();
		await vault.ensureFolder('Notes');
		let data = createDefaultPersistedData();
		const engine = new GitWeaveSyncEngine({
			vault,
			getProvider: () => Promise.resolve(remote),
			getE2eePassphrase: () => Promise.resolve('strong-passphrase'),
			getPersistedData: () => data,
			savePersistedData: (next) => {
				data = next;
				return Promise.resolve();
			},
		});

		const result = await engine.executeSync(mapping, target);
		expect(result.message).toMatch(/encryption does not match.*tampered\.md/i);
		expect(vault.fileExists('Notes/tampered.md')).toBe(false);
		expect(data.targetStates[target.id]?.files['tampered.md']).toBeUndefined();
	});

	it('blocks secret leaks before upload, fast-forwards repeated PR syncs on draft branch, and keeps target branch baseline intact', async () => {
		const remote = new InMemoryForgeProvider();
		const { mapping, target } = makeMappingAndTarget({}, { branchMode: 'pull-request' });
		const vault = new InMemoryVault();
		await vault.ensureFolder('Notes');
		let data = createDefaultPersistedData();

		const engine = new GitWeaveSyncEngine({
			vault,
			getProvider: () => Promise.resolve(remote),
			getE2eePassphrase: () => Promise.resolve(null),
			getPersistedData: () => data,
			savePersistedData: (next) => {
				data = next;
				return Promise.resolve();
			},
		});

		const leakedToken = ['ghp', '_1234567890abcdefghij1234567890'].join('');
		await vault.writeBinary('Notes/leak.md', utf8ToBytes(`Oops: ${leakedToken}`));

		const blocked = await engine.executeSync(mapping, target);
		expect(blocked.status).toBe('blocked-secret');
		expect(blocked.secretFindings.length).toBe(1);
		expect(remote.pullRequests).toHaveLength(0);

		// First clean draft PR sync
		await vault.writeBinary('Notes/leak.md', utf8ToBytes('Cleaned note v1.'));
		const prSync1 = await engine.executeSync(mapping, target);
		expect(prSync1.status).toBe('synced');
		expect(prSync1.pullRequest?.number).toBe(1);
		expect(remote.pullRequests).toHaveLength(1);
		// Target branch state must NOT be overwritten with the draft branch commit SHA
		expect(data.targetStates[target.id]?.lastCommitSha).not.toBe(prSync1.commitSha);

		// Second draft PR sync reuses the existing draft branch HEAD as parent
		await vault.writeBinary('Notes/leak.md', utf8ToBytes('Cleaned note v2.'));
		const prSync2 = await engine.executeSync(mapping, target);
		expect(prSync2.status).toBe('synced');
		expect(remote.commitRequests[1]?.baseCommitSha).toBe(prSync1.commitSha);
	});

	it('enforces secret guard on custom conflict resolutions and preserves deletes in delete-vs-edit conflicts', async () => {
		const remote = new InMemoryForgeProvider();
		const { mapping, target } = makeMappingAndTarget();
		const vault = new InMemoryVault();
		await vault.ensureFolder('Notes');
		let data = createDefaultPersistedData();

		const engine = new GitWeaveSyncEngine({
			vault,
			getProvider: () => Promise.resolve(remote),
			getE2eePassphrase: () => Promise.resolve(null),
			getPersistedData: () => data,
			savePersistedData: (next) => {
				data = next;
				return Promise.resolve();
			},
		});

		// Establish base state for two notes
		await vault.writeBinary('Notes/overlap.md', utf8ToBytes('line 1\nbase\nline 3'));
		await vault.writeBinary('Notes/del.md', utf8ToBytes('original text'));
		expect((await engine.executeSync(mapping, target)).status).toBe('synced');

		// Simulate remote edits to both notes
		await remote.commitAtomicBatch({
			owner: 'posido',
			repo: 'vault',
			baseBranch: 'main',
			targetBranch: 'main',
			createBranchIfMissing: false,
			baseCommitSha: remote.branches.get('main')?.commitSha ?? null,
			baseTreeSha: remote.branches.get('main')?.commitSha ?? null,
			message: 'Remote edits',
			changes: [
				{ operation: 'update', path: 'overlap.md', content: utf8ToBytes('line 1\nremote\nline 3') },
				{ operation: 'update', path: 'del.md', content: utf8ToBytes('remote updated') },
			],
		});

		// Local edits overlap.md and deletes del.md
		await vault.writeBinary('Notes/overlap.md', utf8ToBytes('line 1\nlocal\nline 3'));
		await vault.trashFile('Notes/del.md');

		const firstAttempt = await engine.executeSync(mapping, target);
		expect(firstAttempt.status).toBe('needs-conflict-resolution');
		expect(firstAttempt.conflicts.sort()).toEqual(['del.md', 'overlap.md']);

		// Resolving overlap.md with a leaked secret MUST be blocked
		const fakeSecret = ['ghp', '_1234567890abcdefghij1234567890'].join('');
		const blockedResolution = await engine.executeSync(mapping, target, {
			resolvedConflicts: {
				'overlap.md': { kind: 'custom-text', text: `secret=${fakeSecret}` },
				'del.md': { kind: 'use-local' },
			},
		});
		expect(blockedResolution.status).toBe('blocked-secret');

		// Resolving cleanly: custom text for overlap.md + use-local (delete!) for del.md
		const cleanResolution = await engine.executeSync(mapping, target, {
			resolvedConflicts: {
				'overlap.md': { kind: 'custom-text', text: 'line 1\nmerged\nline 3' },
				'del.md': { kind: 'use-local' },
			},
		});
		expect(cleanResolution.status).toBe('synced');
		expect(bytesToUtf8(await vault.readBinary('Notes/overlap.md'))).toBe('line 1\nmerged\nline 3');
		expect(vault.fileExists('Notes/del.md')).toBe(false);
		expect(remote.branches.get('main')?.files.has('del.md')).toBe(false);
	});

	it('persists baseline state on noop sync and trashes newly created files on snapshot rollback', async () => {
		const remote = new InMemoryForgeProvider();
		const content = utf8ToBytes('Identical on both sides');
		await remote.commitAtomicBatch({
			owner: 'posido',
			repo: 'vault',
			baseBranch: 'main',
			targetBranch: 'main',
			createBranchIfMissing: false,
			baseCommitSha: 'init-0',
			baseTreeSha: 'init-0',
			message: 'Seed identical',
			changes: [{ operation: 'create', path: 'same.md', content }],
		});

		const { mapping, target } = makeMappingAndTarget();
		const vault = new InMemoryVault();
		await vault.ensureFolder('Notes');
		await vault.writeBinary('Notes/same.md', content);
		let data = createDefaultPersistedData();
		const engine = new GitWeaveSyncEngine({
			vault,
			getProvider: () => Promise.resolve(remote),
			getE2eePassphrase: () => Promise.resolve(null),
			getPersistedData: () => data,
			savePersistedData: (next) => {
				data = next;
				return Promise.resolve();
			},
		});

		const noopRes = await engine.executeSync(mapping, target);
		expect(noopRes.status).toBe('noop');
		expect(data.targetStates[target.id]?.files['same.md']).toBeDefined();

		// Snapshot rollback restores overwritten files AND trashes newly created pull targets
		const snapDir = await createPreApplySnapshot(
			vault,
			'run-rb',
			'Notes',
			['same.md', 'new-pull.md'],
			'2026-12-24T08:00:00Z',
		);
		const overwrittenBytes = utf8ToBytes('Partially overwritten');
		await vault.writeBinary('Notes/same.md', overwrittenBytes);
		await recordSnapshotWrittenFile(vault, snapDir, 'same.md', await gitBlobSha1Hex(overwrittenBytes));
		const newPullBytes = utf8ToBytes('Partially pulled new file');
		await vault.writeBinary('Notes/new-pull.md', newPullBytes);
		await recordSnapshotWrittenFile(vault, snapDir, 'new-pull.md', await gitBlobSha1Hex(newPullBytes));

		const restoredCount = await restoreSnapshot(vault, snapDir, 'Notes');
		expect(restoredCount).toBe(2);
		expect(bytesToUtf8(await vault.readBinary('Notes/same.md'))).toBe('Identical on both sides');
		expect(vault.fileExists('Notes/new-pull.md')).toBe(false);
	});
});
