import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { decodeSshAgentKeys, SSH_AGENT, SshAgentFrames, sshAgentFrame } from '@clowdy/protocol';

import { sshFingerprint, sshKeyType } from './request';

import type { SshKeySource } from '../../shared/sshKeys';

const LIST_TIMEOUT_MS = 3_000;
/** A key file stays unlocked in the app's own agent this long. */
const UNLOCKED_SECONDS = 60 * 60;

export interface SshKey {
    fingerprint: string;
    blob: Uint8Array;
    name: string;
    type: string;
    source: SshKeySource;
    /** The agent that has it, or the private key's file. */
    at: string;
}

/** Sends messages to an agent on one connection and gives back the answer to the last. Nothing when the agent is not there, is cut off or takes too long. */
export function askSshAgent(
    socket: string,
    messages: readonly Uint8Array[],
    signal: AbortSignal
): Promise<Uint8Array | undefined> {
    return new Promise(resolve => {
        if (signal.aborted) return resolve(undefined);
        const frames = new SshAgentFrames();
        let left = messages.length;
        const client = createConnection(socket);
        const end = (reply?: Uint8Array) => {
            signal.removeEventListener('abort', stop);
            client.destroy();
            resolve(reply);
        };
        const stop = () => end();
        signal.addEventListener('abort', stop, { once: true });
        client.on('connect', () => client.write(sshAgentFrame(messages[0]!)));
        client.on('data', data => {
            try {
                for (const reply of frames.push(data)) {
                    if (--left === 0) return end(reply);
                    client.write(sshAgentFrame(messages[messages.length - left]!));
                }
            } catch {
                end();
            }
        });
        client.on('error', stop);
        client.on('close', stop);
    });
}

function run(
    program: string,
    args: string[],
    env: Record<string, string>,
    signal: AbortSignal
): Promise<string | undefined> {
    return new Promise(resolve => {
        const child = spawn(program, args, {
            env: { ...process.env, ...env },
            stdio: ['ignore', 'pipe', 'ignore'],
            signal,
        });
        let output = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', text => {
            output += text;
        });
        child.on('error', () => resolve(undefined));
        child.on('close', code => resolve(code === 0 ? output : undefined));
    });
}

/** `ssh-add` asks this for a passphrase. The text comes as an argument, so nothing in a file's name is read as a script. */
const ASKPASS = `#!/bin/sh
exec /usr/bin/osascript - "$1" <<'END'
on run argv
    set reply to display dialog (item 1 of argv) with title "Clowdy" default answer "" with hidden answer buttons {"Cancel", "Unlock"} default button "Unlock" cancel button "Cancel" giving up after 45
    if gave up of reply then error number -128
    return text returned of reply
end run
END
`;

/** Key files, unlocked in an agent that only the app talks to and that ends with it. */
class FileKeys {
    #started: Promise<{ socket: string; askpass: string }> | undefined;
    #stop: () => void = () => undefined;

    async #start() {
        const directory = await mkdtemp(path.join(tmpdir(), 'clowdy-ssh-'));
        const [socket, askpass] = [path.join(directory, 'agent'), path.join(directory, 'askpass')];
        await writeFile(askpass, ASKPASS, { mode: 0o700 });
        const agent = spawn('/usr/bin/ssh-agent', ['-D', '-a', socket], { stdio: 'ignore' });
        this.#stop = () => {
            agent.kill();
            void rm(directory, { recursive: true, force: true });
        };
        agent.on('error', () => undefined);
        agent.once('exit', () => {
            this.#started = undefined;
        });
        for (let i = 0; i < 100 && !existsSync(socket); i++) await new Promise(resolve => setTimeout(resolve, 20));
        return { socket, askpass };
    }

    /** The agent that has the key, once the user has unlocked it if it has a passphrase. */
    async unlock(key: SshKey, signal: AbortSignal): Promise<string | undefined> {
        const { socket, askpass } = await (this.#started ??= this.#start());
        const has = async () => (await listAgent(socket, signal)).some(known => known.fingerprint === key.fingerprint);
        if (await has()) return socket;
        await run(
            '/usr/bin/ssh-add',
            ['-q', '-t', String(UNLOCKED_SECONDS), key.at],
            { SSH_AUTH_SOCK: socket, SSH_ASKPASS: askpass, SSH_ASKPASS_REQUIRE: 'force' },
            signal
        );
        return (await has()) ? socket : undefined;
    }

    stop(): void {
        this.#stop();
    }
}

async function listAgent(
    socket: string,
    signal: AbortSignal
): Promise<{ fingerprint: string; blob: Uint8Array; comment: string }[]> {
    const limit = AbortSignal.any([signal, AbortSignal.timeout(LIST_TIMEOUT_MS)]);
    const answer = await askSshAgent(socket, [Uint8Array.of(SSH_AGENT.requestIdentities)], limit);
    return answer ? decodeSshAgentKeys(answer).map(key => ({ ...key, fingerprint: sshFingerprint(key.blob) })) : [];
}

