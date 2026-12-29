/**
 * The helper `clowdy-server` runs with the bundled Bun for what a shell does badly: the unit file, the health of the running daemon, and a
 * consistent copy of its SQLite database. Shipped in the package as `lib/ctl.js` (`scripts/server-bundle.ts` bundles this file).
 *
 *   ctl unit <home> <serverDir> <envFile>                          the systemd unit, on stdout
 *   ctl health <dataDir>                                           the daemon's `/v1/health` as `key=value` lines; exit 1 when it does not answer
 *   ctl wait <dataDir> <seconds> [--version v] [--not-pid n]       health, once it answers (as that version, from another process)
 *   ctl backup <dataDir> <destFile> [--file <name>]                `VACUUM INTO` a new file, checked after (`clowdy.db`, or the backend's `backend.sqlite`)
 *   ctl schema-version <dataDir> [--file <name>]                   the database's `PRAGMA user_version`, read without changing the file
 *   ctl backend-unit <home> <serverDir> <envFile>                  the backend role's systemd unit, on stdout
 *   ctl backend-health <dataDir>                                   the backend role's `endpoint.json`, once its process answers on that URL
 *   ctl backend-wait <dataDir> <seconds> [--not-pid n]             the same, polled
 *
 * It reads `daemon.json` for the port and never prints the token; for the backend it reads `endpoint.json` only and sends no credential.
 */
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { dirname, join } from 'node:path';
import { BACKEND_PROTOCOL_VERSION, PROTOCOL_HEADER, PROTOCOL_VERSION } from '@clowdy/protocol';

import { holdsServerInstallLock } from '../src/runs/processes';
import { discoverAutoUpdate, downloadAutoUpdate } from './auto-update-download';
import {
    installedReleaseSource,
    readAutoUpdateSetting,
    readServerReleaseChannel,
    writeAutoUpdateSetting,
} from './auto-update-setting';
import { renderAutoUpdateService, renderAutoUpdateTimer, renderBackendUnit, renderUnit } from './unit';

import type { ServerUpdateOperation } from '@clowdy/protocol';

/** What `GET /v1/health` answers (`Health` in `packages/protocol`), the part this helper reads. */
export interface HealthInfo {
    pid: number;
    port: number;
    protocol: number;
    version: string;
    startedAt: number;
    activeRuns: number;
}

export interface HealthWanted {
    version?: string;
    notPid?: number;
}

const USAGE = `Usage: ctl unit <home> <serverDir> <envFile>
       ctl health <dataDir>
       ctl wait <dataDir> <seconds> [--version <v>] [--not-pid <pid>]
       ctl backup <dataDir> <destFile> [--file <name>]
       ctl schema-version <dataDir> [--file <name>]
       ctl backend-unit <home> <serverDir> <envFile>
       ctl backend-health <dataDir>
       ctl backend-wait <dataDir> <seconds> [--not-pid <pid>]`;

/** What the backend role publishes in `endpoint.json` (`src/backend/main.ts`); it holds no credential. */
export interface BackendHealth {
    backendId: string;
    pid: number;
    port: number;
    url: string;
}

