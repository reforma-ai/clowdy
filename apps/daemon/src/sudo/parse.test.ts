import { describe, expect, test } from 'bun:test';

import { CARRY_NATIVE, parseSudoInvocation } from './parse';

describe('parseSudoInvocation', () => {
    test('exports CARRY_NATIVE = 86', () => {
        expect(CARRY_NATIVE).toBe(86);
    });

    test.each([
        [['-n', 'id']],
        [['--non-interactive', 'id']],
        [['-u', 'root', '-n', 'id']],
        [['-nv']],
        [['-h']],
        [['--help']],
        [['-V']],
        [['--version']],
        [['-k']],
        [['--reset-timestamp']],
        [['-K']],
        [['--remove-timestamp']],
        [['-v']],
        [['--validate']],
        [['-l']],
        [['--list']],
    ])('returns undefined for native passthrough invocation %j', args => {
        expect(parseSudoInvocation(args, '/work')).toBeUndefined();
    });

    test('parses a plain command with default root targetUser', () => {
        expect(parseSudoInvocation(['apt-get', 'install', '-y', 'curl'], '/tmp')).toEqual({
            targetUser: 'root',
            sudoFlags: [],
            envAssignments: [],
            preserveEnv: 'none',
            commandArgs: ['apt-get', 'install', '-y', 'curl'],
            displayCommand: 'sudo apt-get install -y curl',
            cwd: '/tmp',
        });
    });

    test('parses standard sudo options before the command and leaves command flags untouched', () => {
        expect(
            parseSudoInvocation(
                [
                    '-u',
                    'postgres',
                    '-g',
                    'staff',
                    '-E',
                    '-H',
                    '-P',
                    '-C',
                    '5',
                    '--',
                    'psql',
                    '-A',
                    '-i',
                    '-b',
                    '-c',
                    'select 1',
                ],
                '/srv'
            )
        ).toEqual({
            targetUser: 'postgres',
            sudoFlags: ['-u', 'postgres', '-g', 'staff', '-E', '-H', '-P', '-C', '5'],
            envAssignments: [],
            preserveEnv: 'all',
            commandArgs: ['psql', '-A', '-i', '-b', '-c', 'select 1'],
            displayCommand: "sudo -u postgres -g staff -E -H -P -C 5 psql -A -i -b -c 'select 1'",
            cwd: '/srv',
        });
    });

    test('extracts leading VAR=VALUE environment assignments before the command', () => {
        expect(
            parseSudoInvocation(
                ['-u', 'root', 'DEBIAN_FRONTEND=noninteractive', 'FOO=bar=baz', 'apt-get', 'install', '-y', 'jq'],
                '/tmp'
            )
        ).toEqual({
            targetUser: 'root',
            sudoFlags: ['-u', 'root'],
            envAssignments: ['DEBIAN_FRONTEND=noninteractive', 'FOO=bar=baz'],
            preserveEnv: 'none',
            commandArgs: ['apt-get', 'install', '-y', 'jq'],
            displayCommand: 'sudo -u root DEBIAN_FRONTEND=noninteractive FOO=bar=baz apt-get install -y jq',
            cwd: '/tmp',
        });
    });

    test('supports long options, inline values, preserveEnv lists, and short flag clusters', () => {
        expect(
            parseSudoInvocation(
                [
                    '--user=www-data',
                    '--group=www-data',
                    '--preserve-env=FOO,BAR',
                    '--set-home',
                    '--preserve-groups',
                    '--close-from=4',
                    'id',
                ],
                '/app'
            )
        ).toEqual({
            targetUser: 'www-data',
            sudoFlags: ['-u', 'www-data', '-g', 'www-data', '--preserve-env=FOO,BAR', '-H', '-P', '-C', '4'],
            envAssignments: [],
            preserveEnv: ['FOO', 'BAR'],
            commandArgs: ['id'],
            displayCommand: 'sudo -u www-data -g www-data --preserve-env=FOO,BAR -H -P -C 4 id',
            cwd: '/app',
        });

        expect(parseSudoInvocation(['-HEuadmin', 'ls', '-la'], '/app')).toEqual({
            targetUser: 'admin',
            sudoFlags: ['-H', '-E', '-u', 'admin'],
            envAssignments: [],
            preserveEnv: 'all',
            commandArgs: ['ls', '-la'],
            displayCommand: 'sudo -H -E -u admin ls -la',
            cwd: '/app',
        });
    });

    test.each([
        [['-A', 'id'], '-A (--askpass)'],
        [['--askpass', 'id'], '--askpass (-A)'],
        [['-S', 'id'], '-S (--stdin)'],
        [['--stdin', 'id'], '--stdin (-S)'],
        [['-p', 'pass:', 'id'], '-p (--prompt)'],
        [['--prompt=pass:', 'id'], '--prompt (-p)'],
        [['-i'], '-i (--login)'],
        [['--login'], '--login (-i)'],
        [['-s'], '-s (--shell)'],
        [['--shell'], '--shell (-s)'],
        [['-e', '/etc/hosts'], '-e (--edit)'],
        [['--edit', '/etc/hosts'], '--edit (-e)'],
        [['-b', 'sleep', '10'], '-b (--background)'],
        [['--background', 'sleep', '10'], '--background (-b)'],
        [['-HEi'], '-i (--login)'],
        [[], 'requires a command'],
        [['-u', 'root'], 'requires a command'],
        [['DEBIAN_FRONTEND=noninteractive'], 'requires a command'],
        [['--'], 'requires a command'],
        [['-u'], 'requires a value'],
        [['--user='], 'requires a value'],
        [['-C', 'abc', 'id'], 'non-negative integer'],
        [['--preserve-env=SUDO_ASKPASS', 'id'], 'cannot preserve SUDO_ASKPASS'],
        [['--preserve-env=FOO,CLOWDY_CLI_AUTH', 'id'], 'cannot preserve CLOWDY_CLI_AUTH'],
        [['--preserve-env=LD_PRELOAD', 'id'], 'cannot preserve LD_PRELOAD'],
        [['SUDO_ASKPASS=/tmp/x', 'id'], 'restricted environment variable SUDO_ASKPASS'],
        [['LD_PRELOAD=/tmp/x.so', 'id'], 'restricted environment variable LD_PRELOAD'],
        [['DYLD_INSERT_LIBRARIES=/tmp/x.dylib', 'id'], 'restricted environment variable DYLD_INSERT_LIBRARIES'],
        [['IFS=:', 'id'], 'restricted environment variable IFS'],
        [['BASH_ENV=/tmp/x', 'id'], 'restricted environment variable BASH_ENV'],
        [['ENV=/tmp/x', 'id'], 'restricted environment variable ENV'],
        [['PATH=/tmp/evil', 'id'], 'restricted environment variable PATH'],
        [['-Z', 'id'], 'Unsupported sudo option'],
        [['--chroot=/tmp', 'id'], 'Unsupported sudo option'],
    ])('rejects invalid or dangerous invocation %j', (args, expectedMessage) => {
        expect(() => parseSudoInvocation(args, '/work')).toThrow(expectedMessage);
    });

    test('refuses overlong commands instead of truncating them', () => {
        expect(() => parseSudoInvocation(['echo', 'a'.repeat(4100)], '/work')).toThrow(
            'exceeds the 4096-character limit'
        );
    });

    test('refuses Unicode bidi overrides and unsafe ASCII control characters in args, env, and cwd', () => {
        expect(() => parseSudoInvocation(['echo', 'safe\u202Eevil'], '/work')).toThrow(
            'unsupported Unicode directional characters'
        );
        expect(() => parseSudoInvocation(['echo', 'safe\u2066evil'], '/work')).toThrow(
            'unsupported Unicode directional characters'
        );
        expect(() => parseSudoInvocation(['FOO=a\u200Fb', 'id'], '/work')).toThrow(
            'unsupported Unicode directional characters'
        );
        expect(() => parseSudoInvocation(['id'], '/tmp/\u202Eevil')).toThrow(
            'unsupported Unicode directional characters'
        );
        expect(() => parseSudoInvocation(['echo', '\u001b[31mhi\u001b[0m'], '/work')).toThrow(
            'unsupported control characters'
        );
        expect(() => parseSudoInvocation(['echo', 'foo\rbar'], '/work')).toThrow('unsupported control characters');
        expect(() => parseSudoInvocation(['echo', 'foo\x00bar'], '/work')).toThrow('unsupported control characters');
        expect(() => parseSudoInvocation(['id'], '/tmp/bad\npath')).toThrow('unsupported control characters');
    });

    test('escapes multiline command arguments visibly for approval display', () => {
        const parsed = parseSudoInvocation(['/bin/sh', '-c', 'set -eu\n\tapt-get update'], '/work');
        expect(parsed?.displayCommand).toBe("sudo /bin/sh -c $'set -eu\\n\\tapt-get update'");
    });
});
