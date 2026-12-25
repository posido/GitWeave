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
	local: Set<string>;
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
	isUnchangedLocally: (path: string) => boolean;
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

	const result: PathCollisions = { remote: new Map(), local: new Set() };
	const withhold = (path: string, reason: 'case' | 'unicode', localTwin: string | undefined): void => {
		result.remote.set(path, reason);
		if (localTwin !== undefined && localSet.has(localTwin) && !remoteSet.has(localTwin)) {
			result.local.add(localTwin);
		}
	};
	for (const path of [...input.remotePaths].sort()) {
		if (localSet.has(path) || input.trackedPaths.has(path)) {
			continue;
		}
		const vaultName = toVaultPathName(path);
		if (vaultName !== path) {
			withhold(path, 'unicode', vaultName);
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
			input.isUnchangedLocally(twin);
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

/**
 * Matches a POSIX relative path against a glob pattern supporting '*', '**', '?',
 * and gitignore-style trailing '/' directory patterns without regex lookbehind or ReDoS.
 * As in gitignore, a pattern that matches a folder also matches everything inside it.
 * Pass `matchInsideFolders = false` for `!` rules, which must not re-include more than they name.
 */
export function matchesGlob(filePath: string, rawPattern: string, matchInsideFolders = true): boolean {
	const normalizedPath = normalizePosixPath(filePath);
	const trimmedRaw = rawPattern.trim();
	const isDirectoryPattern = trimmedRaw.endsWith('/');
	const isRootAnchored = trimmedRaw.startsWith('/');
	const basePattern = normalizePosixPath(trimmedRaw);
	if (!basePattern) {
		return false;
	}

	const pattern = isDirectoryPattern ? `${basePattern}/**` : basePattern;
	const pathSegments = normalizedPath.split('/');
	const patternSegments = pattern.split('/');

	const memo = new Map<string, boolean>();

	const matchSegment = (seg: string, pat: string): boolean => {
		let sIdx = 0;
		let pIdx = 0;
		let starIdx = -1;
		let matchIdx = 0;

		while (sIdx < seg.length) {
			if (pIdx < pat.length && (pat[pIdx] === '?' || pat[pIdx] === seg[sIdx])) {
				sIdx += 1;
				pIdx += 1;
			} else if (pIdx < pat.length && pat[pIdx] === '*') {
				starIdx = pIdx;
				matchIdx = sIdx;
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
	};

	const walk = (pPos: number, sPos: number): boolean => {
		const key = `${pPos}:${sPos}`;
		const cached = memo.get(key);
		if (cached !== undefined) {
			return cached;
		}

		let result = false;
		if (pPos === patternSegments.length && sPos === pathSegments.length) {
			result = true;
		} else if (pPos === patternSegments.length) {
			result = matchInsideFolders;
		} else if (patternSegments[pPos] === '**' && pPos > 0 && pPos === patternSegments.length - 1) {
			// A trailing `/**` matches what is inside the folder, never a file with the folder's own name.
			result = sPos < pathSegments.length;
		} else if (patternSegments[pPos] === '**') {
			result = walk(pPos + 1, sPos) || (sPos < pathSegments.length && walk(pPos, sPos + 1));
		} else if (sPos < pathSegments.length) {
			const patSeg = patternSegments[pPos] ?? '';
			const pathSeg = pathSegments[sPos] ?? '';
			result = matchSegment(pathSeg, patSeg) && walk(pPos + 1, sPos + 1);
		}

		memo.set(key, result);
		return result;
	};

	if (!isRootAnchored && !basePattern.includes('/')) {
		if (isDirectoryPattern) {
			// Match any directory segment followed by at least one descendant.
			for (let idx = 0; idx < pathSegments.length - 1; idx += 1) {
				if (matchSegment(pathSegments[idx] ?? '', basePattern)) {
					return true;
				}
			}
			return false;
		}
		return pathSegments.some((segment) => matchSegment(segment, basePattern));
	}

	return walk(0, 0);
}

export function isPathExcluded(
	filePath: string,
	patterns: readonly string[],
	configDir?: string,
): boolean {
	if (isHardExcludedPath(filePath, configDir)) {
		return true;
	}
	let excluded = false;
	for (const rawLine of patterns) {
		const trimmed = rawLine.trim();
		if (!trimmed || trimmed.startsWith('#')) {
			continue;
		}
		if (trimmed.startsWith('!')) {
			const unignore = trimmed.slice(1).trim();
			if (unignore && matchesGlob(filePath, unignore, false)) {
				excluded = false;
			}
			continue;
		}
		// Unescape leading \# or \! literal filename prefixes per gitignore rules.
		const effectivePattern = /^\\[#!]/.test(trimmed) ? trimmed.slice(1) : trimmed;
		if (matchesGlob(filePath, effectivePattern)) {
			excluded = true;
		}
	}
	return excluded;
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
