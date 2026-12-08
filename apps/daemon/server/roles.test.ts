import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { backupDatabase, checkBackendHealth, waitBackendHealthy } from './ctl';
import { BACKEND_UNIT_NAME, backendDataDefault, renderBackendUnit } from './unit';

const script = join(import.meta.dir, 'clowdy-server.sh');

let home: string;
let servers: { stop(force?: boolean): void }[] = [];

beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'clowdy-roles-'));
});

afterEach(() => {
    for (const server of servers) server.stop(true);

    servers = [];
    rmSync(home, { recursive: true, force: true });
});

/** Sources the control script (nothing runs) in a `sh` with a throwaway home, runs `body`, and answers what it printed. */
function sh(body: string, env: Record<string, string> = {}): { out: string; err: string; code: number } {
    const result = Bun.spawnSync(['sh', '-c', `. "${script}"; ${body}`], {
        env: { PATH: process.env.PATH ?? '', HOME: home, CLOWDY_SERVER_SOURCE_ONLY: '1', ...env },
    });

    return { out: result.stdout.toString(), err: result.stderr.toString(), code: result.exitCode };
}

describe('the backend unit', () => {
    const unit = renderBackendUnit({
        home: '/home/me',
        serverDir: '/home/me/.local/share/clowdy/server',
        envFile: '/home/me/.config/clowdy/backend.env',
    });
    const lines = unit.split('\n');

    test('runs the bundled backend through the `current` link, in a unit of its own', () => {
        expect(BACKEND_UNIT_NAME).toBe('clowdy-backend.service');
        expect(lines).toContain(
            'ExecStart=/home/me/.local/share/clowdy/server/current/bun/bun /home/me/.local/share/clowdy/server/current/daemon/backend.js'
        );
        expect(lines).toContain('SyslogIdentifier=clowdy-backend');
    });

    test('has its own data folder, which its own settings file can move, and no tool PATH or skills', () => {
        expect(backendDataDefault('/home/me')).toBe('/home/me/.local/share/clowdy/backend');
        expect(lines.indexOf('Environment=CLOWDY_BACKEND_DATA_DIR=/home/me/.local/share/clowdy/backend')).toBeLessThan(
            lines.indexOf('EnvironmentFile=-/home/me/.config/clowdy/backend.env')
        );
        expect(unit).not.toMatch(/CLOWDY_DATA_DIR=|Environment=PATH|SYSTEM_SKILLS|CLOWDY_RG|server\.env/);
    });

    test('does not start when its data folder check fails', () => {
        expect(lines).toContain(
            'ExecStartPre=/home/me/.local/share/clowdy/server/current/bin/clowdy-server backend prepare-data'
        );
    });
});

describe('roles', () => {
    test('a list in any order and spelling comes out as one line, daemon first', () => {
        expect(sh("normalize_roles 'backend,daemon'").out).toBe('daemon backend');
        expect(sh("normalize_roles 'backend'").out).toBe('backend');
        expect(sh("normalize_roles 'daemon daemon'").out).toBe('daemon');
    });

    test('an unknown or empty list is a usage error', () => {
        const unknown = sh("normalize_roles 'daemon,web'");

        expect(unknown.code).toBe(2);
        expect(unknown.err).toContain('unknown role: web');
        expect(sh("normalize_roles ''").code).toBe(2);
    });

    test('an installation without a roles file runs the daemon, as before roles existed', () => {
        const serverDir = join(home, 'server');

        expect(sh('roles_get', { CLOWDY_SERVER_DIR: serverDir }).out).toBe('daemon');
        expect(
            sh("roles_set 'backend'; roles_get; has_role daemon || printf ' no-daemon'", {
                CLOWDY_SERVER_DIR: serverDir,
            }).out
        ).toBe('backend no-daemon');
    });

    test('commands of the daemon refuse on a host that runs only the backend', () => {
        const result = sh('roles_set backend; cmd_start', { CLOWDY_SERVER_DIR: join(home, 'server') });

        expect(result.code).toBe(1);
        expect(result.err).toContain('the daemon is not one of its roles');
    });
});

