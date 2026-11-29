/**
 * The systemd user unit of the Linux server package (`clowdy-daemon.service`), as text. Pure on purpose: `clowdy-server` asks the bundled Bun
 * for it (`ctl.ts unit`) so that paths with spaces or a `%` are escaped by tested code instead of a shell heredoc.
 */
import { join } from 'node:path';

export const UNIT_NAME = 'clowdy-daemon.service';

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
        // Closes the data folder to everyone else before every start, also after the account moved it with CLOWDY_DATA_DIR in its settings file; a
        // failure here (a folder that is not the account's) does not keep the daemon from starting.
        `ExecStartPre=-${systemdWord(join(current, 'bin/clowdy-server'))} prepare-data`,
        `ExecStart=${systemdWord(join(current, 'bun/bun'))} ${systemdWord(join(current, 'daemon/main.js'))}`,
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
