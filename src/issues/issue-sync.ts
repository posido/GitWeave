import { translate, type TranslationKey } from '../i18n';
import type { FolderMapping, LocalePreference, MappingTarget } from '../types';
import type { GitForgeProvider, RemoteIssue } from '../providers/provider';
import { createPreApplySnapshot, recordSnapshotWrittenFile, type VaultStorageAdapter } from '../sync/snapshots';
import { bytesToHex, bytesToUtf8, gitBlobSha1Hex, tryDecodeStrictUtf8Text, utf8ToBytes } from '../util/encoding';
import { escapeInlineMarkdownText, sanitizeUntrustedRemoteMarkdown } from '../util/markdown-sanitize';
import { joinPosixPath, normalizePosixPath, stripPrefix } from '../util/paths';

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
	/** Set when `issue_state` holds a value other than open or closed. */
	hasUnknownState?: boolean;
}

export interface IssueSyncSummary {
	imported: number;
	updatedLocal: number;
	pushedStates: number;
	skipped: number;
	truncated: boolean;
	folderPath: string;
	/** Number of `skipped` notes whose state change the host refused, with the first error. */
	failedStates?: number;
	firstStateError?: string;
	/** Notes left alone because `issue_state` is neither open nor closed. */
	unknownStatePaths?: string[];
	/** Notes of issues that no longer exist on the host. */
	missingIssuePaths?: string[];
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

function encodeRepoSegment(raw: string, fallback: string): string {
	const trimmed = raw.trim().toLowerCase();
	if (!trimmed) {
		return fallback;
	}
	const encoded = trimmed
		.replace(/[^a-z0-9.-]/g, (ch) => {
			if (ch === '_') {
				return '_u';
			}
			return `_x${ch.codePointAt(0)?.toString(16) ?? '0'}z`;
		})
		.slice(0, 80);
	if (encoded === '.' || encoded === '..') {
		return encoded.replace(/\./g, '_x2ez');
	}
	return encoded.replace(/\.$/, '_x2ez') || fallback;
}

export function buildIssueRepoFolder(localFolder: string, owner: string, repo: string): string {
	// Obsidian does not show folders with a leading dot.
	const ownerDir = encodeRepoSegment(owner, 'owner').replace(/^\./, '_x2ez');
	const repoDir = `${ownerDir}__${encodeRepoSegment(repo, 'repo')}`;
	return joinPosixPath(localFolder, `${ISSUES_SUBFOLDER}/${repoDir}`);
}

export function buildIssueFileName(issue: Pick<RemoteIssue, 'number' | 'title'>): string {
	return `issue-${issue.number}-${slugifySegment(issue.title, 48, 'issue')}.md`;
}

function sanitizeYamlScalar(val: string): string {
	return JSON.stringify(val.replace(/<%/g, '&lt;%').replace(/%>/g, '%&gt;'));
}

function buildManagedFrontmatterLines(
	issue: RemoteIssue,
	targetLabel: string,
	overrideLocalState?: 'open' | 'closed',
): string[] {
	const labelsYaml =
		issue.labels.length > 0
			? `\n${issue.labels.map((label) => `  - ${sanitizeYamlScalar(label)}`).join('\n')}`
			: ' []';
	return [
		`gitweave_issue: ${issue.number}`,
		`issue_state: ${overrideLocalState ?? issue.state}`,
		`issue_remote_state: ${issue.state}`,
		`issue_repo: ${sanitizeYamlScalar(targetLabel)}`,
		`issue_url: ${sanitizeYamlScalar(issue.url)}`,
		`issue_author: ${sanitizeYamlScalar(issue.author)}`,
		`issue_updated: ${sanitizeYamlScalar(issue.updatedAt)}`,
		`issue_labels:${labelsYaml}`,
	];
}

function buildManagedBodyBlock(issue: RemoteIssue, locale: LocalePreference): string {
	const safeTitle = escapeInlineMarkdownText(issue.title);
	const safeBody = sanitizeUntrustedRemoteMarkdown(issue.body.trim()) || `_${translate(locale, 'issueNoDescription')}_`;
	return [
		ISSUE_START_MARKER,
		`# #${issue.number}: ${safeTitle}`,
		'',
		safeBody,
		ISSUE_END_MARKER,
	].join('\n');
}

export function formatIssueNoteMarkdown(
	issue: RemoteIssue,
	targetLabel: string,
	locale: LocalePreference = 'en',
): string {
	const lines = [
		'---',
		...buildManagedFrontmatterLines(issue, targetLabel),
		'---',
		'',
		buildManagedBodyBlock(issue, locale),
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
	overrideLocalState?: 'open' | 'closed',
	locale: LocalePreference = 'en',
): string {
	const bom = existingMarkdown.startsWith('\uFEFF') ? '\uFEFF' : '';
	const hasCrlf = existingMarkdown.includes('\r\n');
	const normalized = (bom ? existingMarkdown.slice(1) : existingMarkdown).replace(/\r\n/g, '\n');

	const preservedFmLines: string[] = [];
	let body = normalized;
	const fmMatch = /^---[ \t]*\n(?:([\s\S]*?)\n)??(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(normalized);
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
			if (skippingManagedBlock && /^-(?:[ \t]+|$)/.test(line)) {
				continue;
			}
			const kv = /^(?:([A-Za-z0-9_-]+)|"([^"]+)"|'([^']+)')\s*:/.exec(line);
			const key = (kv?.[1] ?? kv?.[2] ?? kv?.[3] ?? '').trim().toLowerCase();
			if (key && MANAGED_FRONTMATTER_KEYS.has(key)) {
				skippingManagedBlock = true;
				continue;
			}
			skippingManagedBlock = false;
			preservedFmLines.push(line);
		}
		while (preservedFmLines.length > 0 && preservedFmLines[0]?.trim().length === 0) {
			preservedFmLines.shift();
		}
		while (preservedFmLines.length > 0 && preservedFmLines[preservedFmLines.length - 1]?.trim().length === 0) {
			preservedFmLines.pop();
		}
	}

