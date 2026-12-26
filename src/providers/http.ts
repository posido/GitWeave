import { requestUrl, type RequestUrlParam, type RequestUrlResponse } from 'obsidian';
import { formatLocalTime } from '../i18n';

export type HttpTransport = (param: RequestUrlParam) => Promise<RequestUrlResponse>;

export type SleepFn = (ms: number) => Promise<void>;

export interface HttpClientOptions {
	apiBaseUrl: string;
	token: string;
	allowInsecureLocalhost?: boolean;
	transport?: HttpTransport;
	sleep?: SleepFn;
	maxRetries?: number;
}

export interface HttpRequestOptions {
	method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
	path: string;
	headers?: Record<string, string>;
	body?: unknown;
	rawBody?: ArrayBuffer;
	acceptRaw?: boolean;
	allowStatuses?: readonly number[];
}

export interface HttpResponse<T = unknown> {
	status: number;
	headers: Record<string, string>;
	json: T;
	text: string;
	arrayBuffer: ArrayBuffer;
}

export class ForgeHttpError extends Error {
	readonly status: number;
	readonly endpoint: string;
	/** The host refuses requests for a while because there were too many. */
	readonly isRateLimit: boolean;

	constructor(status: number, endpoint: string, message: string, isRateLimit = false) {
		super(message);
		this.name = 'ForgeHttpError';
		this.status = status;
		this.endpoint = endpoint;
		this.isRateLimit = isRateLimit;
	}
}

/** The host refuses further requests, so trying another way is pointless. */
export function isRefusal(error: unknown): boolean {
	return error instanceof ForgeHttpError && (error.isRateLimit || error.status === 401 || error.status === 403);
}

const MINUTE_MS = 60 * 1000;

/** Names a time, not a countdown, so the message stays the same while scheduled syncs keep running into the limit. */
function describeWait(untilMs: number): string {
	const waitMs = untilMs - Date.now();
	// No limit lasts longer than a day, so anything else is not a usable time.
	if (!(waitMs > 0 && waitMs <= 24 * 60 * MINUTE_MS)) {
		return 'later';
	}
	if (waitMs <= MINUTE_MS) {
		return 'in about a minute';
	}
	return `after ${formatLocalTime(new Date(Math.ceil(untilMs / MINUTE_MS) * MINUTE_MS), 'en')}`;
}

/** GitHub reports its limits as 403 or 429, the other hosts as 429. */
function describeRateLimit(response: RequestUrlResponse): string | null {
	const header = (name: string): number =>
		Number.parseInt(getHeaderCaseInsensitive(response.headers, name) ?? '', 10);
	const retryAfterSeconds = header('retry-after');
	const isLimited =
		response.status === 429 ||
		(response.status === 403 &&
			(retryAfterSeconds > 0 ||
				header('x-ratelimit-remaining') === 0 ||
				/rate limit/i.test(response.text || '')));
	if (!isLimited) {
		return null;
	}
	// The reset time belongs to the hourly limit. GitHub's limit per minute is over after about a minute.
	const resetMs = header('x-ratelimit-remaining') > 0 ? Date.now() + MINUTE_MS : header('x-ratelimit-reset') * 1000;
	const untilMs = retryAfterSeconds > 0 ? Date.now() + retryAfterSeconds * 1000 : resetMs;
	return `The host's request limit is reached (HTTP ${response.status}). Try again ${describeWait(untilMs)}.`;
}

const RETRYABLE_GET_STATUSES = new Set([429, 502, 503, 504]);

function defaultSleep(ms: number): Promise<void> {
	return new Promise((resolve) => {
		window.setTimeout(resolve, ms);
	});
}

export function validateApiBaseUrl(rawUrl: string, allowInsecureLocalhost = false): string {
	const trimmed = rawUrl.trim().replace(/\/+$/, '');
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new Error(`Invalid API base URL: "${trimmed}".`);
	}

	if (parsed.username || parsed.password) {
		throw new Error('API base URL must not contain embedded credentials.');
	}
	// `URL` reports an empty `search` or `hash` for a bare `?` or `#`, so check the text itself.
	if (/[?#]/.test(trimmed)) {
		throw new Error('API base URL must not contain query parameters or fragments.');
	}

	if (parsed.protocol === 'https:') {
		return trimmed;
	}

	const isLocal =
		parsed.hostname === 'localhost' ||
		parsed.hostname === '127.0.0.1' ||
		parsed.hostname === '[::1]' ||
		parsed.hostname === '::1';
	if (parsed.protocol === 'http:' && allowInsecureLocalhost && isLocal) {
		return trimmed;
	}

	throw new Error(`API base URL must use HTTPS (got "${parsed.protocol}").`);
}

export function scrubSecretsFromText(text: string, token: string): string {
	let cleaned = text;
	if (token && token.length >= 4) {
		cleaned = cleaned.split(token).join('[REDACTED]');
		const encoded = encodeURIComponent(token);
		if (encoded !== token) {
			cleaned = cleaned.split(encoded).join('[REDACTED]');
		}
	}
	// After "token", ordinary words such as "refresh" may follow, so ask for a digit there.
	cleaned = cleaned.replace(
		/Bearer\s+[A-Za-z0-9_.-]{8,}|token\s+(?=[A-Za-z0-9_.-]*\d)[A-Za-z0-9_.-]{8,}/gi,
		'[REDACTED_AUTH]',
	);
	cleaned = cleaned.replace(/PRIVATE-TOKEN\s*[:=]\s*[^\s,"';]+/gi, 'PRIVATE-TOKEN: [REDACTED]');
	return cleaned;
}

export function getHeaderCaseInsensitive(headers: Record<string, string>, name: string): string | null {
	const target = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === target) {
			return value;
		}
	}
	return null;
}

