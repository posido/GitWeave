import { TFile, TFolder, normalizePath, type App } from 'obsidian';
import { bytesToArrayBuffer, bytesToUtf8, gitBlobSha1Hex, tryDecodeStrictUtf8Text, utf8ToBytes } from '../util/encoding';
import { translate, type TranslationKey } from '../i18n';
import type { LocalePreference } from '../types';
import { getParentDirectory, joinPosixPath, normalizePosixPath, stripPrefix } from '../util/paths';

/**
 * Visible (non-dot) vault folder so Obsidian's Vault API and FileManager.trashFile()
 * can read, list, restore, and prune snapshots natively without raw adapter access.
 */
export const BACKUP_ROOT_DIR = '_gitweave-backups';
export const IGNORE_FILE_NAME = 'gitweave.ignore';
const SNAPSHOT_MANIFEST_NAME = 'manifest.json';
const SNAPSHOT_FILES_SUBDIR = 'files';

export interface VaultFileEntry {
	path: string;
	size: number;
	mtime: number;
}

export interface VaultStorageAdapter {
	folderExists(folderPath: string): boolean;
	fileExists(filePath: string): boolean;
	listFilesUnder(folderPath: string): VaultFileEntry[];
	listSubfolders?(folderPath: string): string[];
	readBinary(filePath: string): Promise<Uint8Array>;
	writeBinary(filePath: string, data: Uint8Array): Promise<void>;
	processText?(filePath: string, fn: (current: string) => string): Promise<string>;
	ensureFolder(folderPath: string): Promise<void>;
	renameFile(oldPath: string, newPath: string): Promise<void>;
	trashFile(filePath: string): Promise<void>;
}

interface SnapshotManifest {
	layoutVersion?: 2;
	existedBefore: string[];
	createdTargets: string[];
	writtenHashes?: Record<string, string>;
}

function sanitizeContainedRelativePath(raw: string): string | null {
	if (typeof raw !== 'string') {
		return null;
	}
	if (!raw.trim() || raw.startsWith('/') || raw.includes('\\') || /^[a-zA-Z]:/.test(raw)) {
		return null;
	}
	const segments = raw.split('/');
	for (const seg of segments) {
		if (!seg || seg === '.' || seg === '..') {
			return null;
		}
	}
	const normalized = normalizePosixPath(raw);
	return normalized || null;
}

function resolveContainedVaultPath(localFolder: string, relPath: string): string | null {
	const safeRel = sanitizeContainedRelativePath(relPath);
	if (!safeRel) {
		return null;
	}
	const cleanRoot = normalizePosixPath(localFolder);
	const combined = joinPosixPath(cleanRoot, safeRel);
	if (!cleanRoot) {
		if (combined === BACKUP_ROOT_DIR || combined.startsWith(`${BACKUP_ROOT_DIR}/`)) {
			return null;
		}
		return sanitizeContainedRelativePath(combined);
	}
	const stripped = stripPrefix(combined, cleanRoot);
	if (!stripped || sanitizeContainedRelativePath(stripped) !== safeRel) {
		return null;
	}
	return combined;
}

function walkFolderFiles(folder: TFolder, out: VaultFileEntry[]): void {
	for (const child of folder.children) {
		if (child instanceof TFolder) {
			walkFolderFiles(child, out);
		} else if (child instanceof TFile) {
			out.push({
				path: normalizePosixPath(child.path),
				size: child.stat.size,
				mtime: child.stat.mtime,
			});
		}
	}
}

export class ObsidianVaultAdapter implements VaultStorageAdapter {
	private readonly app: App;
	private readonly onMutate?: <T>(paths: readonly string[], fn: () => Promise<T>) => Promise<T>;
	private readonly getLocale: () => LocalePreference;

	constructor(
		app: App,
		onMutate?: <T>(paths: readonly string[], fn: () => Promise<T>) => Promise<T>,
		getLocale: () => LocalePreference = () => 'en',
	) {
		this.app = app;
		this.onMutate = onMutate;
		this.getLocale = getLocale;
	}

