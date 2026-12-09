import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { TERMINAL_SUBPROTOCOL, terminalTokenProtocol } from '@clowdy/protocol';

import { loadConfig } from '../src/config';
import { readDesktopDirect } from '../src/db/directAccess';
import { cleanTempDirs, restartHarness, startHarness } from './helpers';

afterAll(cleanTempDirs);
const token = 'a'.repeat(64);

test('direct configuration requires a specific address, fixed port and persistent token', () => {
    expect(loadConfig({}).direct).toBeUndefined();
    expect(
        loadConfig({ CLOWDY_DIRECT_HOST: '127.0.0.1', CLOWDY_DIRECT_PORT: '4321', CLOWDY_TOKEN: token }).direct
    ).toEqual({ host: '127.0.0.1', port: 4321 });
    expect(
        loadConfig({ CLOWDY_DIRECT_HOST: '2001:0db8:0:0:0:0:0:1', CLOWDY_DIRECT_PORT: '4321', CLOWDY_TOKEN: token })
            .direct
    ).toEqual({ host: '2001:db8::1', port: 4321 });
    for (const env of [
        { CLOWDY_DIRECT_HOST: '127.0.0.1' },
        { CLOWDY_DIRECT_HOST: '0.0.0.0', CLOWDY_DIRECT_PORT: '4321', CLOWDY_TOKEN: token },
        { CLOWDY_DIRECT_HOST: '0:0:0:0:0:0:0:0', CLOWDY_DIRECT_PORT: '4321', CLOWDY_TOKEN: token },
        { CLOWDY_DIRECT_HOST: '::ffff:0.0.0.0', CLOWDY_DIRECT_PORT: '4321', CLOWDY_TOKEN: token },
        { CLOWDY_DIRECT_HOST: '::ffff:0:0', CLOWDY_DIRECT_PORT: '4321', CLOWDY_TOKEN: token },
        { CLOWDY_DIRECT_HOST: '0:0:0:0:0:ffff:0:0', CLOWDY_DIRECT_PORT: '4321', CLOWDY_TOKEN: token },
        { CLOWDY_DIRECT_HOST: 'fe80::1%lo0', CLOWDY_DIRECT_PORT: '4321', CLOWDY_TOKEN: token },
        { CLOWDY_DIRECT_HOST: '127.0.0.1', CLOWDY_DIRECT_PORT: '0', CLOWDY_TOKEN: token },
        { CLOWDY_DIRECT_HOST: '127.0.0.1', CLOWDY_DIRECT_PORT: '4321' },
    ])
        expect(() => loadConfig(env)).toThrow();
});

test('an explicit direct credential is separate from the local credential', () => {
    const env = { CLOWDY_DIRECT_HOST: '127.0.0.1', CLOWDY_DIRECT_PORT: '4321' };
    const directToken = 'b'.repeat(64);
    const config = loadConfig({ ...env, CLOWDY_DIRECT_TOKEN: directToken });
    expect(config.direct).toEqual({ host: '127.0.0.1', port: 4321, token: directToken });
    expect(config.token).not.toBe(directToken);
    expect(() => loadConfig({ ...env, CLOWDY_TOKEN: directToken, CLOWDY_DIRECT_TOKEN: directToken })).toThrow();
    expect(() => loadConfig({ ...env, CLOWDY_TOKEN: token, CLOWDY_DIRECT_TOKEN: 'invalid' })).toThrow();
    expect(() => loadConfig({ CLOWDY_DIRECT_TOKEN: directToken })).toThrow();
});

