import { describe, expect, it } from 'vitest';
import {
	clearEncryptionKeyCache,
	decryptBlob,
	decryptWithPassphrase,
	deriveEncryptionKey,
	encryptBlob,
	encryptWithPassphrase,
	generateSaltBase64,
	isEncryptedEnvelope,
} from '../src/crypto/e2ee';
import { bytesToUtf8, utf8ToBytes } from '../src/util/encoding';

describe('client-side WebCrypto AES-256-GCM E2EE', () => {
	it('encrypts and decrypts self-describing GWV2 payloads across devices using only passphrase', async () => {
		clearEncryptionKeyCache();
		const plain = utf8ToBytes('# Private Vault Note\nSensitive cross-device text.');

		const env1 = await encryptWithPassphrase(plain, 'journal/2026.md', 'correct-horse-battery-staple', undefined, 100000);
		const env2 = await encryptWithPassphrase(plain, 'journal/2026.md', 'correct-horse-battery-staple', undefined, 100000);

		expect(isEncryptedEnvelope(env1)).toBe(true);
		expect(bytesToUtf8(env1.slice(0, 4))).toBe('GWV2');
		expect(Buffer.from(env1).equals(Buffer.from(env2))).toBe(false);

		// Second device starts with empty cache and zero salt configuration
		clearEncryptionKeyCache();
		const dec = await decryptWithPassphrase(env1, 'journal/2026.md', 'correct-horse-battery-staple');
		expect(bytesToUtf8(dec)).toBe('# Private Vault Note\nSensitive cross-device text.');

		await expect(decryptWithPassphrase(env1, 'journal/2026.md', 'wrong-passphrase')).rejects.toThrow();
		await expect(decryptWithPassphrase(env1, 'journal/other.md', 'correct-horse-battery-staple')).rejects.toThrow();
	});

	it('maintains backwards-compatible GWV1 decrypt and rejects wrong passphrase or path-swap tampering', async () => {
		const salt = generateSaltBase64();
		const keyRight = await deriveEncryptionKey('right-pass', salt, 100000);
		const keyWrong = await deriveEncryptionKey('wrong-pass', salt, 100000);
		const envelope = await encryptBlob(utf8ToBytes('secret'), 'notes/a.md', keyRight);

		expect(bytesToUtf8(envelope.slice(0, 4))).toBe('GWV1');
		const decDirect = await decryptBlob(envelope, 'notes/a.md', keyRight);
		expect(bytesToUtf8(decDirect)).toBe('secret');

		const decFallback = await decryptWithPassphrase(envelope, 'notes/a.md', 'right-pass', salt, 100000);
		expect(bytesToUtf8(decFallback)).toBe('secret');

		await expect(decryptBlob(envelope, 'notes/a.md', keyWrong)).rejects.toThrow();
		await expect(decryptBlob(envelope, 'notes/b.md', keyRight)).rejects.toThrow();
	});
});
