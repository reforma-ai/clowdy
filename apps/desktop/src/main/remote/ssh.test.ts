import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';

import {
    baseArguments,
    bestKey,
    cancelControlForwards,
    classifySsh,
    closeControlMaster,
    configArguments,
    DISCOVERY_COMMAND,
    discoveryArguments,
    discoveryInput,
    fingerprintOf,
    keyscanArguments,
    knownHostsName,
    nodeSshRunner,
    parseEffectiveConfig,
    parseHostKey,
    parseKeyscan,
    type SshExit,
    type SshRunner,
    sshControlDir,
    sshControlSocket,
    sshEnvironment,
    sshPathOption,
    sshPaths,
    TUNNEL_HOLD_COMMAND,
    tunnelArguments,
} from './ssh';

const PATHS = sshPaths('/Users/me/Library/Application Support/Clowdy/remote/known_hosts', 'darwin');
const TARGET = { host: 'build.example.com', user: 'clowdy', port: 2222, identityFile: '/Users/me/.ssh/id_ed25519' };

const hasProgram = (program: string) => spawnSync(program, ['-V']).error === undefined;
const hasSsh = hasProgram('ssh') && hasProgram('ssh-keygen');

const folders: string[] = [];

function temp(): string {
    const folder = mkdtempSync(path.join(tmpdir(), 'clowdy-ssh-'));

    folders.push(folder);

    return folder;
}

