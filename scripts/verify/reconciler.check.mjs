import { jiti, runPropertyModel } from './run-engine.mjs';

const { planSync } = await jiti.import('../../src/sync/reconciler.ts');
const { DEFAULT_PRIVACY_GATE } = await jiti.import('../../src/util/settings-healer.ts');

function buildExpected(s) {
	if (!s.folderExists && s.base !== 'none' && s.local === 'none' && s.direction !== 'pull-only') {
		return { abortCode: 'MISSING_LOCAL_FOLDER', opKind: 'none' };
	}
	if (s.local === s.remote) {
		return { abortCode: 'none', opKind: s.local === 'none' && s.base === 'none' ? 'none' : 'unchanged' };
	}
	if (s.direction === 'push-only') {
		if (s.local !== 'none') {
			if (!s.staged) return { abortCode: 'none', opKind: 'unstaged-skip' };
			return { abortCode: 'none', opKind: s.remote !== 'none' ? 'push-update' : 'push-create' };
		}
		if (s.base !== 'none' && s.remote !== 'none') {
			return { abortCode: 'none', opKind: s.staged ? 'push-delete' : 'unstaged-skip' };
		}
		return { abortCode: 'none', opKind: 'unchanged' };
	}
	if (s.direction === 'pull-only') {
		if (s.remote !== 'none') {
			return { abortCode: 'none', opKind: s.local !== 'none' ? 'pull-update' : 'pull-create' };
		}
		if (s.base !== 'none' && s.local !== 'none') {
			return { abortCode: 'none', opKind: 'pull-delete' };
		}
		return { abortCode: 'none', opKind: 'unchanged' };
	}
	const localChanged = s.local !== s.base;
	const remoteChanged = s.remote !== s.base;
	if (localChanged && !remoteChanged) {
		if (s.local !== 'none') {
			if (!s.staged) return { abortCode: 'none', opKind: 'unstaged-skip' };
			return { abortCode: 'none', opKind: s.remote !== 'none' ? 'push-update' : 'push-create' };
		}
		if (s.remote !== 'none') {
			return { abortCode: 'none', opKind: s.staged ? 'push-delete' : 'unstaged-skip' };
		}
		return { abortCode: 'none', opKind: 'unchanged' };
	}
	if (!localChanged && remoteChanged) {
		if (s.remote !== 'none') {
			return { abortCode: 'none', opKind: s.local !== 'none' ? 'pull-update' : 'pull-create' };
		}
		return { abortCode: 'none', opKind: 'pull-delete' };
	}
	if (s.local !== 'none' && s.remote !== 'none') {
		return { abortCode: 'none', opKind: 'three-way-merge' };
	}
	return { abortCode: 'none', opKind: 'conflict' };
}

function evaluateReconcile(s) {
	if (s.evaluated) {
		throw new Error('state already evaluated');
	}
	const baseFiles = s.base === 'none' ? {} : {
		'note.md': {
			path: 'note.md',
			localBlobSha: s.base,
			remoteBlobSha: s.base,
			baseBlobSha: s.base,
			lastSyncedAt: '2026-12-24T00:00:00Z',
			encrypted: false,
		},
	};
	const localFiles = s.local === 'none' ? {} : {
		'note.md': {
			path: 'note.md',
			sha: s.local,
			byteLength: 12,
			textContent: `# Note ${s.local}`,
		},
	};
	const remoteFiles = s.remote === 'none' ? {} : {
		'note.md': {
			path: 'note.md',
			sha: s.remote,
			byteLength: 12,
		},
	};
	const plan = planSync({
		mappingId: 'map-1',
		targetId: 'tgt-1',
		targetLabel: 'posido/test',
		direction: s.direction,
		localFolderExists: s.folderExists,
		baseCommitSha: s.base === 'none' ? null : 'commit-base',
		remoteCommitSha: s.remote === 'none' ? null : 'commit-remote',
		baseFiles,
		localFiles,
		remoteFiles,
		stagedPaths: s.staged ? new Set(['note.md']) : new Set(),
		privacyGate: DEFAULT_PRIVACY_GATE,
	});
	const op = plan.operations.find((item) => item.path === 'note.md');
	return {
		...s,
		evaluated: true,
		abortCode: plan.aborted ? plan.aborted.code : 'none',
		opKind: op ? op.kind : 'none',
	};
}

const initStates = [];
for (const base of ['none', 'v1']) {
	for (const local of ['none', 'v1', 'v2']) {
		for (const remote of ['none', 'v1', 'v2']) {
			for (const direction of ['bidirectional', 'push-only', 'pull-only']) {
				for (const folderExists of [true, false]) {
					if (!folderExists && local !== 'none') continue;
					for (const staged of [true, false]) {
						initStates.push({
							evaluated: false,
							base,
							local,
							remote,
							direction,
							folderExists,
							staged,
							abortCode: 'none',
							opKind: 'none',
						});
					}
				}
			}
		}
	}
}

runPropertyModel({
	name: 'gitweave 3-tree reconciler safety',
	assumptions: [
		'Single representative Markdown note across base {none, v1} and local/remote {none, v1, v2} states',
		'Exhaustive over all 3 directions, folder existence flags, and staging flags',
		'Rename matching and binary merge rules are tested additionally in Vitest unit suites',
	],
	refuses: 'throw',
	init: () => initStates,
	terminal: (s) => s.evaluated,
	actions: [
		{
			name: 'reconcile',
			pre: (s) => !s.evaluated,
			apply: evaluateReconcile,
			post: [
				(_before, after) => after.evaluated === true || 'evaluated must become true',
				(before, after) => after.abortCode === buildExpected(before).abortCode || `abortCode mismatch for ${JSON.stringify(before)}`,
				(before, after) => after.opKind === buildExpected(before).opKind || `opKind mismatch for ${JSON.stringify(before)}`,
			],
		},
	],
	invariants: [
		{
			name: 'no-silent-overwrite-on-divergence',
			holds: (s) => {
				if (!s.evaluated || s.abortCode !== 'none') return true;
				if (s.direction !== 'bidirectional') return true;
				const diverged = s.local !== s.base && s.remote !== s.base && s.local !== s.remote;
				if (!diverged) return true;
				return s.opKind === 'three-way-merge' || s.opKind === 'conflict' || `diverged state produced ${s.opKind}`;
			},
		},
		{
			name: 'missing-folder-never-wipes-remote',
			holds: (s) => {
				if (!s.evaluated) return true;
				if (!s.folderExists && s.base !== 'none' && s.local === 'none' && s.direction !== 'pull-only') {
					return (s.abortCode === 'MISSING_LOCAL_FOLDER' && s.opKind === 'none') || 'missing folder failed to abort';
				}
				return true;
			},
		},
		{
			name: 'direction-isolation',
			holds: (s) => {
				if (!s.evaluated) return true;
				if (s.direction === 'push-only' && s.opKind.startsWith('pull-')) return 'push-only emitted pull operation';
				if (s.direction === 'pull-only' && s.opKind.startsWith('push-')) return 'pull-only emitted push operation';
				return true;
			},
		},
		{
			name: 'unstaged-never-pushes',
			holds: (s) => {
				if (!s.evaluated || s.staged) return true;
				return !s.opKind.startsWith('push-') || `unstaged note emitted ${s.opKind}`;
			},
		},
	],
	liveness: [
		{
			name: 'every-plan-terminates',
			from: (s) => !s.evaluated,
			to: (s) => s.evaluated,
		},
	],
});
