import { TFile, TFolder, normalizePath, type App } from 'obsidian';
import { bytesToArrayBuffer, bytesToUtf8, utf8ToBytes } from '../util/encoding';
import { getParentDirectory, joinPosixPath, normalizePosixPath, stripPrefix } from '../util/paths';

/**
 * Visible (non-dot) vault folder so Obsidian's Vault API and FileManager.trashFile()
 * can read, list, restore, and prune snapshots natively without raw adapter access.
 */
export const BACKUP_ROOT_DIR = '_gitweave-backups';
export const IGNORE_FILE_NAME = 'gitweave.ignore';
const SNAPSHOT_MANIFEST_NAME = 'manifest.json';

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
	ensureFolder(folderPath: string): Promise<void>;
	renameFile(oldPath: string, newPath: string): Promise<void>;
	trashFile(filePath: string): Promise<void>;
}

interface SnapshotManifest {
	existedBefore: string[];
	createdTargets: string[];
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

	constructor(app: App) {
		this.app = app;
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
			throw new Error(`Vault file not found: "${clean}".`);
		}
		const buffer = await this.app.vault.readBinary(file);
		return new Uint8Array(buffer);
	}

	async ensureFolder(folderPath: string): Promise<void> {
		const clean = normalizePosixPath(folderPath);
		if (!clean) {
			return;
		}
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
	}

	async writeBinary(filePath: string, data: Uint8Array): Promise<void> {
		const clean = normalizePath(normalizePosixPath(filePath));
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
	}

	async renameFile(oldPath: string, newPath: string): Promise<void> {
		const cleanOld = normalizePath(normalizePosixPath(oldPath));
		const cleanNew = normalizePath(normalizePosixPath(newPath));
		const file = this.app.vault.getAbstractFileByPath(cleanOld);
		if (!(file instanceof TFile)) {
			throw new Error(`Cannot rename missing file: "${cleanOld}".`);
		}
		const parentDir = getParentDirectory(cleanNew);
		if (parentDir) {
			await this.ensureFolder(parentDir);
		}
		await this.app.fileManager.renameFile(file, cleanNew);
	}

	async trashFile(filePath: string): Promise<void> {
		const clean = normalizePath(normalizePosixPath(filePath));
		const target = this.app.vault.getAbstractFileByPath(clean);
		if (target instanceof TFile || target instanceof TFolder) {
			await this.app.fileManager.trashFile(target);
		}
	}
}

export async function createPreApplySnapshot(
	vault: VaultStorageAdapter,
	runId: string,
	localFolder: string,
	relativePaths: readonly string[],
	nowIso: string,
): Promise<string> {
	const safeStamp = nowIso.replace(/[:.]/g, '-');
	const snapshotDir = joinPosixPath(BACKUP_ROOT_DIR, `${safeStamp}-${runId}`);
	await vault.ensureFolder(snapshotDir);

	const existedBefore: string[] = [];
	const createdTargets: string[] = [];
	const uniquePaths = Array.from(new Set(relativePaths.map((p) => normalizePosixPath(p)).filter(Boolean)));

	for (const relPath of uniquePaths) {
		const sourcePath = joinPosixPath(localFolder, relPath);
		if (vault.fileExists(sourcePath)) {
			const bytes = await vault.readBinary(sourcePath);
			const destPath = joinPosixPath(snapshotDir, relPath);
			await vault.writeBinary(destPath, bytes);
			existedBefore.push(relPath);
		} else {
			createdTargets.push(relPath);
		}
	}

	const manifest: SnapshotManifest = { existedBefore, createdTargets };
	await vault.writeBinary(
		joinPosixPath(snapshotDir, SNAPSHOT_MANIFEST_NAME),
		utf8ToBytes(JSON.stringify(manifest)),
	);

	return snapshotDir;
}

export async function restoreSnapshot(
	vault: VaultStorageAdapter,
	snapshotDir: string,
	localFolder: string,
): Promise<number> {
	if (!vault.folderExists(snapshotDir)) {
		return 0;
	}

	let createdTargets: string[] = [];
	const manifestPath = joinPosixPath(snapshotDir, SNAPSHOT_MANIFEST_NAME);
	if (vault.fileExists(manifestPath)) {
		try {
			const raw = bytesToUtf8(await vault.readBinary(manifestPath));
			const parsed = JSON.parse(raw) as Partial<SnapshotManifest>;
			if (Array.isArray(parsed.createdTargets)) {
				createdTargets = parsed.createdTargets.filter((p): p is string => typeof p === 'string');
			}
		} catch {
			createdTargets = [];
		}
	}

	const backupFiles = vault.listFilesUnder(snapshotDir);
	let restored = 0;
	for (const entry of backupFiles) {
		const relPath = stripPrefix(entry.path, snapshotDir);
		if (!relPath || relPath === SNAPSHOT_MANIFEST_NAME) {
			continue;
		}
		const data = await vault.readBinary(entry.path);
		const destPath = joinPosixPath(localFolder, relPath);
		await vault.writeBinary(destPath, data);
		restored += 1;
	}

	// Remove newly created/renamed targets that did not exist before the interrupted apply.
	for (const relPath of createdTargets) {
		const destPath = joinPosixPath(localFolder, relPath);
		if (vault.fileExists(destPath)) {
			await vault.trashFile(destPath);
			restored += 1;
		}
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
