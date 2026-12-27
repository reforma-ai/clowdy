import { randomUUID } from 'node:crypto';
import { isTerminalRunStatus } from '@clowdy/protocol';

import { getItem } from '../db/items';
import { getRun } from '../db/runs';
import { prepareToolImages, replaceToolImages } from '../db/toolImages';
import { appendItem, updateItem } from '../domain/items';

import type { StreamItem, ToolImageData } from '@clowdy/protocol';
import type { Store } from '../store';

/** Start with only the model's title; page content is supplied later by the approved-result path. */
export function beginBrowserCall(
    store: Store,
    runId: string,
    title: string,
    code?: string,
    surface?: 'computer'
): StreamItem {
    return store.tx(() => {
        const run = getRun(store.db, runId);
        if (!run || isTerminalRunStatus(run.status)) throw new Error('Browser run is no longer active');
        return appendItem(store, runId, {
            kind: 'tool',
            toolCallId: randomUUID(),
            name: 'browser',
            input: { title, ...(code !== undefined && { code }), ...(surface !== undefined && { surface }) },
            state: 'running',
        });
    });
}

/** Only content checked by the browser approval boundary may be passed as an approved result. */
export function finishBrowserCall(
    store: Store,
    started: StreamItem,
    result:
        | {
              state: 'done';
              output?: string;
              screenshot?: ToolImageData;
              navigationUrl?: string;
              /** The title of the page that was opened, to name its card. */
              pageTitle?: string;
              /** The desktop tab the page was opened in, so its card can show that tab again while it is open. */
              tabId?: string;
              browserHost?: 'hosted';
              /** What the call did (`click`, `scroll`, ...), for the icon of its row. */
              operations?: string[];
              /** Whether a `computer_js` call stayed on native apps (`computer`) or touched the embedded browser (`browser`). */
              surface?: 'browser' | 'computer';
          }
        | {
              state: 'error';
              reason: 'denied' | 'cancelled' | 'timed_out' | 'paused' | 'failed';
              operations?: string[];
              surface?: 'browser' | 'computer';
          }
): StreamItem {
    const images =
        result.state === 'done' && result.screenshot !== undefined ? prepareToolImages([result.screenshot]) : undefined;
    if (result.state === 'done' && result.screenshot !== undefined && images === undefined)
        throw new Error('Invalid browser screenshot');
    if (result.state === 'done' && result.navigationUrl !== undefined) {
        const url = URL.parse(result.navigationUrl);
        if (
            !url ||
            !['http:', 'https:'].includes(url.protocol) ||
            url.username ||
            url.password ||
            url.href !== result.navigationUrl
        )
            throw new Error('Invalid browser navigation URL');
    }
    return store.tx(() => {
        const run = getRun(store.db, started.runId);
        if (!run || (result.state === 'done' && isTerminalRunStatus(run.status)))
            throw new Error('Browser run is no longer active');
        const current = getItem(store.db, started.runId, started.seq);
        if (
            !current ||
            current.id !== started.id ||
            current.body.kind !== 'tool' ||
            current.body.name !== 'browser' ||
            current.body.state !== 'running'
        )
            throw new Error('Browser call is no longer running');
        const input = current.body.input as { title: string; code?: string; surface?: 'computer' };
        const pageTitle =
            result.state === 'done' ? result.pageTitle?.replace(/\s+/g, ' ').trim().slice(0, 200) : undefined;
        const operations = result.operations?.slice(0, 10);
        const surface = result.surface === 'browser' ? undefined : (result.surface ?? input.surface);
        const tabId =
            result.state === 'done' && typeof result.tabId === 'string' && /^[\w-]{1,200}$/.test(result.tabId)
                ? result.tabId
                : undefined;
        if (images) replaceToolImages(store.db, current.id, images);
        return updateItem(store, current.runId, current.seq, {
            ...current.body,
            input: {
                title: input.title,
                ...(input.code !== undefined && { code: input.code }),
                ...(surface !== undefined && { surface }),
                ...(result.state === 'done' && result.navigationUrl && { url: result.navigationUrl }),
                ...(result.state === 'done' && result.navigationUrl && pageTitle && { pageTitle }),
                ...(result.state === 'done' && result.navigationUrl && tabId && { tabId }),
                ...(result.state === 'done' &&
                    result.navigationUrl &&
                    tabId &&
                    result.browserHost === 'hosted' && { browserHost: 'hosted' }),
                ...(operations?.length && { operations }),
            },
            state: result.state,
            ...(result.state === 'done' && result.output !== undefined && { output: result.output }),
            ...(result.state === 'error' && {
                error: {
                    denied: 'Site access was denied',
                    cancelled: surface === 'computer' ? 'Computer action was cancelled' : 'Browser call was cancelled',
                    timed_out: surface === 'computer' ? 'Computer action timed out' : 'Browser call timed out',
                    paused: 'Browser control was paused',
                    failed: surface === 'computer' ? 'Computer action failed' : 'Browser call failed',
                }[result.reason],
            }),
            ...(images !== undefined && { images: images.map(({ id, mimeType }) => ({ id, mimeType })) }),
        });
    });
}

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
