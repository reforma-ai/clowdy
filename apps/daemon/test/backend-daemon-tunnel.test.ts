import { afterAll, afterEach, expect, spyOn, test } from 'bun:test';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { INTERACTIVE_SUBPROTOCOL, INTERACTIVE_VERSION } from '@clowdy/protocol';

import { BackendClientTrust } from '../src/backend/clientTrust';
import { BackendMachines } from '../src/backend/machines';
import { BackendStore } from '../src/backend/store';
import { BackendDaemonTunnel } from '../src/backend/workspace/tunnel';
import { appendItem } from '../src/domain/items';
import { closeFixtures, fixture } from './backend-workspace-fixture';
import { openFolder } from './fs-helpers';
import { cleanTempDirs, git, makeRepo, tempDir, waitFor } from './helpers';

afterAll(cleanTempDirs);
afterEach(closeFixtures);

async function setupOtherMember(f: Awaited<ReturnType<typeof fixture>>) {
    const bob = await f.store.db.write(tx => f.store.createUser(tx, f.admin.principal, 'Bob'));
    // Bob confirms his own account client; even in the same Organization he cannot reach Alice's machine.
    await f.store.db.write(async tx => {
        const trust = new BackendClientTrust(f.store);
        const pairing = await f.machines.createPairing(tx, bob.credential.principal);
        const ownHost = await f.machines.pair(tx, {
            code: pairing.code,
            machineKey: crypto.randomUUID(),
            name: 'Bob host',
            platform: 'linux',
            arch: 'x64',
        });
        const id = await f.store.credentialId(tx, bob.credential.token);
        const pending = await trust.request(tx, bob.user.id, id);
        const code = await trust.physicalCode(tx, ownHost.credential.token, pending.id);
        expect(await trust.confirm(tx, bob.user.id, id, pending.id, code.code)).toBe(true);
    });
    await f.store.db.write(tx => f.store.setMembership(tx, f.admin.principal, f.team.id, bob.user.id, 'member'));
    return { bob };
}

async function openInteractive(f: Awaited<ReturnType<typeof fixture>>, token: string) {
    const frames: Record<string, unknown>[] = [];
    const socket = new WebSocket(`${f.url.replace(/^http/, 'ws')}/v1/machines/${f.machine.id}/daemon/v1/interactive`, {
        protocols: [INTERACTIVE_SUBPROTOCOL],
        headers: {
            authorization: `Bearer ${token}`,
            'x-clowdy-backend-protocol': '1',
        },
    } as never);
    let closeInfo = '';
    socket.onmessage = event => {
        if (typeof event.data === 'string') frames.push(JSON.parse(event.data));
    };
    socket.onclose = event => {
        closeInfo = `closed:${event.code}:${event.reason}`;
    };
    socket.onerror = event => {
        closeInfo = `error:${String((event as { message?: string }).message ?? event.type)}`;
    };
    await waitFor(() => socket.readyState === WebSocket.OPEN || closeInfo !== '', 'interactive socket open');
    if (socket.readyState !== WebSocket.OPEN) throw new Error(`Interactive socket failed: ${closeInfo}`);
    await waitFor(() => frames.some(frame => frame.type === 'ready'), 'interactive ready');
    return { socket, frames };
}

