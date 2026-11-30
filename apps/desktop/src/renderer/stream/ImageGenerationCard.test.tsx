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
afterEach(() => vi.restoreAllMocks());

const item: StreamItem = {
    id: 'image-call',
    runId: 'run',
    seq: 2,
    at: 2,
    body: {
        kind: 'tool',
        toolCallId: 'call',
        name: 'Image generation',
        input: { id: 'exec-internal-id' },
        state: 'running',
    },
};

describe('image generation', () => {
    it('shows failure details without an empty disclosure', async () => {
        const body = {
            ...(item.body as Extract<StreamItem['body'], { kind: 'tool' }>),
            state: 'error' as const,
            error: 'Provider unavailable',
        };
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
        expect(container.querySelector('button')).toBeNull();
        expect(container.textContent).toContain('Provider unavailable');
        act(() => root.unmount());
        store.dispose();
    });

    it('shows the real provider revised prompt and expands its full text', async () => {
        const prompt =
            'A friendly cartoon swallow in flight with a forked tail, bold clean shapes, and a transparent background. '.repeat(
                3
            );
        const body = {
            ...(item.body as Extract<StreamItem['body'], { kind: 'tool' }>),
            state: 'done' as const,
            output: `Revised prompt: ${prompt}`,
        };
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
        const button = container.querySelector<HTMLButtonElement>('button')!;
        expect(container.textContent).toContain(prompt.trim());
        expect(container.textContent).not.toContain('exec-internal-id');
        expect(button.getAttribute('aria-expanded')).toBe('false');
        await act(async () => button.click());
        expect(button.getAttribute('aria-expanded')).toBe('true');
        expect(container.textContent).toContain(prompt.trim());
        act(() => root.unmount());
        store.dispose();
    });

    it('keeps a running generation visible alongside other calls without exposing its internal id', async () => {
        const previous: StreamItem = {
            id: 'other',
            runId: 'run',
            seq: 1,
            at: 1,
            body: { kind: 'tool', toolCallId: 'other', name: 'Read', input: {}, state: 'done' },
        };
        expect(streamBlocks([previous, item], true)).toContainEqual({ kind: 'item', item });
        const store = new RootStore(new FixtureTransport());
        const container = document.createElement('div');
        const root = createRoot(container);
        await act(async () =>
            root.render(
                <RootStoreProvider value={store}>
                    <ToolCard call={item.body as Extract<StreamItem['body'], { kind: 'tool' }>} item={item} />
                </RootStoreProvider>
            )
        );
        expect(container.textContent).toContain('Generating image');
        expect(container.textContent).not.toContain('exec-internal-id');
        act(() => root.unmount());
        store.dispose();
    });

    it('shows a generated image as an accessible preview in a completed turn', async () => {
        const body = {
            ...(item.body as Extract<StreamItem['body'], { kind: 'tool' }>),
            state: 'done' as const,
            images: [{ id: 'image', mimeType: 'image/png' as const }],
        };
        const completed = { ...item, body };
        const answer: StreamItem = {
            id: 'answer',
            runId: 'run',
            seq: 3,
            at: 3,
            body: { kind: 'assistant', text: 'Done', done: true },
        };
        expect(streamBlocks([completed, answer], false)).toContainEqual({ kind: 'item', item: completed });
        const transport = new FixtureTransport();
        vi.spyOn(transport, 'getToolImage').mockResolvedValue(new Blob(['png'], { type: 'image/png' }));
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:image');
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        const store = new RootStore(transport);
        const container = document.createElement('div');
        document.body.appendChild(container);
        const root = createRoot(container);
        await act(async () =>
            root.render(
                <RootStoreProvider value={store}>
                    <ToolCard call={body} item={completed} />
                </RootStoreProvider>
            )
        );
        expect(container.querySelector('button[aria-label="View generated image 1"] img')?.getAttribute('src')).toBe(
            'blob:image'
        );
        await act(async () =>
            container.querySelector<HTMLButtonElement>('button[aria-label="View generated image 1"]')!.click()
        );
        expect(document.querySelector('[role="dialog"] img')?.getAttribute('src')).toBe('blob:image');
        act(() => root.unmount());
        container.remove();
        store.dispose();
    });

    it('retries a thumbnail that could not be loaded', async () => {
        const body = {
            ...(item.body as Extract<StreamItem['body'], { kind: 'tool' }>),
            state: 'done' as const,
            images: [{ id: 'image', mimeType: 'image/png' as const }],
        };
        const transport = new FixtureTransport();
        vi.spyOn(transport, 'getToolImage')
            .mockRejectedValueOnce(new Error('unavailable'))
            .mockResolvedValueOnce(new Blob(['png'], { type: 'image/png' }));
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:image');
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        const store = new RootStore(transport);
        const container = document.createElement('div');
        const root = createRoot(container);
        await act(async () =>
            root.render(
                <RootStoreProvider value={store}>
                    <ToolCard call={body} item={item} />
                </RootStoreProvider>
            )
        );
        await act(async () =>
            container.querySelector<HTMLButtonElement>('button[aria-label="Retry image 1"]')!.click()
        );
        expect(container.querySelector('button[aria-label="View generated image 1"] img')?.getAttribute('src')).toBe(
            'blob:image'
        );
        act(() => root.unmount());
        store.dispose();
    });
});
