import { createHash } from 'node:crypto';

import { invalid } from '../errors';

const MAX_EMAIL_LENGTH = 320;
const MAX_AVATAR_BYTES = 256 * 1024;
const AVATAR_TIMEOUT_MS = 4000;
const MAX_CACHE_ENTRIES = 500;
const HIT_TTL_MS = 60 * 60 * 1000;
const MISS_TTL_MS = 15 * 60 * 1000;
const TRANSIENT_ERROR_TTL_MS = 15 * 1000;

const ALLOWED_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const GITHUB_ID_NOREPLY = /^(\d+)\+[^@]+@users\.noreply\.github\.com$/i;
const GITHUB_LOGIN_NOREPLY = /^([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)@users\.noreply\.github\.com$/i;

export interface GitAvatarResult {
    bytes: Uint8Array;
    contentType: string;
}

type CacheEntry = { ok: true; value: GitAvatarResult; expiresAt: number } | { ok: false; expiresAt: number };

/**
 * Resolve a commit author/co-author email to an upstream avatar URL.
 * Uses the official GitHub avatar for `noreply@clowdy.app`, GitHub avatars for noreply addresses,
 * and SHA-256 Gravatar URLs otherwise.
 */
export function avatarUrlForEmail(email: string): string {
    const trimmed = email.trim();
    if (trimmed === '' || trimmed.length > MAX_EMAIL_LENGTH || !trimmed.includes('@')) {
        throw invalid('Invalid avatar email');
    }
    const lower = trimmed.toLowerCase();
    if (lower === 'noreply@clowdy.app') return 'https://github.com/clowdy-app.png?size=64';

    const idMatch = GITHUB_ID_NOREPLY.exec(lower);
    if (idMatch?.[1]) {
        return `https://avatars.githubusercontent.com/u/${idMatch[1]}?s=64`;
    }

    const loginMatch = GITHUB_LOGIN_NOREPLY.exec(lower);
    if (loginMatch?.[1]) {
        return `https://github.com/${encodeURIComponent(loginMatch[1])}.png?size=64`;
    }

    const hash = createHash('sha256').update(lower).digest('hex');
    return `https://gravatar.com/avatar/${hash}?s=64&d=404`;
}

export class GitAvatarCache {
    readonly #cache = new Map<string, CacheEntry>();
    readonly #inflight = new Map<string, Promise<GitAvatarResult | undefined>>();
    readonly #fetch: typeof fetch;
    readonly #now: () => number;

    constructor(options: { fetch?: typeof fetch; now?: () => number } = {}) {
        this.#fetch = options.fetch ?? globalThis.fetch;
        this.#now = options.now ?? Date.now;
    }

    async get(email: string): Promise<GitAvatarResult | undefined> {
        const url = avatarUrlForEmail(email);

        const now = this.#now();
        const cached = this.#cache.get(url);
        if (cached) {
            if (cached.expiresAt > now) {
                // Refresh insertion order for LRU eviction.
                this.#cache.delete(url);
                this.#cache.set(url, cached);
                return cached.ok ? cached.value : undefined;
            }
            this.#cache.delete(url);
        }

        const pending = this.#inflight.get(url);
        if (pending) return pending;

        const load = this.#load(url).finally(() => {
            this.#inflight.delete(url);
        });
        this.#inflight.set(url, load);
        return load;
    }

    async #load(url: string): Promise<GitAvatarResult | undefined> {
        let result: GitAvatarResult | undefined;
        let transient = false;
        try {
            const response = await this.#fetch(url, {
                signal: AbortSignal.timeout(AVATAR_TIMEOUT_MS),
                headers: { accept: 'image/png,image/jpeg,image/webp,image/gif' },
            });
            if (response.ok) {
                const rawType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
                if (ALLOWED_TYPES.has(rawType)) {
                    const bytes = await readCappedBody(response, MAX_AVATAR_BYTES);
                    if (bytes && bytes.byteLength > 0) {
                        result = { bytes, contentType: rawType };
                    }
                } else {
                    await response.body?.cancel().catch(() => undefined);
                }
            } else {
                await response.body?.cancel().catch(() => undefined);
                transient = response.status === 429 || response.status >= 500;
            }
        } catch {
            result = undefined;
            transient = true;
        }

        const now = this.#now();
        const ttl = result ? HIT_TTL_MS : transient ? TRANSIENT_ERROR_TTL_MS : MISS_TTL_MS;
        this.#store(
            url,
            result ? { ok: true, value: result, expiresAt: now + ttl } : { ok: false, expiresAt: now + ttl }
        );
        return result;
    }

    #store(url: string, entry: CacheEntry): void {
        this.#cache.delete(url);
        this.#cache.set(url, entry);
        while (this.#cache.size > MAX_CACHE_ENTRIES) {
            const oldest = this.#cache.keys().next().value;
            if (oldest === undefined) break;
            this.#cache.delete(oldest);
        }
    }
}

async function readCappedBody(response: Response, maxBytes: number): Promise<Uint8Array | undefined> {
    const headerLength = response.headers.get('content-length');
    if (headerLength !== null) {
        const parsed = Number(headerLength);
        if (Number.isFinite(parsed) && parsed > maxBytes) {
            await response.body?.cancel().catch(() => undefined);
            return undefined;
        }
    }

    if (!response.body) {
        const bytes = new Uint8Array(await response.arrayBuffer());
        return bytes.byteLength <= maxBytes ? bytes : undefined;
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel().catch(() => undefined);
                return undefined;
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }

    const combined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return combined;
}
