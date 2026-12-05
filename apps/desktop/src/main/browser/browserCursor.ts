import { randomUUID } from 'node:crypto';

/** Only the debugger commands needed by the cursor; the lease owns debugger attachment. */
export interface CursorDebugger {
    sendCommand(method: string, parameters?: Record<string, unknown>): Promise<any>;
}

type Point = { x: number; y: number };
const CURSOR_COMMAND_TIMEOUT_MS = 2_000;

/** Runs in a dedicated isolated world in the top document only. */
function installCursor(key: string) {
    if (window !== window.top || (globalThis as any)[key]) return;
    let host: HTMLElement | undefined;
    let mark: SVGSVGElement | undefined;
    let observer: MutationObserver | undefined;
    let shown = true;
    let paused = false;
    let position: { x: number; y: number } | undefined;
    const paint = () =>
        new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

    const promote = () => {
        if (!host?.isConnected || !shown) return;
        try {
            if (host.matches(':popover-open')) host.hidePopover();
            host.showPopover();
        } catch {
            // The page may be navigating or not yet have a document element.
        }
    };
    const mount = () => {
        if (!document.documentElement) return;
        if (!host) {
            host = document.createElement('clowdy-agent-cursor');
            host.setAttribute('popover', 'manual');
            host.setAttribute('aria-hidden', 'true');
            host.setAttribute('inert', '');
            host.style.cssText =
                'all:initial;position:fixed;inset:0 auto auto 0;margin:0;border:0;padding:0;background:transparent;overflow:visible;pointer-events:none;width:16px;height:17px;z-index:2147483647;will-change:transform';
            host.style.setProperty('pointer-events', 'none', 'important');
            const shadow = host.attachShadow({ mode: 'closed' });
            const style = document.createElement('style');
            style.textContent =
                '@keyframes clowdy-rock{0%,100%{transform:rotate(-1deg)}50%{transform:rotate(1deg)}}' +
                '.rock{transform-origin:0 0;animation:clowdy-rock 2.4s ease-in-out infinite}' +
                ':host([data-paused]) .rock{animation-play-state:paused}' +
                '@media (prefers-reduced-motion:reduce){.rock{animation:none}}';
            const rock = document.createElement('div');
            rock.className = 'rock';
            mark = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            mark.setAttribute('width', '16');
            mark.setAttribute('height', '17');
            mark.setAttribute('viewBox', '0 0 16 17');
            // The artwork's tip is (2, 1); place it at the input point.
            mark.style.cssText =
                'display:block;position:relative;left:-2px;top:-1px;pointer-events:none;transform-origin:2px 1px;filter:drop-shadow(-0.5px 1px 0.5px rgba(0,0,0,.15))';
            // Paths from packages/icons/src/cursors/computer-use..svg.
            for (const [d, fill] of [
                [
                    'M6.88189 13.9077C6.53142 14.5218 5.61495 14.4127 5.41855 13.7334L2.03311 2.02473C1.83501 1.3396 2.56466 0.757301 3.18877 1.10244L14.1707 7.17538C14.794 7.52007 14.69 8.44615 14.0057 8.64399L9.28171 10.0099C9.16034 10.045 9.05491 10.1211 8.98339 10.2252L6.88189 13.9077Z',
                    'white',
                ],
                [
                    'M4.18304 2.78577C3.79297 2.57011 3.33699 2.93405 3.46079 3.36223L5.90549 11.8173C6.02804 12.2411 6.5995 12.3101 6.81933 11.9275L8.28869 9.37066L8.30231 9.3496C8.36775 9.24841 8.46753 9.17426 8.58329 9.14079L12.0838 8.12865C12.5115 8.00499 12.5765 7.42615 12.1869 7.21075L4.18304 2.78577Z',
                    'black',
                ],
            ]) {
                const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
                path.setAttribute('d', d);
                path.setAttribute('fill', fill);
                mark.append(path);
            }
            rock.append(mark);
            shadow.append(style, rock);
        }
        if (!host.isConnected) document.documentElement.append(host);
        host.style.opacity = shown && position ? (paused ? '0.35' : '1') : '0';
        host.toggleAttribute('data-paused', paused || !shown || !position);
        if (position) host.style.transform = `translate(${position.x}px, ${position.y}px)`;
        if (shown && position) promote();
    };
    const changed = (event: Event) => {
        if (event.target !== host && (event as ToggleEvent).newState === 'open') queueMicrotask(promote);
    };
    document.addEventListener('beforetoggle', changed, true);
    observer = new MutationObserver(() => {
        if (!host?.isConnected) mount();
    });
    observer.observe(document, { childList: true, subtree: true });
    (globalThis as any)[key] = {
        move(x: number, y: number, duration: number) {
            const previous = position;
            position = { x, y };
            host?.getAnimations().forEach(animation => animation.cancel());
            mount();
            if (!host) return;
            // mount set the final transform; start an animation from the preceding point when it exists.
            if (previous && mark && duration > 0) {
                host.animate(
                    [
                        { transform: `translate(${previous.x}px, ${previous.y}px)` },
                        { transform: `translate(${x}px, ${y}px)` },
                    ],
                    { duration, easing: 'cubic-bezier(0.2,0,0,1)' }
                );
            }
            if (duration === 0) return paint();
        },
        visible(value: boolean) {
            shown = value;
            mount();
            return paint();
        },
        pause(value: boolean) {
            paused = value;
            if (value) host?.getAnimations().forEach(animation => animation.cancel());
            mount();
        },
        click() {
            mark?.getAnimations().forEach(animation => animation.cancel());
            mark?.animate(
                [
                    { transform: 'rotate(0deg) scale(1)', offset: 0, easing: 'ease-in-out' },
                    { transform: 'rotate(-2deg) scale(0.99)', offset: 1 / 3, easing: 'ease-in-out' },
                    { transform: 'rotate(0deg) scale(1)', offset: 1 },
                ],
                { duration: 180 }
            );
        },
        promote,
        dispose() {
            observer?.disconnect();
            document.removeEventListener('beforetoggle', changed, true);
            host?.remove();
            delete (globalThis as any)[key];
            return paint();
        },
    };
    mount();
}

