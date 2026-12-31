import { randomUUID } from 'node:crypto';
import {
    existsSync,
    lstatSync,
    mkdirSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    renameSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, resolve, sep, win32 } from 'node:path';

type Env = Record<string, string | undefined>;

/** Relative root under `$HOME` where archive-installed tools are unpacked (`~/.local/share/clowdy-tools/<tool>/<version>`). */
export const MANAGED_TOOLS_REL = join('.local', 'share', 'clowdy-tools');

/** Relative folder under `$HOME` where global `npm install -g` packages land for Clowdy-installed Node.js. */
export const NPM_GLOBAL_REL = '.npm-global';

const PROFILE_START = '# >>> clowdy tools >>>';
const PROFILE_END = '# <<< clowdy tools <<<';

const UNIX_SYSTEM_DIRS = new Set(['/usr/bin', '/bin', '/usr/sbin', '/sbin']);

export function managedToolsRoot(home: string): string {
    return join(home, MANAGED_TOOLS_REL);
}

export function localBinDir(home: string): string {
    return join(home, '.local', 'bin');
}

export function npmGlobalDir(home: string): string {
    return join(home, NPM_GLOBAL_REL);
}

export function npmGlobalBinDir(home: string): string {
    return join(home, NPM_GLOBAL_REL, 'bin');
}

/** Directories where pnpm installs its executable (`$PNPM_HOME/bin` on v12+, `$PNPM_HOME` on older layouts). */
export function pnpmBinDirs(home: string, platform: NodeJS.Platform = process.platform, env: Env = {}): string[] {
    if (platform === 'win32') {
        const base = env.PNPM_HOME || win32.join(env.LOCALAPPDATA || win32.join(home, 'AppData', 'Local'), 'pnpm');
        return [win32.join(base, 'bin'), base];
    }

    const base =
        env.PNPM_HOME ||
        (env.XDG_DATA_HOME
            ? join(env.XDG_DATA_HOME, 'pnpm')
            : platform === 'darwin'
              ? join(home, 'Library', 'pnpm')
              : join(home, '.local', 'share', 'pnpm'));

    return [join(base, 'bin'), base];
}

/** Standard user-level tool bin directories under `home` for the platform. */
export function userToolDirs(home: string, platform: NodeJS.Platform = process.platform, env: Env = {}): string[] {
    if (platform === 'win32') {
        const local = env.LOCALAPPDATA || win32.join(home, 'AppData', 'Local');
        return [
            win32.join(local, 'Microsoft', 'WinGet', 'Links'),
            win32.join(home, '.local', 'bin'),
            env.BUN_INSTALL ? win32.join(env.BUN_INSTALL, 'bin') : win32.join(home, '.bun', 'bin'),
            ...pnpmBinDirs(home, platform, env),
            env.CARGO_HOME ? win32.join(env.CARGO_HOME, 'bin') : win32.join(home, '.cargo', 'bin'),
            win32.join(home, 'go', 'bin'),
        ];
    }

    return [
        localBinDir(home),
        npmGlobalBinDir(home),
        env.BUN_INSTALL ? join(env.BUN_INSTALL, 'bin') : join(home, '.bun', 'bin'),
        ...pnpmBinDirs(home, platform, env),
        env.CARGO_HOME ? join(env.CARGO_HOME, 'bin') : join(home, '.cargo', 'bin'),
        join(home, 'go', 'bin'),
    ];
}

/** Returns only the user tool directories that currently exist on disk. */
export function existingUserToolDirs(
    home: string,
    platform: NodeJS.Platform = process.platform,
    env: Env = {},
    exists: (path: string) => boolean = existsSync
): string[] {
    return [...new Set(userToolDirs(home, platform, env))].filter(dir => {
        try {
            return exists(dir);
        } catch {
            return false;
        }
    });
}

