import { BROWSER_ERROR } from '@clowdy/protocol';

import { browserUrl } from './browser';
import { BrowserSnapshot } from './browserSnapshot';

import type { BrowserActionRequest, BrowserResult } from '@clowdy/protocol';
import type { WebContents } from 'electron';
import type { BrowserViews } from './browser';

type Phase = 'active' | 'paused' | 'handed_off';
type Notification = Phase | 'ended';
type InterruptCause = 'user' | 'control' | 'end';
type Point = { x: number; y: number };
type Target = Point | { ref: number };
const INPUT_ACK_TIMEOUT_MS = 2_000;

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

async function inputAcknowledgement<T>(promise: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error('Browser input timed out')), INPUT_ACK_TIMEOUT_MS);
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}
interface Lease {
    id: string;
    chat: string;
    space: string;
    tab: string;
    contents: WebContents;
    view: BrowserViews;
    phase: Phase;
    epoch: number;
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
}

/** Local control remains attached only for the lifetime of a lease. */
export class BrowserAgent {
    readonly #leases = new Map<string, Lease>();
    readonly #snapshots = new WeakMap<WebContents, BrowserSnapshot>();
    readonly #tabs = new Map<
        string,
        { view: BrowserViews; tab: string; space: string; cleanup: () => void; handoff?: 'pending' | 'done' }
    >();
    constructor(private readonly state: (id: string, phase: Notification) => void) {}

    viewForLease(id: string): BrowserViews | undefined {
        return this.#leases.get(id)?.view;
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
            const lease = [...this.#leases.values()].find(item => item.view === view && item.tab === id && !item.ended);
            if (lease) return { phase: lease.phase };
            const tab = [...this.#tabs.values()].find(item => item.view === view && item.tab === id);
            return tab?.handoff === 'pending' ? { phase: 'handed_off' } : undefined;
        };
        view.onAgentCommand = (id, command) => {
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
            for (const interrupt of lease.interrupts) interrupt('control');
            lease.phase = command === 'pause' ? 'paused' : 'active';
            this.state(lease.id, lease.phase);
            view.agentChanged();
        };
    }

    end(id: string): void {
        const lease = this.#leases.get(id);
        if (!lease) return;
        lease.ended = true;
        lease.epoch++;
        for (const interrupt of lease.interrupts) interrupt('end');
        this.#leases.delete(id);
        lease.cancelNavigation?.();
        lease.cleanup();
        lease.view.agentChanged();
        if (!lease.pairPending) this.#detach(lease);
    }
    endAll(): void {
        for (const id of this.#leases.keys()) this.end(id);
    }
    #detach(lease: Lease): void {
        if (lease.detached) return;
        lease.detached = true;
        lease.snapshot.detached();
        try {
            if (!lease.contents.isDestroyed() && lease.contents.debugger.isAttached()) lease.contents.debugger.detach();
        } catch {
            /* already detached */
        }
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
                await inputAcknowledgement(released);
            } catch (error) {
                if (!lease.contents.isDestroyed()) lease.contents.close();
                this.state(lease.id, 'ended');
                this.end(lease.id);
                throw error;
            }
            let outcome: Awaited<typeof pressOutcome>;
            try {
                outcome = await inputAcknowledgement(pressOutcome);
            } catch (error) {
                this.state(lease.id, 'ended');
                this.end(lease.id);
                throw error;
            }
            if (outcome) throw outcome.error;
        } finally {
            lease.pairPending = false;
            if (lease.ended) this.#detach(lease);
        }
    }
    #check(lease: Lease, epoch: number): void {
        if (lease.ended || lease.epoch !== epoch || lease.phase !== 'active') throw new Error(BROWSER_ERROR.paused);
        if (!lease.view.agentVisible(lease.tab, lease.space)) throw new Error(BROWSER_ERROR.tabHidden);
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
            const contains = await send('Runtime.callFunctionOn', {
                objectId,
                functionDeclaration: `function(hit) { for (let node = hit; node; node = node.parentNode || node.host) if (node === this) return true; return false; }`,
                arguments: [{ objectId: hitObject.object.objectId }],
                returnByValue: true,
            });
            guard();
            if (!contains.result.value) {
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
    async execute(request: BrowserActionRequest, view: BrowserViews, activate = true): Promise<BrowserResult> {
        let lease = this.#leases.get(request.leaseId);
        let completedHandoff = false;
        if (lease && request.action.type === 'open' && request.action.attachSelected)
            throw new Error('A browser tab is already controlled');
        if (lease && request.action.type === 'open' && activate) view.selectAgentTab(lease.tab, lease.space);
        if (!lease) {
            if (request.action.type !== 'open') throw new Error('Browser lease is unavailable');
            const previous = this.#tabs.get(request.chatId);
            if (previous?.handoff === 'pending') throw new Error(BROWSER_ERROR.paused);
            completedHandoff = previous?.handoff === 'done';
            const tab = view.agentTab(
                request.spaceId,
                previous?.view === view && previous.space === request.spaceId ? previous.tab : undefined,
                request.action.attachSelected,
                activate
            );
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
            lease = {
                id: request.leaseId,
                chat: request.chatId,
                space: request.spaceId,
                tab: tab.id,
                contents: tab.contents,
                view,
                phase: 'active',
                epoch: 0,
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
            };
            const current = lease;
            const gone = () => {
                this.state(current.id, 'ended');
                this.end(current.id);
            };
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
                tab.contents.off('destroyed', gone);
                tab.contents.off('render-process-gone', gone);
                tab.contents.off('before-mouse-event', mouseMove);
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
        }
        const epoch = lease.epoch;
        this.#check(lease, epoch);
        if (lease.running) throw new Error('Browser tab is busy');
        lease.running = true;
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
                    if (action.type === 'open' && (completedHandoff || action.attachSelected)) break;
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
                case 'click': {
                    const serial = lease.userSerial;
                    const { x, y } = await this.#point(lease, epoch, action.target);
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
                                        if (lease.ended) this.#detach(lease);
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
                    if (action.fullPage) throw new Error(BROWSER_ERROR.unsupported);
                    const capture = await contents.capturePage(action.clip);
                    this.#check(lease, epoch);
                    return {
                        url: contents.getURL(),
                        title: contents.getTitle(),
                        generation: lease.snapshot.generation,
                        image: { mimeType: 'image/png', data: capture.toPNG().toString('base64') },
                        ...(lease.userAt && { userActiveMs: Date.now() - lease.userAt }),
                    };
                }
                case 'handoff':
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
                if (lease.ended) this.#detach(lease);
            }
        }
    }
}