describe('the backend data folder', () => {
    test('comes from its own settings file, then the shell, then the default beside the daemon folder', () => {
        expect(sh('backend_data_dir').out).toBe(join(home, '.local/share/clowdy/backend'));
        expect(sh('backend_data_dir', { CLOWDY_BACKEND_DATA_DIR: '/srv/shell' }).out).toBe('/srv/shell');
        mkdirSync(join(home, '.config/clowdy'), { recursive: true });
        writeFileSync(join(home, '.config/clowdy/backend.env'), 'CLOWDY_BACKEND_DATA_DIR=/srv/file\n');
        expect(sh('backend_data_dir', { CLOWDY_BACKEND_DATA_DIR: '/srv/shell' }).out).toBe('/srv/file');
    });

    test('is made private, and is never the daemon folder, inside it, around it, or the home folder', () => {
        const backend = join(home, 'backend');

        expect(sh('secure_backend_data_dir', { CLOWDY_BACKEND_DATA_DIR: backend }).code).toBe(0);
        expect(statSync(backend).mode & 0o777).toBe(0o700);

        const daemon = join(home, 'daemon');

        for (const [dir, message] of [
            [daemon, "is the daemon's"],
            [join(daemon, 'backend'), "inside the daemon's"],
            [home, 'use a folder of its own'],
            [join(home, 'outer'), "daemon's data folder"],
        ]) {
            const result = sh('secure_backend_data_dir', {
                CLOWDY_BACKEND_DATA_DIR: dir,
                CLOWDY_DATA_DIR: dir === join(home, 'outer') ? join(home, 'outer/daemon') : daemon,
            });

            expect(result.code).toBe(1);
            expect(result.err).toContain(message);
        }
        expect(sh('secure_backend_data_dir', { CLOWDY_BACKEND_DATA_DIR: 'relative' }).code).toBe(1);
    });
});

describe('install with roles', () => {
    const serverDir = () => join(home, 'server');
    const pkg = () => join(home, 'package');
    const stubs = 'check_release_dir() { :; }; flock() { :; }; have_systemd() { return 1; }';

    beforeEach(() => {
        mkdirSync(pkg());
        writeFileSync(join(pkg(), 'VERSION'), '2.0.0\n');
    });

    test('a backend-only host gets the backend settings and data folder, and nothing of the daemon', () => {
        const result = sh(
            `RELEASE_DIR='${pkg()}'; ${stubs}; free_port() { echo 43210; }; cmd_install --roles backend --no-service`,
            {
                CLOWDY_SERVER_DIR: serverDir(),
                CLOWDY_SERVER_BIN_DIR: join(home, 'bin'),
            }
        );

        expect(result.code).toBe(0);
        expect(result.out).toContain('clowdy-server backend run');
        expect(result.out).not.toContain('clowdy-server run\n');
        expect(readFileSync(join(serverDir(), 'roles'), 'utf8')).toBe('backend\n');
        expect(statSync(join(home, '.config/clowdy/backend.env')).mode & 0o777).toBe(0o600);
        // Fixed once, so that paired machines find the backend at the same URL after a restart.
        expect(readFileSync(join(home, '.config/clowdy/backend.env'), 'utf8')).toMatch(
            /\nCLOWDY_BACKEND_PORT=43210\n$/
        );
        expect(statSync(join(home, '.local/share/clowdy/backend')).mode & 0o777).toBe(0o700);
        expect(existsSync(join(home, '.config/clowdy/server.env'))).toBe(false);
        expect(existsSync(join(home, '.local/share/clowdy/daemon'))).toBe(false);
    });

    test('both roles get their own settings files and data folders', () => {
        const result = sh(`RELEASE_DIR='${pkg()}'; ${stubs}; cmd_install --roles backend,daemon --no-service`, {
            CLOWDY_SERVER_DIR: serverDir(),
            CLOWDY_SERVER_BIN_DIR: join(home, 'bin'),
        });

        expect(result.code).toBe(0);
        expect(readFileSync(join(serverDir(), 'roles'), 'utf8')).toBe('daemon backend\n');
        expect(existsSync(join(home, '.config/clowdy/server.env'))).toBe(true);
        expect(existsSync(join(home, '.config/clowdy/backend.env'))).toBe(true);
        expect(existsSync(join(home, '.local/share/clowdy/daemon'))).toBe(true);
        expect(existsSync(join(home, '.local/share/clowdy/backend'))).toBe(true);
    });

    test('a fresh-only install with the backend refuses backend data left by an earlier one', () => {
        mkdirSync(join(home, '.local/share/clowdy/backend'), { recursive: true });
        writeFileSync(join(home, '.local/share/clowdy/backend/backend.sqlite'), 'teams');

        const result = sh(`RELEASE_DIR='${pkg()}'; ${stubs}; cmd_install --roles backend --fresh-only --no-service`, {
            CLOWDY_SERVER_DIR: serverDir(),
        });

        expect(result.code).not.toBe(0);
        expect(result.err).toContain('backend configuration or data already exists');
    });

    test('an install over another installation does not change its roles: `roles set` does', () => {
        mkdirSync(join(serverDir(), 'releases/1.0.0'), { recursive: true });
        sh(`switch_current 1.0.0; roles_set daemon`, { CLOWDY_SERVER_DIR: serverDir() });

        const result = sh(`RELEASE_DIR='${pkg()}'; ${stubs}; cmd_install --roles backend`, {
            CLOWDY_SERVER_DIR: serverDir(),
        });

        expect(result.code).toBe(1);
        expect(result.err).toContain('roles set backend');
        expect(readFileSync(join(serverDir(), 'roles'), 'utf8')).toBe('daemon\n');
    });
});

