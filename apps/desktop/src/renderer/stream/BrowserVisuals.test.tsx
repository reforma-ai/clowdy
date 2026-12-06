// @vitest-environment happy-dom
import { runInAction } from 'mobx';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../daemon/fixtureTransport';
import { remoteEnvironments } from '../features/remote/remoteStore';
import { RootStore, RootStoreProvider } from '../stores';
import { StreamRow, WorkedRow } from './StreamRow';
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
    it('shows the model title of the running browser call while its group is collapsed', async () => {
        const calls: StreamItem[] = [
            {
                ...navigate,
                id: 'first',
                body: {
                    kind: 'tool',
                    name: 'browser',
                    toolCallId: 'first',
                    state: 'done',
                    input: { title: 'Open page' },
                },
            },
            {
                ...navigate,
                id: 'second',
                body: {
                    kind: 'tool',
                    name: 'browser',
                    toolCallId: 'second',
                    state: 'running',
                    input: { title: 'Fill the form' },
                },
            },
        ];
        const container = document.createElement('div');
        document.body.append(container);
        const root = createRoot(container);
        try {
            await act(async () => root.render(<ToolGroup items={calls} live />));
            expect(container.querySelector('[role="status"]')?.getAttribute('aria-label')).toBe('Fill the form');
        } finally {
            await act(async () => root.unmount());
            container.remove();
        }
    });

    it('keeps failed image captures in the browser group with the failure available when expanded', async () => {
        const first: StreamItem = {
            ...navigate,
            id: 'first',
            body: { kind: 'tool', name: 'browser', toolCallId: 'first', state: 'done', input: { title: 'First' } },
        };
        const second: StreamItem = {
            ...navigate,
            id: 'second',
            seq: 3,
            body: {
                kind: 'tool',
                name: 'browser',
                toolCallId: 'second',
                state: 'error',
                input: { title: 'Second' },
                imageError: 'Capture unavailable',
            },
        };
        const groups = streamBlocks([first, second], true);
        expect(groups).toMatchObject([{ kind: 'tools', items: [first, second] }]);
        const container = document.createElement('div');
        document.body.append(container);
        const root = createRoot(container);
        try {
            await act(async () => root.render(<ToolGroup items={[first, second]} />));
            await act(async () => container.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!.click());
            expect(container.textContent).toContain('Capture unavailable');
        } finally {
            await act(async () => root.unmount());
            container.remove();
        }
    });

    it('groups five titled browser calls with their captures in a finished turn', async () => {
        const user: StreamItem = {
            id: 'user',
            runId: 'run',
            seq: 1,
            at: 1,
            body: { kind: 'user', text: 'Use the site' },
        };
        const calls: StreamItem[] = Array.from({ length: 5 }, (_, index) => ({
            id: `call-${index}`,
            runId: 'run',
            seq: index + 2,
            at: index + 2,
            body: {
                kind: 'tool',
                name: 'browser',
                toolCallId: `call-${index}`,
                state: 'done',
                input: { title: `Step ${index + 1}`, code: '' },
                images: [{ id: `image-${index}`, mimeType: 'image/jpeg' }],
            },
        }));
        const answer: StreamItem = {
            id: 'answer',
            runId: 'run',
            seq: 7,
            at: 7,
            body: { kind: 'assistant', text: 'Done', done: true },
        };
        const worked = streamBlocks([user, ...calls, answer], false).find(block => block.kind === 'worked');
        if (!worked || worked.kind !== 'worked') throw new Error('Missing finished work');
        const transport = new FixtureTransport();
        vi.spyOn(transport, 'getToolImage').mockResolvedValue(new Blob(['image'], { type: 'image/jpeg' }));
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:browser');
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
        const store = new RootStore(transport);
        const container = document.createElement('div');
        document.body.append(container);
        const root = createRoot(container);
        try {
            await act(async () =>
                root.render(
                    <RootStoreProvider value={store}>
                        <WorkedRow block={worked} context={{ active: false }} />
                    </RootStoreProvider>
                )
            );
            await act(async () => container.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!.click());
            const group = [...container.querySelectorAll<HTMLButtonElement>('button')].find(button =>
                button.textContent?.includes('Used the browser')
            )!;
            expect(group.getAttribute('aria-expanded')).toBe('false');
            expect(container.querySelectorAll('[aria-label^="View action screenshot"]')).toHaveLength(0);
            await act(async () => group.click());
            for (let index = 1; index <= 5; index++) {
                expect(container.textContent?.match(new RegExp(`Step ${index}`, 'g'))).toHaveLength(1);
                const title = [...container.querySelectorAll('span')].find(
                    span => span.textContent === `Step ${index}`
                )!;
                expect(
                    title.closest('[data-state]')?.querySelectorAll('[aria-label^="View action screenshot"]')
                ).toHaveLength(1);
            }
        } finally {
            await act(async () => root.unmount());
            container.remove();
            store.dispose();
        }
    });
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
            const open = container.querySelector<HTMLButtonElement>('button[aria-label^="Open"]')!;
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

    it("draws the page the daemon's own browser call opened as a card with the title of the page", async () => {
        const item: StreamItem = {
            ...navigate,
            body: {
                kind: 'tool',
                toolCallId: 'own',
                name: 'browser',
                state: 'done',
                input: {
                    title: 'Open the docs',
                    code: 'await tab.goto("https://example.com/docs")',
                    url: 'https://example.com/docs',
                    pageTitle: 'Example docs',
                    operations: ['navigate', 'read'],
                },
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
            expect(container.querySelector('strong')?.textContent).toBe('Example docs');
            expect(container.textContent).toContain('example.com/docs');
            expect(container.querySelector('button[aria-label="Open Example docs"]')).not.toBeNull();
            expect(container.textContent).not.toContain('await tab.goto');
        } finally {
            await act(async () => root.unmount());
            container.remove();
            store.dispose();
        }
    });

    it('draws a browser call that opened no page as a line, with the code and the screenshot when it is opened', async () => {
        const item: StreamItem = {
            ...navigate,
            body: {
                kind: 'tool',
                toolCallId: 'click',
                name: 'browser',
                state: 'done',
                input: { title: 'Close the menu', code: 'await tab.click("#menu")', operations: ['click', 'read'] },
                images: [{ id: 'shot', mimeType: 'image/png' }],
            },
        };
        const transport = new FixtureTransport();
        vi.spyOn(transport, 'getToolImage').mockResolvedValue(new Blob(['image'], { type: 'image/png' }));
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:menu-screenshot');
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
            expect(container.textContent).toContain('Close the menu');
            expect(container.textContent).not.toContain('Open');
            expect(container.textContent).not.toContain('await tab.click');
            const disclosure = container.querySelector<HTMLButtonElement>('[aria-expanded="false"]')!;
            await act(async () => disclosure.click());
            expect(container.querySelector('pre')?.textContent).toBe('await tab.click("#menu")');
            expect(container.textContent).not.toContain('Input');
            expect(container.textContent).not.toContain('operations');
            expect(container.querySelectorAll('img').length).toBeGreaterThan(0);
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
            // The picture on the card is only a picture: the card is what is pressed.
            expect(container.querySelector('[aria-label="View action screenshot 1"]')).toBeNull();
            expect(container.querySelector('img')?.closest('button')).toBeNull();
            expect(fetch).toHaveBeenCalledOnce();
            const buttons = container.querySelectorAll<HTMLButtonElement>('button');
            // The title is the card's press and its one tab stop; the arrow is a button of its own that does the same.
            const [title, arrow, bare] = [...buttons].filter(button => !button.closest('[aria-label^="View"]'));
            expect(title.getAttribute('aria-label')).toBe('Open localhost');
            expect(arrow.tabIndex).toBe(-1);
            expect(arrow.textContent).toBe('Open in Browser');
            // The same press without its words, for a card too narrow to hold them (the stylesheet picks one).
            expect(bare.textContent).toBe('');
            expect(bare.tabIndex).toBe(-1);
            await act(async () => title.click());
            expect(command).toHaveBeenCalledTimes(1);
            expect(command).toHaveBeenLastCalledWith({ type: 'new', url: 'http://localhost:3000/dashboard' });
            expect(store.ui.forProject('project-1').sidePanelTab).toBe('browser');
            await act(async () => arrow.click());
            expect(command).toHaveBeenCalledTimes(2);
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
            // The first screenshot is the card's own picture, not a button; only the additional one opens a preview.
            expect(container.querySelectorAll('button[aria-label^="View action screenshot"]')).toHaveLength(1);
            expect(container.querySelectorAll('img')).toHaveLength(2);
            expect(container.textContent).toContain('One screenshot was unavailable');
            expect(fetch).toHaveBeenCalledTimes(2);
        } finally {
            await act(async () => root.unmount());
            container.remove();
            store.dispose();
        }
    });

    it('keeps an action screenshot on its own call when the group is expanded', async () => {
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
            expect(container.querySelector('[aria-label="View action screenshot 1"]')).toBeNull();
            const disclosure = container.querySelector<HTMLButtonElement>('[aria-expanded="false"]')!;
            await act(async () => disclosure.click());
            const thumbnail = container.querySelector<HTMLButtonElement>('[aria-label="View action screenshot 1"]');
            expect(thumbnail?.querySelector('img')?.getAttribute('src')).toBe('blob:group-screenshot');
            expect(fetch).toHaveBeenCalledTimes(1);
        } finally {
            await act(async () => root.unmount());
            container.remove();
            store.dispose();
        }
    });
});
