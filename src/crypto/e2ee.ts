import {
	base64ToBytes,
	bytesToArrayBuffer,
	bytesToBase64,
	bytesToHex,
	sha256Hex,
	utf8ToBytes,
} from '../util/encoding';

const MAGIC_V1 = utf8ToBytes('GWV1');
const MAGIC_V2 = utf8ToBytes('GWV2');
const IV_LENGTH = 12;
const SALT_LENGTH = 16;
const TAG_BITS = 128;
const TAG_BYTES = TAG_BITS / 8;
const MIN_ITERATIONS = 100000;
const MAX_ITERATIONS = 2000000;
const DEFAULT_ITERATIONS = 600000;
/** Bytes a GWV2 envelope adds to the encrypted content. */
export const ENVELOPE_OVERHEAD_BYTES = MAGIC_V2.byteLength + SALT_LENGTH + 4 + IV_LENGTH + TAG_BYTES;

const derivedKeyCache = new Map<string, CryptoKey>();

export function clearEncryptionKeyCache(): void {
	derivedKeyCache.clear();
}

export function generateSaltBase64(): string {
	const salt = new Uint8Array(SALT_LENGTH);
	crypto.getRandomValues(salt);
	return bytesToBase64(salt);
}

function decodeEnvelopeSalt(saltBase64: string): Uint8Array | null {
	try {
		const decoded = base64ToBytes(saltBase64);
		return decoded.byteLength === SALT_LENGTH ? decoded : null;
	} catch {
		return null;
	}
}

export function isValidSaltBase64(saltBase64: string): boolean {
	return decodeEnvelopeSalt(saltBase64) !== null;
}

function validateIterations(iterations: number): number {
	if (!Number.isInteger(iterations) || iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) {
		throw new Error(`Invalid PBKDF2 iteration count: ${iterations}.`);
	}
	return iterations;
}

async function deriveKeyFromSaltBytes(
	passphrase: string,
	salt: Uint8Array,
	iterations: number,
): Promise<CryptoKey> {
	if (!passphrase) {
		throw new Error('Encryption passphrase must not be empty.');
	}
	if (salt.byteLength < SALT_LENGTH) {
		throw new Error('Invalid encryption salt length.');
	}
	const safeIterations = validateIterations(iterations);
	const passHash = await sha256Hex(utf8ToBytes(passphrase));
	const cacheKey = `${passHash}:${bytesToHex(salt)}:${safeIterations}`;
	const cached = derivedKeyCache.get(cacheKey);
	if (cached) {
		return cached;
	}

	const keyMaterial = await crypto.subtle.importKey(
		'raw',
		bytesToArrayBuffer(utf8ToBytes(passphrase)),
		'PBKDF2',
		false,
		['deriveKey'],
	);

	const derived = await crypto.subtle.deriveKey(
		{
			name: 'PBKDF2',
			salt: bytesToArrayBuffer(salt),
			iterations: safeIterations,
			hash: 'SHA-256',
		},
		keyMaterial,
		{ name: 'AES-GCM', length: 256 },
		false,
		['encrypt', 'decrypt'],
	);

	derivedKeyCache.set(cacheKey, derived);
	return derived;
}

export async function deriveEncryptionKey(
	passphrase: string,
	saltBase64: string,
	iterations: number = DEFAULT_ITERATIONS,
): Promise<CryptoKey> {
	const salt = base64ToBytes(saltBase64);
	return deriveKeyFromSaltBytes(passphrase, salt, iterations);
}

function hasMagic(bytes: Uint8Array, magic: Uint8Array): boolean {
	if (bytes.byteLength < magic.byteLength) {
		return false;
	}
	for (let i = 0; i < magic.byteLength; i += 1) {
		if (bytes[i] !== magic[i]) {
			return false;
		}
	}
	return true;
}

