import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { getChat } from '../src/db/chats';
import { upsertRun } from '../src/db/runs';
import { getWorkflowRun } from '../src/db/workflowRuns';
import { chatsOfWorkspace, insertWorkspace, listWorkspacesOfProject } from '../src/db/workspaces';
import { createChat } from '../src/domain/chats';
import { removedTreesDeleted } from '../src/domain/removedTrees';
import { saveWorkflowCall, saveWorkflowRun } from '../src/domain/workflowRuns';
import { isBeingRemoved } from '../src/domain/workspaceRemoval';
import { exclusive, pathKey } from '../src/domain/workspaces';
import { WorktreeCleanup } from '../src/maintenance/worktreeCleanup';
import { TerminalService } from '../src/terminals/service';
import {
    cleanTempDirs,
    git,
    latch,
    makeRepo,
    REAL_GIT,
    removeThroughGit,
    ScriptEngine,
    scriptEngines,
    startHarness,
    tempDir,
    waitFor,
} from './helpers';

import type { Chat, ChatWorkspace, CommandResult, FolderWorktrees, Project, Run } from '@clowdy/protocol';
import type { Config } from '../src/config';
import type { Harness, Script } from './helpers';

afterAll(cleanTempDirs);

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

const finishing: Script = async function* ({ number }) {
    yield { type: 'session', sessionId: `s${number}` };
    yield { type: 'text', delta: 'Done', done: false };
    yield { type: 'text', delta: '', done: true, messageId: `m${number}` };
    yield { type: 'done', result: 'Done' };
};

/** What a person could lose in the folder's own checkout, as it is: its commit, branch, status, branches and every tracked file. */
function mainState(repo: string): Record<string, string> {
    const files = git(repo, 'ls-files').split('\n').filter(Boolean);

    return {
        head: git(repo, 'rev-parse', 'HEAD'),
        branch: git(repo, 'branch', '--show-current'),
        // The names only: `git branch` marks a branch another worktree has checked out with a `+`, which comes and goes with the worktrees.
        branches: git(repo, 'branch', '--format=%(refname:short)'),
        status: git(repo, 'status', '--porcelain'),
        ...Object.fromEntries(files.map(file => [`file:${file}`, readFileSync(join(repo, file), 'utf8')])),
    };
}

/** Commits a file in a worktree and answers the commit. */
function commit(path: string, file = 'work.txt', message = 'Work'): string {
    writeFileSync(join(path, file), `${message}\n`);
    git(path, 'add', file);
    git(path, 'commit', '-q', '-m', message);

    return git(path, 'rev-parse', 'HEAD');
}

/**
 * A daemon with a project of one repository, `shop-web`, or of the folders `folders` builds (it is given the root and the repository to build them from). Chats are made with a
 * script engine that finishes at once, so a chat on a new worktree has made it once `start` has run. `remove` is `workspace.remove` as the app sends it.
 */
async function setup(
    options: {
        folders?: (root: string, repo: string) => string[];
        script?: Script;
        config?: Partial<Config>;
        terminals?: TerminalService;
    } = {}
) {
    const engine = new ScriptEngine(options.script ?? finishing);
    const h = await startHarness(options.config, { engines: scriptEngines(engine), terminals: options.terminals });

    harnesses.push(h);

    const root = tempDir('worktree-removal');
    const repo = makeRepo(root, 'shop-web');
    const { project } = h.ok('project.add', { name: 'Shop', folders: options.folders?.(root, repo) ?? [repo] }) as {
        project: Project;
    };
    const { store } = h;
    const folder = project.folders[0];
    const chatOf = (chatId: string) => getChat(store.db, chatId) as Chat;
    const runOf = (chatId: string) => h.run(chatOf(chatId).orchestratorRunId as string);
    const make = async (workspace: unknown): Promise<Chat> =>
        ((await h.okAsync('chat.create', { projectId: project.id, folderId: folder.id, workspace })) as { chat: Chat })
            .chat;
    const send = async (chat: Chat, text: string, until: Run['status'] = 'succeeded') => {
        const before = chatOf(chat.id).orchestratorRunId === undefined ? undefined : runOf(chat.id).finishedAt;

        h.ok('chat.send', { chatId: chat.id, text });
        await waitFor(() => {
            const run = chatOf(chat.id).orchestratorRunId ? runOf(chat.id) : undefined;

            return run?.status === until && run.finishedAt !== before;
        }, `the turn on "${text}" to end as ${until}`);

        return runOf(chat.id);
    };
    /** A chat on a new worktree whose first turn has made it. */
    const start = async (): Promise<Chat> => {
        const chat = await make({ mode: 'new' });

        await send(chat, 'Start');

        return chatOf(chat.id);
    };
    /** A worktree made by hand, as a person or another tool does: `git worktree add` on a branch of its own (or on a detached HEAD), outside Clowdy's folder. */
    const found = (name: string, detach = false): string => {
        const path = join(root, name);

        git(repo, 'worktree', 'add', '-q', ...(detach ? ['--detach', path, 'main'] : ['-b', name, path]));

        return path;
    };
    const remove = (
        path: string,
        fields: {
            discard?: boolean;
            deleteBranch?: boolean;
            expectedBranch?: { name: string; commit: string };
            chatDisposition?: 'archive' | 'delete';
            expectedChatIds?: string[];
            tidy?: boolean;
            forgetMissing?: boolean;
        } = {},
        folderId = folder.id
    ): Promise<CommandResult> => h.sendAsync('workspace.remove', { projectId: project.id, folderId, path, ...fields });
    const refusal = (result: CommandResult): { code: string; message: string } | undefined =>
        result.ok ? undefined : result.error;
    const hasBranch = (name: string) => git(repo, 'branch', '--list', name) !== '';
    const listed = (path: string) =>
        git(repo, 'worktree', 'list', '--porcelain').includes(
            `worktree ${realpathSync(dirname(path))}/${basename(path)}`
        );
    const rows = () => listWorkspacesOfProject(store.db, project.id);
    const worktrees = async (): Promise<FolderWorktrees[]> => {
        const response = await h.fetch(`/v1/projects/${project.id}/worktrees`);

        expect(response.status).toBe(200);

        return (await response.json()) as FolderWorktrees[];
    };

    return {
        h,
        engine,
        root,
        repo,
        project,
        folder,
        store,
        chatOf,
        runOf,
        make,
        send,
        start,
        found,
        remove,
        refusal,
        hasBranch,
        listed,
        rows,
        worktrees,
    };
}

