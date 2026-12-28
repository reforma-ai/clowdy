import { randomUUID } from 'node:crypto';

import { BrowserRouteError } from '../backends/service';
import { browserUrl } from './browserAddressPolicy';

import type { BrowserWindow, Session } from 'electron';
import type {
    BrowserBounds,
    BrowserCommand,
    BrowserState,
    DeviceBrowserStatus,
    DeviceBrowserTarget,
} from '../../shared/browser';
import type {
    BrowserAnnotationCommand,
    BrowserAnnotationEvent,
    BrowserAnnotationResult,
} from '../../shared/browserAnnotation';
import type { BrowsingDataChoice } from '../../shared/browsingData';
import type { BrowserRouteState, DeviceBrowserRoute } from '../backends/service';
import type { BrowserViews } from './browser';
import type { DeviceBrowserProfile } from './deviceBrowserProfile';

/** The devices a window keeps pages of. Beyond this the one shown longest ago gives its route back; its tabs load again when it is shown. */
const MAX_LIVE_DEVICES = 4;

type Views = Pick<
    BrowserViews,
    | 'execute'
    | 'annotation'
    | 'state'
    | 'snapshot'
    | 'restore'
    | 'hide'
    | 'retire'
    | 'freeze'
    | 'hasPages'
    | 'closeAll'
    | 'resumeAfterClose'
    | 'forgetClosedTabs'
>;

/** Where routes come from. Any transport that proves the device and returns an authenticated proxy fits. */
export interface DeviceRouteProvider {
    state(daemonId: string): BrowserRouteState;
    deviceKey(daemonId: string): string | undefined;
    open(daemonId: string, signal: AbortSignal): Promise<DeviceBrowserRoute>;
}

export interface DeviceBrowsersDeps<V extends Views = BrowserViews> {
    routes: DeviceRouteProvider;
    openProfile(proxy: DeviceBrowserRoute['proxy']): Promise<DeviceBrowserProfile>;
    createViews(
        window: BrowserWindow,
        session: Session,
        daemonId: string,
        notify: (state: BrowserState) => void,
        notifyAnnotation: (event: BrowserAnnotationEvent) => void
    ): V;
    publish(window: BrowserWindow, target: DeviceBrowserTarget, state: BrowserState): void;
    publishAnnotation?(window: BrowserWindow, target: DeviceBrowserTarget, event: BrowserAnnotationEvent): void;
    routeChanged(window: BrowserWindow, target: DeviceBrowserTarget): void;
}

interface SavedTab {
    id: string;
    url: string;
    title: string;
    space: string;
}

interface Live<V extends Views> {
    controller: AbortController;
    deviceKey: string;
    profile: DeviceBrowserProfile;
    views: V;
    /** Ends with the route or its owner. */
    ended: AbortSignal;
    /** Tells the handles that these views end, before any page of theirs is closed. */
    retired: AbortController;
    /** How many handles hold these views, which are then not given up for another device. */
    holds: number;
}

/**
 * One live generation of a device's pages in one window: this route, this profile and these views. It never moves to a later route of the same device, so whoever
 * holds it after a loss must ask for another. It stays in the main process.
 */
export interface DeviceBrowserHandle<V extends Views = BrowserViews> {
    readonly views: V;
    /** Aborted before the pages close, whatever ended them. */
    readonly signal: AbortSignal;
    /** Whether the route still carries these pages for the account and machine it was opened for. */
    current(): boolean;
    /** Whether the window's panel is on these pages of the space, and not on a tab a lost route left behind. */
    showing(space: string): boolean;
    release(): void;
}

/** One device in one window. */
interface Entry<V extends Views> {
    window: BrowserWindow;
    daemonId: string;
    space: string;
    bounds: BrowserBounds | null;
    shownAt: number;
    /** The panel was told that the route is unavailable, and waits to hear that it changed. */
    waiting: boolean;
    opening?: Promise<DeviceBrowserStatus>;
    /** The panel itself waits for `opening`, so it goes on even when no tab does. */
    panelWaits: boolean;
    /** How many agents wait for `opening`. */
    agentWaits: number;
    controller?: AbortController;
    live?: Live<V>;
    /** The tabs of a route that ended, as errors until the person loads one again. */
    saved: SavedTab[];
    /** Per-space selected held error tab; present when that space is viewing a held error tab rather than a live view. */
    savedSelection: Map<string, string>;
    /** IDs of held or newly added tabs that explicitly asked to load on the route currently opening. */
    pendingTabs: Set<string>;
    savedKey?: string;
}

