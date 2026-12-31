import { afterEach, describe, expect, test } from 'bun:test';
import {
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readlinkSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Discovery } from '../src/engine/acp/discovery';
import { terminalEnvironment } from '../src/terminals/shell';
import {
    ensureNpmUserPrefix,
    ensureShellProfilePath,
    linkBinaries,
    localBinDir,
    managedToolsRoot,
    mergeToolPath,
    npmGlobalBinDir,
    withToolPaths,
} from '../src/tools/paths';

const tempDirs: string[] = [];

function makeTemp(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
});

describe('mergeToolPath and withToolPaths', () => {
    test('inserts missing user tool dirs before /usr/bin while preserving Homebrew ahead', () => {
        const merged = mergeToolPath(
            '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
            ['/Users/dev/.local/bin', '/Users/dev/.bun/bin'],
            'darwin'
        );
        expect(merged).toBe('/opt/homebrew/bin:/usr/local/bin:/Users/dev/.local/bin:/Users/dev/.bun/bin:/usr/bin:/bin');
    });

    test('does not duplicate directories already present in PATH', () => {
        const merged = mergeToolPath(
            '/Users/dev/.local/bin:/usr/bin:/bin',
            ['/Users/dev/.local/bin', '/Users/dev/.cargo/bin'],
            'linux'
        );
        expect(merged).toBe('/Users/dev/.local/bin:/Users/dev/.cargo/bin:/usr/bin:/bin');
    });

    test('withToolPaths only adds directories that exist on disk', () => {
        const home = makeTemp('clowdy-path-home-');
        const unchanged = withToolPaths({ PATH: '/usr/bin:/bin', HOME: home }, { platform: 'darwin', home });
        expect(unchanged.PATH).toBe('/usr/bin:/bin');

        const local = localBinDir(home);
        mkdirSync(local, { recursive: true });
        const updated = withToolPaths({ PATH: '/usr/bin:/bin', HOME: home }, { platform: 'darwin', home });
        expect(updated.PATH).toBe(`${local}:/usr/bin:/bin`);
    });

    test('terminalEnvironment and Discovery immediately see newly created user tool dirs', async () => {
        const home = makeTemp('clowdy-term-home-');
        const pnpmBin = join(home, 'Library', 'pnpm', 'bin');
        mkdirSync(pnpmBin, { recursive: true });
        writeFileSync(join(pnpmBin, 'pnpm'), '#!/bin/sh\n', { mode: 0o755 });

        const termEnv = terminalEnvironment({ PATH: '/usr/bin:/bin', HOME: home });
        if (process.platform === 'darwin') {
            expect(termEnv.PATH.split(':').indexOf(pnpmBin)).toBeLessThan(termEnv.PATH.split(':').indexOf('/usr/bin'));
        }

        const discovery = new Discovery({
            env: { PATH: '/usr/bin:/bin', HOME: home },
            home,
            platform: 'darwin',
            loginPath: async () => '/usr/bin:/bin',
        });
        expect((await discovery.find(['pnpm']))?.path).toBe(join(pnpmBin, 'pnpm'));

        // A directory created after startup becomes visible after refresh().
        const bunBin = join(home, '.bun', 'bin');
        mkdirSync(bunBin, { recursive: true });
        writeFileSync(join(bunBin, 'bun'), '#!/bin/sh\n', { mode: 0o755 });
        discovery.refresh();
        expect((await discovery.find(['bun']))?.path).toBe(join(bunBin, 'bun'));
    });
});

describe('linkBinaries', () => {
    test('creates and updates Clowdy-managed symlinks atomically', () => {
        const home = makeTemp('clowdy-link-home-');
        const binDir = localBinDir(home);
        const managed = managedToolsRoot(home);
        const v1 = join(managed, 'jq', '1.8.1', 'jq');
        const v2 = join(managed, 'jq', '1.8.2', 'jq');
        mkdirSync(join(managed, 'jq', '1.8.1'), { recursive: true });
        mkdirSync(join(managed, 'jq', '1.8.2'), { recursive: true });
        writeFileSync(v1, 'v1');
        writeFileSync(v2, 'v2');

        expect(linkBinaries(binDir, managed, [{ name: 'jq', target: v1 }])).toEqual({ linked: ['jq'], skipped: [] });
        expect(readlinkSync(join(binDir, 'jq'))).toBe(v1);

        // Clowdy-created link is safely updated to v2.
        expect(linkBinaries(binDir, managed, [{ name: 'jq', target: v2 }])).toEqual({ linked: ['jq'], skipped: [] });
        expect(readlinkSync(join(binDir, 'jq'))).toBe(v2);
    });

    test('never replaces a regular file or foreign symlink in ~/.local/bin', () => {
        const home = makeTemp('clowdy-link-protect-');
        const binDir = localBinDir(home);
        const managed = managedToolsRoot(home);
        mkdirSync(binDir, { recursive: true });
        mkdirSync(join(managed, 'node', '26.15.1', 'bin'), { recursive: true });

        const userFile = join(binDir, 'node');
        writeFileSync(userFile, 'user-custom-node');
        const foreignTarget = join(home, 'custom-npx');
        writeFileSync(foreignTarget, 'user-npx');
        symlinkSync(foreignTarget, join(binDir, 'npx'));

        expect(() =>
            linkBinaries(binDir, managed, [
                { name: 'node', target: join(managed, 'node', '26.15.1', 'bin', 'node'), required: true },
                { name: 'npm', target: join(managed, 'node', '26.15.1', 'bin', 'npm'), required: true },
            ])
        ).toThrow('file Clowdy did not create');

        // Neither the user file nor npm was touched.
        expect(readFileSync(userFile, 'utf8')).toBe('user-custom-node');
        expect(() => lstatSync(join(binDir, 'npm'))).toThrow();

        // Optional foreign link is skipped while required link succeeds.
        const result = linkBinaries(binDir, managed, [
            { name: 'npm', target: join(managed, 'node', '26.15.1', 'bin', 'npm'), required: true },
            { name: 'npx', target: join(managed, 'node', '26.15.1', 'bin', 'npx'), required: false },
        ]);
        expect(result).toEqual({ linked: ['npm'], skipped: ['npx'] });
        expect(readlinkSync(join(binDir, 'npx'))).toBe(foreignTarget);
    });
});

