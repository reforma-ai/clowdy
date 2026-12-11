// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';

import { FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { settle } from '../remote/testing';
import { backends } from './backendsStore';
import { linkedSharedChats, linkedSpaceChoice, requestStart } from './linkedSharedChats';
import { commandNotice, replyBlock } from './SharedChatReply';
import { SharedHistory } from './SharedHistory';
import { chatMachineBlock } from './sharedChatMachines';
import { keyOf } from './sharedSpaceDirectory';
import { LOCAL, ME, machine, mockBackends, mockDaemon, ok, refused, TEAM_BACKEND } from './testing';

import type { BackendChat, BackendChatCommand, BackendMachineOp } from '@clowdy/protocol';
import type { BackendConnection, BackendRequest } from '../../../shared/backends';
import type { MockBackends } from './testing';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SPACE = { id: 'space', name: 'Space', teamId: 'team' };
const path = '/v1/spaces/space/chats';
const CHAT_OPS = { version: '1', ops: ['machine.ping', 'chat.create', 'chat.send'] as const };
const capable = { capabilities: { version: '1', ops: [...CHAT_OPS.ops] } };

const created: BackendChat = {
    id: 'chat_new',
    title: 'Build the page',
    state: 'pending',
    spaceId: SPACE.id,
    machineId: 'machine_build',
    visibility: 'team',
    creatorUserId: ME.id,
    folderId: 'folder_git',
    workspace: { mode: 'root' },
    taskIds: [],
    runStatus: null,
    mode: 'default',
    seq: 0,
    createdAt: 1,
    updatedAt: 1,
};

const command = (patch: Partial<BackendChatCommand>): BackendChatCommand => ({
    id: 'cmd',
    chatId: created.id,
    kind: 'send',
    actorUserId: ME.id,
    state: 'pending',
    createdAt: 1,
    ...patch,
});

async function mount(bridge: MockBackends) {
    const started = backends.start(bridge);
    await started.loaded;
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const transport = new FixtureTransport();
    const store = new RootStore(transport, { backends });
    await store.load();
    await store.refreshSharedSpaces();
    return {
        transport,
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
        },
        close() {
            act(() => root.unmount());
            container.remove();
            store.dispose();
            started.stop();
        },
    };
}

