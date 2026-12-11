// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { backends } from '../backends/backendsStore';
import { machine, mockBackends, ok, TEAM_BACKEND } from '../backends/testing';
import { EnrolledSelection } from './EnrolledSelection';
import { remoteEnvironments } from './remoteStore';
import { buttonNamed, press } from './testing';
import { nativeFolderDialog, remoteMode } from './useRemoteMode';

import type { RemoteBridge } from '../../../shared/remote';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('resolves only the selected account directory, guards local actions and disconnects without SSH', async () => {
    const bridge = mockBackends([TEAM_BACKEND], {
        'GET /v1/machines': ok([machine({ id: 'm', name: 'Dedicated VPS' })]),
        'GET /v1/teams': ok([]),
    });
    const run = backends.start(bridge);
    await run.loaded;
    await backends.refreshDirectory(TEAM_BACKEND);
    const disconnect = vi.fn(async () => undefined);
    remoteEnvironments.bridge = { disconnect } as unknown as RemoteBridge;
    remoteEnvironments.apply({
        environments: [],
        activeId: null,
        enrolled: {
            connectionId: TEAM_BACKEND.id,
            backendId: TEAM_BACKEND.backendId!,
            userId: TEAM_BACKEND.user!.id,
            machineId: 'm',
        },
        status: { state: 'failed', failure: 'auth', message: 'Workspace access revoked' },
    });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const open = vi.fn();
    try {
        expect(remoteMode()).toEqual({ remote: true, environmentName: 'Dedicated VPS' });
        expect(nativeFolderDialog()).toBeUndefined();
        act(() => root.render(<EnrolledSelection onOpen={open} />));
        expect(container.textContent).toContain('Workspace access revoked');
        expect(container.textContent).not.toContain('SSH');
        await press(buttonNamed(container, 'Open machines'));
        expect(open).toHaveBeenCalledOnce();
        const localButton = [...container.querySelectorAll('button')].find(button =>
            button.textContent?.startsWith('Use ')
        );
        await press(localButton);
        expect(disconnect).toHaveBeenCalledOnce();
        bridge.send([{ ...TEAM_BACKEND, user: { id: 'other', name: 'Other' } }]);
        expect(remoteEnvironments.environmentName).toBe('Enrolled machine');
    } finally {
        act(() => root.unmount());
        container.remove();
        run.stop();
        remoteEnvironments.start(undefined);
    }
});

it('does not start another retry while opening the selected enrolled workspace', async () => {
    const bridge = mockBackends([TEAM_BACKEND], {
        'GET /v1/machines': ok([machine({ id: 'm', name: 'Dedicated VPS', workspace: { access: 'owner' } })]),
        'GET /v1/teams': ok([]),
    });
    const run = backends.start(bridge);
    await run.loaded;
    await backends.refreshDirectory(TEAM_BACKEND);
    const pending = Promise.withResolvers<void>();
    const connectEnrolled = vi.fn(() => pending.promise);
    remoteEnvironments.bridge = { connectEnrolled, disconnect: async () => undefined } as unknown as RemoteBridge;
    remoteEnvironments.apply({
        environments: [],
        activeId: null,
        enrolled: {
            connectionId: TEAM_BACKEND.id,
            backendId: TEAM_BACKEND.backendId!,
            userId: TEAM_BACKEND.user!.id,
            machineId: 'm',
        },
        status: { state: 'failed', failure: 'auth', message: 'Workspace access is unavailable' },
    });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
        act(() => root.render(<EnrolledSelection />));
        await press(buttonNamed(container, 'Retry workspace'));
        expect(connectEnrolled).toHaveBeenCalledOnce();
        expect(buttonNamed(container, 'Retry workspace')?.hasAttribute('disabled')).toBe(true);
        await act(async () => pending.resolve());
        expect(buttonNamed(container, 'Retry workspace')?.hasAttribute('disabled')).toBe(false);
    } finally {
        pending.resolve();
        act(() => root.unmount());
        container.remove();
        run.stop();
        remoteEnvironments.start(undefined);
    }
});
