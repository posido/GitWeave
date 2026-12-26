import { describe, expect, it } from 'vitest';
import type { RequestUrlParam, RequestUrlResponse } from 'obsidian';
import type {
	FolderMapping,
	GitWeavePersistedData,
	MappingTarget,
	PullRequestResult,
} from '../src/types';
import {
	buildVaultChangelogMarkdown,
	CHANGELOG_FOLDER,
	generateVaultChangelogNote,
} from '../src/changelog/changelog-generator';
import {
	buildIssueRepoFolder,
	formatIssueNoteMarkdown,
	parseIssueFrontmatter,
	syncRepositoryIssues,
} from '../src/issues/issue-sync';
import { evaluatePrivacyGate, stripPrivateBlocks } from '../src/privacy/frontmatter-gate';
import { scanForSecrets } from '../src/privacy/secret-scanner';
import { ForgejoProvider } from '../src/providers/forgejo';
import { GitHubProvider } from '../src/providers/github';
import { GitLabProvider } from '../src/providers/gitlab';
import {
	type AtomicCommitRequest,
	type AtomicCommitResult,
	type BranchCommitDetail,
	type CommitComparisonResult,
	type CommitFileChange,
	type CommitPointer,
	type ConnectionTestResult,
	type CreateIssueParams,
	type CreateRepositoryParams,
	type EnsurePullRequestParams,
	type FileCommitEntry,
	type GitForgeProvider,
	type NoteShareResult,
	type RemoteBranchTree,
	type RemoteIssue,
	type RemoteRepository,
	type RemoteTreeEntry,
	type UpsertNoteShareParams,
	validateRepositoryName,
} from '../src/providers/provider';
import { GitWeaveSyncEngine } from '../src/sync/engine';
import {
	appendIgnoreRule,
	createPreApplySnapshot,
	IGNORE_FILE_NAME,
	recordSnapshotWrittenFile,
	restoreSnapshot,
	type VaultFileEntry,
	type VaultStorageAdapter,
} from '../src/sync/snapshots';
import { bytesToUtf8, gitBlobSha1Hex, utf8ToBytes } from '../src/util/encoding';
import { sanitizeUntrustedRemoteMarkdown } from '../src/util/markdown-sanitize';
import { isPathExcluded, isPathExcludedByLayers, normalizePosixPath, parseIgnoreFile, stripPrefix } from '../src/util/paths';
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
	return {
		status,
		headers,
		text,
		json: data,
		arrayBuffer: ab.buffer,
	};
}

function parseJsonBody(body: string | ArrayBuffer | undefined): Record<string, unknown> {
	return JSON.parse(typeof body === 'string' ? body : '{}') as Record<string, unknown>;
}

const noSleep = () => Promise.resolve();

class TestVault implements VaultStorageAdapter {
	readonly files = new Map<string, Uint8Array>();
	readonly folders = new Set<string>(['']);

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
		if (!bytes) {
			return Promise.reject(new Error(`Missing ${clean}`));
		}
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
		this.files.delete(normalizePosixPath(filePath));
		return Promise.resolve();
	}
}

