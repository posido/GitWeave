import type { FolderMapping, LocalePreference, MappingTarget } from '../types';
import { translate } from '../i18n';
import type { BranchCommitDetail, GitForgeProvider } from '../providers/provider';
import type { VaultStorageAdapter } from '../sync/snapshots';
import { utf8ToBytes } from '../util/encoding';
import { escapeInlineMarkdownText } from '../util/markdown-sanitize';
import { joinPosixPath, stripPrefix } from '../util/paths';

export const CHANGELOG_FOLDER = '_gitweave-changelogs';
const CHANGELOG_COMMIT_LIMIT = 25;

export interface ChangelogBuildParams {
	mappingLabel: string;
	localFolder: string;
	remotePath: string;
	targetLabel: string;
	windowDays: number;
	generatedIso: string;
	/** Local calendar day shown in the heading; defaults to the day of `generatedIso`. */
	dateStamp?: string;
	commits: readonly BranchCommitDetail[];
	/** Set when the provider query hit this limit, so older commits may be missing. */
	truncatedAt?: number;
	locale?: LocalePreference;
}

function sanitizeYamlScalar(val: string): string {
	return JSON.stringify(val.replace(/<%/g, '&lt;%').replace(/%>/g, '%&gt;'));
}

function escapeDataviewInlinePrefix(text: string): string {
	return text.replace(/(^|[^\\])\$=/g, '$1\\$=').replace(/^(\s*)=/, '$1\\=');
}

