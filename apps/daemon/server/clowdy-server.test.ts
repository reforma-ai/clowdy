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
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const script = join(import.meta.dir, 'clowdy-server.sh');
const ubuntu = 'env_file_get() { if [ "$1" = ID ]; then echo ubuntu; fi; }';

let home: string;

beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'clowdy-sh-'));
});

afterEach(() => {
    rmSync(home, { recursive: true, force: true });
});

/** Sources the control script (nothing runs) in a `sh` with a throwaway home, runs `body`, and answers what it printed. */
function sh(body: string, env: Record<string, string> = {}): { out: string; err: string; code: number } {
    const hostPackages = 'apt_package_installed() { :; }; git() { :; }; ssh() { :; }; curl() { :; }';
    const result = Bun.spawnSync(['sh', '-c', `. "${script}"; ${hostPackages}; ${body}`], {
        env: {
            PATH: process.env.PATH ?? '',
            HOME: home,
            CLOWDY_SERVER_SOURCE_ONLY: '1',
            CLOWDY_SERVER_NO_LINGER_BOOTSTRAP: '1',
            ...env,
        },
    });

    return { out: result.stdout.toString(), err: result.stderr.toString(), code: result.exitCode };
}

describe('host packages', () => {
    const unprivileged = 'id() { if [ "$1" = -u ]; then echo 1000; else echo fixture; fi; }';

    test.each([
        ['daemon', 'ca-certificates libatomic1'],
        ['backend', 'ca-certificates'],
    ])('a fresh %s install asks APT for its missing packages', (role, packages) => {
        const pkg = join(home, 'package');
        const serverDir = join(home, 'server');
        mkdirSync(pkg);
        writeFileSync(join(pkg, 'VERSION'), '2.0.0\n');
        const result = sh(
            `RELEASE_DIR='${pkg}'; check_release_dir() { :; }; flock() { :; }; ${ubuntu}; ${unprivileged};
             apt_package_installed() { return 1; }
             sudo() { printf '%s\n' "$*" >>"$HOME/apt.log"; }
             cmd_install --roles ${role} --no-service`,
            { CLOWDY_SERVER_DIR: serverDir }
        );

        expect({ code: result.code, apt: readFileSync(join(home, 'apt.log'), 'utf8') }).toEqual({
            code: 0,
            apt: [
                '-n /usr/bin/apt-get update',
                `-n /usr/bin/apt-get install -y --no-install-recommends --no-remove ${packages}`,
                '',
            ].join('\n'),
        });
    });

    test.each([
        ['root', 0, 'daemon', true],
        ['a regular user', 1000, 'daemon', false],
        ['root', 0, 'backend', false],
    ])('a fresh install as %s (%i) of the %s: recommends a regular user: %p', (_, uid, role, warned) => {
        const pkg = join(home, 'package');
        mkdirSync(pkg);
        writeFileSync(join(pkg, 'VERSION'), '2.0.0\n');
        const result = sh(
            `RELEASE_DIR='${pkg}'; check_release_dir() { :; }; flock() { :; };
             id() { if [ "$1" = -u ]; then echo ${uid}; else echo fixture; fi; }
             cmd_install --roles ${role} --no-service`,
            { CLOWDY_SERVER_DIR: join(home, 'server') }
        );

        expect(result.code).toBe(0);
        expect(result.err.includes('a regular user with sudo rights is recommended')).toBe(warned);
    });

    test('missing package privileges leave a fresh install ready to retry', () => {
        const pkg = join(home, 'package');
        const serverDir = join(home, 'server');
        mkdirSync(pkg);
        writeFileSync(join(pkg, 'VERSION'), '2.0.0\n');
        const result = sh(
            `RELEASE_DIR='${pkg}'; check_release_dir() { :; }; flock() { :; }; ${ubuntu}; ${unprivileged};
             apt_package_installed() { [ "$1" != libatomic1 ]; }
             sudo() { return 1; }
             cmd_install --no-service`,
            { CLOWDY_SERVER_DIR: serverDir }
        );

        expect({ code: result.code, diagnostic: result.err.trim(), files: readdirSync(serverDir) }).toEqual({
            code: 6,
            diagnostic:
                'clowdy-server: install required packages with: sudo apt-get update && sudo apt-get install libatomic1',
            files: ['.lock'],
        });
    });
});