test('separate credentials cannot authenticate on the other listener', async () => {
    const reserve = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
    const port = reserve.port as number;
    await reserve.stop(true);
    const directToken = 'b'.repeat(64);
    let h = await startHarness({ token, direct: { host: '127.0.0.1', port, token: directToken } });
    const directUrl = `http://127.0.0.1:${port}`;
    const status = async (url: string, value: string) =>
        (await fetch(`${url}/v1/snapshot`, { headers: { authorization: `Bearer ${value}` } })).status;
    try {
        expect(await status(h.url, token)).toBe(200);
        expect(await status(h.url, directToken)).toBe(401);
        expect(await status(directUrl, token)).toBe(401);
        expect(await status(directUrl, directToken)).toBe(200);
        for (const route of [
            '/v1/browser/control',
            '/v1/projects/missing/fs/watch-socket',
            '/v1/terminals/missing/stream',
        ]) {
            expect(
                (await fetch(`${directUrl}${route}`, { headers: { authorization: `Bearer ${token}` } })).status
            ).toBe(401);
        }
        const replacement = 'c'.repeat(64);
        await h.stop();
        h = await restartHarness(h, {}, { direct: { host: '127.0.0.1', port, token: replacement } });
        expect(await status(directUrl, directToken)).toBe(401);
        expect(await status(directUrl, replacement)).toBe(200);
        expect(await status(h.url, token)).toBe(200);
    } finally {
        await h.stop();
    }
});

test('local revocation closes the existing direct listener and persists across restart', async () => {
    const reserve = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
    const port = reserve.port as number;
    await reserve.stop(true);
    const directToken = 'b'.repeat(64);
    const directUrl = `http://127.0.0.1:${port}`;
    const revokePath = '/v1/local/direct/revoke';
    let h = await startHarness({ token, direct: { host: '127.0.0.1', port, token: directToken } });
    const auth = (value: string) => ({ authorization: `Bearer ${value}` });
    const post = (url: string, value: string) => fetch(`${url}${revokePath}`, { method: 'POST', headers: auth(value) });
    const health = () => fetch(`${directUrl}/v1/health`, { headers: auth(directToken) });
    try {
        expect((await health()).status).toBe(200);
        expect((await post(directUrl, directToken)).status).toBe(404);
        expect((await post(h.url, directToken)).status).toBe(401);
        const response = await fetch(`${directUrl}/v1/events`, { headers: auth(directToken) });
        expect(response.status).toBe(200);
        expect((await post(h.url, token)).status).toBe(204);
        const streamClosed = await Promise.race([
            response.text().then(
                () => true,
                () => true
            ),
            Bun.sleep(1000).then(() => false),
        ]);
        expect(streamClosed).toBe(true);
        await expect(health()).rejects.toThrow();
        expect(h.daemon.info.directAddress).toBeNull();
        expect((await h.fetch('/v1/snapshot')).status).toBe(200);
        await h.stop();
        h = await restartHarness(h);
        await expect(health()).rejects.toThrow();
        expect(h.daemon.info.directAddress).toBeNull();
        expect((await h.fetch('/v1/snapshot')).status).toBe(200);
    } finally {
        await h.stop();
    }
});