export function isEncryptedEnvelope(bytes: Uint8Array): boolean {
	if (hasMagic(bytes, MAGIC_V2)) {
		return bytes.byteLength >= MAGIC_V2.byteLength + SALT_LENGTH + 4 + IV_LENGTH + TAG_BYTES;
	}
	if (hasMagic(bytes, MAGIC_V1)) {
		return bytes.byteLength >= MAGIC_V1.byteLength + IV_LENGTH + TAG_BYTES;
	}
	return false;
}

/**
 * Legacy GWV1 encryption with a pre-derived key.
 */
export async function encryptBlob(
	plaintext: Uint8Array,
	relativePath: string,
	key: CryptoKey,
): Promise<Uint8Array> {
	const iv = new Uint8Array(IV_LENGTH);
	crypto.getRandomValues(iv);
	const aad = utf8ToBytes(`gitweave:v1:${relativePath}`);

	const ciphertextBuffer = await crypto.subtle.encrypt(
		{
			name: 'AES-GCM',
			iv: bytesToArrayBuffer(iv),
			additionalData: bytesToArrayBuffer(aad),
			tagLength: TAG_BITS,
		},
		key,
		bytesToArrayBuffer(plaintext),
	);

	const ciphertext = new Uint8Array(ciphertextBuffer);
	const envelope = new Uint8Array(MAGIC_V1.byteLength + IV_LENGTH + ciphertext.byteLength);
	envelope.set(MAGIC_V1, 0);
	envelope.set(iv, MAGIC_V1.byteLength);
	envelope.set(ciphertext, MAGIC_V1.byteLength + IV_LENGTH);
	return envelope;
}

export async function decryptBlob(
	envelope: Uint8Array,
	relativePath: string,
	key: CryptoKey,
): Promise<Uint8Array> {
	if (!hasMagic(envelope, MAGIC_V1) || envelope.byteLength < MAGIC_V1.byteLength + IV_LENGTH + TAG_BYTES) {
		throw new Error(`File "${relativePath}" is not a valid GitWeave V1 encrypted envelope.`);
	}
	const iv = envelope.slice(MAGIC_V1.byteLength, MAGIC_V1.byteLength + IV_LENGTH);
	const ciphertext = envelope.slice(MAGIC_V1.byteLength + IV_LENGTH);
	const aad = utf8ToBytes(`gitweave:v1:${relativePath}`);

	const plaintextBuffer = await crypto.subtle.decrypt(
		{
			name: 'AES-GCM',
			iv: bytesToArrayBuffer(iv),
			additionalData: bytesToArrayBuffer(aad),
			tagLength: TAG_BITS,
		},
		key,
		bytesToArrayBuffer(ciphertext),
	);
	return new Uint8Array(plaintextBuffer);
}

/**
 * Self-describing GWV2 envelope enabling cross-device decryption using only the passphrase:
 * [4B "GWV2"][16B salt][4B big-endian uint32 iterations][12B random IV][AES-256-GCM ciphertext+tag].
 * Header metadata and relative path are bound into GCM AAD to prevent tampering or path swaps.
 *
 * With `ivStore`, encrypting the same content again yields the same bytes, so an upload that stopped halfway
 * can continue. The IV is looked up by key, path and content: different content never shares one.
 */
