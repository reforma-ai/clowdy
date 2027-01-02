import { keyOf } from '@clowdy/app/features/backends/sharedSpaceDirectory';
import { reaction } from 'mobx';

import { ClowdyNative } from './clowdyNative';

import type { RootStore } from '@clowdy/app/stores';
import type { Project } from '@clowdy/protocol';
import type { ClowdyNativePlugin } from './clowdyNative';

/** Crisp at 40-48 dp circular notification avatars on 3x-4x mobile screens. */
export const SPACE_ICON_SIZE = 128;
/** Keeps native IPC payloads and cached files small (~135 KB binary cap). */
export const MAX_SPACE_ICON_BASE64_LENGTH = 180_000;
/** Matches native `SpaceNotificationIcons.MAX_KEYS_PER_CALL` on Android and iOS. */
export const MAX_SPACE_ICON_KEYS_PER_CALL = 50;
/** Strictly below native `MAX_CACHED_FILES` (500) so JS never treats an evicted file as still cached. */
const MAX_TRACKED_SYNCED_KEYS = 400;

const IMAGE_LOAD_TIMEOUT_MS = 1500;
const PLATE_BACKGROUND = '#F8F7F5';
const PERSONAL_BACKGROUND = '#E8E5E0';
const GLYPH_COLOR = '#26212A';
/** Exact silhouette from `packages/icons/src/14/home-filled.svg` (14x14 viewBox). */
const HOME_ICON_PATH =
    'M4.87874 2.12151C6.05027 0.949976 7.94924 0.949976 9.12078 2.12151L13.4136 6.41433C13.7886 6.78938 13.9995 7.29797 13.9995 7.82834V12.0001C13.9992 13.1044 13.104 14 11.9996 14H8.99969V11.0001C8.99969 9.89557 8.10429 9.00017 6.99976 9.00017C5.89522 9.00017 4.99983 9.89557 4.99983 11.0001V14H1.99993C0.895562 14 0.000263236 13.1044 0 12.0001V7.82834C0 7.29797 0.210915 6.78938 0.585917 6.41433L4.87874 2.12151Z';

export type SpaceIconSpec =
    | { kind: 'image'; src: string }
    | { kind: 'personal' }
    | { kind: 'initial'; hue: number; initial: string };

export interface SpaceBindingLike {
    machineId?: string;
    project: Pick<Project, 'id'>;
}

/** Shared key contract with Android `SpaceNotificationIcons` and iOS `SpaceNotificationIcons`. */
export function spaceIconCacheKey(machineId: string | undefined, projectId: string): string {
    return `${machineId ?? ''}\0${projectId}`;
}

/** Every `(machineId, projectId)` and fallback key a notification for this Space can carry. */
export function spaceIconCacheKeys(project: Pick<Project, 'id'>, bindings: readonly SpaceBindingLike[]): string[] {
    const keys = new Set<string>();
    for (const binding of bindings) {
        if (binding.machineId) keys.add(spaceIconCacheKey(binding.machineId, binding.project.id));
        keys.add(spaceIconCacheKey(undefined, binding.project.id));
    }
    keys.add(spaceIconCacheKey(undefined, project.id));
    return [...keys];
}

/** Matches `ProjectIcon.tsx` hue hashing exactly. */
export function spaceIconHue(name: string, sharedBackendId?: string): number {
    const trimmed = name.trim();
    const colorKey = sharedBackendId ? `${trimmed}:${sharedBackendId}` : trimmed;
    let hash = 0;
    for (const char of colorKey) hash = (Math.imul(hash, 31) + char.codePointAt(0)!) >>> 0;
    return hash % 360;
}

export function spaceIconInitial(name: string): string {
    return Array.from(name.trim())[0]?.toLocaleUpperCase() || '?';
}

function signatureOf(spec: SpaceIconSpec): string {
    if (spec.kind === 'image') return `img:${spec.src}`;
    if (spec.kind === 'personal') return 'personal';
    return `initial:${spec.hue}:${spec.initial}`;
}

function clipCircle(ctx: CanvasRenderingContext2D, size: number): void {
    ctx.beginPath();
    ctx.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2);
    ctx.closePath();
    ctx.clip();
}

function hasTransparentCorners(img: HTMLImageElement): boolean {
    try {
        const probe = document.createElement('canvas');
        probe.width = 16;
        probe.height = 16;
        const ctx = probe.getContext('2d');
        if (!ctx) return true;
        ctx.drawImage(img, 0, 0, 16, 16);
        const data = ctx.getImageData(0, 0, 16, 16).data;
        const corners = [0, 15, 15 * 16, 15 * 16 + 15];
        return corners.some(pixel => (data[pixel * 4 + 3] ?? 255) < 240);
    } catch {
        return true;
    }
}

