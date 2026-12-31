import { afterEach, describe, expect, test } from 'bun:test';
import {
    chmodSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readlinkSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Discovery } from '../src/engine/acp/discovery';
import { terminalEnvironment } from '../src/terminals/shell';
import {
    assertLinkSlotsAvailable,
    bunBinDir,
    cargoBinDir,
    ensureNpmUserPrefix,
    ensureShellProfilePath,
    ensureToolsWorkDir,
    linkBinaries,
    localBinDir,
    managedToolsRoot,
    mergeToolPath,
    npmGlobalBinDir,
    pnpmBinDirs,
    readClowdyInstalledDirs,
    recordClowdyInstalledDirs,
    shellProfileTarget,
    userToolDirs,
    withoutToolPaths,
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
        const dir = tempDirs.pop()!;
        try {
            chmodSync(dir, 0o755);
        } catch {
            // Ignore cleanup chmod error.
        }
        rmSync(dir, { recursive: true, force: true });
    }
});

describe('mergeToolPath and withToolPaths', () => {
    test('appends user tool dirs by default so stale folders never hide system binaries', () => {
        const merged = mergeToolPath(
            '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
            ['/Users/dev/.cargo/bin', '/Users/dev/.bun/bin'],
            'darwin'
        );
        expect(merged).toBe('/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/Users/dev/.cargo/bin:/Users/dev/.bun/bin');
    });

    test('places only Clowdy-recorded directories ahead of /usr/bin while preserving Homebrew ahead', () => {
        const merged = mergeToolPath(
            '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
            ['/Users/dev/.local/bin', '/Users/dev/.cargo/bin'],
            'darwin',
            new Set(['/Users/dev/.local/bin'])
        );
        expect(merged).toBe(
            '/opt/homebrew/bin:/usr/local/bin:/Users/dev/.local/bin:/usr/bin:/bin:/Users/dev/.cargo/bin'
        );
    });

    test('does not duplicate directories already present in PATH', () => {
        const merged = mergeToolPath(
            '/Users/dev/.local/bin:/usr/bin:/bin',
            ['/Users/dev/.local/bin', '/Users/dev/.cargo/bin'],
            'linux'
        );
        expect(merged).toBe('/Users/dev/.local/bin:/usr/bin:/bin:/Users/dev/.cargo/bin');
    });

    test('withToolPaths only adds existing dirs, never creates tools root on read, and prioritizes recorded dirs', () => {
        const home = makeTemp('clowdy-path-home-');
        const unchanged = withToolPaths({ PATH: '/usr/bin:/bin', HOME: home }, { platform: 'darwin', home });
        expect(unchanged.PATH).toBe('/usr/bin:/bin');
        expect(existsSync(managedToolsRoot(home))).toBe(false);

        const local = localBinDir(home);
        const cargo = join(home, '.cargo', 'bin');
        mkdirSync(local, { recursive: true });
        mkdirSync(cargo, { recursive: true });

        // Before Clowdy installs into either folder, both are appended after /usr/bin.
        const appended = withToolPaths({ PATH: '/usr/bin:/bin', HOME: home }, { platform: 'darwin', home });
        expect(appended.PATH).toBe(`/usr/bin:/bin:${local}:${cargo}`);
        expect(readClowdyInstalledDirs(home).size).toBe(0);
        expect(existsSync(managedToolsRoot(home))).toBe(false);

        // Once Clowdy records an install in ~/.local/bin, only ~/.local/bin moves ahead of /usr/bin.
        recordClowdyInstalledDirs(home, [local]);
        const prioritized = withToolPaths({ PATH: '/usr/bin:/bin', HOME: home }, { platform: 'darwin', home });
        expect(prioritized.PATH).toBe(`${local}:/usr/bin:/bin:${cargo}`);

        // Linux has no stubs to get ahead of, so the system's own programs stay first there.
        const linux = withToolPaths({ PATH: '/usr/bin:/bin', HOME: home }, { platform: 'linux', home });
        expect(linux.PATH).toBe(`/usr/bin:/bin:${local}:${cargo}`);
    });

    test('withToolPaths names an SDK in its default folder, unless the person has set one or another dotnet comes first', () => {
        const home = makeTemp('clowdy-sdk-vars-');
        const sdk = join(home, 'Android', 'Sdk');
        const other = join(home, 'other');
        for (const dir of [join(sdk, 'platform-tools'), join(home, '.dotnet'), other])
            mkdirSync(dir, { recursive: true });
        writeFileSync(join(home, '.dotnet', 'dotnet'), '');
        writeFileSync(join(other, 'dotnet'), '');
        const read = (env: Record<string, string>) =>
            withToolPaths({ HOME: home, PATH: '/nowhere', ...env }, { platform: 'linux', home });

        const found = read({});
        expect(found).toMatchObject({ ANDROID_HOME: sdk, DOTNET_ROOT: join(home, '.dotnet') });
        expect(found.PATH?.split(':')).toContain(join(sdk, 'platform-tools'));
        expect(read({ ANDROID_HOME: '/opt/sdk' }).ANDROID_HOME).toBe('/opt/sdk');
        expect(read({ ANDROID_SDK_ROOT: '/opt/sdk' }).ANDROID_HOME).toBeUndefined();
        expect(read({ PATH: other }).DOTNET_ROOT).toBeUndefined();
    });

    test('withoutToolPaths leaves a login shell to say what the profile of the person adds', () => {
        const env = { PATH: '/home/u/.local/bin:/home/u/.bun/bin/:/custom/cargo/bin:/usr/bin:/bin', HOME: '/home/u' };

        expect(withoutToolPaths({ ...env, CARGO_HOME: '/custom/cargo' }, 'linux').PATH).toBe('/usr/bin:/bin');
        expect(withoutToolPaths(env, 'linux').PATH).toBe('/custom/cargo/bin:/usr/bin:/bin');
        expect(withoutToolPaths({ HOME: '/home/u' }, 'linux')).toEqual({ HOME: '/home/u' });
    });

    test('resolves BUN_INSTALL, CARGO_HOME, PNPM_HOME and XDG_DATA_HOME consistently', () => {
        const env = {
            BUN_INSTALL: '/custom/bun',
            CARGO_HOME: '/custom/cargo',
            PNPM_HOME: '/custom/pnpm',
            XDG_DATA_HOME: '/custom/xdg',
        };
        expect(bunBinDir('/home/u', 'linux', env)).toBe('/custom/bun/bin');
        expect(cargoBinDir('/home/u', 'linux', env)).toBe('/custom/cargo/bin');
        expect(pnpmBinDirs('/home/u', 'linux', env)).toEqual(['/custom/pnpm/bin', '/custom/pnpm']);
        expect(pnpmBinDirs('/home/u', 'linux', { XDG_DATA_HOME: '/custom/xdg' })).toEqual([
            '/custom/xdg/pnpm/bin',
            '/custom/xdg/pnpm',
        ]);
        const dirs = userToolDirs('/home/u', 'linux', env);
        expect(dirs).toContain('/custom/bun/bin');
        expect(dirs).toContain('/custom/cargo/bin');
        expect(dirs).toContain('/custom/pnpm/bin');
    });

    test('terminalEnvironment and Discovery immediately see newly created user tool dirs', async () => {
        const home = makeTemp('clowdy-term-home-');
        const pnpmBin = join(home, 'Library', 'pnpm', 'bin');
        mkdirSync(pnpmBin, { recursive: true });
        writeFileSync(join(pnpmBin, 'pnpm'), '#!/bin/sh\n', { mode: 0o755 });
        recordClowdyInstalledDirs(home, [pnpmBin]);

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

    test('ensureToolsWorkDir creates a private 0700 folder under home', () => {
        const home = makeTemp('clowdy-work-dir-');
        const work = ensureToolsWorkDir(home);
        expect(work).toBe(join(managedToolsRoot(home), '.work'));
        expect(statSync(work).mode & 0o777).toBe(0o700);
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
    test('never creates or modifies ~/.npmrc and sets prefix only in bundled npmrc', () => {
        const home1 = makeTemp('clowdy-npmrc-none-');
        const nodeDir1 = join(home1, 'node');
        mkdirSync(join(nodeDir1, 'lib', 'node_modules', 'npm'), { recursive: true });

        const first = ensureNpmUserPrefix(home1, nodeDir1);
        expect(first.binDir).toBe(npmGlobalBinDir(home1));
        expect(existsSync(join(home1, '.npmrc'))).toBe(false);
        expect(readFileSync(join(nodeDir1, 'lib', 'node_modules', 'npm', 'npmrc'), 'utf8')).toBe(
            `prefix=${join(home1, '.npm-global')}\n`
        );

        const home2 = makeTemp('clowdy-npmrc-existing-');
        const existingContent = '//registry.npmjs.org/:_authToken=secret\n';
        writeFileSync(join(home2, '.npmrc'), existingContent);
        const nodeDir2 = join(home2, 'node');
        mkdirSync(join(nodeDir2, 'lib', 'node_modules', 'npm'), { recursive: true });

        ensureNpmUserPrefix(home2, nodeDir2);
        expect(readFileSync(join(home2, '.npmrc'), 'utf8')).toBe(existingContent);
        expect(readFileSync(join(nodeDir2, 'lib', 'node_modules', 'npm', 'npmrc'), 'utf8')).toContain(
            `prefix=${join(home2, '.npm-global')}`
        );
    });
});

describe('assertLinkSlotsAvailable', () => {
    test('throws for a foreign file and allows missing or Clowdy-managed links', () => {
        const home = makeTemp('clowdy-slots-');
        const binDir = localBinDir(home);
        const managed = managedToolsRoot(home);
        mkdirSync(binDir, { recursive: true });

        expect(() => assertLinkSlotsAvailable(binDir, managed, ['node', 'npm'])).not.toThrow();

        writeFileSync(join(binDir, 'node'), 'user-binary');
        expect(() => assertLinkSlotsAvailable(binDir, managed, ['node', 'npm'])).toThrow('file Clowdy did not create');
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

    test('never deletes user lines when a start marker has no end marker across repeated installs', () => {
        const home = makeTemp('clowdy-profile-damaged-');
        const zshrc = join(home, '.zshrc');
        writeFileSync(zshrc, '# before\n# >>> clowdy tools >>>\nexport USER_SECRET_LINE=keep_me\n');

        ensureShellProfilePath({
            home,
            platform: 'darwin',
            shell: '/bin/zsh',
            neededDirs: [localBinDir(home)],
            existingShellPath: '/usr/bin:/bin',
        });
        // Second install must pair the end marker with the LAST start marker before it, leaving USER_SECRET_LINE intact.
        ensureShellProfilePath({
            home,
            platform: 'darwin',
            shell: '/bin/zsh',
            neededDirs: [join(home, '.bun', 'bin')],
            existingShellPath: '/usr/bin:/bin',
        });

        const after = readFileSync(zshrc, 'utf8');
        expect(after).toContain('# before\n# >>> clowdy tools >>>\nexport USER_SECRET_LINE=keep_me\n');
        expect(after).toContain('$HOME/.local/bin');
        expect(after).toContain('$HOME/.bun/bin');
        expect(after.match(/# <<< clowdy tools <<</g)?.length).toBe(1);
    });

    test('leaves a damaged block with foreign lines untouched and appends a clean block', () => {
        const home = makeTemp('clowdy-profile-foreign-');
        const zshrc = join(home, '.zshrc');
        const original = '# >>> clowdy tools >>>\nexport USER_IN_BLOCK=1\n# <<< clowdy tools <<<\n';
        writeFileSync(zshrc, original);

        ensureShellProfilePath({
            home,
            platform: 'darwin',
            shell: '/bin/zsh',
            neededDirs: [localBinDir(home)],
            existingShellPath: '/usr/bin:/bin',
        });

        const after = readFileSync(zshrc, 'utf8');
        expect(after).toContain(original);
        expect(after).toContain('$HOME/.local/bin');
    });

    test('resolves symlinked profile, preserves mode, and keeps old file intact when write fails', () => {
        const home = makeTemp('clowdy-profile-symlink-');
        const dotfiles = join(home, 'dotfiles');
        mkdirSync(dotfiles, { recursive: true });
        const realTarget = join(dotfiles, 'zshrc');
        writeFileSync(realTarget, '# dotfile\n', { mode: 0o600 });
        symlinkSync(realTarget, join(home, '.zshrc'));

        ensureShellProfilePath({
            home,
            platform: 'darwin',
            shell: '/bin/zsh',
            neededDirs: [localBinDir(home)],
            existingShellPath: '/usr/bin:/bin',
        });

        // Symlink itself is preserved, real target updated with original 0600 mode.
        expect(lstatSync(join(home, '.zshrc')).isSymbolicLink()).toBe(true);
        expect(statSync(realTarget).mode & 0o777).toBe(0o600);
        expect(readFileSync(realTarget, 'utf8')).toContain('$HOME/.local/bin');

        // Make dotfiles directory read-only so creating a temp file beside realTarget fails atomically.
        const beforeFailure = readFileSync(realTarget, 'utf8');
        chmodSync(dotfiles, 0o555);
        try {
            expect(() =>
                ensureShellProfilePath({
                    home,
                    platform: 'darwin',
                    shell: '/bin/zsh',
                    neededDirs: [join(home, '.bun', 'bin')],
                    existingShellPath: '/usr/bin:/bin',
                })
            ).toThrow();
            expect(readFileSync(realTarget, 'utf8')).toBe(beforeFailure);
        } finally {
            chmodSync(dotfiles, 0o755);
        }
    });

    test('leaves a read-only profile as it is', () => {
        const home = makeTemp('clowdy-readonly-profile-');
        const file = join(home, '.zshrc');
        writeFileSync(file, '# mine\n', { mode: 0o444 });

        // Root may write any file, so there is no protection to keep there.
        if (process.getuid?.() === 0) return;

        expect(() =>
            ensureShellProfilePath({
                home,
                platform: 'darwin',
                shell: '/bin/zsh',
                neededDirs: [join(home, '.bun', 'bin')],
                existingShellPath: '/usr/bin',
            })
        ).toThrow('read-only');
        expect(readFileSync(file, 'utf8')).toBe('# mine\n');
        expect(statSync(file).mode & 0o777).toBe(0o444);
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

    test('macOS bash prefers existing .bash_profile, .bash_login, or .profile before creating .bash_profile', () => {
        const homeProfile = makeTemp('clowdy-mac-bash-profile-');
        writeFileSync(join(homeProfile, '.profile'), '# existing profile\n');
        expect(shellProfileTarget(homeProfile, 'darwin', '/bin/bash').file).toBe(join(homeProfile, '.profile'));

        const homeLogin = makeTemp('clowdy-mac-bash-login-');
        writeFileSync(join(homeLogin, '.bash_login'), '# existing login\n');
        writeFileSync(join(homeLogin, '.profile'), '# existing profile\n');
        expect(shellProfileTarget(homeLogin, 'darwin', '/bin/bash').file).toBe(join(homeLogin, '.bash_login'));

        const homeBashProfile = makeTemp('clowdy-mac-bash-bp-');
        writeFileSync(join(homeBashProfile, '.bash_profile'), '# existing bp\n');
        writeFileSync(join(homeBashProfile, '.bash_login'), '# existing login\n');
        expect(shellProfileTarget(homeBashProfile, 'darwin', '/bin/bash').file).toBe(
            join(homeBashProfile, '.bash_profile')
        );

        const homeEmpty = makeTemp('clowdy-mac-bash-empty-');
        expect(shellProfileTarget(homeEmpty, 'darwin', '/bin/bash').file).toBe(join(homeEmpty, '.bash_profile'));
    });

    test('zsh respects ZDOTDIR when set', () => {
        const home = makeTemp('clowdy-zdotdir-home-');
        const zdotdir = join(home, 'zsh-config');
        const result = ensureShellProfilePath({
            home,
            platform: 'darwin',
            shell: '/bin/zsh',
            zdotdir,
            neededDirs: [localBinDir(home)],
            existingShellPath: '/usr/bin:/bin',
        });
        expect(result.changed).toBe(true);
        expect(result.file).toBe(join(zdotdir, '.zshrc'));
        expect(existsSync(join(home, '.zshrc'))).toBe(false);
        expect(readFileSync(join(zdotdir, '.zshrc'), 'utf8')).toContain('$HOME/.local/bin');
    });
});
