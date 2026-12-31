import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type LibcKind = 'glibc' | 'musl' | 'none';

export interface GlibcVersion {
    major: number;
    minor: number;
}

export interface ToolMachine {
    platform: NodeJS.Platform;
    arch: string;
    libc: LibcKind;
    glibcVersion?: GlibcVersion;
    isAlpine: boolean;
    /** On Linux musl: whether both `libatomic.so.1` and `libstdc++.so.6` are present for the official Node.js musl archive. */
    hasNodeMuslLibs?: boolean;
    root: boolean;
    home: string;
    /** Environment variables for resolving user tool directories (`PNPM_HOME`, `XDG_DATA_HOME`, `CARGO_HOME`, `BUN_INSTALL`). */
    env?: Record<string, string | undefined>;
    which: (name: string) => string | undefined;
}

export interface LibcInfo {
    libc: LibcKind;
    glibcVersion?: GlibcVersion;
    isAlpine: boolean;
    hasNodeMuslLibs?: boolean;
}

/** Parses `glibc 2.41` (`getconf GNU_LIBC_VERSION`) or `ldd (Debian GLIBC 2.41-12) 2.41`. */
export function parseGlibcVersion(output: string): GlibcVersion | undefined {
    const match =
        /\bglibc\s+(\d+)\.(\d+)/i.exec(output) ??
        /(?:glibc|gnu libc)[^\n]*?\b(\d+)\.(\d+)\b/i.exec(output) ??
        /\)\s*(\d+)\.(\d+)\b/.exec(output);
    if (!match) return undefined;

    const major = Number(match[1]);
    const minor = Number(match[2]);
    if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor)) return undefined;
    return { major, minor };
}

/** True when `version` is known and at least `minMajor.minMinor`. */
export function meetsGlibc(version: GlibcVersion | undefined, minMajor: number, minMinor: number): boolean {
    if (!version) return false;
    return version.major > minMajor || (version.major === minMajor && version.minor >= minMinor);
}

function hasMuslLoader(): boolean {
    for (const dir of ['/lib', '/usr/lib']) {
        try {
            if (readdirSync(dir).some(entry => entry.startsWith('ld-musl-'))) return true;
        } catch {
            // Directory absent or unreadable; check the next candidate.
        }
    }
    return false;
}

function hasSharedLib(name: string): boolean {
    return ['/usr/lib', '/lib'].some(dir => existsSync(join(dir, name)));
}

function detectNodeMuslLibs(): boolean {
    return hasSharedLib('libatomic.so.1') && hasSharedLib('libstdc++.so.6');
}

function runQuick(cmd: string[]): string {
    try {
        const result = Bun.spawnSync(cmd, { stdout: 'pipe', stderr: 'pipe' });
        return `${result.stdout.toString('utf8')}\n${result.stderr.toString('utf8')}`;
    } catch {
        return '';
    }
}

let cachedLinuxLibc: LibcInfo | undefined;

/** Detects libc and glibc version on Linux; cached once per process because the host libc does not change at runtime. */
export function detectLibc(platform: NodeJS.Platform = process.platform): LibcInfo {
    if (platform !== 'linux') return { libc: 'none', isAlpine: false };
    if (cachedLinuxLibc) return cachedLinuxLibc;

    const isAlpine = existsSync('/etc/alpine-release');
    if (isAlpine || hasMuslLoader()) {
        cachedLinuxLibc = { libc: 'musl', isAlpine, hasNodeMuslLibs: detectNodeMuslLibs() };
        return cachedLinuxLibc;
    }

    const getconfOut = runQuick(['getconf', 'GNU_LIBC_VERSION']);
    const fromGetconf = parseGlibcVersion(getconfOut);
    if (fromGetconf) {
        cachedLinuxLibc = { libc: 'glibc', glibcVersion: fromGetconf, isAlpine: false };
        return cachedLinuxLibc;
    }

    const lddOut = runQuick(['ldd', '--version']);
    if (/musl/i.test(lddOut)) {
        cachedLinuxLibc = { libc: 'musl', isAlpine: false, hasNodeMuslLibs: detectNodeMuslLibs() };
        return cachedLinuxLibc;
    }

    const fromLdd = parseGlibcVersion(lddOut);
    cachedLinuxLibc = {
        libc: 'glibc',
        ...(fromLdd && { glibcVersion: fromLdd }),
        isAlpine: false,
    };
    return cachedLinuxLibc;
}

export function detectMachine(options: {
    platform?: NodeJS.Platform;
    arch?: string;
    home?: string;
    root?: boolean;
    path?: string;
    env?: Record<string, string | undefined>;
    libcInfo?: LibcInfo;
}): ToolMachine {
    const platform = options.platform ?? process.platform;
    const arch = options.arch ?? process.arch;
    const home = options.home ?? homedir();
    const root = options.root ?? (typeof process.getuid === 'function' && process.getuid() === 0);
    const libcInfo = options.libcInfo ?? detectLibc(platform);
    const searchPath = options.path ?? process.env.PATH ?? '';

    return {
        platform,
        arch,
        libc: libcInfo.libc,
        ...(libcInfo.glibcVersion && { glibcVersion: libcInfo.glibcVersion }),
        isAlpine: libcInfo.isAlpine,
        ...(libcInfo.hasNodeMuslLibs !== undefined && { hasNodeMuslLibs: libcInfo.hasNodeMuslLibs }),
        root,
        home,
        ...(options.env && { env: options.env }),
        which: name => Bun.which(name, { PATH: searchPath }) ?? undefined,
    };
}
