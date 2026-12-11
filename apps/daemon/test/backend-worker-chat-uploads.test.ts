import { afterAll, afterEach, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';

import { workerStoreFor } from '../src/backend/client';
import { WorkerChats } from '../src/backend/worker/chats';
import { conflict } from '../src/errors';
import { cleanTempDirs, ScriptEngine, scriptEngines, startHarness, tempDir, waitFor } from './helpers';

import type { BackendChatUploadRef, Chat, Project } from '@clowdy/protocol';
import type { WorkerOpContext } from '../src/backend/worker/ops';

const closes: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => {
    for (const close of closes.splice(0).reverse()) await close();
});
afterAll(cleanTempDirs);

function png(): Buffer {
    const chunk = (kind: string, bytes: Buffer) => {
        const data = Buffer.concat([Buffer.from(kind), bytes]);
        let crc = 0xffffffff;
        for (const byte of data) {
            crc ^= byte;
            for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
        }
        const size = Buffer.alloc(4);
        size.writeUInt32BE(bytes.length);
        const checksum = Buffer.alloc(4);
        checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
        return Buffer.concat([size, data, checksum]);
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(128, 0);
    header.writeUInt32BE(128, 4);
    header[8] = 8;
    header[9] = 6;
    const pixels = Buffer.alloc(128 * (1 + 128 * 4));
    for (let row = 0; row < 128; row++) randomBytes(128 * 4).copy(pixels, row * 513 + 1);
    return Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        chunk('IHDR', header),
        chunk('IDAT', deflateSync(pixels)),
        chunk('IEND', Buffer.alloc(0)),
    ]);
}

async function setup() {
    const engine = new ScriptEngine(async function* () {
        yield { type: 'session', sessionId: 'upload-session' };
        yield { type: 'done', result: 'Done' };
    });
    const h = await startHarness({}, { engines: scriptEngines(engine) });
    closes.push(() => h.stop());
    const { project } = h.ok('project.add', {
        name: 'Upload fixture',
        folders: [tempDir('worker-chat-upload-root')],
    }) as { project: Project };
    const { chat } = h.ok('chat.create', { projectId: project.id, title: 'Routed upload' }) as { chat: Chat };
    const files = new Map<string, Buffer>();
    const requests: string[] = [];
    let onGet: (() => void) | undefined;
    let headStatus = 200;
    let withoutLength = false;
    let redirect = false;
    const server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch(request) {
            const url = new URL(request.url);
            requests.push(`${request.method} ${url.pathname}${url.search}`);
            if (request.headers.get('authorization') !== 'Bearer upload-worker')
                return new Response(null, { status: 401 });
            const id = url.pathname.split('/').at(-1)!;
            const file = files.get(id);
            if (!file || url.searchParams.get('requestId') !== 'upload-request')
                return new Response(null, { status: 404 });
            if (redirect) return new Response(null, { status: 302, headers: { location: '/arbitrary-destination' } });
            if (request.method === 'HEAD')
                return new Response(null, {
                    status: headStatus,
                    headers: withoutLength ? {} : { 'content-length': String(file.length) },
                });
            onGet?.();
            if (withoutLength)
                return new Response(
                    new ReadableStream({
                        start(controller) {
                            controller.enqueue(new Uint8Array(file));
                            controller.close();
                        },
                    })
                );
            return new Response(new Uint8Array(file), {
                headers: { 'content-length': String(file.length), 'content-type': 'image/png' },
            });
        },
    });
    closes.push(() => server.stop(true));
    const worker = workerStoreFor(h.config.dataDir);
    worker.saveMembership({
        backendId: 'upload-backend',
        machineId: 'upload-machine',
        url: `http://127.0.0.1:${server.port}`,
        token: 'upload-worker',
        ca: null,
    });
    worker.link(project.id, 'upload-backend', 'upload-space');
    worker.mapFolder('upload-backend', 'upload-space', 'portable-folder', project.folders[0].path);
    worker.linkChat({
        backendId: 'upload-backend',
        chatId: 'upload-chat',
        localChatId: chat.id,
        projectId: project.id,
        folderId: 'portable-folder',
    });
    const chats = new WorkerChats(h.daemon.services, worker, WorkerChats.managedRootOf(h.config.workspacesDir));
    const context: WorkerOpContext = {
        requestId: 'upload-request',
        actor: { userId: 'upload-author', owner: false },
        scope: {
            backendId: 'upload-backend',
            machineId: 'upload-machine',
            spaceId: 'upload-space',
            chatId: 'upload-chat',
        },
    };
    const ref = (id: string, bytes = png()): BackendChatUploadRef => {
        files.set(id, bytes);
        return {
            id,
            name: `${id}.png`,
            mediaType: 'image/png',
            size: bytes.length,
            sha256: createHash('sha256').update(bytes).digest('hex'),
        };
    };
    const send = (uploads: unknown, override: WorkerOpContext = context) =>
        chats.ops['chat.send.uploads']!({ text: 'Screenshot attached', uploads }, override);
    const rows = () =>
        h.store.db.query('SELECT id,name,chat_id FROM attachments').all() as {
            id: string;
            name: string;
            chat_id: string | null;
        }[];
    return {
        h,
        engine,
        worker,
        chats,
        chat,
        project,
        context,
        files,
        requests,
        ref,
        send,
        rows,
        onGet: (action: () => void) => {
            onGet = action;
        },
        omitLength: () => {
            withoutLength = true;
        },
        denyHead: () => {
            headStatus = 403;
        },
        redirect: () => {
            redirect = true;
        },
    };
}

