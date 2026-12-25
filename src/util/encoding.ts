import { arrayBufferToBase64, base64ToArrayBuffer } from 'obsidian';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: false });
const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function utf8ToBytes(text: string): Uint8Array {
	return textEncoder.encode(text);
}

export function bytesToUtf8(bytes: Uint8Array): string {
	return textDecoder.decode(bytes);
}

/**
 * Strictly decodes UTF-8 bytes without replacing invalid byte sequences or
 * stripping a leading UTF-8 BOM. Returns `null` if any NUL byte or invalid
 * UTF-8 sequence appears anywhere in `bytes`.
 */
export function tryDecodeStrictUtf8Text(bytes: Uint8Array): string | null {
	for (let i = 0; i < bytes.byteLength; i += 1) {
		if (bytes[i] === 0) {
			return null;
		}
	}
	try {
		return strictUtf8Decoder.decode(bytes);
	} catch {
		return null;
	}
}

const KNOWN_BINARY_EXTENSIONS = new Set([
	'png',
	'jpg',
	'jpeg',
	'gif',
	'webp',
	'bmp',
	'ico',
	'avif',
	'tif',
	'tiff',
	'heic',
	'heif',
	'pdf',
	'zip',
	'gz',
	'tgz',
	'bz2',
	'xz',
	'7z',
	'rar',
	'tar',
	'mp3',
	'wav',
	'm4a',
	'ogg',
	'flac',
	'aac',
	'mp4',
	'webm',
	'mov',
	'mkv',
	'avi',
	'ogv',
	'3gp',
	'woff',
	'woff2',
	'ttf',
	'otf',
	'eot',
	'exe',
	'dll',
	'so',
	'dylib',
	'wasm',
	'class',
	'jar',
	'sqlite',
	'db',
	'docx',
	'xlsx',
	'pptx',
	'odt',
	'ods',
	'odp',
	'epub',
]);

const TEXT_LIKE_EXTENSIONS = new Set([
	'txt',
	'env',
	'ini',
	'cfg',
	'conf',
	'json',
	'jsonc',
	'yaml',
	'yml',
	'toml',
	'xml',
	'csv',
	'tsv',
	'log',
	'properties',
	'sh',
	'bash',
	'zsh',
	'ps1',
	'psm1',
	'bat',
	'cmd',
	'py',
	'js',
	'mjs',
	'cjs',
	'ts',
	'mts',
	'cts',
	'md',
	'markdown',
	'sql',
	'pem',
	'key',
	'crt',
	'cer',
	'pub',
	'rtf',
	'html',
	'htm',
	'css',
	'scss',
	'svg',
]);

function startsWithBytes(bytes: Uint8Array, prefix: readonly number[]): boolean {
	if (bytes.byteLength < prefix.length) {
		return false;
	}
	for (let i = 0; i < prefix.length; i += 1) {
		if (bytes[i] !== prefix[i]) {
			return false;
		}
	}
	return true;
}

function hasBinaryMagicHeader(bytes: Uint8Array): boolean {
	return (
		startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47]) || // PNG
		startsWithBytes(bytes, [0xff, 0xd8, 0xff]) || // JPEG
		startsWithBytes(bytes, [0x47, 0x49, 0x46, 0x38]) || // GIF8
		startsWithBytes(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d]) || // %PDF-
		startsWithBytes(bytes, [0x50, 0x4b, 0x03, 0x04]) || // ZIP
		startsWithBytes(bytes, [0x1f, 0x8b]) || // GZIP
		startsWithBytes(bytes, [0x00, 0x61, 0x73, 0x6d]) || // WASM
		startsWithBytes(bytes, [0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00]) || // SQLite
		startsWithBytes(bytes, [0x47, 0x57, 0x56, 0x31]) || // GWV1 envelope (crypto/e2ee.ts)
		startsWithBytes(bytes, [0x47, 0x57, 0x56, 0x32]) // GWV2 envelope (crypto/e2ee.ts)
	);
}

/**
 * Decodes non-UTF-8 text-like files strictly for secret scanning (UTF-16LE/BE with or without BOM,
 * Latin-1/Windows-1252, or NUL-containing config/text files) while skipping binary assets and envelopes.
 */
