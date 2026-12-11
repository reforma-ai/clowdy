import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BackendChats } from '../src/backend/chats';
import { BackendChatUploads } from '../src/backend/chatUploads';
import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { BackendTasks } from '../src/backend/tasks';

import type { BackendChatUpload } from '@clowdy/protocol';

const closes: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => {
    for (const close of closes.splice(0).reverse()) await close();
});

async function fixture() {
    const directory = mkdtempSync(join(tmpdir(), 'backend-chat-uploads-'));
    closes.push(() => rmSync(directory, { recursive: true, force: true }));
    const store = new BackendStore(directory);
    closes.push(() => store.close());
    const { admin, client: alice, user } = store.bootstrap()!;
    const bob = store.createUser(admin.principal, 'Bob');
    const team = store.createTeam(admin.principal, 'Team');
    store.setMembership(admin.principal, team.id, user.id, 'admin');
    store.setMembership(admin.principal, team.id, bob.user.id, 'member');
    const space = store.createSpace(alice.principal, team.id, 'Space');
    const machines = new BackendMachines(store);
    const paired = machines.pair({
        code: machines.createPairing(alice.principal).code,
        machineKey: 'upload-machine',
        name: 'Uploads',
        platform: 'darwin',
        arch: 'arm64',
    });
    const machineId = paired.machine.id;
    machines.update(alice.principal, machineId, { teamId: team.id });
    machines.setSpaceGrant(alice.principal, machineId, space.id, true);
    const hello = (uploads = true) =>
        machines.hello(machineId, {
            type: 'hello',
            platform: 'darwin',
            arch: 'arm64',
            capabilities: {
                version: 'test',
                ops: uploads ? ['chat.create', 'chat.send', 'chat.send.uploads'] : ['chat.create', 'chat.send'],
            },
        });
    hello();
    const server = startBackend(store);
    closes.push(() => server.stop(true));
    const url = `http://127.0.0.1:${server.port}`;
    const headers = (token = alice.token) => ({ authorization: `bearer ${token}`, 'x-clowdy-backend-protocol': '1' });
    const api = (path: string, body?: unknown, token = alice.token, method = body === undefined ? 'GET' : 'POST') =>
        fetch(`${url}/v1/${path}`, {
            method,
            headers: { ...headers(token), 'content-type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
    const folder = (await (await api(`spaces/${space.id}/folders`, { name: 'Files' })).json()) as { id: string };
    const create = async (visibility = 'private', token = alice.token) => {
        const response = await api(
            `spaces/${space.id}/chats`,
            { commandId: crypto.randomUUID(), machineId, folderId: folder.id, visibility },
            token
        );
        expect(response.status).toBe(200);
        const { chat } = (await response.json()) as { chat: { id: string } };
        store.db.run("UPDATE chats SET state='ready' WHERE id=?", [chat.id]);
        store.db.run("UPDATE machine_requests SET state='completed' WHERE chatId=?", [chat.id]);
        return chat.id;
    };
    const chatId = await create();
    const base = `spaces/${space.id}/chats/${chatId}`;
    const upload = (bytes = Buffer.alloc(80 * 1024, 42), token = alice.token, name = 'screenshot.png') =>
        fetch(`${url}/v1/${base}/uploads?name=${encodeURIComponent(name)}`, {
            method: 'POST',
            headers: { ...headers(token), 'content-type': 'image/png', 'content-length': String(bytes.length) },
            body: bytes,
        });
    const requestOf = (commandId: string) =>
        store.db
            .query('SELECT seq,payload,state FROM machine_requests WHERE id=?')
            .get(`chat:${chatId}:${commandId}`) as { seq: number; payload: string; state: string };
    const download = (id: string, seq: number, method = 'GET', token = paired.credential.token) =>
        fetch(`${url}/v1/worker/chat-uploads/${id}?requestId=${seq}`, { method, headers: headers(token) });
    return {
        directory,
        store,
        alice,
        bob,
        machines,
        paired,
        machineId,
        space,
        base,
        chatId,
        api,
        upload,
        requestOf,
        download,
        hello,
        create,
        headers,
        url,
    };
}

test('binary upload binds only metadata to one canonical command; accepted worker streams exact bytes and HEAD reauthorizes', async () => {
    const f = await fixture();
    const bytes = Buffer.alloc(80 * 1024, 42);
    const response = await f.upload(bytes);
    expect(response.status).toBe(200);
    const ref = (await response.json()) as BackendChatUpload;
    expect(ref).toMatchObject({
        size: bytes.length,
        mediaType: 'image/png',
        sha256: createHash('sha256').update(bytes).digest('hex'),
    });
    expect((await f.api(`${f.base}/uploads/${ref.id}`)).status).toBe(200);
    expect((await f.download(ref.id, 1)).status).toBe(403);
    const message = { commandId: 'files', text: '', uploadIds: [ref.id] };
    expect((await f.api(`${f.base}/messages`, message)).status).toBe(200);
    const queued = f.requestOf('files');
    expect(queued.payload.length).toBeLessThan(1000);
    expect(JSON.parse(queued.payload)).toEqual({
        text: '',
        mode: 'queue',
        uploads: [{ id: ref.id, name: ref.name, mediaType: ref.mediaType, size: ref.size, sha256: ref.sha256 }],
    });
    f.machines.ack(f.machineId, String(queued.seq), 'accepted');
    const body = await f.download(ref.id, queued.seq);
    expect(body.status).toBe(200);
    expect(Buffer.from(await body.arrayBuffer())).toEqual(bytes);
    expect((await f.download(ref.id, queued.seq, 'HEAD')).status).toBe(200);
    expect((await f.api(`${f.base}/messages`, message)).status).toBe(200);
    expect(f.requestOf('files').seq).toBe(queued.seq);
    expect((await f.api(`${f.base}/messages`, { ...message, commandId: 'another' })).status).toBe(404);
    expect((await f.api(`${f.base}/uploads/${ref.id}`, undefined, f.alice.token, 'DELETE')).status).toBe(409);
    expect((await f.download(ref.id, queued.seq + 1)).status).toBe(403);
    expect((await f.download(ref.id, queued.seq, 'HEAD', f.alice.token)).status).toBe(403);
    f.machines.setSpaceGrant(f.alice.principal, f.machineId, f.space.id, false);
    expect((await f.download(ref.id, queued.seq, 'HEAD')).status).toBe(403);
    f.machines.setSpaceGrant(f.alice.principal, f.machineId, f.space.id, true);
    f.machines.result(f.machineId, { type: 'result', id: String(queued.seq), ok: true, result: {} });
    expect((await f.download(ref.id, queued.seq, 'HEAD')).status).toBe(404);
    // A new upload sweeps settled bytes while receipt retries retain metadata only.
    expect((await f.upload(Buffer.from('next'))).status).toBe(200);
    expect(existsSync(join(f.directory, 'chat-uploads', ref.id))).toBe(false);
    expect((await f.api(`${f.base}/messages`, message)).status).toBe(200);
});

test('scoped chat sender may upload, but private/author isolation, old workers, strict reference sets and deletion stay closed', async () => {
    const f = await fixture();
    const ref = (await (await f.upload()).json()) as BackendChatUpload;
    expect((await f.api(`${f.base}/uploads/${ref.id}`, undefined, f.bob.credential.token)).status).toBe(404);
    expect(
        (
            await f.api(
                `${f.base}/messages`,
                { commandId: 'steal', text: 'x', uploadIds: [ref.id] },
                f.bob.credential.token
            )
        ).status
    ).toBe(404);
    expect((await f.upload(Buffer.from('bob'), f.bob.credential.token)).status).toBe(404);
    const bobChat = await f.create('private', f.bob.credential.token);
    const own = await fetch(`${f.url}/v1/spaces/${f.space.id}/chats/${bobChat}/uploads?name=own.txt`, {
        method: 'POST',
        headers: { ...f.headers(f.bob.credential.token), 'content-length': '3' },
        body: 'bob',
    });
    expect(own.status).toBe(200); // A chat creator can upload without a full workspace grant.
    expect(
        (
            await f.api(
                `spaces/${f.space.id}/chats/${bobChat}/messages`,
                { commandId: 'steal', text: 'x', uploadIds: [ref.id] },
                f.bob.credential.token
            )
        ).status
    ).toBe(404);
    const privateId = await f.create('private');
    const denied = await fetch(`${f.url}/v1/spaces/${f.space.id}/chats/${privateId}/uploads?name=x`, {
        method: 'POST',
        headers: { ...f.headers(f.bob.credential.token), 'content-length': '1' },
        body: 'x',
    });
    expect(denied.status).toBe(404);
    expect(
        (await f.api(`${f.base}/messages`, { commandId: 'mixed', text: '', uploadIds: [ref.id], attachments: [] }))
            .status
    ).toBe(400);
    expect(
        (await f.api(`${f.base}/messages`, { commandId: 'repeat', text: '', uploadIds: [ref.id, ref.id] })).status
    ).toBe(400);
    f.hello(false);
    expect((await f.upload()).status).toBe(400);
    expect((await f.api(`${f.base}/messages`, { commandId: 'old', text: '', uploadIds: [ref.id] })).status).toBe(400);
    expect(f.store.db.query("SELECT COUNT(*) AS n FROM machine_requests WHERE op='chat.send.uploads'").get()).toEqual({
        n: 0,
    });
    f.hello();
    expect((await f.api(`${f.base}/uploads/${ref.id}`, undefined, f.alice.token, 'DELETE')).status).toBe(200);
    expect((await f.api(`${f.base}/uploads/${ref.id}`)).status).toBe(404);
});

test('interrupted, expired and revoked streams clean temporary bytes and queue no command', async () => {
    const f = await fixture();
    const chats = new BackendChats(f.store, f.machines, new BackendTasks(f.store));
    const uploads = new BackendChatUploads(f.store, f.machines, chats);
    closes.push(() => uploads.stop());
    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(Buffer.from('a'));
            controller.close();
        },
    });
    const request = new Request('http://unused', { method: 'POST', headers: { 'content-length': '2' }, body });
    await expect(uploads.upload(() => f.alice.principal, f.space.id, f.chatId, request, 'short.png')).rejects.toThrow(
        'Upload length did not match'
    );
    expect(readdirSync(uploads.root)).toHaveLength(0);
    const revoked = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(Buffer.from('x'));
        },
        pull(controller) {
            f.machines.setSpaceGrant(f.alice.principal, f.machineId, f.space.id, false);
            controller.close();
        },
    });
    await expect(
        uploads.upload(
            () => f.alice.principal,
            f.space.id,
            f.chatId,
            new Request('http://unused', { method: 'POST', headers: { 'content-length': '1' }, body: revoked }),
            'revoke.png'
        )
    ).rejects.toThrow();
    expect(readdirSync(uploads.root)).toHaveLength(0);
    f.machines.setSpaceGrant(f.alice.principal, f.machineId, f.space.id, true);
    const ref = (await (await f.upload()).json()) as BackendChatUpload;
    f.store.db.run('UPDATE backend_chat_uploads SET expiresAt=0 WHERE id=?', [ref.id]);
    uploads.sweep();
    expect(existsSync(join(uploads.root, ref.id))).toBe(false);
    expect((await f.api(`${f.base}/messages`, { commandId: 'expired', text: 'x', uploadIds: [ref.id] })).status).toBe(
        404
    );
    expect(f.store.db.query("SELECT COUNT(*) AS n FROM machine_requests WHERE op='chat.send.uploads'").get()).toEqual({
        n: 0,
    });
});

