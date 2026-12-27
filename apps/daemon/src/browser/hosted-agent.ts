import { randomUUID } from 'node:crypto';
import { inputAcknowledgement, insertBrowserText, pressBrowserInput, pressBrowserKey } from '@clowdy/lib/browserInput';
import { BrowserSnapshot, observeBrowserPage } from '@clowdy/lib/browserObservation';
import { browserActionSchema, MAX_BROWSER_IMAGE_CHARS, MAX_HOSTED_BROWSER_JPEG_LENGTH } from '@clowdy/protocol';

import { unavailable } from '../errors';
import { safeImageDimensions } from '../imageDimensions';
import { throughNavigation } from './cdp-pipe';
import { isWebPage } from './hosted-url';

import type { BrowserInputHost } from '@clowdy/lib/browserInput';
import type { BrowserAction, BrowserContext, BrowserDocument, BrowserResult } from '@clowdy/protocol';
import type { CdpPipe } from './cdp-pipe';

const JPEG_QUALITY = 65;
const MAX_SCREENSHOT_SIDE = 4_000;
const MAX_SCREENSHOT_PIXELS = 16_000_000;
const NAVIGATION_MS = 10_000;
const NAVIGATION_POLL_MS = 25;
const MAX_FRAMES = 256;
const MAX_LOADED = 128;
/** Everything that decides which point of the page a click lands on. */
const GEOMETRY = ['clientWidth', 'clientHeight', 'pageX', 'pageY', 'offsetX', 'offsetY', 'scale', 'zoom'];

/** Throws once the agent may no longer act. */
type Check = () => void;
type Action<Type extends BrowserAction['type']> = Extract<BrowserAction, { type: Type }>;

interface FrameTree {
    frame: {
        id: string;
        url: string;
        urlFragment?: string;
        securityOrigin?: string;
        loaderId?: string;
        /** The address that failed to load, when the browser shows its error page. */
        unreachableUrl?: string;
    };
    childFrames?: FrameTree[];
}

/** What the agent needs of the tab it shares with the user. */
export interface HostedAgentHost {
    readonly pipe: CdpPipe;
    readonly targetId: string;
    readonly sessionId: string;
    readonly input: BrowserInputHost;
    url(): string;
    /** Input was left half done, so nothing may act on the page again. */
    unsafe(): boolean;
    cancelPointer(): Promise<void>;
}

const sameScope = (a: BrowserContext, b: BrowserContext) =>
    a.generation === b.generation && JSON.stringify(a.top) === JSON.stringify(b.top);

function isJpeg(data: string): boolean {
    const bytes = Buffer.from(data, 'base64');
    return (
        bytes.toString('base64') === data &&
        bytes.length >= 4 &&
        bytes.readUInt16BE(0) === 0xffd8 &&
        bytes.readUInt16BE(bytes.length - 2) === 0xffd9 &&
        !!safeImageDimensions(bytes, 'image/jpeg', MAX_SCREENSHOT_SIDE)
    );
}

/**
 * What an agent does with a hosted tab. An action needs a `permit`: the page scope that was approved. It is checked
 * against the page before the action and, where a result leaves the device, after it.
 */
export class HostedAgent {
    readonly #snapshot = new BrowserSnapshot();
    /** Changes with every document, so a permit names one page and not only its address. */
    #generation: string = randomUUID();
    #identity?: string;
    #navigation = 0;
    readonly #loaded = new Set<string>();

    constructor(private readonly host: HostedAgentHost) {}

