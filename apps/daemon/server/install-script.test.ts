import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
    chmodSync,
    chownSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const script = resolve(import.meta.dir, '../../../scripts/install.sh');

let work: string;

beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'clowdy-install-sh-'));
});

afterEach(() => {
    rmSync(work, { recursive: true, force: true });
});

function runBash(body: string, env: Record<string, string> = {}): { out: string; err: string; code: number } {
    const result = Bun.spawnSync(['bash', '-c', `. "${script}"\n${body}`], {
        env: {
            PATH: process.env.PATH ?? '',
            HOME: work,
            CLOWDY_INSTALL_SOURCE_ONLY: '1',
            CLOWDY_SERVER_NO_LINGER_BOOTSTRAP: '1',
            CLOWDY_HOME_BASE: join(work, 'homes'),
            CLOWDY_TTY: '/nonexistent/tty',
            ...env,
        },
    });

    return {
        out: result.stdout.toString(),
        err: result.stderr.toString(),
        code: result.exitCode,
    };
}

function makeTtyInput(content: string): string {
    const ttyFile = join(work, 'tty-input');
    writeFileSync(ttyFile, content);
    return ttyFile;
}

describe('scripts/install.sh root user selection', () => {
    test('does not prompt when running as a non-root user', () => {
        const result = runBash(
            `id() { if [ "$1" = -u ]; then echo 1000; else echo alice; fi; }
             resolve_linux_install_user
             printf 'INSTALL_USER=%s\\n' "$INSTALL_USER"`
        );

        expect(result.code).toBe(0);
        expect(result.out).toContain('INSTALL_USER=\n');
        expect(result.err).toBe('');
    });

    test('prompts when running as root and creates clowdy on Enter', () => {
        const tty = makeTtyInput('\n');
        const result = runBash(
            `id() { if [ "$1" = -u ]; then echo 0; else echo root; fi; }
             lookup_passwd() { :; }
             resolve_linux_install_user
             printf 'INSTALL_USER=%s\\n' "$INSTALL_USER"`,
            { CLOWDY_TTY: tty }
        );

        expect(result.code).toBe(0);
        expect(result.err).toContain("Create a non-root user 'clowdy' and install Clowdy under it? [Y/n] ");
        expect(result.out).toContain('INSTALL_USER=clowdy\n');
    });

    test('continues as root when user answers n', () => {
        const tty = makeTtyInput('n\n');
        const result = runBash(
            `id() { if [ "$1" = -u ]; then echo 0; else echo root; fi; }
             lookup_passwd() { :; }
             resolve_linux_install_user
             printf 'INSTALL_USER=%s\\n' "$INSTALL_USER"`,
            { CLOWDY_TTY: tty }
        );

        expect(result.code).toBe(0);
        expect(result.out).toContain('Continuing installation as root');
        expect(result.out).toContain('INSTALL_USER=\n');
    });

    test('re-prompts on invalid answer and accepts y', () => {
        const tty = makeTtyInput('maybe\ny\n');
        const result = runBash(
            `id() { if [ "$1" = -u ]; then echo 0; else echo root; fi; }
             lookup_passwd() { :; }
             resolve_linux_install_user
             printf 'INSTALL_USER=%s\\n' "$INSTALL_USER"`,
            { CLOWDY_TTY: tty }
        );

        expect(result.code).toBe(0);
        expect(result.err).toContain('Please answer y or n.');
        expect(result.out).toContain('INSTALL_USER=clowdy\n');
    });

    test('cancels cleanly on EOF instead of silently installing as root', () => {
        const tty = makeTtyInput('');
        const result = runBash(
            `id() { if [ "$1" = -u ]; then echo 0; else echo root; fi; }
             lookup_passwd() { :; }
             resolve_linux_install_user`,
            { CLOWDY_TTY: tty }
        );

        expect(result.code).toBe(1);
        expect(result.err).toContain('Installation cancelled.');
    });

    test('offers existing usable clowdy account when it already exists', () => {
        const clowdyHome = join(work, 'home-clowdy');
        mkdirSync(clowdyHome);
        const tty = makeTtyInput('\n');
        const result = runBash(
            `id() { if [ "$1" = -u ]; then echo 0; else echo root; fi; }
             home_owner_uid() { echo 1002; }
             lookup_passwd() { printf 'clowdy:x:1002:1002::%s:/bin/bash\\n' '${clowdyHome}'; }
             resolve_linux_install_user
             printf 'INSTALL_USER=%s\\n' "$INSTALL_USER"`,
            { CLOWDY_TTY: tty }
        );

        expect(result.code).toBe(0);
        expect(result.err).toContain("Install Clowdy under existing non-root user 'clowdy' instead? [Y/n] ");
        expect(result.out).toContain('INSTALL_USER=clowdy\n');
    });

    test('refuses to reuse a nologin system clowdy account and defaults to cancelling', () => {
        const tty = makeTtyInput('\n');
        const result = runBash(
            `id() { if [ "$1" = -u ]; then echo 0; else echo root; fi; }
             lookup_passwd() { printf 'clowdy:x:999:999::/nonexistent:/usr/sbin/nologin\\n'; }
             resolve_linux_install_user`,
            { CLOWDY_TTY: tty }
        );

        expect(result.code).toBe(1);
        expect(result.out).toContain("user 'clowdy' already exists as a system account");
        expect(result.err).toContain('Continue installing as root anyway? [y/N] ');
        expect(result.err).toContain('CLOWDY_INSTALL_USER=<name>');
    });

    test('detects an existing root installation at its default path and refuses CLOWDY_INSTALL_USER', () => {
        mkdirSync(join(work, '.local', 'share', 'clowdy', 'server', 'current'), { recursive: true });
        const tty = makeTtyInput('\n');
        const upgradeRoot = runBash(
            `id() { if [ "$1" = -u ]; then echo 0; else echo root; fi; }
             lookup_passwd() { :; }
             resolve_linux_install_user
             printf 'INSTALL_USER=%s\\n' "$INSTALL_USER"`,
            { CLOWDY_TTY: tty }
        );

        expect(upgradeRoot.code).toBe(0);
        expect(upgradeRoot.out).toContain('Existing root installation detected, continuing as root');
        expect(upgradeRoot.out).toContain('INSTALL_USER=\n');
        expect(upgradeRoot.err).toBe('');

        const secondDaemon = runBash(
            `id() { if [ "$1" = -u ]; then echo 0; else echo root; fi; }
             lookup_passwd() { :; }
             resolve_linux_install_user`,
            { CLOWDY_INSTALL_USER: 'clowdy' }
        );

        expect(secondDaemon.code).toBe(1);
        expect(secondDaemon.err).toContain('existing root installation is present');
    });

    test('detects an existing wrapped non-root install on reruns and prevents a second daemon', () => {
        const aliceHome = join(work, 'home-alice');
        mkdirSync(join(aliceHome, '.local', 'share', 'clowdy', 'server', 'current'), { recursive: true });
        expect(runBash('install_root_cli_wrapper alice').code).toBe(0);

        // No-TTY rerun keeps upgrading alice instead of installing a root daemon.
        const headlessRerun = runBash(
            `id() { if [ "$1" = -u ]; then echo 0; else echo root; fi; }
             home_owner_uid() { echo 1010; }
             lookup_passwd() {
                 if [ "$1" = alice ]; then printf 'alice:x:1010:1010::%s:/bin/bash\\n' '${aliceHome}'; fi
             }
             resolve_linux_install_user
             printf 'INSTALL_USER=%s\\n' "$INSTALL_USER"`,
            { CLOWDY_TTY: '/nonexistent/tty' }
        );
        expect(headlessRerun.code).toBe(0);
        expect(headlessRerun.out).toContain("Existing installation for user 'alice' detected, continuing as 'alice'");
        expect(headlessRerun.out).toContain('INSTALL_USER=alice\n');

        // Interactive rerun also upgrades alice instead of prompting to create clowdy.
        const tty = makeTtyInput('\n');
        const interactiveRerun = runBash(
            `id() { if [ "$1" = -u ]; then echo 0; else echo root; fi; }
             home_owner_uid() { echo 1010; }
             lookup_passwd() {
                 if [ "$1" = alice ]; then printf 'alice:x:1010:1010::%s:/bin/bash\\n' '${aliceHome}'; fi
             }
             resolve_linux_install_user
             printf 'INSTALL_USER=%s\\n' "$INSTALL_USER"`,
            { CLOWDY_TTY: tty }
        );
        expect(interactiveRerun.code).toBe(0);
        expect(interactiveRerun.err).toBe('');
        expect(interactiveRerun.out).toContain('INSTALL_USER=alice\n');

        // Attempting CLOWDY_ALLOW_ROOT=1 or a different user refuses instead of starting a second daemon.
        const tryRoot = runBash(
            `id() { if [ "$1" = -u ]; then echo 0; else echo root; fi; }
             home_owner_uid() { echo 1010; }
             lookup_passwd() {
                 if [ "$1" = alice ]; then printf 'alice:x:1010:1010::%s:/bin/bash\\n' '${aliceHome}'; fi
             }
             resolve_linux_install_user`,
            { CLOWDY_ALLOW_ROOT: '1' }
        );
        expect(tryRoot.code).toBe(1);
        expect(tryRoot.err).toContain("existing Clowdy installation is present for user 'alice'");

        const tryBob = runBash(
            `id() { if [ "$1" = -u ]; then echo 0; else echo root; fi; }
             home_owner_uid() { echo 1010; }
             lookup_passwd() {
                 if [ "$1" = alice ]; then printf 'alice:x:1010:1010::%s:/bin/bash\\n' '${aliceHome}'; fi
             }
             resolve_linux_install_user`,
            { CLOWDY_INSTALL_USER: 'bob' }
        );
        expect(tryBob.code).toBe(1);
        expect(tryBob.err).toContain("existing Clowdy installation is present for user 'alice'");
    });

    test('removes a stale root wrapper when the non-root user already uninstalled Clowdy', () => {
        const clowdyHome = join(work, 'home-clowdy');
        mkdirSync(clowdyHome, { recursive: true });
        expect(runBash('install_root_cli_wrapper clowdy').code).toBe(0);
        const wrapper = join(work, '.local', 'bin', 'clowdy-server');
        expect(existsSync(wrapper)).toBe(true);

        const tty = makeTtyInput('n\n');
        const result = runBash(
            `id() { if [ "$1" = -u ]; then echo 0; else echo root; fi; }
             home_owner_uid() { echo 1002; }
             lookup_passwd() { printf 'clowdy:x:1002:1002::%s:/bin/bash\\n' '${clowdyHome}'; }
             resolve_linux_install_user
             printf 'INSTALL_USER=%s\\n' "$INSTALL_USER"`,
            { CLOWDY_TTY: tty }
        );

        expect(result.code).toBe(0);
        expect(existsSync(wrapper)).toBe(false);
        expect(result.out).toContain('INSTALL_USER=\n');
    });

    test('refuses rather than deleting the wrapper when an active wrapped user is changed to nologin', () => {
        const clowdyHome = join(work, 'home-clowdy');
        mkdirSync(join(clowdyHome, '.local', 'share', 'clowdy', 'server', 'current'), { recursive: true });
        expect(runBash('install_root_cli_wrapper clowdy').code).toBe(0);
        const wrapper = join(work, '.local', 'bin', 'clowdy-server');

        const result = runBash(
            `id() { if [ "$1" = -u ]; then echo 0; else echo root; fi; }
             home_owner_uid() { echo 1002; }
             lookup_passwd() { printf 'clowdy:x:1002:1002::%s:/usr/sbin/nologin\\n' '${clowdyHome}'; }
             resolve_linux_install_user`
        );

        expect(result.code).toBe(1);
        expect(result.err).toContain("existing Clowdy installation is present for user 'clowdy'");
        expect(existsSync(wrapper)).toBe(true);
    });

    test('follows home directory symlinks when checking ownership', () => {
        const realHome = join(work, 'real-home');
        const linkHome = join(work, 'link-home');
        mkdirSync(realHome);
        symlinkSync(realHome, linkHome);

        if (process.getuid?.() === 0) {
            // Link stays owned by root (0) while target directory belongs to UID 12345.
            chownSync(realHome, 12345, 12345);
            const result = runBash(
                `if user_entry_usable "clowdy:x:12345:12345::${linkHome}:/bin/bash"; then echo OK; else echo FAIL; fi`
            );
            expect(result.code).toBe(0);
            expect(result.out.trim()).toBe('OK');
        } else {
            const seenFlags = join(work, 'stat-flags.log');
            const result = runBash(
                `stat() { printf '%s\\n' "$*" >'${seenFlags}'; echo 12345; }
                 if user_entry_usable "clowdy:x:12345:12345::${linkHome}:/bin/bash"; then echo OK; else echo FAIL; fi`
            );
            expect(result.code).toBe(0);
            expect(result.out.trim()).toBe('OK');
            expect(readFileSync(seenFlags, 'utf8')).toContain('-L');
        }
    });

    test('warns and continues as root when there is no controlling TTY', () => {
        if (process.platform !== 'linux' || !Bun.which('setsid')) return;

        const result = Bun.spawnSync(
            [
                'setsid',
                'bash',
                '-c',
                `. "${script}"
                 id() { if [ "$1" = -u ]; then echo 0; else echo root; fi; }
                 lookup_passwd() { :; }
                 resolve_linux_install_user
                 printf 'INSTALL_USER=%s\\n' "$INSTALL_USER"`,
            ],
            {
                stdin: null,
                env: {
                    PATH: process.env.PATH ?? '',
                    HOME: work,
                    CLOWDY_INSTALL_SOURCE_ONLY: '1',
                },
            }
        );

        expect(result.exitCode).toBe(0);
        expect(result.stdout.toString()).toContain('Warning: running as root without an interactive terminal.');
        expect(result.stdout.toString()).toContain('INSTALL_USER=\n');
    });

    test('honors CLOWDY_ALLOW_ROOT=1 without prompting', () => {
        const tty = makeTtyInput('\n');
        const result = runBash(
            `id() { if [ "$1" = -u ]; then echo 0; else echo root; fi; }
             resolve_linux_install_user
             printf 'INSTALL_USER=%s\\n' "$INSTALL_USER"`,
            { CLOWDY_TTY: tty, CLOWDY_ALLOW_ROOT: '1' }
        );

        expect(result.code).toBe(0);
        expect(result.out).toContain('INSTALL_USER=\n');
        expect(result.err).toBe('');
    });

    test('honors explicit CLOWDY_INSTALL_USER without a TTY and rejects invalid values', () => {
        const ok = runBash(
            `id() { if [ "$1" = -u ]; then echo 0; else echo root; fi; }
             lookup_passwd() { :; }
             resolve_linux_install_user
             printf 'INSTALL_USER=%s\\n' "$INSTALL_USER"`,
            { CLOWDY_INSTALL_USER: 'clowdy-worker', CLOWDY_TTY: '/nonexistent/tty' }
        );
        expect(ok.code).toBe(0);
        expect(ok.out).toContain('INSTALL_USER=clowdy-worker\n');

        const badName = runBash(
            `id() { if [ "$1" = -u ]; then echo 0; else echo root; fi; }
             resolve_linux_install_user`,
            { CLOWDY_INSTALL_USER: 'bad user' }
        );
        expect(badName.code).toBe(1);
        expect(badName.err).toContain('Invalid username');

        const rootName = runBash(
            `id() { if [ "$1" = -u ]; then echo 0; else echo root; fi; }
             resolve_linux_install_user`,
            { CLOWDY_INSTALL_USER: 'root' }
        );
        expect(rootName.code).toBe(1);
        expect(rootName.err).toContain('CLOWDY_INSTALL_USER cannot be root');

        const conflict = runBash(
            `id() { if [ "$1" = -u ]; then echo 0; else echo root; fi; }
             resolve_linux_install_user`,
            { CLOWDY_INSTALL_USER: 'clowdy', CLOWDY_ALLOW_ROOT: '1' }
        );
        expect(conflict.code).toBe(1);
        expect(conflict.err).toContain('cannot be used together');
    });
});