afterEach(() => {
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const exit = (stderr: string, code: number | null = 255, extra: Partial<SshExit> = {}): SshExit => ({
    code,
    signal: null,
    stdout: '',
    stderr,
    ...extra,
});

describe('the arguments of every ssh run', () => {
    test('are an array: the host, the user and the port are one element each, after `--` where ssh takes the host', () => {
        const args = tunnelArguments(TARGET, PATHS, 51000, 4310);

        expect(args).toEqual(expect.arrayContaining(['-p', '2222', '-l', 'clowdy', '-i', '/Users/me/.ssh/id_ed25519']));
        expect(args.slice(-2)).toEqual(['--', 'build.example.com']);
        // Nothing joins two values into one element that a shell or ssh could split.
        expect(args.every(arg => typeof arg === 'string')).toBe(true);
    });

    test('carry trust from the app’s own known_hosts and no prompt, no agent, no display, no control socket', () => {
        const text = baseArguments({ host: 'h' }, PATHS).join('\n');

        for (const option of [
            'BatchMode=yes',
            'StrictHostKeyChecking=yes',
            'GlobalKnownHostsFile=/dev/null',
            'ExitOnForwardFailure=yes',
            'ServerAliveInterval=15',
            'ServerAliveCountMax=3',
            'ConnectTimeout=10',
            'ForwardAgent=no',
            'ForwardX11=no',
            'ControlMaster=no',
            'ControlPath=none',
            'LogLevel=ERROR',
            'PermitLocalCommand=no',
            'UpdateHostKeys=no',
            'CheckHostIP=no',
        ]) {
            expect(text).toContain(`-o\n${option}`);
        }

        expect(text).toContain(
            '-o\nUserKnownHostsFile="/Users/me/Library/Application Support/Clowdy/remote/known_hosts"'
        );
    });

    test('write a Windows known_hosts path with forward slashes, which ssh reads the same and which need no escape', () => {
        const paths = sshPaths('C:\\Users\\a b\\AppData\\remote\\known_hosts', 'win32');

        expect(paths.knownHosts).toBe('C:/Users/a b/AppData/remote/known_hosts');
        expect(baseArguments({ host: 'h' }, paths)).toContain(
            'UserKnownHostsFile="C:/Users/a b/AppData/remote/known_hosts"'
        );
    });

    test('use the null device of the platform for the global known_hosts', () => {
        expect(baseArguments({ host: 'h' }, sshPaths('C:\\a\\known_hosts', 'win32')).join('\n')).toContain(
            'GlobalKnownHostsFile=NUL'
        );
    });

    test('leave the person’s config in: no -F, and `IdentitiesOnly` only with an identity file', () => {
        expect(baseArguments({ host: 'h' }, PATHS)).not.toContain('-F');
        expect(baseArguments({ host: 'h' }, PATHS)).not.toContain('IdentitiesOnly=yes');
        expect(baseArguments({ host: 'h', identityFile: '/k' }, PATHS)).toContain('IdentitiesOnly=yes');
    });

    test('have exactly one forward, bound to loopback on both ends, and never `ClearAllForwardings=yes` (which would clear it)', () => {
        const args = tunnelArguments(TARGET, PATHS, 51000, 4310);

        expect(args.filter(arg => arg === '-L')).toHaveLength(1);
        expect(args[args.indexOf('-L') + 1]).toBe('127.0.0.1:51000:127.0.0.1:4310');
        expect(args).toContain('ClearAllForwardings=no');
        expect(args.join(' ')).not.toMatch(/ClearAllForwardings=yes|-R|-D|ForwardAgent=yes|-A\b/);
        expect(args).toEqual(expect.arrayContaining(['-N', '-T']));
        expect(() => tunnelArguments(TARGET, PATHS, 51000, Number.NaN)).toThrow();

        const withReverse = tunnelArguments(TARGET, PATHS, 51000, 4310, { remotePort: 45123, localPort: 6200 });
        expect(withReverse.filter(arg => arg === '-R')).toHaveLength(1);
        expect(withReverse[withReverse.indexOf('-R') + 1]).toBe('127.0.0.1:45123:127.0.0.1:6200');
        expect(() =>
            tunnelArguments(TARGET, PATHS, 51000, 4310, { remotePort: Number.NaN, localPort: 6200 })
        ).toThrow();

        const muxPaths = sshPaths('/Users/me/known_hosts', 'darwin', '/tmp/clowdy-ssh-501');
        const muxTunnel = tunnelArguments(TARGET, muxPaths, 51000, 4310);
        expect(muxTunnel).not.toContain('-N');
        expect(muxTunnel).toContain('-T');
        expect(muxTunnel.slice(-3)).toEqual(['--', 'build.example.com', TUNNEL_HOLD_COMMAND]);
    });

    test('hold no token: the discovery gets the folder on its standard input, not in the command', () => {
        const dataDir = "/srv/it's here/$(touch pwned)/`x`\\ ; rm -rf /";
        const args = discoveryArguments({ ...TARGET }, PATHS);

        expect(args.at(-1)).toBe(DISCOVERY_COMMAND);
        expect(args.join('\n')).not.toContain('pwned');
        expect(discoveryInput(dataDir)).toBe(`${dataDir}\n`);
        expect(discoveryInput(undefined)).toBe('\n');
    });

    test('escape a known_hosts path ssh would read as several values or as an expansion', () => {
        expect(sshPathOption('UserKnownHostsFile', '/a b/c"d\\e%f')).toBe('UserKnownHostsFile="/a b/c\\"d\\\\e%%f"');
        expect(() => sshPathOption('UserKnownHostsFile', '/a/${HOME}/k')).toThrow();
        expect(() => sshPathOption('UserKnownHostsFile', '/a\n/k')).toThrow();
    });

    test('double a `%` in the identity file, which ssh expands as a token', () => {
        const args = baseArguments({ host: 'h', identityFile: '/keys/%d/%h' }, PATHS);

        expect(args[args.indexOf('-i') + 1]).toBe('/keys/%%d/%%h');
    });

    test.skipIf(process.platform === 'win32')('creates the SSH control directory for the current user', () => {
        const root = temp();
        const uid = process.getuid!();
        expect(sshControlDir(root, uid)).toBe(path.posix.join(root, `clowdy-ssh-${uid}`));
    });

    test('keeps SSH control sockets disabled on Windows', () => {
        expect(sshControlDir('/tmp', 501, 'win32')).toBeUndefined();
        expect(sshPaths('C:\\a\\known_hosts', 'win32', '/tmp/ignored').controlDir).toBeUndefined();
    });

    test('enables Clowdy-managed ControlMaster multiplexing per target when controlDir is set and isolates identity files', () => {
        const paths = { ...PATHS, controlDir: '/tmp/clowdy-ssh-501' };
        const socket = sshControlSocket(TARGET, paths);
        const otherKey = sshControlSocket({ ...TARGET, identityFile: '/Users/me/.ssh/other' }, paths);

        expect(socket).toBeDefined();
        expect(socket).not.toBe(otherKey);
        const text = baseArguments(TARGET, paths).join('\n');
        expect(text).toContain('-o\nControlMaster=auto');
        expect(text).toContain(`-o\nControlPath="${socket}"`);
        expect(text).toContain('-o\nControlPersist=600');
    });

    test('closeControlMaster and cancelControlForwards send the expected -O mux commands when controlDir is enabled', async () => {
        const runs: string[][] = [];
        const runner: SshRunner = {
            run: async (_program, args) => {
                runs.push([...args]);
                return { code: 0, signal: null, stdout: '', stderr: '' };
            },
            start: () => {
                throw new Error('unexpected start');
            },
        };
        const paths = { ...PATHS, controlDir: '/tmp/clowdy-ssh-501' };

        await cancelControlForwards(runner, TARGET, paths, 51000, 4310, { remotePort: 45123, localPort: 6200 });
        await closeControlMaster(runner, TARGET, paths);

        expect(runs[0]).toEqual(
            expect.arrayContaining([
                '-O',
                'cancel',
                '-L',
                '127.0.0.1:51000:127.0.0.1:4310',
                '-R',
                '127.0.0.1:45123:127.0.0.1:6200',
            ])
        );
        expect(runs[1]).toEqual(expect.arrayContaining(['-O', 'exit', '--', 'build.example.com']));
    });

    test('scan a host with its own name and port', () => {
        expect(keyscanArguments('10.0.0.5', 2222)).toEqual([
            '-p',
            '2222',
            '-t',
            'ed25519,ecdsa,rsa',
            '-T',
            '10',
            '--',
            '10.0.0.5',
        ]);
    });
});

describe('the discovery command', () => {
    test('is one single-quoted `sh -c` script every login shell reads the same: no quote, backslash or `!` inside', () => {
        expect(DISCOVERY_COMMAND.startsWith("sh -c '")).toBe(true);

        const script = DISCOVERY_COMMAND.slice("sh -c '".length, -1);

        expect(script).not.toMatch(/['\\!\n]/);
        expect(script).toContain('exec cat -- "$d/daemon.json"');
    });

    test.skipIf(process.platform === 'win32')(
        'prints the daemon.json of a data folder with hostile characters, and runs nothing from it',
        () => {
            const root = temp();
            const dataDir = path.join(root, `it's $(touch ${path.join(root, 'pwned')}) \`x\` ; "q"`);

            spawnSync('mkdir', ['-p', dataDir]);
            writeFileSync(path.join(dataDir, 'daemon.json'), '{"pid":1}');

            // What the host's login shell does with the string ssh sends: `sh -c <command>`.
            const result = spawnSync('sh', ['-c', DISCOVERY_COMMAND], { input: `${dataDir}\n`, encoding: 'utf8' });

            expect(result.stdout).toBe('{"pid":1}');
            expect(spawnSync('test', ['-e', path.join(root, 'pwned')]).status).toBe(1);
        }
    );

    test.skipIf(process.platform === 'win32')(
        'falls back to CLOWDY_DATA_DIR, then to the default folder, when the line is empty',
        () => {
            const root = temp();

            writeFileSync(path.join(root, 'daemon.json'), '{"from":"env"}');

            expect(
                spawnSync('sh', ['-c', DISCOVERY_COMMAND], {
                    input: '\n',
                    encoding: 'utf8',
                    env: { ...process.env, CLOWDY_DATA_DIR: root },
                }).stdout
            ).toBe('{"from":"env"}');

            const home = temp();
            const folder = path.join(home, '.local/share/clowdy/daemon');

            spawnSync('mkdir', ['-p', folder]);
            writeFileSync(path.join(folder, 'daemon.json'), '{"from":"home"}');

            const result = spawnSync('sh', ['-c', DISCOVERY_COMMAND], {
                input: '\n',
                encoding: 'utf8',
                env: { PATH: process.env.PATH, HOME: home },
            });

            expect(result.stdout).toBe('{"from":"home"}');
        }
    );

    test.skipIf(process.platform === 'win32')('fails with exit 1 and no output when daemon.json is missing', () => {
        const result = spawnSync('sh', ['-c', DISCOVERY_COMMAND], { input: `${temp()}\n`, encoding: 'utf8' });

        expect(result.status).toBe(1);
        expect(result.stdout).toBe('');
    });
});

describe.skipIf(!hasSsh)('against the real ssh', () => {
    const KEYS = ['ed25519', 'ecdsa', 'rsa'] as const;

    test.each(KEYS)('computes the fingerprint of a %s key as ssh-keygen -lf does', type => {
        const file = path.join(temp(), `key-${type}`);

        spawnSync('ssh-keygen', ['-q', '-t', type, ...(type === 'rsa' ? ['-b', '2048'] : []), '-N', '', '-f', file]);

        const [keyType, base64] = readFileSync(`${file}.pub`, 'utf8').trim().split(/\s+/);
        const expected = /SHA256:\S+/.exec(
            spawnSync('ssh-keygen', ['-lf', `${file}.pub`], { encoding: 'utf8' }).stdout
        )?.[0];
        const key = parseHostKey(keyType, base64);

        expect(key?.fingerprint).toBe(expected);
        expect(key?.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    });

    test('lets our options win over a config that tries to weaken them, and still applies the one -L', () => {
        const dir = temp();
        const config = path.join(dir, 'config');

        writeFileSync(
            config,
            [
                'Host hostile',
                '  HostName 10.9.8.7',
                '  Port 2200',
                '  User someone',
                '  StrictHostKeyChecking no',
                '  ForwardAgent yes',
                '  ForwardX11 yes',
                '  BatchMode no',
                '  ControlMaster auto',
                '  ControlPath /tmp/x-%C',
                '  PermitLocalCommand yes',
                '  LocalCommand touch /tmp/clowdy-pwned',
                '  UserKnownHostsFile /etc/hosts',
                '  ExitOnForwardFailure no',
                // Clears every forward, ours too, unless the command line says `no` first.
                '  ClearAllForwardings yes',
                '  GatewayPorts yes',
                '',
            ].join('\n')
        );

        const args = [...tunnelArguments({ host: 'hostile', port: 2222, user: 'clowdy' }, PATHS, 51000, 4310)];
        const result = spawnSync('ssh', ['-F', config, '-G', ...args.slice(0, -2), '--', 'hostile'], {
            encoding: 'utf8',
        });
        const lines = result.stdout.split(/\r?\n/);
        const value = (name: string) => lines.filter(line => line.startsWith(`${name} `));

        // Parsed without a "Bad configuration option": every option above is known to this ssh (or ignored by IgnoreUnknown).
        expect(result.status).toBe(0);
        expect(result.stderr).toBe('');
        expect(value('stricthostkeychecking')).toEqual(['stricthostkeychecking true']);
        expect(value('forwardagent')).toEqual(['forwardagent no']);
        expect(value('forwardx11')).toEqual(['forwardx11 no']);
        expect(value('batchmode')).toEqual(['batchmode yes']);
        expect(value('controlmaster')).toEqual(['controlmaster false']);
        // `ssh -G` prints no ControlPath when it is none; the config's own (/tmp/x-%C) did not win.
        expect(value('controlpath')).toEqual([]);
        expect(value('permitlocalcommand')).toEqual(['permitlocalcommand no']);
        expect(value('exitonforwardfailure')).toEqual(['exitonforwardfailure yes']);
        expect(value('clearallforwardings')).toEqual(['clearallforwardings no']);
        expect(value('port')).toEqual(['port 2222']);
        expect(value('user')).toEqual(['user clowdy']);
        expect(value('userknownhostsfile')).toEqual([`userknownhostsfile ${PATHS.knownHosts}`]);
        expect(value('globalknownhostsfile')).toEqual(['globalknownhostsfile /dev/null']);
        // What the config decides is still the config's: the address behind the alias.
        expect(value('hostname')).toEqual(['hostname 10.9.8.7']);
        // Our one forward is there and it is the only one.
        expect(value('localforward')).toEqual(['localforward [127.0.0.1]:51000 [127.0.0.1]:4310']);
        expect(value('remoteforward')).toEqual([]);
        expect(value('dynamicforward')).toEqual([]);
    });

    test('shows the forwards a config adds, so they can be refused', () => {
        const dir = temp();
        const config = path.join(dir, 'config');

        // `ClearAllForwardings yes` would hide them from `ssh -G` and, at the tunnel, clear ours instead of refusing theirs.
        writeFileSync(
            config,
            'Host tunnels\n  LocalForward 5432 db:5432\n  RemoteForward 9000 localhost:9000\n  DynamicForward 1080\n  ClearAllForwardings yes\n'
        );

        const args = configArguments({ host: 'tunnels' }, PATHS);
        const result = spawnSync('ssh', ['-F', config, ...args], { encoding: 'utf8' });
        const effective = parseEffectiveConfig(result.stdout);

        expect(effective?.forwards.map(forward => forward.split(' ')[0]).sort()).toEqual([
            'dynamicforward',
            'localforward',
            'remoteforward',
        ]);
    });

    test('resolves an alias to the host, the port and the proxy of the config', () => {
        const dir = temp();
        const config = path.join(dir, 'config');

        writeFileSync(
            config,
            'Host direct\n  HostName 10.1.2.3\n  Port 2022\nHost behind\n  HostName 10.4.5.6\n  ProxyJump bastion.example.com\n'
        );

        const run = (host: string) =>
            parseEffectiveConfig(
                spawnSync('ssh', ['-F', config, ...configArguments({ host }, PATHS)], { encoding: 'utf8' }).stdout
            );

        expect(run('direct')).toMatchObject({ hostname: '10.1.2.3', port: 2022, proxied: false, forwards: [] });
        expect(run('behind')).toMatchObject({ hostname: '10.4.5.6', port: 22, proxied: true });
        // An explicit port of the environment beats the config's.
        expect(
            parseEffectiveConfig(
                spawnSync('ssh', ['-F', config, ...configArguments({ host: 'direct', port: 2999 }, PATHS)], {
                    encoding: 'utf8',
                }).stdout
            )?.port
        ).toBe(2999);
    });
});

describe('the host key', () => {
    // A real ed25519 host key: type string, then the 32 key bytes.
    const blob = Buffer.concat([
        Buffer.from([0, 0, 0, 11]),
        Buffer.from('ssh-ed25519'),
        Buffer.from([0, 0, 0, 32]),
        Buffer.alloc(32, 7),
    ]);
    const ED25519 = blob.toString('base64');

    test('is read from keyscan output by its own bytes, with the fingerprint computed here', () => {
        const output = `# 10.0.0.5:22 SSH-2.0-OpenSSH_9.6\n10.0.0.5 ssh-ed25519 ${ED25519}\n`;
        const [key] = parseKeyscan(output);

        expect(key).toEqual({ keyType: 'ssh-ed25519', key: ED25519, fingerprint: fingerprintOf(blob) });
        expect(fingerprintOf(blob)).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    });

    test('is refused when the line names another type than the key holds, or is not base64, or is oversized', () => {
        expect(parseKeyscan(`h ssh-rsa ${ED25519}\n`)).toEqual([]);
        expect(parseKeyscan('h ssh-ed25519 not*base64\n')).toEqual([]);
        expect(parseKeyscan('h ssh-dss AAAA\n')).toEqual([]);
        expect(parseKeyscan(`h ssh-ed25519 ${Buffer.alloc(9000).toString('base64')}\n`)).toEqual([]);
        expect(parseKeyscan('')).toEqual([]);
        expect(parseKeyscan('h ssh-ed25519\n')).toEqual([]);
    });

    test('is not taken from a fingerprint printed in the text: only from the key', () => {
        const output = `h ssh-ed25519 ${ED25519} SHA256:fakefakefakefakefakefakefakefakefakefakefak\n`;

        expect(parseKeyscan(output)[0]?.fingerprint).toBe(fingerprintOf(blob));
    });

    test('best key: ed25519 before ecdsa before rsa', () => {
        const key = (keyType: string) => ({ keyType, key: 'k', fingerprint: `f-${keyType}` });

        expect(bestKey([key('ssh-rsa'), key('ecdsa-sha2-nistp256'), key('ssh-ed25519')])?.keyType).toBe('ssh-ed25519');
        expect(bestKey([key('ssh-rsa'), key('ecdsa-sha2-nistp256')])?.keyType).toBe('ecdsa-sha2-nistp256');
        expect(bestKey([])).toBeUndefined();
    });

    test('is filed under the host, or [host]:port when the port is not 22', () => {
        expect(knownHostsName({ hostname: 'example.com', port: 22 })).toBe('example.com');
        expect(knownHostsName({ hostname: 'example.com', port: 2222 })).toBe('[example.com]:2222');
        expect(knownHostsName({ hostname: '::1', port: 2222 })).toBe('[::1]:2222');
        expect(knownHostsName({ hostname: 'real', port: 22, hostKeyAlias: 'alias' })).toBe('alias');
    });
});

describe('what ssh says when it fails', () => {
    const classify = (stderr: string, code: number | null = 255, extra: Partial<SshExit> = {}) =>
        classifySsh(exit(stderr, code, extra), 'build.example.com', 'clowdy');

    test('a changed host key is host-key-changed, however ssh words it, and says nothing is trusted automatically', () => {
        for (const stderr of [
            '@@@@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\nOffending ED25519 key in /x/known_hosts:1\nHost key verification failed.',
            'Host key verification failed.',
            'Unable to negotiate with 10.0.0.1 port 22: no matching host key type found. Their offer: ssh-ed25519',
        ]) {
            const problem = classify(stderr);

            expect(problem.failure).toBe('host-key-changed');
            expect(problem.message).toContain('will not connect');
        }
    });

    test('no known key at all is not a change: the caller asks to trust it', () => {
        expect(
            classify(
                'No ED25519 host key is known for [h]:2222 and you have requested strict checking.\nHost key verification failed.'
            ).failure
        ).toBe('host-key-unknown');
    });

    test('Permission denied is auth, and names the account', () => {
        const problem = classify('clowdy@10.0.0.1: Permission denied (publickey).');

        expect(problem.failure).toBe('auth');
        expect(problem.message).toContain('clowdy@build.example.com');
        expect(problem.message).toContain('passphrase');
    });

    test.each([
        ['ssh: Could not resolve hostname nope.invalid: Name or service not known'],
        ['ssh: connect to host 10.0.0.1 port 22: Connection refused'],
        ['ssh: connect to host 10.0.0.1 port 22: Operation timed out'],
        ['ssh: connect to host 10.0.0.1 port 22: No route to host'],
        ['ssh: connect to host 10.0.0.1 port 22: Network is unreachable'],
        ['Connection closed by 10.0.0.1 port 22'],
        ['kex_exchange_identification: read: Connection reset by peer'],
    ])('%s is unreachable', stderr => {
        expect(classify(stderr).failure).toBe('unreachable');
    });

    test('our own timeout is unreachable', () => {
        expect(classify('', null, { timedOut: true }).failure).toBe('unreachable');
    });

    test('a missing ssh is ssh-missing, from the spawn error', () => {
        const error = Object.assign(new Error('spawn ssh ENOENT'), { code: 'ENOENT' }) as NodeJS.ErrnoException;

        expect(classify('', null, { error }).failure).toBe('ssh-missing');
    });

    test('a remote command that failed (not ssh itself, which exits 255) is no-daemon, whatever it printed', () => {
        expect(classify('cat: /x/daemon.json: No such file or directory', 1).failure).toBe('no-daemon');
        // Words that mean something when ssh says them mean nothing when the host's command does.
        expect(classify('cat: /x/daemon.json: Permission denied', 1).failure).toBe('no-daemon');
        expect(classify('curl: Connection refused', 7).failure).toBe('no-daemon');
        expect(classify('WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!', 2).failure).toBe('no-daemon');
    });

    test('ssh that gives up without a word is unreachable: a sshd that is down behind a port that still accepts', () => {
        const problem = classify('', 255);

        expect(problem.failure).toBe('unreachable');
        expect(problem.message).toContain('closed the connection');
        // Without a code it is not known to be ssh's own silence.
        expect(classify('', null).failure).toBe('unknown');
    });

    test('treats failed remote port forwarding as a bind collision so another relay port can be tried', () => {
        expect(classify('Error: remote port forwarding failed for listen port 45123').failure).toBe('bind');
    });

    test('a taken local port is `bind`: retried with another, never shown', () => {
        expect(
            classify(
                'bind [127.0.0.1]:51000: Address already in use\nchannel_setup_fwd_listener_tcpip: cannot listen to port: 51000'
            ).failure
        ).toBe('bind');
    });

    test('anything else is unknown with one safe line of what ssh said', () => {
        const problem = classify('\n\u0007weird failure\u001b[31m here\nsecond line');

        expect(problem.failure).toBe('unknown');
        expect(problem.message).toBe('SSH failed: weird failure [31m here');
        expect(classify('', null).message).toBe('SSH ended without saying why');
    });

    test('messages carry neither the command line nor the token', () => {
        const token = 'tok_0123456789abcdef';
        const stderr = `ssh -o BatchMode=yes -i /Users/me/.ssh/id -p 2222 -- ${token}: Permission denied (publickey).`;

        expect(JSON.stringify(classify(stderr))).not.toContain('BatchMode');
        expect(JSON.stringify(classify(stderr))).not.toContain(token);
    });
});

describe('the config of ssh -G', () => {
    test('is read into the host, the port, the alias, the proxy and the forwards', () => {
        const config = parseEffectiveConfig(
            [
                'user clowdy',
                'hostname Build.Example.com',
                'port 2222',
                'hostkeyalias builder',
                'proxyjump bastion',
                'localforward [127.0.0.1]:1 [127.0.0.1]:2',
                'proxycommand none',
            ].join('\n')
        );

        expect(config).toEqual({
            hostname: 'build.example.com',
            port: 2222,
            hostKeyAlias: 'builder',
            proxied: true,
            forwards: ['localforward [127.0.0.1]:1 [127.0.0.1]:2'],
        });
    });

    test('is undefined when there is no host or port in it', () => {
        expect(parseEffectiveConfig('')).toBeUndefined();
        expect(parseEffectiveConfig('hostname x\nport 70000')).toBeUndefined();
    });
});

describe('the process environment', () => {
    test('drops Electron’s variables, fixes the locale so messages stay English, and keeps the agent', () => {
        const env = sshEnvironment({
            PATH: '/usr/bin',
            SSH_AUTH_SOCK: '/tmp/agent',
            ELECTRON_RUN_AS_NODE: '1',
            LC_ALL: 'de_DE.UTF-8',
            LANGUAGE: 'de',
        });

        expect(env).toEqual({ PATH: '/usr/bin', SSH_AUTH_SOCK: '/tmp/agent', LC_ALL: 'C' });
    });
});

describe.skipIf(process.platform === 'win32')('the runner', () => {
    /** A `bin` folder with a fake `ssh` that runs `script`. */
    function fakeBin(script: string): NodeJS.ProcessEnv {
        const bin = temp();
        const file = path.join(bin, 'ssh');

        writeFileSync(file, `#!/bin/sh\n${script}\n`);
        chmodSync(file, 0o755);

        return { PATH: `${bin}:/usr/bin:/bin` };
    }

    const alive = (pid: number) => {
        try {
            process.kill(pid, 0);

            return true;
        } catch {
            return false;
        }
    };

    test('reports a missing program as ENOENT, which is how ssh-missing is known', async () => {
        const result = await nodeSshRunner({ PATH: temp() }).run('ssh', ['-V'], { timeoutMs: 2000 });

        expect(result.error?.code).toBe('ENOENT');
        expect(classifySsh(result, 'h').failure).toBe('ssh-missing');
    });

    test('feeds the standard input, collects the output, and keeps the exit code', async () => {
        const runner = nodeSshRunner(fakeBin('read line; echo "got $line"; echo oops >&2; exit 3'));
        const result = await runner.run('ssh', ['-x'], { input: 'hello\n', timeoutMs: 5000 });

        expect(result).toMatchObject({ code: 3, stdout: 'got hello\n', stderr: 'oops\n' });
    });

    test('stops a program that prints more than the limit, and says that what it kept is the start', async () => {
        const runner = nodeSshRunner(fakeBin('head -c 300000 /dev/zero | tr "\\0" a; exec sleep 30'));
        const started = Date.now();
        const result = await runner.run('ssh', [], { timeoutMs: 20_000 });

        expect(result.truncated).toBe(true);
        expect(result.stdout).toHaveLength(64 * 1024);
        expect(Date.now() - started).toBeLessThan(5000);
    });

    test('stops a program that runs out of time', async () => {
        const result = await nodeSshRunner(fakeBin('exec sleep 30')).run('ssh', [], { timeoutMs: 100 });

        expect(result.timedOut).toBe(true);
        expect(classifySsh(result, 'h').failure).toBe('unreachable');
    });

    test('stops a program when asked to, and not a second later', async () => {
        const controller = new AbortController();
        const started = Date.now();
        const pending = nodeSshRunner(fakeBin('exec sleep 30')).run('ssh', [], {
            timeoutMs: 20_000,
            signal: controller.signal,
        });

        setTimeout(() => controller.abort(), 50);
        await pending;

        expect(Date.now() - started).toBeLessThan(3000);
    });

    test('ends a tunnel process when killed, leaving none behind', async () => {
        const runner = nodeSshRunner(fakeBin('exec sleep 30'));
        const tunnel = runner.start(['-N']);
        const pid = tunnel.pid as number;

        expect(alive(pid)).toBe(true);

        tunnel.kill();

        const ended = await tunnel.exited;

        expect(ended.signal).toBe('SIGTERM');
        expect(alive(pid)).toBe(false);
    });

    test('ends a tunnel process that ignores the request, after the grace', async () => {
        const marker = path.join(temp(), 'ready');
        const runner = nodeSshRunner(
            fakeBin(
                `exec "${process.execPath}" -e "process.on('SIGTERM', () => {}); require('fs').writeFileSync('${marker}', '1'); setInterval(() => {}, 1000)"`
            )
        );
        const tunnel = runner.start(['-N']);
        const pid = tunnel.pid as number;

        // Until the program has set its handler: a slow machine starts it late.
        for (let waited = 0; !existsSync(marker) && waited < 10_000; waited += 25) {
            await new Promise(resolve => setTimeout(resolve, 25));
        }

        tunnel.kill();

        const ended = await tunnel.exited;

        expect(ended.signal).toBe('SIGKILL');
        expect(alive(pid)).toBe(false);
    });
});
