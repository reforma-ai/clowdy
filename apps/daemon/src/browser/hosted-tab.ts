import { insertBrowserText, pressBrowserKey } from '@clowdy/lib/browserInput';
import { HOSTED_BROWSER_AUTO_SIZE, MAX_HOSTED_BROWSER_JPEG_LENGTH } from '@clowdy/protocol';
import { CLEAR_EMULATION, emulationCommands } from '@clowdy/protocol/browserEmulation';
import { hostedBrowserStreamControlSchema } from '@clowdy/protocol/hostedBrowserStream';

import { CommandError, conflict, unavailable } from '../errors';
import { BrowserProtocolError, isReplacingPage, throughNavigation } from './cdp-pipe';
import { HostedAgent } from './hosted-agent';
import { loadHostedBrowserFavicon } from './hosted-favicon';
import { HostedPointer } from './hosted-pointer';
import { HostedBrowserStream } from './hosted-stream';
import { isPresentable, isWebPage } from './hosted-url';

import type { BrowserInputHost } from '@clowdy/lib/browserInput';
import type { DesktopTabSize, HostedBrowserReply, HostedBrowserRequest } from '@clowdy/protocol';
import type { BrowserViewport } from '@clowdy/protocol/browserDevices';
import type { CdpPipe, HostedTabPipe } from './cdp-pipe';
import type {
    CapturedFrame,
    HostedBrowserCapture,
    HostedBrowserControl,
    HostedBrowserCrop,
    HostedBrowserFrame,
} from './hosted-stream';

const { width: WIDTH, height: HEIGHT } = HOSTED_BROWSER_AUTO_SIZE;
const JPEG_QUALITY = 65;
/**
 * How sharp a stream's pictures are: image pixels for each CSS pixel of the page, at most `pixels` in all. Chromium never
 * draws more than its screen has. A still page is sharp on a high-density display, where a text page of 720×904 takes
 * about 370 KB. A moving one is lighter, so it keeps up over a slow connection. A picture too large to send takes the next.
 */
const STILL = 0;
const MOVING = 1;
const DETAILS = [
    { ratio: 2, quality: 85, pixels: 4_000_000 },
    { ratio: 1.5, quality: 65, pixels: 2_000_000 },
    { ratio: 1, quality: 50, pixels: 1_500_000 },
] as const;
/** This many pictures within this time are a page that moves, unlike a click or a blinking cursor. */
const MOVING_FRAMES = 4;
const MOVING_MS = 300;
/** How long a page that moved must be still before it is sent sharp. */
const STILL_MS = 250;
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
    id?: string;
    parentId?: string;
    url: string;
    urlFragment?: string;
    /** The address that failed to load, when the browser shows its error page. */
    unreachableUrl?: string;
}

export interface HostedTabOptions {
    /** Desktop app tabs skip daemon-owned `HostedAgent` and isolated-world favicon scripts. */
    desktop?: boolean;
    /** Initial page address for an already-open tab. */
    url?: string;
    /** Initial page CSS size and device viewport for an already-open tab. */
    size?: DesktopTabSize;
    /** Sizes the page through the desktop app's `viewport` request instead of direct Emulation calls. */
    setViewport?: (
        viewport: BrowserViewport | null,
        autoSize: { width: number; height: number }
    ) => Promise<DesktopTabSize>;
}

/** One page of a device's browser: the picture its viewer sees, and the user's input. */
export class HostedTab {
    readonly #agent?: HostedAgent;
    /** The user took over with deliberate input, or the page can no longer take any. */
    onManualInput?: () => void;
    /** Input was left half done, for one a button without a release. The owner ends the tab. */
    onUnsafeInput?: () => Promise<void>;
    #unsafe = false;
    readonly #desktop: boolean;
    readonly #setViewport?: HostedTabOptions['setViewport'];
    #mainFrameId: string;
    #pageSize?: { width: number; height: number };
    readonly #input: BrowserInputHost;
    #pointerDocument = 0;
    #pointerAdmission = 0;
    /** The viewer sent a press and no release yet, also when the page has lost the button since. */
    #holding = false;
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
    /** The index in `DETAILS` that the capture runs at. */
    #detail: number = STILL;
    #moving = false;
    /** When the latest pictures of a page that is not known to move came. */
    #painted: number[] = [];
    #stilling?: ReturnType<typeof setTimeout>;
    #tail: Promise<unknown> = Promise.resolve();
    #waiting = 0;