/** Cursor coordinates are CSS pixels in the top-frame viewport. */
export class BrowserCursor {
    private readonly key = `__clowdyCursor_${randomUUID().replaceAll('-', '')}`;
    private readonly world = `clowdy-cursor-${randomUUID()}`;
    private scriptId?: string;
    private contextId?: number;
    private point?: Point;
    private paused = false;
    private visible = true;
    private ended = false;
    private epoch = 0;
    private starting = false;
    private moving = false;
    private faulted = false;
    private readonly pending = new Set<Promise<unknown>>();
    private disposal?: Promise<void>;
    private cleanupFailed = false;

    constructor(private readonly debuggerClient: CursorDebugger) {}

    /** Register before navigation and install into the current top frame. */
    async start(): Promise<void> {
        if (this.ended || this.scriptId || this.starting) throw new Error('Cursor cannot be started');
        this.starting = true;
        const source = `(${installCursor.toString()})(${JSON.stringify(this.key)})`;
        let registered;
        let registration: Promise<any> | undefined;
        try {
            registration = this.trackPending(
                this.debuggerClient.sendCommand('Page.addScriptToEvaluateOnNewDocument', {
                    source,
                    worldName: this.world,
                })
            );
            registered = await this.bounded(registration);
        } catch (error) {
            this.ended = true;
            this.epoch++;
            // If registration completes after its deadline, remove that late script as well.
            if (registration) {
                const removal = registration
                    .then(result =>
                        this.command('Page.removeScriptToEvaluateOnNewDocument', { identifier: result.identifier })
                    )
                    .catch(error => {
                        this.cleanupFailed = true;
                        throw error;
                    });
                this.trackPending(removal);
                void removal.catch(() => undefined);
            }
            throw error;
        } finally {
            this.starting = false;
        }
        if (this.ended) {
            await this.command('Page.removeScriptToEvaluateOnNewDocument', {
                identifier: registered.identifier,
            });
            throw new Error('Cursor is not active');
        }
        this.scriptId = registered.identifier;
        try {
            await this.navigation();
        } catch (error) {
            await this.dispose();
            throw error;
        }
    }

    /** Call after a top-level navigation to restore the last position and state. */
    async navigation(): Promise<void> {
        if (this.ended || this.faulted || !this.scriptId) throw new Error('Cursor is not active');
        const epoch = ++this.epoch;
        const tree = await this.command('Page.getFrameTree');
        if (this.ended || this.epoch !== epoch) throw new Error('Cursor navigation was interrupted');
        const world = await this.command('Page.createIsolatedWorld', {
            frameId: tree.frameTree.frame.id,
            worldName: this.world,
        });
        if (this.ended || this.epoch !== epoch) throw new Error('Cursor navigation was interrupted');
        this.contextId = world.executionContextId;
        await this.evaluate(`(${installCursor.toString()})(${JSON.stringify(this.key)})`);
        await this.call('visible', [this.visible]);
        if (this.point) await this.call('move', [this.point.x, this.point.y, 0]);
        await this.call('pause', [this.paused]);
    }

