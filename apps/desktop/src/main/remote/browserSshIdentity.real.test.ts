import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { PROTOCOL_VERSION } from '@clowdy/protocol';
import { afterEach, expect, test } from 'vitest';

import { freezeBrowserSshIdentity } from './browserSshIdentity';
import { nodeSshRunner, parseHostKey } from './ssh';

const available =
    process.env.CLOWDY_REAL_SSH_TEST === '1' &&
    process.platform === 'darwin' &&
    userInfo().uid !== 0 &&
    existsSync('/usr/sbin/sshd') &&
    existsSync('/usr/bin/ssh') &&
    !spawnSync('ssh-keygen', ['-V']).error;
let directory = '';
let sshd: ChildProcess | undefined;
let daemon: Server | undefined;
const connections = new Set<Socket>();

afterEach(async () => {
    sshd?.kill('SIGKILL');
    if (sshd && sshd.exitCode === null && sshd.signalCode === null) await once(sshd, 'exit').catch(() => undefined);
    sshd = undefined;
    for (const socket of connections) socket.destroy();
    connections.clear();
    if (daemon?.listening) await new Promise<void>(resolve => daemon!.close(() => resolve()));
    daemon = undefined;
    if (directory) rmSync(directory, { force: true, recursive: true });
    directory = '';
});

function key(name: string) {
    const filename = path.join(directory, name);
    const result = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', filename]);
    if (result.status !== 0) throw new Error(`Cannot create disposable SSH key: ${result.stderr.toString()}`);
    return filename;
}

async function port(): Promise<number> {
    const server = createServer();
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const value = (server.address() as { port: number }).port;
    await new Promise<void>(resolve => server.close(() => resolve()));
    return value;
}

test.skipIf(!available)(
    'pins an isolated SSH host and refuses a different host key',
    async () => {
        directory = mkdtempSync(path.join(tmpdir(), 'clowdy-real-ssh-'));
        const host = key('host');
        const wrong = key('wrong');
        const user = key('user');
        const sshWrapper = path.join(directory, 'ssh');
        writeFileSync(sshWrapper, '#!/bin/sh\nexec /usr/bin/ssh -F /dev/null "$@"\n');
        chmodSync(sshWrapper, 0o700);
        const env = { ...process.env, PATH: `${directory}:${process.env.PATH}`, SSH_AUTH_SOCK: '' };
        const sshPort = await port();
        const config = path.join(directory, 'sshd_config');
        const authorized = path.join(directory, 'authorized_keys');
        writeFileSync(authorized, readFileSync(`${user}.pub`));
        writeFileSync(
            config,
            `Port ${sshPort}\nListenAddress 127.0.0.1\nHostKey ${JSON.stringify(host)}\nPidFile ${JSON.stringify(path.join(directory, 'pid'))}\nAuthorizedKeysFile ${JSON.stringify(authorized)}\nStrictModes no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nUsePAM no\nPermitRootLogin no\n`
        );
        const checked = spawnSync('/usr/sbin/sshd', ['-t', '-f', config], { encoding: 'utf8' });
        if (checked.status !== 0) throw new Error(`Isolated sshd configuration failed: ${checked.stderr}`);
        sshd = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', config], { stdio: ['ignore', 'ignore', 'pipe'] });
        let diagnostics = '';
        sshd.stderr!.on('data', data => {
            diagnostics += data.toString();
        });
        await new Promise<void>((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error(`sshd did not start: ${diagnostics}`)), 4000);
            sshd!.stderr!.on('data', () => {
                if (diagnostics.includes('Server listening')) {
                    clearTimeout(timeout);
                    resolve();
                }
            });
            sshd!.once('exit', () => {
                clearTimeout(timeout);
                reject(new Error(`sshd failed: ${diagnostics}`));
            });
        });
        let accepted = 0;
        daemon = createServer(socket => {
            accepted++;
            connections.add(socket);
            socket.on('close', () => connections.delete(socket));
            let handshake = true;
            socket.on('data', data => {
                if (handshake) {
                    handshake = false;
                    socket.write('HTTP/1.1 204 No Content\r\n\r\n');
                } else socket.write(data);
            });
        });
        await new Promise<void>(resolve => daemon!.listen(0, '127.0.0.1', resolve));
        const daemonPort = (daemon.address() as { port: number }).port;
        const dataDir = path.join(directory, 'daemon');
        const { mkdirSync } = await import('node:fs');
        mkdirSync(dataDir);
        writeFileSync(
            path.join(dataDir, 'daemon.json'),
            JSON.stringify({
                pid: 1,
                port: daemonPort,
                token: 'synthetic-token',
                protocol: PROTOCOL_VERSION,
                startedAt: 1,
            })
        );
        const keyFrom = (filename: string) => {
            const [type, value] = readFileSync(`${filename}.pub`, 'utf8').trim().split(/\s+/);
            const key = parseHostKey(type, value);
            if (!key) throw new Error('Invalid fixture key');
            return key;
        };
        const controller = new AbortController();
        const options = {
            effective: { hostname: '127.0.0.1', port: sshPort, proxied: false, forwards: [] },
            user: userInfo().username,
            identityFile: user,
            dataDir,
            signal: controller.signal,
            runner: nodeSshRunner(env),
        };
        const wrongBinding = await freezeBrowserSshIdentity({
            ...options,
            knownHosts: { keysFor: async () => [keyFrom(wrong)] },
        });
        await expect(wrongBinding.discover()).rejects.toThrow();
        await wrongBinding.close();
        expect(accepted).toBe(0);
        const binding = await freezeBrowserSshIdentity({
            ...options,
            knownHosts: { keysFor: async () => [keyFrom(host)] },
        });
        try {
            const discovered = await binding.discover();
            expect({ token: discovered.token, port: discovered.port, peer: discovered.peerIdentity.length }).toEqual({
                token: 'synthetic-token',
                port: daemonPort,
                peer: 64,
            });
            const ssh = spawn('/usr/bin/ssh', [...binding.argumentsFor()], {
                env: { ...env, SSH_AUTH_SOCK: '' },
                stdio: ['pipe', 'pipe', 'pipe'],
            });
            ssh.stdin.write('hello');
            expect((await once(ssh.stdout, 'data'))[0].toString()).toContain('204 No Content');
            ssh.kill('SIGKILL');
            await once(ssh, 'close');
            expect(accepted).toBe(1);
            controller.abort();
            expect(() => binding.argumentsFor()).toThrow();
        } finally {
            await binding.close();
        }
    },
    30000
);
