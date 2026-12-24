import { jiti, runPropertyModel } from './run-engine.mjs';

const { planSync } = await jiti.import('../../src/sync/reconciler.ts');
const { createJournalEntry, transitionJournal, recoverFromJournal } = await jiti.import('../../src/sync/journal.ts');
const { DEFAULT_PRIVACY_GATE } = await jiti.import('../../src/util/settings-healer.ts');

const NOW = '2026-12-24T07:05:00Z';
const FAKE_SECRET = ['ghp', '_abcdef1234567890abcdef1234567890'].join('');

function buildLocalText(kind) {
	if (kind === 'clean') return '# Safe note\nEverything here can sync.';
	if (kind === 'secret') return `# Oops\nTOKEN=${FAKE_SECRET}`;
	return '---\nprivate: true\n---\n# Personal journal';
}

function runPipelinePlan(s) {
	if (s.stage !== 'init') throw new Error('already planned');
	const plan = planSync({
		mappingId: 'map-sys',
		targetId: 'tgt-sys',
		targetLabel: 'posido/vault',
		direction: 'bidirectional',
		localFolderExists: true,
		baseCommitSha: 'base-1',
		remoteCommitSha: 'base-1',
		baseFiles: {},
		localFiles: {
			'note.md': {
				path: 'note.md',
				sha: 'sha-local',
				byteLength: 40,
				textContent: buildLocalText(s.noteKind),
			},
		},
		remoteFiles: {},
		privacyGate: DEFAULT_PRIVACY_GATE,
	});
	const pushOps = plan.operations.filter((op) => op.kind.startsWith('push-'));
	const blocked = plan.secretFindings.length > 0;
	if (blocked || pushOps.length === 0) {
		return {
			...s,
			stage: 'halted',
			pushCount: pushOps.length,
			blockedBySecret: blocked,
			journalPhase: 'rolled_back',
		};
	}
	const journal = createJournalEntry({
		runId: 'sys-run',
		mappingId: 'map-sys',
		targetId: 'tgt-sys',
		baseCommitSha: 'base-1',
		plannedOperationCount: pushOps.length,
		nowIso: NOW,
	});
	return {
		...s,
		stage: 'planned',
		pushCount: pushOps.length,
		blockedBySecret: false,
		journalPhase: journal.phase,
	};
}

function advanceUploadAndCommit(s) {
	if (s.stage !== 'planned') throw new Error('must be in planned stage');
	let entry = createJournalEntry({
		runId: 'sys-run',
		mappingId: 'map-sys',
		targetId: 'tgt-sys',
		baseCommitSha: 'base-1',
		plannedOperationCount: s.pushCount,
		nowIso: NOW,
	});
	entry = transitionJournal(entry, 'uploading_blobs', { nowIso: NOW });
	entry = transitionJournal(entry, 'committing_remote', { nowIso: NOW, newCommitSha: 'commit-2' });
	entry = transitionJournal(entry, 'checkpointed', { nowIso: NOW });
	return {
		...s,
		stage: 'done',
		journalPhase: entry.phase,
	};
}

function simulateCrashAndRecover(s) {
	if (s.stage !== 'planned') throw new Error('must be in planned stage');
	let entry = createJournalEntry({
		runId: 'sys-run',
		mappingId: 'map-sys',
		targetId: 'tgt-sys',
		baseCommitSha: 'base-1',
		plannedOperationCount: s.pushCount,
		nowIso: NOW,
	});
	entry = transitionJournal(entry, 'uploading_blobs', { nowIso: NOW });
	const recovery = recoverFromJournal(entry, NOW);
	return {
		...s,
		stage: 'recovered',
		journalPhase: recovery.nextJournal.phase,
	};
}

const isDone = (s) => s.stage === 'halted' || s.stage === 'done' || s.stage === 'recovered';

runPropertyModel({
	name: 'gitweave end-to-end privacy + reconciler + journal system model',
	assumptions: [
		'Combines real frontmatter-gate, secret-scanner, reconciler, and journal modules across clean, secret, and private notes',
		'Models normal commit completion and mid-upload mobile interruption recovery',
	],
	refuses: 'throw',
	init: () => ['clean', 'secret', 'private'].map((noteKind) => ({
		noteKind,
		stage: 'init',
		pushCount: 0,
		blockedBySecret: false,
		journalPhase: 'idle',
	})),
	terminal: isDone,
	actions: [
		{
			name: 'plan',
			pre: (s) => s.stage === 'init',
			apply: runPipelinePlan,
			post: [
				(b, a) => a.stage === (b.noteKind === 'clean' ? 'planned' : 'halted') || 'unexpected stage after plan',
				(b, a) => a.pushCount === (b.noteKind === 'clean' ? 1 : 0) || 'pushCount mismatch',
				(b, a) => a.blockedBySecret === (b.noteKind === 'secret') || 'blockedBySecret mismatch',
				(b, a) => a.journalPhase === (b.noteKind === 'clean' ? 'planned' : 'rolled_back') || 'journalPhase mismatch',
			],
		},
		{
			name: 'commitSuccess',
			pre: (s) => s.stage === 'planned',
			apply: advanceUploadAndCommit,
			post: [
				(_b, a) => a.stage === 'done' || 'stage must be done',
				(_b, a) => a.journalPhase === 'checkpointed' || 'journalPhase must be checkpointed',
			],
		},
		{
			name: 'crashDuringUpload',
			pre: (s) => s.stage === 'planned',
			apply: simulateCrashAndRecover,
			post: [
				(_b, a) => a.stage === 'recovered' || 'stage must be recovered',
				(_b, a) => a.journalPhase === 'rolled_back' || 'interrupted upload must roll back',
			],
		},
	],
	invariants: [
		{
			name: 'unsafe-notes-never-commit',
			holds: (s) => s.noteKind === 'clean' || (s.pushCount === 0 && s.journalPhase !== 'checkpointed'),
		},
		{
			name: 'terminal-always-safe-journal',
			holds: (s) => !isDone(s) || s.journalPhase === 'checkpointed' || s.journalPhase === 'rolled_back',
		},
	],
	liveness: [
		{
			name: 'system-always-reaches-safe-end',
			from: (s) => !isDone(s),
			to: isDone,
		},
	],
});
