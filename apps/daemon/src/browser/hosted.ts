import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { inputAcknowledgement, insertBrowserText, pressBrowserInput, pressBrowserKey } from '@clowdy/lib/browserInput';
import { BrowserSnapshot, observeBrowserPage } from '@clowdy/lib/browserObservation';
import {
    BROWSER_CONTRACT_VERSION,
    browserActionSchema,
    HOSTED_BROWSER_AUTO_SIZE,
    HOSTED_BROWSER_NOT_INSTALLED,
    MAX_BROWSER_IMAGE_CHARS,
    MAX_HOSTED_BROWSER_JPEG_LENGTH,
} from '@clowdy/protocol';
import { CLEAR_EMULATION, emulationCommands } from '@clowdy/protocol/browserEmulation';
import { hostedBrowserStreamControlSchema } from '@clowdy/protocol/hostedBrowserStream';

import { CommandError, conflict, unavailable } from '../errors';
import { safeImageDimensions } from '../imageDimensions';
import { loadHostedBrowserFavicon } from './hosted-favicon';
import { HostedPointer } from './hosted-pointer';
import { HostedBrowserStream } from './hosted-stream';
import { prepareBrowserLaunch } from './launch-profile';

import type {
    BrowserAction,
    BrowserContext,
    BrowserDocument,
    BrowserResult,
    HostedBrowserReply,
    HostedBrowserRequest,
} from '@clowdy/protocol';
import type { BrowserViewport } from '@clowdy/protocol/browserDevices';
import type { ActorContext } from '../actor';
import type { BrowserBroker, BrowserConnection, BrowserOwner } from './broker';
import type {
    CapturedFrame,
    HostedBrowserCapture,
    HostedBrowserControl,
    HostedBrowserCrop,
    HostedBrowserFrame,
} from './hosted-stream';

const { width: WIDTH, height: HEIGHT } = HOSTED_BROWSER_AUTO_SIZE;
const JPEG_QUALITY = 65;
const MAX_SESSIONS = 3;
const IDLE_MS = 60_000;
const COMMAND_MS = 4_000;
const MAX_PIPE_MESSAGE = 2 * 1024 * 1024;
/** Actions of a stream that may wait for the page. More means that the page stopped taking them. */
const MAX_WAITING_CONTROLS = 64;
/** How long after a frame published during a navigation to send the page again. */
const SETTLE_MS = 200;
/**
 * How long after a page replaces another to capture it. Pictures of the earlier page can still arrive after the
 * navigation. Chromium does not name the page of a picture, so this only waits longer than was measured: their capture
 * times ended within 13 ms of the navigation in Chromium 156.
 */
const REPLACED_MS = 50;
/** How far ahead of the clock a capture time can be. Chromium gives the time the picture is due on screen. */
const MAX_LEAD_MS = 100;
/** How often to capture again, and how many times, while no picture can be verified. Then the stream fails. */
const VERIFY_MS = 1_000;
const MAX_RECAPTURES = 4;
/** Viewers that may be attaching to one session at a time. */
const MAX_ATTACHING = 4;
const STDERR_DRAIN_MS = 100;
const CHROMIUM_ROOT_REFUSAL = 'Running as root without --no-sandbox is not supported';

interface Pending {
    resolve: (result: Record<string, unknown>) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
}

interface PipeMessage {
    id?: number;
    method?: string;
    params?: Record<string, unknown>;
    sessionId?: string;
    result?: Record<string, unknown>;
    error?: { message: unknown };
}

class BrowserProtocolError extends CommandError {
    constructor(readonly protocolMessage: unknown) {
        super('unavailable', 'The browser couldn’t complete the action');
    }
}

/** Chromium's debugging pipe reads fd 3, writes fd 4, and separates JSON messages with NUL. */
class DebugPipe {
    #pending = new Map<number, Pending>();
    #sequence = 0;
    #unread = Buffer.alloc(0);
    #closed?: Promise<void>;
    #groupSignaled = false;
    readonly #stopped = new AbortController();
    /** Aborted as soon as the browser starts to close, for any reason. */
    readonly stopped = this.#stopped.signal;
    /** Receives protocol events, which share the pipe with replies. `sessionId` names the target they came from. */
    onEvent?: (method: string, params: Record<string, unknown>, sessionId?: string) => void;
    readonly #input: Writable;
    readonly #output: Readable;
    readonly #exited: Promise<void>;

