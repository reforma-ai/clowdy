// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../stores';
import { ImageAttachmentsContext, StreamLinksContext } from './StreamLinks';
import { StreamView } from './StreamView';
import { groupToolRuns, streamBlocks } from './turns';
import { ViewedImages } from './ViewedImages';

import type { StreamItem } from '@clowdy/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const view = (
    seq: number,
    name: string,
    path: string,
    images?: { id: string; mimeType: 'image/png' }[]
): StreamItem => ({
    id: `i-${seq}`,
    runId: 'run',
    seq,
    at: seq,
    body: { kind: 'tool', toolCallId: `t-${seq}`, name, input: { path }, state: 'done', ...(images && { images }) },
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

function decodeImages() {
    vi.stubGlobal(
        'Image',
        class {
            onload?: () => void;
            set src(_value: string) {
                queueMicrotask(() => this.onload?.());
            }
        }
    );
}

describe('viewed image calls', () => {
    it('folds viewed images into finished work, in one group with the actions between them, in order', () => {
        const user: StreamItem = { id: 'user', runId: 'run', seq: 0, at: 0, body: { kind: 'user', text: 'Look' } };
        const first = view(1, 'view_image', '/a.png');
        const second = view(2, 'Read', '/b.png', [{ id: 'image', mimeType: 'image/png' }]);
        const command = view(3, 'Bash', '/tmp/run');
        const last = view(4, 'view_image', '/c.png');
        const answer: StreamItem = {
            id: 'answer',
            runId: 'run',
            seq: 5,
            at: 5,
            body: { kind: 'assistant', text: 'Done', done: true },
        };
        const blocks = streamBlocks([user, first, second, command, last, answer], false);
        expect(blocks.map(block => block.kind)).toEqual(['item', 'worked', 'item']);
        const work = blocks[1];
        if (work.kind !== 'worked') throw new Error('Expected folded work');
        expect(groupToolRuns(work.items.map(item => ({ kind: 'item', item })))).toMatchObject([
            { kind: 'tools', items: [first, second, command, last] },
        ]);
    });

    it('draws a look at an image, and the thought after it, inside the group of the commands before', async () => {
        const store = new RootStore(new FixtureTransport());
        const container = document.createElement('div');
        const root = createRoot(container);
        const items: StreamItem[] = [
            { id: 'user', runId: 'run', seq: 0, at: 0, body: { kind: 'user', text: 'Build it' } },
            view(1, 'Bash', '/tmp/run'),
            view(2, 'view_image', '/a.png'),
            {
                id: 'thought',
                runId: 'run',
                seq: 3,
                at: 3,
                body: { kind: 'reasoning', text: 'Looks fine.', done: true, durationMs: 2000 },
            },
            { id: 'answer', runId: 'run', seq: 4, at: 4, body: { kind: 'assistant', text: 'Built', done: false } },
        ];
        const button = (label: string) =>
            [...container.querySelectorAll('button')].find(entry => entry.textContent === label);

        await act(async () =>
            root.render(
                <RootStoreProvider value={store}>
                    <StreamView items={items} active />
                </RootStoreProvider>
            )
        );

        expect(button('Ran 1 command, viewed 1 image')?.getAttribute('aria-expanded')).toBe('false');
        expect(container.textContent).not.toContain('Viewed image');
        expect(container.textContent).not.toContain('Thought 2s');

        await act(async () => button('Ran 1 command, viewed 1 image')!.click());

        expect(container.textContent).toContain('Viewed image');
        expect(container.textContent).toContain('Thought 2s');
        act(() => root.unmount());
        store.dispose();
    });

    it('shows image phases only inside the finished work fold', async () => {
        const store = new RootStore(new FixtureTransport());
        const container = document.createElement('div');
        const root = createRoot(container);
        const user: StreamItem = { id: 'user', runId: 'run', seq: 0, at: 0, body: { kind: 'user', text: 'Look' } };
        const image = view(1, 'view_image', '/a.png');
        const answer: StreamItem = {
            id: 'answer',
            runId: 'run',
            seq: 2,
            at: 2,
            body: { kind: 'assistant', text: 'Done', done: true },
        };
        await act(async () =>
            root.render(
                <RootStoreProvider value={store}>
                    <StreamView items={[user, image, answer]} />
                </RootStoreProvider>
            )
        );
        expect(container.textContent).not.toContain('Viewed image');
        await act(async () =>
            [...container.querySelectorAll('button')]
                .find(button => button.textContent?.startsWith('Worked for'))!
                .click()
        );
        expect(container.textContent).toContain('Viewed image');
        act(() => root.unmount());
        store.dispose();
    });

    it('keeps failed and empty image reads in the finished work fold', () => {
        const user: StreamItem = { id: 'user', runId: 'run', seq: 0, at: 0, body: { kind: 'user', text: 'Look' } };
        const empty = view(1, 'Read', '/without-extension', []);
        const failed = view(2, 'view_image', '/missing.png');
        if (failed.body.kind !== 'tool') throw new Error('Expected a tool');
        failed.body.state = 'error';
        failed.body.error = 'File missing';
        const answer: StreamItem = {
            id: 'answer',
            runId: 'run',
            seq: 3,
            at: 3,
            body: { kind: 'assistant', text: 'Could not read it', done: true },
        };
        const blocks = streamBlocks([user, empty, failed, answer], false);
        expect(blocks.map(block => block.kind)).toEqual(['item', 'worked', 'item']);
        expect(blocks[1]).toMatchObject({ items: [empty, failed] });
    });

    it('shows a failed image view after the finished work is opened', async () => {
        const store = new RootStore(new FixtureTransport());
        const container = document.createElement('div');
        const root = createRoot(container);
        const user: StreamItem = { id: 'user', runId: 'run', seq: 0, at: 0, body: { kind: 'user', text: 'Look' } };
        const failed = view(1, 'view_image', '/missing.png');
        if (failed.body.kind !== 'tool') throw new Error('Expected a tool');
        failed.body.state = 'error';
        const answer: StreamItem = {
            id: 'answer',
            runId: 'run',
            seq: 2,
            at: 2,
            body: { kind: 'assistant', text: 'Failed', done: true },
        };
        await act(async () =>
            root.render(
                <RootStoreProvider value={store}>
                    <StreamView items={[user, failed, answer]} />
                </RootStoreProvider>
            )
        );
        expect(container.textContent).not.toContain('1 failed');
        await act(async () =>
            [...container.querySelectorAll('button')]
                .find(button => button.textContent?.startsWith('Worked for'))!
                .click()
        );
        expect(container.textContent).toContain('1 failed');
        act(() => root.unmount());
        store.dispose();
    });

    it('does not join image views across an intervening question', () => {
        const user: StreamItem = { id: 'user', runId: 'run', seq: 0, at: 0, body: { kind: 'user', text: 'Look' } };
        const first = view(1, 'view_image', '/a.png');
        const question: StreamItem = {
            id: 'q',
            runId: 'run',
            seq: 2,
            at: 2,
            body: { kind: 'question', questionId: 'q', title: 'Continue?', options: [] },
        };
        const second = view(3, 'view_image', '/b.png');
        const answer: StreamItem = {
            id: 'answer',
            runId: 'run',
            seq: 4,
            at: 4,
            body: { kind: 'assistant', text: 'Done', done: true },
        };
        const blocks = streamBlocks([user, first, question, second, answer], false);
        expect(blocks.map(block => (block.kind === 'item' ? block.item.body.kind : block.kind))).toEqual([
            'user',
            'worked',
            'question',
            'assistant',
        ]);
        const work = blocks[1];
        if (work.kind !== 'worked') throw new Error('Expected folded work');
        expect(groupToolRuns(work.items.map(item => ({ kind: 'item', item })))).toMatchObject([
            { kind: 'imageViews', items: [first] },
            { kind: 'imageViews', items: [second] },
        ]);
    });

    it('keeps a thought between image phases inside the work fold', () => {
        const user: StreamItem = { id: 'user', runId: 'run', seq: 0, at: 0, body: { kind: 'user', text: 'Look' } };
        const first = view(1, 'view_image', '/a.png');
        const thought: StreamItem = {
            id: 'thought',
            runId: 'run',
            seq: 2,
            at: 2,
            body: { kind: 'reasoning', text: 'Checking details', done: true },
        };
        const second = view(3, 'view_image', '/b.png');
        const answer: StreamItem = {
            id: 'answer',
            runId: 'run',
            seq: 4,
            at: 4,
            body: { kind: 'assistant', text: 'Done', done: true },
        };
        const work = streamBlocks([user, first, thought, second, answer], false)[1];
        if (work.kind !== 'worked') throw new Error('Expected folded work');
        expect(groupToolRuns(work.items.map(item => ({ kind: 'item', item })))).toMatchObject([
            { kind: 'imageViews', items: [first] },
            { kind: 'item', item: thought },
            { kind: 'imageViews', items: [second] },
        ]);
    });

    it('leaves viewed images visible in the latest active turn', () => {
        const user: StreamItem = { id: 'user', runId: 'run', seq: 0, at: 0, body: { kind: 'user', text: 'Look' } };
        const image = view(1, 'view_image', '/a.png');
        expect(streamBlocks([user, image], true)).toMatchObject([
            { kind: 'item', item: user },
            { kind: 'imageViews', items: [image] },
        ]);
    });

    it('groups adjacent views from different tools as one phase when nothing else is called', () => {
        const first = view(1, 'view_image', '/attachments/att_a/a.png');
        const second = view(2, 'Read', '/tmp/b.png', [{ id: 'image', mimeType: 'image/png' }]);
        const blocks = streamBlocks([first, second], true);
        expect(blocks.map(block => block.kind)).toEqual(['imageViews']);
        expect(blocks[0]).toMatchObject({ items: [first, second] });
    });

    it('takes the views and the thought around them into the group of the calls they follow', () => {
        const edit = view(1, 'Edit', '/tmp/a.ts');
        const command = view(2, 'Bash', '/tmp/run');
        const image = view(3, 'view_image', '/tmp/c.png');
        const thought: StreamItem = {
            id: 'thought',
            runId: 'run',
            seq: 4,
            at: 4,
            body: { kind: 'reasoning', text: 'Looks right', done: true, durationMs: 2000 },
        };
        const blocks = streamBlocks([edit, command, image, thought], true);

        expect(blocks).toMatchObject([{ kind: 'tools', items: [edit, command, image, thought] }]);
    });

    it('keeps a view alone as its phase, and groups it with one other call: a group is for two calls or more', () => {
        const image = view(1, 'view_image', '/tmp/c.png');
        const command = view(2, 'Bash', '/tmp/run');
        const said: StreamItem = {
            id: 'said',
            runId: 'run',
            seq: 3,
            at: 3,
            body: { kind: 'assistant', text: 'Next', done: true },
        };

        expect(streamBlocks([image, said, command], true).map(block => block.kind)).toEqual([
            'imageViews',
            'item',
            'item',
        ]);
        expect(streamBlocks([image, command], true).map(block => block.kind)).toEqual(['tools']);
    });

    it('keeps a failed image read without an image filename in the image phase', () => {
        const item = view(1, 'Read', '/tmp/without-extension');
        if (item.body.kind !== 'tool') throw new Error('Expected a tool');
        item.body.imageError = 'Image unavailable';

        expect(streamBlocks([item], true).map(block => block.kind)).toEqual(['imageViews']);
    });

    it('keeps an empty image result without an image filename in the image phase', () => {
        const item = view(1, 'Read', '/tmp/without-extension', []);
        expect(streamBlocks([item], true).map(block => block.kind)).toEqual(['imageViews']);
    });

    it('shows stored results and matching chat attachments together', async () => {
        decodeImages();
        const transport = new FixtureTransport();
        vi.spyOn(transport, 'getToolImage').mockResolvedValue(new Blob(['result'], { type: 'image/png' }));
        vi.spyOn(URL, 'createObjectURL').mockReturnValueOnce('blob:first').mockReturnValueOnce('blob:second');
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        const file = { id: 'att_a', name: 'a.png', mediaType: 'image/png', size: 10 };
        const getAttachment = vi.fn(async () => new Blob([new Uint8Array(4 * 1024 * 1024 + 1)]));
        const store = new RootStore(transport);
        const container = document.createElement('div');
        const root = createRoot(container);
        const items = [
            view(1, 'view_image', '/attachments/att_a/a.png'),
            view(2, 'Read', '/b.png', [{ id: 'image', mimeType: 'image/png' }]),
        ];

        await act(async () =>
            root.render(
                <RootStoreProvider value={store}>
                    <StreamLinksContext value={{ attachmentBlob: getAttachment }}>
                        <ImageAttachmentsContext value={[file]}>
                            <ViewedImages items={items} />
                        </ImageAttachmentsContext>
                    </StreamLinksContext>
                </RootStoreProvider>
            )
        );
        await act(async () => container.querySelector<HTMLButtonElement>('button')!.click());
        expect(container.querySelectorAll('img')).toHaveLength(2);
        await act(async () => container.querySelectorAll<HTMLButtonElement>('button[aria-label^="View "]')[0]!.click());
        expect(document.body.querySelectorAll('[data-slot="lightbox-thumb"]')).toHaveLength(2);
        await act(async () =>
            document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
        );
        expect(document.body.querySelectorAll('[data-slot="lightbox-thumb"]')[1]?.getAttribute('aria-current')).toBe(
            'true'
        );
        expect(getAttachment).toHaveBeenCalledWith(file, expect.any(AbortSignal));
        expect(container.textContent).not.toContain('Details');
        expect(container.textContent).not.toContain('/attachments/');
        expect(container.textContent).not.toContain('Reading file');
        act(() => root.unmount());
        store.dispose();
    });

    it('shows returned images without displaying preview errors or raw output', async () => {
        decodeImages();
        const transport = new FixtureTransport();
        vi.spyOn(transport, 'getToolImage').mockResolvedValue(new Blob(['result'], { type: 'image/png' }));
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:image');
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        const item = view(1, 'Read', '/b.png', [{ id: 'image', mimeType: 'image/png' }]);
        if (item.body.kind !== 'tool') throw new Error('Expected a tool');
        item.body.imageError = 'Some image results could not be displayed at /tmp/private.png';
        item.body.output = 'Raw output for /tmp/private.png';
        const store = new RootStore(transport);
        const container = document.createElement('div');
        const root = createRoot(container);
        await act(async () =>
            root.render(
                <RootStoreProvider value={store}>
                    <ViewedImages items={[item]} />
                </RootStoreProvider>
            )
        );
        await act(async () => container.querySelector<HTMLButtonElement>('button')!.click());
        expect(container.querySelectorAll('img')).toHaveLength(1);
        expect(container.textContent).not.toContain("Some images couldn't be displayed");
        expect(container.textContent).not.toContain('/tmp/private.png');
        expect(container.textContent).not.toContain('Raw output');
        act(() => root.unmount());
        store.dispose();
    });

    it('does not load a path while the view call is still running', async () => {
        const item = view(1, 'view_image', '/a.png');
        if (item.body.kind !== 'tool') throw new Error('Expected a tool');
        item.body.state = 'running';
        const read = vi.fn(async () => new Blob(['image']));
        const store = new RootStore(new FixtureTransport());
        const container = document.createElement('div');
        const root = createRoot(container);
        await act(async () =>
            root.render(
                <RootStoreProvider value={store}>
                    <StreamLinksContext value={{ imagePathBlob: read }}>
                        <ViewedImages items={[item]} />
                    </StreamLinksContext>
                </RootStoreProvider>
            )
        );
        expect(container.textContent).toContain('Viewing image');
        expect(container.querySelector('button')).toBeNull();
        expect(read).not.toHaveBeenCalled();
        act(() => root.unmount());
        store.dispose();
    });

    it('does not match an attachment with a different name', async () => {
        const attachmentBlob = vi.fn(async () => new Blob(['image']));
        const imagePathBlob = vi.fn(async () => {
            throw new Error('missing');
        });
        const store = new RootStore(new FixtureTransport());
        const container = document.createElement('div');
        const root = createRoot(container);
        const file = { id: 'att_a', name: 'original.png', mediaType: 'image/png', size: 1 };
        await act(async () =>
            root.render(
                <RootStoreProvider value={store}>
                    <StreamLinksContext value={{ attachmentBlob, imagePathBlob }}>
                        <ImageAttachmentsContext value={[file]}>
                            <ViewedImages items={[view(1, 'view_image', '/attachments/att_a/other.png')]} />
                        </ImageAttachmentsContext>
                    </StreamLinksContext>
                </RootStoreProvider>
            )
        );
        expect(attachmentBlob).not.toHaveBeenCalled();
        expect(imagePathBlob).toHaveBeenCalled();
        expect(container.textContent).toContain('Viewed image');
        expect(container.textContent).not.toContain('Image preview unavailable');
        expect(container.querySelector('button')).toBeNull();
        act(() => root.unmount());
        store.dispose();
    });

    it('offers only available previews when some images cannot be loaded', async () => {
        decodeImages();
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:image');
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        const imagePathBlob = vi.fn(async (path: string) => {
            if (path.includes('missing')) throw new Error('missing');
            return new Blob(['image']);
        });
        const store = new RootStore(new FixtureTransport());
        const container = document.createElement('div');
        const root = createRoot(container);
        await act(async () =>
            root.render(
                <RootStoreProvider value={store}>
                    <StreamLinksContext value={{ imagePathBlob }}>
                        <ViewedImages
                            items={[view(1, 'view_image', '/missing.png'), view(2, 'view_image', '/ok.png')]}
                        />
                    </StreamLinksContext>
                </RootStoreProvider>
            )
        );
        expect(container.textContent).toContain('Viewed 2 images');
        await act(async () => container.querySelector<HTMLButtonElement>('button')!.click());
        expect(container.querySelectorAll('img')).toHaveLength(1);
        expect(container.textContent).not.toContain('unavailable');
        act(() => root.unmount());
        store.dispose();
    });

    it('does not offer a disclosure when an image cannot be decoded', async () => {
        vi.stubGlobal(
            'Image',
            class {
                onerror?: () => void;
                set src(_value: string) {
                    queueMicrotask(() => this.onerror?.());
                }
            }
        );
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:invalid');
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        const store = new RootStore(new FixtureTransport());
        const container = document.createElement('div');
        const root = createRoot(container);
        await act(async () =>
            root.render(
                <RootStoreProvider value={store}>
                    <StreamLinksContext value={{ imagePathBlob: async () => new Blob(['invalid']) }}>
                        <ViewedImages items={[view(1, 'view_image', '/invalid.png')]} />
                    </StreamLinksContext>
                </RootStoreProvider>
            )
        );
        expect(container.textContent).toContain('Viewed image');
        expect(container.querySelector('button')).toBeNull();
        expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:invalid');
        act(() => root.unmount());
        store.dispose();
    });

    it('shows returned images from running and failed calls', async () => {
        decodeImages();
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:image');
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        const transport = new FixtureTransport();
        vi.spyOn(transport, 'getToolImage').mockResolvedValue(new Blob(['image'], { type: 'image/png' }));
        const running = view(1, 'Read', '/one.png', [{ id: 'one', mimeType: 'image/png' }]);
        const failed = view(2, 'Read', '/two.png', [{ id: 'two', mimeType: 'image/png' }]);
        if (running.body.kind !== 'tool' || failed.body.kind !== 'tool') throw new Error('Expected tools');
        running.body.state = 'running';
        failed.body.state = 'error';
        const store = new RootStore(transport);
        const container = document.createElement('div');
        const root = createRoot(container);
        await act(async () =>
            root.render(
                <RootStoreProvider value={store}>
                    <ViewedImages items={[running, failed]} />
                </RootStoreProvider>
            )
        );
        expect(container.textContent).toContain('Viewing 2 images, 1 failed');
        await act(async () => container.querySelector<HTMLButtonElement>('button')!.click());
        expect(container.querySelectorAll('img')).toHaveLength(2);
        expect(container.querySelector('button[title]')).toBeNull();
        act(() => root.unmount());
        store.dispose();
    });

    it('keeps the group open without reloading old previews when another image arrives', async () => {
        decodeImages();
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:image');
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        let resolveSecond!: (blob: Blob) => void;
        const imagePathBlob = vi.fn((path: string) =>
            path.includes('second')
                ? new Promise<Blob>(resolve => {
                      resolveSecond = resolve;
                  })
                : Promise.resolve(new Blob(['image']))
        );
        const store = new RootStore(new FixtureTransport());
        const container = document.createElement('div');
        const root = createRoot(container);
        const first = view(1, 'view_image', '/first.png');
        const second = view(2, 'view_image', '/second.png');
        const draw = (items: StreamItem[]) => (
            <RootStoreProvider value={store}>
                <StreamLinksContext value={{ imagePathBlob }}>
                    <ViewedImages items={items} />
                </StreamLinksContext>
            </RootStoreProvider>
        );
        await act(async () => root.render(draw([first])));
        await act(async () => container.querySelector<HTMLButtonElement>('button')!.click());
        expect(container.querySelectorAll('img')).toHaveLength(1);
        await act(async () => root.render(draw([first, second])));
        expect(container.querySelectorAll('img')).toHaveLength(1);
        await act(async () => resolveSecond(new Blob(['image'])));
        expect(container.querySelectorAll('img')).toHaveLength(2);
        expect(imagePathBlob).toHaveBeenCalledTimes(2);
        act(() => root.unmount());
        store.dispose();
    });

    it('keeps an open lightbox alive and defers blob revocation when another tool groups it away', async () => {
        decodeImages();
        const origCreate = Modal.create.bind(Modal);
        vi.spyOn(Modal, 'create').mockImplementation(options => origCreate({ ...options, animate: false }));
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:viewed-1');
        const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        const imagePathBlob = vi.fn(async () => new Blob(['image']));
        const store = new RootStore(new FixtureTransport());
        const container = document.createElement('div');
        document.body.appendChild(container);
        const root = createRoot(container);
        const user: StreamItem = { id: 'user', runId: 'run', seq: 0, at: 0, body: { kind: 'user', text: 'Look' } };
        const img = view(1, 'view_image', '/shot.png');
        const bash = view(2, 'Bash', '/tmp/run');

        try {
            await act(async () =>
                root.render(
                    <RootStoreProvider value={store}>
                        <StreamView items={[user, img]} active links={{ imagePathBlob }} />
                    </RootStoreProvider>
                )
            );
            await act(async () => container.querySelector<HTMLButtonElement>('button')!.click());
            await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label^="View "]')!.click());
            await act(async () => new Promise(resolve => setTimeout(resolve, 20)));

            expect(document.body.querySelector('[data-status] img')?.getAttribute('src')).toBe('blob:viewed-1');

            // Another tool call arrives and collapses ViewedImages into ToolGroup.
            await act(async () =>
                root.render(
                    <RootStoreProvider value={store}>
                        <StreamView items={[user, img, bash]} active links={{ imagePathBlob }} />
                    </RootStoreProvider>
                )
            );

            expect(document.body.querySelector('[data-status] img')?.getAttribute('src')).toBe('blob:viewed-1');
            expect(revoke).not.toHaveBeenCalledWith('blob:viewed-1');

            await act(async () => {
                for (const modal of [...Modal.opened]) await modal.close(false, { restoreFocus: false });
            });

            expect(revoke).toHaveBeenCalledWith('blob:viewed-1');
        } finally {
            await act(async () => {
                for (const modal of [...Modal.opened]) await modal.close(false, { restoreFocus: false });
                root.unmount();
            });
            container.remove();
            store.dispose();
        }
    });
});
