import type { ToolImageRef } from '@clowdy/protocol';

type Preview = { blob: Blob; dimensions?: ToolImageRef['dimensions']; expiresAt: number };

const MAX_ENTRIES = 32;
const MAX_BYTES = 32 * 1024 * 1024;
const FRESH_FOR_MS = 5 * 60_000;
const scopes = new WeakMap<object, number>();
const cache = new Map<string, Preview>();
let nextScope = 0;

function cacheKey(transport: object, key: string): string {
    let scope = scopes.get(transport);
    if (scope === undefined) {
        scope = ++nextScope;
        scopes.set(transport, scope);
    }
    return `${scope}:${key}`;
}

/** Keep bytes by authenticated transport. Each view owns its URL and may keep it alive in a lightbox. */
export function cachedToolPreview(transport: object, key: string): Preview | undefined {
    const id = cacheKey(transport, key);
    const preview = cache.get(id);
    if (!preview) return undefined;

    cache.delete(id);
    if (preview.expiresAt <= Date.now()) return undefined;

    cache.set(id, preview);
    return preview;
}

export function cacheToolPreview(transport: object, key: string, blob: Blob): Preview {
    const id = cacheKey(transport, key);
    const existing = cache.get(id);
    if (existing?.blob === blob && existing.expiresAt > Date.now()) return existing;

    const now = Date.now();
    const preview = { blob, expiresAt: now + FRESH_FOR_MS };
    cache.delete(id);
    cache.set(id, preview);

    let bytes = 0;
    for (const [id, entry] of cache) {
        if (entry.expiresAt <= now) cache.delete(id);
        else bytes += entry.blob.size;
    }
    for (const [id, entry] of cache) {
        if (cache.size <= MAX_ENTRIES && bytes <= MAX_BYTES) break;
        cache.delete(id);
        bytes -= entry.blob.size;
    }
    return preview;
}

export function discardToolPreview(transport: object, key: string, preview: Preview | undefined): void {
    const id = cacheKey(transport, key);
    if (cache.get(id) === preview) cache.delete(id);
}
