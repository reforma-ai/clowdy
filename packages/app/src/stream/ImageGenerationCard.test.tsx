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

    it('opens a gallery of generated images in a completed turn', async () => {
        const body = {
            ...(item.body as Extract<StreamItem['body'], { kind: 'tool' }>),
            state: 'done' as const,
            images: [
                { id: 'image', mimeType: 'image/png' as const },
                { id: 'image2', mimeType: 'image/png' as const },
            ],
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
        vi.spyOn(URL, 'createObjectURL').mockReturnValueOnce('blob:image').mockReturnValueOnce('blob:image2');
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
        expect(document.querySelectorAll('[data-slot="lightbox-thumb"]')).toHaveLength(2);
        await act(async () =>
            document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
        );
        expect(document.querySelectorAll('[data-slot="lightbox-thumb"]')[1]?.getAttribute('aria-current')).toBe('true');
        act(() => root.unmount());
        container.remove();
        store.dispose();
    });

    it('updates an open gallery as generated images load and are replaced', async () => {
        const body = {
            ...(item.body as Extract<StreamItem['body'], { kind: 'tool' }>),
            state: 'done' as const,
            images: [
                { id: 'image', mimeType: 'image/png' as const },
                { id: 'image2', mimeType: 'image/png' as const },
            ],
        };
        let resolveSecond!: (blob: Blob) => void;
        const second = new Promise<Blob>(resolve => {
            resolveSecond = resolve;
        });
        const transport = new FixtureTransport();
        vi.spyOn(transport, 'getToolImage').mockImplementation(
            async (_run: string, _item: string, id: string, signal?: AbortSignal) =>
                id === 'image'
                    ? new Blob(['first'], { type: 'image/png' })
                    : id === 'image2'
                      ? second
                      : new Promise<Blob>((_resolve, reject) => {
                            signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
                        })
        );
        vi.spyOn(URL, 'createObjectURL').mockReturnValueOnce('blob:first').mockReturnValueOnce('blob:second');
        const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        const store = new RootStore(transport);
        const container = document.createElement('div');
        document.body.appendChild(container);
        const root = createRoot(container);
        const draw = (next: typeof body) =>
            root.render(
                <RootStoreProvider value={store}>
                    <ToolCard call={next} item={item} />
                </RootStoreProvider>
            );
        await act(async () => draw(body));
        await act(async () =>
            container.querySelector<HTMLButtonElement>('button[aria-label="View generated image 1"]')!.click()
        );
        expect(document.querySelectorAll('[data-slot="lightbox-thumb"]')).toHaveLength(0);

        await act(async () => resolveSecond(new Blob(['second'], { type: 'image/png' })));
        expect(document.querySelectorAll('[data-slot="lightbox-thumb"]')).toHaveLength(2);

        await act(async () => draw({ ...body, images: [body.images[0]!, { id: 'image3', mimeType: 'image/png' }] }));
        expect(document.querySelectorAll('[data-slot="lightbox-thumb"]')).toHaveLength(0);
        expect(revoke).toHaveBeenCalledWith('blob:second');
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

    it('shows provider name, fallback note, and running variant count, while keeping native cards without a provider clean', async () => {
        const store = new RootStore(new FixtureTransport());
        const container = document.createElement('div');
        const root = createRoot(container);

        await act(async () =>
            root.render(
                <RootStoreProvider value={store}>
                    <ToolCard
                        call={{
                            kind: 'tool',
                            toolCallId: 'running-4',
                            name: 'image_generation',
                            input: { prompt: 'Badges', count: 4, provider: 'codex', providerName: 'Codex' },
                            state: 'running',
                        }}
                        item={item}
                    />
                </RootStoreProvider>
            )
        );
        expect(container.textContent).toContain('Generating 4 images');
        expect(container.textContent).toContain('Codex');
        expect(container.textContent).not.toContain('Instead of');

        await act(async () =>
            root.render(
                <RootStoreProvider value={store}>
                    <ToolCard
                        call={{
                            kind: 'tool',
                            toolCallId: 'fallback-1',
                            name: 'image_generation',
                            input: {
                                prompt: 'Diagram',
                                count: 1,
                                provider: 'antigravity',
                                providerName: 'Antigravity',
                                fallbackFrom: 'Codex',
                            },
                            state: 'done',
                            images: [{ id: 'fixture-gen-1', mimeType: 'image/png' }],
                        }}
                        item={item}
                    />
                </RootStoreProvider>
            )
        );
        expect(container.textContent).toContain('Generated image');
        expect(container.textContent).toContain('Antigravity');
        expect(container.textContent).toContain('Instead of Codex');

        await act(async () =>
            root.render(
                <RootStoreProvider value={store}>
                    <ToolCard
                        call={{
                            kind: 'tool',
                            toolCallId: 'native-codex',
                            name: 'image_generation',
                            input: { prompt: 'Swallow' },
                            state: 'done',
                            images: [
                                { id: 'a', mimeType: 'image/png' },
                                { id: 'b', mimeType: 'image/png' },
                            ],
                        }}
                        item={item}
                    />
                </RootStoreProvider>
            )
        );
        expect(container.textContent).toContain('Generated 2 images');
        expect(container.textContent).not.toContain('Instead of');

        act(() => root.unmount());
        store.dispose();
    });
});