	private missingFileError(path: string): Error {
		return new Error(translate(this.getLocale(), 'errVaultFileMissing', { path }));
	}

	private runMutation<T>(paths: readonly string[], fn: () => Promise<T>): Promise<T> {
		return this.onMutate ? this.onMutate(paths, fn) : fn();
	}

	folderExists(folderPath: string): boolean {
		const clean = normalizePosixPath(folderPath);
		if (!clean) {
			return true;
		}
		const target = this.app.vault.getAbstractFileByPath(normalizePath(clean));
		return target instanceof TFolder;
	}

	fileExists(filePath: string): boolean {
		const clean = normalizePosixPath(filePath);
		if (!clean) {
			return false;
		}
		const target = this.app.vault.getAbstractFileByPath(normalizePath(clean));
		return target instanceof TFile;
	}

	listFilesUnder(folderPath: string): VaultFileEntry[] {
		const clean = normalizePosixPath(folderPath);
		const root = clean
			? this.app.vault.getAbstractFileByPath(normalizePath(clean))
			: this.app.vault.getRoot();
		if (!(root instanceof TFolder)) {
			return [];
		}
		const out: VaultFileEntry[] = [];
		walkFolderFiles(root, out);
		return out;
	}

	listSubfolders(folderPath: string): string[] {
		const clean = normalizePosixPath(folderPath);
		const root = clean
			? this.app.vault.getAbstractFileByPath(normalizePath(clean))
			: this.app.vault.getRoot();
		if (!(root instanceof TFolder)) {
			return [];
		}
		const out: string[] = [];
		for (const child of root.children) {
			if (child instanceof TFolder) {
				out.push(normalizePosixPath(child.path));
			}
		}
		return out;
	}

	async readBinary(filePath: string): Promise<Uint8Array> {
		const clean = normalizePath(normalizePosixPath(filePath));
		const file = this.app.vault.getAbstractFileByPath(clean);
		if (!(file instanceof TFile)) {
			throw this.missingFileError(clean);
		}
		const buffer = await this.app.vault.readBinary(file);
		return new Uint8Array(buffer);
	}

	async ensureFolder(folderPath: string): Promise<void> {
		const clean = normalizePosixPath(folderPath);
		if (!clean) {
			return;
		}
		await this.runMutation([clean], async () => {
			const segments = clean.split('/');
			let current = '';
			for (const segment of segments) {
				current = current ? `${current}/${segment}` : segment;
				const normalized = normalizePath(current);
				const existing = this.app.vault.getAbstractFileByPath(normalized);
				if (!existing) {
					await this.app.vault.createFolder(normalized);
				}
			}
		});
	}

	async writeBinary(filePath: string, data: Uint8Array): Promise<void> {
		const clean = normalizePath(normalizePosixPath(filePath));
		await this.runMutation([clean], async () => {
			const existing = this.app.vault.getAbstractFileByPath(clean);
			const buffer = bytesToArrayBuffer(data);
			if (existing instanceof TFile) {
				await this.app.vault.modifyBinary(existing, buffer);
				return;
			}
			const parentDir = getParentDirectory(clean);
			if (parentDir) {
				await this.ensureFolder(parentDir);
			}
			await this.app.vault.createBinary(clean, buffer);
		});
	}

	async processText(filePath: string, fn: (current: string) => string): Promise<string> {
		const clean = normalizePath(normalizePosixPath(filePath));
		const existing = this.app.vault.getAbstractFileByPath(clean);
		if (!(existing instanceof TFile)) {
			throw this.missingFileError(clean);
		}
		return this.runMutation([clean], () => this.app.vault.process(existing, fn));
	}