describe('roles set', () => {
    const serverDir = () => join(home, 'server');
    // A user manager that records what it is asked, and start_roles reduced to what it was given.
    const stubs = [
        'acquire_lock() { :; }; have_systemd() { :; }; refuse_active_runs() { echo "refuse $2"; }',
        // Calls whose output the script throws away still reach the log.
        'sc() { echo "sc $*" >>"$HOME/sc.log"; }',
        'start_roles() { echo "start [$1] from $2"; }',
    ].join('; ');

    beforeEach(() => {
        mkdirSync(join(serverDir(), 'releases/1.0.0'), { recursive: true });
        sh('switch_current 1.0.0; roles_set daemon', { CLOWDY_SERVER_DIR: serverDir() });
    });

    test('adding the backend starts its unit only, and leaves the daemon running', () => {
        const result = sh(`${stubs}; cmd_roles set daemon,backend`, { CLOWDY_SERVER_DIR: serverDir() });

        expect(result.code).toBe(0);
        expect(result.out).toContain(`start [backend] from ${serverDir()}/current`);
        expect(result.out).not.toContain('refuse');
        expect(result.out).not.toContain('disable');
        expect(readFileSync(join(serverDir(), 'roles'), 'utf8')).toBe('daemon backend\n');
    });

    test('leaving the daemon out checks for active runs, then disables and removes its unit; its data stays', () => {
        const units = join(home, '.config/systemd/user');

        mkdirSync(units, { recursive: true });
        writeFileSync(join(units, 'clowdy-daemon.service'), '[Unit]\n');
        mkdirSync(join(home, '.local/share/clowdy/daemon'), { recursive: true });
        writeFileSync(join(home, '.local/share/clowdy/daemon/clowdy.db'), 'chats');

        const result = sh(`${stubs}; cmd_roles set backend`, { CLOWDY_SERVER_DIR: serverDir() });

        expect(result.code).toBe(0);
        expect(result.out).toContain('refuse removing the daemon role');
        expect(readFileSync(join(home, 'sc.log'), 'utf8')).toContain('sc disable --now clowdy-daemon.service');
        expect(result.out).toContain('start [backend]');
        expect(existsSync(join(units, 'clowdy-daemon.service'))).toBe(false);
        expect(readFileSync(join(home, '.local/share/clowdy/daemon/clowdy.db'), 'utf8')).toBe('chats');
    });

    test('the same roles change nothing', () => {
        const result = sh(`${stubs}; cmd_roles set daemon`, { CLOWDY_SERVER_DIR: serverDir() });

        expect(result.out).toContain('unchanged');
        expect(existsSync(join(home, 'sc.log'))).toBe(false);
    });
});

