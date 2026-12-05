import type { WebContents } from 'electron';

export interface ControlledPageCallbacks {
    popup: (url: string) => void;
    download: (filename: string) => void;
    beforeUnload: () => boolean;
}

export const controlledPages = new WeakMap<WebContents, ControlledPageCallbacks>();

/** Route native page events to the current agent lease, if one exists. */
export function registerControlledPage(contents: WebContents, callbacks: ControlledPageCallbacks): () => void {
    controlledPages.set(contents, callbacks);
    return () => {
        if (controlledPages.get(contents) === callbacks) controlledPages.delete(contents);
    };
}