	async renameFile(oldPath: string, newPath: string): Promise<void> {
		const cleanOld = normalizePath(normalizePosixPath(oldPath));
		const cleanNew = normalizePath(normalizePosixPath(newPath));
		await this.runMutation([cleanOld, cleanNew], async () => {
			const file = this.app.vault.getAbstractFileByPath(cleanOld);
			if (!(file instanceof TFile)) {
				throw this.missingFileError(cleanOld);
			}
			const parentDir = getParentDirectory(cleanNew);
			if (parentDir) {
				await this.ensureFolder(parentDir);
			}
			await this.app.fileManager.renameFile(file, cleanNew);
		});
	}

	async trashFile(filePath: string): Promise<void> {
		const clean = normalizePath(normalizePosixPath(filePath));
		await this.runMutation([clean], async () => {
			const target = this.app.vault.getAbstractFileByPath(clean);
			if (target instanceof TFile || target instanceof TFolder) {
				await this.app.fileManager.trashFile(target);
			}
		});
	}
}

export async function createPreApplySnapshot(
	vault: VaultStorageAdapter,
	runId: string,
	localFolder: string,
	relativePaths: readonly string[],
	nowIso: string,
	isDisposed?: () => boolean,
): Promise<string> {
	const ensureNotDisposed = (): void => {
		if (isDisposed?.()) {
			throw new Error('GitWeave snapshot creation aborted because the plugin instance was unloaded.');
		}
	};
	ensureNotDisposed();
	const safeStamp = nowIso.replace(/[:.]/g, '-');
	const snapshotDir = joinPosixPath(BACKUP_ROOT_DIR, `${safeStamp}-${runId}`);
	await vault.ensureFolder(snapshotDir);
	ensureNotDisposed();

	const existedBefore: string[] = [];
	const createdTargets: string[] = [];
	const uniquePaths = Array.from(
		new Set(relativePaths.map((p) => sanitizeContainedRelativePath(p)).filter((p): p is string => p !== null)),
	);

	for (const relPath of uniquePaths) {
		ensureNotDisposed();
		const sourcePath = resolveContainedVaultPath(localFolder, relPath);
		if (!sourcePath) {
			continue;
		}
		if (vault.fileExists(sourcePath)) {
			const bytes = await vault.readBinary(sourcePath);
			ensureNotDisposed();
			// Store backups inside `files/` so a vault root `manifest.json` never collides with snapshot metadata.
			const destPath = joinPosixPath(snapshotDir, `${SNAPSHOT_FILES_SUBDIR}/${relPath}`);
			await vault.writeBinary(destPath, bytes);
			existedBefore.push(relPath);
		} else {
			createdTargets.push(relPath);
		}
	}

	ensureNotDisposed();
	const manifest: SnapshotManifest = { layoutVersion: 2, existedBefore, createdTargets, writtenHashes: {} };
	await vault.writeBinary(
		joinPosixPath(snapshotDir, SNAPSHOT_MANIFEST_NAME),
		utf8ToBytes(JSON.stringify(manifest)),
	);

	return snapshotDir;
}

