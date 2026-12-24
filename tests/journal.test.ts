import { describe, expect, it } from 'vitest';
import { createJournalEntry, recoverFromJournal, transitionJournal } from '../src/sync/journal';

const NOW = '2026-12-24T08:00:00Z';

describe('crash-safe sync journal state machine', () => {
	it('refuses applying_local without snapshotDir and opening_pr without commit SHA', () => {
		const entry = createJournalEntry({
			runId: 'r1',
			mappingId: 'm1',
			targetId: 't1',
			baseCommitSha: 'base',
			plannedOperationCount: 1,
			nowIso: NOW,
		});

		expect(() => transitionJournal(entry, 'applying_local', { nowIso: NOW })).toThrow(/snapshotDir/);

		const uploading = transitionJournal(entry, 'uploading_blobs', { nowIso: NOW });
		const committedWithoutSha = transitionJournal(uploading, 'committing_remote', { nowIso: NOW, newCommitSha: null });
		expect(() => transitionJournal(committedWithoutSha, 'opening_pr', { nowIso: NOW })).toThrow(/newCommitSha/);
	});

	it('recovers interrupted pre-commit and committing_remote runs cleanly to rolled_back', () => {
		const entry = createJournalEntry({
			runId: 'r2',
			mappingId: 'm1',
			targetId: 't1',
			baseCommitSha: 'base',
			plannedOperationCount: 2,
			nowIso: NOW,
		});
		const uploading = transitionJournal(entry, 'uploading_blobs', { nowIso: NOW });
		const recUpload = recoverFromJournal(uploading, NOW);
		expect(recUpload.action).toBe('discard-uncommitted');
		expect(recUpload.nextJournal.phase).toBe('rolled_back');

		const committing = transitionJournal(uploading, 'committing_remote', {
			nowIso: NOW,
			newCommitSha: 'sha-2',
			snapshotDir: '_gitweave-backups/2026-r2',
		});
		const recCommit = recoverFromJournal(committing, NOW);
		expect(recCommit.action).toBe('restore-snapshot');
		expect(recCommit.nextJournal.phase).toBe('rolled_back');
	});

	it('recovers interrupted local apply by requesting snapshot restore', () => {
		const entry = createJournalEntry({
			runId: 'r3',
			mappingId: 'm1',
			targetId: 't1',
			baseCommitSha: 'base',
			plannedOperationCount: 2,
			nowIso: NOW,
		});
		const applying = transitionJournal(entry, 'applying_local', {
			nowIso: NOW,
			snapshotDir: '_gitweave-backups/2026-r3',
		});
		const rec = recoverFromJournal(applying, NOW);
		expect(rec.action).toBe('restore-snapshot');
		expect(rec.nextJournal.phase).toBe('rolled_back');
	});
});
