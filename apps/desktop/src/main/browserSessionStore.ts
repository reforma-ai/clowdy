import { randomUUID } from 'node:crypto';
import { lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { localFileUrl } from '../shared/browser';

/** Only encrypted, restorable web addresses (and files of this computer) and titles are kept across launches. */
export interface SavedBrowserSession {
    tabs: Array<{ url: string; title: string; interrupted?: boolean }>;
    selected: number;
}

export interface BrowserSessionCipher {
    isAsyncEncryptionAvailable: () => Promise<boolean>;
    encryptStringAsync: (value: string) => Promise<Buffer>;
    decryptStringAsync: (value: Buffer) => Promise<{ result: string }>;
}

const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_TABS = 2000;
const SAVE_DELAY_MS = 400;

/** Treat a damaged or edited state file as untrusted input. Object URLs do not survive a restart. */
export function parseSavedBrowserSession(value: unknown): SavedBrowserSession | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const record = value as Record<string, unknown>;
    if (
        record.version !== 1 ||
        !Array.isArray(record.tabs) ||
        record.tabs.length > MAX_TABS ||
        !Number.isSafeInteger(record.selected)
    )
        return undefined;
    const tabs: SavedBrowserSession['tabs'] = [];
    let selected = -1;
    for (const [index, candidate] of record.tabs.entries()) {
        if (!candidate || typeof candidate !== 'object') continue;
        const { url, title, interrupted } = candidate as Record<string, unknown>;
        if (typeof url !== 'string' || url.length > 8192 || typeof title !== 'string') continue;
        const parsed = URL.parse(url);
        const safe =
            url === 'about:blank' ||
            localFileUrl(url) !== null ||
            (parsed &&
                (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
                parsed.hostname &&
                !parsed.username &&
                !parsed.password);
        if (!safe) continue;
        if (index === record.selected) selected = tabs.length;
        tabs.push({ url, title: title.slice(0, 512), ...(interrupted === true && { interrupted: true }) });
    }
    return { tabs, selected: tabs.length === 0 ? -1 : selected < 0 ? 0 : selected };
}

/** One writer serializes atomic snapshots; no plaintext fallback is ever written. */
export class BrowserSessionStore {
    readonly #file: string;
    readonly #cipher: BrowserSessionCipher;
    readonly #onError: () => void;
    #pending: SavedBrowserSession | undefined;
    #timer: ReturnType<typeof setTimeout> | undefined;
    #writes: Promise<void> = Promise.resolve();
    #preservingExisting = false;
    #available = false;

    constructor(file: string, cipher: BrowserSessionCipher, onError: () => void = () => undefined) {
        this.#file = file;
        this.#cipher = cipher;
        this.#onError = onError;
    }

    get available(): boolean {
        return this.#available;
    }

    async refreshAvailability(): Promise<boolean> {
        try {
            this.#available = await this.#cipher.isAsyncEncryptionAvailable();
        } catch {
            this.#available = false;
        }
        return this.#available;
    }

    /** Do not overwrite a snapshot that could become readable again after an OS/keychain problem. */
    get preservingExisting(): boolean {
        return this.#preservingExisting;
    }

    async load(): Promise<SavedBrowserSession | undefined> {
        try {
            const info = await lstat(this.#file);
            if (!info.isFile() || info.size > MAX_FILE_BYTES || !(await this.refreshAvailability()))
                throw new Error('Session unavailable');
            const encrypted = await readFile(this.#file);
            const saved = parseSavedBrowserSession(
                JSON.parse((await this.#cipher.decryptStringAsync(encrypted)).result)
            );
            if (!saved) throw new Error('Invalid browser session');
            return saved;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
            this.#preservingExisting = true;
            this.#onError();
            return undefined;
        }
    }

    schedule(snapshot: SavedBrowserSession): void {
        const parsed = parseSavedBrowserSession({ version: 1, ...snapshot });
        if (!parsed) {
            this.#onError();
            return;
        }
        this.#pending = parsed;
        if (this.#timer) clearTimeout(this.#timer);
        this.#timer = setTimeout(() => {
            void this.flush().catch(() => undefined);
        }, SAVE_DELAY_MS);
    }

    flush(): Promise<void> {
        if (this.#timer) clearTimeout(this.#timer);
        this.#timer = undefined;
        const snapshot = this.#pending;
        this.#pending = undefined;
        if (snapshot) {
            this.#writes = this.#writes
                .catch(() => undefined)
                .then(async () => {
                    try {
                        if (this.#preservingExisting) throw new Error('Existing browser session could not be read');
                        if (!(await this.refreshAvailability())) throw new Error('Secure storage unavailable');
                        const encrypted = await this.#cipher.encryptStringAsync(
                            JSON.stringify({ version: 1, ...snapshot })
                        );
                        if (encrypted.length > MAX_FILE_BYTES) throw new Error('Browser session is too large');
                        const temporary = path.join(path.dirname(this.#file), `.browser-session-${randomUUID()}.tmp`);
                        try {
                            await writeFile(temporary, encrypted, { flag: 'wx', mode: 0o600 });
                            await rename(temporary, this.#file);
                        } finally {
                            await rm(temporary, { force: true });
                        }
                    } catch (error) {
                        this.#onError();
                        throw error;
                    }
                });
        }
        return this.#writes;
    }
}
