import { sanitizeSecretKeyId } from '../util/settings-healer';

/** The part of Obsidian's secret storage that is needed here. */
interface KeyValueStore {
	getSecret(id: string): string | null;
	setSecret(id: string, value: string): void;
}

/**
 * Permanent approvals of the secret guard, one entry per mapping. They hold only checksums, and even those stay in
 * the system keychain of this device, because data.json can be copied to other places together with the vault.
 */
function approvalsId(mappingId: string): string {
	return sanitizeSecretKeyId(`gitweave-approved-${mappingId}`, 'gitweave-approved');
}

export function readApprovedSecrets(store: KeyValueStore, mappingId: string): ReadonlySet<string> {
	return new Set((store.getSecret(approvalsId(mappingId)) ?? '').split(' ').filter(Boolean));
}

export function approveSecrets(store: KeyValueStore, mappingId: string, approvalKeys: readonly string[]): void {
	const all = new Set([...readApprovedSecrets(store, mappingId), ...approvalKeys]);
	store.setSecret(approvalsId(mappingId), Array.from(all).join(' '));
}

export function clearApprovedSecrets(store: KeyValueStore, mappingId: string): void {
	if (store.getSecret(approvalsId(mappingId))) {
		store.setSecret(approvalsId(mappingId), '');
	}
}