test('direct and loopback coexist and rotation rejects the old token after restart', async () => {
    const reserve = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
    const port = reserve.port as number;
    reserve.stop(true);
    let h = await startHarness({ token, direct: { host: '127.0.0.1', port } });
    const url = `http://127.0.0.1:${port}`;
    const auth = (value: string) => ({ authorization: `Bearer ${value}` });
    try {
        expect((await fetch(`${h.url}/v1/health`)).status).toBe(200);
        expect((await fetch(`${h.url}/v1/health`, { headers: { 'x-clowdy-protocol': '999' } })).status).toBe(400);
        expect((await fetch(`${url}/v1/health`)).status).toBe(401);
        const hidden = await fetch(`${url}/v1/health`, { headers: { 'x-clowdy-protocol': '999' } });
        expect(hidden.status).toBe(401);
        expect(await hidden.text()).not.toContain('speaks protocol');
        expect((await fetch(`${url}/v1/does-not-exist`)).status).toBe(401);
        expect((await fetch(`${url}/v1/health`, { method: 'POST' })).status).toBe(401);
        expect((await fetch(`${url}/v1/health`, { method: 'OPTIONS' })).status).toBe(204);
        expect((await fetch(`${url}/v1/does-not-exist`, { headers: auth(token) })).status).toBe(404);
        expect((await fetch(`${url}/v1/health`, { method: 'POST', headers: auth(token) })).status).toBe(405);
        expect(
            (await fetch(`${url}/v1/health`, { headers: { ...auth(token), 'x-clowdy-protocol': '999' } })).status
        ).toBe(400);
        expect((await fetch(`${url}/v1/snapshot`)).status).toBe(401);
        expect((await fetch(`${url}/v1/snapshot`, { headers: auth('wrong') })).status).toBe(401);
        expect((await fetch(`${url}/v1/snapshot`, { headers: auth(token) })).status).toBe(200);
        const spliceHost = { host: '127.0.0.1:32123' };
        expect((await fetch(`${url}/v1/snapshot`, { headers: spliceHost })).status).toBe(401);
        expect((await fetch(`${url}/v1/snapshot`, { headers: { ...spliceHost, ...auth('wrong') } })).status).toBe(401);
        expect((await fetch(`${url}/v1/snapshot`, { headers: { ...spliceHost, ...auth(token) } })).status).toBe(200);
        expect(
            (
                await fetch(`${url}/v1/snapshot`, {
                    headers: { ...spliceHost, ...auth(token), origin: 'https://evil.example' },
                })
            ).status
        ).toBe(403);
        expect(
            (await fetch(`${url}/v1/snapshot`, { headers: { ...auth(token), origin: 'https://evil.example' } })).status
        ).toBe(403);
        expect((await fetch(`${url}/v1/snapshot`, { headers: { ...auth(token), host: 'evil.example' } })).status).toBe(
            403
        );
        const eventAbort = new AbortController();
        const events = await fetch(`${url}/v1/events`, { headers: auth(token), signal: eventAbort.signal });
        expect(events.status).toBe(200);
        expect(events.headers.get('content-type')).toContain('text/event-stream');
        eventAbort.abort();
        const stream = `${url}/v1/terminals/trm_missing/stream`;
        expect((await fetch(stream)).status).toBe(401);
        expect((await fetch(stream, { headers: auth('wrong') })).status).toBe(401);
        expect((await fetch(stream, { headers: auth(token) })).status).toBe(404);
        const repo = h.openRepo();
        const snapshot = (await (await fetch(`${url}/v1/snapshot`, { headers: auth(token) })).json()) as {
            projects: Array<{ id: string; folders: Array<{ id: string }> }>;
        };
        const folderId = snapshot.projects.find(project => project.id === repo.id)?.folders[0].id;
        const response = await fetch(`${url}/v1/terminals`, {
            method: 'POST',
            headers: auth(token),
            body: JSON.stringify({ projectId: repo.id, folderId, cols: 80, rows: 24 }),
        });
        expect(response.status).toBe(200);
        const terminal = (await response.json()) as { id: string };
        const wsUrl = `ws://127.0.0.1:${port}/v1/terminals/${terminal.id}/stream`;
        const refused = (protocols: string[], origin = 'app://clowdy') =>
            new Promise<boolean>(resolve => {
                const client = new WebSocket(wsUrl, {
                    protocols,
                    headers: { origin, host: '127.0.0.1:32123' },
                } as never);
                client.onopen = () => {
                    client.close();
                    resolve(false);
                };
                client.onerror = () => resolve(true);
            });
        expect(await refused([TERMINAL_SUBPROTOCOL])).toBe(true);
        expect(await refused([TERMINAL_SUBPROTOCOL, terminalTokenProtocol('wrong')])).toBe(true);
        expect(await refused([TERMINAL_SUBPROTOCOL, terminalTokenProtocol(token)], 'https://evil.example')).toBe(true);
        const socket = new WebSocket(wsUrl, {
            protocols: [TERMINAL_SUBPROTOCOL, terminalTokenProtocol(token)],
            headers: { origin: 'app://clowdy', host: '127.0.0.1:32123' },
        } as never);
        await new Promise<void>((resolve, reject) => {
            socket.onopen = () => resolve();
            socket.onerror = () => reject(new Error('WebSocket refused'));
        });
        socket.close();
        await h.stop();
        h = await restartHarness(h, {}, { token: 'b'.repeat(64) });
        expect((await fetch(`${url}/v1/snapshot`, { headers: auth(token) })).status).toBe(401);
        expect((await fetch(`${url}/v1/snapshot`, { headers: auth('b'.repeat(64)) })).status).toBe(200);
    } finally {
        await h.stop();
    }
});