    constructor(
        private readonly child: ChildProcess,
        private readonly disposeProfile: () => Promise<void>,
        private readonly signal: AbortSignal,
        private readonly onClose: () => void
    ) {
        this.#exited = new Promise(resolve => child.once('close', () => resolve()));
        child.once('exit', this.#abort);
        child.on('error', this.#abort);
        const [, , , input, output] = child.stdio;
        if (!(input instanceof Writable) || !(output instanceof Readable)) {
            this.#abort();
            throw unavailable('Couldn’t open the browser control pipe');
        }
        this.#input = input;
        this.#output = output;
        input.on('error', this.#abort);
        output.on('error', this.#abort);
        output.on('end', this.#abort);
        output.on('data', (data: Buffer) => this.#receive(data));
        signal.addEventListener('abort', this.#abort, { once: true });
        if (signal.aborted) this.#abort();
    }

    #abort = () => void this.close().catch(() => undefined);

    #receive(data: Buffer): void {
        if (this.#closed) return;
        // What was left over holds no separator. The limit is on one message, however many arrive together.
        const scanned = this.#unread.length;
        this.#unread = Buffer.concat([this.#unread, data]);
        let start = 0;
        for (let end = this.#unread.indexOf(0, scanned); end !== -1; end = this.#unread.indexOf(0, start)) {
            if (end - start > MAX_PIPE_MESSAGE) return this.#abort();
            try {
                this.#dispatch(JSON.parse(this.#unread.toString('utf8', start, end)));
            } catch {
                return this.#abort();
            }
            start = end + 1;
        }
        this.#unread = this.#unread.subarray(start);
        if (this.#unread.length > MAX_PIPE_MESSAGE) this.#abort();
    }

    #dispatch(message: PipeMessage): void {
        if (message.id === undefined) {
            if (message.method) this.onEvent?.(message.method, message.params ?? {}, message.sessionId);
            return;
        }
        const pending = this.#pending.get(message.id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.#pending.delete(message.id);
        if (message.error) pending.reject(new BrowserProtocolError(message.error.message));
        else pending.resolve(message.result ?? {});
    }

    send(method: string, params: object = {}, sessionId?: string): Promise<Record<string, unknown>> {
        if (this.#closed) return Promise.reject(unavailable('The device browser closed'));
        const id = ++this.#sequence;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(this.#abort, COMMAND_MS).unref();
            this.#pending.set(id, { resolve, reject, timer });
            this.#input.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
        });
    }

    /** Optional metadata may fail without retiring the tab or other commands on its pipe. */
    optional(method: string, params: object, sessionId: string, signal: AbortSignal): Promise<Record<string, unknown>> {
        if (this.#closed || signal.aborted) return Promise.reject(unavailable('The optional browser request ended'));
        const id = ++this.#sequence;
        return new Promise((resolve, reject) => {
            const finish = () => {
                clearTimeout(timer);
                signal.removeEventListener('abort', abort);
                this.#pending.delete(id);
            };
            const abort = () => {
                finish();
                reject(unavailable('The optional browser request ended'));
            };
            const timer = setTimeout(abort, 1500).unref();
            this.#pending.set(id, {
                timer,
                resolve: value => {
                    finish();
                    resolve(value);
                },
                reject: error => {
                    finish();
                    reject(error);
                },
            });
            signal.addEventListener('abort', abort, { once: true });
            try {
                this.#input.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
            } catch {
                abort();
            }
        });
    }

    close(): Promise<void> {
        this.#stopGroup();
        this.#stopped.abort();
        return (this.#closed ??= Promise.resolve().then(async () => {
            this.signal.removeEventListener('abort', this.#abort);
            for (const pending of this.#pending.values()) {
                clearTimeout(pending.timer);
                pending.reject(unavailable('The device browser stopped responding'));
            }
            this.#pending.clear();
            this.#input?.destroy();
            this.#output?.destroy();
            // Preserve the startup refusal, even if a helper inherited stderr and outlives the browser.
            const stderrDeadline = setTimeout(() => this.child.stderr?.destroy(), STDERR_DRAIN_MS).unref();
            try {
                await this.#exited;
                await this.disposeProfile();
            } finally {
                clearTimeout(stderrDeadline);
                this.onClose();
            }
        }));
    }

    #stopGroup(): void {
        const { pid } = this.child;
        if (!pid || this.#groupSignaled) return;
        this.#groupSignaled = true;
        // The detached Chromium leader owns this group. Its workers can still be alive when the leader exits.
        try {
            process.kill(-pid, 'SIGKILL');
        } catch {
            if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGKILL');
        }
    }
}

interface NavigationHistory {
    currentIndex: number;
    entries: { id: number; url: string }[];
}

interface VisualViewport {
    pageX: number;
    pageY: number;
    clientWidth: number;
    clientHeight: number;
    scale: number;
}

interface ScreencastFrame {
    data: string;
    /** The number to acknowledge, unrelated to the target's session. */
    sessionId: number;
    metadata: {
        pageScaleFactor: number;
        deviceWidth: number;
        deviceHeight: number;
        scrollOffsetX: number;
        scrollOffsetY: number;
        /** When the picture was captured, in seconds of the device's clock. */
        timestamp?: unknown;
    };
}

interface PageFrame {
    parentId?: string;
    url: string;
    urlFragment?: string;
    /** The address that failed to load, when the browser shows its error page. */
    unreachableUrl?: string;
}

function isWebPage(url: string): boolean {
    const parsed = URL.parse(url);
    return (
        !!parsed &&
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        !parsed.username &&
        !parsed.password
    );
}

function isPresentable(url: unknown): url is string {
    // The standard blank page can be reached by a link and must retain a usable Back control.
    return typeof url === 'string' && url.length <= 2048 && (url === 'about:blank' || isWebPage(url));
}

export class HostedTab {
    readonly #agentSnapshot = new BrowserSnapshot();
    #contextGeneration = randomUUID();
    #contextIdentity?: string;
    onManualInput?: () => void;
    onUnsafeInput?: () => Promise<void>;
    #inputUnsafe = false;

    #agentNavigation = 0;
    readonly #agentLoaded = new Set<string>();

    /** Only committed destination metadata crosses the approval boundary after navigation. */
    async agentNavigate(url: string, check: () => void): Promise<BrowserResult> {
        const parsed = browserActionSchema.parse({ type: 'navigate', url });
        if (parsed.type !== 'navigate' || !isWebPage(url)) throw new Error('unsupported');
        const navigation = ++this.#agentNavigation;
        this.#agentLoaded.clear();
        let dispatched = false;
        try {
            const guard = () => {
                check();
                if (navigation !== this.#agentNavigation || this.#inputUnsafe || this.pipe.stopped.aborted)
                    throw unavailable('Browser navigation was superseded');
            };
            guard();
            await this.pipe.send('Page.setLifecycleEventsEnabled', { enabled: true }, this.sessionId);
            guard();
            const before = await this.pipe.send('Page.getFrameTree', {}, this.sessionId);
            guard();
            const originalFrame = (before.frameTree as { frame?: { id?: string } })?.frame?.id;
            if (!originalFrame) throw unavailable('Browser navigation target is unavailable');
            guard();
            dispatched = true;
            const response = await this.pipe.send('Page.navigate', { url }, this.sessionId);
            guard();
            if (response.errorText || response.isDownload || response.frameId !== originalFrame)
                throw unavailable('The device browser couldn’t open this page');
            const deadline = Date.now() + 10_000;
            const readTree = async () => {
                for (;;) {
                    guard();
                    try {
                        return await this.pipe.send('Page.getFrameTree', {}, this.sessionId);
                    } catch (error) {
                        guard();
                        if (
                            !(error instanceof BrowserProtocolError) ||
                            error.protocolMessage !== 'Not attached to an active page' ||
                            Date.now() >= deadline
                        )
                            throw error;
                        await new Promise(resolve => setTimeout(resolve, 25));
                    }
                }
            };
            for (;;) {
                guard();
                const { frameTree } = await readTree();
                guard();
                const frame = (
                    frameTree as {
                        frame?: {
                            id: string;
                            loaderId?: string;
                            url: string;
                            urlFragment?: string;
                            unreachableUrl?: string;
                        };
                    }
                )?.frame;
                const destination = frame && frame.url + (frame.urlFragment ?? '');
                const committed =
                    frame?.id === originalFrame &&
                    !frame.unreachableUrl &&
                    (response.loaderId
                        ? frame.loaderId === response.loaderId && this.#agentLoaded.has(`${frame.id}:${frame.loaderId}`)
                        : destination === new URL(url).href);
                if (committed && (!destination || !isWebPage(destination)))
                    throw unavailable('Browser destination is unavailable');
                if (committed && destination && isWebPage(destination)) {
                    const generation = this.#contextGeneration;
                    const { targetInfo } = await this.pipe.send('Target.getTargetInfo', { targetId: this.targetId });
                    guard();
                    const final = await readTree();
                    guard();
                    if (
                        generation !== this.#contextGeneration ||
                        JSON.stringify(frameTree) !== JSON.stringify(final.frameTree)
                    )
                        throw unavailable('Browser page changed during navigation');
                    const info = targetInfo as { url?: string; title?: string };
                    if (info.url !== destination) throw unavailable('Browser destination changed');
                    return {
                        url: destination,
                        title: typeof info.title === 'string' ? info.title : '',
                        generation: this.#agentSnapshot.generation,
                        tabId: this.targetId,
                    };
                }
                if (Date.now() >= deadline) throw unavailable('Browser navigation timed out');
                await new Promise(resolve => setTimeout(resolve, 25));
            }
        } catch (error) {
            if (dispatched) await this.#unsafeAgentInput();
            throw error;
        }
    }

    async agentInput(
        action: Extract<BrowserAction, { type: 'type' | 'key' }>,
        check: () => void,
        permit?: BrowserContext
    ): Promise<BrowserResult> {
        if (action.ref !== null) throw unavailable('Browser input requires a focused target');
        check();
        await this.#cancelPointer();
        check();
        const scope = await this.agentContext(check);
        if (
            !scope.complete ||
            !permit ||
            permit.generation !== scope.generation ||
            JSON.stringify(permit.top) !== JSON.stringify(scope.top)
        )
            throw unavailable('Browser page scope changed or is unsupported');
        const guard = () => {
            check();
            if (this.#inputUnsafe || this.pipe.stopped?.aborted || scope.generation !== this.#contextGeneration)
                throw unavailable('Browser input target changed');
        };
        guard();
        const host = this.#agentInputHost();
        if (action.type === 'type') await insertBrowserText(host, action, guard);
        else await pressBrowserKey(host, action, guard);
        guard();
        return this.agentOpened();
    }

    async agentClick(
        action: Extract<BrowserAction, { type: 'click' }>,
        check: () => void,
        permit?: BrowserContext
    ): Promise<BrowserResult> {
        const parsed = browserActionSchema.parse(action);
        if (
            parsed.type !== 'click' ||
            'ref' in parsed.target ||
            (parsed.button ?? 'left') !== 'left' ||
            (parsed.count ?? 1) !== 1 ||
            parsed.modifiers?.length
        )
            throw new Error('unsupported');
        check();
        const scope = await this.agentContext(check);
        const same = (context: BrowserContext) =>
            context.complete &&
            context.generation === scope.generation &&
            JSON.stringify(context.top) === JSON.stringify(scope.top);
        if (!scope.complete || !permit || !same(permit))
            throw unavailable('Browser page scope changed or is unsupported');
        const guard = () => {
            check();
            if (this.#inputUnsafe || this.pipe.stopped?.aborted || scope.generation !== this.#contextGeneration)
                throw unavailable('Browser click target changed');
        };
        const { x, y } = parsed.target;
        const geometry = async () => {
            const metrics = await this.pipe.send('Page.getLayoutMetrics', {}, this.sessionId);
            guard();
            const view = (metrics.cssVisualViewport ?? metrics.visualViewport) as Record<string, number>;
            if (
                !view ||
                !Number.isFinite(view.clientWidth) ||
                !Number.isFinite(view.clientHeight) ||
                view.clientWidth <= 0 ||
                view.clientHeight <= 0 ||
                !Number.isFinite(x) ||
                !Number.isFinite(y) ||
                x < 0 ||
                y < 0 ||
                x >= view.clientWidth ||
                y >= view.clientHeight
            )
                throw unavailable('Browser click is outside the viewport');
            const values = ['clientWidth', 'clientHeight', 'pageX', 'pageY', 'offsetX', 'offsetY', 'scale', 'zoom'].map(
                key => view[key]
            );
            if (values.some(value => value !== undefined && !Number.isFinite(value)))
                throw unavailable('Browser viewport is unavailable');
            return JSON.stringify(values);
        };
        const initial = await geometry();
        guard();
        await this.#cancelPointer();
        guard();
        if ((await geometry()) !== initial) throw unavailable('Browser viewport changed');
        guard();
        try {
            await inputAcknowledgement(
                this.pipe.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, this.sessionId)
            );
        } catch (error) {
            await this.#unsafeAgentInput();
            throw error;
        }
        guard();
        if ((await geometry()) !== initial) throw unavailable('Browser viewport changed');
        if (!same(await this.agentContext(guard))) throw unavailable('Browser page scope changed');
        guard();
        if ((await geometry()) !== initial) throw unavailable('Browser viewport changed');
        guard();
        const mouse = { x, y, button: 'left', clickCount: 1 };
        guard();
        await pressBrowserInput(
            this.#agentInputHost(),
            'Input.dispatchMouseEvent',
            { type: 'mousePressed', buttons: 1, ...mouse },
            { type: 'mouseReleased', buttons: 0, ...mouse },
            guard
        );
        guard();
        if ((await geometry()) !== initial) throw unavailable('Browser viewport changed');
        if (!same(await this.agentContext(guard))) throw unavailable('Browser page scope changed');
        guard();
        if ((await geometry()) !== initial) throw unavailable('Browser viewport changed');
        guard();
        return this.agentOpened();
    }

    /**
     * The user's own typing, into whatever the page focused. Unlike the agent's, it needs no page permit, so a page may
     * have frames, and it may move the page on: a search box that rewrites the address must not refuse the next key.
     */
    async #type(request: Extract<HostedBrowserControl, { action: 'type' | 'key' }>): Promise<void> {
        const host = this.#agentInputHost();
        const admitted = () => undefined;
        if (request.action === 'type')
            await insertBrowserText(host, { type: 'type', ref: null, text: request.text }, admitted);
        else await pressBrowserKey(host, { type: 'key', ref: null, key: request.key }, admitted);
    }

    #agentInputHost() {
        return {
            // Releases run on this original session even after admission ends.
            send: (method: string, params: object) => this.pipe.send(method, params, this.sessionId),
            failClosed: () => this.#unsafeAgentInput(),
        };
    }

    async #unsafeAgentInput(): Promise<void> {
        this.#inputUnsafe = true;
        this.onManualInput?.();
        if (this.onUnsafeInput) await this.onUnsafeInput();
        else await this.pipe.close();
    }

    /** Complete only for a stable, top-only web page; framed and opaque scopes stay diagnostic. */
    async agentContext(check: () => void): Promise<BrowserContext> {
        check();
        let generation = this.#contextGeneration;
        type Tree = {
            frame: { id: string; url: string; securityOrigin?: string; loaderId?: string };
            childFrames?: Tree[];
        };
        const first = await this.pipe.send('Page.getFrameTree', {}, this.sessionId);
        check();
        const second = await this.pipe.send('Page.getFrameTree', {}, this.sessionId);
        check();
        if (
            generation !== this.#contextGeneration ||
            JSON.stringify(first.frameTree) !== JSON.stringify(second.frameTree)
        )
            throw unavailable('Browser page changed');
        const identity = JSON.stringify(second.frameTree);
        if (identity !== this.#contextIdentity) {
            this.#contextIdentity = identity;
            generation = this.#contextGeneration = randomUUID();
        }
        const frames: BrowserDocument[] = [];
        let count = 0;
        const read = (tree: Tree): BrowserDocument => {
            if (
                !tree?.frame ||
                typeof tree.frame.id !== 'string' ||
                typeof tree.frame.url !== 'string' ||
                ++count > 256
            )
                throw unavailable('Browser frame scope is unavailable');
            const url = URL.parse(tree.frame.url);
            const site =
                url &&
                (url.protocol === 'http:' || url.protocol === 'https:') &&
                url.origin === tree.frame.securityOrigin;
            const document: BrowserDocument = site
                ? { kind: 'site', origin: url.origin, generation }
                : { kind: 'opaque', generation };
            for (const child of tree.childFrames ?? []) frames.push(read(child));
            return document;
        };
        const top = read(second.frameTree as Tree);
        return { generation, top, frames, complete: count === 1 && top.kind === 'site' };
    }

    async agentObservation(
        action: Extract<BrowserAction, { type: 'observe' }>,
        check: () => void,
        permit?: BrowserContext
    ): Promise<BrowserResult> {
        check();
        const scope = await this.agentContext(check);
        if (
            !scope.complete ||
            !permit ||
            permit.generation !== scope.generation ||
            JSON.stringify(permit.top) !== JSON.stringify(scope.top)
        )
            throw unavailable('Browser page scope changed or is unsupported');
        const generation = this.#contextGeneration;
        const guard = () => {
            check();
            if (generation !== this.#contextGeneration) throw unavailable('Browser page changed');
        };
        const { targetInfo } = await this.pipe.send('Target.getTargetInfo', { targetId: this.targetId });
        guard();
        const info = targetInfo as { title: string; url: string };
        const result = await observeBrowserPage(
            this.#agentSnapshot,
            {
                send: (method, params, session) => this.pipe.send(method, params, session ?? this.sessionId),
                getTitle: () => info.title,
                getURL: () => this.#url,
            },
            action,
            guard
        );
        return { ...result, tabId: this.targetId };
    }

    /** Full viewport at native scale; the viewer's scaled Auto crop is intentionally separate. */
    async agentScreenshot(
        action: Extract<BrowserAction, { type: 'screenshot' }>,
        check: () => void,
        permit?: BrowserContext
    ): Promise<BrowserResult> {
        const parsed = browserActionSchema.parse(action);
        if (parsed.type !== 'screenshot' || parsed.clip || parsed.fullPage) throw new Error('unsupported');
        check();
        const scope = await this.agentContext(check);
        const same = (context: BrowserContext) =>
            context.complete &&
            context.generation === scope.generation &&
            JSON.stringify(context.top) === JSON.stringify(scope.top);
        if (!scope.complete || !permit || !same(permit))
            throw unavailable('Browser page scope changed or is unsupported');
        const guard = () => {
            check();
            if (scope.generation !== this.#contextGeneration) throw unavailable('Browser page changed');
        };
        const metrics = await this.pipe.send('Page.getLayoutMetrics', {}, this.sessionId);
        guard();
        const viewport = (metrics.cssVisualViewport ?? metrics.visualViewport) as {
            clientWidth?: number;
            clientHeight?: number;
        };
        const ratio = await this.pipe.send(
            'Runtime.evaluate',
            { expression: 'devicePixelRatio', returnByValue: true },
            this.sessionId
        );
        guard();
        const dpr = (ratio.result as { value?: number })?.value;
        const width = (viewport?.clientWidth ?? 0) * (dpr ?? 0);
        const height = (viewport?.clientHeight ?? 0) * (dpr ?? 0);
        if (
            !Number.isFinite(width) ||
            !Number.isFinite(height) ||
            width < 1 ||
            height < 1 ||
            width > 4000 ||
            height > 4000 ||
            width * height > 16_000_000
        )
            throw unavailable('Browser viewport is too large to capture');
        const { data } = await this.pipe.send(
            'Page.captureScreenshot',
            {
                format: 'jpeg',
                quality: JPEG_QUALITY,
                fromSurface: true,
                captureBeyondViewport: false,
            },
            this.sessionId
        );
        guard();
        if (
            typeof data !== 'string' ||
            !data ||
            data.length > Math.min(MAX_BROWSER_IMAGE_CHARS, MAX_HOSTED_BROWSER_JPEG_LENGTH)
        )
            throw unavailable('The page capture is too large or invalid');
        const bytes = Buffer.from(data, 'base64');
        if (
            bytes.toString('base64') !== data ||
            bytes.length < 4 ||
            bytes[0] !== 0xff ||
            bytes[1] !== 0xd8 ||
            bytes[bytes.length - 2] !== 0xff ||
            bytes[bytes.length - 1] !== 0xd9 ||
            !safeImageDimensions(bytes, 'image/jpeg', 4000)
        )
            throw unavailable('The page capture is too large or invalid');
        guard();
        const finalScope = await this.agentContext(guard);
        guard();
        if (!same(finalScope)) throw unavailable('Browser page scope changed or is unsupported');
        return { ...this.agentOpened(), image: { mimeType: 'image/jpeg', data } };
    }

    agentOpened(): BrowserResult {
        return { url: this.#url, title: '', generation: this.#agentSnapshot.generation, tabId: this.targetId };
    }
    #pointerDocument = 0;
    #pointerAdmission = 0;
    readonly #pointer: HostedPointer;
    #viewport: BrowserViewport | null = null;
    #autoSize = { ...HOSTED_BROWSER_AUTO_SIZE };
    #visible?: VisualViewport;
    #stream?: HostedBrowserStream;
    #favicon?: string;
    #faviconRequest?: AbortController;
    #faviconFrameId?: string;
    #capture: HostedBrowserCapture = {};
    #sequence = 0;
    #revision = 0;
    /** The size of the last frame a stream delivered at the current revision. */
    #shown?: HostedBrowserCrop;
    /** The address of the page on screen. Other commands can already name the one being loaded. */
    #url = 'about:blank';
    /** An action started a navigation that has neither replaced the page nor been given up. */
    #navigating = false;
    /** Pictures captured before this time do not count. */
    #since = 0;
    #verifying?: ReturnType<typeof setInterval>;
    #recaptures = 0;
    #recapturing?: ReturnType<typeof setTimeout>;
    #tail: Promise<unknown> = Promise.resolve();
    #waiting = 0;

    constructor(
        private readonly pipe: DebugPipe,
        private readonly targetId: string,
        private readonly sessionId: string,
        private readonly chromeMajor: string
    ) {
        this.#pointer = new HostedPointer({
            send: (method, params) => pipe.send(method, params, sessionId),
            cleanup: (method, params) => pipe.optional(method, params, sessionId, AbortSignal.timeout(1000)),
            document: () => this.#pointerDocument,
            cancelled: () => this.#pointerAdmission++,
        });
        pipe.onEvent = (method, params, from) => {
            if (method === 'Page.screencastFrame' && from === sessionId)
                this.#captured(params as unknown as ScreencastFrame);
            else if (from === sessionId) this.#observe(method, params);
        };
    }

    #cancelPointer(): Promise<void> {
        return this.#pointer.cancel();
    }

    #clearFavicon(): void {
        this.#faviconRequest?.abort();
        this.#faviconRequest = undefined;
        this.#favicon = undefined;
    }

    /** Best-effort metadata stays outside the frame and action lines. */
    #loadFavicon(): void {
        const viewer = this.#stream;
        if (!viewer || viewer.closed || this.#navigating) return;
        this.#clearFavicon();
        const request = new AbortController();
        this.#faviconRequest = request;
        const current = () =>
            this.#faviconRequest === request &&
            this.#stream === viewer &&
            !viewer.closed &&
            !request.signal.aborted &&
            !this.pipe.stopped.aborted;
        void loadHostedBrowserFavicon(
            (method, params, signal) => this.pipe.optional(method, params, this.sessionId, signal),
            this.#faviconFrameId ?? this.targetId,
            AbortSignal.any([request.signal, this.pipe.stopped]),
            current
        ).then(favicon => {
            if (!current()) return;
            this.#favicon = favicon;
            if (favicon) this.#recaptureIn(0);
        });
    }

    /** Follows the navigation of the page itself. The main frame has the target's ID, and child frames change nothing. */
    #observe(method: string, params: Record<string, unknown>): void {
        if (method === 'Page.lifecycleEvent' && params.name === 'load') {
            if (this.#agentLoaded.size >= 128) this.#agentLoaded.clear();
            this.#agentLoaded.add(`${params.frameId}:${params.loaderId}`);
        }
        if (
            [
                'Page.frameNavigated',
                'Page.frameAttached',
                'Page.frameDetached',
                'Page.navigatedWithinDocument',
            ].includes(method)
        )
            this.#contextGeneration = randomUUID();
        if (method === 'Page.frameDetached') {
            this.#pointerDocument++;
            void this.#cancelPointer();
        }
        if (method === 'Page.javascriptDialogOpening') {
            // The page stops until a dialog is answered. These are the answers it gets with no debugger attached.
            const accept = params.type === 'beforeunload';
            void this.pipe.send('Page.handleJavaScriptDialog', { accept }, this.sessionId).catch(() => undefined);
        }
        if (method === 'Page.frameNavigated') {
            const frame = params.frame as PageFrame;
            this.#pointerDocument++;
            void this.#cancelPointer();
            if (frame.parentId) return;
            this.#clearFavicon();
            this.#faviconFrameId = (frame as PageFrame & { id?: string }).id;
            this.#agentSnapshot.navigation();
            this.#url = frame.unreachableUrl ?? frame.url + (frame.urlFragment ?? '');
            this.#navigating = false;
            this.#invalidate();
            void this.#stopCast();
            this.#since = Date.now() + REPLACED_MS;
            this.#recaptureIn(REPLACED_MS);
        }
        if (method === 'Page.domContentEventFired') this.#loadFavicon();
        if (params.frameId !== this.targetId) return;
        if (method === 'Page.frameStartedLoading') this.#clearFavicon();
        if (method === 'Page.frameStoppedLoading') {
            this.#navigating = false;
            this.#loadFavicon();
        }
        if (method === 'Page.navigatedWithinDocument') {
            this.#navigating = false;
            this.#url = params.url as string;
            this.#loadFavicon();
            // A script can change the address without painting. Input still reaches the same page.
            this.#stream?.discard();
            void this.#recapture();
        }
    }

    /** Refuses input and frames that belong to what was on screen until now. */
    #invalidate(): void {
        void this.#cancelPointer();
        this.#revision++;
        this.#shown = undefined;
        this.#stream?.discard();
    }

    /** Runs one action after the earlier ones. `ready` can still refuse it when its turn comes. */
    act(request: HostedBrowserControl, ready?: () => HostedBrowserCrop | undefined): Promise<void> {
        const run = this.#tail.then(async () => {
            const crop = ready?.();
            if (['type', 'key', 'pointer', 'wheel'].includes(request.action))
                hostedBrowserStreamControlSchema.parse(request);
            // Passive hover must neither take control from an attached agent nor perturb its target
            if (request.action === 'pointer' && request.phase === 'move' && this.onManualInput) return;
            if (
                ['open', 'back', 'forward', 'reload', 'click', 'scroll', 'type', 'key', 'wheel'].includes(
                    request.action
                ) ||
                (request.action === 'pointer' && request.phase === 'down')
            )
                this.onManualInput?.();
            try {
                if (request.action === 'open') await this.navigate(request.url);
                if (request.action === 'back' || request.action === 'forward') await this.traverse(request.action);
                if (request.action === 'reload') await this.reload();
            } catch (error) {
                // Chromium refused the command, so no navigation started. A page that fails to load still commits.
                if (error instanceof BrowserProtocolError) this.#navigating = false;
                throw error;
            }
            if (request.action === 'type' || request.action === 'key') {
                if (!ready || !crop) throw conflict('Browser input needs a displayed frame');
                await this.#cancelPointer();
                ready();
                await this.#type(request);
            }
            if (request.action === 'pointer' || request.action === 'wheel') {
                if (!ready || !crop) throw conflict('Browser input needs a displayed frame');
                await this.#pointer.input(request, crop, () => {
                    ready();
                });
            }
            if (request.action === 'viewport') await this.viewport(request.viewport, request.autoSize);
            if (request.action === 'click' || request.action === 'scroll') await this.input(request, crop);
        });
        this.#tail = run.catch(() => undefined);
        return run;
    }

    /** Pushes the page's frames to one viewer. A viewer that attaches again replaces its earlier stream. */
    async stream(
        signal: AbortSignal,
        capture: HostedBrowserCapture,
        active: () => void,
        assertCurrent?: () => void
    ): Promise<HostedBrowserStream> {
        const stream = new HostedBrowserStream(
            {
                present: captured => this.#present(captured),
                control: (request, revision, admit) => this.#control(request, revision, admit),
                pause: () => {
                    this.#verified();
                    void this.#stopCast();
                },
                resume: () => void this.#recapture(),
                assertCurrent,
                active,
                closed: closing => {
                    if (this.#stream !== closing) return;
                    this.#stream = undefined;
                    void this.#cancelPointer();
                    this.#clearFavicon();
                    this.#verified();
                    void this.#stopCast();
                },
            },
            [signal, this.pipe.stopped]
        );
        if (stream.closed) return stream;
        this.#stream?.close();
        this.#stream = stream;
        // Input is for what this viewer has seen, not the one before.
        this.#invalidate();
        this.#capture = capture;
        this.#loadFavicon();
        try {
            await this.#startCast();
        } catch (error) {
            stream.close();
            throw error;
        }
        return stream;
    }

    async #startCast(): Promise<void> {
        // The upper limit is for a clock that was set back.
        const now = Date.now();
        this.#since = Math.min(Math.max(this.#since, now), now + REPLACED_MS);
        this.#verify();
        await this.#page('Page.startScreencast', {
            format: 'jpeg',
            quality: JPEG_QUALITY,
            maxWidth: WIDTH,
            maxHeight: HEIGHT,
            // Skipping frames can skip the only one of a still page.
            everyNthFrame: this.#recaptures ? 1 : (this.#capture.everyNthFrame ?? 1),
        }).catch(error => {
            // A later start can finish while a navigation holds this one back.
            if (!(error instanceof BrowserProtocolError) || error.protocolMessage !== 'Screencast is already active')
                throw error;
        });
        // The viewer can leave or fall behind while a navigation holds the start back.
        if (!this.#stream || this.#stream.paused) await this.#stopCast();
    }

    /** Ends the stream if no picture can be shown to be of the page, so the viewer does not wait on an old one. */
    #verify(): void {
        if (!this.#stream || this.#stream.paused) return;
        this.#verifying ??= setInterval(() => {
            if (this.#recaptures++ < MAX_RECAPTURES) void this.#recapture();
            else this.#stream?.fail(unavailable('Couldn’t get a live picture of the page'));
        }, VERIFY_MS).unref();
    }

    #verified(): void {
        clearInterval(this.#verifying);
        this.#verifying = undefined;
        this.#recaptures = 0;
    }

    #recaptureIn(ms: number): void {
        clearTimeout(this.#recapturing);
        this.#recapturing = setTimeout(() => {
            this.#recapturing = undefined;
            void this.#recapture();
        }, ms).unref();
    }

    /** Sends the page again even if it is still. */
    async #recapture(): Promise<void> {
        const stream = this.#stream;
        if (!stream || stream.paused) return;
        void this.#stopCast();
        // Without a capture the viewer would keep an old picture. Closing lets it attach again.
        await this.#startCast().catch(() => stream.close());
    }

    async #stopCast(): Promise<void> {
        await this.pipe.send('Page.stopScreencast', {}, this.sessionId).catch(() => undefined);
    }

    #captured({ data, sessionId, metadata }: ScreencastFrame): void {
        if (!this.#stream) return;
        // Chromium holds frames back until they are acknowledged. A slow viewer replaces them here instead.
        void this.pipe.send('Page.screencastFrameAck', { sessionId }, this.sessionId).catch(() => undefined);
        const url = this.#url;
        if (!isPresentable(url)) return;
        const { deviceWidth, deviceHeight, pageScaleFactor: scale } = metadata;
        const { width, height } = this.#viewport ?? this.#autoSize;
        // A screenshot resizes the page for a moment, and the first frames after a viewport change can show the old size.
        if (Math.abs(deviceWidth - width) > 1 || Math.abs(deviceHeight - height) > 1 || !(scale > 0)) return;
        // Encoding can finish after the page or the capture changed. The time is that of the picture itself, and a
        // picture without a usable one could be of an earlier page.
        const at = typeof metadata.timestamp === 'number' ? metadata.timestamp * 1000 : Number.NaN;
        if (!(at >= this.#since && at <= Date.now() + MAX_LEAD_MS)) return;
        if (data.length > MAX_HOSTED_BROWSER_JPEG_LENGTH) return;
        this.#verified();
        this.#stream.offer({
            sequence: ++this.#sequence,
            revision: this.#revision,
            url,
            data,
            // Unlike the layout metrics, this includes the scrollbars, which the image shows.
            crop: {
                x: metadata.scrollOffsetX,
                y: metadata.scrollOffsetY,
                width: deviceWidth / scale,
                height: deviceHeight / scale,
            },
        });
    }

    async #present({ sequence, revision, url, data, crop }: CapturedFrame): Promise<HostedBrowserFrame | undefined> {
        const { url: listed, back, forward } = await this.history();
        // The page or the viewer can change meanwhile, which moves the revision and has a capture of its own.
        if (revision !== this.#revision || url !== this.#url) return;
        // History already points at an entry that is loading, and nothing is painted if that load is canceled.
        if (listed !== url && !this.#recapturing) this.#recaptureIn(SETTLE_MS);
        // A page can lay out wider than the emulated device, so navigation alone can change the mapping.
        if (this.#shown && (this.#shown.width !== crop.width || this.#shown.height !== crop.height)) {
            void this.#cancelPointer();
            this.#revision++;
        }
        this.#shown = crop;
        return {
            sequence,
            revision: this.#revision,
            format: 'jpeg',
            data: Buffer.from(data, 'base64'),
            url,
            ...(this.#favicon && { favicon: this.#favicon }),
            controls: {
                canGoBack: back !== undefined,
                canGoForward: forward !== undefined,
                viewport: this.#viewport,
            },
            crop,
        };
    }

    async #control(request: HostedBrowserControl, revision: number | undefined, admit: () => void): Promise<void> {
        if (request.action === 'pointer' && request.phase === 'cancel') {
            admit();
            await this.#cancelPointer();
            return;
        }
        const pointerAdmission = this.#pointerAdmission;
        if (this.#waiting >= MAX_WAITING_CONTROLS) throw conflict('The browser page is not keeping up with input');
        this.#waiting++;
        try {
            await this.act(request, () => {
                admit();
                if (
                    (request.action === 'pointer' || request.action === 'wheel') &&
                    pointerAdmission !== this.#pointerAdmission
                )
                    throw conflict('The mouse gesture was cancelled');
                if (!['click', 'scroll', 'type', 'key', 'pointer', 'wheel'].includes(request.action)) return;
                if (this.#navigating || !this.#shown || revision !== this.#revision)
                    throw conflict('The browser page changed since this frame');
                return this.#shown;
            });
        } finally {
            this.#waiting--;
        }
    }

    close(): Promise<void> {
        void this.#cancelPointer();
        this.#clearFavicon();
        return this.pipe.close();
    }

    async navigate(url: string): Promise<void> {
        await this.#cancelPointer();
        this.#clearFavicon();
        this.#navigating = true;
        const result = await this.pipe.send('Page.navigate', { url }, this.sessionId);
        if (result.errorText || result.isDownload) throw unavailable('The device browser couldn’t open this page');
    }

    async #page(method: string, params: object = {}): Promise<Record<string, unknown>> {
        const deadline = Date.now() + COMMAND_MS;
        for (;;) {
            try {
                return await this.pipe.send(method, params, this.sessionId);
            } catch (error) {
                if (
                    !(error instanceof BrowserProtocolError) ||
                    error.protocolMessage !== 'Not attached to an active page' ||
                    Date.now() >= deadline
                )
                    throw error;
                // Chromium briefly rejects commands while a navigation replaces its renderer.
                await new Promise(resolve => setTimeout(resolve, 25));
            }
        }
    }

    async history(): Promise<{ url?: string; back?: number; forward?: number }> {
        const { currentIndex, entries } = (await this.#page(
            'Page.getNavigationHistory'
        )) as unknown as NavigationHistory;
        return {
            url: entries[currentIndex]?.url,
            back: entries.slice(0, currentIndex).findLast(entry => isWebPage(entry.url))?.id,
            forward: entries.slice(currentIndex + 1).find(entry => isWebPage(entry.url))?.id,
        };
    }

    async traverse(action: 'back' | 'forward'): Promise<void> {
        const entryId = (await this.history())[action];
        if (entryId === undefined) return;
        await this.#cancelPointer();
        this.#clearFavicon();
        this.#navigating = true;
        await this.#page('Page.navigateToHistoryEntry', { entryId });
    }

    async reload(): Promise<void> {
        await this.#cancelPointer();
        this.#clearFavicon();
        this.#navigating = true;
        await this.#page('Page.reload');
    }

    async viewport(viewport: BrowserViewport | null, autoSize = HOSTED_BROWSER_AUTO_SIZE): Promise<void> {
        await this.#cancelPointer();
        // Auto has an explicit content size: headless window dimensions include browser chrome.
        const commands = viewport
            ? emulationCommands(viewport, 1, this.chromeMajor)
            : [
                  ...CLEAR_EMULATION,
                  ...emulationCommands({ ...autoSize, deviceScaleFactor: 1, mobile: false }, 1, this.chromeMajor),
              ];
        for (const { method, params } of commands) await this.pipe.send(method, params, this.sessionId);
        this.#viewport = viewport;
        if (!viewport) this.#autoSize = { ...autoSize };
        this.#visible = undefined;
        this.#invalidate();
        // Chromium may not send a still page again at its new size unless the capture restarts.
        await this.#recapture();
    }

    async visible(): Promise<VisualViewport> {
        const { cssVisualViewport } = await this.pipe.send('Page.getLayoutMetrics', {}, this.sessionId);
        return cssVisualViewport as VisualViewport;
    }

    async input(
        request: Extract<HostedBrowserRequest, { action: 'click' | 'scroll' }>,
        crop?: HostedBrowserCrop
    ): Promise<void> {
        // Input is relative to the visual viewport in CSS pixels, never JPEG pixels or device pixels.
        const visible = crop ? undefined : (this.#visible ?? (await this.visible()));
        const width = crop?.width ?? visible!.clientWidth;
        const height = crop?.height ?? visible!.clientHeight;
        const x = Math.min(width - 1, request.x * width);
        const y = Math.min(height - 1, request.y * height);
        if (request.action === 'scroll') {
            await this.pipe.send(
                'Input.dispatchMouseEvent',
                { type: 'mouseWheel', x, y, deltaX: 0, deltaY: request.deltaY },
                this.sessionId
            );
            return;
        }
        const mouse = { x, y, button: 'left', clickCount: 1 };
        await this.pipe.send(
            'Input.dispatchMouseEvent',
            { type: 'mousePressed', buttons: 1, ...mouse },
            this.sessionId
        );
        await this.pipe.send(
            'Input.dispatchMouseEvent',
            { type: 'mouseReleased', buttons: 0, ...mouse },
            this.sessionId
        );
    }

    async frame(): Promise<HostedBrowserReply> {
        try {
            return await this.#frame();
        } catch (error) {
            // Any page command can encounter the old renderer during a top-level navigation.
            if (error instanceof BrowserProtocolError && error.protocolMessage === 'Not attached to an active page')
                return {};
            throw error;
        }
    }

    async #frame(): Promise<HostedBrowserReply> {
        const { targetInfo } = (await this.pipe.send('Target.getTargetInfo', { targetId: this.targetId })) as {
            targetInfo?: { url?: string };
        };
        const url = targetInfo?.url;
        if (!isPresentable(url)) return {};
        const history = await this.history();
        const visible = await this.visible();
        const ratio = this.#viewport?.deviceScaleFactor || 1;
        // Keep the encoded surface within Auto's pixel budget, including high-DPR devices.
        const scale = Math.min(1, WIDTH / visible.clientWidth, HEIGHT / visible.clientHeight) / ratio;
        const { data } = await this.pipe.send(
            'Page.captureScreenshot',
            {
                format: 'jpeg',
                quality: JPEG_QUALITY,
                captureBeyondViewport: false,
                clip: {
                    x: visible.pageX,
                    y: visible.pageY,
                    width: visible.clientWidth,
                    height: visible.clientHeight,
                    scale,
                },
            },
            this.sessionId
        );
        if (typeof data !== 'string' || data.length > MAX_HOSTED_BROWSER_JPEG_LENGTH) {
            throw unavailable('The browser frame is too large');
        }
        this.#visible = visible;
        // The screenshot resized the page for a moment, and a stream drops what was painted meanwhile.
        void this.#recapture();
        return {
            frame: {
                jpeg: data,
                url,
                controls: {
                    canGoBack: history.back !== undefined,
                    canGoForward: history.forward !== undefined,
                    viewport: this.#viewport,
                },
            },
        };
    }
}

