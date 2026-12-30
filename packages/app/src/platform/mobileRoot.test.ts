// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';

import { FixtureTransport } from '../daemon/fixtureTransport';
import { mockBackends } from '../features/backends/testing';
import { createWebRoot } from '../root';

import type { NotificationTarget } from '../bridge/bridge';

it('boots a web root that signs in itself, reaches devices its own way and opens the chat of a notification', async () => {
    const bridge = mockBackends([]);
    const binding = {
        daemonId: 'enrolled:cloud:m1',
        url: 'https://backend.example',
        token: 'token',
        status: 'connected' as const,
    };
    const device = Object.assign(new FixtureTransport(), { isLocal: false });
    const createEnrolledTransport = vi.fn(() => device);
    let click: (target: NotificationTarget) => void = () => undefined;
    const stopClicks = vi.fn();
    const { root, dispose } = createWebRoot({
        backendsBridge: Object.assign(bridge, { ensureWorkspace: async () => binding }),
        ownsSignIn: true,
        canContinueLocally: false,
        createEnrolledTransport,
        onNotificationClick: listener => {
            click = listener;
            return stopClicks;
        },
    });

    expect([root.isWebPage, root.ownsSignIn, root.canContinueLocally]).toEqual([true, true, false]);

    const entry = await root.daemons.openEnrolled({ connectionId: 'cloud', machineId: 'm1' });
    expect(entry.transport).toBe(device);
    expect(createEnrolledTransport).toHaveBeenCalledExactlyOnceWith(binding);

    const open = vi.spyOn(root.activity, 'open').mockImplementation(() => undefined);
    click({ projectId: 'p1', chatId: 'c1' });
    expect(open).toHaveBeenCalledExactlyOnceWith('p1', 'c1');

    dispose();
    expect(stopClicks).toHaveBeenCalledOnce();
});