const LOST_ROUTE_ERROR = 'The connection to this device was lost';

/**
 * Native tabs that browse through another device: one route, one profile and one set of views for each device of a window. Local tabs, the saved session and the agent of
 * this computer never see them. A command that names a device or space other than the one on show is refused, so it cannot land in another device's page or in a local one.
 */
export class DeviceBrowsers<V extends Views = BrowserViews> {
    readonly #entries = new Set<Entry<V>>();
    #shows = 0;

    constructor(private readonly deps: DeviceBrowsersDeps<V>) {}

    /** The panel shows this device and space. Repeated calls share one route. */
    async open(window: BrowserWindow, target: DeviceBrowserTarget): Promise<DeviceBrowserStatus> {
        const entry = this.#entryOf(window, target);
        this.#show(entry, target.space);
        this.#checkSavedIdentity(entry);
        if (entry.live) {
            if (this.#isShowingSaved(entry)) this.#publish(entry);
            return 'native';
        }
        const hasOwnSaved = this.#hasSavedInSpace(entry, target.space);
        // Showing the panel does not reload tabs from a lost route, and preserves same-device/account held tabs
        // even across a capability downgrade (`unsupported`) or worktree switch.
        if (!entry.opening) {
            if (hasOwnSaved) return 'native';
            if (entry.saved.length > 0 && this.deps.routes.state(target.daemonId) === 'available') {
                return 'native';
            }
        }
        const opening = this.#ensure(entry);
        entry.panelWaits = !!entry.opening;
        const status = await opening;
        if (status !== 'native' && this.#hasSavedInSpace(entry, target.space)) return 'native';
        if (status === 'unsupported') {
            if (!entry.live && entry.saved.length === 0) this.#entries.delete(entry);
        } else if (status === 'unavailable') {
            entry.waiting = true;
        }
        return status;
    }

    /**
     * The pages of a device for an agent, on a route opened now when there is none. What the panel shows stays as it is, and tabs of a lost route keep their error.
     */
    async acquire(
        window: BrowserWindow,
        target: DeviceBrowserTarget,
        signal: AbortSignal
    ): Promise<DeviceBrowserHandle<V>> {
        signal.throwIfAborted();
        const entry = this.#entryOf(window, target);
        this.#checkSavedIdentity(entry);
        const cancelled = Promise.withResolvers<never>();
        const cancel = () => cancelled.reject(signal.reason);
        signal.addEventListener('abort', cancel, { once: true });
        entry.agentWaits++;
        let status: DeviceBrowserStatus;
        try {
            status = await Promise.race([this.#ensure(entry), cancelled.promise]);
        } finally {
            signal.removeEventListener('abort', cancel);
            entry.agentWaits--;
            this.#cancelUnneeded(entry);
            if (!entry.live && !entry.opening && !entry.shownAt && entry.saved.length === 0)
                this.#entries.delete(entry);
        }
        const handle = this.held(window, target.daemonId);
        if (!handle)
            throw new BrowserRouteError(
                status === 'unsupported' ? 'unsupported' : 'unavailable',
                'This device has no native browser route'
            );
        if (entry.waiting) {
            // The panel offers to try again: these pages are what it waits for.
            entry.waiting = false;
            this.deps.routeChanged(window, { daemonId: entry.daemonId, space: entry.space });
        }
        return handle;
    }

    /** The pages of a device that are live now, or nothing. Opens no route. */
    held(window: BrowserWindow, daemonId: string): DeviceBrowserHandle<V> | undefined {
        const entry = this.#find(window, daemonId);
        const live = entry?.live;
        if (!entry || !live) return undefined;
        const current = () =>
            entry.live === live &&
            this.#entries.has(entry) &&
            !live.ended.aborted &&
            !window.isDestroyed() &&
            this.deps.routes.deviceKey(daemonId) === live.deviceKey;
        if (!current()) return undefined;
        live.holds++;
        let released = false;
        return {
            views: live.views,
            signal: live.retired.signal,
            current,
            showing: space =>
                current() && this.#shown(window, { daemonId, space }) === entry && !this.#isShowingSaved(entry),
            release: () => {
                if (released) return;
                released = true;
                live.holds--;
            },
        };
    }

    async command(window: BrowserWindow, target: DeviceBrowserTarget, command: BrowserCommand): Promise<BrowserState> {
        const entry = this.#shown(window, target);
        if (!entry) throw new Error('The browser of this device is not on show');
        if (command.type === 'bounds') {
            // Kept while the route opens, so what is applied then is where the panel is, or that it is gone.
            entry.bounds = command.bounds;
        }
        if (entry.live) return this.#commandLive(entry, command);
        this.#checkSavedIdentity(entry);
        if (!this.#editSaved(entry, command)) return this.#state(entry);
        const opened = this.#ensure(entry);
        this.#publish(entry);
        await opened;
        if (!entry.live && !entry.opening) entry.pendingTabs.clear();
        this.#publish(entry);
        return this.#state(entry);
    }

    async freeze(window: BrowserWindow, target: DeviceBrowserTarget): Promise<string | null> {
        const entry = this.#shown(window, target);
        const live = entry?.live;
        if (!entry || !live || this.#isShowingSaved(entry)) return null;
        const image = await live.views.freeze();
        return this.#shown(window, target)?.live === live && !this.#isShowingSaved(entry) ? image : null;
    }

    async annotation(
        window: BrowserWindow,
        target: DeviceBrowserTarget,
        command: BrowserAnnotationCommand
    ): Promise<BrowserAnnotationResult> {
        const entry = this.#shown(window, target);
        if (!entry || !this.#canAnnotate(entry, entry.live)) return { active: false };
        return entry.live.views.annotation(command);
    }

    /** A connection changed: a panel that waits for its device may ask again. */
    routesChanged(): void {
        for (const entry of this.#entries) {
            if (!entry.waiting || entry.live || entry.opening) continue;
            if (this.deps.routes.state(entry.daemonId) === 'unavailable') continue;
            entry.waiting = false;
            this.deps.routeChanged(entry.window, { daemonId: entry.daemonId, space: entry.space });
        }
    }

    hide(window: BrowserWindow): void {
        for (const entry of this.#entries) if (entry.window === window) this.#hideEntry(entry);
    }

    windowClosed(window: BrowserWindow): void {
        for (const entry of [...this.#entries]) {
            if (entry.window !== window) continue;
            this.#entries.delete(entry);
            this.#end(entry);
        }
    }

    viewsOf(window: BrowserWindow): V[] {
        return this.#liveOf(window).map(entry => entry.live.views);
    }

    allViews(): V[] {
        return [...this.#entries].flatMap(entry => entry.live?.views ?? []);
    }

    async clear(choice: BrowsingDataChoice): Promise<void> {
        const live = [...this.#entries].flatMap(entry => entry.live ?? []);
        for (const { views } of live) views.forgetClosedTabs();
        // Every device is cleared before a failure of one is reported.
        const results = await Promise.allSettled(live.map(({ profile }) => profile.clear(choice)));
        const failed = results.filter(result => result.status === 'rejected');
        if (failed.length > 0)
            throw new AggregateError(
                failed.map(({ reason }) => reason),
                'The browsing data of a device was not cleared'
            );
    }

    #entryOf(window: BrowserWindow, target: DeviceBrowserTarget): Entry<V> {
        const found = this.#find(window, target.daemonId);
        if (found) return found;
        const entry: Entry<V> = {
            window,
            daemonId: target.daemonId,
            space: target.space,
            bounds: null,
            shownAt: 0,
            waiting: false,
            panelWaits: false,
            agentWaits: 0,
            saved: [],
            savedSelection: new Map(),
            pendingTabs: new Set(),
        };
        this.#entries.add(entry);
        return entry;
    }

    #find(window: BrowserWindow, daemonId: string): Entry<V> | undefined {
        return [...this.#entries].find(entry => entry.window === window && entry.daemonId === daemonId);
    }

    /** The target's entry, while it is the one the window showed last. */
    #shown(window: BrowserWindow, { daemonId, space }: DeviceBrowserTarget): Entry<V> | undefined {
        const entry = this.#find(window, daemonId);
        // An entry that only an agent opened was never on show.
        if (entry?.space !== space || !entry.shownAt) return undefined;
        const newer = [...this.#entries].some(other => other.window === window && other.shownAt > entry.shownAt);
        return newer ? undefined : entry;
    }

    #liveOf(window: BrowserWindow): (Entry<V> & { live: Live<V> })[] {
        return [...this.#entries].filter(
            (entry): entry is Entry<V> & { live: Live<V> } => entry.window === window && !!entry.live
        );
    }

    #hasSavedInSpace(entry: Entry<V>, space: string): boolean {
        return entry.saved.some(tab => tab.space === space);
    }

    #isShowingSaved(entry: Entry<V>): boolean {
        if (!entry.live) return true;
        return entry.savedSelection.has(entry.space);
    }

    #canAnnotate(entry: Entry<V>, live: Live<V> | undefined): live is Live<V> {
        return (
            live !== undefined &&
            !live.ended.aborted &&
            this.deps.routes.deviceKey(entry.daemonId) === live.deviceKey &&
            !this.#isShowingSaved(entry)
        );
    }

    #show(entry: Entry<V>, space: string): void {
        entry.shownAt = ++this.#shows;
        entry.waiting = false;
        this.#hideOthers(entry);
        if (entry.space === space) return;
        this.#hideEntry(entry);
        entry.space = space;
        entry.live?.views.execute({ type: 'space', space });
    }

    #hideEntry(entry: Entry<V>): void {
        entry.bounds = null;
        entry.live?.views.hide();
    }

    #hideOthers(shown: Entry<V>): void {
        for (const entry of this.#entries) if (entry !== shown && entry.window === shown.window) this.#hideEntry(entry);
    }

    #ensure(entry: Entry<V>): Promise<DeviceBrowserStatus> {
        if (entry.live) return Promise.resolve('native');
        if (entry.opening) return entry.opening;
        const opening = this.#start(entry).finally(() => {
            if (entry.opening !== opening) return;
            entry.opening = undefined;
            entry.panelWaits = false;
        });
        entry.opening = opening;
        return opening;
    }

    /** Gives up the route that only closed tabs asked for. What it already made is retired as it arrives, and a later address opens a new one. */
    #cancelUnneeded(entry: Entry<V>): void {
        if (!entry.opening || entry.panelWaits || entry.agentWaits > 0 || entry.pendingTabs.size > 0) return;
        entry.opening = undefined;
        entry.controller?.abort();
    }

