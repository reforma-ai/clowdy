import { isUnknownRequest } from '../../daemon/transport';
import { samePage } from './hostedViewer';

import type { HostedBrowserReply, HostedBrowserRequest } from '@clowdy/protocol';
import type { HostedClick, HostedPageCommand, HostedPageInfo, HostedViewer, HostedViewerEvents } from './hostedViewer';

type Action = HostedPageCommand | HostedClick | { action: 'frame' };

const FRAME_INTERVAL_MS = 350;

function boundedScroll(delta: number): number {
    return Math.max(-1000, Math.min(1000, delta));
}

function changesPage(action: Action): action is HostedPageCommand {
    return action.action !== 'frame' && action.action !== 'click' && action.action !== 'scroll';
}

/** For a device that has no stream: one request at a time, with bounded ordered input while a picture is on its way. */
export function createHostedPollViewer(
    request: (action: HostedBrowserRequest, signal?: AbortSignal) => Promise<HostedBrowserReply>,
    events: HostedViewerEvents
): HostedViewer {
    const sessionId = crypto.randomUUID();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let queued: Action[] = [];
    let busy = false;
    let changing = false;
    let started = false;
    let viewing = false;
    let pageUrl: string | undefined;
    let image: HTMLImageElement | null = null;
    let jpeg: string | undefined;
    let page: HostedPageInfo | undefined;

    const paint = () => {
        if (image && jpeg !== undefined) image.src = `data:image/jpeg;base64,${jpeg}`;
    };

    function show({ jpeg: data, ...next }: NonNullable<HostedBrowserReply['frame']>): void {
        jpeg = data;
        paint();
        if (!samePage(page, next)) {
            page = next;
            events.onPage(next);
        }
        events.onSettled();
    }

    async function run(action: Action): Promise<void> {
        clearTimeout(timer);
        busy = true;
        changing = changesPage(action);
        started = true;
        try {
            const { frame } = await request({ ...action, sessionId }, controller.signal);
            // Input queued for a page that navigated away is not for this one.
            if (frame && pageUrl !== undefined && frame.url !== pageUrl) queued = queued.filter(changesPage);
            if (frame) pageUrl = frame.url;
            viewing = true;
            if (frame && !controller.signal.aborted && !queued.some(changesPage)) show(frame);
        } catch (error) {
            queued = queued.filter(changesPage);
            // An older relay can refuse a toolbar command even when the device sends the new frame metadata.
            if (action.action !== 'open' && changesPage(action) && isUnknownRequest(error)) {
                if (!controller.signal.aborted) events.onToolbarUnavailable?.();
            } else {
                viewing = false;
                if (!controller.signal.aborted && queued[0]?.action !== 'open') {
                    queued = [];
                    events.onError(error);
                }
            }
        } finally {
            busy = false;
            changing = false;
            if (!controller.signal.aborted) {
                const next = queued.shift();
                if (next) void run(next);
                else if (viewing) timer = setTimeout(() => void run({ action: 'frame' }), FRAME_INTERVAL_MS);
            }
        }
    }

    const close = () => {
        if (controller.signal.aborted) return;
        controller.abort();
        queued = [];
        clearTimeout(timer);
        if (started) void request({ action: 'close', sessionId }).catch(() => undefined);
    };

    return {
        surface(element) {
            image = element;
            paint();
        },
        command(command) {
            if (controller.signal.aborted) return;
            // The panel clears itself for an address, so the next picture has to bring it back.
            if (command.action === 'open') page = undefined;
            if (!busy) void run(command);
            else queued = [command];
        },
        click(click) {
            if (controller.signal.aborted || changing) return;
            if (!busy) {
                void run(click);
                return;
            }
            if (queued.some(changesPage)) return;
            const last = queued.at(-1);
            if (last?.action === 'scroll' && click.action === 'scroll')
                queued[queued.length - 1] = { ...click, deltaY: boundedScroll(last.deltaY + click.deltaY) };
            else if (queued.length < 32) queued.push(click);
        },
        // Nothing can come back to a polled page, so leaving it closes it.
        detach: close,
        close,
    };
}
