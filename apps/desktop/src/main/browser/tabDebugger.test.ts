import { EventEmitter } from 'node:events';
import { BROWSER_ERROR } from '@clowdy/protocol';
import { CLEAR_EMULATION } from '@clowdy/protocol/browserEmulation';
import { describe, expect, it, vi } from 'vitest';

import { deviceViewport, findDevice } from '../../shared/browserDevices';
import { BrowserAgent } from './browserAgent';
import { TabEmulation } from './browserEmulation';
import { TabDebugger } from './tabDebugger';

import type { WebContents } from 'electron';
import type { BrowserViewport } from '../../shared/browserDevices';
import type { BrowserViews } from './browser';

const phone = deviceViewport(findDevice('iphone-18-pro')!);
const custom: BrowserViewport = { width: 1000, height: 700, mobile: false, deviceScaleFactor: 1 };

function createFakePage() {
    const events: string[] = [];
    let attached = false;
    let destroyed = false;
    const debug = Object.assign(new EventEmitter(), {
        isAttached: () => attached,
        attach: (version: string) => {
            if (attached) throw new Error('Another debugger is already attached');
            attached = true;
            events.push(`attach:${version}`);
        },
        detach: () => {
            attached = false;
            events.push('detach');
            debug.emit('detach', {}, 'canceled_by_user');
        },
        sendCommand: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
            if (!attached) throw new Error('Debugger is not attached');
            events.push(method);
            if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { pageX: 0, pageY: 0, zoom: 1 } };
            return { method, params };
        }),
    });
    const contents = Object.assign(new EventEmitter(), {
        id: 1,
        debugger: debug,
        isDestroyed: () => destroyed,
        loadURL: vi.fn(async () => {}),
        getURL: () => 'https://example.test/',
        getTitle: () => 'Example',
        getZoomFactor: () => 1,
    });
    return {
        contents: contents as unknown as WebContents,
        rawContents: contents,
        debug,
        events,
        isAttached: () => attached,
        destroy: () => {
            destroyed = true;
        },
        externalAttach: () => {
            attached = true;
            events.push('external-attach');
        },
        unexpectedDetach: (reason = 'target_closed') => {
            attached = false;
            events.push(`unexpected-detach:${reason}`);
            debug.emit('detach', {}, reason);
        },
    };
}

describe('TabDebugger shared session owner', () => {
    it('attaches on first hold, keeps session across concurrent holders, and detaches only when the last leaves', () => {
        const page = createFakePage();
        const session = new TabDebugger(page.contents);
        const onDetach = vi.fn();
        session.onDetach(onDetach);

        const viewer = session.acquire('viewer');
        expect(page.isAttached()).toBe(true);
        expect(session.holderCount).toBe(1);
        expect(session.hasHolder('viewer')).toBe(true);
        expect(session.hasHolder('agent')).toBe(false);

        const agent = session.acquire('agent');
        const emulation = session.acquire('emulation');
        expect(session.holderCount).toBe(3);
        expect(page.events).toEqual(['attach:1.3']);

        expect(agent.release()).toBe(true);
        expect(agent.released).toBe(true);
        expect(agent.release()).toBe(true); // idempotent
        expect(page.isAttached()).toBe(true);
        expect(session.holderCount).toBe(2);
        expect(session.hasHolder('agent')).toBe(false);

        expect(emulation.release()).toBe(true);
        expect(page.isAttached()).toBe(true);
        expect(session.holderCount).toBe(1);

        expect(viewer.release()).toBe(true);
        expect(page.isAttached()).toBe(false);
        expect(session.holderCount).toBe(0);
        expect(page.events).toEqual(['attach:1.3', 'detach']);
        // Orderly last-holder detach must not fire unexpected detach listeners.
        expect(onDetach).not.toHaveBeenCalled();
    });

    it('refuses acquisition when an unknown external debugger holds the tab', () => {
        const page = createFakePage();
        page.externalAttach();
        const session = new TabDebugger(page.contents);
        expect(() => session.acquire('agent')).toThrow(BROWSER_ERROR.debuggerUnavailable);
        expect(() => session.acquire('viewer')).toThrow(BROWSER_ERROR.debuggerUnavailable);
        expect(session.holderCount).toBe(0);
    });

    it('clears holds and notifies listeners on unexpected external detach without breaking later holds', () => {
        const page = createFakePage();
        const session = new TabDebugger(page.contents);
        const reasons: string[] = [];
        session.onDetach(reason => reasons.push(reason));

        const oldHold = session.acquire('viewer');
        page.unexpectedDetach('target_closed');

        expect(reasons).toEqual(['target_closed']);
        expect(oldHold.released).toBe(true);
        expect(session.holderCount).toBe(0);

        const newHold = session.acquire('viewer');
        expect(page.isAttached()).toBe(true);
        // Releasing the stale hold must not affect the new hold or detach the session.
        expect(oldHold.release()).toBe(true);
        expect(page.isAttached()).toBe(true);
        expect(session.holderCount).toBe(1);

        expect(newHold.release()).toBe(true);
        expect(page.isAttached()).toBe(false);
    });

    it('shares one session between TabEmulation, a viewer, and BrowserAgent in both arrival orders', async () => {
        const page = createFakePage();
        const session = new TabDebugger(page.contents);
        const emulation = new TabEmulation(page.contents, session);
        const view = {
            agentTab: () => ({ id: 'tab', contents: page.contents }),
            agentVisible: () => true,
            agentChanged: () => {},
            tabDebugger: () => session,
        } as unknown as BrowserViews;
        const agent = new BrowserAgent(() => {});

        // Order 1: viewer attaches first, then emulation sets a device size, then agent arrives and leaves.
        const viewer = session.acquire('viewer');
        emulation.set(phone, 1);
        expect(page.events.filter(event => event.startsWith('attach'))).toHaveLength(1);

        await agent.execute(
            {
                type: 'action',
                actionId: 'a1',
                leaseId: 'l1',
                runId: 'r1',
                chatId: 'c1',
                spaceId: 'p',
                action: { type: 'open', url: 'https://example.test/' },
            },
            view
        );
        expect(session.holderCount).toBe(3);
        expect(page.events.filter(event => event === 'detach')).toHaveLength(0);

        agent.end('l1');
        expect(page.isAttached()).toBe(true);
        expect(session.holderCount).toBe(2);
        expect(page.events.filter(event => event === 'detach')).toHaveLength(0);

        // Clearing emulation while the viewer stays attached sends CLEAR_EMULATION without detaching.
        page.events.length = 0;
        emulation.set(undefined, 1);
        expect(page.isAttached()).toBe(true);
        expect(session.holderCount).toBe(1);
        expect(page.events).toEqual(CLEAR_EMULATION.map(command => command.method));

        // Order 2: agent opens while emulation holds custom viewport, viewer arrives, agent leaves.
        emulation.set(custom, 1);
        viewer.release();
        expect(session.holderCount).toBe(1);
        expect(page.isAttached()).toBe(true);

        await agent.execute(
            {
                type: 'action',
                actionId: 'a2',
                leaseId: 'l2',
                runId: 'r2',
                chatId: 'c1',
                spaceId: 'p',
                action: { type: 'open', url: 'https://example.test/' },
            },
            view
        );
        const viewer2 = session.acquire('viewer');
        expect(session.holderCount).toBe(3);
        agent.end('l2');
        expect(page.isAttached()).toBe(true);
        expect(session.holderCount).toBe(2);

        viewer2.release();
        emulation.set(undefined, 1);
        expect(page.isAttached()).toBe(false);
        expect(session.holderCount).toBe(0);
    });
});