test('a full routed PNG above inline limit reaches native attachments once and duplicate command receipt does not download or resend', async () => {
    const f = await setup();
    const ref = f.ref('screenshot');
    expect(ref.size).toBeGreaterThan(40 * 1024);
    expect(await f.send([ref])).toEqual({ queued: true });
    await waitFor(() => f.engine.turns.length === 1, 'native screenshot turn');
    const [row] = f.rows();
    expect(row.chat_id).toBe(f.chat.id);
    expect(new Uint8Array(readFileSync(join(f.h.config.dataDir, 'attachments', row.id, row.name)))).toEqual(
        new Uint8Array(f.files.get(ref.id)!)
    );
    const before = f.requests.length;
    expect(await f.send([ref])).toEqual({ queued: true });
    expect(f.requests.length).toBe(before);
    expect(f.rows()).toHaveLength(1);
    expect(f.engine.turns).toHaveLength(1);
});

test('a streamed upload without a length header still verifies bytes and reaches the native chat', async () => {
    const f = await setup();
    f.omitLength();
    const ref = f.ref('streamed-screenshot');
    expect(await f.send([ref])).toEqual({ queued: true });
    const [row] = f.rows();
    expect(new Uint8Array(readFileSync(join(f.h.config.dataDir, 'attachments', row.id, row.name)))).toEqual(
        new Uint8Array(f.files.get(ref.id)!)
    );
});

test('hash mismatch and multi-file partial staging failure remove every unclaimed native upload', async () => {
    const f = await setup();
    const good = f.ref('good');
    const bad = { ...f.ref('bad'), sha256: '0'.repeat(64) };
    await expect(f.send([good, bad])).rejects.toThrow('content changed');
    expect(f.rows()).toHaveLength(0);
    expect(f.engine.turns).toHaveLength(0);
});

test('actor access revoked during download is refused by final authorization and staged files are removed', async () => {
    const f = await setup();
    f.denyHead();
    await expect(f.send([f.ref('revoked')])).rejects.toThrow('403');
    expect(f.rows()).toHaveLength(0);
    expect(f.engine.turns).toHaveLength(0);
});

test('membership or exact chat link change and wrong machine/Space/backend fail without local fallback', async () => {
    const f = await setup();
    const ref = f.ref('scope');
    for (const scope of [
        { ...f.context.scope, machineId: 'other' },
        { ...f.context.scope, spaceId: 'other' },
        { ...f.context.scope, backendId: 'other' },
    ])
        await expect(f.send([ref], { ...f.context, scope })).rejects.toThrow();
    expect(f.requests).toHaveLength(0);
    f.onGet(() => f.worker.saveMembership({ ...f.worker.membership('upload-backend')!, token: 'revoked-token' }));
    await expect(f.send([ref])).rejects.toThrow('membership or chat binding changed');
    expect(f.rows()).toHaveLength(0);
});

test('upload references cannot select URLs or paths, redirects fail closed and native message limits apply before download', async () => {
    const f = await setup();
    const ref = f.ref('bounded');
    await expect(f.send([{ ...ref, url: 'http://elsewhere.invalid' }])).rejects.toThrow('reference');
    await expect(f.send([{ ...ref, id: '../another' }])).rejects.toThrow('reference');
    await expect(f.send([{ ...ref, size: 25 * 1024 * 1024 + 1 }])).rejects.toThrow('reference');
    await expect(f.send(Array.from({ length: 11 }, (_, index) => ({ ...ref, id: `file${index}` })))).rejects.toThrow(
        'references'
    );
    expect(f.requests).toHaveLength(0);
    f.redirect();
    await expect(f.send([ref])).rejects.toThrow('302');
    expect(f.requests).toHaveLength(1);
    expect(f.rows()).toHaveLength(0);
});

test('exact link replacement and native send refusal clean staged files without sending to another chat', async () => {
    const f = await setup();
    const ref = f.ref('link-change');
    f.onGet(() =>
        f.worker.db.query("UPDATE chat_links SET localChatId='another-local-chat' WHERE chatId='upload-chat'").run()
    );
    await expect(f.send([ref])).rejects.toThrow('membership or chat binding changed');
    expect(f.rows()).toHaveLength(0);
    expect(f.engine.turns).toHaveLength(0);
});

test('native refusal after download removes unclaimed files', async () => {
    const f = await setup();
    f.h.store.beforeCommit = events => {
        if (events.length) throw conflict('Native send refused');
    };
    try {
        await expect(f.send([f.ref('native-refused')])).rejects.toThrow('Native send refused');
    } finally {
        f.h.store.beforeCommit = () => undefined;
    }
    expect(f.rows()).toHaveLength(0);
    expect(f.engine.turns).toHaveLength(0);
});

test('legacy inline operation remains supported and refuses reference payload fallback', async () => {
    const f = await setup();
    await expect(
        f.chats.ops['chat.send']!({ text: 'Do not silently lose files', uploads: [f.ref('wrong-op')] }, f.context)
    ).rejects.toThrow('negotiated upload operation');
    expect(f.requests).toHaveLength(0);
    expect(f.engine.turns).toHaveLength(0);
    expect(
        await f.chats.ops['chat.send']!(
            {
                text: 'Legacy attachment',
                attachments: [
                    {
                        name: 'legacy.txt',
                        mediaType: 'text/plain',
                        data: Buffer.from('Legacy bytes').toString('base64'),
                    },
                ],
            },
            f.context
        )
    ).toEqual({ queued: true });
    await waitFor(() => f.engine.turns.length === 1, 'legacy native turn');
    expect(f.rows()).toHaveLength(1);
});