function formatCodePath(rawPath: string): string {
	const clean = rawPath.replace(/[\r\n\t]+/g, ' ').replace(/<%/g, '&lt;%').replace(/%>/g, '%&gt;');
	if (/[`|[\]<>]/.test(clean) || /\$=/.test(clean) || /^\$?=/.test(clean.trimStart())) {
		return escapeDataviewInlinePrefix(escapeInlineMarkdownText(clean));
	}
	return `\`${clean}\``;
}

function formatNoteLink(filePath: string, localFolder: string, remotePath: string): string {
	const rel = remotePath ? stripPrefix(filePath, remotePath) ?? filePath : filePath;
	const vaultPath = joinPosixPath(localFolder, rel);
	const cleanPath = vaultPath.replace(/[\r\n\t]+/g, ' ');
	if (cleanPath.toLowerCase().endsWith('.md')) {
		const withoutExt = cleanPath.slice(0, -3);
		if (!/[[\]|`<>#^]|<%|%>|\$=/.test(withoutExt) && !/^\$?=/.test(withoutExt.trimStart())) {
			return `[[${withoutExt}]]`;
		}
		return escapeDataviewInlinePrefix(escapeInlineMarkdownText(cleanPath));
	}
	return formatCodePath(cleanPath);
}

export function buildVaultChangelogMarkdown(params: ChangelogBuildParams): string {
	const locale = params.locale ?? 'en';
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
			// A commit can also touch files outside the mapped remote folder; those have no note here.
			const isMapped = (path: string): boolean =>
				!params.remotePath || stripPrefix(path, params.remotePath) !== null;
			if (!isMapped(file.path)) {
				if (file.previousPath && isMapped(file.previousPath)) {
					deleted.add(formatCodePath(file.previousPath));
				}
				continue;
			}
			const link = formatNoteLink(file.path, params.localFolder, params.remotePath);
			switch (file.status) {
				case 'added':
					created.add(link);
					break;
				case 'removed':
					deleted.add(formatCodePath(file.path));
					break;
				case 'renamed':
					renamed.add(
						file.previousPath ? `${formatCodePath(file.previousPath)} -> ${link}` : link,
					);
					break;
				default:
					modified.add(link);
					break;
			}
		}
	}

	const dateStamp =
		params.dateStamp ??
		(/^\d{4}-\d{2}-\d{2}/.test(params.generatedIso) ? params.generatedIso.slice(0, 10) : 'unknown-date');
	const safeLabel = escapeInlineMarkdownText(params.mappingLabel);
	const safeTarget = formatCodePath(params.targetLabel);
	const lines: string[] = [
		'---',
		`gitweave_changelog: true`,
		`mapping: ${sanitizeYamlScalar(params.mappingLabel)}`,
		`target: ${sanitizeYamlScalar(params.targetLabel)}`,
		`window_days: ${params.windowDays}`,
		`generated_at: ${sanitizeYamlScalar(params.generatedIso)}`,
		'---',
		'',
		`# ${translate(locale, 'changelogNoteHeading', { label: safeLabel, date: dateStamp })}`,
		'',
		`- ${translate(locale, 'changelogNoteTarget', { target: safeTarget })}`,
		`- ${translate(locale, 'changelogNoteWindow', { days: params.windowDays })}`,
		`- ${translate(locale, 'changelogNoteCommits', { count: params.commits.length, verified: verifiedCount })}`,
		`- ${translate(locale, 'changelogNoteAuthors', {
			authors: authors.size > 0 ? Array.from(authors).join(', ') : translate(locale, 'changelogNoteNoAuthors'),
		})}`,
		'',
	];
	if (params.truncatedAt !== undefined) {
		lines.push(translate(locale, 'changelogNoteTruncated', { limit: params.truncatedAt }), '');
	}

	if (created.size > 0) {
		lines.push(`## ${translate(locale, 'changelogNoteCreated')}`, '');
		for (const item of Array.from(created).sort()) {
			lines.push(`- ${item}`);
		}
		lines.push('');
	}

	if (modified.size > 0) {
		lines.push(`## ${translate(locale, 'changelogNoteUpdated')}`, '');
		for (const item of Array.from(modified).sort()) {
			lines.push(`- ${item}`);
		}
		lines.push('');
	}

	if (renamed.size > 0) {
		lines.push(`## ${translate(locale, 'changelogNoteRenamed')}`, '');
		for (const item of Array.from(renamed).sort()) {
			lines.push(`- ${item}`);
		}
		lines.push('');
	}

	if (deleted.size > 0) {
		lines.push(`## ${translate(locale, 'changelogNoteDeleted')}`, '');
		for (const item of Array.from(deleted).sort()) {
			lines.push(`- ${item}`);
		}
		lines.push('');
	}

	lines.push(`## ${translate(locale, 'changelogNoteTimeline')}`, '');
	if (params.commits.length === 0) {
		lines.push(translate(locale, 'changelogNoteEmpty'));
	} else {
		for (const commit of params.commits) {
			const commitDate = new Date(commit.dateIso || Number.NaN);
			const datePart = Number.isNaN(commitDate.getTime()) ? 'unknown-date' : formatCalendarDay(commitDate);
			const safeSha = /^[0-9a-zA-Z._-]{1,64}$/.test(commit.shortSha) ? commit.shortSha : 'unknown';
			const badge = commit.verified ? ` [${translate(locale, 'badgeVerified')}]` : '';
			const safeAuthor = escapeInlineMarkdownText(commit.authorName);
			const safeMsg = escapeInlineMarkdownText(commit.message || translate(locale, 'historyNoMessage'));
			lines.push(`- \`${safeSha}\` (${datePart}, ${safeAuthor}${badge}): ${safeMsg}`);
		}
	}
	lines.push('');

	return lines.join('\n');
}

/** The user's calendar day, not the UTC day. */
function formatCalendarDay(date: Date): string {
	return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
		.map((part) => String(part).padStart(2, '0'))
		.join('-');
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
	locale?: LocalePreference;
	isDisposed?: () => boolean;
	now?: Date;
}): Promise<{ filePath: string; commitCount: number }> {
	const ensureNotDisposed = (): void => {
		if (params.isDisposed?.()) {
			throw new Error('GitWeave changelog generation aborted because the plugin instance was unloaded.');
		}
	};
	ensureNotDisposed();
	const now = params.now ?? new Date();
	const sinceDate = new Date(now.getTime() - params.windowDays * 24 * 60 * 60 * 1000);
	const commits = await params.provider.listRecentBranchCommits(
		params.target.owner,
		params.target.repo,
		params.target.branch,
		{
			remotePath: params.target.remotePath || undefined,
			sinceIso: sinceDate.toISOString(),
			limit: CHANGELOG_COMMIT_LIMIT,
			includeFiles: true,
		},
	);

	const targetLabel = `${params.target.owner}/${params.target.repo}@${params.target.branch}`;
	if (commits.length === 0) {
		// Hosts answer a missing branch like an empty history. Do not replace a good report with an empty one.
		const head = await params.provider.getBranchHeadTree(
			params.target.owner,
			params.target.repo,
			params.target.branch,
		);
		if (head.commitSha === null) {
			throw new Error(
				translate(params.locale ?? 'en', 'changelogBranchMissing', {
					branch: params.target.branch,
					target: `${params.target.owner}/${params.target.repo}`,
				}),
			);
		}
	}

	const dateStamp = formatCalendarDay(now);
	const markdown = buildVaultChangelogMarkdown({
		dateStamp,
		mappingLabel: params.mapping.label,
		localFolder: params.mapping.localFolder,
		remotePath: params.target.remotePath,
		targetLabel,
		windowDays: params.windowDays,
		generatedIso: now.toISOString(),
		commits,
		...(commits.length >= CHANGELOG_COMMIT_LIMIT ? { truncatedAt: CHANGELOG_COMMIT_LIMIT } : {}),
		locale: params.locale,
	});

	// Labels can slugify to the same text, and one mapping can have several targets; the target ID is unique.
	const fileName = `changelog-${dateStamp}-${slugifyLabel(params.mapping.label)}-${slugifyLabel(params.target.id)}.md`;
	const filePath = joinPosixPath(CHANGELOG_FOLDER, fileName);
	ensureNotDisposed();
	await params.vault.ensureFolder(CHANGELOG_FOLDER);
	ensureNotDisposed();
	await params.vault.writeBinary(filePath, utf8ToBytes(markdown));
	return { filePath, commitCount: commits.length };
}
