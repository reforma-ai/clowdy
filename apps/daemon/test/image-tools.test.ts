import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { MAX_CHAT_OUTPUTS, ROUTES, SHARE_IMAGE_TOOL, STOPPED_TOOL } from '@clowdy/protocol';

import { CLI_ENTRY } from '../src/cli/shim';
import { listItems } from '../src/db/items';
import { addChatOutput, chatImageOutputs, chatOutputs, removeChatOutput } from '../src/domain/chatOutputs';
import { createChat, deleteChat } from '../src/domain/chats';
import { cutStream, updateItem } from '../src/domain/items';
import { ToolBridge } from '../src/engine/acp/bridge';
import { readImageDimensions } from '../src/imageDimensions';
import { ImageGenerationError } from '../src/providers/images';
import { toolsFor } from '../src/runs/tools';
import { TurnWriter } from '../src/runs/writer';
import { cleanTempDirs, GateEngine, gateEngines, startHarness, tempDir, toolDeps, waitFor } from './helpers';

import type { Chat, ChatImageOutput, StreamItem, ToolImageData } from '@clowdy/protocol';
import type { GeneratedImages } from '../src/providers/images';
import type { ImageToolDeps } from '../src/runs/image-tools';
import type { Harness } from './helpers';

afterAll(cleanTempDirs);

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aNsAAAAASUVORK5CYII=';
const GIF = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const png: ToolImageData = { mimeType: 'image/png', data: PNG };
const gif: ToolImageData = { mimeType: 'image/gif', data: GIF };
const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

type Generate = ImageToolDeps['generation']['generate'];

const made =
    (...images: ToolImageData[]): Generate =>
    async (_request, _signal, onProvider): Promise<GeneratedImages> => {
        const provider = { id: 'codex', name: 'Codex' };
        onProvider(provider);

        return { provider, images };
    };

async function setup(generate: Generate = made(png)) {
    const h = await startHarness({}, { engines: gateEngines(new GateEngine()) });
    harnesses.push(h);
    const repo = h.openRepo();
    const { chat } = h.ok('chat.create', { projectId: repo.id, engine: 'fake' }) as { chat: Chat };
    const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'go' }) as { runId: string };
    await waitFor(() => h.run(runId).status === 'running', 'the run');
    const requests: Parameters<Generate>[0][] = [];
    const generation = {
        enabled: true,
        generate: ((request, signal, hear) => {
            requests.push(request);
            return generate(request, signal, hear);
        }) as Generate,
    };
    const { attachments } = h.daemon.services;
    const toolsOf = () =>
        toolsFor({ ...toolDeps(h.daemon.services), images: { generation, attachments } }, h.run(runId), 'autopilot');
    const call = (input: unknown, signal = new AbortController().signal) =>
        toolsOf()
            .find(tool => tool.name === 'image_generate')!
            .execute(input, signal) as Promise<{ provider: string; images: string[]; note?: string }>;
    const items = async () =>
        ((await (await h.fetch(ROUTES.runItems(runId))).json()) as StreamItem[]).flatMap(item =>
            item.body.kind === 'tool' && item.body.name === 'image_generation' ? [{ ...item, body: item.body }] : []
        );
    const listed = () => chatImageOutputs(h.store, chat.id);

    return { h, repo, chat, runId, requests, generation, toolsOf, call, items, listed };
}