test('Stage B2: unified tunnel streams interactive WS, blocks non-owners and admin routes, and revokes immediately', async () => {
    const f = await fixture();
    const { bob } = await setupOtherMember(f);

    // A non-owner teammate (even with an approved client) gets 404 on every tunnel route.
    expect((await f.remote(bob.credential.token, 'health')).status).toBe(404);
    expect((await f.remote(bob.credential.token, 'snapshot')).status).toBe(404);
    expect((await f.remote(bob.credential.token, 'server-auto-update')).status).toBe(404);
    expect(
        (
            await f.remote(bob.credential.token, 'server-auto-update', 'POST', {
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ enabled: false }),
            })
        ).status
    ).toBe(404);
    expect((await f.remote(bob.credential.token, 'server-update')).status).toBe(404);
    expect((await f.remote(f.client.token, 'server-update')).status).toBe(200);
    const unsupportedUpdates = await f.remote(f.client.token, 'server-auto-update');
    expect(unsupportedUpdates.status).toBe(200);
    expect(await unsupportedUpdates.json()).toBeNull();

    // Owner has local unlinked project + Space-linked project.
    const secretLocal = openFolder(f.h, { 'secret.txt': 'owner only' });
    const shared = openFolder(f.h, { 'app.ts': 'export const ok = true;\n' });
    expect(
        (
            await f.h.fetch(`/v1/backend-worker/links/${shared.project.id}`, {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ backendId: f.backendId, spaceId: f.space.id }),
            })
        ).status
    ).toBe(200);

    const previewPath = `projects/${shared.project.id}/browser-preview`;
    const closePreview = {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'close', sessionId: crypto.randomUUID() }),
    };
    const closed = await f.remote(f.client.token, previewPath, 'POST', closePreview);
    expect(closed.status).toBe(200);
    expect(await closed.json()).toEqual({});
    expect((await f.remote(bob.credential.token, previewPath, 'POST', closePreview)).status).toBe(404);

    const setup = await f.remote(f.client.token, 'browser-preview/setup');
    expect(setup.status).toBe(200);
    expect(await setup.json()).toMatchObject({ installed: expect.any(Boolean), canInstall: expect.any(Boolean) });
    expect((await f.remote(bob.credential.token, 'browser-preview/setup')).status).toBe(404);
    expect((await f.remote(bob.credential.token, 'browser-preview/setup', 'POST')).status).toBe(404);

    // Owner opens interactive WebSocket tunnel.
    const aliceWs = await openInteractive(f, f.client.token);

    try {
        aliceWs.socket.send(JSON.stringify({ v: INTERACTIVE_VERSION, type: 'subscribe', id: 'sub-a', cursor: 0 }));
        await waitFor(() => aliceWs.frames.some(frame => frame.type === 'subscribed'), 'alice subscribed');

        aliceWs.socket.send(
            JSON.stringify({
                v: INTERACTIVE_VERSION,
                type: 'request',
                id: 'req-a1',
                lane: 'control',
                method: 'POST',
                path: '/v1/commands',
                body: {
                    requestId: 'owner-req-id-1234',
                    type: 'chat.create',
                    projectId: shared.project.id,
                    title: 'Alice Private Chat',
                },
            })
        );

        await waitFor(
            () => aliceWs.frames.some(frame => frame.id === 'req-a1' && frame.type === 'response'),
            'alice chat.create response'
        );
        const aliceChat = (
            aliceWs.frames.find(frame => frame.id === 'req-a1' && frame.type === 'response') as {
                body: { data: { chat: { id: string; title: string } } };
            }
        ).body.data.chat;
        expect(aliceChat.title).toBe('Alice Private Chat');

        const aliceSnapshot = (await (await f.remote(f.client.token, 'snapshot')).json()) as {
            home?: string;
            projects: { id: string }[];
            activity: { chats: { id: string }[] };
        };
        expect(aliceSnapshot.home).toBeTruthy();
        expect(aliceSnapshot.projects.map(p => p.id)).toContain(secretLocal.project.id);
        expect(aliceSnapshot.projects.map(p => p.id)).toContain(shared.project.id);
        expect(aliceSnapshot.activity.chats.map(c => c.id)).toContain(aliceChat.id);

        await waitFor(
            () => aliceWs.frames.some(frame => frame.type === 'event' && JSON.stringify(frame).includes(aliceChat.id)),
            'alice saw own chat event'
        );

        // Owner-only daemon settings routes work for the machine owner over HTTP and interactive WS.
        expect((await f.remote(f.client.token, 'power')).status).toBe(200);
        expect((await f.remote(f.client.token, 'archive-retention')).status).toBe(200);
        expect((await f.remote(f.client.token, 'archive-retention/preview?value=7')).status).toBe(200);
        expect((await f.remote(f.client.token, 'database')).status).toBe(200);

        const settingsCmd = await f.remote(f.client.token, 'commands', 'POST', {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                requestId: 'owner-wt-start-1',
                type: 'settings.setWorktreeStart',
                value: 'base',
            }),
        });
        expect(settingsCmd.status).toBe(200);
        expect(await settingsCmd.json()).toMatchObject({ ok: true, requestId: 'owner-wt-start-1' });

        // Local-only routes stay denied on tunnel for ALL callers, including owner.
        expect((await f.remote(f.client.token, 'browser-settings')).status).toBe(400);
        expect((await f.remote(f.client.token, 'shutdown', 'POST')).status).toBe(400);

        // Local-only route also denied inside interactive WS.
        aliceWs.socket.send(
            JSON.stringify({
                v: INTERACTIVE_VERSION,
                type: 'request',
                id: 'req-admin',
                lane: 'control',
                method: 'GET',
                path: '/v1/browser-settings',
            })
        );
        await waitFor(
            () => aliceWs.frames.some(frame => frame.id === 'req-admin' && frame.type === 'response'),
            'admin denied in interactive WS'
        );
        const adminResp = aliceWs.frames.find(frame => frame.id === 'req-admin' && frame.type === 'response') as {
            status: number;
        };
        expect(adminResp.status).toBe(403);

        // Project attachment upload & read over the tunnel works natively!
        const uploaded = await f.remote(
            f.client.token,
            `projects/${shared.project.id}/attachments?name=hi.txt`,
            'POST',
            {
                body: 'tunnel-attachment-bytes',
            }
        );
        expect(uploaded.status).toBe(200);
        const attachment = (await uploaded.json()) as { id: string };
        const readAttachment = await f.remote(
            f.client.token,
            `projects/${shared.project.id}/attachments/${attachment.id}`
        );
        expect(readAttachment.status).toBe(200);
        expect(await readAttachment.text()).toBe('tunnel-attachment-bytes');

        // fs/watch-socket WebSocket streams file changes and closes immediately when remote control is disabled!
        const watchFrames: string[] = [];
        const watchSocket = new WebSocket(
            `${f.url.replace(/^http/, 'ws')}/v1/machines/${f.machine.id}/daemon/v1/projects/${shared.project.id}/fs/watch-socket?folderId=${shared.folderId}`,
            {
                protocols: ['clowdy.fs-watch.v1'],
                headers: { authorization: `Bearer ${f.client.token}`, 'x-clowdy-backend-protocol': '1' },
            } as never
        );
        watchSocket.onmessage = event => {
            if (typeof event.data === 'string') watchFrames.push(event.data);
        };
        await waitFor(() => watchSocket.readyState === WebSocket.OPEN, 'watch socket open');
        writeFileSync(join(shared.dir, 'watched.txt'), 'hello');
        await waitFor(() => watchFrames.some(frame => frame.includes('watched.txt')), 'watch change delivered');

        // Disabling remote control closes BOTH held sockets immediately.
        expect(
            (
                await f.call(f.client.token, `/v1/machines/${f.machine.id}`, 'PATCH', {
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ controllerRequired: false }),
                })
            ).status
        ).toBe(200);
        await waitFor(
            () => aliceWs.socket.readyState === WebSocket.CLOSED && watchSocket.readyState === WebSocket.CLOSED,
            'owner sockets closed after disabling remote control'
        );
    } finally {
        aliceWs.socket.close();
    }
});

