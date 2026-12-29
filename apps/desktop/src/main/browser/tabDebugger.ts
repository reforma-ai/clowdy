import { BROWSER_ERROR } from '@clowdy/protocol';

import type { WebContents } from 'electron';

export type TabDebuggerRole = 'emulation' | 'agent' | 'viewer';

export interface TabDebuggerHold {
    readonly role: TabDebuggerRole;
    readonly released: boolean;
    /**
     * Releases this hold and detaches the underlying debugger only when the last hold leaves.
     * Returns `true` when other holds remain or the debugger detached cleanly.
     */
    release(): boolean;
}

/**
 * Single owner of a tab's Chromium debugger session. Electron permits only one debugger attachment per WebContents,
 * so emulation, agent leases and remote viewers each acquire a hold here: no holder's arrival or departure ends
 * another's session, and the last holder out detaches.
 */
export class TabDebugger {
    readonly #contents: WebContents;
    readonly #holds = new Map<symbol, TabDebuggerRole>();
    readonly #detachListeners = new Set<(reason: string) => void>();
    #detaching = false;

    constructor(contents: WebContents) {
        this.#contents = contents;
        contents.debugger.on?.('detach', (_event, reason) => {
            if (this.#detaching) return;
            this.#holds.clear();
            for (const listener of [...this.#detachListeners]) listener(reason);
        });
    }

    get holderCount(): number {
        return this.#holds.size;
    }

    hasHolder(role?: TabDebuggerRole): boolean {
        if (role === undefined) return this.#holds.size > 0;
        for (const held of this.#holds.values()) if (held === role) return true;
        return false;
    }

    onDetach(listener: (reason: string) => void): () => void {
        this.#detachListeners.add(listener);
        return () => this.#detachListeners.delete(listener);
    }

    acquire(role: TabDebuggerRole): TabDebuggerHold {
        if (this.#contents.isDestroyed()) throw new Error('Browser tab is unavailable');
        if (this.#holds.size === 0) {
            if (this.#contents.debugger.isAttached()) throw new Error(BROWSER_ERROR.debuggerUnavailable);
            this.#contents.debugger.attach('1.3');
        } else if (!this.#contents.debugger.isAttached()) {
            this.#contents.debugger.attach('1.3');
        }
        const token = Symbol(role);
        const holds = this.#holds;
        holds.set(token, role);
        return {
            role,
            get released() {
                return !holds.has(token);
            },
            release: () => this.#release(token),
        };
    }

    #release(token: symbol): boolean {
        if (!this.#holds.delete(token)) return true;
        if (this.#holds.size > 0) return true;
        if (this.#contents.isDestroyed()) return true;
        this.#detaching = true;
        try {
            if (this.#contents.debugger.isAttached()) this.#contents.debugger.detach();
            return this.#contents.isDestroyed() || !this.#contents.debugger.isAttached();
        } catch {
            try {
                return this.#contents.isDestroyed() || !this.#contents.debugger.isAttached();
            } catch {
                return false;
            }
        } finally {
            this.#detaching = false;
        }
    }
}
