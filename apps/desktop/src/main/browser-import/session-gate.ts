import { WebContentsView, webContents } from 'electron';

import type { Session, WebContents } from 'electron';

interface ActiveGate {
    controller: AbortController;
    allowing: boolean;
    allowed?: WebContents;
    watching: Set<WebContents>;
    releasing: boolean;
    resolve?: (released: boolean) => void;
    releasePromise?: Promise<boolean>;
}

export interface BrowserSessionLease {
    signal: AbortSignal;
    createView: () => WebContentsView;
    release: () => Promise<boolean>;
}

/** Prevent any live page from changing localStorage while imported values are merged. */
export class BrowserSessionGate {
    readonly #session: Session;
    readonly #all: () => WebContents[];
    readonly #create: () => WebContentsView;
    #active: ActiveGate | undefined;
    readonly #idleWaiters = new Set<() => void>();

    constructor(session: Session, deps: { all?: () => WebContents[]; create?: () => WebContentsView } = {}) {
        this.#session = session;
        this.#all = deps.all ?? (() => webContents.getAllWebContents());
        this.#create =
            deps.create ??
            (() =>
                new WebContentsView({
                    webPreferences: {
                        session,
                        javascript: false,
                        sandbox: true,
                        contextIsolation: true,
                        nodeIntegration: false,
                    },
                }));
    }

    get busy(): boolean {
        return this.#active !== undefined;
    }

    whenIdle(): Promise<void> {
        if (!this.#active) return Promise.resolve();
        return new Promise(resolve => this.#idleWaiters.add(resolve));
    }

    #live(): WebContents[] {
        return this.#all().filter(contents => !contents.isDestroyed() && contents.session === this.#session);
    }

    /** Called synchronously for every new WebContents, before it can navigate. */
    observe(contents: WebContents): void {
        const active = this.#active;
        if (!active || contents.session !== this.#session) return;
        if (active.allowing && !active.allowed) active.allowed = contents;
        else {
            active.controller.abort();
            this.#watch(active, contents);
            if (!contents.isDestroyed()) contents.close();
        }
    }

    #watch(active: ActiveGate, contents: WebContents): void {
        if (active.watching.has(contents) || contents.isDestroyed()) return;
        active.watching.add(contents);
        contents.once('destroyed', () => {
            active.watching.delete(contents);
            this.#finishIfEmpty(active);
        });
    }

    #finishIfEmpty(active: ActiveGate): void {
        if (this.#active !== active || !active.releasing) return;
        const live = this.#live();
        if (live.length) {
            for (const contents of live) this.#watch(active, contents);
            return;
        }
        this.#active = undefined;
        for (const resolve of this.#idleWaiters) resolve();
        this.#idleWaiters.clear();
        active.resolve?.(true);
        active.resolve = undefined;
    }

    acquire(): BrowserSessionLease | null {
        if (this.#active || this.#live().length) return null;
        const active: ActiveGate = {
            controller: new AbortController(),
            allowing: false,
            watching: new Set(),
            releasing: false,
        };
        this.#active = active;
        return {
            signal: active.controller.signal,
            createView: () => {
                if (this.#active !== active || active.controller.signal.aborted || active.allowed)
                    throw new Error('Browser session unavailable');
                active.allowing = true;
                const observed = (): WebContents | undefined => active.allowed;
                let view: WebContentsView;
                try {
                    view = this.#create();
                } catch (error) {
                    active.controller.abort();
                    const candidate = observed();
                    if (candidate && !candidate.isDestroyed()) {
                        this.#watch(active, candidate);
                        candidate.close();
                    }
                    throw error;
                } finally {
                    active.allowing = false;
                }
                if (
                    observed() !== view.webContents ||
                    view.webContents.session !== this.#session ||
                    active.controller.signal.aborted
                ) {
                    active.controller.abort();
                    const candidate = observed();
                    if (candidate && !candidate.isDestroyed()) {
                        this.#watch(active, candidate);
                        candidate.close();
                    }
                    if (!view.webContents.isDestroyed()) {
                        this.#watch(active, view.webContents);
                        view.webContents.close();
                    }
                    throw new Error('Browser session changed');
                }
                this.#watch(active, view.webContents);
                return view;
            },
            release: () => {
                if (this.#active !== active) return Promise.resolve(true);
                if (active.releasePromise) return active.releasePromise;
                active.releasePromise = new Promise<boolean>(resolve => {
                    active.releasing = true;
                    active.resolve = resolve;
                    this.#finishIfEmpty(active);
                    if (this.#active === active) {
                        setTimeout(() => {
                            if (this.#active === active && active.resolve === resolve) {
                                active.resolve = undefined;
                                resolve(false);
                            }
                        }, 5000).unref();
                    }
                });
                return active.releasePromise;
            },
        };
    }
}
