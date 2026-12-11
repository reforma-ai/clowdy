import { Database } from 'bun:sqlite';
import { afterAll, afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { workerStoreFor } from '../src/backend/client';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { WorkerStore } from '../src/backend/worker/store';
import { cleanTempDirs, startHarness } from './helpers';

import type { WorkerBackendState } from '@clowdy/protocol';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});
afterAll(cleanTempDirs);

async function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'clowdy-bw-backend-'));
    const store = new BackendStore(dir);
    const { client } = store.bootstrap()!;
    const server = startBackend(store);
    const url = `http://127.0.0.1:${server.port}`;
    const harness = await startHarness();
    cleanup.push(
        () => harness.stop(),
        () => server.stop(true),
        () => store.close(),
        () => rmSync(dir, { recursive: true, force: true })
    );
    const code = async () =>
        (
            (await (
                await fetch(`${url}/v1/pairings`, {
                    method: 'POST',
                    headers: {
                        authorization: `Bearer ${client.token}`,
                        'x-clowdy-backend-protocol': '1',
                        'content-type': 'application/json',
                    },
                    body: '{}',
                })
            ).json()) as { code: string }
        ).code;
    const call = (method: string, path: string, body?: unknown) =>
        harness.fetch(`/v1/backend-worker${path}`, {
            method,
            ...(body !== undefined && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
        });
    return { store, url, harness, code, call };
}

test('pair, state, link, unlink and leave', async () => {
    const { store, url, harness, code, call } = await setup();
    const project = harness.personal;

    expect(await (await call('GET', '')).json()).toEqual({ memberships: [], links: [], chats: [] });

    const paired = await call('POST', '/pair', { url, code: await code(), name: 'Test box' });
    expect(paired.status).toBe(200);
    const result = (await paired.json()) as { backendId: string; machine: { name: string } };
    expect(result.backendId).toBe(store.backendId);
    expect(result.machine.name).toBe('Test box');

    const state = (await (await call('GET', '')).json()) as WorkerBackendState;
    expect(state.memberships).toHaveLength(1);
    expect(state.memberships[0]).toMatchObject({ backendId: store.backendId, url, pinnedCa: false });
    expect(JSON.stringify(state)).not.toContain('token');

    const linked = await call('PUT', `/links/${project.id}`, { backendId: store.backendId, spaceId: 'space-1' });
    expect(linked.status).toBe(200);
    expect(await linked.json()).toEqual({ projectId: project.id, backendId: store.backendId, spaceId: 'space-1' });
    // Linking again replaces the link.
    await call('PUT', `/links/${project.id}`, { backendId: store.backendId, spaceId: 'space-2' });
    expect(((await (await call('GET', '')).json()) as WorkerBackendState).links).toEqual([
        { projectId: project.id, backendId: store.backendId, spaceId: 'space-2' },
    ]);

    expect((await call('DELETE', `/links/${project.id}`)).status).toBe(200);
    expect(((await (await call('GET', '')).json()) as WorkerBackendState).links).toEqual([]);

    await call('PUT', `/links/${project.id}`, { backendId: store.backendId, spaceId: 'space-1' });
    expect((await call('DELETE', `/memberships/${encodeURIComponent(store.backendId)}`)).status).toBe(200);
    expect(await (await call('GET', '')).json()).toEqual({ memberships: [], links: [], chats: [] });
});

test('validation errors are 400 and a bad token is refused', async () => {
    const { store, url, harness, code, call } = await setup();

    expect((await call('POST', '/pair', { url })).status).toBe(400);
    const wrongCode = await call('POST', '/pair', { url, code: 'not-a-code' });
    expect(wrongCode.status).toBe(400);
    expect(((await wrongCode.json()) as { error: { message: string } }).error.message.length).toBeGreaterThan(0);
    expect((await call('POST', '/pair', { url: 'http://example.com:1', code: await code() })).status).toBe(400);

    // No membership yet.
    expect(
        (await call('PUT', `/links/${harness.personal.id}`, { backendId: store.backendId, spaceId: 's' })).status
    ).toBe(400);
    await call('POST', '/pair', { url, code: await code() });
    expect((await call('PUT', '/links/no-such-project', { backendId: store.backendId, spaceId: 's' })).status).toBe(
        400
    );
    expect((await call('PUT', `/links/${harness.personal.id}`, { backendId: store.backendId })).status).toBe(400);

    const anonymous = await fetch(`${harness.url}/v1/backend-worker`);
    expect(anonymous.status).toBe(401);
});

