import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';

import { carryRefusal, parseGitInvocation } from '../src/cli/git-carry';
import { installShim, writeAppRepositories } from '../src/cli/shim';
import { git, makeRepo, tempDir } from './helpers';

const parse = (line: string, env = {}) => parseGitInvocation(line.split(' ').filter(Boolean), '/repo', env);

describe('what an agent asks of git over the network', () => {
    test.each([
        ['push', { command: 'push' }],
        ['push -u', { command: 'push' }],
        ['push origin', { command: 'push' }],
        ['push --set-upstream origin feat', { command: 'push', branch: 'feat' }],
        ['push -q origin HEAD', { command: 'push', branch: 'HEAD' }],
        ['push origin HEAD:feat', { command: 'push', branch: 'feat' }],
        ['push origin HEAD:refs/heads/feat', { command: 'push', branch: 'feat' }],
        ['push origin feat:feat', { command: 'push', branch: 'feat' }],
        ['push origin refs/heads/a/b:a/b', { command: 'push', branch: 'a/b' }],
        ['--no-pager push', { command: 'push' }],
        ['-C sub push', { command: 'push', cwd: '/repo/sub' }],
        ['pull', { command: 'pull' }],
        ['pull origin feat', { command: 'pull', branch: 'feat' }],
        ['pull --no-rebase --ff', { command: 'pull', overrules: ['rebase', 'ff'] }],
        ['fetch', { command: 'fetch' }],
        ['fetch -v origin', { command: 'fetch' }],
    ])('takes git %s', (line, expected) => {
        expect(parse(line)).toEqual({ cwd: '/repo', ...expected } as never);
    });

    test.each([
        ['push --force', '--force'],
        ['push -f', '-f'],
        ['push -uf origin feat', '-uf'],
        ['push --force-with-lease', '--force-with-lease'],
        ['push --forc', '--forc'],
        ['push --no-verify', '--no-verify'],
        ['push --tags', '--tags'],
        ['push --all', '--all'],
        ['push --mirror', '--mirror'],
        ['push --delete origin feat', '--delete'],
        ['push origin :feat', ':feat'],
        ['push origin +feat', '+feat'],
        ['push origin feat:main', 'feat:main'],
        ['push origin main feat', 'feat'],
        ['push origin refs/tags/v1:refs/tags/v1', undefined],
        ['push upstream', 'upstream'],
        ['push https://github.com/acme/app.git', 'https://github.com/acme/app.git'],
        ['push --receive-pack=/tmp/x', '--receive-pack=/tmp/x'],
        ['push --repo=evil', '--repo=evil'],
        ['push -o ci.skip', '-o'],
        ['pull --rebase', '--rebase'],
        ['pull --ff-only', '--ff-only'],
        ['pull origin main:other', 'main:other'],
        ['fetch --all', '--all'],
        ['fetch --prune', '--prune'],
        ['fetch origin main', 'main'],
        ['fetch --upload-pack=/tmp/x', '--upload-pack=/tmp/x'],
        ['-c http.proxy=http://evil push', '-c'],
        ['--config-env=http.proxy=X push', '--config-env=http.proxy=X'],
        ['--config-env a=b push', '--config-env'],
        ['--exec-path=/tmp push', '--exec-path=/tmp'],
        ['--work-tree /x push', '--work-tree'],
        ['--namespace x push', '--namespace'],
    ])('does not take git %s', (line, what) => {
        const asked = parse(line)!;
        // A tag under its own name reads as a branch called `refs/tags/v1`, which is never the current one.
        if (what === undefined) expect(asked.branch).toBe('refs/tags/v1');
        else expect(asked.unsupported).toBe(what);
    });

    test.each([
        'status',
        '-C sub status',
        'push --help',
        'fetch -h',
        '',
        '--version',
        'commit -m push',
        'stash push',
        'remote update',
    ])('leaves git %s to git', line => expect(parse(line)).toBeUndefined());

    test('a repository named apart from the folder is told, also by the environment', () => {
        expect(parse('--git-dir=../x/.git push')).toMatchObject({ gitDir: '/x/.git' });
        expect(parse('--git-dir /x/.git push')).toMatchObject({ gitDir: '/x/.git' });
        expect(parse('push', { gitDir: '.git' })).toMatchObject({ gitDir: '/repo/.git' });
        expect(parse('push', { workTree: '/y' })).toMatchObject({ unsupported: 'GIT_WORK_TREE' });
    });

    test('a refusal is one line', () => {
        const line = carryRefusal('push', '--force\nX: y is not supported');
        expect(line).not.toContain('\n');
        expect(line).toContain('--force X: y is not supported. This repository uses the Clowdy GitHub App');
    });
});

test('the list of the App’s repositories is there only while there are some', () => {
    const shim = installShim(tempDir());
    const file = join(shim.dir, 'github-app-repositories');
    expect(existsSync(file)).toBe(false);
    writeAppRepositories(shim, ['acme/app', 'acme/site']);
    expect(readFileSync(file, 'utf8')).toBe('acme/app\nacme/site\n');
    writeAppRepositories(shim, []);
    expect(existsSync(file)).toBe(false);
});