function alive(pid: number): boolean {
    try {
        process.kill(pid, 0);

        return true;
    } catch (error) {
        // EPERM: the process exists, it is another account's.
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
}

/**
 * One look at the backend role: its `endpoint.json`, a live process, and an answer from the URL the record names. The request carries no
 * bearer, so it is refused (401) by a backend that is up; nothing secret leaves the host even when the URL is not this process. A
 * self-signed certificate is not checked for the same reason: the answer proves a listener, the pid proves the process.
 */
export async function checkBackendHealth(
    dataDir: string,
    timeoutMs = 3000
): Promise<BackendHealth | { problem: string }> {
    const file = join(dataDir, 'endpoint.json');
    let record: Partial<BackendHealth>;

    try {
        record = JSON.parse(readFileSync(file, 'utf8')) as Partial<BackendHealth>;
    } catch {
        return { problem: `no readable ${file}: the backend is not running` };
    }

    const { backendId, pid, port, url } = record;

    if (
        typeof backendId !== 'string' ||
        typeof url !== 'string' ||
        !Number.isInteger(pid) ||
        !Number.isInteger(port) ||
        !/^https?:\/\//.test(url)
    )
        return { problem: `${file} is not a backend record` };

    if (!alive(pid as number)) return { problem: `the backend process ${pid} of ${file} is not running` };

    try {
        const response = await fetch(new URL('/v1/identity', url), {
            headers: { 'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION) },
            signal: AbortSignal.timeout(timeoutMs),
            tls: { rejectUnauthorized: false },
        } as RequestInit);
        const body = (await response.json().catch(() => ({}))) as { error?: unknown };

        // A backend of another protocol version (the release that runs this helper may be the older one of an upgrade) answers 426.
        const known =
            (response.status === 401 && body.error === 'unauthorized') ||
            (response.status === 426 && body.error === 'protocol_mismatch');

        if (!known) return { problem: `${url} does not answer like a Clowdy backend (HTTP ${response.status})` };
    } catch (error) {
        return { problem: `the backend does not answer at ${url} (${(error as Error).message})` };
    }

    return { backendId, pid: pid as number, port: port as number, url };
}

export function formatBackendHealth(health: BackendHealth): string {
    return `${[
        `backendId=${health.backendId.replace(/[\r\n]/g, ' ')}`,
        `pid=${health.pid}`,
        `port=${health.port}`,
        `url=${health.url.replace(/[\r\n]/g, ' ')}`,
    ].join('\n')}\n`;
}

/** Polls until the backend answers, from a process other than `notPid` when given, for at most `seconds`. */
export async function waitBackendHealthy(
    dataDir: string,
    seconds: number,
    notPid?: number
): Promise<BackendHealth | { problem: string }> {
    const deadline = Date.now() + seconds * 1000;

    for (;;) {
        let last = await checkBackendHealth(dataDir, 2000);

        if (!('problem' in last) && notPid !== undefined && last.pid === notPid)
            last = { problem: `the backend answers as the old process ${notPid}, not yet as a new one` };

        if (!('problem' in last) || Date.now() >= deadline) return last;

        await Bun.sleep(500);
    }
}

/** The daemon's port from `daemon.json`, or why there is none. The token in the file is never read out of this function. */
export function readPort(dataDir: string): { port: number; pid: number } | { problem: string } {
    const file = join(dataDir, 'daemon.json');
    let text: string;

    try {
        text = readFileSync(file, 'utf8');
    } catch {
        return { problem: `no ${file}: the daemon is not running` };
    }

    try {
        const { port, pid } = JSON.parse(text) as { port?: unknown; pid?: unknown };

        if (typeof port === 'number' && Number.isInteger(port) && port > 0 && typeof pid === 'number')
            return { port, pid };
    } catch {
        // falls through
    }

    return { problem: `${file} is not a daemon record` };
}

/** One look at the daemon: what it answers on the port its `daemon.json` names, or why it does not. */
export async function checkHealth(dataDir: string, timeoutMs = 3000): Promise<HealthInfo | { problem: string }> {
    const found = readPort(dataDir);

    if ('problem' in found) return found;

    try {
        const response = await fetch(`http://127.0.0.1:${found.port}/v1/health`, {
            signal: AbortSignal.timeout(timeoutMs),
        });

        if (!response.ok) return { problem: `/v1/health answered HTTP ${response.status}` };

        const health = (await response.json()) as Partial<HealthInfo> & { ok?: boolean };

        // A record left by a daemon that was killed names a port another program may have taken since.
        if (health.ok !== true || typeof health.protocol !== 'number' || typeof health.version !== 'string')
            return { problem: `port ${found.port} does not answer like a Clowdy daemon` };

        if (health.pid !== found.pid)
            return { problem: `port ${found.port} belongs to another process than daemon.json` };

        if (!Number.isSafeInteger(health.activeRuns) || (health.activeRuns as number) < 0)
            return { problem: 'the daemon did not report a valid active run count' };

        return {
            pid: found.pid,
            port: found.port,
            protocol: health.protocol,
            version: health.version,
            startedAt: typeof health.startedAt === 'number' ? health.startedAt : 0,
            activeRuns: health.activeRuns as number,
        };
    } catch (error) {
        return { problem: `the daemon does not answer on port ${found.port} (${(error as Error).message})` };
    }
}

/** The health as the `key=value` lines `clowdy-server` reads. The values are numbers and the daemon's own version text, never evaluated by a shell. */
export function formatHealth(health: HealthInfo): string {
    return `${[
        `pid=${health.pid}`,
        `port=${health.port}`,
        `protocol=${health.protocol}`,
        `version=${health.version.replace(/[\r\n]/g, ' ')}`,
        `startedAt=${health.startedAt}`,
        `started=${health.startedAt > 0 ? new Date(health.startedAt).toISOString() : ''}`,
        `activeRuns=${health.activeRuns}`,
    ].join('\n')}\n`;
}

export function matchesWanted(health: HealthInfo, wanted: HealthWanted): boolean {
    return (
        (wanted.version === undefined || health.version === wanted.version) &&
        (wanted.notPid === undefined || health.pid !== wanted.notPid)
    );
}

/** Polls until the daemon answers as wanted, for at most `seconds`. */
export async function waitHealthy(
    dataDir: string,
    seconds: number,
    wanted: HealthWanted = {}
): Promise<HealthInfo | { problem: string }> {
    const deadline = Date.now() + seconds * 1000;
    let last: HealthInfo | { problem: string } = { problem: 'no answer yet' };

    for (;;) {
        last = await checkHealth(dataDir, 2000);

        if ('problem' in last) {
            // keeps the reason of the last try
        } else if (matchesWanted(last, wanted)) {
            return last;
        } else {
            const what = wanted.version !== undefined ? `version ${wanted.version}` : 'a new process';

            last = { problem: `the daemon answers (pid ${last.pid}, version ${last.version}), not yet as ${what}` };
        }

        if (Date.now() >= deadline) return last;

        await Bun.sleep(500);
    }
}

/**
 * A consistent copy of `<dataDir>/clowdy.db` at `dest`, which must not exist: `VACUUM INTO` reads one snapshot while the daemon keeps writing,
 * which a plain file copy of a WAL database cannot promise. Written beside `dest` and renamed, then opened and checked, so a half-written or
 * damaged file never has the final name. Mode 0600: it holds the person's chats.
 */
export async function backupDatabase(dataDir: string, dest: string, file = 'clowdy.db'): Promise<void> {
    // `bun:sqlite` is loaded here, not at the top: the unit and health commands run where it is not needed.
    const { Database } = await import('bun:sqlite');
    if (file !== 'clowdy.db' && file !== 'backend.sqlite') throw new Error(`not a Clowdy database: ${file}`);

    const source = join(dataDir, file);

    if (!existsSync(source)) throw new Error(`no database at ${source}`);

    if (existsSync(dest)) throw new Error(`${dest} exists already`);

    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });

    const partial = `${dest}.partial`;

    rmSync(partial, { force: true });

    // The file is made private from its first byte: SQLite creates it with the process's umask, and a copy for a folder outside the data folder
    // (`backup /tmp/x.db`) would be readable by others while it is written.
    const umask = process.umask(0o077);

    try {
        // Not read-only: a database in WAL mode needs its -shm file even to read.
        const db = new Database(source, { create: false });

        try {
            db.run('PRAGMA busy_timeout = 10000');
            db.query('VACUUM INTO ?').run(partial);
        } finally {
            db.close();
        }

        chmodSync(partial, 0o600);

        const copy = new Database(partial, { readonly: true });

        try {
            const result = copy.query('PRAGMA quick_check').get() as { quick_check: string } | null;

            if (result?.quick_check !== 'ok') throw new Error(`the copy fails its check: ${result?.quick_check}`);
        } finally {
            copy.close();
        }
    } catch (error) {
        // A disk that filled up, a damaged copy: no half-written file stays behind.
        rmSync(partial, { force: true });
        throw error;
    } finally {
        process.umask(umask);
    }

    renameSync(partial, dest);
}

