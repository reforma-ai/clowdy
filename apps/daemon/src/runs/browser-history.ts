import { prepareToolImages, replaceToolImages } from '../db/toolImages';
import { appendItem } from '../domain/items';

import type { StreamItem, ToolImageData } from '@clowdy/protocol';
import type { Store } from '../store';

/** A completed browser action. The run and action IDs must come from the daemon, not the desktop or agent input. */
export interface BrowserHistoryAction {
    runId: string;
    actionId: string;
    name: string;
    input: unknown;
    output?: string;
    error?: string;
    screenshot?: ToolImageData;
}

/** Persist the action and its validated capture together before announcing either to stream subscribers. */
export function recordBrowserAction(store: Store, action: BrowserHistoryAction): StreamItem {
    const images = action.screenshot === undefined ? undefined : prepareToolImages([action.screenshot]);
    if (action.screenshot !== undefined && images === undefined) throw new Error('Invalid browser screenshot');

    return store.tx(() => {
        const item = appendItem(store, action.runId, {
            kind: 'tool',
            toolCallId: action.actionId,
            name: action.name,
            input: action.input,
            state: action.error === undefined ? 'done' : 'error',
            ...(action.output !== undefined && { output: action.output }),
            ...(action.error !== undefined && { error: action.error }),
            ...(images !== undefined && { images: images.map(({ id, mimeType }) => ({ id, mimeType })) }),
        });
        if (images) replaceToolImages(store.db, item.id, images);
        return item;
    });
}
