import { afterAll, afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
    BROWSER_ACTION_TYPES,
    BROWSER_CONTRACT_VERSION,
    defaultAutopilotPolicy,
    preferencesFromAutopilotPolicy,
    ROUTES,
} from '@clowdy/protocol';

import { BrowserBroker } from '../src/browser/broker';
import { listItems } from '../src/db/items';
import { ToolLedger } from '../src/engine/acp/mapper-core';
import { resultImage } from '../src/engine/tool-result';
import { beginBrowserCall, finishBrowserCall, recordBrowserAction } from '../src/runs/browser-history';
import { browserTools } from '../src/runs/browser-tools';
import { cleanTempDirs, GateEngine, gateEngines, startHarness, waitFor } from './helpers';

import type { Chat, StreamItem } from '@clowdy/protocol';
import type { BrowserConnection } from '../src/browser/broker';
import type { Harness } from './helpers';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aNsAAAAASUVORK5CYII=';
const harnesses: Harness[] = [];
afterEach(async () => Promise.all(harnesses.splice(0).map(h => h.stop())));
afterAll(cleanTempDirs);

async function setup() {
    const h = await startHarness();
    harnesses.push(h);
    const project = h.openRepo();
    h.ok('project.update', {
        projectId: project.id,
        settings: {
            autopilotProfiles: {
                safe: { ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')), grill: false },
            },
        },
    });
    const first = (h.ok('chat.create', { projectId: project.id, mode: 'autopilot' }) as { chat: Chat }).chat;
    const second = (h.ok('chat.create', { projectId: project.id, mode: 'autopilot' }) as { chat: Chat }).chat;
    const runId = (h.ok('chat.send', { chatId: first.id, text: 'first' }) as { runId: string }).runId;
    const otherRunId = (h.ok('chat.send', { chatId: second.id, text: 'second' }) as { runId: string }).runId;
    await waitFor(() => h.run(runId).status === 'succeeded' && h.run(otherRunId).status === 'succeeded', 'turns');
    return { h, runId, otherRunId };
}

async function setupActive() {
    const h = await startHarness({}, { engines: gateEngines(new GateEngine()) });
    harnesses.push(h);
    const project = h.openRepo();
    const first = h.ok('chat.create', { projectId: project.id, mode: 'default' }).chat as Chat;
    const second = h.ok('chat.create', { projectId: project.id, mode: 'default' }).chat as Chat;
    const runId = h.ok('chat.send', { chatId: first.id, text: 'first' }).runId as string;
    const otherRunId = h.ok('chat.send', { chatId: second.id, text: 'second' }).runId as string;
    await waitFor(() => h.run(runId).status === 'running' && h.run(otherRunId).status === 'running', 'turns');
    return { h, runId, otherRunId };
}

test('a browser call rejected by input validation remains visible before dispatch', async () => {
    const { h, runId } = await setupActive();
    const tool = browserTools(new BrowserBroker(), h.run(runId), h.daemon.services.runs, h.store)[0]!;
    const ledger = new ToolLedger(['browser'], ['browser']);
    expect(
        ledger.apply({ toolCallId: 'provider-call', title: 'mcp.clowdy.browser', status: 'pending' })
    ).toBeUndefined();
    const error = await tool.execute({ code: 'return 1' }, new AbortController().signal).then(
        () => '',
        reason => (reason instanceof Error ? reason.message : '')
    );
    expect(error).toContain('Invalid input for browser');
    expect(
        listItems(h.store.db, runId, 0).filter(row => row.body.kind === 'tool' && row.body.name === 'browser')
    ).toHaveLength(0);
    expect(ledger.apply({ toolCallId: 'provider-call', status: 'failed', rawOutput: error })).toMatchObject({
        name: 'browser',
        state: 'error',
        error,
    });
});

test('a browser script that needs no page settles its one call row', async () => {
    const { h, runId } = await setupActive();
    const run = h.run(runId);
    const tool = browserTools(new BrowserBroker(), run, h.daemon.services.runs, h.store)[0]!;
    expect(tool.description).toContain('tab.goto(');
    expect(tool.description).toContain('tab.attachSelected()');
    const result = await tool.execute({ title: 'Check', code: 'return "finished"' }, new AbortController().signal);
    const next = await tool.execute({ title: 'Check again', code: 'return "again"' }, new AbortController().signal);
    const rows = (await (await h.fetch(ROUTES.runItems(runId))).json()) as StreamItem[];
    const browser = rows.filter(row => row.body.kind === 'tool' && row.body.name === 'browser');
    expect(browser).toHaveLength(2);
    expect(result).toContain('finished');
    expect(result).toContain('Browser JavaScript:');
    expect(next).toBe('again');
    expect(browser[0]!.body).toMatchObject({ state: 'done', input: { title: 'Check' } });
    expect(browser[0]!.body).not.toHaveProperty('output');
});

test('a computer call records its title, code and result', async () => {
    const { h, runId } = await setupActive();
    const broker = new BrowserBroker();
    const tool = browserTools(broker, h.run(runId), h.daemon.services.runs, h.store)[1]!;
    await tool.execute({ title: 'Compute', code: '6 * 7' }, new AbortController().signal);
    const row = listItems(h.store.db, runId, 0).find(item => item.body.kind === 'tool' && item.body.name === 'browser');
    expect(row?.body).toMatchObject({
        state: 'done',
        input: { title: 'Compute', code: '6 * 7' },
        output: expect.stringContaining('42'),
    });
    broker.stop();
});

test.each([true, false])('a browser call records a thumbnail with requested screenshot: %s', async requested => {
    const { h, runId } = await setupActive();
    const broker = new BrowserBroker(30_000, h.store);
    const jpeg = readFileSync(new URL('./fixtures/tool-image-dimensions.jpg', import.meta.url)).toString('base64');
    const actions: string[] = [];
    const connection: BrowserConnection = {
        send(message) {
            if (message.type !== 'action') return;
            actions.push(message.action.type);
            const result =
                message.action.type === 'context'
                    ? {
                          generation: '00000000-0000-4000-8000-000000000001',
                          top: {
                              kind: 'site',
                              origin: 'http://127.0.0.1',
                              generation: '00000000-0000-4000-8000-000000000002',
                          },
                          frames: [],
                          complete: false,
                      }
                    : {
                          url: 'http://127.0.0.1/',
                          title: 'Fixture',
                          generation: 1,
                          ...(message.action.type === 'screenshot' && {
                              image: { mimeType: 'image/png', data: png },
                              uiImage: { mimeType: 'image/jpeg', data: jpeg },
                          }),
                      };
            queueMicrotask(() => broker.reply(connection, message.leaseId, message.actionId, result));
        },
        close() {},
    };
    broker.connect(connection);
    broker.hello(connection, { type: 'hello', version: BROWSER_CONTRACT_VERSION, actions: [...BROWSER_ACTION_TYPES] });
    const tool = browserTools(broker, h.run(runId), h.daemon.services.runs, h.store)[0]!;
    const result = await tool.execute(
        { title: 'Capture', code: `await tab.goto("http://127.0.0.1/"); ${requested ? 'await tab.screenshot()' : ''}` },
        new AbortController().signal
    );
    expect(resultImage(result)).toEqual(requested ? { mimeType: 'image/png', data: png } : undefined);
    const rows = listItems(h.store.db, runId, 0).filter(row => row.body.kind === 'tool' && row.body.name === 'browser');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.body).toMatchObject({
        state: 'done',
        input: { title: 'Capture' },
        images: [{ mimeType: 'image/jpeg' }],
    });
    const body = rows[0]!.body;
    if (body.kind !== 'tool' || !body.images?.[0]) throw new Error('Missing thumbnail');
    const imageResponse = await h.fetch(ROUTES.toolImage(runId, rows[0]!.id, body.images[0].id));
    expect(Buffer.from(await imageResponse.arrayBuffer()).toString('base64')).toBe(jpeg);
    const calls = actions.length;
    await tool.execute({ title: 'No page action', code: 'return "done"' }, new AbortController().signal);
    expect(actions).toHaveLength(calls);
    broker.disconnect(connection);
});