function encodeCanvasPng(canvas: HTMLCanvasElement): string | undefined {
    try {
        const dataUrl = canvas.toDataURL('image/png');
        const prefix = 'data:image/png;base64,';
        if (!dataUrl.startsWith(prefix)) return undefined;
        const base64 = dataUrl.slice(prefix.length);
        return base64.length > 0 && base64.length <= MAX_SPACE_ICON_BASE64_LENGTH ? base64 : undefined;
    } catch {
        return undefined;
    }
}

function loadImage(src: string): Promise<HTMLImageElement | undefined> {
    return new Promise(resolve => {
        if (typeof Image === 'undefined') {
            resolve(undefined);
            return;
        }
        const img = new Image();
        let settled = false;
        const finish = (value: HTMLImageElement | undefined) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
        };
        const timer = setTimeout(() => finish(undefined), IMAGE_LOAD_TIMEOUT_MS);
        img.onload = () => finish(img);
        img.onerror = () => finish(undefined);
        img.src = src;
    });
}

function drawHomeGlyph(ctx: CanvasRenderingContext2D, size: number): void {
    const glyphSize = size * 0.48;
    const offset = (size - glyphSize) / 2;
    const scale = glyphSize / 14;
    ctx.save();
    ctx.translate(offset, offset);
    ctx.scale(scale, scale);
    ctx.fillStyle = GLYPH_COLOR;
    if (typeof Path2D !== 'undefined') {
        ctx.fill(new Path2D(HOME_ICON_PATH));
    } else {
        ctx.beginPath();
        ctx.moveTo(7, 1.4);
        ctx.lineTo(13.6, 7.6);
        ctx.lineTo(13.6, 13.6);
        ctx.lineTo(9, 13.6);
        ctx.lineTo(9, 9.5);
        ctx.lineTo(5, 9.5);
        ctx.lineTo(5, 13.6);
        ctx.lineTo(0.4, 13.6);
        ctx.lineTo(0.4, 7.6);
        ctx.closePath();
        ctx.fill();
    }
    ctx.restore();
}

/** Rasterizes a Space icon to a circular 128x128 PNG (base64 without data URL prefix). */
export async function renderSpaceIconPngBase64(spec: SpaceIconSpec): Promise<string | undefined> {
    if (typeof document === 'undefined') return undefined;
    const canvas = document.createElement('canvas');
    canvas.width = SPACE_ICON_SIZE;
    canvas.height = SPACE_ICON_SIZE;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;

    if (spec.kind === 'image') {
        const img = await loadImage(spec.src);
        const iw = img ? img.naturalWidth || img.width : 0;
        const ih = img ? img.naturalHeight || img.height : 0;
        if (!img || !iw || !ih) return undefined;

        ctx.save();
        clipCircle(ctx, SPACE_ICON_SIZE);
        const transparent = hasTransparentCorners(img);
        if (transparent) {
            ctx.fillStyle = PLATE_BACKGROUND;
            ctx.fillRect(0, 0, SPACE_ICON_SIZE, SPACE_ICON_SIZE);
            const inner = SPACE_ICON_SIZE * 0.68;
            const scale = Math.min(inner / iw, inner / ih);
            const dw = iw * scale;
            const dh = ih * scale;
            ctx.drawImage(img, (SPACE_ICON_SIZE - dw) / 2, (SPACE_ICON_SIZE - dh) / 2, dw, dh);
        } else {
            const scale = Math.max(SPACE_ICON_SIZE / iw, SPACE_ICON_SIZE / ih);
            const dw = iw * scale;
            const dh = ih * scale;
            ctx.drawImage(img, (SPACE_ICON_SIZE - dw) / 2, (SPACE_ICON_SIZE - dh) / 2, dw, dh);
        }
        ctx.restore();
        return encodeCanvasPng(canvas);
    }

    ctx.save();
    clipCircle(ctx, SPACE_ICON_SIZE);
    if (spec.kind === 'personal') {
        ctx.fillStyle = PERSONAL_BACKGROUND;
        ctx.fillRect(0, 0, SPACE_ICON_SIZE, SPACE_ICON_SIZE);
        drawHomeGlyph(ctx, SPACE_ICON_SIZE);
    } else {
        ctx.fillStyle = `hsl(${spec.hue} 52% 78%)`;
        ctx.fillRect(0, 0, SPACE_ICON_SIZE, SPACE_ICON_SIZE);
        ctx.fillStyle = GLYPH_COLOR;
        ctx.font = '600 58px -apple-system, BlinkMacSystemFont, "Roboto", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(spec.initial, SPACE_ICON_SIZE / 2, SPACE_ICON_SIZE / 2 + 2);
    }
    ctx.restore();
    return encodeCanvasPng(canvas);
}

interface SyncItem {
    keys: string[];
    spec: SpaceIconSpec;
    signature: string;
}