test('upload storage caps file size and per-author count without consuming command or leaking files', async () => {
    const f = await fixture();
    const chats = new BackendChats(f.store, f.machines, new BackendTasks(f.store));
    const uploads = new BackendChatUploads(f.store, f.machines, chats);
    closes.push(() => uploads.stop());
    await expect(
        uploads.upload(
            () => f.alice.principal,
            f.space.id,
            f.chatId,
            new Request('http://unused', {
                method: 'POST',
                headers: { 'content-length': String(25 * 1024 * 1024 + 1) },
                body: 'x',
            }),
            'large.png'
        )
    ).rejects.toThrow('A file may be at most 25 MB');
    await expect(
        uploads.upload(
            () => f.alice.principal,
            f.space.id,
            f.chatId,
            new Request('http://unused', { method: 'POST', body: 'x' }),
            'unknown.png'
        )
    ).rejects.toThrow('positive Content-Length');
    expect(readdirSync(uploads.root)).toHaveLength(0);
    for (let count = 0; count < 16; count++) expect((await f.upload(Buffer.from('x'))).status).toBe(200);
    expect((await f.upload(Buffer.from('x'))).status).toBe(429);
    expect(readdirSync(uploads.root)).toHaveLength(16);
    expect(f.store.db.query("SELECT COUNT(*) AS n FROM machine_requests WHERE op='chat.send.uploads'").get()).toEqual({
        n: 0,
    });
});