test('cancelling an automatic thumbnail leaves no capture in the call row', async () => {
    const { h, runId } = await setupActive();
    const broker = new BrowserBroker(30_000, h.store);
    let capturing = false;
    const connection: BrowserConnection = {
        send(message) {
            if (message.type !== 'action') return;
            if (message.action.type === 'screenshot') {
                capturing = true;
                return;
            }
            const result =
                message.action.type === 'context'
                    ? {
                          generation: '00000000-0000-4000-8000-000000000001',
                          top: {
                              kind: 'site',
                              origin: 'http://127.0.0.1',
                              generation: '00000000-0000-4000-8000-000000000002',
                          },
                          frames: [],
                          complete: false,
                      }
                    : { url: 'http://127.0.0.1/', title: 'Fixture', generation: 1 };
            queueMicrotask(() => broker.reply(connection, message.leaseId, message.actionId, result));
        },
        close() {},
    };
    broker.connect(connection);
    broker.hello(connection, { type: 'hello', version: BROWSER_CONTRACT_VERSION, actions: [...BROWSER_ACTION_TYPES] });
    const tool = browserTools(broker, h.run(runId), h.daemon.services.runs, h.store)[0]!;
    const controller = new AbortController();
    const result = tool.execute({ title: 'Open', code: 'await tab.goto("http://127.0.0.1/")' }, controller.signal);
    await waitFor(() => capturing, 'automatic thumbnail');
    controller.abort();
    await expect(result).rejects.toThrow();
    const rows = listItems(h.store.db, runId, 0).filter(row => row.body.kind === 'tool' && row.body.name === 'browser');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.body).toMatchObject({ state: 'error' });
    expect(rows[0]!.body).not.toHaveProperty('images');
    broker.disconnect(connection);
});

