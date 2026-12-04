import { expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';

import { RemoteBrowserPartitions } from '../../desktop/src/main/remote/browserPartition';
import { openBrowserRemoteNetwork } from '../../desktop/src/main/remote/browserRemoteNetwork';
import { sshPaths } from '../../desktop/src/main/remote/ssh';
import { cleanTempDirs, startHarness } from './helpers';

test.skipIf(process.env.CLOWDY_TEST_REAL_SSH !== '1')(
    'proxies through a disposable SSH server and the real daemon routes',
    async () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'clowdy-browser-sshd-'));
        const cleanup: Array<() => void | Promise<void>> = [() => rmSync(dir, { recursive: true, force: true })];
        const failures: unknown[] = [];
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
            const direct = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
            const directPort = direct.port!;
            direct.stop(true);
            cleanup.push(() => cleanTempDirs());
            const daemon = await startHarness({ direct: { host: '127.0.0.1', port: directPort } });
            cleanup.push(() => daemon.stop());
            const daemonPort = Number(new URL(daemon.url).port);
            if (!daemonPort) throw new Error('Fixture daemon did not bind');
            // Allow the isolated SSH listener to start before the coordinator opens its owner channel.
            await new Promise(resolve => setTimeout(resolve, 300));
            if (sshd.exitCode !== null) throw new Error(`Test sshd exited: ${diagnostic}`);
            const controller = new AbortController();
            let proxyPort = 0;
            const partitions = new RemoteBrowserPartitions(() => ({
                async setProxy(config) {
                    proxyPort = Number(/http=127\.0\.0\.1:(\d+)/.exec(config.proxyRules)?.[1]);
                },
                async closeAllConnections() {},
            }));
            const network = await openBrowserRemoteNetwork({
                target: { host: '127.0.0.1', port: sshPort, user: userInfo().username, identityFile: userKey },
                paths: sshPaths(known),
                daemonPort,
                token: daemon.config.token,
                environmentId: 'env_12345678',
                peerIdentity: 'synthetic-peer',
                partitions,
                fence: async () => {},
                signal: controller.signal,
                env: sshEnv,
            });
            cleanup.push(async () => {
                controller.abort();
                await network.dispose();
            });
            await network.ready;
            expect(
                (
                    await fetch(`http://127.0.0.1:${directPort}/v1/remote-browser-owner`, {
                        headers: {
                            authorization: `Bearer ${daemon.config.token}`,
                            'x-clowdy-browser-environment': 'env_12345678',
                        },
                    })
                ).status
            ).toBe(403);
            expect(
                (
                    await fetch(`http://127.0.0.1:${directPort}/v1/remote-browser-stream`, {
                        headers: { authorization: `Bearer ${daemon.config.token}` },
                    })
                ).status
            ).toBe(403);
            const client = connect(proxyPort, '127.0.0.1');
            cleanup.push(() => {
                client.destroy();
            });
            const connected = once(client, 'connect');
            await connected;
            const authority = `localhost:${address.port}`;
            const credentials = network.authenticateProxy({
                isProxy: true,
                host: '127.0.0.1',
                port: proxyPort,
                scheme: 'basic',
                realm: 'clowdy-remote',
            });
            if (!credentials) throw new Error('Proxy credentials unavailable');
            const auth = Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64');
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
            controller.abort();
            await closed;
            expect(remote.destroyed).toBe(true);
        } catch (error) {
            failures.push(error);
        } finally {
            for (const dispose of cleanup.reverse()) {
                try {
                    await dispose();
                } catch (error) {
                    failures.push(error);
                }
            }
        }
        if (failures.length) throw new AggregateError(failures, 'SSH fixture failed');
    },
    20000
);
