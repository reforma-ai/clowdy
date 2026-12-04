import { expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';

import { openBrowserProxy } from '../../desktop/src/main/remote/browserProxy';
import { openBrowserSshWebSocket } from '../../desktop/src/main/remote/browserSshWebSocket';
import { openBrowserStream } from '../../desktop/src/main/remote/browserStream';
import { sshPaths } from '../../desktop/src/main/remote/ssh';
import { remoteBrowserStreams } from '../src/http/remoteBrowserStream';

test.skipIf(process.env.CLOWDY_TEST_REAL_SSH !== '1')(
    'proxies through a disposable SSH server',
    async () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'clowdy-browser-sshd-'));
        const cleanup: Array<() => void | Promise<void>> = [() => rmSync(dir, { recursive: true, force: true })];
        try {
            const hostKey = path.join(dir, 'host');
            const userKey = path.join(dir, 'user');
            for (const key of [hostKey, userKey]) {
                const generated = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
                if (generated.status !== 0) throw new Error('Could not generate test SSH keys');
            }
            const authorized = path.join(dir, 'authorized_keys');
            writeFileSync(authorized, readFileSync(`${userKey}.pub`));
            chmodSync(authorized, 0o600);
            const reserve = createServer();
            cleanup.push(
                () =>
                    new Promise<void>(resolve => {
                        if (!reserve.listening) return resolve();
                        reserve.close(() => resolve());
                    })
            );
            await new Promise<void>(resolve => reserve.listen(0, '127.0.0.1', resolve));
            const reserved = reserve.address();
            if (!reserved || typeof reserved === 'string') throw new Error('Could not reserve SSH port');
            const sshPort = reserved.port;
            await new Promise<void>(resolve => reserve.close(() => resolve()));
            const known = path.join(dir, 'known_hosts');
            writeFileSync(known, `[127.0.0.1]:${sshPort} ${readFileSync(`${hostKey}.pub`, 'utf8').trim()}\n`);
            // OpenSSH normally reads the account's configuration even when HOME is changed.
            writeFileSync(path.join(dir, 'ssh'), '#!/bin/sh\nexec /usr/bin/ssh -F /dev/null "$@"\n', { mode: 0o700 });
            const sshEnv: NodeJS.ProcessEnv = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
            delete sshEnv.SSH_AUTH_SOCK;
            delete sshEnv.SSH_ASKPASS;
            const sshd = spawn(
                '/usr/sbin/sshd',
                [
                    '-D',
                    '-e',
                    '-f',
                    '/dev/null',
                    '-p',
                    String(sshPort),
                    '-o',
                    `HostKey=${hostKey}`,
                    '-o',
                    `PidFile=${dir}/sshd.pid`,
                    '-o',
                    'ListenAddress=127.0.0.1',
                    '-o',
                    `AuthorizedKeysFile=${authorized}`,
                    '-o',
                    'StrictModes=no',
                    '-o',
                    'PasswordAuthentication=no',
                    '-o',
                    'KbdInteractiveAuthentication=no',
                    '-o',
                    'UsePAM=no',
                    '-o',
                    'AllowTcpForwarding=yes',
                    '-o',
                    'LogLevel=ERROR',
                ],
                { stdio: ['ignore', 'ignore', 'pipe'] }
            );
            sshd.on('error', () => undefined);
            cleanup.push(async () => {
                if (sshd.exitCode !== null || sshd.signalCode !== null || !sshd.pid) return;
                const closed = once(sshd, 'close').catch(() => undefined);
                sshd.kill('SIGKILL');
                await closed;
            });
            let diagnostic = '';
            sshd.stderr.on('data', data => {
                diagnostic = (diagnostic + data.toString()).slice(0, 1000);
            });
            const upstream = createServer(socket => {
                socket.write('remote-marker:');
                socket.pipe(socket);
            });
            cleanup.push(
                () =>
                    new Promise<void>(resolve => {
                        if (!upstream.listening) return resolve();
                        upstream.close(() => resolve());
                    })
            );
            const incoming = once(upstream, 'connection') as Promise<[Socket]>;
            await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
            const address = upstream.address();
            if (!address || typeof address === 'string') throw new Error('Fixture did not bind');
            const streams = remoteBrowserStreams();
            const lease = streams.createSession({ environmentId: 'ssh-test', generation: 1 });
            const token = 'synthetic-daemon-token';
            const daemon = Bun.serve({
                hostname: '127.0.0.1',
                port: 0,
                fetch: (req, server) =>
                    req.method === 'OPTIONS'
                        ? new Response(null, { status: 204 })
                        : streams.open(req, server, token, false),
                websocket: streams.handler,
            });
            cleanup.push(() => daemon.stop(true));
            const daemonPort = daemon.port;
            if (!daemonPort) throw new Error('Fixture daemon did not bind');
            const controller = new AbortController();
            const proxy = await openBrowserProxy(async (host, port, signal) => {
                const socket = await openBrowserSshWebSocket({
                    target: { host: '127.0.0.1', port: sshPort, user: userInfo().username, identityFile: userKey },
                    paths: sshPaths(known),
                    daemonPort,
                    token,
                    capability: lease.capability,
                    signal,
                    env: sshEnv,
                });
                return openBrowserStream(socket, host, port, signal);
            });
            cleanup.push(async () => {
                controller.abort();
                lease.revoke();
                await proxy.close();
            });
            const client = connect(proxy.port, '127.0.0.1');
            cleanup.push(() => {
                client.destroy();
            });
            const connected = once(client, 'connect');
            // sshd startup is asynchronous; this probe is isolated and uses no real credentials.
            await new Promise(resolve => setTimeout(resolve, 300));
            if (sshd.exitCode !== null) throw new Error(`Test sshd exited: ${diagnostic}`);
            await connected;
            const authority = `localhost:${address.port}`;
            const auth = Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64');
            const payload = Buffer.alloc(150000, 0x91);
            const expected = Buffer.concat([
                Buffer.from('HTTP/1.1 200 Connection Established\r\n\r\nremote-marker:'),
                payload,
            ]);
            const chunks: Buffer[] = [];
            let bytes = 0;
            const result = new Promise<Buffer>((resolve, reject) => {
                client.on('data', chunk => {
                    chunks.push(chunk);
                    bytes += chunk.length;
                    if (Buffer.concat(chunks).toString('utf8', 0, 12).startsWith('HTTP/1.1 502'))
                        reject(new Error(`Proxy failed; sshd: ${diagnostic}`));
                    if (bytes >= expected.length) resolve(Buffer.concat(chunks));
                });
                client.on('error', reject);
                client.on('close', () =>
                    reject(
                        new Error(
                            `Proxy closed early: ${Buffer.concat(chunks).toString('utf8', 0, 120)}; sshd: ${diagnostic}`
                        )
                    )
                );
            });
            client.write(
                `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`
            );
            client.write(payload);
            let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
            const deadline = new Promise<never>((_, reject) => {
                deadlineTimer = setTimeout(() => reject(new Error(`Proxy timeout; sshd: ${diagnostic}`)), 6000);
            });
            try {
                expect((await Promise.race([result, deadline])).equals(expected)).toBe(true);
            } finally {
                clearTimeout(deadlineTimer);
            }
            const [remote] = await incoming;
            const closed = once(remote, 'close');
            proxy.disable();
            await closed;
            expect(remote.destroyed).toBe(true);
        } finally {
            for (const dispose of cleanup.reverse()) await dispose();
        }
    },
    20000
);