test('a thumbnail from a newly reached site is withheld when approval is denied', async () => {
    const { h, runId } = await setupActive();
    const broker = new BrowserBroker(30_000, h.store);
    const connection: BrowserConnection = {
        send(message) {
            if (message.type !== 'action') return;
            const result =
                message.action.type === 'context'
                    ? {
                          generation: '00000000-0000-4000-8000-000000000001',
                          top: {
                              kind: 'site',
                              origin: 'http://127.0.0.1',
                              generation: '00000000-0000-4000-8000-000000000002',
                          },
                          frames: [],
                          complete: false,
                      }
                    : {
                          url:
                              message.action.type === 'screenshot' ? 'https://other.test/private' : 'http://127.0.0.1/',
                          title: 'Fixture',
                          generation: 1,
                          ...(message.action.type === 'screenshot' && { image: { mimeType: 'image/png', data: png } }),
                      };
            queueMicrotask(() => broker.reply(connection, message.leaseId, message.actionId, result));
        },
        close() {},
    };
    broker.connect(connection);
    broker.hello(connection, { type: 'hello', version: BROWSER_CONTRACT_VERSION, actions: [...BROWSER_ACTION_TYPES] });
    const tool = browserTools(broker, h.run(runId), h.daemon.services.runs, h.store)[0]!;
    const result = tool.execute(
        { title: 'Open', code: 'await tab.goto("http://127.0.0.1/")' },
        new AbortController().signal
    );
    const approvals = () =>
        listItems(h.store.db, runId, 0).filter(item => item.body.kind === 'approval' && item.body.state === 'open');
    await waitFor(() => approvals().length > 0, 'site approval');
    const approval = approvals()[0];
    if (!approval || approval.body.kind !== 'approval') throw new Error('Missing approval');
    expect(approval.body.subject).toEqual({ kind: 'site', origin: 'https://other.test' });
    h.daemon.services.runs.decide(runId, approval.body.approvalId, 'reject');
    await expect(result).rejects.toThrow('Site access was denied');
    const rows = listItems(h.store.db, runId, 0).filter(row => row.body.kind === 'tool' && row.body.name === 'browser');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.body).toMatchObject({ state: 'error' });
    expect(rows[0]!.body).not.toHaveProperty('images');
    broker.disconnect(connection);
});