describe('chat share-image', () => {
    test('uses the display dimensions of an EXIF-rotated JPEG', () => {
        const jpeg = Buffer.from(
            'ffd8ffe1002245786966000049492a0008000000010012010300010000000600000000000000ffc0000708025804b0',
            'hex'
        );
        expect(readImageDimensions(jpeg, 'image/jpeg')).toEqual({ width: 600, height: 1200 });
    });

    test.each([
        { change: 'deleted', changeSource: (path: string) => unlinkSync(path) },
        { change: 'overwritten', changeSource: (path: string) => writeFileSync(path, Buffer.from(GIF, 'base64')) },
        {
            change: 'replaced with a file containing the same bytes',
            changeSource: (path: string) => {
                renameSync(path, `${path}.old`);
                writeFileSync(path, Buffer.from(PNG, 'base64'));
            },
        },
    ])('opens a temporary screenshot until the original is $change', async ({ changeSource }) => {
        const { h, repo, chat, runId } = await setup();
        const scratch = tempDir();
        const filename = 'checkout screenshot.png';
        const path = join(scratch, filename);
        writeFileSync(path, Buffer.from(PNG, 'base64'));
        const bridge = new ToolBridge();
        try {
            const tools = toolsFor(toolDeps(h.daemon.services), h.run(runId), 'autopilot');
            const { cli } = bridge.register(tools, new AbortController().signal);
            const result =
                await Bun.$`${process.execPath} ${CLI_ENTRY} chat share-image ${filename} --title ${'Checkout preview'} --json`
                    .cwd(scratch)
                    .env({ ...process.env, CLOWDY_CLI_URL: cli!.url, CLOWDY_CLI_AUTH: cli!.auth })
                    .quiet();
            expect(result.json()).toEqual({ ok: true, result: { shared: 'Checkout preview' } });
        } finally {
            bridge.stop();
        }
        const items = (await (await h.fetch(ROUTES.runItems(runId))).json()) as StreamItem[];
        const item = items.find(item => item.body.kind === 'tool' && item.body.name === SHARE_IMAGE_TOOL);
        const response = await h.fetch(`/v1/projects/${repo.id}/chats/${chat.id}/outputs`);
        const { images } = (await response.json()) as { images: ChatImageOutput[] };
        const [output] = images;
        expect(item?.body).toMatchObject({
            state: 'done',
            images: [{ id: output?.image.imageId, original: true, dimensions: { width: 1, height: 1 } }],
        });
        expect(output?.image).toMatchObject({
            runId,
            itemId: item?.id,
            mimeType: 'image/png',
            original: true,
            title: 'Checkout preview',
        });
        const route = ROUTES.toolImage(runId, item!.id, output!.image.imageId);
        const bytes = await h.fetch(route);
        expect(Buffer.from(await bytes.arrayBuffer()).toString('base64')).toBe(PNG);
        expect(h.store.db.query('SELECT COUNT(*) AS n FROM tool_images WHERE item_id = ?').get(item!.id)).toEqual({
            n: 0,
        });
        changeSource(path);
        expect((await h.fetch(route)).status).toBe(404);
    });

    test('refuses a PNG with no pixel data without publishing it', async () => {
        const { toolsOf, listed } = await setup();
        const bytes = Buffer.from(PNG, 'base64');
        const data = Buffer.concat([bytes.subarray(0, 33), bytes.subarray(-12)]);
        const path = join(realpathSync(tempDir()), 'unfinished.png');
        writeFileSync(path, data);
        const digest = createHash('sha256').update(data).digest('hex');
        const tool = toolsOf().find(tool => tool.name === SHARE_IMAGE_TOOL)!;
        await expect(tool.execute({ path, digest }, new AbortController().signal)).rejects.toMatchObject({
            code: 'invalid',
        });
        expect(listed()).toEqual([]);
    });
});

