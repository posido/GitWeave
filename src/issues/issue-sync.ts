import type { FolderMapping, MappingTarget } from '../types';
import type { GitForgeProvider, RemoteIssue } from '../providers/provider';
import { createPreApplySnapshot, type VaultStorageAdapter } from '../sync/snapshots';
import { bytesToUtf8, utf8ToBytes } from '../util/encoding';
import { escapeInlineMarkdownText, sanitizeUntrustedRemoteMarkdown } from '../util/markdown-sanitize';
import { joinPosixPath, stripPrefix } from '../util/paths';

export const ISSUES_SUBFOLDER = 'Issues';
const ISSUE_START_MARKER = '<!-- gitweave:issue-start -->';
const ISSUE_END_MARKER = '<!-- gitweave:issue-end -->';
const MAX_ISSUES_PER_SYNC = 50;

const MANAGED_FRONTMATTER_KEYS = new Set([
	'gitweave_issue',
	'issue_state',
	'issue_remote_state',
	'issue_repo',
	'issue_url',
	'issue_author',
	'issue_updated',
	'issue_labels',
]);

export interface ParsedIssueFrontmatter {
	issueNumber: number;
	state: 'open' | 'closed' | null;
	remoteState: 'open' | 'closed' | null;
	repo: string | null;
	updatedAt: string | null;
}

export interface IssueSyncSummary {
	imported: number;
	updatedLocal: number;
	pushedStates: number;
	truncated: boolean;
	folderPath: string;
}

function slugifySegment(raw: string, maxLen: number, fallback: string): string {
	return (
		raw
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.slice(0, maxLen) || fallback
	);
}

export function buildIssueRepoFolder(localFolder: string, owner: string, repo: string): string {
	const repoDir = `${slugifySegment(owner, 40, 'owner')}__${slugifySegment(repo, 40, 'repo')}`;
	return joinPosixPath(localFolder, `${ISSUES_SUBFOLDER}/${repoDir}`);
}

export function buildIssueFileName(issue: Pick<RemoteIssue, 'number' | 'title'>): string {
	return `issue-${issue.number}-${slugifySegment(issue.title, 48, 'issue')}.md`;
}

function buildManagedFrontmatterLines(issue: RemoteIssue, targetLabel: string): string[] {
	const labelsYaml =
		issue.labels.length > 0
			? `\n${issue.labels.map((label) => `  - ${JSON.stringify(label)}`).join('\n')}`
			: ' []';
	return [
		`gitweave_issue: ${issue.number}`,
		`issue_state: ${issue.state}`,
		`issue_remote_state: ${issue.state}`,
		`issue_repo: ${JSON.stringify(targetLabel)}`,
		`issue_url: ${JSON.stringify(issue.url)}`,
		`issue_author: ${JSON.stringify(issue.author)}`,
		`issue_updated: ${JSON.stringify(issue.updatedAt)}`,
		`issue_labels:${labelsYaml}`,
	];
}

function buildManagedBodyBlock(issue: RemoteIssue): string {
	const safeTitle = escapeInlineMarkdownText(issue.title);
	const safeBody = sanitizeUntrustedRemoteMarkdown(issue.body.trim()) || '_No description provided._';
	return [
		ISSUE_START_MARKER,
		`# #${issue.number}: ${safeTitle}`,
		'',
		safeBody,
		ISSUE_END_MARKER,
	].join('\n');
}

export function formatIssueNoteMarkdown(issue: RemoteIssue, targetLabel: string): string {
	const lines = [
		'---',
		...buildManagedFrontmatterLines(issue, targetLabel),
		'---',
		'',
		buildManagedBodyBlock(issue),
		'',
	];
	return lines.join('\n');
}

/**
 * Updates only managed issue frontmatter keys and the `<!-- gitweave:issue-start/end -->`
 * section so local user notes, custom frontmatter, and private blocks remain intact.
 */