test('a pairing does not follow a redirect to another address', async () => {
    const { call } = await setup();
    const seen: string[] = [];
    const target = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: async request => {
            seen.push(await request.text());
            return Response.json({});
        },
    });
    const redirecting = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: () =>
            new Response(null, { status: 307, headers: { location: `http://127.0.0.1:${target.port}/v1/pair` } }),
    });
    cleanup.push(
        () => target.stop(true),
        () => redirecting.stop(true)
    );

    const paired = await call('POST', '/pair', { url: `http://127.0.0.1:${redirecting.port}`, code: 'some-code' });
    expect(paired.status).toBe(400);
    expect(seen).toEqual([]);
    expect(((await (await call('GET', '')).json()) as WorkerBackendState).memberships).toEqual([]);
});

test('a pairing answer beyond the cap is refused without being read whole', async () => {
    const { call } = await setup();
    const huge = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: () => new Response(JSON.stringify({ message: 'x'.repeat(200 * 1024) })),
    });
    cleanup.push(() => huge.stop(true));

    const paired = await call('POST', '/pair', { url: `http://127.0.0.1:${huge.port}`, code: 'some-code' });
    expect(paired.status).toBe(400);
    expect(JSON.stringify(await paired.json())).toContain('refused the pairing');
    expect(((await (await call('GET', '')).json()) as WorkerBackendState).memberships).toEqual([]);
});

test('the state names each routed chat with its folder and creation identity, never a credential', async () => {
    const { store, url, harness, code, call } = await setup();
    await call('POST', '/pair', { url, code: await code() });
    const worker = workerStoreFor(harness.config.dataDir);
    const projectId = harness.personal.id;
    worker.linkChat({
        backendId: store.backendId,
        chatId: 'chat-team',
        localChatId: 'local-team',
        projectId,
        folderId: 'folder-1',
        gitIdentity: 'team',
    });
    worker.linkChat({
        backendId: store.backendId,
        chatId: 'chat-personal',
        localChatId: 'local-personal',
        projectId,
        folderId: 'folder-1',
        gitIdentity: 'personal',
    });
    worker.linkChat({ backendId: store.backendId, chatId: 'chat-plain', localChatId: 'local-plain', projectId });

    const state = (await (await call('GET', '')).json()) as WorkerBackendState;
    expect((state.chats ?? []).toSorted((a, b) => a.chatId.localeCompare(b.chatId))).toEqual([
        {
            localChatId: 'local-personal',
            backendId: store.backendId,
            chatId: 'chat-personal',
            projectId,
            folderId: 'folder-1',
            gitIdentity: 'personal',
        },
        {
            localChatId: 'local-plain',
            backendId: store.backendId,
            chatId: 'chat-plain',
            projectId,
            folderId: null,
            gitIdentity: null,
        },
        {
            localChatId: 'local-team',
            backendId: store.backendId,
            chatId: 'chat-team',
            projectId,
            folderId: 'folder-1',
            gitIdentity: 'team',
        },
    ]);
    expect(JSON.stringify(state)).not.toContain('token');
});

test('a worker database from before the chat identity gets the columns and keeps its links', () => {
    const dir = mkdtempSync(join(tmpdir(), 'clowdy-bw-migrate-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const old = new Database(join(dir, 'backend-worker.sqlite'), { create: true });
    old.exec(`PRAGMA foreign_keys=ON;
        CREATE TABLE memberships (backendId TEXT PRIMARY KEY, url TEXT NOT NULL, machineId TEXT NOT NULL, token TEXT NOT NULL, ca TEXT, createdAt INTEGER NOT NULL);
        CREATE TABLE chat_links (backendId TEXT NOT NULL REFERENCES memberships(backendId) ON DELETE CASCADE, chatId TEXT NOT NULL,
            localChatId TEXT NOT NULL UNIQUE, projectId TEXT NOT NULL, PRIMARY KEY(backendId, chatId));
        INSERT INTO memberships VALUES ('b', 'http://127.0.0.1:1', 'm', 't', NULL, 1);
        INSERT INTO chat_links VALUES ('b', 'old-chat', 'old-local', 'p');`);
    old.close();

    const worker = new WorkerStore(dir);
    expect(worker.chatLink('b', 'old-chat')).toEqual({
        backendId: 'b',
        chatId: 'old-chat',
        localChatId: 'old-local',
        projectId: 'p',
        folderId: null,
        gitIdentity: null,
    });
    worker.linkChat({
        backendId: 'b',
        chatId: 'new-chat',
        localChatId: 'new-local',
        projectId: 'p',
        folderId: 'f',
        gitIdentity: 'team',
    });
    expect(worker.chatOfLocal('new-local')).toMatchObject({ folderId: 'f', gitIdentity: 'team' });
    worker.close();
    // Opening it again finds the columns and changes nothing.
    const again = new WorkerStore(dir);
    expect(again.chatLink('b', 'new-chat')).toMatchObject({ folderId: 'f', gitIdentity: 'team' });
    again.close();
});
