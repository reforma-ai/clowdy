import { existsSync, lstatSync, renameSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { homedir, hostname, tmpdir } from 'node:os';
import { join } from 'node:path';

import { conflict, unavailable } from '../errors';
import { inheritedEnv } from '../process/env';
import { runProgram } from '../process/run';

import type { SshKeyRotation, SshKeySetup, SshKeyType, SshPublicKey } from '@clowdy/protocol';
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
 * agent and a terminal all use it with no configuration. Creating a key leaves any existing key in place. Rotation requires the displayed key to still be current.
 */
export class SshKeyService {
    readonly #env: () => Record<string, string | undefined>;
    readonly #home: string;
    readonly #host: string;
    #writing: Promise<unknown> = Promise.resolve();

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

    create(type?: SshKeyType): Promise<SshKeySetup> {
        return this.#write(() => this.#create(type));
    }

    rotate(request: SshKeyRotation, signal?: AbortSignal): Promise<SshKeySetup> {
        return this.#write(() => this.#rotate(request, signal));
    }

    /** Serialize both writes. A repeated confirmation must see the key from the first rotation. */
    #write(write: () => Promise<SshKeySetup>): Promise<SshKeySetup> {
        const made = this.#writing.catch(() => undefined).then(write);
        this.#writing = made;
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
        await this.#generate(keygen, file, type === 'rsa' ? ['-t', 'rsa', '-b', '4096'] : ['-t', 'ed25519']);

        const made = await this.read(type);
        if (!made.key) throw unavailable("Couldn't read the new SSH key");

        return made;
    }

    async #rotate({ type, path, publicKey }: SshKeyRotation, signal?: AbortSignal): Promise<SshKeySetup> {
        signal?.throwIfAborted();
        const keygen = this.#keygen();
        if (!keygen) throw unavailable('Install OpenSSH on this device, then try again');

        const name = DEFAULT_KEYS.find(name => path === `~/.ssh/${name}`);
        const args = rotationArgs(publicKey);
        const changed = () => conflict('The SSH key changed or cannot be replaced. Refresh it and try again');
        if (!name || !args) throw changed();
        const check = async () => {
            const { key } = await this.read(type);
            if (!key?.canRotate || key.path !== path || !sameKey(key.publicKey, publicKey)) throw changed();
        };
        await check();

        const folder = join(this.#home, '.ssh');
        const file = join(folder, name);
        const scratch = await mkdtemp(join(folder, '.clowdy-key-')).catch(() => {
            throw unavailable("Couldn't prepare the replacement SSH key");
        });
        const next = join(scratch, name);
        const backup = join(scratch, 'original.pub');
        try {
            await this.#generate(keygen, next, args);
            const replacement = publicKeyOf(await readFile(`${next}.pub`, 'utf8'));
            if (!replacement) throw unavailable("Couldn't read the new SSH key");
            const privateFile = lstatSync(file, { bigint: true, throwIfNoEntry: false });
            await check();
            signal?.throwIfAborted();

            const saved = lstatSync(`${file}.pub`, { throwIfNoEntry: false });
            if (saved && !saved.isFile()) throw changed();
            // An interrupted rotation can leave no .pub file. OpenSSH can derive it from the private key.
            // Never leave a .pub file for a different private key at the default identity path.
            if (saved) renameSync(`${file}.pub`, backup);
            try {
                const current = lstatSync(file, { bigint: true, throwIfNoEntry: false });
                if (
                    !privateFile?.isFile() ||
                    !current?.isFile() ||
                    current.dev !== privateFile.dev ||
                    current.ino !== privateFile.ino ||
                    current.ctimeNs !== privateFile.ctimeNs
                ) {
                    throw changed();
                }
                renameSync(next, file);
            } catch (error) {
                if (saved && !lstatSync(`${file}.pub`, { throwIfNoEntry: false })) {
                    renameSync(backup, `${file}.pub`);
                }
                throw error;
            }
            try {
                renameSync(`${next}.pub`, `${file}.pub`);
            } catch {
                throw unavailable('The SSH key was replaced, but its public key file could not be saved');
            }
            return { installed: true, key: { path, publicKey: replacement, canRotate: true } };
        } finally {
            await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
        }
    }

    async #generate(keygen: string, file: string, args: string[]): Promise<void> {
        const host = this.#host.replace(/[^\w.-]+/g, '-') || 'device';
        const run = await this.#run(keygen, ['-q', ...args, '-N', '', '-C', `clowdy@${host}`, '-f', file]);
        if (run.code !== 0) throw unavailable("Couldn't create the SSH key");
        if (process.platform !== 'win32') await chmod(file, 0o600);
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
        if (derived) {
            const canRotate = rotationArgs(derived) && (await canReplace(file));
            return {
                path,
                publicKey: saved && sameKey(saved, derived) ? saved : derived,
                ...(canRotate && { canRotate }),
            };
        }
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

function rotationArgs(key: string): string[] | undefined {
    const algorithm = key.split(' ', 1)[0];
    if (algorithm === 'ssh-ed25519') return ['-t', 'ed25519'];
    if (algorithm === 'ssh-rsa') return ['-t', 'rsa', '-b', '4096'];
    const curve = /^ecdsa-sha2-nistp(256|384|521)$/.exec(algorithm);
    if (curve) return ['-t', 'ecdsa', '-b', curve[1]!];
}

function statIfPresent(path: string) {
    return lstat(path).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
    });
}

async function canReplace(file: string): Promise<true | undefined> {
    const [directory, privateFile, publicFile] = await Promise.all([
        lstat(join(file, '..')),
        lstat(file),
        statIfPresent(`${file}.pub`),
    ]).catch(() => []);
    if (directory?.isDirectory() && privateFile?.isFile() && (!publicFile || publicFile.isFile())) return true;
}

const publicKeyOf = (text: string): string | undefined => {
    const line = text.trim();

    return PUBLIC_KEY.test(line) ? line : undefined;
};

const sameKey = (left: string, right: string): boolean =>
    left.split(' ').slice(0, 2).join(' ') === right.split(' ').slice(0, 2).join(' ');
