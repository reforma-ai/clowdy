import {
    HOSTED_BROWSER_STREAM_MAX_CONTROLS,
    HOSTED_BROWSER_STREAM_MAX_TEXT_CHARS,
} from '@clowdy/protocol/hostedBrowserStream';

import { samePage } from './hostedViewer';

import type { HostedBrowserTarget, ProjectId } from '@clowdy/protocol';
import type {
    HostedBrowserStreamControl,
    HostedBrowserStreamFrame,
    HostedBrowserStreamServerMessage,
} from '@clowdy/protocol/hostedBrowserStream';
import type { HostedBrowserViewerStream } from '../../daemon/hostedBrowserStream';
import type { PlaceRef, Transport } from '../../daemon/transport';
import type {
    HostedKeyboardInput,
    HostedPageCommand,
    HostedPageInfo,
    HostedPointerInput,
    HostedViewer,
    HostedViewerEvents,
} from './hostedViewer';

type Size = { width: number; height: number };
type ControlResult = Extract<HostedBrowserStreamServerMessage, { type: 'control-result' }>;
type Input = { action: HostedBrowserStreamControl; revision: number };

const RETAINED_MS = 60_000;
const MAX_RETAINED = 8;
/** One below the limit of the stream, so a cancel always fits. */
const MAX_OUTSTANDING = HOSTED_BROWSER_STREAM_MAX_CONTROLS - 1;
const MAX_QUEUED_INPUT = 32;
const MAX_QUEUED_TEXT = 8192;

interface RetainedSession {
    sessionId: string;
    url: string;
    expires: number;
}
const retained = new WeakMap<Transport, Map<string, RetainedSession>>();

/** The page that a panel of this scope left open on the device. */
export function retainedHostedSession(transport: Transport, scope: string): RetainedSession | undefined {
    const sessions = retained.get(transport);
    const session = sessions?.get(scope);
    if (session && session.expires > Date.now()) return session;
    sessions?.delete(scope);
}

export interface HostedStreamOptions {
    transport: Transport;
    projectId: ProjectId;
    /** Names the view, beginning with the transport's `hostedBrowserGeneration`. */
    scope: string;
    /** An agent's tab to watch, instead of a page of the user's own. */
    target?: HostedBrowserTarget;
    /** A session attached to an app tab, released when the viewer leaves. */
    deviceAttachment?: boolean;
    place?: PlaceRef;
    events: HostedViewerEvents;
}

const clamp = (delta: number) => Math.max(-1000, Math.min(1000, delta));
const sameSize = (a: Size | undefined, b: Size | undefined) => a?.width === b?.width && a?.height === b?.height;

/**
 * Shows a page that the device streams, and sends input to it.
 *
 * Pictures are painted straight into the element: one is decoded at a time, a newer one replaces the one that waits, and
 * the device hears of each that was painted. Input goes out in order without waiting for results, and names the picture
 * it was meant for. After a refusal or a cancelled gesture nothing is sent until every result is in.
 *
 * While detached it keeps only the session's identity, never page bytes or input.
 */
export class HostedStreamViewer implements HostedViewer {
    readonly #options: HostedStreamOptions;
    readonly #abort = new AbortController();
    #sessionId: string;
    #url: string;
    #stream?: HostedBrowserViewerStream;
    /** Tells the callbacks of an earlier connection apart. */
    #connection = 0;
    #started = false;
    /** The page exists on the device, so it can be left open there. */
    #established = false;

    #image: HTMLImageElement | null = null;
    #incoming?: HostedBrowserStreamFrame;
    #painting?: { frame: HostedBrowserStreamFrame; src: string };
    #displayed?: HostedBrowserStreamFrame;
    #favicon?: string;
    #page?: HostedPageInfo;
    /** What the last picture said, also when it was not reported. */
    #latest?: HostedPageInfo;
    /** The revision of the last picture. */
    #revision?: number;
    /** The page an address is about to replace. Its pictures still on the way are not news about the new one. */
    #leaving?: { revision?: number };
    /** A picture came over this connection, so the device takes input. */
    #connected = false;

    #queue: Input[] = [];
    #outstanding = 0;
    #inputEpoch = 0;
    #draining = false;
    #pressed = false;
    #command?: HostedPageCommand;
    #commandId?: number;
    #area?: Size;
    #resizing?: Size;
    #requestedArea?: Size;

    constructor(options: HostedStreamOptions) {
        this.#options = options;
        const session =
            options.target ??
            (options.deviceAttachment ? undefined : retainedHostedSession(options.transport, options.scope));
        this.#sessionId = session?.sessionId ?? crypto.randomUUID();
        this.#url = session?.url ?? '';
        if (session) this.#attach();
    }

