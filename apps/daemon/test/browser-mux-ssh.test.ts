import { expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

import { openBrowserMux } from '../../desktop/src/main/remote/browserMux';
import { openBrowserSingleSsh } from '../../desktop/src/main/remote/browserSingleSsh';
import { parseHostKey } from '../../desktop/src/main/remote/ssh';
import { browserMux } from '../src/http/browserMux';

import type { BrowserStreamChannel } from '../../desktop/src/main/remote/browserStream';

async function bounded<T>(promise: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error('Synthetic SSH operation timed out')), 8000);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

test.skipIf(
    process.env.CLOWDY_REAL_SSH_TEST !== '1' ||
        process.platform !== 'darwin' ||
        userInfo().uid === 0 ||
        !existsSync('/usr/sbin/sshd')
)(
    'multiplexes independent streams over one pinned SSH connection and cancels them together',
    async () => {
        const directory = mkdtempSync(path.join(tmpdir(), 'clowdy-mux-ssh-'));
        const cleanups: Array<() => void | Promise<void>> = [() => rmSync(directory, { recursive: true, force: true })];
        const failures: unknown[] = [];
        try {
            const hostKey = path.join(directory, 'host');
            const userKey = path.join(directory, 'user');
            for (const key of [hostKey, userKey]) {
                if (spawnSync('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]).status !== 0)
                    throw new Error('Could not generate synthetic key');
            }
            const [keyType, keyData] = readFileSync(`${hostKey}.pub`, 'utf8').trim().split(/\s+/);
            const trusted = parseHostKey(keyType, keyData);
            if (!trusted) throw new Error('Invalid synthetic key');
            const reserve = createServer();
            cleanups.push(
                () => new Promise<void>(resolve => (reserve.listening ? reserve.close(() => resolve()) : resolve()))
            );
            await new Promise<void>(resolve => reserve.listen(0, '127.0.0.1', resolve));
            const sshPort = (reserve.address() as { port: number }).port;
            await new Promise<void>(resolve => reserve.close(() => resolve()));
            const auth = path.join(directory, 'authorized_keys');
            writeFileSync(auth, readFileSync(`${userKey}.pub`), { mode: 0o600 });
            const config = path.join(directory, 'sshd_config');
            writeFileSync(
                config,
                `Port ${sshPort}\nListenAddress 127.0.0.1\nHostKey ${JSON.stringify(hostKey)}\nPidFile ${JSON.stringify(path.join(directory, 'pid'))}\nAuthorizedKeysFile ${JSON.stringify(auth)}\nStrictModes no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nUsePAM no\nPermitRootLogin no\nAllowTcpForwarding yes\n`
            );
            if (spawnSync('/usr/sbin/sshd', ['-t', '-f', config]).status !== 0) throw new Error('Invalid SSH fixture');
            const sshd = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', config], { stdio: ['ignore', 'ignore', 'pipe'] });
            cleanups.push(async () => {
                if (sshd.exitCode !== null || sshd.signalCode !== null || !sshd.pid) return;
                const exited = once(sshd, 'close').catch(() => undefined);
                sshd.kill('SIGKILL');
                await exited;
            });
            await new Promise<void>((resolve, reject) => {
                let output = '';
                const timeout = setTimeout(() => reject(new Error('SSH fixture timed out')), 4000);
                sshd.stderr.on('data', data => {
                    output = (output + data.toString()).slice(-2048);
                    if (output.includes('Server listening')) {
                        clearTimeout(timeout);
                        resolve();
                    }
                });
                sshd.once('exit', () => {
                    clearTimeout(timeout);
                    reject(new Error('SSH fixture exited'));
                });
                sshd.once('error', reject);
            });
            const remoteSockets = new Set<Socket>();
            const remote = createServer(socket => {
                remoteSockets.add(socket);
                socket.once('close', () => remoteSockets.delete(socket));
                socket.pipe(socket);
            });
            cleanups.push(async () => {
                for (const socket of remoteSockets) socket.destroy();
                await new Promise<void>(resolve => (remote.listening ? remote.close(() => resolve()) : resolve()));
            });
            await new Promise<void>(resolve => remote.listen(0, '127.0.0.1', resolve));
            const remotePort = (remote.address() as { port: number }).port;
            const token = randomBytes(32).toString('hex');
            const mux = browserMux(token);
            const daemon = Bun.serve({
                hostname: '127.0.0.1',
                port: 0,
                fetch: (request, server) =>
                    request.method === 'OPTIONS'
                        ? new Response(null, { status: 204 })
                        : mux.open(request, server, false),
                websocket: mux.handler,
            });
            cleanups.push(() => daemon.stop(true));
            const controller = new AbortController();
            const carrier = await openBrowserSingleSsh({
                host: '127.0.0.1',
                port: sshPort,
                user: userInfo().username,
                identityFile: userKey,
                trustedKeys: [trusted],
                daemonPort: daemon.port!,
                dataDir: '/synthetic',
                signal: controller.signal,
                env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: directory },
            });
            cleanups.push(async () => {
                controller.abort();
                await carrier.close();
            });
            Object.assign(carrier.channel, { setTimeout: () => carrier.channel });
            const socket = new WebSocket('ws://127.0.0.1/v1/browser-mux', {
                createConnection: () => carrier.channel as Socket,
                followRedirects: false,
                perMessageDeflate: false,
                maxPayload: 16413,
                handshakeTimeout: 8000,
            });
            cleanups.push(() => socket.terminate());
            await bounded(once(socket, 'open'));
            const muxClient = await openBrowserMux(socket as unknown as BrowserStreamChannel, token, carrier.signal);
            const oneSignal = new AbortController();
            const [one, two] = await Promise.all([
                muxClient.open('127.0.0.1', remotePort, oneSignal.signal),
                muxClient.open('127.0.0.1', remotePort, carrier.signal),
            ]);
            const payload = Buffer.alloc(150000, 0x73);
            const chunks: Buffer[] = [];
            let received = 0;
            const echo = new Promise<Buffer>((resolve, reject) => {
                two.on('data', (chunk: Buffer) => {
                    chunks.push(chunk);
                    received += chunk.length;
                    if (received >= payload.length) resolve(Buffer.concat(chunks));
                });
                two.once('error', reject);
            });
            two.write(payload);
            expect((await bounded(echo)).equals(payload)).toBe(true);
            const oneClosed = new Promise<void>(resolve => one.once('close', resolve));
            oneSignal.abort();
            await bounded(oneClosed);
            const marker = once(two, 'data');
            two.write('second-still-open');
            expect((await bounded(marker))[0].toString()).toBe('second-still-open');
            const remoteClosed = Promise.all([...remoteSockets].map(s => once(s, 'close')));
            controller.abort();
            await carrier.close();
            await bounded(remoteClosed);
            expect(two.destroyed).toBe(true);
        } catch (error) {
            failures.push(error);
        } finally {
            for (const cleanup of cleanups.reverse()) {
                try {
                    await cleanup();
                } catch (error) {
                    failures.push(error);
                }
            }
        }
        if (failures.length) throw new AggregateError(failures, 'Synthetic mux SSH fixture failed');
    },
    30000
);
