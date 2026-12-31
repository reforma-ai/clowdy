import { randomUUID } from 'node:crypto';
import {
    accessSync,
    chmodSync,
    chownSync,
    closeSync,
    constants,
    existsSync,
    fsyncSync,
    lstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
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

const INSTALLED_DIRS_FILE = 'installed-dirs.json';
const WORK_DIR_NAME = '.work';

const PROFILE_START = '# >>> clowdy tools >>>';
const PROFILE_END = '# <<< clowdy tools <<<';

const UNIX_SYSTEM_DIRS = new Set(['/usr/bin', '/bin', '/usr/sbin', '/sbin']);

export function managedToolsRoot(home: string): string {
    return join(home, MANAGED_TOOLS_REL);
}

/** Private working directory owned by the account (`~/.local/share/clowdy-tools/.work`, mode 0700) for running installers. */
export function toolsWorkDir(home: string): string {
    return join(managedToolsRoot(home), WORK_DIR_NAME);
}

/** Ensures the private 0700 installer working directory exists under `$HOME`. Call only when installing, never on reads. */
export function ensureToolsWorkDir(home: string): string {
    const dir = toolsWorkDir(home);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
        chmodSync(dir, 0o700);
    } catch {
        // Ignore chmod failure on platforms/filesystems without POSIX permissions.
    }
    return dir;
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

/** Resolved Bun bin directory respecting `BUN_INSTALL`. */
export function bunBinDir(home: string, platform: NodeJS.Platform = process.platform, env: Env = {}): string {
    if (platform === 'win32') {
        return env.BUN_INSTALL ? win32.join(env.BUN_INSTALL, 'bin') : win32.join(home, '.bun', 'bin');
    }
    return env.BUN_INSTALL ? join(env.BUN_INSTALL, 'bin') : join(home, '.bun', 'bin');
}

/** Resolved Cargo/rustup bin directory respecting `CARGO_HOME`. */
export function cargoBinDir(home: string, platform: NodeJS.Platform = process.platform, env: Env = {}): string {
    if (platform === 'win32') {
        return env.CARGO_HOME ? win32.join(env.CARGO_HOME, 'bin') : win32.join(home, '.cargo', 'bin');
    }
    return env.CARGO_HOME ? join(env.CARGO_HOME, 'bin') : join(home, '.cargo', 'bin');
}

/** Directories where pnpm installs its executable (`$PNPM_HOME/bin` on v12+, `$PNPM_HOME` on older layouts), respecting `PNPM_HOME` and `XDG_DATA_HOME`. */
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

/** The Android SDK folder: `ANDROID_HOME` (or the older `ANDROID_SDK_ROOT`), else where Android Studio and the Android CLI put it. */
export function androidSdkDir(home: string, platform: NodeJS.Platform = process.platform, env: Env = {}): string {
    const own = env.ANDROID_HOME || env.ANDROID_SDK_ROOT;
    if (own) return own;
    if (platform === 'win32') {
        return win32.join(env.LOCALAPPDATA || win32.join(home, 'AppData', 'Local'), 'Android', 'Sdk');
    }
    return platform === 'darwin' ? join(home, 'Library', 'Android', 'sdk') : join(home, 'Android', 'Sdk');
}

export function androidBinDirs(home: string, platform: NodeJS.Platform = process.platform, env: Env = {}): string[] {
    const sdk = androidSdkDir(home, platform, env);
    const path = platform === 'win32' ? win32 : { join };
    return [path.join(sdk, 'platform-tools'), path.join(sdk, 'cmdline-tools', 'latest', 'bin')];
}

/** Where Clowdy keeps the Flutter SDK it installs. */
export function managedFlutterDir(home: string): string {
    return join(managedToolsRoot(home), 'flutter');
}

/** Where Microsoft's install script puts the .NET SDK of an account. */
export function dotnetDir(home: string): string {
    return join(home, '.dotnet');
}

/** Standard user-level tool bin directories under `home` for the platform, respecting tool environment overrides. */
export function userToolDirs(home: string, platform: NodeJS.Platform = process.platform, env: Env = {}): string[] {
    if (platform === 'win32') {
        const local = env.LOCALAPPDATA || win32.join(home, 'AppData', 'Local');
        return [
            win32.join(local, 'Microsoft', 'WinGet', 'Links'),
            win32.join(home, '.local', 'bin'),
            bunBinDir(home, platform, env),
            ...pnpmBinDirs(home, platform, env),
            cargoBinDir(home, platform, env),
            win32.join(home, 'go', 'bin'),
            ...androidBinDirs(home, platform, env),
            win32.join(home, '.dotnet', 'tools'),
        ];
    }

    return [
        localBinDir(home),
        npmGlobalBinDir(home),
        bunBinDir(home, platform, env),
        ...pnpmBinDirs(home, platform, env),
        cargoBinDir(home, platform, env),
        join(home, 'go', 'bin'),
        join(managedFlutterDir(home), 'bin'),
        ...androidBinDirs(home, platform, env),
        dotnetDir(home),
        join(dotnetDir(home), 'tools'),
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
 * Atomically writes `content` to `targetFile`: resolves symlinks first so a symlinked target keeps its link intact,
 * preserves existing file mode and owner when possible, writes + fsyncs a sibling temporary file, and renames it into place.
 * A file the account may not write, or that belongs to another account, is refused: renaming over it would get around its protection.
 */
function atomicWritePreserving(targetFile: string, content: string, defaultMode = 0o644): void {
    let realTarget = targetFile;
    try {
        if (lstatSync(targetFile).isSymbolicLink()) {
            realTarget = existsSync(targetFile)
                ? realpathSync(targetFile)
                : resolve(dirname(targetFile), readlinkSync(targetFile));
        }
    } catch (error) {
        if ((error as { code?: string }).code !== 'ENOENT') throw error;
    }

    let mode = defaultMode;
    let owner: { uid: number; gid: number } | undefined;
    try {
        const stat = statSync(realTarget);
        mode = stat.mode & 0o7777;
        owner = { uid: stat.uid, gid: stat.gid };

        const uid = process.getuid?.();
        if (uid !== undefined && uid !== 0 && stat.uid !== uid) throw new Error('it belongs to another account');
        try {
            accessSync(realTarget, constants.W_OK);
        } catch {
            throw new Error('it is read-only');
        }
    } catch (error) {
        if ((error as { code?: string }).code !== 'ENOENT') throw error;
    }

    const dir = dirname(realTarget);
    mkdirSync(dir, { recursive: true });

    const tempFile = join(dir, `.${basename(realTarget)}.clowdy-${randomUUID()}.tmp`);
    let fd: number | undefined;
    try {
        fd = openSync(tempFile, 'wx', mode);
        writeFileSync(fd, content, 'utf8');
        fsyncSync(fd);
        closeSync(fd);
        fd = undefined;

        try {
            chmodSync(tempFile, mode);
        } catch {
            // Best-effort on filesystems without POSIX mode bits.
        }
        if (owner) {
            try {
                chownSync(tempFile, owner.uid, owner.gid);
            } catch {
                // Non-root users may not be able to change owner/group; preserve best-effort.
            }
        }

        renameSync(tempFile, realTarget);
    } catch (error) {
        if (fd !== undefined) {
            try {
                closeSync(fd);
            } catch {
                // Ignore close failure while unwinding.
            }
        }
        rmSync(tempFile, { force: true });
        throw error;
    }
}

/**
 * Reads directories that Clowdy has recorded installing tools into for `home`.
 * Pure read: never creates `~/.local/share/clowdy-tools`.
 */
export function readClowdyInstalledDirs(home: string): Set<string> {
    const file = join(managedToolsRoot(home), INSTALLED_DIRS_FILE);
    try {
        if (!existsSync(file)) return new Set();
        const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
        if (!Array.isArray(parsed)) return new Set();
        return new Set(parsed.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0));
    } catch {
        return new Set();
    }
}

/** Records directories that hold a tool macOS has a stub of, so they take precedence over the stub. */
export function recordClowdyInstalledDirs(home: string, dirs: readonly string[]): void {
    const existing = readClowdyInstalledDirs(home);
    let changed = false;
    for (const dir of dirs) {
        const normalized = dir.replace(/[/\\]+$/, '') || dir;
        if (!normalized || existing.has(normalized)) continue;
        existing.add(normalized);
        changed = true;
    }
    if (!changed) return;

    const root = managedToolsRoot(home);
    mkdirSync(root, { recursive: true, mode: 0o755 });
    atomicWritePreserving(join(root, INSTALLED_DIRS_FILE), `${JSON.stringify([...existing].sort(), null, 2)}\n`, 0o644);
}

/**
 * Merges `dirs` into `currentPath` without duplicates.
 * Appends directories by default so pre-existing user folders (such as a stale `~/.cargo/bin`) never shadow
 * system binaries. Only directories explicitly listed in `priorityDirs` (macOS folders with a Java or Python Clowdy
 * installed) are inserted ahead of Unix system directories (`/usr/bin`, `/bin`, `/usr/sbin`, `/sbin`) so Clowdy-installed
 * tools override macOS `/usr/bin/java` and `/usr/bin/python3` stubs while keeping Homebrew ahead.
 */
export function mergeToolPath(
    currentPath: string | undefined,
    dirs: readonly string[],
    platform: NodeJS.Platform = process.platform,
    priorityDirs?: ReadonlySet<string>
): string {
    const sepChar = platform === 'win32' ? win32.delimiter : delimiter;
    const existing = (currentPath ?? '').split(sepChar).filter(Boolean);
    const seen = new Set(existing.map(entry => normalizeEntry(entry, platform)));
    const normalizedPriority = priorityDirs
        ? new Set([...priorityDirs].map(entry => normalizeEntry(entry, platform)))
        : undefined;

    const ahead: string[] = [];
    const appended: string[] = [];

    for (const dir of dirs) {
        if (!dir) continue;
        const key = normalizeEntry(dir, platform);
        if (seen.has(key)) continue;
        seen.add(key);
        if (platform !== 'win32' && normalizedPriority?.has(key)) {
            ahead.push(dir);
        } else {
            appended.push(dir);
        }
    }

    if (ahead.length === 0 && appended.length === 0) return currentPath ?? '';

    if (platform === 'win32' || ahead.length === 0) {
        return [...existing, ...ahead, ...appended].join(sepChar);
    }

    const systemIndex = existing.findIndex(entry => UNIX_SYSTEM_DIRS.has(normalizeEntry(entry, platform)));
    if (systemIndex === -1) {
        return [...existing, ...ahead, ...appended].join(sepChar);
    }

    return [...existing.slice(0, systemIndex), ...ahead, ...existing.slice(systemIndex), ...appended].join(sepChar);
}

/**
 * The variables builds find an SDK by, for the ones that are in their default folder and that the person has set nothing for: Gradle reads only `ANDROID_HOME`, and
 * the programs of `dotnet tool` only `DOTNET_ROOT` (left alone when another `dotnet` comes first).
 */
export function sdkVariables(
    env: Record<string, string>,
    home: string,
    platform: NodeJS.Platform = process.platform,
    exists: (path: string) => boolean = existsSync
): Record<string, string> {
    const found: Record<string, string> = {};

    if (!env.ANDROID_HOME && !env.ANDROID_SDK_ROOT) {
        const sdk = androidSdkDir(home, platform, env);
        if (exists(androidBinDirs(home, platform, env)[0]!)) found.ANDROID_HOME = sdk;
    }
    if (platform !== 'win32' && !env.DOTNET_ROOT) {
        const own = dotnetDir(home);
        if (exists(join(own, 'dotnet'))) {
            const first = (env.PATH ?? '').split(delimiter).find(dir => dir && exists(join(dir, 'dotnet')));
            if (first === undefined || first === own) found.DOTNET_ROOT = own;
        }
    }

    return found;
}

/**
 * Returns `env` with any existing user-level tool bin directories merged into `PATH`.
 * and the variables of the SDKs in them (`sdkVariables`).
 * Leaves `env` untouched when none of those directories exist on disk (e.g. a synthetic test `HOME`).
 * Only on macOS, the directories recorded for its stubs are placed ahead of the system ones; all others are appended.
 */
export function withToolPaths(
    env: Record<string, string>,
    options: {
        platform?: NodeJS.Platform;
        home?: string;
        exists?: (path: string) => boolean;
        priorityDirs?: ReadonlySet<string>;
    } = {}
): Record<string, string> {
    const platform = options.platform ?? process.platform;
    const home = options.home ?? (platform === 'win32' ? env.USERPROFILE : env.HOME) ?? homedir();
    const dirs = existingUserToolDirs(home, platform, env, options.exists);

    if (dirs.length === 0) return env;

    const priorityDirs = options.priorityDirs ?? (platform === 'darwin' ? readClowdyInstalledDirs(home) : undefined);
    const merged = mergeToolPath(env.PATH, dirs, platform, priorityDirs);
    const variables = sdkVariables(env, home, platform, options.exists);
    if (merged === (env.PATH ?? '') && Object.keys(variables).length === 0) return env;

    return { ...env, ...variables, PATH: merged };
}

/**
 * `env` without the user-level tool dirs in its `PATH`. A login shell started with it answers with what the person's own profile adds: the Linux service has these
 * dirs in its `PATH` already, and a shell that inherits them would look as if the person had them everywhere.
 */
export function withoutToolPaths(env: Env, platform: NodeJS.Platform = process.platform, home?: string): Env {
    if (env.PATH === undefined) return env;

    const sepChar = platform === 'win32' ? win32.delimiter : delimiter;
    const tools = new Set(
        userToolDirs(home ?? (platform === 'win32' ? env.USERPROFILE : env.HOME) ?? homedir(), platform, env).map(dir =>
            normalizeEntry(dir, platform)
        )
    );

    return {
        ...env,
        PATH: env.PATH.split(sepChar)
            .filter(entry => entry && !tools.has(normalizeEntry(entry, platform)))
            .join(sepChar),
    };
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

/** Human-readable PATH line to show the user if updating their shell profile automatically fails. */
export function formatManualPathLine(dirs: readonly string[], home: string, kind: ShellKind): string {
    const exprs = dirs.map(dir => escapeDoubleQuoted(asHomeExpr(dir, home)));
    if (kind === 'fish') {
        return `fish_add_path -p ${exprs.map(expr => `"${expr}"`).join(' ')}`;
    }
    return `export PATH="${exprs.join(':')}:$PATH"`;
}

function isClowdyBlockLine(line: string): boolean {
    const trimmed = line.trim();
    return (
        trimmed === '' ||
        trimmed === PROFILE_START ||
        trimmed === PROFILE_END ||
        trimmed === 'case ":$PATH:" in' ||
        /^\*:"[^"]+":\*\)\s*;;$/.test(trimmed) ||
        /^\*\)\s*export PATH="[^":]+:\$PATH"\s*;;$/.test(trimmed) ||
        trimmed === 'esac' ||
        /^fish_add_path -p "[^"]+"$/.test(trimmed)
    );
}

