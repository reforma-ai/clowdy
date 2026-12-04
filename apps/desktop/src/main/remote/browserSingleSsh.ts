import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Duplex } from 'node:stream';

import { isValidRemotePort, isValidRemoteUser } from '../../shared/remote';
import { commonOptions, parseHostKey, sshEnvironment, sshPathOption, sshPaths } from './ssh';

import type { HostKey } from './ssh';

/** A single SSH process: caller must establish that the key came from the environment's trust store. */
export async function openBrowserSingleSsh(options: {
    host: string;
    port: number;
    user: string;
    identityFile: string;
    trustedKeys: readonly HostKey[];
    daemonPort: number;
    dataDir: string;
    signal: AbortSignal;
    env?: NodeJS.ProcessEnv;
}): Promise<{ channel: Duplex; peerIdentity: string; signal: AbortSignal; close: () => Promise<void> }> {
    const { host, port, user, identityFile, trustedKeys, daemonPort, dataDir, signal } = options;
    // Only explicit IP destinations are supported: no aliases, dynamic DNS, proxy or jump configuration.
    if (
        !isIP(host) ||
        !isValidRemotePort(port) ||
        !isValidRemotePort(daemonPort) ||
        !isValidRemoteUser(user) ||
        !path.isAbsolute(identityFile) ||
        /[\0\r\n]/.test(identityFile) ||
        !dataDir ||
        /[\0\r\n]/.test(dataDir) ||
        trustedKeys.length !== 1 ||
        signal.aborted ||
        process.platform === 'win32'
    )
        throw new Error('Unsupported isolated SSH connection');
    const trusted = parseHostKey(trustedKeys[0].keyType, trustedKeys[0].key);
    if (!trusted) throw new Error('Invalid trusted SSH key');
    const directory = await mkdtemp(path.join(tmpdir(), 'clowdy-single-ssh-'));
    const pinned = path.join(directory, 'known_hosts');
    const agentSocket = path.join(directory, 'agent');
    let child: ReturnType<typeof spawn> | undefined;
    let agent: ReturnType<typeof spawn> | undefined;
    let add: ReturnType<typeof spawn> | undefined;
    let closed = false;
    const lifetime = new AbortController();
    let finished: Promise<void> | undefined;
    const abort = () => {
        lifetime.abort();
        child?.kill('SIGKILL');
        add?.kill('SIGKILL');
        agent?.kill('SIGKILL');
    };
    const close = () =>
        (finished ??= (async () => {
            closed = true;
            abort();
            for (const process of [child, add, agent]) {
                if (process && process.exitCode === null && process.signalCode === null && process.pid)
                    await new Promise<void>(resolve => process.once('close', () => resolve()));
            }
            signal.removeEventListener('abort', abort);
            await rm(directory, { recursive: true, force: true });
        })());
    try {
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) throw new Error('SSH connection cancelled');
        const inherited = sshEnvironment(options.env ?? process.env);
        // The private key is sent to ssh-add. Do not resolve its executable through an
        // inherited PATH or permit dynamic-loader injection into any of the helpers.
        for (const name of Object.keys(inherited)) {
            if (/^(?:LD_|DYLD_)/i.test(name)) delete inherited[name];
        }
        const env = {
            ...inherited,
            SSH_AUTH_SOCK: agentSocket,
            SSH_ASKPASS: '',
            SSH_ASKPASS_REQUIRE: 'never',
        };
        agent = spawn('/usr/bin/ssh-agent', ['-D', '-a', agentSocket], {
            env,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
        });
        agent.stderr!.resume();
        await new Promise<void>((resolve, reject) => {
            let output = '';
            const timeout = setTimeout(() => reject(new Error('SSH agent unavailable')), 5000);
            agent!.once('error', () => {
                clearTimeout(timeout);
                reject(new Error('SSH agent unavailable'));
            });
            agent!.once('exit', () => {
                clearTimeout(timeout);
                reject(new Error('SSH agent unavailable'));
            });
            agent!.stdout!.on('data', function readAgentOutput(data) {
                output += data.toString();
                if (output.length > 4096) {
                    clearTimeout(timeout);
                    reject(new Error('SSH agent unavailable'));
                } else if (output.includes('SSH_AUTH_SOCK=')) {
                    clearTimeout(timeout);
                    agent!.stdout!.off('data', readAgentOutput);
                    agent!.stdout!.resume();
                    resolve();
                }
            });
        });
        if (signal.aborted) throw new Error('SSH connection cancelled');
        // A FIFO or device must not block the open before its type can be checked.
        const handle = await open(identityFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            const stat = await handle.stat();
            if (!stat.isFile() || stat.size < 1 || stat.size > 131072) throw new Error('Unsupported SSH identity');
            const contents = Buffer.alloc(131073);
            try {
                let length = 0;
                while (length < contents.length) {
                    const result = await handle.read(contents, length, contents.length - length, null);
                    if (result.bytesRead === 0) break;
                    length += result.bytesRead;
                }
                if (!length || length > 131072) throw new Error('Unsupported SSH identity');
                // A parent crash can orphan ssh-agent; expire its key even if cleanup never runs.
                add = spawn('/usr/bin/ssh-add', ['-t', '15', '-'], {
                    env,
                    stdio: ['pipe', 'ignore', 'ignore'],
                    windowsHide: true,
                });
                await new Promise<void>((resolve, reject) => {
                    const timeout = setTimeout(() => {
                        add!.kill('SIGKILL');
                        reject(new Error('SSH identity unavailable'));
                    }, 5000);
                    add!.stdin!.on('error', () => undefined);
                    add!.once('error', () => {
                        clearTimeout(timeout);
                        reject(new Error('SSH identity unavailable'));
                    });
                    add!.once('exit', code => {
                        clearTimeout(timeout);
                        if (code === 0) resolve();
                        else reject(new Error('SSH identity unavailable'));
                    });
                    add!.stdin!.end(contents.subarray(0, length));
                });
            } finally {
                contents.fill(0);
            }
        } finally {
            await handle.close();
        }
        await writeFile(pinned, `clowdy-pinned ${trusted.keyType} ${trusted.key}\n`, { mode: 0o600, flag: 'wx' });
        if (signal.aborted || closed) throw new Error('SSH connection cancelled');
        const args = [
            '-F',
            '/dev/null',
            '-o',
            'ProxyCommand=none',
            '-o',
            'ProxyJump=none',
            '-o',
            'ClearAllForwardings=yes',
            '-o',
            'HostKeyAlias=clowdy-pinned',
            '-o',
            sshPathOption('IdentityAgent', agentSocket),
            '-o',
            'IdentitiesOnly=no',
            '-o',
            'IdentityFile=none',
            '-o',
            'PreferredAuthentications=publickey',
            '-o',
            'PasswordAuthentication=no',
            '-o',
            'KbdInteractiveAuthentication=no',
            '-o',
            'GSSAPIAuthentication=no',
            ...commonOptions(sshPaths(pinned)),
            '-p',
            String(port),
            '-l',
            user,
            '-T',
            '-W',
            `127.0.0.1:${daemonPort}`,
            '--',
            host,
        ];
        const peerIdentity = createHash('sha256')
            .update(JSON.stringify([host, port, user, dataDir, trusted.keyType, trusted.key]))
            .digest('hex');
        child = spawn('/usr/bin/ssh', args, {
            env,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
        });
        const processRef = child;
        processRef.stderr!.resume();
        if (signal.aborted) abort();
        const channel = await new Promise<Duplex>((resolve, reject) => {
            let bytes = Buffer.alloc(0);
            let ready = false;
            const timer = setTimeout(() => fail(), 15000);
            const fail = () => {
                lifetime.abort();
                if (!ready) {
                    clearTimeout(timer);
                    reject(new Error('SSH channel unavailable'));
                }
            };
            processRef.once('error', fail);
            processRef.once('close', fail);
            processRef.stdin!.on('error', fail);
            processRef.stdout!.on('error', fail);
            lifetime.signal.addEventListener('abort', fail, { once: true });
            processRef.stdout!.on('data', function receive(chunk: Buffer) {
                bytes = Buffer.concat([bytes, chunk]);
                if (bytes.length > 8192) return fail();
                const end = bytes.indexOf('\r\n\r\n');
                if (end < 0) return;
                const headers = bytes.subarray(0, end).toString('latin1').split('\r\n');
                if (!/^HTTP\/1\.[01] 204(?: [\x20-\x7e]*)?$/.test(headers[0]) || end + 4 !== bytes.length)
                    return fail();
                let lengthSeen = false;
                for (const header of headers.slice(1)) {
                    const match = /^([!#$%&'*+.^_`|~\w-]+):[ \t]*([\x20-\x7e\t]*)$/.exec(header);
                    if (!match) return fail();
                    const name = match[1].toLowerCase();
                    const value = match[2].trim().toLowerCase();
                    if (name === 'transfer-encoding' || (name === 'connection' && value !== 'keep-alive'))
                        return fail();
                    if (name === 'content-length') {
                        if (lengthSeen || value !== '0') return fail();
                        lengthSeen = true;
                    }
                }
                clearTimeout(timer);
                processRef.stdout!.removeListener('data', receive);
                processRef.stdout!.pause();
                ready = true;
                const duplex = Duplex.from({ readable: processRef.stdout!, writable: processRef.stdin! });
                duplex.on('error', () => undefined);
                resolve(duplex);
            });
            processRef.stdin!.write('OPTIONS / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
        });
        // Authentication has completed; discard the isolated agent and its in-memory key.
        agent.kill('SIGKILL');
        if (lifetime.signal.aborted || signal.aborted) {
            channel.destroy();
            throw new Error('SSH channel unavailable');
        }
        channel.once('close', () => {
            void close();
        });
        lifetime.signal.addEventListener('abort', () => channel.destroy(), { once: true });
        return { channel, peerIdentity, signal: lifetime.signal, close };
    } catch (error) {
        await close();
        throw error;
    }
}