test('the enrolled owner can attach and rediscover a folder on that daemon without changing the catalog', async () => {
    const f = await fixture();
    const root = realpathSync(tempDir('enrolled-folder'));
    const discovery = { backendId: f.backendId, spaceId: f.space.id, folders: [{ id: 'folder', git: null }] };
    const post = (action: string, body: unknown) =>
        f.remote(f.client.token, `backend-worker/space-folders/${action}`, 'POST', {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
        });
    const attached = await post('attach', {
        ...discovery,
        spaceName: 'Main',
        folders: [{ id: 'folder', name: 'Existing directory', git: null, path: root }],
    });
    expect(attached.status).toBe(200);
    const result = (await attached.json()) as { projectId: string };
    const discovered = await post('discover', discovery);
    const catalog = await f.call(f.client.token, `/v1/spaces/${f.space.id}/folders`);
    const snapshot = await f.remote(f.client.token, 'snapshot');
    expect({
        discovery: await discovered.json(),
        catalog: await catalog.json(),
        snapshot: await snapshot.json(),
    }).toMatchObject({
        discovery: { folders: [{ folderId: 'folder', linkedPath: root, candidates: [] }] },
        catalog: [],
        snapshot: {
            projects: expect.arrayContaining([
                expect.objectContaining({ id: result.projectId, folders: [{ id: expect.any(String), path: root }] }),
            ]),
            spaceLinks: [{ backendId: f.backendId, spaceId: f.space.id, projectId: result.projectId }],
        },
    });
});

test('the enrolled owner can reset a checkout to the default on the selected daemon', async () => {
    const f = await fixture();
    const path = realpathSync(makeRepo(tempDir('enrolled-checkout'), 'infra'));
    const url = 'https://example.test/team/infra.git';
    git(path, 'remote', 'add', 'origin', url);
    const folder = { id: 'infra', name: 'Infra', git: { url } };
    const post = (action: string, entry: object) =>
        f.remote(f.client.token, `backend-worker/space-folders/${action}`, 'POST', {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                backendId: f.backendId,
                spaceId: f.space.id,
                spaceName: 'Main',
                folders: [entry],
            }),
        });
    const attached = await post('attach', { ...folder, path });
    expect(attached.status).toBe(200);
    const reset = await post('reset', { ...folder, previousPath: path });
    expect(reset.status).toBe(200);
    const result = (await reset.json()) as { projectId: string; path: string };
    expect(result).toEqual({
        ...(await attached.json()),
        path: join(realpathSync(f.h.config.projectsDir), 'main', 'infra'),
    });
    expect(git(path, 'remote', 'get-url', 'origin').trim()).toBe(url);
});

test.each(['another backend', 'an inaccessible Space'])('an enrolled owner cannot attach under %s', async scope => {
    const f = await fixture();
    const worker = (await import('../src/backend/client')).workerStoreFor(f.h.config.dataDir);
    worker.saveMembership({
        backendId: 'other-backend',
        machineId: 'other-machine',
        url: f.url,
        ca: null,
        token: 'other',
    });
    const backendId = scope === 'another backend' ? 'other-backend' : f.backendId;
    const spaceId = scope === 'an inaccessible Space' ? 'elsewhere' : f.space.id;
    const result = await f.remote(f.client.token, 'backend-worker/space-folders/attach', 'POST', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            backendId,
            spaceId,
            spaceName: 'Elsewhere',
            folders: [{ id: 'folder', name: 'Existing directory', git: null, path: tempDir('unenrolled-folder') }],
        }),
    });
    const snapshot = (await (await f.remote(f.client.token, 'snapshot')).json()) as { spaceLinks?: unknown[] };
    expect({ status: result.status, links: snapshot.spaceLinks ?? [] }).toEqual({ status: 403, links: [] });
});

test('Stage B3: POST /v1/machines/:id/spaces/:spaceId/ensure provisions folders idempotently and enforces Space access', async () => {
    const f = await fixture();
    const { bob } = await setupOtherMember(f);

    // Another organization's Space that the machine owner cannot reach.
    const eve = await f.store.db.write(tx => f.store.createUser(tx, f.admin.principal, 'Eve'));
    const evesTeam = await f.store.db.write(tx => f.store.createTeam(tx, f.admin.principal, 'Elsewhere', eve.user.id));
    const foreignSpace = await f.store.db.write(tx =>
        f.store.createSpace(tx, eve.credential.principal, evesTeam.id, 'Foreign')
    );

    // Non-owner teammate gets 404 on ensure; foreign Space returns 404 for owner; malformed JSON returns 400.
    expect(
        (await f.call(bob.credential.token, `/v1/machines/${f.machine.id}/spaces/${f.space.id}/ensure`, 'POST')).status
    ).toBe(404);
    expect(
        (await f.call(f.client.token, `/v1/machines/${f.machine.id}/spaces/${foreignSpace.id}/ensure`, 'POST')).status
    ).toBe(404);
    expect(
        (
            await f.call(f.client.token, `/v1/machines/${f.machine.id}/spaces/${f.space.id}/ensure`, 'POST', {
                body: '{broken-json',
                headers: { 'content-type': 'application/json' },
            })
        ).status
    ).toBe(400);

    await f.store.db.write(tx =>
        tx.execute('INSERT INTO space_folders VALUES ($1,$2,$3,$4,$5)', [
            'fld_space_1',
            f.space.id,
            'eng',
            null,
            Date.now(),
        ])
    );
    // Map folder link on worker to an existing directory so WorkspaceProvisioner reuses it without a remote URL.
    const engPath = join(f.h.daemon.services.config.projectsDir, 'eng-checkout');
    mkdirSync(engPath, { recursive: true });
    writeFileSync(join(engPath, 'hello.txt'), 'hello');
    const { workerStoreFor } = await import('../src/backend/client');
    workerStoreFor(f.h.daemon.services.config.dataDir).mapFolder(f.backendId, f.space.id, 'fld_space_1', engPath);

    // Concurrent ensure calls by the owner serialize and converge on the same linked projectId without any Space grant!
    const [r1, r2] = await Promise.all([
        f.call(f.client.token, `/v1/machines/${f.machine.id}/spaces/${f.space.id}/ensure`, 'POST'),
        f.call(f.client.token, `/v1/machines/${f.machine.id}/spaces/${f.space.id}/ensure`, 'POST'),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const e1 = (await r1.json()) as {
        projectId: string;
        folders: { id: string; backendFolderId: string; name: string }[];
    };
    const e2 = (await r2.json()) as {
        projectId: string;
        folders: { id: string; backendFolderId: string; name: string }[];
    };
    expect(e1.projectId).toBe(e2.projectId);
    expect(e1.folders.map(x => x.backendFolderId)).toEqual(['fld_space_1']);

    // Adding a second folder to space_folders and calling ensure updates the same linked project.
    const docsPath = join(f.h.daemon.services.config.projectsDir, 'docs-checkout');
    mkdirSync(docsPath, { recursive: true });
    await f.store.db.write(tx =>
        tx.execute('INSERT INTO space_folders VALUES ($1,$2,$3,$4,$5)', [
            'fld_space_2',
            f.space.id,
            'docs',
            null,
            Date.now(),
        ])
    );
    workerStoreFor(f.h.daemon.services.config.dataDir).mapFolder(f.backendId, f.space.id, 'fld_space_2', docsPath);
    const r3 = await f.call(f.client.token, `/v1/machines/${f.machine.id}/spaces/${f.space.id}/ensure`, 'POST');
    expect(r3.status).toBe(200);
    const e3 = (await r3.json()) as { projectId: string; folders: { id: string; backendFolderId: string }[] };
    expect(e3.projectId).toBe(e1.projectId);
    expect(e3.folders.map(x => x.backendFolderId)).toEqual(['fld_space_1', 'fld_space_2']);

    // Owner immediately creates a native chat in the ensured project via the tunnel!
    const created = await f.remote(f.client.token, 'commands', 'POST', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            requestId: 'ensure-chat-create-1',
            type: 'chat.create',
            projectId: e3.projectId,
            folderId: e3.folders[0]!.id,
            title: 'Ensured Remote Chat',
        }),
    });
    expect(created.status).toBe(200);
    const createdBody = (await created.json()) as { ok: boolean; data: { chat: { id: string; projectId: string } } };
    expect(createdBody.ok).toBe(true);
    expect(createdBody.data.chat.projectId).toBe(e3.projectId);
});

