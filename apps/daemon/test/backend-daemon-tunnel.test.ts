import { afterAll, afterEach, expect, spyOn, test } from 'bun:test';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BACKEND_WORKSPACE_CONFIRMATION, INTERACTIVE_SUBPROTOCOL, INTERACTIVE_VERSION } from '@clowdy/protocol';

import { BackendClientTrust } from '../src/backend/clientTrust';
import { BackendMachines } from '../src/backend/machines';
import { BackendStore } from '../src/backend/store';
import { BackendDaemonTunnel } from '../src/backend/workspace/tunnel';
import { closeFixtures, fixture } from './backend-workspace-fixture';
import { openFolder } from './fs-helpers';
import { cleanTempDirs, makeRepo, tempDir, waitFor } from './helpers';

afterAll(cleanTempDirs);
afterEach(closeFixtures);

async function setupSharedMember(f: Awaited<ReturnType<typeof fixture>>) {
    const bob = await f.store.db.write(tx => f.store.createUser(tx, f.admin.principal, 'Bob'));
    // Bob confirms his own account client independently of the machine owner's share.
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
    const carol = await f.store.db.write(tx => f.store.createUser(tx, f.admin.principal, 'Carol'));
    await f.store.db.write(tx => f.store.setMembership(tx, f.admin.principal, f.team.id, bob.user.id, 'member'));
    await f.store.db.write(tx => f.store.setMembership(tx, f.admin.principal, f.team.id, carol.user.id, 'member'));
    await f.store.db.write(tx => f.machines.update(tx, f.client.principal, f.machine.id, { teamId: f.team.id }, false));
    const grantPath = `/v1/machines/${f.machine.id}/workspace-grants/${bob.user.id}`;
    expect(
        (
            await f.call(f.client.token, grantPath, 'PUT', {
                body: JSON.stringify({ confirmation: BACKEND_WORKSPACE_CONFIRMATION }),
                headers: { 'content-type': 'application/json' },
            })
        ).status
    ).toBe(200);
    return { bob, carol, grantPath };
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

test('Stage B2: unified tunnel streams interactive WS, actor-isolates shared machines, enforces ownerOnly, and revokes immediately', async () => {
    const f = await fixture();
    const { bob, carol, grantPath } = await setupSharedMember(f);

    // Carol has machine share access only (no workspace grant): denied everywhere.
    expect((await f.remote(carol.credential.token, 'health')).status).toBe(403);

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
    expect(
        (
            await f.call(f.client.token, `/v1/machines/${f.machine.id}/spaces`, 'POST', {
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ spaceId: f.space.id, granted: true }),
            })
        ).status
    ).toBe(200);
    // Owner and Bob run interactive WebSocket tunnels in parallel.
    const aliceWs = await openInteractive(f, f.client.token);
    const bobWs = await openInteractive(f, bob.credential.token);

    try {
        aliceWs.socket.send(JSON.stringify({ v: INTERACTIVE_VERSION, type: 'subscribe', id: 'sub-a', cursor: 0 }));
        bobWs.socket.send(JSON.stringify({ v: INTERACTIVE_VERSION, type: 'subscribe', id: 'sub-b', cursor: 0 }));
        await waitFor(() => bobWs.frames.some(frame => frame.type === 'subscribed'), 'bob subscribed');

        // Same requestId from Bob and Alice uses separate actor-scoped idempotency cache entries!
        aliceWs.socket.send(
            JSON.stringify({
                v: INTERACTIVE_VERSION,
                type: 'request',
                id: 'req-a1',
                lane: 'control',
                method: 'POST',
                path: '/v1/commands',
                body: {
                    requestId: 'shared-req-id-1234',
                    type: 'chat.create',
                    projectId: shared.project.id,
                    title: 'Alice Private Chat',
                },
            })
        );
        bobWs.socket.send(
            JSON.stringify({
                v: INTERACTIVE_VERSION,
                type: 'request',
                id: 'req-b1',
                lane: 'control',
                method: 'POST',
                path: '/v1/commands',
                body: {
                    requestId: 'shared-req-id-1234',
                    type: 'chat.create',
                    projectId: shared.project.id,
                    title: 'Bob Private Chat',
                },
            })
        );

        await waitFor(
            () =>
                aliceWs.frames.some(frame => frame.id === 'req-a1' && frame.type === 'response') &&
                bobWs.frames.some(frame => frame.id === 'req-b1' && frame.type === 'response'),
            'both chat.create responses'
        );
        const aliceChat = (
            aliceWs.frames.find(frame => frame.id === 'req-a1' && frame.type === 'response') as {
                body: { data: { chat: { id: string; title: string } } };
            }
        ).body.data.chat;
        const bobChat = (
            bobWs.frames.find(frame => frame.id === 'req-b1' && frame.type === 'response') as {
                body: { data: { chat: { id: string; title: string } } };
            }
        ).body.data.chat;

        expect(aliceChat.id).not.toBe(bobChat.id);
        expect(bobChat.title).toBe('Bob Private Chat');

        // Snapshot over HTTP reflects strict Space + creator isolation (no unlinked project, no Alice chat in Bob's snapshot).
        const bobSnapshot = (await (await f.remote(bob.credential.token, 'snapshot')).json()) as {
            home?: string;
            projects: { id: string }[];
            activity: { chats: { id: string }[] };
        };
        expect(bobSnapshot.home).toBeUndefined();
        expect(bobSnapshot.projects.map(p => p.id)).toEqual([shared.project.id]);
        expect(bobSnapshot.activity.chats.map(c => c.id)).toEqual([bobChat.id]);

        const aliceSnapshot = (await (await f.remote(f.client.token, 'snapshot')).json()) as {
            home?: string;
            projects: { id: string }[];
            activity: { chats: { id: string }[] };
        };
        expect(aliceSnapshot.home).toBeTruthy();
        expect(aliceSnapshot.projects.map(p => p.id)).toContain(secretLocal.project.id);
        expect(aliceSnapshot.activity.chats.map(c => c.id)).toContain(aliceChat.id);
        expect(aliceSnapshot.activity.chats.map(c => c.id)).not.toContain(bobChat.id);

        // Bob never received Alice's chat event in his interactive subscription!
        await waitFor(
            () => bobWs.frames.some(frame => frame.type === 'event' && JSON.stringify(frame).includes(bobChat.id)),
            'bob saw own chat event'
        );
        expect(bobWs.frames.some(frame => frame.type === 'event' && JSON.stringify(frame).includes(aliceChat.id))).toBe(
            false
        );

        // Admin routes denied on tunnel for ALL callers, including owner.
        expect((await f.remote(f.client.token, 'power')).status).toBe(400);
        expect((await f.remote(f.client.token, 'shutdown', 'POST')).status).toBe(400);

        // Admin route also denied inside interactive WS (owner and member alike).
        bobWs.socket.send(
            JSON.stringify({
                v: INTERACTIVE_VERSION,
                type: 'request',
                id: 'req-admin',
                lane: 'control',
                method: 'GET',
                path: '/v1/power',
            })
        );
        await waitFor(
            () => bobWs.frames.some(frame => frame.id === 'req-admin' && frame.type === 'response'),
            'admin denied in interactive WS'
        );
        const adminResp = bobWs.frames.find(frame => frame.id === 'req-admin' && frame.type === 'response') as {
            status: number;
        };
        expect(adminResp.status).toBe(403);

        // Owner-only routes & commands blocked for Bob (403) while permitted for Alice owner!
        expect(
            (
                await f.remote(bob.credential.token, `projects/${shared.project.id}/git/push`, 'POST', {
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ folderId: shared.folderId }),
                })
            ).status
        ).toBe(403);
        expect(
            (
                await f.remote(bob.credential.token, 'commands', 'POST', {
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ requestId: 'bob-add-proj', type: 'project.add', name: 'Illegal' }),
                })
            ).status
        ).toBe(403);
        expect(
            (
                await f.remote(bob.credential.token, 'commands', 'POST', {
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({
                        requestId: 'bob-allow-always',
                        type: 'run.decide',
                        runId: 'run_fake',
                        approvalId: 'app_1',
                        decision: 'allow_always',
                    }),
                })
            ).status
        ).toBe(403);

        // Project attachment upload & read over the tunnel works natively!
        const uploaded = await f.remote(
            bob.credential.token,
            `projects/${shared.project.id}/attachments?name=hi.txt`,
            'POST',
            {
                body: 'tunnel-attachment-bytes',
            }
        );
        expect(uploaded.status).toBe(200);
        const attachment = (await uploaded.json()) as { id: string };
        const readAttachment = await f.remote(
            bob.credential.token,
            `projects/${shared.project.id}/attachments/${attachment.id}`
        );
        expect(readAttachment.status).toBe(200);
        expect(await readAttachment.text()).toBe('tunnel-attachment-bytes');

        // fs/watch-socket WebSocket streams file changes and closes immediately upon grant revocation!
        const watchFrames: string[] = [];
        const watchSocket = new WebSocket(
            `${f.url.replace(/^http/, 'ws')}/v1/machines/${f.machine.id}/daemon/v1/projects/${shared.project.id}/fs/watch-socket?folderId=${shared.folderId}`,
            {
                protocols: ['clowdy.fs-watch.v1'],
                headers: { authorization: `Bearer ${bob.credential.token}`, 'x-clowdy-backend-protocol': '1' },
            } as never
        );
        watchSocket.onmessage = event => {
            if (typeof event.data === 'string') watchFrames.push(event.data);
        };
        await waitFor(() => watchSocket.readyState === WebSocket.OPEN, 'watch socket open');
        writeFileSync(join(shared.dir, 'watched.txt'), 'hello');
        await waitFor(() => watchFrames.some(frame => frame.includes('watched.txt')), 'watch change delivered');

        // Revoking Bob's grant closes BOTH Bob's interactive WS and watch WS immediately, while Alice stays connected!
        expect((await f.call(f.client.token, grantPath, 'DELETE')).status).toBe(200);
        await waitFor(
            () => bobWs.socket.readyState === WebSocket.CLOSED && watchSocket.readyState === WebSocket.CLOSED,
            'bob sockets closed after revoke'
        );
        expect(aliceWs.socket.readyState).toBe(WebSocket.OPEN);
    } finally {
        aliceWs.socket.close();
        bobWs.socket.close();
    }
});

