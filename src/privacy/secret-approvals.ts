import { hashTextDual32Hex } from '../util/encoding';

/** The part of Obsidian's secret storage that is needed here. */
interface KeyValueStore {
	getSecret(id: string): string | null;
	setSecret(id: string, value: string): void;
}

/**
 * Permanent approvals of the secret guard, one entry per target repository. They hold only checksums, and even those
 * stay in the system keychain of this device, because data.json can be copied to other places together with the vault.
 * Approvals for encrypted uploads have their own entry, so they end when encryption is turned off.
 */
function approvalsId(targetId: string, isEncrypted: boolean): string {
	return `gitweave-approved-${hashTextDual32Hex(targetId)}${isEncrypted ? '-encrypted' : ''}`;
}

function readEntry(store: KeyValueStore, id: string): string[] {
	return (store.getSecret(id) ?? '').split(' ').filter(Boolean);
}

/** What may be uploaded readable may also be uploaded encrypted, but not the other way round. */
export function readApprovedSecrets(store: KeyValueStore, targetId: string, isEncrypted: boolean): ReadonlySet<string> {
	const readable = readEntry(store, approvalsId(targetId, false));
	return new Set(isEncrypted ? [...readable, ...readEntry(store, approvalsId(targetId, true))] : readable);
}

export function approveSecrets(
	store: KeyValueStore,
	targetId: string,
	isEncrypted: boolean,
	approvalKeys: readonly string[],
): void {
	const id = approvalsId(targetId, isEncrypted);
	store.setSecret(id, Array.from(new Set([...readEntry(store, id), ...approvalKeys])).join(' '));
}

export function clearApprovedSecrets(store: KeyValueStore, targetId: string): void {
	for (const isEncrypted of [false, true]) {
		const id = approvalsId(targetId, isEncrypted);
		if (store.getSecret(id)) {
			store.setSecret(id, '');
		}
	}
}