describe('ensureNpmUserPrefix', () => {
    test('creates ~/.npmrc when absent and never overwrites an existing ~/.npmrc', () => {
        const home1 = makeTemp('clowdy-npmrc-new-');
        const first = ensureNpmUserPrefix(home1);
        expect(first.createdNpmrc).toBe(true);
        expect(first.binDir).toBe(npmGlobalBinDir(home1));
        expect(readFileSync(join(home1, '.npmrc'), 'utf8')).toBe(`prefix=${join(home1, '.npm-global')}\n`);

        const home2 = makeTemp('clowdy-npmrc-existing-');
        const existingContent = '//registry.npmjs.org/:_authToken=secret\n';
        writeFileSync(join(home2, '.npmrc'), existingContent);
        const nodeDir = join(home2, 'node');
        mkdirSync(join(nodeDir, 'lib', 'node_modules', 'npm'), { recursive: true });

        const second = ensureNpmUserPrefix(home2, nodeDir);
        expect(second.createdNpmrc).toBe(false);
        expect(readFileSync(join(home2, '.npmrc'), 'utf8')).toBe(existingContent);
        expect(readFileSync(join(nodeDir, 'lib', 'node_modules', 'npm', 'npmrc'), 'utf8')).toContain(
            `prefix=${join(home2, '.npm-global')}`
        );
    });
});

describe('ensureShellProfilePath', () => {
    test('skips editing when all directories are already on the login shell PATH', () => {
        const home = makeTemp('clowdy-profile-skip-');
        const local = localBinDir(home);
        const result = ensureShellProfilePath({
            home,
            platform: 'darwin',
            shell: '/bin/zsh',
            neededDirs: [local],
            existingShellPath: `${local}:/usr/bin:/bin`,
        });
        expect(result.changed).toBe(false);
        expect(() => readFileSync(join(home, '.zshrc'), 'utf8')).toThrow();
    });

    test('adds at most one marked block and updates it in place on subsequent installs', () => {
        const home = makeTemp('clowdy-profile-zsh-');
        const zshrc = join(home, '.zshrc');
        writeFileSync(zshrc, '# user config\nexport EDITOR=vim\n');

        const first = ensureShellProfilePath({
            home,
            platform: 'darwin',
            shell: '/bin/zsh',
            neededDirs: [localBinDir(home)],
            existingShellPath: '/usr/bin:/bin',
        });
        expect(first.changed).toBe(true);
        expect(first.file).toBe(zshrc);

        // Repeat with same dir is a no-op.
        const repeat = ensureShellProfilePath({
            home,
            platform: 'darwin',
            shell: '/bin/zsh',
            neededDirs: [localBinDir(home)],
            existingShellPath: '/usr/bin:/bin',
        });
        expect(repeat.changed).toBe(false);

        // Adding a second dir updates the single block in place.
        const second = ensureShellProfilePath({
            home,
            platform: 'darwin',
            shell: '/bin/zsh',
            neededDirs: [join(home, '.bun', 'bin')],
            existingShellPath: '/usr/bin:/bin',
        });
        expect(second.changed).toBe(true);

        const content = readFileSync(zshrc, 'utf8');
        expect(content.match(/# >>> clowdy tools >>>/g)?.length).toBe(1);
        expect(content.match(/# <<< clowdy tools <<</g)?.length).toBe(1);
        expect(content).toContain('# user config\nexport EDITOR=vim');
        expect(content).toContain('$HOME/.local/bin');
        expect(content).toContain('$HOME/.bun/bin');
    });

    test('supports fish and bash profiles', () => {
        const home = makeTemp('clowdy-profile-fish-');
        const fishRes = ensureShellProfilePath({
            home,
            platform: 'linux',
            shell: '/usr/bin/fish',
            neededDirs: [localBinDir(home)],
            existingShellPath: '/usr/bin:/bin',
        });
        expect(fishRes.changed).toBe(true);
        expect(fishRes.file).toBe(join(home, '.config', 'fish', 'config.fish'));
        expect(readFileSync(fishRes.file!, 'utf8')).toContain('fish_add_path -p "$HOME/.local/bin"');

        const bashRes = ensureShellProfilePath({
            home,
            platform: 'linux',
            shell: '/bin/bash',
            neededDirs: [localBinDir(home)],
            existingShellPath: '/usr/bin:/bin',
        });
        expect(bashRes.changed).toBe(true);
        expect(bashRes.file).toBe(join(home, '.bashrc'));
    });
});
