/**
 * The systemd user unit of the Linux server package (`clowdy-daemon.service`), as text. Pure on purpose: `clowdy-server` asks the bundled Bun
 * for it (`ctl.ts unit`) so that paths with spaces or a `%` are escaped by tested code instead of a shell heredoc.
 */
import { join } from 'node:path';

export const UNIT_NAME = 'clowdy-daemon.service';
/** The collaboration backend role (`daemon/backend.js`), a unit of its own beside the daemon's. */
export const BACKEND_UNIT_NAME = 'clowdy-backend.service';

function managedServerEnvironment(serverDir: string, envFile?: string): string {
    const args = ['/usr/bin/env', '-u', 'CLOWDY_SERVER_BACKGROUND', `CLOWDY_SERVER_DIR=${serverDir}`];
    if (envFile) args.push(`CLOWDY_SERVER_ENV_FILE=${envFile}`);
    return args.map(systemdWord).join(' ');
}

/**
 * Where the backend role keeps its data when its settings file names no `CLOWDY_BACKEND_DATA_DIR`: a `backend` folder beside the daemon's
 * default one, as the desktop app's local backend does (`backendDataDir` in `packages/protocol`). Never the daemon's own folder.
 */
export function backendDataDefault(home: string): string {
    return join(home, '.local/share/clowdy/backend');
}

export interface UnitOptions {
    /** The home folder of the account that runs the service. */
    home: string;
    /** `<home>/.local/share/clowdy/server`: its `current` link names the release the service runs, so an upgrade changes no path in the unit. */
    serverDir: string;
    /** Optional `KEY=value` file of the account's own settings (`CLOWDY_ENGINE`, a data folder, API keys), read after the unit's own variables. */
    envFile: string;
}

/**
 * The folders a daemon's `PATH` gets: where an agent installed for the account lives (`claude`, `codex`) and the usual system ones. A service does not
 * read a login shell's profile, so without these an agent installed under the home folder is not found.
 */
export function servicePath(home: string): string[] {
    return [
        join(home, '.local/bin'),
        join(home, '.bun/bin'),
        join(home, '.cargo/bin'),
        join(home, '.npm-global/bin'),
        join(home, '.claude/local'),
        '/usr/local/sbin',
        '/usr/local/bin',
        '/usr/sbin',
        '/usr/bin',
        '/sbin',
        '/bin',
    ];
}

/** A value with a character a unit file cannot carry: a newline would start a new line of the file. */
function checked(value: string, what: string): string {
    if (/[\0\r\n]/.test(value)) throw new Error(`${what} must not contain a newline: ${JSON.stringify(value)}`);

    return value;
}

/**
 * One word of an `ExecStart=` or an `Environment=` value. systemd expands `%x` specifiers and `$VAR` in them, so `%` and `$` are doubled
 * (`$$` is a replacement pattern of `replaceAll`, hence the function); a word with white space, a quote, or a backslash is double-quoted
 * with those escaped.
 */