describe('first install guard', () => {
    test('first-only install accepts an empty installation', () => {
        const serverDir = join(home, 'server');
        const pkg = join(home, 'package');
        mkdirSync(pkg);
        writeFileSync(join(pkg, 'VERSION'), '2.0.0\n');
        const result = sh(
            `RELEASE_DIR='${pkg}'; ${ubuntu}; check_release_dir() { :; }; flock() { :; }; have_systemd() { :; }; sc() { if [ "$4" = LoadState ]; then echo not-found; else echo inactive; fi; }; run_apt() { return 1; }; cmd_install --fresh-only --no-service`,
            { CLOWDY_SERVER_DIR: serverDir }
        );
        expect(result.code).toBe(0);
        expect(sh('current_version', { CLOWDY_SERVER_DIR: serverDir }).out).toBe('2.0.0\n');
    });

    test('first-only install refuses an existing release without changing it', () => {
        const serverDir = join(home, 'server');
        const pkg = join(home, 'package');
        mkdirSync(join(serverDir, 'releases/1.0.0'), { recursive: true });
        mkdirSync(pkg);
        writeFileSync(join(pkg, 'VERSION'), '2.0.0\n');
        symlinkSync('releases/1.0.0', join(serverDir, 'current'));
        const result = sh(
            `RELEASE_DIR='${pkg}'; check_release_dir() { :; }; flock() { :; }; cmd_install --fresh-only --no-service`,
            { CLOWDY_SERVER_DIR: serverDir }
        );
        expect(result.code).not.toBe(0);
        expect(sh('current_version', { CLOWDY_SERVER_DIR: serverDir }).out).toBe('1.0.0\n');
        expect(readdirSync(join(serverDir, 'releases'))).toEqual(['1.0.0']);
    });

    test('first-only install refuses retained daemon data', () => {
        const serverDir = join(home, 'server');
        const data = join(home, 'data');
        const pkg = join(home, 'package');
        mkdirSync(data);
        mkdirSync(pkg);
        writeFileSync(join(data, 'clowdy.db'), 'saved history');
        writeFileSync(join(pkg, 'VERSION'), '2.0.0\n');
        const result = sh(
            `RELEASE_DIR='${pkg}'; check_release_dir() { :; }; flock() { :; }; cmd_install --fresh-only --no-service`,
            { CLOWDY_SERVER_DIR: serverDir, CLOWDY_DATA_DIR: data }
        );
        expect(result.code).not.toBe(0);
        expect(readFileSync(join(data, 'clowdy.db'), 'utf8')).toBe('saved history');
        expect(existsSync(join(serverDir, 'current'))).toBe(false);
    });

    test('first-only install rejects force before creating a lock', () => {
        const serverDir = join(home, 'server');
        const result = sh('check_release_dir() { :; }; cmd_install --fresh-only --force', {
            CLOWDY_SERVER_DIR: serverDir,
        });
        expect(result.code).not.toBe(0);
        expect(existsSync(serverDir)).toBe(false);
    });

    test('first-only install requires flock', () => {
        const serverDir = join(home, 'server');
        const result = sh('check_release_dir() { :; }; PATH=/nonexistent; cmd_install --fresh-only', {
            CLOWDY_SERVER_DIR: serverDir,
        });
        expect(result.code).not.toBe(0);
        expect(existsSync(serverDir)).toBe(false);
    });

    test('first-only install does not follow a lock link', () => {
        const serverDir = join(home, 'server');
        const retained = join(home, 'retained');
        mkdirSync(serverDir);
        writeFileSync(retained, 'saved');
        symlinkSync(retained, join(serverDir, '.lock'));
        const result = sh('check_release_dir() { :; }; flock() { :; }; cmd_install --fresh-only', {
            CLOWDY_SERVER_DIR: serverDir,
        });
        expect(result.code).not.toBe(0);
        expect(readFileSync(retained, 'utf8')).toBe('saved');
    });

    test('first-only install preserves lock contents when locking fails', () => {
        const serverDir = join(home, 'server');
        mkdirSync(serverDir);
        writeFileSync(join(serverDir, '.lock'), 'retained');
        const result = sh('check_release_dir() { :; }; flock() { return 1; }; cmd_install --fresh-only', {
            CLOWDY_SERVER_DIR: serverDir,
        });
        expect(result.code).not.toBe(0);
        expect(readFileSync(join(serverDir, '.lock'), 'utf8')).toBe('retained');
    });

    test.each([
        'server/releases/.staging-old/partial',
        '.local/bin/clowdy-server',
        '.config/clowdy/server.env',
        '.config/systemd/user/clowdy-daemon.service.new',
    ])('first-only install preserves partial state at %s', path => {
        const target = join(home, path);
        mkdirSync(join(target, '..'), { recursive: true });
        writeFileSync(target, 'retained');
        const result = sh('check_release_dir() { :; }; flock() { :; }; cmd_install --fresh-only', {
            CLOWDY_SERVER_DIR: join(home, 'server'),
        });
        expect(result.code).not.toBe(0);
        expect(readFileSync(target, 'utf8')).toBe('retained');
    });

    test('first-only install preserves an existing empty data directory and its permissions', () => {
        const data = join(home, 'data');
        mkdirSync(data, { mode: 0o755 });
        chmodSync(data, 0o755);
        const result = sh('check_release_dir() { :; }; flock() { :; }; cmd_install --fresh-only', {
            CLOWDY_SERVER_DIR: join(home, 'server'),
            CLOWDY_DATA_DIR: data,
        });
        expect(result.code).not.toBe(0);
        expect(statSync(data).mode & 0o777).toBe(0o755);
    });

    test('first-only install preserves a dangling service enablement link', () => {
        const dir = join(home, '.config/systemd/user/default.target.wants');
        mkdirSync(dir, { recursive: true });
        symlinkSync('../clowdy-daemon.service', join(dir, 'clowdy-daemon.service'));
        const result = sh('check_release_dir() { :; }; flock() { :; }; cmd_install --fresh-only', {
            CLOWDY_SERVER_DIR: join(home, 'server'),
        });
        expect(result.code).not.toBe(0);
        expect(readdirSync(dir)).toEqual(['clowdy-daemon.service']);
    });
});

describe('versions', () => {
    test('update-only rejects missing, unknown and newer installations and leaves an equal version alone', () => {
        const server = join(home, 'server');
        const pkg = join(home, 'package');
        mkdirSync(pkg);
        writeFileSync(join(pkg, 'VERSION'), '2.0.0\n');
        const command = `RELEASE_DIR='${pkg}'; check_release_dir() { :; }; flock() { :; }; ctl() { '${process.execPath}' '${join(import.meta.dir, 'ctl.ts')}' "$@"; }; cmd_install --update-only`;
        expect(sh(command, { CLOWDY_SERVER_DIR: server }).code).not.toBe(0);
        mkdirSync(join(server, 'releases', '3.0.0'), { recursive: true });
        writeFileSync(join(server, 'releases', '3.0.0', 'VERSION'), '3.0.0\n');
        symlinkSync('releases/3.0.0', join(server, 'current'));
        expect(sh(command, { CLOWDY_SERVER_DIR: server }).code).not.toBe(0);
        writeFileSync(join(server, 'releases', '3.0.0', 'VERSION'), 'unknown\n');
        expect(sh(command, { CLOWDY_SERVER_DIR: server }).code).not.toBe(0);
        rmSync(join(server, 'current'));
        mkdirSync(join(server, 'releases', '2.0.0'));
        writeFileSync(join(server, 'releases', '2.0.0', 'VERSION'), '2.0.0\n');
        symlinkSync('releases/2.0.0', join(server, 'current'));
        expect(sh(command, { CLOWDY_SERVER_DIR: server }).code).toBe(0);
    });

    test('upgrade checks refuse active and unknown health even with force', () => {
        expect(sh("read_health() { HEALTH='activeRuns=1'; }; refuse_active_runs 1 upgrade").code).toBe(3);
        expect(sh('read_health() { return 1; }; refuse_active_runs 1 upgrade').code).not.toBe(0);
        expect(sh("read_health() { HEALTH='activeRuns=0'; }; refuse_active_runs 0 upgrade").code).toBe(0);
    });

    test('a run started during preparation refuses the update before switching releases', () => {
        const server = join(home, 'server');
        const pkg = join(home, 'package');
        mkdirSync(join(server, 'releases', '1'), { recursive: true });
        mkdirSync(pkg);
        writeFileSync(join(pkg, 'VERSION'), '2\n');
        symlinkSync('releases/1', join(server, 'current'));
        const result = sh(
            `check_release_dir() { :; }; place_release() { PLACED=0; }; service_active() { :; }; count=0; read_health() { count=$((count + 1)); if [ "$count" -ge 3 ]; then HEALTH='activeRuns=1'; else HEALTH='activeRuns=0'; fi; }; upgrade_from_dir '${pkg}' 0`,
            { CLOWDY_SERVER_DIR: server }
        );
        expect(result.code).toBe(3);
        expect(sh('current_version', { CLOWDY_SERVER_DIR: server }).out.trim()).toBe('1');
        expect(existsSync(join(server, 'state'))).toBe(false);
    });

    test('a retry in the same second keeps the refused update backup and makes a new one', () => {
        const server = join(home, 'server');
        const data = join(home, 'data');
        const pkg = join(home, 'package');
        mkdirSync(join(server, 'releases', '1'), { recursive: true });
        mkdirSync(join(data, 'backups'), { recursive: true });
        mkdirSync(pkg);
        writeFileSync(join(data, 'clowdy.db'), 'database');
        writeFileSync(join(data, 'backups', 'pre-upgrade-20261130T020104Z-from-1.db'), 'earlier backup');
        writeFileSync(join(pkg, 'VERSION'), '2\n');
        symlinkSync('releases/1', join(server, 'current'));
        const result = sh(
            `check_release_dir() { :; }; place_release() { PLACED=0; }; read_health() { HEALTH='activeRuns=0'; }; service_active() { return 1; }; have_systemd() { return 1; }; date() { echo 20261130T020104Z; }; ctl() { cp "$2/clowdy.db" "$3"; }; upgrade_from_dir '${pkg}' 0`,
            { CLOWDY_SERVER_DIR: server, CLOWDY_DATA_DIR: data }
        );
        expect(result.code).toBe(0);
        expect(readFileSync(join(data, 'backups', 'pre-upgrade-20261130T020104Z-from-1.db'), 'utf8')).toBe(
            'earlier backup'
        );
        expect(
            readFileSync(join(data, 'backups', 'pre-upgrade-20261130T020104Z-retry-00000001-from-1.db'), 'utf8')
        ).toBe('database');
        expect(sh('current_version', { CLOWDY_SERVER_DIR: server }).out.trim()).toBe('2');
    });
    test('are limited to what a folder name can hold', () => {
        expect(sh('valid_version 1.0.0-rc.1+b2').code).toBe(0);
        expect(sh('valid_version ../x').code).not.toBe(0);
        expect(sh('valid_version -x').code).not.toBe(0);
        expect(sh("valid_version 'a b'").code).not.toBe(0);
        expect(sh("valid_version ''").code).not.toBe(0);
    });
});

