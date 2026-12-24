import type { FolderMapping, MappingTarget } from '../types';
import type { BranchCommitDetail, GitForgeProvider } from '../providers/provider';
import type { VaultStorageAdapter } from '../sync/snapshots';
import { utf8ToBytes } from '../util/encoding';
import { escapeInlineMarkdownText } from '../util/markdown-sanitize';
import { joinPosixPath, stripPrefix } from '../util/paths';

export const CHANGELOG_FOLDER = '_gitweave-changelogs';

export interface ChangelogBuildParams {
	mappingLabel: string;
	localFolder: string;
	remotePath: string;
	targetLabel: string;
	windowDays: number;
	generatedIso: string;
	commits: readonly BranchCommitDetail[];
}

function formatNoteLink(filePath: string, localFolder: string, remotePath: string): string {
	const rel = remotePath ? stripPrefix(filePath, remotePath) ?? filePath : filePath;
	const vaultPath = joinPosixPath(localFolder, rel);
	if (vaultPath.toLowerCase().endsWith('.md')) {
		const withoutExt = vaultPath.slice(0, -3);
		return `[[${withoutExt}]]`;
	}
	return `\`${vaultPath}\``;
}

export function buildVaultChangelogMarkdown(params: ChangelogBuildParams): string {
	const created = new Set<string>();
	const modified = new Set<string>();
	const renamed = new Set<string>();
	const deleted = new Set<string>();
	const authors = new Set<string>();
	let verifiedCount = 0;

	for (const commit of params.commits) {
		authors.add(escapeInlineMarkdownText(commit.authorUsername || commit.authorName));
		if (commit.verified) {
			verifiedCount += 1;
		}
		for (const file of commit.files) {
			const link = formatNoteLink(file.path, params.localFolder, params.remotePath);
			switch (file.status) {
				case 'added':
					created.add(link);
					break;
				case 'removed':
					deleted.add(`\`${file.path}\``);
					break;
				case 'renamed':
					renamed.add(
						file.previousPath ? `\`${file.previousPath}\` -> ${link}` : link,
					);
					break;
				default:
					modified.add(link);
					break;
			}
		}
	}

	const dateStamp = params.generatedIso.slice(0, 10);
	const safeLabel = escapeInlineMarkdownText(params.mappingLabel);
	const safeTarget = escapeInlineMarkdownText(params.targetLabel);
	const lines: string[] = [
		'---',
		`gitweave_changelog: true`,
		`mapping: ${JSON.stringify(params.mappingLabel)}`,
		`target: ${JSON.stringify(params.targetLabel)}`,
		`window_days: ${params.windowDays}`,
		`generated_at: ${JSON.stringify(params.generatedIso)}`,
		'---',
		'',
		`# Vault Changelog: ${safeLabel} (${dateStamp})`,
		'',
		`- Target: \`${safeTarget}\``,
		`- Window: last ${params.windowDays} day(s)`,
		`- Commits: ${params.commits.length} (${verifiedCount} verified)`,
		`- Authors: ${authors.size > 0 ? Array.from(authors).join(', ') : 'none'}`,
		'',
	];

	if (created.size > 0) {
		lines.push('## Created', '');
		for (const item of Array.from(created).sort()) {
			lines.push(`- ${item}`);
		}
		lines.push('');
	}

	if (modified.size > 0) {
		lines.push('## Updated', '');
		for (const item of Array.from(modified).sort()) {
			lines.push(`- ${item}`);
		}
		lines.push('');
	}

	if (renamed.size > 0) {
		lines.push('## Renamed', '');
		for (const item of Array.from(renamed).sort()) {
			lines.push(`- ${item}`);
		}
		lines.push('');
	}

	if (deleted.size > 0) {
		lines.push('## Deleted', '');
		for (const item of Array.from(deleted).sort()) {
			lines.push(`- ${item}`);
		}
		lines.push('');
	}

	lines.push('## Commit timeline', '');
	if (params.commits.length === 0) {
		lines.push('No commits recorded in this window.');
	} else {
		for (const commit of params.commits) {
			const datePart = commit.dateIso ? commit.dateIso.slice(0, 10) : '';
			const badge = commit.verified ? ' [Verified]' : '';
			const safeAuthor = escapeInlineMarkdownText(commit.authorName);
			const safeMsg = escapeInlineMarkdownText(commit.message || 'No commit message');
			lines.push(`- \`${commit.shortSha}\` (${datePart}, ${safeAuthor}${badge}): ${safeMsg}`);
		}
	}
	lines.push('');

	return lines.join('\n');
}

function slugifyLabel(input: string): string {
	return (
		input
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.slice(0, 40) || 'vault'
	);
}

export async function generateVaultChangelogNote(params: {
	vault: VaultStorageAdapter;
	provider: GitForgeProvider;
	mapping: FolderMapping;
	target: MappingTarget;
	windowDays: number;
	now?: Date;
}): Promise<{ filePath: string; commitCount: number }> {
	const now = params.now ?? new Date();
	const sinceDate = new Date(now.getTime() - params.windowDays * 24 * 60 * 60 * 1000);
	const commits = await params.provider.listRecentBranchCommits(
		params.target.owner,
		params.target.repo,
		params.target.branch,
		{
			remotePath: params.target.remotePath || undefined,
			sinceIso: sinceDate.toISOString(),
			limit: 25,
			includeFiles: true,
		},
	);

	const markdown = buildVaultChangelogMarkdown({
		mappingLabel: params.mapping.label,
		localFolder: params.mapping.localFolder,
		remotePath: params.target.remotePath,
		targetLabel: `${params.target.owner}/${params.target.repo}@${params.target.branch}`,
		windowDays: params.windowDays,
		generatedIso: now.toISOString(),
		commits,
	});

	const dateStamp = now.toISOString().slice(0, 10);
	const fileName = `changelog-${dateStamp}-${slugifyLabel(params.mapping.label)}.md`;
	const filePath = joinPosixPath(CHANGELOG_FOLDER, fileName);
	await params.vault.ensureFolder(CHANGELOG_FOLDER);
	await params.vault.writeBinary(filePath, utf8ToBytes(markdown));
	return { filePath, commitCount: commits.length };
}
