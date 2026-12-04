import { watch } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { CUTOFF_NAMES } from './paths';

import type { FSWatcher } from 'node:fs';

/** Folders read, and paths looked at, at once. */
const AHEAD = 16;
/** Renames are gathered this long, so one path named by several events is looked at once. */
const RENAME_BATCH_MS = 20;

/** A path below the watched folder that runs through a cut-off folder (`node_modules/x`, not `node_modules` itself). The platform's own `ignore` takes it. */
const CUT_OFF = new RegExp(
    `(?:^|[\\\\/])(?:${[...CUTOFF_NAMES].map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})[\\\\/]`
);

export interface TreeWatchHooks {
    /** A path below the folder was touched (the platform's spelling), or `null` when the platform names none: anything may have changed. */
    hear(path: string | null): void;
    /** The platform stopped the watch, or ran out of what it watches with. */
    lost(): void;
}

export interface TreeWatchOptions {
    /** Watch the folders one by one, never entering a cut-off folder. The default is the platform's: Linux, where a recursive watch holds one inotify watch per folder. */
    pruned?: boolean;
}

export interface TreeWatch {
    /** Settles once every folder that is to be watched is, so that a folder read after it misses nothing. Never rejects. */
    readonly ready: Promise<void>;
    /** The folders watched one by one (relative to the watched folder, `''` is the folder itself); none for one recursive watch of the platform. */
    watched(): string[];
    close(): void;
}

/**
 * Watches a folder and everything below it, except what is cut off (`.git`, `node_modules`: nothing in them is told). macOS and Windows have one cheap
 * recursive watch, and the platform drops the cut-off paths before they reach the daemon. Linux keeps an inotify watch for every folder of a recursive
 * one, `node_modules` included (tens of thousands in a monorepo, against a limit that may be 8192), so there each folder is watched by itself, the cut-off
 * ones never. Throws when the folder cannot be watched.
 */
export function watchTree(root: string, hooks: TreeWatchHooks, options: TreeWatchOptions = {}): TreeWatch {
    return (options.pruned ?? process.platform === 'linux')
        ? new PrunedWatch(root, hooks)
        : watchRecursively(root, hooks);
}

function watchRecursively(root: string, hooks: TreeWatchHooks): TreeWatch {
    const watcher = watch(root, { recursive: true, ignore: CUT_OFF }, (_event, filename) =>
        hooks.hear(filename === null ? null : String(filename))
    );

    watcher.on('error', () => hooks.lost());

    return { ready: Promise.resolve(), watched: () => [], close: () => watcher.close() };
}

const basename = (path: string) => path.slice(path.lastIndexOf('/') + 1);

const isOutOfWatches = (error: unknown) =>
    ['ENOSPC', 'EMFILE', 'ENFILE'].includes((error as { code?: string }).code ?? '');

/**
 * One non-recursive watch per folder, kept by the folders' relative paths. A `rename` that names a path may have made a folder (watch it and what is
 * in it) or taken one away (let go of it and what is below), so every such path is looked at, a moment after the first.
 */
class PrunedWatch implements TreeWatch {
    readonly ready: Promise<void>;
    private dirs = new Map<string, FSWatcher>();
    private renamed = new Set<string>();
    private timer?: ReturnType<typeof setTimeout>;
    private closed = false;

    constructor(
        private root: string,
        private hooks: TreeWatchHooks
    ) {
        // The folder itself is watched here and now, so one that cannot be throws as a recursive watch would.
        this.register('');
        this.ready = this.add(['']).catch(() => undefined);
    }

    watched(): string[] {
        return [...this.dirs.keys()].sort();
    }

    close(): void {
        this.closed = true;
        clearTimeout(this.timer);
        this.timer = undefined;
        this.renamed.clear();

        for (const watcher of this.dirs.values()) {
            watcher.close();
        }

        this.dirs.clear();
    }

    private abs(rel: string): string {
        return rel === '' ? this.root : join(this.root, ...rel.split('/'));
    }

    private register(rel: string): void {
        const watcher = watch(this.abs(rel), { recursive: false }, (event, filename) =>
            this.hear(rel, event, filename)
        );

        // The platform stops a watch only when something is wrong with it: a folder that was only deleted is told by its parent.
        watcher.on('error', () => this.hooks.lost());
        this.dirs.set(rel, watcher);
    }

