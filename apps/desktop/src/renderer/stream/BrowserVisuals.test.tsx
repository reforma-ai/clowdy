// @vitest-environment happy-dom
import { runInAction } from 'mobx';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../daemon/fixtureTransport';
import { remoteEnvironments } from '../features/remote/remoteStore';
import { RootStore, RootStoreProvider } from '../stores';
import { StreamRow } from './StreamRow';
import { ToolCard } from './ToolCard';
import { ToolGroup } from './ToolGroup';
import { streamBlocks } from './turns';

import type { StreamItem } from '@clowdy/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const navigate: StreamItem = {
    id: 'navigate',
    runId: 'run',
    seq: 2,
    at: 2,
    body: {
        kind: 'tool',
        toolCallId: 'one',
        name: 'mcp__playwright__browser_navigate',
        state: 'done',
        input: { url: 'http://localhost:3000/dashboard' },
        images: [{ id: 'shot', mimeType: 'image/png' }],
    },
};

afterEach(() => {
    vi.restoreAllMocks();
    delete (window as unknown as { desktop?: unknown }).desktop;
    runInAction(() => {
        remoteEnvironments.state = undefined;
    });
});

describe('browser activity in chat', () => {
    it('does not open the desktop loopback for a page on a remote server', async () => {
        const command = vi.fn();
        Object.defineProperty(window, 'desktop', { configurable: true, value: { browser: { command } } });
        runInAction(() => {
            remoteEnvironments.state = { activeId: 'server', environments: [], status: { state: 'idle' } };
        });
        const store = new RootStore(new FixtureTransport());
        runInAction(() => {
            store.selectedProjectId = 'project-1';
        });
        const container = document.createElement('div');
        document.body.append(container);
        const root = createRoot(container);
        try {
            await act(async () =>
                root.render(
                    <RootStoreProvider value={store}>
                        <StreamRow item={navigate} context={{ active: false }} />
                    </RootStoreProvider>
                )
            );
            const open = [...container.querySelectorAll('button')].find(button => button.textContent === 'Open')!;
            expect(open.disabled).toBe(true);
            expect(container.textContent).toContain('Local address on the remote server');
            await act(async () => open.click());
            expect(command).not.toHaveBeenCalled();
        } finally {
            await act(async () => root.unmount());
            container.remove();
            store.dispose();
        }
    });
    it('keeps a successful navigation without a screenshot as an honest site card', async () => {
        const item: StreamItem = {
            ...navigate,
            body: {
                kind: 'tool',
                toolCallId: 'one',
                name: 'mcp__playwright__browser_navigate',
                state: 'done',
                input: { url: 'http://localhost:3000/dashboard' },
            },
        };
        const store = new RootStore(new FixtureTransport());
        const container = document.createElement('div');
        document.body.append(container);
        const root = createRoot(container);
        try {
            await act(async () =>
                root.render(
                    <RootStoreProvider value={store}>
                        <StreamRow item={item} context={{ active: false }} />
                    </RootStoreProvider>
                )
            );
            expect(container.textContent).toContain('localhost');
            expect(container.querySelector('img')).toBeNull();
        } finally {
            await act(async () => root.unmount());
            container.remove();
            store.dispose();
        }
    });

    it('keeps a site card in finished history and opens the same address in the browser panel', async () => {
        const user: StreamItem = {
            id: 'u',
            runId: 'run',
            seq: 1,
            at: 1,
            body: { kind: 'user', text: 'Open the site' },
        };
        const answer: StreamItem = {
            id: 'a',
            runId: 'run',
            seq: 3,
            at: 3,
            body: { kind: 'assistant', text: 'Done', done: true },
        };
        expect(streamBlocks([user, navigate, answer], false)).toContainEqual({ kind: 'item', item: navigate });
        const command = vi.fn().mockResolvedValue({ tabs: [], selectedId: null });
        Object.defineProperty(window, 'desktop', { configurable: true, value: { browser: { command } } });
        const transport = new FixtureTransport();
        const fetch = vi.spyOn(transport, 'getToolImage').mockResolvedValue(new Blob(['image'], { type: 'image/png' }));
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:site-screenshot');
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
        const store = new RootStore(transport);
        runInAction(() => {
            store.selectedProjectId = 'project-1';
        });
        const container = document.createElement('div');
        document.body.append(container);
        const root = createRoot(container);
        try {
            await act(async () =>
                root.render(
                    <RootStoreProvider value={store}>
                        <StreamRow item={navigate} context={{ active: false }} />
                    </RootStoreProvider>
                )
            );
            expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:site-screenshot');
            const thumbnail = container.querySelector<HTMLButtonElement>('[aria-label="View action screenshot 1"]')!;
            await act(async () => {
                thumbnail.focus();
                await new Promise(resolve => setTimeout(resolve, 350));
            });
            expect(document.querySelector('[role="tooltip"] img')?.getAttribute('src')).toBe('blob:site-screenshot');
            expect(fetch).toHaveBeenCalledOnce();
            const button = [...container.querySelectorAll('button')].find(element => element.textContent === 'Open')!;
            await act(async () => button.click());
            expect(command).toHaveBeenCalledWith({ type: 'new', url: 'http://localhost:3000/dashboard' });
            expect(store.ui.forProject('project-1').sidePanelTab).toBe('browser');
        } finally {
            await act(async () => root.unmount());
            container.remove();
            store.dispose();
        }
    });

    it('shows a screenshot control for a computer action and supports keyboard focus', async () => {
        const item: StreamItem = {
            ...navigate,
            id: 'click',
            body: {
                kind: 'tool',
                toolCallId: 'click',
                name: 'mcp__computer__click',
                state: 'done',
                input: {},
                images: [{ id: 'shot', mimeType: 'image/png' }],
            },
        };
        if (item.body.kind !== 'tool') throw new Error('Fixture');
        const transport = new FixtureTransport();
        vi.spyOn(transport, 'getToolImage').mockResolvedValue(new Blob(['image'], { type: 'image/png' }));
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:action-screenshot');
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
        const store = new RootStore(transport);
        const container = document.createElement('div');
        document.body.append(container);
        const root = createRoot(container);
        try {
            await act(async () =>
                root.render(
                    <RootStoreProvider value={store}>
                        <ToolCard call={item.body as Extract<StreamItem['body'], { kind: 'tool' }>} item={item} />
                    </RootStoreProvider>
                )
            );
            const button = container.querySelector<HTMLButtonElement>('[aria-label="View action screenshot 1"]')!;
            expect(button.querySelector('img')?.getAttribute('src')).toBe('blob:action-screenshot');
            await act(async () => {
                button.focus();
                await new Promise(resolve => setTimeout(resolve, 350));
            });
            expect(document.querySelector('[role="tooltip"] img')?.getAttribute('src')).toBe('blob:action-screenshot');
        } finally {
            await act(async () => root.unmount());
            container.remove();
            store.dispose();
        }
    });

    it('preserves navigation image errors and additional screenshots', async () => {
        const item: StreamItem = {
            ...navigate,
            body: {
                kind: 'tool',
                toolCallId: 'one',
                name: 'mcp__playwright__browser_navigate',
                state: 'done',
                input: { url: 'http://localhost:3000/' },
                images: [
                    { id: 'first', mimeType: 'image/png' },
                    { id: 'second', mimeType: 'image/png' },
                ],
                imageError: 'One screenshot was unavailable',
            },
        };
        const transport = new FixtureTransport();
        const fetch = vi.spyOn(transport, 'getToolImage').mockResolvedValue(new Blob(['image'], { type: 'image/png' }));
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:site-screenshot');
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
        const store = new RootStore(transport);
        const container = document.createElement('div');
        document.body.append(container);
        const root = createRoot(container);
        try {
            await act(async () =>
                root.render(
                    <RootStoreProvider value={store}>
                        <StreamRow item={item} context={{ active: false }} />
                    </RootStoreProvider>
                )
            );
            expect(container.querySelectorAll('button[aria-label^="View action screenshot"]')).toHaveLength(2);
            expect(container.textContent).toContain('One screenshot was unavailable');
            expect(fetch).toHaveBeenCalledTimes(2);
        } finally {
            await act(async () => root.unmount());
            container.remove();
            store.dispose();
        }
    });

    it('keeps action screenshots on the collapsed group and fetches them only once when expanded', async () => {
        const first: StreamItem = {
            ...navigate,
            id: 'click',
            body: {
                kind: 'tool',
                toolCallId: 'click',
                name: 'mcp__computer__click',
                state: 'done',
                input: {},
                images: [{ id: 'shot', mimeType: 'image/png' }],
            },
        };
        const second: StreamItem = {
            ...navigate,
            id: 'wait',
            seq: 3,
            body: { kind: 'tool', toolCallId: 'wait', name: 'mcp__computer__wait', state: 'done', input: {} },
        };
        const user: StreamItem = {
            id: 'u',
            runId: 'run',
            seq: 1,
            at: 1,
            body: { kind: 'user', text: 'Open the site' },
        };
        const answer: StreamItem = {
            id: 'a',
            runId: 'run',
            seq: 4,
            at: 4,
            body: { kind: 'assistant', text: 'Done', done: true },
        };
        const group = streamBlocks([user, first, second, answer], false).find(block => block.kind === 'tools');
        expect(group).toMatchObject({ kind: 'tools', items: [first, second] });
        const transport = new FixtureTransport();
        const fetch = vi.spyOn(transport, 'getToolImage').mockResolvedValue(new Blob(['image'], { type: 'image/png' }));
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:group-screenshot');
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
        const store = new RootStore(transport);
        const container = document.createElement('div');
        document.body.append(container);
        const root = createRoot(container);
        try {
            await act(async () =>
                root.render(
                    <RootStoreProvider value={store}>
                        <ToolGroup items={[first, second]} />
                    </RootStoreProvider>
                )
            );
            const thumbnail = container.querySelector<HTMLButtonElement>('[aria-label="View action screenshot 1"]');
            expect(thumbnail?.querySelector('img')?.getAttribute('src')).toBe('blob:group-screenshot');
            const disclosure = container.querySelector<HTMLButtonElement>('[aria-expanded="false"]')!;
            await act(async () => disclosure.click());
            expect(fetch).toHaveBeenCalledTimes(1);
        } finally {
            await act(async () => root.unmount());
            container.remove();
            store.dispose();
        }
    });
});