export async function recordSnapshotWrittenFiles(
	vault: VaultStorageAdapter,
	snapshotDir: string,
	hashes: Readonly<Record<string, string>>,
	isDisposed?: () => boolean,
	newlyCreated = false,
): Promise<void> {
	const entries = Object.entries(hashes);
	if (entries.length === 0) {
		return;
	}
	if (isDisposed?.()) {
		throw new Error('GitWeave snapshot manifest update aborted because the plugin instance was unloaded.');
	}
	const manifestPath = joinPosixPath(snapshotDir, SNAPSHOT_MANIFEST_NAME);
	if (!vault.fileExists(manifestPath)) {
		return;
	}
	let parsed: SnapshotManifest;
	try {
		const raw = bytesToUtf8(await vault.readBinary(manifestPath));
		if (isDisposed?.()) {
			throw new Error('GitWeave snapshot manifest update aborted because the plugin instance was unloaded.');
		}
		const obj = JSON.parse(raw) as Partial<SnapshotManifest>;
		parsed = {
			...(obj.layoutVersion === 2 ? { layoutVersion: 2 } : {}),
			existedBefore: Array.isArray(obj.existedBefore) ? obj.existedBefore : [],
			createdTargets: Array.isArray(obj.createdTargets) ? obj.createdTargets : [],
			writtenHashes: obj.writtenHashes && typeof obj.writtenHashes === 'object' ? { ...obj.writtenHashes } : {},
		};
	} catch (error) {
		if (isDisposed?.()) {
			throw error;
		}
		return;
	}
	const nextHashes: Record<string, string> = { ...(parsed.writtenHashes ?? {}) };
	let updated = false;
	for (const [relPath, writtenSha] of entries) {
		const cleanRel = sanitizeContainedRelativePath(relPath);
		if (!cleanRel) continue;
		nextHashes[cleanRel] = writtenSha;
		// A new file can land on another name than planned; restore must know it to remove it again.
		if (newlyCreated && !parsed.createdTargets.includes(cleanRel) && !parsed.existedBefore.includes(cleanRel)) {
			parsed.createdTargets = [...parsed.createdTargets, cleanRel];
		}
		updated = true;
	}
	if (!updated) {
		return;
	}
	parsed.writtenHashes = nextHashes;
	if (isDisposed?.()) {
		throw new Error('GitWeave snapshot manifest update aborted because the plugin instance was unloaded.');
	}
	await vault.writeBinary(manifestPath, utf8ToBytes(JSON.stringify(parsed)));
}

export async function recordSnapshotWrittenFile(
	vault: VaultStorageAdapter,
	snapshotDir: string,
	relPath: string,
	writtenSha: string,
	isDisposed?: () => boolean,
	newlyCreated = false,
): Promise<void> {
	await recordSnapshotWrittenFiles(vault, snapshotDir, { [relPath]: writtenSha }, isDisposed, newlyCreated);
}

function buildRecoveredSiblingPath(destPath: string): string {
	const slash = destPath.lastIndexOf('/');
	const dir = slash >= 0 ? destPath.slice(0, slash + 1) : '';
	const name = slash >= 0 ? destPath.slice(slash + 1) : destPath;
	const dot = name.lastIndexOf('.');
	const stem = dot > 0 ? name.slice(0, dot) : name;
	const ext = dot > 0 ? name.slice(dot) : '';
	return `${dir}${stem}.recovered${ext}`;
}

/** Whether the backup holds files of the user. Without any, there is nothing to restore. */
export function hasSnapshotFiles(vault: VaultStorageAdapter, snapshotDir: string): boolean {
	const manifestPath = joinPosixPath(snapshotDir, SNAPSHOT_MANIFEST_NAME);
	return vault.listFilesUnder(snapshotDir).some((entry) => entry.path !== manifestPath);
}