describe('workspace.remove', () => {
    test('removes an unchanged merged worktree and its confirmed branch', async () => {
        const { repo, found, remove, hasBranch } = await setup();
        const path = found('confirmed');
        const tip = git(path, 'rev-parse', 'HEAD');
        const result = await remove(path, { deleteBranch: true, expectedBranch: { name: 'confirmed', commit: tip } });
        expect([result.ok, existsSync(path), hasBranch('confirmed'), git(repo, 'rev-parse', 'main')]).toEqual([
            true,
            false,
            false,
            tip,
        ]);
    });

    test('keeps a branch advanced after the worktree was removed', async () => {
        if (process.platform === 'win32') return;
        const { root, repo, found, remove } = await setup();
        const path = found('late');
        const tip = git(path, 'rev-parse', 'HEAD');
        const next = commit(repo, 'later.txt', 'Later');
        const bin = join(root, 'bin');
        mkdirSync(bin);
        writeFileSync(
            join(bin, 'git'),
            [
                '#!/bin/sh',
                'if [ "$1" = update-ref ] && [ "$2" = --no-deref ]; then',
                '  touch "$REMOVAL_TEST_GATE/ready"',
                '  while [ ! -f "$REMOVAL_TEST_GATE/go" ]; do sleep 0.02; done',
                'fi',
                'exec "$REMOVAL_TEST_GIT" "$@"',
            ].join('\n'),
            { mode: 0o755 }
        );
        const previousPath = process.env.PATH;
        process.env.REMOVAL_TEST_GIT = REAL_GIT;
        process.env.REMOVAL_TEST_GATE = bin;
        process.env.PATH = `${bin}:${previousPath}`;
        const removing = remove(path, { deleteBranch: true, expectedBranch: { name: 'late', commit: tip } });
        try {
            await waitFor(() => existsSync(join(bin, 'ready')), 'branch deletion to start');
            git(repo, 'update-ref', 'refs/heads/late', next, tip);
        } finally {
            writeFileSync(join(bin, 'go'), '');
            await removing;
            process.env.PATH = previousPath;
            delete process.env.REMOVAL_TEST_GIT;
            delete process.env.REMOVAL_TEST_GATE;
        }
        expect(await removing).toMatchObject({
            ok: false,
            error: {
                code: 'conflict',
                message: 'The worktree was removed, but the branch changed. The branch was kept',
            },
        });
        expect([existsSync(path), git(repo, 'rev-parse', 'late')]).toEqual([false, next]);
    });

    test('refuses a different checked-out branch after preview', async () => {
        const { repo, found, remove, hasBranch } = await setup();
        const path = found('original');
        const tip = git(path, 'rev-parse', 'HEAD');
        git(path, 'switch', '-q', '-c', 'other');
        const result = await remove(path, { deleteBranch: true, expectedBranch: { name: 'original', commit: tip } });
        expect([
            result.ok,
            existsSync(path),
            hasBranch('original'),
            hasBranch('other'),
            git(repo, 'rev-parse', 'other'),
        ]).toEqual([false, true, true, true, tip]);
    });

    test('refuses a symbolic branch without deleting its target', async () => {
        const { repo, found, remove, hasBranch } = await setup();
        const path = found('alias');
        const tip = git(path, 'rev-parse', 'HEAD');
        git(repo, 'symbolic-ref', 'refs/heads/alias', 'refs/heads/main');
        const result = await remove(path, { deleteBranch: true, expectedBranch: { name: 'alias', commit: tip } });
        expect([result.ok, existsSync(path), hasBranch('alias'), git(repo, 'rev-parse', 'main')]).toEqual([
            false,
            true,
            true,
            tip,
        ]);
    });

    test('refuses a branch advanced after preview', async () => {
        const { repo, found, remove, hasBranch } = await setup();
        const path = found('advanced');
        const tip = git(path, 'rev-parse', 'HEAD');
        const advanced = commit(path);
        const result = await remove(path, { deleteBranch: true, expectedBranch: { name: 'advanced', commit: tip } });
        expect([
            result.ok,
            existsSync(path),
            hasBranch('advanced'),
            git(repo, 'rev-parse', 'advanced'),
            readFileSync(join(path, 'work.txt'), 'utf8'),
        ]).toEqual([false, true, true, advanced, 'Work\n']);
    });

    test("removes a clean worktree somebody else made, keeps its branch and its commits, and leaves the folder's own checkout as it was", async () => {
        const { repo, found, remove, listed, hasBranch, rows } = await setup();
        const path = found('feature');
        const tip = commit(path);
        const place = realpathSync(path);
        const before = mainState(repo);
        const result = await remove(path);

        expect(result).toMatchObject({ ok: true, data: { path: place, branchDeleted: false } });
        expect(existsSync(path)).toBe(false);
        expect(listed(path)).toBe(false);
        // The branch still names the commit, so nothing is lost.
        expect(hasBranch('feature')).toBe(true);
        expect(git(repo, 'rev-parse', 'feature')).toBe(tip);
        expect(mainState(repo)).toEqual(before);
        expect(rows()).toEqual([]);
    });

    test('deletes the branch too with deleteBranch, whether its work is merged or not, and only that branch', async () => {
        const { repo, found, remove, hasBranch } = await setup();
        const merged = found('merged');
        const unmerged = found('unmerged');
        const spare = found('spare');

        commit(merged, 'merged.txt');
        git(repo, 'merge', '-q', '--no-ff', '-m', 'Merge the work', 'merged');
        commit(unmerged, 'unmerged.txt');

        const before = mainState(repo);

        expect(await remove(merged, { deleteBranch: true })).toMatchObject({ ok: true, data: { branchDeleted: true } });
        expect(hasBranch('merged')).toBe(false);
        expect(await remove(unmerged, { deleteBranch: true })).toMatchObject({
            ok: true,
            data: { branchDeleted: true },
        });
        expect(hasBranch('unmerged')).toBe(false);
        expect(existsSync(merged)).toBe(false);
        expect(existsSync(unmerged)).toBe(false);

        // The one that was not asked about keeps its tree and its branch, and the folder's checkout is as it was.
        expect(existsSync(spare)).toBe(true);
        expect(hasBranch('spare')).toBe(true);
        expect(mainState(repo)).toEqual({ ...before, branches: git(repo, 'branch', '--format=%(refname:short)') });
        expect(hasBranch('main')).toBe(true);
    });

    test('removes a worktree on a detached HEAD, and has no branch to delete', async () => {
        const { repo, found, remove, hasBranch } = await setup();
        const path = found('detached', true);

        expect(await remove(path, { deleteBranch: true })).toMatchObject({ ok: true, data: { branchDeleted: false } });
        expect(existsSync(path)).toBe(false);
        expect(hasBranch('main')).toBe(true);
        expect(git(repo, 'branch', '--show-current')).toBe('main');
    });

    test('says no to deleting a branch that another worktree has checked out, before anything is removed, and removes the worktree when the branch stays', async () => {
        const { repo, root, found, remove, refusal, hasBranch } = await setup();
        const first = found('shared');
        const second = join(root, 'shared-again');

        // Git allows the same branch in two worktrees only when it is forced.
        git(repo, 'worktree', 'add', '-q', '-f', second, 'shared');

        const result = await remove(first, { deleteBranch: true });

        expect(refusal(result)).toEqual({
            code: 'conflict',
            message: 'The branch shared is checked out in another worktree',
        });
        expect(existsSync(first)).toBe(true);
        expect(existsSync(second)).toBe(true);
        expect(hasBranch('shared')).toBe(true);
        expect((await remove(first)).ok).toBe(true);
        expect(existsSync(first)).toBe(false);
        expect(existsSync(second)).toBe(true);
        expect(hasBranch('shared')).toBe(true);
    });

    test('says that the worktree was removed when the branch cannot be deleted, leaves no row behind, and a repeat finds nothing to remove', async () => {
        const { repo, found, remove, refusal, hasBranch, rows } = await setup();
        const path = found('stuck');

        // A leftover lock of the branch's ref: git cannot take it to delete it.
        writeFileSync(join(repo, '.git', 'refs', 'heads', 'stuck.lock'), '');

        const result = await remove(path, { deleteBranch: true });

        expect(refusal(result)?.code).toBe('conflict');
        expect(refusal(result)?.message).toStartWith("The worktree was removed. Couldn't delete the branch:");
        expect(existsSync(path)).toBe(false);
        expect(hasBranch('stuck')).toBe(true);
        expect(rows()).toEqual([]);
        expect(refusal(await remove(path, { deleteBranch: true }))).toEqual({
            code: 'conflict',
            message: 'Git does not list it as a worktree of the folder',
        });
    });

    describe('what is changed in the tree', () => {
        test('is not thrown away without discard: a new file, a changed one, a staged one, a deleted one', async () => {
            const { repo, found, remove, refusal } = await setup();
            const path = found('busy');
            const changed = { code: 'conflict', message: 'The worktree has changes that are not committed' };

            commit(path, 'tracked.txt');

            const before = mainState(repo);

            writeFileSync(join(path, 'draft.txt'), 'new\n');
            expect(refusal(await remove(path))).toEqual(changed);
            rmSync(join(path, 'draft.txt'));

            writeFileSync(join(path, 'tracked.txt'), 'edited\n');
            expect(refusal(await remove(path))).toEqual(changed);
            git(path, 'add', 'tracked.txt');
            expect(refusal(await remove(path))).toEqual(changed);
            git(path, 'reset', '-q', '--hard');

            rmSync(join(path, 'tracked.txt'));
            expect(refusal(await remove(path))).toEqual(changed);
            expect(existsSync(path)).toBe(true);
            expect(mainState(repo)).toEqual(before);
        });

        test('goes with the tree when discard says so, and the branch stays with its commit', async () => {
            const { repo, found, remove, hasBranch } = await setup();
            const path = found('busy');
            const tip = commit(path);

            writeFileSync(join(path, 'draft.txt'), 'new\n');
            writeFileSync(join(path, 'work.txt'), 'edited\n');

            expect(await remove(path, { discard: true })).toMatchObject({ ok: true, data: { branchDeleted: false } });
            expect(existsSync(path)).toBe(false);
            expect(git(repo, 'rev-parse', 'busy')).toBe(tip);
            expect(hasBranch('busy')).toBe(true);
        });

        test('is not asked about when it is clean: discard on a clean tree removes it as it would without, and what .gitignore hides goes with the tree', async () => {
            const { found, remove } = await setup();
            const ignored = found('built');
            const clean = found('clean');

            writeFileSync(join(ignored, '.gitignore'), 'dist/\n');
            git(ignored, 'add', '.gitignore');
            git(ignored, 'commit', '-q', '-m', 'Ignore the build');
            mkdirSync(join(ignored, 'dist'));
            writeFileSync(join(ignored, 'dist', 'bundle.js'), 'built\n');
            expect(git(ignored, 'status', '--porcelain')).toBe('');
            expect((await remove(ignored)).ok).toBe(true);
            expect(existsSync(ignored)).toBe(false);
            expect((await remove(clean, { discard: true })).ok).toBe(true);
            expect(existsSync(clean)).toBe(false);
        });

        test('counts an initialised submodule, which git would refuse to remove, and removes it with discard', async () => {
            const { root, found, remove, refusal } = await setup();
            const library = makeRepo(root, 'library');
            const path = found('with-library');

            git(path, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', library, 'vendor/library');
            git(path, 'commit', '-q', '-m', 'Add the library');
            expect(git(path, 'status', '--porcelain')).toBe('');
            expect(refusal(await remove(path))).toEqual({
                code: 'conflict',
                message: 'The worktree has submodules checked out',
            });
            expect(existsSync(path)).toBe(true);
            expect(await remove(path, { discard: true })).toMatchObject({ ok: true });
            expect(existsSync(path)).toBe(false);
        });
    });

    test('does not take a status git cannot read for a clean tree: it is a change that only discard throws away', async () => {
        const { repo, found, remove, refusal } = await setup();
        const path = found('unreadable');

        // The worktree's own index is damaged: `git status` and `git worktree remove` both fail, `--force` does not read it.
        writeFileSync(join(repo, '.git', 'worktrees', 'unreadable', 'index'), 'garbage');
        expect(refusal(await remove(path))).toEqual({
            code: 'conflict',
            message: "Couldn't tell what is changed in the worktree",
        });
        expect(existsSync(path)).toBe(true);
        expect(await remove(path, { discard: true })).toMatchObject({ ok: true });
        expect(existsSync(path)).toBe(false);
    });

    describe('what is never removed', () => {
        test("the folder's own checkout, whatever discard and deleteBranch say, and what is in it", async () => {
            const { repo, folder, remove, refusal, hasBranch } = await setup();
            const own = { code: 'conflict', message: "That is the folder's own checkout" };

            writeFileSync(join(repo, 'wip.txt'), 'not committed\n');

            const before = mainState(repo);

            expect(refusal(await remove(folder.path))).toEqual(own);
            expect(refusal(await remove(folder.path, { discard: true, deleteBranch: true }))).toEqual(own);
            // The path as the test made it (`/var` where the project holds `/private/var` on a Mac) is the same place.
            expect(refusal(await remove(repo, { discard: true }))).toEqual(own);
            expect(readFileSync(join(repo, 'wip.txt'), 'utf8')).toBe('not committed\n');
            expect(hasBranch('main')).toBe(true);
            expect(mainState(repo)).toEqual(before);
        });

        test("the repository's primary working tree when the folder is a linked worktree of it, while a sibling worktree goes", async () => {
            const main = "That is the repository's main working tree";
            const { repo, root, folder, found, remove, refusal, hasBranch } = await setup({
                folders: (base, primary) => {
                    git(primary, 'worktree', 'add', '-q', '-b', 'linked', join(base, 'linked'));

                    return [join(base, 'linked')];
                },
            });
            const sibling = found('sibling');

            expect(folder.path).toBe(realpathSync(join(root, 'linked')));
            expect(refusal(await remove(repo))).toEqual({ code: 'conflict', message: main });
            expect(refusal(await remove(repo, { discard: true, deleteBranch: true }))).toEqual({
                code: 'conflict',
                message: main,
            });
            expect(refusal(await remove(join(root, 'linked')))).toEqual({
                code: 'conflict',
                message: "That is the folder's own checkout",
            });
            expect(existsSync(repo)).toBe(true);
            expect(hasBranch('main')).toBe(true);
            expect(await remove(sibling, { deleteBranch: true })).toMatchObject({
                ok: true,
                data: { branchDeleted: true },
            });
            expect(existsSync(sibling)).toBe(false);
        });

        test("another folder of the project, even when it is a worktree of the folder's own repository", async () => {
            const { root, remove, refusal, hasBranch } = await setup({
                folders: (base, primary) => {
                    git(primary, 'worktree', 'add', '-q', '-b', 'second-folder', join(base, 'second-folder'));

                    return [primary, join(base, 'second-folder')];
                },
            });
            const second = join(root, 'second-folder');

            expect(refusal(await remove(second, { discard: true, deleteBranch: true }))).toEqual({
                code: 'conflict',
                message: 'That is another folder of the space',
            });
            expect(existsSync(second)).toBe(true);
            expect(hasBranch('second-folder')).toBe(true);
        });

        test('a worktree that holds another worktree, which .gitignore keeps out of its status and git would delete with it, until the inner one is gone', async () => {
            const { found, remove, refusal, hasBranch } = await setup();
            const outer = found('outer');
            const inner = join(outer, 'inner');
            const nested = {
                code: 'conflict',
                message: 'Another worktree or a folder of the space is inside this one',
            };

            writeFileSync(join(outer, '.gitignore'), 'inner/\n');
            git(outer, 'add', '.gitignore');
            git(outer, 'commit', '-q', '-m', 'Ignore the inner worktree');
            git(outer, 'worktree', 'add', '-q', '-b', 'inner', inner);
            writeFileSync(join(inner, 'wip.txt'), 'not committed\n');
            // The outer tree looks clean, so nothing but this check stands between the removal and the inner one's work.
            expect(git(outer, 'status', '--porcelain')).toBe('');

            expect(refusal(await remove(outer))).toEqual(nested);
            expect(refusal(await remove(outer, { discard: true, deleteBranch: true }))).toEqual(nested);
            expect(readFileSync(join(inner, 'wip.txt'), 'utf8')).toBe('not committed\n');
            expect(hasBranch('outer')).toBe(true);

            expect((await remove(inner, { discard: true })).ok).toBe(true);
            expect((await remove(outer, { deleteBranch: true })).ok).toBe(true);
            expect(existsSync(outer)).toBe(false);
            expect(hasBranch('outer')).toBe(false);
        });

        test('a worktree that holds another folder of the project', async () => {
            const { root, remove, refusal } = await setup({
                folders: (base, primary) => {
                    const outer = join(base, 'outer');

                    git(primary, 'worktree', 'add', '-q', '-b', 'outer', outer);
                    writeFileSync(join(outer, '.gitignore'), 'vendor/\n');
                    git(outer, 'add', '.gitignore');
                    git(outer, 'commit', '-q', '-m', 'Ignore the vendored repository');

                    return [primary, makeRepo(join(outer, 'vendor'), 'library')];
                },
            });
            const outer = join(root, 'outer');

            expect(git(outer, 'status', '--porcelain')).toBe('');
            expect(refusal(await remove(outer, { discard: true }))).toEqual({
                code: 'conflict',
                message: 'Another worktree or a folder of the space is inside this one',
            });
            expect(existsSync(join(outer, 'vendor', 'library', 'README.md'))).toBe(true);
        });

        test('a locked worktree, discard or not, until it is unlocked', async () => {
            const { repo, found, remove, refusal, hasBranch } = await setup();
            const path = found('locked');
            const locked = { code: 'conflict', message: 'The worktree is locked' };

            git(repo, 'worktree', 'lock', '--reason', 'on a removable disk', path);
            writeFileSync(join(path, 'wip.txt'), 'not committed\n');
            expect(refusal(await remove(path))).toEqual(locked);
            expect(refusal(await remove(path, { discard: true, deleteBranch: true }))).toEqual(locked);
            expect(readFileSync(join(path, 'wip.txt'), 'utf8')).toBe('not committed\n');
            expect(hasBranch('locked')).toBe(true);

            git(repo, 'worktree', 'unlock', path);
            expect(await remove(path, { discard: true })).toMatchObject({ ok: true });
            expect(existsSync(path)).toBe(false);
        });

        test('a worktree is blocked by unarchived chats but can be removed with archived chats still linked', async () => {
            const { h, store, found, make, remove, refusal, rows } = await setup();
            const path = found('in-use');
            const chat = await make({ mode: 'existing', path });
            const second = await make({ mode: 'existing', path });
            const works = { code: 'conflict', message: 'The chat "Fix the cart" works in this worktree' };

            h.ok('chat.rename', { chatId: chat.id, title: 'Fix the cart' });
            expect(refusal(await remove(path, { discard: true }))).toEqual(works);

            h.ok('chat.setArchived', { chatId: chat.id, archived: true });
            expect(refusal(await remove(path))).toEqual({
                code: 'conflict',
                message: `The chat "${second.title}" works in this worktree`,
            });
            expect(existsSync(path)).toBe(true);

            h.ok('chat.setArchived', { chatId: second.id, archived: true });
            expect((await remove(path)).ok).toBe(true);
            expect(existsSync(path)).toBe(false);
            expect(chatsOfWorkspace(store.db, chat.workspace!.id)).toEqual([chat.id, second.id]);
            expect(isBeingRemoved(store, chat.workspace!.id)).toBe(false);
            h.ok('chat.delete', { chatId: chat.id });
            h.ok('chat.delete', { chatId: second.id });
            expect(rows()).toEqual([]);
        });

        test('a path git does not list for the folder, and what that path holds is left alone', async () => {
            const { root, repo, found, remove, refusal, rows } = await setup();
            const path = found('listed');
            const stranger = makeRepo(root, 'stranger');
            const elsewhere = join(root, 'elsewhere');
            const notListed = { code: 'conflict', message: 'Git does not list it as a worktree of the folder' };

            git(stranger, 'worktree', 'add', '-q', '-b', 'other', elsewhere);
            writeFileSync(join(elsewhere, 'wip.txt'), 'not committed\n');

            expect(refusal(await remove(elsewhere, { discard: true }))).toEqual(notListed);
            expect(refusal(await remove(stranger, { discard: true }))).toEqual(notListed);
            expect(refusal(await remove(join(path, 'nested'), { discard: true }))).toEqual(notListed);
            expect(refusal(await remove(join(root, 'nothing-here'), { discard: true }))).toEqual(notListed);
            expect(readFileSync(join(elsewhere, 'wip.txt'), 'utf8')).toBe('not committed\n');
            expect(existsSync(path)).toBe(true);
            expect(existsSync(repo)).toBe(true);
            expect(rows()).toEqual([]);
        });

        test('agrees with the route: what it blocks is refused and the rest is removed', async () => {
            const { repo, found, make, remove, worktrees } = await setup();
            const free = found('free');
            const locked = found('locked');
            const used = found('used');

            git(repo, 'worktree', 'lock', locked);
            await make({ mode: 'existing', path: used });

            const [group] = await worktrees();
            const verdicts = await Promise.all(
                group.worktrees.map(async row => ({
                    name: basename(row.path),
                    blocked: row.blocked,
                    ok: (await remove(row.path)).ok,
                }))
            );

            expect(Object.fromEntries(verdicts.map(({ name, blocked }) => [name, blocked ?? null]))).toEqual({
                'shop-web': 'main',
                free: null,
                locked: 'locked',
                used: 'chats',
            });

            for (const { blocked, ok } of verdicts) {
                expect(ok).toBe(blocked === undefined);
            }

            expect(existsSync(free)).toBe(false);
            expect(existsSync(locked)).toBe(true);
            expect(existsSync(used)).toBe(true);
        });
    });

    describe('what is asked', () => {
        test('is refused for a path that is not absolute, a folder the project does not have, a folder that is no repository or is gone, and no row is made', async () => {
            const { h, project, root, found, remove, refusal, rows } = await setup();
            const path = found('feature');
            const plain = join(root, 'plain');

            expect(refusal(await remove('feature'))).toEqual({
                code: 'invalid',
                message: 'The path of a worktree must be absolute',
            });
            expect(refusal(await remove(path, {}, 'fld_nowhere'))).toEqual({
                code: 'invalid',
                message: `Folder fld_nowhere does not belong to space ${project.id}`,
            });
            expect(
                refusal(await h.sendAsync('workspace.remove', { projectId: 'prj_missing', folderId: 'f', path }))?.code
            ).toBe('not_found');

            mkdirSync(plain);

            const { project: other } = h.ok('project.add', { name: 'Plain', folders: [plain] }) as { project: Project };
            const ask = () =>
                h.sendAsync('workspace.remove', { projectId: other.id, folderId: other.folders[0].id, path });

            expect(refusal(await ask())).toEqual({
                code: 'invalid',
                message: 'A worktree needs the root of a git repository, and this folder is not one',
            });
            rmSync(plain, { recursive: true });
            expect(refusal(await ask())?.code).toBe('invalid');
            expect(existsSync(path)).toBe(true);
            expect(rows()).toEqual([]);
        });

        test("is a command that waits for git: run without waiting it refuses rather than act, and over HTTP the answer is the removal's", async () => {
            const { h, project, folder, found } = await setup();
            const path = found('over-http');
            const sync = h.send('workspace.remove', { projectId: project.id, folderId: folder.id, path });

            expect(sync).toMatchObject({
                ok: false,
                error: { code: 'internal', message: expect.stringContaining('executeCommandAsync') },
            });
            expect(existsSync(path)).toBe(true);

            const response = await h.fetch('/v1/commands', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    requestId: 'http-remove',
                    type: 'workspace.remove',
                    projectId: project.id,
                    folderId: folder.id,
                    path,
                    deleteBranch: true,
                }),
            });

            expect(response.status).toBe(200);
            expect(await response.json()).toMatchObject({
                ok: true,
                data: { path: join(realpathSync(dirname(path)), 'over-http'), branchDeleted: true },
            });
            expect(existsSync(path)).toBe(false);
        });

        test('answers a repeat of a request it has answered with the same answer, and does not act twice', async () => {
            const { h, project, folder, found } = await setup();
            const path = found('twice');
            const { executeCommandAsync } = await import('../src/commands');
            const asked = {
                requestId: 'remove-twice',
                type: 'workspace.remove' as const,
                projectId: project.id,
                folderId: folder.id,
                path,
            };
            const first = await executeCommandAsync(h.daemon.services, asked);
            const again = await executeCommandAsync(h.daemon.services, asked);

            expect(first).toMatchObject({ ok: true });
            expect(again).toEqual(first);
        });

        test('goes one at a time for one worktree: two removals of it at once, one removes it and the other says git does not list it, and none stays marked', async () => {
            const { h, store, project, found, remove, hasBranch } = await setup();
            const path = found('contended');
            const { workspace } = h.ok('workspace.open', { projectId: project.id, path }) as {
                workspace: ChatWorkspace;
            };
            const results = await Promise.all([
                remove(path, { deleteBranch: true }),
                remove(path, { deleteBranch: true }),
            ]);

            expect(results.filter(result => result.ok)).toHaveLength(1);
            expect(results.find(result => !result.ok)).toMatchObject({
                error: { code: 'conflict', message: 'Git does not list it as a worktree of the folder' },
            });
            expect(hasBranch('contended')).toBe(false);
            expect(existsSync(path)).toBe(false);
            expect(isBeingRemoved(store, workspace.id)).toBe(false);
        });
    });

    describe('a worktree whose folder is gone', () => {
        test('has its own record removed and no other stale record of the repository, and the branch stays unless it is asked to go', async () => {
            const { repo, root, found, remove, hasBranch, worktrees } = await setup();
            const first = found('stale-one');
            const second = found('stale-two');
            const third = found('stale-three');

            rmSync(first, { recursive: true });
            rmSync(second, { recursive: true });
            rmSync(third, { recursive: true });

            const records = () => readdirSync(join(repo, '.git', 'worktrees')).sort();
            const listing = () => git(repo, 'worktree', 'list', '--porcelain');
            const place = realpathSync(root);

            expect(records()).toEqual(['stale-one', 'stale-three', 'stale-two']);
            expect((await worktrees())[0].worktrees.filter(row => row.missing)).toHaveLength(3);

            expect(await remove(first)).toMatchObject({ ok: true, data: { branchDeleted: false } });
            // `git worktree prune` would have forgotten all three.
            expect(records()).toEqual(['stale-three', 'stale-two']);
            expect(listing()).toContain(`worktree ${place}/stale-two`);
            expect(listing()).toContain(`worktree ${place}/stale-three`);
            expect(listing()).not.toContain('stale-one');
            expect(hasBranch('stale-one')).toBe(true);

            expect(await remove(second, { deleteBranch: true })).toMatchObject({
                ok: true,
                data: { branchDeleted: true },
            });
            expect(records()).toEqual(['stale-three']);
            expect(hasBranch('stale-two')).toBe(false);
            expect(hasBranch('stale-three')).toBe(true);
            expect((await worktrees())[0].worktrees.filter(row => row.missing).map(row => basename(row.path))).toEqual([
                'stale-three',
            ]);
        });

        test('is still refused when it is locked or a chat points at it, and a path git never listed is not one', async () => {
            const { repo, root, found, make, remove, refusal } = await setup();
            const locked = found('gone-locked');
            const used = found('gone-used');

            await make({ mode: 'existing', path: used });
            git(repo, 'worktree', 'lock', locked);
            rmSync(locked, { recursive: true });
            rmSync(used, { recursive: true });

            expect(refusal(await remove(locked))).toEqual({ code: 'conflict', message: 'The worktree is locked' });
            expect(refusal(await remove(used))?.message).toContain('works in this worktree');
            expect(refusal(await remove(join(root, 'never-existed')))).toEqual({
                code: 'conflict',
                message: 'Git does not list it as a worktree of the folder',
            });
            expect(readdirSync(join(repo, '.git', 'worktrees')).sort()).toEqual(['gone-locked', 'gone-used']);
        });

        test('takes the row of a worktree the new-chat page opened with it', async () => {
            const { h, project, found, remove, rows } = await setup();
            const path = found('opened');

            h.ok('workspace.open', { projectId: project.id, path });
            expect(rows()).toHaveLength(1);
            rmSync(path, { recursive: true });
            expect((await remove(path)).ok).toBe(true);
            expect(rows()).toEqual([]);
        });
    });

    describe('a worktree Clowdy made', () => {
        test('is removed by its path once no chat has it, with its branch, and the folders it leaves empty go with it', async () => {
            const { h, repo, start, remove, refusal, hasBranch, rows } = await setup();
            const chat = await start();
            const { path, branch } = chat.workspace!;
            const slug = join(h.config.workspacesDir, 'shop');

            expect(refusal(await remove(path, { deleteBranch: true }))?.message).toContain('works in this worktree');
            expect(existsSync(path)).toBe(true);

            // A plain delete leaves the worktree and its branch: the removal by path is what takes them now.
            h.ok('chat.delete', { chatId: chat.id });
            expect(rows()).toEqual([]);
            expect(existsSync(path)).toBe(true);
            expect(hasBranch(branch!)).toBe(true);

            const before = mainState(repo);

            expect(await remove(path, { deleteBranch: true })).toMatchObject({
                ok: true,
                data: { branchDeleted: true },
            });
            expect(existsSync(path)).toBe(false);
            expect(hasBranch(branch!)).toBe(false);
            expect(existsSync(slug)).toBe(false);
            expect(existsSync(h.config.workspacesDir)).toBe(true);
            expect(mainState(repo)).toEqual({ ...before, branches: git(repo, 'branch', '--format=%(refname:short)') });
        });

        test('removes an archived chat’s managed worktree and branch without deleting the chat', async () => {
            const { h, start, remove, hasBranch, chatOf, worktrees } = await setup();
            const chat = await start();
            const { path, branch } = chat.workspace!;

            h.ok('chat.setArchived', { chatId: chat.id, archived: true });
            const [group] = await worktrees();
            expect(group.worktrees.find(row => row.workspaceId === chat.workspace!.id)?.blocked).toBeUndefined();
            expect(await remove(path, { deleteBranch: true })).toMatchObject({
                ok: true,
                data: { branchDeleted: true },
            });
            expect(existsSync(path)).toBe(false);
            expect(hasBranch(branch!)).toBe(false);
            expect(chatOf(chat.id).archivedAt).toBeDefined();
        });

        test('is removed by the real path the list shows when the workspaces folder is written through a link, and the folders it leaves empty go all the same', async () => {
            const target = tempDir('workspaces-target');
            const link = join(tempDir('workspaces-link'), 'workspaces');

            symlinkSync(target, link);

            const { h, start, remove, hasBranch } = await setup({ config: { workspacesDir: link } });
            const chat = await start();
            const { path, branch } = chat.workspace!;

            // The list writes the place git does, not the link the row was made through.
            const place = realpathSync(path);

            h.ok('chat.delete', { chatId: chat.id });
            expect(path.startsWith(link)).toBe(true);
            expect(place.startsWith(realpathSync(target))).toBe(true);
            expect(await remove(place, { deleteBranch: true })).toMatchObject({
                ok: true,
                data: { path: place, branchDeleted: true },
            });
            expect(existsSync(path)).toBe(false);
            expect(hasBranch(branch!)).toBe(false);
            await removedTreesDeleted(h.store);
            expect(readdirSync(target)).toEqual([]);
        });

        test('keeps what is committed and not merged when only the tree goes: the branch names it', async () => {
            const { h, repo, start, remove, hasBranch } = await setup();
            const chat = await start();
            const { path, branch } = chat.workspace!;
            const tip = commit(path, 'unmerged.txt');

            h.ok('chat.delete', { chatId: chat.id });
            expect(await remove(path)).toMatchObject({ ok: true, data: { branchDeleted: false } });
            expect(existsSync(path)).toBe(false);
            expect(hasBranch(branch!)).toBe(true);
            expect(git(repo, 'rev-parse', branch!)).toBe(tip);
        });
    });

    describe('with a turn', () => {
        test('keeps a turn out of the tree while the removal waits for its place, and the removal says no once a chat works there: the worktree and the branch stay and the turn goes on in it', async () => {
            const { h, engine, store, project, repo, found, remove, refusal, send, make, runOf, hasBranch } =
                await setup();
            const path = found('contested');
            const { workspace } = h.ok('workspace.open', { projectId: project.id, path }) as {
                workspace: ChatWorkspace;
            };
            const gate = latch();
            const before = mainState(repo);
            // Something else holds the line the removal and the turn's own `Prepare workspace` share, as another turn making the worktree would.
            const holding = exclusive(store, pathKey(workspace.path), undefined, () => gate.wait());
            const turns = engine.turns.length;
            const removing = remove(path, { discard: true, deleteBranch: true });

            // The row is marked before anything is waited for.
            expect(isBeingRemoved(store, workspace.id)).toBe(true);

            // The removal takes its place on the line before the chat that picks the worktree starts its turn.
            await new Promise(resolve => setTimeout(resolve, 100));

            const chat = await make({ mode: 'existing', path });

            expect(chat.workspace!.id).toBe(workspace.id);

            const turn = send(chat, 'Go on');

            // The turn waits behind the removal and does not open its session.
            await new Promise(resolve => setTimeout(resolve, 100));
            expect(engine.turns).toHaveLength(turns);
            expect(isBeingRemoved(store, workspace.id)).toBe(true);

            gate.release();
            await holding;

            const result = await removing;

            await turn;
            expect(refusal(result)?.code).toBe('conflict');
            expect(refusal(result)?.message).toContain('works in this worktree');
            expect(isBeingRemoved(store, workspace.id)).toBe(false);
            expect(existsSync(path)).toBe(true);
            expect(hasBranch('contested')).toBe(true);
            expect(engine.turns).toHaveLength(turns + 1);
            expect(realpathSync(engine.turns.at(-1)!.cwd!)).toBe(realpathSync(path));
            expect(runOf(chat.id).status).toBe('succeeded');
            expect(mainState(repo)).toEqual(before);
        });

        test('removes a worktree no chat picked while it waited, and a chat made after it finds the worktree gone', async () => {
            const { h, store, project, found, remove, make } = await setup();
            const path = found('quiet');
            const { workspace } = h.ok('workspace.open', { projectId: project.id, path }) as {
                workspace: ChatWorkspace;
            };
            const gate = latch();
            const holding = exclusive(store, pathKey(workspace.path), undefined, () => gate.wait());
            const removing = remove(path, { deleteBranch: true });

            expect(isBeingRemoved(store, workspace.id)).toBe(true);
            gate.release();
            await holding;
            expect(await removing).toMatchObject({ ok: true, data: { branchDeleted: true } });
            expect(isBeingRemoved(store, workspace.id)).toBe(false);
            expect(existsSync(path)).toBe(false);
            await expect(make({ mode: 'existing', path })).rejects.toThrow('is not a worktree of this repository');
        });
    });
});