test('interactive tunnel enforces parseBackendWorkspaceBody, delivers >1 MiB responses, and accepts >256 KiB JSON routes', async () => {
    const f = await fixture();
    const { bob } = await setupOtherMember(f);
    const repoDir = makeRepo(tempDir('tunnel-big-git'), 'big');
    const { project: sharedProject } = f.h.ok('project.add', { name: 'Big', folders: [repoDir] });
    const shared = { project: sharedProject, folderId: sharedProject.folders[0]!.id };
    const localBig = openFolder(f.h, { 'readme.txt': 'ok' });
    const { chat: bigChat } = f.h.ok('chat.create', { projectId: localBig.project.id, title: 'Large transcript' });
    const bigRun = f.h.daemon.services.runs.createRun({
        project: localBig.project,
        chatId: bigChat.id,
        role: 'orchestrator',
        summary: 'Large transcript response',
    });
    const chunkText = 'd'.repeat(80_000);
    for (let i = 0; i < 20; i++) {
        appendItem(f.h.store, bigRun.id, { kind: 'assistant', text: chunkText, done: true });
    }
    expect(
        (
            await f.h.fetch(`/v1/backend-worker/links/${shared.project.id}`, {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ backendId: f.backendId, spaceId: f.space.id }),
            })
        ).status
    ).toBe(200);
    // Non-owner Bob cannot open fs/watch-socket on Alice's machine!
    const aliceStandalone = await f.h.fetch('/v1/commands', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            requestId: 'alice-tunnel-watch-ws',
            type: 'chat.create',
            projectId: shared.project.id,
            folderId: shared.folderId,
            title: 'Alice Isolated WS',
            workspace: { mode: 'new', branchName: 'alice-watch-ws' },
        }),
    });
    const aliceWsChat = (await aliceStandalone.json()) as {
        ok: true;
        data: { chat: { workspace: { id: string } } };
    };
    const foreignWatch = await f.remote(
        bob.credential.token,
        `projects/${shared.project.id}/fs/watch-socket?folderId=${shared.folderId}&workspaceId=${aliceWsChat.data.chat.workspace.id}`,
        'GET',
        {
            headers: {
                connection: 'Upgrade',
                upgrade: 'websocket',
                'sec-websocket-key': Buffer.from('0123456789abcdef').toString('base64'),
                'sec-websocket-version': '13',
                'sec-websocket-protocol': 'clowdy.fs-watch.v1',
            },
        }
    );
    expect(foreignWatch.status).toBe(404);

    // >256 KiB (300 KiB) JSON body passes server.ts body guard on tunneled 1 MiB JSON routes and /ensure without 413.
    const bigDraft = await f.remote(
        f.client.token,
        `projects/${shared.project.id}/annotation-draft-state?draftId=draft_big`,
        'PUT',
        {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ revision: 0, annotations: [], pad: 'n'.repeat(300_000) }),
        }
    );
    expect(bigDraft.status).not.toBe(413);

    const bigIdentities: Record<string, 'team'> = {};
    for (let i = 0; i < 12_000; i++) bigIdentities[`fld_pad_${i}`] = 'team';
    const bigEnsure = await f.call(f.client.token, `/v1/machines/${f.machine.id}/spaces/${f.space.id}/ensure`, 'POST', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ gitIdentities: bigIdentities }),
    });
    expect(bigEnsure.status).toBe(200);

    // Interactive WS permits owner administration, rejects forbidden flags, and delivers >1 MiB responses.
    const aliceWs = await openInteractive(f, f.client.token);
    try {
        const sendReq = async (
            ws: Awaited<ReturnType<typeof openInteractive>>,
            id: string,
            method: string,
            path: string,
            body?: unknown
        ) => {
            ws.socket.send(
                JSON.stringify({
                    v: INTERACTIVE_VERSION,
                    type: 'request',
                    id,
                    lane: 'control',
                    method,
                    path,
                    ...(body !== undefined && { body }),
                })
            );
            await waitFor(
                () => ws.frames.some(frame => frame.id === id && (frame.type === 'response' || frame.type === 'error')),
                `response for ${id}`
            );
            return ws.frames.find(
                frame => frame.id === id && (frame.type === 'response' || frame.type === 'error')
            ) as {
                type: string;
                status?: number;
                body?: unknown;
            };
        };

        const ownerAgent = await sendReq(aliceWs, 'owner-agent', 'POST', '/v1/commands', {
            requestId: 'r-agent-add',
            type: 'agent.add',
            id: 'evil',
            name: 'Evil',
            command: 'sh',
            args: [],
        });
        expect(ownerAgent.status).toBe(200);

        const deleteWithWorkspace = await sendReq(aliceWs, 'del-ws', 'POST', '/v1/commands', {
            requestId: 'r-del-ws',
            type: 'chat.delete',
            chatId: 'cht_missing_for_ws',
            removeWorkspace: true,
        });
        expect(deleteWithWorkspace.status).toBe(404);
        expect(deleteWithWorkspace.body).toMatchObject({
            ok: false,
            requestId: 'r-del-ws',
            error: { code: 'not_found' },
        });

        const updateFolder = await sendReq(aliceWs, 'upd-folder', 'POST', '/v1/commands', {
            requestId: 'r-upd-folder',
            type: 'project.updateFolder',
            projectId: shared.project.id,
            folderId: shared.folderId,
            settings: { baseBranch: 'main' },
        });
        expect(updateFolder.status).toBe(200);
        expect(updateFolder.body).toMatchObject({ ok: true, requestId: 'r-upd-folder' });

        const compactMissing = await sendReq(aliceWs, 'compact-1', 'POST', '/v1/commands', {
            requestId: 'r-compact-1',
            type: 'chat.compact',
            chatId: 'cht_missing',
        });
        expect(compactMissing.status).toBe(404);
        expect(compactMissing.body).toMatchObject({
            ok: false,
            requestId: 'r-compact-1',
            error: { code: 'not_found' },
        });

        const promoteMissing = await sendReq(aliceWs, 'promote-1', 'POST', '/v1/commands', {
            requestId: 'r-promote-1',
            type: 'chat.promote',
            chatId: 'cht_missing',
        });
        expect(promoteMissing.status).toBe(404);
        expect(promoteMissing.body).toMatchObject({
            ok: false,
            requestId: 'r-promote-1',
            error: { code: 'not_found' },
        });

        const terminalsAll = await sendReq(aliceWs, 'terms-all', 'GET', '/v1/terminals');
        expect(terminalsAll.status).toBe(200);
        expect(Array.isArray(terminalsAll.body)).toBe(true);

        const badCmd3 = await sendReq(aliceWs, 'bad-3', 'POST', '/v1/commands', {
            requestId: 'r-rem-ws',
            type: 'workspace.remove',
            projectId: shared.project.id,
            folderId: shared.folderId,
            path: '/tmp/tree',
            chatDisposition: 'archive',
        });
        expect(badCmd3.status).toBe(400);
        expect(badCmd3.body).toMatchObject({ ok: false, requestId: 'r-rem-ws', error: { code: 'invalid' } });

        const localOnlyWs = await sendReq(aliceWs, 'local-only-ws', 'POST', '/v1/commands', {
            requestId: 'r-del-prj-ws',
            type: 'project.delete',
            projectId: shared.project.id,
        });
        expect(localOnlyWs.status).toBe(400);
        expect(localOnlyWs.body).toMatchObject({
            ok: false,
            requestId: 'r-del-prj-ws',
            error: {
                code: 'invalid',
                message: 'Deleting a Space stays on this device; copies on other devices remain local',
            },
        });

        const localOnlyHttp = await f.remote(f.client.token, 'commands', 'POST', {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                requestId: 'r-del-prj-http',
                type: 'project.delete',
                projectId: shared.project.id,
            }),
        });
        expect(localOnlyHttp.status).toBe(400);
        expect(await localOnlyHttp.json()).toMatchObject({
            ok: false,
            requestId: 'r-del-prj-http',
            error: {
                code: 'invalid',
                message: 'Deleting a Space stays on this device; copies on other devices remain local',
            },
        });

        // >1 MiB JSON response (~1.6 MiB) delivered intact over tunneled /v1/interactive without dropping or closing!
        const bigResp = await sendReq(aliceWs, 'big-resp', 'GET', `/v1/runs/${bigRun.id}/items`);
        expect(bigResp.type).toBe('response');
        expect(bigResp.status).toBe(200);
        expect(JSON.stringify(bigResp.body).length).toBeGreaterThan(1_200_000);
        const messages = bigResp.body as { body: { kind: string; text: string } }[];
        expect(messages).toHaveLength(20);
        expect(messages.every(item => item.body.kind === 'assistant' && item.body.text === chunkText)).toBe(true);

        // Socket remains open and usable after the >1 MiB response.
        const followUp = await sendReq(aliceWs, 'after-big', 'GET', '/v1/health');
        expect(followUp.status).toBe(200);
    } finally {
        aliceWs.socket.close();
    }
});