    constructor(
        private readonly pipe: HostedTabPipe,
        private readonly targetId: string,
        private readonly sessionId: string,
        private readonly chromeMajor: string,
        options: HostedTabOptions = {}
    ) {
        this.#desktop = options.desktop === true;
        this.#setViewport = options.setViewport;
        this.#mainFrameId = targetId;
        if (options.url !== undefined) this.#url = options.url;
        if (options.size) {
            this.#pageSize = { width: options.size.width, height: options.size.height };
            this.#viewport = options.size.viewport;
        }
        this.#input = {
            // Releases run on this original session even after admission ends.
            send: (method, params) => pipe.send(method, params, sessionId),
            failClosed: () => this.#failClosed(),
        };
        if (!this.#desktop) {
            this.#agent = new HostedAgent({
                pipe: pipe as CdpPipe,
                targetId,
                sessionId,
                input: this.#input,
                url: () => this.#url,
                unsafe: () => this.#unsafe,
                cancelPointer: () => this.#cancelPointer(),
            });
        }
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

    get agent(): HostedAgent {
        if (!this.#agent) throw unavailable('The browser preview is unavailable for agent control');
        return this.#agent;
    }

    /** Applies an asynchronous size change reported by the desktop app. */
    updateSize(size: DesktopTabSize): void {
        const sameViewport = JSON.stringify(this.#viewport) === JSON.stringify(size.viewport);
        if (
            this.#pageSize &&
            this.#pageSize.width === size.width &&
            this.#pageSize.height === size.height &&
            sameViewport
        )
            return;
        this.#pageSize = { width: size.width, height: size.height };
        this.#viewport = size.viewport;
        this.#visible = undefined;
        this.#invalidate();
        void this.#recapture();
    }

    /** Best-effort metadata stays outside the frame and action lines. */
    #loadFavicon(): void {
        if (this.#desktop) return;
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
        this.#agent?.observe(method, params);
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
            const frame = params.frame as PageFrame | undefined;
            if (!frame || typeof frame.url !== 'string') return;
            this.#pointerDocument++;
            void this.#cancelPointer();
            if (frame.parentId) return;
            this.#clearFavicon();
            if (typeof frame.id === 'string' && frame.id) {
                this.#faviconFrameId = frame.id;
                this.#mainFrameId = frame.id;
            }
            this.#url = frame.unreachableUrl ?? frame.url + (frame.urlFragment ?? '');
            this.#navigating = false;
            this.#invalidate();
            void this.#stopCast();
            this.#since = Date.now() + REPLACED_MS;
            this.#recaptureIn(REPLACED_MS);
        }
        if (method === 'Page.domContentEventFired') this.#loadFavicon();
        if (params.frameId !== this.#mainFrameId) return;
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

    /**
     * The user's own typing, into whatever the page focused. Unlike the agent's, it needs no page permit, so a page may
     * have frames, and it may move the page on: a search box that rewrites the address must not refuse the next key.
     */
    async #type(request: Extract<HostedBrowserControl, { action: 'type' | 'key' }>): Promise<void> {
        const admitted = () => undefined;
        if (request.action === 'type')
            await insertBrowserText(this.#input, { type: 'type', ref: null, text: request.text }, admitted);
        else await pressBrowserKey(this.#input, { type: 'key', ref: null, key: request.key }, admitted);
    }

    async #failClosed(): Promise<void> {
        this.#unsafe = true;
        this.onManualInput?.();
        if (this.onUnsafeInput) await this.onUnsafeInput();
        else await this.pipe.close();
    }

    /** Pushes the page's frames to one viewer. A viewer that attaches again replaces its earlier stream. */
    async stream(
        signal: AbortSignal,
        capture: HostedBrowserCapture,
        active: () => void,
        assertCurrent?: () => void
    ): Promise<HostedBrowserStream> {
        let onPipeStopped: (() => void) | undefined;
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
                    if (onPipeStopped) this.pipe.stopped.removeEventListener('abort', onPipeStopped);
                    if (this.#stream !== closing) return;
                    this.#stream = undefined;
                    void this.#cancelPointer();
                    this.#clearFavicon();
                    this.#verified();
                    this.#still();
                    void this.#stopCast();
                },
            },
            [signal]
        );
        if (stream.closed) return stream;
        onPipeStopped = () => {
            if (this.pipe.stopped.reason instanceof CommandError) stream.fail(this.pipe.stopped.reason);
            else stream.close();
        };
        if (this.pipe.stopped.aborted) {
            onPipeStopped();
            return stream;
        }
        this.pipe.stopped.addEventListener('abort', onPipeStopped, { once: true });
        this.#stream?.close();
        this.#stream = stream;
        // Input is for what this viewer has seen, not the one before.
        this.#invalidate();
        this.#capture = capture;
        this.#still();
        this.#loadFavicon();
        try {
            await this.#startCast();
        } catch (error) {
            stream.close();
            throw error;
        }
        return stream;
    }

    async #startCast(samePage = false): Promise<void> {
        // The upper limit is for a clock that was set back.
        const now = Date.now();
        if (!samePage) this.#since = Math.min(Math.max(this.#since, now), now + REPLACED_MS);
        this.#verify();
        const { width, height } = this.#size;
        const { ratio, quality, pixels } = DETAILS[this.#detail]!;
        const scale = Math.min(ratio, Math.sqrt(pixels / (width * height)));
        await this.#page('Page.startScreencast', {
            format: 'jpeg',
            quality,
            maxWidth: Math.round(width * scale),
            maxHeight: Math.round(height * scale),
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

    /** The page's own size, in CSS pixels. */
    get #size(): { width: number; height: number } {
        return this.#pageSize ?? this.#viewport ?? this.#autoSize;
    }

    /** Takes the page for a still one, so the next capture is sharp. */
    #still(): void {
        clearTimeout(this.#stilling);
        this.#stilling = undefined;
        this.#moving = false;
        this.#painted = [];
        this.#detail = STILL;
    }

    /** Captures a page that moves with less detail, and again with all of it once it is still. */
    #followMotion(): void {
        if (!this.#moving) {
            const now = performance.now();
            this.#painted = [...this.#painted.filter(at => now - at < MOVING_MS), now];
            if (this.#painted.length < MOVING_FRAMES) return;
            this.#moving = true;
            this.#painted = [];
            if (this.#detail < MOVING) {
                this.#detail = MOVING;
                void this.#recapture(true);
            }
        }
        clearTimeout(this.#stilling);
        this.#stilling = setTimeout(() => {
            // A viewer that fell behind gets a new picture when it reads again, which starts the wait anew.
            if (!this.#stream || this.#stream.paused) return;
            this.#still();
            void this.#recapture(true);
        }, STILL_MS).unref();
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

    /** Sends the page again even if it is still. Pictures of the same page that are on their way still count. */
    async #recapture(samePage = false): Promise<void> {
        const stream = this.#stream;
        if (!stream || stream.paused) return;
        void this.#stopCast();
        // Without a capture the viewer would keep an old picture. Closing lets it attach again.
        await this.#startCast(samePage).catch(() => stream.close());
    }

    async #stopCast(): Promise<void> {
        await this.pipe.send('Page.stopScreencast', {}, this.sessionId).catch(() => undefined);
    }

    #captured({ data, sessionId, metadata }: ScreencastFrame): void {
        if (!this.#stream || !metadata || typeof data !== 'string') return;
        // Chromium holds frames back until they are acknowledged. A slow viewer replaces them here instead.
        void this.pipe.send('Page.screencastFrameAck', { sessionId }, this.sessionId).catch(() => undefined);
        const url = this.#url;
        if (!isPresentable(url)) return;
        const { deviceWidth, deviceHeight, pageScaleFactor: scale } = metadata;
        const { width, height } = this.#size;
        // A screenshot resizes the page for a moment, and the first frames after a viewport change can show the old size.
        if (Math.abs(deviceWidth - width) > 1 || Math.abs(deviceHeight - height) > 1 || !(scale > 0)) return;
        // Encoding can finish after the page or the capture changed. The time is that of the picture itself, and a
        // picture without a usable one could be of an earlier page.
        const at = typeof metadata.timestamp === 'number' ? metadata.timestamp * 1000 : Number.NaN;
        if (!(at >= this.#since && at <= Date.now() + MAX_LEAD_MS)) return;
        if (data.length > MAX_HOSTED_BROWSER_JPEG_LENGTH) {
            if (this.#detail === DETAILS.length - 1) return;
            this.#detail++;
            void this.#recapture(true);
            return;
        }
        this.#verified();
        this.#followMotion();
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
            this.#holding = false;
            await this.#cancelPointer();
            return;
        }
        if (request.action === 'pointer' && request.phase !== 'move') this.#holding = request.phase === 'down';
        const hover = request.action === 'pointer' && request.phase === 'move' && !this.#holding;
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
        } catch (error) {
            // Nothing was meant by a move with no button down. Refusing it would cost the user the typing sent after it.
            if (hover && error instanceof CommandError && error.code === 'conflict') return;
            // The viewer lets go of the button when it hears of a refusal, without sending a release.
            this.#holding = false;
            throw error;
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

    #page(method: string, params: object = {}): Promise<Record<string, unknown>> {
        return throughNavigation(() => this.pipe.send(method, params, this.sessionId));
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
        if (this.#setViewport) {
            const size = await this.#setViewport(viewport, autoSize);
            this.#pageSize = { width: size.width, height: size.height };
            this.#viewport = size.viewport;
            this.#visible = undefined;
            this.#invalidate();
            await this.#recapture();
            return;
        }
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
            if (isReplacingPage(error)) return {};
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
