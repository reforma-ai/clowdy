const retiredListeners = new Set<(origin: string) => void>();

export function onPreviewOriginRetired(listener: (origin: string) => void): () => void {
    retiredListeners.add(listener);
    return () => {
        retiredListeners.delete(listener);
    };
}

const activePreviewOrigins = new Set<string>();

export function setPreviewOriginActive(origin: string, active: boolean): void {
    if (active) activePreviewOrigins.add(origin);
    else if (activePreviewOrigins.delete(origin)) {
        for (const listener of retiredListeners) {
            try {
                listener(origin);
            } catch {
                /* A failed native-tab cleanup must not keep the transport alive */
            }
        }
    }
}

/** Dedicated preview origins are capabilities, never a URL supplied by a remote page. */
export function previewOrigin(value: string): string | undefined {
    try {
        const url = new URL(value);
        if (url.protocol === 'http:' && /^clowdy-preview-[a-f0-9]{64}\.localhost$/.test(url.hostname) && url.port)
            return url.origin;
    } catch {
        /* Invalid browser address */
    }
    return undefined;
}

export function blocksPreviewRequest(origin: string | undefined, value: string): boolean {
    if (!origin) return false;
    if (!activePreviewOrigins.has(origin)) return true;
    try {
        return new URL(value).origin !== origin;
    } catch {
        return true;
    }
}
