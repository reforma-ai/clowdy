import type { BrowserState } from '../../../shared/browser';

export const isProtectedPreview = (value: string): boolean => {
    try {
        return /^clowdy-preview-[a-f0-9]{64}\.localhost$/.test(new URL(value).hostname);
    } catch {
        return false;
    }
};

/** Window tabs are shared; only the selected workspace's registered preview may appear as its page */
export function workspaceBrowserState(state: BrowserState, routed: boolean, origin?: string): BrowserState {
    const tabs = state.tabs.filter(tab => {
        if (!routed) return !isProtectedPreview(tab.url);
        try {
            return !!origin && new URL(tab.url).origin === origin;
        } catch {
            return false;
        }
    });
    return { ...state, tabs, selectedId: tabs.some(tab => tab.id === state.selectedId) ? state.selectedId : null };
}
