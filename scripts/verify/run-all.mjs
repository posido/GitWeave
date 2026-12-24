import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = resolve(fileURLToPath(new URL('.', import.meta.url)));
const checks = [
	'reconciler.check.mjs',
	'privacy.check.mjs',
	'journal.check.mjs',
	'system.check.mjs',
];

let failed = 0;
for (const file of checks) {
	const target = resolve(dir, file);
	console.log(`\n=== Running ${file} ===`);
	const result = spawnSync(process.execPath, [target], { stdio: 'inherit' });
	if (result.status !== 0) {
		failed += 1;
	}
}

if (failed > 0) {
	console.error(`\nProperty verification failed: ${failed} of ${checks.length} model(s) failed.`);
	process.exit(1);
}
console.log(`\nAll ${checks.length} formal property models passed exhaustively.`);