describe('image_generate', () => {
    test('shows the image in the chat, lists it and serves both over HTTP', async () => {
        const { h, repo, chat, runId, call, items } = await setup();
        const answer = await call({ prompt: 'A flat\n green leaf' });

        expect(answer).toEqual({ provider: 'Codex', images: [expect.stringContaining('generated-images')] });
        expect(readFileSync(answer.images[0]!).toString('base64')).toBe(PNG);

        const [item] = await items();
        expect(item!.body).toMatchObject({
            state: 'done',
            input: { prompt: 'A flat\n green leaf', count: 1, provider: 'codex', providerName: 'Codex' },
            images: [{ mimeType: 'image/png' }],
        });

        const response = await h.fetch(`/v1/projects/${repo.id}/chats/${chat.id}/outputs`);
        const { outputs, images } = (await response.json()) as { outputs: unknown[]; images: ChatImageOutput[] };
        expect(outputs).toEqual([]);
        expect(images).toEqual([
            expect.objectContaining({
                chatId: chat.id,
                image: {
                    runId,
                    itemId: item!.id,
                    imageId: item!.body.images![0]!.id,
                    mimeType: 'image/png',
                    title: 'A flat green leaf',
                },
            }),
        ]);
        const bytes = await h.fetch(ROUTES.toolImage(runId, item!.id, images[0]!.image.imageId));
        expect(Buffer.from(await bytes.arrayBuffer()).toString('base64')).toBe(PNG);

        const gone = await h.fetch(`/v1/projects/${repo.id}/chats/${chat.id}/outputs?id=${images[0]!.id}`, {
            method: 'DELETE',
        });
        expect(await gone.json()).toEqual({ removed: true });
        expect(chatImageOutputs(h.store, chat.id)).toEqual([]);
    });

    test('saves with the ending of the image, numbers the variants, and the copy is no second output', async () => {
        const { h, repo, chat, call, listed } = await setup(made(png, gif));
        const { images } = await call({ prompt: 'x', count: 2, save: join(repo.path, 'art/hero.png') });

        expect(images.map(path => path.slice(-15))).toEqual(['/art/hero-1.png', '/art/hero-2.gif']);
        expect(readFileSync(join(repo.path, 'art/hero-2.gif')).toString('base64')).toBe(GIF);
        expect(listed().map(entry => entry.file?.path)).toEqual(['art/hero-1.png', 'art/hero-2.gif']);

        expect(addChatOutput(h.store, chat.id, join(repo.path, 'art/hero-1.png'))).toEqual({
            image: expect.objectContaining({ id: listed()[0]!.id }),
        });
        expect(chatOutputs(h.store, chat.id)).toEqual([]);
        expect(removeChatOutput(h.store, chat.id, join(repo.path, 'art/hero-1.png'))).toBe(true);
        expect(listed()).toHaveLength(1);
    });

    test('refuses a save path before anything is generated', async () => {
        const { repo, call, requests, items } = await setup();
        writeFileSync(join(repo.path, 'hero.jpg'), 'mine');
        writeFileSync(join(repo.path, 'set-2.png'), 'mine');
        symlinkSync(dirname(repo.path), join(repo.path, 'out'));

        for (const [save, count, why] of [
            ['hero.jpg', 1, 'already exists'],
            // The image may come in another format than its name says.
            ['hero.png', 1, 'already exists'],
            ['set.png', 2, 'already exists'],
            ['../outside.png', 1, 'not in a folder of this space'],
            ['out/x.png', 1, 'symbolic link'],
            ['.git/x.png', 1, ''],
            ['icon.svg', 1, '.png, .jpg, .webp or .gif'],
            ['art/', 1, 'not a folder'],
        ] as const) {
            await expect(call({ prompt: 'x', count, save })).rejects.toThrow(why);
        }

        expect(requests).toEqual([]);
        expect(await items()).toEqual([]);
        expect(readFileSync(join(repo.path, 'hero.jpg'), 'utf8')).toBe('mine');
    });

    test('a file that appears while the image is made is kept, and so is the image', async () => {
        let path = '';
        const { repo, call, listed } = await setup(async (request, signal, hear) => {
            writeFileSync(path, 'mine');
            return made(png)(request, signal, hear);
        });
        path = join(repo.path, 'late.png');
        const answer = await call({ prompt: 'x', save: 'late.png' });

        expect(readFileSync(path, 'utf8')).toBe('mine');
        expect(answer.note).toContain('Not saved');
        expect(existsSync(answer.images[0]!)).toBe(true);
        expect(listed()[0]!.file).toBeUndefined();
    });

    test('reads references from the space and from its own copies, and nothing else', async () => {
        const { h, repo, call, requests, items } = await setup();
        const secret = join(dirname(repo.path), 'secret.png');
        writeFileSync(join(repo.path, 'in.png'), Buffer.from(PNG, 'base64'));
        writeFileSync(join(repo.path, 'text.png'), 'no image');
        writeFileSync(secret, Buffer.from(PNG, 'base64'));
        symlinkSync(secret, join(repo.path, 'link.png'));

        const first = await call({ prompt: 'x', reference: ['in.png'] });
        await call({ prompt: 'y', reference: first.images });
        expect(requests.map(request => request.references)).toEqual([[png], [png]]);
        expect((await items())[0]!.body.input).toMatchObject({ edits: true });

        const foreign = join(h.daemon.services.attachments.root, 'att_1', 'x.png');
        for (const [reference, why] of [
            [secret, 'not in a folder of this space'],
            ['link.png', 'not a PNG'],
            ['text.png', 'not a PNG'],
            [foreign, 'not an attachment of this chat'],
            ['att_1', 'not an attachment of this chat'],
        ] as const) {
            await expect(call({ prompt: 'x', reference: [reference] })).rejects.toThrow(why);
        }
        expect(requests).toHaveLength(2);
    });

    test('a failure and a stop settle the item', async () => {
        const failed = await setup(async () => {
            throw new ImageGenerationError('Codex has reached its usage limit');
        });
        await expect(failed.call({ prompt: 'x' })).rejects.toThrow('Codex has reached its usage limit');
        expect((await failed.items())[0]!.body).toMatchObject({
            state: 'error',
            error: 'Codex has reached its usage limit',
        });

        const stop = new AbortController();
        const stopped = await setup(
            (_request, signal) =>
                new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
        );
        const running = stopped.call({ prompt: 'x' }, stop.signal);
        await waitFor(async () => (await stopped.items()).length === 1, 'the item');
        stop.abort();
        await expect(running).rejects.toThrow();
        expect((await stopped.items())[0]!.body).toMatchObject({ state: 'error', error: STOPPED_TOOL });
    });

    test('a stop while the image is saved leaves no output and no file', async () => {
        let stop = () => {};
        const { h, repo, runId, call, items, listed } = await setup(async () => ({
            provider: { id: 'codex', name: 'Codex' },
            // Read once the image is there and its files are about to be written.
            get images() {
                stop();
                return [png];
            },
        }));
        stop = () => {
            const [item] = listItems(h.store.db, runId, 0).filter(each => each.body.kind === 'tool');
            updateItem(h.store, runId, item!.seq, { ...item!.body, state: 'error', error: STOPPED_TOOL } as never);
        };

        await expect(call({ prompt: 'x', save: 'late.png' })).rejects.toThrow(STOPPED_TOOL);
        expect((await items())[0]!.body).toMatchObject({ state: 'error', error: STOPPED_TOOL });
        expect(listed()).toEqual([]);
        expect(existsSync(join(repo.path, 'late.png'))).toBe(false);
    });

    test('is not offered when it is off or the agent has its own, and a session that is open is refused', async () => {
        const { h, runId, generation, toolsOf, call } = await setup();
        const offered = toolsOf().find(tool => tool.name === 'image_generate')!;

        generation.enabled = false;
        await expect(offered.execute({ prompt: 'x' }, new AbortController().signal)).rejects.toThrow('turned off');
        expect(toolsOf().some(tool => tool.name === 'image_generate')).toBe(false);
        expect(
            toolsFor(toolDeps(h.daemon.services), h.run(runId), 'autopilot').some(
                tool => tool.name === 'image_generate'
            )
        ).toBe(false);

        const { agents } = h.daemon.services;
        expect(['claude', 'codex', 'antigravity', 'grok', 'opencode'].filter(id => agents.hasOwnImages(id))).toEqual([
            'codex',
            'antigravity',
            'grok',
        ]);
        generation.enabled = true;
        await expect(call({ prompt: ' ' })).rejects.toThrow('Invalid input');
    });
});