    async #start(entry: Entry<V>): Promise<DeviceBrowserStatus> {
        const { daemonId, window } = entry;
        const { routes } = this.deps;
        const state = routes.state(daemonId);
        if (state !== 'available') return state;
        const controller = new AbortController();
        entry.controller = controller;
        let profile: DeviceBrowserProfile | undefined;
        let views: V | undefined;
        try {
            const { deviceKey, proxy } = await routes.open(daemonId, controller.signal);
            profile = await this.deps.openProfile(proxy);
            const ended = AbortSignal.any([controller.signal, proxy.signal]);
            ended.throwIfAborted();
            // Another account or machine behind the same ID starts empty.
            if (entry.savedKey !== undefined && entry.savedKey !== deviceKey) this.#forgetSaved(entry);

            // Restore ONLY the tabs that explicitly asked to load on this route; keep untouched failed tabs
            // (including those in other spaces/worktrees) held in error until an explicit action loads them.
            const toRestore = entry.saved.filter(tab => entry.pendingTabs.has(tab.id));
            const restoredIds = new Set(toRestore.map(tab => tab.id));
            const restoredSelected: Record<string, number> = {};
            for (const [space, id] of entry.savedSelection) {
                if (!restoredIds.has(id)) continue;
                restoredSelected[space] = toRestore.findIndex(tab => tab.id === id);
            }

            const created = this.deps.createViews(
                window,
                profile.session,
                daemonId,
                next => {
                    if (entry.live?.views === created && (next.space === undefined || next.space === entry.space)) {
                        this.#publish(entry, this.#mergeState(entry, next));
                    }
                },
                event => {
                    const target = { daemonId, space: entry.space };
                    if (
                        entry.live?.views === created &&
                        this.#shown(window, target) === entry &&
                        this.#canAnnotate(entry, entry.live)
                    )
                        this.deps.publishAnnotation?.(window, target, event);
                }
            );
            views = created;
            const live: Live<V> = {
                controller,
                deviceKey,
                profile,
                views,
                ended,
                retired: new AbortController(),
                holds: 0,
            };
            if (toRestore.length > 0) {
                views.restore({
                    tabs: toRestore.map(({ url, title, space }) => ({ url, title, space })),
                    selected: restoredSelected,
                });
                entry.saved = entry.saved.filter(tab => !restoredIds.has(tab.id));
                for (const space of Object.keys(restoredSelected)) entry.savedSelection.delete(space);
            }
            entry.pendingTabs.clear();
            entry.live = live;
            views.execute({ type: 'space', space: entry.space });
            if (!this.#isShowingSaved(entry)) {
                views.execute({ type: 'bounds', bounds: entry.bounds });
            }
            entry.savedKey = deviceKey;
            ended.addEventListener('abort', () => this.#lose(entry, live), { once: true });
            this.#trim(entry);
            return 'native';
        } catch (error) {
            if (entry.live?.controller === controller) entry.live = undefined;
            controller.abort();
            views?.retire();
            if (profile) this.#retire(profile);
            return error instanceof BrowserRouteError && error.reason === 'unsupported' ? 'unsupported' : 'unavailable';
        } finally {
            if (entry.controller === controller) entry.controller = undefined;
        }
    }

