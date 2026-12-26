import { createHash } from 'node:crypto';
import { existsSync, renameSync, unlinkSync } from 'node:fs';
import { copyFile, lstat, mkdir, open, readdir, readFile, realpath, rm, stat, unlink, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { gitRead } from '../domain/git';

/** Maximum private index copies kept on disk before the oldest are pruned. */
const MAX_PRIVATE_INDEXES = 256;

/** How old a leftover `<copy>.lock` file must be (when no in-process writer owns it) before we consider it stale from a crashed process. */
const STALE_LOCK_MS = 30_000;

/** How long a one-time private index warmup (`status --ignore-submodules=all`) may run before giving up. */
const WARMUP_TIMEOUT_MS = 15_000;

/** Big-endian 32-bit `S_IFGITLINK` (`0160000` = `0x0000e000`), present in every gitlink entry of Git index v2, v3, and v4. */
const GITLINK_MODE_BYTES = Buffer.from([0x00, 0x00, 0xe0, 0x00]);

/**
 * Config flags used during the one-time private index warmup (on an unshared temp file, with `--ignore-submodules=all`):
 * enables untracked cache, flattens any split index into our private copy, and disables fsmonitor.
 */
const WARMUP_CONFIG = [
    '-c',
    'core.untrackedCache=true',
    '-c',
    'core.splitIndex=false',
    '-c',
    'core.fsmonitor=false',
] as const;

/**
 * Config flags passed on actual status reads against a private index copy: uses the untracked cache and never starts fsmonitor.
 */
const PRIVATE_INDEX_CONFIG = ['-c', 'core.untrackedCache=true', '-c', 'core.fsmonitor=false'] as const;

/**
 * The flags of a read that may write its copy. With the person's `core.splitIndex=true` git would put a `sharedindex.<hash>` beside the real index, in their repository, so it is off here.
 * A read that never writes leaves it out: the flag would pass to the `status` git runs in each submodule.
 */
const WRITABLE_INDEX_CONFIG = [...PRIVATE_INDEX_CONFIG, '-c', 'core.splitIndex=false'] as const;

export interface GitDirs {
    gitDir: string;
    commonDir: string;
}

interface IndexEntry {
    fingerprint: string;
    privatePath: string;
    /** When true, status reads MUST run with `GIT_OPTIONAL_LOCKS=0` because warmup already populated the copy safely with `--ignore-submodules=all`. */
    readOnly: boolean;
}

let configuredDir: string | undefined;
let ensuredDir: string | undefined;
let copySequence = 0;
/** How many times each copy was removed. A git that starts with its copy gone takes the index for an empty one and counts every file as a change, with no error (`PrivateIndexLease.intact`). */
const removals = new Map<string, number>();
const countRemoval = (copy: string) => void removals.set(copy, (removals.get(copy) ?? 0) + 1);

const entries = new Map<string, IndexEntry>();
const activeWriters = new Set<string>();
const copyInFlight = new Map<string, Promise<IndexEntry | undefined>>();

/** Configures where private index copies live (e.g. `<dataDir>/git-indexes`). Never inside a user's repository. */
export function setPrivateIndexDir(dir: string | undefined): void {
    configuredDir = dir;
    ensuredDir = undefined;
    entries.clear();
}

/** Where private index copies are stored: explicit daemon folder, `CLOWDY_DATA_DIR/git-indexes`, or a private folder in `os.tmpdir()`. */
export function privateIndexDir(): string {
    if (configuredDir) return configuredDir;
    if (process.env.CLOWDY_DATA_DIR) return join(process.env.CLOWDY_DATA_DIR, 'git-indexes');
    const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
    return join(tmpdir(), `clowdy-git-indexes-${uid}`);
}

/** Clears in-memory tracking (and optionally removes files when `removeFiles` is true); useful in tests. */
export async function resetPrivateIndexes(removeFiles = false): Promise<void> {
    const dir = privateIndexDir();
    entries.clear();
    activeWriters.clear();
    copyInFlight.clear();
    ensuredDir = undefined;
    if (removeFiles) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
}

/**
 * Resolves a working tree root's `.git` directory and common git directory purely via filesystem reads (no `git` spawn).
 * Returns `undefined` when `cwd` is not a working tree root or when git env overrides (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`) are set.
 */
export async function resolveGitDirsFast(cwd: string): Promise<GitDirs | undefined> {
    if (process.env.GIT_DIR || process.env.GIT_WORK_TREE || process.env.GIT_INDEX_FILE) return undefined;

    const dotGit = join(cwd, '.git');
    let info;
    try {
        info = await lstat(dotGit);
    } catch {
        return undefined;
    }

    let gitDir: string;
    if (info.isDirectory()) {
        gitDir = dotGit;
    } else if (info.isFile()) {
        let text: string;
        try {
            text = await readFile(dotGit, 'utf8');
        } catch {
            return undefined;
        }
        const match = /^gitdir:\s*(.+?)\s*$/m.exec(text);
        if (!match?.[1]) return undefined;
        gitDir = resolve(cwd, match[1]);
    } else {
        return undefined;
    }

    let commonDir = gitDir;
    try {
        const rel = (await readFile(join(gitDir, 'commondir'), 'utf8')).trim();
        if (rel) commonDir = resolve(gitDir, rel);
    } catch {
        // Primary checkout has no `commondir` file.
    }

    return { gitDir, commonDir };
}

/**
 * Reads the checked-out branch name from `<gitDir>/HEAD` without spawning git.
 * Returns `{ kind: 'branch', branch }`, `{ kind: 'detached', oid }`, or `undefined` if unreadable.
 */
export async function readHeadFast(
    cwd: string
): Promise<{ kind: 'branch'; branch: string } | { kind: 'detached'; oid: string } | undefined> {
    const dirs = await resolveGitDirsFast(cwd);
    if (!dirs) return undefined;
    try {
        const file = join(dirs.gitDir, 'HEAD');
        // An old repository may have a link to the branch's file in its place: git reads the branch from the link.
        if ((await lstat(file)).isSymbolicLink()) return undefined;
        const content = (await readFile(file, 'utf8')).trim();
        // A repository that keeps its refs in a reftable has this in the file, whatever is checked out.
        if (content === 'ref: refs/heads/.invalid') return undefined;
        if (content.startsWith('ref: refs/heads/')) {
            return { kind: 'branch', branch: content.slice('ref: refs/heads/'.length) };
        }
        if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(content)) {
            return { kind: 'detached', oid: content };
        }
    } catch {
        return undefined;
    }
    return undefined;
}