    async move(point: Point): Promise<void> {
        if (!Number.isFinite(point.x) || !Number.isFinite(point.y) || point.x < 0 || point.y < 0)
            throw new Error('Invalid cursor position');
        if (this.paused) throw new Error('Cursor is paused');
        if (this.moving) throw new Error('Cursor is already moving');
        const epoch = this.epoch;
        const distance = this.point ? Math.hypot(point.x - this.point.x, point.y - this.point.y) : 0;
        const duration = Math.round(Math.min(250, 120 + distance * 0.2));
        this.moving = true;
        try {
            await this.call('move', [point.x, point.y, duration]);
            if (this.ended || this.epoch !== epoch) throw new Error('Cursor movement was interrupted');
            this.point = { ...point };
            await new Promise(resolve => setTimeout(resolve, duration));
            if (this.ended || this.epoch !== epoch) throw new Error('Cursor movement was interrupted');
        } finally {
            this.moving = false;
        }
    }

    /** Follow a pointer that is already moving during a drag without adding a second animation. */
    async track(point: Point): Promise<void> {
        if (!Number.isFinite(point.x) || !Number.isFinite(point.y) || point.x < 0 || point.y < 0)
            throw new Error('Invalid cursor position');
        if (this.paused) throw new Error('Cursor is paused');
        if (this.moving) throw new Error('Cursor is already moving');
        const epoch = this.epoch;
        this.moving = true;
        try {
            await this.call('move', [point.x, point.y, 0]);
            if (this.ended || this.epoch !== epoch) throw new Error('Cursor movement was interrupted');
            this.point = { ...point };
        } finally {
            this.moving = false;
        }
    }

    async setPaused(value: boolean): Promise<void> {
        if (value) {
            this.epoch++;
            this.paused = true;
        }
        await this.call('pause', [value]);
        this.paused = value;
    }

    /** Hide before model captures; restore before capturing the chat image. */
    async setVisible(value: boolean): Promise<void> {
        await this.call('visible', [value]);
        this.visible = value;
    }

    async promote(): Promise<void> {
        await this.call('promote', []);
    }

    async click(): Promise<void> {
        await this.call('click', []);
    }

    dispose(): Promise<void> {
        if (this.disposal) return this.disposal;
        this.ended = true;
        this.epoch++;
        this.disposal = this.cleanup();
        return this.disposal;
    }

    private async cleanup(): Promise<void> {
        const id = this.scriptId;
        // A timeout does not cancel a debugger command. Do not remove the
        // overlay and release the lease while that command can still run.
        await this.bounded(Promise.allSettled([...this.pending]));
        if (this.cleanupFailed) throw new Error('Cursor cleanup failed');
        try {
            if (this.contextId !== undefined) await this.evaluate(`${this.access()}?.dispose()`);
        } finally {
            this.contextId = undefined;
            this.scriptId = undefined;
            if (id) await this.command('Page.removeScriptToEvaluateOnNewDocument', { identifier: id });
        }
    }

    private access(): string {
        return `globalThis[${JSON.stringify(this.key)}]`;
    }
    private async call(method: string, args: unknown[]): Promise<void> {
        if (this.ended || this.faulted || this.contextId === undefined) throw new Error('Cursor is not active');
        await this.evaluate(`${this.access()}.${method}(...${JSON.stringify(args)})`);
    }
    private async evaluate(expression: string): Promise<void> {
        const result = await this.command('Runtime.evaluate', {
            expression,
            contextId: this.contextId,
            awaitPromise: true,
            returnByValue: true,
        });
        if (result.exceptionDetails) throw new Error('Cursor could not be updated');
    }
    private async command(method: string, parameters?: Record<string, unknown>): Promise<any> {
        return this.bounded(this.trackPending(this.debuggerClient.sendCommand(method, parameters)));
    }
    private trackPending<T>(operation: Promise<T>): Promise<T> {
        this.pending.add(operation);
        void operation.finally(() => this.pending.delete(operation)).catch(() => undefined);
        return operation;
    }
    private async bounded<T>(operation: Promise<T>): Promise<T> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await Promise.race([
                operation,
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => {
                        this.faulted = true;
                        reject(new Error('Browser cursor timed out'));
                    }, CURSOR_COMMAND_TIMEOUT_MS);
                }),
            ]);
        } finally {
            if (timer) clearTimeout(timer);
        }
    }
}