async function launch(
    executable: string,
    useSystemUser: boolean,
    signal: AbortSignal,
    onClose: () => void
): Promise<HostedTab> {
    const { program, prefix, profile, dispose } = await prepareBrowserLaunch(executable, useSystemUser, signal);
    let pipe: DebugPipe | undefined;
    let rootRefused = false;
    let ready = false;
    try {
        signal.throwIfAborted();
        const child = spawn(
            program,
            [
                ...prefix,
                '--headless',
                '--remote-debugging-pipe',
                `--user-data-dir=${profile}`,
                `--window-size=${WIDTH},${HEIGHT}`,
                '--no-first-run',
                '--disable-background-networking',
                'about:blank',
            ],
            {
                cwd: profile,
                detached: true,
                env: { HOME: profile, LANG: 'C.UTF-8', PATH: '/usr/bin:/bin' },
                stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
            }
        );
        // Recognize Chrome’s refusal without retaining or forwarding its stderr. An explicit launcher can drop privileges.
        let stderrTail = '';
        child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
            if (rootRefused) return;
            const output = stderrTail + chunk;
            rootRefused = output.includes(CHROMIUM_ROOT_REFUSAL);
            stderrTail = output.slice(1 - CHROMIUM_ROOT_REFUSAL.length);
        });
        // During startup the request owns cleanup so the browser's diagnostic can reach the caller.
        pipe = new DebugPipe(child, dispose, signal, () => {
            if (ready) onClose();
        });
        const { targetInfos } = (await pipe.send('Target.getTargets')) as {
            targetInfos?: { targetId: string; type: string; url: string }[];
        };
        const targetId = targetInfos?.find(target => target.type === 'page' && target.url === 'about:blank')?.targetId;
        if (typeof targetId !== 'string') throw unavailable('The device browser didn’t create a page');
        const { sessionId } = await pipe.send('Target.attachToTarget', { targetId, flatten: true });
        if (typeof sessionId !== 'string') throw unavailable('The device browser didn’t open a page');
        await pipe.send('Browser.setDownloadBehavior', { behavior: 'deny' });
        const { product } = await pipe.send('Browser.getVersion');
        const chromeMajor = typeof product === 'string' ? /\/(\d+)/.exec(product)?.[1] : undefined;
        const tab = new HostedTab(pipe, targetId, sessionId, chromeMajor ?? '120');
        await pipe.send('Page.enable', {}, sessionId);
        await tab.viewport(null);
        pipe.stopped.throwIfAborted();
        ready = true;
        return tab;
    } catch {
        if (pipe) await pipe.close();
        else await dispose();
        if (rootRefused) {
            throw unavailable('Run the Clowdy daemon as a non-root user to open Chromium', {
                reason: 'browser_running_as_root',
            });
        }
        throw unavailable('Couldn’t start Chromium with its sandbox on this device');
    }
}