export interface SyncSpaceIconsOptions {
    native?: Pick<ClowdyNativePlugin, 'cacheSpaceIcon'>;
    render?: (spec: SpaceIconSpec) => Promise<string | undefined>;
}

/**
 * Eagerly loads and caches every Space's notification avatar PNG in native app storage.
 * Keeps cached files across transient disconnects so background pushes never lose icons while a machine sleeps.
 */
export function syncMobileSpaceIcons(root: RootStore, options: SyncSpaceIconsOptions = {}): () => void {
    const native = options.native ?? ClowdyNative;
    const render = options.render ?? renderSpaceIconPngBase64;
    if (!root.allNavigationProjects || !root.projectIcons) return () => undefined;

    let disposed = false;
    let flushing = false;
    let dirty = false;
    const desired = new Map<string, { spec: SpaceIconSpec; signature: string }>();
    const syncedSignature = new Map<string, string>();
    const renderedCache = new Map<string, string>();

    const recordSynced = (key: string, signature: string) => {
        syncedSignature.delete(key);
        syncedSignature.set(key, signature);
        while (syncedSignature.size > MAX_TRACKED_SYNCED_KEYS) {
            const oldest = syncedSignature.keys().next().value;
            if (oldest === undefined) break;
            syncedSignature.delete(oldest);
        }
    };

    const flush = async () => {
        if (flushing || disposed) return;
        flushing = true;
        try {
            while (!disposed && dirty) {
                dirty = false;
                const bySignature = new Map<string, { spec: SpaceIconSpec; keys: string[] }>();
                for (const [key, target] of desired) {
                    if (syncedSignature.get(key) === target.signature) continue;
                    const existing = bySignature.get(target.signature);
                    if (existing) existing.keys.push(key);
                    else bySignature.set(target.signature, { spec: target.spec, keys: [key] });
                }

                for (const [signature, entry] of bySignature) {
                    if (disposed) return;
                    let pngBase64 = renderedCache.get(signature);
                    if (!pngBase64) {
                        pngBase64 = await render(entry.spec);
                        if (pngBase64) {
                            if (renderedCache.size >= 100) {
                                const oldest = renderedCache.keys().next().value;
                                if (oldest !== undefined) renderedCache.delete(oldest);
                            }
                            renderedCache.set(signature, pngBase64);
                        }
                    }
                    if (disposed || !pngBase64) continue;

                    for (let offset = 0; offset < entry.keys.length; offset += MAX_SPACE_ICON_KEYS_PER_CALL) {
                        if (disposed) return;
                        const chunk = entry.keys
                            .slice(offset, offset + MAX_SPACE_ICON_KEYS_PER_CALL)
                            .filter(key => desired.get(key)?.signature === signature);
                        if (chunk.length === 0) continue;
                        try {
                            await native.cacheSpaceIcon({ keys: chunk, pngBase64 });
                            if (disposed) return;
                            for (const key of chunk) recordSynced(key, signature);
                        } catch {
                            // Older shells without `cacheSpaceIcon` or transient I/O errors stay silent.
                        }
                    }
                }
            }
        } finally {
            flushing = false;
            if (!disposed && dirty) void flush();
        }
    };

    const stop = reaction(
        () => {
            const projects = root.allNavigationProjects ?? [];
            const sharedByKey = new Map(
                (root.allSharedSpaces ?? []).map(choice => [keyOf(choice), choice.connection.backendId])
            );
            const items: SyncItem[] = [];
            const loads: (() => void)[] = [];

            for (const project of projects) {
                const icons = root.projectIcons;
                const folder = project.folders[0]?.path;
                const externalKey = icons.externalCacheKey?.(project);
                if (folder && icons.wantsFound?.(project) && icons.foundIcon?.(project) === undefined) {
                    loads.push(() => void icons.load(project.id, folder));
                } else if (externalKey && icons.foundIcon?.(project) === undefined) {
                    loads.push(() => void icons.loadExternal?.(project.id, externalKey));
                }

                const bindings = root.projectBindings?.(project.id) ?? [];
                const keys = spaceIconCacheKeys(project, bindings);
                const src = icons.src(project);
                const spec: SpaceIconSpec = src
                    ? { kind: 'image', src }
                    : project.personal
                      ? { kind: 'personal' }
                      : {
                            kind: 'initial',
                            hue: spaceIconHue(project.name, sharedByKey.get(project.id) ?? undefined),
                            initial: spaceIconInitial(project.name),
                        };
                items.push({ keys, spec, signature: signatureOf(spec) });
            }
            return { items, loads };
        },
        ({ items, loads }) => {
            for (const load of loads) load();
            for (const item of items) {
                for (const key of item.keys) {
                    desired.set(key, { spec: item.spec, signature: item.signature });
                }
            }
            dirty = true;
            void flush();
        },
        { fireImmediately: true, delay: 100 }
    );

    return () => {
        disposed = true;
        stop();
    };
}