export function systemdWord(value: string): string {
    const text = checked(value, 'A unit value')
        .replaceAll('%', '%%')
        .replaceAll('$', () => '$$');

    if (!/[\s"'\\]/.test(text)) return text;

    return `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

/** A path for `EnvironmentFile=`, which takes the whole value as one path: only specifiers are expanded. */
function systemdPath(value: string): string {
    return checked(value, 'A unit path').replaceAll('%', '%%');
}

// Path-list directives expand specifiers, but do not expand ExecStart's dollar variables. The leading `-` skips a folder that does not exist yet
// (a configured projects root not created so far): without it systemd refuses to start the service at all (status 226/NAMESPACE).
function writablePath(value: string): string {
    return `"-${checked(value, 'A writable path').replaceAll('%', '%%').replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

/**
 * The daemon's unit has no systemd hardening on purpose. Its terminals, agents and installers work with the rights of the account, `apt` and `sudo`
 * included. In a user unit every such setting takes them away, for root too: the mount ones (`ProtectSystem`, `PrivateTmp`, `ProtectKernelTunables`,
 * `ProtectControlGroups`) put the service in a user namespace with one mapped user, and the seccomp ones (`RestrictSUIDSGID`, `LockPersonality`,
 * `RestrictRealtime`) imply `NoNewPrivileges` for an account that is not root. The backend runs no tools, so its unit keeps them.
 */
export function renderUnit({ home, serverDir, envFile }: UnitOptions): string {
    const current = join(serverDir, 'current');
    const environment = (name: string, value: string) => `Environment=${systemdWord(`${name}=${value}`)}`;

    return `${[
        '# Written by clowdy-server (install and every upgrade): keep your own settings in the environment file below, not here.',
        '[Unit]',
        'Description=Clowdy daemon',
        // A daemon that cannot start (a broken release, a lock held by someone else) stops being retried after ten tries in two minutes.
        'StartLimitIntervalSec=120',
        'StartLimitBurst=10',
        '',
        '[Service]',
        'Type=simple',
        'UMask=0077',
        // Closes the data folder to everyone else before every start, also after the account moved it with CLOWDY_DATA_DIR in its settings file; a
        // failure here (a folder that is not the account's) prevents the daemon from starting.
        `ExecStartPre=${systemdWord(join(current, 'bin/clowdy-server'))} prepare-data`,
        `ExecStart=${managedServerEnvironment(serverDir, envFile)} ${systemdWord(join(current, 'bun/bun'))} ${systemdWord(join(current, 'daemon/main.js'))}`,
        // This also installs the timer when an older clowdy-server upgraded to this package and wrote its new daemon unit.
        `ExecStartPost=-${managedServerEnvironment(serverDir, envFile)} ${systemdWord(join(current, 'bin/clowdy-server'))} auto-update setup`,
        environment('CLOWDY_SYSTEM_SKILLS_DIR', join(current, 'system-skills')),
        environment('CLOWDY_RG', join(current, 'rg')),
        environment('PATH', servicePath(home).join(':')),
        `EnvironmentFile=-${systemdPath(envFile)}`,
        `WorkingDirectory=${systemdPath(home)}`,
        'Restart=on-failure',
        'RestartSec=2',
        // The daemon gives its runs 10 s to stop and each agent 5 s more, then exits; systemd kills what is left after this.
        'TimeoutStopSec=45',
        'SyslogIdentifier=clowdy-daemon',
        '',
        '[Install]',
        'WantedBy=default.target',
    ].join('\n')}\n`;
}

export function renderAutoUpdateService({ home, serverDir, envFile }: UnitOptions): string {
    const current = join(serverDir, 'current');
    return `${[
        '# Written by clowdy-server. Automatic updates use a service separate from the daemon they restart.',
        '[Unit]',
        'Description=Check for a Clowdy server update',
        `ConditionPathExists=${systemdPath(join(current, 'RELEASE-SOURCE.json'))}`,
        '',
        '[Service]',
        'Type=oneshot',
        'UMask=0077',
        // A verified release can wait for long-running chats without timing out the oneshot worker.
        'TimeoutStartSec=infinity',
        `Environment=${systemdWord(`PATH=${servicePath(home).join(':')}`)}`,
        `ExecStart=${managedServerEnvironment(serverDir, envFile)} ${systemdWord(join(current, 'bin/clowdy-server'))} auto-update check`,
    ].join('\n')}\n`;
}

export function renderAutoUpdateTimer(): string {
    return `${[
        '# Written by clowdy-server.',
        '[Unit]',
        'Description=Check for Clowdy server updates periodically',
        '',
        '[Timer]',
        'OnActiveSec=5min',
        'OnUnitInactiveSec=1h',
        'RandomizedDelaySec=10min',
        '',
        '[Install]',
        'WantedBy=timers.target',
    ].join('\n')}\n`;
}

export interface BackendUnitOptions {
    home: string;
    serverDir: string;
    /** The backend's own `KEY=value` file (`CLOWDY_BACKEND_DATA_DIR`, host, TLS), separate from the daemon's: the two roles share no settings. */
    envFile: string;
    dataDir?: string;
}

/**
 * The backend role's unit. It runs no agents, so it gets no tool `PATH`, system skills or ripgrep. `prepare-data` must succeed: it refuses a
 * data folder that is the daemon's own, the home folder or `/`, and the backend does not start on one.
 */
export function renderBackendUnit({
    home,
    serverDir,
    envFile,
    dataDir = backendDataDefault(home),
}: BackendUnitOptions): string {
    const current = join(serverDir, 'current');

    return `${[
        '# Written by clowdy-server (install, roles and every upgrade): keep your own settings in the environment file below, not here.',
        '[Unit]',
        'Description=Clowdy collaboration backend',
        'StartLimitIntervalSec=120',
        'StartLimitBurst=10',
        '',
        '[Service]',
        'Type=simple',
        'UMask=0077',
        'NoNewPrivileges=yes',
        'PrivateTmp=yes',
        'ProtectSystem=strict',
        'ProtectHome=no',
        'ProtectKernelTunables=yes',
        'ProtectControlGroups=yes',
        'RestrictSUIDSGID=yes',
        'LockPersonality=yes',
        'RestrictRealtime=yes',

        `ReadWritePaths=${writablePath(dataDir)}`,
        `ExecStartPre=${systemdWord(join(current, 'bin/clowdy-server'))} backend prepare-data`,
        `ExecStart=${systemdWord(join(current, 'bun/bun'))} ${systemdWord(join(current, 'daemon/backend.js'))}`,
        `Environment=${systemdWord(`CLOWDY_BACKEND_DATA_DIR=${backendDataDefault(home)}`)}`,
        `EnvironmentFile=-${systemdPath(envFile)}`,
        `WorkingDirectory=${systemdPath(home)}`,
        'Restart=on-failure',
        'RestartSec=2',
        'TimeoutStopSec=15',
        'SyslogIdentifier=clowdy-backend',
        '',
        '[Install]',
        'WantedBy=default.target',
    ].join('\n')}\n`;
}
