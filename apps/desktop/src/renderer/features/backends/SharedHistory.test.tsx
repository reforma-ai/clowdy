// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { settle } from '../remote/testing';
import { backends } from './backendsStore';
import { SharedHistory } from './SharedHistory';
import { keyOf } from './sharedSpaceDirectory';
import { LOCAL, mockBackends, ok, refused, TEAM_BACKEND } from './testing';

import type { BackendChat, BackendChatItem, StreamItemBody } from '@clowdy/protocol';
import type { BackendConnection } from '../../../shared/backends';
import type { MockBackends } from './testing';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SPACE = { id: 'space', name: 'Space', teamId: 'team' };
const path = '/v1/spaces/space/chats';
const chat: BackendChat = {
    id: 'chat',
    title: 'Archived work',
    state: 'ready',
    spaceId: SPACE.id,
    machineId: 'machine_offline',
    visibility: 'private',
    creatorUserId: 'user_max',
    folderId: null,
    workspace: { mode: 'root' },
    taskIds: [],
    runStatus: null,
    mode: 'default',
    seq: 3,
    createdAt: 1,
    updatedAt: 3,
};

function row(seq: number, body: StreamItemBody): BackendChatItem {
    return {
        seq,
        itemId: `item_${seq}`,
        actorUserId: body.kind === 'user' ? 'user_max' : null,
        item: { id: `item_${seq}`, runId: 'remote_run', seq, at: seq, body },
    };
}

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
        store,
        transport,
        container,
        async show(connection: BackendConnection, selectedChatId?: string) {
            const choice = { connection, space: SPACE };
            store.selectProject(keyOf(choice));
            await act(async () =>
                root.render(
                    <RootStoreProvider value={store}>
                        <SharedHistory
                            key={selectedChatId}
                            choice={choice}
                            selectedChatId={selectedChatId}
                            embedded={!!selectedChatId}
                        />
                    </RootStoreProvider>
                )
            );
        },
        close() {
            act(() => root.unmount());
            container.remove();
            store.dispose();
            started.stop();
        },
    };
}

it('reads existing messages without requesting unavailable machine content or exposing a composer', async () => {
    const bridge = mockBackends([LOCAL], {
        'GET /v1/spaces': ok([SPACE]),
        [`GET ${path}`]: ok([chat]),
        [`GET ${path}/chat/items?after=0`]: ok({
            seq: 3,
            items: [
                row(1, { kind: 'user', text: 'Original question' }),
                row(2, {
                    kind: 'assistant',
                    done: true,
                    text: 'Archived answer with `/tmp/private.txt` and ![External image](https://example.invalid/p.png)',
                }),
                row(3, {
                    kind: 'tool',
                    toolCallId: 'remote_tool',
                    name: 'browser_navigate',
                    state: 'done',
                    input: { url: 'http://127.0.0.1:8000/' },
                    images: [{ id: 'fixture_image', mimeType: 'image/png' }],
                }),
            ],
        }),
    });
    const page = await mount(bridge);
    const resolvePath = vi.spyOn(page.transport, 'resolvePath');
    const getToolImage = vi.spyOn(page.transport, 'getToolImage');
    const consoleError = vi.spyOn(console, 'error');
    try {
        await page.show(LOCAL);
        await settle();
        // The transcript and the reply box of one chat are siblings: they must not share a key.
        expect(consoleError.mock.calls.flat().join(' ')).not.toContain('same key');
        expect({
            question: page.container.textContent?.includes('Original question'),
            answer: page.container.textContent?.includes('Archived answer'),
            path: page.container.textContent?.includes('/tmp/private.txt'),
            machine: page.container.textContent?.includes('Machine'),
            rawMachine: page.container.textContent?.includes('machine_offline'),
            image: Boolean(page.container.querySelector('img[src*="example.invalid"]')),
            input: page.container.querySelector('[contenteditable="true"], textarea'),
            pathReads: resolvePath.mock.calls,
            imageReads: getToolImage.mock.calls,
            writes: bridge.request.mock.calls.filter(([request]) => request.method !== 'GET'),
        }).toEqual({
            question: true,
            answer: true,
            path: true,
            machine: true,
            rawMachine: false,
            image: false,
            input: null,
            pathReads: [],
            imageReads: [],
            writes: [],
        });
    } finally {
        page.close();
    }
});

