import { randomUUID } from 'node:crypto';
import { BROWSER_ERROR, browserCallTitleSchema, MAX_BROWSER_IMAGE_CHARS } from '@clowdy/protocol';
import { nativeImage, screen } from 'electron';

import { browserUrl } from './browser';
import { BrowserCursor } from './browserCursor';
import { BrowserFrameInventory } from './browserFrameInventory';
import { BrowserSnapshot } from './browserSnapshot';

import type { BrowserActionRequest, BrowserContext, BrowserImage, BrowserResult } from '@clowdy/protocol';
import type { WebContents } from 'electron';
import type { BrowserViews } from './browser';

type Phase = 'active' | 'paused' | 'handed_off';
type Notification = Phase | 'ended';
type InterruptCause = 'user' | 'control' | 'end';
type Point = { x: number; y: number };
type Target = Point | { ref: number };
const INPUT_ACK_TIMEOUT_MS = 2_000;
const RESOURCE_CLEANUP_TIMEOUT_MS = 6_000;

// This is an extra frame-replacement fence, not a document capability or input lock.
function selectedFrameIdentity(contents: WebContents): string | undefined {
    try {
        const frame = contents.mainFrame;
        const processId = frame.processId;
        const frameToken = frame.frameToken;
        if (
            frame.detached ||
            !Number.isInteger(processId) ||
            processId <= 0 ||
            typeof frameToken !== 'string' ||
            !frameToken
        )
            return undefined;
        return JSON.stringify([processId, frameToken]);
    } catch {
        return undefined;
    }
}

function visiblePoint(quad: number[], viewport: { clientWidth: number; clientHeight: number }, ref: number): Point {
    const xs = [quad[0], quad[2], quad[4], quad[6]];
    const ys = [quad[1], quad[3], quad[5], quad[7]];
    const left = Math.max(0, Math.min(...xs));
    const right = Math.min(viewport.clientWidth, Math.max(...xs));
    const top = Math.max(0, Math.min(...ys));
    const bottom = Math.min(viewport.clientHeight, Math.max(...ys));
    if (left >= right || top >= bottom) throw new Error(BROWSER_ERROR.offscreenRef(ref));
    return { x: (left + right) / 2, y: (top + bottom) / 2 };
}

function keyEvent(input: string): {
    key: string;
    code: string;
    windowsVirtualKeyCode: number;
    text?: string;
    modifiers: number;
} {
    const parts = input.split('+');
    const name = parts.pop() ?? '';
    const modifiers = parts.reduce((bits, part) => {
        const bitsByName: Record<string, number> = { alt: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, shift: 8 };
        const bit = bitsByName[part.toLowerCase()];
        if (bit === undefined) throw new Error('Unsupported browser key');
        return bits | bit;
    }, 0);
    const named: Record<string, [string, number, string?]> = {
        Enter: ['Enter', 13, '\r'],
        Tab: ['Tab', 9],
        Escape: ['Escape', 27],
        Backspace: ['Backspace', 8],
        Delete: ['Delete', 46],
        ArrowLeft: ['ArrowLeft', 37],
        ArrowUp: ['ArrowUp', 38],
        ArrowRight: ['ArrowRight', 39],
        ArrowDown: ['ArrowDown', 40],
        Home: ['Home', 36],
        End: ['End', 35],
        PageUp: ['PageUp', 33],
        PageDown: ['PageDown', 34],
        Space: ['Space', 32, ' '],
        ' ': ['Space', 32, ' '],
    };
    const mapping = named[name];
    if (mapping) {
        const [code, windowsVirtualKeyCode, text] = mapping;
        return {
            key: code === 'Space' ? ' ' : name,
            code,
            windowsVirtualKeyCode,
            modifiers,
            ...(text && !(modifiers & 7) && { text }),
        };
    }
    if (/^[a-z]$/i.test(name)) {
        const upper = name.toUpperCase();
        return {
            key: name,
            code: `Key${upper}`,
            windowsVirtualKeyCode: upper.charCodeAt(0),
            modifiers,
            ...(!(modifiers & 7) && { text: name }),
        };
    }
    if (/^[0-9]$/.test(name))
        return {
            key: name,
            code: `Digit${name}`,
            windowsVirtualKeyCode: name.charCodeAt(0),
            modifiers,
            ...(!(modifiers & 7) && { text: name }),
        };
    throw new Error('Unsupported browser key');
}

async function inputAcknowledgement<T>(
    promise: Promise<T>,
    blocked?: () => boolean,
    timeoutMs = INPUT_ACK_TIMEOUT_MS
): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                const timeout = () => {
                    if (blocked?.()) timer = setTimeout(timeout, timeoutMs);
                    else reject(new Error('Browser input timed out'));
                };
                timer = setTimeout(timeout, timeoutMs);
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}
interface Lease {
    id: string;
    run: string;
    chat: string;
    space: string;
    tab: string;
    contents: WebContents;
    view: BrowserViews;
    phase: Phase;
    epoch: number;
    controlEpoch: number;
    running: boolean;
    ended: boolean;
    input: boolean;
    pairPending: boolean;
    detached: boolean;
    cleanup: () => void;
    cancelNavigation?: () => void;
    userAt: number;
    userSerial: number;
    interrupts: Set<(cause: InterruptCause) => void>;
    dragging: boolean;
    snapshot: BrowserSnapshot;
    objects?: { group: string; sessions: Set<string | undefined> };
    dialog?: { type: string; message: string };
    notices: string[];
    logs: Array<{ level: string; text: string }>;
    pending?: Promise<unknown>;
    navigating: boolean;
    dismissing: boolean;
    answering: boolean;
    contextGeneration: string;
    localAttached: boolean;
    selectedFileUrl?: string;
    selectedFrameIdentity?: string;
    selectedFileGeneration?: string;
    callTitle?: string;
    inventory?: BrowserFrameInventory;
    inventoryStart?: Promise<void>;
    contextTokens?: { lease: string; inventory: string; generation: string; documents: Map<string, string> };
    cursor?: BrowserCursor;
    cursorStart?: Promise<void>;
    cursorNavigation?: Promise<void>;
    cursorState?: Promise<void>;
    cursorMovement?: Promise<void>;
    cursorFault: boolean;
    resourceCleanupFailed: boolean;
    detaching: boolean;
}

/** Local control remains attached only for the lifetime of a lease. */
export class BrowserAgent {
    readonly #leases = new Map<string, Lease>();
    readonly #quarantined = new Set<Lease>();
    readonly #dialogWaiters = new Map<string, () => void>();
    readonly #snapshots = new WeakMap<WebContents, BrowserSnapshot>();
    readonly #tabs = new Map<
        string,
        { view: BrowserViews; tab: string; space: string; cleanup: () => void; handoff?: 'pending' | 'done' }
    >();
    constructor(private readonly state: (id: string, phase: Notification) => void) {}

    viewForLease(id: string): BrowserViews | undefined {
        return this.#leases.get(id)?.view;
    }

    /** Update or clear the title for an existing lease; ended and unknown leases are ignored. */
    setCallTitle(id: string, title?: string): void {
        const lease = this.#leases.get(id);
        if (!lease || lease.ended) return;
        const parsed = title === undefined ? undefined : browserCallTitleSchema.safeParse(title);
        if (parsed && !parsed.success) return;
        const value = parsed?.data;
        if (lease.callTitle === value) return;
        lease.callTitle = value;
        lease.view.agentChanged();
    }

