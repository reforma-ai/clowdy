import { expect, it, vi } from 'vitest';

import { executeRoutedTeamGit } from './routedTeamGit';

import type { Backends } from '../backends/backendsStore';
import type { ChatWorkspaceScope } from '../sidePanel/workspaceTarget';

function setup() {
    let available = true;
    const connection = { id: 'connection', backendId: 'backend', user: { id: 'actor' } };
    const request = vi.fn(async (_connection: string, method: string, path: string) => {
        if (method === 'POST') return {};
        if (path === '/v1/identity') return { backendId: 'backend', principal: { kind: 'client', userId: 'actor' } };
        if (path.endsWith('/chats/chat'))
            return {
                chat: {
                    id: 'chat',
                    spaceId: 'space',
                    machineId: 'machine',
                    folderId: 'portable-folder',
                    state: 'ready',
                },
            };
        if (path.endsWith('/folders'))
            return [{ id: 'portable-folder', spaceId: 'space', git: { url: 'https://github.com/Team/Repo.git' } }];
        return [{ spaceId: 'space', repository: 'team/repo', operations: ['fetch', 'push', 'create_pull_request'] }];
    });
    const store = { connectionOf: () => connection, connected: [connection], request } as unknown as Backends;
    const workspace = {
        isAvailable: () => available,
        target: {
            connectionId: 'connection',
            backendId: 'backend',
            accountId: 'actor',
            machineId: 'machine',
            spaceId: 'space',
            chatId: 'chat',
            projectId: 'worker-project',
            place: { folder: { id: 'worker-folder' } },
        },
    } as unknown as ChatWorkspaceScope;
    return {
        request,
        store,
        workspace,
        connection,
        retire: () => {
            available = false;
        },
    };
}

it.each(['fetch', 'push', 'create_pull_request'] as const)(
    'executes %s once with the verified actor and portable folder, explicitly as team',
    async operation => {
        const { request, store, workspace } = setup();
        const pullRequest =
            operation === 'create_pull_request'
                ? { title: 'Change', body: 'Details', head: 'feature', base: 'main' }
                : undefined;
        await executeRoutedTeamGit(workspace, operation, pullRequest, store);
        expect(request.mock.calls.filter(call => call[1] === 'POST')).toEqual([
            [
                'connection',
                'POST',
                '/v1/spaces/space/github/execute',
                {
                    identity: 'team',
                    repository: 'team/repo',
                    machineId: 'machine',
                    chatId: 'chat',
                    folderId: 'portable-folder',
                    operation,
                    ...(pullRequest && { pullRequest }),
                },
            ],
        ]);
    }
);

it('does not execute after account replacement or scope retirement', async () => {
    const { request, store, workspace, retire } = setup();
    request.mockImplementationOnce(async () => {
        retire();
        return {};
    });
    await expect(executeRoutedTeamGit(workspace, 'push', undefined, store)).rejects.toThrow();
    expect(request.mock.calls.some(call => call[1] === 'POST')).toBe(false);
});

it('fails closed when the backend principal differs from the selected account', async () => {
    const { request, store, workspace } = setup();
    request.mockImplementationOnce(async () => ({
        backendId: 'backend',
        principal: { kind: 'client', userId: 'other' },
    }));
    await expect(executeRoutedTeamGit(workspace, 'fetch', undefined, store)).rejects.toThrow('actor');
    expect(request).toHaveBeenCalledTimes(1);
});

it('never retries an execute failure', async () => {
    const { request, store, workspace } = setup();
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (...args) => {
        if (args[1] === 'POST') throw new Error('Denied');
        return original(...args);
    });
    await expect(executeRoutedTeamGit(workspace, 'push', undefined, store)).rejects.toThrow('Denied');
    expect(request.mock.calls.filter(call => call[1] === 'POST')).toHaveLength(1);
});

it('does not execute without an explicit team grant', async () => {
    const { request, store, workspace } = setup();
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (...args) => (args[2].endsWith('/github') ? [] : original(...args)));
    await expect(executeRoutedTeamGit(workspace, 'push', undefined, store)).rejects.toThrow('team');
    expect(request.mock.calls.some(call => call[1] === 'POST')).toBe(false);
});

it('refuses a chat that the backend now places on another machine', async () => {
    const { request, store, workspace } = setup();
    const original = request.getMockImplementation()!;
    request.mockImplementation(async (...args) =>
        args[2].endsWith('/chats/chat')
            ? {
                  chat: {
                      id: 'chat',
                      spaceId: 'space',
                      machineId: 'other',
                      folderId: 'portable-folder',
                      state: 'ready',
                  },
              }
            : original(...args)
    );
    await expect(executeRoutedTeamGit(workspace, 'fetch', undefined, store)).rejects.toThrow('verified');
    expect(request.mock.calls.some(call => call[1] === 'POST')).toBe(false);
});
