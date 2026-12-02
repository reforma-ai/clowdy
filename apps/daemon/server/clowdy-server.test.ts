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

let home: string;

beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'clowdy-sh-'));
});

afterEach(() => {
    rmSync(home, { recursive: true, force: true });
});

/** Sources the control script (nothing runs) in a `sh` with a throwaway home, runs `body`, and answers what it printed. */
function sh(body: string, env: Record<string, string> = {}): { out: string; err: string; code: number } {
    const result = Bun.spawnSync(['sh', '-c', `. "${script}"; ${body}`], {
        env: { PATH: process.env.PATH ?? '', HOME: home, CLOWDY_SERVER_SOURCE_ONLY: '1', ...env },
    });

    return { out: result.stdout.toString(), err: result.stderr.toString(), code: result.exitCode };
}

describe('first install guard', () => {
    test('first-only install accepts an empty installation', () => {
        const serverDir = join(home, 'server');
        const pkg = join(home, 'package');
        mkdirSync(pkg);
        writeFileSync(join(pkg, 'VERSION'), '2.0.0\n');
        const result = sh(
            `RELEASE_DIR='${pkg}'; check_release_dir() { :; }; flock() { :; }; have_systemd() { :; }; sc() { if [ "$4" = LoadState ]; then echo not-found; else echo inactive; fi; }; cmd_install --fresh-only --no-service`,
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

        expect(sh('cmd_prepare_data').code).toBe(0);
        expect(statSync(data).mode & 0o777).toBe(0o700);

        chmodSync(home, 0o755);
        writeFileSync(join(home, '.config/clowdy/server.env'), `CLOWDY_DATA_DIR=${home}\n`);
        sh('cmd_prepare_data');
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
});

describe('direct access settings', () => {
    test.each(['0.0.0.0', '::', '::ffff:0.0.0.0', '::ffff:0:0', '0:0:0:0:0:ffff:0:0'])(
        'direct-enable refuses %s before it writes settings',
        host => {
            const result = sh(`BUN='${process.execPath}'; cmd_direct_enable '${host}' 49152`);

            expect(result.code).toBe(1);
            expect(result.err).toContain('specific IP');
            expect(existsSync(join(home, '.config/clowdy/server.env'))).toBe(false);
        }
    );

    test('direct-enable refuses a host or port that is more than one value, and leaves the file as it was', () => {
        const settings = join(home, '.config/clowdy/server.env');

        mkdirSync(join(home, '.config/clowdy'), { recursive: true });
        writeFileSync(settings, 'CLOWDY_ENGINE=fake\n');

        const host = sh(`BUN='${process.execPath}'; cmd_direct_enable "$(printf '127.0.0.1\\nEVIL=owned')" 49152`);
        const port = sh(`BUN='${process.execPath}'; cmd_direct_enable 127.0.0.1 '49152;touch'`);

        expect(host.code).toBe(1);
        expect(port.code).toBe(1);
        expect(readFileSync(settings, 'utf8')).toBe('CLOWDY_ENGINE=fake\n');
    });

    test('direct-enable accepts one unicast address and does not print the token', () => {
        const settings = join(home, '.config/clowdy/server.env');
        const result = sh(`BUN='${process.execPath}'; flock() { :; }; cmd_direct_enable 100.64.0.1 49152`);

        expect(result.code).toBe(0);
        expect(result.out).not.toMatch(/[0-9a-f]{64}/);
        expect(readFileSync(settings, 'utf8')).toContain('CLOWDY_DIRECT_HOST=100.64.0.1\nCLOWDY_DIRECT_PORT=49152\n');
        expect(statSync(settings).mode & 0o777).toBe(0o600);
    });

    test('enable, rotate and disable preserve unrelated settings and keep the token private', () => {
        const settings = join(home, '.config/clowdy/server.env');
        mkdirSync(join(home, '.config/clowdy'), { recursive: true });
        writeFileSync(settings, 'CLOWDY_ENGINE=fake\n');
        const enable = sh('flock() { :; }; write_direct_settings enable 127.0.0.1 4321');
        expect(enable.code).toBe(0);
        const first = readFileSync(settings, 'utf8');
        const token = /CLOWDY_TOKEN=([a-f0-9]{64})/.exec(first)?.[1];
        expect(token).toMatch(/^[a-f0-9]{64}$/);
        expect(enable.out).not.toContain(token!);
        expect(statSync(settings).mode & 0o777).toBe(0o600);
        expect(first).toContain('CLOWDY_DIRECT_HOST=127.0.0.1\nCLOWDY_DIRECT_PORT=4321\n');
        expect(sh('flock() { :; }; write_direct_settings rotate').code).toBe(0);
        const second = readFileSync(settings, 'utf8');
        expect(second).not.toContain(token!);
        expect(second).toContain('CLOWDY_DIRECT_HOST=127.0.0.1\nCLOWDY_DIRECT_PORT=4321\n');
        expect(sh('flock() { :; }; write_direct_settings disable').code).toBe(0);
        const disabled = readFileSync(settings, 'utf8');
        expect(disabled).not.toContain('CLOWDY_DIRECT_');
        expect(disabled).toContain('CLOWDY_ENGINE=fake\n');
        expect(disabled).toMatch(/CLOWDY_TOKEN=[a-f0-9]{64}\n/);
    });

    test('refuses a malformed existing token without changing the file', () => {
        const settings = join(home, '.config/clowdy/server.env');
        mkdirSync(join(home, '.config/clowdy'), { recursive: true });
        writeFileSync(settings, 'CLOWDY_TOKEN=bad\n');
        const result = sh('flock() { :; }; write_direct_settings enable 127.0.0.1 4321');
        expect(result.code).toBe(1);
        expect(readFileSync(settings, 'utf8')).toBe('CLOWDY_TOKEN=bad\n');
    });

    test('refuses ambiguous systemd assignments when disabling', () => {
        const settings = join(home, '.config/clowdy/server.env');
        mkdirSync(join(home, '.config/clowdy'), { recursive: true });
        const original = ' CLOWDY_DIRECT_HOST=127.0.0.1\nCLOWDY_DIRECT_PORT=4321\n';
        writeFileSync(settings, original);
        const result = sh('flock() { :; }; write_direct_settings disable');
        expect(result.code).toBe(1);
        expect(readFileSync(settings, 'utf8')).toBe(original);
    });
});