/** Reads the trailing checksum bytes of a git index file (last 32 bytes, covering both SHA-1 and SHA-256 trailers). */
async function readIndexTail(indexPath: string, size: number): Promise<string | undefined> {
    if (size < 12) return undefined;
    const len = Math.min(32, size);
    const offset = size - len;
    const handle = await open(indexPath, 'r');
    try {
        const buf = Buffer.allocUnsafe(len);
        const { bytesRead } = await handle.read(buf, 0, len, offset);
        if (bytesRead !== len) return undefined;
        return buf.toString('hex');
    } finally {
        await handle.close();
    }
}

async function pathExists(path: string): Promise<boolean> {
    try {
        await stat(path);
        return true;
    } catch {
        return false;
    }
}

/**
 * Conservatively checks whether `cwd` may contain any submodule, nested submodule, orphan 160000 gitlink, or split index.
 * False positives are safe (they simply take the isolated `--ignore-submodules=all` warmup + `GIT_OPTIONAL_LOCKS=0` path);
 * false negatives are impossible for tracked gitlinks across Git index v2, v3, and v4 (every gitlink entry stores exact
 * big-endian `0x0000e000` mode bytes) and split indexes (`sharedindex.*` in `gitDir`). It looks at the copy, not at the real index, which may get a gitlink between the look and the copy.
 */
async function requiresIsolatedWarmup(cwd: string, dirs: GitDirs, copy: string): Promise<boolean> {
    const [hasGitmodules, hasGitModulesDir, hasCommonModulesDir, gitDirEntries] = await Promise.all([
        pathExists(join(cwd, '.gitmodules')),
        pathExists(join(dirs.gitDir, 'modules')),
        dirs.commonDir === dirs.gitDir ? false : pathExists(join(dirs.commonDir, 'modules')),
        readdir(dirs.gitDir).catch(() => [] as string[]),
    ]);
    if (hasGitmodules || hasGitModulesDir || hasCommonModulesDir) return true;
    if (gitDirEntries.some(name => name.startsWith('sharedindex.'))) return true;

    try {
        const bytes = await readFile(copy);
        return bytes.includes(GITLINK_MODE_BYTES);
    } catch {
        return true;
    }
}

async function optionalStatTag(path: string): Promise<string> {
    try {
        const st = await stat(path, { bigint: true });
        return `${st.size}:${st.mtimeNs}`;
    } catch {
        return '';
    }
}

