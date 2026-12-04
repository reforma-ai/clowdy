import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { WebSocketServer } from 'ws';

import { openBrowserSshWebSocket } from './browserSshWebSocket';
import { openBrowserStream } from './browserStream';
import { sshPaths } from './ssh';

import type { Duplex } from 'node:stream';

test('upgrades over the SSH stdio channel and sends framed bytes', async () => {
    const requests: string[] = [];
    const http = createServer((req, res) => {
        requests.push(`${req.method} ${req.url}`);
        res.writeHead(204).end();
    });
    const ws = new WebSocketServer({ noServer: true });
    http.on('upgrade', (req, socket, head) => {
        requests.push(
            `${req.headers.authorization} ${req.headers['x-clowdy-browser-capability']} ${req.headers.origin}`
        );
        ws.handleUpgrade(req, socket, head, peer => peer.on('message', data => peer.send(data)));
    });
    await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
    const address = http.address();
    if (!address || typeof address === 'string') throw new Error('Fixture did not bind');
    const dir = mkdtempSync(path.join(tmpdir(), 'clowdy-ssh-websocket-'));
    const script = path.join(dir, 'ssh');
    const relay = path.join(dir, 'relay.cjs');
    writeFileSync(script, `#!/bin/sh\nexec "${process.execPath}" "${relay}"\n`);
    chmodSync(script, 0o700);
    writeFileSync(
        relay,
        "const net = require('node:net'); const s = net.connect(Number(process.env.TEST_PORT), '127.0.0.1'); process.stdin.pipe(s).pipe(process.stdout);"
    );
    const controller = new AbortController();
    try {
        const channel = await openBrowserSshWebSocket({
            target: { host: 'remote-test' },
            paths: sshPaths('/tmp/test-known-hosts'),
            daemonPort: 12345,
            token: 'test-token',
            capability: 'A'.repeat(43),
            signal: controller.signal,
            env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TEST_PORT: String(address.port) },
        });
        const message = new Promise<Buffer>(resolve => channel.on('message', data => resolve(data)));
        channel.send(Buffer.from('synthetic-data'), () => undefined);
        expect((await message).toString()).toBe('synthetic-data');
        expect(requests).toEqual(['OPTIONS /', `Bearer test-token ${'A'.repeat(43)} undefined`]);
        const closed = new Promise<void>(resolve => channel.on('close', resolve));
        channel.close();
        await closed;
    } finally {
        controller.abort();
        ws.close();
        http.closeAllConnections();
        await new Promise<void>(resolve => http.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true });
    }
});

test('uses the authenticated channel with the credit-controlled stream adapter', async () => {
    const http = createServer((_req, res) => res.writeHead(204).end());
    const ws = new WebSocketServer({ noServer: true });
    http.on('upgrade', (req, socket, head) => {
        ws.handleUpgrade(req, socket, head, peer => {
            peer.on('message', (data, binary) => {
                if (binary) {
                    if (!Buffer.isBuffer(data)) throw new Error('Expected binary buffer');
                    peer.send(data);
                    peer.send(JSON.stringify({ type: 'credit', bytes: data.length }));
                } else if (JSON.parse(data.toString()).type === 'open') {
                    peer.send(JSON.stringify({ type: 'opened', credit: 65536 }));
                }
            });
        });
    });
    await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
    const address = http.address();
    if (!address || typeof address === 'string') throw new Error('Fixture did not bind');
    const dir = mkdtempSync(path.join(tmpdir(), 'clowdy-ssh-stream-'));
    const relay = path.join(dir, 'relay.cjs');
    writeFileSync(path.join(dir, 'ssh'), `#!/bin/sh\nexec "${process.execPath}" "${relay}"\n`, { mode: 0o700 });
    writeFileSync(
        relay,
        "const s = require('node:net').connect(Number(process.env.TEST_PORT), '127.0.0.1'); process.stdin.pipe(s).pipe(process.stdout);"
    );
    const controller = new AbortController();
    try {
        const channel = await openBrowserSshWebSocket({
            target: { host: 'remote-test' },
            paths: sshPaths('/tmp/test-known-hosts'),
            daemonPort: 12345,
            token: 'test-token',
            capability: 'A'.repeat(43),
            signal: controller.signal,
            env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TEST_PORT: String(address.port) },
        });
        const stream = await openBrowserStream(channel, 'remote.test', 443, controller.signal);
        const result = new Promise<string>(resolve => stream.once('data', data => resolve(data.toString())));
        stream.write('synthetic-marker');
        expect(await result).toBe('synthetic-marker');
        stream.destroy();
    } finally {
        controller.abort();
        ws.close();
        http.closeAllConnections();
        await new Promise<void>(resolve => http.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true });
    }
});

