import { afterEach, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { rateNetwork, ratePeer } from '../src/backend/http/guards';
import {
    AUTH_RATE_ACCOUNT_LIMIT,
    AUTH_RATE_PEER_LIMIT,
    AUTH_RATE_WINDOW_MS,
    BackendAuthRateLimiter,
} from '../src/backend/http/rateLimit';
import { isLocalPeer, startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture() {
    const dir = mkdtempSync(join(tmpdir(), 'backend-rate-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = await BackendStore.openSqlite(dir);
    cleanup.push(() => store.close());
    return { dir, store, local: (await store.db.write(tx => store.bootstrap(tx)))! };
}

test('account limits recover after the window and unrelated accounts remain available', () => {
    const limiter = new BackendAuthRateLimiter();
    for (let i = 0; i < AUTH_RATE_ACCOUNT_LIMIT; i++) limiter.consume('account:a', AUTH_RATE_ACCOUNT_LIMIT, 0);
    expect(() => limiter.consume('account:a', AUTH_RATE_ACCOUNT_LIMIT, 0)).toThrow();
    expect(() => limiter.consume('account:b', AUTH_RATE_ACCOUNT_LIMIT, 0)).not.toThrow();
    expect(() => limiter.consume('account:a', AUTH_RATE_ACCOUNT_LIMIT, AUTH_RATE_WINDOW_MS)).not.toThrow();
});

test('pair redemption is limited by transport peer and returns Retry-After', async () => {
    const { store } = await fixture();
    const server = startBackend(store);
    cleanup.push(() => server.stop(true));
    const request = () =>
        fetch(`http://127.0.0.1:${server.port}/v1/pair`, {
            method: 'POST',
            headers: { 'x-clowdy-backend-protocol': '1', 'content-type': 'application/json' },
            body: '{}',
        });
    for (let i = 0; i < AUTH_RATE_PEER_LIMIT; i++) expect((await request()).status).toBe(400);
    const limited = await request();
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('60');
    const clock = spyOn(Date, 'now').mockReturnValue(Date.now() + AUTH_RATE_WINDOW_MS + 1);
    try {
        expect((await request()).status).toBe(400);
    } finally {
        clock.mockRestore();
    }
});

// Break: let one address use up a limit the whole server shares, or count each address of an IPv6 network on its own.
test('one address cannot close the shared sign-in routes for everyone else', async () => {
    const { store } = await fixture();
    const server = startBackend(store, { trustProxy: true, web: { respond: () => undefined } });
    cleanup.push(() => server.stop(true));
    const origin = `http://127.0.0.1:${server.port}`;
    const post = async (path: string, address: string) =>
        (
            await fetch(origin + path, {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    'x-clowdy-backend-protocol': '1',
                    'x-forwarded-for': address,
                    ...(path === '/auth/login' && { origin }),
                },
                body: JSON.stringify(
                    path === '/auth/login'
                        ? { login: crypto.randomUUID(), password: 'an incorrect password' }
                        : { state: 'b'.repeat(43) }
                ),
            })
        ).status;
    const starts: number[] = [];
    for (let i = 0; i < 40; i++) starts.push(await post('/auth/desktop/start', `2001:db8:1:2::${i.toString(16)}`));
    expect(starts).toEqual([...Array(15).fill(200), ...Array(25).fill(429)]);
    // The rest of the same /48 has 15 more, and an address elsewhere is not affected.
    const nearby: number[] = [];
    for (let i = 0; i < 20; i++) nearby.push(await post('/auth/desktop/start', `2001:db8:1:${i + 10}::1`));
    expect(nearby).toEqual([...Array(15).fill(200), ...Array(5).fill(429)]);
    expect(await post('/auth/desktop/start', '203.0.113.9')).toBe(200);
    const logins = await Promise.all(Array.from({ length: 30 }, () => post('/auth/login', '203.0.113.7')));
    expect(logins.filter(status => status === 401)).toHaveLength(20);
    expect(logins.filter(status => status === 429)).toHaveLength(10);
    expect(await post('/auth/login', '203.0.113.8')).toBe(401);
});

test('a peer is an IPv4 address or an IPv6 /64', () => {
    expect(ratePeer('203.0.113.7')).toBe('203.0.113.7');
    expect(ratePeer('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(ratePeer('2001:DB8:0001:2:3:4:5:6')).toBe('2001:db8:1:2::/64');
    expect(ratePeer('2001:db8:1:2::9')).toBe('2001:db8:1:2::/64');
    expect(ratePeer('2001:db8::9')).toBe('2001:db8:0:0::/64');
    expect(ratePeer('fe80::1%en0')).toBe('fe80:0:0:0::/64');
    expect(ratePeer('::1')).toBe('0:0:0:0::/64');
    expect(ratePeer('64:ff9b::192.0.2.1')).toBe('64:ff9b:0:0::/64');
    expect(ratePeer('unknown')).toBe('unknown');
    expect(rateNetwork(ratePeer('2001:db8:1:2::9'))).toBe('2001:db8:1::/48');
    expect(rateNetwork('203.0.113.7')).toBeUndefined();
});

function certificate(dir: string) {
    const result = Bun.spawnSync([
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
        '-keyout',
        join(dir, 'key.pem'),
        '-out',
        join(dir, 'cert.pem'),
    ]);
    expect(result.exitCode).toBe(0);
    return { cert: readFileSync(join(dir, 'cert.pem'), 'utf8'), key: readFileSync(join(dir, 'key.pem'), 'utf8') };
}

test('TLS primary accepts administrative bearer from loopback peers', async () => {
    const { dir, store, local } = await fixture();
    // IPv4-mapped loopback is local-only but outside the primary listener hostname allowlist.
    const server = startBackend(store, {
        hostname: '::ffff:127.0.0.1',
        tls: certificate(dir),
        allowedHosts: ['127.0.0.1'],
    });
    cleanup.push(() => server.stop(true));
    const headers = { authorization: `Bearer ${local.admin.token}`, 'x-clowdy-backend-protocol': '1' };
    expect(
        (await fetch(`https://127.0.0.1:${server.port}/v1/users`, { headers, tls: { rejectUnauthorized: false } }))
            .status
    ).toBe(200);
});

test.each(['192.0.2.1', null])('TLS listener refuses administrative bearer for peer %s', async peer => {
    const { dir, store, local } = await fixture();
    const server = startBackend(store, {
        hostname: '127.0.0.1',
        port: 0,
        tls: certificate(dir),
        allowedHosts: ['127.0.0.1'],
    });
    cleanup.push(() => server.stop(true));
    const headers = { authorization: `Bearer ${local.admin.token}`, 'x-clowdy-backend-protocol': '1' };
    const url = `https://127.0.0.1:${server.port}/v1/users`;
    expect((await fetch(url, { headers, tls: { rejectUnauthorized: false } })).status).toBe(200);
    const socket = spyOn(server, 'requestIP').mockReturnValue(
        peer === null ? null : { address: peer, family: 'IPv4', port: 12345 }
    );
    cleanup.push(() => socket.mockRestore());
    const denied = await fetch(url, {
        headers: { ...headers, 'x-forwarded-for': '127.0.0.1' },
        tls: { rejectUnauthorized: false },
    });
    const unknown = await fetch(url, {
        headers: { ...headers, authorization: 'Bearer unknown' },
        tls: { rejectUnauthorized: false },
    });
    expect(denied.status).toBe(401);
    expect(await denied.json()).toEqual(await unknown.json());
});

test('credential issuing shares an account limit across client bearers', async () => {
    const { store, local } = await fixture();
    const second = await store.db.write(tx => store.issue(tx, local.client.principal));
    const server = startBackend(store);
    cleanup.push(() => server.stop(true));
    const request = (token: string) =>
        fetch(`http://127.0.0.1:${server.port}/v1/pairings`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${token}`,
                'x-clowdy-backend-protocol': '1',
                'content-type': 'application/json',
            },
            body: '{}',
        });
    for (let i = 0; i < AUTH_RATE_ACCOUNT_LIMIT; i++) expect((await request(local.client.token)).status).toBe(200);
    expect((await request(second.token)).status).toBe(429);
});

test('own host addresses count as local peers for the admin CLI, remote and missing peers do not', () => {
    const own = { address: '203.0.113.7', family: 'IPv4', internal: false } as never;
    const interfaces = { eth0: [own] };
    expect(isLocalPeer('203.0.113.7', interfaces)).toBe(true);
    expect(isLocalPeer('::ffff:203.0.113.7', interfaces)).toBe(true);
    expect(isLocalPeer('127.0.0.1', {})).toBe(true);
    expect(isLocalPeer('::1', {})).toBe(true);
    expect(isLocalPeer('198.51.100.9', interfaces)).toBe(false);
    expect(isLocalPeer(undefined, interfaces)).toBe(false);
});