test('an archived promoted thread protects its shared worktree from parent deletion', async () => {
    const { h, store, project, start, chatOf } = await setup();
    const parent = await start();
    const child = createChat(store, {
        projectId: project.id,
        parentChatId: parent.id,
        workspaceId: parent.workspace!.id,
    });
    h.ok('chat.setArchived', { chatId: child.id, archived: true });
    h.ok('chat.promote', { chatId: child.id });
    const result = await h.sendAsync('chat.delete', { chatId: parent.id, removeWorkspace: true });
    expect(result).toMatchObject({ ok: false, error: { code: 'conflict' } });
    expect([existsSync(parent.workspace!.path), chatOf(child.id).workspace?.id, chatOf(child.id).archivedAt]).toEqual([
        true,
        parent.workspace!.id,
        expect.any(Number),
    ]);
});

describe('explicit worktree disposition', () => {
    test.each(['archive', 'delete'] as const)(
        '%s affects linked chats and their descendants once, preserving unrelated chats and branches',
        async disposition => {
            const { h, store, project, repo, start, make, found, send, remove, chatOf, hasBranch } = await setup();
            const root = await start();
            const path = root.workspace!.path;
            const shared = await make({ mode: 'existing', path });
            const descendant = createChat(store, {
                projectId: project.id,
                parentChatId: root.id,
                workspaceId: root.workspace!.id,
            });
            const otherPath = found('other-tree');
            const unrelated = await make({ mode: 'existing', path: otherPath });
            const remoteThread = createChat(store, {
                projectId: project.id,
                parentChatId: descendant.id,
                workspaceId: unrelated.workspace!.id,
            });
            await send(shared, 'Shared history');
            h.ok('chat.setArchived', { chatId: root.id, archived: true });
            const originalArchive = chatOf(root.id).archivedAt;
            h.ok('chat.setArchived', { chatId: remoteThread.id, archived: false });
            const before = mainState(repo);
            const result = await remove(path, {
                chatDisposition: disposition,
                expectedChatIds: [remoteThread.id, root.id, shared.id, descendant.id],
            });

            expect(result).toMatchObject({ ok: true, data: { branchDeleted: false } });
            expect(existsSync(path)).toBe(false);
            expect(existsSync(otherPath)).toBe(true);
            expect(hasBranch(root.workspace!.branch!)).toBe(true);
            expect(mainState(repo)).toEqual(before);
            const affected = [root, shared, descendant, remoteThread].map(chat => getChat(store.db, chat.id));
            if (disposition === 'archive') {
                expect(affected).toEqual([
                    expect.objectContaining({ archivedAt: originalArchive, orchestratorRunId: root.orchestratorRunId }),
                    expect.objectContaining({
                        archivedAt: expect.any(Number),
                        orchestratorRunId: chatOf(shared.id).orchestratorRunId,
                    }),
                    expect.objectContaining({ archivedAt: expect.any(Number) }),
                    expect.objectContaining({ archivedAt: expect.any(Number) }),
                ]);
                expect(h.run(root.orchestratorRunId!).status).toBe('succeeded');
            } else {
                expect(affected).toEqual([undefined, undefined, undefined, undefined]);
            }
            expect(chatOf(unrelated.id).archivedAt).toBeUndefined();
        }
    );

    test.each(['archive', 'delete'] as const)(
        '%s refuses dirty or locked trees with chat history intact',
        async disposition => {
            const { h, repo, start, remove, chatOf } = await setup();
            const chat = await start();
            const path = chat.workspace!.path;
            const before = chatOf(chat.id);
            writeFileSync(join(path, 'unsaved.txt'), 'unsaved');
            expect(await remove(path, { chatDisposition: disposition })).toMatchObject({
                ok: false,
                error: { code: 'conflict' },
            });
            expect(chatOf(chat.id)).toEqual(before);
            expect(readFileSync(join(path, 'unsaved.txt'), 'utf8')).toBe('unsaved');
            git(repo, 'worktree', 'lock', path);
            expect(await remove(path, { chatDisposition: disposition, discard: true })).toMatchObject({
                ok: false,
                error: { code: 'conflict' },
            });
            expect(chatOf(chat.id)).toEqual(before);
            expect(h.run(chat.orchestratorRunId!).status).toBe('succeeded');
            expect(existsSync(path)).toBe(true);
        }
    );

    test.each(['archive', 'delete'] as const)(
        '%s refuses an active descendant in a different workspace',
        async disposition => {
            const gate = latch();
            const script: Script = async function* ({ number, signal }) {
                yield { type: 'session', sessionId: `s${number}` };
                if (number === 2) await gate.wait(signal);
                yield { type: 'done', result: 'Done' };
            };
            const { h, store, project, start, found, make, runOf, remove, chatOf } = await setup({ script });
            const chat = await start();
            const otherPath = found('active-other');
            const other = await make({ mode: 'existing', path: otherPath });
            const thread = createChat(store, {
                projectId: project.id,
                parentChatId: chat.id,
                workspaceId: other.workspace!.id,
            });
            h.ok('chat.send', { chatId: thread.id, text: 'Working' });
            try {
                await waitFor(() => runOf(thread.id).status === 'running', 'the descendant to run');
                expect(await remove(chat.workspace!.path, { chatDisposition: disposition })).toMatchObject({
                    ok: false,
                    error: { code: 'conflict' },
                });
                expect([
                    chatOf(chat.id).archivedAt,
                    chatOf(thread.id).archivedAt,
                    existsSync(chat.workspace!.path),
                    existsSync(otherPath),
                ]).toEqual([undefined, undefined, true, true]);
            } finally {
                gate.release();
            }
        }
    );

    test.each(['archive', 'delete'] as const)(
        '%s keeps history if Git fails during tree removal',
        async disposition => {
            if (process.platform === 'win32' || process.getuid?.() === 0) return;
            const { h, start, remove, chatOf, hasBranch } = await setup();
            const chat = await start();
            const { path, branch } = chat.workspace!;
            const folder = join(path, 'locked');
            mkdirSync(folder);
            writeFileSync(join(folder, 'file.txt'), 'x');
            git(path, 'add', 'locked');
            git(path, 'commit', '-qm', 'A folder');
            chmodSync(folder, 0o555);
            removeThroughGit(h.config);
            try {
                expect(await remove(path, { chatDisposition: disposition, deleteBranch: true })).toMatchObject({
                    ok: false,
                    error: { code: 'conflict' },
                });
                expect([chatOf(chat.id).archivedAt, h.run(chat.orchestratorRunId!).status, hasBranch(branch!)]).toEqual(
                    [undefined, 'succeeded', true]
                );
            } finally {
                chmodSync(folder, 0o755);
            }
        }
    );

    describe('a chat that started a workflow', () => {
        /** A live workflow of the chat with one worker that is still working, as a run in the middle of a call leaves it. */
        const workflowOf = (h: Harness, project: Project, chat: Chat) => {
            h.store.tx(() => {
                saveWorkflowRun(
                    h.store,
                    {
                        id: 'wfr_1',
                        projectId: project.id,
                        originChatId: chat.id,
                        name: 'review-change',
                        description: 'Review',
                        phases: [],
                        sourceHash: 'ab'.repeat(32),
                        state: 'running',
                        limits: {
                            maxConcurrentAgents: 8,
                            maxAgentCalls: 100,
                            runTimeoutMs: 1000,
                            callTimeoutMs: 1000,
                            maxRecoveries: 3,
                        },
                        folder: '/work',
                        recoveries: 0,
                        notice: 'pending',
                        createdAt: Date.now(),
                    },
                    'return null;'
                );
                saveWorkflowCall(h.store, 'wfr_1', {
                    index: 0,
                    key: 'k',
                    prompt: 'p',
                    options: { onRestart: 'rerun' },
                    state: 'running',
                    attempts: 1,
                    chats: [],
                    createdAt: Date.now(),
                });
            });

            const worker = createChat(h.store, {
                projectId: project.id,
                title: 'worker',
                parentChatId: chat.id,
                workflowRunId: 'wfr_1',
                workflowCall: 0,
            });

            upsertRun(h.store.db, {
                id: 'run_worker',
                projectId: project.id,
                rootRunId: 'run_worker',
                chatId: worker.id,
                role: 'orchestrator',
                name: 'Worker',
                summary: '',
                status: 'running',
                engine: 'fake',
                createdAt: Date.now(),
            });

            return worker;
        };

        test.each(['archive', 'delete'] as const)(
            '%s stops its workflow and its worker, and removes the worktree',
            async disposition => {
                const { h, project, start, remove, chatOf } = await setup();
                const chat = await start();
                const { path } = chat.workspace!;

                const worker = workflowOf(h, project, chat);

                expect(await remove(path, { chatDisposition: disposition })).toMatchObject({ ok: true });
                expect(existsSync(path)).toBe(false);

                if (disposition === 'archive') {
                    expect(h.run('run_worker').status).toBe('cancelled');
                    expect(getWorkflowRun(h.store.db, 'wfr_1')).toMatchObject({ state: 'cancelled' });
                    expect(chatOf(chat.id).archivedAt).toBeDefined();
                } else {
                    expect(getWorkflowRun(h.store.db, 'wfr_1')).toBeUndefined();
                    expect(getChat(h.store.db, worker.id)).toBeUndefined();
                    expect(getChat(h.store.db, chat.id)).toBeUndefined();
                }
            }
        );

        test('is refused with the workflow still running while a thread that is not a worker is working', async () => {
            const { h, project, start, remove } = await setup();
            const chat = await start();
            const { path } = chat.workspace!;
            const thread = createChat(h.store, { projectId: project.id, title: 'Reader', parentChatId: chat.id });

            workflowOf(h, project, chat);
            upsertRun(h.store.db, {
                id: 'run_reader',
                projectId: project.id,
                rootRunId: 'run_reader',
                chatId: thread.id,
                role: 'orchestrator',
                name: 'Reader',
                summary: '',
                status: 'running',
                engine: 'fake',
                createdAt: Date.now(),
            });

            expect(await remove(path, { chatDisposition: 'archive' })).toMatchObject({
                ok: false,
                error: { code: 'conflict' },
            });
            expect(existsSync(path)).toBe(true);
            expect(getWorkflowRun(h.store.db, 'wfr_1')).toMatchObject({ state: 'running' });
            expect(h.run('run_worker').status).toBe('running');
        });
    });

    test('delete includes archived-only linked chats', async () => {
        const { h, store, start, remove } = await setup();
        const chat = await start();
        h.ok('chat.setArchived', { chatId: chat.id, archived: true });
        expect(await remove(chat.workspace!.path, { chatDisposition: 'delete' })).toMatchObject({ ok: true });
        expect(getChat(store.db, chat.id)).toBeUndefined();
    });

    test('blocks restore, delete, new attachments and turns while Git is removing an explicitly disposed tree', async () => {
        if (process.platform === 'win32') return;
        const activeParent = latch();
        const script: Script = async function* ({ number, signal }) {
            yield { type: 'session', sessionId: `s${number}` };
            if (number > 1) await activeParent.wait(signal);
            yield { type: 'done', result: 'Done' };
        };
        const { h, root, project, start, remove, chatOf, runOf } = await setup({ script });
        const chat = await start();
        const path = chat.workspace!.path;
        h.ok('chat.setArchived', { chatId: chat.id, archived: true });
        const before = chatOf(chat.id);
        const { chat: parent } = h.ok('chat.create', { projectId: project.id }) as { chat: Chat };
        h.ok('chat.send', { chatId: parent.id, text: 'Parent in main checkout' });
        const bin = join(root, 'bin');
        mkdirSync(bin);
        // Pause only the real Git mutation, not the preflight reads. All other Git calls pass through.
        writeFileSync(
            join(bin, 'git'),
            [
                '#!/bin/sh',
                'if [ "$3" = worktree ] && [ "$4" = remove ]; then',
                '  touch "$REMOVAL_TEST_GATE/ready"',
                '  while [ ! -f "$REMOVAL_TEST_GATE/go" ]; do sleep 0.02; done',
                'fi',
                'exec "$REMOVAL_TEST_GIT" "$@"',
            ].join('\n'),
            { mode: 0o755 }
        );
        const environment = { ...process.env };
        process.env.REMOVAL_TEST_GIT = REAL_GIT;
        process.env.REMOVAL_TEST_GATE = bin;
        process.env.PATH = `${bin}:${environment.PATH}`;

        const removing = remove(path, { chatDisposition: 'archive' });
        try {
            await waitFor(() => existsSync(join(bin, 'ready')), 'Git removal to start');
            await waitFor(() => runOf(parent.id).status === 'running', 'the other parent to run');
            await expect(
                h.daemon.services.threads.spawn(runOf(parent.id), { prompt: 'Work in removed tree', cwd: path })
            ).rejects.toThrow('The worktree is being removed');
            expect(h.send('chat.setArchived', { chatId: chat.id, archived: false })).toMatchObject({
                ok: false,
                error: { code: 'conflict' },
            });
            expect(h.send('chat.delete', { chatId: chat.id })).toMatchObject({
                ok: false,
                error: { code: 'conflict' },
            });
            expect(h.send('chat.send', { chatId: chat.id, text: 'Start again' })).toMatchObject({
                ok: false,
                error: { code: 'conflict' },
            });
            expect(
                await h.sendAsync('chat.create', { projectId: project.id, workspace: { mode: 'existing', path } })
            ).toMatchObject({ ok: false, error: { code: 'conflict' } });
        } finally {
            writeFileSync(join(bin, 'go'), '');
            await removing;
            process.env.PATH = environment.PATH;
            delete process.env.REMOVAL_TEST_GIT;
            delete process.env.REMOVAL_TEST_GATE;
            activeParent.release();
        }
        expect(await removing).toMatchObject({ ok: true });
        expect([chatOf(chat.id), existsSync(path)]).toEqual([before, false]);
    });

    test('finishes a forgotten worktree deletion without touching remaining files or the branch', async () => {
        const { store, project, repo, start, remove, hasBranch } = await setup();
        const root = await start();
        const path = root.workspace!.path;
        const thread = createChat(store, {
            projectId: project.id,
            parentChatId: root.id,
            workspaceId: root.workspace!.id,
        });
        git(repo, 'worktree', 'remove', '--force', path);
        mkdirSync(path, { recursive: true });
        writeFileSync(join(path, 'remaining.txt'), 'keep');
        const result = await remove(path, {
            forgetMissing: true,
            chatDisposition: 'delete',
            expectedChatIds: [root.id, thread.id],
        });
        expect(result).toMatchObject({ ok: true, data: { branchDeleted: false } });
        expect([
            getChat(store.db, root.id),
            getChat(store.db, thread.id),
            readFileSync(join(path, 'remaining.txt'), 'utf8'),
            hasBranch(root.workspace!.branch!),
        ]).toEqual([undefined, undefined, 'keep', true]);
    });

    test('refuses forgotten worktree recovery when the confirmed chats changed or Git still lists it', async () => {
        const { store, project, repo, start, remove } = await setup();
        const root = await start();
        const path = root.workspace!.path;
        const thread = createChat(store, {
            projectId: project.id,
            parentChatId: root.id,
            workspaceId: root.workspace!.id,
        });
        expect(
            await remove(path, {
                forgetMissing: true,
                chatDisposition: 'delete',
                expectedChatIds: [root.id, thread.id],
            })
        ).toMatchObject({ ok: false, error: { code: 'conflict' } });
        git(repo, 'worktree', 'remove', '--force', path);
        expect(
            await remove(path, { forgetMissing: true, chatDisposition: 'delete', expectedChatIds: [root.id] })
        ).toMatchObject({ ok: false, error: { code: 'conflict' } });
        expect([getChat(store.db, root.id)?.id, getChat(store.db, thread.id)?.id]).toEqual([root.id, thread.id]);
    });

    test('refuses stale preview IDs, including descendants, without disposing of any chat', async () => {
        const { store, project, found, make, remove, chatOf } = await setup();
        const path = found('stale-preview');
        const original = await make({ mode: 'existing', path });
        const late = createChat(store, { projectId: project.id, parentChatId: original.id });
        expect(await remove(path, { chatDisposition: 'delete', expectedChatIds: [original.id] })).toMatchObject({
            ok: false,
            error: { code: 'conflict' },
        });
        expect([chatOf(original.id), chatOf(late.id)].map(chat => chat.id)).toEqual([original.id, late.id]);
        expect(existsSync(path)).toBe(true);
    });

    test('refuses a worktree shared with a different project even if its chat is archived', async () => {
        const { h, root, repo, project, start, remove, chatOf, worktrees } = await setup();
        const first = await start();
        const path = first.workspace!.path;
        const secondFolder = join(root, 'second-project-folder');
        mkdirSync(secondFolder);
        const { project: other } = h.ok('project.add', { name: 'Other', folders: [repo, secondFolder] }) as {
            project: Project;
        };
        const { chat } = (await h.okAsync('chat.create', {
            projectId: other.id,
            workspace: { mode: 'existing', path },
        })) as {
            chat: Chat;
        };
        h.ok('chat.setArchived', { chatId: chat.id, archived: true });
        expect(other.id).not.toBe(project.id);
        const listed = (await worktrees())[0]!.worktrees.find(row => row.workspaceId === first.workspace!.id)!;
        expect(listed.blocked).toBe('other-space');
        expect(listed.chats.map(link => link.id)).toEqual([first.id]);
        expect(await remove(path, { chatDisposition: 'delete', expectedChatIds: [first.id] })).toMatchObject({
            ok: false,
            error: { code: 'conflict' },
        });
        expect(await h.sendAsync('chat.delete', { chatId: first.id, removeWorkspace: true })).toMatchObject({
            ok: false,
            error: { code: 'conflict' },
        });
        expect([chatOf(first.id).archivedAt, chatOf(chat.id).archivedAt, existsSync(path)]).toEqual([
            undefined,
            expect.any(Number),
            true,
        ]);
    });

    test('marks nested workspaces with archived chats as other-space without exposing their chats', async () => {
        const { h, store, project, root, repo, start, worktrees, remove } = await setup();
        const first = await start();
        const path = first.workspace!.path;
        const secondFolder = join(root, 'nested-space');
        mkdirSync(secondFolder);
        const { project: other } = h.ok('project.add', { name: 'Other', folders: [repo, secondFolder] }) as {
            project: Project;
        };
        const nestedPath = join(path, 'nested');
        mkdirSync(nestedPath);
        insertWorkspace(store.db, {
            id: 'nested-workspace',
            projectId: other.id,
            folderId: other.folders[0]!.id,
            path: nestedPath,
            managed: false,
            ready: true,
            createdAt: Date.now(),
        });
        const foreignChat = createChat(store, { projectId: other.id, workspaceId: 'nested-workspace' });
        h.ok('chat.setArchived', { chatId: foreignChat.id, archived: true });
        const listed = (await worktrees())[0]!.worktrees.find(row => row.workspaceId === first.workspace!.id)!;
        expect(listed.blocked).toBe('other-space');
        expect(listed.chats.map(link => link.id)).toEqual([first.id]);
        expect(await remove(path, { chatDisposition: 'archive', expectedChatIds: [first.id] })).toMatchObject({
            ok: false,
            error: { code: 'conflict' },
        });
        expect(existsSync(path)).toBe(true);
        expect(first.projectId).toBe(project.id);
    });

    test.each(['', 'nested'] as const)(
        'refuses an active explicit-cwd thread in a worktree with no linked chat (%s)',
        async subdir => {
            const gate = latch();
            const script: Script = async function* ({ number, signal }) {
                yield { type: 'session', sessionId: `s${number}` };
                await gate.wait(signal);
                yield { type: 'done', result: 'Done' };
            };
            const { h, project, found, runOf, remove, engine, worktrees } = await setup({ script });
            const path = found('explicit-cwd');
            const cwd = join(path, subdir);
            if (subdir) mkdirSync(cwd);
            const { chat } = h.ok('chat.create', { projectId: project.id }) as { chat: Chat };
            h.ok('chat.send', { chatId: chat.id, text: 'Parent' });
            try {
                await waitFor(() => runOf(chat.id).status === 'running', 'the parent to run');
                const thread = await h.daemon.services.threads.spawn(runOf(chat.id), { prompt: 'Work here', cwd });
                await waitFor(
                    () => engine.turns.some(turn => turn.cwd === cwd) && runOf(thread.threadId).status === 'running',
                    'the thread to run in the external worktree'
                );
                expect(
                    (await worktrees())[0]!.worktrees.find(
                        row => !row.missing && realpathSync(row.path) === realpathSync(path)
                    )?.active
                ).toBe(true);
                expect(await remove(path, { tidy: true })).toMatchObject({ ok: false, error: { code: 'conflict' } });
                expect(await remove(path, { chatDisposition: 'delete', expectedChatIds: [] })).toMatchObject({
                    ok: false,
                    error: { code: 'conflict' },
                });
                expect([existsSync(path), runOf(thread.threadId).status]).toEqual([true, 'running']);
            } finally {
                gate.release();
            }
        }
    );

    test('a chat attached after disposition starts is not silently archived or deleted', async () => {
        const { store, found, make, remove, chatOf } = await setup();
        const path = found('contested-disposition');
        const original = await make({ mode: 'existing', path });
        const gate = latch();
        const holding = exclusive(store, pathKey(original.workspace!.path), undefined, () => gate.wait());
        const removing = remove(path, { chatDisposition: 'delete' });
        const late = await make({ mode: 'existing', path });
        gate.release();
        await holding;
        expect(await removing).toMatchObject({ ok: false, error: { code: 'conflict' } });
        expect([chatOf(original.id).archivedAt, chatOf(late.id).archivedAt, existsSync(path)]).toEqual([
            undefined,
            undefined,
            true,
        ]);
    });
});

