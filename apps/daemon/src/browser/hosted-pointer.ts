import { conflict } from '../errors';

import type { HostedBrowserPointer, HostedBrowserWheel } from '@clowdy/protocol/hostedBrowserStream';
import type { HostedBrowserCrop } from './hosted-stream';

type Held = { document: number; x: number; y: number; button: 'left' | 'middle' | 'right'; clickCount: number };
interface PointerHost {
    send(method: string, params: object): Promise<unknown>;
    cleanup(method: string, params: object): Promise<unknown>;
    document(): number;
    cancelled?(): void;
}
const masks = { left: 1, right: 2, middle: 4 };

/** One manual viewer's mouse state; cleanup bypasses input and never targets a new document. */
export class HostedPointer {
    #held?: Held;
    #epoch = 0;
    #lease?: ReturnType<typeof setTimeout>;
    #cleaning: Promise<void> = Promise.resolve();
    constructor(private readonly host: PointerHost) {}
    get pressed(): boolean {
        return !!this.#held;
    }
    cancel(): Promise<void> {
        this.host.cancelled?.();
        this.#epoch++;
        const held = this.#held;
        this.#held = undefined;
        clearTimeout(this.#lease);
        if (!held) return this.#cleaning;
        const same = () => this.host.document() === held.document;
        // Chromium can wait for mouse-up to finish drag cancellation, so issue both before awaiting either.
        const pending = same()
            ? [
                  this.host.cleanup('Input.cancelDragging', {}).catch(() => undefined),
                  same()
                      ? this.host
                            .cleanup('Input.dispatchMouseEvent', {
                                type: 'mouseReleased',
                                x: held.x,
                                y: held.y,
                                button: held.button,
                                buttons: 0,
                                clickCount: 0,
                            })
                            .catch(() => undefined)
                      : Promise.resolve(),
              ]
            : [];
        this.#cleaning = Promise.allSettled(pending).then(() => undefined);
        return this.#cleaning;
    }
    #touch() {
        clearTimeout(this.#lease);
        if (this.#held) this.#lease = setTimeout(() => void this.cancel(), 10_000).unref();
    }
    async input(action: HostedBrowserPointer | HostedBrowserWheel, crop: HostedBrowserCrop, check: () => void) {
        if (action.action === 'pointer' && action.phase === 'cancel') {
            await this.cancel();
            return;
        }
        await this.#cleaning;
        check();
        const document = this.host.document();
        let epoch = this.#epoch;
        const guard = () => {
            check();
            if (this.host.document() !== document || epoch !== this.#epoch) throw conflict('Browser page changed');
        };
        const x = Math.min(crop.width - 1, action.x * crop.width);
        const y = Math.min(crop.height - 1, action.y * crop.height);
        const point = { x, y, modifiers: action.modifiers ?? 0 };
        try {
            if (action.action === 'wheel') {
                await this.host.send('Input.dispatchMouseEvent', {
                    type: 'mouseWheel',
                    ...point,
                    deltaX: action.deltaX,
                    deltaY: action.deltaY,
                });
            } else if (action.phase === 'down') {
                if (this.#held) throw conflict('A mouse button is already pressed');
                epoch = ++this.#epoch;
                await this.host.send('Input.dispatchMouseEvent', {
                    type: 'mouseMoved',
                    ...point,
                    button: 'none',
                    buttons: 0,
                });
                guard();
                this.#held = { document, x, y, button: action.button, clickCount: action.clickCount ?? 1 };
                this.#touch();
                await this.host.send('Input.dispatchMouseEvent', {
                    type: 'mousePressed',
                    ...point,
                    button: action.button,
                    buttons: masks[action.button],
                    clickCount: action.clickCount ?? 1,
                });
            } else if (action.phase === 'move') {
                const held = this.#held;
                await this.host.send('Input.dispatchMouseEvent', {
                    type: 'mouseMoved',
                    ...point,
                    button: held?.button ?? 'none',
                    buttons: held ? masks[held.button] : 0,
                });
                guard();
                if (held && this.#held === held) {
                    held.x = x;
                    held.y = y;
                    this.#touch();
                }
            } else {
                const held = this.#held;
                if (!held || held.document !== document || held.button !== action.button)
                    throw conflict('The mouse gesture changed');
                // Preserve drag-enter -> drag-over even when moves were coalesced to the final point.
                for (let i = 0; i < 2; i++) {
                    guard();
                    await this.host.send('Input.dispatchMouseEvent', {
                        type: 'mouseMoved',
                        ...point,
                        button: held.button,
                        buttons: masks[held.button],
                    });
                }
                guard();
                held.x = x;
                held.y = y;
                this.#held = undefined;
                clearTimeout(this.#lease);
                await this.host.send('Input.dispatchMouseEvent', {
                    type: 'mouseReleased',
                    ...point,
                    button: held.button,
                    buttons: 0,
                    clickCount: action.clickCount ?? held.clickCount,
                });
            }
            guard();
        } catch (error) {
            if (epoch === this.#epoch) void this.cancel();
            throw error;
        }
    }
}
