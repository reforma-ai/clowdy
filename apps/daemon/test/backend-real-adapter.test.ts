import { afterAll, afterEach, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
    BACKEND_WORKSPACE_CONFIRMATION,
    FS_VERSION_HEADER,
    TERMINAL_SUBPROTOCOL,
    terminalTokenProtocol,
} from '@clowdy/protocol';

import { WorkspaceConnection } from '../../desktop/src/main/backends/workspaceConnection';
import { memberActor } from '../src/actor';
import { cleanup, closeFixtures, fixture, frames } from './backend-workspace-fixture';
import { openFolder } from './fs-helpers';
import { cleanTempDirs } from './helpers';

afterAll(cleanTempDirs);
afterEach(closeFixtures);
async function until(predicate: () => boolean) {
    for (let i = 0; i < 500; i++) {
        if (predicate()) return;
        await Bun.sleep(10);
    }
    throw new Error('Adapter integration observation timed out');
}

test.each(['owner', 'granted member'])(
    'actual main adapter reaches disposable enrolled native workspace as %s',
    async role => {
        const f = await fixture();
        let token = f.client.token;
        let userId = f.user.id;
        let grantPath = '';
        let spaceId = f.space.id;
        if (role === 'granted member') {
            const member = await f.store.db.write(tx => f.store.createUser(tx, f.admin.principal, 'Adapter member'));
            await f.store.db.write(tx =>
                f.store.setMembership(tx, f.admin.principal, f.team.id, member.user.id, 'member')
            );
            await f.store.db.write(tx =>
                f.machines.update(tx, f.client.principal, f.machine.id, { teamId: f.team.id }, false)
            );
            grantPath = `/v1/machines/${f.machine.id}/workspace-grants/${member.user.id}`;
            expect(
                (
                    await f.call(f.client.token, grantPath, 'PUT', {
                        body: JSON.stringify({ confirmation: BACKEND_WORKSPACE_CONFIRMATION }),
                        headers: { 'content-type': 'application/json' },
                    })
                ).status
            ).toBe(200);
            expect(
                (
                    await f.call(f.client.token, `/v1/machines/${f.machine.id}/spaces`, 'POST', {
                        body: JSON.stringify({ spaceId, granted: true }),
                        headers: { 'content-type': 'application/json' },
                    })
                ).status
            ).toBe(200);
            token = member.credential.token;
            userId = member.user.id;
        }
        const adapter = new WorkspaceConnection({
            selection: { connectionId: 'disposable', backendId: f.backendId, userId, machineId: f.machine.id },
            resolve: async () => ({ url: f.url, token }),
        });
        cleanup.push(() => adapter.stop());
        await adapter.start();
        expect(adapter.status).toBe('connected');
        const address = adapter.address!;
        const request = (path: string, init: RequestInit = {}) =>
            fetch(`${address.url}/v1/${path}`, {
                ...init,
                headers: { authorization: `Bearer ${address.token}`, origin: 'app://clowdy', ...init.headers },
            });
        const folder = openFolder(f.h, { 'fixture.txt': 'original fixture' });
        if (role === 'granted member') {
            expect(
                (
                    await f.h.fetch(`/v1/backend-worker/links/${folder.project.id}`, {
                        method: 'PUT',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify({ backendId: f.backendId, spaceId }),
                    })
                ).status
            ).toBe(200);
        }
        const snapshot = await request('snapshot');
        expect(snapshot.status).toBe(200);
        const snapshotBody = (await snapshot.json()) as { home?: string; projects: { id: string }[] };
        if (role === 'owner') {
            expect(snapshotBody).toEqual(await (await f.h.fetch('/v1/snapshot')).json());
        } else {
            expect(snapshotBody.home).toBeUndefined();
            expect(snapshotBody.projects.map(p => p.id)).toEqual([folder.project.id]);
        }
        const path = `projects/${folder.project.id}/fs/file?folderId=${folder.folderId}&path=fixture.txt`;
        const read = await request(path);
        expect(read.status).toBe(200);
        const native = await f.h.fetch(`/v1/${path}`);
        const version = read.headers.get(FS_VERSION_HEADER)!;
        expect(version).toBeTruthy();
        expect(version).toBe(native.headers.get(FS_VERSION_HEADER)!);
        expect(await read.text()).toBe('original fixture');
        const written = await request(path, { method: 'PUT', body: 'adapter write', headers: { 'if-match': version } });
        expect(written.status).toBe(200);
        expect(readFileSync(join(folder.dir, 'fixture.txt'), 'utf8')).toBe('adapter write');
        const reread = await request(path);
        expect(await reread.text()).toBe('adapter write');
        expect(reread.headers.get(FS_VERSION_HEADER)).not.toBe(version);
        expect((await request(path, { method: 'PUT', body: 'stale', headers: { 'if-match': version } })).status).toBe(
            409
        );
        const eventsResponse = await request('events');
        expect(eventsResponse.status).toBe(200);
        expect(eventsResponse.headers.get('content-type')).toContain('text/event-stream');
        const events = frames(eventsResponse.body!);
        cleanup.push(() => events.cancel());
        const another = openFolder(f.h, { 'event.txt': 'event fixture' });
        if (role === 'granted member') {
            expect(
                (
                    await f.h.fetch(`/v1/backend-worker/links/${another.project.id}`, {
                        method: 'PUT',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify({ backendId: f.backendId, spaceId }),
                    })
                ).status
            ).toBe(200);
            expect(
                (
                    await request('commands', {
                        method: 'POST',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify({
                            requestId: 'adapter-member-event',
                            type: 'chat.create',
                            projectId: another.project.id,
                        }),
                    })
                ).status
            ).toBe(200);
        }
        await events.until(frame => frame.includes(another.project.id));
        const created = await request('terminals', {
            method: 'POST',
            body: JSON.stringify({
                projectId: folder.project.id,
                folderId: folder.folderId,
                cols: 80,
                rows: 24,
            }),
            headers: { 'content-type': 'application/json' },
        });
        expect(created.status).toBe(200);
        const terminal = await created.json();
        // Bun supports a third header-options argument; the shared DOM constructor type omits it.
        const NativeSocket = WebSocket as unknown as {
            new (url: string, protocols: string[], options: { headers: Record<string, string> }): WebSocket;
        };
        const open = async () => {
            const socket = new NativeSocket(
                `${address.url.replace('http', 'ws')}/v1/terminals/${terminal.id}/stream`,
                [TERMINAL_SUBPROTOCOL, terminalTokenProtocol(address.token)],
                { headers: { origin: 'app://clowdy' } }
            );
            socket.binaryType = 'arraybuffer';
            const messages: (string | ArrayBuffer)[] = [];
            socket.onmessage = event => messages.push(event.data);
            cleanup.push(() => socket.close());
            await until(() => messages.length > 0 || socket.readyState === WebSocket.CLOSED);
            expect(socket.readyState).toBe(WebSocket.OPEN);
            expect(socket.protocol).toBe(TERMINAL_SUBPROTOCOL);
            expect(typeof messages[0]).toBe('string');
            expect(JSON.parse(messages[0] as string).type).toBe('screen');
            return { socket, messages };
        };
        const first = await open();
        first.socket.send(JSON.stringify({ type: 'resize', cols: 91, rows: 29 }));
        first.socket.send(
            new TextEncoder().encode("printf 'once\\n' >> adapter-input.txt; printf 'adapter-output\\n'\n")
        );
        await until(() => existsSync(join(folder.dir, 'adapter-input.txt')));
        await until(() =>
            first.messages.some(
                message => typeof message !== 'string' && new TextDecoder().decode(message).includes('adapter-output')
            )
        );
        expect(readFileSync(join(folder.dir, 'adapter-input.txt'), 'utf8')).toBe('once\n');
        first.socket.close();
        await until(() => first.socket.readyState === WebSocket.CLOSED);
        const second = await open();
        expect(JSON.parse(second.messages[0] as string)).toMatchObject({
            type: 'screen',
            cols: 91,
            rows: 29,
            state: 'running',
        });
        expect(JSON.parse(second.messages[0] as string).screen).toContain('adapter-output');
        expect(readFileSync(join(folder.dir, 'adapter-input.txt'), 'utf8')).toBe('once\n');
        if (grantPath) expect((await f.call(f.client.token, grantPath, 'DELETE')).status).toBe(200);
        else expect((await f.call(token, '/v1/session/revoke', 'POST')).status).toBe(200);
        await until(() => second.socket.readyState === WebSocket.CLOSED);
        expect(await events.closedWithin(2000)).toBe(true);
        if (role === 'owner') {
            expect((await (await f.h.fetch(`/v1/terminals?projectId=${folder.project.id}`)).json())[0].state).toBe(
                'running'
            );
        } else {
            expect(await (await f.h.fetch(`/v1/terminals?projectId=${folder.project.id}`)).json()).toEqual([]);
            const listed = f.h.daemon.services.terminals.list(
                folder.project.id,
                memberActor(f.backendId, userId, new Set([folder.project.id]))
            );
            expect(listed[0]?.state).toBe('running');
        }
        await adapter.stop();
        expect(adapter.address).toBeUndefined();
        expect(adapter.status).toBe('idle');
    }
);