describe('tidy removal', () => {
    test('removes only a merged clean unused tree and keeps archived history', async () => {
        const { h, found, make, remove, chatOf, hasBranch } = await setup();
        const path = found('tidy');
        const chat = await make({ mode: 'existing', path });
        h.ok('chat.setArchived', { chatId: chat.id, archived: true });
        const before = chatOf(chat.id);
        expect(await remove(path, { tidy: true, deleteBranch: true })).toMatchObject({
            ok: true,
            data: { branchDeleted: true },
        });
        expect([existsSync(path), hasBranch('tidy'), chatOf(chat.id)]).toEqual([false, false, before]);
    });

    test('takes a branch that is merged into the comparison branch chosen for it', async () => {
        const { h, repo, project, found, make, remove, hasBranch } = await setup();
        const path = found('tidy-next');
        const chat = await make({ mode: 'existing', path });
        h.ok('chat.setArchived', { chatId: chat.id, archived: true });
        writeFileSync(join(path, 'work.txt'), 'Work');
        git(path, 'add', 'work.txt');
        git(path, 'commit', '-q', '-m', 'Work');
        git(repo, 'branch', 'next', 'tidy-next');
        expect((await remove(path, { tidy: true, deleteBranch: true })).ok).toBe(false);

        h.ok('workspace.setComparisonBase', {
            projectId: project.id,
            workspaceId: chat.workspace!.id,
            baseBranch: 'next',
        });
        expect((await remove(path, { tidy: true, deleteBranch: true })).ok).toBe(true);
        expect([existsSync(path), hasBranch('tidy-next')]).toEqual([false, false]);
    });

    test("keeps the folder's own base branch when it is compared with another one that has its work", async () => {
        const { h, repo, project, found, make, remove, hasBranch } = await setup();
        const path = found('develop');
        const chat = await make({ mode: 'existing', path });
        h.ok('chat.setArchived', { chatId: chat.id, archived: true });
        h.ok('project.updateFolder', {
            projectId: project.id,
            folderId: project.folders[0]!.id,
            settings: { baseBranch: 'develop' },
        });
        h.ok('workspace.setComparisonBase', {
            projectId: project.id,
            workspaceId: chat.workspace!.id,
            baseBranch: git(repo, 'branch', '--show-current'),
        });

        expect(await remove(path, { tidy: true, deleteBranch: true })).toMatchObject({
            ok: false,
            error: { message: 'The base branch cannot be deleted by Tidy up' },
        });
        expect([existsSync(path), hasBranch('develop')]).toEqual([true, true]);
        const response = await h.fetch(`/v1/projects/${project.id}/worktrees`);
        const [group] = (await response.json()) as { worktrees: { path: string; base?: string }[] }[];
        expect(group!.worktrees.find(row => row.path === path)?.base).toBe('develop');
    });

    test('archives idle linked chats and their descendants after guarded tidy removal', async () => {
        const { h, store, project, found, make, remove, chatOf } = await setup();
        const path = found('tidy-idle');
        const chat = await make({ mode: 'existing', path });
        const thread = createChat(store, { projectId: project.id, parentChatId: chat.id });
        const archived = await make({ mode: 'existing', path });
        h.ok('chat.setArchived', { chatId: archived.id, archived: true });
        const timestamp = chatOf(archived.id).archivedAt;
        const fields = {
            tidy: true,
            chatDisposition: 'archive' as const,
            expectedChatIds: [chat.id, thread.id, archived.id],
        };
        expect(await remove(path, { ...fields, expectedChatIds: [chat.id] })).toMatchObject({
            ok: false,
            error: { code: 'conflict' },
        });
        expect(existsSync(path)).toBe(true);
        expect(await remove(path, fields)).toMatchObject({ ok: true });
        expect([chatOf(chat.id).archivedAt, chatOf(thread.id).archivedAt, chatOf(archived.id).archivedAt]).toEqual([
            expect.any(Number),
            expect.any(Number),
            timestamp,
        ]);
        expect(existsSync(path)).toBe(false);
    });

    test('tidy with archiving still refuses dirty or unmerged worktrees', async () => {
        const { found, make, remove, chatOf } = await setup();
        const path = found('tidy-archive-risk');
        const chat = await make({ mode: 'existing', path });
        const fields = { tidy: true, chatDisposition: 'archive' as const, expectedChatIds: [chat.id] };
        writeFileSync(join(path, 'unsaved.txt'), 'unsaved');
        expect(await remove(path, fields)).toMatchObject({ ok: false, error: { code: 'conflict' } });
        rmSync(join(path, 'unsaved.txt'));
        commit(path);
        expect(await remove(path, fields)).toMatchObject({ ok: false, error: { code: 'conflict' } });
        expect([existsSync(path), chatOf(chat.id).archivedAt]).toEqual([true, undefined]);
    });

    test('tidy with archiving refuses a running descendant in another place', async () => {
        const gate = latch();
        const script: Script = async function* ({ number, signal }) {
            yield { type: 'session', sessionId: `s${number}` };
            await gate.wait(signal);
            yield { type: 'done', result: 'Done' };
        };
        const { h, store, project, found, make, runOf, remove, chatOf } = await setup({ script });
        const path = found('tidy-active');
        const chat = await make({ mode: 'existing', path });
        const thread = createChat(store, { projectId: project.id, parentChatId: chat.id });
        h.ok('chat.send', { chatId: thread.id, text: 'Working' });
        try {
            await waitFor(() => runOf(thread.id).status === 'running', 'the descendant to run');
            expect(
                await remove(path, { tidy: true, chatDisposition: 'archive', expectedChatIds: [chat.id, thread.id] })
            ).toMatchObject({ ok: false, error: { code: 'conflict' } });
            expect([existsSync(path), chatOf(chat.id).archivedAt, chatOf(thread.id).archivedAt]).toEqual([
                true,
                undefined,
                undefined,
            ]);
        } finally {
            gate.release();
        }
    });

    test('uses the folder base for a deleted recorded base only when the work is merged', async () => {
        const { store, found, make, remove, worktrees, chatOf, hasBranch } = await setup();
        const merged = found('fallback-merged');
        const mergedChat = await make({ mode: 'existing', path: merged });
        store.db.query('UPDATE workspaces SET base = ? WHERE id = ?').run('deleted-parent', mergedChat.workspace!.id);
        const unmerged = found('fallback-unmerged');
        const unmergedChat = await make({ mode: 'existing', path: unmerged });
        store.db.query('UPDATE workspaces SET base = ? WHERE id = ?').run('deleted-parent', unmergedChat.workspace!.id);
        commit(unmerged);
        const listed = (await worktrees())[0]!.worktrees;
        expect(listed.find(row => row.workspaceId === mergedChat.workspace!.id)).toMatchObject({
            base: 'main',
            merged: true,
        });
        expect(listed.find(row => row.workspaceId === unmergedChat.workspace!.id)).toMatchObject({
            base: 'main',
            merged: false,
        });
        expect(
            await remove(unmerged, { tidy: true, chatDisposition: 'archive', expectedChatIds: [unmergedChat.id] })
        ).toMatchObject({ ok: false, error: { code: 'conflict' } });
        expect([existsSync(unmerged), chatOf(unmergedChat.id).archivedAt]).toEqual([true, undefined]);
        expect(
            await remove(merged, {
                tidy: true,
                deleteBranch: true,
                chatDisposition: 'archive',
                expectedChatIds: [mergedChat.id],
            })
        ).toMatchObject({ ok: true, data: { branchDeleted: true } });
        expect([existsSync(merged), hasBranch('fallback-merged'), chatOf(mergedChat.id).archivedAt]).toEqual([
            false,
            false,
            expect.any(Number),
        ]);
    });

    test('does not substitute a merged folder base when the recorded base still exists but is behind', async () => {
        const { store, repo, found, make, remove, worktrees } = await setup();
        git(repo, 'branch', 'older-base');
        commit(repo, 'new-main.txt', 'New on main');
        const path = found('recorded-behind');
        const chat = await make({ mode: 'existing', path });
        store.db.query('UPDATE workspaces SET base = ? WHERE id = ?').run('older-base', chat.workspace!.id);
        expect((await worktrees())[0]!.worktrees.find(row => row.workspaceId === chat.workspace!.id)).toMatchObject({
            base: 'older-base',
            merged: false,
        });
        expect(
            await remove(path, { tidy: true, chatDisposition: 'archive', expectedChatIds: [chat.id] })
        ).toMatchObject({ ok: false, error: { code: 'conflict' } });
        expect(existsSync(path)).toBe(true);
    });

    test('keeps the branch if the recorded base reappears while the worktree is removed', async () => {
        if (process.platform === 'win32') return;
        const { h, store, root, repo, found, make, remove, hasBranch } = await setup();
        const path = found('fallback-race');
        const chat = await make({ mode: 'existing', path });
        h.ok('chat.setArchived', { chatId: chat.id, archived: true });
        store.db.query('UPDATE workspaces SET base = ? WHERE id = ?').run('deleted-parent', chat.workspace!.id);
        const bin = join(root, 'tidy-gate');
        mkdirSync(bin);
        writeFileSync(
            join(bin, 'git'),
            [
                '#!/bin/sh',
                'if [ "$1" = -c ] && [ "$2" = core.longpaths=true ] && [ "$3" = worktree ] && [ "$4" = remove ]; then',
                '  "$REMOVAL_TEST_GIT" "$@"',
                '  result=$?',
                '  touch "$REMOVAL_TEST_GATE/ready"',
                '  while [ ! -f "$REMOVAL_TEST_GATE/go" ]; do sleep 0.02; done',
                '  exit "$result"',
                'fi',
                'exec "$REMOVAL_TEST_GIT" "$@"',
            ].join('\n'),
            { mode: 0o755 }
        );
        const previousPath = process.env.PATH;
        process.env.REMOVAL_TEST_GIT = REAL_GIT;
        process.env.REMOVAL_TEST_GATE = bin;
        process.env.PATH = `${bin}:${previousPath}`;
        const removing = remove(path, { tidy: true, deleteBranch: true });
        try {
            await waitFor(() => existsSync(join(bin, 'ready')), 'worktree removal to reach the gate');
            git(repo, 'branch', 'deleted-parent');
        } finally {
            writeFileSync(join(bin, 'go'), '');
            await removing;
            process.env.PATH = previousPath;
            delete process.env.REMOVAL_TEST_GIT;
            delete process.env.REMOVAL_TEST_GATE;
        }
        expect(await removing).toMatchObject({
            ok: false,
            error: {
                code: 'conflict',
                message: 'The worktree was removed, but the branch or base changed. The branch was kept',
            },
        });
        expect([existsSync(path), hasBranch('fallback-race')]).toEqual([false, true]);
    });

    test('rechecks merged state after a change to the branch', async () => {
        const { found, remove, hasBranch } = await setup();
        const path = found('not-merged');
        commit(path);
        expect(await remove(path, { tidy: true, deleteBranch: true })).toMatchObject({
            ok: false,
            error: { code: 'conflict' },
        });
        expect([existsSync(path), hasBranch('not-merged')]).toEqual([true, true]);
    });

    test('protects a base branch and rechecks current base settings', async () => {
        const { h, project, folder, repo, found, remove, hasBranch } = await setup();
        const path = found('selected-base');
        h.ok('project.updateFolder', {
            projectId: project.id,
            folderId: folder.id,
            settings: { baseBranch: 'selected-base' },
        });
        expect(await remove(path, { tidy: true, deleteBranch: true })).toMatchObject({
            ok: false,
            error: { code: 'conflict' },
        });
        expect([existsSync(path), hasBranch('selected-base')]).toEqual([true, true]);
        git(repo, 'branch', 'different-base');
        commit(path);
        h.ok('project.updateFolder', {
            projectId: project.id,
            folderId: folder.id,
            settings: { baseBranch: 'different-base' },
        });
        expect(await remove(path, { tidy: true })).toMatchObject({ ok: false, error: { code: 'conflict' } });
        expect([existsSync(path), hasBranch('selected-base')]).toEqual([true, true]);
    });

    test('refuses a newly used tree after waiting for Git', async () => {
        const { h, store, project, found, make, remove } = await setup();
        const path = found('tidy-contested');
        const { workspace } = h.ok('workspace.open', { projectId: project.id, path }) as { workspace: ChatWorkspace };
        const gate = latch();
        const holding = exclusive(store, pathKey(workspace.path), undefined, () => gate.wait());
        const removing = remove(path, { tidy: true });
        const chat = await make({ mode: 'existing', path });
        gate.release();
        await holding;
        expect(await removing).toMatchObject({ ok: false, error: { code: 'conflict' } });
        expect([existsSync(path), getChat(store.db, chat.id)?.archivedAt]).toEqual([true, undefined]);
    });

    test('refuses discard, chat deletion, unconfirmed archiving, dirty, locked, missing and in-use worktrees', async () => {
        const { repo, found, make, remove } = await setup();
        const path = found('tidy-invalid');
        expect(await remove(path, { tidy: true, discard: true })).toMatchObject({
            ok: false,
            error: { code: 'invalid' },
        });
        expect(await remove(path, { tidy: true, chatDisposition: 'archive' })).toMatchObject({
            ok: false,
            error: { code: 'invalid' },
        });
        expect(await remove(path, { tidy: true, chatDisposition: 'delete', expectedChatIds: [] })).toMatchObject({
            ok: false,
            error: { code: 'invalid' },
        });
        writeFileSync(join(path, 'unsaved.txt'), 'work');
        expect(await remove(path, { tidy: true })).toMatchObject({ ok: false, error: { code: 'conflict' } });
        rmSync(join(path, 'unsaved.txt'));
        git(repo, 'worktree', 'lock', path);
        expect(await remove(path, { tidy: true })).toMatchObject({ ok: false, error: { code: 'conflict' } });
        git(repo, 'worktree', 'unlock', path);
        await make({ mode: 'existing', path });
        expect(await remove(path, { tidy: true })).toMatchObject({ ok: false, error: { code: 'conflict' } });
        const missing = found('tidy-missing');
        rmSync(missing, { recursive: true });
        expect(await remove(missing, { tidy: true })).toMatchObject({ ok: false, error: { code: 'conflict' } });
        expect(existsSync(path)).toBe(true);
    });
});

