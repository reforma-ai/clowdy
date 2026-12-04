import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { type WebSocket, WebSocketServer } from 'ws';

import { RemoteBrowserPartitions } from './browserPartition';
import { openBrowserRemoteNetwork } from './browserRemoteNetwork';
import { sshPaths } from './ssh';

test('forwards streams while the owner lives and holds a disabled proxy until fencing', async () => {
    const server = createServer((_req, res) => res.writeHead(204).end());
    const wss = new WebSocketServer({ noServer: true });
    let owner!: WebSocket;
    const destinations: unknown[] = [];
    server.on('upgrade', (request, socket, head) => {
        wss.handleUpgrade(request, socket, head, peer => {
            if (request.url === '/v1/remote-browser-owner') {
                owner = peer;
                peer.send(JSON.stringify({ type: 'owner', capability: 'A'.repeat(43), generation: 1 }));
            } else {
                peer.on('message', (data, binary) => {
                    if (binary) {
                        peer.send(data, { binary: true });
                        peer.send(JSON.stringify({ type: 'credit', bytes: (data as Buffer).length }));
                        return;
                    }
                    const message = JSON.parse(data.toString());
                    if (message.type === 'open') {
                        destinations.push([message.host, message.port, request.headers['x-clowdy-browser-capability']]);
                        peer.send(JSON.stringify({ type: 'opened', credit: 65536 }));
                    }
                });
            }
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No test port');
    const dir = mkdtempSync(path.join(tmpdir(), 'clowdy-network-'));
    const relay = path.join(dir, 'relay.cjs');
    writeFileSync(path.join(dir, 'ssh'), `#!/bin/sh\nexec "${process.execPath}" "${relay}"\n`, { mode: 0o700 });
    writeFileSync(
        relay,
        "const s = require('node:net').connect(Number(process.env.TEST_PORT), '127.0.0.1'); process.stdin.pipe(s).pipe(process.stdout);"
    );
    const events: string[] = [];
    let failFence = true;
    let proxyPort = 0;
    const partitions = new RemoteBrowserPartitions(() => ({
        async setProxy(config) {
            proxyPort = Number(/http=127\.0\.0\.1:(\d+)/.exec(config.proxyRules)?.[1]);
        },
        async closeAllConnections() {
            events.push('connections closed');
        },
    }));
    const abort = new AbortController();
    let network: Awaited<ReturnType<typeof openBrowserRemoteNetwork>> | undefined;
    try {
        network = await openBrowserRemoteNetwork({
            target: { host: 'remote-test' },
            paths: sshPaths('/tmp/test-known-hosts'),
            daemonPort: 12345,
            token: 'test-token',
            environmentId: 'env_network0001',
            peerIdentity: 'test-peer',
            partitions,
            signal: abort.signal,
            fence: async () => {
                events.push('fenced');
                if (failFence) throw new Error('Fence failed');
            },
            env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TEST_PORT: String(address.port) },
        });
        await network.ready;
        const challenge = {
            isProxy: true,
            host: '127.0.0.1',
            port: proxyPort,
            scheme: 'basic',
            realm: 'clowdy-remote',
        };
        expect(network.authenticateProxy({ ...challenge, port: proxyPort + 1 })).toBeUndefined();
        expect(network.authenticateProxy({ ...challenge, isProxy: false })).toBeUndefined();
        expect(network.authenticateProxy({ ...challenge, host: 'localhost' })).toBeUndefined();
        expect(network.authenticateProxy({ ...challenge, scheme: 'digest' })).toBeUndefined();
        expect(network.authenticateProxy({ ...challenge, realm: 'other' })).toBeUndefined();
        const credentials = network.authenticateProxy(challenge);
        expect(credentials).toBeDefined();
        const socket = connect(proxyPort, '127.0.0.1');
        socket.on('error', () => undefined);
        const auth = Buffer.from(`${credentials!.username}:${credentials!.password}`).toString('base64');
        socket.write(
            `CONNECT remote.test:80 HTTP/1.1\r\nHost: remote.test:80\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`
        );
        const headers = await new Promise<string>(resolve => socket.once('data', data => resolve(data.toString())));
        expect(headers).toContain('200 Connection Established');
        const echo = new Promise<string>(resolve => socket.once('data', data => resolve(data.toString())));
        socket.write('marker');
        expect(await echo).toBe('marker');
        expect(destinations).toEqual([['remote.test', 80, 'A'.repeat(43)]]);
        const disconnected = new Promise<void>(resolve =>
            network!.signal.addEventListener('abort', () => resolve(), { once: true })
        );
        const socketClosed = new Promise<void>(resolve => socket.once('close', () => resolve()));
        owner.terminate();
        await disconnected;
        await socketClosed;
        expect(network.authenticateProxy(challenge)).toBeUndefined();
        const held = connect(proxyPort, '127.0.0.1');
        held.write(
            `CONNECT remote.test:80 HTTP/1.1\r\nHost: remote.test:80\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`
        );
        expect(await new Promise<string>(resolve => held.once('data', data => resolve(data.toString())))).toContain(
            '503 Service Unavailable'
        );
        await expect(network.dispose()).rejects.toThrow('Fence failed');
        expect(events).toEqual(['fenced']);
        const stillHeld = connect(proxyPort, '127.0.0.1');
        stillHeld.write(
            `CONNECT remote.test:80 HTTP/1.1\r\nHost: remote.test:80\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`
        );
        expect(
            await new Promise<string>(resolve => stillHeld.once('data', data => resolve(data.toString())))
        ).toContain('503 Service Unavailable');
        failFence = false;
        await network.dispose();
        expect(events).toEqual(['fenced', 'fenced', 'connections closed']);
    } finally {
        abort.abort();
        failFence = false;
        await network?.dispose();
        for (const client of wss.clients) client.terminate();
        wss.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true });
    }
});
