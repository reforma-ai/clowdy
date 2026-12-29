import { randomUUID } from 'node:crypto';
import { BrowserSnapshot, observeBrowserPage } from '@clowdy/lib/browserObservation';
import { BROWSER_ERROR, browserCallTitleSchema } from '@clowdy/protocol';
import { ClipboardItem, clipboard } from 'electron';

import { localFileUrl } from '../../shared/browser';
import { observeLeaseEvents } from './browserAgentEvents';
import { BrowserCursor } from './browserCursor';
import { resolveBrowserElement, visiblePoint } from './browserElement';
import { BrowserFrameInventory } from './browserFrameInventory';
import { INPUT_ACK_TIMEOUT_MS, inputAcknowledgement, keyEvent } from './browserInput';
import { navigateBrowser } from './browserNavigation';
import { captureBrowserScreenshot } from './browserScreenshot';
import { SELECT_TEXT_FUNCTION } from './browserSelectText';

import type { BrowserActionRequest, BrowserContext, BrowserResult } from '@clowdy/protocol';
import type { WebContents } from 'electron';
import type { BrowserViews } from './browser';
import type { BrowserAgentLease as Lease } from './browserAgentLease';
import type { TabDebuggerHold } from './tabDebugger';

type Phase = 'active' | 'paused' | 'handed_off';
type Notification = Phase | 'ended';
type InterruptCause = 'user' | 'control' | 'end';
type Point = { x: number; y: number };
type Target = Point | { ref: number };
type SavedBrowserTab = {
    chat: string;
    view: BrowserViews;
    tab: string;
    space: string;
    cleanup: () => void;
    created: boolean;
    /** Attached to an existing user tab rather than created or navigated by the chat. */
    userTab?: boolean;
    handoff?: 'pending' | 'done';
    marker?: 'deliverable' | 'handoff';
    local?: { url: string; frame: string; generation: number };
};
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

/** Local control remains attached only for the lifetime of a lease. */
export class BrowserAgent {
    readonly #leases = new Map<string, Lease>();
    readonly #quarantined = new Set<Lease>();
    readonly #dialogWaiters = new Map<string, () => void>();
    readonly #snapshots = new WeakMap<WebContents, BrowserSnapshot>();
    readonly #tabs = new Map<string, SavedBrowserTab>();
    readonly #lastTabs = new Map<string, string>();
    readonly #closing = new Set<string>();
    constructor(private readonly state: (id: string, phase: Notification) => void) {}

