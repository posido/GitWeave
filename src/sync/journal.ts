import type { JournalPhase, SyncJournalEntry } from '../types';

export interface JournalRecoveryAction {
	action: 'none' | 'discard-uncommitted' | 'keep-remote-commit' | 'restore-snapshot';
	nextJournal: SyncJournalEntry;
	reason: string;
}

const ALLOWED_TRANSITIONS: Readonly<Record<JournalPhase, readonly JournalPhase[]>> = {
	idle: ['planned'],
	planned: ['uploading_blobs', 'applying_local', 'checkpointed', 'failed', 'rolled_back'],
	uploading_blobs: ['committing_remote', 'failed', 'rolled_back'],
	committing_remote: ['opening_pr', 'applying_local', 'checkpointed', 'failed'],
	opening_pr: ['applying_local', 'checkpointed', 'failed'],
	applying_local: ['checkpointed', 'failed', 'rolled_back'],
	checkpointed: [],
	failed: ['rolled_back', 'applying_local', 'checkpointed'],
	rolled_back: [],
};

export function createJournalEntry(params: {
	runId: string;
	mappingId: string;
	targetId: string;
	baseCommitSha: string | null;
	plannedOperationCount: number;
	nowIso: string;
}): SyncJournalEntry {
	if (!params.runId.trim()) {
		throw new Error('Journal runId must not be empty.');
	}
	if (params.plannedOperationCount < 0 || !Number.isInteger(params.plannedOperationCount)) {
		throw new Error('plannedOperationCount must be a non-negative integer.');
	}
	return {
		runId: params.runId,
		mappingId: params.mappingId,
		targetId: params.targetId,
		phase: 'planned',
		startedAt: params.nowIso,
		updatedAt: params.nowIso,
		baseCommitSha: params.baseCommitSha,
		newCommitSha: null,
		snapshotDir: null,
		plannedOperationCount: params.plannedOperationCount,
		error: null,
	};
}

export function transitionJournal(
	current: SyncJournalEntry,
	nextPhase: JournalPhase,
	updates: {
		nowIso: string;
		newCommitSha?: string | null;
		snapshotDir?: string | null;
		error?: string | null;
	},
): SyncJournalEntry {
	const allowed = ALLOWED_TRANSITIONS[current.phase];
	if (!allowed.includes(nextPhase)) {
		throw new Error(`Invalid journal transition from "${current.phase}" to "${nextPhase}".`);
	}

	const nextSnapshotDir = updates.snapshotDir !== undefined ? updates.snapshotDir : current.snapshotDir;
	const nextCommitSha = updates.newCommitSha !== undefined ? updates.newCommitSha : current.newCommitSha;

	if (nextPhase === 'applying_local' && (!nextSnapshotDir || !nextSnapshotDir.trim())) {
		throw new Error('Cannot enter applying_local phase without a persisted snapshotDir backup.');
	}

	if (nextPhase === 'opening_pr' && (!nextCommitSha || !nextCommitSha.trim())) {
		throw new Error('Cannot enter opening_pr phase without a committed newCommitSha.');
	}

	return {
		...current,
		phase: nextPhase,
		updatedAt: updates.nowIso,
		newCommitSha: nextCommitSha,
		snapshotDir: nextSnapshotDir,
		error: nextPhase === 'failed' ? (updates.error ?? 'Unknown sync error') : (updates.error ?? current.error),
	};
}

/**
 * Deterministic single-step crash recovery after mobile suspension or network interruption.
 * Moves every non-terminal interrupted journal entry cleanly to terminal rolled_back so
 * snapshots are restored and the next sync reconciles idempotently against remote HEAD.
 */
export function recoverFromJournal(entry: SyncJournalEntry, nowIso: string): JournalRecoveryAction {
	if (entry.phase === 'checkpointed' || entry.phase === 'rolled_back' || entry.phase === 'idle') {
		return {
			action: 'none',
			nextJournal: entry,
			reason: `Journal is already in safe state "${entry.phase}".`,
		};
	}

	if (entry.phase === 'planned' || entry.phase === 'uploading_blobs') {
		return {
			action: 'discard-uncommitted',
			nextJournal: transitionJournal(entry, 'rolled_back', {
				nowIso,
				error: 'Interrupted before remote commit; safely discarded uncommitted plan.',
			}),
			reason: 'Interrupted before remote ref update; safe to discard.',
		};
	}

	if (entry.phase === 'applying_local') {
		return {
			action: entry.snapshotDir ? 'restore-snapshot' : 'discard-uncommitted',
			nextJournal: transitionJournal(entry, 'rolled_back', {
				nowIso,
				error: 'Interrupted during local vault apply; restoring pre-sync snapshot.',
			}),
			reason: 'Interrupted during local apply; restore pre-sync snapshot backup.',
		};
	}

	if (entry.phase === 'committing_remote' || entry.phase === 'opening_pr') {
		const failedFirst = transitionJournal(entry, 'failed', {
			nowIso,
			error: 'Interrupted during remote commit or PR step; rolled back so next sync reconciles cleanly.',
		});
		return {
			// The commit already reached the host, so nothing is discarded; the next sync picks it up.
			action: entry.snapshotDir ? 'restore-snapshot' : 'keep-remote-commit',
			nextJournal: transitionJournal(failedFirst, 'rolled_back', { nowIso }),
			reason: 'Interrupted after remote step; rolled back safely for clean re-sync.',
		};
	}

	return {
		action: entry.snapshotDir ? 'restore-snapshot' : 'discard-uncommitted',
		nextJournal: transitionJournal(entry, 'rolled_back', { nowIso }),
		reason: 'Recovered failed journal entry to rolled_back.',
	};
}