describe('the settings file and the data folder', () => {
    const envFile = () => join(home, '.config/clowdy/server.env');
    const write = (text: string) => {
        mkdirSync(join(home, '.config/clowdy'), { recursive: true });
        writeFileSync(envFile(), text);
    };

    test('the data folder is the daemon`s default, unless the environment or the settings file say another', () => {
        expect(sh('data_dir').out).toBe(`${home}/.local/share/clowdy/daemon`);

        write('# a comment\nCLOWDY_DATA_DIR=/srv/data\n');
        expect(sh('data_dir').out).toBe('/srv/data');

        // The service never sees the shell's environment, only the file, so the file wins and the shell fills in what the file leaves out.
        expect(sh('data_dir', { CLOWDY_DATA_DIR: '/from/env' }).out).toBe('/srv/data');

        write('# nothing here\n');
        expect(sh('data_dir', { CLOWDY_DATA_DIR: '/from/env' }).out).toBe('/from/env');
    });

    test('reads quotes, skips comments, and lets the last assignment win, as systemd does', () => {
        write('# CLOWDY_DATA_DIR=/commented\nCLOWDY_DATA_DIR="/with space"\nOTHER=1\nCLOWDY_DATA_DIR=\'/last one\'\n');

        expect(sh('env_file_get CLOWDY_DATA_DIR').out).toBe('/last one');
        expect(sh('env_file_get OTHER').out).toBe('1');
        expect(sh('env_file_get MISSING').out).toBe('');
    });

    test('exports the variables for a daemon that runs in the foreground, and ignores lines that are not assignments', () => {
        write('CLOWDY_ENGINE=claude\nnot an assignment\n1BAD=x\nWITH_SPACES="a b c"\n');

        expect(sh('load_env_file; echo "$CLOWDY_ENGINE|$WITH_SPACES"').out).toBe('claude|a b c\n');
    });
});

describe('state, releases and backups', () => {
    const serverDir = () => join(home, 'server');
    const env = () => ({ CLOWDY_SERVER_DIR: serverDir() });

    test('keeps the last upgrade`s previous release and backup, one key at a time', () => {
        expect(sh('state_get previous', env()).out).toBe('');

        sh('state_set previous 1.0.0; state_set backup /b/x.db; state_set previous 1.1.0', env());
        expect(sh('state_get previous', env()).out).toBe('1.1.0\n');
        expect(sh('state_get backup', env()).out).toBe('/b/x.db\n');

        sh('state_clear backup', env());
        expect(readFileSync(join(serverDir(), 'state'), 'utf8')).toBe('previous=1.1.0\n');
    });

    test('points `current` at a release in one step, and names it back', () => {
        mkdirSync(join(serverDir(), 'releases/1.0.0'), { recursive: true });
        mkdirSync(join(serverDir(), 'releases/1.1.0'), { recursive: true });

        expect(sh('switch_current 1.0.0; current_version', env()).out).toBe('1.0.0\n');
        expect(sh('switch_current 1.1.0; current_version; readlink "$SERVER_DIR/current"', env()).out).toBe(
            '1.1.0\nreleases/1.1.0\n'
        );
    });

    test('prunes releases to the current and the previous one, and the half-copied ones', () => {
        for (const name of ['1.0.0', '1.1.0', '1.2.0', '.staging-1.3.0-99'])
            mkdirSync(join(serverDir(), 'releases', name), { recursive: true });

        const result = sh(
            'switch_current 1.2.0; state_set previous 1.1.0; prune_releases; ls -A "$SERVER_DIR/releases" | tr "\\n" " "',
            env()
        );

        expect(result.out).toBe('1.1.0 1.2.0 ');
    });

    test('keeps the two newest pre-upgrade backups and the one a restore needs, and never deletes a backup the person made', () => {
        const data = join(home, 'data');

        mkdirSync(join(data, 'backups'), { recursive: true });

        for (const name of [
            'pre-upgrade-20261101T000000Z-from-1.db',
            'pre-upgrade-20261102T000000Z-from-2.db',
            'pre-upgrade-20261103T000000Z-from-3.db',
            'pre-upgrade-20261104T000000Z-from-4.db',
            'manual-1.0-20261001T000000Z.db',
        ])
            writeFileSync(join(data, 'backups', name), 'db');

        const kept = `${data}/backups/pre-upgrade-20261102T000000Z-from-2.db`;

        sh(`state_set backup ${kept}; prune_backups ${data}`, env());

        expect(sh(`ls "${data}/backups" | tr "\\n" " "`).out).toBe(
            'manual-1.0-20261001T000000Z.db pre-upgrade-20261102T000000Z-from-2.db pre-upgrade-20261103T000000Z-from-3.db pre-upgrade-20261104T000000Z-from-4.db '
        );
    });
});

