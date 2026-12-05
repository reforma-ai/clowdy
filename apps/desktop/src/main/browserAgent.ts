import { BROWSER_ERROR } from '@clowdy/protocol';

import { browserUrl } from './browser';
import { BrowserSnapshot } from './browserSnapshot';

import type { BrowserActionRequest, BrowserResult } from '@clowdy/protocol';
import type { WebContents } from 'electron';
import type { BrowserViews } from './browser';

type Phase = 'active' | 'paused' | 'handed_off';
type Notification = Phase | 'ended';
const INPUT_ACK_TIMEOUT_MS = 2_000;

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
    snapshot: BrowserSnapshot;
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
                if (lease.contents === contents && !lease.input) lease.userAt = Date.now();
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
                snapshot,
            };
            const current = lease;
            const gone = () => {
                this.state(current.id, 'ended');
                this.end(current.id);
            };
            tab.contents.once('destroyed', gone);
            tab.contents.once('render-process-gone', gone);
            current.cleanup = () => {
                tab.contents.off('destroyed', gone);
                tab.contents.off('render-process-gone', gone);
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
                    if (!('x' in action.target)) throw new Error(BROWSER_ERROR.unsupported);
                    const { x, y } = action.target;
                    const modifiers = (action.modifiers ?? []).reduce(
                        (bits, modifier) => bits | { alt: 1, control: 2, meta: 4, shift: 8 }[modifier],
                        0
                    );
                    for (let clickCount = 1; clickCount <= (action.count ?? 1); clickCount++) {
                        this.#check(lease, epoch);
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
                case 'type':
                    if (action.ref !== null) throw new Error(BROWSER_ERROR.unsupported);
                    await this.#send(lease, 'Input.insertText', { text: action.text });
                    break;
                case 'key': {
                    if (action.ref !== null) throw new Error(BROWSER_ERROR.unsupported);
                    const { text, ...key } = keyEvent(action.key);
                    await this.#pair(
                        lease,
                        'Input.dispatchKeyEvent',
                        { type: 'keyDown', ...key, ...(text && { text, unmodifiedText: text }) },
                        { type: 'keyUp', ...key }
                    );
                    break;
                }
                case 'scroll': {
                    if (!('x' in action.target)) throw new Error(BROWSER_ERROR.unsupported);
                    const amount = Math.round((action.pages ?? 1) * 500);
                    await this.#send(lease, 'Input.dispatchMouseEvent', {
                        type: 'mouseWheel',
                        ...action.target,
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
            lease.running = false;
            if (lease.ended) this.#detach(lease);
        }
    }
}