async function ensureDir(dir: string): Promise<boolean> {
    if (ensuredDir === dir) return true;
    try {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        ensuredDir = dir;
        return true;
    } catch {
        return false;
    }
}

function pruneOverflow(): void {
    while (entries.size > MAX_PRIVATE_INDEXES) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        const removed = entries.get(oldestKey);
        entries.delete(oldestKey);
        if (removed && !activeWriters.has(removed.privatePath)) {
            countRemoval(removed.privatePath);
            void unlink(removed.privatePath).catch(() => undefined);
            void unlink(`${removed.privatePath}.lock`).catch(() => undefined);
        }
    }
}

async function clearStaleLock(privatePath: string): Promise<void> {
    if (activeWriters.has(privatePath)) return;
    const lockFile = `${privatePath}.lock`;
    try {
        const st = await stat(lockFile);
        if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
            await unlink(lockFile).catch(() => undefined);
        }
    } catch {
        // No lock file present.
    }
}

async function prepareCopy(
    cwd: string,
    dirs: GitDirs,
    key: string,
    realIndex: string,
    fingerprint: string,
    privatePath: string,
    atimeNs: bigint,
    mtimeNs: bigint
): Promise<IndexEntry | undefined> {
    const existing = entries.get(key);
    if (existing && existing.fingerprint === fingerprint && existing.privatePath === privatePath) {
        try {
            await stat(privatePath);
            entries.delete(key);
            entries.set(key, existing);
            return existing;
        } catch {
            // Someone else removed the copy, maybe under a read: copied again below.
            countRemoval(privatePath);
        }
    }

    // Never replace a private copy while an active git writer holds its lock; let this caller fall back to the real index.
    if (activeWriters.has(privatePath)) return undefined;

    const dir = privateIndexDir();
    if (!(await ensureDir(dir))) return undefined;

    let readOnly: boolean;
    const tmp = `${privatePath}.${process.pid}.${++copySequence}.tmp`;
    try {
        await copyFile(realIndex, tmp);
        readOnly = await requiresIsolatedWarmup(cwd, dirs, tmp);
        // Preserve the real index's mtime (floored to whole seconds so rounding can never make the copy appear newer
        // than the real index and mask a racy-git edit made in the same second as the last real index write).
        const mtimeSec = Math.floor(Number(mtimeNs / 1_000_000_000n));
        const atimeSec = Math.floor(Number(atimeNs / 1_000_000_000n));
        await utimes(tmp, atimeSec, mtimeSec);

        if (readOnly) {
            // Warm the private copy once on the unshared temp file with `--ignore-submodules=all`:
            // - refreshes superproject stat info, writes `UNTR`, and flattens any split index into `tmp`
            // - never descends into submodules, nested submodules, or orphan gitlinks, so no user index is ever written
            // - subsequent status reads run against `privatePath` with `GIT_OPTIONAL_LOCKS=0`
            const warmed = await gitRead(
                cwd,
                [
                    ...WARMUP_CONFIG,
                    '-c',
                    'core.longpaths=true',
                    'status',
                    '--porcelain',
                    '--untracked-files=normal',
                    '--ignore-submodules=all',
                ],
                {
                    timeoutMs: WARMUP_TIMEOUT_MS,
                    env: {
                        GIT_INDEX_FILE: tmp,
                        GIT_OPTIONAL_LOCKS: '1',
                    },
                }
            );
            if (!warmed.ok) {
                await unlink(`${tmp}.lock`).catch(() => undefined);
                await unlink(tmp).catch(() => undefined);
                return undefined;
            }
        }

        // Checked and moved in one step: a git that writes this copy read the old index, and would put it back over the new one.
        if (activeWriters.has(privatePath)) {
            await unlink(tmp).catch(() => undefined);
            return undefined;
        }

        renameSync(tmp, privatePath);
    } catch {
        // The folder may have been removed under the daemon: the next copy makes it again.
        ensuredDir = undefined;
        await unlink(`${tmp}.lock`).catch(() => undefined);
        await unlink(tmp).catch(() => undefined);
        return undefined;
    }

    const entry: IndexEntry = { fingerprint, privatePath, readOnly };
    entries.delete(key);
    entries.set(key, entry);
    pruneOverflow();
    return entry;
}