describe('scripts/install.sh switching to non-root user', () => {
    test('pre-installs missing APT packages, creates user without sudo or SSH keys, enables linger, leaves root cwd, and delegates via runuser', async () => {
        const tmp = join(work, 'tmp-download');
        const pkgDir = join(tmp, 'unpacked', 'clowdy-server-1.0.0-linux-x64');
        const newHome = join(work, 'home-clowdy');
        const systemdRunDir = join(work, 'systemd-run');
        const runtimeBase = join(work, 'run-user');
        const runtimeUserDir = join(runtimeBase, '1042');
        const busSocket = join(runtimeUserDir, 'bus');
        const osRelease = join(work, 'os-release');
        const logFile = join(work, 'actions.log');

        mkdirSync(pkgDir, { recursive: true });
        mkdirSync(systemdRunDir, { recursive: true });
        mkdirSync(runtimeUserDir, { recursive: true });
        chmodSync(tmp, 0o700);
        writeFileSync(join(pkgDir, 'install.sh'), '#!/bin/sh\necho ok\n', { mode: 0o700 });
        writeFileSync(osRelease, 'ID=ubuntu\n');

        const busServer = createServer();
        await new Promise<void>(resolveReady => busServer.listen(busSocket, resolveReady));

        try {
            const result = runBash(
                `cd '${work}'
                 TMP_DIR='${tmp}'
                 CREATED=0
                 home_owner_uid() { echo 1042; }
                 lookup_passwd() {
                     if [ "$CREATED" = 1 ]; then
                         printf 'clowdy:x:1042:1042::%s:/bin/bash\\n' '${newHome}'
                     fi
                 }
                 dpkg-query() { return 1; }
                 apt-get() { printf 'apt-get:%s\\n' "$*" >>'${logFile}'; }
                 useradd() {
                     printf 'useradd:%s\\n' "$*" >>'${logFile}'
                     mkdir -p '${newHome}'
                     CREATED=1
                 }
                 usermod() { printf 'usermod:%s\\n' "$*" >>'${logFile}'; }
                 lookup_group() { if [ "$1" = sudo ]; then echo 'sudo:x:27:'; fi; }
                 loginctl() { printf 'loginctl:%s\\n' "$*" >>'${logFile}'; }
                 runuser() {
                     printf 'pwd=%s\\n' "$PWD" >>'${logFile}'
                     printf 'runuser:%s\\n' "$*" >>'${logFile}'
                     mkdir -p '${newHome}/.local/bin'
                     printf '#!/bin/sh\\n' >'${newHome}/.local/bin/clowdy-server'
                     chmod 755 '${newHome}/.local/bin/clowdy-server'
                 }
                 run_server_installer_as_user clowdy '${pkgDir}' --fresh-only`,
                {
                    CLOWDY_OS_RELEASE: osRelease,
                    CLOWDY_SERVER_NO_LINGER_BOOTSTRAP: '0',
                    CLOWDY_SERVER_SYSTEMD_RUN_DIR: systemdRunDir,
                    CLOWDY_SERVER_RUNTIME_BASE: runtimeBase,
                    XDG_RUNTIME_DIR: '/run/user/0',
                }
            );

            expect(result.code).toBe(0);
            const log = readFileSync(logFile, 'utf8').trim().split('\n');
            expect(log[0]).toBe('apt-get:update');
            expect(log[1]).toContain('apt-get:install -y --no-install-recommends --no-remove ca-certificates');
            expect(log[1]).toContain('libatomic1');
            expect(log[2]).toBe('useradd:-m -s /bin/bash clowdy');
            expect(log[3]).toBe('loginctl:enable-linger clowdy');
            expect(log[4]).toBe(`pwd=${newHome}`);
            expect(log[5]).toContain('runuser:-u clowdy -- env -i');
            expect(log[5]).toContain(`HOME=${newHome}`);
            expect(log[5]).toContain('USER=clowdy');
            expect(log[5]).toContain(`XDG_RUNTIME_DIR=${runtimeUserDir}`);
            expect(log[5]).toContain(`DBUS_SESSION_BUS_ADDRESS=unix:path=${busSocket}`);
            expect(log[5]).not.toContain('/run/user/0');
            expect(log[5]).toContain(`${pkgDir}/install.sh --fresh-only`);

            expect(log[6]).toBe('usermod:-aG sudo clowdy');

            // No passwordless sudo or SSH key copy
            expect(log.join('\n')).not.toContain('NOPASSWD');
            expect(log.join('\n')).not.toContain('authorized_keys');

            // Temp directory made traversable for the new user
            expect(statSync(tmp).mode & 0o777).toBe(0o755);
            expect(statSync(join(pkgDir, 'install.sh')).mode & 0o555).toBe(0o555);

            // Root CLI wrapper created with mode 0700 and next-step instruction printed
            const wrapper = join(work, '.local', 'bin', 'clowdy-server');
            expect(existsSync(wrapper)).toBe(true);
            expect(statSync(wrapper).mode & 0o777).toBe(0o700);
            expect(result.out).toContain("Clowdy server is installed for user 'clowdy'.");
            expect(result.out).toContain(
                "run ~/.local/bin/clowdy-server commands directly from here (they run as 'clowdy')"
            );
            expect(result.out).toContain('  su - clowdy');
            expect(result.out).toContain('passwd clowdy');
        } finally {
            await new Promise<void>(resolveClosed => busServer.close(() => resolveClosed()));
        }
    });

    test('creates the root wrapper and propagates failure when the packaged installer fails after installing the binary', () => {
        const tmp = join(work, 'tmp-fail');
        const pkgDir = join(tmp, 'unpacked', 'clowdy-server-1.0.0-linux-x64');
        const newHome = join(work, 'home-fail');

        mkdirSync(pkgDir, { recursive: true });
        mkdirSync(newHome, { recursive: true });
        writeFileSync(join(pkgDir, 'install.sh'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });

        const result = runBash(
            `TMP_DIR='${tmp}'
             ensure_linux_host_dependencies() { :; }
             home_owner_uid() { echo 1045; }
             lookup_passwd() { printf 'clowdy:x:1045:1045::%s:/bin/bash\\n' '${newHome}'; }
             runuser() {
                 mkdir -p '${newHome}/.local/bin'
                 printf '#!/bin/sh\\n' >'${newHome}/.local/bin/clowdy-server'
                 chmod 755 '${newHome}/.local/bin/clowdy-server'
                 return 4
             }
             run_server_installer_as_user clowdy '${pkgDir}'`
        );

        expect(result.code).toBe(4);
        expect(existsSync(join(work, '.local', 'bin', 'clowdy-server'))).toBe(true);
        expect(result.out).toContain('~/.local/bin/clowdy-server logs');
    });

    test('fails clearly on a leftover /home/clowdy directory or mismatched home directory UID', () => {
        const leftover = join(work, 'homes', 'clowdy');
        mkdirSync(leftover, { recursive: true });

        const leftoverRes = runBash(
            `lookup_passwd() { :; }
             ensure_linux_target_user clowdy`
        );
        expect(leftoverRes.code).toBe(1);
        expect(leftoverRes.err).toContain(`Directory '${leftover}' already exists without a 'clowdy' account`);

        const badOwnerHome = join(work, 'home-bad-owner');
        mkdirSync(badOwnerHome, { recursive: true });
        const ownerRes = runBash(
            `home_owner_uid() { echo 9999; }
             lookup_passwd() { printf 'clowdy:x:1046:1046::%s:/bin/bash\\n' '${badOwnerHome}'; }
             ensure_linux_target_user clowdy`
        );
        expect(ownerRes.code).toBe(1);
        expect(ownerRes.err).toContain(
            `Home directory '${badOwnerHome}' is owned by UID 9999, not 'clowdy' (UID 1046)`
        );
    });

    test('pre-installs only ca-certificates for backend-only, handles space-separated roles, and skips non-Debian distros', () => {
        const osRelease = join(work, 'os-release');
        const backendLog = join(work, 'apt-backend.log');
        writeFileSync(osRelease, 'ID="debian"\n');

        const backendOnly = runBash(
            `dpkg-query() { return 1; }
             apt-get() { printf '%s\\n' "$*" >>'${backendLog}'; }
             ensure_linux_host_dependencies`,
            { CLOWDY_OS_RELEASE: osRelease, CLOWDY_SERVER_ROLES: 'backend' }
        );
        expect(backendOnly.code).toBe(0);
        expect(readFileSync(backendLog, 'utf8')).toBe(
            'update\ninstall -y --no-install-recommends --no-remove ca-certificates\n'
        );

        const spacedLog = join(work, 'apt-spaced.log');
        const spacedRoles = runBash(
            `dpkg-query() { return 1; }
             apt-get() { printf '%s\\n' "$*" >>'${spacedLog}'; }
             ensure_linux_host_dependencies`,
            { CLOWDY_OS_RELEASE: osRelease, CLOWDY_SERVER_ROLES: 'daemon backend' }
        );
        expect(spacedRoles.code).toBe(0);
        expect(readFileSync(spacedLog, 'utf8')).toContain('libatomic1');

        const alpineRelease = join(work, 'os-release-alpine');
        const alpineLog = join(work, 'apt-alpine.log');
        writeFileSync(alpineRelease, 'ID=alpine\n');
        const alpine = runBash(
            `dpkg-query() { return 1; }
             apt-get() { printf '%s\\n' "$*" >>'${alpineLog}'; }
             ensure_linux_host_dependencies`,
            { CLOWDY_OS_RELEASE: alpineRelease }
        );
        expect(alpine.code).toBe(0);
        expect(() => readFileSync(alpineLog, 'utf8')).toThrow();
    });

    test('falls back to adduser and su when useradd and runuser are unavailable', () => {
        const tmp = join(work, 'tmp-fallback');
        const pkgDir = join(tmp, 'unpacked', 'clowdy-server-1.0.0-linux-x64');
        const newHome = join(work, 'home-fallback');
        const logFile = join(work, 'fallback.log');
        const fakeBin = join(work, 'fake-bin');

        mkdirSync(pkgDir, { recursive: true });
        mkdirSync(fakeBin, { recursive: true });
        writeFileSync(join(pkgDir, 'install.sh'), '#!/bin/sh\necho ok\n', { mode: 0o700 });
        writeFileSync(
            join(fakeBin, 'adduser'),
            `#!/bin/sh\nprintf 'adduser:%s\\n' "$*" >>'${logFile}'\nmkdir -p '${newHome}'\n`,
            { mode: 0o755 }
        );
        writeFileSync(join(fakeBin, 'su'), `#!/bin/sh\nprintf 'pwd=%s\\nsu:%s\\n' "$PWD" "$*" >>'${logFile}'\n`, {
            mode: 0o755,
        });

        const result = runBash(
            `cd '${work}'
             TMP_DIR='${tmp}'
             ensure_admin_path() { :; }
             ensure_linux_host_dependencies() { :; }
             home_owner_uid() { echo 1043; }
             lookup_group() { :; }
             command() {
                 if [ "$1" = -v ] && { [ "$2" = useradd ] || [ "$2" = runuser ]; }; then
                     return 1
                 fi
                 builtin command "$@"
             }
             lookup_passwd() {
                 if [ -d '${newHome}' ]; then
                     printf 'clowdy:x:1043:1043::%s:/bin/bash\\n' '${newHome}'
                 fi
             }
             PATH='${fakeBin}:'"$PATH"
             run_server_installer_as_user clowdy '${pkgDir}'`,
            { POSIXLY_CORRECT: '1' }
        );

        expect(result.code).toBe(0);
        const log = readFileSync(logFile, 'utf8').trim().split('\n');
        expect(log[0]).toBe('adduser:--disabled-password --gecos  --shell /bin/bash clowdy');
        expect(log[1]).toBe(`pwd=${newHome}`);
        expect(log[2]).toContain('su:-s /bin/sh -c exec env -i "$@" clowdy -- sh');
        expect(log[2]).toContain(`HOME=${newHome}`);
        expect(log[2]).toContain(`${pkgDir}/install.sh`);
    });

    test('install_linux uses /tmp instead of a private 0700 TMPDIR and hands off verified tarball to target user', () => {
        const releaseDir = join(work, 'release');
        const stageDir = join(work, 'stage', 'clowdy-server-9.9.9-linux-x64');
        const privateTmp = join(work, 'root-private-tmp');
        const newHome = join(work, 'home-e2e');
        const logFile = join(work, 'e2e.log');
        const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
        const tarball = `clowdy-server-9.9.9-linux-${arch}.tar.gz`;

        mkdirSync(releaseDir, { recursive: true });
        mkdirSync(stageDir, { recursive: true });
        mkdirSync(privateTmp, { mode: 0o700 });
        mkdirSync(newHome, { recursive: true });
        writeFileSync(join(stageDir, 'install.sh'), '#!/bin/sh\necho installed\n', { mode: 0o700 });

        const tarResult = Bun.spawnSync(['tar', '-czf', join(releaseDir, tarball), '-C', join(work, 'stage'), '.']);
        expect(tarResult.exitCode).toBe(0);
        const shaResult = Bun.spawnSync(['sha256sum', tarball], { cwd: releaseDir });
        expect(shaResult.exitCode).toBe(0);
        writeFileSync(join(releaseDir, `${tarball}.sha256`), shaResult.stdout.toString());

        const tty = makeTtyInput('\n');
        const result = runBash(
            `id() { if [ "$1" = -u ]; then echo 0; else echo root; fi; }
             home_owner_uid() { echo 1044; }
             lookup_passwd() { printf 'clowdy:x:1044:1044::%s:/bin/bash\\n' '${newHome}'; }
             ensure_linux_host_dependencies() { :; }
             runuser() {
                 printf 'tmp=%s\\n' "$TMP_DIR" >'${logFile}'
                 printf 'args=%s\\n' "$*" >>'${logFile}'
             }
             install_linux reforma-ai/clowdy stable`,
            {
                CLOWDY_TTY: tty,
                CLOWDY_RELEASE_URL: `file://${releaseDir}`,
                CLOWDY_VERSION: '9.9.9',
                TMPDIR: privateTmp,
            }
        );

        expect(result.code).toBe(0);
        const log = readFileSync(logFile, 'utf8');
        expect(log).toContain('tmp=/tmp/clowdy-install.');
        expect(log).not.toContain(privateTmp);
        expect(log).toContain('args=-u clowdy -- env -i');
        expect(log).toContain('/unpacked/clowdy-server-9.9.9-linux-x64/install.sh');
    });

    test('remains compatible with pages.yml wrapper insertion after line 1', () => {
        const raw = readFileSync(script, 'utf8');
        const lines = raw.split('\n');
        expect(lines[0]).toBe('#!/usr/bin/env bash');

        const wrapped = join(work, 'wrapped-install.sh');
        writeFileSync(wrapped, [lines[0], "export CLOWDY_DEV_OTA_PUBLIC_KEY='test-key'", ...lines.slice(1)].join('\n'));

        const syntax = Bun.spawnSync(['bash', '-n', wrapped]);
        expect(syntax.exitCode).toBe(0);

        const sourced = Bun.spawnSync(
            ['bash', '-c', `. "${wrapped}"\nprintf 'KEY=%s\\n' "$CLOWDY_DEV_OTA_PUBLIC_KEY"`],
            { env: { PATH: process.env.PATH ?? '', HOME: work, CLOWDY_INSTALL_SOURCE_ONLY: '1' } }
        );
        expect(sourced.exitCode).toBe(0);
        expect(sourced.stdout.toString()).toBe('KEY=test-key\n');
    });

    test('reads Enter from real /dev/tty even when stdin is piped like curl | bash', () => {
        const py = Bun.spawnSync(
            [
                'python3',
                '-c',
                `import os, pty, select, subprocess, sys
master, slave = pty.openpty()
stdin_r, stdin_w = os.pipe()
os.close(stdin_w)  # EOF on piped stdin, simulating curl | bash
cmd = [
    'bash', '-c',
    '. "' + sys.argv[1] + '"\\n'
    'id() { if [ "$1" = -u ]; then echo 0; else echo root; fi; }\\n'
    'lookup_passwd() { :; }\\n'
    'resolve_linux_install_user\\n'
    'printf "RESULT=%s\\\\n" "$INSTALL_USER"\\n'
]
env = os.environ.copy()
env['CLOWDY_INSTALL_SOURCE_ONLY'] = '1'
env['HOME'] = sys.argv[2]
def preexec():
    os.setsid()
    import fcntl, termios
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
proc = subprocess.Popen(cmd, stdin=stdin_r, stdout=slave, stderr=slave, env=env, preexec_fn=preexec)
os.close(stdin_r)
os.close(slave)
buf = b''
sent = False
while True:
    r, _, _ = select.select([master], [], [], 5.0)
    if not r:
        break
    try:
        chunk = os.read(master, 4096)
    except OSError:
        break
    if not chunk:
        break
    buf += chunk
    if not sent and b'[Y/n]' in buf:
        os.write(master, b'\\n')
        sent = True
proc.wait(timeout=5)
os.close(master)
sys.stdout.buffer.write(buf)
sys.exit(proc.returncode)
`,
                script,
                work,
            ],
            { env: process.env }
        );

        const output = py.stdout.toString();
        expect(py.exitCode).toBe(0);
        expect(output).toContain("Create a non-root user 'clowdy' and install Clowdy under it? [Y/n]");
        expect(output).toContain('RESULT=clowdy');
    });

    test('installer run_server_installer_as_user passes --pty to runuser when a controlling terminal is attached', () => {
        const tmp = join(work, 'tmp-pty-install');
        const pkgDir = join(tmp, 'unpacked', 'clowdy-server-1.0.0-linux-x64');
        const newHome = join(work, 'home-pty-install');
        const fakeBin = join(work, 'fake-pty-install-bin');
        const logFile = join(work, 'install-pty.log');

        mkdirSync(pkgDir, { recursive: true });
        mkdirSync(newHome, { recursive: true });
        mkdirSync(fakeBin, { recursive: true });
        writeFileSync(join(pkgDir, 'install.sh'), '#!/bin/sh\necho ok\n', { mode: 0o700 });
        writeFileSync(
            join(fakeBin, 'runuser'),
            `#!/bin/sh
if [ "$1" = "--help" ]; then echo " -P, --pty"; exit 0; fi
printf 'args=%s\\n' "$*" >'${logFile}'
`,
            { mode: 0o755 }
        );

        const py = Bun.spawnSync(
            [
                'python3',
                '-c',
                `import os, pty, select, subprocess, sys, fcntl, termios
master, slave = pty.openpty()
cmd = [
    'bash', '-c',
    '. "' + sys.argv[1] + '"\\n'
    'TMP_DIR="' + sys.argv[2] + '"\\n'
    'ensure_admin_path() { :; }\\n'
    'ensure_linux_host_dependencies() { :; }\\n'
    'home_owner_uid() { echo 1048; }\\n'
    'lookup_passwd() { printf "clowdy:x:1048:1048::%s:/bin/bash\\\\n" "' + sys.argv[3] + '"; }\\n'
    'run_server_installer_as_user clowdy "' + sys.argv[4] + '"\\n'
]
env = os.environ.copy()
env['CLOWDY_INSTALL_SOURCE_ONLY'] = '1'
env['CLOWDY_SERVER_NO_LINGER_BOOTSTRAP'] = '1'
env['HOME'] = sys.argv[5]
env['PATH'] = sys.argv[6] + ':' + env.get('PATH', '')
env.pop('CLOWDY_TTY', None)
def preexec():
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, env=env, preexec_fn=preexec)
os.close(slave)
while True:
    r, _, _ = select.select([master], [], [], 3.0)
    if not r: break
    try:
        if not os.read(master, 4096): break
    except OSError:
        break
proc.wait(timeout=3)
os.close(master)
sys.exit(proc.returncode)
`,
                script,
                tmp,
                newHome,
                pkgDir,
                work,
                fakeBin,
            ],
            { env: process.env }
        );

        expect(py.exitCode).toBe(0);
        expect(readFileSync(logFile, 'utf8')).toContain('args=--pty -u clowdy -- env -i');
    });

    test('configures sudo/wheel group for newly created daemon users with optional interactive passwd prompt', () => {
        const logFile = join(work, 'sudo-setup.log');

        // Wheel fallback when sudo group is absent, Enter skips passwd cleanly.
        const skipTty = makeTtyInput('\n');
        const skipped = runBash(
            `lookup_group() { if [ "$1" = wheel ]; then echo 'wheel:x:10:'; fi; }
             usermod() { printf 'usermod:%s\\n' "$*" >'${logFile}'; }
             passwd() { printf 'passwd:%s\\n' "$*" >>'${logFile}'; }
             maybe_configure_sudo_password clowdy`,
            { CLOWDY_TTY: skipTty }
        );
        expect(skipped.code).toBe(0);
        expect(skipped.err).toContain("Set a sudo password for 'clowdy' now? [y/N] ");
        expect(skipped.out).toContain('run: passwd clowdy');
        expect(readFileSync(logFile, 'utf8')).toBe('usermod:-aG wheel clowdy\n');

        // Answering y invokes passwd; a failing passwd still exits 0 with the reminder.
        const yesTty = makeTtyInput('y\n');
        const ranPasswd = runBash(
            `lookup_group() { if [ "$1" = sudo ]; then echo 'sudo:x:27:'; fi; }
             usermod() { printf 'usermod:%s\\n' "$*" >'${logFile}'; }
             passwd() { printf 'passwd:%s\\n' "$*" >>'${logFile}'; return 1; }
             maybe_configure_sudo_password clowdy`,
            { CLOWDY_TTY: yesTty }
        );
        expect(ranPasswd.code).toBe(0);
        expect(ranPasswd.out).toContain('Note: password was not set.');
        expect(readFileSync(logFile, 'utf8')).toBe('usermod:-aG sudo clowdy\npasswd:clowdy\n');

        // EOF on optional password prompt does not fail the install.
        const eofTty = makeTtyInput('');
        const eofRes = runBash(
            `lookup_group() { if [ "$1" = sudo ]; then echo 'sudo:x:27:'; fi; }
             usermod() { :; }
             passwd() { return 99; }
             maybe_configure_sudo_password clowdy`,
            { CLOWDY_TTY: eofTty }
        );
        expect(eofRes.code).toBe(0);
        expect(eofRes.out).toContain('run: passwd clowdy');

        // Backend-only role does not grant sudo or prompt for passwd.
        const tmp = join(work, 'tmp-backend-user');
        const pkgDir = join(tmp, 'unpacked', 'clowdy-server-1.0.0-linux-x64');
        const backendHome = join(work, 'home-backend');
        const backendLog = join(work, 'backend-sudo.log');
        mkdirSync(pkgDir, { recursive: true });
        writeFileSync(join(pkgDir, 'install.sh'), '#!/bin/sh\necho ok\n', { mode: 0o700 });
        const backendRes = runBash(
            `TMP_DIR='${tmp}'
             CREATED=0
             ensure_linux_host_dependencies() { :; }
             home_owner_uid() { echo 1060; }
             lookup_passwd() { if [ "$CREATED" = 1 ]; then printf 'clowdy:x:1060:1060::%s:/bin/bash\\n' '${backendHome}'; fi; }
             useradd() { mkdir -p '${backendHome}'; CREATED=1; }
             usermod() { printf 'usermod:%s\\n' "$*" >>'${backendLog}'; }
             runuser() { :; }
             run_server_installer_as_user clowdy '${pkgDir}' --roles backend`,
            { CLOWDY_SERVER_ROLES: 'backend' }
        );
        expect(backendRes.code).toBe(0);
        expect(existsSync(backendLog)).toBe(false);
    });
});