describe('rollback and the database copy of the last upgrade', () => {
    const serverDir = () => join(home, 'server');
    const data = () => join(home, 'data');
    const copy = () => join(data(), 'backups', 'pre-upgrade-20261101T000000Z-from-1.0.0.db');

    /**
     * What `upgrade` from 1.0.0 to 2.0.0 left (`copy()` of the database, taken under 1.0.0), with `current` and `previous` as the test says, on a host
     * with no systemd and no daemon, where the lock and the release checks are of no interest. Runs `rollback <args>` and reports the state after it.
     */
    const rollback = (args: string, current: string, previous: string, from = '1.0.0') => {
        for (const version of ['1.0.0', '2.0.0', '3.0.0'])
            mkdirSync(join(serverDir(), 'releases', version), { recursive: true });

        mkdirSync(join(data(), 'backups'), { recursive: true });
        writeFileSync(join(data(), 'clowdy.db'), 'database now');
        writeFileSync(copy(), 'database before');

        const result = sh(
            [
                'have_systemd() { return 1; }; acquire_lock() { :; }; check_release_dir() { :; }; refuse_active_runs() { :; }; read_health() { return 1; }',
                'ctl() { [ "$1" != backup ] || cp "$2/clowdy.db" "$3"; }',
                `switch_current ${current}; state_set previous ${previous}; state_set backup '${copy()}'; state_set backup_from ${from}`,
                `cmd_rollback ${args}`,
                'echo "current=$(current_version) previous=$(state_get previous) backup=$(state_get backup) from=$(state_get backup_from)"',
                `echo "database=$(cat '${data()}/clowdy.db')"`,
            ].join('\n'),
            { CLOWDY_SERVER_DIR: serverDir(), CLOWDY_DATA_DIR: data() }
        );

        return { ...result, state: result.out.trim().split('\n').slice(-2) };
    };

    test('keeps the copy after a plain rollback, so the way back is still there when the older release cannot open the database', () => {
        expect(rollback('', '2.0.0', '1.0.0').state).toEqual([
            `current=1.0.0 previous=2.0.0 backup=${copy()} from=1.0.0`,
            'database=database now',
        ]);
    });

    test('puts the copy back under the release it belongs to when that one is running already', () => {
        const result = rollback('--restore-backup', '1.0.0', '2.0.0');

        expect(result.state).toEqual(['current=1.0.0 previous=2.0.0 backup= from=', 'database=database before']);
        expect(readdirSync(join(data(), 'backups')).some(name => name.startsWith('before-rollback-'))).toBe(true);
    });

    test('goes back to the previous release and puts the copy back in one command', () => {
        expect(rollback('--restore-backup', '2.0.0', '1.0.0').state).toEqual([
            'current=1.0.0 previous=2.0.0 backup= from=',
            'database=database before',
        ]);
    });

    test('refuses a copy that belongs to neither the running release nor the previous one', () => {
        const result = rollback('--restore-backup', '3.0.0', '2.0.0');

        expect(result.code).not.toBe(0);
        expect(result.err).toContain('was taken under 1.0.0');
        expect(readFileSync(join(data(), 'clowdy.db'), 'utf8')).toBe('database now');
    });
});

describe('uninstall', () => {
    const serverDir = () => join(home, 'server');
    const data = () => join(home, 'data');
    const noSystemd = 'have_systemd() { return 1; }; acquire_lock() { :; }';

    const installed = () => {
        mkdirSync(join(serverDir(), 'releases/1.0.0'), { recursive: true });
        mkdirSync(data(), { recursive: true });
        writeFileSync(join(data(), 'clowdy.db'), 'chats');
    };

    test('removes the releases and keeps the data', () => {
        installed();

        const result = sh(`${noSystemd}; cmd_uninstall`, { CLOWDY_SERVER_DIR: serverDir(), CLOWDY_DATA_DIR: data() });

        expect(result.code).toBe(0);
        expect(existsSync(serverDir())).toBe(false);
        expect(readFileSync(join(data(), 'clowdy.db'), 'utf8')).toBe('chats');
    });

    test('does not remove a folder that is not a server install, whatever CLOWDY_SERVER_DIR says', () => {
        mkdirSync(join(home, 'precious'), { recursive: true });
        writeFileSync(join(home, 'precious/file.txt'), 'mine');

        const result = sh(`${noSystemd}; cmd_uninstall`, { CLOWDY_SERVER_DIR: join(home, 'precious') });

        expect(result.code).not.toBe(0);
        expect(result.err).toContain('not a Clowdy server folder');
        expect(readFileSync(join(home, 'precious/file.txt'), 'utf8')).toBe('mine');
    });

    test('does not remove a folder that holds the home folder or the data, unless the data is purged with it', () => {
        installed();

        // A server folder that is above the home folder (a path that was mistyped, say): the one place a wrong rm -rf would cost the person everything.
        mkdirSync(join(home, 'outer/releases'), { recursive: true });
        mkdirSync(join(home, 'outer/inner'), { recursive: true });

        const parent = sh(`${noSystemd}; cmd_uninstall`, {
            HOME: join(home, 'outer/inner'),
            CLOWDY_SERVER_DIR: join(home, 'outer'),
        });

        expect(parent.code).not.toBe(0);
        expect(parent.err).toContain('home folder is inside it');
        expect(existsSync(join(home, 'outer/inner'))).toBe(true);

        mkdirSync(join(serverDir(), 'data'), { recursive: true });
        writeFileSync(join(serverDir(), 'data/clowdy.db'), 'chats');

        const inside = sh(`${noSystemd}; cmd_uninstall`, {
            CLOWDY_SERVER_DIR: serverDir(),
            CLOWDY_DATA_DIR: join(serverDir(), 'data'),
        });

        expect(inside.code).not.toBe(0);
        expect(inside.err).toContain('is inside');
        expect(readFileSync(join(serverDir(), 'data/clowdy.db'), 'utf8')).toBe('chats');
    });
});

describe('closing the data folder', () => {
    test('makes it private, wherever the settings file moved it, and leaves the home folder and the root alone', () => {
        const data = join(home, 'moved');

        mkdirSync(data, { mode: 0o755 });
        chmodSync(data, 0o755);
        mkdirSync(join(home, '.config/clowdy'), { recursive: true });
        writeFileSync(join(home, '.config/clowdy/server.env'), `CLOWDY_DATA_DIR=${data}\n`);

        chmodSync(join(home, '.config/clowdy'), 0o700);
        chmodSync(join(home, '.config/clowdy/server.env'), 0o600);
        expect(sh('cmd_prepare_data').code).toBe(0);
        expect(statSync(data).mode & 0o777).toBe(0o700);

        chmodSync(join(home, '.config/clowdy/server.env'), 0o644);
        expect(sh('cmd_prepare_data').code).not.toBe(0);
        chmodSync(join(home, '.config/clowdy/server.env'), 0o600);
        expect(sh('chmod() { return 1; }; cmd_prepare_data').code).not.toBe(0);
        chmodSync(home, 0o755);
        writeFileSync(join(home, '.config/clowdy/server.env'), `CLOWDY_DATA_DIR=${home}\n`);
        expect(sh('cmd_prepare_data').code).not.toBe(0);
        expect(statSync(home).mode & 0o777).toBe(0o755);
    });
});

