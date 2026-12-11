import { afterAll, afterEach, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BACKEND_WORKSPACE_CONFIRMATION } from '@clowdy/protocol';

import { closeFixtures, fixture } from './backend-workspace-fixture';
import { openFolder } from './fs-helpers';
import { cleanTempDirs } from './helpers';

afterAll(cleanTempDirs);
afterEach(closeFixtures);

test('owner and explicitly granted member manage native terminals; revoke never restores the old session', async () => {
    const f = await fixture();
    const folder = openFolder(f.h, { 'fixture.txt': 'terminal fixture' });
    const body = { projectId: folder.project.id, folderId: folder.folderId, cols: 80, rows: 24 };
    const list = `terminals?projectId=${folder.project.id}`;
    const create = (token: string, session: string, value: unknown = body) =>
        f.remote(token, session, 'terminals', 'POST', {
            body: JSON.stringify(value),
            headers: { 'content-type': 'application/json' },
        });
    expect(await (await f.remote(f.client.token, f.session.id, list)).json()).toEqual([]);
    const response = await create(f.client.token, f.session.id);
    expect(response.status).toBe(200);
    const terminal = await response.json();
    expect(terminal).toMatchObject({ ...body, state: 'running' });
    expect(await (await f.remote(f.client.token, f.session.id, list)).json()).toEqual([terminal]);
    expect(await (await f.h.fetch(`/v1/${list}`)).json()).toEqual([terminal]);
    for (const value of [
        { ...body, command: 'echo forbidden' },
        { ...body, path: '../outside' },
        { ...body, cols: 501 },
    ])
        expect((await create(f.client.token, f.session.id, value)).status).toBe(400);
    expect((await f.remote(f.client.token, f.session.id, 'terminals')).status).toBe(400);

    const member = f.store.createUser(f.admin.principal, 'Terminal member');
    const team = f.store.createTeam(f.admin.principal, 'Terminal team', f.user.id);
    f.store.setMembership(f.admin.principal, team.id, member.user.id, 'member');
    f.machines.update(f.client.principal, f.machine.id, { teamId: team.id }, false);
    expect((await f.open(member.credential.token)).status).toBe(403);
    expect((await create(member.credential.token, f.session.id)).status).toBe(403);
    const grantPath = `/v1/machines/${f.machine.id}/workspace-grants/${member.user.id}`;
    const grant = () =>
        f.call(f.client.token, grantPath, 'PUT', {
            body: JSON.stringify({ confirmation: BACKEND_WORKSPACE_CONFIRMATION }),
            headers: { 'content-type': 'application/json' },
        });
    expect((await grant()).status).toBe(200);
    const session = await f.connect(member.credential.token);
    const created = await create(member.credential.token, session.id);
    expect(created.status).toBe(200);
    const second = await created.json();
    expect((await f.remote(member.credential.token, session.id, `terminals/${second.id}`, 'DELETE')).status).toBe(200);
    expect((await f.call(f.client.token, grantPath, 'DELETE')).status).toBe(200);
    expect((await f.remote(member.credential.token, session.id, `terminals/${terminal.id}`, 'DELETE')).status).toBe(
        404
    );
    expect((await grant()).status).toBe(200);
    expect((await create(member.credential.token, session.id)).status).toBe(404);
    expect((await f.remote(f.client.token, f.session.id, `terminals/${terminal.id}`, 'DELETE')).status).toBe(200);
    expect(await (await f.remote(f.client.token, f.session.id, list)).json()).toEqual([]);
});

test.each(['owner', 'member'])(
    'native typed stream carries input, resize and reconnect without replay for %s',
    async role => {
        const f = await fixture();
        const folder = openFolder(f.h, { 'fixture.txt': 'terminal fixture' });
        const created = await f.remote(f.client.token, f.session.id, 'terminals', 'POST', {
            body: JSON.stringify({ projectId: folder.project.id, folderId: folder.folderId, cols: 80, rows: 24 }),
            headers: { 'content-type': 'application/json' },
        });
        expect(created.status).toBe(200);
        const terminal = await created.json();
        let token = f.client.token;
        let session = f.session;
        let grantPath = '';
        if (role === 'member') {
            const member = f.store.createUser(f.admin.principal, 'Stream member');
            const team = f.store.createTeam(f.admin.principal, 'Stream team', f.user.id);
            f.store.setMembership(f.admin.principal, team.id, member.user.id, 'member');
            f.machines.update(f.client.principal, f.machine.id, { teamId: team.id }, false);
            grantPath = `/v1/machines/${f.machine.id}/workspace-grants/${member.user.id}`;
            expect(
                (
                    await f.call(f.client.token, grantPath, 'PUT', {
                        body: JSON.stringify({ confirmation: BACKEND_WORKSPACE_CONFIRMATION }),
                        headers: { 'content-type': 'application/json' },
                    })
                ).status
            ).toBe(200);
            token = member.credential.token;
            session = await f.connect(token);
        }
        const connect = async () => {
            const socket = new WebSocket(
                `${f.url.replace('http', 'ws')}/v1/workspace-sessions/${session.id}/terminals/${terminal.id}/stream`,
                {
                    headers: { authorization: `Bearer ${token}`, 'x-clowdy-backend-protocol': '1' },
                } as unknown as string[]
            );
            socket.binaryType = 'arraybuffer';
            const frames: (string | ArrayBuffer)[] = [];
            socket.onmessage = event => frames.push(event.data);
            await new Promise<void>((resolve, reject) => {
                socket.onopen = () => resolve();
                socket.onerror = reject;
            });
            const until = async (predicate: () => boolean) => {
                for (let i = 0; i < 300; i++) {
                    if (predicate()) return;
                    await Bun.sleep(10);
                }
                throw new Error('Terminal observation timed out');
            };
            await until(() => frames.length > 0);
            expect(typeof frames[0]).toBe('string');
            expect(JSON.parse(frames[0] as string).type).toBe('screen');
            return { socket, frames, until };
        };
        const first = await connect();
        first.socket.send(JSON.stringify({ type: 'resize', cols: 93, rows: 31 }));
        first.socket.send(
            new TextEncoder().encode(
                "printf 'user-typed-marker\\n' >> terminal-fixture.txt; printf 'visible-marker\\n'\n"
            )
        );
        await first.until(() =>
            first.frames.some(
                frame => typeof frame !== 'string' && new TextDecoder().decode(frame).includes('visible-marker')
            )
        );
        // Wait for the shell side effect rather than the terminal's echo of the entered line.
        await first.until(() => existsSync(join(folder.dir, 'terminal-fixture.txt')));
        expect(readFileSync(join(folder.dir, 'terminal-fixture.txt'), 'utf8')).toBe('user-typed-marker\n');
        first.socket.close();
        await Bun.sleep(50);
        const second = await connect();
        expect(JSON.parse(second.frames[0] as string)).toMatchObject({
            type: 'screen',
            cols: 93,
            rows: 31,
            state: 'running',
        });
        expect(JSON.parse(second.frames[0] as string).screen).toContain('visible-marker');
        expect(readFileSync(join(folder.dir, 'terminal-fixture.txt'), 'utf8')).toBe('user-typed-marker\n');
        await f.call(f.client.token, grantPath || `/v1/workspace-sessions/${session.id}`, 'DELETE');
        await second.until(() => second.socket.readyState === WebSocket.CLOSED);
        const info = await (await f.h.fetch(`/v1/terminals?projectId=${folder.project.id}`)).json();
        expect(info[0].state).toBe('running');
        expect((await f.remote(token, session.id, `terminals/${terminal.id}/stream`)).status).toBe(404);
    }
);