test('rejects an upgrade redirect without sending credentials to its destination', async () => {
    let redirected = false;
    const destination = createServer((_req, res) => {
        redirected = true;
        res.end();
    });
    await new Promise<void>(resolve => destination.listen(0, '127.0.0.1', resolve));
    const destinationAddress = destination.address();
    if (!destinationAddress || typeof destinationAddress === 'string') throw new Error('No destination');
    const http = createServer((_req, res) => res.writeHead(204).end());
    http.on('upgrade', (_req, socket) =>
        socket.end(
            `HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:${destinationAddress.port}/\r\nContent-Length: 0\r\n\r\n`
        )
    );
    await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
    const address = http.address();
    if (!address || typeof address === 'string') throw new Error('Fixture did not bind');
    const dir = mkdtempSync(path.join(tmpdir(), 'clowdy-ssh-redirect-'));
    const relay = path.join(dir, 'relay.cjs');
    writeFileSync(path.join(dir, 'ssh'), `#!/bin/sh\nexec "${process.execPath}" "${relay}"\n`, { mode: 0o700 });
    writeFileSync(
        relay,
        "const s = require('node:net').connect(Number(process.env.TEST_PORT), '127.0.0.1'); process.stdin.pipe(s).pipe(process.stdout);"
    );
    try {
        await expect(
            openBrowserSshWebSocket({
                target: { host: 'remote-test' },
                paths: sshPaths('/tmp/test-known-hosts'),
                daemonPort: 12345,
                token: 'test-token',
                capability: 'A'.repeat(43),
                signal: new AbortController().signal,
                env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TEST_PORT: String(address.port) },
            })
        ).rejects.toThrow('WebSocket connection failed');
        expect(redirected).toBe(false);
    } finally {
        http.closeAllConnections();
        destination.closeAllConnections();
        await Promise.all([
            new Promise<void>(resolve => http.close(() => resolve())),
            new Promise<void>(resolve => destination.close(() => resolve())),
        ]);
        rmSync(dir, { recursive: true, force: true });
    }
});

test('cancels while the WebSocket upgrade is waiting for a response', async () => {
    let started!: () => void;
    const upgrading = new Promise<void>(resolve => {
        started = resolve;
    });
    const http = createServer((_req, res) => res.writeHead(204).end());
    let upgraded: Duplex | undefined;
    http.on('upgrade', (_request, socket) => {
        upgraded = socket;
        started();
    });
    await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
    const address = http.address();
    if (!address || typeof address === 'string') throw new Error('Fixture did not bind');
    const dir = mkdtempSync(path.join(tmpdir(), 'clowdy-ssh-abort-'));
    const relay = path.join(dir, 'relay.cjs');
    writeFileSync(path.join(dir, 'ssh'), `#!/bin/sh\nexec "${process.execPath}" "${relay}"\n`, { mode: 0o700 });
    writeFileSync(
        relay,
        "const s = require('node:net').connect(Number(process.env.TEST_PORT), '127.0.0.1'); process.stdin.pipe(s).pipe(process.stdout);"
    );
    const controller = new AbortController();
    try {
        const opened = openBrowserSshWebSocket({
            target: { host: 'remote-test' },
            paths: sshPaths('/tmp/test-known-hosts'),
            daemonPort: 12345,
            token: 'test-token',
            capability: 'A'.repeat(43),
            signal: controller.signal,
            env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TEST_PORT: String(address.port) },
        });
        await upgrading;
        controller.abort();
        await expect(opened).rejects.toThrow('WebSocket connection failed');
    } finally {
        controller.abort();
        upgraded?.destroy();
        http.closeAllConnections();
        await new Promise<void>(resolve => http.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true });
    }
});
