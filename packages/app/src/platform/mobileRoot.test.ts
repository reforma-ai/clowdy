// @vitest-environment happy-dom
import { observable, runInAction } from 'mobx';
import { expect, it, vi } from 'vitest';

import { FixtureTransport } from '../daemon/fixtureTransport';
import { mockBackends } from '../features/backends/testing';
import { createWebRoot } from '../root';

import type { Project } from '@clowdy/protocol';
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
    const project = (await device.getRootSnapshot()).projects[0]!;
    const projectId = project.id;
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

    const open = vi.spyOn(root.activity, 'open').mockImplementation(() => undefined);
    const loadedProject = observable.box<Project | undefined>();
    vi.spyOn(root, 'projectById').mockImplementation(id => (id === projectId ? loadedProject.get() : undefined));
    click({ projectId, chatId: 'cold-start-chat' });
    expect(open).not.toHaveBeenCalled();

    const entry = await root.daemons.openEnrolled({ connectionId: 'cloud', machineId: 'm1' });
    expect(entry.transport).toBe(device);
    expect(createEnrolledTransport).toHaveBeenCalledExactlyOnceWith(binding);

    runInAction(() => {
        root.phase = 'loading';
        loadedProject.set(project);
    });
    expect(open).not.toHaveBeenCalled();

    runInAction(() => {
        root.phase = 'ready';
    });
    await vi.waitFor(() => expect(open).toHaveBeenCalledExactlyOnceWith(projectId, 'cold-start-chat'));
    click({ projectId, chatId: 'warm-start-chat' });
    expect(open).toHaveBeenLastCalledWith(projectId, 'warm-start-chat');

    dispose();
    expect(stopClicks).toHaveBeenCalledOnce();
});
