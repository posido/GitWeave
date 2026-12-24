import { arrayBufferToBase64, base64ToArrayBuffer } from 'obsidian';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: false });

export function utf8ToBytes(text: string): Uint8Array {
	return textEncoder.encode(text);
}

export function bytesToUtf8(bytes: Uint8Array): string {
	return textDecoder.decode(bytes);
}

export function bytesToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	return copy.buffer;
}

export function bytesToBase64(bytes: Uint8Array): string {
	return arrayBufferToBase64(bytesToArrayBuffer(bytes));
}

export function base64ToBytes(base64: string): Uint8Array {
	const normalized = base64.replace(/\s+/g, '');
	return new Uint8Array(base64ToArrayBuffer(normalized));
}

export function bytesToHex(bytes: Uint8Array): string {
	const parts: string[] = [];
	for (const byte of bytes) {
		parts.push(byte.toString(16).padStart(2, '0'));
	}
	return parts.join('');
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', bytesToArrayBuffer(bytes));
	return bytesToHex(new Uint8Array(digest));
}

export async function gitBlobSha1Hex(bytes: Uint8Array): Promise<string> {
	const header = textEncoder.encode(`blob ${bytes.byteLength}\0`);
	const combined = new Uint8Array(header.byteLength + bytes.byteLength);
	combined.set(header, 0);
	combined.set(bytes, header.byteLength);
	const digest = await crypto.subtle.digest('SHA-1', combined.buffer);
	return bytesToHex(new Uint8Array(digest));
}

export function isLikelyBinary(bytes: Uint8Array): boolean {
	const checkLength = Math.min(bytes.byteLength, 8192);
	for (let i = 0; i < checkLength; i += 1) {
		if (bytes[i] === 0) {
			return true;
		}
	}
	return false;
}