test.each(['refused', 'cancelled'] as const)(
    'a browser tool call settles its single row without page content when %s',
    async outcome => {
        const { h, runId } = await setupActive();
        const run = h.run(runId);
        const broker = new BrowserBroker(30_000, h.store);
        const connection: BrowserConnection = {
            send(message) {
                if (message.type !== 'action') return;
                if (message.action.type !== 'context') {
                    queueMicrotask(() =>
                        broker.reply(connection, message.leaseId, message.actionId, {
                            url: 'https://b.test/private',
                            title: 'PRIVATE TITLE',
                            generation: 1,
                            text: 'PRIVATE TEXT',
                            uiImage: { mimeType: 'image/png', data: png },
                        })
                    );
                }
            },
            close() {},
        };
        broker.connect(connection);
        broker.hello(connection, {
            type: 'hello',
            version: BROWSER_CONTRACT_VERSION,
            actions: [...BROWSER_ACTION_TYPES],
        });
        const tool = browserTools(broker, run, h.daemon.services.runs, h.store)[0]!;
        const controller = new AbortController();
        const pending = tool.execute(
            { title: 'Open page', code: 'await tab.goto("http://127.0.0.1/")' },
            controller.signal
        );
        const approvals = () =>
            listItems(h.store.db, runId, 0).filter(item => item.body.kind === 'approval' && item.body.state === 'open');
        await waitFor(() => approvals().length > 0, 'site approval');
        const pendingApproval = approvals()[0];
        const running = (await (await h.fetch(ROUTES.runItems(runId))).json()) as StreamItem[];
        const active = running.filter(row => row.body.kind === 'tool' && row.body.name === 'browser');
        expect(active).toHaveLength(1);
        expect(active[0]!.body).toMatchObject({ state: 'running' });
        if (outcome === 'cancelled') controller.abort();
        else {
            if (!pendingApproval || pendingApproval.body.kind !== 'approval') throw new Error('Missing approval');
            h.daemon.services.runs.decide(runId, pendingApproval.body.approvalId, 'reject');
        }
        await expect(pending).rejects.toThrow();
        const rows = (await (await h.fetch(ROUTES.runItems(runId))).json()) as StreamItem[];
        const browser = rows.filter(row => row.body.kind === 'tool' && row.body.name === 'browser');
        expect(browser).toHaveLength(1);
        expect(browser[0]!.body).toMatchObject({ state: 'error', input: { title: 'Open page' } });
        expect(JSON.stringify(browser)).not.toContain('PRIVATE');
        expect(JSON.stringify(browser)).not.toContain(png);
        broker.disconnect(connection);
    }
);

test('a browser call updates one row and publishes its approved JPEG atomically', async () => {
    const { h, runId, otherRunId } = await setupActive();
    const started = beginBrowserCall(h.store, runId, 'Inspect the form');
    expect(started.body).toMatchObject({
        kind: 'tool',
        name: 'browser',
        state: 'running',
        input: { title: 'Inspect the form' },
    });
    const data = readFileSync(new URL('./fixtures/tool-image-dimensions.jpg', import.meta.url)).toString('base64');
    let imagePresentAtEvent = false;
    const unsubscribe = h.store.subscribe(events => {
        for (const event of events) {
            if (event.data.type !== 'stream.item' || event.data.item.id !== started.id) continue;
            const body = event.data.item.body;
            if (body.kind === 'tool' && body.images?.[0])
                imagePresentAtEvent = !!h.store.db
                    .query('SELECT data FROM tool_images WHERE item_id = ? AND image_id = ?')
                    .get(started.id, body.images[0].id);
        }
    });
    const settled = finishBrowserCall(h.store, started, {
        state: 'done',
        output: 'Done',
        navigationUrl: 'https://example.test/',
        pageTitle: '  Example\n page ',
        tabId: '3f2b9c1e-0d4a-4c5e-9b1a-2f6e7d8c9a0b',
        operations: ['navigate', 'click'],
        screenshot: { mimeType: 'image/jpeg', data },
    });
    unsubscribe();
    if (settled.body.kind !== 'tool' || !settled.body.images?.[0]) throw new Error('Missing capture');
    const image = settled.body.images[0];
    const rows = (await (await h.fetch(ROUTES.runItems(runId))).json()) as StreamItem[];
    expect(rows.filter(row => row.id === started.id)).toEqual([settled]);
    expect(imagePresentAtEvent).toBe(true);
    expect(settled.body).toMatchObject({
        state: 'done',
        input: {
            title: 'Inspect the form',
            url: 'https://example.test/',
            pageTitle: 'Example page',
            tabId: '3f2b9c1e-0d4a-4c5e-9b1a-2f6e7d8c9a0b',
            operations: ['navigate', 'click'],
        },
        images: [{ mimeType: 'image/jpeg' }],
    });
    expect(
        Buffer.from(await (await h.fetch(ROUTES.toolImage(runId, settled.id, image.id))).arrayBuffer()).toString(
            'base64'
        )
    ).toBe(data);
    expect((await h.fetch(ROUTES.toolImage(otherRunId, settled.id, image.id))).status).toBe(404);
    expect(() => finishBrowserCall(h.store, started, { state: 'error', reason: 'denied' })).toThrow();
});

