import { describe, expect, test } from 'bun:test';

import { renderAutoUpdateService, renderBackendUnit, renderUnit, servicePath, systemdWord } from './unit';

const options = {
    home: '/home/me',
    serverDir: '/home/me/.local/share/clowdy/server',
    envFile: '/home/me/.config/clowdy/server.env',
};

describe('the unit file', () => {
    const unit = renderUnit(options);

    test('runs the bundled Bun on the daemon through the `current` link, so an upgrade changes no path', () => {
        expect(unit).toContain(
            'ExecStart=/usr/bin/env -u CLOWDY_SERVER_BACKGROUND CLOWDY_SERVER_DIR=/home/me/.local/share/clowdy/server CLOWDY_SERVER_ENV_FILE=/home/me/.config/clowdy/server.env /home/me/.local/share/clowdy/server/current/bun/bun /home/me/.local/share/clowdy/server/current/daemon/main.js\n'
        );
        expect(unit).toContain(
            'Environment=CLOWDY_SYSTEM_SKILLS_DIR=/home/me/.local/share/clowdy/server/current/system-skills\n'
        );
        expect(unit).toContain('Environment=CLOWDY_RG=/home/me/.local/share/clowdy/server/current/rg\n');
    });

    test('closes the data folder before every start, and refuses startup when that fails', () => {
        const lines = unit.split('\n');

        expect(lines).toContain(
            'ExecStartPre=/home/me/.local/share/clowdy/server/current/bin/clowdy-server prepare-data'
        );
        expect(lines.findIndex(line => line.startsWith('ExecStartPre='))).toBeLessThan(
            lines.findIndex(line => line.startsWith('ExecStart='))
        );
    });

    test('restarts a daemon that died, and gives it time to stop its runs and agents', () => {
        expect(unit).toContain('Restart=on-failure\n');
        expect(unit).toContain('RestartSec=2\n');
        expect(unit).toContain('TimeoutStopSec=45\n');
    });

    test('is wanted by the default target of the user manager, which lingering keeps up', () => {
        expect(unit).toContain('[Install]\nWantedBy=default.target\n');
    });

    test('reads the account`s own settings after its own variables, and tolerates a missing file', () => {
        const lines = unit.split('\n');

        expect(lines.indexOf(`EnvironmentFile=-${options.envFile}`)).toBeGreaterThan(
            lines.findIndex(line => line.startsWith('Environment=PATH='))
        );
    });

    test('puts the folders of the account`s own tools on the PATH ahead of the system ones', () => {
        const path = servicePath('/home/me');

        expect(path.indexOf('/home/me/.local/bin')).toBeLessThan(path.indexOf('/usr/bin'));
        expect(unit).toContain('Environment=PATH=/home/me/.local/bin:');
        expect(unit).toContain(':/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin\n');
    });

    test('stops retrying a daemon that cannot start', () => {
        expect(unit).toContain('StartLimitIntervalSec=120\nStartLimitBurst=10\n');
    });

    test('names no token and no port: the daemon picks its own at every start', () => {
        expect(unit).not.toMatch(/TOKEN|CLOWDY_PORT|CLOWDY_DATA_DIR/);
    });
});

describe('systemd words', () => {
    test('leave a plain path alone', () => {
        expect(systemdWord('/home/me/bun')).toBe('/home/me/bun');
    });

    test('quote a path with a space, and double the characters systemd expands', () => {
        expect(systemdWord('/home/my name/bun')).toBe('"/home/my name/bun"');
        expect(systemdWord('/srv/100%/bun')).toBe('/srv/100%%/bun');
        expect(systemdWord('/srv/$HOME/bun')).toBe('/srv/$$HOME/bun');
        expect(systemdWord('a "quoted" word')).toBe('"a \\"quoted\\" word"');
    });

    test('refuse a newline, which would start another line of the file', () => {
        expect(() => systemdWord('/home/me\nExecStartPre=/bin/evil')).toThrow('newline');
    });

    test('keep a home folder with a space in one word of ExecStart and in the variables', () => {
        const unit = renderUnit({
            home: '/home/my name',
            serverDir: '/home/my name/server',
            envFile: '/home/my name/server.env',
        });

        expect(unit).toContain(
            'ExecStart=/usr/bin/env -u CLOWDY_SERVER_BACKGROUND "CLOWDY_SERVER_DIR=/home/my name/server" "CLOWDY_SERVER_ENV_FILE=/home/my name/server.env" "/home/my name/server/current/bun/bun" "/home/my name/server/current/daemon/main.js"\n'
        );
        expect(unit).toContain('ExecStartPre="/home/my name/server/current/bin/clowdy-server" prepare-data\n');
        expect(unit).toContain('Environment="CLOWDY_RG=/home/my name/server/current/rg"\n');
        expect(unit).toContain('EnvironmentFile=-/home/my name/server.env\n');
    });
});

test('the backend unit is hardened and writes only its data folder', () => {
    const lines = renderBackendUnit({ ...options, dataDir: '/srv/$data/100%' }).split('\n');

    for (const value of [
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
        'ReadWritePaths="-/srv/$data/100%%"',
    ])
        expect(lines).toContain(value);
});

test('the daemon unit takes no rights from its terminals, agents and installers: each such setting breaks apt or sudo', () => {
    const unit = renderUnit(options);

    expect(unit).toContain('UMask=0077\n');
    expect(unit).not.toMatch(
        /^(NoNewPrivileges|Private|Protect|Restrict|Lock|ReadWritePaths|ReadOnlyPaths|SystemCall|Capability)/m
    );
});

test('the periodic update service can wait for active work without a oneshot startup timeout', () => {
    expect(renderAutoUpdateService(options)).toContain('TimeoutStartSec=infinity\n');
});