describe('upgrade with the backend role', () => {
    const serverDir = () => join(home, 'server');
    const backendData = () => join(home, 'backend');

    /**
     * An upgrade from 1.0.0 to 2.0.0 on a host whose roles are `roles`, with a fake user manager and a fake `ctl`: the backend answers as a
     * new process after a restart unless `BACKEND_BROKEN` names the release it cannot start on.
     */
    const upgrade = (roles: string, broken = '', prelude = '') => {
        mkdirSync(join(serverDir(), 'releases/1.0.0'), { recursive: true });
        mkdirSync(join(home, 'pkg'), { recursive: true });
        writeFileSync(join(home, 'pkg/VERSION'), '2.0.0\n');
        mkdirSync(backendData(), { recursive: true });
        writeFileSync(join(backendData(), 'backend.sqlite'), 'teams');

        return sh(
            [
                'check_release_dir() { :; }; have_systemd() { :; }; write_unit() { return 1; }; write_backend_unit() { return 1; }',
                'service_active() { return 1; }; backend_active() { :; }; read_health() { echo "daemon health asked" >&2; return 1; }',
                'sc() { echo "sc $*"; }',
                // The release a restarted backend runs is the one `current` points at.
                `ctl() { case $1 in backup) mkdir -p "$(dirname "$3")" && cp "$2/backend.sqlite" "$3" ;; backend-health) printf 'pid=1\\n' ;; backend-wait) [ "$(current_version)" != "${broken}" ] && printf 'pid=2\\n' ;; *) return 1 ;; esac; }`,
                `switch_current 1.0.0; roles_set '${roles}'`,
                prelude,
                `upgrade_from_dir '${join(home, 'pkg')}' 0; echo "exit=$?"`,
            ].join('\n'),
            {
                CLOWDY_SERVER_DIR: serverDir(),
                CLOWDY_BACKEND_DATA_DIR: backendData(),
                CLOWDY_DATA_DIR: join(home, 'daemon'),
            }
        );
    };

    test('a backend-only host backs up the backend database, restarts the backend and never asks the daemon', () => {
        const result = upgrade('backend');

        expect(result.code).toBe(0);
        expect(result.err).not.toContain('daemon health asked');
        expect(result.out).toContain('sc restart clowdy-backend.service');
        expect(result.out).toContain('backend:   healthy on 2.0.0');
        expect(sh('current_version', { CLOWDY_SERVER_DIR: serverDir() }).out).toBe('2.0.0\n');

        const backups = Bun.spawnSync(['ls', join(backendData(), 'backups')]).stdout.toString();

        expect(backups).toMatch(/^pre-upgrade-\d{8}T\d{6}Z-from-1\.0\.0\.db\n$/);
    });

    test('a backend that does not start on the new release puts the old release back, exit 4', () => {
        const result = upgrade('backend', '2.0.0');

        expect(result.code).toBe(4);
        expect(result.out).toContain('backend:   healthy again on 1.0.0');
        expect(sh('current_version', { CLOWDY_SERVER_DIR: serverDir() }).out).toBe('1.0.0\n');
        expect(existsSync(join(serverDir(), 'releases/2.0.0'))).toBe(false);
        expect(readFileSync(join(backendData(), 'backend.sqlite'), 'utf8')).toBe('teams');
    });

    test('a backup of an earlier attempt in the same second is kept, and the new one takes another name', () => {
        mkdirSync(join(backendData(), 'backups'), { recursive: true });
        writeFileSync(join(backendData(), 'backups/pre-upgrade-20260101T000000Z-from-1.0.0.db'), 'earlier');

        const result = upgrade('backend', '', 'date() { echo 20260101T000000Z; }');

        expect(result.code).toBe(0);
        expect(readFileSync(join(backendData(), 'backups/pre-upgrade-20260101T000000Z-from-1.0.0.db'), 'utf8')).toBe(
            'earlier'
        );
        expect(
            existsSync(join(backendData(), 'backups/pre-upgrade-20260101T000000Z-retry-00000001-from-1.0.0.db'))
        ).toBe(true);
    });
});

describe('rollback with the backend role', () => {
    test('refuses a release without the backend, and leaves the current one in place', () => {
        const serverDir = join(home, 'server');

        mkdirSync(join(serverDir, 'releases/1.0.0'), { recursive: true });
        mkdirSync(join(serverDir, 'releases/2.0.0/daemon'), { recursive: true });
        writeFileSync(join(serverDir, 'releases/2.0.0/daemon/backend.js'), '');

        const result = sh(
            [
                'check_release_dir() { :; }; acquire_lock() { :; }; have_systemd() { return 1; }; read_health() { return 1; }',
                'switch_current 2.0.0; state_set previous 1.0.0; roles_set backend',
                'cmd_rollback',
            ].join('\n'),
            { CLOWDY_SERVER_DIR: serverDir }
        );

        expect(result.code).toBe(1);
        expect(result.err).toContain('1.0.0 has no backend role');
        expect(sh('current_version', { CLOWDY_SERVER_DIR: serverDir }).out).toBe('2.0.0\n');
    });
});