test('denial settles without content or navigation metadata', async () => {
    const { h, runId } = await setupActive();
    const started = beginBrowserCall(h.store, runId, 'Open a site');
    const settled = finishBrowserCall(h.store, started, { state: 'error', reason: 'denied' });
    expect(settled.body).toMatchObject({
        state: 'error',
        input: { title: 'Open a site' },
        error: 'Site access was denied',
    });
    expect(settled.body).not.toHaveProperty('images');
    expect(settled.body).not.toHaveProperty('output');
});

test('a failed settlement rolls back both the row and its image and may be retried', async () => {
    const { h, runId } = await setupActive();
    const started = beginBrowserCall(h.store, runId, 'Inspect');
    const data = readFileSync(new URL('./fixtures/tool-image-dimensions.jpg', import.meta.url)).toString('base64');
    const result = { state: 'done' as const, screenshot: { mimeType: 'image/jpeg' as const, data } };
    h.store.beforeCommit = () => {
        throw new Error('Commit failed');
    };
    try {
        expect(() => finishBrowserCall(h.store, started, result)).toThrow();
    } finally {
        h.store.beforeCommit = () => undefined;
    }
    const rows = (await (await h.fetch(ROUTES.runItems(runId))).json()) as StreamItem[];
    expect(rows.find(row => row.id === started.id)).toEqual(started);
    expect(h.store.db.query('SELECT count(*) AS n FROM tool_images WHERE item_id = ?').get(started.id)).toEqual({
        n: 0,
    });
    expect(finishBrowserCall(h.store, started, result).body).toMatchObject({
        state: 'done',
        images: [{ mimeType: 'image/jpeg' }],
    });
});

test('rejects malformed navigation metadata and a handle from another run', async () => {
    const { h, runId, otherRunId } = await setupActive();
    const started = beginBrowserCall(h.store, runId, 'Inspect');
    expect(() =>
        finishBrowserCall(h.store, started, { state: 'done', navigationUrl: 'https://user:secret@example.test/' })
    ).toThrow();
    expect(() => finishBrowserCall(h.store, { ...started, runId: otherRunId }, { state: 'done' })).toThrow();
    const rows = (await (await h.fetch(ROUTES.runItems(runId))).json()) as StreamItem[];
    expect(rows.find(row => row.id === started.id)).toEqual(started);
});

test('a late successful result cannot publish after a run has stopped', async () => {
    const { h, runId } = await setupActive();
    const started = beginBrowserCall(h.store, runId, 'Inspect');
    h.daemon.services.runs.setStatus(runId, 'cancelled', { reason: 'Cancelled' });
    expect(() => finishBrowserCall(h.store, started, { state: 'done', output: 'Late page content' })).toThrow();
    const rows = (await (await h.fetch(ROUTES.runItems(runId))).json()) as StreamItem[];
    expect(JSON.stringify(rows)).not.toContain('Late page content');
    expect(finishBrowserCall(h.store, started, { state: 'error', reason: 'cancelled' }).body).toMatchObject({
        state: 'error',
    });
    expect(() => beginBrowserCall(h.store, runId, 'Too late')).toThrow();
});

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

test('computer_js calls keep computer surface and partial operations on error, and switch to browser when browser is used', async () => {
    const { h, runId } = await setupActive();
    const failedApp = beginBrowserCall(h.store, runId, 'Click Calculator', 'await calc.click(1)', 'computer');
    expect(failedApp.body).toMatchObject({
        state: 'running',
        input: { title: 'Click Calculator', code: 'await calc.click(1)', surface: 'computer' },
    });
    const settledFailed = finishBrowserCall(h.store, failedApp, {
        state: 'error',
        reason: 'failed',
        surface: 'computer',
        operations: ['app'],
    });
    expect(settledFailed.body).toMatchObject({
        state: 'error',
        error: 'Computer action failed',
        input: {
            title: 'Click Calculator',
            code: 'await calc.click(1)',
            surface: 'computer',
            operations: ['app'],
        },
    });

    const usedBrowser = beginBrowserCall(h.store, runId, 'Open tab', 'await cua.createBrowserTab("iab")', 'computer');
    const settledBrowser = finishBrowserCall(h.store, usedBrowser, {
        state: 'done',
        surface: 'browser',
        operations: ['navigate'],
    });
    expect(settledBrowser.body).toMatchObject({
        state: 'done',
        input: { title: 'Open tab', code: 'await cua.createBrowserTab("iab")', operations: ['navigate'] },
    });
    expect((settledBrowser.body as { input: Record<string, unknown> }).input).not.toHaveProperty('surface');
});