function normalizeEntry(entry: string, platform: NodeJS.Platform): string {
    const trimmed = entry.replace(/[/\\]+$/, '') || entry;
    return platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

/**
 * Merges `dirs` into `currentPath` without duplicates.
 * On Unix, directories not already present are inserted immediately before the first system directory
 * (`/usr/bin`, `/bin`, `/usr/sbin`, `/sbin`) so user-installed tools override macOS `/usr/bin/java` and
 * `/usr/bin/python3` stubs while keeping Homebrew and user version managers ahead of them.
 */
export function mergeToolPath(
    currentPath: string | undefined,
    dirs: readonly string[],
    platform: NodeJS.Platform = process.platform
): string {
    const sepChar = platform === 'win32' ? win32.delimiter : delimiter;
    const existing = (currentPath ?? '').split(sepChar).filter(Boolean);
    const seen = new Set(existing.map(entry => normalizeEntry(entry, platform)));
    const additions: string[] = [];

    for (const dir of dirs) {
        if (!dir) continue;
        const key = normalizeEntry(dir, platform);
        if (seen.has(key)) continue;
        seen.add(key);
        additions.push(dir);
    }

    if (additions.length === 0) return currentPath ?? '';

    if (platform === 'win32') {
        return [...existing, ...additions].join(sepChar);
    }

    const systemIndex = existing.findIndex(entry => UNIX_SYSTEM_DIRS.has(normalizeEntry(entry, platform)));
    if (systemIndex === -1) {
        return [...existing, ...additions].join(sepChar);
    }

    return [...existing.slice(0, systemIndex), ...additions, ...existing.slice(systemIndex)].join(sepChar);
}

/**
 * Returns `env` with any existing user-level tool bin directories merged into `PATH`.
 * Leaves `env` untouched when none of those directories exist on disk (e.g. a synthetic test `HOME`).
 */
export function withToolPaths(
    env: Record<string, string>,
    options: {
        platform?: NodeJS.Platform;
        home?: string;
        exists?: (path: string) => boolean;
    } = {}
): Record<string, string> {
    const platform = options.platform ?? process.platform;
    const home = options.home ?? (platform === 'win32' ? env.USERPROFILE : env.HOME) ?? homedir();
    const dirs = existingUserToolDirs(home, platform, env, options.exists);

    if (dirs.length === 0) return env;

    const merged = mergeToolPath(env.PATH, dirs, platform);
    if (merged === (env.PATH ?? '')) return env;

    return { ...env, PATH: merged };
}

/** Checks whether `linkPath` is a symlink that points inside `managedRoot`. */
function isClowdyLink(linkPath: string, managedRoot: string): boolean {
    try {
        const stat = lstatSync(linkPath);
        if (!stat.isSymbolicLink()) return false;
        const raw = readlinkSync(linkPath);
        const resolved = resolve(dirname(linkPath), raw);
        const realManaged = existsSync(managedRoot) ? realpathSync(managedRoot) : resolve(managedRoot);
        const candidates = [resolve(managedRoot), realManaged];
        return candidates.some(root => resolved === root || resolved.startsWith(root + sep));
    } catch {
        return false;
    }
}

export interface BinaryLinkSpec {
    name: string;
    target: string;
    required?: boolean;
}

/**
 * Checks that none of `names` in `binDir` is occupied by a file or symlink Clowdy did not create.
 * Called both before downloading an archive and again at link time.
 */
export function assertLinkSlotsAvailable(binDir: string, managedRoot: string, names: readonly string[]): void {
    for (const name of names) {
        const linkPath = join(binDir, name);
        let occupied = false;
        try {
            lstatSync(linkPath);
            occupied = true;
        } catch (error) {
            if ((error as { code?: string }).code !== 'ENOENT') throw error;
        }

        if (occupied && !isClowdyLink(linkPath, managedRoot)) {
            throw new Error(`Cannot link ${name} into ${binDir} because a file Clowdy did not create is already there`);
        }
    }
}

/**
 * Links `specs` into `binDir` (`~/.local/bin`), atomically replacing only symlinks that Clowdy previously created
 * under `managedRoot`. Any file or symlink not created by Clowdy is never replaced: if a required link is occupied
 * by a non-Clowdy file, throws before modifying anything; an optional link occupied by a non-Clowdy file is skipped.
 */
export function linkBinaries(
    binDir: string,
    managedRoot: string,
    specs: readonly BinaryLinkSpec[]
): { linked: string[]; skipped: string[] } {
    mkdirSync(binDir, { recursive: true, mode: 0o755 });

    assertLinkSlotsAvailable(
        binDir,
        managedRoot,
        specs.filter(spec => spec.required !== false).map(spec => spec.name)
    );

    const toLink: BinaryLinkSpec[] = [];
    const skipped: string[] = [];

    for (const spec of specs) {
        if (spec.required === false) {
            const linkPath = join(binDir, spec.name);
            let occupied = false;
            try {
                lstatSync(linkPath);
                occupied = true;
            } catch (error) {
                if ((error as { code?: string }).code !== 'ENOENT') throw error;
            }
            if (occupied && !isClowdyLink(linkPath, managedRoot)) {
                skipped.push(spec.name);
                continue;
            }
        }

        toLink.push(spec);
    }

    const linked: string[] = [];
    for (const spec of toLink) {
        const linkPath = join(binDir, spec.name);
        const tempPath = join(binDir, `.clowdy-link-${spec.name}-${randomUUID()}`);
        try {
            symlinkSync(spec.target, tempPath);
            renameSync(tempPath, linkPath);
            linked.push(spec.name);
        } catch (error) {
            rmSync(tempPath, { force: true });
            throw error;
        }
    }

    return { linked, skipped };
}

/**
 * Ensures `npm install -g` with a Clowdy-installed Node.js works without sudo and lands in `~/.npm-global/bin`:
 * - Creates `~/.npm-global/bin`.
 * - Writes `prefix=~/.npm-global` only into Node's own bundled `lib/node_modules/npm/npmrc`.
 * - Never creates or modifies `~/.npmrc`, so nvm and any other Node.js installation on the machine are unaffected
 *   and any user-configured `prefix=` in an existing `~/.npmrc` still takes precedence.
 */
export function ensureNpmUserPrefix(home: string, nodeInstallDir: string): { prefix: string; binDir: string } {
    const prefix = npmGlobalDir(home);
    const binDir = npmGlobalBinDir(home);
    mkdirSync(binDir, { recursive: true, mode: 0o755 });

    const builtinNpmrc = join(nodeInstallDir, 'lib', 'node_modules', 'npm', 'npmrc');
    if (existsSync(dirname(builtinNpmrc))) {
        const existing = existsSync(builtinNpmrc) ? readFileSync(builtinNpmrc, 'utf8') : '';
        if (!/^\s*prefix\s*=/m.test(existing)) {
            const sepLine = existing && !existing.endsWith('\n') ? '\n' : '';
            writeFileSync(builtinNpmrc, `${existing}${sepLine}prefix=${prefix}\n`, { mode: 0o644 });
        }
    }

    return { prefix, binDir };
}

export type ShellKind = 'zsh' | 'bash' | 'fish' | 'sh';

/** Resolves the profile file for the user's shell on Unix. */
export function shellProfileTarget(
    home: string,
    platform: NodeJS.Platform,
    shellPath?: string,
    options: { zdotdir?: string; exists?: (path: string) => boolean } = {}
): { kind: ShellKind; file: string } {
    const name = basename(shellPath || (platform === 'darwin' ? '/bin/zsh' : '/bin/bash')).toLowerCase();
    const exists = options.exists ?? existsSync;

    if (name === 'zsh') {
        const dir = options.zdotdir?.trim() || home;
        return { kind: 'zsh', file: join(dir, '.zshrc') };
    }
    if (name === 'bash') {
        if (platform === 'darwin') {
            // Login bash reads the first of these that exists; creating .bash_profile would shadow an existing .bash_login or .profile.
            const candidates = [join(home, '.bash_profile'), join(home, '.bash_login'), join(home, '.profile')];
            const existing = candidates.find(candidate => exists(candidate));
            return { kind: 'bash', file: existing ?? candidates[0]! };
        }
        return { kind: 'bash', file: join(home, '.bashrc') };
    }
    if (name === 'fish') return { kind: 'fish', file: join(home, '.config', 'fish', 'config.fish') };
    return { kind: 'sh', file: join(home, '.profile') };
}

function asHomeExpr(dir: string, home: string): string {
    const normalizedHome = home.replace(/\/+$/, '');
    const normalizedDir = dir.replace(/\/+$/, '');
    if (normalizedDir === normalizedHome) return '$HOME';
    if (normalizedDir.startsWith(`${normalizedHome}/`)) {
        return `$HOME/${normalizedDir.slice(normalizedHome.length + 1)}`;
    }
    return normalizedDir;
}

function escapeDoubleQuoted(value: string): string {
    return value.replace(/["\\`]/g, '\\$&');
}

function extractBlockDirs(block: string, home: string): string[] {
    const dirs: string[] = [];
    const seen = new Set<string>();
    const add = (raw: string) => {
        const expanded = raw.startsWith('$HOME/') ? join(home, raw.slice('$HOME/'.length)) : raw;
        if (!seen.has(expanded)) {
            seen.add(expanded);
            dirs.push(expanded);
        }
    };

    for (const match of block.matchAll(/export PATH="([^":]+):\$PATH"/g)) {
        if (match[1]) add(match[1]);
    }
    for (const match of block.matchAll(/fish_add_path -p "([^"]+)"/g)) {
        if (match[1]) add(match[1]);
    }
    return dirs;
}

function renderProfileBlock(dirs: readonly string[], home: string, kind: ShellKind): string {
    const lines = [PROFILE_START];
    for (const dir of dirs) {
        const expr = escapeDoubleQuoted(asHomeExpr(dir, home));
        if (kind === 'fish') {
            lines.push(`fish_add_path -p "${expr}"`);
        } else {
            lines.push(`case ":$PATH:" in`);
            lines.push(`  *:"${expr}":*) ;;`);
            lines.push(`  *) export PATH="${expr}:$PATH" ;;`);
            lines.push('esac');
        }
    }
    lines.push(PROFILE_END);
    return lines.join('\n');
}

/**
 * Ensures `neededDirs` are reachable in new shells by maintaining at most one clearly marked block
 * (`# >>> clowdy tools >>>` ... `# <<< clowdy tools <<<`) in the user's shell profile, added once and
 * only when at least one directory is missing from `existingShellPath`.
 */
export function ensureShellProfilePath(options: {
    home: string;
    platform: NodeJS.Platform;
    shell?: string;
    zdotdir?: string;
    neededDirs: readonly string[];
    /** PATH reported by the user's login shell (or daemon fallback); dirs already in it are not added. */
    existingShellPath?: string;
}): { changed: boolean; file?: string; added: string[] } {
    if (options.platform === 'win32') return { changed: false, added: [] };

    const pathEntries = new Set(
        (options.existingShellPath ?? '')
            .split(':')
            .filter(Boolean)
            .map(entry => entry.replace(/\/+$/, '') || entry)
    );

    const missing = [...new Set(options.neededDirs.map(d => d.replace(/\/+$/, '') || d))].filter(
        dir => !pathEntries.has(dir)
    );

    if (missing.length === 0) return { changed: false, added: [] };

    const target = shellProfileTarget(options.home, options.platform, options.shell, { zdotdir: options.zdotdir });
    const current = existsSync(target.file) ? readFileSync(target.file, 'utf8') : '';

    const startIdx = current.indexOf(PROFILE_START);
    const endIdx = startIdx === -1 ? -1 : current.indexOf(PROFILE_END, startIdx);

    const existingBlockDirs =
        startIdx !== -1 && endIdx !== -1
            ? extractBlockDirs(current.slice(startIdx, endIdx + PROFILE_END.length), options.home)
            : [];

    const combined = [...existingBlockDirs];
    const added: string[] = [];
    for (const dir of missing) {
        if (!combined.includes(dir)) {
            combined.push(dir);
            added.push(dir);
        }
    }

    if (added.length === 0) return { changed: false, file: target.file, added: [] };

    const block = renderProfileBlock(combined, options.home, target.kind);
    let next: string;
    if (startIdx !== -1 && endIdx !== -1) {
        next = `${current.slice(0, startIdx)}${block}${current.slice(endIdx + PROFILE_END.length)}`;
    } else {
        const prefix =
            current.length === 0
                ? ''
                : current.endsWith('\n\n')
                  ? current
                  : current.endsWith('\n')
                    ? `${current}\n`
                    : `${current}\n\n`;
        next = `${prefix}${block}\n`;
    }

    mkdirSync(dirname(target.file), { recursive: true });
    writeFileSync(target.file, next, { mode: 0o644 });
    return { changed: true, file: target.file, added };
}