describe('automatic worktree cleanup', () => {
    const twelveHours = 12 * 60 * 60_000;

    test('removes a merged archived worktree and its branch only after twelve idle hours and recreates it on the next turn', async () => {
        const { h, repo, start, send, chatOf, hasBranch } = await setup();
        const chat = await start();
        const { path, branch } = chat.workspace!;
        const tip = commit(path);
        git(repo, 'merge', '--ff-only', branch!);
        h.ok('chat.setArchived', { chatId: chat.id, archived: true });
        const archivedAt = chatOf(chat.id).archivedAt!;
        let now = archivedAt + twelveHours - 1;
        const cleanup = new WorktreeCleanup(h.daemon.services, { now: () => now });
        await cleanup.sweep();
        expect(existsSync(path)).toBe(true);
        now++;
        await cleanup.sweep();
        expect([
            existsSync(path),
            hasBranch(branch!),
            chatOf(chat.id).archivedAt,
            chatOf(chat.id).workspace?.ready,
        ]).toEqual([false, false, archivedAt, false]);
        h.ok('chat.setArchived', { chatId: chat.id, archived: false });
        await send(chat, 'Resume');
        expect([existsSync(path), git(path, 'rev-parse', 'HEAD'), chatOf(chat.id).workspace?.ready]).toEqual([
            true,
            tip,
            true,
        ]);
    });

    test('persists worktree cleanup delay over HTTP and honors off and 1h delays', async () => {
        const { h, repo, start, chatOf, hasBranch } = await setup();
        expect(await (await h.fetch('/v1/worktree-cleanup')).json()).toEqual({ delay: '12h' });
        expect(
            (
                await h.fetch('/v1/worktree-cleanup', {
                    method: 'POST',
                    body: JSON.stringify({ delay: '2h' }),
                })
            ).status
        ).toBe(400);

        const chat = await start();
        const { path, branch } = chat.workspace!;
        commit(path);
        git(repo, 'merge', '--ff-only', branch!);
        h.ok('chat.setArchived', { chatId: chat.id, archived: true });
        const archivedAt = chatOf(chat.id).archivedAt!;

        expect(
            await (
                await h.fetch('/v1/worktree-cleanup', {
                    method: 'POST',
                    body: JSON.stringify({ delay: 'off' }),
                })
            ).json()
        ).toEqual({ delay: 'off' });

        const cleanupOff = new WorktreeCleanup(h.daemon.services, { now: () => archivedAt + 30 * 24 * 60 * 60_000 });
        await cleanupOff.sweep();
        expect([existsSync(path), hasBranch(branch!)]).toEqual([true, true]);

        expect(
            await (
                await h.fetch('/v1/worktree-cleanup', {
                    method: 'POST',
                    body: JSON.stringify({ delay: '1h' }),
                })
            ).json()
        ).toEqual({ delay: '1h' });

        let now = archivedAt + 60 * 60_000 - 1;
        const cleanup1h = new WorktreeCleanup(h.daemon.services, { now: () => now });
        await cleanup1h.sweep();
        expect(existsSync(path)).toBe(true);
        now++;
        await cleanup1h.sweep();
        expect([existsSync(path), hasBranch(branch!)]).toEqual([false, false]);
    });

    test('reclaims squash-merged and standalone worktrees, and leaves worktrees with open PRs untouched', async () => {
        const { h, repo, project, folder, start, chatOf, hasBranch } = await setup();

        // Squash-merged chat worktree (not a strict git ancestor of main, but identical tree / cherry-pick equivalent).
        const squashChat = await start();
        const squashPath = squashChat.workspace!.path;
        const squashBranch = squashChat.workspace!.branch!;
        writeFileSync(join(squashPath, 'feature.txt'), 'squashed change\n');
        git(squashPath, 'add', 'feature.txt');
        git(squashPath, 'commit', '-m', 'Feature work');
        git(repo, 'merge', '--squash', squashBranch);
        git(repo, 'commit', '-m', 'Squash merge feature');
        h.ok('chat.setArchived', { chatId: squashChat.id, archived: true });

        // Standalone (+ New worktree) with no chats and integrated branch.
        const created = (await h.okAsync('workspace.create', {
            projectId: project.id,
            folderId: folder.id,
            branchName: 'standalone-idle',
        })) as { path: string; branch: string };
        const standalonePath = created.path;
        const standaloneBranch = created.branch;

        // Open PR blocks automatic cleanup even when the branch has no commits ahead of base.
        const prChat = await start();
        const prPath = prChat.workspace!.path;
        const prBranch = prChat.workspace!.branch!;
        h.ok('chat.setArchived', { chatId: prChat.id, archived: true });

        const originalRead = h.daemon.services.pullRequests.read.bind(h.daemon.services.pullRequests);
        h.daemon.services.pullRequests.read = async place => {
            if (place.workspace?.branch === prBranch) {
                return {
                    isRepository: true,
                    access: 'ready',
                    pullRequest: {
                        number: 77,
                        title: 'Open PR',
                        url: 'https://github.com/o/r/pull/77',
                        state: 'open',
                        head: prBranch,
                        base: 'main',
                        headCommit: git(prPath, 'rev-parse', 'HEAD'),
                        updatedAt: Date.now(),
                        checks: { state: 'none', total: 0, passing: 0, failing: 0, pending: 0, skipped: 0 },
                    },
                };
            }
            return originalRead(place);
        };

        const cleanup = new WorktreeCleanup(h.daemon.services, { now: () => Date.now() + twelveHours + 1000 });
        await cleanup.sweep();

        expect([existsSync(squashPath), hasBranch(squashBranch), chatOf(squashChat.id).workspace?.ready]).toEqual([
            false,
            false,
            false,
        ]);
        expect([existsSync(standalonePath), hasBranch(standaloneBranch)]).toEqual([false, false]);
        expect([existsSync(prPath), hasBranch(prBranch)]).toEqual([true, true]);
    });

    test('deletes the matching origin branch during automatic cleanup only when Source Control Sync is enabled', async () => {
        const { h, repo, start, hasBranch } = await setup();
        const remote = mkdtempSync(join(tmpdir(), 'clowdy-cleanup-origin-'));
        try {
            git(remote, 'init', '--bare');
            git(repo, 'remote', 'add', 'origin', remote);
            git(repo, 'push', '-u', 'origin', 'main');

            // Sync OFF: local worktree + local branch go, origin branch stays.
            await h.fetch('/v1/git-auto-sync', { method: 'POST', body: JSON.stringify({ enabled: false }) });
            const chatOff = await start();
            const branchOff = chatOff.workspace!.branch!;
            commit(chatOff.workspace!.path);
            git(chatOff.workspace!.path, 'push', '-u', 'origin', branchOff);
            git(repo, 'merge', '--ff-only', branchOff);
            git(repo, 'push', 'origin', 'main');
            h.ok('chat.setArchived', { chatId: chatOff.id, archived: true });

            const cleanup = new WorktreeCleanup(h.daemon.services, { now: () => Date.now() + twelveHours + 1000 });
            await cleanup.sweep();
            expect([existsSync(chatOff.workspace!.path), hasBranch(branchOff)]).toEqual([false, false]);
            expect(git(remote, 'branch', '--list', branchOff)).toContain(branchOff);

            // Sync ON: local worktree + local branch + origin branch all go.
            await h.fetch('/v1/git-auto-sync', { method: 'POST', body: JSON.stringify({ enabled: true }) });
            const chatOn = await start();
            const branchOn = chatOn.workspace!.branch!;
            writeFileSync(join(chatOn.workspace!.path, 'sync-on.txt'), 'synced\n');
            git(chatOn.workspace!.path, 'add', 'sync-on.txt');
            git(chatOn.workspace!.path, 'commit', '-m', 'Sync on work');
            git(chatOn.workspace!.path, 'push', '-u', 'origin', branchOn);
            git(repo, 'merge', '--ff-only', branchOn);
            git(repo, 'push', 'origin', 'main');
            h.ok('chat.setArchived', { chatId: chatOn.id, archived: true });

            await cleanup.sweep();
            expect([existsSync(chatOn.workspace!.path), hasBranch(branchOn)]).toEqual([false, false]);
            expect(git(remote, 'branch', '--list', branchOn)).toBe('');
        } finally {
            rmSync(remote, { recursive: true, force: true });
        }
    });

    test('review regressions: keeps unmerged remote branch, fails closed when PR state is unknown, and honors mid-sweep setting changes', async () => {
        const { h, repo, store, start, hasBranch } = await setup();
        const remote = mkdtempSync(join(tmpdir(), 'clowdy-cleanup-review-'));
        const otherClone = mkdtempSync(join(tmpdir(), 'clowdy-cleanup-other-'));
        try {
            git(remote, 'init', '--bare');
            git(repo, 'remote', 'add', 'origin', remote);
            git(repo, 'push', '-u', 'origin', 'main');
            await h.fetch('/v1/git-auto-sync', { method: 'POST', body: JSON.stringify({ enabled: true }) });

            // 1. Remote branch has an extra unmerged commit fetched from elsewhere -> local goes, remote branch stays.
            const remoteAheadChat = await start();
            const remoteAheadBranch = remoteAheadChat.workspace!.branch!;
            commit(remoteAheadChat.workspace!.path);
            git(remoteAheadChat.workspace!.path, 'push', '-u', 'origin', remoteAheadBranch);
            git(repo, 'merge', '--ff-only', remoteAheadBranch);
            git(repo, 'push', 'origin', 'main');
            git(otherClone, 'clone', '-b', remoteAheadBranch, remote, '.');
            git(otherClone, 'config', 'user.email', 'other@example.com');
            git(otherClone, 'config', 'user.name', 'Other');
            writeFileSync(join(otherClone, 'remote-only.txt'), 'unmerged remote work\n');
            git(otherClone, 'add', 'remote-only.txt');
            git(otherClone, 'commit', '-m', 'Remote-only commit');
            git(otherClone, 'push', 'origin', remoteAheadBranch);
            git(repo, 'fetch', 'origin');
            h.ok('chat.setArchived', { chatId: remoteAheadChat.id, archived: true });

            // 2. Branch on origin when pullRequests.read cannot establish PR state -> fail closed (nothing removed).
            const unknownPrChat = await start();
            const unknownPrBranch = unknownPrChat.workspace!.branch!;
            writeFileSync(join(unknownPrChat.workspace!.path, 'pr-check.txt'), 'integrated\n');
            git(unknownPrChat.workspace!.path, 'add', 'pr-check.txt');
            git(unknownPrChat.workspace!.path, 'commit', '-m', 'PR check');
            git(unknownPrChat.workspace!.path, 'push', '-u', 'origin', unknownPrBranch);
            git(repo, 'merge', '--ff-only', unknownPrBranch);
            git(repo, 'push', 'origin', 'main');
            h.ok('chat.setArchived', { chatId: unknownPrChat.id, archived: true });

            const originalRead = h.daemon.services.pullRequests.read.bind(h.daemon.services.pullRequests);
            h.daemon.services.pullRequests.read = async place => {
                if (place.workspace?.branch === unknownPrBranch) {
                    return { isRepository: true, access: 'not_signed_in' };
                }
                return originalRead(place);
            };

            const cleanup = new WorktreeCleanup(h.daemon.services, { now: () => Date.now() + twelveHours + 1000 });
            await cleanup.sweep();

            expect([existsSync(remoteAheadChat.workspace!.path), hasBranch(remoteAheadBranch)]).toEqual([false, false]);
            expect(git(remote, 'branch', '--list', remoteAheadBranch)).toContain(remoteAheadBranch);
            expect([existsSync(unknownPrChat.workspace!.path), hasBranch(unknownPrBranch)]).toEqual([true, true]);
            expect(git(remote, 'branch', '--list', unknownPrBranch)).toContain(unknownPrBranch);

            // 3. Turning cleanup Off while a sweep waits on the worktree lock stops removal of that worktree.
            const midSweepChat = await start();
            const { id, path, branch } = midSweepChat.workspace!;
            h.ok('chat.setArchived', { chatId: midSweepChat.id, archived: true });
            const gate = latch();
            const holding = exclusive(store, pathKey(path), undefined, () => gate.wait());
            const sweeping = cleanup.sweep();
            try {
                await waitFor(() => isBeingRemoved(store, id), 'cleanup to reach the worktree lock');
                await h.fetch('/v1/worktree-cleanup', { method: 'POST', body: JSON.stringify({ delay: 'off' }) });
            } finally {
                gate.release();
                await holding;
                await sweeping;
            }
            expect([existsSync(path), hasBranch(branch!)]).toEqual([true, true]);
        } finally {
            rmSync(remote, { recursive: true, force: true });
            rmSync(otherClone, { recursive: true, force: true });
        }
    });

    test.each([
        'dirty',
        'unmerged',
        'locked',
        'unarchived',
        'shared',
        'external',
        'different branch',
        'missing base',
    ] as const)('leaves %s worktrees and chat history untouched', async kind => {
        const { h, repo, store, start, make, found, chatOf } = await setup();
        const chat =
            kind === 'external' ? await make({ mode: 'existing', path: found('external-idle') }) : await start();
        const { path, branch } = chat.workspace!;
        if (kind === 'dirty') writeFileSync(join(path, 'unsaved.txt'), 'unsaved');
        if (kind === 'unmerged') commit(path);
        if (kind === 'locked') git(repo, 'worktree', 'lock', path);
        if (kind === 'different branch') git(path, 'switch', '-c', 'another-branch');
        if (kind === 'missing base') {
            commit(path);
            store.db.query('UPDATE workspaces SET base = ? WHERE id = ?').run('deleted-parent', chat.workspace!.id);
        }
        if (kind !== 'unarchived') h.ok('chat.setArchived', { chatId: chat.id, archived: true });
        const before = chatOf(chat.id);
        if (kind === 'shared') await make({ mode: 'existing', path });
        const cleanup = new WorktreeCleanup(h.daemon.services, { now: () => Date.now() + twelveHours });
        await cleanup.sweep();
        expect([existsSync(path), git(repo, 'branch', '--list', branch!).length > 0, chatOf(chat.id)]).toEqual([
            true,
            true,
            before,
        ]);
    });

    test('leaves an archived worktree with a running terminal until the terminal closes', async () => {
        const terminals = new TerminalService({
            shell: () => ({ file: '/bin/sh', args: [], name: 'sh' }),
            spawn: () => ({ pid: 1, write: () => undefined, resize: () => undefined, kill: () => undefined }),
        });
        const { h, project, folder, start, chatOf } = await setup({ terminals });
        const chat = await start();
        h.ok('chat.setArchived', { chatId: chat.id, archived: true });
        const before = chatOf(chat.id);
        const { path, id } = chat.workspace!;
        const response = await h.fetch('/v1/terminals', {
            method: 'POST',
            body: JSON.stringify({ projectId: project.id, folderId: folder.id, workspaceId: id, cols: 40, rows: 10 }),
        });
        expect(response.status).toBe(200);
        const terminal = (await response.json()) as { id: string };
        const cleanup = new WorktreeCleanup(h.daemon.services, { now: () => Date.now() + twelveHours });
        await cleanup.sweep();
        expect([existsSync(path), chatOf(chat.id)]).toEqual([true, before]);
        expect((await h.fetch(`/v1/terminals/${terminal.id}`, { method: 'DELETE' })).status).toBe(200);
        await cleanup.sweep();
        expect([existsSync(path), chatOf(chat.id).archivedAt]).toEqual([false, before.archivedAt]);
    });

    test('stops a cleanup waiting for a busy worktree without removing it after shutdown', async () => {
        const { h, store, start, chatOf } = await setup();
        const chat = await start();
        const { id, path } = chat.workspace!;
        h.ok('chat.setArchived', { chatId: chat.id, archived: true });
        const before = chatOf(chat.id);
        const gate = latch();
        const holding = exclusive(store, pathKey(path), undefined, () => gate.wait());
        const cleanup = new WorktreeCleanup(h.daemon.services, { now: () => Date.now() + twelveHours });
        const sweeping = cleanup.sweep();
        try {
            await waitFor(() => isBeingRemoved(store, id), 'cleanup to reach the worktree lock');
            await cleanup.stop();
            expect(isBeingRemoved(store, id)).toBe(false);
        } finally {
            gate.release();
            await holding;
            await sweeping;
        }
        expect([existsSync(path), chatOf(chat.id)]).toEqual([true, before]);
    });

    test('refuses to remove a chat restored while the sweep waits for the worktree lock', async () => {
        const { h, store, start, chatOf } = await setup();
        const chat = await start();
        const { id, path } = chat.workspace!;
        h.ok('chat.setArchived', { chatId: chat.id, archived: true });
        const gate = latch();
        const holding = exclusive(store, pathKey(path), undefined, () => gate.wait());
        const cleanup = new WorktreeCleanup(h.daemon.services, { now: () => Date.now() + twelveHours });
        const sweeping = cleanup.sweep();
        try {
            await waitFor(() => isBeingRemoved(store, id), 'cleanup to reach the worktree lock');
            h.ok('chat.setArchived', { chatId: chat.id, archived: false });
        } finally {
            gate.release();
            await holding;
            await sweeping;
        }
        expect([existsSync(path), chatOf(chat.id).archivedAt]).toEqual([true, undefined]);
    });
});