const rows = () => [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
const button = (container: HTMLElement, name: string) =>
    [...container.querySelectorAll('button')].find(item => item.textContent?.trim() === name);

async function openMachines(container: HTMLElement) {
    await act(async () => {
        const trigger = container.querySelector<HTMLElement>('button[aria-label^="Machine:"]')!;
        trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
}

async function type(container: HTMLElement, text: string) {
    const field = container.querySelector('textarea')!;
    await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
        setter.call(field, text);
        field.dispatchEvent(new Event('input', { bubbles: true }));
    });
}

async function press(element: HTMLElement | undefined) {
    expect(element).toBeTruthy();
    await act(async () => element!.click());
    await settle();
}

const writes = (bridge: MockBackends) =>
    bridge.request.mock.calls.map(([request]) => request).filter(request => request.method !== 'GET');

describe('shared chat routing', () => {
    it('starts the chat on the chosen machine of the Space backend and never on this computer', async () => {
        let made = false;
        const bridge = mockBackends([LOCAL, TEAM_BACKEND], {
            'GET /v1/spaces': ok([SPACE]),
            [`GET ${path}`]: () => ok(made ? [created] : []),
            [`GET ${path}/chat_new/items?after=0`]: ok({ seq: 0, items: [] }),
            'GET /v1/teams': ok([{ id: 'team', name: 'Design' }]),
            'GET /v1/machines': (request: BackendRequest) =>
                request.connectionId === TEAM_BACKEND.id
                    ? ok([
                          machine({ id: 'machine_build', name: 'Build server', teamId: 'team', ...capable }),
                          machine({ id: 'machine_off', name: 'Mac mini', online: false, ...capable }),
                          machine({ id: 'machine_old', name: 'Old box' }),
                          machine({
                              id: 'machine_ungranted',
                              name: 'Laptop',
                              spaceIds: ['other_space'],
                              ...capable,
                          }),
                      ])
                    : ok([machine({ id: 'machine_local_only', name: 'Personal backend box', ...capable })]),
            'GET /v1/spaces/space/folders': ok([
                { id: 'folder_git', spaceId: 'space', name: 'app', git: { url: 'https://example.invalid/app.git' } },
                { id: 'folder_docs', spaceId: 'space', name: 'docs', git: null },
            ]),
            [`POST ${path}`]: () => {
                made = true;
                return ok({ chat: created, command: command({ kind: 'create' }) });
            },
        });
        const page = await mount(bridge);
        const daemonCommands = vi.spyOn(page.transport, 'command');
        try {
            await page.show(TEAM_BACKEND);
            expect(page.container.textContent).toContain('Choose a machine');
            await openMachines(page.container);
            const menu = rows().map(row => ({
                text: row.textContent,
                disabled: row.getAttribute('aria-disabled') === 'true',
            }));
            expect(menu).toEqual([
                { text: 'Laptop' + 'Not added to this Space', disabled: true },
                { text: 'Mac mini' + 'Offline', disabled: true },
                { text: 'Old box' + "Can't run shared chats", disabled: true },
                { text: 'Build server', disabled: false },
            ]);
            await press(rows().find(row => row.textContent === 'Build server'));
            await type(page.container, 'Build the page');
            await press(button(page.container, 'Start chat'));

            expect(writes(bridge)).toEqual([
                {
                    connectionId: TEAM_BACKEND.id,
                    method: 'POST',
                    path,
                    body: {
                        machineId: 'machine_build',
                        folderId: 'folder_git',
                        workspace: { mode: 'root' },
                        visibility: 'private',
                        text: 'Build the page',
                        gitIdentities: { folder_git: 'team' },
                        commandId: expect.any(String),
                    },
                },
            ]);
            expect(daemonCommands).not.toHaveBeenCalled();
            expect(page.container.textContent).toContain('Starting on Build server');
            expect(page.container.querySelector('textarea')).toBeNull();
        } finally {
            page.close();
        }
    });

    it('starts a private chat for a shared task: the task is the first message unless text is typed', async () => {
        const bridge = mockBackends([TEAM_BACKEND], {
            'GET /v1/spaces': ok([SPACE]),
            [`GET ${path}`]: ok([]),
            'GET /v1/teams': ok([{ id: 'team', name: 'Design' }]),
            'GET /v1/machines': ok([
                machine({ id: 'machine_build', name: 'Build server', teamId: 'team', ...capable }),
            ]),
            'GET /v1/spaces/space/folders': ok([{ id: 'folder_docs', spaceId: 'space', name: 'docs', git: null }]),
            [`POST ${path}`]: () => ok({ chat: created, command: command({ kind: 'create' }) }),
            [`GET ${path}/chat_new/items?after=0`]: ok({ seq: 0, items: [] }),
        });
        const page = await mount(bridge);
        try {
            const task = { id: 'task_1', key: 'CLO-1', title: 'Fix the footer' };
            expect(
                requestStart(
                    { id: keyOf({ connection: TEAM_BACKEND, space: SPACE }), name: 'Space', backendOnly: true },
                    task
                )
            ).toBe(true);
            await page.show(TEAM_BACKEND);
            expect(page.container.textContent).toContain('Task CLO-1: Fix the footer');
            await openMachines(page.container);
            await press(rows().find(row => row.textContent === 'Build server'));
            await press(button(page.container, 'Start chat'));
            expect(writes(bridge)).toEqual([
                {
                    connectionId: TEAM_BACKEND.id,
                    method: 'POST',
                    path,
                    body: {
                        machineId: 'machine_build',
                        folderId: 'folder_docs',
                        workspace: { mode: 'root' },
                        visibility: 'private',
                        taskId: 'task_1',
                        commandId: expect.any(String),
                    },
                },
            ]);
        } finally {
            page.close();
        }
    });

    it('sends the typed instructions with the task', async () => {
        const bridge = mockBackends([TEAM_BACKEND], {
            'GET /v1/spaces': ok([SPACE]),
            [`GET ${path}`]: ok([]),
            'GET /v1/teams': ok([{ id: 'team', name: 'Design' }]),
            'GET /v1/machines': ok([
                machine({ id: 'machine_build', name: 'Build server', teamId: 'team', ...capable }),
            ]),
            'GET /v1/spaces/space/folders': ok([{ id: 'folder_docs', spaceId: 'space', name: 'docs', git: null }]),
            [`POST ${path}`]: () => ok({ chat: created, command: command({ kind: 'create' }) }),
            [`GET ${path}/chat_new/items?after=0`]: ok({ seq: 0, items: [] }),
        });
        const page = await mount(bridge);
        try {
            const task = { id: 'task_1', key: 'CLO-1', title: 'Fix the footer' };
            requestStart(
                { id: keyOf({ connection: TEAM_BACKEND, space: SPACE }), name: 'Space', backendOnly: true },
                task
            );
            await page.show(TEAM_BACKEND);
            await openMachines(page.container);
            await press(rows().find(row => row.textContent === 'Build server'));
            await type(page.container, 'Keep it small');
            await press(button(page.container, 'Start chat'));
            expect(writes(bridge)[0].body).toMatchObject({
                taskId: 'task_1',
                text: 'Keep it small',
                visibility: 'private',
            });
        } finally {
            page.close();
        }
    });

    it('keeps a refused start on the form, reuses its key on retry and does not fall back', async () => {
        let attempts = 0;
        const bridge = mockBackends([TEAM_BACKEND], {
            'GET /v1/spaces': ok([SPACE]),
            [`GET ${path}`]: ok([]),
            'GET /v1/teams': ok([]),
            'GET /v1/machines': ok([machine({ id: 'machine_build', name: 'Build server', ...capable })]),
            'GET /v1/spaces/space/folders': ok([{ id: 'folder_docs', spaceId: 'space', name: 'docs', git: null }]),
            [`POST ${path}`]: () => {
                attempts += 1;
                return refused('forbidden', 'You cannot use this machine in this Space');
            },
        });
        const page = await mount(bridge);
        const daemonCommands = vi.spyOn(page.transport, 'command');
        try {
            await page.show(TEAM_BACKEND);
            await openMachines(page.container);
            await press(rows()[0]);
            await type(page.container, 'Try it');
            await press(button(page.container, 'Start chat'));
            expect(page.container.querySelector('[role="alert"]')?.textContent).toBe(
                'You cannot use this machine in this Space'
            );
            expect(page.container.querySelector('textarea')?.value).toBe('Try it');
            await press(button(page.container, 'Start chat'));
            const keys = writes(bridge).map(request => (request.body as { commandId: string }).commandId);
            expect({ attempts, sameKey: keys[0] === keys[1], daemon: daemonCommands.mock.calls }).toEqual({
                attempts: 2,
                sameKey: true,
                daemon: [],
            });
        } finally {
            page.close();
        }
    });

    it('sends a follow-up to the chat machine through its backend and keeps offline history read-only', async () => {
        const ready = { ...created, state: 'ready' as const, seq: 1 };
        const offline = { ...ready, id: 'chat_offline', title: 'Old work', machineId: 'machine_off' };
        const bridge = mockBackends([TEAM_BACKEND], {
            'GET /v1/spaces': ok([SPACE]),
            [`GET ${path}`]: ok([ready, offline]),
            'GET /v1/teams': ok([]),
            'GET /v1/machines': ok([
                machine({ id: 'machine_build', name: 'Build server', ...capable }),
                machine({ id: 'machine_off', name: 'Mac mini', online: false, ...capable }),
            ]),
            [`GET ${path}/chat_new/items?after=0`]: ok({ seq: 0, items: [] }),
            [`GET ${path}/chat_new`]: ok({
                chat: ready,
                commands: [command({ id: 'old', state: 'failed', error: 'An earlier message was not delivered' })],
            }),
            [`POST ${path}/chat_new/messages`]: ok(command({ id: 'new' })),
        });
        const page = await mount(bridge);
        try {
            await page.show(TEAM_BACKEND);
            expect(page.container.textContent).toContain('Not delivered: An earlier message was not delivered');
            await type(page.container, 'One more thing');
            await press(button(page.container, 'Send'));
            expect(writes(bridge)).toEqual([
                {
                    connectionId: TEAM_BACKEND.id,
                    method: 'POST',
                    path: `${path}/chat_new/messages`,
                    body: { commandId: expect.any(String), text: 'One more thing' },
                },
            ]);
        } finally {
            page.close();
        }
    });

    it('keeps a draft and a refusal with the chat they were written in', async () => {
        const ready = { ...created, state: 'ready' as const, seq: 1 };
        const other = { ...ready, id: 'chat_other', title: 'Other work' };
        const bridge = mockBackends([TEAM_BACKEND], {
            'GET /v1/spaces': ok([SPACE]),
            [`GET ${path}`]: ok([ready, other]),
            'GET /v1/teams': ok([]),
            'GET /v1/machines': ok([machine({ id: 'machine_build', name: 'Build server', ...capable })]),
            [`GET ${path}/chat_new/items?after=0`]: ok({ seq: 0, items: [] }),
            [`GET ${path}/chat_other/items?after=0`]: ok({ seq: 0, items: [] }),
            [`GET ${path}/chat_new`]: ok({ chat: ready, commands: [] }),
            [`GET ${path}/chat_other`]: ok({ chat: other, commands: [] }),
        });
        const page = await mount(bridge);
        try {
            await page.show(TEAM_BACKEND);
            await type(page.container, 'Draft for the first chat');
            await press(page.container.querySelector<HTMLElement>('[role="option"]:last-child') ?? undefined);
            expect(page.container.querySelector('textarea')?.value).toBe('');
        } finally {
            page.close();
        }
    });
});

describe('shared chat availability', () => {
    const online = { online: true, capabilities: { version: '1', ops: [...CHAT_OPS.ops] } };

    it('names why a machine cannot take a chat', () => {
        expect({
            offline: chatMachineBlock({ ...online, online: false }, 'space', 'chat.create'),
            old: chatMachineBlock({ ...online, capabilities: null }, 'space', 'chat.create'),
            ungranted: chatMachineBlock({ ...online, spaceIds: ['other'] }, 'space', 'chat.create'),
            granted: chatMachineBlock({ ...online, spaceIds: ['space'] }, 'space', 'chat.create'),
            member: chatMachineBlock(online, 'space', 'chat.send'),
        }).toEqual({
            offline: 'Offline',
            old: "Can't run shared chats",
            ungranted: 'Not added to this Space',
            granted: undefined,
            member: undefined,
        });
    });

    it('keeps history readable and states why a reply is unavailable', () => {
        const ready = { ...created, state: 'ready' as const };
        expect({
            pending: replyBlock(created, online, 'Build'),
            failed: replyBlock({ ...created, state: 'failed', error: 'No folder mapping' }, online, 'Build'),
            hidden: replyBlock(ready, undefined, 'Build'),
            offline: replyBlock(ready, { ...online, online: false }, 'Build'),
            open: replyBlock(ready, online, 'Build'),
        }).toEqual({
            pending: 'Starting on Build',
            failed: "Couldn't start: No folder mapping",
            hidden: 'Read-only',
            offline: 'Read-only: Build is offline',
            open: undefined,
        });
        expect({
            others: commandNotice([command({ actorUserId: 'someone', state: 'failed' })], ME.id),
            waiting: commandNotice([command({ state: 'pending' })], ME.id),
            done: commandNotice([command({ state: 'completed' })], ME.id),
        }).toEqual({ others: undefined, waiting: 'Waiting for the machine', done: undefined });
    });
});

describe('linked local project', () => {
    const link = { projectId: 'project', backendId: TEAM_BACKEND.backendId!, spaceId: SPACE.id };

    it('resolves the linked Space only while its backend account is signed in', async () => {
        const signedIn = backends.start(
            mockBackends([LOCAL, TEAM_BACKEND]),
            mockDaemon({ memberships: [], links: [link] }).transport
        );
        await signedIn.loaded;
        await backends.refresh();
        const choice = linkedSpaceChoice('project', 'App');
        expect({
            connection: choice?.connection.id,
            space: choice?.space.id,
            other: linkedSpaceChoice('local', 'Local'),
        }).toEqual({ connection: TEAM_BACKEND.id, space: SPACE.id, other: undefined });
        signedIn.stop();
        const signedOut = backends.start(
            mockBackends([LOCAL, { ...TEAM_BACKEND, status: 'signedOut', user: null }]),
            mockDaemon({ memberships: [], links: [link] }).transport
        );
        await signedOut.loaded;
        await backends.refresh();
        expect(linkedSpaceChoice('project', 'App')).toBeUndefined();
        signedOut.stop();
    });

    it('does not show a shared view again after sign-out or for another account', async () => {
        const run = async (connection: typeof TEAM_BACKEND) => {
            const started = backends.start(
                mockBackends([LOCAL, connection]),
                mockDaemon({ memberships: [], links: [link] }).transport
            );
            await started.loaded;
            await backends.refresh();
            const choice = linkedSpaceChoice('project', 'App');
            started.stop();
            return choice;
        };
        const first = await run(TEAM_BACKEND);
        linkedSharedChats.show('project', first!, 'machine_build');
        expect(linkedSharedChats.of('project', first)?.machineId).toBe('machine_build');
        expect(linkedSharedChats.of('project', undefined)).toBeUndefined();
        const other = await run({ ...TEAM_BACKEND, user: { ...TEAM_BACKEND.user!, id: 'someone_else' } });
        expect(other).toBeDefined();
        expect(linkedSharedChats.of('project', other)).toBeUndefined();
        linkedSharedChats.hide('project');
    });

    it('takes the local side panel, file search and local shortcuts away only while the linked shared chats show', async () => {
        const carLink = { ...link, projectId: FIXTURE_PROJECT_ID };
        const run = async (connection: typeof TEAM_BACKEND) => {
            const started = backends.start(
                mockBackends([LOCAL, connection]),
                mockDaemon({ memberships: [], links: [carLink] }).transport
            );
            await started.loaded;
            await backends.refresh();
            const store = new RootStore(new FixtureTransport(), { backends });
            await store.load();
            store.selectProject(FIXTURE_PROJECT_ID);
            await settle();
            return { started, store };
        };
        const { started, store } = await run(TEAM_BACKEND);
        try {
            const name = store.selectedProject!.project.name;
            const local = store.sharedChatsShown;
            linkedSharedChats.show(FIXTURE_PROJECT_ID, linkedSpaceChoice(FIXTURE_PROJECT_ID, name)!);
            const shared = store.sharedChatsShown;
            linkedSharedChats.hide(FIXTURE_PROJECT_ID);
            expect({ local, shared, back: store.sharedChatsShown }).toEqual({
                local: false,
                shared: true,
                back: false,
            });
            linkedSharedChats.show(FIXTURE_PROJECT_ID, linkedSpaceChoice(FIXTURE_PROJECT_ID, name)!);
        } finally {
            store.dispose();
            started.stop();
        }
        // Signed out, the entry no longer applies: the local screen and its panel come back.
        const signedOut = await run({ ...TEAM_BACKEND, status: 'signedOut', user: null });
        try {
            expect(signedOut.store.sharedChatsShown).toBe(false);
        } finally {
            linkedSharedChats.hide(FIXTURE_PROJECT_ID);
            signedOut.store.dispose();
            signedOut.started.stop();
        }
    });

    it('opens on the picked machine, starts the chat on the linked backend and goes back to local chats', async () => {
        const bridge = mockBackends([LOCAL, TEAM_BACKEND], {
            'GET /v1/spaces': ok([]),
            [`GET ${path}`]: ok([]),
            'GET /v1/teams': ok([]),
            'GET /v1/machines': (request: BackendRequest) =>
                ok(
                    request.connectionId === TEAM_BACKEND.id
                        ? [machine({ id: 'machine_build', name: 'Build server', ...capable })]
                        : []
                ),
            'GET /v1/spaces/space/folders': ok([
                { id: 'folder_docs', spaceId: 'space', name: 'docs', git: { url: 'https://example.invalid/docs.git' } },
            ]),
            [`POST ${path}`]: ok({
                chat: { ...created, folderId: 'folder_docs', workspace: { mode: 'worktree' } },
                command: command({ kind: 'create' }),
            }),
        });
        const started = backends.start(bridge, mockDaemon({ memberships: [], links: [link] }).transport);
        await started.loaded;
        await backends.refresh();
        const container = document.createElement('div');
        document.body.append(container);
        const root = createRoot(container);
        const transport = new FixtureTransport();
        const store = new RootStore(transport, { backends });
        await store.load();
        const daemonCommands = vi.spyOn(transport, 'command');
        const back = vi.fn();
        const onCreated = vi.fn();
        try {
            const choice = linkedSpaceChoice('project', 'App')!;
            await act(async () =>
                root.render(
                    <RootStoreProvider value={store}>
                        <SharedHistory
                            choice={choice}
                            start={{ machineId: 'machine_build', at: 1 }}
                            onLocalChats={back}
                            onCreated={onCreated}
                        />
                    </RootStoreProvider>
                )
            );
            await settle();
            await backends.refresh();
            await settle();
            expect(container.querySelector('button[aria-label^="Machine:"]')?.getAttribute('aria-label')).toBe(
                'Machine: Build server'
            );
            await type(container, 'Fix the docs');
            await press(button(container, 'Start chat'));
            expect(writes(bridge)).toEqual([
                {
                    connectionId: TEAM_BACKEND.id,
                    method: 'POST',
                    path,
                    body: {
                        machineId: 'machine_build',
                        folderId: 'folder_docs',
                        workspace: { mode: 'worktree' },
                        gitIdentities: { folder_docs: 'personal' },
                        visibility: 'private',
                        text: 'Fix the docs',
                        commandId: expect.any(String),
                    },
                },
            ]);
            expect(daemonCommands).not.toHaveBeenCalled();
            expect(onCreated).toHaveBeenCalledWith(
                expect.objectContaining({ machineId: 'machine_build', workspace: { mode: 'worktree' } })
            );
            await press(button(container, 'Local chats'));
            expect(back).toHaveBeenCalledOnce();
        } finally {
            act(() => root.unmount());
            container.remove();
            store.dispose();
            started.stop();
        }
    });
});

describe('fixed machine choice', () => {
    it('never replaces a chosen machine that leaves the directory with this computer', async () => {
        let buildListed = true;
        const bridge = mockBackends([TEAM_BACKEND], {
            'GET /v1/spaces': ok([SPACE]),
            [`GET ${path}`]: ok([]),
            'GET /v1/teams': ok([]),
            'GET /v1/machines': () =>
                ok([
                    machine({ id: 'machine_me', name: 'This Mac', ...capable }),
                    ...(buildListed ? [machine({ id: 'machine_build', name: 'Build server', ...capable })] : []),
                ]),
            'GET /v1/spaces/space/folders': ok([{ id: 'folder_docs', spaceId: 'space', name: 'docs', git: null }]),
            [`POST ${path}`]: ok({ chat: created, command: command({ kind: 'create' }) }),
        });
        const daemon = mockDaemon({
            memberships: [
                { backendId: TEAM_BACKEND.backendId!, url: TEAM_BACKEND.url, machineId: 'machine_me', pinnedCa: false },
            ],
            links: [],
        });
        const started = backends.start(bridge, daemon.transport);
        await started.loaded;
        await backends.refresh();
        const container = document.createElement('div');
        document.body.append(container);
        const root = createRoot(container);
        const transport = new FixtureTransport();
        const store = new RootStore(transport, { backends });
        await store.load();
        await store.refreshSharedSpaces();
        const label = () => container.querySelector('button[aria-label^="Machine:"]')?.getAttribute('aria-label');
        try {
            const choice = { connection: TEAM_BACKEND, space: SPACE };
            store.selectProject(keyOf(choice));
            await act(async () =>
                root.render(
                    <RootStoreProvider value={store}>
                        <SharedHistory choice={choice} />
                    </RootStoreProvider>
                )
            );
            await settle();
            // Before any choice this computer is the default.
            expect(label()).toBe('Machine: This Mac');

            await openMachines(container);
            await press(rows().find(row => row.textContent?.startsWith('Build server')));
            await type(container, 'Ship it');
            expect(label()).toBe('Machine: Build server');

            buildListed = false;
            await act(async () => void (await backends.refresh()));
            await settle();
            expect({
                label: label(),
                reason: container.textContent?.includes('The chosen machine is no longer available, choose another'),
                disabled:
                    button(container, 'Start chat')?.hasAttribute('disabled') ||
                    button(container, 'Start chat')?.getAttribute('data-disabled') !== null,
            }).toEqual({ label: 'Machine: none', reason: true, disabled: true });
            await press(button(container, 'Start chat'));
            expect(writes(bridge)).toEqual([]);

            buildListed = true;
            await act(async () => void (await backends.refresh()));
            await settle();
            expect(label()).toBe('Machine: Build server');
            await press(button(container, 'Start chat'));
            expect(writes(bridge).map(request => (request.body as { machineId: string }).machineId)).toEqual([
                'machine_build',
            ]);
        } finally {
            act(() => root.unmount());
            container.remove();
            store.dispose();
            started.stop();
        }
    });

    it('does not fall back when a machine picked in the local composer is missing', async () => {
        const link = { projectId: 'project', backendId: TEAM_BACKEND.backendId!, spaceId: SPACE.id };
        const bridge = mockBackends([TEAM_BACKEND], {
            'GET /v1/spaces': ok([]),
            [`GET ${path}`]: ok([]),
            'GET /v1/teams': ok([]),
            'GET /v1/machines': ok([machine({ id: 'machine_me', name: 'This Mac', ...capable })]),
            'GET /v1/spaces/space/folders': ok([{ id: 'folder_docs', spaceId: 'space', name: 'docs', git: null }]),
        });
        const daemon = mockDaemon({
            memberships: [
                { backendId: TEAM_BACKEND.backendId!, url: TEAM_BACKEND.url, machineId: 'machine_me', pinnedCa: false },
            ],
            links: [link],
        });
        const started = backends.start(bridge, daemon.transport);
        await started.loaded;
        await backends.refresh();
        const container = document.createElement('div');
        document.body.append(container);
        const root = createRoot(container);
        const store = new RootStore(new FixtureTransport(), { backends });
        await store.load();
        try {
            const choice = linkedSpaceChoice('project', 'App')!;
            await act(async () =>
                root.render(
                    <RootStoreProvider value={store}>
                        <SharedHistory choice={choice} start={{ machineId: 'machine_gone', at: 1 }} />
                    </RootStoreProvider>
                )
            );
            await settle();
            await type(container, 'Ship it');
            await press(button(container, 'Start chat'));
            expect({
                label: container.querySelector('button[aria-label^="Machine:"]')?.getAttribute('aria-label'),
                writes: writes(bridge),
            }).toEqual({ label: 'Machine: none', writes: [] });
        } finally {
            act(() => root.unmount());
            container.remove();
            store.dispose();
            started.stop();
        }
    });
});

describe('shared chat actions', () => {
    const RESPOND_OPS = {
        capabilities: { version: '1', ops: ['chat.send', 'chat.cancel', 'chat.respond'] as BackendMachineOp[] },
    };
    const running = { ...created, state: 'ready' as const, seq: 2, runStatus: 'waiting_user' };
    const transcript = ok({
        seq: 2,
        items: [
            {
                itemId: 'item_question',
                seq: 1,
                actorUserId: null,
                item: {
                    id: 'item_question',
                    runId: 'remote_run',
                    seq: 1,
                    at: 1,
                    body: { kind: 'question', questionId: 'q1', title: 'Which page?', options: [] },
                },
            },
            {
                itemId: 'item_approval',
                seq: 2,
                actorUserId: null,
                item: {
                    id: 'item_approval',
                    runId: 'remote_run',
                    seq: 2,
                    at: 2,
                    body: {
                        kind: 'approval',
                        approvalId: 'apv1',
                        title: 'ls',
                        subject: { kind: 'command', command: 'ls' },
                        decisions: ['allow_once', 'allow_always', 'reject'],
                        state: 'open',
                    },
                },
            },
        ],
    });
    const routes = (machinePatch: Partial<Parameters<typeof machine>[0]>, commands: BackendChatCommand[] = []) => ({
        'GET /v1/spaces': ok([SPACE]),
        [`GET ${path}`]: ok([running]),
        'GET /v1/teams': ok([]),
        'GET /v1/machines': ok([
            machine({ id: 'machine_build', name: 'Build server', ...RESPOND_OPS, ...machinePatch }),
        ]),
        [`GET ${path}/chat_new/items?after=0`]: transcript,
        [`GET ${path}/chat_new/items?after=2`]: ok({ seq: 2, items: [] }),
        [`GET ${path}/chat_new`]: ok({ chat: running, commands }),
        [`POST ${path}/chat_new/responses`]: ok(command({ id: 'response', kind: 'respond' })),
        [`POST ${path}/chat_new/cancel`]: ok(command({ id: 'stop', kind: 'cancel' })),
        [`POST ${path}/chat_new/commands/waiting/withdraw`]: ok(command({ id: 'waiting', state: 'failed' })),
    });

    it('answers and decides through the chat route, stops the run, and offers Allow for session only to the owner', async () => {
        const bridge = mockBackends([TEAM_BACKEND], routes({}));
        const page = await mount(bridge);
        try {
            const daemonCommands = vi.spyOn(page.transport, 'command');
            await page.show(TEAM_BACKEND);
            expect(button(page.container, 'Allow for session')).toBeTruthy();
            await press(button(page.container, 'Allow once'));
            await press(button(page.container, 'Stop'));
            expect(writes(bridge)).toEqual([
                {
                    connectionId: TEAM_BACKEND.id,
                    method: 'POST',
                    path: `${path}/chat_new/responses`,
                    body: { commandId: expect.any(String), itemId: 'item_approval', decision: 'allow_once' },
                },
                {
                    connectionId: TEAM_BACKEND.id,
                    method: 'POST',
                    path: `${path}/chat_new/cancel`,
                    body: { commandId: expect.any(String) },
                },
            ]);
            expect(daemonCommands).not.toHaveBeenCalled();
        } finally {
            page.close();
        }
    });

    it('leaves out Allow for session on a colleague machine', async () => {
        const bridge = mockBackends([TEAM_BACKEND], routes({ ownerUserId: 'someone', teamId: 'team' }));
        const page = await mount(bridge);
        try {
            await page.show(TEAM_BACKEND);
            expect(button(page.container, 'Allow once')).toBeTruthy();
            expect(button(page.container, 'Allow for session')).toBeUndefined();
        } finally {
            page.close();
        }
    });

    it('keeps questions, approvals and Stop read-only while the machine is offline, and withdraws a waiting message', async () => {
        const bridge = mockBackends(
            [TEAM_BACKEND],
            routes({ online: false }, [command({ id: 'waiting', state: 'pending' })])
        );
        const page = await mount(bridge);
        try {
            const daemonCommands = vi.spyOn(page.transport, 'command');
            await page.show(TEAM_BACKEND);
            expect(page.container.textContent).toContain('Read-only: Build server is offline');
            expect(page.container.textContent).toContain('Waiting for an answer');
            expect(button(page.container, 'Allow once')).toBeUndefined();
            expect(button(page.container, 'Stop')).toBeUndefined();
            expect(page.container.textContent).toContain('Waiting for the machine');
            await press(button(page.container, 'Withdraw'));
            expect(writes(bridge)).toEqual([
                {
                    connectionId: TEAM_BACKEND.id,
                    method: 'POST',
                    path: `${path}/chat_new/commands/waiting/withdraw`,
                },
            ]);
            expect(daemonCommands).not.toHaveBeenCalled();
        } finally {
            page.close();
        }
    });
});
