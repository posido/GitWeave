import { spawnSync } from 'node:child_process';
import process from 'node:process';

const args = new Set(process.argv.slice(2));
const ifSupported = args.has('--if-supported');
const repoFlagIndex = process.argv.indexOf('--repo');
const repo =
	repoFlagIndex !== -1 && process.argv[repoFlagIndex + 1]
		? process.argv[repoFlagIndex + 1]
		: 'posido/gitweave';

const [owner, repoName] = repo.split('/');
if (!owner || !repoName) {
	console.error(`Invalid --repo format "${repo}". Expected "owner/name".`);
	process.exit(1);
}

function runGhApi(method, endpoint, payload) {
	const cliArgs = ['api', '-X', method, endpoint, '-H', 'Accept: application/vnd.github+json'];
	if (payload !== undefined) {
		cliArgs.push('--input', '-');
	}
	const result = spawnSync('gh', cliArgs, {
		input: payload !== undefined ? JSON.stringify(payload) : undefined,
		encoding: 'utf8',
	});
	return {
		ok: result.status === 0,
		status: result.status,
		stdout: (result.stdout || '').trim(),
		stderr: (result.stderr || '').trim(),
	};
}

function runGhGraphql(query, variables = {}) {
	const payload = { query, variables };
	const result = spawnSync('gh', ['api', 'graphql', '--input', '-'], {
		input: JSON.stringify(payload),
		encoding: 'utf8',
	});
	return {
		ok: result.status === 0,
		status: result.status,
		stdout: (result.stdout || '').trim(),
		stderr: (result.stderr || '').trim(),
	};
}

function isPlanGateError(output) {
	return /Upgrade to GitHub Pro or make this repository public|not enabled for this repository|Advanced Security must be enabled/i.test(output);
}

console.log(`Configuring repository settings, security, sponsorships, topics, and rulesets for ${repo} (modeled on SSHBay/sshbay)...`);

// 1. Repository-level merge, feature, and branch hygiene settings.
const repoPatch = runGhApi('PATCH', `repos/${repo}`, {
	allow_squash_merge: true,
	allow_rebase_merge: true,
	allow_merge_commit: true,
	delete_branch_on_merge: true,
	has_issues: true,
	has_projects: true,
	has_discussions: true,
	has_wiki: false,
	web_commit_signoff_required: false,
});

if (!repoPatch.ok) {
	console.error(`FAIL  PATCH repos/${repo}: ${repoPatch.stderr || repoPatch.stdout}`);
	process.exit(1);
}
console.log('PASS  Repository settings updated (delete_branch_on_merge=true, has_discussions=true, has_wiki=false).');

// 2. Repository topics for discoverability.
const topicsRes = runGhApi('PUT', `repos/${repo}/topics`, {
	names: [
		'obsidian',
		'obsidian-plugin',
		'git',
		'github',
		'gitlab',
		'forgejo',
		'gitea',
		'sync',
		'e2ee',
		'markdown',
		'typescript',
	],
});

if (!topicsRes.ok) {
	console.error(`FAIL  PUT repos/${repo}/topics: ${topicsRes.stderr || topicsRes.stdout}`);
	process.exit(1);
}
console.log('PASS  Repository topics updated.');

// 3. Enable repository Sponsorships button (hasSponsorshipsEnabled) via GraphQL, matching SSHBay/sshbay.
const idQuery = runGhGraphql(
	'query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { id hasSponsorshipsEnabled } }',
	{ owner, name: repoName },
);
if (idQuery.ok) {
	try {
		const parsed = JSON.parse(idQuery.stdout);
		const repoNode = parsed?.data?.repository;
		if (repoNode?.id) {
			const sponsorMut = runGhGraphql(
				'mutation($id: ID!) { updateRepository(input: { repositoryId: $id, hasSponsorshipsEnabled: true }) { repository { hasSponsorshipsEnabled } } }',
				{ id: repoNode.id },
			);
			const combined = `${sponsorMut.stderr}\n${sponsorMut.stdout}`;
			if (sponsorMut.ok && !/"errors"\s*:/.test(sponsorMut.stdout)) {
				const mutData = JSON.parse(sponsorMut.stdout);
				const enabled = Boolean(mutData?.data?.updateRepository?.repository?.hasSponsorshipsEnabled);
				console.log(`PASS  Repository Sponsorships button enabled (hasSponsorshipsEnabled=${enabled}).`);
			} else if (ifSupported && (isPlanGateError(combined) || /private|sponsorship/i.test(combined))) {
				console.log('DEFER Repository Sponsorships button: GitHub requires repository to be public before enabling.');
			} else {
				console.error(`FAIL  GraphQL updateRepository(hasSponsorshipsEnabled): ${combined}`);
				process.exit(1);
			}
		}
	} catch (error) {
		console.error(`FAIL  Could not parse GraphQL response: ${error instanceof Error ? error.message : String(error)}`);
		process.exit(1);
	}
} else {
	console.error(`FAIL  GraphQL repository ID query: ${idQuery.stderr || idQuery.stdout}`);
	process.exit(1);
}