it('isolates identical chat IDs across backends and drops a revoked transcript', async () => {
    let revoked = false;
    const bridge = mockBackends([LOCAL, TEAM_BACKEND], {
        'GET /v1/spaces': ok([SPACE]),
        [`GET ${path}`]: request =>
            request.connectionId === TEAM_BACKEND.id && revoked ? refused('forbidden') : ok([chat]),
        [`GET ${path}/chat/items?after=0`]: request =>
            ok({
                seq: 1,
                items: [
                    row(1, {
                        kind: 'user',
                        text: request.connectionId === LOCAL.id ? 'Personal transcript' : 'Team transcript',
                    }),
                ],
            }),
    });
    const page = await mount(bridge);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
        await page.show(LOCAL);
        expect(page.container.textContent).toContain('Personal transcript');
        await page.show(TEAM_BACKEND);
        expect(page.container.textContent).toContain('Team transcript');
        expect(page.container.textContent).not.toContain('Personal transcript');

        revoked = true;
        await act(async () => vi.advanceTimersByTimeAsync(3000));
        expect(page.container.textContent).not.toContain('Team transcript');
        expect(page.container.querySelector('[role="option"]')).toBeNull();

        await page.show(LOCAL);
        expect(page.container.textContent).toContain('Personal transcript');
    } finally {
        page.close();
        vi.useRealTimers();
    }
});

it('applies transcript updates and tombstones in original item order', async () => {
    const original = row(1, { kind: 'user', text: 'Question before edit' });
    const answer = row(2, { kind: 'assistant', text: 'Answer after question', done: true });
    const deleted = row(3, { kind: 'note', text: 'Removed note' });
    const replacement: BackendChatItem = {
        ...original,
        seq: 4,
        item: { ...original.item!, body: { kind: 'user', text: 'Question after edit' } },
    };
    let updated = false;
    const bridge = mockBackends([LOCAL], {
        'GET /v1/spaces': ok([SPACE]),
        [`GET ${path}`]: () => ok([{ ...chat, seq: updated ? 5 : 3 }]),
        [`GET ${path}/chat/items?after=0`]: ok({ seq: 3, items: [original, answer, deleted] }),
        [`GET ${path}/chat/items?after=3`]: () =>
            ok({ seq: 5, items: [replacement, { ...deleted, seq: 5, item: null }] }),
    });
    const page = await mount(bridge);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
        await page.show(LOCAL);
        expect(page.container.textContent).toContain('Question before edit');
        expect(page.container.textContent).toContain('Removed note');
        updated = true;
        await act(async () => vi.advanceTimersByTimeAsync(3000));
        const text = page.container.textContent!;
        expect({
            questionBefore: text.includes('Question before edit'),
            removed: text.includes('Removed note'),
            questionAfter: text.includes('Question after edit'),
            ordered: text.indexOf('Question after edit') < text.indexOf('Answer after question'),
        }).toEqual({ questionBefore: false, removed: false, questionAfter: true, ordered: true });
    } finally {
        page.close();
        vi.useRealTimers();
    }
});

it('embeds the selected routed transcript without a second sidebar or selecting another chat', async () => {
    const second = { ...chat, id: 'second', title: 'Selected remote chat' };
    const bridge = mockBackends([LOCAL], {
        'GET /v1/spaces': ok([SPACE]),
        [`GET ${path}`]: ok([chat, second]),
        [`GET ${path}/second/items?after=0`]: ok({
            seq: 1,
            items: [row(1, { kind: 'user', text: 'Selected transcript' })],
        }),
    });
    const page = await mount(bridge);
    try {
        await page.show(LOCAL, 'second');
        await settle();
        expect(page.container.textContent).toContain('Selected transcript');
        expect(page.container.querySelector('[role="listbox"]')).toBeNull();
        expect(bridge.request.mock.calls.some(([request]) => request.path === `${path}/chat/items?after=0`)).toBe(
            false
        );
        await page.show(LOCAL, 'removed');
        await settle();
        expect(page.container.textContent).not.toContain('Selected transcript');
        expect(bridge.request.mock.calls.some(([request]) => request.path === `${path}/chat/items?after=0`)).toBe(
            false
        );
    } finally {
        page.close();
    }
});