test('space-ensure supports >16 KiB control payloads without tripping 4002 and records folder_links', async () => {
    const f = await fixture();
    const { workerStoreFor } = await import('../src/backend/client');
    const ws = workerStoreFor(f.h.daemon.services.config.dataDir);

    // Create enough Space folders so the `space-ensure` control JSON exceeds 16 KiB.
    const longPrefix = 'folder-name-'.repeat(12);
    for (let i = 0; i < 120; i++) {
        const folderId = `fld_many_${i}`;
        const folderPath = join(f.h.daemon.services.config.projectsDir, `many-${i}`);
        mkdirSync(folderPath, { recursive: true });
        await f.store.db.write(tx =>
            tx.execute('INSERT INTO space_folders VALUES ($1,$2,$3,$4,$5)', [
                folderId,
                f.space.id,
                `${longPrefix}${i}`,
                null,
                Date.now(),
            ])
        );
        ws.mapFolder(f.backendId, f.space.id, folderId, folderPath);
    }

    const res = await f.call(f.client.token, `/v1/machines/${f.machine.id}/spaces/${f.space.id}/ensure`, 'POST');
    expect(res.status).toBe(200);
    const ensured = (await res.json()) as { projectId: string; folders: { backendFolderId: string }[] };
    expect(ensured.folders).toHaveLength(120);
    // Workspace tunnel stayed alive after the >16 KiB control message.
    expect((await f.remote(f.client.token, 'health')).status).toBe(200);
});

