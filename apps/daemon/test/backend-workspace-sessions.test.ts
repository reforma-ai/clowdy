import { afterAll, afterEach, expect, setSystemTime, test } from 'bun:test';
import { readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
    BACKEND_WORKSPACE_CONFIRMATION,
    BACKEND_WORKSPACE_LIVE_OPERATIONS,
    FS_VERSION_HEADER,
    MAX_BACKEND_WORKSPACE_WRITE_BYTES,
} from '@clowdy/protocol';

import { BackendChats } from '../src/backend/chats';
import { BackendTasks } from '../src/backend/tasks';
import { WorkspaceSessions } from '../src/backend/workspace/sessions';
import { Credit, creditedStream, encodeChunk, pump, WINDOW } from '../src/backend/workspace/wire';
import { cleanup, closeFixtures, fixture, frames, idOf, isEvent } from './backend-workspace-fixture';
import { openFolder } from './fs-helpers';
import { cleanTempDirs, tempDir } from './helpers';

import type { BackendWorkspaceSession } from '@clowdy/protocol';

afterAll(cleanTempDirs);
afterEach(closeFixtures);

test('a receiver that stops reading stops the sender after its window', async () => {
    let produced = 0;
    const source = new ReadableStream<Uint8Array>({
        pull: c => {
            produced += 64 * 1024;
            c.enqueue(new Uint8Array(64 * 1024));
        },
    });
    const credit = new Credit();
    const received = creditedStream(
        bytes => credit.grant(bytes),
        () => credit.close()
    );
    let sent = 0;
    void pump(
        source,
        credit,
        frame => {
            sent += frame.length - 36;
            return received.push(frame.slice(36));
        },
        '00000000-0000-4000-8000-000000000000'
    );
    await Bun.sleep(50);
    // The unread queue holds at most one window and the sender has at most one more outstanding.
    expect(sent).toBeLessThanOrEqual(2 * WINDOW);
    expect(produced).toBeLessThanOrEqual(2 * WINDOW + 2 * 64 * 1024);
    const reader = received.stream.getReader();
    for (let read = 0; read < 4 * WINDOW; ) read += (await reader.read()).value!.length;
    expect(sent).toBeGreaterThanOrEqual(4 * WINDOW);
    await reader.cancel();
});

test('closing the channel cancels a stalled upload source', async () => {
    let cancelled = false;
    const source = new ReadableStream<Uint8Array>({
        cancel: () => {
            cancelled = true;
        },
    });
    const credit = new Credit();
    const sending = pump(source, credit, () => true, '00000000-0000-4000-8000-000000000000');
    credit.close();
    expect(await sending).toBe('stopped');
    expect(cancelled).toBe(true);
});

test('owner reads the native daemon health and snapshot with native status and content', async () => {
    const f = await fixture();
    expect(f.session.operations).toEqual([...BACKEND_WORKSPACE_LIVE_OPERATIONS]);
    const remoteHealth = await f.remote(f.client.token, f.session.id, 'health');
    expect(remoteHealth.status).toBe(200);
    expect(remoteHealth.headers.get('content-type')).toContain('application/json');
    expect(await remoteHealth.json()).toEqual(await (await f.h.fetch('/v1/health')).json());
    const remoteSnapshot = await f.remote(f.client.token, f.session.id, 'snapshot');
    expect(remoteSnapshot.status).toBe(200);
    expect(await remoteSnapshot.json()).toEqual(await (await f.h.fetch('/v1/snapshot')).json());
});

test('live daemon events stream through the session and resume from a cursor or Last-Event-ID', async () => {
    const f = await fixture();
    const response = await f.remote(f.client.token, f.session.id, 'events');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const live = frames(response.body!);
    const first = openFolder(f.h, { 'a.txt': 'a' });
    const frame = await live.until(isEvent);
    expect(frame).toContain(first.project.id);
    const cursor = idOf(frame);
    expect(cursor).toBeGreaterThan(0);
    await live.cancel();

    // Missed while disconnected, then replayed by both resume forms, exactly as the native stream does.
    const second = openFolder(f.h, { 'b.txt': 'b' });
    for (const resume of [
        () => f.remote(f.client.token, f.session.id, `events?cursor=${cursor}`),
        () => f.remote(f.client.token, f.session.id, 'events', 'GET', { headers: { 'last-event-id': String(cursor) } }),
    ]) {
        const replay = frames((await resume()).body!);
        const missed = await replay.until(text => isEvent(text) && text.includes(second.project.id));
        expect(idOf(missed)).toBeGreaterThan(cursor);
        expect(replay.seen.filter(isEvent).every(text => idOf(text) > cursor)).toBe(true);
        await replay.cancel();
    }

    const ahead = await f.remote(f.client.token, f.session.id, 'events?cursor=999999999');
    const local = await f.h.fetch('/v1/events?cursor=999999999');
    expect(ahead.status).toBe(410);
    expect(await ahead.json()).toEqual(await local.json());
});