export async function restoreSnapshot(
	vault: VaultStorageAdapter,
	snapshotDir: string,
	localFolder: string,
	isDisposed?: () => boolean,
	locale: LocalePreference = 'en',
): Promise<number> {
	if (!vault.folderExists(snapshotDir)) {
		return 0;
	}
	const cleanLocalFolder = normalizePosixPath(localFolder);
	const ensureNotDisposed = (): void => {
		if (isDisposed?.()) {
			throw new Error('GitWeave snapshot restore aborted because the plugin instance was unloaded.');
		}
	};
	const ensureMappedFolderPresent = (): void => {
		ensureNotDisposed();
		if (cleanLocalFolder && !vault.folderExists(cleanLocalFolder)) {
			// Restoring anyway would create an incomplete folder.
			throw new Error(translate(locale, 'recoveryFolderMissing', { folder: cleanLocalFolder }));
		}
	};
	ensureMappedFolderPresent();

	let createdTargets: string[] = [];
	let writtenHashes: Record<string, string> = {};
	let manifestLoaded = false;
	let manifestLayoutVersion: number | undefined;
	const manifestPath = joinPosixPath(snapshotDir, SNAPSHOT_MANIFEST_NAME);
	if (vault.fileExists(manifestPath)) {
		try {
			const raw = bytesToUtf8(await vault.readBinary(manifestPath));
			const parsed = JSON.parse(raw) as Partial<SnapshotManifest>;
			manifestLoaded = true;
			manifestLayoutVersion = parsed.layoutVersion;
			if (Array.isArray(parsed.createdTargets)) {
				createdTargets = parsed.createdTargets.filter((p): p is string => typeof p === 'string');
			}
			if (parsed.writtenHashes && typeof parsed.writtenHashes === 'object') {
				writtenHashes = parsed.writtenHashes;
			}
		} catch {
			createdTargets = [];
			writtenHashes = {};
		}
	}

	const filesRoot = joinPosixPath(snapshotDir, SNAPSHOT_FILES_SUBDIR);
	const useFilesSubdir = manifestLoaded
		? manifestLayoutVersion === 2
		: vault.folderExists(filesRoot) &&
			vault
				.listFilesUnder(snapshotDir)
				.every((entry) => entry.path.startsWith(`${filesRoot}/`) || entry.path === manifestPath);
	const backupFiles = useFilesSubdir ? vault.listFilesUnder(filesRoot) : vault.listFilesUnder(snapshotDir);
	let restored = 0;
	// Created files go first: a file renamed only in case would block its old name on most file systems.
	// Remove newly created/renamed targets ONLY when contained inside `localFolder`, recorded by GitWeave, and unmodified.
	let firstTrashError: Error | undefined;
	for (const rawTarget of createdTargets) {
		ensureNotDisposed();
		const relPath = sanitizeContainedRelativePath(rawTarget);
		const destPath = relPath ? resolveContainedVaultPath(localFolder, relPath) : null;
		if (!relPath || !destPath) {
			continue;
		}
		const recordedWritten = writtenHashes[relPath];
		if (!recordedWritten || !vault.fileExists(destPath)) {
			continue;
		}
		const currentBytes = await vault.readBinary(destPath);
		const currentSha = await gitBlobSha1Hex(currentBytes);
		if (currentSha !== recordedWritten) {
			continue;
		}
		ensureNotDisposed();
		try {
			await vault.trashFile(destPath);
			restored += 1;
		} catch (error) {
			// For example a file that is open in another program. The backups matter more, so continue with them.
			firstTrashError ??= error instanceof Error ? error : new Error(String(error));
		}
	}

	for (const entry of backupFiles) {
		ensureMappedFolderPresent();
		const rawRelPath = stripPrefix(entry.path, useFilesSubdir ? filesRoot : snapshotDir);
		if (!rawRelPath || (!useFilesSubdir && rawRelPath === SNAPSHOT_MANIFEST_NAME)) {
			continue;
		}
		const relPath = sanitizeContainedRelativePath(rawRelPath);
		const destPath = relPath ? resolveContainedVaultPath(localFolder, relPath) : null;
		if (!relPath || !destPath) {
			continue;
		}
		const data = await vault.readBinary(entry.path);
		const recordedWritten = writtenHashes[relPath];
		if (vault.fileExists(destPath)) {
			const currentBytes = await vault.readBinary(destPath);
			const currentSha = await gitBlobSha1Hex(currentBytes);
			const backupSha = await gitBlobSha1Hex(data);
			if (currentSha === backupSha) {
				restored += 1;
				continue;
			}
			// Overwrite destPath directly ONLY when it still matches the exact bytes GitWeave wrote;
			// otherwise preserve newer user edits (including untouched/skipped files) via a `.recovered` sibling.
			if (!recordedWritten || currentSha !== recordedWritten) {
				let sibling = buildRecoveredSiblingPath(destPath);
				let counter = 2;
				while (vault.fileExists(sibling)) {
					sibling = buildRecoveredSiblingPath(destPath).replace(/\.recovered(\.[^.]+)?$/, `.recovered-${counter}$1`);
					counter += 1;
				}
				ensureMappedFolderPresent();
				await vault.writeBinary(sibling, data);
				restored += 1;
				continue;
			}
		}
		ensureMappedFolderPresent();
		await vault.writeBinary(destPath, data);
		restored += 1;
	}

	if (firstTrashError !== undefined) {
		throw firstTrashError;
	}
	return restored;
}

