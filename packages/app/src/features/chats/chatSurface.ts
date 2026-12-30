import type { RootStore } from '../../stores';

export type SurfaceScope = 'main' | 'side';

const surfaces = new WeakMap<RootStore, Partial<Record<SurfaceScope, string>>>();

/** Reads the last viewed surface recorded for this store and scope, or `undefined` on initial load. */
export function lastViewedSurface(root: RootStore, scope: SurfaceScope = 'main'): string | undefined {
    return surfaces.get(root)?.[scope];
}

/** Records the surface currently shown to the user so switching into a chat can be distinguished from initial load. */
export function recordViewedSurface(root: RootStore, surface: string, scope: SurfaceScope = 'main'): void {
    const entry = surfaces.get(root);
    if (entry) {
        entry[scope] = surface;
    } else {
        surfaces.set(root, { [scope]: surface });
    }
}