	// Keep a placeholder in the other language, so devices with different languages do not rewrite each other.
	const noteLocale =
		(['en', 'de'] as const).find((language) =>
			existingMarkdown.includes(`_${translate(language, 'issueNoDescription')}_`),
		) ?? locale;
	const managedBlock = buildManagedBodyBlock(issue, noteLocale);
	const endIdx = body.indexOf(ISSUE_END_MARKER);
	const startIdx = endIdx !== -1 ? body.lastIndexOf(ISSUE_START_MARKER, endIdx) : -1;

	let nextBody: string;
	if (startIdx !== -1 && endIdx !== -1) {
		const before = body.slice(0, startIdx).split(ISSUE_START_MARKER).join('&lt;!-- gitweave:issue-start --&gt;');
		const after = body.slice(endIdx + ISSUE_END_MARKER.length);
		nextBody = `${before}${managedBlock}${after}`;
	} else {
		// Escape leftover markers of both kinds, or the next sync would append another copy of the issue.
		const safeBody = body
			.split(ISSUE_START_MARKER)
			.join('&lt;!-- gitweave:issue-start --&gt;')
			.split(ISSUE_END_MARKER)
			.join('&lt;!-- gitweave:issue-end --&gt;')
			.trim();
		nextBody = safeBody ? `${safeBody}\n\n${managedBlock}\n` : `${managedBlock}\n`;
	}

	const nextFrontmatter = [
		'---',
		...buildManagedFrontmatterLines(issue, targetLabel, overrideLocalState),
		...preservedFmLines,
		'---',
	].join('\n');

	const combined = `${nextFrontmatter}\n\n${nextBody.replace(/^\n+/, '')}`;
	const ensuredNewline = combined.endsWith('\n') ? combined : `${combined}\n`;
	const formatted = hasCrlf ? ensuredNewline.replace(/\n/g, '\r\n') : ensuredNewline;
	return `${bom}${formatted}`;
}

