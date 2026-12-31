import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseToolVersion } from '../src/tools/catalog';
import { meetsGlibc, parseGlibcVersion, type ToolMachine } from '../src/tools/machine';
import { toolInstallPlan } from '../src/tools/plans';

function machine(overrides: Partial<ToolMachine> & { bins?: readonly string[] } = {}): ToolMachine {
    const bins = new Set(overrides.bins ?? ['tar', 'curl', 'sh', 'bash', 'unzip']);
    return {
        platform: overrides.platform ?? 'linux',
        arch: overrides.arch ?? 'x64',
        libc: overrides.libc ?? 'glibc',
        glibcVersion: overrides.glibcVersion ?? { major: 2, minor: 41 },
        isAlpine: overrides.isAlpine ?? false,
        ...(overrides.hasNodeMuslLibs !== undefined && { hasNodeMuslLibs: overrides.hasNodeMuslLibs }),
        root: overrides.root ?? false,
        home: overrides.home ?? '/home/dev',
        ...(overrides.env && { env: overrides.env }),
        which: overrides.which ?? (name => (bins.has(name) ? `/usr/bin/${name}` : undefined)),
    };
}

describe('parseGlibcVersion and meetsGlibc', () => {
    test('parses getconf and ldd glibc outputs', () => {
        expect(parseGlibcVersion('glibc 2.41\n')).toEqual({ major: 2, minor: 41 });
        expect(parseGlibcVersion('ldd (Debian GLIBC 2.36-9+deb12u4) 2.36\n')).toEqual({ major: 2, minor: 36 });
        expect(parseGlibcVersion('ldd (GNU libc) 2.31\n')).toEqual({ major: 2, minor: 31 });
        expect(parseGlibcVersion('musl libc (x86_64)\nVersion 1.2.5\n')).toBeUndefined();
    });

    test('compares glibc minimum versions strictly', () => {
        expect(meetsGlibc({ major: 2, minor: 34 }, 2, 34)).toBe(true);
        expect(meetsGlibc({ major: 2, minor: 41 }, 2, 34)).toBe(true);
        expect(meetsGlibc({ major: 3, minor: 0 }, 2, 34)).toBe(true);
        expect(meetsGlibc({ major: 2, minor: 33 }, 2, 34)).toBe(false);
        expect(meetsGlibc(undefined, 2, 34)).toBe(false);
    });
});

describe('parseToolVersion', () => {
    test('extracts versions across all tool output formats', () => {
        expect(parseToolVersion('v26.15.1\n')).toBe('26.15.1');
        expect(parseToolVersion('1.5.0\n')).toBe('1.5.0');
        expect(parseToolVersion('12.31.0\n')).toBe('12.31.0');
        expect(parseToolVersion('Python 3.15.3\n')).toBe('3.15.3');
        expect(parseToolVersion('uv 0.14.0 (abc123 2026-12-01)\n')).toBe('0.14.0');
        expect(parseToolVersion('ripgrep 16.0.0\n')).toBe('16.0.0');
        expect(parseToolVersion('jq-1.8.2\n')).toBe('1.8.2');
        expect(parseToolVersion('openjdk version "25.0.5.1" 2026-10-20 LTS\n')).toBe('25.0.5.1');
        expect(parseToolVersion('go version go1.27.5 darwin/arm64\n')).toBe('1.27.5');
        expect(parseToolVersion('rustc 1.101.0 (4fe83d837 2026-12-22)\n')).toBe('1.101.0');
        expect(parseToolVersion('Docker version 27.5.1, build 9f9e405\n')).toBe('27.5.1');
    });
});