test('desktop incoming access rejects remote administration and closes streams on rotation', async () => {
    const reserve = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
    const port = reserve.port as number;
    await reserve.stop(true);
    const h = await startHarness({ token });
    const auth = (key: string) => ({ authorization: `Bearer ${key}` });
    const local = (path = '', body?: unknown) =>
        fetch(`${h.url}/v1/local/direct${path}`, {
            method: body === undefined ? 'GET' : 'POST',
            headers: { ...auth(token), 'content-type': 'application/json' },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
    try {
        expect(await (await local()).json()).toEqual({ status: 'off' });
        expect((await local('/enable', { host: '0.0.0.0', port })).status).toBe(400);
        const { key } = await (await local('/enable', { host: '127.0.0.1', port })).json();
        expect(key).toMatch(/^[a-f0-9]{64}$/);
        expect(await (await local()).json()).toEqual({ status: 'on', host: '127.0.0.1', port });
        expect((await local('/enable', { host: '127.0.0.1', port })).status).toBe(409);
        const url = `http://127.0.0.1:${port}`;
        expect((await fetch(`${url}/v1/local/direct`, { headers: auth(key) })).status).toBe(404);
        expect((await fetch(`${h.url}/v1/local/direct`, { headers: auth(key) })).status).toBe(401);
        expect((await fetch(`${url}/v1/health`, { headers: auth(token) })).status).toBe(401);
        const stream = await fetch(`${url}/v1/events`, { headers: auth(key) });
        expect(stream.status).toBe(200);
        const closed = stream.text().then(
            () => true,
            () => true
        );
        expect((await local('/rotate', {})).status).toBe(200);
        expect(await Promise.race([closed, Bun.sleep(2000).then(() => false)])).toBe(true);
        expect((await fetch(`${url}/v1/health`, { headers: auth(key) })).status).toBe(401);
        expect((await local('/revoke', {})).status).toBe(204);
        expect((await local('/rotate', {})).status).toBe(409);
    } finally {
        await h.stop();
    }
});

test('desktop bind failure stays observable across restart while local access remains available', async () => {
    const busy = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
    const port = busy.port as number;
    let h = await startHarness({ token });
    const status = () => fetch(`${h.url}/v1/local/direct`, { headers: { authorization: `Bearer ${token}` } });
    try {
        const enabled = await fetch(`${h.url}/v1/local/direct/enable`, {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ host: '127.0.0.1', port }),
        });
        expect(enabled.status).toBe(200);
        const failed = await (await status()).json();
        expect(failed).toMatchObject({ status: 'failed', host: '127.0.0.1', port });
        expect(typeof failed.reason).toBe('string');
        expect(failed.key).toBeUndefined();
        await h.stop();
        h = await restartHarness(h);
        expect(await (await status()).json()).toMatchObject({ status: 'failed', host: '127.0.0.1', port });
        expect((await fetch(`${h.url}/v1/health`)).status).toBe(200);
    } finally {
        await h.stop();
        await busy.stop(true);
    }
});

test('environment managed access refuses desktop enable and rotation', async () => {
    const reserve = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
    const port = reserve.port as number;
    await reserve.stop(true);
    const h = await startHarness({ token, direct: { host: '127.0.0.1', port, token: 'b'.repeat(64) } });
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    try {
        expect(await (await fetch(`${h.url}/v1/local/direct`, { headers })).json()).toEqual({
            status: 'managed-by-env',
            host: '127.0.0.1',
            port,
        });
        expect((await fetch(`${h.url}/v1/local/direct/enable`, { method: 'POST', headers, body: '{}' })).status).toBe(
            409
        );
        expect((await fetch(`${h.url}/v1/local/direct/rotate`, { method: 'POST', headers })).status).toBe(409);
    } finally {
        await h.stop();
    }
});

test('a damaged desktop incoming access setting reads as off', () => {
    const db = new Database(':memory:');
    db.run('CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    const digest = 'a'.repeat(64);
    const store = (value: string) =>
        db.query("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('desktopDirect', ?)").run(value);
    store(JSON.stringify({ host: '192.168.1.2', port: 4747, digest }));
    expect(readDesktopDirect(db)).toEqual({ host: '192.168.1.2', port: 4747, digest });
    for (const bad of [
        '{',
        'null',
        JSON.stringify({ host: '192.168.1.2', port: 4747, digest: 'abc' }),
        JSON.stringify({ host: 1, port: 0, digest }),
    ]) {
        store(bad);
        expect(readDesktopDirect(db)).toBeUndefined();
    }
});
