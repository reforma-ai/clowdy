import { action, observable } from 'mobx';

import { MAX_PROJECT_ICON_DATA_URL_LENGTH } from '../../bridge/nativeActivity';

/** Sharp at the 16 pt the native lists draw it. */
const RASTERIZED_ICON_SIZE = 32;
const RASTERIZED_CACHE_LIMIT = 50;
/** Observable, so what is published again once a picture is ready. */
const rasterizedIconCache = observable.map<string, string>(undefined, { deep: false });
const failedIcons = new Set<string>();
const rasterizingIcons = new Map<string, Promise<string | undefined>>();

const rememberRasterizedIcon = action((src: string, dataUrl: string): void => {
    if (rasterizedIconCache.size >= RASTERIZED_CACHE_LIMIT) {
        const oldest = rasterizedIconCache.keys().next().value;
        if (oldest !== undefined) rasterizedIconCache.delete(oldest);
    }
    rasterizedIconCache.set(src, dataUrl);
});

/** Rasterizes a `blob:` or SVG project icon to a small PNG data URL for the native notch and Dynamic Island. */
export function rasterizeProjectIcon(src: string): Promise<string | undefined> {
    const existing = rasterizingIcons.get(src);
    if (existing) return existing;
    const promise = new Promise<string | undefined>(resolve => {
        if (typeof Image === 'undefined' || typeof document === 'undefined') {
            resolve(undefined);
            return;
        }
        const img = new Image();
        const finish = (value: string | undefined) => {
            clearTimeout(timer);
            rasterizingIcons.delete(src);
            if (value) rememberRasterizedIcon(src, value);
            else failedIcons.add(src);
            resolve(value);
        };
        // Who waits goes on without the picture; it is still kept when it arrives late.
        const timer = setTimeout(() => resolve(undefined), 250);
        img.onload = () => {
            try {
                const canvas = document.createElement('canvas');
                canvas.width = RASTERIZED_ICON_SIZE;
                canvas.height = RASTERIZED_ICON_SIZE;
                const ctx = canvas.getContext('2d');
                const iw = img.naturalWidth || img.width;
                const ih = img.naturalHeight || img.height;
                if (!ctx || !iw || !ih) {
                    finish(undefined);
                    return;
                }
                const scale = Math.min(RASTERIZED_ICON_SIZE / iw, RASTERIZED_ICON_SIZE / ih);
                const dw = iw * scale;
                const dh = ih * scale;
                ctx.drawImage(img, (RASTERIZED_ICON_SIZE - dw) / 2, (RASTERIZED_ICON_SIZE - dh) / 2, dw, dh);
                const dataUrl = canvas.toDataURL('image/png');
                finish(
                    dataUrl.startsWith('data:image/png;base64,') && dataUrl.length <= MAX_PROJECT_ICON_DATA_URL_LENGTH
                        ? dataUrl
                        : undefined
                );
            } catch {
                finish(undefined);
            }
        };
        img.onerror = () => finish(undefined);
        img.src = src;
    });
    rasterizingIcons.set(src, promise);
    return promise;
}

/** The picture when it is ready now. */
export function cachedProjectIconDataUrl(src: string | undefined): string | undefined {
    if (!src) return undefined;
    if (src.startsWith('data:image/png;base64,') && src.length <= MAX_PROJECT_ICON_DATA_URL_LENGTH) return src;
    return rasterizedIconCache.get(src);
}

/** The picture when it is ready; otherwise starts making it, and a MobX reaction that asked runs again when it is. */
export function observedProjectIconDataUrl(src: string | undefined): string | undefined {
    const ready = cachedProjectIconDataUrl(src);
    if (src && !ready && !failedIcons.has(src)) void rasterizeProjectIcon(src);
    return ready;
}
