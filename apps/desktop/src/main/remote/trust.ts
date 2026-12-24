import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
    bestKey,
    type HostKey,
    keyscanArguments,
    parseHostKey,
    parseKeyscan,
    RemoteError,
    SSH_MISSING_MESSAGE,
    type SshRunner,
} from './ssh';

const SCAN_TIMEOUT_MS = 20_000;
/** Marks the environments a line was trusted for, in the comment `ssh` ignores: `clowdy:env_a,env_b`. */
const TAG = 'clowdy:';

interface Entry {
    name: string;
    key: HostKey;
    environments: string[];
}

/** One line of the file as `name type base64 clowdy:ids`; undefined for a marker line, a hashed host, or a line that is not a key. */
function parseLine(line: string): Entry | undefined {
    const [name, keyType, base64, comment] = line.trim().split(/\s+/);

    if (!name || name.startsWith('@') || name.startsWith('|') || name.startsWith('#')) return undefined;

    const key = parseHostKey(keyType, base64);

    if (!key) return undefined;

    return { name, key, environments: comment?.startsWith(TAG) ? comment.slice(TAG.length).split(',') : [] };
}

const formatLine = ({ name, key, environments }: Entry) =>
    `${name} ${key.keyType} ${key.key}${environments.length > 0 ? ` ${TAG}${environments.join(',')}` : ''}`;

/**
 * The app's own known_hosts: the single place that says which host keys are trusted for the tunnel. Keys come in only
 * through `add`, after the person has confirmed a fingerprint; `ssh` itself never writes here (`StrictHostKeyChecking=yes`).
 * Written whole to a temporary file and renamed, one change at a time.
 */
export class KnownHosts {
    #queue: Promise<unknown> = Promise.resolve();

    constructor(readonly file: string) {}

    /**
     * The file's entries. A file that is not there is empty. One that cannot be read (permissions, a full table of open files) is
     * empty for a lookup, which is then the safe answer (nothing is trusted), but an error for a change: rewriting from nothing
     * would drop every key the person trusted.
     */
    async #read(forChange = false): Promise<Entry[]> {
        const text = await readFile(this.file, 'utf8').catch((error: NodeJS.ErrnoException) => {
            if (forChange && error.code !== 'ENOENT') throw error;

            return '';
        });

