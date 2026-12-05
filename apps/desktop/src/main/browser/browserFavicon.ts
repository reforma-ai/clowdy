import type { Session } from 'electron';

const MAX_FAVICON_BYTES = 512 * 1024;
const IMAGE_TYPES = new Set([
    'image/png',
    'image/jpeg',
    'image/gif',
    'image/webp',
    'image/svg+xml',
    'image/x-icon',
    'image/vnd.microsoft.icon',
]);

/** Fetch through the browser session, returning only a bounded image for the app's local-only CSP. */
export async function loadBrowserFavicon(
    session: Session,
    urls: string[],
    signal: AbortSignal
): Promise<string | undefined> {
    for (const value of urls) {
        const url = URL.parse(value);
        if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) continue;
        try {
            const response = await session.fetch(url.href, {
                credentials: 'omit',
                signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
            });
            const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
            if (!response.ok || !type || !IMAGE_TYPES.has(type) || !response.body) {
                void response.body?.cancel().catch(() => undefined);
                continue;
            }
            const reader = response.body.getReader();
            const parts: Uint8Array[] = [];
            let size = 0;
            while (true) {
                const result = await reader.read();
                if (result.done) break;
                size += result.value.length;
                if (size > MAX_FAVICON_BYTES) {
                    await reader.cancel();
                    break;
                }
                parts.push(result.value);
            }
            if (size > 0 && size <= MAX_FAVICON_BYTES) {
                return `data:${type};base64,${Buffer.concat(parts).toString('base64')}`;
            }
        } catch {
            if (signal.aborted) return undefined;
        }
    }
    return undefined;
}
