import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { WebSocketServer } from 'ws';

import { openBrowserSshOwner } from './browserSshWebSocket';
import { sshPaths } from './ssh';

test('holds an authenticated owner until disconnect and delivers its capability', async () => {
    const server = createServer((_request, response) => response.writeHead(204).end());
    const ws = new WebSocketServer({ noServer: true });
    let requestHeaders: string[] = [];
    httpSetup();
    function httpSetup() {
        server.on('upgrade', (request, socket, head) => {
            requestHeaders = [
                request.url ?? '',
                String(request.headers.authorization),
                String(request.headers['x-clowdy-browser-environment']),
                String(request.headers.origin),
            ];
            ws.handleUpgrade(request, socket, head, peer => {
                peer.send(JSON.stringify({ type: 'owner', generation: 4, capability: 'A'.repeat(43) }));
            });
        });
    }
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No test port');
    const dir = mkdtempSync(path.join(tmpdir(), 'clowdy-owner-'));
    const relay = path.join(dir, 'relay.cjs');
    writeFileSync(path.join(dir, 'ssh'), `#!/bin/sh\nexec "${process.execPath}" "${relay}"\n`, { mode: 0o700 });
    writeFileSync(
        relay,
        "const s = require('node:net').connect(Number(process.env.TEST_PORT), '127.0.0.1'); process.stdin.pipe(s).pipe(process.stdout);"
    );
    const controller = new AbortController();
    let lost!: () => void;
    const disconnected = new Promise<void>(resolve => {
        lost = resolve;
    });
    try {
        const owner = await openBrowserSshOwner({
            target: { host: 'remote-test' },
            paths: sshPaths('/tmp/test-known-hosts'),
            daemonPort: 12345,
            token: 'test-token',
            environmentId: 'env_0123456789abcdef',
            signal: controller.signal,
            onLost: lost,
            env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TEST_PORT: String(address.port) },
        });
        expect([owner.generation, owner.capability, requestHeaders]).toEqual([
            4,
            'A'.repeat(43),
            ['/v1/remote-browser-owner', 'Bearer test-token', 'env_0123456789abcdef', 'undefined'],
        ]);
        owner.close();
        expect(owner.signal.aborted).toBe(true);
        await disconnected;
    } finally {
        controller.abort();
        ws.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true });
    }
});

test.each([
    ['binary frame', Buffer.from('owner'), true],
    [
        'unexpected fields',
        JSON.stringify({ type: 'owner', generation: 1, capability: 'A'.repeat(43), extra: true }),
        false,
    ],
    ['invalid generation', JSON.stringify({ type: 'owner', generation: -1, capability: 'A'.repeat(43) }), false],
    ['invalid capability', JSON.stringify({ type: 'owner', generation: 1, capability: 'bad' }), false],
])('rejects an owner that sends %s', async (_label, message, binary) => {
    const server = createServer((_request, response) => response.writeHead(204).end());
    const ws = new WebSocketServer({ noServer: true });
    server.on('upgrade', (request, socket, head) => {
        ws.handleUpgrade(request, socket, head, peer => peer.send(message, { binary }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No test port');
    const dir = mkdtempSync(path.join(tmpdir(), 'clowdy-owner-'));
    const relay = path.join(dir, 'relay.cjs');
    writeFileSync(path.join(dir, 'ssh'), `#!/bin/sh\nexec "${process.execPath}" "${relay}"\n`, { mode: 0o700 });
    writeFileSync(
        relay,
        "const s = require('node:net').connect(Number(process.env.TEST_PORT), '127.0.0.1'); process.stdin.pipe(s).pipe(process.stdout);"
    );
    const controller = new AbortController();
    try {
        await expect(
            openBrowserSshOwner({
                target: { host: 'remote-test' },
                paths: sshPaths('/tmp/test-known-hosts'),
                daemonPort: 12345,
                token: 'test-token',
                environmentId: 'env_test0001',
                signal: controller.signal,
                onLost: () => undefined,
                env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TEST_PORT: String(address.port) },
            })
        ).rejects.toThrow();
    } finally {
        controller.abort();
        ws.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true });
    }
});