        return text.split(/\r?\n/).flatMap(line => parseLine(line) ?? []);
    }

    async #write(entries: readonly Entry[]): Promise<void> {
        await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });

        const temp = `${this.file}.${process.pid}.tmp`;

        await writeFile(temp, entries.length > 0 ? `${entries.map(formatLine).join('\n')}\n` : '', { mode: 0o600 });
        await rename(temp, this.file);
    }

    /** Changes one at a time: two trusts at once would each rewrite the file from the same start. */
    #change<T>(change: () => Promise<T>): Promise<T> {
        const result = this.#queue.then(change);

        this.#queue = result.catch(() => undefined);

        return result;
    }

    /** Whether any key is trusted for this name. */
    async has(name: string): Promise<boolean> {
        return (await this.#read()).some(entry => entry.name === name);
    }

    async keysFor(name: string): Promise<HostKey[]> {
        return (await this.#read()).filter(entry => entry.name === name).map(entry => entry.key);
    }

    /** Trusts `key` for `name`, on behalf of an environment. The same key trusted twice is one line that names both environments. */
    async add(name: string, key: HostKey, environmentId: string): Promise<void> {
        if (!/^(\[[A-Za-z0-9_.:-]+\]:\d{1,5}|[A-Za-z0-9_.:-]+)$/.test(name)) {
            throw new RemoteError('unknown', 'The host name cannot be written to the trusted hosts');
        }

        await this.#change(async () => {
            const entries = await this.#read(true);
            const same = entries.find(entry => entry.name === name && entry.key.key === key.key);

            if (same) {
                if (!same.environments.includes(environmentId)) same.environments.push(environmentId);
            } else {
                entries.push({ name, key, environments: [environmentId] });
            }

            await this.#write(entries);
        });
    }

    /** Merges entries from an older known-hosts file into this store and removes the legacy file on success. */
    async importFile(sourceFile: string): Promise<void> {
        if (path.resolve(sourceFile) === path.resolve(this.file)) return;
        const text = await readFile(sourceFile, 'utf8').catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return undefined;
            throw error;
        });
        if (text === undefined) return;
        const legacy = text.split(/\r?\n/).flatMap(line => parseLine(line) ?? []);
        await this.#change(async () => {
            if (legacy.length > 0) {
                const entries = await this.#read(true);
                let changed = false;
                for (const entry of legacy) {
                    const same = entries.find(
                        candidate => candidate.name === entry.name && candidate.key.key === entry.key.key
                    );
                    if (same) {
                        for (const envId of entry.environments) {
                            if (!same.environments.includes(envId)) {
                                same.environments.push(envId);
                                changed = true;
                            }
                        }
                    } else {
                        entries.push({
                            name: entry.name,
                            key: entry.key,
                            environments: [...entry.environments],
                        });
                        changed = true;
                    }
                }
                if (changed) await this.#write(entries);
            }
            await rm(sourceFile, { force: true }).catch(() => undefined);
        });
    }

    /** Forgets what an environment trusted: its lines go, unless another environment trusts the same key. */
    removeEnvironment(environmentId: string): Promise<void> {
        return this.#change(async () => {
            const entries = await this.#read(true);
            const kept = entries.flatMap(entry => {
                if (!entry.environments.includes(environmentId)) return [entry];

                const rest = entry.environments.filter(id => id !== environmentId);

                // A line that named no environment was not made by this app's trust flow, and stays.
                return rest.length > 0 ? [{ ...entry, environments: rest }] : [];
            });

            if (kept.length !== entries.length || kept.some((entry, index) => entry !== entries[index])) {
                await this.#write(kept);
            }
        });
    }
}

export interface ScanResult {
    /** The key shown to the person. */
    best: HostKey;
    /** Every key the host offered. */
    keys: HostKey[];
}

/** Looks at the host's keys with `ssh-keyscan`. Throws `RemoteError`. */
export async function scanHostKeys(
    runner: SshRunner,
    hostname: string,
    port: number,
    label = hostname,
    signal?: AbortSignal
): Promise<ScanResult> {
    const exit = await runner.run('ssh-keyscan', keyscanArguments(hostname, port), {
        timeoutMs: SCAN_TIMEOUT_MS,
        signal,
    });
    const keys = parseKeyscan(exit.stdout);
    const best = bestKey(keys);

    if (best) return { best, keys };

    if (exit.error?.code === 'ENOENT') throw new RemoteError('ssh-missing', SSH_MISSING_MESSAGE);

    // ssh-keyscan is silent when nothing answers, and says "getaddrinfo" when the name is unknown.
    throw new RemoteError(
        'unreachable',
        /getaddrinfo|Name or service not known|nodename nor servname/i.test(exit.stderr)
            ? `Could not find a host named ${label}. Check the address and your network connection.`
            : `${label} did not show an SSH host key. Check that SSH runs there, that the port is right and that this network can reach it.`
    );
}

/**
 * The person confirmed `fingerprint`: look at the host again, and trust the key with exactly that fingerprint. A host that
 * now shows other keys only is refused, because what the person confirmed is no longer what is there.
 */
export async function confirmHostKey(
    runner: SshRunner,
    known: KnownHosts,
    {
        name,
        hostname,
        port,
        environmentId,
        label,
    }: { name: string; hostname: string; port: number; environmentId: string; label: string },
    fingerprint: string,
    signal?: AbortSignal
): Promise<HostKey> {
    const { keys } = await scanHostKeys(runner, hostname, port, label, signal);
    signal?.throwIfAborted();
    const key = keys.find(candidate => candidate.fingerprint === fingerprint);

    if (!key) {
        throw new RemoteError(
            'host-key-changed',
            `The host key of ${label} is not the one you confirmed. Nothing was trusted: look at the new fingerprint and confirm it again, or stop if you did not expect a change.`
        );
    }

    await known.add(name, key, environmentId);

    return key;
}