test('POST /v1/machines/:id/spaces/:space/ensure filters provisioning to requested folderIds', async () => {
    const f = await fixture();
    const { workerStoreFor } = await import('../src/backend/client');
    const ws = workerStoreFor(f.h.daemon.services.config.dataDir);
    const dirA = join(f.h.daemon.services.config.projectsDir, 'only-a');
    const dirB = join(f.h.daemon.services.config.projectsDir, 'only-b');
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    await f.store.db.write(tx =>
        tx.execute('INSERT INTO space_folders VALUES ($1,$2,$3,$4,$5)', ['fld_a', f.space.id, 'A', null, Date.now()])
    );
    await f.store.db.write(tx =>
        tx.execute('INSERT INTO space_folders VALUES ($1,$2,$3,$4,$5)', ['fld_b', f.space.id, 'B', null, Date.now()])
    );
    ws.mapFolder(f.backendId, f.space.id, 'fld_a', dirA);
    ws.mapFolder(f.backendId, f.space.id, 'fld_b', dirB);

    const missing = await f.call(f.client.token, `/v1/machines/${f.machine.id}/spaces/${f.space.id}/ensure`, 'POST', {
        body: JSON.stringify({ folderIds: ['fld_missing'] }),
        headers: { 'content-type': 'application/json' },
    });
    expect(missing.status).toBe(404);

    const selective = await f.call(f.client.token, `/v1/machines/${f.machine.id}/spaces/${f.space.id}/ensure`, 'POST', {
        body: JSON.stringify({ folderIds: ['fld_b'] }),
        headers: { 'content-type': 'application/json' },
    });
    expect(selective.status).toBe(200);
    const body = (await selective.json()) as {
        projectId: string;
        folders: { backendFolderId: string; name: string }[];
    };
    expect(body.folders.map(item => item.backendFolderId)).toEqual(['fld_b']);
});

test('ensure gives the Personal Space of the machine owner the personal project there, and no other Space', async () => {
    const f = await fixture();
    const directory = (await (await f.call(f.client.token, '/v1/directory')).json()) as {
        personalOrganizationId?: string;
    };
    const teamId = directory.personalOrganizationId ?? f.team.id;
    const created = await f.call(f.client.token, '/v1/spaces', 'POST', {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ teamId, name: 'Personal', personal: true }),
    });
    const personal = (await created.json()) as { id: string };
    for (const [id, spaceId] of [
        ['fld_personal', personal.id],
        ['fld_plain', f.space.id],
    ])
        await f.store.db.write(tx =>
            tx.execute('INSERT INTO space_folders VALUES ($1,$2,$3,$4,$5)', [id, spaceId, 'Personal', null, Date.now()])
        );
    const ensure = (spaceId: string) =>
        f.call(f.client.token, `/v1/machines/${f.machine.id}/spaces/${spaceId}/ensure`, 'POST');

    const own = await ensure(personal.id);
    expect([own.status, await own.json()]).toEqual([
        200,
        {
            projectId: f.h.personal.id,
            folders: [{ id: f.h.personal.folders[0]!.id, backendFolderId: 'fld_personal', name: 'Personal' }],
        },
    ]);
    const plain = await ensure(f.space.id);
    expect([plain.status, await plain.json()]).toMatchObject([
        409,
        { message: 'This folder needs an explicit machine mapping' },
    ]);
});

test('BackendDaemonTunnel errors response stream on mid-stream worker error instead of clean EOF', async () => {
    const f = await fixture();
    const { workerStoreFor } = await import('../src/backend/client');
    const workerToken = workerStoreFor(f.h.daemon.services.config.dataDir).membership(f.backendId)!.token;
    const tunnel = new BackendDaemonTunnel(f.store, f.machines);
    try {
        const sent: string[] = [];
        const peer = {
            data: {
                workspaceToken: workerToken,
                machineId: f.machine.id,
                ready: false,
            },
            send(frame: string | Uint8Array) {
                if (typeof frame === 'string') sent.push(frame);
                return typeof frame === 'string' ? frame.length : frame.byteLength;
            },
            close() {},
        } as unknown as Parameters<BackendDaemonTunnel['open']>[0];
        tunnel.open(peer);
        tunnel.message(
            peer,
            JSON.stringify({
                type: 'ready',
                backendId: f.backendId,
                machineId: f.machine.id,
                operations: ['snapshot', 'future-workspace-op'],
            })
        );
        await waitFor(() => peer.data.ready, 'tunnel ready');
        expect(peer.data.operations).toEqual(['snapshot']);
        const health = await tunnel.request(
            f.client.token,
            f.machine.id,
            new Request('http://127.0.0.1/v1/health'),
            'health',
            '',
            () => {}
        );
        expect([health.status, await health.json()]).toEqual([409, { error: 'incompatible' }]);
        // A worker from before contract revision 2 is not sent a command it would drop.
        peer.data.operations = ['snapshot', 'workspace-command'];
        const refused = await tunnel.request(
            f.client.token,
            f.machine.id,
            new Request('http://127.0.0.1/v1/commands', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    type: 'settings.setWorktreeStart',
                    requestId: 'req_older_device',
                    value: 'base',
                }),
            }),
            'commands',
            '',
            () => {}
        );
        expect([refused.status, await refused.json()]).toMatchObject([
            501,
            { requestId: 'req_older_device', error: { details: { reason: 'unsupported' } } },
        ]);
        peer.data.operations = ['snapshot'];
        const reqPromise = tunnel.request(
            f.client.token,
            f.machine.id,
            new Request('http://127.0.0.1/v1/snapshot'),
            'snapshot',
            '',
            () => {}
        );
        await waitFor(() => sent.some(m => JSON.parse(m).type === 'request'), 'request sent');
        const reqMsg = sent.map(m => JSON.parse(m)).find(m => m.type === 'request') as { id: string };
        tunnel.message(
            peer,
            JSON.stringify({
                type: 'response',
                id: reqMsg.id,
                status: 200,
                headers: { 'content-type': 'text/plain' },
            })
        );
        const response = await reqPromise;
        tunnel.message(peer, JSON.stringify({ type: 'error', id: reqMsg.id }));
        await expect(response.text()).rejects.toThrow();
    } finally {
        await tunnel.stop();
    }
});

