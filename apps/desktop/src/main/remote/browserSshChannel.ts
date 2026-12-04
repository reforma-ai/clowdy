import { spawn } from 'node:child_process';
import { Duplex } from 'node:stream';

import { isValidRemoteHost, isValidRemotePort, isValidRemoteUser } from '../../shared/remote';
import { baseArguments, type SshPaths, type SshTarget, sshEnvironment } from './ssh';

/**
 * Opens a private stdio channel to the already discovered daemon port. The unauthenticated OPTIONS exchange
 * must complete before this resolves: ssh can only return it after host-key verification and remote forwarding.
 * The caller must have resolved and trusted this exact target and must cancel when the environment changes.
 * No caller may send a bearer until this function resolves. This does not establish a browser lease or session.
 */
export function openBrowserSshChannel(options: {
    target: SshTarget;
    paths: SshPaths;
    daemonPort: number;
    signal: AbortSignal;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
}): Promise<Duplex> {
    const { target, paths, daemonPort, signal } = options;
    if (
        !isValidRemoteHost(target.host) ||
        !isValidRemotePort(daemonPort) ||
        (target.port !== undefined && !isValidRemotePort(target.port)) ||
        (target.user !== undefined && !isValidRemoteUser(target.user))
    ) {
        return Promise.reject(new Error('Invalid SSH channel target'));
    }
    if (signal.aborted) return Promise.reject(new Error('SSH channel cancelled'));
    const args = [
        '-o',
        'ClearAllForwardings=yes',
        ...baseArguments(target, paths),
        '-T',
        '-W',
        `127.0.0.1:${daemonPort}`,
        '--',
        target.host,
    ];
    return new Promise((resolve, reject) => {
        const child = spawn('ssh', args, {
            env: sshEnvironment(options.env ?? process.env),
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
        });
        let ready = false;
        let finished = false;
        let data = Buffer.alloc(0);
        let channel: Duplex | undefined;
        const timer = setTimeout(() => fail(), options.timeoutMs ?? 15000);
        const abort = () => fail();
        const fail = () => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            signal.removeEventListener('abort', abort);
            child.kill('SIGKILL');
            if (ready) channel?.destroy();
            else reject(new Error('SSH channel unavailable'));
        };
        signal.addEventListener('abort', abort, { once: true });
        child.stderr.resume();
        child.on('error', fail);
        child.on('close', fail);
        child.stdin.on('error', fail);
        child.stdout.on('error', fail);
        child.stdout.on('data', function handshake(chunk: Buffer) {
            if (finished) return;
            data = Buffer.concat([data, chunk]);
            if (data.length > 8192) return fail();
            const end = data.indexOf('\r\n\r\n');
            if (end < 0) return;
            const [status, ...headers] = data.subarray(0, end).toString('latin1').split('\r\n');
            if (!/^HTTP\/1\.[01] 204(?: [\x20-\x7e]*)?$/.test(status) || end + 4 !== data.length) return fail();
            let contentLength = false;
            for (const header of headers) {
                const match = /^([!#$%&'*+.^_`|~\w-]+):[ \t]*([\x20-\x7e\t]*)$/.exec(header);
                if (!match) return fail();
                const name = match[1].toLowerCase();
                const value = match[2].trim().toLowerCase();
                if (name === 'transfer-encoding' || (name === 'connection' && value !== 'keep-alive')) return fail();
                if (name === 'content-length') {
                    if (contentLength || value !== '0') return fail();
                    contentLength = true;
                }
            }
            child.stdout.removeListener('data', handshake);
            child.stdout.pause();
            clearTimeout(timer);
            channel = Duplex.from({ writable: child.stdin, readable: child.stdout });
            channel.once('close', fail);
            ready = true;
            resolve(channel);
        });
        child.stdin.write('OPTIONS / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
        if (signal.aborted) abort();
    });
}
