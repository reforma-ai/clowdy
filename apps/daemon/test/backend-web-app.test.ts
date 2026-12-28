import { afterAll, afterEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { INTERACTIVE_SUBPROTOCOL, PROTOCOL_VERSION, terminalTokenProtocol } from '@clowdy/protocol';

import { BackendAuth } from '../src/backend/auth';
import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { loadBackendWeb } from '../src/backend/web';
import { cleanTempDirs, startHarness, waitFor } from './helpers';

const WEB_DIST = resolve(import.meta.dirname, '../../../apps/web/dist');
const cleanup: (() => unknown | Promise<unknown>)[] = [];

afterAll(cleanTempDirs);
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});

test('loads built apps/web bundle and serves authenticated SPA, /v1/* apiToken, and tunneled daemon sockets end-to-end', async () => {
    if (!existsSync(join(WEB_DIST, 'index.html'))) {
        const build = Bun.spawnSync(['bun', 'run', 'build'], {
            cwd: resolve(import.meta.dirname, '../../../apps/web'),
            stderr: 'pipe',
        });
        if (build.exitCode !== 0) {
            throw new Error(`apps/web build failed: ${build.stderr.toString()}`);
        }
    }
    const dir = mkdtempSync(join(tmpdir(), 'clowdy-web-e2e-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));

    const store = await BackendStore.openSqlite(dir);
    cleanup.push(() => store.close());
    const { admin, client, user, team } = (await store.db.write(tx => store.bootstrap(tx)))!;

    const authPassword = 'correct-horse-battery-staple';
    const browserAuth = new BackendAuth(store);
    await browserAuth.setup(
        await store.db.write(tx => browserAuth.setupLink(tx, admin.principal, user.id)),
        'ada',
        authPassword
    );
    const config: { mode: 'public'; registration: boolean; publicOrigin?: string } = {
        mode: 'public',
        registration: true,
    };
    const server = startBackend(store, {
        web: loadBackendWeb(WEB_DIST),
        publicAuth: {
            config,
            mailer: { send: async () => undefined },
        },
    });
    const origin = `http://127.0.0.1:${server.port}`;
    config.publicOrigin = origin;
    cleanup.push(() => server.stop(true));

    // 1. Static SPA routes & main asset load with expected CSP headers.
    const indexRes = await fetch(`${origin}/o/org001/spaces`);
    expect(indexRes.status).toBe(200);
    const csp = indexRes.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(csp).toContain("style-src 'self' 'unsafe-inline'");
    expect(csp).toContain("frame-src 'self' blob:");
    const html = await indexRes.text();
    const scriptMatch = /src="(\/assets\/[^"]+\.js)"/.exec(html);
    expect(scriptMatch).not.toBeNull();
    const scriptRes = await fetch(`${origin}${scriptMatch![1]}`, { headers: { origin } });
    expect(scriptRes.status).toBe(200);
    expect(scriptRes.headers.get('content-type')).toContain('text/javascript');

    // 2. Browser login returns HttpOnly session cookie + in-memory apiToken.
    const proof = 'browser-proof-e2e-1';
    const loginRes = await fetch(`${origin}/auth/login`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json', 'x-clowdy-proof': proof },
        body: JSON.stringify({ login: 'ada', password: authPassword, locale: 'en' }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!;
    expect(cookie).toContain('=');
    const loginBody = (await loginRes.json()) as {
        userId: string;
        csrf: string;
        proof: string;
        apiToken: string;
    };
    expect(loginBody.userId).toBe(user.id);
    expect(typeof loginBody.apiToken).toBe('string');
    const sessionProof = loginBody.proof;

    // 3. Session rehydration returns apiToken cleanly.
    const sessionRes = await fetch(`${origin}/auth/session`, {
        headers: { origin, cookie, 'x-clowdy-proof': sessionProof },
    });
    expect(sessionRes.status).toBe(200);
    const sessionBody = (await sessionRes.json()) as { apiToken: string; csrf: string };
    expect(typeof sessionBody.apiToken).toBe('string');

    // 4. Create a Cloud Space via /auth/spaces and read /v1/identity + /v1/spaces via Bearer + same Origin.
    const createSpaceRes = await fetch(`${origin}/auth/spaces`, {
        method: 'POST',
        headers: {
            cookie,
            origin,
            'x-clowdy-proof': sessionProof,
            'x-clowdy-csrf': sessionBody.csrf,
            'content-type': 'application/json',
        },
        body: JSON.stringify({ teamId: team.id, name: 'Browser Cloud Space' }),
    });
    expect(createSpaceRes.status).toBe(200);

    const apiHeaders = {
        authorization: `Bearer ${sessionBody.apiToken}`,
        origin,
        'x-clowdy-backend-protocol': '1',
    };
    const identityRes = await fetch(`${origin}/v1/identity`, { headers: apiHeaders });
    expect(identityRes.status).toBe(200);
    const identity = (await identityRes.json()) as { user?: { id: string } };
    expect(identity.user?.id).toBe(user.id);

    const spacesRes = await fetch(`${origin}/v1/spaces`, { headers: apiHeaders });
    expect(spacesRes.status).toBe(200);
    const spaces = (await spacesRes.json()) as Array<{ name: string }>;
    expect(spaces.some(space => space.name === 'Browser Cloud Space')).toBe(true);

    // 5. Pair a live local daemon with remote access, confirm browser client trust, and talk to it over the tunneled interactive WebSocket.
    const h = await startHarness({}, {});
    cleanup.push(() => h.stop());
    const machines = new BackendMachines(store);
    const code = (await store.db.write(tx => machines.createPairing(tx, client.principal))).code;
    const pairRes = await h.fetch('/v1/backend-worker/pair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: origin, code, name: 'Mac Build', remoteAccess: true }),
    });
    expect(pairRes.status).toBe(200);
    const { machine } = (await pairRes.json()) as { machine: { id: string } };

    const trustReqRes = await fetch(`${origin}/v1/client-trust/request`, {
        method: 'POST',
        headers: { ...apiHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Browser' }),
    });
    expect(trustReqRes.status).toBe(200);
    const trustReq = (await trustReqRes.json()) as { id: string };
    const codeRes = await h.fetch(`/v1/backend-worker/client-trust/${encodeURIComponent(store.backendId)}/code`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestId: trustReq.id }),
    });
    expect(codeRes.status).toBe(200);
    const { code: trustCode } = (await codeRes.json()) as { code: string };
    const confirmRes = await fetch(`${origin}/v1/client-trust/confirm`, {
        method: 'POST',
        headers: { ...apiHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ requestId: trustReq.id, code: trustCode }),
    });
    expect(confirmRes.status).toBe(200);

    for (let i = 0; i < 150; i++) {
        const probe = await fetch(`${origin}/v1/machines/${machine.id}/daemon/v1/health`, { headers: apiHeaders });
        if (probe.ok) break;
        await Bun.sleep(20);
    }

    const frames: Array<Record<string, unknown>> = [];
    const ws = new WebSocket(
        `${origin.replace(/^http/, 'ws')}/v1/machines/${machine.id}/daemon/v1/interactive?protocol=${PROTOCOL_VERSION}`,
        {
            protocols: [INTERACTIVE_SUBPROTOCOL, terminalTokenProtocol(sessionBody.apiToken)],
            headers: { origin },
        } as never
    );
    cleanup.push(() => ws.close());
    ws.onmessage = event => {
        if (typeof event.data === 'string') frames.push(JSON.parse(event.data));
    };
    await waitFor(() => ws.readyState === WebSocket.OPEN, 'tunneled browser ws open');
    await waitFor(() => frames.some(frame => frame.type === 'ready'), 'tunneled browser ws ready');

    ws.send(
        JSON.stringify({ v: 1, type: 'request', id: 'req_1', lane: 'interactive', method: 'GET', path: '/v1/snapshot' })
    );
    await waitFor(
        () => frames.some(frame => frame.type === 'response' && frame.id === 'req_1'),
        'tunneled snapshot response'
    );
    const reply = frames.find(frame => frame.type === 'response' && frame.id === 'req_1')!;
    expect(reply.status).toBe(200);

    // 6. Logout revokes apiToken immediately.
    const logoutRes = await fetch(`${origin}/auth/logout`, {
        method: 'POST',
        headers: {
            cookie,
            origin,
            'x-clowdy-proof': sessionProof,
            'x-clowdy-csrf': sessionBody.csrf,
            'content-type': 'application/json',
        },
        body: '{}',
    });
    expect(logoutRes.status).toBe(200);
    const revokedRes = await fetch(`${origin}/v1/identity`, { headers: apiHeaders });
    expect(revokedRes.status).toBe(401);
});
