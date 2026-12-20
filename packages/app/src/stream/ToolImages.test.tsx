// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../stores';
import { ToolCard } from './ToolCard';
import { streamBlocks } from './turns';

import type { StreamItem } from '@clowdy/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const result: StreamItem = {
    id: 'item-1',
    runId: 'run-1',
    seq: 2,
    at: 2,
    body: {
        kind: 'tool',
        toolCallId: 'tool-1',
        name: 'Tool',
        input: {},
        state: 'done',
        images: [{ id: 'img-1', mimeType: 'image/png' }],
    },
};

afterEach(() => vi.restoreAllMocks());

describe('tool images', () => {
    it('retrieves and displays a result outside the collapsed details, then releases it', async () => {
        const transport = new FixtureTransport();
        const fetchImage = vi
            .spyOn(transport, 'getToolImage')
            .mockResolvedValue(new Blob(['png'], { type: 'image/png' }));
        const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:tool-image');
        const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        const store = new RootStore(transport);
        const container = document.createElement('div');
        const root = createRoot(container);

        await act(async () =>
            root.render(
                <RootStoreProvider value={store}>
                    <ToolCard call={result.body as Extract<StreamItem['body'], { kind: 'tool' }>} item={result} />
                </RootStoreProvider>
            )
        );
        expect(fetchImage).toHaveBeenCalledWith('run-1', 'item-1', 'img-1', expect.any(AbortSignal));
        expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:tool-image');
        expect(create).toHaveBeenCalledOnce();
        act(() => root.unmount());
        expect(revoke).toHaveBeenCalledWith('blob:tool-image');
        store.dispose();
    });

    it('ignores a stale image response after the result is replaced', async () => {
        const transport = new FixtureTransport();
        let finishOld!: (blob: Blob) => void;
        const old = new Promise<Blob>(resolve => {
            finishOld = resolve;
        });
        vi.spyOn(transport, 'getToolImage').mockImplementation(async (_runId, _itemId, imageId) =>
            imageId === 'img-1' ? old : new Blob(['new'], { type: 'image/png' })
        );
        const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:new');
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        const store = new RootStore(transport);
        const container = document.createElement('div');
        const root = createRoot(container);
        const first = result.body as Extract<StreamItem['body'], { kind: 'tool' }>;
        const second = { ...first, images: [{ id: 'img-2', mimeType: 'image/png' as const }] };
        const render = (call: typeof first) => (
            <RootStoreProvider value={store}>
                <ToolCard call={call} item={result} />
            </RootStoreProvider>
        );

        await act(async () => root.render(render(first)));
        await act(async () => root.render(render(second)));
        await act(async () => finishOld(new Blob(['old'], { type: 'image/png' })));
        expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:new');
        expect(create).toHaveBeenCalledOnce();
        act(() => root.unmount());
        store.dispose();
    });

    it('shows an error instead of rendering a response with a mismatched MIME type', async () => {
        const transport = new FixtureTransport();
        vi.spyOn(transport, 'getToolImage').mockResolvedValue(new Blob(['svg'], { type: 'image/svg+xml' }));
        const store = new RootStore(transport);
        const container = document.createElement('div');
        const root = createRoot(container);

        await act(async () =>
            root.render(
                <RootStoreProvider value={store}>
                    <ToolCard call={result.body as Extract<StreamItem['body'], { kind: 'tool' }>} item={result} />
                </RootStoreProvider>
            )
        );
        expect(container.querySelector('img')).toBeNull();
        expect(container.querySelector('[role=status]')).not.toBeNull();
        act(() => root.unmount());
        store.dispose();
    });

    it('can retry a temporarily unavailable image', async () => {
        const transport = new FixtureTransport();
        vi.spyOn(transport, 'getToolImage')
            .mockRejectedValueOnce(new Error('unavailable'))
            .mockResolvedValueOnce(new Blob(['png'], { type: 'image/png' }));
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:retried');
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        const store = new RootStore(transport);
        const container = document.createElement('div');
        const root = createRoot(container);

        await act(async () =>
            root.render(
                <RootStoreProvider value={store}>
                    <ToolCard call={result.body as Extract<StreamItem['body'], { kind: 'tool' }>} item={result} />
                </RootStoreProvider>
            )
        );
        await act(async () => container.querySelector<HTMLButtonElement>('[role=status] button')!.click());
        expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:retried');
        act(() => root.unmount());
        store.dispose();
    });

    it('shows a failure when the returned image cannot be decoded', async () => {
        const transport = new FixtureTransport();
        vi.spyOn(transport, 'getToolImage').mockResolvedValue(new Blob(['bad'], { type: 'image/png' }));
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:invalid');
        const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        const store = new RootStore(transport);
        const container = document.createElement('div');
        const root = createRoot(container);

        await act(async () =>
            root.render(
                <RootStoreProvider value={store}>
                    <ToolCard call={result.body as Extract<StreamItem['body'], { kind: 'tool' }>} item={result} />
                </RootStoreProvider>
            )
        );
        act(() => container.querySelector('img')!.dispatchEvent(new Event('error')));
        expect(container.querySelector('img')).toBeNull();
        expect(container.querySelector('[role=status]')).not.toBeNull();
        act(() => root.unmount());
        expect(revoke).toHaveBeenCalledWith('blob:invalid');
        store.dispose();
    });

    it('shows an empty image result and keeps it visible after the turn ends', async () => {
        const body = {
            ...(result.body as Extract<StreamItem['body'], { kind: 'tool' }>),
            images: [],
            state: 'done' as const,
        };
        const item = { ...result, body };
        const store = new RootStore(new FixtureTransport());
        const container = document.createElement('div');
        const root = createRoot(container);

        await act(async () =>
            root.render(
                <RootStoreProvider value={store}>
                    <ToolCard call={body} item={item} />
                </RootStoreProvider>
            )
        );
        expect(container.querySelector('[role=status]')?.textContent).toBe('No images returned');
        const user: StreamItem = { id: 'u', runId: 'run-1', seq: 1, at: 1, body: { kind: 'user', text: 'Draw' } };
        const answer: StreamItem = {
            id: 'a',
            runId: 'run-1',
            seq: 3,
            at: 3,
            body: { kind: 'assistant', text: 'Done', done: true },
        };
        expect(streamBlocks([user, item, answer], false)).toContainEqual({ kind: 'item', item });
        act(() => root.unmount());
        store.dispose();
    });

    it('keeps image results visible in finished turns and tool groups', () => {
        const user: StreamItem = { id: 'user', runId: 'run-1', seq: 1, at: 1, body: { kind: 'user', text: 'Draw' } };
        const other: StreamItem = {
            id: 'other',
            runId: 'run-1',
            seq: 3,
            at: 3,
            body: { kind: 'tool', toolCallId: 'other', name: 'Tool', input: {}, state: 'done' },
        };
        const answer: StreamItem = {
            id: 'answer',
            runId: 'run-1',
            seq: 4,
            at: 4,
            body: { kind: 'assistant', text: 'Done', done: true },
        };
        const blocks = streamBlocks([user, result, other, answer], false);

        expect(blocks).toContainEqual({ kind: 'item', item: result });
    });
});