export async function encryptWithPassphrase(
	plaintext: Uint8Array,
	relativePath: string,
	passphrase: string,
	saltBase64?: string,
	iterations: number = DEFAULT_ITERATIONS,
	ivStore?: Map<string, Uint8Array>,
): Promise<Uint8Array> {
	const safeIterations = validateIterations(iterations);
	const salt = saltBase64 ? decodeEnvelopeSalt(saltBase64) : crypto.getRandomValues(new Uint8Array(SALT_LENGTH));
	if (!salt) {
		throw new Error(
			'Invalid configured encryption salt. Open the folder mapping and save it again to generate a new one.',
		);
	}
	const key = await deriveKeyFromSaltBytes(passphrase, salt, safeIterations);

	const ivKey = ivStore
		? await sha256Hex(
				utf8ToBytes(
					JSON.stringify([passphrase, bytesToHex(salt), safeIterations, relativePath, await sha256Hex(plaintext)]),
				),
			)
		: '';
	const iv = ivStore?.get(ivKey) ?? crypto.getRandomValues(new Uint8Array(IV_LENGTH));
	ivStore?.set(ivKey, iv);

	const iterBytes = new Uint8Array(4);
	new DataView(iterBytes.buffer).setUint32(0, safeIterations, false);

	const aad = utf8ToBytes(`gitweave:v2:${bytesToHex(salt)}:${safeIterations}:${relativePath}`);

	const ciphertextBuffer = await crypto.subtle.encrypt(
		{
			name: 'AES-GCM',
			iv: bytesToArrayBuffer(iv),
			additionalData: bytesToArrayBuffer(aad),
			tagLength: TAG_BITS,
		},
		key,
		bytesToArrayBuffer(plaintext),
	);

	const ciphertext = new Uint8Array(ciphertextBuffer);
	const headerLen = MAGIC_V2.byteLength + SALT_LENGTH + 4 + IV_LENGTH;
	const envelope = new Uint8Array(headerLen + ciphertext.byteLength);
	let offset = 0;
	envelope.set(MAGIC_V2, offset);
	offset += MAGIC_V2.byteLength;
	envelope.set(salt, offset);
	offset += SALT_LENGTH;
	envelope.set(iterBytes, offset);
	offset += 4;
	envelope.set(iv, offset);
	offset += IV_LENGTH;
	envelope.set(ciphertext, offset);
	return envelope;
}

function decryptionError(relativePath: string): Error {
	// WebCrypto rejects with an empty message, so name the file and the likely causes here.
	return new Error(
		`Could not decrypt "${relativePath}": wrong passphrase, damaged file, or file renamed on the host.`,
	);
}

export async function decryptWithPassphrase(
	envelope: Uint8Array,
	relativePath: string,
	passphrase: string,
	fallbackSaltBase64?: string,
	fallbackIterations: number = DEFAULT_ITERATIONS,
): Promise<Uint8Array> {
	if (!isEncryptedEnvelope(envelope)) {
		throw new Error(`Unencrypted or corrupted remote file rejected on E2EE mapping: "${relativePath}".`);
	}

	if (hasMagic(envelope, MAGIC_V2)) {
		let offset = MAGIC_V2.byteLength;
		const salt = envelope.slice(offset, offset + SALT_LENGTH);
		offset += SALT_LENGTH;
		const iterSlice = envelope.slice(offset, offset + 4);
		const iterations = new DataView(bytesToArrayBuffer(iterSlice)).getUint32(0, false);
		offset += 4;
		const iv = envelope.slice(offset, offset + IV_LENGTH);
		offset += IV_LENGTH;
		const ciphertext = envelope.slice(offset);

		const key = await deriveKeyFromSaltBytes(passphrase, salt, iterations);
		const aad = utf8ToBytes(`gitweave:v2:${bytesToHex(salt)}:${iterations}:${relativePath}`);

		try {
			const plaintextBuffer = await crypto.subtle.decrypt(
				{
					name: 'AES-GCM',
					iv: bytesToArrayBuffer(iv),
					additionalData: bytesToArrayBuffer(aad),
					tagLength: TAG_BITS,
				},
				key,
				bytesToArrayBuffer(ciphertext),
			);
			return new Uint8Array(plaintextBuffer);
		} catch {
			throw decryptionError(relativePath);
		}
	}

	// Backward compatibility for GWV1 envelopes when local salt is available
	if (!fallbackSaltBase64) {
		throw new Error(`Legacy GWV1 envelope for "${relativePath}" requires a configured salt.`);
	}
	const key = await deriveEncryptionKey(passphrase, fallbackSaltBase64, fallbackIterations);
	try {
		return await decryptBlob(envelope, relativePath, key);
	} catch {
		throw decryptionError(relativePath);
	}
}
