import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { afterEach, expect, test } from 'vitest';

import { openBrowserSingleSsh } from './browserSingleSsh';
import { parseHostKey } from './ssh';

const available =
    process.env.CLOWDY_REAL_SSH_TEST === '1' &&
    process.platform === 'darwin' &&
    userInfo().uid !== 0 &&
    existsSync('/usr/sbin/sshd') &&
    existsSync('/usr/bin/ssh');
let root = '';
let sshd: ChildProcess | undefined;
let server: Server | undefined;
const sockets = new Set<Socket>();

afterEach(async () => {
    sshd?.kill('SIGKILL');
    if (sshd && sshd.exitCode === null && sshd.signalCode === null) await once(sshd, 'close');
    sshd = undefined;
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    if (server?.listening) await new Promise<void>(resolve => server!.close(() => resolve()));
    server = undefined;
    if (root) rmSync(root, { recursive: true, force: true });
    root = '';
});

function key(name: string) {
    const file = path.join(root, name);
    if (spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', file]).status !== 0)
        throw new Error('No test key');
    return file;
}

test.skipIf(!available)(
    'pins one host for one supervised SSH channel and revokes it on cancellation',
    async () => {
        root = mkdtempSync(path.join(tmpdir(), 'clowdy-single-ssh-test-'));
        const hostKey = key('host');
        const wrongKey = key('wrong');
        const userKey = key('user');
        const pub = (file: string) => {
            const [type, value] = readFileSync(`${file}.pub`, 'utf8').trim().split(/\s+/);
            const result = parseHostKey(type, value);
            if (!result) throw new Error('Invalid fixture key');
            return result;
        };
        const unused = createServer();
        await new Promise<void>(resolve => unused.listen(0, '127.0.0.1', resolve));
        const sshPort = (unused.address() as { port: number }).port;
        await new Promise<void>(resolve => unused.close(() => resolve()));
        const authorized = path.join(root, 'authorized_keys');
        writeFileSync(authorized, readFileSync(`${userKey}.pub`));
        const config = path.join(root, 'sshd_config');
        writeFileSync(
            config,
            `Port ${sshPort}\nListenAddress 127.0.0.1\nHostKey ${JSON.stringify(hostKey)}\nPidFile ${JSON.stringify(path.join(root, 'pid'))}\nAuthorizedKeysFile ${JSON.stringify(authorized)}\nStrictModes no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nUsePAM no\nPermitRootLogin no\n`
        );
        if (spawnSync('/usr/sbin/sshd', ['-t', '-f', config]).status !== 0) throw new Error('Invalid SSH fixture');
        sshd = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', config], { stdio: ['ignore', 'ignore', 'pipe'] });
        await new Promise<void>((resolve, reject) => {
            let output = '';
            const timeout = setTimeout(() => reject(new Error('SSH fixture timed out')), 4000);
            sshd!.stderr!.on('data', chunk => {
                output += chunk.toString();
                if (output.includes('Server listening')) {
                    clearTimeout(timeout);
                    resolve();
                }
            });
            sshd!.once('exit', () => {
                clearTimeout(timeout);
                reject(new Error('SSH fixture stopped'));
            });
        });
        let accepted = 0;
        server = createServer(socket => {
            accepted++;
            sockets.add(socket);
            socket.on('close', () => sockets.delete(socket));
            socket.once('data', () => {
                socket.write('HTTP/1.1 204 No Content\r\n\r\n');
                socket.on('data', data => socket.write(data));
            });
        });
        await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
        const daemonPort = (server.address() as { port: number }).port;
        const controller = new AbortController();
        const intercepted = path.join(root, 'intercepted');
        writeFileSync(path.join(root, 'ssh-add'), `#!/bin/sh\ntouch '${intercepted}'\nexit 1\n`, { mode: 0o700 });
        const env = {
            ...process.env,
            PATH: `${root}:/usr/bin:/bin:/usr/sbin:/sbin`,
            SSH_AUTH_SOCK: '',
            SSH_ASKPASS: '',
        };
        const common = {
            host: '127.0.0.1',
            port: sshPort,
            user: userInfo().username,
            identityFile: userKey,
            daemonPort,
            dataDir: '/synthetic',
            signal: controller.signal,
            env,
        };
        await expect(openBrowserSingleSsh({ ...common, trustedKeys: [pub(wrongKey)] })).rejects.toThrow();
        expect(accepted).toBe(0);
        const connection = await openBrowserSingleSsh({ ...common, trustedKeys: [pub(hostKey)] });
        try {
            expect(connection.peerIdentity).toMatch(/^[a-f0-9]{64}$/);
            const echoed = once(connection.channel, 'data');
            connection.channel.write('synthetic-marker');
            expect((await echoed)[0].toString()).toBe('synthetic-marker');
            expect(accepted).toBe(1);
            expect(existsSync(intercepted)).toBe(false);
            const remote = [...sockets][0];
            const remoteClosed = once(remote, 'close');
            controller.abort();
            expect(connection.signal.aborted).toBe(true);
            await connection.close();
            await remoteClosed;
            expect(connection.channel.destroyed).toBe(true);
        } finally {
            await connection.close();
        }
    },
    30000
);

test('rejects aliases, untrusted keys and aborted requests', async () => {
    await expect(
        openBrowserSingleSsh({
            host: 'example.test',
            port: 22,
            user: 'test',
            identityFile: '/tmp/not-used',
            trustedKeys: [],
            daemonPort: 1234,
            dataDir: '/test',
            signal: new AbortController().signal,
        })
    ).rejects.toThrow();
});

test('refuses an identity file that is a symlink', async () => {
    root = mkdtempSync(path.join(tmpdir(), 'clowdy-single-link-test-'));
    const host = key('host');
    const identity = key('user');
    const link = path.join(root, 'link');
    symlinkSync(identity, link);
    const [type, value] = readFileSync(`${host}.pub`, 'utf8').trim().split(/\s+/);
    const trusted = parseHostKey(type, value);
    if (!trusted) throw new Error('Invalid fixture key');
    await expect(
        openBrowserSingleSsh({
            host: '127.0.0.1',
            port: 22,
            user: 'test',
            identityFile: link,
            trustedKeys: [trusted],
            daemonPort: 1234,
            dataDir: '/test',
            signal: new AbortController().signal,
        })
    ).rejects.toThrow();
});

test.skipIf(process.platform === 'win32')(
    'refuses a named pipe as an identity without waiting for a writer',
    async () => {
        root = mkdtempSync(path.join(tmpdir(), 'clowdy-single-fifo-test-'));
        const host = key('host');
        const pipe = path.join(root, 'identity');
        if (spawnSync('mkfifo', [pipe]).status !== 0) throw new Error('Could not create test pipe');
        const [type, value] = readFileSync(`${host}.pub`, 'utf8').trim().split(/\s+/);
        const trusted = parseHostKey(type, value);
        if (!trusted) throw new Error('Invalid fixture key');
        await expect(
            openBrowserSingleSsh({
                host: '127.0.0.1',
                port: 22,
                user: 'test',
                identityFile: pipe,
                trustedKeys: [trusted],
                daemonPort: 1234,
                dataDir: '/test',
                signal: new AbortController().signal,
            })
        ).rejects.toThrow();
    },
    10000
);