    bind(view: BrowserViews): void {
        view.onAgentInput = contents => {
            for (const lease of this.#leases.values())
                if (lease.contents === contents && !lease.input) {
                    lease.userAt = Date.now();
                    lease.userSerial++;
                    for (const interrupt of lease.interrupts) interrupt('user');
                }
        };
        view.agentState = id => {
            const isolated = [...this.#quarantined].find(item => item.view === view && item.tab === id);
            if (isolated)
                return isolated.resourceCleanupFailed
                    ? { phase: 'isolated', isolation: 'cleanup' }
                    : isolated.dialog
                      ? {
                            phase: 'isolated',
                            isolation: 'dialog',
                            retryAvailable: !isolated.dismissing && !isolated.answering,
                        }
                      : { phase: 'isolated', isolation: 'waiting' };
            const lease = [...this.#leases.values()].find(item => item.view === view && item.tab === id && !item.ended);
            if (lease) return { phase: lease.phase, ...(lease.callTitle && { callTitle: lease.callTitle }) };
            const tab = [...this.#tabs.values()].find(item => item.view === view && item.tab === id);
            return tab?.handoff === 'pending' ? { phase: 'handed_off' } : undefined;
        };
        view.onAgentCommand = (id, command) => {
            const isolated = [...this.#quarantined].find(item => item.view === view && item.tab === id);
            if (isolated) {
                if (command === 'retry' && isolated.dialog && !isolated.resourceCleanupFailed)
                    this.#beginDismiss(isolated);
                if (command === 'close' && !isolated.contents.isDestroyed()) isolated.contents.close();
                return;
            }
            if (command === 'retry' || command === 'close') return;
            const lease = [...this.#leases.values()].find(item => item.view === view && item.tab === id && !item.ended);
            if (command === 'done') {
                const tab = [...this.#tabs.values()].find(item => item.view === view && item.tab === id);
                if (tab?.handoff === 'pending') tab.handoff = 'done';
                if (!lease) {
                    view.agentChanged();
                    return;
                }
            }
            if (!lease) return;
            lease.epoch++;
            lease.controlEpoch++;
            for (const interrupt of lease.interrupts) interrupt('control');
            lease.phase = command === 'pause' ? 'paused' : 'active';
            if (lease.cursor) {
                const cursor = lease.cursor;
                const paused = lease.phase === 'paused';
                const previous = lease.cursorState ?? lease.cursorStart ?? Promise.resolve();
                // Interrupt a move immediately, then apply states in control-event order.
                const interrupt = paused && !lease.cursorStart ? cursor.setPaused(true) : Promise.resolve();
                const operation = Promise.all([previous, interrupt]).then(() => cursor.setPaused(paused));
                lease.cursorState = operation.catch(() => {
                    lease.cursorFault = true;
                });
            }
            this.state(lease.id, lease.phase);
            view.agentChanged();
        };
    }

    end(id: string): void {
        const lease = this.#leases.get(id);
        if (!lease) return;
        lease.ended = true;
        lease.epoch++;
        lease.controlEpoch++;
        lease.navigating = false;
        for (const interrupt of lease.interrupts) interrupt('end');
        this.#leases.delete(id);
        if (lease.running || lease.dialog || lease.answering || lease.cursor || lease.inventory) {
            this.#quarantined.add(lease);
            const saved = this.#tabs.get(lease.chat);
            if (
                (lease.running || lease.dialog || lease.answering) &&
                saved?.view === lease.view &&
                saved.tab === lease.tab
            ) {
                saved.cleanup();
                this.#tabs.delete(lease.chat);
            }
        }
        lease.cancelNavigation?.();
        lease.view.agentChanged();
        if (lease.dialog && !lease.answering && lease.contents.debugger.isAttached()) {
            this.#beginDismiss(lease);
        } else if (!lease.dialog && !lease.answering && !lease.pairPending && !lease.running) this.#detach(lease);
    }
    #beginDismiss(lease: Lease): void {
        if (lease.dismissing || lease.answering) return;
        lease.dismissing = true;
        lease.view.agentChanged();
        void this.#dismissOnEnd(lease)
            .catch(() => {
                // Keep the guarded page isolated until it closes or the dialog settles.
                console.warn('A browser dialog could not be dismissed; the tab remains isolated');
            })
            .finally(() => {
                lease.dismissing = false;
                if (!lease.pairPending && !lease.running && !lease.dialog) this.#detach(lease);
                lease.view.agentChanged();
            });
    }
    endAll(): void {
        for (const id of this.#leases.keys()) this.end(id);
    }
    #detach(lease: Lease): void {
        if (lease.detached || lease.detaching) return;
        if ((lease.cursor || lease.inventory) && !lease.contents.isDestroyed()) {
            if (lease.resourceCleanupFailed) return;
            lease.detaching = true;
            this.#quarantined.add(lease);
            const cursor = lease.cursor;
            const cursorCleanup = Promise.all([
                lease.cursorStart,
                lease.cursorNavigation,
                lease.cursorState,
                lease.cursorMovement?.catch(() => undefined),
            ]).then(() => cursor?.dispose());
            const inventoryCleanup = lease.inventory?.dispose() ?? Promise.resolve(true);
            const cleanup = Promise.all([cursorCleanup, inventoryCleanup]).then(([, clean]) => {
                if (!clean) throw new Error('Browser frame cleanup was uncertain');
            });
            void inputAcknowledgement(cleanup, undefined, RESOURCE_CLEANUP_TIMEOUT_MS).then(
                () => {
                    lease.detaching = false;
                    lease.cursor = undefined;
                    lease.inventory = undefined;
                    if (
                        lease.contents.isDestroyed() ||
                        (!lease.dialog && !lease.dismissing && !lease.answering && !lease.running && !lease.pairPending)
                    )
                        this.#finishDetach(lease);
                    else lease.view.agentChanged();
                },
                () => {
                    lease.detaching = false;
                    lease.resourceCleanupFailed = true;
                    if (lease.contents.isDestroyed()) this.#finishDetach(lease);
                    else lease.view.agentChanged();
                }
            );
            return;
        }
        this.#finishDetach(lease);
    }
    #finishDetach(lease: Lease): void {
        if (lease.detached) return;
        lease.detached = true;
        if (lease.contents.isDestroyed() && lease.inventory) void lease.inventory.dispose();
        this.#quarantined.delete(lease);
        lease.cleanup();
        lease.snapshot.detached();
        try {
            if (!lease.contents.isDestroyed() && lease.contents.debugger.isAttached()) lease.contents.debugger.detach();
        } catch {
            /* already detached */
        }
        lease.view.agentChanged();
    }
    async #dismissOnEnd(lease: Lease): Promise<void> {
        for (let i = 0; i < 10 && lease.dialog; i++) {
            await inputAcknowledgement(
                lease.contents.debugger.sendCommand('Page.handleJavaScriptDialog', { accept: false })
            );
            await new Promise(resolve => setTimeout(resolve, 0));
        }
        if (lease.dialog) throw new Error('Browser dialogs did not close');
    }
    #send(lease: Lease, method: string, params: object): Promise<unknown> {
        lease.input = true;
        try {
            return lease.contents.debugger.sendCommand(method, params);
        } finally {
            lease.input = false;
        }
    }
    async #pair(lease: Lease, method: string, press: object, release: object): Promise<void> {
        lease.pairPending = true;
        let pressed: Promise<unknown>;
        let released: Promise<unknown>;
        try {
            pressed = this.#send(lease, method, press);
        } catch (error) {
            pressed = Promise.reject(error);
        }
        try {
            released = this.#send(lease, method, release);
        } catch (error) {
            released = Promise.reject(error);
        }
        // Observe a failed press immediately, but wait for the release before
        // returning its error. A failed release must not wait for a hung press.
        const pressOutcome = pressed.then(
            () => undefined,
            error => ({ error })
        );
        try {
            try {
                await inputAcknowledgement(released, () => !!lease.dialog && !lease.ended);
            } catch (error) {
                if (!lease.contents.isDestroyed()) lease.contents.close();
                this.state(lease.id, 'ended');
                this.end(lease.id);
                throw error;
            }
            let outcome: Awaited<typeof pressOutcome>;
            try {
                outcome = await inputAcknowledgement(pressOutcome, () => !!lease.dialog && !lease.ended);
            } catch (error) {
                this.state(lease.id, 'ended');
                this.end(lease.id);
                throw error;
            }
            if (outcome) throw outcome.error;
        } finally {
            lease.pairPending = false;
        }
    }
    #check(lease: Lease, epoch: number): void {
        if (lease.ended || lease.epoch !== epoch || lease.phase !== 'active') throw new Error(BROWSER_ERROR.paused);
        if (!lease.view.agentVisible(lease.tab, lease.space)) throw new Error(BROWSER_ERROR.tabHidden);
    }
    async #moveCursor(lease: Lease, epoch: number, point: Point, serial: number): Promise<void> {
        if (!lease.cursor) {
            const cursor = new BrowserCursor(lease.contents.debugger);
            lease.cursor = cursor;
            const starting = cursor.start();
            lease.cursorStart = starting;
            try {
                await starting;
            } catch (error) {
                // start() may have registered a script before cleanup failed; do not release the page.
                lease.resourceCleanupFailed = true;
                try {
                    this.state(lease.id, 'ended');
                } finally {
                    this.end(lease.id);
                }
                throw error;
            } finally {
                lease.cursorStart = undefined;
            }
        }
        await lease.cursorNavigation;
        await lease.cursorState;
        if (lease.cursorFault) throw new Error('Browser cursor is unavailable');
        this.#check(lease, epoch);
        if (serial !== lease.userSerial) throw new Error(BROWSER_ERROR.paused);
        await lease.cursor.move(point);
        this.#check(lease, epoch);
        if (serial !== lease.userSerial) throw new Error(BROWSER_ERROR.paused);
    }
    async #captureImages(
        lease: Lease,
        epoch: number,
        capture: () => Promise<BrowserImage>
    ): Promise<{ image: BrowserImage; uiImage?: BrowserImage }> {
        const generation = lease.contextGeneration;
        const checkCapture = () => {
            this.#check(lease, epoch);
            if (generation !== lease.contextGeneration) throw new Error('Page changed during capture');
        };
        if (!lease.cursor) {
            const image = await capture();
            checkCapture();
            return { image };
        }
        await lease.cursorNavigation;
        checkCapture();
        if (lease.cursorFault) throw new Error('Browser cursor is unavailable');
        let image: BrowserImage;
        try {
            await lease.cursor.setVisible(false);
            checkCapture();
            image = await capture();
            checkCapture();
        } finally {
            try {
                await lease.cursor.setVisible(true);
            } catch (error) {
                lease.cursorFault = true;
                // biome-ignore lint/correctness/noUnsafeFinally: A failed restoration must fail the capture.
                throw error;
            }
        }
        checkCapture();
        const uiImage = await capture();
        checkCapture();
        return { image, uiImage };
    }
    async #element(
        lease: Lease,
        epoch: number,
        ref: number
    ): Promise<{ objectId: string; session?: string; point: Point }> {
        const issued = lease.snapshot.resolve(ref);
        const serial = lease.userSerial;
        if (!issued) throw new Error(BROWSER_ERROR.missingRef(ref));
        if (issued.generation !== lease.snapshot.generation) throw new Error(BROWSER_ERROR.staleRef(ref));
        const guard = () => {
            this.#check(lease, epoch);
            if (serial !== lease.userSerial) throw new Error(BROWSER_ERROR.paused);
            if (issued.generation !== lease.snapshot.generation) throw new Error(BROWSER_ERROR.staleRef(ref));
        };
        const send = (method: string, params: object) =>
            lease.contents.debugger.sendCommand(method, params, issued.session);
        let objectId: string;
        try {
            lease.objects!.sessions.add(issued.session);
            objectId = (
                await send('DOM.resolveNode', {
                    backendNodeId: issued.backendNodeId,
                    objectGroup: lease.objects!.group,
                })
            ).object.objectId;
        } catch {
            throw new Error(BROWSER_ERROR.staleRef(ref));
        }
        guard();
        const state = await send('Runtime.callFunctionOn', {
            objectId,
            functionDeclaration: `function() {
                const style = getComputedStyle(this);
                const rect = this.getBoundingClientRect();
                let opaque = true;
                let disabled = this.matches(':disabled');
                for (let node = this; node; node = node.parentElement || node.getRootNode().host) {
                    if (Number(getComputedStyle(node).opacity) === 0) opaque = false;
                    if (node.getAttribute('aria-disabled') === 'true') disabled = true;
                }
                return {connected: this.isConnected, disabled,
                    visible: opaque && style.visibility !== 'hidden' && style.display !== 'none' && rect.width > 0 && rect.height > 0};
            }`,
            returnByValue: true,
        });
        guard();
        if (!state.result?.value?.connected) throw new Error(BROWSER_ERROR.staleRef(ref));
        if (state.result.value.disabled) throw new Error(BROWSER_ERROR.disabledRef(ref));
        if (!state.result.value.visible) throw new Error(BROWSER_ERROR.hiddenRef(ref));
        try {
            await send('DOM.scrollIntoViewIfNeeded', { backendNodeId: issued.backendNodeId });
        } catch {
            guard();
            throw new Error(BROWSER_ERROR.offscreenRef(ref));
        }
        guard();
        const box = await send('DOM.getBoxModel', { backendNodeId: issued.backendNodeId });
        guard();
        const metrics = await send('Page.getLayoutMetrics', {});
        guard();
        const viewport = metrics.cssVisualViewport ?? metrics.visualViewport;
        const point = visiblePoint(box.model.content, viewport, ref);
        let hit: { backendNodeId: number } | undefined;
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                hit = await send('DOM.getNodeForLocation', {
                    x: Math.floor(point.x + (viewport.pageX ?? 0)),
                    y: Math.floor(point.y + (viewport.pageY ?? 0)),
                });
                break;
            } catch {
                guard();
                if (attempt === 2) throw new Error(BROWSER_ERROR.offscreenRef(ref));
                await new Promise(resolve => setTimeout(resolve, 50));
            }
        }
        guard();
        if (!hit) throw new Error(BROWSER_ERROR.offscreenRef(ref));
        if (hit.backendNodeId !== issued.backendNodeId) {
            const hitObject = await send('DOM.resolveNode', {
                backendNodeId: hit.backendNodeId,
                objectGroup: lease.objects!.group,
            });
            let contains: boolean;
            try {
                const comparison = await send('Runtime.callFunctionOn', {
                    objectId,
                    functionDeclaration: `function(hit) { for (let node = hit; node; node = node.parentNode || node.host) if (node === this) return true; return false; }`,
                    arguments: [{ objectId: hitObject.object.objectId }],
                    returnByValue: true,
                });
                contains = comparison.result?.value === true;
            } catch (error) {
                guard();
                if (!(error instanceof Error) || !error.message.includes('same JavaScript world')) throw error;
                // A hit in a different frame cannot be a DOM descendant of this target.
                contains = false;
            }
            guard();
            if (!contains) {
                const description = await send('DOM.describeNode', { backendNodeId: hit.backendNodeId });
                guard();
                const blocker =
                    lease.snapshot.describe(hit.backendNodeId, issued.session) ??
                    description.node.nodeName.toLowerCase();
                throw new Error(BROWSER_ERROR.coveredRef(ref, blocker));
            }
        }
        if (issued.session) {
            const frameId = lease.snapshot.frameForSession(issued.session);
            if (!frameId) throw new Error(BROWSER_ERROR.staleRef(ref));
            const rootSend = (method: string, params: object) => lease.contents.debugger.sendCommand(method, params);
            const owner = await rootSend('DOM.getFrameOwner', { frameId });
            guard();
            await rootSend('DOM.scrollIntoViewIfNeeded', { backendNodeId: owner.backendNodeId });
            guard();
            const frameBox = await rootSend('DOM.getBoxModel', { backendNodeId: owner.backendNodeId });
            guard();
            point.x += frameBox.model.content[0];
            point.y += frameBox.model.content[1];
            const rootMetrics = await rootSend('Page.getLayoutMetrics', {});
            guard();
            const rootViewport = rootMetrics.cssVisualViewport ?? rootMetrics.visualViewport;
            if (
                point.x < 0 ||
                point.y < 0 ||
                point.x >= rootViewport.clientWidth ||
                point.y >= rootViewport.clientHeight
            )
                throw new Error(BROWSER_ERROR.offscreenRef(ref));
            const rootHit = await rootSend('DOM.getNodeForLocation', {
                x: Math.floor(point.x + (rootViewport.pageX ?? 0)),
                y: Math.floor(point.y + (rootViewport.pageY ?? 0)),
            });
            guard();
            if (rootHit.backendNodeId !== owner.backendNodeId && rootHit.frameId !== frameId) {
                const description = await rootSend('DOM.describeNode', { backendNodeId: rootHit.backendNodeId });
                guard();
                const blocker =
                    lease.snapshot.describe(rootHit.backendNodeId) ?? description.node.nodeName.toLowerCase();
                throw new Error(BROWSER_ERROR.coveredRef(ref, blocker));
            }
        }
        return { objectId, session: issued.session, point };
    }
    async #point(lease: Lease, epoch: number, target: Target): Promise<Point> {
        return 'ref' in target ? (await this.#element(lease, epoch, target.ref)).point : target;
    }
    async #currentPoint(lease: Lease, epoch: number, ref: number): Promise<Point> {
        this.#check(lease, epoch);
        this.#checkTarget(lease, { ref });
        const issued = lease.snapshot.resolve(ref)!;
        const box = await lease.contents.debugger.sendCommand(
            'DOM.getBoxModel',
            { backendNodeId: issued.backendNodeId },
            issued.session
        );
        this.#check(lease, epoch);
        this.#checkTarget(lease, { ref });
        const metrics = await lease.contents.debugger.sendCommand('Page.getLayoutMetrics', {}, issued.session);
        this.#check(lease, epoch);
        this.#checkTarget(lease, { ref });
        const point = visiblePoint(box.model.content, metrics.cssVisualViewport ?? metrics.visualViewport, ref);
        if (issued.session) {
            const frameId = lease.snapshot.frameForSession(issued.session);
            if (!frameId) throw new Error(BROWSER_ERROR.staleRef(ref));
            const owner = await lease.contents.debugger.sendCommand('DOM.getFrameOwner', { frameId });
            const frameBox = await lease.contents.debugger.sendCommand('DOM.getBoxModel', {
                backendNodeId: owner.backendNodeId,
            });
            this.#check(lease, epoch);
            this.#checkTarget(lease, { ref });
            point.x += frameBox.model.content[0];
            point.y += frameBox.model.content[1];
        }
        return point;
    }
    #checkTarget(lease: Lease, target: Target): void {
        if ('ref' in target && lease.snapshot.resolve(target.ref)?.generation !== lease.snapshot.generation)
            throw new Error(BROWSER_ERROR.staleRef(target.ref));
    }
    execute(
        request: BrowserActionRequest & { action: { type: 'context' } },
        view: BrowserViews,
        activate?: boolean
    ): Promise<BrowserContext>;
    execute(
        request: BrowserActionRequest & { action: Exclude<BrowserActionRequest['action'], { type: 'context' }> },
        view: BrowserViews,
        activate?: boolean
    ): Promise<BrowserResult>;
    execute(
        request: BrowserActionRequest,
        view: BrowserViews,
        activate?: boolean
    ): Promise<BrowserResult | BrowserContext>;
    async execute(
        request: BrowserActionRequest,
        view: BrowserViews,
        activate = true
    ): Promise<BrowserResult | BrowserContext> {
        let lease = this.#leases.get(request.leaseId);
        if (lease) {
            if (
                lease.run !== request.runId ||
                lease.chat !== request.chatId ||
                lease.space !== request.spaceId ||
                lease.view !== view
            )
                throw new Error('Browser lease is unavailable');
            this.setCallTitle(lease.id, request.callTitle);
        }
        if (request.action.type === 'context') {
            if (!lease) throw new Error('Browser lease is unavailable');
            const epoch = lease.epoch;
            this.#check(lease, epoch);
            if (!lease.inventory) {
                const inventory = new BrowserFrameInventory(lease.contents.debugger);
                lease.inventory = inventory;
                lease.inventoryStart = inventory.start();
            }
            try {
                await lease.inventoryStart;
            } catch {
                try {
                    this.state(lease.id, 'ended');
                } finally {
                    this.end(lease.id);
                }
                throw new Error('Browser frame inventory is unavailable');
            }
            this.#check(lease, epoch);
            const generation = lease.contextGeneration;
            if (
                lease.localAttached &&
                (lease.contents.getURL() !== lease.selectedFileUrl ||
                    !lease.selectedFrameIdentity ||
                    selectedFrameIdentity(lease.contents) !== lease.selectedFrameIdentity)
            )
                lease.localAttached = false;
            const selectedFileUrl = lease.localAttached ? lease.selectedFileUrl : undefined;
            const context = await lease.inventory.snapshot(selectedFileUrl);
            this.#check(lease, epoch);
            if (generation !== lease.contextGeneration) throw new Error('Browser context changed');
            if (
                lease.localAttached &&
                (lease.contents.getURL() !== selectedFileUrl ||
                    selectedFrameIdentity(lease.contents) !== lease.selectedFrameIdentity)
            )
                lease.localAttached = false;
            if (lease.localAttached && context.top.kind === 'local-file') {
                if (lease.selectedFileGeneration && lease.selectedFileGeneration !== context.top.generation)
                    lease.localAttached = false;
                else lease.selectedFileGeneration = context.top.generation;
            }
            if (lease.contextTokens?.lease !== generation || lease.contextTokens.inventory !== context.generation)
                lease.contextTokens = {
                    lease: generation,
                    inventory: context.generation,
                    generation: randomUUID(),
                    documents: new Map(),
                };
            const tokens = lease.contextTokens;
            const present = new Set([context.top.generation, ...context.frames.map(frame => frame.generation)]);
            for (const token of tokens.documents.keys()) if (!present.has(token)) tokens.documents.delete(token);
            const document = (value: BrowserContext['top']): BrowserContext['top'] => {
                let token = tokens.documents.get(value.generation);
                if (!token) {
                    token = randomUUID();
                    tokens.documents.set(value.generation, token);
                }
                return { ...value, generation: token };
            };
            const root = document(context.top);
            const url = URL.parse(lease.contents.getURL());
            const top: BrowserContext['top'] =
                url &&
                (url.protocol === 'http:' || url.protocol === 'https:') &&
                root.kind === 'site' &&
                root.origin === url.origin
                    ? root
                    : url?.protocol === 'file:' &&
                        lease.localAttached &&
                        url.href === selectedFileUrl &&
                        root.kind === 'local-file'
                      ? root
                      : { kind: 'opaque', generation: root.generation };
            // Until OOPIF enumeration is proven complete, this context cannot authorize any page access.
            return { generation: tokens.generation, top, frames: context.frames.map(document), complete: false };
        }
        if (lease && request.action.type === 'dialog') {
            this.#check(lease, lease.epoch);
            if (!lease.dialog) throw new Error('No browser dialog is open');
            if (lease.answering) throw new Error('Browser dialog is busy');
            if (lease.dialog.type === 'unsupported' && request.action.action === 'accept')
                throw new Error('Unsupported browser dialogs can only be dismissed');
            if (request.action.text !== undefined) throw new Error('Prompt dialogs are not supported');
            const epoch = lease.controlEpoch;
            const answerLease = lease;
            lease.answering = true;
            let answer: Promise<unknown>;
            try {
                answer = lease.contents.debugger.sendCommand('Page.handleJavaScriptDialog', {
                    accept: request.action.action === 'accept',
                });
            } catch (error) {
                lease.answering = false;
                throw error;
            }
            void answer
                .finally(() => {
                    answerLease.answering = false;
                    if (answerLease.ended && answerLease.dialog) this.#beginDismiss(answerLease);
                    else if (
                        answerLease.ended &&
                        !answerLease.running &&
                        !answerLease.pairPending &&
                        !answerLease.dismissing
                    )
                        this.#detach(answerLease);
                })
                .catch(() => {});
            await inputAcknowledgement(answer);
            if (lease.ended || lease.phase !== 'active' || lease.controlEpoch !== epoch)
                throw new Error(BROWSER_ERROR.paused);
            if (!lease.view.agentVisible(lease.tab, lease.space)) throw new Error(BROWSER_ERROR.tabHidden);
            return this.#result(lease);
        }
        if (lease?.dialog) {
            this.#check(lease, lease.epoch);
            if (request.action.type === 'logs') return this.#result(lease, this.#readLogs(lease, request.action));
            throw new Error('A browser dialog is open. Answer it before continuing.');
        }
        if (this.#dialogWaiters.has(request.leaseId)) throw new Error('Browser tab is busy');
        let notify!: () => void;
        const opened = new Promise<'dialog'>(resolve => {
            notify = () => resolve('dialog');
        });
        this.#dialogWaiters.set(request.leaseId, notify);
        let current = lease;
        let stopTimer: ReturnType<typeof setTimeout> | undefined;
        let stopped!: (cause: InterruptCause) => void;
        const stop = new Promise<'ended'>(resolve => {
            stopped = cause => {
                if (cause === 'end' && !stopTimer)
                    stopTimer = setTimeout(() => resolve('ended'), INPUT_ACK_TIMEOUT_MS + 250);
            };
        });
        current?.interrupts.add(stopped);
        try {
            if (lease?.pending) {
                const pending = await Promise.race([
                    inputAcknowledgement(lease.pending.catch(() => undefined)).then(() => 'settled' as const),
                    opened,
                    stop,
                ]);
                if (pending === 'ended') throw new Error(BROWSER_ERROR.paused);
                if (pending === 'dialog' || lease.dialog)
                    return this.#result(lease, {
                        url: lease.contents.getURL(),
                        title: lease.contents.getTitle(),
                        generation: lease.snapshot.generation,
                        text: 'Action was not run. Answer the browser dialog and retry.',
                    });
            }
            const work = this.#execute(request, view, activate);
            if (!current) {
                current = this.#leases.get(request.leaseId);
                current?.interrupts.add(stopped);
            }
            const outcome = await Promise.race([work, opened, stop]);
            if (outcome === 'ended') throw new Error(BROWSER_ERROR.paused);
            lease = this.#leases.get(request.leaseId);
            if (outcome === 'dialog') {
                if (!lease) throw new Error('Browser lease is unavailable');
                lease.pending = work;
                void work
                    .finally(() => {
                        if (lease?.pending === work) lease.pending = undefined;
                    })
                    .catch(() => {});
                return this.#result(lease);
            }
            return lease ? this.#result(lease, outcome) : outcome;
        } finally {
            if (stopTimer) clearTimeout(stopTimer);
            current?.interrupts.delete(stopped);
            if (this.#dialogWaiters.get(request.leaseId) === notify) this.#dialogWaiters.delete(request.leaseId);
        }
    }
    #result(lease: Lease, result?: BrowserResult): BrowserResult {
        const notices = lease.notices.splice(0, 20);
        if (lease.dialog && notices.length < 20 && !notices.some(item => item.startsWith('Dialog:')))
            notices.push(`Dialog: ${lease.dialog.type}: ${lease.dialog.message}`.slice(0, 500));
        if (lease.logs.some(item => ['error', 'exception', 'network'].includes(item.level)) && notices.length < 20)
            notices.push('Page errors are waiting in logs');
        return {
            url: lease.contents.getURL(),
            title: lease.contents.getTitle(),
            generation: lease.snapshot.generation,
            ...result,
            ...(notices.length && { notices }),
        };
    }
    #readLogs(lease: Lease, action: Extract<BrowserActionRequest['action'], { type: 'logs' }>): BrowserResult {
        const matches = lease.logs.filter(item => !action.levels || action.levels.includes(item.level as any));
        const selected = matches.slice(-(action.limit ?? 100));
        const lines: string[] = [];
        const read = new Set<(typeof selected)[number]>();
        let size = 0;
        for (const item of selected) {
            const line = `[${item.level}] ${item.text}`;
            if (size + line.length + (lines.length ? 1 : 0) > 100_000) break;
            size += line.length + (lines.length ? 1 : 0);
            lines.push(line);
            read.add(item);
        }
        lease.logs = lease.logs.filter(item => !read.has(item));
        return {
            url: lease.contents.getURL(),
            title: lease.contents.getTitle(),
            generation: lease.snapshot.generation,
            text: lines.join('\n'),
        };
    }
    async #execute(request: BrowserActionRequest, view: BrowserViews, activate = true): Promise<BrowserResult> {
        let lease = this.#leases.get(request.leaseId);
        let completedHandoff = false;
        if (lease && request.action.type === 'open' && request.action.attachSelected)
            throw new Error('A browser tab is already controlled');
        if (lease && request.action.type === 'open' && activate) view.selectAgentTab(lease.tab, lease.space);
        if (!lease) {
            if (request.action.type !== 'open') throw new Error('Browser lease is unavailable');
            if (this.#leases.size + this.#quarantined.size >= 16)
                throw new Error('Too many browser tabs are controlled or waiting to finish');
            const previous = this.#tabs.get(request.chatId);
            if (previous?.handoff === 'pending') throw new Error(BROWSER_ERROR.paused);
            completedHandoff = previous?.handoff === 'done';
            const tab = view.agentTab(
                request.spaceId,
                previous?.view === view && previous.space === request.spaceId ? previous.tab : undefined,
                request.action.attachSelected,
                activate
            );
            if ([...this.#quarantined].some(item => item.contents === tab.contents))
                throw new Error('Browser debugger is unavailable');
            if (
                [...this.#tabs.entries()].some(
                    ([chat, owned]) => chat !== request.chatId && owned.view === view && owned.tab === tab.id
                )
            )
                throw new Error('This browser tab belongs to another chat');
            if (tab.contents.debugger.isAttached()) throw new Error('Browser debugger is unavailable');
            tab.contents.debugger.attach('1.3');
            let snapshot = this.#snapshots.get(tab.contents);
            if (!snapshot) {
                snapshot = new BrowserSnapshot();
                this.#snapshots.set(tab.contents, snapshot);
                const currentSnapshot = snapshot;
                tab.contents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
                    if (isMainFrame && !isInPlace) currentSnapshot.navigation();
                });
                tab.contents.on('render-process-gone', () => currentSnapshot.navigation());
            }
            const requestedTitle =
                request.callTitle === undefined ? undefined : browserCallTitleSchema.safeParse(request.callTitle);
            lease = {
                id: request.leaseId,
                run: request.runId,
                chat: request.chatId,
                space: request.spaceId,
                tab: tab.id,
                contents: tab.contents,
                view,
                phase: 'active',
                epoch: 0,
                controlEpoch: 0,
                running: false,
                ended: false,
                input: false,
                pairPending: false,
                detached: false,
                cleanup: () => undefined,
                userAt: 0,
                userSerial: 0,
                interrupts: new Set(),
                dragging: false,
                snapshot,
                notices: [],
                logs: [],
                navigating: false,
                dismissing: false,
                answering: false,
                contextGeneration: randomUUID(),
                localAttached: !!request.action.attachSelected,
                ...(request.action.attachSelected && {
                    selectedFileUrl: tab.contents.getURL(),
                    selectedFrameIdentity: selectedFrameIdentity(tab.contents),
                }),
                ...(requestedTitle?.success && { callTitle: requestedTitle.data }),
                cursorFault: false,
                resourceCleanupFailed: false,
                detaching: false,
            };
            const current = lease;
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
                view.registerControlledPage?.(tab.contents, {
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
                    this.#dialogWaiters.get(current.id)?.();
                    if (current.ended) this.#beginDismiss(current);
                } else if (method === 'Page.javascriptDialogClosed') {
                    current.dialog = undefined;
                    if (
                        current.ended &&
                        !current.running &&
                        !current.dismissing &&
                        !current.answering &&
                        !current.pairPending
                    )
                        this.#detach(current);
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
                        params?.exceptionDetails?.exception?.description ??
                        params?.exceptionDetails?.text ??
                        'Page exception';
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
            if (typeof tab.contents.debugger.on === 'function') {
                tab.contents.debugger.on('message', message);
            }
            const gone = () => {
                current.inventory?.processLost();
                if (current.ended) {
                    this.#detach(current);
                    return;
                }
                this.state(current.id, 'ended');
                this.end(current.id);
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
            tab.contents.on('did-start-navigation', navigation);
            tab.contents.on('did-navigate-in-page', inPageNavigation);
            tab.contents.on('did-navigate', cursorNavigation);
            tab.contents.once('destroyed', gone);
            tab.contents.once('render-process-gone', gone);
            const mouseMove = (_event: unknown, input: { type: string }) => {
                if (input.type === 'mouseMove' && current.dragging && !current.input) {
                    current.userAt = Date.now();
                    current.userSerial++;
                    for (const interrupt of current.interrupts) interrupt('user');
                }
            };
            tab.contents.on('before-mouse-event', mouseMove);
            current.cleanup = () => {
                unregister();
                if (!tab.contents.isDestroyed()) tab.contents.debugger.off?.('message', message);
                tab.contents.off('destroyed', gone);
                tab.contents.off('render-process-gone', gone);
                tab.contents.off('before-mouse-event', mouseMove);
                tab.contents.off('did-start-navigation', navigation);
                tab.contents.off('did-navigate-in-page', inPageNavigation);
                tab.contents.off('did-navigate', cursorNavigation);
            };
            this.#leases.set(request.leaseId, lease);
            previous?.cleanup();
            const forget = () => {
                if (this.#tabs.get(request.chatId)?.tab === tab.id) this.#tabs.delete(request.chatId);
            };
            tab.contents.once('destroyed', forget);
            this.#tabs.set(request.chatId, {
                view,
                tab: tab.id,
                space: request.spaceId,
                cleanup: () => tab.contents.off('destroyed', forget),
            });
            this.bind(view);
            view.agentChanged();
            if (typeof tab.contents.debugger.on === 'function') {
                try {
                    if (!tab.contents.getURL()) await inputAcknowledgement(tab.contents.loadURL('about:blank'));
                    if (current.ended) throw new Error(BROWSER_ERROR.paused);
                    await inputAcknowledgement(
                        Promise.all(
                            ['Page.enable', 'Runtime.enable', 'Network.enable'].map(method =>
                                tab.contents.debugger.sendCommand(method)
                            )
                        )
                    );
                } catch (error) {
                    this.end(current.id);
                    throw error;
                }
            }
        }
        const epoch = lease.epoch;
        this.#check(lease, epoch);
        if (lease.running) throw new Error('Browser tab is busy');
        lease.running = true;
        lease.navigating = request.action.type === 'open' || request.action.type === 'navigate';
        lease.objects = { group: `clowdy:${request.leaseId}:${request.actionId}`, sessions: new Set() };
        let interruptedTimer: ReturnType<typeof setTimeout> | undefined;
        const boundInterruptedAction = (cause: InterruptCause) => {
            if (interruptedTimer || lease.ended) return;
            // Reading or loading a page may legitimately take longer while the
            // user interacts with it. Stop still bounds every action.
            if (cause === 'user' && ['open', 'navigate', 'observe', 'find', 'screenshot'].includes(request.action.type))
                return;
            interruptedTimer = setTimeout(() => {
                if (lease.ended || !lease.running) return;
                // An unacknowledged command can still affect its old page. Keep
                // that page open, but do not let a new lease attach to it.
                const saved = this.#tabs.get(lease.chat);
                if (saved?.view === lease.view && saved.tab === lease.tab) {
                    saved.cleanup();
                    this.#tabs.delete(lease.chat);
                }
                try {
                    this.state(lease.id, 'ended');
                } catch {
                    // Detachment must still happen when the connection is gone.
                } finally {
                    this.end(lease.id);
                }
            }, INPUT_ACK_TIMEOUT_MS);
        };
        lease.interrupts.add(boundInterruptedAction);
        try {
            const action = request.action;
            const contents = lease.contents;
            switch (action.type) {
                case 'open':
                case 'navigate': {
                    if (
                        action.type === 'open' &&
                        (action.attachSelected || (completedHandoff && action.url === contents.getURL()))
                    )
                        break;
                    if (action.type === 'open' || action.url) {
                        const address = browserUrl(action.url ?? '');
                        if (!address) throw new Error('Invalid browser address');
                        await contents.loadURL(address);
                    } else {
                        const move =
                            action.history === 'reload'
                                ? () => contents.reload()
                                : action.history === 'back' && contents.navigationHistory.canGoBack()
                                  ? () => contents.navigationHistory.goBack()
                                  : action.history === 'forward' && contents.navigationHistory.canGoForward()
                                    ? () => contents.navigationHistory.goForward()
                                    : undefined;
                        if (move)
                            await new Promise<void>((resolve, reject) => {
                                const done = () => {
                                    cleanup();
                                    resolve();
                                };
                                const failed = () => {
                                    cleanup();
                                    reject(new Error('Browser navigation failed'));
                                };
                                const cleanup = () => {
                                    contents.off('did-stop-loading', done);
                                    contents.off('destroyed', failed);
                                    lease.cancelNavigation = undefined;
                                };
                                lease.cancelNavigation = failed;
                                contents.once('did-stop-loading', done);
                                contents.once('destroyed', failed);
                                move();
                            });
                    }
                    break;
                }
                case 'observe': {
                    const text = await lease.snapshot.observe(
                        (method, params, session) => contents.debugger.sendCommand(method, params, session),
                        contents.getTitle(),
                        contents.getURL(),
                        action.mode,
                        action.full
                    );
                    this.#check(lease, epoch);
                    return {
                        url: contents.getURL(),
                        title: contents.getTitle(),
                        generation: lease.snapshot.generation,
                        text,
                        ...(lease.userAt && { userActiveMs: Date.now() - lease.userAt }),
                    };
                }
                case 'find': {
                    const text = lease.snapshot.find(action);
                    return {
                        url: contents.getURL(),
                        title: contents.getTitle(),
                        generation: lease.snapshot.generation,
                        text,
                        ...(lease.userAt && { userActiveMs: Date.now() - lease.userAt }),
                    };
                }
                case 'logs': {
                    return this.#readLogs(lease, action);
                }
                case 'click': {
                    const serial = lease.userSerial;
                    const { x, y } = await this.#point(lease, epoch, action.target);
                    await this.#moveCursor(lease, epoch, { x, y }, serial);
                    if ('ref' in action.target) {
                        const current = await this.#element(lease, epoch, action.target.ref);
                        if (Math.abs(current.point.x - x) > 1 || Math.abs(current.point.y - y) > 1)
                            throw new Error(BROWSER_ERROR.offscreenRef(action.target.ref));
                    }
                    const modifiers = (action.modifiers ?? []).reduce(
                        (bits, modifier) => bits | { alt: 1, control: 2, meta: 4, shift: 8 }[modifier],
                        0
                    );
                    this.#check(lease, epoch);
                    this.#checkTarget(lease, action.target);
                    if (serial !== lease.userSerial) throw new Error(BROWSER_ERROR.paused);
                    await this.#send(lease, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers });
                    if ('ref' in action.target) {
                        const afterHover = await this.#element(lease, epoch, action.target.ref);
                        if (Math.abs(afterHover.point.x - x) > 1 || Math.abs(afterHover.point.y - y) > 1)
                            throw new Error(BROWSER_ERROR.offscreenRef(action.target.ref));
                    }
                    for (let clickCount = 1; clickCount <= (action.count ?? 1); clickCount++) {
                        if (clickCount > 1 && 'ref' in action.target) {
                            const current = await this.#element(lease, epoch, action.target.ref);
                            if (Math.abs(current.point.x - x) > 1 || Math.abs(current.point.y - y) > 1)
                                throw new Error(BROWSER_ERROR.offscreenRef(action.target.ref));
                        }
                        this.#check(lease, epoch);
                        this.#checkTarget(lease, action.target);
                        if (serial !== lease.userSerial) throw new Error(BROWSER_ERROR.paused);
                        const params = { x, y, button: action.button ?? 'left', clickCount, modifiers };
                        await this.#pair(
                            lease,
                            'Input.dispatchMouseEvent',
                            { ...params, type: 'mousePressed' },
                            { ...params, type: 'mouseReleased' }
                        );
                    }
                    break;
                }
                case 'hover': {
                    const serial = lease.userSerial;
                    const point = await this.#point(lease, epoch, action.target);
                    await this.#moveCursor(lease, epoch, point, serial);
                    if ('ref' in action.target) {
                        const current = await this.#element(lease, epoch, action.target.ref);
                        if (Math.abs(current.point.x - point.x) > 1 || Math.abs(current.point.y - point.y) > 1)
                            throw new Error(BROWSER_ERROR.offscreenRef(action.target.ref));
                    }
                    this.#check(lease, epoch);
                    this.#checkTarget(lease, action.target);
                    if (serial !== lease.userSerial) throw new Error(BROWSER_ERROR.paused);
                    await this.#send(lease, 'Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
                    break;
                }
                case 'drag': {
                    const serial = lease.userSerial;
                    const generation = lease.snapshot.generation;
                    const from = await this.#point(lease, epoch, action.from);
                    const to = await this.#point(lease, epoch, action.to);
                    await this.#moveCursor(lease, epoch, from, serial);
                    if ('ref' in action.from) {
                        const current = await this.#currentPoint(lease, epoch, action.from.ref);
                        if (Math.abs(current.x - from.x) > 1 || Math.abs(current.y - from.y) > 1)
                            throw new Error(BROWSER_ERROR.offscreenRef(action.from.ref));
                    }
                    if ('ref' in action.to) {
                        const current = await this.#currentPoint(lease, epoch, action.to.ref);
                        if (Math.abs(current.x - to.x) > 1 || Math.abs(current.y - to.y) > 1)
                            throw new Error(BROWSER_ERROR.offscreenRef(action.to.ref));
                    }
                    const check = () => {
                        this.#check(lease, epoch);
                        if (lease.userSerial !== serial) throw new Error(BROWSER_ERROR.paused);
                        if (lease.snapshot.generation !== generation) {
                            const ref = 'ref' in action.from ? action.from.ref : 'ref' in action.to ? action.to.ref : 0;
                            throw new Error(ref ? BROWSER_ERROR.staleRef(ref) : 'Page changed during drag');
                        }
                    };
                    let data: object | undefined;
                    const onMessage = (_event: unknown, method: string, params: { data?: object }) => {
                        if (method === 'Input.dragIntercepted') data = params.data;
                    };
                    contents.debugger.on('message', onMessage);
                    lease.pairPending = true;
                    lease.dragging = true;
                    let pressed = false;
                    let position = from;
                    let dropped = false;
                    let interrupt!: () => void;
                    const interrupted = new Promise<never>((_, reject) => {
                        interrupt = () => reject(new Error(BROWSER_ERROR.paused));
                    });
                    void interrupted.catch(() => undefined);
                    lease.interrupts.add(interrupt);
                    const wait = <T>(operation: Promise<T>) =>
                        Promise.race([inputAcknowledgement(operation), interrupted]);
                    const mouse = (event: Electron.MouseInputEvent) => {
                        lease.input = true;
                        try {
                            contents.sendInputEvent(event);
                        } finally {
                            lease.input = false;
                        }
                    };
                    const integerPoint = (point: Point) => ({ x: Math.round(point.x), y: Math.round(point.y) });
                    const stepDelay = () => wait(new Promise<void>(resolve => setTimeout(resolve, 12)));
                    try {
                        check();
                        await inputAcknowledgement(
                            contents.debugger.sendCommand('Input.setInterceptDrags', { enabled: true })
                        );
                        check();
                        mouse({ type: 'mouseMove', ...integerPoint(from) });
                        check();
                        if ('ref' in action.from) await this.#element(lease, epoch, action.from.ref);
                        if ('ref' in action.to) await this.#element(lease, epoch, action.to.ref);
                        for (const [target, point] of [
                            [action.from, from],
                            [action.to, to],
                        ] as const) {
                            if ('ref' in target) {
                                const current = await this.#currentPoint(lease, epoch, target.ref);
                                if (Math.abs(current.x - point.x) > 1 || Math.abs(current.y - point.y) > 1)
                                    throw new Error(BROWSER_ERROR.offscreenRef(target.ref));
                            }
                        }
                        check();
                        let dragObject: string;
                        let dragSession: string | undefined;
                        if ('ref' in action.from) {
                            const element = await this.#element(lease, epoch, action.from.ref);
                            dragObject = element.objectId;
                            dragSession = element.session;
                        } else {
                            const metrics = await contents.debugger.sendCommand('Page.getLayoutMetrics');
                            const viewport = metrics.cssVisualViewport ?? metrics.visualViewport;
                            const hit = await contents.debugger.sendCommand('DOM.getNodeForLocation', {
                                x: Math.floor(from.x + (viewport.pageX ?? 0)),
                                y: Math.floor(from.y + (viewport.pageY ?? 0)),
                            });
                            lease.objects.sessions.add(undefined);
                            dragObject = (
                                await contents.debugger.sendCommand('DOM.resolveNode', {
                                    backendNodeId: hit.backendNodeId,
                                    objectGroup: lease.objects.group,
                                })
                            ).object.objectId;
                        }
                        const dragSource = await contents.debugger.sendCommand(
                            'Runtime.callFunctionOn',
                            {
                                objectId: dragObject,
                                functionDeclaration: `function() {
                                for (let node = this; node; node = node.parentElement || node.getRootNode().host)
                                    if (node.draggable === true) return true;
                                return false;
                            }`,
                                returnByValue: true,
                            },
                            dragSession
                        );
                        if (dragSource.exceptionDetails) throw new Error('Could not inspect drag source');
                        const nativeDrag = dragSource.result.value === true;
                        check();
                        pressed = true;
                        mouse({ type: 'mouseDown', ...integerPoint(from), button: 'left', clickCount: 1 });
                        for (let i = 1; i <= (action.steps ?? 12); i++) {
                            check();
                            const fraction = i / (action.steps ?? 12);
                            position = {
                                x: from.x + (to.x - from.x) * fraction,
                                y: from.y + (to.y - from.y) * fraction,
                            };
                            mouse({ type: 'mouseMove', ...integerPoint(position), modifiers: ['leftbuttondown'] });
                            const movement = lease.cursor!.track(position);
                            lease.cursorMovement = movement;
                            void movement
                                .finally(() => {
                                    if (lease.cursorMovement === movement) lease.cursorMovement = undefined;
                                })
                                .catch(() => undefined);
                            await wait(movement);
                            await stepDelay();
                        }
                        await wait(new Promise<void>(resolve => setTimeout(resolve, 150)));
                        check();
                        if (nativeDrag && !data)
                            throw new Error('Native drag and drop is not available for this element.');
                        if (data) {
                            for (const type of ['dragEnter', 'dragOver', 'drop']) {
                                check();
                                await wait(this.#send(lease, 'Input.dispatchDragEvent', { type, ...to, data }));
                            }
                            dropped = true;
                        }
                    } finally {
                        let cancellation: Promise<unknown> | undefined;
                        try {
                            if (data && !dropped) {
                                try {
                                    cancellation = inputAcknowledgement(
                                        this.#send(lease, 'Input.dispatchDragEvent', {
                                            type: 'dragCancel',
                                            ...position,
                                            data,
                                        })
                                    );
                                } catch (error) {
                                    cancellation = Promise.reject(error);
                                }
                            }
                            // Observe rejection now while releasing the pointer, then await it after release.
                            void cancellation?.catch(() => undefined);
                        } finally {
                            try {
                                if (pressed)
                                    mouse({
                                        type: 'mouseUp',
                                        ...integerPoint(position),
                                        button: 'left',
                                        clickCount: 1,
                                    });
                            } catch (error) {
                                if (!contents.isDestroyed()) contents.close();
                                this.state(lease.id, 'ended');
                                this.end(lease.id);
                                // biome-ignore lint/correctness/noUnsafeFinally: A failed release overrides the drag result because the page is no longer safe to control.
                                throw error;
                            } finally {
                                try {
                                    await cancellation;
                                } catch (error) {
                                    this.state(lease.id, 'ended');
                                    this.end(lease.id);
                                    // biome-ignore lint/correctness/noUnsafeFinally: Failed drag cancellation leaves interception state unsafe.
                                    throw error;
                                } finally {
                                    lease.interrupts.delete(interrupt);
                                    lease.dragging = false;
                                    contents.debugger.off('message', onMessage);
                                    try {
                                        await inputAcknowledgement(
                                            contents.debugger.sendCommand('Input.setInterceptDrags', { enabled: false })
                                        );
                                    } catch (error) {
                                        this.state(lease.id, 'ended');
                                        this.end(lease.id);
                                        // biome-ignore lint/correctness/noUnsafeFinally: A failed debugger cleanup must fail the action and end the lease.
                                        throw error;
                                    } finally {
                                        lease.pairPending = false;
                                    }
                                }
                            }
                        }
                    }
                    break;
                }
                case 'type': {
                    const serial = lease.userSerial;
                    if (action.ref !== null) {
                        const element = await this.#element(lease, epoch, action.ref);
                        this.#check(lease, epoch);
                        await contents.debugger.sendCommand(
                            'DOM.focus',
                            { objectId: element.objectId },
                            element.session
                        );
                        this.#check(lease, epoch);
                        this.#checkTarget(lease, { ref: action.ref });
                        if (serial !== lease.userSerial) throw new Error(BROWSER_ERROR.paused);
                    }
                    await this.#send(lease, 'Input.insertText', { text: action.text });
                    break;
                }
                case 'key': {
                    const serial = lease.userSerial;
                    if (action.ref !== null) {
                        const element = await this.#element(lease, epoch, action.ref);
                        this.#check(lease, epoch);
                        await contents.debugger.sendCommand(
                            'DOM.focus',
                            { objectId: element.objectId },
                            element.session
                        );
                        this.#check(lease, epoch);
                        this.#checkTarget(lease, { ref: action.ref });
                        if (serial !== lease.userSerial) throw new Error(BROWSER_ERROR.paused);
                    }
                    const { text, ...key } = keyEvent(action.key);
                    await this.#pair(
                        lease,
                        'Input.dispatchKeyEvent',
                        { type: 'keyDown', ...key, ...(text && { text, unmodifiedText: text }) },
                        { type: 'keyUp', ...key }
                    );
                    break;
                }
                case 'setValue':
                case 'select': {
                    const serial = lease.userSerial;
                    const element = await this.#element(lease, epoch, action.ref);
                    this.#check(lease, epoch);
                    this.#checkTarget(lease, { ref: action.ref });
                    if (serial !== lease.userSerial) throw new Error(BROWSER_ERROR.paused);
                    if (action.type === 'setValue') {
                        await contents.debugger.sendCommand(
                            'DOM.focus',
                            { objectId: element.objectId },
                            element.session
                        );
                        this.#check(lease, epoch);
                        this.#checkTarget(lease, { ref: action.ref });
                        if (serial !== lease.userSerial) throw new Error(BROWSER_ERROR.paused);
                        const selected = await contents.debugger.sendCommand(
                            'Runtime.callFunctionOn',
                            {
                                objectId: element.objectId,
                                functionDeclaration:
                                    'function() { if (typeof this.select === "function") this.select(); else throw new Error("Element does not support text selection"); }',
                            },
                            element.session
                        );
                        if (selected.exceptionDetails) throw new Error('Element does not support text selection');
                        this.#check(lease, epoch);
                        this.#checkTarget(lease, { ref: action.ref });
                        if (serial !== lease.userSerial) throw new Error(BROWSER_ERROR.paused);
                        if (action.value) await this.#send(lease, 'Input.insertText', { text: action.value });
                        else {
                            const key = keyEvent('Backspace');
                            await this.#pair(
                                lease,
                                'Input.dispatchKeyEvent',
                                { type: 'keyDown', ...key },
                                { type: 'keyUp', ...key }
                            );
                        }
                    } else {
                        const result = await contents.debugger.sendCommand(
                            'Runtime.callFunctionOn',
                            {
                                objectId: element.objectId,
                                functionDeclaration: `function(option) {
                                if (!(this instanceof HTMLSelectElement)) return false;
                                const item = Array.from(this.options).find(item => item.value === option || item.text === option);
                                if (!item || item.matches(':disabled')) return false;
                                this.value = item.value;
                                this.dispatchEvent(new Event('input', { bubbles: true }));
                                this.dispatchEvent(new Event('change', { bubbles: true }));
                                return true;
                            }`,
                                arguments: [{ value: action.option }],
                                returnByValue: true,
                            },
                            element.session
                        );
                        if (!result.result?.value) throw new Error('Option is not available');
                    }
                    break;
                }
                case 'scroll': {
                    const serial = lease.userSerial;
                    const point = await this.#point(lease, epoch, action.target);
                    await this.#moveCursor(lease, epoch, point, serial);
                    if ('ref' in action.target) {
                        const current = await this.#element(lease, epoch, action.target.ref);
                        if (Math.abs(current.point.x - point.x) > 1 || Math.abs(current.point.y - point.y) > 1)
                            throw new Error(BROWSER_ERROR.offscreenRef(action.target.ref));
                    }
                    const amount = Math.round((action.pages ?? 1) * 500);
                    this.#check(lease, epoch);
                    this.#checkTarget(lease, action.target);
                    if (serial !== lease.userSerial) throw new Error(BROWSER_ERROR.paused);
                    await this.#send(lease, 'Input.dispatchMouseEvent', {
                        type: 'mouseWheel',
                        ...point,
                        deltaX: action.direction === 'left' ? -amount : action.direction === 'right' ? amount : 0,
                        deltaY: action.direction === 'up' ? -amount : action.direction === 'down' ? amount : 0,
                    });
                    break;
                }
                case 'screenshot': {
                    if (action.fullPage) {
                        if (action.clip) throw new Error('A full-page screenshot cannot also have a clip');
                        const metrics = await contents.debugger.sendCommand('Page.getLayoutMetrics');
                        this.#check(lease, epoch);
                        const size = metrics.cssContentSize;
                        if (
                            !size ||
                            !Number.isFinite(size.width) ||
                            !Number.isFinite(size.height) ||
                            size.width < 1 ||
                            size.height < 1 ||
                            size.width > 16_384 ||
                            size.height > 16_384 ||
                            size.width * size.height > 16_000_000
                        )
                            throw new Error('The page is too large to capture');
                        const scales = screen.getAllDisplays().map(display => display.scaleFactor);
                        if (!scales.length || scales.some(scale => !Number.isFinite(scale) || scale <= 0))
                            throw new Error('The display scale is unavailable');
                        const scale = 1 / Math.max(1, ...scales);
                        const images = await this.#captureImages(lease, epoch, async () => {
                            const captured = await contents.debugger.sendCommand('Page.captureScreenshot', {
                                format: 'jpeg',
                                quality: 80,
                                captureBeyondViewport: true,
                                clip: {
                                    x: 0,
                                    y: 0,
                                    width: Math.ceil(size.width),
                                    height: Math.ceil(size.height),
                                    scale,
                                },
                            });
                            if (
                                typeof captured.data !== 'string' ||
                                !captured.data ||
                                captured.data.length > MAX_BROWSER_IMAGE_CHARS ||
                                !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(captured.data)
                            )
                                throw new Error('The page capture is too large or invalid');
                            const bytes = Buffer.from(captured.data, 'base64');
                            if (
                                bytes.toString('base64') !== captured.data ||
                                bytes.length < 4 ||
                                bytes[0] !== 0xff ||
                                bytes[1] !== 0xd8 ||
                                bytes[bytes.length - 2] !== 0xff ||
                                bytes[bytes.length - 1] !== 0xd9 ||
                                nativeImage.createFromBuffer(bytes).isEmpty()
                            )
                                throw new Error('The page capture is too large or invalid');
                            return { mimeType: 'image/jpeg', data: captured.data };
                        });
                        this.#check(lease, epoch);
                        return {
                            url: contents.getURL(),
                            title: contents.getTitle(),
                            generation: lease.snapshot.generation,
                            ...images,
                            ...(lease.userAt && { userActiveMs: Date.now() - lease.userAt }),
                        };
                    }
                    const images = await this.#captureImages(lease, epoch, async () => {
                        const capture = await contents.capturePage(action.clip);
                        return { mimeType: 'image/png', data: capture.toPNG().toString('base64') };
                    });
                    this.#check(lease, epoch);
                    return {
                        url: contents.getURL(),
                        title: contents.getTitle(),
                        generation: lease.snapshot.generation,
                        ...images,
                        ...(lease.userAt && { userActiveMs: Date.now() - lease.userAt }),
                    };
                }
                case 'handoff':
                    if (lease.cursor) await lease.cursor.setVisible(false);
                    lease.phase = 'handed_off';
                    lease.epoch++;
                    {
                        const tab = this.#tabs.get(lease.chat);
                        if (tab) tab.handoff = 'pending';
                    }
                    lease.view.agentChanged();
                    return {
                        url: contents.getURL(),
                        title: contents.getTitle(),
                        generation: lease.snapshot.generation,
                        text: 'Handed off to the user',
                        ...(lease.userAt && { userActiveMs: Date.now() - lease.userAt }),
                    };
                default:
                    throw new Error(BROWSER_ERROR.unsupported);
            }
            this.#check(lease, epoch);
            return {
                url: contents.getURL(),
                title: contents.getTitle(),
                generation: lease.snapshot.generation,
                ...(completedHandoff && { text: 'The user completed the handoff' }),
                ...(lease.userAt && { userActiveMs: Date.now() - lease.userAt }),
            };
        } finally {
            const objects = lease.objects;
            try {
                if (!lease.ended && !lease.contents.isDestroyed() && lease.contents.debugger.isAttached() && objects) {
                    const sessions = [...objects.sessions];
                    const releases = await Promise.allSettled(
                        sessions.map(async session =>
                            inputAcknowledgement(
                                lease.contents.debugger.sendCommand(
                                    'Runtime.releaseObjectGroup',
                                    { objectGroup: objects.group },
                                    session
                                )
                            )
                        )
                    );
                    // Chromium destroys a child session and its object groups when its
                    // frame goes away. A user navigation must not revoke the main lease.
                    const failed = releases.some(
                        (result, index) =>
                            result.status === 'rejected' &&
                            !(
                                sessions[index] &&
                                result.reason instanceof Error &&
                                result.reason.message === 'Session with given id not found.' &&
                                lease.contents.debugger.isAttached()
                            )
                    );
                    if (failed && !lease.ended) {
                        try {
                            this.state(lease.id, 'ended');
                        } finally {
                            this.end(lease.id);
                        }
                        // biome-ignore lint/correctness/noUnsafeFinally: A failed cleanup must not leave the debugger retaining objects indefinitely.
                        throw new Error('Browser object cleanup failed');
                    }
                }
            } finally {
                if (interruptedTimer) clearTimeout(interruptedTimer);
                lease.interrupts.delete(boundInterruptedAction);
                lease.objects = undefined;
                lease.running = false;
                lease.navigating = false;
                if (lease.ended && !lease.dialog && !lease.dismissing && !lease.answering) this.#detach(lease);
            }
        }
    }
}
