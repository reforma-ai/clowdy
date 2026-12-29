import { CLEAR_EMULATION, emulationCommands } from '@clowdy/protocol/browserEmulation';

import type { EmulationCommand } from '@clowdy/protocol/browserEmulation';
import type { WebContents } from 'electron';
import type { BrowserViewport } from '../../shared/browserDevices';
import type { TabDebugger, TabDebuggerHold } from './tabDebugger';

/**
 * Draws a tab's page at the size the person, the agent, or a preview/remote surface chose. It is one mechanism for all:
 * the DevTools protocol's `Emulation` domain, because it is the one way to get a size, a pixel ratio, touch and a user
 * agent that Chromium keeps through every navigation (a cross-process one too, applied before the new page runs its first
 * script).
 *
 * The tab's shared `TabDebugger` owns the single Chromium debugger session, so emulation acquires a hold while a size
 * is set and releases it when cleared; agent leases and remote viewers share that same session without interruption.
 */
export class TabEmulation {
    readonly #contents: WebContents;
    readonly #session: TabDebugger;
    #hold: TabDebuggerHold | undefined;
    #viewport: BrowserViewport | undefined;
    /** What the page is drawn at: the chosen size, or the panel/auto size while shown as a preview or remote background tab. */
    #drawn: BrowserViewport | undefined;
    #scale = 1;
    /** The messages last sent, to send nothing when the layout has not changed. */
    #sent = '';

    constructor(contents: WebContents, session: TabDebugger) {
        this.#contents = contents;
        this.#session = session;
        session.onDetach(() => {
            this.#hold = undefined;
            this.#sent = '';
        });
    }

    get viewport(): BrowserViewport | undefined {
        return this.#viewport;
    }

    /**
     * Sets what the page should be drawn at, and carries it out. A repeat of what is already carried sends nothing. `drawn` is what the page is drawn at when that is not a
     * size anyone chose: the size it had in the panel, kept while the page is shown as a compact preview, so its layout does not change under it.
     */
    set(viewport: BrowserViewport | undefined, scale: number, drawn: BrowserViewport | undefined = viewport): void {
        this.#viewport = viewport;
        this.#drawn = viewport ?? drawn;
        this.#scale = scale;
        this.#sync();
    }

    /** Carries it out again: a navigation to a page that crashed, or a session that came back. */
    ensure(): void {
        this.#sync();
    }

    /** The tab is closing: it must not hold the debugger, nor take one again. */
    release(): void {
        this.#viewport = undefined;
        this.#drawn = undefined;
        const hold = this.#hold;
        this.#hold = undefined;
        if (hold && !hold.released) {
            if (this.#session.holderCount > 1 && !this.#contents.isDestroyed() && this.#contents.debugger.isAttached())
                this.#send(CLEAR_EMULATION);
            hold.release();
        }
        this.#sent = '';
    }

    #sync(): void {
        const contents = this.#contents;
        if (contents.isDestroyed()) return;
        const viewport = this.#drawn;
        const key = viewport ? JSON.stringify([viewport, this.#scale]) : '';
        if (key === this.#sent) return;
        if (!viewport) {
            this.#sent = '';
            const hold = this.#hold;
            this.#hold = undefined;
            if (hold && !hold.released) {
                // Other holders keep the session alive, so overrides must be cleared explicitly before releasing.
                if (this.#session.holderCount > 1 && contents.debugger.isAttached()) this.#send(CLEAR_EMULATION);
                hold.release();
            } else if (this.#session.holderCount > 0 && contents.debugger.isAttached()) {
                this.#send(CLEAR_EMULATION);
            }
            return;
        }
        if (!this.#hold || this.#hold.released) {
            try {
                this.#hold = this.#session.acquire('emulation');
            } catch {
                // The debugger is taken by something outside our owner, or the page is going.
                return;
            }
        }
        this.#sent = key;
        const chrome = (process.versions.chrome ?? '130').split('.')[0] ?? '130';
        this.#send(emulationCommands(viewport, this.#scale, chrome));
    }

    /** One turn, not one message after another: between the messages the page would be drawn at a size that is neither. */
    #send(messages: readonly EmulationCommand[]): void {
        for (const message of messages) {
            try {
                void this.#contents.debugger.sendCommand(message.method, message.params).catch(() => {
                    // The page went away, or the session did; a later change sends it all again.
                    this.#sent = '';
                });
            } catch {
                this.#sent = '';
            }
        }
    }
}
