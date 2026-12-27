import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile } from 'node:fs/promises';
import { homedir, hostname, tmpdir } from 'node:os';
import { join } from 'node:path';

import { conflict, unavailable } from '../errors';
import { inheritedEnv } from '../process/env';
import { runProgram } from '../process/run';

import type { SshKeySetup, SshKeyType, SshPublicKey } from '@clowdy/protocol';
import type { RunResult } from '../process/run';

/** The keys `ssh` offers without being told to, the preferred one first. Keys of a security key are left out: they wait for a touch that nobody at a server can give. */
const DEFAULT_KEYS = ['id_ed25519', 'id_ecdsa', 'id_rsa'] as const;
/** A big RSA key takes a small server a while. */
const TIMEOUT_MS = 30_000;
const PUBLIC_KEY = /^(?:ssh|ecdsa)-[a-z0-9-]+ [A-Za-z0-9+/=]+(?: [^\r\n]*)?$/;

export interface SshKeyServiceOptions {
    env?: () => Record<string, string | undefined>;
    home?: string;
    host?: string;
}

/**
 * The SSH key git signs in with for the account the daemon runs as (`GET` and `POST /v1/ssh-key`): the one that is there, or a new one with the name `ssh` looks for by itself, so a clone, an
 * agent and a terminal all use it with no configuration. A key is made only when the person asks, and one that is there is never replaced. The private half is never read here.
 */
export class SshKeyService {
    readonly #env: () => Record<string, string | undefined>;
    readonly #home: string;
    readonly #host: string;
    #creating: Promise<unknown> = Promise.resolve();

    constructor({ env = () => process.env, home = homedir(), host = hostname() }: SshKeyServiceOptions = {}) {
        this.#env = env;
        this.#home = home;
        this.#host = host;
    }

    async read(type?: SshKeyType): Promise<SshKeySetup> {
        const keygen = this.#keygen();
        const names = DEFAULT_KEYS.filter(name => type === undefined || name === `id_${type}`);
        const found = await Promise.all(names.map(name => this.#keyAt(name, keygen)));
        const keys = found.filter(key => key !== undefined);
        const key = keys.find(key => !key.locked) ?? keys[0];

        return { installed: keygen !== undefined, ...(key && { key }) };
    }

    /** One at a time, so two presses make one key. */
    create(type?: SshKeyType): Promise<SshKeySetup> {
        const made = this.#creating.catch(() => undefined).then(() => this.#create(type));
        this.#creating = made;

        return made;
    }

    async #create(type?: SshKeyType): Promise<SshKeySetup> {
        const before = await this.read(type);
        if (before.key) return before;

        const keygen = this.#keygen();
        if (!keygen) throw unavailable('Install OpenSSH on this device, then try again');

        const folder = join(this.#home, '.ssh');
        const key = type === 'rsa' ? 'id_rsa' : 'id_ed25519';
        const file = join(folder, key);
        // `ssh-keygen` asks before it writes over a file, and nobody can answer.
        if (existsSync(file) || existsSync(`${file}.pub`))
            throw conflict(`~/.ssh/${key} is already there, but its public key can't be read`);

        await mkdir(folder, { recursive: true, mode: 0o700 }).catch(() => {
            throw unavailable("Couldn't make the ~/.ssh folder");
        });
        const name = this.#host.replace(/[^\w.-]+/g, '-') || 'device';
        const run = await this.#run(keygen, [
            '-q',
            ...(type === 'rsa' ? ['-t', 'rsa', '-b', '4096'] : ['-t', 'ed25519']),
            '-N',
            '',
            '-C',
            `clowdy@${name}`,
            '-f',
            file,
        ]);
        if (run.code !== 0) throw unavailable("Couldn't create the SSH key");
        if (process.platform !== 'win32') await chmod(file, 0o600);

        const made = await this.read(type);
        if (!made.key) throw unavailable("Couldn't read the new SSH key");

        return made;
    }

    #keygen(): string | undefined {
        return Bun.which('ssh-keygen', { PATH: this.#env().PATH ?? '' }) ?? undefined;
    }

    /** The key at a default name, when `ssh` could use it: one it can open by itself, or one with a passphrase, whose public half has to be in the file beside it. */
    async #keyAt(name: string, keygen: string | undefined): Promise<SshPublicKey | undefined> {
        const file = join(this.#home, '.ssh', name);
        if (!existsSync(file)) return undefined;

        const path = `~/.ssh/${name}`;
        const saved = await readFile(`${file}.pub`, 'utf8').then(publicKeyOf, () => undefined);
        // An empty passphrase opens only a key that has none; it never asks.
        const opened = keygen ? await this.#run(keygen, ['-y', '-P', '', '-f', file]) : undefined;
        const derived = opened?.code === 0 ? publicKeyOf(opened.stdout) : undefined;

        // The file beside a key may be another key's: what the key itself says wins, and the file only adds its comment.
        if (derived) return { path, publicKey: saved && sameKey(saved, derived) ? saved : derived };
        if (saved && !opened) return { path, publicKey: saved };
        if (saved && opened && /passphrase/i.test(opened.stderr)) return { path, publicKey: saved, locked: true };

        return undefined;
    }

    #run(keygen: string, args: string[]): Promise<RunResult> {
        return runProgram(keygen, args, {
            env: { ...inheritedEnv(this.#env()), LC_ALL: 'C' },
            cwd: tmpdir(),
            timeoutMs: TIMEOUT_MS,
        });
    }
}

const publicKeyOf = (text: string): string | undefined => {
    const line = text.trim();

    return PUBLIC_KEY.test(line) ? line : undefined;
};

const sameKey = (left: string, right: string): boolean =>
    left.split(' ').slice(0, 2).join(' ') === right.split(' ').slice(0, 2).join(' ');