    private hear(dir: string, event: string, filename: string | Buffer | null): void {
        if (this.closed) {
            return;
        }

        if (filename === null) {
            this.hooks.hear(dir === '' ? null : dir);

            return;
        }

        const path = dir === '' ? String(filename) : `${dir}/${filename}`;

        if (event !== 'rename') {
            this.hooks.hear(path);

            return;
        }

        this.renamed.add(path);
        this.timer ??= setTimeout(() => void this.settle().catch(() => undefined), RENAME_BATCH_MS);
    }

    /** Looks at the paths a `rename` named: lets go of the folders that were taken away or replaced, watches those that are new, then tells them. */
    private async settle(): Promise<void> {
        const paths = [...this.renamed];

        this.timer = undefined;
        this.renamed.clear();

        for (let at = 0; at < paths.length && !this.closed; at += AHEAD) {
            const chunk = paths.slice(at, at + AHEAD);
            const folders = (
                await Promise.all(
                    chunk.map(async path => {
                        try {
                            return (await lstat(this.abs(path))).isDirectory() && !CUTOFF_NAMES.has(basename(path))
                                ? path
                                : undefined;
                        } catch {
                            return undefined;
                        }
                    })
                )
            ).filter(path => path !== undefined);

            // A folder named again is let go of with what is below it, and watched afresh: the platform keeps a watch on the folder it was, not on the one that
            // replaced it. What the new one holds was made before it was watched, so it is heard of now: a recursive watch of the platform would have said so.
            const replaced = new Set(chunk.filter(path => this.dirs.has(path)));
            const found: string[] = [];

            this.release(replaced);
            await this.add(folders.filter(path => !replaced.has(path)).sort());
            await this.add(folders.filter(path => replaced.has(path)).sort(), found);

            if (!this.closed) {
                [...chunk, ...found].forEach(path => this.hooks.hear(path));
            }
        }
    }

    /** Lets go of these folders and every one below them, in one pass over what is watched. */
    private release(gone: ReadonlySet<string>): void {
        if (gone.size === 0) {
            return;
        }

        const covered = (rel: string) => {
            if (gone.has(rel)) {
                return true;
            }

            for (let slash = rel.indexOf('/'); slash !== -1; slash = rel.indexOf('/', slash + 1)) {
                if (gone.has(rel.slice(0, slash))) {
                    return true;
                }
            }

            return false;
        };

        for (const [rel, watcher] of this.dirs) {
            if (covered(rel)) {
                watcher.close();
                this.dirs.delete(rel);
            }
        }
    }

    /**
     * Watches `starts` and every folder below them that is not cut off, a level at a time. Folders of one start that another has under it are read again, no more.
     * With `found`, every entry met on the way is put into it.
     */
    private async add(starts: string[], found?: string[]): Promise<void> {
        let level = starts;

        while (level.length > 0 && !this.closed) {
            const next: string[] = [];

            for (let at = 0; at < level.length && !this.closed; at += AHEAD) {
                for (const children of await Promise.all(
                    level.slice(at, at + AHEAD).map(rel => this.enter(rel, found))
                )) {
                    next.push(...children);
                }
            }

            level = next;
        }
    }

    /** Watches one folder, and returns the folders in it that are to be watched. */
    private async enter(rel: string, found?: string[]): Promise<string[]> {
        if (!this.dirs.has(rel)) {
            try {
                this.register(rel);
            } catch (error) {
                if (isOutOfWatches(error)) {
                    this.hooks.lost();
                }

                // Gone since it was named, or not readable: nothing to watch there.
                return [];
            }
        }

        try {
            const entries = await readdir(this.abs(rel), { withFileTypes: true });
            const pathOf = (name: string) => (rel === '' ? name : `${rel}/${name}`);

            for (const entry of entries) {
                found?.push(pathOf(entry.name));
            }

            return entries
                .filter(entry => entry.isDirectory() && !CUTOFF_NAMES.has(entry.name))
                .map(entry => pathOf(entry.name));
        } catch {
            return [];
        }
    }
}
