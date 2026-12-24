import { afterAll, afterEach, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { INTERACTIVE_SUBPROTOCOL } from '@clowdy/protocol';

import { startBackend } from '../src/backend/server';
import { closeFixtures, fixture } from './backend-workspace-fixture';
import { cleanTempDirs, tempDir, waitFor } from './helpers';

afterAll(cleanTempDirs);
afterEach(closeFixtures);

test('account trust gates enabled hosts and revocation permanently ends the old remote stream', async () => {
    const f = await fixture();
    const second = await f.store.db.write(tx => f.store.issue(tx, f.client.principal));
    const post = async (token: string, path: string, body: unknown) =>
        f.call(token, path, 'POST', {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
        });
    expect((await f.remote(second.token, 'health')).status).toBe(403);
    expect((await f.remote(second.token, 'server-auto-update')).status).toBe(403);
    const request = await (await post(second.token, '/v1/client-trust/request', { name: 'Second client' })).json();
    const pending = await (await f.call(f.client.token, '/v1/client-trust')).json();
    expect(pending.requests).toContainEqual(request);
    const codeRequest = { requestId: request.id, ifUnissued: true };
    const code = await (await post(f.client.token, '/v1/client-trust/code', codeRequest)).json();
    expect((await post(f.client.token, '/v1/client-trust/code', codeRequest)).status).toBe(409);
    expect(
        (await post(second.token, '/v1/client-trust/confirm', { requestId: request.id, code: code.code })).status
    ).toBe(200);
    expect((await f.remote(second.token, 'health')).status).toBe(200);
    const socket = new WebSocket(`${f.url.replace('http:', 'ws:')}/v1/machines/${f.machine.id}/daemon/v1/interactive`, {
        protocols: [INTERACTIVE_SUBPROTOCOL],
        headers: { authorization: `Bearer ${second.token}`, 'x-clowdy-backend-protocol': '1' },
    } as never);
    let ready = false;
    socket.onmessage = event => {
        if (JSON.parse(String(event.data)).type === 'ready') ready = true;
    };
    await waitFor(() => ready, 'trusted stream ready');
    try {
        expect(
            (await f.call(f.client.token, `/v1/client-trust/${encodeURIComponent(request.clientId)}`, 'DELETE')).status
        ).toBe(200);
        const next = await (await post(second.token, '/v1/client-trust/request', {})).json();
        const nextCode = await (await post(f.client.token, '/v1/client-trust/code', { requestId: next.id })).json();
        expect(
            (await post(second.token, '/v1/client-trust/confirm', { requestId: next.id, code: nextCode.code })).status
        ).toBe(200);
        await waitFor(() => socket.readyState === WebSocket.CLOSED, 'revoked stream closed despite reapproval');
        expect((await f.remote(second.token, 'health')).status).toBe(200);
        await f.store.db.write(tx =>
            f.machines.update(tx, f.client.principal, f.machine.id, { controllerRequired: false }, true)
        );
        expect((await f.remote(second.token, 'health')).status).toBe(403);
    } finally {
        socket.close();
    }
});

test('explicit embedded mode preserves owner tunnels while loopback hosted mode requires account trust', async () => {
    const f = await fixture({}, { local: true });
    const owner = await f.store.db.write(tx => f.store.issue(tx, f.client.principal));
    await f.store.db.write(tx =>
        f.machines.update(tx, f.client.principal, f.machine.id, { controllerRequired: false }, true)
    );
    expect((await f.remote(owner.token, 'health')).status).toBe(200);
    const other = await f.store.db.write(tx => f.store.createUser(tx, f.admin.principal, 'Other account'));
    expect((await f.remote(other.credential.token, 'health')).status).toBe(404);
    const hosted = startBackend(f.store, { hostname: '127.0.0.1', trustProxy: true });
    try {
        const response = await fetch(`http://127.0.0.1:${hosted.port}/v1/machines/${f.machine.id}`, {
            headers: { authorization: `Bearer ${owner.token}`, 'x-clowdy-backend-protocol': '1' },
        });
        expect(response.status).toBe(200);
        expect((await response.json()).workspace.access).toBe('none');
        const denied = await fetch(`http://127.0.0.1:${hosted.port}/v1/machines/${f.machine.id}/daemon/v1/health`, {
            headers: { authorization: `Bearer ${owner.token}`, 'x-clowdy-backend-protocol': '1' },
        });
        expect(denied.status).toBe(403);
    } finally {
        hosted.stop(true);
    }
});

test('embedded additional TLS ingress requires hosted trust while primary ingress retains owner access', async () => {
    const dir = tempDir('trust-ingress-tls');
    const certificate = Bun.spawnSync([
        'openssl',
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=127.0.0.1',
        '-addext',
        'subjectAltName=IP:127.0.0.1',
        '-keyout',
        join(dir, 'key.pem'),
        '-out',
        join(dir, 'cert.pem'),
    ]);
    expect(certificate.exitCode).toBe(0);
    const tls = { cert: readFileSync(join(dir, 'cert.pem'), 'utf8'), key: readFileSync(join(dir, 'key.pem'), 'utf8') };
    const f = await fixture(
        {},
        { local: true, network: { hostname: '127.0.0.1', port: 0, tls, allowedHosts: ['127.0.0.1'] } }
    );
    const owner = await f.store.db.write(tx => f.store.issue(tx, f.client.principal));
    const remote = (path: string, method = 'GET') =>
        fetch(`https://127.0.0.1:${f.networkPort!}/v1/${path}`, {
            method,
            headers: { authorization: `Bearer ${owner.token}`, 'x-clowdy-backend-protocol': '1' },
            tls: { ca: tls.cert },
        } as RequestInit);
    expect((await f.remote(owner.token, 'health')).status).toBe(200);
    expect((await (await remote(`machines/${f.machine.id}`)).json()).workspace.access).toBe('none');
    expect((await remote(`machines/${f.machine.id}/daemon/v1/health`)).status).toBe(403);
    expect((await remote(`machines/${f.machine.id}/spaces/${f.space.id}/ensure`, 'POST')).status).toBe(403);
    const post = (token: string, path: string, body: unknown) =>
        f.call(token, path, 'POST', { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const pending = await (await post(owner.token, '/v1/client-trust/request', {})).json();
    const issued = await (await post(f.client.token, '/v1/client-trust/code', { requestId: pending.id })).json();
    expect(
        (await post(owner.token, '/v1/client-trust/confirm', { requestId: pending.id, code: issued.code })).status
    ).toBe(200);
    expect((await remote(`machines/${f.machine.id}/daemon/v1/health`)).status).toBe(200);
    await f.store.db.write(tx =>
        f.machines.update(tx, f.client.principal, f.machine.id, { controllerRequired: false }, true)
    );
    expect((await remote(`machines/${f.machine.id}/daemon/v1/health`)).status).toBe(403);
    expect((await f.remote(owner.token, 'health')).status).toBe(200);
});