export function mergeIssueNotePreservingUserContent(
	existingMarkdown: string,
	issue: RemoteIssue,
	targetLabel: string,
): string {
	const hasCrlf = existingMarkdown.includes('\r\n');
	const normalized = (existingMarkdown.startsWith('\uFEFF') ? existingMarkdown.slice(1) : existingMarkdown).replace(
		/\r\n/g,
		'\n',
	);

	let preservedFmLines: string[] = [];
	let body = normalized;
	const fmMatch = /^---[ \t]*\n([\s\S]*?)\n(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(normalized);
	if (fmMatch) {
		const rawFm = fmMatch[1] ?? '';
		body = normalized.slice(fmMatch[0].length);
		const lines = rawFm.split('\n');
		let skippingManagedBlock = false;
		for (const line of lines) {
			const isIndented = /^[ \t]/.test(line);
			if (isIndented) {
				if (!skippingManagedBlock) {
					preservedFmLines.push(line);
				}
				continue;
			}
			const kv = /^([A-Za-z0-9_-]+)\s*:/.exec(line);
			const key = kv?.[1]?.toLowerCase() ?? '';
			if (key && MANAGED_FRONTMATTER_KEYS.has(key)) {
				skippingManagedBlock = true;
				continue;
			}
			skippingManagedBlock = false;
			if (line.trim().length > 0) {
				preservedFmLines.push(line);
			}
		}
	}

	const managedBlock = buildManagedBodyBlock(issue);
	const startIdx = body.indexOf(ISSUE_START_MARKER);
	const endIdx = startIdx !== -1 ? body.indexOf(ISSUE_END_MARKER, startIdx + ISSUE_START_MARKER.length) : -1;

	let nextBody: string;
	if (startIdx !== -1 && endIdx !== -1) {
		const before = body.slice(0, startIdx);
		const after = body.slice(endIdx + ISSUE_END_MARKER.length);
		nextBody = `${before}${managedBlock}${after}`;
	} else {
		const trimmedBody = body.trim();
		nextBody = trimmedBody ? `${trimmedBody}\n\n${managedBlock}\n` : `${managedBlock}\n`;
	}

	const nextFrontmatter = [
		'---',
		...buildManagedFrontmatterLines(issue, targetLabel),
		...preservedFmLines,
		'---',
	].join('\n');

	const combined = `${nextFrontmatter}\n\n${nextBody.replace(/^\n+/, '')}`;
	const ensuredNewline = combined.endsWith('\n') ? combined : `${combined}\n`;
	return hasCrlf ? ensuredNewline.replace(/\n/g, '\r\n') : ensuredNewline;
}

export function parseIssueFrontmatter(markdown: string): ParsedIssueFrontmatter | null {
	const clean = markdown.startsWith('\uFEFF') ? markdown.slice(1) : markdown;
	const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(clean);
	if (!match) {
		return null;
	}
	const block = match[1] ?? '';
	let issueNumber: number | null = null;
	let state: 'open' | 'closed' | null = null;
	let remoteState: 'open' | 'closed' | null = null;
	let repo: string | null = null;
	let updatedAt: string | null = null;

	for (const line of block.split(/\r?\n/)) {
		if (/^\s/.test(line)) {
			continue;
		}
		const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
		if (!kv) {
			continue;
		}
		const key = (kv[1] ?? '').toLowerCase();
		const rawVal = (kv[2] ?? '').trim().replace(/^["']|["']$/g, '');
		if (key === 'gitweave_issue') {
			const num = Number.parseInt(rawVal, 10);
			if (Number.isInteger(num) && num > 0) {
				issueNumber = num;
			}
		} else if (key === 'issue_state' && (rawVal === 'open' || rawVal === 'closed')) {
			state = rawVal;
		} else if (key === 'issue_remote_state' && (rawVal === 'open' || rawVal === 'closed')) {
			remoteState = rawVal;
		} else if (key === 'issue_repo' && rawVal.length > 0) {
			repo = rawVal;
		} else if (key === 'issue_updated' && rawVal.length > 0) {
			updatedAt = rawVal;
		}
	}

	if (issueNumber === null) {
		return null;
	}
	return { issueNumber, state, remoteState, repo, updatedAt };
}

export async function syncRepositoryIssues(params: {
	vault: VaultStorageAdapter;
	provider: GitForgeProvider;
	mapping: FolderMapping;
	target: MappingTarget;
	includeClosed?: boolean;
	now?: Date;
}): Promise<IssueSyncSummary> {
	const folderPath = buildIssueRepoFolder(params.mapping.localFolder, params.target.owner, params.target.repo);
	await params.vault.ensureFolder(folderPath);
	const targetLabel = `${params.target.owner}/${params.target.repo}`;
	const nowIso = (params.now ?? new Date()).toISOString();

	// Scan existing local issue notes strictly matching this repository's exact `issue_repo`.
	const existingByNumber = new Map<number, { path: string; parsed: ParsedIssueFrontmatter; content: string }>();
	for (const entry of params.vault.listFilesUnder(folderPath)) {
		if (!entry.path.toLowerCase().endsWith('.md')) {
			continue;
		}
		const text = bytesToUtf8(await params.vault.readBinary(entry.path));
		const parsed = parseIssueFrontmatter(text);
		if (parsed && parsed.repo !== null && parsed.repo.toLowerCase() === targetLabel.toLowerCase()) {
			existingByNumber.set(parsed.issueNumber, { path: entry.path, parsed, content: text });
		}
	}

	const remoteIssues = await params.provider.listIssues(
		params.target.owner,
		params.target.repo,
		params.includeClosed ? 'all' : 'open',
		MAX_ISSUES_PER_SYNC,
	);
	const truncated = remoteIssues.length >= MAX_ISSUES_PER_SYNC;

	const pendingWrites: Array<{ path: string; content: string; isNew: boolean }> = [];
	let pushedStates = 0;
	const remoteNumbers = new Set<number>();

	for (const issue of remoteIssues) {
		remoteNumbers.add(issue.number);
		const local = existingByNumber.get(issue.number);
		let effectiveIssue = issue;

		const hasLocalStateChange =
			local !== undefined &&
			local.parsed.state !== null &&
			local.parsed.state !== issue.state &&
			(local.parsed.remoteState !== null
				? local.parsed.state !== local.parsed.remoteState
				: true);

		if (hasLocalStateChange && local?.parsed.state) {
			effectiveIssue = await params.provider.updateIssueState(
				params.target.owner,
				params.target.repo,
				issue.number,
				local.parsed.state,
			);
			pushedStates += 1;
		}

		const filePath = local?.path ?? joinPosixPath(folderPath, buildIssueFileName(effectiveIssue));
		if (!local) {
			pendingWrites.push({
				path: filePath,
				content: formatIssueNoteMarkdown(effectiveIssue, targetLabel),
				isNew: true,
			});
		} else {
			const merged = mergeIssueNotePreservingUserContent(local.content, effectiveIssue, targetLabel);
			if (merged !== local.content) {
				pendingWrites.push({ path: filePath, content: merged, isNew: false });
			}
		}
	}

	// Push explicit local state transitions for issues absent from the remote query (e.g., reopened closed issue).
	for (const [issueNumber, local] of existingByNumber.entries()) {
		if (remoteNumbers.has(issueNumber)) {
			continue;
		}
		if (
			local.parsed.state !== null &&
			local.parsed.remoteState !== null &&
			local.parsed.state !== local.parsed.remoteState
		) {
			const updated = await params.provider.updateIssueState(
				params.target.owner,
				params.target.repo,
				issueNumber,
				local.parsed.state,
			);
			const merged = mergeIssueNotePreservingUserContent(local.content, updated, targetLabel);
			pendingWrites.push({ path: local.path, content: merged, isNew: false });
			pushedStates += 1;
		}
	}

	// Snapshot existing issue notes before overwriting them.
	const existingToModify = pendingWrites
		.filter((w) => !w.isNew)
		.map((w) => stripPrefix(w.path, params.mapping.localFolder) ?? w.path);
	if (existingToModify.length > 0) {
		await createPreApplySnapshot(
			params.vault,
			`issues-${Date.now().toString(36)}`,
			params.mapping.localFolder,
			existingToModify,
			nowIso,
		);
	}

	let imported = 0;
	let updatedLocal = 0;
	for (const write of pendingWrites) {
		await params.vault.writeBinary(write.path, utf8ToBytes(write.content));
		if (write.isNew) {
			imported += 1;
		} else {
			updatedLocal += 1;
		}
	}

	return {
		imported,
		updatedLocal,
		pushedStates,
		truncated,
		folderPath,
	};
}
