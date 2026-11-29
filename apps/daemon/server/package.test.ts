import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import {
    installCommand,
    loginFailure,
    PREPARE_COMMAND,
    parseDestination,
    parseIdentity,
    parseOption,
    parsePort,
    scpArgs,
    sshArgs,
} from '../scripts/server-ssh';
import { writeTar } from '../scripts/server-tar';
import {
    checksumLine,
    hostTarget,
    isServerTarget,
    isValidVersion,
    packageName,
    tarballName,
    targetForMachine,
} from '../scripts/server-target';

describe('versions and targets', () => {
    test('a version is safe to use as a folder and a file name', () => {
        for (const good of ['1.0.0', '1234', '1.0.0-rc.1', '12-dev.20261128101500', '2.0.0+build5', 'a_b'])
            expect(isValidVersion(good)).toBe(true);

        for (const bad of ['', '.hidden', '-flag', '../x', 'a/b', 'a b', 'a;b', "a'b", 'a$b', 'a\nb'])
            expect(isValidVersion(bad)).toBe(false);
    });

    test('the architecture of a host comes from `uname -m`, and an unsupported one is named in the error', () => {
        expect(targetForMachine('x86_64\n')).toBe('linux-x64');
        expect(targetForMachine('amd64')).toBe('linux-x64');
        expect(targetForMachine('aarch64')).toBe('linux-arm64');
        expect(targetForMachine('arm64')).toBe('linux-arm64');
        expect(() => targetForMachine('riscv64')).toThrow('"riscv64"');
        expect(isServerTarget(hostTarget())).toBe(true);
    });

    test('the package and the tarball are named after the version and the target', () => {
        expect(packageName('1.2.3', 'linux-arm64')).toBe('clowdy-server-1.2.3-linux-arm64');
        expect(tarballName('1.2.3', 'linux-x64')).toBe('clowdy-server-1.2.3-linux-x64.tar.gz');
        expect(checksumLine('ab'.repeat(32), 'x.tar.gz')).toBe(`${'ab'.repeat(32)}  x.tar.gz\n`);
    });
});

describe('the tar writer', () => {
    let dir: string;

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'clowdy-tar-'));
    });

    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    const text = (value: string) => new TextEncoder().encode(value);

    test('unpacks with the system tar, modes and folders included', async () => {
        const archive = gzipSync(
            writeTar([
                { path: 'pkg/bin/clowdy-server', data: text('#!/bin/sh\n'), mode: 0o755 },
                { path: 'pkg/VERSION', data: text('1.2.3\n'), mode: 0o644 },
                { path: 'pkg/daemon/deep/er/file.js', data: text('x'.repeat(1000)), mode: 0o644 },
            ])
        );

        writeFileSync(join(dir, 'pkg.tar.gz'), archive);
        mkdirSync(join(dir, 'out'));

        const result = Bun.spawnSync(['tar', '-xzf', join(dir, 'pkg.tar.gz'), '-C', join(dir, 'out')]);

        expect(result.stderr.toString()).toBe('');
        expect(result.exitCode).toBe(0);
        expect(statSync(join(dir, 'out/pkg/bin/clowdy-server')).mode & 0o777).toBe(0o755);
        expect(statSync(join(dir, 'out/pkg/VERSION')).mode & 0o777).toBe(0o644);
        expect(await Bun.file(join(dir, 'out/pkg/daemon/deep/er/file.js')).text()).toBe('x'.repeat(1000));
        expect(statSync(join(dir, 'out/pkg/daemon/deep')).isDirectory()).toBe(true);
    });

    test('gives the same bytes for the same files, in any order', () => {
        const files = [
            { path: 'a/one', data: text('1'), mode: 0o644 },
            { path: 'a/two', data: text('2'), mode: 0o755 },
        ];

        expect(writeTar(files)).toEqual(writeTar([...files].reverse()));
    });

    test('splits a long path at a folder, as ustar does, and refuses one it cannot hold', async () => {
        const path = `${'d'.repeat(60)}/${'e'.repeat(60)}/file`;

        writeFileSync(join(dir, 'long.tar'), writeTar([{ path, data: text('long'), mode: 0o644 }]));

        const listed = Bun.spawnSync(['tar', '-tf', join(dir, 'long.tar')]).stdout.toString();

        expect(listed).toContain(path);
        expect(() => writeTar([{ path: 'x'.repeat(300), data: text(''), mode: 0o644 }])).toThrow('too long');
    });
});

describe('why a login failed', () => {
    const remote = { user: 'me', host: 'build-host', port: 2200, options: [] };

    test('an unknown host key says how to trust it first, and that it is trust on first use', () => {
        const message = loginFailure(remote, 'Host key verification failed.\n', 255);

        expect(message).toContain('Could not log in to me@build-host: Host key verification failed.');
        expect(message).toContain('not in your known_hosts yet');
        expect(message).toContain('`ssh -p 2200 me@build-host`');
        expect(message).toContain('--ssh-option StrictHostKeyChecking=accept-new');
        expect(message).toContain('trust on first use');
    });

    test('a key that changed is a warning, not a case for accept-new', () => {
        const message = loginFailure(
            { host: 'build-host', options: [] },
            '@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nHost key verification failed.\n',
            255
        );

        expect(message).toContain('not the one in your known_hosts');
        expect(message).not.toContain('accept-new');
    });

    test('any other refusal asks for a key that needs no prompt', () => {
        const message = loginFailure(remote, 'me@build-host: Permission denied (publickey).', 255);

        expect(message).toContain('Permission denied');
        expect(message).toContain('--identity');
        expect(message).not.toContain('known_hosts');
        expect(loginFailure(remote, '', 255)).toContain('ssh exited with 255');
    });
});