export async function pruneExpiredSnapshots(
	vault: VaultStorageAdapter,
	retentionDays: number,
	nowMs: number = Date.now(),
): Promise<number> {
	if (!vault.folderExists(BACKUP_ROOT_DIR)) {
		return 0;
	}
	const cutoffMs = nowMs - retentionDays * 24 * 60 * 60 * 1000;
	const files = vault.listFilesUnder(BACKUP_ROOT_DIR);
	let pruned = 0;
	for (const entry of files) {
		if (entry.mtime > 0 && entry.mtime < cutoffMs) {
			await vault.trashFile(entry.path);
			pruned += 1;
		}
	}

	// Trash empty snapshot run folders once all their files have been pruned.
	if (vault.listSubfolders) {
		for (const subfolder of vault.listSubfolders(BACKUP_ROOT_DIR)) {
			if (vault.listFilesUnder(subfolder).length === 0) {
				await vault.trashFile(subfolder);
			}
		}
	}

	return pruned;
}

export async function appendIgnoreRule(
	vault: VaultStorageAdapter,
	localFolder: string,
	rawPattern: string,
	isDisposed?: () => boolean,
	locale: LocalePreference = 'en',
): Promise<{ filePath: string; added: boolean }> {
	const t = (key: TranslationKey, vars?: Record<string, string>): string => translate(locale, key, vars);
	const pattern = rawPattern.trim();
	if (!pattern) {
		throw new Error('Ignore pattern must not be empty.');
	}
	if (isDisposed?.()) {
		throw new Error('GitWeave plugin instance was unloaded.');
	}
	const cleanLocalFolder = normalizePosixPath(localFolder);
	const ensureMappedFolderPresent = (): void => {
		if (cleanLocalFolder && !vault.folderExists(cleanLocalFolder)) {
			throw new Error(t('recoveryFolderMissing', { folder: cleanLocalFolder }));
		}
	};
	ensureMappedFolderPresent();
	const filePath = joinPosixPath(cleanLocalFolder, IGNORE_FILE_NAME);
	if (vault.fileExists(filePath)) {
		const raw = tryDecodeStrictUtf8Text(await vault.readBinary(filePath));
		if (raw === null) {
			throw new Error(t('abortIgnoreFile', { path: filePath }));
		}
		if (isDisposed?.()) {
			throw new Error('GitWeave plugin instance was unloaded.');
		}
		ensureMappedFolderPresent();
		const computeAppended = (current: string): { next: string; added: boolean } => {
			const eol = current.includes('\r\n') ? '\r\n' : '\n';
			const withoutBom = current.startsWith('\uFEFF') ? current.slice(1) : current;
			const existingLines = withoutBom.replace(/\r\n/g, '\n').split('\n');
			if (existingLines.some((line) => line.trim() === pattern)) {
				return { next: current, added: false };
			}
			const sep = current.length === 0 || current.endsWith('\n') ? '' : eol;
			return { next: `${current}${sep}${pattern}${eol}`, added: true };
		};
		if (vault.processText) {
			let added = false;
			await vault.processText(filePath, (current) => {
				if (isDisposed?.()) {
					throw new Error('GitWeave plugin instance was unloaded.');
				}
				const result = computeAppended(current);
				added = result.added;
				return result.next;
			});
			return { filePath, added };
		}
		const result = computeAppended(raw);
		if (!result.added) {
			return { filePath, added: false };
		}
		await vault.writeBinary(filePath, utf8ToBytes(result.next));
		return { filePath, added: true };
	}
	if (isDisposed?.()) {
		throw new Error('GitWeave plugin instance was unloaded.');
	}
	ensureMappedFolderPresent();
	await vault.writeBinary(filePath, utf8ToBytes(`${pattern}\n`));
	return { filePath, added: true };
}