describe('toolInstallPlan', () => {
    test('macOS arm64 chooses official archives (without installCommand) and https-only scripts whose shown and run commands agree', () => {
        const mac = machine({
            platform: 'darwin',
            arch: 'arm64',
            libc: 'none',
            home: '/Users/dev',
            bins: ['tar', 'curl', 'sh', 'bash', 'unzip', 'brew'],
        });

        for (const archiveId of ['node', 'ripgrep', 'jq', 'java', 'go'] as const) {
            const plan = toolInstallPlan(archiveId, mac);
            expect(plan).toMatchObject({ kind: 'archive', tool: archiveId });
            expect('command' in (plan ?? {})).toBe(false);
        }

        for (const scriptId of ['bun', 'pnpm', 'uv', 'rust'] as const) {
            const plan = toolInstallPlan(scriptId, mac);
            expect(plan?.kind).toBe('script');
            if (plan?.kind === 'script') {
                expect(plan.args[0]).toBe('-c');
                // The person reads the vendor's own line; what runs is the same download with the same flags, from a file.
                const [download, run] = plan.command.split(' | ');

                expect(plan.args[1]).toContain(` && ${download} -o "$tmp" && `);
                expect(plan.args[1]).toEndWith(
                    ` && ${run!.replace(' -s --', '').replace(/\b(?:ba)?sh(?= -|$)/, '$& "$$tmp"')}`
                );
                expect(plan.args[1]).toContain('mktemp ./install.XXXXXX');
                expect(plan.args[1]).not.toMatch(/TMPDIR|\/tmp/);
                expect(download).toContain("--proto '=https'");
                expect(plan.command).not.toContain('mktemp');
            }
        }

        // Python without uv shows both the uv install step and uv python install --default.
        const pyNoUv = toolInstallPlan('python', mac);
        expect(pyNoUv).toMatchObject({ kind: 'uv-python' });
        if (pyNoUv?.kind === 'uv-python') {
            expect(pyNoUv.command).toContain('https://astral.sh/uv/install.sh');
            expect(pyNoUv.command).toEndWith('&& ~/.local/bin/uv python install --default');
        }

        // Python with uv already present shows only uv python install --default.
        const macWithUv = machine({
            platform: 'darwin',
            arch: 'arm64',
            libc: 'none',
            home: '/Users/dev',
            bins: ['tar', 'curl', 'sh', 'bash', 'unzip', 'uv'],
        });
        expect(toolInstallPlan('python', macWithUv)).toMatchObject({
            kind: 'uv-python',
            command: 'uv python install --default',
        });

        const docker = toolInstallPlan('docker', mac);
        expect(docker).toMatchObject({
            kind: 'command',
            command: 'brew install --cask docker-desktop',
        });
        expect(docker?.note).toContain('license');
    });

    test('macOS without brew returns guide-only (undefined) for Docker', () => {
        const mac = machine({ platform: 'darwin', arch: 'arm64', libc: 'none', bins: ['tar', 'curl', 'sh'] });
        expect(toolInstallPlan('docker', mac)).toBeUndefined();
    });

    test('Rust drops Unix package manager fallback when curl is absent', () => {
        const linuxWithApt = machine({
            platform: 'linux',
            arch: 'x64',
            libc: 'glibc',
            root: true,
            bins: ['apt-get', 'sh'],
        });
        expect(toolInstallPlan('rust', linuxWithApt)).toBeUndefined();

        const macWithBrew = machine({
            platform: 'darwin',
            arch: 'arm64',
            libc: 'none',
            bins: ['brew', 'sh'],
        });
        expect(toolInstallPlan('rust', macWithBrew)).toBeUndefined();
    });

    test('respects BUN_INSTALL, CARGO_HOME, PNPM_HOME and XDG_DATA_HOME in plan profileDirs', () => {
        const custom = machine({
            platform: 'linux',
            arch: 'x64',
            libc: 'glibc',
            home: '/home/dev',
            env: {
                BUN_INSTALL: '/opt/my-bun',
                CARGO_HOME: '/opt/my-cargo',
                PNPM_HOME: '/opt/my-pnpm',
            },
        });
        expect(toolInstallPlan('bun', custom)?.profileDirs).toEqual(['/opt/my-bun/bin']);
        expect(toolInstallPlan('rust', custom)?.profileDirs).toEqual(['/opt/my-cargo/bin']);
        expect(toolInstallPlan('pnpm', custom)?.profileDirs).toEqual(['/opt/my-pnpm/bin']);

        const xdg = machine({
            platform: 'linux',
            arch: 'x64',
            libc: 'glibc',
            home: '/home/dev',
            env: { XDG_DATA_HOME: '/home/dev/xdg-data' },
        });
        expect(toolInstallPlan('pnpm', xdg)?.profileDirs).toEqual(['/home/dev/xdg-data/pnpm/bin']);
    });

    test('Linux glibc >= 2.34 uses official builds; older glibc falls back to package manager for Node', () => {
        const modern = machine({
            platform: 'linux',
            arch: 'arm64',
            libc: 'glibc',
            glibcVersion: { major: 2, minor: 41 },
        });
        expect(toolInstallPlan('node', modern)).toMatchObject({ kind: 'archive', tool: 'node' });

        const oldWithApt = machine({
            platform: 'linux',
            arch: 'x64',
            libc: 'glibc',
            glibcVersion: { major: 2, minor: 31 },
            bins: ['tar', 'curl', 'sh', 'apt-get', 'sudo'],
        });
        expect(toolInstallPlan('node', oldWithApt)).toMatchObject({
            kind: 'command',
            command: 'sudo apt-get update && sudo apt-get install -y nodejs npm',
        });

        const oldNoSudo = machine({
            platform: 'linux',
            arch: 'x64',
            libc: 'glibc',
            glibcVersion: { major: 2, minor: 31 },
            bins: ['tar', 'curl', 'sh', 'apt-get'],
        });
        expect(toolInstallPlan('node', oldNoSudo)).toBeUndefined();
    });

    test('Alpine x64 Node prefers apk with root/sudo, else official archive only when libatomic and libstdc++ exist', () => {
        // Root on Alpine x64 uses apk directly.
        const alpineX64Root = machine({
            platform: 'linux',
            arch: 'x64',
            libc: 'musl',
            isAlpine: true,
            hasNodeMuslLibs: true,
            root: true,
            bins: ['tar', 'curl', 'sh', 'bash', 'unzip', 'apk'],
        });
        expect(toolInstallPlan('node', alpineX64Root)).toMatchObject({
            kind: 'command',
            command: 'apk add nodejs npm',
        });

        // Non-root with sudo on Alpine x64 uses sudo apk.
        const alpineX64Sudo = machine({
            platform: 'linux',
            arch: 'x64',
            libc: 'musl',
            isAlpine: true,
            hasNodeMuslLibs: false,
            root: false,
            bins: ['tar', 'curl', 'sh', 'apk', 'sudo'],
        });
        expect(toolInstallPlan('node', alpineX64Sudo)).toMatchObject({
            kind: 'command',
            command: 'sudo apk add nodejs npm',
        });

        // Non-root without sudo on Alpine x64 WITH libatomic + libstdc++ uses official musl archive.
        const alpineX64WithLibs = machine({
            platform: 'linux',
            arch: 'x64',
            libc: 'musl',
            isAlpine: true,
            hasNodeMuslLibs: true,
            root: false,
            bins: ['tar', 'curl', 'sh', 'bash', 'unzip', 'apk'],
        });
        expect(toolInstallPlan('node', alpineX64WithLibs)).toMatchObject({ kind: 'archive', tool: 'node' });
        expect(toolInstallPlan('bun', alpineX64WithLibs)).toMatchObject({ kind: 'script' });
        expect(toolInstallPlan('ripgrep', alpineX64WithLibs)).toMatchObject({ kind: 'archive', tool: 'ripgrep' });
        expect(toolInstallPlan('jq', alpineX64WithLibs)).toMatchObject({ kind: 'archive', tool: 'jq' });
        expect(toolInstallPlan('java', alpineX64WithLibs)).toMatchObject({ kind: 'archive', tool: 'java' });
        expect(toolInstallPlan('go', alpineX64WithLibs)).toMatchObject({ kind: 'archive', tool: 'go' });

        // Non-root without sudo on Alpine x64 WITHOUT libatomic/libstdc++ is guide-only.
        const alpineX64NoLibs = machine({
            platform: 'linux',
            arch: 'x64',
            libc: 'musl',
            isAlpine: true,
            hasNodeMuslLibs: false,
            root: false,
            bins: ['tar', 'curl', 'sh', 'apk'],
        });
        expect(toolInstallPlan('node', alpineX64NoLibs)).toBeUndefined();

        // Alpine arm64 root uses apk; non-root without sudo is guide-only even if libs exist.
        const alpineArm64Root = machine({
            platform: 'linux',
            arch: 'arm64',
            libc: 'musl',
            isAlpine: true,
            root: true,
            bins: ['tar', 'curl', 'sh', 'apk'],
        });
        expect(toolInstallPlan('node', alpineArm64Root)).toMatchObject({
            kind: 'command',
            command: 'apk add nodejs npm',
        });
        expect(toolInstallPlan('bun', alpineArm64Root)).toBeUndefined();
        expect(toolInstallPlan('pnpm', alpineArm64Root)).toMatchObject({ kind: 'script' });
        expect(toolInstallPlan('uv', alpineArm64Root)).toMatchObject({ kind: 'script' });
        expect(toolInstallPlan('python', alpineArm64Root)).toMatchObject({ kind: 'uv-python' });
        expect(toolInstallPlan('docker', alpineArm64Root)).toMatchObject({
            kind: 'command',
            command: 'apk add docker',
        });

        // Non-Alpine musl must not run bun.com/install (which only selects musl on /etc/alpine-release).
        const otherMusl = machine({
            platform: 'linux',
            arch: 'x64',
            libc: 'musl',
            isAlpine: false,
            bins: ['tar', 'curl', 'sh', 'bash', 'unzip'],
        });
        expect(toolInstallPlan('bun', otherMusl)).toBeUndefined();
    });

    test('unsupported architecture falls back to package manager or guide-only', () => {
        const riscv = machine({ platform: 'linux', arch: 'riscv64', libc: 'glibc', bins: ['tar', 'curl', 'sh'] });
        expect(toolInstallPlan('node', riscv)).toBeUndefined();
        expect(toolInstallPlan('go', riscv)).toBeUndefined();
        expect(toolInstallPlan('jq', riscv)).toBeUndefined();
        expect(toolInstallPlan('uv', riscv)).toBeUndefined();
    });

    test('Android SDK comes from the official Android CLI, or the one the machine has, only where Google builds it', () => {
        const mac = machine({ platform: 'darwin', arch: 'arm64', libc: 'none', home: '/Users/dev' });
        const sdk = '/Users/dev/Library/Android/sdk';
        const plan = toolInstallPlan('android', mac);
        expect(plan).toMatchObject({
            kind: 'script',
            command: expect.stringContaining('https://dl.google.com/android/cli/latest/darwin_arm64/install.sh'),
            profileDirs: ['/Users/dev/.local/bin', `${sdk}/platform-tools`, `${sdk}/cmdline-tools/latest/bin`],
        });
        // The folder is an argument of the shell, never part of its script.
        expect(plan?.kind === 'script' && plan.args.slice(2)).toEqual(['sh', sdk]);
        expect(plan?.kind === 'script' && plan.args[1]).not.toContain(sdk);

        const own = machine({ bins: ['android'], env: { ANDROID_HOME: '/opt/sdk' } });
        expect(toolInstallPlan('android', own)).toMatchObject({
            kind: 'command',
            program: '/usr/bin/android',
            args: ['--no-metrics', '--sdk=/opt/sdk', 'sdk', 'install', 'platform-tools', 'cmdline-tools/latest'],
        });

        expect(toolInstallPlan('android', machine({ arch: 'arm64' }))).toBeUndefined();
        expect(toolInstallPlan('android', machine({ libc: 'musl' }))).toBeUndefined();
    });

    test('Flutter is cloned into a folder of its own where git and unzip are there, on systems it is built for', () => {
        const bins = ['git', 'curl', 'unzip', 'bash', 'sh'];
        const dest = '/home/dev/.local/share/clowdy-tools/flutter';
        const plan = toolInstallPlan('flutter', machine({ bins }));
        expect(plan).toMatchObject({ kind: 'script', profileDirs: [`${dest}/bin`] });
        expect(plan?.kind === 'script' && plan.args.slice(2)).toEqual(['sh', dest]);
        expect(toolInstallPlan('flutter', machine({ bins: ['curl', 'unzip', 'bash', 'sh'] }))).toBeUndefined();
        expect(toolInstallPlan('flutter', machine({ bins, arch: 'arm64' }))).toBeUndefined();
    });

    test('Flutter gets its folder only from a whole clone, and loses it when its first run fails', () => {
        const root = mkdtempSync(join(tmpdir(), 'clowdy-flutter-plan-'));
        try {
            const bin = join(root, 'bin');
            const dest = join(root, '.local', 'share', 'clowdy-tools', 'flutter');
            const plan = toolInstallPlan(
                'flutter',
                machine({ home: root, bins: ['git', 'curl', 'unzip', 'bash', 'sh'] })
            );
            if (plan?.kind !== 'script') throw new Error('Expected a script');
            mkdirSync(bin);
            // `$6` is the folder of `git clone --filter=blob:none -b stable <url> <folder>`.
            const run = (clone: string) => {
                writeFileSync(join(bin, 'git'), `#!/bin/sh\nmkdir -p "$6/bin"\n${clone}\n`, { mode: 0o755 });
                return Bun.spawnSync(['/bin/sh', ...plan.args], { env: { PATH: `${bin}:/usr/bin:/bin` } }).exitCode;
            };
            const flutter = (code: number) =>
                `printf '#!/bin/sh\\nexit ${code}\\n' > "$6/bin/flutter"; chmod +x "$6/bin/flutter"`;

            expect(run('exit 128')).toBe(128);
            expect(existsSync(dest)).toBe(false);
            expect(run(flutter(1))).toBe(1);
            expect(existsSync(dest)).toBe(false);
            expect(run(flutter(0))).toBe(0);
            expect(existsSync(join(dest, 'bin', 'flutter'))).toBe(true);
            expect(existsSync(`${dest}.part`)).toBe(false);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test('.NET takes the LTS from the Microsoft script, and the package on Alpine; Xcode has no installer', () => {
        expect(toolInstallPlan('dotnet', machine())).toMatchObject({
            command:
                "curl --proto '=https' --tlsv1.2 -fsSL https://dot.net/v1/dotnet-install.sh | bash -s -- --channel LTS --install-dir ~/.dotnet",
            profileDirs: ['/home/dev/.dotnet', '/home/dev/.dotnet/tools'],
        });
        const alpine = machine({ libc: 'musl', isAlpine: true, root: true, bins: ['apk', 'sh'] });
        expect(toolInstallPlan('dotnet', alpine)).toMatchObject({ command: 'apk add dotnet10-sdk' });
        const brewed = machine({ platform: 'darwin', arch: 'arm64', libc: 'none', bins: ['brew', 'curl', 'bash'] });
        expect(toolInstallPlan('cocoapods', brewed)).toMatchObject({ command: 'brew install cocoapods' });
        expect(toolInstallPlan('xcode', brewed)).toBeUndefined();
    });

    test('Windows uses winget for every tool with a package and guide-only when winget is absent', () => {
        const win = machine({
            platform: 'win32',
            arch: 'x64',
            libc: 'none',
            home: 'C:\\Users\\dev',
            bins: ['winget'],
        });

        expect(toolInstallPlan('node', win)).toMatchObject({
            kind: 'command',
            command: expect.stringContaining('OpenJS.NodeJS.LTS'),
        });
        expect(toolInstallPlan('bun', win)).toMatchObject({
            kind: 'command',
            command: expect.stringContaining('Oven-sh.Bun'),
        });
        expect(toolInstallPlan('ripgrep', win)).toMatchObject({
            kind: 'command',
            command: expect.stringContaining('BurntSushi.ripgrep.MSVC'),
        });
        expect(toolInstallPlan('docker', win)).toMatchObject({
            kind: 'command',
            command: expect.stringContaining('Docker.DockerDesktop'),
            note: expect.stringContaining('license'),
        });

        expect(toolInstallPlan('dotnet', win)).toMatchObject({
            command: expect.stringContaining('Microsoft.DotNet.SDK.10'),
        });
        expect(toolInstallPlan('android', win)).toBeUndefined();
        expect(toolInstallPlan('flutter', win)).toBeUndefined();

        const winNoWinget = machine({ platform: 'win32', arch: 'x64', libc: 'none', bins: [] });
        expect(toolInstallPlan('node', winNoWinget)).toBeUndefined();
        expect(toolInstallPlan('docker', winNoWinget)).toBeUndefined();
    });
});