export function parseIssueFrontmatter(markdown: string): ParsedIssueFrontmatter | null {
	const clean = markdown.startsWith('\uFEFF') ? markdown.slice(1) : markdown;
	const match = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)??(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(clean);
	if (!match) {
		return null;
	}
	const block = match[1] ?? '';
	let issueNumber: number | null = null;
	let state: 'open' | 'closed' | null = null;
	let remoteState: 'open' | 'closed' | null = null;
	let repo: string | null = null;
	let updatedAt: string | null = null;
	let hasUnknownState = false;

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
		} else if (key === 'issue_state') {
			// Hand-edited values may carry a YAML comment or other capitalization.
			const edited = (kv[2] ?? '')
				.replace(/(^|\s)#.*$/, '')
				.trim()
				.replace(/^["']|["']$/g, '')
				.trim()
				.toLowerCase();
			state = edited === 'open' || edited === 'closed' ? edited : null;
			hasUnknownState = state === null && edited.length > 0;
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
	return { issueNumber, state, remoteState, repo, updatedAt, ...(hasUnknownState ? { hasUnknownState } : {}) };
}

function decodeNonUtf8FrontmatterPreview(rawBytes: Uint8Array): string {
	if (rawBytes.byteLength >= 2) {
		const b0 = rawBytes[0];
		const b1 = rawBytes[1];
		if (b0 === 0xff && b1 === 0xfe) {
			return new TextDecoder('utf-16le', { fatal: false }).decode(rawBytes);
		}
		if (b0 === 0xfe && b1 === 0xff) {
			return new TextDecoder('utf-16be', { fatal: false }).decode(rawBytes);
		}
	}
	if (
		rawBytes.byteLength >= 6 &&
		rawBytes[0] === 0x2d &&
		rawBytes[1] === 0x00 &&
		rawBytes[2] === 0x2d &&
		rawBytes[3] === 0x00 &&
		rawBytes[4] === 0x2d &&
		rawBytes[5] === 0x00
	) {
		return new TextDecoder('utf-16le', { fatal: false }).decode(rawBytes);
	}
	if (
		rawBytes.byteLength >= 6 &&
		rawBytes[0] === 0x00 &&
		rawBytes[1] === 0x2d &&
		rawBytes[2] === 0x00 &&
		rawBytes[3] === 0x2d &&
		rawBytes[4] === 0x00 &&
		rawBytes[5] === 0x2d
	) {
		return new TextDecoder('utf-16be', { fatal: false }).decode(rawBytes);
	}
	return bytesToUtf8(rawBytes);
}

export async function syncRepositoryIssues(params: {
	vault: VaultStorageAdapter;
	provider: GitForgeProvider;
	mapping: FolderMapping;
	target: MappingTarget;
	includeClosed?: boolean;
	locale?: LocalePreference;
	isDisposed?: () => boolean;
	hasFolderMoved?: () => boolean;
	now?: Date;
}): Promise<IssueSyncSummary> {
	const locale = params.locale ?? 'en';
	const t = (key: TranslationKey, vars?: Record<string, string | number>): string => translate(locale, key, vars);
	const ensureNotDisposed = (): void => {
		if (params.isDisposed?.()) {
			throw new Error('GitWeave issue sync aborted because the plugin instance was unloaded.');
		}
	};
	ensureNotDisposed();
	const cleanLocalFolder = normalizePosixPath(params.mapping.localFolder);
	const folderPath = buildIssueRepoFolder(cleanLocalFolder, params.target.owner, params.target.repo);
	const isFolderGone = (): boolean =>
		Boolean(params.hasFolderMoved?.()) ||
		!params.vault.folderExists(folderPath) ||
		Boolean(cleanLocalFolder && !params.vault.folderExists(cleanLocalFolder));
	if (params.hasFolderMoved?.()) {
		throw new Error(t('issueFolderChanged'));
	}
	if (cleanLocalFolder && !params.vault.folderExists(cleanLocalFolder)) {
		throw new Error(t('recoveryFolderMissing', { folder: cleanLocalFolder }));
	}
	await params.vault.ensureFolder(folderPath);
	ensureNotDisposed();
	if (params.hasFolderMoved?.()) {
		throw new Error(t('issueFolderChanged'));
	}
	const targetLabel = `${params.target.owner}/${params.target.repo}`;
	const nowIso = (params.now ?? new Date()).toISOString();
	const duplicateNotesError = (issueNumber: number, first: string, second: string): Error =>
		new Error(t('issueDuplicateNotes', { number: issueNumber, repo: targetLabel, first, second }));

	// Scan existing local issue notes strictly matching this repository's exact `issue_repo`
	// and reserve every existing file path case-insensitively so new notes never collide on Windows/macOS.
	const existingByNumber = new Map<number, { path: string; parsed: ParsedIssueFrontmatter; content: string }>();
	const unreadableByNumber = new Map<number, string>();
	const reservedPaths = new Set<string>();
	const folderEntries = [...params.vault.listFilesUnder(folderPath)].sort((a, b) => a.path.localeCompare(b.path));
	for (const entry of folderEntries) {
		reservedPaths.add(entry.path.toLowerCase());
		if (!entry.path.toLowerCase().endsWith('.md')) {
			continue;
		}
		const rawBytes = await params.vault.readBinary(entry.path);
		ensureNotDisposed();
		const text = tryDecodeStrictUtf8Text(rawBytes);
		if (text === null) {
			// Reserve the issue number from readable ASCII/UTF-16 frontmatter without overwriting non-UTF-8 bytes.
			const fallbackParsed = parseIssueFrontmatter(decodeNonUtf8FrontmatterPreview(rawBytes));
			if (
				fallbackParsed &&
				fallbackParsed.repo !== null &&
				fallbackParsed.repo.toLowerCase() === targetLabel.toLowerCase()
			) {
				const duplicatePath =
					existingByNumber.get(fallbackParsed.issueNumber)?.path ??
					unreadableByNumber.get(fallbackParsed.issueNumber);
				if (duplicatePath) {
					throw duplicateNotesError(fallbackParsed.issueNumber, duplicatePath, entry.path);
				}
				unreadableByNumber.set(fallbackParsed.issueNumber, entry.path);
			}
			continue;
		}
		const parsed = parseIssueFrontmatter(text);
		if (parsed && parsed.repo !== null && parsed.repo.toLowerCase() === targetLabel.toLowerCase()) {
			const duplicatePath =
				existingByNumber.get(parsed.issueNumber)?.path ?? unreadableByNumber.get(parsed.issueNumber);
			if (duplicatePath) {
				throw duplicateNotesError(parsed.issueNumber, duplicatePath, entry.path);
			}
			existingByNumber.set(parsed.issueNumber, { path: entry.path, parsed, content: text });
		}
	}

	const issuePage = params.provider.listIssuesPage
		? await params.provider.listIssuesPage(
			params.target.owner,
			params.target.repo,
			params.includeClosed ? 'all' : 'open',
			MAX_ISSUES_PER_SYNC,
		)
		: await (async () => {
			const fetched = await params.provider.listIssues(
				params.target.owner,
				params.target.repo,
				params.includeClosed ? 'all' : 'open',
				MAX_ISSUES_PER_SYNC + 1,
			);
			return {
				issues: fetched.slice(0, MAX_ISSUES_PER_SYNC),
				truncated: fetched.length > MAX_ISSUES_PER_SYNC,
			};
		})();
	ensureNotDisposed();
	const truncated = issuePage.truncated;
	const remoteIssues = [...issuePage.issues];
	// Notes that are open on both sides but not in the list may belong to issues closed on the host.
	const listedNumbers = new Set(remoteIssues.map((issue) => issue.number));
	const unlistedOpenNotes = Array.from(existingByNumber.entries()).filter(
		([issueNumber, note]) =>
			!listedNumbers.has(issueNumber) && note.parsed.state === 'open' && note.parsed.remoteState === 'open',
	);
	// Each sync checks a limited number of them and starts at another one, so every note gets its turn.
	const firstChecked = Math.floor(Date.parse(nowIso) / 1000) % Math.max(1, unlistedOpenNotes.length);
	const checkedNotes = [
		...unlistedOpenNotes.slice(firstChecked),
		...unlistedOpenNotes.slice(0, firstChecked),
	].slice(0, MAX_ISSUES_PER_SYNC);
	const missingIssuePaths: string[] = [];
	let repoFullName: string | undefined;
	/** Hosts answer for a moved issue with the one in its new repository, which can even have the same number. */
	const isIssueOfTarget = async (issue: RemoteIssue | null, issueNumber: number): Promise<boolean> => {
		if (issue?.number !== issueNumber) {
			return false;
		}
		// Not the name in the mapping: the repository may have been renamed.
		repoFullName ??= (await params.provider.getRepositoryInfo(params.target.owner, params.target.repo)).fullName;
		ensureNotDisposed();
		return issue.url.toLowerCase().includes(`/${repoFullName.toLowerCase()}/`);
	};
	for (const [issueNumber, note] of checkedNotes) {
		const issue = await params.provider.getIssue(params.target.owner, params.target.repo, issueNumber);
		ensureNotDisposed();
		if (issue && (await isIssueOfTarget(issue, issueNumber))) {
			remoteIssues.push(issue);
		} else {
			missingIssuePaths.push(note.path);
		}
	}
	const unknownStatePaths = Array.from(existingByNumber.values())
		.filter((note) => note.parsed.hasUnknownState)
		.map((note) => note.path);

	const pendingWrites: Array<
		| { path: string; content: string; isNew: true }
		| { path: string; content: string; originalContent: string; issue: RemoteIssue; isNew: false }
	> = [];
	const pickUniqueNewIssuePath = (issue: Pick<RemoteIssue, 'number' | 'title'>): string => {
		const baseFileName = buildIssueFileName(issue);
		const stem = baseFileName.endsWith('.md') ? baseFileName.slice(0, -3) : baseFileName;
		let candidate = joinPosixPath(folderPath, baseFileName);
		let suffix = 2;
		while (params.vault.fileExists(candidate) || reservedPaths.has(candidate.toLowerCase())) {
			candidate = joinPosixPath(folderPath, `${stem}-${suffix}.md`);
			suffix += 1;
		}
		reservedPaths.add(candidate.toLowerCase());
		return candidate;
	};
	let pushedStates = 0;
	let preSkipped = 0;
	let failedStates = 0;
	let firstStateError: string | undefined;
	const recordStateFailure = (error: unknown): void => {
		failedStates += 1;
		firstStateError ??= error instanceof Error ? error.message : String(error);
	};
	const remoteNumbers = new Set<number>();

	for (const issue of remoteIssues) {
		if (remoteNumbers.has(issue.number)) {
			continue;
		}
		remoteNumbers.add(issue.number);
		if (unreadableByNumber.has(issue.number)) {
			// Skip updating or duplicating local issue notes saved in non-UTF-8 encoding.
			preSkipped += 1;
			continue;
		}
		const local = existingByNumber.get(issue.number);
		if (local?.parsed.hasUnknownState) {
			// Do not overwrite a state the user typed but GitWeave cannot interpret.
			continue;
		}
		let effectiveIssue = issue;

		const hasLocalStateChange =
			local !== undefined &&
			local.parsed.state !== null &&
			local.parsed.state !== issue.state &&
			(local.parsed.remoteState !== null
				? local.parsed.state !== local.parsed.remoteState
				: true);

		if (hasLocalStateChange && local?.parsed.state) {
			ensureNotDisposed();
			if (isFolderGone()) {
				preSkipped += 1;
				continue;
			}
			try {
				effectiveIssue = await params.provider.updateIssueState(
					params.target.owner,
					params.target.repo,
					issue.number,
					local.parsed.state,
				);
				ensureNotDisposed();
				pushedStates += 1;
			} catch (error) {
				if (params.isDisposed?.()) {
					throw error;
				}
				recordStateFailure(error);
				preSkipped += 1;
				continue;
			}
		}

		if (!local) {
			pendingWrites.push({
				path: pickUniqueNewIssuePath(effectiveIssue),
				content: formatIssueNoteMarkdown(effectiveIssue, targetLabel, locale),
				isNew: true,
			});
		} else {
			const merged = mergeIssueNotePreservingUserContent(
				local.content,
				effectiveIssue,
				targetLabel,
				undefined,
				locale,
			);
			if (merged !== local.content) {
				pendingWrites.push({
					path: local.path,
					content: merged,
					originalContent: local.content,
					issue: effectiveIssue,
					isNew: false,
				});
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
			ensureNotDisposed();
			if (isFolderGone()) {
				preSkipped += 1;
				continue;
			}
			try {
				// A host can forward the request for a moved issue, which would change an issue of another repository.
				const current = await params.provider.getIssue(params.target.owner, params.target.repo, issueNumber);
				ensureNotDisposed();
				if (!(await isIssueOfTarget(current, issueNumber))) {
					missingIssuePaths.push(local.path);
					continue;
				}
				const updated = await params.provider.updateIssueState(
					params.target.owner,
					params.target.repo,
					issueNumber,
					local.parsed.state,
				);
				ensureNotDisposed();
				const merged = mergeIssueNotePreservingUserContent(
					local.content,
					updated,
					targetLabel,
					undefined,
					locale,
				);
				pendingWrites.push({
					path: local.path,
					content: merged,
					originalContent: local.content,
					issue: updated,
					isNew: false,
				});
				pushedStates += 1;
			} catch (error) {
				if (params.isDisposed?.()) {
					throw error;
				}
				recordStateFailure(error);
				preSkipped += 1;
				continue;
			}
		}
	}

	// Snapshot all issue notes planned for creation or update before mutating disk so restore works cleanly.
	const relsToSnapshot = pendingWrites
		.map((w) => stripPrefix(w.path, cleanLocalFolder))
		.filter((rel): rel is string => rel !== null && rel.length > 0);
	let snapshotDir: string | null = null;
	if (relsToSnapshot.length > 0 && !isFolderGone()) {
		ensureNotDisposed();
		const rand = new Uint8Array(4);
		crypto.getRandomValues(rand);
		snapshotDir = await createPreApplySnapshot(
			params.vault,
			`issues-${Date.now().toString(36)}-${bytesToHex(rand)}`,
			cleanLocalFolder,
			relsToSnapshot,
			nowIso,
			params.isDisposed,
		);
		ensureNotDisposed();
	}

	let imported = 0;
	let updatedLocal = 0;
	let skipped = preSkipped;
	// Re-scan existing files in lowercase right before writing so mid-sync case-only collisions are avoided.
	const liveExistingLower = new Set(
		params.vault.listFilesUnder(folderPath).map((entry) => entry.path.toLowerCase()),
	);
	for (const write of pendingWrites) {
		ensureNotDisposed();
		if (isFolderGone()) {
			// Skip writing if the mapped or issue folder was renamed or deleted while API calls were in flight.
			skipped += 1;
			continue;
		}
		if (write.isNew) {
			let targetPath = write.path;
			if (params.vault.fileExists(targetPath) || liveExistingLower.has(targetPath.toLowerCase())) {
				const stem = targetPath.endsWith('.md') ? targetPath.slice(0, -3) : targetPath;
				let suffix = 2;
				while (
					params.vault.fileExists(targetPath) ||
					liveExistingLower.has(targetPath.toLowerCase()) ||
					reservedPaths.has(targetPath.toLowerCase())
				) {
					targetPath = `${stem}-${suffix}.md`;
					suffix += 1;
				}
				reservedPaths.add(targetPath.toLowerCase());
			}
			liveExistingLower.add(targetPath.toLowerCase());
			ensureNotDisposed();
			if (isFolderGone()) {
				skipped += 1;
				continue;
			}
			const writtenBytes = utf8ToBytes(write.content);
			await params.vault.writeBinary(targetPath, writtenBytes);
			ensureNotDisposed();
			const targetRel = stripPrefix(targetPath, cleanLocalFolder);
			if (snapshotDir && targetRel) {
				await recordSnapshotWrittenFile(
					params.vault,
					snapshotDir,
					targetRel,
					await gitBlobSha1Hex(writtenBytes),
					params.isDisposed,
					true,
				);
			}
			imported += 1;
			continue;
		}

		const writeRel = stripPrefix(write.path, cleanLocalFolder);
		if (!writeRel || !params.vault.fileExists(write.path)) {
			// Skip writing if the local note was removed or moved while remote API calls were in flight.
			skipped += 1;
			continue;
		}
		const mergeIfSafe = (freshText: string): { next: string; status: 'write' | 'skip' | 'unchanged' } => {
			if (freshText === write.originalContent) {
				return { next: write.content, status: 'write' };
			}
			const originalParsed = parseIssueFrontmatter(write.originalContent);
			const freshParsed = parseIssueFrontmatter(freshText);
			if (
				!freshParsed ||
				freshParsed.issueNumber !== write.issue.number ||
				freshParsed.repo === null ||
				freshParsed.repo.toLowerCase() !== targetLabel.toLowerCase()
			) {
				return { next: freshText, status: 'skip' };
			}
			let overrideLocalState: 'open' | 'closed' | undefined;
			if (freshParsed.state !== originalParsed?.state) {
				if (freshParsed.state === null) {
					return { next: freshText, status: 'skip' };
				}
				overrideLocalState = freshParsed.state;
			}
			const merged = mergeIssueNotePreservingUserContent(
				freshText,
				write.issue,
				targetLabel,
				overrideLocalState,
				locale,
			);
			return merged === freshText ? { next: freshText, status: 'unchanged' } : { next: merged, status: 'write' };
		};
		const freshText = tryDecodeStrictUtf8Text(await params.vault.readBinary(write.path));
		ensureNotDisposed();
		if (freshText === null) {
			// Skip overwriting a local issue note that became non-UTF-8 while API calls were in flight.
			skipped += 1;
			continue;
		}
		const preCheck = mergeIfSafe(freshText);
		if (preCheck.status === 'skip') {
			skipped += 1;
			continue;
		}
		if (preCheck.status === 'unchanged') {
			continue;
		}
		ensureNotDisposed();
		if (isFolderGone() || !params.vault.fileExists(write.path)) {
			skipped += 1;
			continue;
		}
		const liveWrite: { content: string | null; status: 'write' | 'skip' | 'unchanged' } = {
			content: null,
			status: 'write',
		};
		if (params.vault.processText) {
			await params.vault.processText(write.path, (current) => {
				if (params.isDisposed?.() || isFolderGone()) {
					liveWrite.status = 'skip';
					return current;
				}
				const liveDecision = mergeIfSafe(current);
				liveWrite.status = liveDecision.status;
				if (liveDecision.status === 'write') {
					liveWrite.content = liveDecision.next;
				}
				return liveDecision.next;
			});
		} else {
			liveWrite.content = preCheck.next;
			await params.vault.writeBinary(write.path, utf8ToBytes(preCheck.next));
		}
		ensureNotDisposed();
		if (liveWrite.status === 'skip') {
			skipped += 1;
			continue;
		}
		if (liveWrite.status === 'unchanged') {
			continue;
		}
		if (snapshotDir && liveWrite.content !== null) {
			await recordSnapshotWrittenFile(
				params.vault,
				snapshotDir,
				writeRel,
				await gitBlobSha1Hex(utf8ToBytes(liveWrite.content)),
				params.isDisposed,
			);
		}
		updatedLocal += 1;
	}

	return {
		imported,
		updatedLocal,
		pushedStates,
		skipped,
		truncated,
		folderPath,
		...(failedStates > 0 ? { failedStates, firstStateError } : {}),
		...(unknownStatePaths.length > 0 ? { unknownStatePaths } : {}),
		...(missingIssuePaths.length > 0 ? { missingIssuePaths } : {}),
	};
}
