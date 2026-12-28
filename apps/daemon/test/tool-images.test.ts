import { afterAll, afterEach, expect, test } from 'bun:test';
import { ROUTES } from '@clowdy/protocol';

import { chatImageOutputs } from '../src/domain/chatOutputs';
import { cleanTempDirs, restartHarness, ScriptEngine, scriptEngines, startHarness, waitFor } from './helpers';

import type { Chat, StreamItem } from '@clowdy/protocol';
import type { Harness } from './helpers';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aNsAAAAASUVORK5CYII=';
const harnesses: Harness[] = [];
afterEach(async () => Promise.all(harnesses.splice(0).map(h => h.stop())));
afterAll(cleanTempDirs);

test('image references survive stream reads and forks without storing bytes in events', async () => {
    const engine = new ScriptEngine(async function* () {
        yield { type: 'session', sessionId: 'session' };
        yield {
            type: 'tool',
            toolCallId: 'call',
            name: 'imageGeneration',
            input: {},
            state: 'done',
            images: [{ mimeType: 'image/png', data: png }],
        };
        yield { type: 'text', delta: 'finished', done: false };
        yield { type: 'text', delta: '', done: true, messageId: 'answer' };
        yield { type: 'done' };
    });
    engine.canFork = true;
    let h = await startHarness({}, { engines: scriptEngines(engine) });
    harnesses.push(h);
    const project = h.openRepo();
    const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'fake' }) as { chat: Chat };
    const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'image' }) as { runId: string };
    await waitFor(() => h.run(runId).status === 'succeeded', 'image turn');
    const items = (await (await h.fetch(ROUTES.runItems(runId))).json()) as StreamItem[];
    const imageItem = items.find(item => item.body.kind === 'tool');
    if (!imageItem || imageItem.body.kind !== 'tool' || !imageItem.body.images?.[0]) throw new Error('No image');
    const id = imageItem.body.images[0].id;
    const url = ROUTES.toolImage(runId, imageItem.id, id);
    const result = await h.fetch(url);
    expect([
        result.status,
        result.headers.get('content-type'),
        Buffer.from(await result.arrayBuffer()).toString('base64'),
    ]).toEqual([200, 'image/png', png]);
    expect((await fetch(`${h.url}${url}`)).status).toBe(401);
    expect((await h.fetch(ROUTES.toolImage(runId, imageItem.id, 'missing'))).status).toBe(404);
    const events = JSON.stringify(h.store.db.query('SELECT * FROM events').all());
    expect(events.includes(png)).toBe(false);
    await h.stop();
    harnesses.pop();
    h = await restartHarness(h, { engines: scriptEngines(engine) });
    harnesses.push(h);
    expect(Buffer.from(await (await h.fetch(url)).arrayBuffer()).toString('base64')).toBe(png);
    const answer = items.find(item => item.body.kind === 'assistant');
    if (!answer) throw new Error('No answer');
    const { chat: fork } = (await h.okAsync('chat.fork', { chatId: chat.id, itemId: answer.id })) as { chat: Chat };
    const forkRun = fork.orchestratorRunId as string;
    const copied = (await (await h.fetch(ROUTES.runItems(forkRun))).json()) as StreamItem[];
    // The copy lists its own copy of the image.
    expect(chatImageOutputs(h.store, fork.id)).toEqual([
        expect.objectContaining({
            chatId: fork.id,
            image: expect.objectContaining({
                runId: forkRun,
                itemId: copied.find(item => item.body.kind === 'tool')?.id,
                imageId: id,
            }),
        }),
    ]);
    expect(chatImageOutputs(h.store, chat.id)).toHaveLength(1);
    const forkItem = copied.find(item => item.body.kind === 'tool');
    if (!forkItem) throw new Error('No copied tool');
    expect(
        Buffer.from(await (await h.fetch(ROUTES.toolImage(forkRun, forkItem.id, id))).arrayBuffer()).toString('base64')
    ).toBe(png);
    h.ok('chat.delete', { chatId: fork.id });
    expect((await h.fetch(ROUTES.toolImage(forkRun, forkItem.id, id))).status).toBe(404);
    expect((await h.fetch(url)).status).toBe(200);
});

test.each([
    ['malformed', 'not base64'],
    ['oversized', 'A'.repeat(5_592_408)],
])('invalid %s replacement removes the old image and reports an error', async (_label, data) => {
    const engine = new ScriptEngine(async function* () {
        yield { type: 'session', sessionId: 'session' };
        yield {
            type: 'tool',
            toolCallId: 'call',
            name: 'Image',
            input: {},
            state: 'running',
            images: [{ mimeType: 'image/png', data: png }],
        };
        yield {
            type: 'tool',
            toolCallId: 'call',
            name: 'Image',
            input: {},
            state: 'done',
            images: [{ mimeType: 'image/png', data }],
        };
        yield { type: 'done' };
    });
    const h = await startHarness({}, { engines: scriptEngines(engine) });
    harnesses.push(h);
    const project = h.openRepo();
    const { chat } = h.ok('chat.create', { projectId: project.id, engine: 'fake' }) as { chat: Chat };
    const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'image' }) as { runId: string };
    await waitFor(() => h.run(runId).status === 'succeeded', 'image turn');
    const items = (await (await h.fetch(ROUTES.runItems(runId))).json()) as StreamItem[];
    const item = items.find(value => value.body.kind === 'tool');
    expect(item?.body).toMatchObject({ kind: 'tool', state: 'done', images: [], imageError: expect.any(String) });
    expect(h.store.db.query('SELECT count(*) AS n FROM tool_images').get()).toEqual({ n: 0 });
});