test('files list, read and write through the session with native versions and errors', async () => {
    const f = await fixture();
    const big = new Uint8Array(3 * 1024 * 1024).map((_, i) => i % 251);
    const folder = openFolder(f.h, { 'a.txt': 'hello', 'src/b.ts': 'b', 'big.bin': big });
    const base = `projects/${folder.project.id}/fs`;
    const q = (params: Record<string, string>) => new URLSearchParams({ folderId: folder.folderId, ...params });

    const listed = await f.remote(f.client.token, f.session.id, `${base}/list?${q({ depth: '2' })}`);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual(await (await f.h.fetch(`/v1/${base}/list?${q({ depth: '2' })}`)).json());

    const read = await f.remote(f.client.token, f.session.id, `${base}/file?${q({ path: 'a.txt' })}`);
    const localRead = await f.h.fetch(`/v1/${base}/file?${q({ path: 'a.txt' })}`);
    expect(read.status).toBe(200);
    for (const header of [FS_VERSION_HEADER, 'content-type', 'x-content-type-options', 'content-security-policy'])
        expect(read.headers.get(header)).toBe(localRead.headers.get(header));
    expect(await read.text()).toBe('hello');
    const version = read.headers.get(FS_VERSION_HEADER)!;

    // Larger than the credit window: the stream arrives whole and in order.
    const bigRead = await f.remote(f.client.token, f.session.id, `${base}/file?${q({ path: 'big.bin' })}`);
    expect(new Uint8Array(await bigRead.arrayBuffer())).toEqual(big);

    const written = await f.remote(f.client.token, f.session.id, `${base}/file?${q({ path: 'a.txt' })}`, 'PUT', {
        body: 'changed remotely',
        headers: { 'if-match': version },
    });
    expect(written.status).toBe(200);
    const { version: next } = (await written.json()) as { version: string };
    expect(readFileSync(join(folder.dir, 'a.txt'), 'utf8')).toBe('changed remotely');

    const oversizedVersion = await f.remote(
        f.client.token,
        f.session.id,
        `${base}/file?${q({ path: 'a.txt' })}`,
        'PUT',
        {
            body: 'must not overwrite',
            headers: { 'if-match': 'x'.repeat(1025) },
        }
    );
    expect(oversizedVersion.status).toBe(400);
    expect(readFileSync(join(folder.dir, 'a.txt'), 'utf8')).toBe('changed remotely');

    const stale = await f.remote(f.client.token, f.session.id, `${base}/file?${q({ path: 'a.txt' })}`, 'PUT', {
        body: 'lost update',
        headers: { 'if-match': version },
    });
    expect(stale.status).toBe(409);
    const conflict = (await stale.json()) as { error: { details: { reason: string; currentVersion: string } } };
    expect(conflict.error.details).toMatchObject({ reason: 'version', currentVersion: next });
    expect(readFileSync(join(folder.dir, 'a.txt'), 'utf8')).toBe('changed remotely');

    const exists = await f.remote(f.client.token, f.session.id, `${base}/file?${q({ path: 'a.txt' })}`, 'PUT', {
        body: 'x',
        headers: { 'if-none-match': '*' },
    });
    expect(exists.status).toBe(409);

    // A multi-chunk upload under the remote write limit.
    const upload = new Uint8Array(2 * 1024 * 1024 + 7).map((_, i) => (i * 7) % 256);
    const created = await f.remote(f.client.token, f.session.id, `${base}/file?${q({ path: 'new/up.bin' })}`, 'PUT', {
        body: upload,
        headers: { 'if-none-match': '*' },
    });
    expect(created.status).toBe(200);
    expect(new Uint8Array(readFileSync(join(folder.dir, 'new/up.bin')))).toEqual(upload);

    const tooLarge = await f.remote(f.client.token, f.session.id, `${base}/file?${q({ path: 'huge.bin' })}`, 'PUT', {
        body: new Uint8Array(MAX_BACKEND_WORKSPACE_WRITE_BYTES + 1),
    });
    expect(tooLarge.status).toBe(413);

    // The native folder boundary still applies to links, and the backend refuses traversal before any call.
    const outside = tempDir('outside');
    writeFileSync(join(outside, 'secret.txt'), 'secret');
    symlinkSync(join(outside, 'secret.txt'), join(folder.dir, 'link.txt'));
    const linked = await f.remote(f.client.token, f.session.id, `${base}/file?${q({ path: 'link.txt' })}`);
    expect(linked.status).toBe(400);
    expect(((await linked.json()) as { error: { details: { reason: string } } }).error.details.reason).toBe('outside');
    for (const target of [
        `${base}/file?${q({ path: '../secret.txt' })}`,
        `${base}/move?${q({})}`,
        `${base}/search?${q({})}`,
        'commands',
        'terminals/term_1/stream',
        `projects/${folder.project.id}/path/resolve?${q({ path: '~' })}`,
    ])
        expect((await f.remote(f.client.token, f.session.id, target)).status).toBe(400);
    // Sessions take POST for the JSON file operations only; commands are refused by the policy before the machine.
    expect((await f.remote(f.client.token, f.session.id, 'commands', 'POST', { body: '{}' })).status).toBe(400);
});