    /** Keeps the addresses of a route that ended. Its pages, their profile and the connection behind them are never used again. */
    #lose(entry: Entry<V>, live: Live<V>): void {
        if (entry.live !== live) return;
        const { tabs, selected } = live.views.snapshot();
        const fromLive = tabs.map(tab => ({
            id: randomUUID(),
            url: browserUrl(tab.url) && !tab.url.startsWith('blob:') ? tab.url : 'about:blank',
            title: tab.title,
            space: tab.space ?? entry.space,
        }));
        const nextSelection = new Map(entry.savedSelection);
        for (const { space, index } of selected) {
            const s = space ?? entry.space;
            if (!nextSelection.has(s) && fromLive[index]) nextSelection.set(s, fromLive[index]!.id);
        }
        entry.saved = [...entry.saved, ...fromLive];
        for (const tab of entry.saved) {
            if (!nextSelection.has(tab.space)) nextSelection.set(tab.space, tab.id);
        }
        entry.savedSelection = nextSelection;
        entry.savedKey = live.deviceKey;
        entry.pendingTabs.clear();
        this.#end(entry);
        this.#publish(entry);
    }

    /** Stops the route's traffic first; its port is given back once no page or worker can use it. */
    #end(entry: Entry<V>): void {
        const { live, controller } = entry;
        entry.live = undefined;
        live?.retired.abort();
        controller?.abort();
        if (!live) return;
        live.controller.abort();
        live.views.retire();
        this.#retire(live.profile);
    }

    #retire(profile: DeviceBrowserProfile): void {
        void profile.retire().catch(error => console.warn('[browser] A device profile did not retire:', error));
    }

    /** Keeps the device just opened, the one on show and those an agent works on, even beyond the limit. */
    #trim(opened: Entry<V>): void {
        const live = this.#liveOf(opened.window);
        const unused = live
            .filter(entry => entry !== opened && entry.live.holds === 0 && this.#shown(entry.window, entry) !== entry)
            .sort((a, b) => a.shownAt - b.shownAt);
        for (const entry of unused.slice(0, Math.max(0, live.length - MAX_LIVE_DEVICES))) this.#lose(entry, entry.live);
    }

    #forgetSaved(entry: Entry<V>): void {
        entry.saved = [];
        entry.savedSelection = new Map();
        entry.pendingTabs.clear();
        entry.savedKey = undefined;
    }

    #checkSavedIdentity(entry: Entry<V>): void {
        if (!entry.live && entry.savedKey && this.deps.routes.deviceKey(entry.daemonId) !== entry.savedKey) {
            this.#forgetSaved(entry);
        }
    }

    #selectedSaved(entry: Entry<V>): SavedTab | undefined {
        const id = entry.savedSelection.get(entry.space);
        return entry.saved.find(tab => tab.id === id && tab.space === entry.space);
    }

    /** Handles commands while `entry.live` exists, preserving any held failed tabs in this space until explicitly acted on. */
    #commandLive(entry: Entry<V>, command: BrowserCommand): BrowserState {
        const live = entry.live!;
        if (!this.#hasSavedInSpace(entry, entry.space)) return live.views.execute(command);

        const activateLiveSpace = () => {
            entry.savedSelection.delete(entry.space);
            live.views.execute({ type: 'bounds', bounds: entry.bounds });
        };

        switch (command.type) {
            case 'state':
                return this.#state(entry);
            case 'bounds':
                if (this.#isShowingSaved(entry)) {
                    live.views.hide();
                    return this.#state(entry);
                }
                live.views.execute(command);
                return this.#state(entry);
            case 'select': {
                if (entry.saved.some(tab => tab.id === command.id && tab.space === entry.space)) {
                    entry.savedSelection.set(entry.space, command.id);
                    live.views.hide();
                    this.#publish(entry);
                    return this.#state(entry);
                }
                activateLiveSpace();
                live.views.execute(command);
                this.#publish(entry);
                return this.#state(entry);
            }
            case 'close': {
                const own = entry.saved.filter(tab => tab.space === entry.space);
                const index = own.findIndex(tab => tab.id === command.id);
                if (index >= 0) {
                    entry.saved = entry.saved.filter(tab => tab.id !== command.id);
                    entry.pendingTabs.delete(command.id);
                    if (entry.savedSelection.get(entry.space) === command.id) {
                        const next = own[index + 1] ?? own[index - 1];
                        if (next) entry.savedSelection.set(entry.space, next.id);
                        else activateLiveSpace();
                    }
                    this.#publish(entry);
                    return this.#state(entry);
                }
                live.views.execute(command);
                return this.#state(entry);
            }
            case 'reload': {
                if (!this.#isShowingSaved(entry)) {
                    live.views.execute(command);
                    return this.#state(entry);
                }
                const tab = this.#selectedSaved(entry);
                if (!tab) return this.#state(entry);
                entry.saved = entry.saved.filter(item => item.id !== tab.id);
                entry.pendingTabs.delete(tab.id);
                activateLiveSpace();
                live.views.execute({ type: 'new', url: tab.url });
                this.#publish(entry);
                return this.#state(entry);
            }
            case 'navigate': {
                if (!this.#isShowingSaved(entry)) {
                    live.views.execute(command);
                    return this.#state(entry);
                }
                const url = browserUrl(command.url);
                if (!url) throw new Error('Invalid browser address');
                const tab = this.#selectedSaved(entry);
                if (tab) {
                    entry.saved = entry.saved.filter(item => item.id !== tab.id);
                    entry.pendingTabs.delete(tab.id);
                }
                activateLiveSpace();
                live.views.execute({ type: 'new', url });
                this.#publish(entry);
                return this.#state(entry);
            }
            case 'new':
            case 'revealOrOpen': {
                const url = browserUrl(command.url ?? 'about:blank');
                if (!url) throw new Error('Invalid browser address');
                activateLiveSpace();
                live.views.execute({ ...command, url });
                this.#publish(entry);
                return this.#state(entry);
            }
            default:
                if (this.#isShowingSaved(entry)) return this.#state(entry);
                live.views.execute(command);
                return this.#state(entry);
        }
    }

    /** Applies a command to the tabs of a route that ended. True when it asks for a page, which needs a route. */
    #editSaved(entry: Entry<V>, command: BrowserCommand): boolean {
        const add = (value: string | undefined) => {
            const url = browserUrl(value ?? 'about:blank');
            if (!url) throw new Error('Invalid browser address');
            const tab = { id: randomUUID(), url, title: '', space: entry.space };
            entry.saved.push(tab);
            entry.savedSelection.set(entry.space, tab.id);
            entry.pendingTabs.add(tab.id);
            return true;
        };
        switch (command.type) {
            case 'select':
                if (entry.saved.some(tab => tab.id === command.id && tab.space === entry.space))
                    entry.savedSelection.set(entry.space, command.id);
                this.#publish(entry);
                return false;
            case 'close': {
                const own = entry.saved.filter(tab => tab.space === entry.space);
                const index = own.findIndex(tab => tab.id === command.id);
                if (index < 0) return false;
                entry.saved = entry.saved.filter(tab => tab.id !== command.id);
                entry.pendingTabs.delete(command.id);
                if (entry.savedSelection.get(entry.space) === command.id) {
                    const next = own[index + 1] ?? own[index - 1];
                    if (next) entry.savedSelection.set(entry.space, next.id);
                    else entry.savedSelection.delete(entry.space);
                }
                this.#cancelUnneeded(entry);
                this.#publish(entry);
                return false;
            }
            case 'new':
            case 'revealOrOpen':
                return add(command.url);
            case 'navigate': {
                const tab = this.#selectedSaved(entry);
                if (!tab) return add(command.url);
                const url = browserUrl(command.url);
                if (!url) throw new Error('Invalid browser address');
                tab.url = url;
                tab.title = '';
                entry.pendingTabs.add(tab.id);
                return true;
            }
            case 'reload': {
                const tab = this.#selectedSaved(entry);
                if (!tab) return false;
                entry.pendingTabs.add(tab.id);
                return true;
            }
            default:
                return false;
        }
    }

    #savedTabStates(entry: Entry<V>) {
        return entry.saved
            .filter(tab => tab.space === entry.space)
            .map(({ id, url, title }) => {
                const loading = !entry.live && !!entry.opening && entry.pendingTabs.has(id);
                return {
                    id,
                    url,
                    title,
                    loading,
                    canGoBack: false,
                    canGoForward: false,
                    error: loading ? null : LOST_ROUTE_ERROR,
                };
            });
    }

    #mergeState(entry: Entry<V>, liveState: BrowserState): BrowserState {
        const savedTabs = this.#savedTabStates(entry);
        if (savedTabs.length === 0) return liveState;
        let selectedSavedId = this.#selectedSaved(entry)?.id;
        // Closing a live page can finish after the Close command returns, or start in the page itself.
        if (!selectedSavedId && liveState.tabs.length === 0) {
            selectedSavedId = savedTabs[0]!.id;
            entry.savedSelection.set(entry.space, selectedSavedId);
            entry.live?.views.hide();
        }
        return {
            ...liveState,
            tabs: [...savedTabs, ...liveState.tabs],
            selectedId: selectedSavedId ?? liveState.selectedId ?? savedTabs[0]!.id,
        };
    }

    #state(entry: Entry<V>): BrowserState {
        if (entry.live) return this.#mergeState(entry, entry.live.views.state());
        this.#checkSavedIdentity(entry);
        const savedTabs = this.#savedTabStates(entry);
        return {
            space: entry.space,
            tabs: savedTabs,
            selectedId: this.#selectedSaved(entry)?.id ?? savedTabs[0]?.id ?? null,
        };
    }

    #publish(entry: Entry<V>, state = this.#state(entry)): void {
        if (!this.#entries.has(entry) || entry.window.isDestroyed()) return;
        this.deps.publish(entry.window, { daemonId: entry.daemonId, space: entry.space }, state);
    }
}
