import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

describe('versions', () => {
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