/**
 * Finds an intact Clowdy-managed block by pairing each `# <<< clowdy tools <<<` with the LAST `# >>> clowdy tools >>>`
 * before it, and verifying every line in between was written by Clowdy. Damaged blocks (e.g. a lone start marker or
 * one containing user lines) are never matched so user lines are never deleted.
 */
function findIntactBlock(content: string): { start: number; end: number } | undefined {
    let searchFrom = 0;

    while (searchFrom < content.length) {
        const endMarker = content.indexOf(PROFILE_END, searchFrom);
        if (endMarker === -1) return undefined;

        const end = endMarker + PROFILE_END.length;
        const start = content.lastIndexOf(PROFILE_START, endMarker);
        if (start !== -1) {
            const candidate = content.slice(start, end);
            if (candidate.split(/\r?\n/).every(isClowdyBlockLine)) {
                return { start, end };
            }
        }

        searchFrom = end;
    }

    return undefined;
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
            lines.push('case ":$PATH:" in');
            lines.push(`  *:"${expr}":*) ;;`);
            lines.push(`  *) export PATH="${expr}:$PATH" ;;`);
            lines.push('esac');
        }
    }
    lines.push(PROFILE_END);
    return lines.join('\n');
}

export interface ProfileUpdateResult {
    changed: boolean;
    file?: string;
    added: string[];
    manualLine?: string;
}

/**
 * Ensures `neededDirs` are reachable in new shells by maintaining at most one clearly marked block
 * (`# >>> clowdy tools >>>` ... `# <<< clowdy tools <<<`) in the user's shell profile, added once and
 * only when at least one directory is missing from `existingShellPath`.
 * Writes atomically via a sibling temp file (resolving symlinks and preserving mode/owner) and leaves
 * damaged blocks completely untouched so user lines are never lost.
 */
export function ensureShellProfilePath(options: {
    home: string;
    platform: NodeJS.Platform;
    shell?: string;
    zdotdir?: string;
    neededDirs: readonly string[];
    /** PATH reported by the user's login shell (or daemon fallback); dirs already in it are not added. */
    existingShellPath?: string;
}): ProfileUpdateResult {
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

    const intact = findIntactBlock(current);
    const existingBlockDirs = intact ? extractBlockDirs(current.slice(intact.start, intact.end), options.home) : [];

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
    if (intact) {
        next = `${current.slice(0, intact.start)}${block}${current.slice(intact.end)}`;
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

    atomicWritePreserving(target.file, next, 0o644);
    return {
        changed: true,
        file: target.file,
        added,
        manualLine: formatManualPathLine(added, options.home, target.kind),
    };
}
