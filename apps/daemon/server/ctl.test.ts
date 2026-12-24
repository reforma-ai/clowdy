import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { backupDatabase, checkHealth, formatHealth, main, matchesWanted, waitHealthy } from './ctl';

let dir: string;
let servers: { stop(force?: boolean): void }[] = [];

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'clowdy-ctl-'));
});

afterEach(() => {
    for (const server of servers) server.stop(true);

    servers = [];
    rmSync(dir, { recursive: true, force: true });
});

/** A stand-in for the daemon: `GET /v1/health` as `Health`, and a `daemon.json` with a token that must never reach the output. */
function fakeDaemon(health: Record<string, unknown>, recordPid = health.pid as number): number {
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => Response.json(health) });

    servers.push(server);
    writeFileSync(
        join(dir, 'daemon.json'),
        JSON.stringify({ pid: recordPid, port: server.port, token: 'SECRET-TOKEN', protocol: 1, startedAt: 1 })
    );

    return server.port as number;
}

const HEALTH = {
    ok: true,
    protocol: 1,
    version: '1.2.3',
    pid: 4242,
    startedAt: Date.UTC(2026, 10, 28, 12, 0, 0),
    activeRuns: 2,
};

describe('health', () => {
    test.each([undefined, -1, 1.5, '0'])('refuses an unknown active run count %p', async activeRuns => {
        fakeDaemon({ ...HEALTH, activeRuns });
        expect(await checkHealth(dir)).toEqual({ problem: expect.stringContaining('valid active run count') });
    });
    test('reads the port from daemon.json and what the daemon answers', async () => {
        const port = fakeDaemon(HEALTH);

        expect(await checkHealth(dir)).toEqual({
            pid: 4242,
            port,
            protocol: 1,
            version: '1.2.3',
            startedAt: HEALTH.startedAt,
            activeRuns: 2,
        });
    });

    test('says the daemon is not running when there is no daemon.json', async () => {
        expect(await checkHealth(dir)).toEqual({ problem: expect.stringContaining('the daemon is not running') });
    });

    test('says so when the record is stale: nothing answers on its port', async () => {
        writeFileSync(
            join(dir, 'daemon.json'),
            JSON.stringify({ pid: 1, port: 1, token: 'x', protocol: 1, startedAt: 1 })
        );

        expect(await checkHealth(dir, 500)).toEqual({ problem: expect.stringContaining('does not answer') });
    });

    test('does not take another program on the port, or another process, for the daemon', async () => {
        fakeDaemon({ hello: 'world' }, 1);
        expect(await checkHealth(dir)).toEqual({
            problem: expect.stringContaining('does not answer like a Clowdy daemon'),
        });

        fakeDaemon(HEALTH, 99);
        expect(await checkHealth(dir)).toEqual({ problem: expect.stringContaining('another process') });
    });

    test('formats key=value lines for the shell, and never the token', async () => {
        fakeDaemon(HEALTH);

        const text = formatHealth((await checkHealth(dir)) as Parameters<typeof formatHealth>[0]);

        expect(text).toContain('pid=4242\n');
        expect(text).toContain('version=1.2.3\n');
        expect(text).toContain('activeRuns=2\n');
        expect(text).toContain('started=2026-11-28T12:00:00.000Z\n');
        expect(text).not.toContain('SECRET-TOKEN');
    });

    test('waits for the version and the process that were asked for', async () => {
        fakeDaemon(HEALTH);

        const info = (await checkHealth(dir)) as Parameters<typeof matchesWanted>[0];

        expect(matchesWanted(info, {})).toBe(true);
        expect(matchesWanted(info, { version: '1.2.3', notPid: 1 })).toBe(true);
        expect(matchesWanted(info, { version: '9.9.9' })).toBe(false);
        expect(matchesWanted(info, { notPid: 4242 })).toBe(false);

        expect(await waitHealthy(dir, 0, { version: '9.9.9' })).toEqual({
            problem: expect.stringContaining('not yet as version 9.9.9'),
        });
        expect(await waitHealthy(dir, 0, { notPid: 4242 })).toEqual({
            problem: expect.stringContaining('not yet as a new process'),
        });
        expect(await waitHealthy(dir, 1, { version: '1.2.3' })).toMatchObject({ pid: 4242 });
    });
});

describe('the database backup', () => {
    const makeDatabase = () => {
        const db = new Database(join(dir, 'clowdy.db'));

        db.run('PRAGMA journal_mode = WAL');
        db.run('CREATE TABLE chats (id TEXT PRIMARY KEY, title TEXT)');
        db.run("INSERT INTO chats VALUES ('a', 'first'), ('b', 'second')");

        return db;
    };

    test('is a consistent copy of a database that is open and in use, private to its owner', async () => {
        const db = makeDatabase();
        const dest = join(dir, 'backups', 'copy.db');

        await backupDatabase(dir, dest);
        // Written after the copy: not in it.
        db.run("INSERT INTO chats VALUES ('c', 'third')");
        db.close();

        const copy = new Database(dest, { readonly: true });

        expect(copy.query('SELECT id FROM chats ORDER BY id').all()).toEqual([{ id: 'a' }, { id: 'b' }]);
        copy.close();
        expect(statSync(dest).mode & 0o777).toBe(0o600);
        expect(statSync(join(dir, 'backups')).mode & 0o777).toBe(0o700);
        expect(existsSync(`${dest}.partial`)).toBe(false);
    });

    test('leaves the umask of the process as it found it', async () => {
        makeDatabase().close();

        const before = process.umask(0o022);

        try {
            await backupDatabase(dir, join(dir, 'copy.db'));
            expect(process.umask(0o022)).toBe(0o022);
        } finally {
            process.umask(before);
        }
    });

    test('refuses a missing database and a file that is there already, and leaves nothing half written', async () => {
        await expect(backupDatabase(dir, join(dir, 'copy.db'))).rejects.toThrow('no database');

        makeDatabase().close();
        mkdirSync(join(dir, 'backups'));
        writeFileSync(join(dir, 'backups', 'taken.db'), 'precious');

        await expect(backupDatabase(dir, join(dir, 'backups', 'taken.db'))).rejects.toThrow('exists already');
        expect(readFileSync(join(dir, 'backups', 'taken.db'), 'utf8')).toBe('precious');
    });
});

describe('persistent explicit server update results', () => {
    test('records the terminal result while preserving the operation identity and start time', async () => {
        writeFileSync(
            join(dir, 'server-update.json'),
            JSON.stringify({ id: 'selected', version: 42, status: 'running', startedAt: 123 })
        );
        expect(await main(['server-update-state', dir, 'selected', '42', 'successful'])).toBe(0);
        expect(JSON.parse(readFileSync(join(dir, 'server-update.json'), 'utf8'))).toEqual({
            id: 'selected',
            version: 42,
            status: 'successful',
            startedAt: 123,
            finishedAt: expect.any(Number),
        });
    });
    test('a stale updater cannot overwrite the latest operation', async () => {
        const operation = { id: 'newer', version: 43, status: 'running', startedAt: 123 };
        writeFileSync(join(dir, 'server-update.json'), JSON.stringify(operation));
        expect(await main(['server-update-state', dir, 'older', '42', 'failed'])).toBe(1);
        expect(JSON.parse(readFileSync(join(dir, 'server-update.json'), 'utf8'))).toEqual(operation);
    });
});