test('file watch streams native changes and cancellation releases backend and worker slots', async () => {
    const f = await fixture();
    const folder = openFolder(f.h, { 'a.txt': 'a' });
    const watchTarget = `projects/${folder.project.id}/fs/watch?folderId=${folder.folderId}`;
    const watch = frames((await f.remote(f.client.token, f.session.id, watchTarget)).body!);
    await Bun.sleep(300);
    writeFileSync(join(folder.dir, 'watched.txt'), 'w');
    expect(await watch.until(text => text.includes('watched.txt'))).toContain('"changes"');
    await watch.cancel();

    // Each session admits 8 open requests and each worker 16: cancelled streams must give theirs back on both sides.
    const other = await f.connect(f.client.token);
    for (let round = 0; round < 3; round++) {
        const streams = [];
        for (const s of [f.session, other])
            for (let i = 0; i < 8; i++) {
                const response = await f.remote(f.client.token, s.id, 'events');
                expect(response.status).toBe(200);
                streams.push(frames(response.body!));
            }
        expect((await f.remote(f.client.token, f.session.id, 'events')).status).toBe(409);
        // A third session on the same machine is refused by the machine limit, not passed on to break the worker.
        const third = await f.connect(f.client.token);
        expect((await f.remote(f.client.token, third.id, 'events')).status).toBe(409);
        for (const stream of streams) await stream.cancel();
        await Bun.sleep(100);
    }
    expect((await f.remote(f.client.token, f.session.id, 'health')).status).toBe(200);
});

test('revoking a member grant closes open streams at once and stops new reads, without revival', async () => {
    const f = await fixture();
    const member = f.store.createUser(f.admin.principal, 'Member');
    const team = f.store.createTeam(f.admin.principal, 'Team', f.user.id);
    f.store.setMembership(f.admin.principal, team.id, member.user.id, 'member');
    f.machines.update(f.client.principal, f.machine.id, { teamId: team.id }, false);
    expect((await f.open(member.credential.token)).status).toBe(403);
    const grant = () =>
        f.call(f.client.token, `/v1/machines/${f.machine.id}/workspace-grants/${member.user.id}`, 'PUT', {
            body: JSON.stringify({ confirmation: BACKEND_WORKSPACE_CONFIRMATION }),
            headers: { 'content-type': 'application/json' },
        });
    expect((await grant()).status).toBe(200);
    const session = (await (await f.open(member.credential.token)).json()) as BackendWorkspaceSession;
    const folder = openFolder(f.h, { 'a.txt': 'a' });
    const events = frames((await f.remote(member.credential.token, session.id, 'events')).body!);
    const watch = frames(
        (
            await f.remote(
                member.credential.token,
                session.id,
                `projects/${folder.project.id}/fs/watch?folderId=${folder.folderId}`
            )
        ).body!
    );
    expect((await f.remote(f.client.token, session.id, 'health')).status).toBe(403);
    openFolder(f.h, { 'b.txt': 'b' });
    await events.until(isEvent);

    const revoked = await f.call(
        f.client.token,
        `/v1/machines/${f.machine.id}/workspace-grants/${member.user.id}`,
        'DELETE'
    );
    expect(revoked.status).toBe(200);
    // The revocation request itself closes the streams; the 250 ms sweep is only the fallback.
    expect(await events.closedWithin(150)).toBe(true);
    expect(await watch.closedWithin(150)).toBe(true);
    expect((await grant()).status).toBe(200);
    const path = `projects/${folder.project.id}/fs/file?folderId=${folder.folderId}&path=a.txt`;
    expect((await f.remote(member.credential.token, session.id, path)).status).toBe(404);
    const fresh = (await (await f.open(member.credential.token)).json()) as BackendWorkspaceSession;
    expect(await (await f.remote(member.credential.token, fresh.id, path)).text()).toBe('a');
});

