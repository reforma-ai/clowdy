import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PROTOCOL_VERSION } from '@clowdy/protocol';

import { isValidRemoteHost, isValidRemotePort, isValidRemoteUser } from '../../shared/remote';
import { parseDaemonInfo } from '../daemonProbe';
import {
    commonOptions,
    DISCOVERY_COMMAND,
    discoveryInput,
    knownHostsName,
    parseHostKey,
    sshPathOption,
    sshPaths,
} from './ssh';

import type { EffectiveConfig, HostKey, SshRunner } from './ssh';
import type { KnownHosts } from './trust';

/**
 * A frozen direct-host SSH specification. A successful process using these arguments proves the
 * peer has the one previously trusted host key. Merely creating this object does not verify a peer.
 * This experimental seam does not freeze the identity file or supervise spawned channels. It must not
 * be used for production browser sessions until those inputs and the connection lifetime are bound.
 */
export async function freezeBrowserSshIdentity(options: {
    effective: EffectiveConfig;
    user: string;
    identityFile: string;
    knownHosts: Pick<KnownHosts, 'keysFor'>;
    runner: SshRunner;
    dataDir?: string;
    signal: AbortSignal;
}): Promise<{
    discover: () => Promise<{ peerIdentity: string; token: string; port: number }>;
    argumentsFor: () => readonly string[];
    close: () => Promise<void>;
}> {
    const { user, identityFile, knownHosts, runner, dataDir, signal } = options;
    const effective: EffectiveConfig = { ...options.effective, forwards: [...options.effective.forwards] };
    if (
        effective.proxied ||
        effective.forwards.length ||
        !isValidRemoteHost(effective.hostname) ||
        !isValidRemotePort(effective.port) ||
        !isValidRemoteUser(user) ||
        !path.isAbsolute(identityFile) ||
        /[\0\r\n]/.test(identityFile) ||
        identityFile.includes('${') ||
        (dataDir !== undefined && /[\0\r\n]/.test(dataDir)) ||
        signal.aborted
    )
        throw new Error('Unsupported SSH configuration for isolated browser');

    // Read only the app's existing trust store. Never discover or accept an unverified key here.
    const keys: HostKey[] = await knownHosts.keysFor(knownHostsName(effective));
    if (signal.aborted) throw new Error('SSH binding unavailable');
    if (keys.length !== 1) throw new Error('Isolated browser requires one trusted host key');
    const key = parseHostKey(keys[0].keyType, keys[0].key);
    if (!key) throw new Error('Invalid trusted host key');
    const host = effective.hostname.toLowerCase();
    const port = effective.port;
    const expectedPeerIdentity = createHash('sha256')
        .update(JSON.stringify([host, port, user, dataDir ?? '', key.keyType, key.key]))
        .digest('hex');
    const directory = await mkdtemp(path.join(tmpdir(), 'clowdy-browser-ssh-'));
    try {
        const file = path.join(directory, 'known_hosts');
        await writeFile(file, `clowdy-pinned ${key.keyType} ${key.key}\n`, { mode: 0o600, flag: 'wx' });
        if (signal.aborted) throw new Error('SSH binding unavailable');
        const args = Object.freeze([
            '-F',
            process.platform === 'win32' ? 'NUL' : '/dev/null',
            '-o',
            'ProxyCommand=none',
            '-o',
            'ProxyJump=none',
            '-o',
            'ClearAllForwardings=yes',
            '-o',
            'HostKeyAlias=clowdy-pinned',
            '-o',
            'IdentityAgent=none',
            ...commonOptions(sshPaths(file)),
            '-o',
            sshPathOption('IdentityFile', identityFile),
            '-o',
            'IdentitiesOnly=yes',
            '-p',
            String(port),
            '-l',
            user,
        ]);
        let closed = false;
        let daemonPort: number | undefined;
        let started = false;
        return {
            discover: async () => {
                if (closed || started || signal.aborted) throw new Error('SSH binding unavailable');
                started = true;
                const result = await runner.run('ssh', [...args, '-T', '--', host, DISCOVERY_COMMAND], {
                    input: discoveryInput(dataDir),
                    timeoutMs: 25000,
                    signal,
                });
                if (closed || signal.aborted || result.code !== 0 || result.truncated)
                    throw new Error('SSH discovery failed');
                const info = parseDaemonInfo(result.stdout);
                if (!info || info.protocol !== PROTOCOL_VERSION || !/^[\x21-\x7e]{1,512}$/.test(info.token))
                    throw new Error('SSH discovery failed');
                daemonPort = info.port;
                return { peerIdentity: expectedPeerIdentity, token: info.token, port: info.port };
            },
            argumentsFor: () => {
                if (closed || signal.aborted || daemonPort === undefined) throw new Error('SSH binding unavailable');
                return [...args, '-T', '-W', `127.0.0.1:${daemonPort}`, '--', host];
            },
            close: async () => {
                if (!closed) {
                    closed = true;
                    await rm(directory, { recursive: true, force: true });
                }
            },
        };
    } catch (error) {
        await rm(directory, { recursive: true, force: true });
        throw error;
    }
}