export interface SshKeySourcesOptions {
    home?: string;
    env?: Record<string, string | undefined>;
    /** The agent `~/.ssh/config` names for every host. */
    configuredAgent?: () => Promise<string | undefined>;
}

/** The SSH keys of this Mac: those of the agents it has, then the files in `~/.ssh`. A key that several have is taken from the first. */
export class SshKeySources {
    readonly #home: string;
    readonly #env: Record<string, string | undefined>;
    readonly #configuredAgent: () => Promise<string | undefined>;
    readonly #files = new FileKeys();

    constructor({ home = homedir(), env = process.env, configuredAgent }: SshKeySourcesOptions = {}) {
        this.#home = home;
        this.#env = env;
        this.#configuredAgent = configuredAgent ?? (() => this.#askSsh());
    }

    async list(signal: AbortSignal = AbortSignal.timeout(LIST_TIMEOUT_MS)): Promise<SshKey[]> {
        const agents = await this.#agents();
        const lists = await Promise.all([
            ...agents.map(async ({ source, socket }) =>
                (await listAgent(socket, signal)).map(
                    (key): SshKey => ({
                        fingerprint: key.fingerprint,
                        blob: key.blob,
                        name: nameOf(key.comment, source) || sshKeyType(key.blob),
                        type: sshKeyType(key.blob),
                        source,
                        at: socket,
                    })
                )
            ),
            this.#keyFiles(),
        ]);
        const keys = new Map<string, SshKey>();
        for (const key of lists.flat()) if (!keys.has(key.fingerprint)) keys.set(key.fingerprint, key);
        return [...keys.values()];
    }

    /** Has the key's own agent sign. That agent may ask the user as well, with Touch ID or a touch of the hardware key. */
    async sign(
        key: SshKey,
        request: Uint8Array,
        bindings: readonly Uint8Array[],
        signal: AbortSignal
    ): Promise<Uint8Array | undefined> {
        const socket = key.source === 'file' ? await this.#files.unlock(key, signal) : key.at;
        const answer = socket && (await askSshAgent(socket, [...bindings, request], signal));
        return answer && answer[0] === SSH_AGENT.signResponse ? answer : undefined;
    }

    stop(): void {
        this.#files.stop();
    }

    async #agents(): Promise<{ source: SshKeySource; socket: string }[]> {
        const at = (...parts: string[]) => path.join(this.#home, ...parts);
        const candidates: { source: SshKeySource; socket: string | undefined }[] = [
            {
                source: 'secretive',
                socket: at('Library/Containers/com.maxgoedjen.Secretive.SecretAgent/Data/socket.ssh'),
            },
            { source: 'onepassword', socket: at('.1password/agent.sock') },
            { source: 'onepassword', socket: at('Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock') },
            { source: 'agent', socket: await this.#configuredAgent().catch(() => undefined) },
            { source: 'agent', socket: this.#env.SSH_AUTH_SOCK },
        ];
        const found = new Map<string, { source: SshKeySource; socket: string }>();
        for (const { source, socket } of candidates) {
            const real = socket && (await realpath(socket).catch(() => undefined));
            if (real && !found.has(real)) found.set(real, { source, socket: real });
        }
        return [...found.values()];
    }

    /** What `ssh` would use for a host that has nothing set for it, which is where people name the agent of a hardware key. */
    async #askSsh(): Promise<string | undefined> {
        const output = await run('/usr/bin/ssh', ['-G', 'clowdy.invalid'], {}, AbortSignal.timeout(LIST_TIMEOUT_MS));
        const value = /^identityagent[ \t]+(.+)$/im.exec(output ?? '')?.[1]?.trim();
        if (!value) return undefined;
        const socket = value.startsWith('~/') ? path.join(this.#home, value.slice(2)) : value;
        return path.isAbsolute(socket) ? socket : undefined;
    }

    async #keyFiles(): Promise<SshKey[]> {
        const folder = path.join(this.#home, '.ssh');
        const names = (await readdir(folder).catch(() => [])).filter(name => name.endsWith('.pub'));
        const keys = await Promise.all(
            names.sort().map(async (name): Promise<SshKey | undefined> => {
                const at = path.join(folder, name.slice(0, -'.pub'.length));
                if (!existsSync(at)) return undefined;
                const [type, body] = (await readFile(`${at}.pub`, 'utf8').catch(() => '')).trim().split(/\s+/);
                if (!type || !body || !/^(ssh|ecdsa|sk-)/.test(type)) return undefined;
                const blob = Uint8Array.from(Buffer.from(body, 'base64'));
                return {
                    fingerprint: sshFingerprint(blob),
                    blob,
                    name: path.basename(at),
                    type: sshKeyType(blob),
                    source: 'file',
                    at,
                };
            })
        );
        return keys.filter(key => key !== undefined);
    }
}

/** A key's comment as a person would call it: Secretive puts its own name and the Mac's behind the key's. */
function nameOf(comment: string, source: SshKeySource): string {
    const name = comment.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim();
    return (source === 'secretive' ? name.replace(/@.*$/, '') : path.basename(name)).slice(0, 100);
}