test('credential revocation closes a stream and the administrator cannot open a workspace', async () => {
    const f = await fixture();
    expect((await f.open(f.admin.token)).status).toBe(403);
    const events = frames((await f.remote(f.client.token, f.session.id, 'events')).body!);
    expect((await f.call(f.client.token, '/v1/session/revoke', 'POST')).status).toBe(200);
    expect(await events.closedWithin(350)).toBe(true);
    expect((await f.remote(f.client.token, f.session.id, 'health')).status).toBe(401);
});

test('sessions renew while authorized and expiry closes their streams', async () => {
    const f = await fixture();
    const renewed = await f.call(f.client.token, `/v1/workspace-sessions/${f.session.id}/renew`, 'POST');
    expect(renewed.status).toBe(200);
    const { expiresAt } = (await renewed.json()) as BackendWorkspaceSession;
    expect(expiresAt).toBeGreaterThanOrEqual(f.session.expiresAt);
    const member = f.store.createUser(f.admin.principal, 'Other');
    expect((await f.call(member.credential.token, `/v1/workspace-sessions/${f.session.id}/renew`, 'POST')).status).toBe(
        403
    );
    const events = frames((await f.remote(f.client.token, f.session.id, 'events')).body!);
    setSystemTime(new Date(expiresAt + 1000));
    expect(await events.closedWithin(600)).toBe(true);
    expect((await f.call(f.client.token, `/v1/workspace-sessions/${f.session.id}/renew`, 'POST')).status).toBe(404);
});

test('worker credential rotation ends open streams, reconnects and never revives the old session', async () => {
    const f = await fixture();
    const events = frames((await f.remote(f.client.token, f.session.id, 'events')).body!);
    const code = f.machines.createPairing(f.client.principal).code;
    const state = (await (await f.h.fetch('/v1/backend-worker')).json()) as { memberships: { url: string }[] };
    expect(
        (
            await f.h.fetch('/v1/backend-worker/pair', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ url: state.memberships[0]!.url, code, name: 'Workspace again' }),
            })
        ).status
    ).toBe(200);
    expect(await events.closedWithin(1000)).toBe(true);
    expect((await f.remote(f.client.token, f.session.id, 'health')).status).toBe(404);
    const next = await f.connect(f.client.token);
    const live = frames((await f.remote(f.client.token, next.id, 'events')).body!);
    const folder = openFolder(f.h, { 'c.txt': 'c' });
    expect(await live.until(isEvent)).toContain(folder.project.id);
    await live.cancel();
    expect((await f.call(f.client.token, `/v1/workspace-sessions/${next.id}`, 'DELETE')).status).toBe(200);
    expect((await f.remote(f.client.token, next.id, 'health')).status).toBe(404);
});

test('disabling and restoring the owner does not revive an existing session', async () => {
    const f = await fixture();
    const other = f.store.createUser(f.admin.principal, 'Another admin');
    f.store.setMembership(f.admin.principal, f.team.id, other.user.id, 'admin');
    expect(() =>
        f.store.db.transaction(() => {
            f.store.setUserDisabled(f.admin.principal, f.user.id, true);
            throw new Error('rollback');
        })()
    ).toThrow('rollback');
    expect((await f.remote(f.client.token, f.session.id, 'health')).status).toBe(200);
    f.store.setUserDisabled(f.admin.principal, f.user.id, true);
    f.store.setUserDisabled(f.admin.principal, f.user.id, false);
    expect((await f.remote(f.client.token, f.session.id, 'health')).status).toBe(404);
    expect((await f.open(f.client.token)).status).toBe(200);
});