    #tabKey(chat: string, tab: string): string {
        return JSON.stringify([chat, tab]);
    }
    #savedTab(chat: string, tab = this.#lastTabs.get(chat)): SavedBrowserTab | undefined {
        return tab ? this.#tabs.get(this.#tabKey(chat, tab)) : undefined;
    }
    #forgetTab(chat: string, tab: string): void {
        const key = this.#tabKey(chat, tab);
        this.#tabs.get(key)?.cleanup();
        this.#tabs.delete(key);
        if (this.#lastTabs.get(chat) === tab) this.#lastTabs.delete(chat);
    }

    /** Returns another owner's saved entry if it can be released after attachment succeeds, or throws if that chat owns or is still using the tab. */
    #otherOwnerToRelease(
        chatId: string,
        view: BrowserViews,
        tabId: string,
        ignoreLeaseId?: string
    ): SavedBrowserTab | undefined {
        const activeOther = [...this.#leases.values()].some(
            item => !item.ended && item.chat !== chatId && item.view === view && item.tab === tabId
        );
        if (activeOther) throw new Error(BROWSER_ERROR.otherChat);
        const other = [...this.#tabs.values()].find(
            owned => owned.chat !== chatId && owned.view === view && owned.tab === tabId
        );
        if (!other) return undefined;
        const active = [...this.#leases.values()].some(
            item => item.id !== ignoreLeaseId && !item.ended && item.view === view && item.tab === tabId
        );
        const quarantined = [...this.#quarantined].some(item => item.view === view && item.tab === tabId);
        if (
            !other.userTab ||
            active ||
            quarantined ||
            other.handoff === 'pending' ||
            this.#closing.has(this.#tabKey(other.chat, tabId))
        )
            throw new Error(BROWSER_ERROR.otherChat);
        return other;
    }

    /** Close only this chat's explicitly created tab after all control resources have detached. */
    async closeCreatedTab(
        chat: string,
        space: string,
        tab: string,
        view: BrowserViews,
        signal: AbortSignal
    ): Promise<void> {
        const key = this.#tabKey(chat, tab);
        const saved = this.#savedTab(chat, tab);
        if (!saved || !saved.created || saved.view !== view || saved.space !== space || saved.handoff === 'pending')
            throw new Error('Only a tab created by this chat can be closed');
        if (this.#closing.has(key)) throw new Error('Browser tab close is still pending');
        this.#closing.add(key);
        let closing: Promise<boolean> | undefined;
        try {
            const deadline = Date.now() + RESOURCE_CLEANUP_TIMEOUT_MS;
            while ([...this.#quarantined].some(item => item.view === view && item.tab === tab)) {
                if (signal.aborted) throw new Error('Browser tab close was cancelled');
                if (Date.now() >= deadline) throw new Error('Browser tab cleanup is still pending');
                await new Promise(resolve => setTimeout(resolve, 20));
            }
            if (signal.aborted) throw new Error('Browser tab close was cancelled');
            if (
                this.#savedTab(chat, tab) !== saved ||
                [...this.#leases.values()].some(item => item.view === view && item.tab === tab)
            )
                throw new Error('Browser tab is unavailable or still controlled');
            closing = view.closeAgentTab(space, tab);
            // A cancellation after dispatch cannot undo beforeunload. Keep this tab isolated
            // until destruction or an observed refusal, even if the caller has gone away.
            void closing.finally(() => this.#closing.delete(key));
            const closed = await Promise.race([
                closing,
                new Promise<never>((_, reject) => {
                    const abort = () => reject(new Error('Browser tab close outcome is pending'));
                    if (signal.aborted) abort();
                    else signal.addEventListener('abort', abort, { once: true });
                    void closing!.finally(() => signal.removeEventListener('abort', abort));
                }),
            ]);
            if (!closed) throw new Error('Browser tab close was refused');
        } finally {
            if (!closing) this.#closing.delete(key);
        }
    }

    ownsBlankTab(chat: string, space: string, tab: string, view: BrowserViews): boolean {
        const saved = this.#savedTab(chat, tab);
        return (
            !!saved?.created &&
            saved.view === view &&
            saved.space === space &&
            !this.#closing.has(this.#tabKey(chat, tab)) &&
            view.agentTabIsBlank(space, tab)
        );
    }

    markBlankTab(
        chat: string,
        space: string,
        tab: string,
        view: BrowserViews,
        marker: 'deliverable' | 'handoff'
    ): void {
        if (!this.ownsBlankTab(chat, space, tab, view)) throw new Error('Browser tab is unavailable');
        this.#savedTab(chat, tab)!.marker = marker;
    }

    tabMarker(chat: string, space: string, tab: string, view: BrowserViews): 'deliverable' | 'handoff' | undefined {
        const saved = this.#savedTab(chat, tab);
        return saved?.view === view && saved.space === space ? saved.marker : undefined;
    }

    viewForLease(id: string): BrowserViews | undefined {
        return this.#leases.get(id)?.view;
    }

    /** Whether this chat opened or attached the tab before, so it may name it again. */
    ownsTab(chat: string, space: string, tab: string, view: BrowserViews): boolean {
        const saved = this.#savedTab(chat, tab);
        return saved?.view === view && saved.space === space;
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
        view.hasAgentLease = id =>
            [...this.#leases.values()].some(lease => lease.view === view && lease.tab === id && !lease.ended);
        view.hasBackgroundLease = id =>
            [...this.#leases.values()].some(
                lease => lease.view === view && lease.tab === id && !lease.awaitingSelectedPage
            );
        view.endAgentForClose = async id => {
            for (const lease of [...this.#leases.values()]) {
                if (lease.view !== view || lease.tab !== id) continue;
                this.state(lease.id, 'ended');
                this.end(lease.id);
            }
            const deadline = Date.now() + RESOURCE_CLEANUP_TIMEOUT_MS;
            while (
                Date.now() < deadline &&
                ([...this.#leases.values()].some(lease => lease.view === view && lease.tab === id) ||
                    [...this.#quarantined].some(
                        lease => lease.view === view && lease.tab === id && !lease.resourceCleanupFailed
                    ))
            ) {
                await new Promise(resolve => setTimeout(resolve, 20));
            }
        };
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
        const previous = this.#savedTab(lease.chat, lease.tab);
        if (previous?.view === lease.view && previous.tab === lease.tab) {
            previous.local = undefined;
            if (
                !lease.running &&
                !lease.dialog &&
                !lease.answering &&
                lease.localAttached &&
                lease.selectedFileUrl &&
                lease.selectedFrameIdentity &&
                lease.selectedSnapshotGeneration === lease.snapshot.generation &&
                !lease.contents.isDestroyed() &&
                lease.contents.getURL() === lease.selectedFileUrl &&
                selectedFrameIdentity(lease.contents) === lease.selectedFrameIdentity
            )
                previous.local = {
                    url: lease.selectedFileUrl,
                    frame: lease.selectedFrameIdentity,
                    generation: lease.snapshot.generation,
                };
        }
        lease.ended = true;
        lease.epoch++;
        lease.controlEpoch++;
        lease.navigating = false;
        for (const interrupt of lease.interrupts) interrupt('end');
        this.#leases.delete(id);
        if (lease.running || lease.dialog || lease.answering || lease.cursor || lease.inventory) {
            this.#quarantined.add(lease);
            const saved = this.#savedTab(lease.chat, lease.tab);
            if (
                (lease.running || lease.dialog || lease.answering) &&
                saved?.view === lease.view &&
                saved.tab === lease.tab
            ) {
                this.#forgetTab(lease.chat, lease.tab);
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
                if (!clean || lease.resourceCleanupFailed) throw new Error('Browser cleanup was uncertain');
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
        if (lease.contents.isDestroyed() && lease.inventory) void lease.inventory.dispose();
        if (!lease.debuggerHold.release()) {
            lease.resourceCleanupFailed = true;
            this.#quarantined.add(lease);
            lease.view.agentChanged();
            return;
        }
        lease.detached = true;
        this.#quarantined.delete(lease);
        lease.cleanup();
        lease.snapshot.detached();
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
            return lease.contents.debugger.sendCommand(method, this.#inView(lease, method, params));
        } finally {
            lease.input = false;
        }
    }
    /**
     * A page drawn at a size larger than the area is scaled down to fit, and the debugger takes the position of a pointer in the view's pixels, not the page's. A point in
     * the page's own pixels (what an agent, a ref's box and a screenshot say) is moved to the view by the same factor the page was scaled by.
     */
    #viewScale(lease: Lease): number {
        return lease.view.agentInputScale?.(lease.tab) ?? 1;
    }
    #inView(lease: Lease, method: string, params: object): object {
        if (method !== 'Input.dispatchMouseEvent' && method !== 'Input.dispatchDragEvent') return params;
        const scale = this.#viewScale(lease);
        const point = params as { x?: unknown; y?: unknown };
        return scale === 1 || typeof point.x !== 'number' || typeof point.y !== 'number'
            ? params
            : { ...params, x: point.x * scale, y: point.y * scale };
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
    /** Waits for the page to draw two frames, so what was set through another channel is in place; a page that draws none (hidden, or stalled) is not waited for long. */
    async #frame(lease: Lease): Promise<void> {
        try {
            await Promise.race([
                lease.contents.debugger.sendCommand('Runtime.evaluate', {
                    expression: 'new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))',
                    awaitPromise: true,
                }),
                new Promise<void>(resolve => setTimeout(resolve, 500)),
            ]);
        } catch {
            // A page that cannot answer has nothing to wait for.
        }
    }
    #canAct(lease: Lease): boolean {
        return (
            lease.view.agentVisible(lease.tab, lease.space) ||
            (!lease.awaitingSelectedPage && !!lease.view.agentInBackground?.(lease.tab, lease.space))
        );
    }

    #check(lease: Lease, epoch: number): void {
        if (lease.ended || lease.epoch !== epoch || lease.phase !== 'active') throw new Error(BROWSER_ERROR.paused);
        if (!this.#canAct(lease)) throw new Error(BROWSER_ERROR.tabHidden);
    }

    /** Give the render surfaces time to hand over the same native page. */
    #waitForSurface(lease: Lease, epoch: number, timeoutMs: number): Promise<boolean> | undefined {
        return lease.view.waitForAgentSurface?.(
            lease.tab,
            lease.space,
            timeoutMs,
            () => !lease.ended && lease.epoch === epoch && lease.phase === 'active'
        );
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
        if (serial !== lease.userSerial) throw new Error(BROWSER_ERROR.userIntervened);
        await lease.cursor.move(point);
        this.#check(lease, epoch);
        if (serial !== lease.userSerial) throw new Error(BROWSER_ERROR.userIntervened);
    }
    async #point(lease: Lease, epoch: number, target: Target): Promise<Point> {
        return 'ref' in target
            ? (await resolveBrowserElement(lease, target.ref, () => this.#check(lease, epoch))).point
            : target;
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
        activate?: boolean,
        admitted?: () => boolean
    ): Promise<BrowserContext>;
    execute(
        request: BrowserActionRequest & { action: Exclude<BrowserActionRequest['action'], { type: 'context' }> },
        view: BrowserViews,
        activate?: boolean,
        admitted?: () => boolean
    ): Promise<BrowserResult>;
    execute(
        request: BrowserActionRequest,
        view: BrowserViews,
        activate?: boolean,
        admitted?: () => boolean
    ): Promise<BrowserResult | BrowserContext>;
    async execute(
        request: BrowserActionRequest,
        view: BrowserViews,
        activate = true,
        /** Whether a new lease may still have its tab. A refused one leaves the chat no claim on it. */
        admitted: () => boolean = () => true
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
            if (request.action.type !== 'open' && !this.#canAct(lease)) {
                const epoch = lease.epoch;
                await this.#waitForSurface(lease, epoch, 1000);
                this.#check(lease, epoch);
            }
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
            if (!this.#canAct(lease)) throw new Error(BROWSER_ERROR.tabHidden);
            return this.#result(lease);
        }
        if (lease?.dialog) {
            this.#check(lease, lease.epoch);
            if (request.action.type === 'logs') return this.#result(lease, this.#readLogs(lease, request.action));
            throw new Error(BROWSER_ERROR.dialogOpen);
        }
        if (this.#dialogWaiters.has(request.leaseId)) throw new Error(BROWSER_ERROR.tabBusy);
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
            const work = this.#execute(request, view, activate, admitted);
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
            tabId: lease.tab,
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
    async #execute(
        request: BrowserActionRequest,
        view: BrowserViews,
        activate: boolean,
        admitted: () => boolean
    ): Promise<BrowserResult> {
        let lease = this.#leases.get(request.leaseId);
        const createdLease = !lease;
        let completedHandoff = false;
        let pendingTabOwner:
            | { previous: SavedBrowserTab | undefined; newTab: boolean; attachSelected: boolean; tabId?: string }
            | undefined;
        if (
            request.action.type === 'open' &&
            request.action.blank &&
            (!request.action.newTab || request.action.navigateSelected)
        )
            throw new Error('Blank creation requires a new browser tab');
        if (
            request.action.type === 'open' &&
            request.action.navigateSelected &&
            (!request.action.tabId || request.action.newTab || request.action.resume || request.action.attachSelected)
        )
            throw new Error('Invalid blank-tab navigation');
        if (request.action.type === 'open' && request.action.resume && request.action.attachSelected)
            throw new Error('A resumed tab cannot attach a selected page');
        if (
            request.action.type === 'open' &&
            request.action.newTab &&
            (request.action.resume || request.action.attachSelected || request.action.tabId || lease)
        )
            throw new Error('A new tab cannot reuse an existing browser lease');
        if (lease && request.action.type === 'open' && request.action.attachSelected)
            throw new Error('A browser tab is already controlled');
        if (lease && request.action.type === 'open' && activate) view.selectAgentTab(lease.tab, lease.space);
        if (!lease) {
            if (request.action.type !== 'open') throw new Error('Browser lease is unavailable');
            if (this.#leases.size + this.#quarantined.size >= 16) throw new Error(BROWSER_ERROR.tooManyTabs);
            const requestedTab = request.action.tabId;
            const closingTab = requestedTab ?? this.#lastTabs.get(request.chatId);
            if (!request.action.newTab && closingTab && this.#closing.has(this.#tabKey(request.chatId, closingTab)))
                throw new Error(BROWSER_ERROR.tabClosing);
            const previous = request.action.newTab ? undefined : this.#savedTab(request.chatId, request.action.tabId);
            const last = this.#savedTab(request.chatId);
            if (request.action.newTab && last?.handoff === 'pending') throw new Error(BROWSER_ERROR.paused);
            if (previous?.handoff === 'pending') throw new Error(BROWSER_ERROR.paused);
            if (
                request.action.resume &&
                !request.action.tabId &&
                (!previous || previous.view !== view || previous.space !== request.spaceId)
            )
                throw new Error(BROWSER_ERROR.previousPageUnavailable);
            completedHandoff = previous?.handoff === 'done';
            if (requestedTab) this.#otherOwnerToRelease(request.chatId, view, requestedTab);
            const tab = view.agentTab(
                request.spaceId,
                request.action.tabId ??
                    (previous?.view === view && previous.space === request.spaceId ? previous.tab : undefined),
                request.action.attachSelected,
                activate,
                request.action.resume || !!request.action.tabId
            );
            if (requestedTab && tab.id !== requestedTab) throw new Error(BROWSER_ERROR.tabUnavailable);
            if (
                request.action.navigateSelected &&
                (!previous?.created ||
                    previous.view !== view ||
                    previous.space !== request.spaceId ||
                    tab.contents.getURL() !== 'about:blank')
            )
                throw new Error('The owned blank tab is unavailable');
            if ([...this.#quarantined].some(item => item.contents === tab.contents))
                throw new Error(BROWSER_ERROR.debuggerUnavailable);
            this.#otherOwnerToRelease(request.chatId, view, tab.id);
            if (request.action.tabId && tab.contents.getURL().startsWith('file:') && !previous?.local)
                throw new Error(BROWSER_ERROR.localAttachmentRequired);
            const session = view.tabDebugger(tab.id);
            if (!session) throw new Error(BROWSER_ERROR.debuggerUnavailable);
            const debuggerHold: TabDebuggerHold = session.acquire('agent');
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
            const resumedLocal =
                (request.action.resume || request.action.tabId) &&
                previous?.local &&
                tab.contents.getURL() === previous.local.url &&
                selectedFrameIdentity(tab.contents) === previous.local.frame &&
                snapshot.generation === previous.local.generation
                    ? previous.local
                    : undefined;
            const requestedTitle =
                request.callTitle === undefined ? undefined : browserCallTitleSchema.safeParse(request.callTitle);
            const attachLocal = !!request.action.attachSelected && localFileUrl(tab.contents.getURL()) !== null;
            lease = {
                id: request.leaseId,
                run: request.runId,
                chat: request.chatId,
                space: request.spaceId,
                tab: tab.id,
                contents: tab.contents,
                view,
                phase: 'active',
                ...(request.action.attachSelected && { awaitingSelectedPage: true }),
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
                localAttached: attachLocal || !!resumedLocal,
                ...(attachLocal
                    ? {
                          selectedFileUrl: tab.contents.getURL(),
                          selectedFrameIdentity: selectedFrameIdentity(tab.contents),
                          selectedSnapshotGeneration: snapshot.generation,
                      }
                    : resumedLocal
                      ? {
                            selectedFileUrl: resumedLocal.url,
                            selectedFrameIdentity: resumedLocal.frame,
                            selectedSnapshotGeneration: resumedLocal.generation,
                        }
                      : {}),
                ...(requestedTitle?.success && { callTitle: requestedTitle.data }),
                cursorFault: false,
                resourceCleanupFailed: false,
                detaching: false,
                debuggerHold,
            };
            const current = lease;
            current.cleanup = observeLeaseEvents(current, {
                dialogOpened: () => this.#dialogWaiters.get(current.id)?.(),
                beginDismiss: () => this.#beginDismiss(current),
                detach: () => this.#detach(current),
                processGone: () => {
                    this.state(current.id, 'ended');
                    this.end(current.id);
                },
            });
            this.#leases.set(request.leaseId, lease);
            pendingTabOwner = {
                previous,
                newTab: !!request.action.newTab,
                attachSelected: !!request.action.attachSelected,
                tabId: request.action.tabId,
            };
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
        try {
            if (request.action.type === 'open' && !this.#canAct(lease)) await this.#waitForSurface(lease, epoch, 3000);
            this.#check(lease, epoch);
            if (pendingTabOwner) {
                if (!admitted()) throw new Error(BROWSER_ERROR.tabHidden);
                const previousOwner = this.#otherOwnerToRelease(lease.chat, lease.view, lease.tab, lease.id);
                if (previousOwner) this.#forgetTab(previousOwner.chat, lease.tab);
                const saved = this.#savedTab(lease.chat, lease.tab);
                saved?.cleanup();
                const chat = lease.chat;
                const tabId = lease.tab;
                const forget = () => {
                    this.#forgetTab(chat, tabId);
                };
                lease.contents.once('destroyed', forget);
                const created = pendingTabOwner.newTab || !!saved?.created;
                const userTab =
                    !created &&
                    (saved
                        ? !!saved.userTab
                        : pendingTabOwner.attachSelected || (!!pendingTabOwner.tabId && !pendingTabOwner.previous));
                this.#tabs.set(this.#tabKey(lease.chat, lease.tab), {
                    chat: lease.chat,
                    view: lease.view,
                    tab: lease.tab,
                    space: lease.space,
                    cleanup: () => lease.contents.off('destroyed', forget),
                    created,
                    ...(userTab && { userTab: true }),
                    ...(saved?.local && { local: saved.local }),
                    ...(saved?.marker && { marker: saved.marker }),
                });
                this.#lastTabs.set(lease.chat, lease.tab);
                lease.awaitingSelectedPage = undefined;
            }
        } catch (error) {
            if (createdLease) this.end(lease.id);
            throw error;
        }
        if (lease.running) throw new Error(BROWSER_ERROR.tabBusy);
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
                const saved = this.#savedTab(lease.chat, lease.tab);
                if (saved?.view === lease.view && saved.tab === lease.tab) {
                    this.#forgetTab(lease.chat, lease.tab);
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
                    const serial = lease.userSerial;
                    try {
                        await navigateBrowser(lease, action, completedHandoff);
                    } catch (error) {
                        if (serial !== lease.userSerial) {
                            this.#check(lease, epoch);
                            throw new Error(BROWSER_ERROR.userIntervened);
                        }
                        throw error;
                    }
                    break;
                }
                case 'observe': {
                    return await observeBrowserPage(
                        lease.snapshot,
                        {
                            send: (method, params, session) => contents.debugger.sendCommand(method, params, session),
                            getTitle: () => contents.getTitle(),
                            getURL: () => contents.getURL(),
                            getUserAt: () => lease.userAt,
                        },
                        action,
                        () => this.#check(lease, epoch)
                    );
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
                        const current = await resolveBrowserElement(lease, action.target.ref, () =>
                            this.#check(lease, epoch)
                        );
                        if (Math.abs(current.point.x - x) > 1 || Math.abs(current.point.y - y) > 1)
                            throw new Error(BROWSER_ERROR.offscreenRef(action.target.ref));
                    }
                    const modifiers = (action.modifiers ?? []).reduce(
                        (bits, modifier) => bits | { alt: 1, control: 2, meta: 4, shift: 8 }[modifier],
                        0
                    );
                    this.#check(lease, epoch);
                    this.#checkTarget(lease, action.target);
                    if (serial !== lease.userSerial) throw new Error(BROWSER_ERROR.userIntervened);
                    await this.#send(lease, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers });
                    if ('ref' in action.target) {
                        const afterHover = await resolveBrowserElement(lease, action.target.ref, () =>
                            this.#check(lease, epoch)
                        );
                        if (Math.abs(afterHover.point.x - x) > 1 || Math.abs(afterHover.point.y - y) > 1)
                            throw new Error(BROWSER_ERROR.offscreenRef(action.target.ref));
                    }
                    for (let clickCount = 1; clickCount <= (action.count ?? 1); clickCount++) {
                        if (clickCount > 1 && 'ref' in action.target) {
                            const current = await resolveBrowserElement(lease, action.target.ref, () =>
                                this.#check(lease, epoch)
                            );
                            if (Math.abs(current.point.x - x) > 1 || Math.abs(current.point.y - y) > 1)
                                throw new Error(BROWSER_ERROR.offscreenRef(action.target.ref));
                        }
                        this.#check(lease, epoch);
                        this.#checkTarget(lease, action.target);
                        if (serial !== lease.userSerial) throw new Error(BROWSER_ERROR.userIntervened);
                        await lease.cursor?.click();
                        this.#check(lease, epoch);
                        this.#checkTarget(lease, action.target);
                        if (serial !== lease.userSerial) throw new Error(BROWSER_ERROR.userIntervened);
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
                        const current = await resolveBrowserElement(lease, action.target.ref, () =>
                            this.#check(lease, epoch)
                        );
                        if (Math.abs(current.point.x - point.x) > 1 || Math.abs(current.point.y - point.y) > 1)
                            throw new Error(BROWSER_ERROR.offscreenRef(action.target.ref));
                    }
                    this.#check(lease, epoch);
                    this.#checkTarget(lease, action.target);
                    if (serial !== lease.userSerial) throw new Error(BROWSER_ERROR.userIntervened);
                    await this.#send(lease, 'Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
                    break;
                }
                case 'drag': {
                    if (!lease.view.agentVisible(lease.tab, lease.space)) throw new Error(BROWSER_ERROR.tabHidden);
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
                        if (!lease.view.agentVisible(lease.tab, lease.space)) throw new Error(BROWSER_ERROR.tabHidden);
                        if (lease.userSerial !== serial) throw new Error(BROWSER_ERROR.userIntervened);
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
                    let interrupt!: (cause: InterruptCause) => void;
                    const interrupted = new Promise<never>((_, reject) => {
                        interrupt = cause =>
                            reject(new Error(cause === 'user' ? BROWSER_ERROR.userIntervened : BROWSER_ERROR.paused));
                    });
                    void interrupted.catch(() => undefined);
                    lease.interrupts.add(interrupt);
                    const wait = <T>(operation: Promise<T>) =>
                        Promise.race([inputAcknowledgement(operation), interrupted]);
                    const mouse = (event: Electron.MouseInputEvent) => {
                        const viewScale = this.#viewScale(lease);
                        lease.input = true;
                        try {
                            contents.sendInputEvent(
                                viewScale === 1
                                    ? event
                                    : {
                                          ...event,
                                          x: Math.round(event.x * viewScale),
                                          y: Math.round(event.y * viewScale),
                                      }
                            );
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
                        if ('ref' in action.from)
                            await resolveBrowserElement(lease, action.from.ref, () => this.#check(lease, epoch));
                        if ('ref' in action.to)
                            await resolveBrowserElement(lease, action.to.ref, () => this.#check(lease, epoch));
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
                            const element = await resolveBrowserElement(lease, action.from.ref, () =>
                                this.#check(lease, epoch)
                            );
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
                                if (pressed) {
                                    const release = {
                                        ...integerPoint(position),
                                        button: 'left' as const,
                                        clickCount: 1,
                                    };
                                    if (lease.view.agentVisible(lease.tab, lease.space))
                                        mouse({ ...release, type: 'mouseUp' });
                                    else
                                        await inputAcknowledgement(
                                            this.#send(lease, 'Input.dispatchMouseEvent', {
                                                ...release,
                                                type: 'mouseReleased',
                                            })
                                        );
                                }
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
                case 'paste': {
                    const serial = lease.userSerial;
                    if (action.ref !== null) {
                        const element = await resolveBrowserElement(lease, action.ref, () => this.#check(lease, epoch));
                        this.#check(lease, epoch);
                        await contents.debugger.sendCommand(
                            'DOM.focus',
                            { objectId: element.objectId },
                            element.session
                        );
                        this.#check(lease, epoch);
                        this.#checkTarget(lease, { ref: action.ref });
                    }
                    if (serial !== lease.userSerial) throw new Error(BROWSER_ERROR.userIntervened);
                    if (action.format === 'html')
                        await clipboard.write([new ClipboardItem({ 'text/html': action.text })]);
                    else await clipboard.writeText(action.text);
                    this.#check(lease, epoch);
                    if (serial !== lease.userSerial) throw new Error(BROWSER_ERROR.userIntervened);
                    contents.paste();
                    break;
                }
                case 'markTab': {
                    const tab = this.#savedTab(lease.chat, lease.tab);
                    if (!tab) throw new Error('Browser tab is unavailable');
                    tab.marker = action.marker;
                    break;
                }
                case 'type': {
                    const serial = lease.userSerial;
                    if (action.ref !== null) {
                        const element = await resolveBrowserElement(lease, action.ref, () => this.#check(lease, epoch));
                        this.#check(lease, epoch);
                        await contents.debugger.sendCommand(
                            'DOM.focus',
                            { objectId: element.objectId },
                            element.session
                        );
                        this.#check(lease, epoch);
                        this.#checkTarget(lease, { ref: action.ref });
                        if (serial !== lease.userSerial) throw new Error(BROWSER_ERROR.userIntervened);
                    }
                    await this.#send(lease, 'Input.insertText', { text: action.text });
                    break;
                }
                case 'key': {
                    const serial = lease.userSerial;
                    if (action.ref !== null) {
                        const element = await resolveBrowserElement(lease, action.ref, () => this.#check(lease, epoch));
                        this.#check(lease, epoch);
                        await contents.debugger.sendCommand(
                            'DOM.focus',
                            { objectId: element.objectId },
                            element.session
                        );
                        this.#check(lease, epoch);
                        this.#checkTarget(lease, { ref: action.ref });
                        if (serial !== lease.userSerial) throw new Error(BROWSER_ERROR.userIntervened);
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
                case 'selectText': {
                    const serial = lease.userSerial;
                    const element = await resolveBrowserElement(lease, action.ref, () => this.#check(lease, epoch), {
                        scroll: false,
                    });
                    const guard = () => {
                        this.#check(lease, epoch);
                        this.#checkTarget(lease, { ref: action.ref });
                        if (serial !== lease.userSerial) throw new Error(BROWSER_ERROR.userIntervened);
                    };
                    const select = async (preview: boolean) => {
                        const result = await contents.debugger.sendCommand(
                            'Runtime.callFunctionOn',
                            {
                                objectId: element.objectId,
                                functionDeclaration: SELECT_TEXT_FUNCTION,
                                arguments: [
                                    { value: action.text },
                                    { value: action.prefix ?? '' },
                                    { value: action.suffix ?? '' },
                                    { value: action.selectionType ?? 'text' },
                                    { value: preview },
                                ],
                                returnByValue: true,
                            },
                            element.session
                        );
                        // The selection may already have run; interruption means its outcome is uncertain.
                        guard();
                        if (result.exceptionDetails || result.result?.value === 'unsupported')
                            throw new Error('This element does not support text selection');
                        if (result.result?.value === 'secure') throw new Error('Secure fields require user input');
                        if (result.result?.value === 'ambiguous')
                            throw new Error('Text selection must match exactly once');
                        if (result.result?.value !== 'ok') throw new Error('Text selection failed');
                    };
                    guard();
                    await select(true);
                    await contents.debugger.sendCommand('DOM.focus', { objectId: element.objectId }, element.session);
                    guard();
                    await select(false);
                    break;
                }
                case 'setValue':
                case 'select': {
                    const serial = lease.userSerial;
                    const element = await resolveBrowserElement(lease, action.ref, () => this.#check(lease, epoch));
                    this.#check(lease, epoch);
                    this.#checkTarget(lease, { ref: action.ref });
                    if (serial !== lease.userSerial) throw new Error(BROWSER_ERROR.userIntervened);
                    if (action.type === 'setValue') {
                        await contents.debugger.sendCommand(
                            'DOM.focus',
                            { objectId: element.objectId },
                            element.session
                        );
                        this.#check(lease, epoch);
                        this.#checkTarget(lease, { ref: action.ref });
                        if (serial !== lease.userSerial) throw new Error(BROWSER_ERROR.userIntervened);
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
                        if (serial !== lease.userSerial) throw new Error(BROWSER_ERROR.userIntervened);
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
                        const current = await resolveBrowserElement(lease, action.target.ref, () =>
                            this.#check(lease, epoch)
                        );
                        if (Math.abs(current.point.x - point.x) > 1 || Math.abs(current.point.y - point.y) > 1)
                            throw new Error(BROWSER_ERROR.offscreenRef(action.target.ref));
                    }
                    const amount = Math.round((action.pages ?? 1) * 500);
                    this.#check(lease, epoch);
                    this.#checkTarget(lease, action.target);
                    if (serial !== lease.userSerial) throw new Error(BROWSER_ERROR.userIntervened);
                    await this.#send(lease, 'Input.dispatchMouseEvent', {
                        type: 'mouseWheel',
                        ...point,
                        deltaX: action.direction === 'left' ? -amount : action.direction === 'right' ? amount : 0,
                        deltaY: action.direction === 'up' ? -amount : action.direction === 'down' ? amount : 0,
                    });
                    break;
                }
                case 'viewport': {
                    const read = action.width === undefined && !action.reset;
                    if (!read)
                        lease.view.agentSetViewport(
                            lease.tab,
                            action.reset
                                ? undefined
                                : {
                                      width: action.width!,
                                      height: action.height!,
                                      mobile: action.mobile ?? false,
                                      deviceScaleFactor: action.deviceScaleFactor ?? 1,
                                  }
                        );
                    // The size reaches the page through another channel than the debugger's: a frame must pass before the next read sees it.
                    if (!read) await this.#frame(lease);
                    this.#check(lease, epoch);
                    const now = lease.view.agentViewport(lease.tab);
                    const size = `${now.width}x${now.height} at ${now.deviceScaleFactor}x${now.viewport?.mobile ? ', mobile' : ''}`;
                    return {
                        url: contents.getURL(),
                        title: contents.getTitle(),
                        generation: lease.snapshot.generation,
                        text: read
                            ? JSON.stringify({
                                  width: now.width,
                                  height: now.height,
                                  deviceScaleFactor: now.deviceScaleFactor,
                                  mobile: now.viewport?.mobile ?? false,
                                  emulated: now.viewport !== undefined,
                              })
                            : action.reset
                              ? `Viewport follows the panel, ${size}`
                              : `Viewport set to ${size}`,
                        ...(lease.userAt && { userActiveMs: Date.now() - lease.userAt }),
                    };
                }
                case 'screenshot':
                    // Keep the lease busy until capture and cursor restoration finish.
                    return await captureBrowserScreenshot(
                        lease,
                        action,
                        () => this.#check(lease, epoch),
                        request.navigationThumbnail
                    );
                case 'handoff':
                    if (lease.cursor) await lease.cursor.setVisible(false);
                    lease.phase = 'handed_off';
                    lease.epoch++;
                    {
                        const tab = this.#savedTab(lease.chat, lease.tab);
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
