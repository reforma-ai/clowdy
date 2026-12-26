import { createHash } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { copyFile, lstat, mkdir, open, readFile, realpath, rename, rm, stat, unlink, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/** Maximum private index copies kept on disk before the oldest are pruned. */
const MAX_PRIVATE_INDEXES = 256;

/** How old a leftover `<copy>.lock` file must be (when no in-process writer owns it) before we consider it stale from a crashed process. */
const STALE_LOCK_MS = 30_000;

/** Extra git config flags passed when running status against a private index copy: enable untracked cache, keep the copy flat (never write sharedindex.* into the user's .git), and never spawn fsmonitor. */
export const PRIVATE_INDEX_CONFIG = [
    '-c',
    'core.untrackedCache=true',
    '-c',
    'core.splitIndex=false',
    '-c',
    'core.fsmonitor=false',
] as const;

export interface GitDirs {
    gitDir: string;
    commonDir: string;
}

interface IndexEntry {
    fingerprint: string;
    privatePath: string;
}

let configuredDir: string | undefined;
let ensuredDir: string | undefined;
let copySequence = 0;

const entries = new Map<string, IndexEntry>();
const activeWriters = new Set<string>();
const copyInFlight = new Map<string, Promise<string | undefined>>();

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
        const content = (await readFile(join(dirs.gitDir, 'HEAD'), 'utf8')).trim();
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
            void unlink(removed.privatePath).catch(() => undefined);
            void unlink(`${removed.privatePath}.lock`).catch(() => undefined);
        }
    }
}

async function prepareCopy(
    key: string,
    realIndex: string,
    fingerprint: string,
    privatePath: string,
    atimeNs: bigint,
    mtimeNs: bigint
): Promise<string | undefined> {
    const existing = entries.get(key);
    if (existing && existing.fingerprint === fingerprint && existing.privatePath === privatePath) {
        // Confirm the private copy is still present on disk.
        try {
            await stat(privatePath);
            // Refresh LRU position.
            entries.delete(key);
            entries.set(key, existing);
            return privatePath;
        } catch {
            // Re-copy below.
        }
    }

    // Never replace a private copy while an active git writer holds its lock; let this caller fall back to the real index.
    if (activeWriters.has(privatePath)) return undefined;

    const dir = privateIndexDir();
    if (!(await ensureDir(dir))) return undefined;

    const tmp = `${privatePath}.${process.pid}.${++copySequence}.tmp`;
    try {
        await copyFile(realIndex, tmp);
        // Preserve the real index's mtime (floored to whole seconds so rounding can never make the copy appear newer
        // than the real index and mask a racy-git edit made in the same second as the last real index write).
        const mtimeSec = Math.floor(Number(mtimeNs / 1_000_000_000n));
        const atimeSec = Math.floor(Number(atimeNs / 1_000_000_000n));
        await utimes(tmp, atimeSec, mtimeSec);
        await rename(tmp, privatePath);
    } catch {
        await unlink(tmp).catch(() => undefined);
        return undefined;
    }

    entries.delete(key);
    entries.set(key, { fingerprint, privatePath });
    pruneOverflow();
    return privatePath;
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

export interface PrivateIndexLease {
    /** Extra `-c` flags to prepend before the git subcommand. */
    configArgs: readonly string[];
    /** Environment overrides (`GIT_INDEX_FILE` and `GIT_OPTIONAL_LOCKS`). */
    env: Record<string, string>;
    /** Releases the writer slot and cleans up any lock left behind by a killed git process. */
    release: (cleanupLock?: boolean) => void;
    /** Drops the private index file if git returned an error, so a fallback/next call starts fresh. */
    invalidate: () => Promise<void>;
}

/**
 * Acquires a private copy of `cwd`'s git index in the daemon's data folder, synchronized whenever the real index
 * (or sparse-checkout rules) changes. The user's repository, real index, and git config are never written to.
 * Returns `undefined` when `cwd` has no index yet or cannot safely use a private copy (caller runs git normally).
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

    let pending = copyInFlight.get(canonicalIndex);
    if (!pending) {
        pending = prepareCopy(canonicalIndex, realIndex, fingerprint, privatePath, st.atimeNs, st.mtimeNs).finally(
            () => {
                if (copyInFlight.get(canonicalIndex) === pending) copyInFlight.delete(canonicalIndex);
            }
        );
        copyInFlight.set(canonicalIndex, pending);
    }

    const readyPath = await pending;
    if (!readyPath) return undefined;

    // Re-check that the copy wasn't invalidated while we waited on another copy.
    if (entries.get(canonicalIndex)?.fingerprint !== fingerprint) {
        const refreshed = await prepareCopy(
            canonicalIndex,
            realIndex,
            fingerprint,
            privatePath,
            st.atimeNs,
            st.mtimeNs
        );
        if (!refreshed) return undefined;
    }

    let isWriter = false;
    if (!activeWriters.has(readyPath)) {
        await clearStaleLock(readyPath);
        if (!activeWriters.has(readyPath)) {
            activeWriters.add(readyPath);
            isWriter = true;
        }
    }

    let released = false;
    return {
        configArgs: PRIVATE_INDEX_CONFIG,
        env: {
            GIT_INDEX_FILE: readyPath,
            GIT_OPTIONAL_LOCKS: isWriter ? '1' : '0',
        },
        release: (cleanupLock = false) => {
            if (released) return;
            released = true;
            if (isWriter) {
                if (cleanupLock) {
                    // Synchronous unlink BEFORE releasing activeWriters prevents racing a newly started writer's lock.
                    try {
                        unlinkSync(`${readyPath}.lock`);
                    } catch {
                        // Lock already removed by git.
                    }
                }
                activeWriters.delete(readyPath);
            }
        },
        invalidate: async () => {
            entries.delete(canonicalIndex);
            if (isWriter || !activeWriters.has(readyPath)) {
                await unlink(readyPath).catch(() => undefined);
                await unlink(`${readyPath}.lock`).catch(() => undefined);
            }
        },
    };
}
