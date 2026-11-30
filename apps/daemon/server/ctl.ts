/**
 * The helper `clowdy-server` runs with the bundled Bun for what a shell does badly: the unit file, the health of the running daemon, and a
 * consistent copy of its SQLite database. Shipped in the package as `lib/ctl.js` (`scripts/server-bundle.ts` bundles this file).
 *
 *   ctl unit <home> <serverDir> <envFile>                          the systemd unit, on stdout
 *   ctl health <dataDir>                                           the daemon's `/v1/health` as `key=value` lines; exit 1 when it does not answer
 *   ctl wait <dataDir> <seconds> [--version v] [--not-pid n]       health, once it answers (as that version, from another process)
 *   ctl backup <dataDir> <destFile>                                `VACUUM INTO` a new file, checked after
 *
 * It reads `daemon.json` for the port and never prints the token.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { renderUnit } from './unit';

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
       ctl backup <dataDir> <destFile>`;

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
export async function backupDatabase(dataDir: string, dest: string): Promise<void> {
    // `bun:sqlite` is loaded here, not at the top: the unit and health commands run where it is not needed.
    const { Database } = await import('bun:sqlite');
    const source = join(dataDir, 'clowdy.db');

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
                await backupDatabase(dataDir, dest);
            } catch (error) {
                console.error(`backup failed: ${(error as Error).message}`);

                return 1;
            }

            return 0;
        }
    }

    console.error(USAGE);

    return 2;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
