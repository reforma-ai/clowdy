import { useSyncExternalStore } from 'react';

// The same draft can outlive its mounted composer when switching chats.
const collapsedDrafts = new Set<string>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

export function useComposerCollapsed(key: string): boolean {
    return useSyncExternalStore(subscribe, () => collapsedDrafts.has(key));
}

export function setComposerCollapsed(key: string, collapsed: boolean): void {
    if (collapsedDrafts.has(key) === collapsed) return;
    if (collapsed) collapsedDrafts.add(key);
    else collapsedDrafts.delete(key);
    for (const listener of listeners) listener();
}