export interface PrivateIndexLease {
    /** Extra `-c` flags to prepend before the git subcommand. */
    configArgs: readonly string[];
    /** Environment overrides (`GIT_INDEX_FILE` and `GIT_OPTIONAL_LOCKS`). */
    env: Record<string, string>;
    /** Releases the writer slot and cleans up any lock left behind by a killed git process. */
    release: (cleanupLock?: boolean) => void;
    /** Whether the copy was there all through the read. When it was not, what git answered is thrown away: `invalidate` and ask the real index. */
    intact: () => boolean;
    /** Drops the private index file if git returned an error, so a fallback/next call starts fresh. */
    invalidate: () => Promise<void>;
}

/**
 * Acquires a private copy of `cwd`'s git index in the daemon's data folder, synchronized whenever the real index
 * (or sparse-checkout rules) changes. When the repository may contain submodules, nested submodules, orphan gitlinks,
 * or a split index, warmup runs once with `--ignore-submodules=all` and all reads run with `GIT_OPTIONAL_LOCKS=0`,
 * guaranteeing no user or submodule index is ever locked or written.
 */
export async function acquirePrivateIndex(cwd: string): Promise<PrivateIndexLease | undefined> {
    const dirs = await resolveGitDirsFast(cwd);
    if (!dirs) return undefined;

    const realIndex = join(dirs.gitDir, 'index');
    let st;
    try {
        st = await stat(realIndex, { bigint: true });
        if (!st.isFile()) return undefined;
    } catch {
        // Fresh `git init` with no index yet: fall back to direct git.
        return undefined;
    }

    const sizeNum = Number(st.size);
    const [tail, sparseGit, sparseCommon, canonicalIndex] = await Promise.all([
        readIndexTail(realIndex, sizeNum).catch(() => undefined),
        optionalStatTag(join(dirs.gitDir, 'info', 'sparse-checkout')),
        dirs.commonDir === dirs.gitDir ? '' : optionalStatTag(join(dirs.commonDir, 'info', 'sparse-checkout')),
        realpath(realIndex).catch(() => realIndex),
    ]);
    if (!tail) return undefined;

    const fingerprint = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}:${tail}:${sparseGit}:${sparseCommon}`;
    const hash = createHash('sha256').update(canonicalIndex).digest('hex').slice(0, 32);
    const privatePath = join(privateIndexDir(), `${hash}.index`);

    const removalsBefore = removals.get(privatePath);
    let pending = copyInFlight.get(canonicalIndex);
    if (!pending) {
        pending = prepareCopy(
            cwd,
            dirs,
            canonicalIndex,
            realIndex,
            fingerprint,
            privatePath,
            st.atimeNs,
            st.mtimeNs
        ).finally(() => {
            if (copyInFlight.get(canonicalIndex) === pending) copyInFlight.delete(canonicalIndex);
        });
        copyInFlight.set(canonicalIndex, pending);
    }

    let ready = await pending;
    if (!ready) return undefined;

    if (entries.get(canonicalIndex)?.fingerprint !== fingerprint) {
        ready = await prepareCopy(
            cwd,
            dirs,
            canonicalIndex,
            realIndex,
            fingerprint,
            privatePath,
            st.atimeNs,
            st.mtimeNs
        );
        if (!ready) return undefined;
    }

    const readyPath = ready.privatePath;
    let isWriter = false;
    if (!ready.readOnly && !activeWriters.has(readyPath)) {
        await clearStaleLock(readyPath);
        // The copy may have been replaced meanwhile by one that must not be written.
        if (!activeWriters.has(readyPath) && entries.get(canonicalIndex) === ready) {
            activeWriters.add(readyPath);
            isWriter = true;
        }
    }

    let released = false;
    return {
        configArgs: isWriter ? WRITABLE_INDEX_CONFIG : PRIVATE_INDEX_CONFIG,
        env: {
            GIT_INDEX_FILE: readyPath,
            GIT_OPTIONAL_LOCKS: isWriter ? '1' : '0',
        },
        release: (cleanupLock = false) => {
            if (released) return;
            released = true;
            if (isWriter) {
                if (cleanupLock) {
                    try {
                        unlinkSync(`${readyPath}.lock`);
                    } catch {
                        // Lock already removed by git.
                    }
                }
                activeWriters.delete(readyPath);
            }
        },
        intact: () => removals.get(readyPath) === removalsBefore && existsSync(readyPath),
        invalidate: async () => {
            entries.delete(canonicalIndex);
            if (isWriter || !activeWriters.has(readyPath)) {
                countRemoval(readyPath);
                await unlink(readyPath).catch(() => undefined);
                await unlink(`${readyPath}.lock`).catch(() => undefined);
            }
        },
    };
}