describe('placing a release', () => {
    const serverDir = () => join(home, 'server');
    const env = () => ({ CLOWDY_SERVER_DIR: serverDir() });

    const makePackage = (name: string) => {
        const dir = join(home, name);

        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'VERSION'), '1.0.0\n');

        return dir;
    };

    test('copies the package once, and says whether it made the release or found it', () => {
        const pkg = makePackage('pkg');

        expect(sh(`place_release '${pkg}' 1.0.0; echo $PLACED`, env()).out).toBe('1\n');
        expect(readFileSync(join(serverDir(), 'releases/1.0.0/VERSION'), 'utf8')).toBe('1.0.0\n');

        const again = sh(`place_release '${pkg}' 1.0.0; echo $PLACED`, env());

        expect(again.out).toBe('release 1.0.0 is installed already, keeping it\n0\n');
    });

    test('leaves no half-copied folder when the copy fails, and says why', () => {
        const pkg = makePackage('pkg');
        const result = sh(`cp() { mkdir -p "$2"; return 1; }; place_release '${pkg}' 1.0.0`, env());

        expect(result.code).not.toBe(0);
        expect(result.err).toContain('disk full');
        expect(readdirSync(join(serverDir(), 'releases'))).toEqual([]);
    });

    test('removes the folder an upgrade unpacked, when the command stops', () => {
        mkdirSync(join(serverDir(), 'releases/.staging-unpack-x/pkg'), { recursive: true });

        sh('STAGING="$SERVER_DIR/releases/.staging-unpack-x"; cleanup', env());

        expect(readdirSync(join(serverDir(), 'releases'))).toEqual([]);
    });
});

describe.skipIf(Bun.which('flock') === null)('one command at a time', () => {
    test('refuses a second command while the first runs and retains unfinished files', async () => {
        const serverDir = join(home, 'server');

        mkdirSync(join(serverDir, 'releases/.staging-1.0.0-99'), { recursive: true });

        const first = Bun.spawn(['sh', '-c', `. "${script}"; acquire_lock; echo locked; exec sleep 5`], {
            env: {
                PATH: process.env.PATH ?? '',
                HOME: home,
                CLOWDY_SERVER_SOURCE_ONLY: '1',
                CLOWDY_SERVER_DIR: serverDir,
            },
            stdout: 'pipe',
        });
        const reader = first.stdout.getReader();

        expect(new TextDecoder().decode((await reader.read()).value)).toBe('locked\n');
        expect(readdirSync(join(serverDir, 'releases'))).toEqual(['.staging-1.0.0-99']);

        mkdirSync(join(serverDir, 'releases/.staging-1.0.0-77'));

        const second = sh('acquire_lock; echo got it', { CLOWDY_SERVER_DIR: serverDir });

        expect(second.code).not.toBe(0);
        expect(second.err).toContain('another clowdy-server command');
        expect(readdirSync(join(serverDir, 'releases')).sort()).toEqual(['.staging-1.0.0-77', '.staging-1.0.0-99']);

        first.kill();
        await first.exited;

        expect(sh('acquire_lock; echo got it', { CLOWDY_SERVER_DIR: serverDir }).out).toBe('got it\n');
    });
});

describe.skipIf(Bun.which('sha256sum') === null)('the checksum of a package', () => {
    test('is read from standard input, so a name with a colon or a dash is just a name', () => {
        const dir = join(home, 'dl:odd');

        mkdirSync(dir);
        writeFileSync(join(dir, '-odd:name.tar.gz'), 'package');

        const sum = Bun.spawnSync(['sha256sum'], { stdin: Buffer.from('package') })
            .stdout.toString()
            .split(' ')[0];
        const ok = sh(`verify_checksum '${join(dir, '-odd:name.tar.gz')}' ${sum}`);
        const bad = sh(`verify_checksum '${join(dir, '-odd:name.tar.gz')}' ${'0'.repeat(64)}`);

        expect(sh(`verify_checksum '${join(dir, '-odd:name.tar.gz')}' ''`).code).not.toBe(0);
        expect(sh(`verify_checksum '${join(dir, '-odd:name.tar.gz')}' '' 1`).code).toBe(0);
        expect(sh(`chmod() { return 1; }; secure_data_dir`).code).not.toBe(0);
        expect(ok.out).toBe('checksum:  verified\n');
        expect(bad.code).not.toBe(0);
        expect(bad.err).toContain('checksum mismatch');
    });
});

describe('pruning in a folder with a space in its path', () => {
    test('keeps the two newest pre-upgrade backups and the one a restore needs, wherever the data folder is', () => {
        const data = join(home, 'my data');

        mkdirSync(join(data, 'backups'), { recursive: true });

        for (const day of ['01', '02', '03', '04'])
            writeFileSync(join(data, 'backups', `pre-upgrade-202611${day}T000000Z-from-${day}.db`), 'db');

        const kept = `${data}/backups/pre-upgrade-20261101T000000Z-from-01.db`;

        sh(`state_set backup '${kept}'; prune_backups '${data}'`, { CLOWDY_SERVER_DIR: join(home, 'server') });

        expect(sh(`ls "${data}/backups" | tr "\\n" " "`).out).toBe(
            'pre-upgrade-20261101T000000Z-from-01.db pre-upgrade-20261103T000000Z-from-03.db pre-upgrade-20261104T000000Z-from-04.db '
        );
    });
});

describe('the machine', () => {
    test('names the architecture as the packages do', () => {
        expect(['x64', 'arm64']).toContain(sh('host_arch').out.trim());
    });

    test('documents unified pair command and forwards pair and remote to machine CLI', () => {
        expect(sh('cmd_help').out).toContain('pair [--code <code>]');
        expect(sh('cmd_help').out).toContain('remote [--url <url>]');
        const paired = sh('cmd_machine() { printf "%s\\n" "$*"; }; cmd_pair --code=ABCD');
        expect(paired.code).toBe(0);
        expect(paired.out.trim()).toBe('pair --code=ABCD');
        const called = sh('cmd_machine() { printf "%s\\n" "$*"; }; cmd_remote --name box');
        expect(called.code).toBe(0);
        expect(called.out.trim()).toBe('remote --name box');
    });
});

test.each(['direct-enable', 'direct-disable', 'token-rotate', 'token-show'])(
    'retired %s command leaves saved settings and credentials untouched',
    command => {
        const settings = join(home, '.config/clowdy/server.env');
        mkdirSync(join(home, '.config/clowdy'), { recursive: true });
        const saved = 'CLOWDY_DIRECT_HOST=192.0.2.1\nCLOWDY_DIRECT_PORT=4321\nCLOWDY_TOKEN=legacy-token\n';
        writeFileSync(settings, saved);
        const result = sh(`main ${command}`);
        expect(result.code).not.toBe(0);
        expect(result.out).not.toContain('legacy-token');
        expect(result.err).not.toContain('legacy-token');
        expect(readFileSync(settings, 'utf8')).toBe(saved);
    }
);

