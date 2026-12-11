// @vitest-environment happy-dom
import { openConfirmModal } from '@clowdy/components/modals';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { settle } from '../remote/testing';
import { backends } from './backendsStore';
import { openSharedChat, sharedChatRequests } from './linkedSharedChats';
import { SharedHistory } from './SharedHistory';
import { keyOf } from './sharedSpaceDirectory';
import { activityStatus, localChatResolver, taskChatActivityRows } from './taskChatActivity';
import { ME, mockBackends, ok, TEAM_BACKEND } from './testing';

import type { OpenConfirmModalOptions } from '@clowdy/components/modals';
import type { BackendChat, BackendTaskChatActivity } from '@clowdy/protocol';
import type { BackendConnection } from '../../../shared/backends';
import type { MockBackends } from './testing';

vi.mock('@clowdy/components/modals', () => ({ openConfirmModal: vi.fn() }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SPACE = { id: 'space', name: 'Space', teamId: 'team' };
const path = '/v1/spaces/space/chats';

const chat = (patch: Partial<BackendChat>): BackendChat => ({
    id: 'chat_mine',
    title: 'My plan',
    state: 'ready',
    spaceId: SPACE.id,
    machineId: 'machine_build',
    visibility: 'private',
    creatorUserId: ME.id,
    folderId: null,
    workspace: { mode: 'root' },
    taskIds: [],
    runStatus: null,
    mode: 'default',
    seq: 0,
    createdAt: 1,
    updatedAt: 1,
    ...patch,
});

async function mount(bridge: MockBackends) {
    const started = backends.start(bridge);
    await started.loaded;
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const store = new RootStore(new FixtureTransport(), { backends });
    await store.load();
    await store.refreshSharedSpaces();
    return {
        container,
        async show(connection: BackendConnection) {
            const choice = { connection, space: SPACE };
            store.selectProject(keyOf(choice));
            await act(async () =>
                root.render(
                    <RootStoreProvider value={store}>
                        <SharedHistory choice={choice} />
                    </RootStoreProvider>
                )
            );
            await settle();
            return keyOf(choice);
        },
        close() {
            act(() => root.unmount());
            container.remove();
            store.dispose();
            started.stop();
        },
    };
}

const button = (container: HTMLElement, name: string) =>
    [...container.querySelectorAll('button')].find(item => item.textContent?.trim() === name);
const lastConfirm = () => vi.mocked(openConfirmModal).mock.calls.at(-1)![0] as OpenConfirmModalOptions;
const writes = (bridge: MockBackends) =>
    bridge.request.mock.calls.map(([request]) => request).filter(request => request.method !== 'GET');

afterEach(() => vi.mocked(openConfirmModal).mockReset());

describe('shared chat visibility', () => {
    it('lets the creator share a private chat only after a confirmation that names its earlier messages', async () => {
        let shared = false;
        const bridge = mockBackends([TEAM_BACKEND], {
            'GET /v1/spaces': ok([SPACE]),
            [`GET ${path}`]: () => ok([chat(shared ? { visibility: 'team' } : {})]),
            [`GET ${path}/chat_mine/items?after=0`]: ok({ seq: 0, items: [] }),
            [`GET ${path}/chat_mine`]: () => ok({ chat: chat({}), commands: [] }),
            'GET /v1/teams': ok([]),
            'GET /v1/machines': ok([]),
            [`POST ${path}/chat_mine/share`]: () => {
                shared = true;
                return ok(chat({ visibility: 'team' }));
            },
        });
        const page = await mount(bridge);
        try {
            await page.show(TEAM_BACKEND);
            expect(page.container.textContent).toContain('Private');
            const share = button(page.container, 'Share with team');
            expect(share).toBeTruthy();
            await act(async () => share!.click());
            // Nothing is shared by the press alone.
            expect(writes(bridge)).toEqual([]);
            const confirm = lastConfirm();
            expect(confirm.title).toBe('Share chat with the team');
            expect(String(confirm.message)).toContain('including all its earlier messages');
            expect(String(confirm.message)).toContain('cannot be undone');
            await act(async () => {
                await confirm.onConfirm?.();
            });
            await settle();
            expect(writes(bridge)).toEqual([
                { connectionId: TEAM_BACKEND.id, method: 'POST', path: `${path}/chat_mine/share` },
            ]);
            expect(button(page.container, 'Share with team')).toBeUndefined();
            expect(page.container.textContent).toContain('Team');
        } finally {
            page.close();
        }
    });

    it("offers no share on a team chat or on another member's chat", async () => {
        const theirs = chat({ id: 'chat_theirs', visibility: 'team', creatorUserId: 'user_bob', title: 'Team work' });
        const bridge = mockBackends([TEAM_BACKEND], {
            'GET /v1/spaces': ok([SPACE]),
            [`GET ${path}`]: ok([theirs]),
            [`GET ${path}/chat_theirs/items?after=0`]: ok({ seq: 0, items: [] }),
            [`GET ${path}/chat_theirs`]: ok({ chat: theirs, commands: [] }),
            'GET /v1/teams': ok([]),
            'GET /v1/machines': ok([]),
        });
        const page = await mount(bridge);
        try {
            await page.show(TEAM_BACKEND);
            expect(page.container.textContent).toContain('Team work');
            expect(button(page.container, 'Share with team')).toBeUndefined();
            expect(openConfirmModal).not.toHaveBeenCalled();
        } finally {
            page.close();
        }
    });

    it('opens the chat a task asked for once, and only through the shared chat screen', async () => {
        const first = chat({ id: 'chat_first', visibility: 'team', title: 'First' });
        const second = chat({ id: 'chat_second', visibility: 'team', title: 'Second' });
        const bridge = mockBackends([TEAM_BACKEND], {
            'GET /v1/spaces': ok([SPACE]),
            [`GET ${path}`]: ok([first, second]),
            [`GET ${path}/chat_first/items?after=0`]: ok({ seq: 0, items: [] }),
            [`GET ${path}/chat_second/items?after=0`]: ok({ seq: 0, items: [] }),
            [`GET ${path}/chat_first`]: ok({ chat: first, commands: [] }),
            [`GET ${path}/chat_second`]: ok({ chat: second, commands: [] }),
            'GET /v1/teams': ok([]),
            'GET /v1/machines': ok([]),
        });
        const page = await mount(bridge);
        try {
            const projectId = await page.show(TEAM_BACKEND);
            const read = (chatId: string) =>
                bridge.request.mock.calls.some(([request]) => request.path === `${path}/${chatId}/items?after=0`);
            expect(read('chat_first')).toBe(true);
            expect(read('chat_second')).toBe(false);
            await act(async () => {
                expect(openSharedChat({ id: projectId, name: 'Space', backendOnly: true }, 'chat_second')).toBe(true);
            });
            await settle();
            expect(sharedChatRequests.of(projectId)).toBeUndefined();
            expect(read('chat_second')).toBe(true);
        } finally {
            page.close();
        }
    });

    it('does not switch a linked project to shared chats without a signed-in backend account', () => {
        expect(openSharedChat({ id: 'project_unlinked', name: 'App', backendOnly: false }, 'chat_x')).toBe(false);
        expect(sharedChatRequests.of('project_unlinked')).toBeUndefined();
    });
});

describe('task chat activity', () => {
    const names = (userId: string) => (userId === ME.id ? 'You' : 'Bob');

    it("shows another member's private chat as who and how far, never as something to open", () => {
        const activity: BackendTaskChatActivity[] = [
            {
                readable: false,
                visibility: 'private',
                creatorUserId: 'user_bob',
                state: 'ready',
                runStatus: 'running',
                claim: true,
            },
            {
                readable: true,
                chatId: 'chat_mine',
                title: 'My plan',
                machineId: 'machine_build',
                visibility: 'private',
                creatorUserId: ME.id,
                state: 'ready',
                runStatus: 'waiting_user',
                claim: false,
                updatedAt: 1,
            },
            {
                readable: true,
                chatId: 'chat_team',
                title: 'Team work',
                machineId: 'machine_build',
                visibility: 'team',
                creatorUserId: 'user_bob',
                state: 'pending',
                runStatus: null,
                claim: false,
                updatedAt: 1,
            },
        ];
        expect(taskChatActivityRows(activity, names)).toEqual([
            {
                key: 'private:0',
                title: 'Private chat',
                who: 'Bob',
                status: 'Working',
                private: true,
                claim: true,
            },
            {
                key: 'chat_mine',
                title: 'My plan',
                who: 'You',
                status: 'Waiting for an answer',
                private: true,
                claim: false,
                chatId: 'chat_mine',
            },
            {
                key: 'chat_team',
                title: 'Team work',
                who: 'Bob',
                status: 'Starting',
                private: false,
                claim: false,
                chatId: 'chat_team',
            },
        ]);
    });

    it('resolves the own local chat title on this computer only, and never opens other chats', () => {
        const local = (creatorUserId: string, machineId?: string): BackendTaskChatActivity => ({
            readable: false,
            visibility: 'private',
            creatorUserId,
            state: 'ready',
            runStatus: 'running',
            claim: false,
            local: true,
            ...(machineId && { localChat: { machineId, localChatId: 'chat_local' } }),
        });
        const here = localChatResolver(
            'backend',
            [{ backendId: 'backend', machineId: 'machine_here' }],
            new Map([['chat_local', { title: 'Footer fix' }]])
        );
        const options = {
            localChatOf: here,
            machineName: (id: string) => (id === 'machine_other' ? 'Studio Mac' : undefined),
        };
        const rows = taskChatActivityRows(
            [local(ME.id, 'machine_here'), local(ME.id, 'machine_other'), local('user_bob')],
            names,
            options
        );
        expect(rows[0]).toMatchObject({ title: 'Footer fix', localChatId: 'chat_local' });
        expect(rows[1]).toMatchObject({ title: 'Local chat', where: 'On Studio Mac' });
        expect(rows[1].localChatId).toBeUndefined();
        expect(rows[2]).toMatchObject({ title: 'Private chat', who: 'Bob' });
        expect(rows[2].localChatId).toBeUndefined();
        // This computer without the chat falls back to the place.
        const missing = localChatResolver('backend', [{ backendId: 'backend', machineId: 'machine_here' }], new Map());
        expect(taskChatActivityRows([local(ME.id, 'machine_here')], names, { localChatOf: missing })[0]).toMatchObject({
            title: 'Local chat',
            where: 'On another machine',
        });
    });

    it('words every state', () => {
        expect(activityStatus({ state: 'failed', runStatus: null })).toBe("Couldn't start");
        expect(activityStatus({ state: 'ready', runStatus: null })).toBe('Not started');
        expect(activityStatus({ state: 'ready', runStatus: 'succeeded' })).toBe('Finished');
        expect(activityStatus({ state: 'ready', runStatus: 'something_new' })).toBe('Working');
    });
});