describe('images of the agents’ own tools', () => {
    const native = (images: ToolImageData[], extra: object = {}) => ({
        type: 'tool' as const,
        toolCallId: 'one',
        name: 'imageGeneration',
        input: { prompt: 'a leaf' },
        state: 'done' as const,
        images,
        ...extra,
    });

    test('are listed on the top-level chat once, and one that was removed does not come back', async () => {
        const { h, repo, chat, runId, listed } = await setup();
        const writer = new TurnWriter(h.store, h.run(runId));

        writer.tool(native([png], { toolCallId: 'other', name: 'Screenshot' }));
        expect(listed()).toEqual([]);

        writer.tool(native([png]));
        writer.tool(native([png]));
        expect(listed().map(entry => entry.image.title)).toEqual(['a leaf']);

        removeChatOutput(h.store, chat.id, listed()[0]!.id);
        writer.tool(native([png]));
        expect(listed()).toEqual([]);

        writer.tool(native([gif]));
        expect(listed().map(entry => entry.image.mimeType)).toEqual(['image/gif']);

        const thread = createChat(h.store, { projectId: repo.id, title: 'Thread', parentChatId: chat.id });
        const sent = h.ok('chat.send', { chatId: thread.id, text: 'thread' }) as { runId: string };
        new TurnWriter(h.store, h.run(sent.runId)).tool(native([png]));
        expect(listed()[1]).toMatchObject({ chatId: chat.id, sourceChatId: thread.id, sourceTitle: 'Thread' });

        // The images of a thread go with it, and the top-level chat hears of it.
        h.ok('run.cancel', { runId: sent.runId });
        await waitFor(() => h.run(sent.runId).status === 'cancelled', 'the stop');
        const before = h.events().length;
        deleteChat(h.store, thread.id, h.daemon.services.attachments);
        expect(listed()).toHaveLength(1);
        expect(
            h
                .events()
                .slice(before)
                .map(event => event.data)
        ).toContainEqual({ type: 'chat.outputs.changed', chatId: chat.id });
    });

    test('have a limit of their own, past which the oldest leaves the list', async () => {
        const { h, runId, chat, listed } = await setup();
        const writer = new TurnWriter(h.store, h.run(runId));

        for (let i = 0; i < MAX_CHAT_OUTPUTS - 1; i++) addChatOutput(h.store, chat.id, `https://example.com/${i}`);
        for (let i = 0; i < MAX_CHAT_OUTPUTS / 2; i++) writer.tool(native([png, gif], { toolCallId: `call-${i}` }));
        expect(listed()).toHaveLength(MAX_CHAT_OUTPUTS);

        const [oldest, second] = listed();
        writer.tool(native([png], { toolCallId: 'one-more', input: { prompt: 'the newest' } }));
        expect(listed()).toHaveLength(MAX_CHAT_OUTPUTS);
        expect(listed()[0]).toEqual(second!);
        expect(listed().some(entry => entry.id === oldest!.id)).toBe(false);
        expect(listed().at(-1)!.image.title).toBe('the newest');
        expect(() => addChatOutput(h.store, chat.id, 'https://example.com/last')).not.toThrow();
    });

    test('go when the stream is cut', async () => {
        const { h, runId, listed } = await setup();
        const writer = new TurnWriter(h.store, h.run(runId));

        writer.tool(native([png, gif]));
        expect(listed()).toHaveLength(2);

        cutStream(h.store, h.run(runId), 1);
        expect(listed()).toEqual([]);
    });
});

test('one image is never larger than before, and only generated ones may be larger together', async () => {
    const { MAX_GENERATED_IMAGE_BYTES, prepareToolImages } = await import('../src/db/toolImages');
    const padded = (bytes: number): ToolImageData => {
        const data = Buffer.alloc(bytes);
        Buffer.from(PNG, 'base64').copy(data);
        return { mimeType: 'image/png', data: data.toString('base64') };
    };
    const three = padded(3 * 1024 * 1024);

    expect(prepareToolImages([three, three])).toBeUndefined();
    expect(prepareToolImages([three, three], MAX_GENERATED_IMAGE_BYTES)).toHaveLength(2);
    expect(prepareToolImages([padded(4 * 1024 * 1024 + 1)], MAX_GENERATED_IMAGE_BYTES)).toBeUndefined();
});

test('the copies of a deleted chat go with it', async () => {
    const { h, chat, runId, call } = await setup();
    const { images } = await call({ prompt: 'x' });
    h.ok('run.cancel', { runId });
    await waitFor(() => h.run(runId).status === 'cancelled', 'the stop');
    h.ok('chat.delete', { chatId: chat.id });
    await waitFor(() => !existsSync(dirname(images[0]!)), 'the copies');
});