export function parseRateLimitRemaining(headers: Record<string, string>): number | null {
	const raw =
		getHeaderCaseInsensitive(headers, 'x-ratelimit-remaining') ??
		getHeaderCaseInsensitive(headers, 'ratelimit-remaining');
	if (!raw) {
		return null;
	}
	const parsed = Number.parseInt(raw, 10);
	return Number.isFinite(parsed) ? parsed : null;
}

export class ForgeHttpClient {
	readonly baseUrl: string;
	private readonly token: string;
	private readonly transport: HttpTransport;
	private readonly sleep: SleepFn;
	private readonly maxRetries: number;

	constructor(options: HttpClientOptions) {
		this.baseUrl = validateApiBaseUrl(options.apiBaseUrl, options.allowInsecureLocalhost);
		this.token = options.token;
		this.transport = options.transport ?? ((param) => requestUrl(param));
		this.sleep = options.sleep ?? defaultSleep;
		this.maxRetries = options.maxRetries ?? 2;
	}

	async request<T = unknown>(options: HttpRequestOptions): Promise<HttpResponse<T>> {
		const normalizedPath = options.path.startsWith('/') ? options.path : `/${options.path}`;
		const url = `${this.baseUrl}${normalizedPath}`;
		const method = options.method ?? 'GET';
		const isIdempotentRead = method === 'GET';
		const allowStatuses = new Set(options.allowStatuses ?? []);

		let attempt = 0;
		while (attempt <= this.maxRetries) {
			const headers: Record<string, string> = {
				// Hosts allow caching for up to a minute. A cached branch head from before our own push would make
				// the next sync undo that push.
				...(isIdempotentRead ? { 'Cache-Control': 'no-cache' } : {}),
				...(options.headers ?? {}),
			};
			let body: string | ArrayBuffer | undefined = options.rawBody;
			let contentType: string | undefined;

			if (options.body !== undefined) {
				body = JSON.stringify(options.body);
				contentType = 'application/json';
			}

			let response: RequestUrlResponse;
			try {
				response = await this.transport({
					url,
					method,
					headers,
					body,
					contentType,
					throw: false,
				});
			} catch (error) {
				const rawMsg = error instanceof Error ? error.message : String(error);
				const safeMsg = scrubSecretsFromText(rawMsg, this.token);
				if (isIdempotentRead && attempt < this.maxRetries) {
					attempt += 1;
					await this.sleep(300 * attempt);
					continue;
				}
				throw new ForgeHttpError(0, normalizedPath, `Network error on ${method} ${normalizedPath}: ${safeMsg}`);
			}

			const shouldRetryStatus = isIdempotentRead
				? RETRYABLE_GET_STATUSES.has(response.status)
				: response.status === 429;
			if (shouldRetryStatus && attempt < this.maxRetries) {
				const retryAfter = getHeaderCaseInsensitive(response.headers, 'retry-after');
				const delaySeconds = retryAfter ? Number.parseInt(retryAfter, 10) : 0;
				const waitMs =
					Number.isFinite(delaySeconds) && delaySeconds > 0
						? Math.min(delaySeconds * 1000, 5000)
						: 400 * (attempt + 1);
				attempt += 1;
				await this.sleep(waitMs);
				continue;
			}

			const ok = (response.status >= 200 && response.status < 300) || allowStatuses.has(response.status);
			const rateLimit = ok ? null : describeRateLimit(response);
			if (rateLimit !== null) {
				throw new ForgeHttpError(response.status, normalizedPath, rateLimit, true);
			}
			if (!ok) {
				// Scrub full body before slicing so a token straddling index 300 cannot leak its prefix.
				const scrubbedFull = scrubSecretsFromText(response.text || '', this.token);
				const bodyPreview = scrubbedFull.slice(0, 300);
				throw new ForgeHttpError(
					response.status,
					normalizedPath,
					`HTTP ${response.status} on ${method} ${normalizedPath}${bodyPreview ? `: ${bodyPreview}` : ''}`,
				);
			}

			if (options.acceptRaw) {
				return {
					status: response.status,
					headers: response.headers,
					json: undefined as T,
					text: '',
					arrayBuffer: response.arrayBuffer,
				};
			}

			const rawText = response.text || '';
			let parsedJson: T = undefined as T;
			if (rawText.trim().length > 0) {
				try {
					parsedJson = JSON.parse(rawText) as T;
				} catch {
					const scrubbedPreview = scrubSecretsFromText(rawText, this.token).slice(0, 200);
					throw new ForgeHttpError(
						response.status,
						normalizedPath,
						`Expected JSON response on ${method} ${normalizedPath} but received invalid payload: ${scrubbedPreview}`,
					);
				}
			}

			return {
				status: response.status,
				headers: response.headers,
				json: parsedJson,
				text: rawText,
				arrayBuffer: response.arrayBuffer,
			};
		}

		throw new ForgeHttpError(0, normalizedPath, `Exhausted retries on ${method} ${normalizedPath}`);
	}
}