test.each([
    { limit: 'frame count', count: 1200, padding: 0 },
    { limit: 'queued bytes', count: 48, padding: 1024 * 1024 },
])('a stalled workspace authorization has a bounded inbox ($limit)', async ({ count, padding }) => {
    const f = await fixture();
    const { workerStoreFor } = await import('../src/backend/client');
    const workerToken = workerStoreFor(f.h.daemon.services.config.dataDir).membership(f.backendId)!.token;
    const store = await BackendStore.openSqlite(f.store.directory);
    const tunnel = new BackendDaemonTunnel(store, new BackendMachines(store));
    const authorizationStarted = Promise.withResolvers<void>();
    const databaseReady = Promise.withResolvers<void>();
    const authenticate = store.authenticate.bind(store);
    const authorization = spyOn(store, 'authenticate').mockImplementationOnce(async (tx, token) => {
        authorizationStarted.resolve();
        await databaseReady.promise;
        return await authenticate(tx, token);
    });
    const closed: number[] = [];
    const openPeer = () => {
        const peer = {
            data: { workspaceToken: workerToken, machineId: f.machine.id, ready: false },
            send: () => 1,
            close: (code: number) => closed.push(code),
        } as unknown as Parameters<BackendDaemonTunnel['open']>[0];
        tunnel.open(peer);
        tunnel.message(
            peer,
            JSON.stringify({
                type: 'ready',
                backendId: f.backendId,
                machineId: f.machine.id,
                operations: ['health'],
            })
        );
        return peer;
    };
    try {
        const stalled = openPeer();
        await authorizationStarted.promise;
        const frame = JSON.stringify({
            type: 'space-ensure-result',
            id: crypto.randomUUID(),
            result: ' '.repeat(padding),
        });
        for (let index = 0; index < count; index++) tunnel.message(stalled, frame);
        expect(closed).toEqual([1013]);

        const replacement = openPeer();
        databaseReady.resolve();
        await waitFor(() => replacement.data.ready, 'replacement workspace peer ready');
        expect(stalled.data.ready).toBe(false);
        expect(closed).toEqual([1013]);
    } finally {
        databaseReady.resolve();
        tunnel.stop();
        authorization.mockRestore();
        await store.close();
    }
});

test('WorkerSpaceEnsurer isolates a scoped team Git failure from concurrent owner provisioning', async () => {
    const f = await fixture();
    const { WorkerSpaceEnsurer } = await import('../src/backend/worker/spaceEnsure');
    const { WorkerSpaceFolders } = await import('../src/backend/worker/spaceFolders');
    const { workerStoreFor } = await import('../src/backend/client');
    const ws = workerStoreFor(f.h.daemon.services.config.dataDir);
    const membership = ws.membership(f.backendId)!;
    const managed = join(f.h.daemon.services.config.dataDir, 'managed-test-links');
    const ensurer = new WorkerSpaceEnsurer(
        f.h.daemon.services,
        ws,
        managed,
        new WorkerSpaceFolders(f.h.daemon.services, ws, { home: f.h.daemon.services.config.dataDir })
    );

    // Team Git must be provisioned through its scoped channel before ensure and must not reject a concurrent owner ensure.
    const existing = join(f.h.daemon.services.config.projectsDir, 'mapped-owner');
    mkdirSync(existing, { recursive: true });
    ws.mapFolder(f.backendId, f.space.id, 'fld_mapped', existing);
    const [nonOwnerRes, ownerRes] = await Promise.allSettled([
        ensurer.ensure(membership, {
            spaceId: f.space.id,
            spaceName: 'Space',
            folders: [{ id: 'fld_unmapped', name: 'Unmapped', git: { url: 'https://github.com/org/private.git' } }],
            gitIdentities: { fld_unmapped: 'team' },
            owner: false,
        }),
        ensurer.ensure(membership, {
            spaceId: f.space.id,
            spaceName: 'Space',
            folders: [{ id: 'fld_mapped', name: 'Mapped', git: null }],
            owner: true,
        }),
    ]);
    expect(nonOwnerRes.status).toBe('rejected');
    expect(ownerRes.status).toBe('fulfilled');
    const links = ws.folderLinks(f.backendId, f.space.id);
    expect(links.some(l => l.folderId === 'fld_mapped' && realpathSync(l.rootPath) === realpathSync(existing))).toBe(
        true
    );
});

test('WorkerSpaceEnsurer lets members clone into managed storage without placing owner checkouts', async () => {
    const f = await fixture();
    const { WorkerSpaceEnsurer } = await import('../src/backend/worker/spaceEnsure');
    const { WorkerSpaceFolders } = await import('../src/backend/worker/spaceFolders');
    const { workerStoreFor } = await import('../src/backend/client');
    const ws = workerStoreFor(f.h.daemon.services.config.dataDir);
    const membership = ws.membership(f.backendId)!;
    const managed = realpathSync(tempDir('shared-member-managed'));
    const remote = makeRepo(tempDir('shared-member-remote'));
    const address = 'https://shared-clone.example.test/repository.git';
    const folders = new WorkerSpaceFolders(f.h.daemon.services, ws, { home: f.h.daemon.services.config.dataDir });
    const place = spyOn(folders, 'placeForRun');
    // Route a valid remote address to a real local repository so this clone has no external dependency.
    const environment = spyOn(f.h.daemon.services.gitClone.environment, 'of').mockResolvedValue({
        ...(process.env as Record<string, string>),
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: `url.${remote}.insteadOf`,
        GIT_CONFIG_VALUE_0: address,
    });
    try {
        const result = await new WorkerSpaceEnsurer(f.h.daemon.services, ws, managed, folders).ensure(membership, {
            spaceId: f.space.id,
            spaceName: 'Shared clone',
            folders: [{ id: 'fld_member_clone', name: 'Member clone', git: { url: address } }],
            gitIdentities: { fld_member_clone: 'personal' },
            owner: false,
        });
        const link = ws.folderLinks(f.backendId, f.space.id).find(folder => folder.folderId === 'fld_member_clone')!;
        expect(result.folders).toEqual([
            { id: expect.any(String), backendFolderId: 'fld_member_clone', name: 'Member clone' },
        ]);
        expect(link.rootPath.startsWith(managed + '/')).toBe(true);
        expect(readFileSync(join(link.rootPath, 'README.md'), 'utf8')).toBe('# Test\n');
        expect(place).not.toHaveBeenCalled();
    } finally {
        environment.mockRestore();
        place.mockRestore();
    }
});

