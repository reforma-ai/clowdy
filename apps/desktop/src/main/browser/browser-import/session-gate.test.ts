import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

// The gate receives its Electron dependencies below; importing the binary is unnecessary.
vi.mock('electron', () => ({}));

import { BrowserSessionGate } from './session-gate';

import type { Session, WebContents, WebContentsView } from 'electron';

class FakeContents extends EventEmitter {
    destroyed = false;
    closeRequested = false;
    constructor(readonly session: Session) {
        super();
    }
    isDestroyed() {
        return this.destroyed;
    }
    close() {
        this.closeRequested = true;
    }
    finish() {
        this.destroyed = true;
        this.emit('destroyed');
    }
    asContents() {
        return this as unknown as WebContents;
    }
}

describe('browser session import gate', () => {
    it('refuses a live session and only releases after all created pages are destroyed', async () => {
        const session = {} as Session;
        const live: FakeContents[] = [new FakeContents(session)];
        let gate: BrowserSessionGate;
        gate = new BrowserSessionGate(session, {
            all: () => live.map(item => item.asContents()),
            create: () => {
                const contents = new FakeContents(session);
                live.push(contents);
                gate.observe(contents.asContents());
                return { webContents: contents.asContents() } as WebContentsView;
            },
        });
        expect(gate.acquire()).toBeNull();
        live[0]!.finish();
        const lease = gate.acquire()!;
        const allowed = lease.createView().webContents as unknown as FakeContents;
        const rogue = new FakeContents(session);
        live.push(rogue);
        gate.observe(rogue.asContents());
        expect([lease.signal.aborted, rogue.closeRequested, gate.busy]).toEqual([true, true, true]);
        const idle = gate.whenIdle();
        const released = lease.release();
        const releasedAgain = lease.release();
        expect(releasedAgain).toBe(released);
        rogue.finish();
        expect(gate.busy).toBe(true);
        allowed.finish();
        expect(await released).toBe(true);
        expect(await releasedAgain).toBe(true);
        await idle;
        expect(gate.busy).toBe(false);
    });

    it('closes both contents when a reentrant creation is mistaken for the import view', async () => {
        const session = {} as Session;
        const live: FakeContents[] = [];
        let rogue!: FakeContents;
        let actual!: FakeContents;
        let gate: BrowserSessionGate;
        gate = new BrowserSessionGate(session, {
            all: () => live.map(item => item.asContents()),
            create: () => {
                rogue = new FakeContents(session);
                live.push(rogue);
                gate.observe(rogue.asContents());
                actual = new FakeContents(session);
                live.push(actual);
                gate.observe(actual.asContents());
                return { webContents: actual.asContents() } as WebContentsView;
            },
        });
        const lease = gate.acquire()!;
        expect(() => lease.createView()).toThrow();
        expect([lease.signal.aborted, rogue.closeRequested, actual.closeRequested]).toEqual([true, true, true]);
        const released = lease.release();
        rogue.finish();
        actual.finish();
        expect(await released).toBe(true);
        expect(gate.busy).toBe(false);
    });
});
