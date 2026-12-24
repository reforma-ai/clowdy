import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { backupDatabase, checkBackendHealth, schemaVersion, waitBackendHealthy } from './ctl';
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
    const hostPackages = 'apt_package_installed() { :; }; git() { :; }; ssh() { :; }; curl() { :; }';
    const result = Bun.spawnSync(['sh', '-c', `. "${script}"; ${hostPackages}; ${body}`], {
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
    test('uses the PostgreSQL service configuration for backup and rollback despite the caller environment', () => {
        const settings = join(home, 'backend.env');
        const data = join(home, 'retained-backend');
        mkdirSync(data);
        const sqlite = new Database(join(data, 'backend.sqlite'));
        sqlite.exec('CREATE TABLE retained (id TEXT)');
        sqlite.close();
        writeFileSync(
            settings,
            `CLOWDY_BACKEND_DATA_DIR=${data}\nCLOWDY_BACKEND_POSTGRES_URL=postgresql://fixture@localhost/backend\n`,
            { mode: 0o600 }
        );
        const env = {
            CLOWDY_BACKEND_POSTGRES_URL: '',
            CLOWDY_SERVER_BACKEND_ENV_FILE: settings,
            CLOWDY_SERVER_DIR: join(home, 'server'),
        };

        const backup = sh('roles_set backend; cmd_backend backup "$HOME/snapshot.sqlite"', env);
        expect(backup.code).toBe(1);
        expect(backup.err).toContain('Use a PostgreSQL database backup');
        expect(existsSync(join(home, 'snapshot.sqlite'))).toBe(false);

        const rollback = sh('cmd_rollback --restore-backup', env);
        expect(rollback.code).toBe(1);
        expect(rollback.err).toContain('Use the PostgreSQL backend recovery procedure');
    });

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

/**
 * A host for upgrades and rollbacks of the backend: a user manager that keeps which services run in marker files, and a `ctl` whose databases
 * are text files `<schema>:<rows>`. Release 1.0.0 runs backend schema 9 and 2.0.0 schema 10; a backend opens its own schema, upgrades a schema 9
 * database to 10 at start as v10 does, and refuses anything else, as both do. `broken` names a release whose backend migrates and then does not
 * answer, `daemonBroken` one whose daemon does not answer.
 */
describe('upgrade and rollback with the backend role', () => {
    const serverDir = () => join(home, 'server');
    const backendData = () => join(home, 'backend');
    const daemonData = () => join(home, 'daemon');
    const database = () => join(backendData(), 'backend.sqlite');
    const backups = () => join(backendData(), 'backups');
    const listBackups = () => (existsSync(backups()) ? readdirSync(backups()).sort() : []);
    const ctlScript = join(import.meta.dir, 'ctl.ts');

    interface Host {
        roles?: string;
        broken?: string;
        daemonBroken?: string;
        prelude?: string;
    }

    const fakeHost = ({ broken = '', daemonBroken = '' }: Host) =>
        [
            'check_release_dir() { :; }; acquire_lock() { :; }; have_systemd() { :; }; write_unit() { return 1; }; write_backend_unit() { return 1; }',
            'service_active() { [ -f "$HOME/daemon.up" ]; }; service_wanted() { service_active; }; backend_active() { [ -f "$HOME/backend.up" ]; }',
            'sc() {',
            '  case "$*" in "is-active clowdy-backend.service") [ -f "$HOME/backend.up" ] && echo active || echo inactive; return ;; esac',
            '  [ ! -f "$HOME/stop.ignored" ] || [ "$*" != "stop clowdy-backend.service" ] || { echo "sc $*"; return 0; }',
            '  echo "sc $*"; case "$*" in',
            '  "stop clowdy-backend.service") rm -f "$HOME/backend.up" ;;',
            '  "start clowdy-backend.service" | "restart clowdy-backend.service") touch "$HOME/backend.up" ;;',
            '  "stop clowdy-daemon.service") rm -f "$HOME/daemon.up" ;;',
            '  "start clowdy-daemon.service" | "restart clowdy-daemon.service") touch "$HOME/daemon.up" ;;',
            'esac; }',
            'schema_of() { case $1 in 1.0.0) echo 9 ;; 2.0.0) echo 10 ;; esac; }',
            // The backend that `current` runs opens its database: its own schema, a schema 9 one upgraded to 10, nothing else.
            'backend_opens() {',
            '  local db="$CLOWDY_BACKEND_DATA_DIR/backend.sqlite" have want',
            '  have=$(cut -d: -f1 "$db"); want=$(schema_of "$(current_version)")',
            '  if [ "$have" = 9 ] && [ "$want" = 10 ]; then printf \'10:%s\' "$(cut -d: -f2- "$db")" >"$db"; have=10; fi',
            `  [ "$have" = "$want" ] && [ "$(current_version)" != "${broken}" ]`,
            '}',
            'ctl() { case $1 in',
            '  backup) [ ! -f "$HOME/backup.fails" ] && mkdir -p "$(dirname "$3")" && cp "$2/${5:-clowdy.db}" "$3" ;;',
            '  schema-version) cut -d: -f1 "$2/${4:-clowdy.db}" ;;',
            `  compare-versions) "${process.execPath}" "${ctlScript}" "$@" ;;`,
            '  backend-health) { [ -f "$HOME/backend.up" ] || [ -f "$HOME/backend.foreground" ]; } && printf \'pid=1\\n\' ;;',
            '  backend-wait) [ -f "$HOME/backend.up" ] && backend_opens && printf \'pid=2\\n\' ;;',
            '  health) [ -f "$HOME/daemon.up" ] && printf \'pid=1\\nactiveRuns=0\\n\' ;;',
            `  wait) [ -f "$HOME/daemon.up" ] && [ "$(current_version)" != "${daemonBroken}" ] && printf 'pid=2\\nprotocol=1\\nversion=%s\\n' "$(current_version)" ;;`,
            '  *) return 1 ;;',
            'esac; }',
        ].join('\n');

    const run = (body: string, host: Host = {}) =>
        sh([fakeHost(host), host.prelude ?? '', body].join('\n'), {
            CLOWDY_SERVER_DIR: serverDir(),
            CLOWDY_BACKEND_DATA_DIR: backendData(),
            CLOWDY_DATA_DIR: daemonData(),
        });

    /** Installs 1.0.0 with `roles`, both services running, a schema 9 backend database, and the 2.0.0 package unpacked beside it. */
    const install = (roles = 'backend') => {
        for (const dir of [
            join(serverDir(), 'releases/1.0.0/daemon'),
            join(home, 'pkg/daemon'),
            backendData(),
            daemonData(),
        ])
            mkdirSync(dir, { recursive: true });
        writeFileSync(join(serverDir(), 'releases/1.0.0/daemon/backend.js'), '');
        writeFileSync(join(home, 'pkg/daemon/backend.js'), '');
        writeFileSync(join(home, 'pkg/VERSION'), '2.0.0\n');
        writeFileSync(database(), '9:teams');
        writeFileSync(join(daemonData(), 'clowdy.db'), 'chats');
        writeFileSync(join(home, 'backend.up'), '');
        if (roles.includes('daemon')) writeFileSync(join(home, 'daemon.up'), '');
        run(`switch_current 1.0.0; roles_set '${roles}'`);
    };

    const upgrade = (host: Host = {}) => run(`upgrade_from_dir '${join(home, 'pkg')}' 0`, host);
    const current = () => sh('current_version', { CLOWDY_SERVER_DIR: serverDir() }).out.trim();
    const state = (key: string) => sh(`state_get ${key}`, { CLOWDY_SERVER_DIR: serverDir() }).out.trim();

    test('a backend-only host stops the backend, copies its database, records the copy and its schema, and never asks the daemon', () => {
        install();

        const result = upgrade();

        expect(result.code).toBe(0);
        expect(result.out.indexOf('sc stop clowdy-backend.service')).toBeLessThan(result.out.indexOf('backup:'));
        expect(result.out).toContain('backend:   healthy on 2.0.0');
        expect(result.err).toBe('');
        expect(current()).toBe('2.0.0');
        expect(readFileSync(database(), 'utf8')).toBe('10:teams');

        const [copy] = listBackups();

        expect(listBackups()).toEqual([expect.stringMatching(/^pre-upgrade-\d{8}T\d{6}Z-from-1\.0\.0\.db$/)]);
        expect(readFileSync(join(backups(), copy), 'utf8')).toBe('9:teams');
        expect([state('backend_backup'), state('backend_backup_from'), state('backend_schema')]).toEqual([
            join(backups(), copy),
            '1.0.0',
            '9',
        ]);
    });

    test('a backend that upgrades its database and then fails gets the copy back, keeps what it left, and the old release runs, exit 4', () => {
        install();

        const result = upgrade({ broken: '2.0.0' });

        expect(result.code).toBe(4);
        expect(result.out).toContain('schema 9 -> 10');
        expect(result.out).toContain('backend:   healthy again on 1.0.0');
        expect(current()).toBe('1.0.0');
        expect(existsSync(join(serverDir(), 'releases/2.0.0'))).toBe(false);
        expect(readFileSync(database(), 'utf8')).toBe('9:teams');

        const failed = listBackups().find(name => name.startsWith('failed-upgrade-'));

        expect(failed).toMatch(/^failed-upgrade-\d{8}T\d{6}Z-to-2\.0\.0\.db$/);
        expect(readFileSync(join(backups(), failed ?? ''), 'utf8')).toBe('10:teams');
        expect(state('backend_backup')).toBe('');
    });

    test('keeps both services on the old release when systemd cannot reload its units', () => {
        install('daemon,backend');

        const result = upgrade({
            prelude: [
                'write_unit() { return 0; }; write_backend_unit() { return 0; }',
                'sc() { case "$*" in',
                '"daemon-reload") return 1 ;;',
                '"is-active clowdy-backend.service") [ -f "$HOME/backend.up" ] && echo active || echo inactive ;;',
                '"stop clowdy-backend.service") rm -f "$HOME/backend.up" ;;',
                '"start clowdy-backend.service") touch "$HOME/backend.up" ;;',
                'esac; }',
            ].join('\n'),
        });

        expect({
            code: result.code,
            current: current(),
            previous: state('previous'),
            daemonRunning: existsSync(join(home, 'daemon.up')),
            backendRunning: existsSync(join(home, 'backend.up')),
            database: readFileSync(database(), 'utf8'),
        }).toEqual({
            code: 4,
            current: '1.0.0',
            previous: '',
            daemonRunning: true,
            backendRunning: true,
            database: '9:teams',
        });
    });

    test('a failed backend that left the schema as it was keeps its database, and nothing is put back', () => {
        install();
        // The new release cannot open the database at all, so it changes nothing.
        writeFileSync(database(), '8:teams');

        const result = upgrade({ prelude: 'schema_of() { echo 8; }', broken: '2.0.0' });

        expect(result.code).toBe(4);
        expect(readFileSync(database(), 'utf8')).toBe('8:teams');
        expect(listBackups().some(name => name.startsWith('failed-upgrade-'))).toBe(false);
    });

    test('a database that cannot be copied aside is never replaced: the old release stays down, exit 5', () => {
        install();

        // The copy before the upgrade succeeds; the copy of the database the failed release left, taken after going back, does not.
        const result = upgrade({
            broken: '2.0.0',
            prelude:
                'switch_current() { rm -f "$SERVER_DIR/current"; ln -s "releases/$1" "$SERVER_DIR/current"; [ "$1" != 1.0.0 ] || touch "$HOME/backup.fails"; }',
        });

        expect(result.code).toBe(5);
        expect(result.err).toContain('could not be copied aside, so it was not replaced');
        expect(result.err).toContain('the backend is not started again on 1.0.0');
        expect(existsSync(join(home, 'backend.up'))).toBe(false);
        expect(readFileSync(database(), 'utf8')).toBe('10:teams');
        expect(listBackups().some(name => name.startsWith('pre-upgrade-'))).toBe(true);
    });

    test('with both roles, a daemon that fails starts the stopped backend again on the old release, its database untouched, exit 4', () => {
        install('daemon,backend');

        const result = upgrade({ daemonBroken: '2.0.0' });

        expect(result.code).toBe(4);
        expect(result.out).toContain('backend:   healthy again on 1.0.0');
        expect(result.out).toContain('daemon:    healthy again as 1.0.0');
        expect(current()).toBe('1.0.0');
        expect(readFileSync(database(), 'utf8')).toBe('9:teams');
        expect(listBackups().some(name => name.startsWith('failed-upgrade-'))).toBe(false);
        expect(existsSync(join(home, 'backend.up'))).toBe(true);
    });

    test('with both roles, a successful upgrade copies both databases and records both copies', () => {
        install('daemon,backend');

        const result = upgrade();

        expect(result.code).toBe(0);
        expect(state('backup_from')).toBe('1.0.0');
        expect(state('backend_backup_from')).toBe('1.0.0');
        expect(readFileSync(state('backup'), 'utf8')).toBe('chats');
        expect(readFileSync(state('backend_backup'), 'utf8')).toBe('9:teams');
    });

    test('a backup that fails starts the stopped backend again and changes nothing', () => {
        install();
        writeFileSync(join(home, 'backup.fails'), '');

        const result = upgrade();

        expect(result.code).toBe(1);
        expect(result.err).toContain('the backend database could not be backed up, so nothing was changed');
        expect(result.out).toContain('sc start clowdy-backend.service');
        expect(existsSync(join(home, 'backend.up'))).toBe(true);
        expect(current()).toBe('1.0.0');
        expect(existsSync(join(serverDir(), 'releases/2.0.0'))).toBe(false);
    });

    test('a backup of an earlier attempt in the same second is kept, and the new one takes another name', () => {
        install();
        mkdirSync(backups(), { recursive: true });
        writeFileSync(join(backups(), 'pre-upgrade-20260101T000000Z-from-1.0.0.db'), 'earlier');

        const result = upgrade({ prelude: 'date() { echo 20260101T000000Z; }' });

        expect(result.code).toBe(0);
        expect(readFileSync(join(backups(), 'pre-upgrade-20260101T000000Z-from-1.0.0.db'), 'utf8')).toBe('earlier');
        expect(existsSync(join(backups(), 'pre-upgrade-20260101T000000Z-retry-00000001-from-1.0.0.db'))).toBe(true);
    });

    test('an older package is refused with the backend role, unless --force, which goes back when the backend refuses the database', () => {
        install();
        expect(upgrade().code).toBe(0);
        writeFileSync(join(home, 'pkg/VERSION'), '1.0.0\n');
        rmSync(join(serverDir(), 'releases/1.0.0'), { recursive: true });

        const refused = upgrade();

        expect(refused.code).toBe(1);
        expect(refused.err).toContain('1.0.0 is older than the installed 2.0.0');
        expect(refused.out).not.toContain('sc stop');
        expect(current()).toBe('2.0.0');

        const forced = run(`upgrade_from_dir '${join(home, 'pkg')}' 1`);

        expect(forced.code).toBe(4);
        expect(current()).toBe('2.0.0');
        expect(readFileSync(database(), 'utf8')).toBe('10:teams');
        expect(existsSync(join(home, 'backend.up'))).toBe(true);
    });

    test('rollback is refused when the newer release upgraded the backend database, and nothing changes', () => {
        install();
        expect(upgrade().code).toBe(0);

        const result = run('cmd_rollback');

        expect(result.code).toBe(1);
        expect(result.err).toContain('upgraded the backend database (schema 9 -> 10), and 1.0.0 cannot open it');
        expect(result.err).toContain('rollback --restore-backup');
        expect(result.out).not.toContain('sc stop');
        expect(current()).toBe('2.0.0');
        expect(readFileSync(database(), 'utf8')).toBe('10:teams');
    });

    test('rollback --restore-backup keeps the upgraded database aside, puts the copy back, and the old backend starts on it', () => {
        install();
        expect(upgrade().code).toBe(0);
        const copy = state('backend_backup');

        const result = run('cmd_rollback --restore-backup');

        expect(result.code).toBe(0);
        expect(result.out.indexOf('sc stop clowdy-backend.service')).toBeLessThan(result.out.indexOf('kept:'));
        expect(result.out).toContain('backend:   healthy on 1.0.0');
        expect(current()).toBe('1.0.0');
        expect(readFileSync(database(), 'utf8')).toBe('9:teams');
        expect(existsSync(copy)).toBe(true);

        const kept = listBackups().find(name => name.startsWith('before-rollback-'));

        expect(kept).toMatch(/^before-rollback-\d{8}T\d{6}Z-from-2\.0\.0\.db$/);
        expect(readFileSync(join(backups(), kept ?? ''), 'utf8')).toBe('10:teams');
        expect(state('backend_backup')).toBe('');
    });

    test('a backend that does not stop after a failed upgrade keeps its database and is not started again, exit 5', () => {
        install();

        // The stop before the copy works; once the backend has been restarted on the new release, stops are ignored.
        const result = upgrade({
            broken: '2.0.0',
            prelude:
                'sc_start() { [ "${2:-}" != clowdy-backend.service ] || [ "$1" != restart ] || touch "$HOME/stop.ignored"; sc "$1" "${2:-$UNIT}"; }',
        });

        expect(result.code).toBe(5);
        expect(result.err).toContain('did not stop, so its database is left as 2.0.0 made it');
        expect(result.err).toContain('the backend is not started again on 1.0.0');
        expect(readFileSync(database(), 'utf8')).toBe('10:teams');
        expect(listBackups().some(name => name.startsWith('failed-upgrade-'))).toBe(false);
    });

    test('rollback --restore-backup on both roles puts back the daemon database only when the backend schema did not move', () => {
        install('daemon,backend');
        expect(upgrade({ prelude: 'schema_of() { echo 9; }' }).code).toBe(0);
        writeFileSync(join(daemonData(), 'clowdy.db'), 'chats since');
        writeFileSync(database(), '9:teams since');

        const result = run('cmd_rollback --restore-backup', { prelude: 'schema_of() { echo 9; }' });

        expect(result.code).toBe(0);
        expect(result.out).toContain('it stays as it is');
        expect(current()).toBe('1.0.0');
        expect(readFileSync(join(daemonData(), 'clowdy.db'), 'utf8')).toBe('chats');
        expect(readFileSync(database(), 'utf8')).toBe('9:teams since');
    });

    test('rollback --restore-backup on a backend-only host whose schema did not move has nothing to put back', () => {
        install();
        expect(upgrade({ prelude: 'schema_of() { echo 9; }' }).code).toBe(0);

        const result = run('cmd_rollback --restore-backup', { prelude: 'schema_of() { echo 9; }' });

        expect(result.code).toBe(1);
        expect(result.err).toContain('nothing to put back');
        expect(current()).toBe('2.0.0');
    });

    test('rollback --restore-backup refuses a backend that runs outside the service', () => {
        install();
        expect(upgrade().code).toBe(0);
        rmSync(join(home, 'backend.up'));
        writeFileSync(join(home, 'backend.foreground'), '');

        const result = run('cmd_rollback --restore-backup');

        expect(result.code).toBe(1);
        expect(result.err).toContain('a backend runs outside the service');
        expect(readFileSync(database(), 'utf8')).toBe('10:teams');
        expect(current()).toBe('2.0.0');
    });

    test('rollback goes ahead when the backend schema did not move', () => {
        install();
        expect(upgrade().code).toBe(0);
        // A release pair with the same backend schema: 2.0.0 opened the database without changing it.
        writeFileSync(database(), '9:teams');
        sh('state_set backend_schema 9', { CLOWDY_SERVER_DIR: serverDir() });

        const result = run('cmd_rollback', { prelude: 'schema_of() { echo 9; }' });

        expect(result.code).toBe(0);
        expect(current()).toBe('1.0.0');
        expect(readFileSync(database(), 'utf8')).toBe('9:teams');
    });

    test('refuses a release without the backend, and leaves the current one in place', () => {
        mkdirSync(join(serverDir(), 'releases/1.0.0'), { recursive: true });
        mkdirSync(join(serverDir(), 'releases/2.0.0/daemon'), { recursive: true });
        writeFileSync(join(serverDir(), 'releases/2.0.0/daemon/backend.js'), '');

        const result = sh(
            [
                'check_release_dir() { :; }; acquire_lock() { :; }; have_systemd() { return 1; }; read_health() { return 1; }',
                'switch_current 2.0.0; state_set previous 1.0.0; roles_set backend',
                'cmd_rollback',
            ].join('\n'),
            { CLOWDY_SERVER_DIR: serverDir() }
        );

        expect(result.code).toBe(1);
        expect(result.err).toContain('1.0.0 has no backend role');
        expect(current()).toBe('2.0.0');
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

    test('reads the schema version of a database in WAL mode without changing it, and never makes a missing one', async () => {
        const db = new Database(join(home, 'backend.sqlite'));

        db.exec('PRAGMA journal_mode=WAL; PRAGMA user_version=9; CREATE TABLE teams (id TEXT)');

        expect(await schemaVersion(home, 'backend.sqlite')).toBe(9);
        db.close();
        expect(await schemaVersion(home, 'backend.sqlite')).toBe(9);
        rmSync(join(home, 'backend.sqlite'));
        await expect(schemaVersion(home, 'backend.sqlite')).rejects.toThrow('no database at');
        expect(existsSync(join(home, 'backend.sqlite'))).toBe(false);
        await expect(schemaVersion(home, '../secret.db')).rejects.toThrow('not a Clowdy database');
    });
});