    #send(method: string, params: object = {}): Promise<Record<string, unknown>> {
        return this.host.pipe.send(method, params, this.host.sessionId);
    }

    /** Follows the page. The tab passes on every event of its target. */
    observe(method: string, params: Record<string, unknown>): void {
        if (method === 'Page.lifecycleEvent' && params.name === 'load') {
            if (this.#loaded.size >= MAX_LOADED) this.#loaded.clear();
            this.#loaded.add(`${params.frameId}:${params.loaderId}`);
        }
        if (
            method === 'Page.frameNavigated' ||
            method === 'Page.frameAttached' ||
            method === 'Page.frameDetached' ||
            method === 'Page.navigatedWithinDocument'
        )
            this.#generation = randomUUID();
        if (method === 'Page.frameNavigated' && !(params.frame as { parentId?: string }).parentId)
            this.#snapshot.navigation();
    }

    act(action: BrowserAction, check: Check, permit?: BrowserContext): Promise<BrowserResult> {
        switch (action.type) {
            case 'observe':
                return this.observation(action, check, permit);
            case 'screenshot':
                return this.screenshot(action, check, permit);
            case 'click':
                return this.click(action, check, permit);
            case 'type':
            case 'key':
                return this.input(action, check, permit);
            default:
                throw new Error('unsupported');
        }
    }

    opened(): BrowserResult {
        return {
            url: this.host.url(),
            title: '',
            generation: this.#snapshot.generation,
            tabId: this.host.targetId,
        };
    }

    /** Complete only for a stable, top-only web page; framed and opaque scopes stay diagnostic. */
    async context(check: Check): Promise<BrowserContext> {
        check();
        let generation = this.#generation;
        const first = await this.#send('Page.getFrameTree');
        check();
        const second = await this.#send('Page.getFrameTree');
        check();
        const identity = JSON.stringify(second.frameTree);
        if (generation !== this.#generation || JSON.stringify(first.frameTree) !== identity)
            throw unavailable('Browser page changed');
        if (identity !== this.#identity) {
            this.#identity = identity;
            generation = this.#generation = randomUUID();
        }
        const documents: BrowserDocument[] = [];
        const read = (tree: FrameTree) => {
            const { id, url: address, securityOrigin } = tree?.frame ?? {};
            if (typeof id !== 'string' || typeof address !== 'string' || documents.length >= MAX_FRAMES)
                throw unavailable('Browser frame scope is unavailable');
            const url = URL.parse(address);
            const site = url && /^https?:$/.test(url.protocol) && url.origin === securityOrigin;
            documents.push(site ? { kind: 'site', origin: url.origin, generation } : { kind: 'opaque', generation });
            tree.childFrames?.forEach(read);
        };
        read(second.frameTree as FrameTree);
        const [top, ...frames] = documents;
        return { generation, top: top!, frames, complete: !frames.length && top!.kind === 'site' };
    }

    /** Holds an action to the page it was permitted for. */
    async #permitted(check: Check, permit?: BrowserContext): Promise<{ guard: Check; confirm: () => Promise<void> }> {
        const scope = await this.context(check);
        const holds = (context?: BrowserContext) => !!context && scope.complete && sameScope(context, scope);
        if (!holds(permit)) throw unavailable('Browser page scope changed or is unsupported');
        const guard = () => {
            check();
            if (this.host.unsafe() || scope.generation !== this.#generation) throw unavailable('Browser page changed');
        };
        return {
            guard,
            confirm: async () => {
                if (!holds(await this.context(guard))) throw unavailable('Browser page scope changed');
                guard();
            },
        };
    }

    async observation(action: Action<'observe'>, check: Check, permit?: BrowserContext): Promise<BrowserResult> {
        const { guard } = await this.#permitted(check, permit);
        const { pipe, sessionId, targetId } = this.host;
        const { targetInfo } = await pipe.send('Target.getTargetInfo', { targetId });
        guard();
        const { title } = targetInfo as { title: string };
        const result = await observeBrowserPage(
            this.#snapshot,
            {
                send: (method, params, session) => pipe.send(method, params, session ?? sessionId),
                getTitle: () => title,
                getURL: () => this.host.url(),
            },
            action,
            guard
        );
        return { ...result, tabId: targetId };
    }

    async input(action: Action<'type' | 'key'>, check: Check, permit?: BrowserContext): Promise<BrowserResult> {
        if (action.ref !== null) throw unavailable('Browser input requires a focused target');
        check();
        await this.host.cancelPointer();
        const { guard } = await this.#permitted(check, permit);
        if (action.type === 'type') await insertBrowserText(this.host.input, action, guard);
        else await pressBrowserKey(this.host.input, action, guard);
        guard();
        return this.opened();
    }

    async click(action: Action<'click'>, check: Check, permit?: BrowserContext): Promise<BrowserResult> {
        const parsed = browserActionSchema.parse(action);
        if (
            parsed.type !== 'click' ||
            'ref' in parsed.target ||
            (parsed.button ?? 'left') !== 'left' ||
            (parsed.count ?? 1) !== 1 ||
            parsed.modifiers?.length
        )
            throw new Error('unsupported');
        const { x, y } = parsed.target;
        const { guard, confirm } = await this.#permitted(check, permit);
        const initial = await this.#geometry(x, y, guard);
        const still = async () => {
            if ((await this.#geometry(x, y, guard)) !== initial) throw unavailable('Browser viewport changed');
        };
        const settled = async () => {
            await still();
            await confirm();
            await still();
        };
        await this.host.cancelPointer();
        await still();
        try {
            await inputAcknowledgement(this.#send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }));
        } catch (error) {
            await this.host.input.failClosed(error, 'press');
            throw error;
        }
        // The page can answer the pointer above it, by moving what the click was meant for.
        await settled();
        const mouse = { x, y, button: 'left', clickCount: 1 };
        await pressBrowserInput(
            this.host.input,
            'Input.dispatchMouseEvent',
            { type: 'mousePressed', buttons: 1, ...mouse },
            { type: 'mouseReleased', buttons: 0, ...mouse },
            guard
        );
        await settled();
        return this.opened();
    }

    async #geometry(x: number, y: number, guard: Check): Promise<string> {
        const metrics = await this.#send('Page.getLayoutMetrics');
        guard();
        const view = (metrics.cssVisualViewport ?? metrics.visualViewport ?? {}) as Record<string, number | undefined>;
        const { clientWidth = 0, clientHeight = 0 } = view;
        const values = GEOMETRY.map(key => view[key]);
        if (values.some(value => value !== undefined && !Number.isFinite(value)))
            throw unavailable('Browser viewport is unavailable');
        // Written so that a coordinate that is not a number is outside too.
        if (!(x >= 0 && y >= 0 && x < clientWidth && y < clientHeight))
            throw unavailable('Browser click is outside the viewport');
        return JSON.stringify(values);
    }

    /** Full viewport at native scale; the viewer's scaled Auto crop is intentionally separate. */
    async screenshot(action: Action<'screenshot'>, check: Check, permit?: BrowserContext): Promise<BrowserResult> {
        const parsed = browserActionSchema.parse(action);
        if (parsed.type !== 'screenshot' || parsed.clip || parsed.fullPage) throw new Error('unsupported');
        const { guard, confirm } = await this.#permitted(check, permit);
        const metrics = await this.#send('Page.getLayoutMetrics');
        guard();
        const viewport = (metrics.cssVisualViewport ?? metrics.visualViewport) as
            | { clientWidth?: number; clientHeight?: number }
            | undefined;
        const ratio = await this.#send('Runtime.evaluate', { expression: 'devicePixelRatio', returnByValue: true });
        guard();
        const scale = (ratio.result as { value?: number })?.value ?? 0;
        const width = (viewport?.clientWidth ?? 0) * scale;
        const height = (viewport?.clientHeight ?? 0) * scale;
        const fits = (side: number) => side >= 1 && side <= MAX_SCREENSHOT_SIDE;
        if (!fits(width) || !fits(height) || width * height > MAX_SCREENSHOT_PIXELS)
            throw unavailable('Browser viewport is too large to capture');
        const { data } = await this.#send('Page.captureScreenshot', {
            format: 'jpeg',
            quality: JPEG_QUALITY,
            fromSurface: true,
            captureBeyondViewport: false,
        });
        guard();
        if (
            typeof data !== 'string' ||
            data.length > Math.min(MAX_BROWSER_IMAGE_CHARS, MAX_HOSTED_BROWSER_JPEG_LENGTH) ||
            !isJpeg(data)
        )
            throw unavailable('The page capture is too large or invalid');
        await confirm();
        return { ...this.opened(), image: { mimeType: 'image/jpeg', data } };
    }

    /** Only committed destination metadata crosses the approval boundary after navigation. */
    async navigate(url: string, check: Check): Promise<BrowserResult> {
        browserActionSchema.parse({ type: 'navigate', url });
        if (!isWebPage(url)) throw new Error('unsupported');
        const navigation = ++this.#navigation;
        this.#loaded.clear();
        const guard = () => {
            check();
            if (navigation !== this.#navigation || this.host.unsafe())
                throw unavailable('Browser navigation was superseded');
        };
        guard();
        await this.#send('Page.setLifecycleEventsEnabled', { enabled: true });
        guard();
        const before = await this.#send('Page.getFrameTree');
        guard();
        const frameId = (before.frameTree as FrameTree | undefined)?.frame?.id;
        if (!frameId) throw unavailable('Browser navigation target is unavailable');
        try {
            const response = await this.#send('Page.navigate', { url });
            guard();
            if (response.errorText || response.isDownload || response.frameId !== frameId)
                throw unavailable('The device browser couldn’t open this page');
            return await this.#arrive(url, frameId, response.loaderId as string | undefined, guard);
        } catch (error) {
            // The page may be anywhere by now, so the tab does not go on.
            await this.host.input.failClosed(error, 'press');
            throw error;
        }
    }

    /** Waits until the navigation has committed and loaded, then reads where it ended. */
    async #arrive(url: string, frameId: string, loaderId: string | undefined, guard: Check): Promise<BrowserResult> {
        const deadline = Date.now() + NAVIGATION_MS;
        const readTree = async () => {
            const { frameTree } = await throughNavigation(() => {
                guard();
                return this.#send('Page.getFrameTree');
            }, deadline);
            guard();
            return frameTree as FrameTree | undefined;
        };
        for (;;) {
            const tree = await readTree();
            const frame = tree?.frame;
            const destination = frame && frame.url + (frame.urlFragment ?? '');
            // A navigation within the document has no loader and no load event.
            const committed =
                frame?.id === frameId &&
                !frame.unreachableUrl &&
                (loaderId
                    ? frame.loaderId === loaderId && this.#loaded.has(`${frameId}:${loaderId}`)
                    : destination === new URL(url).href);
            if (committed) {
                if (!destination || !isWebPage(destination)) throw unavailable('Browser destination is unavailable');
                const generation = this.#generation;
                const { targetId, pipe } = this.host;
                const { targetInfo } = await pipe.send('Target.getTargetInfo', { targetId });
                guard();
                const final = await readTree();
                if (generation !== this.#generation || JSON.stringify(tree) !== JSON.stringify(final))
                    throw unavailable('Browser page changed during navigation');
                const info = targetInfo as { url?: string; title?: string };
                if (info.url !== destination) throw unavailable('Browser destination changed');
                return {
                    ...this.opened(),
                    url: destination,
                    title: typeof info.title === 'string' ? info.title : '',
                };
            }
            if (Date.now() >= deadline) throw unavailable('Browser navigation timed out');
            await new Promise(resolve => setTimeout(resolve, NAVIGATION_POLL_MS));
        }
    }
}
