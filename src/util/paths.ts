const WINDOWS_RESERVED_NAMES = new Set([
	'con',
	'prn',
	'aux',
	'nul',
	'conin$',
	'conout$',
	'com0',
	'com1',
	'com2',
	'com3',
	'com4',
	'com5',
	'com6',
	'com7',
	'com8',
	'com9',
	'com\u00b9',
	'com\u00b2',
	'com\u00b3',
	'lpt0',
	'lpt1',
	'lpt2',
	'lpt3',
	'lpt4',
	'lpt5',
	'lpt6',
	'lpt7',
	'lpt8',
	'lpt9',
	'lpt\u00b9',
	'lpt\u00b2',
	'lpt\u00b3',
]);

/**
 * Normalizes separators and `.` segments. Leading and trailing spaces are legal in file names,
 * so they are kept; trim user-entered settings before calling this.
 */
export function normalizePosixPath(input: string): string {
	const replaced = input.replace(/\\/g, '/');
	const strippedLeading = replaced.replace(/^\/+/, '');
	const strippedTrailing = strippedLeading.replace(/\/+$/, '');
	const segments = strippedTrailing.split('/').filter((segment) => segment.length > 0 && segment !== '.');
	return segments.join('/');
}

/**
 * Validates an un-normalized relative POSIX path before any vault write.
 * Rejects path traversal, leading/trailing slashes, backslashes, control chars,
 * Windows illegal characters, drive letters, and reserved device names.
 */
