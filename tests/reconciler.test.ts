import { describe, expect, it } from 'vitest';
import { planSync } from '../src/sync/reconciler';
import { isHardExcludedPath, isPathExcluded, isSafeRelativePath } from '../src/util/paths';
import { DEFAULT_PRIVACY_GATE } from '../src/util/settings-healer';

function baseTracked(sha: string) {
	return {
		path: 'note.md',
		localBlobSha: sha,
		remoteBlobSha: sha,
		baseBlobSha: sha,
		lastSyncedAt: '2026-12-24T00:00:00Z',
		encrypted: false,
	};
}

describe('path safety and exclude matching', () => {
	it('rejects leading slashes, traversal, and Windows reserved device names', () => {
		expect(isSafeRelativePath('/etc/passwd')).toBe(false);
		expect(isSafeRelativePath('../escape.md')).toBe(false);
		expect(isSafeRelativePath('folder/CON.md')).toBe(false);
		expect(isSafeRelativePath('Notes/safe-file.md')).toBe(true);
	});

	it('prevents negation rules from un-excluding backups or configDir and handles trailing-slash directory globs', () => {
		expect(isHardExcludedPath('_gitweave-backups/2026/a.md', '.obsidian')).toBe(true);
		expect(isHardExcludedPath('.obsidian/workspace.json', '.obsidian')).toBe(true);
		expect(isHardExcludedPath('custom-cfg/plugins/gitweave/data.json', 'custom-cfg')).toBe(true);
		expect(isHardExcludedPath('notes/.hidden/secret.md', '.obsidian')).toBe(true);
		expect(isPathExcluded('Notes/Private/diary.md', ['Notes/Private/'])).toBe(true);
		expect(isPathExcluded('Notes/Public/post.md', ['Notes/Private/'])).toBe(false);
	});
});

describe('3-tree reconciler', () => {
	it('aborts instead of wiping remote when a tracked local folder disappears', () => {
		const plan = planSync({
			mappingId: 'm1',
			targetId: 't1',
			targetLabel: 'posido/vault@main',
			direction: 'bidirectional',
			localFolderExists: false,
			baseCommitSha: 'c1',
			remoteCommitSha: 'c1',
			baseFiles: { 'note.md': baseTracked('sha-1') },
			localFiles: {},
			remoteFiles: { 'note.md': { path: 'note.md', sha: 'sha-1', byteLength: 20 } },
			privacyGate: DEFAULT_PRIVACY_GATE,
		});

		expect(plan.aborted?.code).toBe('MISSING_LOCAL_FOLDER');
		expect(plan.operations).toHaveLength(0);
	});

	it('rejects path traversal and leading-slash remote entries safely', () => {
		const plan = planSync({
			mappingId: 'm1',
			targetId: 't1',
			targetLabel: 'posido/vault@main',
			direction: 'bidirectional',
			localFolderExists: true,
			baseCommitSha: 'c1',
			remoteCommitSha: 'c1',
			baseFiles: {},
			localFiles: {},
			remoteFiles: { '../escape.md': { path: '../escape.md', sha: 'sha-x', byteLength: 10 } },
			privacyGate: DEFAULT_PRIVACY_GATE,
		});
		expect(plan.aborted?.code).toBe('INVALID_PATH');

		const leadingSlash = planSync({
			mappingId: 'm1',
			targetId: 't1',
			targetLabel: 'posido/vault@main',
			direction: 'bidirectional',
			localFolderExists: true,
			baseCommitSha: 'c1',
			remoteCommitSha: 'c1',
			baseFiles: {},
			localFiles: {},
			remoteFiles: { '/etc/passwd': { path: '/etc/passwd', sha: 'sha-x', byteLength: 10 } },
			privacyGate: DEFAULT_PRIVACY_GATE,
		});
		expect(leadingSlash.aborted?.code).toBe('INVALID_PATH');
	});

	it('classifies diverged concurrent edits as three-way-merge, never silent overwrite', () => {
		const plan = planSync({
			mappingId: 'm1',
			targetId: 't1',
			targetLabel: 'posido/vault@main',
			direction: 'bidirectional',
			localFolderExists: true,
			baseCommitSha: 'c1',
			remoteCommitSha: 'c2',
			baseFiles: { 'note.md': baseTracked('sha-base') },
			localFiles: { 'note.md': { path: 'note.md', sha: 'sha-local', byteLength: 30, textContent: '# Local' } },
			remoteFiles: { 'note.md': { path: 'note.md', sha: 'sha-remote', byteLength: 32 } },
			privacyGate: DEFAULT_PRIVACY_GATE,
		});

		expect(plan.aborted).toBeNull();
		expect(plan.operations[0]?.kind).toBe('three-way-merge');
		expect(plan.summary.merges).toBe(1);
	});

	it('detects file renames by matching deleted base SHA and newly created local SHA', () => {
		const plan = planSync({
			mappingId: 'm1',
			targetId: 't1',
			targetLabel: 'posido/vault@main',
			direction: 'bidirectional',
			localFolderExists: true,
			baseCommitSha: 'c1',
			remoteCommitSha: 'c1',
			baseFiles: {
				'old-name.md': {
					...baseTracked('sha-same'),
					path: 'old-name.md',
				},
			},
			localFiles: {
				'new-name.md': {
					path: 'new-name.md',
					sha: 'sha-same',
					byteLength: 40,
					textContent: '# Renamed note',
				},
			},
			remoteFiles: {
				'old-name.md': { path: 'old-name.md', sha: 'sha-same', byteLength: 40 },
			},
			privacyGate: DEFAULT_PRIVACY_GATE,
		});

		expect(plan.operations).toHaveLength(1);
		expect(plan.operations[0]?.kind).toBe('push-rename');
		expect(plan.operations[0]?.previousPath).toBe('old-name.md');
		expect(plan.operations[0]?.path).toBe('new-name.md');
		expect(plan.summary.pushRenames).toBe(1);
	});

	it('does not block staged clean notes when an unstaged note contains a secret', () => {
		const fakeSecret = ['ghp', '_1234567890abcdefghij1234567890'].join('');
		const plan = planSync({
			mappingId: 'm1',
			targetId: 't1',
			targetLabel: 'posido/vault@main',
			direction: 'push-only',
			localFolderExists: true,
			baseCommitSha: 'c1',
			remoteCommitSha: 'c2',
			baseFiles: {},
			localFiles: {
				'staged.md': { path: 'staged.md', sha: 's1', byteLength: 10, textContent: 'clean note' },
				'unstaged-secret.md': {
					path: 'unstaged-secret.md',
					sha: 's2',
					byteLength: 45,
					textContent: `token=${fakeSecret}`,
				},
			},
			remoteFiles: {
				'remote-only.md': { path: 'remote-only.md', sha: 'r1', byteLength: 10 },
			},
			stagedPaths: new Set(['staged.md']),
			privacyGate: DEFAULT_PRIVACY_GATE,
		});

		const byPath = new Map(plan.operations.map((op) => [op.path, op.kind]));
		expect(byPath.get('staged.md')).toBe('push-create');
		expect(byPath.get('unstaged-secret.md')).toBe('unstaged-skip');
		expect(byPath.get('remote-only.md')).toBe('unchanged');
		expect(plan.secretFindings).toHaveLength(0);
		expect(plan.summary.blockedBySecret).toBe(0);
	});
});
