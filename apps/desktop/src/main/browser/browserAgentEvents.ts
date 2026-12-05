import { randomUUID } from 'node:crypto';

import type { BrowserAgentLease } from './browserAgentLease';

/** Observe page events for one lease and return its symmetric cleanup. */
export function observeLeaseEvents(
    current: BrowserAgentLease,
    callbacks: { dialogOpened: () => void; beginDismiss: () => void; detach: () => void; processGone: () => void }
): () => void {
    const notice = (message: string) => {
        current.notices.push(message.slice(0, 500));
        if (current.notices.length > 20) current.notices.shift();
    };
    notice('Prompt dialogs are not supported');
    const log = (level: string, message: unknown) => {
        current.logs.push({ level, text: String(message).slice(0, 1000) });
        if (current.logs.length > 500) current.logs.shift();
    };
    const requests = new Map<string, string>();
    const unregister =
        current.view.registerControlledPage?.(current.contents, {
            popup: url => notice(`Popup denied: ${url}`),
            download: name => notice(`Download cancelled: ${name}`),
            beforeUnload: () => {
                notice('Page attempted to prevent navigation');
                return !current.ended && current.navigating;
            },
        }) ?? (() => {});
    const message = (_event: unknown, method: string, params: any) => {
        if (
            [
                'Page.frameStartedNavigating',
                'Page.frameNavigated',
                'Page.frameAttached',
                'Page.frameDetached',
                'Page.navigatedWithinDocument',
            ].includes(method)
        )
            current.contextGeneration = randomUUID();
        if (method === 'Page.javascriptDialogOpening') {
            if (params?.type === 'beforeunload') return;
            const supported = params?.type === 'alert' || params?.type === 'confirm';
            current.dialog = {
                type: supported ? params.type : 'unsupported',
                message: typeof params?.message === 'string' ? params.message.slice(0, 450) : '',
            };
            notice(`Dialog: ${current.dialog.type}: ${current.dialog.message}`);
            if (!supported) notice('Prompt or unknown dialogs are not supported');
            current.epoch++;
            // The page can stop executing animation frames while a dialog is open.
            // Interrupt a drag so its pointer is released without waiting for that barrier.
            if (current.dragging) for (const interrupt of current.interrupts) interrupt('control');
            callbacks.dialogOpened();
            if (current.ended) callbacks.beginDismiss();
        } else if (method === 'Page.javascriptDialogClosed') {
            current.dialog = undefined;
            if (current.ended && !current.running && !current.dismissing && !current.answering && !current.pairPending)
                callbacks.detach();
        } else if (method === 'Runtime.consoleAPICalled') {
            const level = ['debug', 'info', 'log', 'warning', 'error'].includes(params?.type)
                ? params.type
                : params?.type === 'warn'
                  ? 'warning'
                  : 'log';
            log(
                level,
                Array.isArray(params?.args)
                    ? params.args.map((arg: any) => arg?.value ?? arg?.description ?? '').join(' ')
                    : ''
            );
        } else if (method === 'Runtime.exceptionThrown') {
            const detail =
                params?.exceptionDetails?.exception?.description ?? params?.exceptionDetails?.text ?? 'Page exception';
            log('exception', detail);
            if (typeof detail === 'string' && /prompt.*not supported/i.test(detail))
                notice('Prompt dialogs are not supported');
        } else if (method === 'Network.requestWillBeSent' && typeof params?.requestId === 'string') {
            if (requests.size >= 1000) requests.delete(requests.keys().next().value!);
            requests.set(
                params.requestId,
                typeof params.request?.url === 'string' ? params.request.url.slice(0, 1000) : ''
            );
        } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
            const url = requests.get(params?.requestId) ?? '';
            requests.delete(params?.requestId);
            if (method === 'Network.loadingFailed' && !params?.canceled)
                log('network', `${url} ${params?.errorText ?? 'Request failed'}`);
        }
    };
    if (typeof current.contents.debugger.on === 'function') {
        current.contents.debugger.on('message', message);
    }
    const gone = () => {
        current.inventory?.processLost();
        if (current.ended) {
            if (!current.contents.isDestroyed()) current.resourceCleanupFailed = true;
            callbacks.detach();
            return;
        }
        callbacks.processGone();
    };
    const navigation = (_event: unknown, _url: string, _inPlace: boolean, main: boolean) => {
        current.contextGeneration = randomUUID();
        if (main) current.localAttached = false;
    };
    const inPageNavigation = (_event: unknown, _url: string, main: boolean) => {
        current.contextGeneration = randomUUID();
        if (main) current.localAttached = false;
    };
    const cursorNavigation = () => {
        if (!current.cursor || current.ended) return;
        const cursor = current.cursor;
        current.cursorNavigation = (current.cursorNavigation ?? current.cursorStart ?? Promise.resolve())
            .then(() => cursor.navigation())
            .catch(() => {
                current.cursorFault = true;
            });
    };
    current.contents.on('did-start-navigation', navigation);
    current.contents.on('did-navigate-in-page', inPageNavigation);
    current.contents.on('did-navigate', cursorNavigation);
    current.contents.once('destroyed', gone);
    current.contents.once('render-process-gone', gone);
    const mouseMove = (_event: unknown, input: { type: string }) => {
        if (input.type === 'mouseMove' && current.dragging && !current.input) {
            current.userAt = Date.now();
            current.userSerial++;
            for (const interrupt of current.interrupts) interrupt('user');
        }
    };
    current.contents.on('before-mouse-event', mouseMove);
    return () => {
        unregister();
        if (!current.contents.isDestroyed()) current.contents.debugger.off?.('message', message);
        current.contents.off('destroyed', gone);
        current.contents.off('render-process-gone', gone);
        current.contents.off('before-mouse-event', mouseMove);
        current.contents.off('did-start-navigation', navigation);
        current.contents.off('did-navigate-in-page', inPageNavigation);
        current.contents.off('did-navigate', cursorNavigation);
    };
}