export function isSafeRelativePath(input: string): boolean {
	if (!input || input.includes('\\')) {
		return false;
	}
	if (input.startsWith('/') || input.endsWith('/') || /^[A-Za-z]:/.test(input)) {
		return false;
	}
	if (/[:*?"<>|]/.test(input)) {
		return false;
	}
	for (let i = 0; i < input.length; i += 1) {
		const code = input.charCodeAt(i);
		if (code < 32 || code === 127) {
			return false;
		}
	}
	const segments = input.split('/');
	for (const segment of segments) {
		if (segment === '' || segment === '.' || segment === '..') {
			return false;
		}
		if (segment.endsWith(' ') || segment.endsWith('.')) {
			return false;
		}
		const baseName = (segment.split('.')[0] ?? segment).trimEnd().toLowerCase();
		if (WINDOWS_RESERVED_NAMES.has(baseName)) {
			return false;
		}
	}
	return true;
}

/**
 * Non-overridable safety exclusion check evaluated independently of user/local ignore rules.
 * Protects Obsidian configuration directories, backup snapshots, generated changelogs (which may
 * describe another mapping's private repository), git metadata, and hidden
 * dot-entries (which Obsidian's Vault API intentionally hides) from sync or `!` un-ignore.
 */
export function isHardExcludedPath(rawPath: string, configDir?: string): boolean {
	const clean = normalizePosixPath(rawPath);
	if (!clean) {
		return false;
	}
	const segments = clean.split('/');
	for (const segment of segments) {
		if (segment.startsWith('.')) {
			return true;
		}
		const lower = segment.toLowerCase();
		if (lower === '_gitweave-backups' || lower === '_gitweave-changelogs' || lower === 'thumbs.db') {
			return true;
		}
	}
	const cleanConfig = configDir ? normalizePosixPath(configDir) : '';
	if (cleanConfig && (clean === cleanConfig || clean.startsWith(`${cleanConfig}/`))) {
		return true;
	}
	return false;
}

/** The name Obsidian stores a path under: no-break spaces become spaces and Unicode is composed (NFC). */
function toVaultPathName(path: string): string {
	return path.replace(/[\u00a0\u202f]/g, ' ').normalize('NFC');
}

export interface PathCollisions {
	/** Remote paths that cannot be stored next to the existing local files. */
	remote: Map<string, 'case' | 'unicode'>;
	/** Local counterparts that must not be pushed, because that would create the same clash on the remote. */
	local: Map<string, 'case' | 'unicode'>;
}

/**
 * Finds new remote paths that Obsidian or a case-insensitive file system cannot store: names that
 * differ from another path only in case, or that Obsidian would silently rename on write.
 * A file that was only renamed in case on the remote is allowed, because its old copy goes first.
 */
export function findPathCollisions(input: {
	remotePaths: readonly string[];
	localPaths: readonly string[];
	trackedPaths: ReadonlySet<string>;
	/** Whether the local file can go to trash without losing anything that is not on the remote. */
	canReplaceLocally: (path: string) => boolean;
}): PathCollisions {
	const remoteSet = new Set(input.remotePaths);
	const localSet = new Set(input.localPaths);
	const fileByLower = new Map<string, string>();
	const foldersByLower = new Map<string, Set<string>>();
	const parentFolders = (path: string): string[] => {
		const folders: string[] = [];
		for (let folder = getParentDirectory(path); folder; folder = getParentDirectory(folder)) {
			folders.push(folder);
		}
		return folders;
	};
	const claim = (path: string): void => {
		const lower = path.toLowerCase();
		if (!fileByLower.has(lower)) {
			fileByLower.set(lower, path);
		}
		for (const folder of parentFolders(path)) {
			const variants = foldersByLower.get(folder.toLowerCase());
			if (variants) {
				variants.add(folder);
			} else {
				foldersByLower.set(folder.toLowerCase(), new Set([folder]));
			}
		}
	};
	for (const path of input.localPaths) {
		claim(path);
	}

	const result: PathCollisions = { remote: new Map(), local: new Map() };
	const withhold = (path: string, reason: 'case' | 'unicode', localTwin: string | undefined): void => {
		result.remote.set(path, reason);
		if (localTwin !== undefined && localSet.has(localTwin) && !remoteSet.has(localTwin)) {
			result.local.set(localTwin, reason);
		}
	};
	for (const path of [...input.remotePaths].sort()) {
		if (localSet.has(path)) {
			continue;
		}
		// Before the check for tracked files: 0.1.0 tracked such names although it could never update them.
		const vaultName = toVaultPathName(path);
		if (vaultName !== path) {
			withhold(path, 'unicode', vaultName);
			continue;
		}
		if (input.trackedPaths.has(path)) {
			continue;
		}
		const twin = fileByLower.get(path.toLowerCase());
		const folderClash = parentFolders(path).some((folder) => {
			const variants = foldersByLower.get(folder.toLowerCase());
			return variants !== undefined && !variants.has(folder);
		});
		const isRemoteCaseRename =
			twin !== undefined &&
			!folderClash &&
			!remoteSet.has(twin) &&
			input.trackedPaths.has(twin) &&
			input.canReplaceLocally(twin);
		if ((twin !== undefined && !isRemoteCaseRename) || folderClash) {
			withhold(path, 'case', twin);
			continue;
		}
		claim(path);
	}
	return result;
}

export function joinPosixPath(prefix: string, relativePath: string): string {
	const cleanPrefix = normalizePosixPath(prefix);
	const cleanRelative = normalizePosixPath(relativePath);
	if (!cleanPrefix) {
		return cleanRelative;
	}
	if (!cleanRelative) {
		return cleanPrefix;
	}
	return `${cleanPrefix}/${cleanRelative}`;
}

export function stripPrefix(fullPath: string, prefix: string): string | null {
	const cleanFull = normalizePosixPath(fullPath);
	const cleanPrefix = normalizePosixPath(prefix);
	if (!cleanPrefix) {
		return cleanFull;
	}
	if (cleanFull === cleanPrefix) {
		return '';
	}
	const withSlash = `${cleanPrefix}/`;
	if (!cleanFull.startsWith(withSlash)) {
		return null;
	}
	return cleanFull.slice(withSlash.length);
}

export function getParentDirectory(filePath: string): string {
	const clean = normalizePosixPath(filePath);
	const index = clean.lastIndexOf('/');
	return index === -1 ? '' : clean.slice(0, index);
}

/** Files of one side that lie below a path which is a file on the other side. */
export function findFolderClashes(
	filePaths: readonly string[],
	otherPaths: readonly string[],
): Array<{ file: string; below: string }> {
	// Without regard to case, because most file systems of desktop and mobile devices ignore it.
	const files = new Map(filePaths.map((path) => [path.toLowerCase(), path]));
	const clashes: Array<{ file: string; below: string }> = [];
	for (const below of otherPaths) {
		for (let parent = getParentDirectory(below); parent; parent = getParentDirectory(parent)) {
			const file = files.get(parent.toLowerCase());
			if (file !== undefined) {
				clashes.push({ file, below });
			}
		}
	}
	return clashes;
}

function matchGlobSegment(seg: string, pat: string): boolean {
	let sIdx = 0;
	let pIdx = 0;
	let starIdx = -1;
	let matchIdx = 0;

	while (sIdx < seg.length) {
		// The wildcard comes first, because a file name can contain a literal `*` too.
		if (pIdx < pat.length && pat[pIdx] === '*') {
			starIdx = pIdx;
			matchIdx = sIdx;
			pIdx += 1;
		} else if (pIdx < pat.length && (pat[pIdx] === '?' || pat[pIdx] === seg[sIdx])) {
			sIdx += 1;
			pIdx += 1;
		} else if (starIdx !== -1) {
			pIdx = starIdx + 1;
			matchIdx += 1;
			sIdx = matchIdx;
		} else {
			return false;
		}
	}

	while (pIdx < pat.length && pat[pIdx] === '*') {
		pIdx += 1;
	}
	return pIdx === pat.length;
}

/**
 * Whether a gitignore-style pattern ('*', '**', '?', leading or trailing '/') names exactly this file or
 * folder. What a folder match means for its contents is up to the caller. Works without regular expressions,
 * so no pattern can cause catastrophic backtracking.
 */
function matchesGlobExactly(pathSegments: readonly string[], isFolder: boolean, rawPattern: string): boolean {
	const trimmed = rawPattern.trim();
	const pattern = normalizePosixPath(trimmed);
	if (!pattern || (trimmed.endsWith('/') && !isFolder)) {
		return false;
	}
	if (!trimmed.startsWith('/') && !pattern.includes('/')) {
		return matchGlobSegment(pathSegments[pathSegments.length - 1] ?? '', pattern);
	}

	const patternSegments = pattern.split('/');
	const memo = new Map<string, boolean>();
	const walk = (pPos: number, sPos: number): boolean => {
		const key = `${pPos}:${sPos}`;
		const cached = memo.get(key);
		if (cached !== undefined) {
			return cached;
		}
		let result = false;
		if (pPos === patternSegments.length) {
			result = sPos === pathSegments.length;
		} else if (patternSegments[pPos] === '**' && pPos > 0 && pPos === patternSegments.length - 1) {
			// A trailing `/**` matches what is inside the folder, never a file with the folder's own name.
			result = sPos < pathSegments.length;
		} else if (patternSegments[pPos] === '**') {
			result = walk(pPos + 1, sPos) || (sPos < pathSegments.length && walk(pPos, sPos + 1));
		} else if (sPos < pathSegments.length) {
			result =
				matchGlobSegment(pathSegments[sPos] ?? '', patternSegments[pPos] ?? '') && walk(pPos + 1, sPos + 1);
		}
		memo.set(key, result);
		return result;
	};
	return walk(0, 0);
}

/** Whether the pattern matches the file or one of its parent folders, which includes everything inside. */
export function matchesGlob(filePath: string, rawPattern: string): boolean {
	const segments = normalizePosixPath(filePath).split('/');
	return segments.some((_, index) =>
		matchesGlobExactly(segments.slice(0, index + 1), index < segments.length - 1, rawPattern),
	);
}

/**
 * Applies the rules from the top folder down to the file, as git does. Each level starts with the result of
 * its parent folder, so `!Folder` brings a folder back without overriding rules for the files in it.
 */
export function isPathExcluded(
	filePath: string,
	patterns: readonly string[],
	configDir?: string,
): boolean {
	if (isHardExcludedPath(filePath, configDir)) {
		return true;
	}
	/** `reach`: how many folders an exception names before its first wildcard, 0 if it has no path. */
	const rules: Array<{ pattern: string; excludes: boolean; reach: number }> = [];
	for (const rawLine of patterns) {
		const trimmed = rawLine.trim();
		if (!trimmed || trimmed.startsWith('#')) {
			continue;
		}
		if (trimmed.startsWith('!')) {
			const pattern = trimmed.slice(1).trim();
			const parts = normalizePosixPath(pattern).split('/');
			const firstWildcard = parts.findIndex((part) => /[*?]/.test(part));
			const reach = parts.length === 1 ? 0 : firstWildcard === -1 ? parts.length : firstWildcard;
			rules.push({ pattern, excludes: false, reach });
		} else {
			// Unescape leading \# or \! literal filename prefixes per gitignore rules.
			rules.push({ pattern: /^\\[#!]/.test(trimmed) ? trimmed.slice(1) : trimmed, excludes: true, reach: 0 });
		}
	}
	const segments = normalizePosixPath(filePath).split('/');
	const hasExceptions = rules.some((rule) => !rule.excludes);
	/** Depth of the innermost level that a rule excluded, 0 while the path is not excluded. */
	let excludedAt = 0;
	for (let depth = 1; depth <= segments.length; depth += 1) {
		const level = segments.slice(0, depth);
		const excludedFolder = excludedAt;
		for (const rule of rules) {
			// Inside an excluded folder only an exception that names this folder counts. `!*.md`, `!**/*.md` and
			// `!Work/**/*.md` must not open `Work/Private/`.
			if (!rule.excludes && (excludedAt === 0 || rule.reach < excludedFolder)) {
				continue;
			}
			if (matchesGlobExactly(level, depth < segments.length, rule.pattern)) {
				excludedAt = rule.excludes ? depth : 0;
				if (rule.excludes && !hasExceptions) {
					return true;
				}
			}
		}
	}
	return excludedAt > 0;
}

/**
 * Evaluates global excludes and per-folder ignore rules independently so negation
 * patterns (`!...`) in a synced `gitweave.ignore` file can never cancel global excludes.
 */
export function isPathExcludedByLayers(
	filePath: string,
	globalPatterns: readonly string[],
	localPatterns: readonly string[],
	configDir?: string,
): boolean {
	return (
		isHardExcludedPath(filePath, configDir) ||
		isPathExcluded(filePath, globalPatterns, configDir) ||
		isPathExcluded(filePath, localPatterns, configDir)
	);
}

export function parseIgnoreFile(content: string): string[] {
	const withoutBom = content.startsWith('\uFEFF') ? content.slice(1) : content;
	return withoutBom
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !line.startsWith('#'));
}