test('DR1: project.add with backend succeeds over HTTP only for the carrying backend and an accessible Space, and emits project.spaceLink.changed', async () => {
    const f = await fixture();
    const aliceWs = await openInteractive(f, f.client.token);
    try {
        aliceWs.socket.send(JSON.stringify({ v: INTERACTIVE_VERSION, type: 'subscribe', id: 'sub-dr1', cursor: 0 }));
        await waitFor(() => aliceWs.frames.some(frame => frame.type === 'subscribed'), 'dr1 subscribed');

        // Create a brand new Space AFTER /v1/interactive opened, plus an inaccessible Space in another team.
        const freshSpace = await f.store.db.write(tx =>
            f.store.createSpace(tx, f.client.principal, f.team.id, 'Fresh Remote Space')
        );
        const otherTeam = await f.store.db.write(tx => f.store.createTeam(tx, f.admin.principal, 'Other Org'));
        const otherUser = await f.store.db.write(tx => f.store.createUser(tx, f.admin.principal, 'Other'));
        await f.store.db.write(tx =>
            f.store.setMembership(tx, f.admin.principal, otherTeam.id, otherUser.user.id, 'admin')
        );
        const forbiddenSpace = await f.store.db.write(tx =>
            f.store.createSpace(
                tx,
                { kind: 'client', backendId: f.backendId, userId: otherUser.user.id },
                otherTeam.id,
                'Forbidden Space'
            )
        );

        // Sending project.add with backend over /v1/interactive is refused so stale WS spaceIds cannot bypass fresh checks.
        aliceWs.socket.send(
            JSON.stringify({
                v: INTERACTIVE_VERSION,
                type: 'request',
                id: 'ws-linked-add',
                lane: 'control',
                method: 'POST',
                path: '/v1/commands',
                body: {
                    requestId: 'dr1-ws-denied',
                    type: 'project.add',
                    name: 'Via WS',
                    folders: [],
                    backend: { backendId: f.backendId, spaceId: freshSpace.id },
                },
            })
        );
        await waitFor(
            () => aliceWs.frames.some(frame => frame.id === 'ws-linked-add' && frame.type === 'response'),
            'ws linked add refused'
        );
        const wsResp = aliceWs.frames.find(frame => frame.id === 'ws-linked-add' && frame.type === 'response') as {
            status: number;
            body: unknown;
        };
        expect(wsResp.status).toBe(403);
        expect(wsResp.body).toMatchObject({ ok: false, requestId: 'dr1-ws-denied', error: { code: 'unauthorized' } });

        // Wrong backendId over HTTP is refused with requestId.
        const wrongBackend = await f.remote(f.client.token, 'commands', 'POST', {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                requestId: 'dr1-wrong-backend',
                type: 'project.add',
                name: 'Wrong Backend',
                folders: [],
                backend: { backendId: 'other-backend', spaceId: freshSpace.id },
            }),
        });
        expect(wrongBackend.status).toBe(403);
        expect(await wrongBackend.json()).toMatchObject({
            ok: false,
            requestId: 'dr1-wrong-backend',
            error: { code: 'unauthorized' },
        });

        // Inaccessible Space over HTTP is refused with requestId.
        const wrongSpace = await f.remote(f.client.token, 'commands', 'POST', {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                requestId: 'dr1-wrong-space',
                type: 'project.add',
                name: 'Forbidden Space',
                folders: [],
                backend: { backendId: f.backendId, spaceId: forbiddenSpace.id },
            }),
        });
        expect(wrongSpace.status).toBe(403);
        expect(await wrongSpace.json()).toMatchObject({
            ok: false,
            requestId: 'dr1-wrong-space',
            error: { code: 'unauthorized' },
        });

        // Fresh accessible Space on the carrying backend succeeds, links the project, and publishes project.spaceLink.changed.
        const okResp = await f.remote(f.client.token, 'commands', 'POST', {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                requestId: 'dr1-ok-1234',
                type: 'project.add',
                name: 'Fresh Remote Space',
                folders: [],
                backend: { backendId: f.backendId, spaceId: freshSpace.id },
            }),
        });
        expect(okResp.status).toBe(200);
        const added = (await okResp.json()) as { ok: true; requestId: string; data: { project: { id: string } } };
        expect(added.ok).toBe(true);
        const projectId = added.data.project.id;

        const { workerStoreFor } = await import('../src/backend/client');
        expect(workerStoreFor(f.h.config.dataDir).linkOf(projectId)).toMatchObject({
            projectId,
            spaceId: freshSpace.id,
        });

        await waitFor(
            () =>
                aliceWs.frames.some(
                    frame =>
                        frame.type === 'event' &&
                        (frame.event as { projectId?: string; data?: { type?: string; link?: unknown } })?.projectId ===
                            projectId &&
                        (frame.event as { data?: { type?: string } })?.data?.type === 'project.spaceLink.changed'
                ),
            'project.spaceLink.changed received over interactive feed'
        );
    } finally {
        aliceWs.socket.close();
    }
});
