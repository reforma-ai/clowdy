// @vitest-environment happy-dom

import { observable } from 'mobx';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { purgeRemoteFileDrafts } from '../sidePanel/workspaceTarget';
import { useRoutedWorkspace } from './useRoutedWorkspace';

vi.mock('../sidePanel/workspaceTarget', () => ({ purgeRemoteFileDrafts: vi.fn() }));

import type {
    RoutedWorkspaceBridge,
    RoutedWorkspaceResult,
    RoutedWorkspaceSelection,
} from '../../../shared/routedWorkspace';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const selection = (machineId: string): RoutedWorkspaceSelection => ({
    connectionId: 'connection',
    backendId: 'backend',
    accountId: 'account',
    spaceId: 'space',
    chatId: `chat-${machineId}`,
    machineId,
});

const connected = (requestId: string, machine: string): RoutedWorkspaceResult => ({
    requestId,
    status: 'connected',
    address: { url: 'http://127.0.0.1:12345', token: 'adapter-token' },
    binding: {
        state: 'ready',
        projectId: 'project',
        chatId: 'worker-chat',
        folder: { id: 'folder', path: `/${machine}` },
    },
});

function fixture() {
    const requests: {
        id: string;
        selection: RoutedWorkspaceSelection;
        resolve: (answer: RoutedWorkspaceResult) => void;
    }[] = [];
    const listeners = new Set<(event: RoutedWorkspaceResult) => void>();
    const bridge: RoutedWorkspaceBridge = {
        check: vi.fn(async () => undefined),
        open: vi.fn(
            (id, selection) => new Promise<RoutedWorkspaceResult>(resolve => requests.push({ id, selection, resolve }))
        ),
        close: vi.fn(async () => undefined),
        onStatus: listener => {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
    };
    const container = document.createElement('div');
    const root = createRoot(container);
    let state: ReturnType<typeof useRoutedWorkspace>;
    function Probe({ value }: { value: RoutedWorkspaceSelection | null }) {
        state = useRoutedWorkspace(value, bridge);
        return null;
    }
    return {
        bridge,
        requests,
        draw: (value: RoutedWorkspaceSelection | null) => act(async () => root.render(<Probe value={value} />)),
        state: () => state!,
        answer: (index: number, result: RoutedWorkspaceResult) => act(async () => requests[index]!.resolve(result)),
        emit: (result: RoutedWorkspaceResult) =>
            act(async () => {
                for (const listener of listeners) listener(result);
            }),
        dispose: () => act(async () => root.unmount()),
    };
}

afterEach(() => vi.useRealTimers());

it('switches independently between routed chats and local, ignoring late replies and status events', async () => {
    const f = fixture();
    await f.draw(selection('one'));
    const one = f.requests[0]!.id;
    await f.draw(selection('two'));
    const two = f.requests[1]!.id;
    expect(f.bridge.close).toHaveBeenCalledWith(one);
    expect(f.state().status).toBe('connecting');
    await f.answer(0, connected(one, 'one'));
    expect(f.state().status).toBe('connecting');
    await f.answer(1, connected(two, 'two'));
    expect(f.state()).toMatchObject({
        status: 'connected',
        target: { machineId: 'two', place: { folder: { path: '/two' } } },
    });
    await f.emit({ requestId: one, status: 'revoked' });
    expect(f.state().status).toBe('connected');
    await f.draw(null);
    expect(f.state().status).toBe('local');
    expect(f.bridge.close).toHaveBeenCalledWith(two);
    await f.dispose();
});

it('withdraws the target on offline and reconnects with a fresh request; revocation never reconnects silently', async () => {
    vi.useFakeTimers();
    const f = fixture();
    await f.draw(selection('one'));
    const first = f.requests[0]!.id;
    await f.answer(0, connected(first, 'one'));
    const before = f.state();
    await f.emit({ requestId: first, status: 'offline' });
    expect(f.state()).toMatchObject({ status: 'offline' });
    expect('target' in f.state()).toBe(false);
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    const second = f.requests[1]!.id;
    expect(second).not.toBe(first);
    await f.answer(1, connected(second, 'one'));
    expect(f.state()).toMatchObject({ status: 'connected' });
    const after = f.state();
    if (before.status === 'connected' && after.status === 'connected')
        expect(after.target.transport).not.toBe(before.target.transport);
    await f.emit({ requestId: second, status: 'revoked' });
    expect(f.state().status).toBe('revoked');
    await act(async () => vi.advanceTimersByTimeAsync(6000));
    expect(f.requests).toHaveLength(2);
    await f.dispose();
});

it('purges the selected machine when revocation arrives before open completes', async () => {
    const f = fixture();
    await f.draw(selection('one'));
    const request = f.requests[0]!.id;
    await f.emit({ requestId: request, status: 'revoked' });
    await f.draw(selection('two'));
    await f.answer(0, connected(request, 'one'));
    expect(purgeRemoteFileDrafts).toHaveBeenCalledWith({
        connectionId: 'connection',
        backendId: 'backend',
        accountId: 'account',
        machineId: 'one',
    });
    expect(f.state().status).toBe('connecting');
    await f.dispose();
});

it('sends a structured-cloneable snapshot of the observable chat selection', async () => {
    const f = fixture();
    const original = observable(selection('one'));
    const open = f.bridge.open;
    vi.mocked(open).mockImplementationOnce((requestId, selected) => {
        expect(structuredClone(selected)).toEqual(selection('one'));
        expect(selected).not.toBe(original);
        return Promise.resolve(connected(requestId, 'one'));
    });
    await f.draw(original);
    expect(f.state().status).toBe('connected');
    await f.dispose();
});

it('keeps the renderer alive when IPC throws before returning a promise', async () => {
    const f = fixture();
    vi.mocked(f.bridge.open).mockImplementationOnce(() => {
        throw new Error('An object could not be cloned');
    });
    await f.draw(observable(selection('one')));
    expect(f.state()).toMatchObject({ status: 'offline' });
    expect('target' in f.state()).toBe(false);
    await f.dispose();
});

it('retains only canonical location metadata while a missing workspace waits for retry', async () => {
    const f = fixture();
    await f.draw(selection('one'));
    const first = f.requests[0]!.id;
    await f.answer(0, connected(first, 'one'));
    await f.emit({ requestId: first, status: 'missing' });
    expect(f.state()).toMatchObject({ status: 'missing', lastPlace: { machineId: 'one', path: '/one' } });
    expect('target' in f.state()).toBe(false);
    await act(async () => f.state().retry());
    expect(f.state().status).toBe('connecting');
    expect(f.bridge.close).toHaveBeenCalledWith(first);
    const retry = f.requests[1]!.id;
    await f.answer(1, connected(retry, 'one'));
    expect(f.state().status).toBe('connected');
    await f.draw(selection('two'));
    const other = f.requests[2]!.id;
    await f.answer(2, { requestId: other, status: 'missing' });
    expect(f.state()).toMatchObject({ status: 'missing' });
    expect('lastPlace' in f.state()).toBe(false);
    await f.dispose();
});

it('accepts verified missing-directory location on first open and rechecks only on lifecycle signals', async () => {
    const f = fixture();
    await f.draw(selection('one'));
    const first = f.requests[0]!.id;
    await f.answer(0, {
        requestId: first,
        status: 'missing-worktree',
        lastPlace: { machineId: 'one', path: '/canonical/tree' },
    });
    expect(f.state()).toMatchObject({ status: 'missing-worktree', lastPlace: { path: '/canonical/tree' } });
    expect('target' in f.state()).toBe(false);
    await act(async () => f.state().retry());
    const retry = f.requests[1]!.id;
    await f.answer(1, connected(retry, 'one'));
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(f.bridge.check).toHaveBeenCalledWith(retry);
    await f.emit({ requestId: retry, status: 'unavailable' });
    expect(f.state().status).toBe('unavailable');
    expect('target' in f.state()).toBe(false);
    await f.dispose();
});