describe('scripts/install.sh root CLI wrapper', () => {
    test('forwards commands as target user, isolates TTY with --pty, switches out of root HOME, and handles uninstall cleanup safely', async () => {
        const targetHome = join(work, 'home-clowdy');
        const targetBin = join(targetHome, '.local', 'bin', 'clowdy-server');
        const runtimeBase = join(work, 'run-user');
        const runtimeUserDir = join(runtimeBase, '1050');
        const busSocket = join(runtimeUserDir, 'bus');
        const fakeBin = join(work, 'fake-bin');
        const logFile = join(work, 'wrapper.log');

        mkdirSync(join(targetHome, '.local', 'bin'), { recursive: true });
        mkdirSync(runtimeUserDir, { recursive: true });
        mkdirSync(fakeBin, { recursive: true });
        writeFileSync(targetBin, '#!/bin/sh\necho target\n', { mode: 0o755 });
        writeFileSync(join(fakeBin, 'id'), '#!/bin/sh\necho 0\n', { mode: 0o755 });
        writeFileSync(
            join(fakeBin, 'getent'),
            `#!/bin/sh\nprintf 'clowdy:x:1050:1050::%s:/bin/bash\\n' '${targetHome}'\n`,
            { mode: 0o755 }
        );
        writeFileSync(
            join(fakeBin, 'runuser'),
            `#!/bin/sh
if [ "$1" = "--help" ]; then echo " -P, --pty"; exit 0; fi
printf 'pwd=%s\\nargs=%s\\n' "$PWD" "$*" >>'${logFile}'
case "$*" in
    *" uninstall --fail"*) exit 3 ;;
    *" uninstall --purge"*) rm -f '${targetBin}'; exit 0 ;;
esac
exit 0
`,
            { mode: 0o755 }
        );

        const created = runBash('install_root_cli_wrapper clowdy');
        expect(created.code).toBe(0);
        const wrapper = join(work, '.local', 'bin', 'clowdy-server');
        expect(Bun.spawnSync(['bash', '-n', wrapper]).exitCode).toBe(0);

        const busServer = createServer();
        await new Promise<void>(resolveReady => busServer.listen(busSocket, resolveReady));

        try {
            const pair = Bun.spawnSync([wrapper, 'pair', '--code', 'ABCD-1234'], {
                cwd: work,
                env: {
                    PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
                    CLOWDY_SERVER_RUNTIME_BASE: runtimeBase,
                    CLOWDY_TTY: '/nonexistent/tty',
                    XDG_RUNTIME_DIR: '/run/user/0',
                },
            });
            expect(pair.exitCode).toBe(0);
            const pairLog = readFileSync(logFile, 'utf8');
            expect(pairLog).toContain(`pwd=${targetHome}`);
            expect(pairLog).toContain(`HOME=${targetHome}`);
            expect(pairLog).toContain(`XDG_RUNTIME_DIR=${runtimeUserDir}`);
            expect(pairLog).toContain(`DBUS_SESSION_BUS_ADDRESS=unix:path=${busSocket}`);
            expect(pairLog).not.toContain('/run/user/0');
            expect(pairLog).not.toContain('--pty');
            expect(pairLog).toContain(`${targetBin} pair --code ABCD-1234`);

            // Under a controlling TTY, wrapper passes --pty even when stdin/stdout/stderr are redirected to /dev/null.
            const ptyLog = join(work, 'pty-wrapper.log');
            writeFileSync(
                join(fakeBin, 'runuser'),
                `#!/bin/sh
if [ "$1" = "--help" ]; then echo " -P, --pty"; exit 0; fi
printf 'args=%s\\n' "$*" >'${ptyLog}'
`,
                { mode: 0o755 }
            );
            const ptyCheck = Bun.spawnSync(
                [
                    'python3',
                    '-c',
                    `import os, pty, subprocess, sys, fcntl, termios
master, slave = pty.openpty()
env = os.environ.copy()
env['PATH'] = sys.argv[2] + ':' + env.get('PATH', '')
env.pop('CLOWDY_TTY', None)
devnull = os.open(os.devnull, os.O_RDWR)
def preexec():
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
proc = subprocess.Popen([sys.argv[1], 'status'], stdin=devnull, stdout=devnull, stderr=devnull, env=env, preexec_fn=preexec)
os.close(devnull)
os.close(slave)
proc.wait(timeout=3)
os.close(master)
sys.exit(proc.returncode)
`,
                    wrapper,
                    fakeBin,
                ],
                { env: process.env }
            );
            expect(ptyCheck.exitCode).toBe(0);
            expect(readFileSync(ptyLog, 'utf8')).toContain('args=--pty -u clowdy -- env -i');

            // Restore runuser mock for uninstall cases.
            writeFileSync(
                join(fakeBin, 'runuser'),
                `#!/bin/sh
if [ "$1" = "--help" ]; then echo " -P, --pty"; exit 0; fi
case "$*" in
    *" uninstall --fail-after-rm"*) rm -f '${targetBin}'; exit 3 ;;
    *" uninstall --fail"*) exit 3 ;;
    *" uninstall --purge"*) rm -f '${targetBin}'; exit 0 ;;
esac
exit 0
`,
                { mode: 0o755 }
            );

            // Failed uninstall must keep the wrapper intact even if the target binary was already removed.
            const failedAfterRm = Bun.spawnSync([wrapper, 'uninstall', '--fail-after-rm'], {
                cwd: work,
                env: {
                    PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
                    CLOWDY_SERVER_RUNTIME_BASE: runtimeBase,
                    CLOWDY_TTY: '/nonexistent/tty',
                },
            });
            expect(failedAfterRm.exitCode).toBe(3);
            expect(existsSync(targetBin)).toBe(false);
            expect(existsSync(wrapper)).toBe(true);
            writeFileSync(targetBin, '#!/bin/sh\necho target\n', { mode: 0o755 });

            // Successful uninstall that leaves the target binary in place must keep the wrapper intact.
            const keptUninstall = Bun.spawnSync([wrapper, 'uninstall', '--dry-run'], {
                cwd: work,
                env: {
                    PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
                    CLOWDY_SERVER_RUNTIME_BASE: runtimeBase,
                    CLOWDY_TTY: '/nonexistent/tty',
                },
            });
            expect(keptUninstall.exitCode).toBe(0);
            expect(existsSync(targetBin)).toBe(true);
            expect(existsSync(wrapper)).toBe(true);

            // Successful uninstall that removes the target binary removes the wrapper too.
            const fullUninstall = Bun.spawnSync([wrapper, 'uninstall', '--purge'], {
                cwd: work,
                env: {
                    PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
                    CLOWDY_SERVER_RUNTIME_BASE: runtimeBase,
                    CLOWDY_TTY: '/nonexistent/tty',
                },
            });
            expect(fullUninstall.exitCode).toBe(0);
            expect(existsSync(targetBin)).toBe(false);
            expect(existsSync(wrapper)).toBe(false);
        } finally {
            await new Promise<void>(resolveClosed => busServer.close(() => resolveClosed()));
        }
    });

    test('wrapper falls back to su when runuser is unavailable', () => {
        const targetHome = join(work, 'home-su');
        const targetBin = join(targetHome, '.local', 'bin', 'clowdy-server');
        const fakeBin = join(work, 'fake-su-bin');
        const logFile = join(work, 'su-wrapper.log');

        mkdirSync(join(targetHome, '.local', 'bin'), { recursive: true });
        mkdirSync(fakeBin, { recursive: true });
        writeFileSync(targetBin, '#!/bin/sh\necho target\n', { mode: 0o755 });
        writeFileSync(join(fakeBin, 'id'), '#!/bin/sh\necho 0\n', { mode: 0o755 });
        writeFileSync(
            join(fakeBin, 'getent'),
            `#!/bin/sh\nprintf 'clowdy:x:1051:1051::%s:/bin/bash\\n' '${targetHome}'\n`,
            { mode: 0o755 }
        );
        writeFileSync(
            join(fakeBin, 'su'),
            `#!/bin/sh\nif [ "$1" = "--help" ]; then exit 0; fi\nprintf 'su:%s\\n' "$*" >'${logFile}'\n`,
            { mode: 0o755 }
        );

        expect(runBash('install_root_cli_wrapper clowdy').code).toBe(0);
        const wrapper = join(work, '.local', 'bin', 'clowdy-server');

        // Shadow runuser via a wrapper PATH where only fakeBin + essential coreutils exist.
        const helperBin = join(work, 'no-runuser-bin');
        mkdirSync(helperBin, { recursive: true });
        for (const tool of ['bash', 'env', 'awk', 'grep', 'rm']) {
            const found = Bun.which(tool);
            if (found) writeFileSync(join(helperBin, tool), `#!/bin/sh\nexec '${found}' "$@"\n`, { mode: 0o755 });
        }

        // Test wrapper's su path by temporarily ensuring `command -v runuser` fails.
        const patched = join(work, 'patched-wrapper');
        writeFileSync(
            patched,
            readFileSync(wrapper, 'utf8').replace('PATH="$PATH:/usr/sbin"', ':').replace('PATH="$PATH:/sbin"', ':'),
            { mode: 0o755 }
        );

        const res = Bun.spawnSync([patched, 'status'], {
            cwd: work,
            env: { PATH: `${fakeBin}:${helperBin}`, POSIXLY_CORRECT: '1', CLOWDY_TTY: '/nonexistent/tty' },
        });
        expect(res.exitCode).toBe(0);
        const log = readFileSync(logFile, 'utf8');
        expect(log).toContain('su:-s /bin/sh -c exec env -i "$@" clowdy -- sh');
        expect(log).toContain(`HOME=${targetHome}`);
        expect(log).toContain(`${targetBin} status`);
    });

    test('explains clearly when upgrade or --ca points to a file inside root HOME while allowing --sha256 with /tmp tarball', () => {
        const targetHome = join(work, 'home-clowdy');
        const targetBin = join(targetHome, '.local', 'bin', 'clowdy-server');
        const fakeBin = join(work, 'fake-upgrade-bin');
        const logFile = join(work, 'upgrade-ok.log');

        mkdirSync(join(targetHome, '.local', 'bin'), { recursive: true });
        mkdirSync(fakeBin, { recursive: true });
        writeFileSync(targetBin, '#!/bin/sh\necho target\n', { mode: 0o755 });
        writeFileSync(join(fakeBin, 'id'), '#!/bin/sh\necho 0\n', { mode: 0o755 });
        writeFileSync(
            join(fakeBin, 'getent'),
            `#!/bin/sh\nprintf 'clowdy:x:1052:1052::%s:/bin/bash\\n' '${targetHome}'\n`,
            { mode: 0o755 }
        );
        writeFileSync(
            join(fakeBin, 'runuser'),
            `#!/bin/sh\nif [ "$1" = "--help" ]; then exit 0; fi\nprintf '%s\\n' "$*" >'${logFile}'\n`,
            { mode: 0o755 }
        );

        expect(runBash('install_root_cli_wrapper clowdy').code).toBe(0);
        const wrapper = join(work, '.local', 'bin', 'clowdy-server');

        const relUpgrade = Bun.spawnSync([wrapper, 'upgrade', 'release.tar.gz'], {
            cwd: work,
            env: { PATH: `${fakeBin}:${process.env.PATH ?? ''}`, CLOWDY_TTY: '/nonexistent/tty' },
        });
        expect(relUpgrade.exitCode).toBe(1);
        expect(relUpgrade.stderr.toString()).toContain(`cannot read. Move it to a shared location`);

        const shaWithTmp = Bun.spawnSync([wrapper, 'upgrade', '--sha256', 'deadbeef', '/tmp/release.tar.gz'], {
            cwd: work,
            env: { PATH: `${fakeBin}:${process.env.PATH ?? ''}`, CLOWDY_TTY: '/nonexistent/tty' },
        });
        expect(shaWithTmp.exitCode).toBe(0);
        expect(readFileSync(logFile, 'utf8')).toContain('upgrade --sha256 deadbeef /tmp/release.tar.gz');

        const shaWithRootRel = Bun.spawnSync([wrapper, 'upgrade', '--sha256', 'deadbeef', 'release.tar.gz'], {
            cwd: work,
            env: { PATH: `${fakeBin}:${process.env.PATH ?? ''}`, CLOWDY_TTY: '/nonexistent/tty' },
        });
        expect(shaWithRootRel.exitCode).toBe(1);
        expect(shaWithRootRel.stderr.toString()).toContain(`cannot read. Move it to a shared location`);

        const absCa = Bun.spawnSync([wrapper, 'pair', '--ca', join(work, 'ca.pem')], {
            cwd: '/tmp',
            env: { PATH: `${fakeBin}:${process.env.PATH ?? ''}`, CLOWDY_TTY: '/nonexistent/tty' },
        });
        expect(absCa.exitCode).toBe(1);
        expect(absCa.stderr.toString()).toContain(`cannot read. Move it to a shared location`);
    });

    test('does not overwrite an existing non-wrapper clowdy-server binary', () => {
        const binDir = join(work, '.local', 'bin');
        const existing = join(binDir, 'clowdy-server');
        mkdirSync(binDir, { recursive: true });
        writeFileSync(existing, '#!/bin/sh\necho custom\n', { mode: 0o755 });

        const result = runBash('install_root_cli_wrapper clowdy');
        expect(result.code).toBe(1);
        expect(result.out).toContain('already exists and was not replaced');
        expect(readFileSync(existing, 'utf8')).toBe('#!/bin/sh\necho custom\n');
    });

    test('refuses to run as a non-root user', () => {
        const fakeBin = join(work, 'fake-nonroot-bin');
        mkdirSync(fakeBin, { recursive: true });
        writeFileSync(join(fakeBin, 'id'), '#!/bin/sh\necho 1000\n', { mode: 0o755 });

        expect(runBash('install_root_cli_wrapper clowdy').code).toBe(0);
        const wrapper = join(work, '.local', 'bin', 'clowdy-server');
        const result = Bun.spawnSync([wrapper, 'status'], {
            env: { PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
        });
        expect(result.exitCode).toBe(1);
        expect(result.stderr.toString()).toContain('must be run as root');
    });
});