class MockFeatureProvider implements GitForgeProvider {
	readonly kind = 'github' as const;
	isPrivate = true;
	recentCommits: BranchCommitDetail[] = [];
	compareResult?: CommitComparisonResult;
	issues = new Map<number, RemoteIssue>();
	updatedIssueCalls: Array<{ number: number; state: 'open' | 'closed' }> = [];
	readonly remoteFiles = new Map<string, { sha: string; bytes: Uint8Array }>();
	commitSha = 'head-1';
	pushedBatches = 0;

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
		return Promise.resolve(['main']);
	}

	getBranchHeadTree(_o: string, _r: string, branch: string): Promise<RemoteBranchTree> {
		return Promise.resolve({
			branch,
			commitSha: this.commitSha,
			treeSha: this.commitSha,
			entries: Array.from(this.remoteFiles.entries()).map(([path, info]) => ({
				path,
				sha: info.sha,
				size: info.bytes.byteLength,
				type: 'blob' as const,
			})),
			isEmptyRepo: false,
		});
	}

	readBlob(_o: string, _r: string, sha: string): Promise<Uint8Array> {
		for (const info of this.remoteFiles.values()) {
			if (info.sha === sha) {
				return Promise.resolve(new Uint8Array(info.bytes));
			}
		}
		return Promise.reject(new Error(`Missing blob ${sha}`));
	}

	async commitAtomicBatch(params: AtomicCommitRequest): Promise<AtomicCommitResult> {
		this.pushedBatches += 1;
		for (const change of params.changes) {
			if (change.operation === 'delete') {
				this.remoteFiles.delete(change.path);
			} else {
				const bytes = change.content ?? new Uint8Array();
				const sha = await gitBlobSha1Hex(bytes);
				this.remoteFiles.set(change.path, { sha, bytes: new Uint8Array(bytes) });
			}
		}
		this.commitSha = `head-${this.pushedBatches + 1}`;
		return { commitSha: this.commitSha, branch: params.targetBranch, branchCreated: false };
	}

	ensurePullRequest(params: EnsurePullRequestParams): Promise<PullRequestResult> {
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

	readFileAtCommit(): Promise<Uint8Array> {
		return Promise.resolve(new Uint8Array());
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
		const baseIdx = this.recentCommits.findIndex((c) => c.sha === baseSha);
		const commits = baseIdx >= 0 ? this.recentCommits.slice(0, baseIdx) : [...this.recentCommits];
		return Promise.resolve({ status: 'ahead', commits, truncated: false });
	}

	upsertNoteShare(params: UpsertNoteShareParams): Promise<NoteShareResult> {
		return Promise.resolve({
			id: params.existingId ?? 'gist-1',
			url: 'https://gist.github.com/gist-1',
			updated: Boolean(params.existingId),
		});
	}

	listIssues(_o: string, _r: string, state: 'open' | 'closed' | 'all' = 'open'): Promise<RemoteIssue[]> {
		return Promise.resolve(
			Array.from(this.issues.values()).filter((issue) => state === 'all' || issue.state === state),
		);
	}

	getIssue(_o: string, _r: string, issueNumber: number): Promise<RemoteIssue | null> {
		return Promise.resolve(this.issues.get(issueNumber) ?? null);
	}

	createIssue(_o: string, _r: string, params: CreateIssueParams): Promise<RemoteIssue> {
		const num = this.issues.size + 1;
		const created: RemoteIssue = {
			number: num,
			title: params.title,
			body: params.body,
			state: 'open',
			labels: params.labels ?? [],
			url: `https://github.com/posido/vault/issues/${num}`,
			author: 'posido',
			updatedAt: '2026-12-24T09:00:00Z',
		};
		this.issues.set(num, created);
		return Promise.resolve(created);
	}

	updateIssueState(_o: string, _r: string, issueNumber: number, state: 'open' | 'closed'): Promise<RemoteIssue> {
		this.updatedIssueCalls.push({ number: issueNumber, state });
		const existing = this.issues.get(issueNumber);
		const updated: RemoteIssue = existing
			? { ...existing, state, updatedAt: '2026-12-24T10:00:00Z' }
			: {
				number: issueNumber,
				title: `Issue ${issueNumber}`,
				body: '',
				state,
				labels: [],
				url: `https://github.com/posido/vault/issues/${issueNumber}`,
				author: 'posido',
				updatedAt: '2026-12-24T10:00:00Z',
			};
		this.issues.set(issueNumber, updated);
		return Promise.resolve(updated);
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
		label: 'Vault Notes',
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

describe('Feature 1: Private repo creation default and public-repo safety lock', () => {
	it('validates repository names and defaults requirePrivateRepo=true in settings healer', () => {
		expect(validateRepositoryName('my-obsidian-vault')).toBe('my-obsidian-vault');
		expect(() => validateRepositoryName('../evil')).toThrow();
		expect(() => validateRepositoryName('')).toThrow();

		const healed = healPersistedData({
			settings: {
				mappings: [{ id: 'm1', label: 'Legacy', localFolder: 'Notes' }],
			},
		});
		expect(healed.settings.mappings[0]?.requirePrivateRepo).toBe(true);
		expect(healed.settings.mappings[0]?.requireSignedCommits).toBe(false);
		expect(healed.settings.mappings[0]?.trustedCommitAuthors).toEqual([]);
	});

	it('creates private repositories across GitHub (personal & org), GitLab (strict private visibility), and Forgejo', async () => {
		const ghBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
		const gh = new GitHubProvider({
			apiBaseUrl: 'https://api.github.com',
			token: 'tok',
			sleep: noSleep,
			transport: async (param: RequestUrlParam) => {
				if (param.method === 'GET' && param.url.endsWith('/user')) {
					return jsonResponse(200, { login: 'posido' });
				}
				const parsed = parseJsonBody(param.body);
				ghBodies.push({ url: param.url, body: parsed });
				return jsonResponse(201, {
					id: 10,
					name: parsed['name'],
					full_name: `${param.url.includes('/orgs/acme/') ? 'acme' : 'posido'}/${String(parsed['name'])}`,
					default_branch: 'main',
					private: Boolean(parsed['private']),
					html_url: 'https://github.com/posido/obsidian-vault',
					owner: { login: param.url.includes('/orgs/acme/') ? 'acme' : 'posido' },
				});
			},
		});

		const personal = await gh.createRepository({ name: 'obsidian-vault', isPrivate: true });
		expect(personal.isPrivate).toBe(true);
		expect(ghBodies[0]?.url).toContain('/user/repos');
		expect(ghBodies[0]?.body['private']).toBe(true);

		const orgRepo = await gh.createRepository({ owner: 'acme', name: 'team-vault', isPrivate: true });
		expect(orgRepo.fullName).toBe('acme/team-vault');
		expect(ghBodies[1]?.url).toContain('/orgs/acme/repos');

		// GitLab: internal visibility must NOT be treated as private!
		const gl = new GitLabProvider({
			apiBaseUrl: 'https://gitlab.com/api/v4',
			token: 'gl-tok',
			sleep: noSleep,
			transport: async (param: RequestUrlParam) => {
				if (param.method === 'GET' && param.url.includes('/projects/posido%2Finternal-vault')) {
					return jsonResponse(200, {
						id: 7,
						path: 'internal-vault',
						path_with_namespace: 'posido/internal-vault',
						default_branch: 'main',
						visibility: 'internal',
						web_url: 'https://gitlab.com/posido/internal-vault',
						namespace: { full_path: 'posido' },
					});
				}
				if (param.method === 'POST' && param.url.endsWith('/projects')) {
					const parsed = parseJsonBody(param.body);
					expect(parsed['visibility']).toBe('private');
					return jsonResponse(201, {
						id: 8,
						path: 'private-vault',
						path_with_namespace: 'posido/private-vault',
						default_branch: 'main',
						visibility: 'private',
						web_url: 'https://gitlab.com/posido/private-vault',
						namespace: { full_path: 'posido' },
					});
				}
				return jsonResponse(404, {});
			},
		});

		const glInternal = await gl.getRepositoryInfo('posido', 'internal-vault');
		expect(glInternal.isPrivate).toBe(false);
		const glCreated = await gl.createRepository({ name: 'private-vault', isPrivate: true });
		expect(glCreated.isPrivate).toBe(true);

		// Forgejo private repo creation
		const fj = new ForgejoProvider({
			apiBaseUrl: 'https://codeberg.org/api/v1',
			token: 'fj-tok',
			sleep: noSleep,
			transport: async (param: RequestUrlParam) => {
				if (param.method === 'POST' && param.url.endsWith('/user/repos')) {
					const parsed = parseJsonBody(param.body);
					expect(parsed['private']).toBe(true);
					return jsonResponse(201, {
						id: 22,
						name: 'fj-vault',
						full_name: 'posido/fj-vault',
						default_branch: 'main',
						private: true,
						html_url: 'https://codeberg.org/posido/fj-vault',
						owner: { login: 'posido' },
					});
				}
				return jsonResponse(404, {});
			},
		});
		const fjCreated = await fj.createRepository({ name: 'fj-vault', isPrivate: true });
		expect(fjCreated.isPrivate).toBe(true);
	});

	it('aborts outbound sync with PUBLIC_REPO_BLOCKED when requirePrivateRepo is true, and allows when explicitly disabled', async () => {
		const vault = new TestVault();
		await vault.writeBinary('Notes/diary.md', utf8ToBytes('# Personal'));
		const provider = new MockFeatureProvider();
		provider.isPrivate = false;

		let persisted: GitWeavePersistedData = createDefaultPersistedData();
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

		const { mapping, target } = makeMapping({ requirePrivateRepo: true });
		const blocked = await engine.executeSync(mapping, target);
		expect(blocked.status).toBe('aborted');
		expect(provider.pushedBatches).toBe(0);

		const dryRunBlocked = await engine.computeDryRun(mapping, target);
		expect(dryRunBlocked.plan.aborted?.code).toBe('PUBLIC_REPO_BLOCKED');

		const { mapping: publicMapping } = makeMapping({ requirePrivateRepo: false });
		const allowed = await engine.executeSync(publicMapping, target);
		expect(allowed.status).toBe('synced');
		expect(provider.pushedBatches).toBe(1);
	});
});

describe('Feature 2: Multi-Forge fan-out sync', () => {
	it('syncs one folder mapping sequentially to two independent forge providers', async () => {
		const vault = new TestVault();
		await vault.writeBinary('Notes/shared.md', utf8ToBytes('# Shared Note'));
		const githubMock = new MockFeatureProvider();
		const gitlabMock = new MockFeatureProvider();

		const targetA: MappingTarget = {
			id: 'tgt-gh',
			accountId: 'acct-gh',
			owner: 'posido',
			repo: 'vault-gh',
			branch: 'main',
			remotePath: '',
			branchMode: 'direct',
			draftBranchPrefix: 'gitweave/sync',
			prTitleTemplate: 'Sync',
		};
		const targetB: MappingTarget = {
			id: 'tgt-gl',
			accountId: 'acct-gl',
			owner: 'posido',
			repo: 'vault-gl',
			branch: 'main',
			remotePath: 'mirror',
			branchMode: 'direct',
			draftBranchPrefix: 'gitweave/sync',
			prTitleTemplate: 'Sync',
		};
		const { mapping } = makeMapping({ targets: [targetA, targetB] });

		let persisted = createDefaultPersistedData();
		const engine = new GitWeaveSyncEngine({
			vault,
			getProvider: (accountId) => Promise.resolve(accountId === 'acct-gh' ? githubMock : gitlabMock),
			getE2eePassphrase: () => Promise.resolve(null),
			getPersistedData: () => persisted,
			savePersistedData: (next) => {
				persisted = next;
				return Promise.resolve();
			},
		});

		const resA = await engine.executeSync(mapping, targetA);
		const resB = await engine.executeSync(mapping, targetB);
		expect(resA.status).toBe('synced');
		expect(resB.status).toBe('synced');
		expect(githubMock.remoteFiles.has('shared.md')).toBe(true);
		expect(gitlabMock.remoteFiles.has('mirror/shared.md')).toBe(true);
	});
});

describe('Feature 3: Share active note as private Gist or Snippet', () => {
	it('creates and updates GitHub Secret Gist and GitLab Private Snippet, and rejects Forgejo cleanly', async () => {
		const gh = new GitHubProvider({
			apiBaseUrl: 'https://api.github.com',
			token: 'tok',
			sleep: noSleep,
			transport: async (param: RequestUrlParam) => {
				const body = parseJsonBody(param.body);
				if (param.method === 'POST' && param.url.endsWith('/gists')) {
					expect(body['public']).toBe(false);
					return jsonResponse(201, { id: 'g-1', html_url: 'https://gist.github.com/g-1', public: false });
				}
				if (param.method === 'PATCH' && param.url.endsWith('/gists/g-1')) {
					return jsonResponse(200, { id: 'g-1', html_url: 'https://gist.github.com/g-1', public: false });
				}
				return jsonResponse(404, {});
			},
		});

		const created = await gh.upsertNoteShare({
			filename: 'note.md',
			content: '# Private note',
			description: 'Shared from vault',
			isPublic: false,
		});
		expect(created.id).toBe('g-1');
		expect(created.updated).toBe(false);

		const updated = await gh.upsertNoteShare({
			filename: 'note.md',
			content: '# Updated note',
			description: 'Shared from vault',
			isPublic: false,
			existingId: 'g-1',
		});
		expect(updated.updated).toBe(true);

		const gl = new GitLabProvider({
			apiBaseUrl: 'https://gitlab.com/api/v4',
			token: 'tok',
			sleep: noSleep,
			transport: async (param: RequestUrlParam) => {
				const body = parseJsonBody(param.body);
				if (param.method === 'POST' && param.url.endsWith('/snippets')) {
					expect(body['visibility']).toBe('private');
					return jsonResponse(201, {
						id: 55,
						web_url: 'https://gitlab.com/-/snippets/55',
						visibility: 'private',
					});
				}
				if (param.method === 'PUT' && param.url.endsWith('/snippets/55')) {
					return jsonResponse(200, {
						id: 55,
						web_url: 'https://gitlab.com/-/snippets/55',
						visibility: 'private',
					});
				}
				return jsonResponse(404, {});
			},
		});
		const snippet = await gl.upsertNoteShare({
			filename: 'note.md',
			content: '# Private snippet',
			description: 'Desc',
			isPublic: false,
		});
		expect(snippet.id).toBe('55');
		expect(snippet.updated).toBe(false);

		const fj = new ForgejoProvider({
			apiBaseUrl: 'https://codeberg.org/api/v1',
			token: 'tok',
			sleep: noSleep,
			transport: () => Promise.resolve(jsonResponse(404, {})),
		});
		await expect(
			fj.upsertNoteShare({
				filename: 'note.md',
				content: '# Hi',
				description: 'Desc',
				isPublic: false,
			}),
		).rejects.toThrow(/does not expose standalone gists/i);
	});
});

describe('Feature 4: Commit signature verification and trusted author pull guards', () => {
	it('aborts pull on unverified commit or untrusted author, and succeeds when verified and trusted', async () => {
		const vault = new TestVault();
		const provider = new MockFeatureProvider();
		const bytes = utf8ToBytes('# Remote note');
		provider.remoteFiles.set('remote.md', { sha: await gitBlobSha1Hex(bytes), bytes });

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

		provider.recentCommits = [
			{
				sha: 'abc1234567890',
				shortSha: 'abc1234',
				message: 'Unsigned edit',
				authorName: 'Posido',
				authorUsername: 'posido',
				dateIso: '2026-12-24T09:00:00Z',
				url: 'https://github.com/posido/vault/commit/abc1234',
				verified: false,
				files: [],
			},
		];

		const { mapping: sigMapping, target } = makeMapping({ requireSignedCommits: true });
		const unverifiedPlan = await engine.computeDryRun(sigMapping, target);
		expect(unverifiedPlan.plan.aborted?.code).toBe('UNVERIFIED_COMMIT');

		// Now sign commit, but set untrusted author
		const firstCommit = provider.recentCommits[0];
		if (!firstCommit) {
			throw new Error('Expected seed commit');
		}
		provider.recentCommits[0] = {
			...firstCommit,
			verified: true,
			authorName: 'Mallory',
			authorUsername: 'mallory',
		};
		const { mapping: authorMapping } = makeMapping({
			requireSignedCommits: true,
			trustedCommitAuthors: ['posido'],
		});
		const untrustedPlan = await engine.computeDryRun(authorMapping, target);
		expect(untrustedPlan.plan.aborted?.code).toBe('UNTRUSTED_COMMIT_AUTHOR');

		// Trusted and verified passes and pulls
		provider.recentCommits[0] = {
			...provider.recentCommits[0],
			authorName: 'Posido',
			authorUsername: 'posido',
			committerUsername: 'posido',
		};
		const okResult = await engine.executeSync(authorMapping, target);
		expect(okResult.status).toBe('synced');
		expect(okResult.appliedPulls).toBe(1);
		expect(vault.fileExists('Notes/remote.md')).toBe(true);
	});
});

describe('Feature 5: API-native Vault Changelog generator', () => {
	it('builds grouped markdown with wikilinks and writes note to _gitweave-changelogs', async () => {
		const vault = new TestVault();
		const provider = new MockFeatureProvider();
		provider.recentCommits = [
			{
				sha: '11111112222222',
				shortSha: '1111111',
				message: 'Add roadmap and update architecture',
				authorName: 'Posido',
				authorUsername: 'posido',
				dateIso: '2026-12-24T08:00:00Z',
				url: 'https://github.com/posido/vault/commit/1111111',
				verified: true,
				files: [
					{ path: 'roadmap.md', status: 'added' },
					{ path: 'architecture.md', status: 'modified' },
					{ path: 'old.md', status: 'removed' },
				],
			},
		];
		const { mapping, target } = makeMapping();

		const md = buildVaultChangelogMarkdown({
			mappingLabel: mapping.label,
			localFolder: mapping.localFolder,
			remotePath: '',
			targetLabel: 'posido/vault@main',
			windowDays: 7,
			generatedIso: '2026-12-24T09:30:00.000Z',
			commits: provider.recentCommits,
		});
		expect(md).toContain('[[Notes/roadmap]]');
		expect(md).toContain('[[Notes/architecture]]');
		expect(md).toContain('[Verified]');

		const result = await generateVaultChangelogNote({
			vault,
			provider,
			mapping,
			target,
			windowDays: 7,
			now: new Date('2026-12-24T09:30:00.000Z'),
		});
		expect(result.commitCount).toBe(1);
		expect(result.filePath).toBe(`${CHANGELOG_FOLDER}/changelog-2026-12-24-vault-notes-${target.id}.md`);
		expect(vault.fileExists(result.filePath)).toBe(true);
	});
});

describe('Feature 6: Bidirectional Forge Issues to Vault Notes', () => {
	it('filters out pull requests on GitHub listIssues', async () => {
		const gh = new GitHubProvider({
			apiBaseUrl: 'https://api.github.com',
			token: 'tok',
			sleep: noSleep,
			transport: () =>
				Promise.resolve(
					jsonResponse(200, [
						{
							number: 1,
							title: 'Real Issue',
							body: 'Details',
							state: 'open',
							html_url: 'https://github.com/posido/vault/issues/1',
							labels: [{ name: 'bug' }],
							user: { login: 'posido' },
							created_at: '2026-12-24T08:00:00Z',
							updated_at: '2026-12-24T08:00:00Z',
						},
						{
							number: 2,
							title: 'Pull Request masquerading as issue',
							body: '',
							state: 'open',
							html_url: 'https://github.com/posido/vault/pull/2',
							pull_request: { url: 'https://api.github.com/repos/posido/vault/pulls/2' },
						},
					]),
				),
		});

		const issues = await gh.listIssues('posido', 'vault', 'open', 50);
		expect(issues).toHaveLength(1);
		expect(issues[0]?.number).toBe(1);
		expect(issues[0]?.labels).toEqual(['bug']);
	});

	it('imports remote issues, parses frontmatter, and pushes local issue_state=closed back without spurious reopens', async () => {
		const vault = new TestVault();
		await vault.ensureFolder('Notes');
		const provider = new MockFeatureProvider();
		provider.issues.set(42, {
			number: 42,
			title: 'Ship v0.1.0',
			body: 'Checklist item',
			state: 'open',
			labels: ['release'],
			url: 'https://github.com/posido/vault/issues/42',
			author: 'posido',
			updatedAt: '2026-12-24T08:00:00Z',
		});

		const { mapping, target } = makeMapping();
		const first = await syncRepositoryIssues({ vault, provider, mapping, target, includeClosed: false });
		expect(first.imported).toBe(1);
		expect(first.pushedStates).toBe(0);

		const repoFolder = buildIssueRepoFolder(mapping.localFolder, target.owner, target.repo);
		const notePath = `${repoFolder}/issue-42-ship-v0-1-0.md`;
		expect(vault.fileExists(notePath)).toBe(true);
		const importedText = bytesToUtf8(await vault.readBinary(notePath));
		const parsed = parseIssueFrontmatter(importedText);
		expect(parsed?.issueNumber).toBe(42);
		expect(parsed?.state).toBe('open');
		expect(parsed?.remoteState).toBe('open');

		// User adds local notes + custom frontmatter + closes issue locally
		const edited = importedText
			.replace('issue_state: open', 'issue_state: closed\nmy_custom_tag: keep-me')
			+ '\n## My private local notes\nDo not erase this!\n';
		await vault.writeBinary(notePath, utf8ToBytes(edited));

		const second = await syncRepositoryIssues({ vault, provider, mapping, target, includeClosed: false });
		expect(second.pushedStates).toBe(1);
		expect(provider.updatedIssueCalls).toEqual([{ number: 42, state: 'closed' }]);
		expect(provider.issues.get(42)?.state).toBe('closed');
		const afterSyncText = bytesToUtf8(await vault.readBinary(notePath));
		expect(afterSyncText).toContain('my_custom_tag: keep-me');
		expect(afterSyncText).toContain('## My private local notes');
		expect(afterSyncText).toContain('Do not erase this!');

		// Re-syncing without further local edits must NOT spuriously reopen
		const third = await syncRepositoryIssues({ vault, provider, mapping, target, includeClosed: false });
		expect(third.pushedStates).toBe(0);

		// Verify formatting helper directly
		const formatted = formatIssueNoteMarkdown(provider.issues.get(42)!, 'posido/vault');
		expect(formatted).toContain('issue_remote_state: closed');
	});
});

describe('Feature 7: Smart Large-File tracker and gitweave.ignore assistant', () => {
	it('reports oversized files in DryRunPlan and deduplicates appended ignore rules', async () => {
		const vault = new TestVault();
		await vault.writeBinary('Notes/small.md', utf8ToBytes('# Small'));
		// Create a 2.5 MB file while setting maxFileSizeMb = 1
		await vault.writeBinary('Notes/media/video.mp4', new Uint8Array(2.5 * 1024 * 1024));

		const provider = new MockFeatureProvider();
		let persisted = createDefaultPersistedData();
		persisted = {
			...persisted,
			settings: {
				...persisted.settings,
				maxFileSizeMb: 1,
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
		const dryBefore = await engine.computeDryRun(mapping, target);
		expect(dryBefore.plan.oversizedFiles).toHaveLength(1);
		expect(dryBefore.plan.oversizedFiles?.[0]?.path).toBe('media/video.mp4');
		expect(dryBefore.plan.oversizedFiles?.[0]?.extension).toBe('mp4');

		const added1 = await engine.addIgnoreRuleForMapping(mapping, '**/*.mp4');
		expect(added1.added).toBe(true);
		expect(added1.filePath).toBe(`Notes/${IGNORE_FILE_NAME}`);

		const added2 = await appendIgnoreRule(vault, mapping.localFolder, '**/*.mp4');
		expect(added2.added).toBe(false);

		const dryAfter = await engine.computeDryRun(mapping, target);
		expect(dryAfter.plan.oversizedFiles).toHaveLength(0);
	});
});

describe('Independent review regression fixes (OPUS-1..29 & OR-1..9)', () => {
	it('OPUS-1 & OPUS-24: oversized and non-portable local files are never push-deleted or overwritten', async () => {
		const vault = new TestVault();
		const bigBytes = new Uint8Array(2 * 1024 * 1024);
		await vault.writeBinary('Notes/big.bin', bigBytes);
		await vault.writeBinary('Notes/What?.md', utf8ToBytes('# Non-Windows name'));
		await vault.writeBinary('Notes/ok.md', utf8ToBytes('# Safe'));

		const provider = new MockFeatureProvider();
		const oldBig = utf8ToBytes('old-remote-big');
		const oldBigSha = await gitBlobSha1Hex(oldBig);
		provider.remoteFiles.set('big.bin', { sha: oldBigSha, bytes: oldBig });

		let persisted = createDefaultPersistedData();
		persisted = {
			...persisted,
			settings: { ...persisted.settings, maxFileSizeMb: 1 },
			targetStates: {
				'tgt-1': {
					targetId: 'tgt-1',
					lastCommitSha: 'head-1',
					lastSyncedAt: '2026-12-24T00:00:00Z',
					lastError: null,
					files: {
						'big.bin': {
							path: 'big.bin',
							localBlobSha: oldBigSha,
							remoteBlobSha: oldBigSha,
							baseBlobSha: oldBigSha,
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
		expect(dry.plan.aborted).toBeNull();
		expect(dry.plan.operations.find((op) => op.path === 'big.bin')).toBeUndefined();
		expect(dry.plan.operations.find((op) => op.path === 'ok.md')?.kind).toBe('push-create');
		expect(dry.plan.oversizedFiles).toHaveLength(1);
	});

	it('OPUS-2 & OPUS-19: remote update never erases local %%private%% blocks and warns when excluded note exists remotely', async () => {
		const vault = new TestVault();
		const baseText = '# Shared\n\nLine 1\n\nLine 2\n';
		const localWithPrivate = '# Shared\n\n%%private\nSECRET_LOCAL_ONLY\n%%\n\nLine 1\n\nLine 2\n';
		const remoteEdited = '# Shared\n\nLine 1\n\nLine 2 edited remotely\n';
		await vault.writeBinary('Notes/doc.md', utf8ToBytes(localWithPrivate));
		await vault.writeBinary('Notes/now-private.md', utf8ToBytes('---\nprivate: true\n---\n# Secret\n'));

		const provider = new MockFeatureProvider();
		const baseBytes = utf8ToBytes(baseText);
		const baseSha = await gitBlobSha1Hex(baseBytes);
		const remoteBytes = utf8ToBytes(remoteEdited);
		const remoteSha = await gitBlobSha1Hex(remoteBytes);
		const oldPublicBytes = utf8ToBytes('# Formerly public');
		const oldPublicSha = await gitBlobSha1Hex(oldPublicBytes);

		provider.remoteFiles.set('doc.md', { sha: remoteSha, bytes: remoteBytes });
		provider.remoteFiles.set('now-private.md', { sha: oldPublicSha, bytes: oldPublicBytes });

		let persisted = createDefaultPersistedData();
		persisted = {
			...persisted,
			targetStates: {
				'tgt-1': {
					targetId: 'tgt-1',
					lastCommitSha: 'head-0',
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
						'now-private.md': {
							path: 'now-private.md',
							localBlobSha: oldPublicSha,
							remoteBlobSha: oldPublicSha,
							baseBlobSha: oldPublicSha,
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
		const docOp = dry.plan.operations.find((op) => op.path === 'doc.md');
		expect(docOp?.kind).toBe('three-way-merge');

		const privOp = dry.plan.operations.find((op) => op.path === 'now-private.md');
		expect(privOp?.kind).toBe('excluded-by-gate');
		expect(privOp?.remoteSha).toBe(oldPublicSha);
		expect(privOp?.reason).toContain('also exists in the remote repository');
	});

	it('OPUS-3, OPUS-20, OPUS-21: strips private blocks containing code fences, blocks unclosed markers, preserves CRLF when nothing stripped', () => {
		const withInnerFence = [
			'Public top',
			'%%private',
			'```ts',
			'const hidden = "NEVER_LEAK";',
			'```',
			'%%',
			'Public bottom',
		].join('\n');
		const res = stripPrivateBlocks(withInnerFence);
		expect(res.unclosed).toBe(false);
		expect(res.count).toBe(1);
		expect(res.text).not.toContain('NEVER_LEAK');
		expect(res.text).toContain('Public top');
		expect(res.text).toContain('Public bottom');

		// Inline triple backticks must not open a fenced code block
		const inlineTicks = '```js inline```\n%%private INLINE_SECRET %%\nAfter';
		const resInline = stripPrivateBlocks(inlineTicks);
		expect(resInline.count).toBe(1);
		expect(resInline.text).not.toContain('INLINE_SECRET');

		// Unclosed private block blocks the note completely
		const unclosed = evaluatePrivacyGate('note.md', 'Hello\n%%private NEVER_CLOSED', DEFAULT_PRIVACY_GATE);
		expect(unclosed.allowed).toBe(false);
		expect(unclosed.reason).toMatch(/unclosed/i);

		// Note without private blocks keeps exact CRLF and blank lines
		const untouched = 'Line 1\r\n\r\n\r\nLine 2\r\n';
		const gateClean = evaluatePrivacyGate('note.md', untouched, DEFAULT_PRIVACY_GATE);
		expect(gateClean.allowed).toBe(true);
		expect(gateClean.transformedContent).toBe(untouched);
	});

	it('OPUS-4, OPUS-5, OR-1, OR-2, OR-3: pull guard checks full commit range, fails closed on empty history, rejects spoofed authorName, and queries GitLab signature endpoint', async () => {
		const vault = new TestVault();
		const provider = new MockFeatureProvider();
		provider.commitSha = 'head-2';
		const bytes = utf8ToBytes('# Remote');
		provider.remoteFiles.set('r.md', { sha: await gitBlobSha1Hex(bytes), bytes });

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

		const { mapping, target } = makeMapping({
			requireSignedCommits: true,
			trustedCommitAuthors: ['posido'],
		});

		// Empty history must fail closed (OR-3)
		provider.recentCommits = [];
		expect((await engine.computeDryRun(mapping, target)).plan.aborted?.code).toBe('UNVERIFIED_COMMIT');

		// Latest commit verified+trusted, but intermediate commit unsigned -> must abort!
		provider.recentCommits = [
			{
				sha: 'head-2',
				shortSha: 'head-2',
				message: 'Good head',
				authorName: 'Posido',
				authorUsername: 'posido',
				committerUsername: 'posido',
				dateIso: '2026-12-24T09:05:00Z',
				url: 'https://github.com/posido/vault/commit/head-2',
				verified: true,
				files: [],
			},
			{
				sha: 'head-1',
				shortSha: 'head-1',
				message: 'Sneaky unsigned parent',
				authorName: 'posido',
				authorUsername: 'mallory',
				dateIso: '2026-12-24T09:02:00Z',
				url: 'https://github.com/posido/vault/commit/head-1',
				verified: false,
				files: [],
			},
			{
				sha: 'head-0',
				shortSha: 'head-0',
				message: 'Base',
				authorName: 'Posido',
				authorUsername: 'posido',
				dateIso: '2026-12-24T08:00:00Z',
				url: 'https://github.com/posido/vault/commit/head-0',
				verified: false,
				files: [],
			},
		];
		expect((await engine.computeDryRun(mapping, target)).plan.aborted?.code).toBe('UNVERIFIED_COMMIT');

		// Spoofed authorName="posido" with authorUsername="mallory" must abort (OR-1)
		provider.recentCommits[1] = { ...provider.recentCommits[1]!, verified: true };
		expect((await engine.computeDryRun(mapping, target)).plan.aborted?.code).toBe('UNTRUSTED_COMMIT_AUTHOR');

		// GitLab /signature endpoint check (OPUS-5 / OR-2)
		const gl = new GitLabProvider({
			apiBaseUrl: 'https://gitlab.com/api/v4',
			token: 'tok',
			sleep: noSleep,
			transport: async (param: RequestUrlParam) => {
				if (param.url.includes('/repository/commits?')) {
					return jsonResponse(200, [
						{ id: 'c1', short_id: 'c1', title: 'Signed', author_name: 'posido', signature_type: 'PGP' },
						{ id: 'c2', short_id: 'c2', title: 'Bad sig', author_name: 'posido', signature_type: 'PGP' },
					]);
				}
				if (param.url.endsWith('/commits/c1/signature')) {
					return jsonResponse(200, { signature_type: 'PGP', verification_status: 'verified' });
				}
				if (param.url.endsWith('/commits/c2/signature')) {
					return jsonResponse(200, { signature_type: 'PGP', verification_status: 'unverified' });
				}
				return jsonResponse(404, {});
			},
		});
		const glCommits = await gl.listRecentBranchCommits('posido', 'vault', 'main', { includeFiles: false });
		expect(glCommits[0]?.verified).toBe(true);
		expect(glCommits[0]?.authorUsername).toBeUndefined();
		expect(glCommits[1]?.verified).toBe(false);
	});

	it('OPUS-7: restoreSnapshot preserves post-crash user edits via .recovered sibling', async () => {
		const vault = new TestVault();
		await vault.writeBinary('Notes/doc.md', utf8ToBytes('v1-before-sync'));
		const snapDir = await createPreApplySnapshot(vault, 'run-1', 'Notes', ['doc.md'], '2026-12-24T09:00:00Z');
		const midSyncBytes = utf8ToBytes('v2-written-by-sync');
		await vault.writeBinary('Notes/doc.md', midSyncBytes);
		await recordSnapshotWrittenFile(vault, snapDir, 'doc.md', await gitBlobSha1Hex(midSyncBytes));

		// User edits the file after the crash before recovery runs
		await vault.writeBinary('Notes/doc.md', utf8ToBytes('v3-user-post-crash-edit'));
		const restoredCount = await restoreSnapshot(vault, snapDir, 'Notes');
		expect(restoredCount).toBe(1);
		expect(bytesToUtf8(await vault.readBinary('Notes/doc.md'))).toBe('v3-user-post-crash-edit');
		expect(bytesToUtf8(await vault.readBinary('Notes/doc.recovered.md'))).toBe('v1-before-sync');
	});

	it('OPUS-9 & OR-4: GitLab commitAtomicBatch rejects stale branch head and listIssues omits state for all', async () => {
		let capturedIssuesUrl = '';
		const gl = new GitLabProvider({
			apiBaseUrl: 'https://gitlab.com/api/v4',
			token: 'tok',
			sleep: noSleep,
			transport: async (param: RequestUrlParam) => {
				if (param.method === 'GET' && param.url.includes('/repository/branches/main')) {
					return jsonResponse(200, { name: 'main', commit: { id: 'remote-moved-sha' } });
				}
				if (param.method === 'GET' && param.url.includes('/issues?')) {
					capturedIssuesUrl = param.url;
					return jsonResponse(200, []);
				}
				return jsonResponse(404, {});
			},
		});

		await expect(
			gl.commitAtomicBatch({
				owner: 'posido',
				repo: 'vault',
				baseBranch: 'main',
				targetBranch: 'main',
				createBranchIfMissing: false,
				baseCommitSha: 'stale-base-sha',
				baseTreeSha: 'stale-base-sha',
				message: 'Overwrite attempt',
				changes: [{ operation: 'update', path: 'a.md', content: utf8ToBytes('hi') }],
			}),
		).rejects.toThrow(/changed remotely/i);

		await gl.listIssues('posido', 'vault', 'all', 50);
		expect(capturedIssuesUrl).not.toContain('state=');
	});

	it('OPUS-10 & OPUS-23: local gitweave.ignore negation cannot override globalExcludes and escaped \\# / \\! match literal prefixes', () => {
		const globalPatterns = ['Private/**'];
		const maliciousLocal = ['!Private/**'];
		expect(isPathExcludedByLayers('Private/secret.md', globalPatterns, maliciousLocal)).toBe(true);

		const parsed = parseIgnoreFile('# a comment\n\\#hashfile.md\n\\!bang.md\n');
		expect(parsed).toEqual(['\\#hashfile.md', '\\!bang.md']);
		expect(isPathExcluded('#hashfile.md', parsed)).toBe(true);
		expect(isPathExcluded('!bang.md', parsed)).toBe(true);
	});

	it('OPUS-14 & OPUS-26: remote markdown sanitizer neutralizes dataviewjs and tracking pixels; secret scanner catches substring-colliding real keys', () => {
		const malicious = [
			'```dataviewjs',
			'dv.paragraph(window.localStorage)',
			'```',
			'Inline `$= dv.current()` and <% tp.file.title %>',
			'![tracker](https://evil.example/pixel.png)',
		].join('\n');
		const clean = sanitizeUntrustedRemoteMarkdown(malicious);
		expect(clean).not.toContain('```dataviewjs');
		expect(clean).toContain('```text');
		expect(clean).toContain('`\\$= dv.current()`');
		expect(clean).toContain('&lt;% tp.file.title');
		expect(clean).not.toContain('![tracker](');
		expect(clean).toContain('Image: [tracker](https://evil.example/pixel.png)');

		const realSecret = 'api_key = "mySampleProdKey9f8a7b6c5d4e3f2a1b"';
		expect(scanForSecrets('config.md', realSecret)).toHaveLength(1);
		const placeholder = 'api_key = "YOUR_API_KEY_EXAMPLE_PLACEHOLDER_123456"';
		expect(scanForSecrets('config.md', placeholder)).toHaveLength(0);
	});

	it('OPUS-17 / OR-9: GitHub Gist and GitLab Snippet updates rename in place when previousFilename differs', async () => {
		let ghPatchBody: Record<string, unknown> = {};
		const gh = new GitHubProvider({
			apiBaseUrl: 'https://api.github.com',
			token: 'tok',
			sleep: noSleep,
			transport: async (param: RequestUrlParam) => {
				ghPatchBody = parseJsonBody(param.body);
				return jsonResponse(200, { id: 'g-1', html_url: 'https://gist.github.com/g-1' });
			},
		});
		await gh.upsertNoteShare({
			existingId: 'g-1',
			previousFilename: 'old.md',
			filename: 'new.md',
			content: '# Renamed',
			description: 'Renamed note',
		});
		expect((ghPatchBody['files'] as Record<string, { filename?: string }>)['old.md']?.filename).toBe('new.md');

		let glPutBody: Record<string, unknown> = {};
		const gl = new GitLabProvider({
			apiBaseUrl: 'https://gitlab.com/api/v4',
			token: 'tok',
			sleep: noSleep,
			transport: async (param: RequestUrlParam) => {
				glPutBody = parseJsonBody(param.body);
				return jsonResponse(200, { id: 9, web_url: 'https://gitlab.com/-/snippets/9' });
			},
		});
		await gl.upsertNoteShare({
			existingId: '9',
			previousFilename: 'old.md',
			filename: 'new.md',
			content: '# Renamed',
			description: 'Renamed note',
		});
		const files = glPutBody['files'] as Array<{ action?: string; previous_path?: string; file_path?: string }>;
		expect(files[0]?.action).toBe('move');
		expect(files[0]?.previous_path).toBe('old.md');
		expect(files[0]?.file_path).toBe('new.md');
	});
});
