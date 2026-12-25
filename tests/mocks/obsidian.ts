export function arrayBufferToBase64(buffer: ArrayBuffer): string {
	return Buffer.from(new Uint8Array(buffer)).toString('base64');
}

export function base64ToArrayBuffer(base64: string): ArrayBuffer {
	const buf = Buffer.from(base64, 'base64');
	const out = new Uint8Array(buf.byteLength);
	out.set(buf);
	return out.buffer;
}

export function normalizePath(path: string): string {
	return path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/');
}

export const Platform = {
	isMobile: false,
	isDesktop: true,
};

let currentMockLanguage = 'en';

export function __setMockLanguage(lang: string): void {
	currentMockLanguage = lang;
}

export function getLanguage(): string {
	return currentMockLanguage;
}

export interface RequestUrlParam {
	url: string;
	method?: string;
	contentType?: string;
	body?: string | ArrayBuffer;
	headers?: Record<string, string>;
	throw?: boolean;
}

export interface RequestUrlResponse {
	status: number;
	headers: Record<string, string>;
	arrayBuffer: ArrayBuffer;
	json: unknown;
	text: string;
}

type MockRequestHandler = (param: RequestUrlParam) => Promise<RequestUrlResponse>;
let mockRequestHandler: MockRequestHandler | null = null;

export function __setMockRequestUrl(handler: MockRequestHandler | null): void {
	mockRequestHandler = handler;
}

export async function requestUrl(param: RequestUrlParam | string): Promise<RequestUrlResponse> {
	const normalized: RequestUrlParam = typeof param === 'string' ? { url: param } : param;
	if (!mockRequestHandler) {
		throw new Error(`No mock requestUrl handler registered for ${normalized.url}`);
	}
	return mockRequestHandler(normalized);
}

export class Notice {
	message: string;
	timeout?: number;
	constructor(message: string, timeout?: number) {
		this.message = message;
		this.timeout = timeout;
	}
}

export class TAbstractFile {
	path: string;
	name: string;
	parent: TFolder | null = null;
	constructor(path: string) {
		this.path = normalizePath(path);
		const parts = this.path.split('/');
		this.name = parts[parts.length - 1] ?? '';
	}
}

export class TFile extends TAbstractFile {
	extension: string;
	basename: string;
	stat = { ctime: 0, mtime: 0, size: 0 };
	constructor(path: string) {
		super(path);
		const dot = this.name.lastIndexOf('.');
		this.extension = dot === -1 ? '' : this.name.slice(dot + 1);
		this.basename = dot === -1 ? this.name : this.name.slice(0, dot);
	}
}

export class TFolder extends TAbstractFile {
	children: TAbstractFile[] = [];
	isRoot(): boolean {
		return this.path === '';
	}
}

export class Plugin {}
export class PluginSettingTab {
	app: unknown;
	plugin: unknown;
	constructor(app: unknown, plugin: unknown) {
		this.app = app;
		this.plugin = plugin;
	}
	update(): void {
		// no-op in mock
	}
}
export class ItemView {
	leaf: unknown;
	contentEl: unknown;
	constructor(leaf: unknown) {
		this.leaf = leaf;
		this.contentEl = {};
	}
}
export class Modal {
	app: unknown;
	contentEl: unknown;
	modalEl: unknown;
	constructor(app: unknown) {
		this.app = app;
		this.contentEl = {};
		this.modalEl = {};
		// Obsidian 1.16 sets these undocumented fields. A getter of the same name in a dialog makes this throw.
		Object.entries({
			shouldRestoreSelection: true, selection: null, win: null, shouldAnimateOpen: true, isOpen: false,
			hasInitialInputFocus: true, dimBackground: true, bgOpacity: '0.85', isAnimated: false, scope: {},
			containerEl: {}, bgEl: {}, headerEl: {}, titleEl: {},
		}).forEach(([name, value]) => {
			(this as unknown as Record<string, unknown>)[name] = value;
		});
	}
	open(): void {
		// no-op
	}
	close(): void {
		// no-op
	}
}
export class Setting {
	constructor(_containerEl: unknown) {
		// no-op
	}
	setName(_name: string): this {
		return this;
	}
	setDesc(_desc: string): this {
		return this;
	}
	setHeading(): this {
		return this;
	}
	addText(_cb: (text: unknown) => unknown): this {
		return this;
	}
	addToggle(_cb: (toggle: unknown) => unknown): this {
		return this;
	}
	addDropdown(_cb: (dropdown: unknown) => unknown): this {
		return this;
	}
	addButton(_cb: (btn: unknown) => unknown): this {
		return this;
	}
}
export function setIcon(_el: unknown, _iconId: string): void {
	// no-op
}
export function addIcon(_iconId: string, _svgContent: string): void {
	// no-op
}