// 4. Enable Dependabot alerts, Dependabot security updates, Secret Scanning, and Push Protection (matching SSHBay/sshbay).
const vulnAlerts = runGhApi('PUT', `repos/${repo}/vulnerability-alerts`);
if (vulnAlerts.ok) {
	console.log('PASS  Dependabot vulnerability alerts enabled.');
} else if (!ifSupported) {
	console.error(`FAIL  PUT repos/${repo}/vulnerability-alerts: ${vulnAlerts.stderr || vulnAlerts.stdout}`);
	process.exit(1);
}

const secFixes = runGhApi('PUT', `repos/${repo}/automated-security-fixes`);
if (secFixes.ok) {
	console.log('PASS  Dependabot security updates enabled.');
} else if (!ifSupported) {
	console.error(`FAIL  PUT repos/${repo}/automated-security-fixes: ${secFixes.stderr || secFixes.stdout}`);
	process.exit(1);
}

const secAnalysis = runGhApi('PATCH', `repos/${repo}`, {
	security_and_analysis: {
		secret_scanning: { status: 'enabled' },
		secret_scanning_push_protection: { status: 'enabled' },
	},
});
if (secAnalysis.ok) {
	console.log('PASS  Secret scanning and push protection enabled.');
} else {
	const combined = `${secAnalysis.stderr}\n${secAnalysis.stdout}`;
	if (ifSupported && isPlanGateError(combined)) {
		console.log('DEFER Secret scanning and push protection: requires public repository on GitHub Free.');
	} else {
		console.error(`FAIL  PATCH security_and_analysis: ${combined}`);
		process.exit(1);
	}
}

// 5. Inspect existing rulesets for idempotent create/update.
const existingRes = runGhApi('GET', `repos/${repo}/rulesets`);
if (!existingRes.ok) {
	const combined = `${existingRes.stderr}\n${existingRes.stdout}`;
	if (ifSupported && isPlanGateError(combined)) {
		console.log('DEFER Repository rulesets ("Protect main" and "Protect release tags"): GitHub Free blocks rulesets while repo is private (HTTP 403).');
		console.log('      Run `npm run repo:protect` immediately after switching posido/gitweave to public.');
		process.exit(0);
	}
	console.error(`FAIL  GET repos/${repo}/rulesets: ${combined}`);
	process.exit(1);
}

let existingRulesets = [];
try {
	const parsed = JSON.parse(existingRes.stdout || '[]');
	if (Array.isArray(parsed)) {
		existingRulesets = parsed;
	}
} catch {
	existingRulesets = [];
}

function upsertRuleset(payload) {
	const match = existingRulesets.find((item) => item && item.name === payload.name);
	const res =
		match && typeof match.id === 'number'
			? runGhApi('PUT', `repos/${repo}/rulesets/${match.id}`, payload)
			: runGhApi('POST', `repos/${repo}/rulesets`, payload);
	if (!res.ok) {
		const combined = `${res.stderr}\n${res.stdout}`;
		if (ifSupported && isPlanGateError(combined)) {
			console.log(`DEFER Ruleset "${payload.name}": GitHub Free blocks rulesets while repo is private (HTTP 403).`);
			return false;
		}
		console.error(`FAIL  Ruleset "${payload.name}": ${combined}`);
		process.exit(1);
	}
	console.log(`PASS  Ruleset "${payload.name}" active.`);
	return true;
}

// 6. "Protect main" branch ruleset modeled directly on SSHBay/sshbay ruleset 28229585.
const protectMainPayload = {
	name: 'Protect main',
	target: 'branch',
	enforcement: 'active',
	bypass_actors: [],
	conditions: {
		ref_name: {
			include: ['~DEFAULT_BRANCH'],
			exclude: [],
		},
	},
	rules: [
		{ type: 'deletion' },
		{ type: 'non_fast_forward' },
		{
			type: 'pull_request',
			parameters: {
				required_approving_review_count: 0,
				dismiss_stale_reviews_on_push: true,
				required_reviewers: [],
				require_code_owner_review: false,
				dismissal_restriction: { enabled: false, allowed_actors: [] },
				require_last_push_approval: false,
				required_review_thread_resolution: false,
				require_extra_approval_for_unattributed_changes: true,
				allowed_merge_methods: ['squash'],
			},
		},
		{
			type: 'required_status_checks',
			parameters: {
				strict_required_status_checks_policy: true,
				do_not_enforce_on_create: false,
				required_status_checks: [
					{ context: 'verify', integration_id: 15368 },
				],
			},
		},
		{ type: 'required_linear_history' },
		{
			type: 'code_scanning',
			parameters: {
				code_scanning_tools: [
					{
						tool: 'CodeQL',
						security_alerts_threshold: 'high_or_higher',
						alerts_threshold: 'errors',
					},
				],
			},
		},
	],
};

upsertRuleset(protectMainPayload);

// 7. "Protect release tags" ruleset so published Obsidian semver tags cannot be overwritten or deleted.
const protectTagsPayload = {
	name: 'Protect release tags',
	target: 'tag',
	enforcement: 'active',
	bypass_actors: [],
	conditions: {
		ref_name: {
			include: ['refs/tags/[0-9]*'],
			exclude: [],
		},
	},
	rules: [
		{ type: 'deletion' },
		{ type: 'non_fast_forward' },
	],
};

upsertRuleset(protectTagsPayload);
