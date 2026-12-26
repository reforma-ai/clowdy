import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import {
    chmodSync,
    existsSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { openDatabase } from '../src/db/connection';
import {
    deleteRemovedTrees,
    REMOVED_DIR,
    recoverRemovedTrees,
    removedTreesDeleted,
    setTreeAside,
    stopDeletingTrees,
} from '../src/domain/removedTrees';
import { Store } from '../src/store';
import { cleanTempDirs, git, makeRepo, REAL_GIT, tempDir } from './helpers';

afterAll(cleanTempDirs);

// What is left for the next start is said in the log; the tests read the disk.
beforeEach(() => {
    spyOn(console, 'error').mockImplementation(() => undefined);
    spyOn(console, 'warn').mockImplementation(() => undefined);
});

const posix = process.platform !== 'win32';

/** A repository with one worktree, and a store of its own. `aside` is the removal; `row` the record it keeps. */
function setup() {
    const root = realpathSync(tempDir('removed-trees'));
    const repo = makeRepo(root, 'shop-web');
    const path = join(root, 'tree');
    const workspacesDir = join(root, 'workspaces');
    const store = new Store(openDatabase(join(root, 'clowdy.db')));

    writeFileSync(join(repo, '.gitignore'), 'node_modules\n');
    git(repo, 'add', '.gitignore');
    git(repo, 'commit', '-q', '-m', 'Ignore');
    git(repo, 'worktree', 'add', '-q', '-b', 'work', path);

    const rows = () => store.db.query('SELECT * FROM removed_trees').all() as Record<string, string>[];

    return {
        root,
        repo,
        path,
        store,
        config: { workspacesDir },
        waiting: join(workspacesDir, REMOVED_DIR),
        rows,
        listed: () => git(repo, 'worktree', 'list', '--porcelain').includes(`worktree ${path}\n`),
        aside: (force = false) => setTreeAside(store, { workspacesDir }, { folder: repo, listedPath: path, force }),
        /** The state a crash leaves: the record as it was written, with the tree moved or not. */
        crashed(state: string, moved: boolean) {
            const { dev, ino } = lstatSync(path, { bigint: true });
            const to = join(workspacesDir, REMOVED_DIR, 'a');

            mkdirSync(join(workspacesDir, REMOVED_DIR), { recursive: true });
            store.db
                .query("INSERT INTO removed_trees VALUES ('a', ?, ?, ?, ?, ?, ?, 1)")
                .run(repo, path, to, String(dev), String(ino), state);
            if (moved) renameSync(path, to);

            return to;
        },
    };
}

/** Runs `during` when git is first asked `verb`, before git answers: a change that lands between two steps of a removal. */
async function when<T>(verb: string, during: string, run: () => Promise<T>): Promise<T> {
    const bin = tempDir('git-wrapper');
    const previous = process.env.PATH;

    writeFileSync(
        join(bin, 'git'),
        `#!/bin/sh\nfor word in "$@"; do if [ "$word" = "${verb}" ]; then ${during}; fi; done\nexec '${REAL_GIT}' "$@"\n`
    );
    chmodSync(join(bin, 'git'), 0o755);
    process.env.PATH = `${bin}:${previous}`;

    try {
        return await run();
    } finally {
        process.env.PATH = previous;
    }
}

const message = (promise: Promise<unknown>): Promise<string> =>
    promise.then(
        () => 'no refusal',
        error => (error as Error).message
    );

describe('a worktree set aside', () => {
    test('leaves its place at once, is forgotten by git alone of all stale records, and its files go later', async () => {
        const { repo, root, path, store, aside, listed, rows, waiting } = setup();
        const stale = join(root, 'stale');

        git(repo, 'worktree', 'add', '-q', '-b', 'stale', stale);
        renameSync(stale, join(root, 'elsewhere'));
        mkdirSync(join(path, 'node_modules'));
        writeFileSync(join(path, 'node_modules', 'ignored.js'), 'x');

        expect(await aside()).toBe(true);
        expect(existsSync(path)).toBe(false);
        expect(listed()).toBe(false);
        expect(git(repo, 'worktree', 'list', '--porcelain')).toContain(stale);
        expect(git(repo, 'branch', '--list', 'work')).toContain('work');

        await removedTreesDeleted(store);
        expect(existsSync(waiting)).toBe(false);
        expect(rows()).toEqual([]);
    });

    test('is put back and refused when a file changed, or a new one came, after the check', async () => {
        const { path, aside, listed, rows } = setup();

        writeFileSync(join(path, 'new.txt'), 'mine');
        expect(await message(aside())).toBe('The worktree has changes that are not committed');
        expect(readFileSync(join(path, 'new.txt'), 'utf8')).toBe('mine');
        expect(listed()).toBe(true);
        expect(git(path, 'status', '--porcelain')).toBe('?? new.txt');
        expect(rows()).toEqual([]);

        // What the person agreed to throw away goes.
        expect(await aside(true)).toBe(true);
        expect(existsSync(path)).toBe(false);
    });

    test.if(posix)('is put back when it changes between the move and the check of the moved tree', async () => {
        const { path, waiting, aside, listed } = setup();
        const change = `for tree in '${waiting}'/*; do [ -d "$tree" ] && echo late > "$tree/late.txt"; done`;

        expect(await message(when('ls-files', change, () => aside()))).toBe(
            'The worktree has changes that are not committed'
        );
        expect(readFileSync(join(path, 'late.txt'), 'utf8')).toBe('late\n');
        expect(listed()).toBe(true);
    });

    test('is put back while it is locked, whatever the person agreed to throw away', async () => {
        const { repo, path, aside, listed } = setup();

        git(repo, 'worktree', 'lock', path);
        expect(await message(aside())).toBe('The worktree is locked');
        expect(await message(aside(true))).toBe('The worktree is locked');
        expect(existsSync(join(path, '.git'))).toBe(true);
        expect(listed()).toBe(true);
    });

    test('is put back when a submodule is checked out in it, and goes when none is', async () => {
        const { root, repo, path, aside } = setup();
        const library = makeRepo(root, 'library');

        git(path, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', library, 'library');
        git(path, 'commit', '-q', '-m', 'A submodule');
        expect(await message(aside())).toBe('The worktree has submodules checked out');
        expect(existsSync(join(path, 'library', '.git'))).toBe(true);
        expect(git(path, 'submodule', 'status')).not.toStartWith('-');

        const plain = join(root, 'plain');

        git(repo, 'worktree', 'add', '-q', '-b', 'plain', plain, 'work');
        expect(readdirSync(join(plain, 'library'))).toEqual([]);
        expect(
            await setTreeAside(
                new Store(openDatabase(join(root, 'other.db'))),
                { workspacesDir: join(root, 'workspaces') },
                { folder: repo, listedPath: plain, force: false }
            )
        ).toBe(true);
    });

    test.if(posix)('is put back when git cannot say what is changed, or does not forget it', async () => {
        const { path, aside, listed, rows } = setup();

        expect(await message(when('status', 'exit 1', () => aside()))).toBe(
            "Couldn't tell what is changed in the worktree"
        );
        expect(await message(when('remove', 'echo "fatal: no" >&2; exit 1', () => aside()))).toBe(
            "Couldn't remove the worktree: no"
        );
        expect(existsSync(join(path, '.git'))).toBe(true);
        expect(listed()).toBe(true);
        expect(rows()).toEqual([]);
    });

    test.if(posix)('stays where it was moved, and is never deleted, when something took its place', async () => {
        const { path, store, aside, rows } = setup();

        await expect(when('remove', `mkdir -p '${path}/new'; exit 1`, () => aside())).rejects.toThrow(
            'Its files are in'
        );

        const moved = rows()[0]!.moved_to!;

        deleteRemovedTrees(store);
        await removedTreesDeleted(store);
        await recoverRemovedTrees(store);
        expect(existsSync(join(moved, '.git'))).toBe(true);
        expect(existsSync(join(path, 'new'))).toBe(true);
    });

    test('is left to git, untouched, when it cannot be moved', async () => {
        const { path, waiting, config, aside, listed, rows } = setup();

        mkdirSync(config.workspacesDir);
        writeFileSync(waiting, 'not a folder');
        expect(await aside()).toBe(false);
        expect(existsSync(join(path, '.git'))).toBe(true);
        expect(listed()).toBe(true);
        expect(rows()).toEqual([]);
    });

    test.if(posix && process.getuid?.() !== 0)('is left to git when the rename itself fails', async () => {
        const { root, path, waiting, aside, rows } = setup();

        mkdirSync(waiting, { recursive: true });
        chmodSync(root, 0o555);

        try {
            expect(await aside()).toBe(false);
        } finally {
            chmodSync(root, 0o755);
        }

        expect(existsSync(join(path, '.git'))).toBe(true);
        expect(rows()).toEqual([]);
    });
});

describe('the deletion', () => {
    test.if(posix)('takes a link for a link, and opens a read-only folder but no linked file', async () => {
        const { root, path, store, aside, waiting } = setup();
        const outside = join(root, 'outside');

        mkdirSync(outside);
        writeFileSync(join(outside, 'keep.txt'), 'keep', { mode: 0o444 });
        symlinkSync(outside, join(path, 'link'));
        mkdirSync(join(path, 'closed'));
        writeFileSync(join(path, 'closed', 'file'), 'x');
        chmodSync(join(path, 'closed'), 0o555);

        expect(await aside(true)).toBe(true);
        await removedTreesDeleted(store);
        expect(existsSync(waiting)).toBe(false);
        expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('keep');
        expect(lstatSync(join(outside, 'keep.txt')).mode & 0o777).toBe(0o444);
    });

    test('never touches a worktree made again at the same path', async () => {
        const { repo, path, store, aside } = setup();

        expect(await aside()).toBe(true);
        git(repo, 'worktree', 'add', '-q', path, 'work');
        writeFileSync(join(path, 'new.txt'), 'new');
        await removedTreesDeleted(store);
        deleteRemovedTrees(store);
        await removedTreesDeleted(store);
        expect(readFileSync(join(path, 'new.txt'), 'utf8')).toBe('new');
    });

    test('leaves a folder that is not the one that was moved, or that a link stands for', async () => {
        const { store, crashed, rows, root } = setup();
        const moved = crashed('deleting', true);

        renameSync(moved, join(root, 'taken'));
        mkdirSync(moved);
        writeFileSync(join(moved, 'other.txt'), 'other');
        deleteRemovedTrees(store);
        await removedTreesDeleted(store);
        expect(existsSync(join(moved, 'other.txt'))).toBe(true);

        const again = new Store(store.db);

        renameSync(moved, join(root, 'other'));
        symlinkSync(join(root, 'taken'), moved);
        deleteRemovedTrees(again);
        await removedTreesDeleted(again);
        expect(existsSync(join(root, 'taken', '.git'))).toBe(true);
        expect(rows()).toHaveLength(1);
    });

    test('does not start once the daemon stops, and goes on at the next start', async () => {
        const { store, crashed, rows } = setup();
        const moved = crashed('deleting', true);

        await stopDeletingTrees(store);
        deleteRemovedTrees(store);
        expect(existsSync(moved)).toBe(true);

        const next = new Store(store.db);

        await recoverRemovedTrees(next);
        deleteRemovedTrees(next);
        await removedTreesDeleted(next);
        expect(existsSync(moved)).toBe(false);
        expect(rows()).toEqual([]);
    });
});

describe('a start after a crash', () => {
    test('before the rename keeps the tree', async () => {
        const { path, store, crashed, rows, listed } = setup();

        crashed('moving', false);
        await recoverRemovedTrees(store);
        expect(existsSync(join(path, '.git'))).toBe(true);
        expect(listed()).toBe(true);
        expect(rows()).toEqual([]);
    });

    for (const state of ['moving', 'checked']) {
        test(`after the rename, ${state}, puts the tree back`, async () => {
            const { path, store, crashed, rows, listed } = setup();

            writeFileSync(join(path, 'mine.txt'), 'mine');
            crashed(state, true);
            await recoverRemovedTrees(store);
            expect(readFileSync(join(path, 'mine.txt'), 'utf8')).toBe('mine');
            expect(git(path, 'status', '--porcelain')).toBe('?? mine.txt');
            expect(listed()).toBe(true);
            expect(rows()).toEqual([]);
        });
    }

    test('after git forgot the checked tree deletes it', async () => {
        const { repo, path, store, crashed, rows } = setup();
        const moved = crashed('checked', true);

        git(repo, 'worktree', 'remove', path);
        await recoverRemovedTrees(store);
        deleteRemovedTrees(store);
        await removedTreesDeleted(store);
        expect(existsSync(moved)).toBe(false);
        expect(rows()).toEqual([]);
    });

    test('puts back a tree nobody checked even when git has forgotten it', async () => {
        const { repo, path, store, crashed } = setup();

        writeFileSync(join(path, 'mine.txt'), 'mine');
        crashed('moving', true);
        git(repo, 'worktree', 'prune');
        await recoverRemovedTrees(store);
        deleteRemovedTrees(store);
        await removedTreesDeleted(store);
        expect(readFileSync(join(path, 'mine.txt'), 'utf8')).toBe('mine');
    });

    test('keeps a checked tree while git cannot say whether it lists it', async () => {
        const { repo, root, store, crashed, rows } = setup();
        const moved = crashed('checked', true);

        renameSync(repo, join(root, 'away'));
        await recoverRemovedTrees(store);
        deleteRemovedTrees(store);
        await removedTreesDeleted(store);
        expect(existsSync(join(moved, '.git'))).toBe(true);
        expect(rows()).toHaveLength(1);
    });

    test('half way through the deletion finishes it', async () => {
        const { store, crashed, rows } = setup();
        const moved = crashed('deleting', true);

        await Bun.$`rm -rf ${join(moved, '.git')}`;
        await recoverRemovedTrees(store);
        deleteRemovedTrees(store);
        await removedTreesDeleted(store);
        expect(existsSync(moved)).toBe(false);
        expect(rows()).toEqual([]);
    });
});