    /** False once the panel left or the transport points at another device or account. */
    get #live(): boolean {
        const { transport, scope } = this.#options;
        return !this.#abort.signal.aborted && (transport.hostedBrowserGeneration ?? 0) === Number.parseInt(scope, 10);
    }

    #attach(): void {
        const { transport, projectId } = this.#options;
        const connection = ++this.#connection;
        const current = () => this.#live && connection === this.#connection;
        this.#started = true;
        this.#established = true;
        this.#stream = transport.openHostedBrowserStream!(projectId, this.#sessionId, {
            onFrame: frame => current() && this.#receive(frame),
            onControlResult: result => current() && this.#settle(result),
            onError: error => current() && this.#fail(error),
        });
    }

    async #open(url: string): Promise<void> {
        const { transport, projectId, place } = this.#options;
        const connection = ++this.#connection;
        const sessionId = this.#sessionId;
        const { signal } = this.#abort;
        this.#started = true;
        this.#url = url;
        try {
            if (!transport.capabilities?.hostedBrowserTargets) {
                await transport.hostedBrowser!(projectId, { action: 'open', sessionId, url }, signal);
            } else {
                if (!place || !transport.openHostedBrowserTarget || !transport.selectHostedBrowserTarget)
                    throw new Error('Scoped hosted browsing is unavailable');
                const target = await transport.openHostedBrowserTarget(projectId, { sessionId, url, place }, signal);
                if (target.sessionId !== sessionId) throw new Error('Browser target changed');
                await transport.selectHostedBrowserTarget(projectId, { sessionId, tabId: target.tabId, place }, signal);
            }
            if (connection !== this.#connection) return;
            if (this.#live) this.#attach();
            else this.#fail(new Error('Browser connection changed'));
        } catch (error) {
            if (connection === this.#connection) this.#fail(error);
        }
    }

    #fail(error: unknown): void {
        if (this.#abort.signal.aborted) return;
        this.#connection++;
        this.#stream?.close();
        this.#stream = undefined;
        this.#reset();
        retained.get(this.#options.transport)?.delete(this.#options.scope);
        // The device can still hold this page, and an address opened after a failure is a new one.
        if (this.#established && !this.#options.target) {
            if (this.#live) this.#closeSession();
            this.#sessionId = crypto.randomUUID();
        }
        this.#started = false;
        this.#established = false;
        this.#options.events.onDisarm?.();
        this.#options.events.onError(error);
    }

    #reset(): void {
        this.#releasePainting();
        this.#incoming = undefined;
        this.#displayed = undefined;
        this.#favicon = undefined;
        this.#page = undefined;
        this.#latest = undefined;
        this.#revision = undefined;
        this.#leaving = undefined;
        this.#connected = false;
        this.#queue = [];
        this.#outstanding = 0;
        this.#inputEpoch = 0;
        this.#draining = false;
        this.#pressed = false;
        this.#command = undefined;
        this.#commandId = undefined;
        this.#resizing = undefined;
        this.#requestedArea = undefined;
    }

    surface(image: HTMLImageElement | null): void {
        this.#image?.removeEventListener('load', this.#painted);
        this.#image?.removeEventListener('error', this.#unpaintable);
        this.#image = image;
        this.#incoming ??= this.#painting?.frame ?? this.#displayed;
        this.#releasePainting();
        image?.addEventListener('load', this.#painted);
        image?.addEventListener('error', this.#unpaintable);
        this.#paint();
    }

    #receive(frame: HostedBrowserStreamFrame): void {
        if (this.#displayed && this.#displayed.revision !== frame.revision) {
            this.#cancelGesture();
            this.#queue = [];
            this.#displayed = undefined;
            this.#options.events.onDisarm?.();
        }
        this.#connected = true;
        this.#incoming = frame;
        this.#url = frame.url;
        if (frame.favicon !== undefined) this.#favicon = frame.favicon ?? undefined;
        this.#revision = frame.revision;
        if (this.#leaving) {
            this.#leaving.revision ??= frame.revision;
            if (this.#leaving.revision !== frame.revision) this.#leaving = undefined;
        }
        this.#report({ url: frame.url, favicon: this.#favicon, controls: frame.controls });
        this.#paint();
        // An address given before the first picture waits for it, and the panel shows no picture until the address is open.
        if (this.#command) this.#flush();
    }

    #report(page: HostedPageInfo): void {
        this.#latest = page;
        if (this.#leaving || samePage(this.#page, page)) return;
        this.#page = page;
        this.#options.events.onPage(page);
    }

    #paint(): void {
        const frame = this.#incoming;
        if (!frame || this.#painting) return;
        if (!this.#image) {
            // The panel mounts the element once it knows of a page. The device must not wait for that.
            this.#acknowledge(frame);
            return;
        }
        this.#incoming = undefined;
        const src = URL.createObjectURL(new Blob([frame.data as Uint8Array<ArrayBuffer>], { type: 'image/jpeg' }));
        this.#painting = { frame, src };
        this.#image.src = src;
    }

    #painted = (): void => {
        if (!this.#painting || this.#image?.src !== this.#painting.src) return;
        const { frame } = this.#painting;
        this.#releasePainting();
        // A page that already replaced this one takes no input meant for it.
        if (!this.#incoming || this.#incoming.revision === frame.revision) this.#displayed = frame;
        if (!this.#needsSize()) this.#resizing = undefined;
        this.#acknowledge(frame);
        this.#flush();
        this.#paint();
    };

    #unpaintable = (): void => {
        if (this.#painting) this.#fail(new Error('Browser frame could not be decoded'));
    };

    #releasePainting(): void {
        if (this.#painting) URL.revokeObjectURL(this.#painting.src);
        this.#painting = undefined;
    }

    #acknowledge(frame: HostedBrowserStreamFrame): void {
        if (this.#stream && this.#live && !this.#stream.acknowledge(frame.sequence))
            this.#fail(new Error('Browser acknowledgement failed'));
    }

    command(command: HostedPageCommand): void {
        if (this.#abort.signal.aborted) return;
        if (!this.#live) {
            this.#fail(new Error('Browser connection changed'));
            return;
        }
        if (!this.#started) {
            if (command.action !== 'open') return;
            if (!this.#options.target) {
                void this.#open(command.url);
                return;
            }
            this.#attach();
            if (command.url === this.#url) return;
        }
        this.#cancelGesture();
        this.#queue = [];
        // The panel clears itself for an address, so the next picture has to bring it back.
        if (command.action === 'open') {
            this.#page = undefined;
            this.#latest = undefined;
            this.#leaving = { revision: this.#revision };
        }
        this.#command = command;
        this.#flush();
    }

    resize(size: Size): void {
        if (!this.#live || sameSize(this.#area, size)) return;
        this.#cancelGesture();
        this.#queue = [];
        this.#area = size;
        this.#flush();
    }

    /** The page still has another size than the panel, unless the user chose its size. */
    #needsSize(): boolean {
        if (!this.#area || !this.#displayed || this.#displayed.controls.viewport) return false;
        if (this.#options.deviceAttachment && sameSize(this.#requestedArea, this.#area)) return false;
        const { crop } = this.#displayed;
        return Math.abs(crop.width - this.#area.width) > 1 || Math.abs(crop.height - this.#area.height) > 1;
    }

    /** Whether input would reach the page as the user sees it. */
    get #accepting(): boolean {
        return (
            this.#live &&
            !!this.#stream &&
            !!this.#displayed &&
            !this.#draining &&
            !this.#command &&
            this.#commandId === undefined &&
            !this.#needsSize()
        );
    }

    pointer(input: HostedPointerInput): boolean {
        if (input.action === 'pointer' && input.phase === 'cancel') {
            this.#cancelGesture();
            return true;
        }
        if (!this.#accepting) return false;
        if (input.action === 'pointer' && input.phase === 'down') {
            if (this.#pressed) {
                this.#cancelGesture();
                return false;
            }
            this.#pressed = true;
        }
        if (input.action === 'pointer' && input.phase === 'up') {
            if (!this.#pressed) return false;
            this.#pressed = false;
        }
        const last = this.#queue.at(-1)?.action;
        if (input.action === 'pointer' && input.phase === 'move') {
            if (last?.action === 'pointer' && last.phase === 'move') this.#queue.pop();
        } else if (input.action === 'wheel' && last?.action === 'wheel' && last.modifiers === input.modifiers) {
            this.#queue.pop();
            input = {
                ...input,
                deltaX: clamp(last.deltaX + input.deltaX),
                deltaY: clamp(last.deltaY + input.deltaY),
            };
        }
        return this.#enqueue([{ ...input, sessionId: this.#sessionId } as HostedBrowserStreamControl]);
    }

    keyboard(input: HostedKeyboardInput): boolean {
        if (!this.#accepting) return false;
        const sessionId = this.#sessionId;
        if (input.action === 'key') return this.#enqueue([{ ...input, sessionId }]);
        const actions: HostedBrowserStreamControl[] = [];
        let text = '';
        // By character, so a surrogate pair is never split.
        for (const char of input.text) {
            if (text.length + char.length > HOSTED_BROWSER_STREAM_MAX_TEXT_CHARS) {
                actions.push({ action: 'type', sessionId, text });
                text = '';
            }
            text += char;
        }
        if (text) actions.push({ action: 'type', sessionId, text });
        return this.#enqueue(actions);
    }

    #enqueue(actions: HostedBrowserStreamControl[]): boolean {
        const { revision } = this.#displayed!;
        const text = [...this.#queue.map(({ action }) => action), ...actions].reduce(
            (length, action) => length + (action.action === 'type' ? action.text.length : 0),
            0
        );
        if (this.#queue.length + actions.length > MAX_QUEUED_INPUT || text > MAX_QUEUED_TEXT) {
            this.#cancelGesture();
            this.#queue = [];
            this.#options.events.onDisarm?.();
            return false;
        }
        this.#queue.push(...actions.map(action => ({ action, revision })));
        this.#flush();
        return true;
    }

    /** Lets go of a button that is still down. A click that was completed stays one. */
    #cancelGesture(): void {
        if (!this.#pressed) return;
        this.#pressed = false;
        this.#queue = [];
        if (!this.#live || !this.#stream) return;
        this.#draining = true;
        this.#dispatch({ action: 'pointer', phase: 'cancel', sessionId: this.#sessionId });
    }

    #dispatch(action: HostedBrowserStreamControl, revision = this.#displayed?.revision ?? 0): number | undefined {
        const id = this.#stream!.control(action, revision, this.#inputEpoch);
        if (id === undefined) this.#fail(new Error('Browser input unavailable'));
        else this.#outstanding++;
        return id;
    }

    #flush(): void {
        // A command needs no picture: the panel can clear itself for an address before one is painted.
        if (!this.#connected || !this.#stream || !this.#live || this.#draining || this.#commandId !== undefined) return;
        if (this.#outstanding >= MAX_OUTSTANDING) return;
        const resize = this.#needsSize() && !sameSize(this.#resizing, this.#area);
        if (resize) this.#requestedArea = this.#area;
        if (this.#command || resize) {
            // Another command can come after the resize, but the size the user picks replaces it.
            const command: HostedPageCommand =
                resize && this.#command?.action !== 'viewport'
                    ? { action: 'viewport', viewport: null }
                    : this.#command!;
            if (command === this.#command) this.#command = undefined;
            const sized = command.action === 'viewport' && !command.viewport && this.#area;
            if (command.action === 'viewport') this.#resizing = command.viewport ? undefined : this.#area;
            this.#commandId = this.#dispatch({
                ...command,
                ...(sized && { autoSize: sized }),
                sessionId: this.#sessionId,
            } as HostedBrowserStreamControl);
            return;
        }
        if (this.#needsSize()) return;
        while (this.#queue.length && this.#outstanding < MAX_OUTSTANDING) {
            const { action, revision } = this.#queue.shift()!;
            if (this.#dispatch(action, revision) === undefined) return;
        }
    }

    #settle({ id, status, inputEpoch }: ControlResult): void {
        this.#outstanding--;
        this.#inputEpoch = Math.max(this.#inputEpoch, inputEpoch);
        if (status !== 'ok') {
            this.#draining = true;
            this.#queue = [];
            this.#pressed = false;
            this.#options.events.onDisarm?.();
        }
        if (!this.#outstanding) this.#draining = false;
        if (id === this.#commandId) {
            this.#commandId = undefined;
            // Without a new page by now, such as after a refused address, the panel shows the one that stayed.
            if (this.#command?.action !== 'open') {
                this.#leaving = undefined;
                if (this.#latest) this.#report(this.#latest);
            }
            this.#options.events.onSettled();
        }
        this.#flush();
    }

    #closeSession(): void {
        const { transport, projectId } = this.#options;
        void transport
            .hostedBrowser?.(projectId, { action: 'close', sessionId: this.#sessionId })
            .catch(() => undefined);
    }

    #leave(): void {
        this.#cancelGesture();
        this.surface(null);
        this.#abort.abort();
        this.#stream?.close();
        this.#reset();
    }

    detach(): void {
        if (this.#abort.signal.aborted) return;
        const { transport, scope, target } = this.#options;
        const keep = this.#live && this.#established && !target && !this.#options.deviceAttachment;
        this.#leave();
        if (!keep) return;
        const sessions = retained.get(transport) ?? new Map<string, RetainedSession>();
        retained.set(transport, sessions);
        if (sessions.size >= MAX_RETAINED) sessions.delete(sessions.keys().next().value!);
        sessions.set(scope, { sessionId: this.#sessionId, url: this.#url, expires: Date.now() + RETAINED_MS });
    }

    close(): void {
        if (this.#abort.signal.aborted) return;
        const open = this.#live && this.#started;
        this.#leave();
        retained.get(this.#options.transport)?.delete(this.#options.scope);
        if (open) this.#closeSession();
    }
}