describe('uninstall with the backend role', () => {
    const serverDir = () => join(home, 'server');
    const backendData = () => join(home, '.local/share/clowdy/backend');

    beforeEach(() => {
        mkdirSync(join(serverDir(), 'releases/1.0.0'), { recursive: true });
        sh('roles_set backend', { CLOWDY_SERVER_DIR: serverDir() });
        mkdirSync(backendData(), { recursive: true });
        writeFileSync(join(backendData(), 'backend.sqlite'), 'teams');
        mkdirSync(join(home, '.config/clowdy'), { recursive: true });
        writeFileSync(join(home, '.config/clowdy/backend.env'), '# settings\n');
    });

    test('keeps the backend data and settings', () => {
        const result = sh('have_systemd() { return 1; }; acquire_lock() { :; }; cmd_uninstall', {
            CLOWDY_SERVER_DIR: serverDir(),
        });

        expect(result.code).toBe(0);
        expect(result.out).toContain(`kept:      ${backendData()} (the backend)`);
        expect(readFileSync(join(backendData(), 'backend.sqlite'), 'utf8')).toBe('teams');
        expect(existsSync(join(home, '.config/clowdy/backend.env'))).toBe(true);
    });

    test('--purge keeps a backend folder that holds the home folder or the daemon data', () => {
        const outer = join(home, '.local');

        writeFileSync(join(outer, 'backend.sqlite'), 'teams');

        const result = sh('have_systemd() { return 1; }; acquire_lock() { :; }; cmd_uninstall --purge --yes', {
            CLOWDY_SERVER_DIR: serverDir(),
            CLOWDY_BACKEND_DATA_DIR: outer,
        });

        expect(result.code).toBe(0);
        expect(result.err).toContain('not purging it');
        expect(readFileSync(join(outer, 'backend.sqlite'), 'utf8')).toBe('teams');
    });

    test('--purge deletes them too, on a host without the daemon', () => {
        const result = sh('have_systemd() { return 1; }; acquire_lock() { :; }; cmd_uninstall --purge --yes', {
            CLOWDY_SERVER_DIR: serverDir(),
        });

        expect(result.code).toBe(0);
        expect(existsSync(backendData())).toBe(false);
        expect(existsSync(join(home, '.config/clowdy/backend.env'))).toBe(false);
    });
});

describe('the backend health and backup helpers', () => {
    const record = (port: number, pid = process.pid, url = `http://127.0.0.1:${port}`) =>
        writeFileSync(join(home, 'endpoint.json'), JSON.stringify({ backendId: 'bk_1', port, url, pid }));

    const serve = (status: number, body: unknown) => {
        const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => Response.json(body, { status }) });

        servers.push(server);

        return server.port as number;
    };

    test('a live process that refuses a request without credentials, as a backend does, is healthy; no bearer is sent', async () => {
        let authorization: string | null = 'unset';
        const server = Bun.serve({
            port: 0,
            hostname: '127.0.0.1',
            fetch: request => {
                authorization = request.headers.get('authorization');

                return Response.json({ error: 'unauthorized' }, { status: 401 });
            },
        });

        servers.push(server);
        record(server.port as number);
        expect(await checkBackendHealth(home)).toEqual({
            backendId: 'bk_1',
            pid: process.pid,
            port: server.port as number,
            url: `http://127.0.0.1:${server.port}`,
        });
        expect(authorization).toBeNull();
    });

    test('a backend of another protocol version still counts as up', async () => {
        record(serve(426, { error: 'protocol_mismatch' }));
        expect(await checkBackendHealth(home)).toMatchObject({ backendId: 'bk_1' });
    });

    test('no record, a dead process, or another program on the port is not a healthy backend', async () => {
        expect(await checkBackendHealth(home)).toEqual({ problem: expect.stringContaining('not running') });

        record(serve(401, { error: 'unauthorized' }), 2 ** 22 + 12345);
        expect(await checkBackendHealth(home)).toEqual({ problem: expect.stringContaining('is not running') });

        record(serve(200, { ok: true }));
        expect(await checkBackendHealth(home)).toEqual({ problem: expect.stringContaining('does not answer like') });
    });

    test('waiting for a new process does not take the old one for it', async () => {
        record(serve(401, { error: 'unauthorized' }));
        expect(await waitBackendHealthy(home, 0, process.pid)).toEqual({
            problem: expect.stringContaining('old process'),
        });
        expect(await waitBackendHealthy(home, 0)).toMatchObject({ pid: process.pid });
    });

    test('backs up the backend database by name, and refuses any other file', async () => {
        const db = new Database(join(home, 'backend.sqlite'));

        db.run('CREATE TABLE teams (id TEXT)');
        db.run("INSERT INTO teams VALUES ('t1')");
        db.close();
        await backupDatabase(home, join(home, 'backups/copy.db'), 'backend.sqlite');

        const copy = new Database(join(home, 'backups/copy.db'), { readonly: true });

        expect(copy.query('SELECT id FROM teams').all()).toEqual([{ id: 't1' }]);
        copy.close();
        chmodSync(home, 0o700);
        await expect(backupDatabase(home, join(home, 'other.db'), '../secret.db')).rejects.toThrow(
            'not a Clowdy database'
        );
    });
});