describe('what reaches ssh and scp', () => {
    const remote = { user: 'me', host: 'build.example.com', port: 2200, identity: '/keys/id', options: [] as string[] };

    test('the destination is user@host or a host, and a name that ssh could read as an option is refused', () => {
        expect(parseDestination('me@host.example.com')).toEqual({ user: 'me', host: 'host.example.com' });
        expect(parseDestination('myserver')).toEqual({ user: undefined, host: 'myserver' });
        expect(parseDestination('me@[fe80::1]')).toEqual({ user: 'me', host: 'fe80::1' });
        expect(parseDestination('me@10.0.0.7')).toEqual({ user: 'me', host: '10.0.0.7' });

        for (const bad of [
            '-oProxyCommand=evil',
            'me@-oProxyCommand=evil',
            '-me@host',
            'me@host name',
            'me@host;ls',
            'me@$(id)',
            '',
            'me@',
        ])
            expect(() => parseDestination(bad)).toThrow();
    });

    test('a port is a whole number in range, and an option a single Key=value word', () => {
        expect(parsePort('2222')).toBe(2222);

        for (const bad of ['0', '70000', '22.5', 'ssh', '-1', '']) expect(() => parsePort(bad)).toThrow('not a port');

        expect(parseOption('StrictHostKeyChecking=accept-new')).toBe('StrictHostKeyChecking=accept-new');
        expect(parseOption('UserKnownHostsFile=/tmp/known_hosts')).toBe('UserKnownHostsFile=/tmp/known_hosts');

        for (const bad of ['ProxyCommand=sh -c evil', 'ProxyCommand=a;b', 'NoEquals', '=x', 'A=$(id)', 'A=`id`'])
            expect(() => parseOption(bad)).toThrow();

        expect(() => parseIdentity('-oFoo')).toThrow('not a key file');
        expect(parseIdentity('/keys/id')).toBe('/keys/id');
    });

    test('ssh arguments: no prompts, nothing forwarded, the destination after `--`', () => {
        const args = sshArgs(remote, 'uname -sm');

        expect(args.slice(-3)).toEqual(['--', 'me@build.example.com', 'uname -sm']);
        expect(args).toContain('-T');
        expect(args).toEqual(
            expect.arrayContaining(['BatchMode=yes', 'ForwardAgent=no', 'ForwardX11=no', 'ClearAllForwardings=yes'])
        );
        expect(args.slice(args.indexOf('-p'), args.indexOf('-p') + 2)).toEqual(['-p', '2200']);
        expect(args.slice(args.indexOf('-i'), args.indexOf('-i') + 4)).toEqual([
            '-i',
            '/keys/id',
            '-o',
            'IdentitiesOnly=yes',
        ]);
        // Every option is an argument of its own: nothing is a shell string.
        expect(args.filter(arg => arg.includes(' ')).sort()).toEqual(['uname -sm']);
    });

    test('scp arguments: the port flag is -P, the files come after `--`, an IPv6 address is bracketed', () => {
        const args = scpArgs(remote, ['/tmp/a.tar.gz', '/tmp/a.tar.gz.sha256'], '.cache/upload');

        expect(args.slice(args.indexOf('-P'), args.indexOf('-P') + 2)).toEqual(['-P', '2200']);
        expect(args.slice(-4)).toEqual([
            '--',
            '/tmp/a.tar.gz',
            '/tmp/a.tar.gz.sha256',
            'me@build.example.com:.cache/upload/',
        ]);
        expect(scpArgs({ ...remote, host: 'fe80::1', user: undefined }, ['f'], 'd').at(-1)).toBe('[fe80::1]:d/');
        expect(sshArgs({ host: 'alias', options: ['UserKnownHostsFile=/tmp/k'] }, 'x')).toEqual(
            expect.arrayContaining(['UserKnownHostsFile=/tmp/k', 'alias'])
        );
    });

    test('the remote install command names only what was checked, and cleans up whatever the installer said', () => {
        const command = installCommand('1.2.3-dev.1', 'linux-arm64', false);

        expect(command).toStartWith("sh -c '");
        expect(command).toContain('sha256sum -c clowdy-server-1.2.3-dev.1-linux-arm64.tar.gz.sha256');
        expect(command).toContain('tar -xzf clowdy-server-1.2.3-dev.1-linux-arm64.tar.gz');
        expect(command).toContain('/clowdy-server-1.2.3-dev.1-linux-arm64/install.sh"');
        expect(command).toContain('rc=$?; cd "$HOME"; rm -rf "$d"; exit $rc');
        expect(installCommand('1', 'linux-x64', true)).toContain('install.sh" --force');
        expect(PREPARE_COMMAND).toContain('mkdir -p');
        expect(() => installCommand("1'; rm -rf ~; '", 'linux-x64', false)).toThrow('not a version');
        // One quoted script: the person's login shell only has to start `sh`.
        expect(command.match(/'/g)?.length).toBe(2);
    });
});