describe('systemd linger bootstrap', () => {
    test('enables linger, exports user bus env, and succeeds when systemd PID 1 is running', () => {
        const bin = join(home, 'bin');
        const systemdRun = join(home, 'run-systemd');
        const runtimeBase = join(home, 'run-user');
        const uid = process.getuid ? String(process.getuid()) : '0';
        const userRuntime = join(runtimeBase, uid);
        const busPath = join(userRuntime, 'bus');
        mkdirSync(bin, { recursive: true });
        mkdirSync(systemdRun, { recursive: true });
        mkdirSync(userRuntime, { recursive: true });

        const server = Bun.listen({
            unix: busPath,
            socket: { data() {} },
        });
        try {
            writeFileSync(join(bin, 'loginctl'), `#!/bin/sh\necho "loginctl $*" >> "$HOME/calls.log"\nexit 0\n`, {
                mode: 0o755,
            });
            writeFileSync(
                join(bin, 'systemctl'),
                `#!/bin/sh
if [ "\${DBUS_SESSION_BUS_ADDRESS:-}" = "unix:path=${busPath}" ] && [ "\${XDG_RUNTIME_DIR:-}" = "${userRuntime}" ]; then
    exit 0
fi
exit 1
`,
                { mode: 0o755 }
            );

            const result = sh(
                'unset XDG_RUNTIME_DIR DBUS_SESSION_BUS_ADDRESS; have_systemd && echo "ok|$XDG_RUNTIME_DIR|$DBUS_SESSION_BUS_ADDRESS"',
                {
                    PATH: `${bin}:${process.env.PATH ?? ''}`,
                    CLOWDY_SERVER_NO_LINGER_BOOTSTRAP: '0',
                    CLOWDY_SERVER_SYSTEMD_RUN_DIR: systemdRun,
                    CLOWDY_SERVER_RUNTIME_BASE: runtimeBase,
                }
            );
            expect(result.code).toBe(0);
            expect(result.out.trim()).toBe(`ok|${userRuntime}|unix:path=${busPath}`);
            expect(readFileSync(join(home, 'calls.log'), 'utf8')).toContain('loginctl enable-linger ');
        } finally {
            server.stop(true);
        }
    });

    test('skips linger bootstrap when CLOWDY_SERVER_NO_LINGER_BOOTSTRAP=1 or systemd is not PID 1', () => {
        const bin = join(home, 'bin');
        const systemdRun = join(home, 'run-systemd');
        mkdirSync(bin, { recursive: true });
        mkdirSync(systemdRun, { recursive: true });
        writeFileSync(join(bin, 'loginctl'), `#!/bin/sh\necho called >> "$HOME/calls.log"\n`, { mode: 0o755 });
        writeFileSync(join(bin, 'systemctl'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

        const skipped = sh('have_systemd', {
            PATH: `${bin}:${process.env.PATH ?? ''}`,
            CLOWDY_SERVER_NO_LINGER_BOOTSTRAP: '1',
            CLOWDY_SERVER_SYSTEMD_RUN_DIR: systemdRun,
        });
        expect(skipped.code).toBe(1);
        expect(existsSync(join(home, 'calls.log'))).toBe(false);

        const noPid1 = sh('have_systemd', {
            PATH: `${bin}:${process.env.PATH ?? ''}`,
            CLOWDY_SERVER_NO_LINGER_BOOTSTRAP: '0',
            CLOWDY_SERVER_SYSTEMD_RUN_DIR: join(home, 'missing-systemd'),
        });
        expect(noPid1.code).toBe(1);
        expect(existsSync(join(home, 'calls.log'))).toBe(false);
    });
});

describe('background fallback without systemd', () => {
    const serverDir = () => join(home, 'server');
    const dataDir = () => join(home, 'data');
    const backendDataDir = () => join(home, 'backend-data');

    function makeFakeRelease(dir: string, version: string, failStart = false) {
        mkdirSync(join(dir, 'bun'), { recursive: true });
        mkdirSync(join(dir, 'daemon'), { recursive: true });
        mkdirSync(join(dir, 'lib'), { recursive: true });
        mkdirSync(join(dir, 'bin'), { recursive: true });
        writeFileSync(join(dir, 'VERSION'), `${version}\n`);
        writeFileSync(join(dir, 'lib/ctl.js'), '');
        writeFileSync(join(dir, 'daemon/main.js'), `daemon-${version}\n`);
        writeFileSync(join(dir, 'daemon/backend.js'), `backend-${version}\n`);
        // Fake `bun` that writes a pid/version marker and exits immediately on SIGTERM (unless failStart=true).
        const bunScript = failStart
            ? '#!/bin/sh\necho "failed to boot" >&2\nexit 1\n'
            : `#!/bin/sh
kind="$1"
case "$kind" in
*/daemon/main.js)
    echo "daemon ${version} started pid=$$"
    printf 'pid=%s\\nversion=%s\\n' "$$" "${version}" > "$CLOWDY_DATA_DIR/fake-daemon.state"
    trap 'rm -f "$CLOWDY_DATA_DIR/fake-daemon.state"; kill "$child" 2>/dev/null || true; exit 0' TERM INT
    sleep 30 &
    child=$!
    wait "$child"
    ;;
*/daemon/backend.js)
    echo "backend ${version} started pid=$$"
    printf 'pid=%s\\nversion=%s\\n' "$$" "${version}" > "$CLOWDY_BACKEND_DATA_DIR/fake-backend.state"
    trap 'rm -f "$CLOWDY_BACKEND_DATA_DIR/fake-backend.state"; kill "$child" 2>/dev/null || true; exit 0' TERM INT
    sleep 30 &
    child=$!
    wait "$child"
    ;;
*)
    exit 0
    ;;
esac
`;
        writeFileSync(join(dir, 'bun/bun'), bunScript, { mode: 0o755 });
    }

    const fakeHealthStubs = `
have_systemd() { return 1; }
check_release_dir() { :; }
${Bun.which('flock') === null ? 'flock() { :; }' : ''}
HEALTH_WAIT=1
STOP_WAIT=2
read_health() {
    local f="$(data_dir)/fake-daemon.state" pid ver
    [ -f "$f" ] || { HEALTH=; return 1; }
    pid=$(sed -n 's/^pid=//p' "$f")
    ver=$(sed -n 's/^version=//p' "$f")
    [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null || { HEALTH=; return 1; }
    HEALTH=$(printf 'pid=%s\\nport=41234\\nprotocol=1\\nversion=%s\\nstarted=2026-01-01T00:00:00Z\\nactiveRuns=%s\\n' "$pid" "$ver" "\${FAKE_ACTIVE_RUNS:-0}")
}
wait_healthy() {
    local limit="\${1:-1}" want_ver="\${2:-}" not_pid="\${3:-}" i=0 max_ticks
    max_ticks=$((limit * 10))
    while :; do
        if read_health; then
            if { [ -z "$want_ver" ] || [ "$(health_value version)" = "$want_ver" ]; } &&
               { [ -z "$not_pid" ] || [ "$(health_value pid)" != "$not_pid" ]; }; then
                return 0
            fi
        fi
        [ "$i" -lt "$max_ticks" ] || return 1
        sleep 0.1
        i=$((i + 1))
    done
}
describe_wait_failure() { echo 'not running'; }
read_backend_health() {
    local f="$(backend_data_dir)/fake-backend.state" pid
    [ -f "$f" ] || { BACKEND_HEALTH=; return 1; }
    pid=$(sed -n 's/^pid=//p' "$f")
    [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null || { BACKEND_HEALTH=; return 1; }
    BACKEND_HEALTH=$(printf 'pid=%s\\nport=41235\\nurl=http://127.0.0.1:41235\\nbackendId=bk_1\\n' "$pid")
}
wait_backend_healthy() {
    local limit="\${1:-1}" not_pid="\${2:-}" i=0 max_ticks
    max_ticks=$((limit * 10))
    while :; do
        if read_backend_health; then
            if [ -z "$not_pid" ] || [ "$(backend_value pid)" != "$not_pid" ]; then
                return 0
            fi
        fi
        [ "$i" -lt "$max_ticks" ] || return 1
        sleep 0.1
        i=$((i + 1))
    done
}
describe_backend_failure() { echo 'backend not running'; }
`;

    afterEach(() => {
        for (const file of [join(dataDir(), 'fake-daemon.state'), join(backendDataDir(), 'fake-backend.state')]) {
            if (!existsSync(file)) continue;
            const match = /^pid=(\d+)$/m.exec(readFileSync(file, 'utf8'));
            if (match) {
                try {
                    process.kill(Number(match[1]), 'SIGKILL');
                } catch {
                    // already exited
                }
            }
        }
    });

    test('install --fresh-only starts daemon in background, reports status/logs, restarts, and stops cleanly', () => {
        const pkg = join(home, 'pkg-1.0.0');
        makeFakeRelease(pkg, '1.0.0');
        const env = {
            CLOWDY_SERVER_DIR: serverDir(),
            CLOWDY_SERVER_BIN_DIR: join(home, 'bin'),
            CLOWDY_DATA_DIR: dataDir(),
        };

        const installed = sh(`${fakeHealthStubs}\nRELEASE_DIR='${pkg}'; cmd_install --fresh-only`, env);
        expect(installed.code).toBe(0);
        expect(installed.out).toContain('service:    background process (no systemd user manager)');
        expect(installed.out).toContain('daemon:     healthy');
        expect(statSync(join(dataDir(), 'logs')).mode & 0o777).toBe(0o700);
        expect(readFileSync(join(dataDir(), 'logs/daemon.log'), 'utf8')).toContain('daemon 1.0.0 started');

        // Installer lock must not be held by the detached background process.
        if (Bun.which('flock') !== null) {
            expect(sh('acquire_lock; echo unlocked', env).out.trim()).toBe('unlocked');
        }

        const statusUp = sh(`${fakeHealthStubs}\ncmd_status`, env);
        expect(statusUp.code).toBe(0);
        expect(statusUp.out).toContain('service:  background process (no systemd user manager)');
        expect(statusUp.out).toContain('daemon:   healthy');

        const logs = sh(`${fakeHealthStubs}\ncmd_logs -n 5`, env);
        expect(logs.code).toBe(0);
        expect(logs.out).toContain('daemon 1.0.0 started');

        const oldPid = readFileSync(join(dataDir(), 'fake-daemon.state'), 'utf8')
            .match(/^pid=(\d+)$/m)
            ?.at(1);
        const restarted = sh(`${fakeHealthStubs}\ncmd_restart`, env);
        expect(restarted.code).toBe(0);
        const newPid = readFileSync(join(dataDir(), 'fake-daemon.state'), 'utf8')
            .match(/^pid=(\d+)$/m)
            ?.at(1);
        expect(newPid).toBeTruthy();
        expect(newPid).not.toBe(oldPid);

        const stopped = sh(`${fakeHealthStubs}\nFAKE_ACTIVE_RUNS=2 cmd_stop`, env);
        expect(stopped.code).toBe(0);
        expect(stopped.err).toContain('2 run(s) are active and will be interrupted');
        expect(stopped.out).toContain('stopped');
        expect(existsSync(join(dataDir(), 'fake-daemon.state'))).toBe(false);

        const statusDown = sh(`${fakeHealthStubs}\ncmd_status`, env);
        expect(statusDown.code).toBe(1);
        expect(statusDown.out).toContain('service:  no systemd user manager here');
    });

    test('install --no-service without systemd prints foreground instructions without starting a daemon', () => {
        const pkg = join(home, 'pkg-1.0.0');
        makeFakeRelease(pkg, '1.0.0');
        const env = {
            CLOWDY_SERVER_DIR: serverDir(),
            CLOWDY_SERVER_BIN_DIR: join(home, 'bin'),
            CLOWDY_DATA_DIR: dataDir(),
        };

        const installed = sh(`${fakeHealthStubs}\nRELEASE_DIR='${pkg}'; cmd_install --no-service`, env);
        expect(installed.code).toBe(0);
        expect(installed.out).toContain('Run the daemon in the foreground with:');
        expect(existsSync(join(dataDir(), 'fake-daemon.state'))).toBe(false);
    });

    test('upgrade restarts running background daemon, rolls back on failure, and rollback switches back', () => {
        const pkg1 = join(home, 'pkg-1.0.0');
        const pkg2 = join(home, 'pkg-2.0.0');
        const pkgBad = join(home, 'pkg-3.0.0');
        makeFakeRelease(pkg1, '1.0.0');
        makeFakeRelease(pkg2, '2.0.0');
        makeFakeRelease(pkgBad, '3.0.0', true);
        const env = {
            CLOWDY_SERVER_DIR: serverDir(),
            CLOWDY_SERVER_BIN_DIR: join(home, 'bin'),
            CLOWDY_DATA_DIR: dataDir(),
        };

        expect(sh(`${fakeHealthStubs}\nRELEASE_DIR='${pkg1}'; cmd_install`, env).code).toBe(0);
        expect(readFileSync(join(dataDir(), 'fake-daemon.state'), 'utf8')).toContain('version=1.0.0');

        const upgraded = sh(`${fakeHealthStubs}\nupgrade_from_dir '${pkg2}' 0`, env);
        expect(upgraded.code).toBe(0);
        expect(upgraded.out).toContain('daemon:    healthy as 2.0.0');
        expect(readFileSync(join(dataDir(), 'fake-daemon.state'), 'utf8')).toContain('version=2.0.0');

        // Upgrading to a release that fails to start rolls back to 2.0.0 in background mode (exit 4).
        const failedUpgrade = sh(`${fakeHealthStubs}\nupgrade_from_dir '${pkgBad}' 0`, env);
        expect(failedUpgrade.code).toBe(4);
        expect(failedUpgrade.out).toContain('daemon:    healthy again as 2.0.0');
        expect(readFileSync(join(dataDir(), 'fake-daemon.state'), 'utf8')).toContain('version=2.0.0');

        // Explicit rollback switches back to 1.0.0 and restarts in background mode.
        const rolledBack = sh(`${fakeHealthStubs}\ncmd_rollback`, env);
        expect(rolledBack.code).toBe(0);
        expect(rolledBack.out).toContain('daemon:    healthy as 1.0.0');
        expect(readFileSync(join(dataDir(), 'fake-daemon.state'), 'utf8')).toContain('version=1.0.0');

        // Uninstall stops the running background daemon before removing the server folder.
        const uninstalled = sh(`${fakeHealthStubs}\ncmd_uninstall`, env);
        expect(uninstalled.code).toBe(0);
        expect(existsSync(join(dataDir(), 'fake-daemon.state'))).toBe(false);
        expect(existsSync(serverDir())).toBe(false);
    });

    test('roles set adds and removes backend in background mode and logs to backend.log', () => {
        const pkg = join(home, 'pkg-1.0.0');
        makeFakeRelease(pkg, '1.0.0');
        const env = {
            CLOWDY_SERVER_DIR: serverDir(),
            CLOWDY_SERVER_BIN_DIR: join(home, 'bin'),
            CLOWDY_DATA_DIR: dataDir(),
            CLOWDY_BACKEND_DATA_DIR: backendDataDir(),
        };

        expect(sh(`${fakeHealthStubs}\nRELEASE_DIR='${pkg}'; cmd_install`, env).code).toBe(0);

        const added = sh(`${fakeHealthStubs}\nfree_port() { echo 41235; }; cmd_roles set daemon,backend`, env);
        expect(added.code).toBe(0);
        expect(added.out).toContain('backend:    healthy');
        expect(statSync(join(backendDataDir(), 'logs')).mode & 0o777).toBe(0o700);
        expect(readFileSync(join(backendDataDir(), 'logs/backend.log'), 'utf8')).toContain('backend 1.0.0 started');

        const backendLogs = sh(`${fakeHealthStubs}\ncmd_backend logs -n 5`, env);
        expect(backendLogs.code).toBe(0);
        expect(backendLogs.out).toContain('backend 1.0.0 started');

        const removed = sh(`${fakeHealthStubs}\ncmd_roles set daemon`, env);
        expect(removed.code).toBe(0);
        expect(existsSync(join(backendDataDir(), 'fake-backend.state'))).toBe(false);
        expect(existsSync(join(dataDir(), 'fake-daemon.state'))).toBe(true);

        expect(sh(`${fakeHealthStubs}\ncmd_stop`, env).code).toBe(0);
    });

    test('stop_pid treats an unreaped zombie process as exited', () => {
        const res = sh(`
            kill() {
                [ "$1" = -0 ] && return 0
                return 0
            }
            ps() { echo "Z"; }
            stop_pid 999999 1
        `);
        expect(res.code).toBe(0);
    });
});

describe('automatic server updates', () => {
    test.each([
        ['dev', true],
        ['stable', false],
    ])('a release found on Nightly is installed when the channel after its download is %s: %s', (chosen, installed) => {
        mkdirSync(join(home, 'server'));
        const result = sh(
            `
            acquire_lock() { :; }
            current_version() { echo 41; }
            auto_update_idle() { :; }
            auto_update_floor() { echo 0; }
            host_arch() { echo x64; }
            echo dev >"$HOME/channel"
            ctl() {
                case $1 in
                auto-update-setting) echo on ;;
                release-channel) cat "$HOME/channel" ;;
                auto-update-download) echo ${chosen} >"$HOME/channel"; echo '42 1' ;;
                *) exit 99 ;;
                esac
            }
            unpack_upgrade() { UNPACKED="$HOME/unpacked"; mkdir "$UNPACKED"; echo 42 >"$UNPACKED/VERSION"; echo 1 >"$UNPACKED/PROTOCOL"; }
            upgrade_from_dir() { echo 42 >"$HOME/installed"; }
            cmd_auto_update check 123
        `,
            { CLOWDY_SERVER_DIR: join(home, 'server') }
        );
        expect({ code: result.code, installed: existsSync(join(home, 'installed')) }).toEqual({ code: 0, installed });
    });
});

describe('explicit server updates', () => {
    test('busy managed daemons produce a persisted busy result before downloading', () => {
        const serverDir = join(home, 'server');
        mkdirSync(serverDir);
        const result = sh(
            `
            acquire_lock() { :; }
            current_version() { echo 41; }
            read_health() { :; }
            health_value() { [ "$1" = activeRuns ]; echo 2; }
            ctl() { printf '%s\\n' "$*" >>"$HOME/update.log"; }
            cmd_server_update 42 selected 123
        `,
            { CLOWDY_SERVER_DIR: serverDir }
        );
        expect(readFileSync(join(serverDir, 'server-update-selected.log'), 'utf8')).toContain('2 run(s) are active');
        expect({
            code: result.code,
            operations: readFileSync(join(home, 'update.log'), 'utf8')
                .trim()
                .split('\n')
                .map(line => line.split(' ').slice(2)),
        }).toEqual({
            code: 3,
            operations: [
                ['selected', '42', 'running', expect.any(String)],
                ['selected', '42', 'busy'],
            ],
        });
    });
    test('installs a selected verified release even when periodic installation is disabled', () => {
        mkdirSync(join(home, 'server'));
        const result = sh(
            `
            acquire_lock() { :; }
            current_version() { cat "$HOME/version"; }
            echo 41 >"$HOME/version"
            auto_update_idle() { :; }
            host_arch() { echo x64; }
            ctl() {
                case $1 in
                auto-update-download) printf '%s\\n' "$*" >"$HOME/download.log"; echo '42 1' ;;
                server-update-state) printf '%s\\n' "$*" >>"$HOME/update.log" ;;
                *) exit 99 ;;
                esac
            }
            unpack_upgrade() { UNPACKED="$HOME/unpacked"; mkdir "$UNPACKED"; echo 42 >"$UNPACKED/VERSION"; echo 1 >"$UNPACKED/PROTOCOL"; }
            upgrade_from_dir() { [ "$AUTO_UPGRADE:$MANUAL_UPGRADE" = 1:1 ]; echo 42 >"$HOME/version"; }
            cmd_server_update 42 selected 123
        `,
            { CLOWDY_SERVER_DIR: join(home, 'server') }
        );
        expect({
            code: result.code,
            final: readFileSync(join(home, 'update.log'), 'utf8').trim().split('\n').at(-1)?.split(' ').slice(2),
            selected: readFileSync(join(home, 'download.log'), 'utf8').trim().split(' ').at(-1),
        }).toEqual({
            code: 0,
            final: ['selected', '42', 'successful'],
            selected: '42',
        });
    });
});