test('Stage B3: POST /v1/machines/:id/spaces/:spaceId/ensure provisions folders idempotently and enforces Space access', async () => {
    const f = await fixture();
    const { bob, carol } = await setupSharedMember(f);

    // Selected-space restriction excludes Bob from another Space even with a machine workspace grant.
    const privateSpace = await f.store.db.write(tx =>
        f.store.createSpace(tx, f.client.principal, f.team.id, 'Leadership')
    );
    const ungrantedSpace = await f.store.db.write(tx =>
        f.store.createSpace(tx, f.client.principal, f.team.id, 'Ungranted')
    );
    const localRepo = join(f.h.daemon.services.config.projectsDir, 'repo-plain');
    mkdirSync(localRepo, { recursive: true });
    writeFileSync(join(localRepo, 'README.md'), '# Eng');

    // Before granting f.space.id on the machine, ensure refuses with 403 (even for owner).
    expect(
        (await f.call(f.client.token, `/v1/machines/${f.machine.id}/spaces/${f.space.id}/ensure`, 'POST')).status
    ).toBe(403);
    await f.store.db.write(tx => f.machines.setSpaceGrant(tx, f.client.principal, f.machine.id, f.space.id, true));
    // An ungranted Space visible to Bob still fails with 403!
    expect(
        (await f.call(bob.credential.token, `/v1/machines/${f.machine.id}/spaces/${ungrantedSpace.id}/ensure`, 'POST'))
            .status
    ).toBe(403);
    // Malformed JSON and non-owner personal gitIdentities fail cleanly (400 / 403).
    expect(
        (
            await f.call(bob.credential.token, `/v1/machines/${f.machine.id}/spaces/${f.space.id}/ensure`, 'POST', {
                body: '{broken-json',
                headers: { 'content-type': 'application/json' },
            })
        ).status
    ).toBe(400);
    expect(
        (
            await f.call(bob.credential.token, `/v1/machines/${f.machine.id}/spaces/${f.space.id}/ensure`, 'POST', {
                body: JSON.stringify({ gitIdentities: { fld_space_1: 'personal' } }),
                headers: { 'content-type': 'application/json' },
            })
        ).status
    ).toBe(403);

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

    // Selected-space member check: restrict Bob away from privateSpace.
    await f.store.db.write(tx =>
        f.store.setMembership(tx, f.admin.principal, f.team.id, bob.user.id, {
            role: 'member',
            spaceAccess: 'selected',
            spaceIds: [f.space.id],
        })
    );
    expect(
        (await f.call(bob.credential.token, `/v1/machines/${f.machine.id}/spaces/${privateSpace.id}/ensure`, 'POST'))
            .status
    ).toBe(404);
    expect(
        (await f.call(carol.credential.token, `/v1/machines/${f.machine.id}/spaces/${f.space.id}/ensure`, 'POST'))
            .status
    ).toBe(403);

    // Concurrent ensure calls serialize and converge on the same linked projectId!
    const [r1, r2] = await Promise.all([
        f.call(bob.credential.token, `/v1/machines/${f.machine.id}/spaces/${f.space.id}/ensure`, 'POST'),
        f.call(bob.credential.token, `/v1/machines/${f.machine.id}/spaces/${f.space.id}/ensure`, 'POST'),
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
    const r3 = await f.call(bob.credential.token, `/v1/machines/${f.machine.id}/spaces/${f.space.id}/ensure`, 'POST');
    expect(r3.status).toBe(200);
    const e3 = (await r3.json()) as { projectId: string; folders: { id: string; backendFolderId: string }[] };
    expect(e3.projectId).toBe(e1.projectId);
    expect(e3.folders.map(x => x.backendFolderId)).toEqual(['fld_space_1', 'fld_space_2']);

    // Bob immediately reads & writes files and creates a native chat in the ensured project via the tunnel!
    const created = await f.remote(bob.credential.token, 'commands', 'POST', {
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

test('workspace tunnel intersects actor.spaceIds with machine_grants and drops held access when Space grant is revoked', async () => {
    const f = await fixture();
    const { bob } = await setupSharedMember(f);
    const grantedProject = openFolder(f.h, { 'a.txt': 'ok' });
    await f.h.fetch(`/v1/backend-worker/links/${grantedProject.project.id}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ backendId: f.backendId, spaceId: f.space.id }),
    });
    expect(
        (
            await f.call(f.client.token, `/v1/machines/${f.machine.id}/spaces`, 'POST', {
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ spaceId: f.space.id, granted: true }),
            })
        ).status
    ).toBe(200);
    const beforeSnap = (await (await f.remote(bob.credential.token, 'snapshot')).json()) as {
        projects: { id: string }[];
    };
    expect(beforeSnap.projects.map(p => p.id)).toEqual([grantedProject.project.id]);

    const held = await openInteractive(f, bob.credential.token);

    // Revoking the machine's Space grant excludes the project from Bob's tunnel snapshot and closes held streams.
    expect(
        (
            await f.call(f.client.token, `/v1/machines/${f.machine.id}/spaces`, 'POST', {
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ spaceId: f.space.id, granted: false }),
            })
        ).status
    ).toBe(200);

    await waitFor(() => held.socket.readyState === WebSocket.CLOSED, 'held socket closed on Space grant revocation');
    const afterSnap = (await (await f.remote(bob.credential.token, 'snapshot')).json()) as {
        projects: { id: string }[];
    };
    expect(afterSnap.projects).toEqual([]);
});

test('interactive tunnel enforces parseBackendWorkspaceBody for owner and member, delivers >1 MiB responses, and accepts >256 KiB JSON routes', async () => {
    const f = await fixture();
    const { bob } = await setupSharedMember(f);
    const repoDir = makeRepo(tempDir('tunnel-big-git'), 'big');
    const { project: sharedProject } = f.h.ok('project.add', { name: 'Big', folders: [repoDir] });
    const shared = { project: sharedProject, folderId: sharedProject.folders[0]!.id };
    const localBig = openFolder(f.h, { 'readme.txt': 'ok' });
    const chunkText = 'd'.repeat(80_000);
    for (let i = 0; i < 20; i++) {
        f.h.ok('task.create', {
            projectId: localBig.project.id,
            title: `Big task ${i}`,
            description: chunkText,
        });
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
    expect(
        (
            await f.call(f.client.token, `/v1/machines/${f.machine.id}/spaces`, 'POST', {
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ spaceId: f.space.id, granted: true }),
            })
        ).status
    ).toBe(200);
    // Bob cannot open fs/watch-socket on Alice's private workspace!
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

    // Interactive WS permits owner administration, denies it to members, and rejects forbidden flags.
    const aliceWs = await openInteractive(f, f.client.token);
    const bobWs = await openInteractive(f, bob.credential.token);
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
        const memberAgent = await sendReq(bobWs, 'member-agent', 'POST', '/v1/commands', {
            requestId: 'r-member-agent-add',
            type: 'agent.add',
            id: 'member-agent',
            name: 'Member agent',
            command: 'sh',
            args: [],
        });
        expect(memberAgent.status).toBe(403);

        const badCmd2 = await sendReq(aliceWs, 'bad-2', 'POST', '/v1/commands', {
            requestId: 'r-del-ws',
            type: 'chat.delete',
            chatId: 'cht_1',
            removeWorkspace: true,
        });
        expect(badCmd2.status).toBe(400);

        const badCmd3 = await sendReq(bobWs, 'bad-3', 'POST', '/v1/commands', {
            requestId: 'r-rem-ws',
            type: 'workspace.remove',
            projectId: shared.project.id,
            folderId: shared.folderId,
            path: '/tmp/tree',
            chatDisposition: 'archive',
        });
        expect(badCmd3.status).toBe(400);

        // >1 MiB JSON response (~1.6 MiB) delivered intact over tunneled /v1/interactive without dropping or closing!
        const bigResp = await sendReq(aliceWs, 'big-resp', 'GET', `/v1/projects/${localBig.project.id}/snapshot`);
        expect(bigResp.type).toBe('response');
        expect(bigResp.status).toBe(200);
        expect(JSON.stringify(bigResp.body).length).toBeGreaterThan(1_200_000);

        // Socket remains open and usable after the >1 MiB response.
        const followUp = await sendReq(aliceWs, 'after-big', 'GET', '/v1/health');
        expect(followUp.status).toBe(200);

        // Archiving the Space changes tunnel epochs and closes Bob's held interactive socket.
        await f.store.db.write(tx =>
            f.store.updateSpace(tx, f.client.principal, f.team.id, f.space.id, { archived: true })
        );
        await waitFor(() => bobWs.socket.readyState === WebSocket.CLOSED, 'bob socket closed on Space archive');
    } finally {
        aliceWs.socket.close();
        bobWs.socket.close();
    }
});

test('space-ensure supports >16 KiB control payloads without tripping 4002 and records folder_links', async () => {
    const f = await fixture();
    await f.store.db.write(tx => f.machines.setSpaceGrant(tx, f.client.principal, f.machine.id, f.space.id, true));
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
    await f.store.db.write(tx => f.machines.setSpaceGrant(tx, f.client.principal, f.machine.id, f.space.id, true));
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
                operations: ['health'],
            })
        );
        await waitFor(() => peer.data.ready, 'tunnel ready');
        const reqPromise = tunnel.request(
            f.client.token,
            f.machine.id,
            new Request('http://127.0.0.1/v1/health'),
            'health',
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

test('WorkerSpaceEnsurer records folder_links for provisioned checkouts and isolates concurrent owner vs non-owner calls', async () => {
    const f = await fixture();
    const { WorkerSpaceEnsurer } = await import('../src/backend/worker/spaceEnsure');
    const { workerStoreFor } = await import('../src/backend/client');
    const ws = workerStoreFor(f.h.daemon.services.config.dataDir);
    const membership = ws.membership(f.backendId)!;
    const managed = join(f.h.daemon.services.config.dataDir, 'managed-test-links');
    const ensurer = new WorkerSpaceEnsurer(f.h.daemon.services, ws, managed);

    // Concurrent non-owner failure must not reject owner's concurrent ensure with a mapped folder, and vice versa.
    const existing = join(f.h.daemon.services.config.projectsDir, 'mapped-owner');
    mkdirSync(existing, { recursive: true });
    ws.mapFolder(f.backendId, f.space.id, 'fld_mapped', existing);
    const [nonOwnerRes, ownerRes] = await Promise.allSettled([
        ensurer.ensure(membership, {
            spaceId: f.space.id,
            spaceName: 'Space',
            folders: [{ id: 'fld_unmapped', name: 'Unmapped', git: { url: 'https://github.com/org/private.git' } }],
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