test('non-workspace requests retain the listener body limit even when their route ignores the body', async () => {
    const f = await fixture();
    const response = await f.call(f.client.token, '/v1/session/revoke', 'POST', { body: 'x'.repeat(256 * 1024 + 1) });
    expect(response.status).toBe(413);
    expect((await f.remote(f.client.token, f.session.id, 'health')).status).toBe(200);
});

test('a worker ending before response headers closes the request instead of leaving it pending', async () => {
    const f = await fixture();
    const paired = f.machines.pair({
        code: f.machines.createPairing(f.client.principal).code,
        machineKey: 'malformed-fixture',
        name: 'Fixture',
        platform: 'darwin',
        arch: 'arm64',
    });
    const socket = new WebSocket(`${f.url.replace('http:', 'ws:')}/v1/workspace-worker/connect`, {
        headers: { authorization: `Bearer ${paired.credential.token}`, 'x-clowdy-backend-protocol': '1' },
    } as unknown as string[]);
    cleanup.push(() => socket.close());
    const ready = new Promise<void>((resolve, reject) => {
        socket.onerror = () => reject(new Error('Worker socket failed'));
        socket.onmessage = event => {
            const message = JSON.parse(String(event.data));
            if (message.type === 'bound') {
                socket.send(
                    JSON.stringify({
                        type: 'ready',
                        backendId: f.store.backendId,
                        machineId: paired.machine.id,
                        operations: BACKEND_WORKSPACE_LIVE_OPERATIONS,
                    })
                );
                resolve();
            } else if (message.type === 'request') socket.send(JSON.stringify({ type: 'end', id: message.id }));
        };
    });
    await ready;
    let opened: Response | undefined;
    for (let i = 0; i < 100; i++) {
        opened = await f.call(f.client.token, `/v1/machines/${paired.machine.id}/workspace-sessions`, 'POST');
        if (opened.ok) break;
        await Bun.sleep(10);
    }
    expect(opened!.status).toBe(200);
    const session = (await opened!.json()) as BackendWorkspaceSession;
    const response = await Promise.race([
        f.remote(f.client.token, session.id, 'health'),
        Bun.sleep(2000).then(() => {
            throw new Error('Request did not settle');
        }),
    ]);
    expect(response.status).toBe(404);
});

test('revoking a session interrupts a finite response still queued after worker completion', async () => {
    const f = await fixture();
    const paired = f.machines.pair({
        code: f.machines.createPairing(f.client.principal).code,
        machineKey: 'queued-fixture',
        name: 'Queued fixture',
        platform: 'darwin',
        arch: 'arm64',
    });
    const sessions = new WorkspaceSessions(
        f.store,
        f.machines,
        new BackendChats(f.store, f.machines, new BackendTasks(f.store))
    );
    cleanup.push(() => sessions.stop());
    const sent: { type: string; id?: string }[] = [];
    const peer = {
        data: { workspaceToken: paired.credential.token, machineId: paired.machine.id, ready: false },
        send: (frame: string) => {
            sent.push(JSON.parse(frame));
            return 1;
        },
        close: () => {},
    } as unknown as Parameters<WorkspaceSessions['open']>[0];
    sessions.open(peer);
    sessions.message(
        peer,
        JSON.stringify({
            type: 'ready',
            backendId: f.store.backendId,
            machineId: paired.machine.id,
            operations: BACKEND_WORKSPACE_LIVE_OPERATIONS,
        })
    );
    const session = sessions.create(f.client.token, paired.machine.id);
    const pending = sessions.request(
        f.client.token,
        session.id,
        new Request('http://localhost'),
        'health',
        '',
        () => {}
    );
    const requestId = sent.find(message => message.type === 'request')!.id!;
    sessions.message(peer, JSON.stringify({ type: 'response', id: requestId, status: 200, headers: {} }));
    sessions.message(peer, Buffer.from(encodeChunk(requestId, new TextEncoder().encode('queued'))));
    sessions.message(peer, JSON.stringify({ type: 'end', id: requestId }));
    const response = await pending;
    sessions.remove(f.client.token, session.id);
    await expect(response.text()).rejects.toThrow();
});