/** Injected presentation authority; never derived from a session ID or viewer request lifetime. */
export interface HostedSessionScope {
    readonly lifetime: AbortSignal;
    authorize(actor: ActorContext, signal: AbortSignal): Promise<void>;
    assertCurrent(): void;
    closed?(): void;
}

interface Preview {
    scope?: HostedSessionScope;
    agent?: boolean;
    tab: Promise<HostedTab>;
    lifetime: AbortController;
    idle?: ReturnType<typeof setTimeout>;
    stream?: HostedBrowserStream;
    attaching: number;
    busy: boolean;
}

export class HostedBrowser {
    readonly #sessions = new Map<string, Preview>();
    readonly #retiring = new Set<Promise<void>>();
    #stopped = false;

    constructor(
        private readonly executable?: string | ((signal: AbortSignal) => Promise<string | undefined>),
        private readonly options: { useSystemUser?: boolean; idleMs?: number } = {}
    ) {}

    #reserve(key: string, signal: AbortSignal, scope?: HostedSessionScope): Preview {
        scope?.assertCurrent();
        scope?.lifetime.throwIfAborted();
        signal.throwIfAborted();
        if (this.#stopped || process.platform !== 'linux')
            throw unavailable('Browser preview is unavailable on this device');
        if (this.#sessions.size + this.#retiring.size >= MAX_SESSIONS)
            throw unavailable('Too many browser previews are open');
        const lifetime = new AbortController();
        // Reserve the session before discovery yields: close and competing opens see the same lifetime.
        const fresh: Preview = {
            scope,
            attaching: 0,
            busy: false,
            lifetime,
            tab: Promise.resolve().then(async () => {
                const executable =
                    typeof this.executable === 'function' ? await this.executable(lifetime.signal) : this.executable;
                lifetime.signal.throwIfAborted();
                signal.throwIfAborted();
                if (this.#stopped) throw unavailable('Browser preview is unavailable on this device');
                if (!executable || !isAbsolute(executable)) {
                    throw unavailable('Chrome or Chromium is not installed on this device', {
                        reason: HOSTED_BROWSER_NOT_INSTALLED,
                    });
                }
                const tab = await launch(executable, this.options.useSystemUser === true, lifetime.signal, () => {
                    if (this.#sessions.get(key) !== fresh) return;
                    this.#sessions.delete(key);
                    clearTimeout(fresh.idle);
                    fresh.lifetime.abort();
                });
                tab.onUnsafeInput = () => this.#retire(key, fresh);
                return tab;
            }),
        };
        this.#sessions.set(key, fresh);
        if (scope) {
            lifetime.signal.addEventListener('abort', () => scope.closed?.(), { once: true });
            const retire = () => void this.#retire(key, fresh);
            scope.lifetime.addEventListener('abort', retire, { once: true });
            lifetime.signal.addEventListener('abort', () => scope.lifetime.removeEventListener('abort', retire), {
                once: true,
            });
            if (scope.lifetime.aborted) retire();
        }
        return fresh;
    }

    /**
     * Admits an actor with a live check of the grant, which is a round trip to the relay. Do it once per attachment or
     * request, never per frame or input: the relay pushes a revocation, which aborts the scope's lifetime.
     */
    async #authorize(preview: Preview, actor: ActorContext, signal: AbortSignal): Promise<void> {
        this.#assertCurrent(preview, signal);
        await preview.scope?.authorize(actor, signal);
        this.#assertCurrent(preview, signal);
    }

    /** What an admitted attachment checks before each step, without leaving the device. */
    #assertCurrent(preview: Preview, signal: AbortSignal): void {
        signal.throwIfAborted();
        preview.scope?.assertCurrent();
        preview.scope?.lifetime.throwIfAborted();
        preview.lifetime.signal.throwIfAborted();
    }

    /** A new scoped manual target. Existing legacy sessions can never acquire scope retroactively. */
    async openScoped(
        actor: ActorContext,
        projectId: string,
        sessionId: string,
        url: string,
        scope: HostedSessionScope,
        signal: AbortSignal
    ): Promise<{ sessionId: string; tabId: string; url: string }> {
        if (!isWebPage(url)) throw new Error('unsupported');
        await scope.authorize(actor, signal);
        scope.assertCurrent();
        const key = this.#key(actor, projectId, sessionId);
        if (this.#sessions.has(key)) throw conflict('The browser session already exists');
        const preview = this.#reserve(key, signal, scope);
        preview.busy = true;
        try {
            const tab = await preview.tab;
            await this.#authorize(preview, actor, signal);
            await tab.agentNavigate(url, () => {
                signal.throwIfAborted();
                scope.assertCurrent();
                scope.lifetime.throwIfAborted();
                preview.lifetime.signal.throwIfAborted();
            });
            return await this.inspectAgentTarget(actor, projectId, sessionId, signal);
        } catch (error) {
            await this.#retire(key, preview);
            throw error;
        } finally {
            preview.busy = false;
            this.#touch(key, preview);
        }
    }

    async inspectAgentTarget(
        actor: ActorContext,
        projectId: string,
        sessionId: string,
        signal: AbortSignal
    ): Promise<{ sessionId: string; tabId: string; url: string }> {
        signal.throwIfAborted();
        const key = this.#key(actor, projectId, sessionId);
        const preview = this.#sessions.get(key);
        if (!preview) throw unavailable('The browser preview has closed');
        await this.#authorize(preview, actor, signal);
        const tab = await preview.tab;
        signal.throwIfAborted();
        if (this.#sessions.get(key) !== preview || preview.lifetime.signal.aborted)
            throw unavailable('The browser preview has closed');
        await this.#authorize(preview, actor, signal);
        const result = tab.agentOpened();
        return { sessionId, tabId: result.tabId!, url: result.url };
    }

    async createAgent(
        actor: ActorContext,
        projectId: string,
        url: string,
        broker: BrowserBroker,
        owner: BrowserOwner,
        lifetime: AbortSignal,
        operationSignal: AbortSignal,
        assertCurrent: () => void,
        presentation?: HostedSessionScope
    ): Promise<{
        leaseId: string;
        actionId: string;
        result: BrowserResult;
        release: () => void;
        sessionId: string;
        dispose: () => Promise<void>;
    }> {
        assertCurrent();
        lifetime.throwIfAborted();
        operationSignal.throwIfAborted();
        if (!isWebPage(url)) throw new Error('unsupported');
        const sessionId = randomUUID();
        const key = this.#key(actor, projectId, sessionId);
        if (presentation) await presentation.authorize(actor, operationSignal);
        const preview = this.#reserve(key, operationSignal, presentation);
        const targetLifetime = presentation?.lifetime ?? lifetime;
        const dispose = async () => {
            targetLifetime.removeEventListener('abort', abort);
            operationSignal.removeEventListener('abort', abort);
            await this.#retire(key, preview);
        };
        const abort = () => {
            void dispose();
        };
        targetLifetime.addEventListener('abort', abort, { once: true });
        operationSignal.addEventListener('abort', abort, { once: true });
        try {
            const opened = await this.attachAgent(actor, projectId, sessionId, broker, owner, lifetime, {
                operationSignal,
                initialUrl: url,
                allowNavigation: true,
                assertCurrent,
            });
            operationSignal.removeEventListener('abort', abort);
            return { ...opened, sessionId, dispose };
        } catch (error) {
            await dispose();
            throw error;
        }
    }

    /** Explicit admission to the actor's existing tab, independent of a viewer's stream. */
    async attachAgent(
        actor: ActorContext,
        projectId: string,
        sessionId: string,
        broker: BrowserBroker,
        owner: BrowserOwner,
        signal: AbortSignal,
        options: {
            operationSignal?: AbortSignal;
            initialUrl?: string;
            allowNavigation?: boolean;
            assertCurrent?: () => void;
        } = {}
    ): Promise<{ leaseId: string; actionId: string; result: BrowserResult; release: () => void }> {
        owner = { ...owner };
        options = { ...options };
        signal.throwIfAborted();
        const key = this.#key(actor, projectId, sessionId);
        const preview = this.#sessions.get(key);
        if (!preview) throw unavailable('The browser preview has closed');
        await this.#authorize(preview, actor, options.operationSignal ?? signal);
        if (preview.agent) throw conflict('The browser tab is already controlled');
        preview.agent = true;
        clearTimeout(preview.idle);
        let active = true;
        let initializing = true;
        let opening = true;
        let attachedTab: HostedTab | undefined;
        let probe: { leaseId: string; context: BrowserContext } | undefined;
        const check = () => {
            preview.scope?.assertCurrent();
            preview.scope?.lifetime.throwIfAborted();
            options.assertCurrent?.();
            if (initializing) options.operationSignal?.throwIfAborted();
            if (!active || signal.aborted || preview.lifetime.signal.aborted || this.#sessions.get(key) !== preview)
                throw unavailable('Browser attachment ended');
        };
        const release = () => {
            if (!active) return;
            active = false;
            signal.removeEventListener('abort', release);
            options.operationSignal?.removeEventListener('abort', release);
            preview.lifetime.signal.removeEventListener('abort', release);
            preview.agent = false;
            if (attachedTab?.onManualInput === release) attachedTab.onManualInput = undefined;
            broker.releaseAttachment(connection);
            this.#touch(key, preview);
        };
        const connection: BrowserConnection = {
            close: release,
            send: message => {
                if (message.type === 'end') {
                    release();
                    return;
                }
                if (message.type !== 'action') return;
                void (async () => {
                    check();
                    await this.#authorize(preview, actor, initializing ? (options.operationSignal ?? signal) : signal);
                    const tab = await preview.tab;
                    check();
                    const reply = async (result: BrowserResult | BrowserContext) => {
                        await this.#authorize(preview, actor, signal);
                        check();
                        broker.reply(connection, message.leaseId, message.actionId, result);
                    };
                    const action = message.action;
                    if (action.type === 'open') {
                        let result = tab.agentOpened();
                        if (opening && options.initialUrl && action.url === options.initialUrl) {
                            probe = undefined;
                            result = await tab.agentNavigate(action.url, () => {
                                check();
                                if (!broker.canAct(owner, message.leaseId))
                                    throw unavailable('Browser attachment ended');
                            });
                        } else if (action.url !== result.url) throw new Error('unsupported');
                        opening = false;
                        check();
                        await reply(result);
                    } else if (action.type === 'navigate') {
                        if (!options.allowNavigation || !action.url || action.history) throw new Error('unsupported');
                        probe = undefined;
                        const result = await tab.agentNavigate(action.url, () => {
                            check();
                            if (!broker.canAct(owner, message.leaseId)) throw unavailable('Browser attachment ended');
                        });
                        check();
                        await reply(result);
                    } else if (action.type === 'context') {
                        const result = await tab.agentContext(() => {
                            check();
                            if (!broker.canAct(owner, message.leaseId)) throw unavailable('Browser attachment ended');
                        });
                        check();
                        probe = { leaseId: message.leaseId, context: result };
                        await reply({ ...result, complete: false });
                    } else if (action.type === 'click') {
                        const result = await tab.agentClick(
                            action,
                            () => {
                                check();
                                if (!broker.canAct(owner, message.leaseId))
                                    throw unavailable('Browser attachment ended');
                            },
                            probe?.leaseId === message.leaseId ? probe.context : undefined
                        );
                        check();
                        await reply(result);
                    } else if (action.type === 'screenshot') {
                        const result = await tab.agentScreenshot(
                            action,
                            () => {
                                check();
                                if (!broker.canAct(owner, message.leaseId))
                                    throw unavailable('Browser attachment ended');
                            },
                            probe?.leaseId === message.leaseId ? probe.context : undefined
                        );
                        check();
                        await reply(result);
                    } else if (action.type === 'type' || action.type === 'key') {
                        const result = await tab.agentInput(
                            action,
                            () => {
                                check();
                                if (!broker.canAct(owner, message.leaseId))
                                    throw unavailable('Browser attachment ended');
                            },
                            probe?.leaseId === message.leaseId ? probe.context : undefined
                        );
                        check();
                        await reply(result);
                    } else if (action.type === 'observe') {
                        const result = await tab.agentObservation(
                            action,
                            () => {
                                check();
                                if (!broker.canAct(owner, message.leaseId))
                                    throw unavailable('Browser attachment ended');
                            },
                            probe?.leaseId === message.leaseId ? probe.context : undefined
                        );
                        check();
                        await reply(result);
                    }
                })().catch(error =>
                    broker.reply(
                        connection,
                        message.leaseId,
                        message.actionId,
                        undefined,
                        error instanceof Error ? error.message : 'Browser attachment ended'
                    )
                );
            },
        };
        signal.addEventListener('abort', release, { once: true });
        options.operationSignal?.addEventListener('abort', release, { once: true });
        preview.lifetime.signal.addEventListener('abort', release, { once: true });
        try {
            const tab = await preview.tab;
            check();
            attachedTab = tab;
            tab.onManualInput = release;
            const opened = await broker.openAttached(
                owner,
                projectId,
                options.initialUrl ?? tab.agentOpened().url,
                options.operationSignal ?? signal,
                connection,
                {
                    type: 'hello',
                    version: BROWSER_CONTRACT_VERSION,
                    actions: [
                        'open',
                        'observe',
                        'context',
                        'type',
                        'key',
                        'screenshot',
                        'click',
                        ...(options.allowNavigation ? ['navigate'] : []),
                    ],
                }
            );
            initializing = false;
            options.operationSignal?.removeEventListener('abort', release);
            return { ...opened, release };
        } catch (error) {
            release();
            throw error;
        }
    }

    async request(
        actor: ActorContext,
        projectId: string,
        request: HostedBrowserRequest,
        signal: AbortSignal
    ): Promise<HostedBrowserReply> {
        const key = this.#key(actor, projectId, request.sessionId);
        let preview = this.#sessions.get(key);
        if (preview) await this.#authorize(preview, actor, signal);
        if (request.action === 'close') {
            if (preview) await this.#retire(key, preview);
            return {};
        }
        signal.throwIfAborted();
        if (this.#stopped || process.platform !== 'linux') {
            throw unavailable('Browser preview is unavailable on this device');
        }
        if (!preview) {
            if (request.action !== 'open') throw unavailable('The browser preview has closed');
            preview = this.#reserve(key, signal);
        }
        if (preview.busy) throw conflict('The browser preview is handling another action');
        preview.busy = true;
        clearTimeout(preview.idle);
        const active = preview;
        const abort = () => void this.#retire(key, active);
        if (request.action === 'open') signal.addEventListener('abort', abort, { once: true });
        try {
            const tab = await active.tab;
            active.lifetime.signal.throwIfAborted();
            await this.#authorize(active, actor, signal);
            if (request.action !== 'frame') await tab.act(request);
            const result = await tab.frame();
            await this.#authorize(active, actor, signal);
            return result;
        } catch (error) {
            const interrupted = active.lifetime.signal.aborted;
            await this.#retire(key, active);
            if (interrupted) throw unavailable('The browser preview has closed');
            throw error;
        } finally {
            signal.removeEventListener('abort', abort);
            active.busy = false;
            this.#touch(key, active);
        }
    }

    /**
     * Attaches a viewer to a live session of this actor and project. The stream ends when `signal` aborts, when it is
     * closed and when the session ends. The session outlives it for the idle time, so the viewer can attach again.
     *
     * `next` throws `unavailable` when no picture of the page can be verified, for one in a browser that does not send
     * capture times. The tab stays: `request`, which serves `POST /v1/projects/:projectId/browser-preview`, does not
     * depend on the stream and still returns snapshots and takes input.
     */
    async subscribe(
        actor: ActorContext,
        projectId: string,
        sessionId: string,
        signal: AbortSignal,
        capture: HostedBrowserCapture = {}
    ): Promise<HostedBrowserStream> {
        signal.throwIfAborted();
        const key = this.#key(actor, projectId, sessionId);
        const preview = this.#sessions.get(key);
        if (!preview) throw unavailable('The browser preview has closed');
        await this.#authorize(preview, actor, signal);
        if (preview.attaching >= MAX_ATTACHING) throw conflict('The browser preview is attaching other viewers');
        // The idle time does not end the session meanwhile, and goes on however this ends.
        preview.attaching++;
        try {
            const tab = await preview.tab;
            signal.throwIfAborted();
            if (this.#sessions.get(key) !== preview) throw unavailable('The browser preview has closed');
            this.#assertCurrent(preview, signal);
            const stream = await tab.stream(
                signal,
                capture,
                () => this.#touch(key, preview),
                () => this.#assertCurrent(preview, signal)
            );
            // A later viewer may already have replaced this one.
            if (!stream.closed) preview.stream = stream;
            return stream;
        } finally {
            preview.attaching--;
            this.#touch(key, preview);
        }
    }

    #key({ workerScope, backendId, userId }: ActorContext, projectId: string, sessionId: string): string {
        return JSON.stringify([
            workerScope?.backendId,
            workerScope?.machineId,
            backendId,
            userId,
            projectId,
            sessionId,
        ]);
    }

    /** Restarts the idle time. A viewer waiting on a still page keeps the session, one that stopped reading does not. */
    #touch(key: string, preview: Preview): void {
        if (preview.agent || preview.busy || this.#sessions.get(key) !== preview) return;
        clearTimeout(preview.idle);
        preview.idle = setTimeout(() => {
            if (preview.attaching || preview.stream?.reading) this.#touch(key, preview);
            else void this.#retire(key, preview);
        }, this.options.idleMs ?? IDLE_MS).unref();
    }

    async stop(): Promise<void> {
        this.#stopped = true;
        await this.closeAll();
    }

    async closeAll(): Promise<void> {
        for (const [key, preview] of this.#sessions) void this.#retire(key, preview);
        await Promise.all(this.#retiring);
    }

    #retire(key: string, preview: Preview): Promise<void> {
        if (this.#sessions.get(key) !== preview) return Promise.resolve();
        this.#sessions.delete(key);
        clearTimeout(preview.idle);
        preview.lifetime.abort();
        const done = preview.tab.then(tab => tab.close()).catch(() => undefined);
        this.#retiring.add(done);
        void done.then(() => this.#retiring.delete(done));
        return done;
    }
}
