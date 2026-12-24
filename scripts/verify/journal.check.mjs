import { jiti, runPropertyModel } from './run-engine.mjs';

const { createJournalEntry, transitionJournal, recoverFromJournal } = await jiti.import('../../src/sync/journal.ts');

const NOW = '2026-12-24T07:00:00Z';

function toEntry(s) {
	return {
		runId: 'run-1',
		mappingId: 'map-1',
		targetId: 'tgt-1',
		phase: s.phase,
		startedAt: NOW,
		updatedAt: NOW,
		baseCommitSha: 'base-sha',
		newCommitSha: s.hasCommitSha ? 'new-sha' : null,
		snapshotDir: s.hasSnapshot ? '_gitweave-backups/run-1' : null,
		plannedOperationCount: 2,
		error: s.phase === 'failed' ? 'network timeout' : null,
	};
}

function fromEntry(entry) {
	return {
		phase: entry.phase,
		hasCommitSha: Boolean(entry.newCommitSha),
		hasSnapshot: Boolean(entry.snapshotDir),
	};
}

const initJournal = createJournalEntry({
	runId: 'run-1',
	mappingId: 'map-1',
	targetId: 'tgt-1',
	baseCommitSha: 'base-sha',
	plannedOperationCount: 2,
	nowIso: NOW,
});

const isTerminal = (s) => s.phase === 'checkpointed' || s.phase === 'rolled_back';

runPropertyModel({
	name: 'gitweave crash-safe sync journal state machine',
	assumptions: [
		'Single active journal entry per sync transaction without concurrent writers',
		'Every recovery or completion transition stays enabled until taken (strong fairness)',
	],
	refuses: 'throw',
	init: () => fromEntry(initJournal),
	terminal: isTerminal,
	actions: [
		{
			name: 'uploadBlobs',
			pre: (s) => s.phase === 'planned',
			apply: (s) => fromEntry(transitionJournal(toEntry(s), 'uploading_blobs', { nowIso: NOW })),
			post: [
				(_b, a) => a.phase === 'uploading_blobs' || 'phase must be uploading_blobs',
			],
		},
		{
			name: 'commitRemote',
			pre: (s) => s.phase === 'uploading_blobs',
			apply: (s) => fromEntry(transitionJournal(toEntry(s), 'committing_remote', { nowIso: NOW, newCommitSha: 'new-sha' })),
			post: [
				(_b, a) => a.phase === 'committing_remote' || 'phase must be committing_remote',
				(_b, a) => a.hasCommitSha === true || 'commitRemote must record newCommitSha',
			],
		},
		{
			name: 'openPr',
			pre: (s) => s.phase === 'committing_remote' && s.hasCommitSha,
			apply: (s) => fromEntry(transitionJournal(toEntry(s), 'opening_pr', { nowIso: NOW })),
			post: [
				(_b, a) => a.phase === 'opening_pr' || 'phase must be opening_pr',
			],
		},
		{
			name: 'applyLocalWithSnapshot',
			pre: (s) => ['planned', 'committing_remote', 'opening_pr', 'failed'].includes(s.phase),
			apply: (s) => fromEntry(transitionJournal(toEntry(s), 'applying_local', { nowIso: NOW, snapshotDir: '_gitweave-backups/run-1' })),
			post: [
				(_b, a) => a.phase === 'applying_local' || 'phase must be applying_local',
				(_b, a) => a.hasSnapshot === true || 'applying_local must persist snapshotDir',
			],
		},
		{
			name: 'applyLocalWithoutSnapshotForbidden',
			optional: true,
			pre: () => false,
			apply: (s) => fromEntry(transitionJournal({ ...toEntry(s), snapshotDir: null }, 'applying_local', { nowIso: NOW, snapshotDir: null })),
			post: () => true,
		},
		{
			name: 'checkpoint',
			pre: (s) => ['planned', 'committing_remote', 'opening_pr', 'applying_local', 'failed'].includes(s.phase),
			apply: (s) => fromEntry(transitionJournal(toEntry(s), 'checkpointed', { nowIso: NOW })),
			post: [
				(_b, a) => a.phase === 'checkpointed' || 'phase must be checkpointed',
			],
		},
		{
			name: 'fail',
			pre: (s) => ['planned', 'uploading_blobs', 'committing_remote', 'opening_pr', 'applying_local'].includes(s.phase),
			apply: (s) => fromEntry(transitionJournal(toEntry(s), 'failed', { nowIso: NOW, error: 'interrupted' })),
			post: [
				(_b, a) => a.phase === 'failed' || 'phase must be failed',
			],
		},
		{
			name: 'recover',
			pre: (s) => !isTerminal(s),
			apply: (s) => {
				if (isTerminal(s)) {
					throw new Error('cannot recover terminal journal');
				}
				const res = recoverFromJournal(toEntry(s), NOW);
				return fromEntry(res.nextJournal);
			},
			post: [
				(b, a) => a.phase === 'rolled_back' || `expected rolled_back from ${b.phase}, got ${a.phase}`,
			],
		},
	],
	invariants: [
		{
			name: 'applying-local-requires-snapshot',
			holds: (s) => s.phase !== 'applying_local' || s.hasSnapshot === true || 'entered applying_local without snapshotDir',
		},
		{
			name: 'opening-pr-requires-commit-sha',
			holds: (s) => s.phase !== 'opening_pr' || s.hasCommitSha === true || 'entered opening_pr without commit sha',
		},
	],
	liveness: [
		{
			name: 'interrupted-run-reaches-safe-terminal',
			from: (s) => !isTerminal(s),
			to: isTerminal,
		},
	],
});