export function decodeFallbackSecretScanText(relPath: string, bytes: Uint8Array): string | undefined {
	if (bytes.byteLength === 0 || hasBinaryMagicHeader(bytes)) {
		return undefined;
	}
	const slash = relPath.lastIndexOf('/');
	const baseName = (slash >= 0 ? relPath.slice(slash + 1) : relPath).toLowerCase();
	const dot = baseName.lastIndexOf('.');
	const ext = dot > 0 ? baseName.slice(dot + 1) : '';
	const isEnvFile = baseName === '.env' || baseName.startsWith('.env.');

	if (KNOWN_BINARY_EXTENSIONS.has(ext) && !isEnvFile) {
		return undefined;
	}

	const hasUtf16LeBom = bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe;
	const hasUtf16BeBom = bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff;
	if (hasUtf16LeBom) {
		return new TextDecoder('utf-16le', { fatal: false }).decode(bytes);
	}
	if (hasUtf16BeBom) {
		return new TextDecoder('utf-16be', { fatal: false }).decode(bytes);
	}

	if (bytes.byteLength >= 4 && (bytes.byteLength & 1) === 0) {
		const sampleEnd = Math.min(bytes.byteLength, 512);
		const pairs = Math.floor(sampleEnd / 2);
		let leHits = 0;
		let beHits = 0;
		for (let i = 0; i < sampleEnd - 1; i += 2) {
			const b0 = bytes[i] ?? 0;
			const b1 = bytes[i + 1] ?? 0;
			if (b1 === 0 && b0 >= 0x09) {
				leHits += 1;
			}
			if (b0 === 0 && b1 >= 0x09) {
				beHits += 1;
			}
		}
		if (pairs > 0 && leHits / pairs >= 0.6) {
			return new TextDecoder('utf-16le', { fatal: false }).decode(bytes);
		}
		if (pairs > 0 && beHits / pairs >= 0.6) {
			return new TextDecoder('utf-16be', { fatal: false }).decode(bytes);
		}
	}

	if (!bytes.includes(0)) {
		return new TextDecoder('iso-8859-1', { fatal: false }).decode(bytes);
	}

	const isAsciiText = (b: number): boolean => (b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d;
	const isExplicitText = isEnvFile || TEXT_LIKE_EXTENSIONS.has(ext);
	const isAsciiPart = (part: Uint8Array): boolean =>
		part.length > 0 && part.filter(isAsciiText).length >= part.length * 0.85;
	// A script can carry a binary payload behind its text, so the first part counts as well.
	const isMostlyAscii = isAsciiPart(bytes.filter((b) => b !== 0)) || isAsciiPart(bytes.subarray(0, 1024));
	const latin1 = (): string => new TextDecoder('iso-8859-1', { fatal: false }).decode(bytes).replace(/\0+/g, ' ');
	if ((bytes.byteLength & 1) === 0) {
		// UTF-16 text in Cyrillic, Greek or CJK has few ASCII characters, and CJK characters such as U+6700 look
		// like ASCII in the wrong byte order. Spaces and line breaks tell the two apart.
		const little = { ascii: 0, blank: 0 };
		const big = { ascii: 0, blank: 0 };
		for (let i = 0; i < bytes.byteLength; i += 2) {
			const [first, second] = [bytes[i] ?? 0, bytes[i + 1] ?? 0];
			const [order, char] = second === 0 ? [little, first] : [big, second];
			if ((first === 0 || second === 0) && isAsciiText(char)) {
				order.ascii += 1;
				order.blank += char <= 0x20 ? 1 : 0;
			}
		}
		const isLittle = little.blank === big.blank ? little.ascii >= big.ascii : little.blank > big.blank;
		const { ascii } = isLittle ? little : big;
		if (ascii > 0 && (isExplicitText || ascii / (bytes.byteLength / 2) >= 0.02)) {
			// Zero bytes can also be mere padding, for example in a log after a crash, so scan both readings.
			const utf16 = new TextDecoder(isLittle ? 'utf-16le' : 'utf-16be', { fatal: false }).decode(bytes);
			return isMostlyAscii ? `${latin1()}\n${utf16}` : `${utf16}\n${latin1()}`;
		}
	}
	return isMostlyAscii || isExplicitText ? latin1() : undefined;
}

const LFS_POINTER_START = 'version https://git-lfs.github.com/spec/v1';

/** Whether the file only names a file kept in Git LFS. Pointers are always smaller than 1024 bytes. */
export function isLfsPointer(bytes: Uint8Array): boolean {
	return (
		bytes.byteLength < 1024 && bytesToUtf8(bytes.slice(0, LFS_POINTER_START.length)) === LFS_POINTER_START
	);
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

/** Fast checksum for comparing texts. It is not a cryptographic hash. */
export function hashTextDual32Hex(input: string): string {
	let h1 = 0x811c9dc5;
	let h2 = 0x9e3779b9;
	for (let i = 0; i < input.length; i += 1) {
		const ch = input.charCodeAt(i);
		h1 ^= ch;
		h1 = Math.imul(h1, 0x01000193) >>> 0;
		h2 ^= ch + (i & 0xff);
		h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
	}
	return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}
