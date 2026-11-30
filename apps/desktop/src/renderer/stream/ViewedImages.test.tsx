// @vitest-environment happy-dom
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

afterEach(() => vi.restoreAllMocks());

describe('viewed image calls', () => {
    it('folds viewed images into finished work while keeping intervening actions in order', () => {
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
            { kind: 'imageViews', items: [first, second] },
            { kind: 'item', item: command },
            { kind: 'imageViews', items: [last] },
        ]);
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
            body: { kind: 'question', questionId: 'q', text: 'Continue?', options: [] },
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

    it('groups adjacent views from different tools and keeps other calls separate', () => {
        const first = view(1, 'view_image', '/attachments/att_a/a.png');
        const second = view(2, 'Read', '/tmp/b.png', [{ id: 'image', mimeType: 'image/png' }]);
        const command = view(3, 'Bash', '/tmp/run');
        const last = view(4, 'view_image', '/tmp/c.png');
        const blocks = streamBlocks([first, second, command, last], true);
        expect(blocks.map(block => block.kind)).toEqual(['imageViews', 'item', 'imageViews']);
        expect(blocks[0]).toMatchObject({ items: [first, second] });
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
        const transport = new FixtureTransport();
        vi.spyOn(transport, 'getToolImage').mockResolvedValue(new Blob(['result'], { type: 'image/png' }));
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:image');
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
        expect(getAttachment).toHaveBeenCalledWith(file);
        expect(container.textContent).not.toContain('Details');
        expect(container.textContent).not.toContain('/attachments/');
        expect(container.textContent).not.toContain('Reading file');
        act(() => root.unmount());
        store.dispose();
    });

    it('shows failures alongside returned images', async () => {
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
        expect(container.textContent).toContain('1 failed');
        await act(async () => container.querySelector<HTMLButtonElement>('button')!.click());
        expect(container.querySelectorAll('img')).toHaveLength(1);
        expect(container.textContent).toContain("Some images couldn't be displayed");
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
        await act(async () => container.querySelector<HTMLButtonElement>('button')!.click());
        expect(container.textContent).toContain('Viewing image');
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
        await act(async () => container.querySelector<HTMLButtonElement>('button')!.click());
        expect(attachmentBlob).not.toHaveBeenCalled();
        expect(container.textContent).toContain('Image preview unavailable');
        act(() => root.unmount());
        store.dispose();
    });
});
