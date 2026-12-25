import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

function sha256File(filePath) {
	return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function listTsFiles(dir) {
	const results = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			results.push(...listTsFiles(full));
		} else if (entry.isFile() && entry.name.endsWith('.ts')) {
			results.push(full);
		}
	}
	return results;
}

const failures = [];
const passes = [];

function check(label, condition, detail = '') {
	if (condition) {
		passes.push(`${label}${detail ? ` (${detail})` : ''}`);
	} else {
		failures.push(`${label}${detail ? `: ${detail}` : ''}`);
	}
}

// 1. Hygiene files required for Scorecard Health: Excellent + repository governance
for (const requiredFile of [
	'manifest.json',
	'versions.json',
	'LICENSE',
	'README.md',
	'CONTRIBUTING.md',
	'SECURITY.md',
	'styles.css',
	'.github/FUNDING.yml',
	'.github/CODEOWNERS',
	'.github/workflows/ci.yml',
	'.github/workflows/codeql.yml',
	'.github/workflows/release.yml',
]) {
	check(`Hygiene file exists: ${requiredFile}`, existsSync(resolve(root, requiredFile)));
}

// 2. Manifest & fundingUrl validation
const manifest = JSON.parse(readFileSync(resolve(root, 'manifest.json'), 'utf8'));
check('manifest.id clean', manifest.id === 'gitweave' && !/obsidian|plugin/i.test(manifest.id));
check('manifest.isDesktopOnly is false', manifest.isDesktopOnly === false);
const isAtLeast = (version, minimum) => {
	const parts = String(version).split('.').map(Number);
	const wanted = minimum.split('.').map(Number);
	const firstDifference = wanted.findIndex((value, index) => parts[index] !== value);
	return firstDifference === -1 || parts[firstDifference] > wanted[firstDifference];
};
check('manifest.minAppVersion >= 1.13.0', isAtLeast(manifest.minAppVersion, '1.13.0'));
check(
	'manifest.fundingUrl configured for GitHub Sponsors',
	manifest.fundingUrl === 'https://github.com/sponsors/posido',
	String(manifest.fundingUrl),
);

// 3. Zero runtime dependencies in package.json
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const runtimeDeps = Object.keys(pkg.dependencies ?? {});
check('Zero runtime npm dependencies', runtimeDeps.length === 0, `${runtimeDeps.length} dependencies`);

// 4. Byte-for-byte deterministic build reproducibility
execSync('node esbuild.config.mjs production', { cwd: root, stdio: 'pipe' });
const firstHash = sha256File(resolve(root, 'main.js'));
execSync('node esbuild.config.mjs production', { cwd: root, stdio: 'pipe' });
const secondHash = sha256File(resolve(root, 'main.js'));
check('Byte-for-byte reproducible main.js', firstHash === secondHash, `sha256=${firstHash.slice(0, 16)}...`);

// 5. Zero high-risk Scorecard capability patterns in compiled main.js
const bundle = readFileSync(resolve(root, 'main.js'), 'utf8');
const forbiddenPatterns = [
	{ name: 'Shell Execution (child_process)', regex: /require\(["'](?:node:)?child_process["']\)/ },
	{ name: 'Direct Filesystem Access (fs)', regex: /require\(["'](?:node:)?fs(?:\/promises)?["']\)/ },
	{ name: 'Node OS module', regex: /require\(["'](?:node:)?os["']\)/ },
	{ name: 'Node Path module', regex: /require\(["'](?:node:)?path["']\)/ },
	{ name: 'Node HTTP module', regex: /require\(["'](?:node:)?https?["']\)/ },
	{ name: 'Dynamic Code Execution (eval)', regex: /\beval\s*\(/ },
	{ name: 'Dynamic Code Execution (new Function)', regex: /\bnew\s+Function\s*\(/ },
	{ name: 'Browser localStorage', regex: /\b(?:window\.)?localStorage\b/ },
	{ name: 'Browser sessionStorage', regex: /\b(?:window\.)?sessionStorage\b/ },
	{ name: 'Runtime base64 (atob/btoa)', regex: /\b(?:atob|btoa)\s*\(/ },
	{ name: 'Clipboard Access', regex: /\b(?:navigator|electron)\.clipboard\b/ },
	{ name: 'Unsafe innerHTML', regex: /\.innerHTML\s*=/ },
	{ name: 'Unsafe outerHTML', regex: /\.outerHTML\s*=/ },
	{ name: 'Unsafe insertAdjacentHTML', regex: /\.insertAdjacentHTML\s*\(/ },
	{ name: 'Unsafe document.write', regex: /\bdocument\.write\s*\(/ },
	{ name: 'Console log spam', regex: /\bconsole\.log\s*\(/ },
	{ name: 'Vault.delete instead of trashFile', regex: /\.vault\.delete\s*\(/ },
	{ name: 'Vault full enumeration (getFiles)', regex: /\.vault\.(?:getFiles|getMarkdownFiles)\s*\(/ },
];

for (const pat of forbiddenPatterns) {
	check(`Bundle clean of ${pat.name}`, !pat.regex.test(bundle));
}

// 6. Zero em/en dashes across docs, manifest, and all TypeScript sources
const proseTargets = [
	resolve(root, 'README.md'),
	resolve(root, 'CONTRIBUTING.md'),
	resolve(root, 'SECURITY.md'),
	resolve(root, 'docs/QUICKSTART.md'),
	resolve(root, 'docs/QUICKSTART.de.md'),
	resolve(root, 'docs/FEATURES.md'),
	resolve(root, 'docs/FEATURES.de.md'),
	resolve(root, 'manifest.json'),
	...listTsFiles(resolve(root, 'src')),
];
const dashHits = [];
for (const abs of proseTargets) {
	if (!existsSync(abs)) continue;
	const text = readFileSync(abs, 'utf8');
	if (/[\u2013\u2014]/.test(text)) {
		dashHits.push(relative(root, abs).replace(/\\/g, '/'));
	}
}
check(
	'Zero em/en dashes in docs, manifest, and src/',
	dashHits.length === 0,
	dashHits.length === 0 ? `${proseTargets.length} files clean` : dashHits.join(', '),
);

// 7. Zero npm audit vulnerabilities
let auditJson;
// `npm run` exports a user-level `allow-scripts` setting, and a nested project-scoped npm call rejects it.
const auditEnv = Object.fromEntries(
	Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'npm_config_allow_scripts'),
);
try {
	const raw = execSync('npm audit --json', {
		cwd: root,
		encoding: 'utf8',
		env: auditEnv,
		stdio: ['pipe', 'pipe', 'pipe'],
	});
	auditJson = JSON.parse(raw);
} catch (error) {
	const out = error && typeof error === 'object' && 'stdout' in error ? String(error.stdout) : '{}';
	auditJson = JSON.parse(out || '{}');
}
const totalVulns = auditJson?.metadata?.vulnerabilities?.total ?? -1;
check('npm audit reports 0 vulnerabilities', totalVulns === 0, `total=${totalVulns}`);

console.log('\n=== GitWeave Obsidian Scorecard Audit ===');
for (const item of passes) {
	console.log(`  PASS  ${item}`);
}
for (const item of failures) {
	console.error(`  FAIL  ${item}`);
}
console.log(`\nSummary: ${passes.length} passed, ${failures.length} failed.`);

if (failures.length > 0) {
	process.exit(1);
}