test('routed viewed mutations require fresh one-shot admission on the same session', async () => {
    const f = await fixture();
    const paired = f.machines.pair({
        code: f.machines.createPairing(f.client.principal).code,
        machineKey: 'admission-fixture',
        name: 'Admission fixture',
        platform: 'darwin',
        arch: 'arm64',
    });
    const space = f.store.createSpace(f.client.principal, f.team.id, 'Admission');
    f.store.db.run('INSERT INTO space_folders VALUES (?,?,?,?,?)', [
        'admission-folder',
        space.id,
        'folder',
        null,
        Date.now(),
    ]);
    f.store.db.run(
        `INSERT INTO chats (id,spaceId,machineId,visibility,creatorUserId,title,folderId,workspace,state,seq,createdAt,updatedAt)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
            'admission-chat',
            space.id,
            paired.machine.id,
            'team',
            f.user.id,
            'Admission',
            'admission-folder',
            '{"mode":"root"}',
            'ready',
            0,
            Date.now(),
            Date.now(),
        ]
    );
    const sessions = new WorkspaceSessions(
        f.store,
        f.machines,
        new BackendChats(f.store, f.machines, new BackendTasks(f.store))
    );
    cleanup.push(() => sessions.stop());
    const sent: { type: string; id?: string }[] = [];
    const closed: number[] = [];
    const peer = {
        data: { workspaceToken: paired.credential.token, machineId: paired.machine.id, ready: false },
        send: (frame: string) => {
            if (typeof frame === 'string') sent.push(JSON.parse(frame));
            return 1;
        },
        close: (code: number) => {
            closed.push(code);
        },
    } as unknown as Parameters<WorkspaceSessions['open']>[0];
    sessions.open(peer);
    sessions.message(
        peer,
        JSON.stringify({
            type: 'ready',
            backendId: f.store.backendId,
            machineId: paired.machine.id,
            operations: BACKEND_WORKSPACE_LIVE_OPERATIONS,
        })
    );
    const start = async () => {
        sent.length = 0;
        const session = sessions.create(f.client.token, paired.machine.id);
        const pending = sessions.request(
            f.client.token,
            session.id,
            new Request('http://localhost', {
                method: 'POST',
                body: JSON.stringify({
                    expectedPlace: { projectId: 'p', chatId: 'c', folderId: 'f', workspaceId: null },
                    scope: 'all',
                    path: 'a.txt',
                    revision: 'abc',
                }),
            }),
            `spaces/${space.id}/chats/admission-chat/git/viewed`,
            '',
            () => {}
        );
        const result = pending.catch(error => error);
        for (let i = 0; i < 100 && !sent.some(m => m.type === 'request'); i++) await Bun.sleep(5);
        const id = sent.find(m => m.type === 'request')?.id;
        expect(id).toBeDefined();
        return { id: id!, session, result };
    };
    // A worker cannot report a successful write without asking admission.
    const unadmitted = await start();
    sessions.message(peer, JSON.stringify({ type: 'response', id: unadmitted.id, status: 200, headers: {} }));
    expect(closed).toEqual([4002]);
    sessions.remove(f.client.token, unadmitted.session.id);
    await unadmitted.result;
    // Revocation before admission never returns a start grant.
    const revoked = await start();
    sessions.remove(f.client.token, revoked.session.id);
    sessions.message(peer, JSON.stringify({ type: 'admit', id: revoked.id }));
    expect(sent.filter(m => m.type === 'admitted')).toHaveLength(0);
    await revoked.result;
    // Chat visibility is rechecked at admission, even after dispatch.
    const hidden = await start();
    const other = f.store.createUser(f.admin.principal, 'Private creator');
    f.store.db.run("UPDATE chats SET visibility='private', creatorUserId=? WHERE id=?", [
        other.user.id,
        'admission-chat',
    ]);
    sessions.message(peer, JSON.stringify({ type: 'admit', id: hidden.id }));
    expect(sent.filter(m => m.type === 'admitted')).toHaveLength(0);
    await hidden.result;
    f.store.db.run("UPDATE chats SET visibility='team', creatorUserId=? WHERE id=?", [f.user.id, 'admission-chat']);
    // Exactly one authorization response is issued; a second request is a protocol violation.
    const once = await start();
    sessions.message(peer, JSON.stringify({ type: 'admit', id: once.id }));
    expect(sent.filter(m => m.type === 'admitted')).toEqual([expect.objectContaining({ id: once.id })]);
    sessions.message(peer, JSON.stringify({ type: 'admit', id: once.id }));
    expect(sent.filter(m => m.type === 'admitted')).toHaveLength(1);
    expect(closed).toEqual([4002, 4002]);
    sessions.remove(f.client.token, once.session.id);
    await once.result;
});