/**
 * The schema version (`PRAGMA user_version`) of `<dataDir>/<file>`, without changing it: what the installer compares to know whether a release
 * migrated the database and an older one can still open it. Opened without `create`, so a missing file is an error, not a new empty database.
 */
export async function schemaVersion(dataDir: string, file = 'clowdy.db'): Promise<number> {
    const { Database } = await import('bun:sqlite');
    if (file !== 'clowdy.db' && file !== 'backend.sqlite') throw new Error(`not a Clowdy database: ${file}`);

    const source = join(dataDir, file);

    if (!existsSync(source)) throw new Error(`no database at ${source}`);

    // Not read-only, for the same reason as the backup: a database in WAL mode needs its -shm file even to read.
    const db = new Database(source, { create: false });

    try {
        db.run('PRAGMA busy_timeout = 10000');

        return (db.query('PRAGMA user_version').get() as { user_version: number }).user_version;
    } finally {
        db.close();
    }
}

function flag(args: string[], name: string): string | undefined {
    const at = args.indexOf(name);

    return at === -1 ? undefined : args[at + 1];
}

/** Runs one command and answers its exit code. */
export async function main(argv: string[]): Promise<number> {
    const [command, ...args] = argv;

    switch (command) {
        case 'compare-versions': {
            if (args.length !== 2 || args.some(value => !/^\d+(?:\.\d+)*$/.test(value))) return 1;
            const [left, right] = args.map(value => value.split('.').map(part => BigInt(part)));
            for (let i = 0; i < Math.max(left.length, right.length); i++) {
                const a = left[i] ?? 0n;
                const b = right[i] ?? 0n;
                if (a !== b) {
                    process.stdout.write(a > b ? '1\n' : '-1\n');
                    return 0;
                }
            }
            process.stdout.write('0\n');
            return 0;
        }
        case 'unit': {
            const [home, serverDir, envFile] = args;

            if (!home || !serverDir || !envFile) break;

            process.stdout.write(renderUnit({ home, serverDir, envFile }));

            return 0;
        }
        case 'auto-update-service': {
            const [home, serverDir, envFile] = args;
            if (!home || !serverDir || !envFile) break;
            process.stdout.write(renderAutoUpdateService({ home, serverDir, envFile }));
            return 0;
        }
        case 'auto-update-timer':
            process.stdout.write(renderAutoUpdateTimer());
            return 0;
        case 'auto-update-setting': {
            const [serverDir, choice] = args;
            if (!serverDir || (choice && choice !== 'on' && choice !== 'off')) break;
            const setting = choice
                ? await writeAutoUpdateSetting(serverDir, choice === 'on')
                : await readAutoUpdateSetting(serverDir);
            process.stdout.write(setting ? (setting.enabled ? 'on\n' : 'off\n') : 'unsupported\n');
            return 0;
        }
        case 'release-channel': {
            const [serverDir] = args;
            if (!serverDir) break;
            process.stdout.write(`${(await readServerReleaseChannel(serverDir))?.channel ?? 'unsupported'}\n`);
            return 0;
        }
        case 'server-update-discover': {
            const [serverDir, arch, current] = args;
            if (!serverDir || (arch !== 'arm64' && arch !== 'x64')) break;
            const installedVersion = Number(current);
            if (!Number.isSafeInteger(installedVersion) || installedVersion <= 0) break;
            const source = await installedReleaseSource(serverDir);
            if (!source) {
                process.stdout.write('null\n');
                return 0;
            }
            const update = await discoverAutoUpdate({ source, arch, installedVersion, skipThroughVersion: 0 });
            process.stdout.write(
                `${JSON.stringify(update ? { version: update.version, protocol: update.protocol } : null)}\n`
            );
            return 0;
        }
        case 'server-update-state': {
            const [serverDir, id, selected, status, updater] = args;
            const version = Number(selected);
            if (
                !serverDir ||
                !id ||
                !Number.isSafeInteger(version) ||
                version <= 0 ||
                !['running', 'successful', 'failed', 'busy'].includes(status) ||
                (updater !== undefined && (!Number.isSafeInteger(Number(updater)) || Number(updater) <= 0))
            )
                break;
            const file = join(serverDir, 'server-update.json');
            const operation: ServerUpdateOperation = JSON.parse(readFileSync(file, 'utf8'));
            if (operation.id !== id || operation.version !== version) return 1;
            const next: ServerUpdateOperation = {
                ...operation,
                status: status as ServerUpdateOperation['status'],
                ...(updater ? { updaterPid: Number(updater) } : {}),
                ...(status === 'running' ? {} : { finishedAt: Date.now() }),
            };
            const temporary = `${file}.${randomUUID()}`;
            try {
                writeFileSync(temporary, `${JSON.stringify(next)}\n`, { flag: 'wx', mode: 0o600 });
                renameSync(temporary, file);
            } finally {
                rmSync(temporary, { force: true });
            }
            return 0;
        }
        case 'auto-update-download': {
            const [serverDir, arch, current, floor, destination, selected] = args;
            if (!serverDir || (arch !== 'arm64' && arch !== 'x64') || !current || !destination) break;
            const installedVersion = Number(current);
            const skipThroughVersion = Number(floor) || 0;
            if (!Number.isSafeInteger(installedVersion) || installedVersion <= 0) return 0;
            const source = await installedReleaseSource(serverDir);
            if (!source) return 0;
            const update = await downloadAutoUpdate({
                source,
                arch,
                installedVersion,
                skipThroughVersion,
                destination,
                ...(selected ? { expectedVersion: Number(selected) } : {}),
            });
            if (update) process.stdout.write(`${update.version} ${update.protocol}\n`);
            return 0;
        }
        case 'prepare-auto-update': {
            const [serverDir, dataDir, daemon, updater] = args;
            const daemonPid = Number(daemon);
            const updaterPid = Number(updater);
            if (!serverDir || !dataDir || ![daemonPid, updaterPid].every(pid => Number.isSafeInteger(pid) && pid > 0))
                break;
            if (process.ppid !== updaterPid || !holdsServerInstallLock(process.pid, join(serverDir, '.lock'))) {
                console.error('The updater could not prove it holds the installation lock');
                return 1;
            }
            let challengeFile: string | undefined;
            try {
                const { pid, port, token } = JSON.parse(readFileSync(join(dataDir, 'daemon.json'), 'utf8'));
                if (
                    pid !== daemonPid ||
                    !Number.isInteger(port) ||
                    port < 1 ||
                    port > 65535 ||
                    typeof token !== 'string' ||
                    !token
                )
                    return 1;
                // The helper inherited the instance lock from the updater; it can inspect its own descriptors even when
                // the daemon runs as an unprivileged sibling process with restricted /proc access.
                const challenge = randomUUID();
                const path = join(serverDir, `.update-admission-${challenge}`);
                writeFileSync(path, String(updaterPid), { flag: 'wx', mode: 0o600 });
                challengeFile = path;
                const body = JSON.stringify({ daemonPid, updaterPid, challenge });
                const status = await new Promise<number | undefined>((resolve, reject) => {
                    const req = request(
                        {
                            hostname: '127.0.0.1',
                            port,
                            path: '/v1/server-auto-update/prepare',
                            method: 'POST',
                            headers: {
                                [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
                                authorization: `Bearer ${token}`,
                                'content-type': 'application/json',
                                'content-length': Buffer.byteLength(body),
                            },
                            agent: false,
                            signal: AbortSignal.timeout(3000),
                        },
                        response => {
                            resolve(response.statusCode);
                            response.resume();
                        }
                    );
                    req.once('error', reject);
                    req.end(body);
                });
                if (status === 204) return 0;
                if (status === 409) return 3;
                console.error(`Could not reserve an idle daemon for the update (HTTP ${status})`);
            } catch {
                console.error('Could not reserve an idle daemon for the update');
            } finally {
                if (challengeFile) rmSync(challengeFile, { force: true });
            }
            return 1;
        }
        case 'backend-unit': {
            const [home, serverDir, envFile, dataDir] = args;

            if (!home || !serverDir || !envFile) break;

            process.stdout.write(renderBackendUnit({ home, serverDir, envFile, dataDir }));

            return 0;
        }
        case 'backend-health':
        case 'backend-wait': {
            const [dataDir, seconds] = args;
            const limit = command === 'backend-wait' ? Number(seconds) : 0;

            if (!dataDir || !Number.isFinite(limit) || limit < 0) break;

            const notPid = flag(args, '--not-pid');
            const health =
                command === 'backend-wait'
                    ? await waitBackendHealthy(dataDir, limit, notPid === undefined ? undefined : Number(notPid))
                    : await checkBackendHealth(dataDir);

            if ('problem' in health) {
                console.error(health.problem);

                return 1;
            }

            process.stdout.write(formatBackendHealth(health));

            return 0;
        }
        case 'health': {
            const [dataDir] = args;

            if (!dataDir) break;

            const health = await checkHealth(dataDir);

            if ('problem' in health) {
                console.error(health.problem);

                return 1;
            }

            process.stdout.write(formatHealth(health));

            return 0;
        }
        case 'wait': {
            const [dataDir, seconds] = args;
            const limit = Number(seconds);

            if (!dataDir || !Number.isFinite(limit) || limit < 0) break;

            const notPid = flag(args, '--not-pid');
            const health = await waitHealthy(dataDir, limit, {
                version: flag(args, '--version'),
                notPid: notPid === undefined ? undefined : Number(notPid),
            });

            if ('problem' in health) {
                console.error(health.problem);

                return 1;
            }

            process.stdout.write(formatHealth(health));

            return 0;
        }
        case 'backup': {
            const [dataDir, dest] = args;

            if (!dataDir || !dest) break;

            try {
                await backupDatabase(dataDir, dest, flag(args, '--file'));
            } catch (error) {
                console.error(`backup failed: ${(error as Error).message}`);

                return 1;
            }

            return 0;
        }
        case 'schema-version': {
            const [dataDir] = args;

            if (!dataDir) break;

            try {
                process.stdout.write(`${await schemaVersion(dataDir, flag(args, '--file'))}\n`);
            } catch (error) {
                console.error(`cannot read the schema version: ${(error as Error).message}`);

                return 1;
            }

            return 0;
        }
    }

    console.error(USAGE);

    return 2;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
