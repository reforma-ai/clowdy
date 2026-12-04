import { afterAll, afterEach, expect, test } from 'bun:test';
import { ROUTES } from '@clowdy/protocol';

import { recordBrowserAction } from '../src/runs/browser-history';
import { cleanTempDirs, startHarness, waitFor } from './helpers';

import type { Chat, StreamItem } from '@clowdy/protocol';
import type { Harness } from './helpers';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aNsAAAAASUVORK5CYII=';
const harnesses: Harness[] = [];
afterEach(async () => Promise.all(harnesses.splice(0).map(h => h.stop())));
afterAll(cleanTempDirs);

async function setup() {
    const h = await startHarness();
    harnesses.push(h);
    const project = h.openRepo();
    const first = (h.ok('chat.create', { projectId: project.id }) as { chat: Chat }).chat;
    const second = (h.ok('chat.create', { projectId: project.id }) as { chat: Chat }).chat;
    const runId = (h.ok('chat.send', { chatId: first.id, text: 'first' }) as { runId: string }).runId;
    const otherRunId = (h.ok('chat.send', { chatId: second.id, text: 'second' }) as { runId: string }).runId;
    await waitFor(() => h.run(runId).status === 'succeeded' && h.run(otherRunId).status === 'succeeded', 'turns');
    return { h, runId, otherRunId };
}

test('browser action capture belongs to its originating run and action', async () => {
    const { h, runId, otherRunId } = await setup();
    let publishedCapture = false;
    const unsubscribe = h.store.subscribe(events => {
        for (const event of events) {
            if (event.data.type !== 'stream.item') continue;
            const item = event.data.item;
            if (item.body.kind !== 'tool' || item.body.toolCallId !== 'browser-action-1') continue;
            const image = item.body.images?.[0];
            if (image) {
                const row = h.store.db
                    .query('SELECT data FROM tool_images WHERE item_id = ? AND image_id = ?')
                    .get(item.id, image.id);
                publishedCapture = !!row;
            }
        }
    });
    const item = recordBrowserAction(h.store, {
        runId,
        actionId: 'browser-action-1',
        name: 'browser_navigate',
        input: { url: 'https://example.test/form' },
        output: 'Loaded',
        screenshot: { mimeType: 'image/png', data: png },
    });
    unsubscribe();
    if (item.body.kind !== 'tool' || !item.body.images?.[0]) throw new Error('Missing capture');
    const imageId = item.body.images[0].id;
    const response = await h.fetch(ROUTES.toolImage(runId, item.id, imageId));
    const other = await h.fetch(ROUTES.toolImage(otherRunId, item.id, imageId));
    const items = (await (await h.fetch(ROUTES.runItems(runId))).json()) as StreamItem[];
    expect({
        capturePublishedAtomically: publishedCapture,
        action: items.find(row => row.id === item.id)?.body,
        image: Buffer.from(await response.arrayBuffer()).toString('base64'),
        wrongRun: other.status,
        leakedBytes: JSON.stringify(h.events()).includes(png),
    }).toEqual({
        capturePublishedAtomically: true,
        action: {
            kind: 'tool',
            toolCallId: 'browser-action-1',
            name: 'browser_navigate',
            input: { url: 'https://example.test/form' },
            state: 'done',
            output: 'Loaded',
            images: [{ id: imageId, mimeType: 'image/png' }],
        },
        image: png,
        wrongRun: 404,
        leakedBytes: false,
    });
});

test.each([
    ['malformed', 'not base64'],
    ['oversized', 'A'.repeat(5_592_408)],
    [
        'dimensions',
        (() => {
            const image = Buffer.from(png, 'base64');
            image.writeUInt32BE(9000, 16);
            return image.toString('base64');
        })(),
    ],
])('rejects a %s capture without publishing an action', async (_label, data) => {
    const { h, runId } = await setup();
    const before = await (await h.fetch(ROUTES.runItems(runId))).text();
    const cursor = h.store.headCursor();
    expect(() =>
        recordBrowserAction(h.store, {
            runId,
            actionId: 'bad-action',
            name: 'browser_screenshot',
            input: {},
            screenshot: { mimeType: 'image/png', data },
        })
    ).toThrow();
    expect([await (await h.fetch(ROUTES.runItems(runId))).text(), h.store.headCursor()]).toEqual([before, cursor]);
});

test('rejects an action for a missing run without publishing it', async () => {
    const { h } = await setup();
    const cursor = h.store.headCursor();
    expect(() =>
        recordBrowserAction(h.store, {
            runId: 'missing-run',
            actionId: 'missing-run-action',
            name: 'browser_screenshot',
            input: {},
            screenshot: { mimeType: 'image/png', data: png },
        })
    ).toThrow();
    expect(h.store.headCursor()).toBe(cursor);
});

test('rolls back the action and capture when the transaction fails', async () => {
    const { h, runId } = await setup();
    const before = await (await h.fetch(ROUTES.runItems(runId))).text();
    const cursor = h.store.headCursor();
    h.store.beforeCommit = () => {
        throw new Error('Commit failed');
    };
    try {
        expect(() =>
            recordBrowserAction(h.store, {
                runId,
                actionId: 'rolled-back-action',
                name: 'browser_screenshot',
                input: {},
                screenshot: { mimeType: 'image/png', data: png },
            })
        ).toThrow();
    } finally {
        h.store.beforeCommit = () => undefined;
    }
    expect([
        await (await h.fetch(ROUTES.runItems(runId))).text(),
        h.store.headCursor(),
        h.store.db.query('SELECT count(*) AS n FROM tool_images').get(),
    ]).toEqual([before, cursor, { n: 0 }]);
});