test('the Windows wrapper asks the daemon first and runs the real git when told to', () => {
    const shim = installShim(tempDir(), { platform: 'win32' });
    const lines = readFileSync(join(shim.dir, 'git.cmd'), 'utf8').split('\r\n');
    const at = (line: string) => {
        const index = lines.indexOf(line);
        expect([line, index >= 0]).toEqual([line, true]);
        return index;
    };
    const order = [
        'if not defined CLOWDY_CLI_AUTH goto run',
        'if not defined CLOWDY_GIT_CARRY if not exist "%CLOWDY_GIT_LIST%" goto run',
        ':scan',
        ':listed',
        'if not defined CLOWDY_GIT_URL goto run',
        'set CLOWDY_GIT_URL|findstr /i /l "github.com" >nul || goto run',
        'set CLOWDY_GIT_URL|findstr /i /l /e /g:"%CLOWDY_GIT_LIST%" >nul || goto run',
        'call "%CLOWDY_CLI%" git-carry %*',
        'if not "%CARRY_EXIT%"=="86" exit /b %CARRY_EXIT%',
        ':run',
        '"%REAL_GIT%" %*',
        'call "%CLOWDY_CLI%" git-post-commit %*',
    ].map(at);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(lines.filter(line => line === '"%REAL_GIT%" %*')).toHaveLength(1);
    // Inside brackets cmd.exe takes a `)` or `&` of a path for its own.
    expect(lines.filter(line => /\(.*%(?:REAL_GIT|CLOWDY_GIT_GLOBALS)%/.test(line))).toEqual([]);
    // Every way to the CLI passes the look at the list, and every label that is gone to is there.
    const labels = new Set(lines.filter(line => line.startsWith(':')).map(line => line.slice(1)));
    for (const [, label] of lines.join('\n').matchAll(/goto (\w+)/g)) expect(labels).toContain(label!);
    writeAppRepositories(shim, ['acme/app']);
    expect(readFileSync(join(shim.dir, 'github-app-repositories.txt'), 'utf8')).toBe('/acme/app\r\n');
    writeAppRepositories(shim, []);
    expect(existsSync(join(shim.dir, 'github-app-repositories.txt'))).toBe(false);
});

describe.each(['sh', 'dash', 'bash', 'zsh', 'busybox'].filter(name => Bun.which(name)))('the wrapper in %s', name => {
    const command = name === 'busybox' ? ['busybox', 'sh'] : name === 'zsh' ? ['zsh', '--emulate', 'sh'] : [name];

    test.each([
        { origin: 'git@github.com:Acme/App.git', args: ['push', '-u', 'origin', 'a b'], asks: true },
        { origin: 'https://github.com/acme/app/', args: ['fetch'], asks: true },
        { origin: 'https://github.com/acme/app', args: ['--no-pager', 'pull'], asks: true },
        {
            origin: 'https://github.com/acme/app',
            args: ['-c', 'core.abbrev=12', '-C', '.', 'fetch', 'x y'],
            asks: true,
        },
        {
            origin: 'https://example.com/a',
            args: ['-c', 'url.https://github.com/acme/app.insteadOf=https://example.com/a', 'push'],
            asks: true,
        },
        { origin: 'https://github.com/acme/app-two', args: ['fetch'], asks: false },
        { origin: 'https://github.com/xacme/app', args: ['fetch'], asks: false },
        { origin: 'https://github.com/acme/app-two', args: ['-C', '.', 'fetch'], asks: false },
        { origin: 'https://github.com/acme/app-two', args: ['-c', 'core.abbrev=12', 'fetch'], asks: false },
        { origin: 'https://gitlab.com/acme/app', args: ['--no-pager', 'pull'], asks: false },
        { origin: 'https://gitlab.com/acme/app', args: ['fetch'], asks: false },
        { origin: 'https://github.com/acme/app', args: ['status'], asks: false },
    ])('$origin, $args', ({ origin, args, asks }) => {
        const shim = installShim(tempDir('a data folder'));
        writeAppRepositories(shim, ['acme/site', 'acme/app']);
        const repo = makeRepo(tempDir());
        git(repo, 'remote', 'add', 'origin', origin);
        const log = join(tempDir(), 'log');
        const cli = `${log}.cli`;
        const real = join(tempDir(), 'git');
        // The real git, which says what it was run with instead of going to the network.
        writeFileSync(
            real,
            `#!/bin/sh\nfor word; do [ "$word" = ls-remote ] && exec '${Bun.which('git', { PATH: process.env.PATH! })}' "$@"; done\necho "real $#:$*"\nexit 5\n`
        );
        const ran = (answer: number) => {
            writeFileSync(cli, `#!/bin/sh\necho "asked $#:$*"\nexit ${answer}\n`);
            for (const file of [real, cli]) chmodSync(file, 0o755);
            const run = Bun.spawnSync([...command, join(shim.dir, 'git'), ...args], {
                cwd: repo,
                env: {
                    ...process.env,
                    PATH: [shim.dir, join(real, '..'), process.env.PATH].join(delimiter),
                    CLOWDY_CLI: cli,
                    CLOWDY_CLI_URL: 'http://127.0.0.1:9',
                    CLOWDY_CLI_AUTH: 'x',
                },
            });
            return { out: run.stdout.toString(), code: run.exitCode };
        };
        const asked = `asked ${args.length + 1}:git-carry ${args.join(' ')}\n`;
        const native = `real ${args.length}:${args.join(' ')}\n`;
        expect(ran(3)).toEqual(asks ? { out: asked, code: 3 } : { out: native, code: 5 });
        expect(ran(86)).toEqual({ out: asks ? asked + native : native, code: 5 });
    });
});
