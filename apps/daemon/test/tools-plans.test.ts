import { describe, expect, test } from 'bun:test';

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
        root: overrides.root ?? false,
        home: overrides.home ?? '/home/dev',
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
    test('macOS arm64 chooses official archives and scripts without sudo, brew cask for Docker', () => {
        const mac = machine({
            platform: 'darwin',
            arch: 'arm64',
            libc: 'none',
            home: '/Users/dev',
            bins: ['tar', 'curl', 'sh', 'bash', 'unzip', 'brew'],
        });

        expect(toolInstallPlan('node', mac)).toMatchObject({ kind: 'archive', tool: 'node' });
        expect(toolInstallPlan('ripgrep', mac)).toMatchObject({ kind: 'archive', tool: 'ripgrep' });
        expect(toolInstallPlan('jq', mac)).toMatchObject({ kind: 'archive', tool: 'jq' });
        expect(toolInstallPlan('java', mac)).toMatchObject({ kind: 'archive', tool: 'java' });
        expect(toolInstallPlan('go', mac)).toMatchObject({ kind: 'archive', tool: 'go' });

        expect(toolInstallPlan('bun', mac)).toMatchObject({
            kind: 'script',
            command: 'curl -fsSL https://bun.com/install | env SHELL=/bin/sh bash',
            args: ['-c', expect.stringContaining('-o "$tmp" && env SHELL=/bin/sh bash "$tmp"')],
        });
        expect(toolInstallPlan('pnpm', mac)).toMatchObject({
            kind: 'script',
            command: 'curl -fsSL https://get.pnpm.io/install.sh | env PNPM_NO_MODIFY_PATH=1 sh -',
            args: ['-c', expect.stringContaining('-o "$tmp" && env PNPM_NO_MODIFY_PATH=1 sh "$tmp"')],
        });
        expect(toolInstallPlan('uv', mac)).toMatchObject({
            kind: 'script',
            command: 'curl -LsSf https://astral.sh/uv/install.sh | env UV_NO_MODIFY_PATH=1 sh',
            args: ['-c', expect.stringContaining('-o "$tmp" && env UV_NO_MODIFY_PATH=1 sh "$tmp"')],
        });
        expect(toolInstallPlan('python', mac)).toMatchObject({
            kind: 'uv-python',
            command: 'uv python install --default',
        });
        expect(toolInstallPlan('rust', mac)).toMatchObject({
            kind: 'script',
            command:
                "curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --no-modify-path --profile minimal",
            args: ['-c', expect.stringContaining('-o "$tmp" && sh "$tmp" -y --no-modify-path --profile minimal')],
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

    test('Linux musl selects official Node archive on x64 only and falls back to apk on arm64', () => {
        const alpineX64 = machine({
            platform: 'linux',
            arch: 'x64',
            libc: 'musl',
            isAlpine: true,
            root: true,
            bins: ['tar', 'curl', 'sh', 'bash', 'unzip', 'apk'],
        });
        expect(toolInstallPlan('node', alpineX64)).toMatchObject({ kind: 'archive', tool: 'node' });
        expect(toolInstallPlan('bun', alpineX64)).toMatchObject({ kind: 'script' });
        expect(toolInstallPlan('ripgrep', alpineX64)).toMatchObject({ kind: 'archive', tool: 'ripgrep' });
        expect(toolInstallPlan('jq', alpineX64)).toMatchObject({ kind: 'archive', tool: 'jq' });
        expect(toolInstallPlan('java', alpineX64)).toMatchObject({ kind: 'archive', tool: 'java' });
        expect(toolInstallPlan('go', alpineX64)).toMatchObject({ kind: 'archive', tool: 'go' });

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
        // Without bash/unzip on Alpine, Bun has no apk package and falls back to guide-only.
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

    test('Windows uses winget for every tool and guide-only when winget is absent', () => {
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

        const winNoWinget = machine({ platform: 'win32', arch: 'x64', libc: 'none', bins: [] });
        expect(toolInstallPlan('node', winNoWinget)).toBeUndefined();
        expect(toolInstallPlan('docker', winNoWinget)).toBeUndefined();
    });
});
