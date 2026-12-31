import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { executeCommandAsync } from '../src/commands';
import { getChat } from '../src/db/chats';
import { getRun, getRunWork, setRunWork } from '../src/db/runs';
import { chatsOfWorkspace, listWorkspacesOfProject } from '../src/db/workspaces';
import { createChat } from '../src/domain/chats';
import { isBeingRemoved } from '../src/domain/workspaceRemoval';
import { MOVED_SESSION_PREFIX } from '../src/runs/sessionReconstruction';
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

import type { Chat, ChatWorkspaceRemoval, CommandResult, GitPullRequest, Project, Run } from '@clowdy/protocol';
import type { ActorContext } from '../src/actor';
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

/** A clone of a bare `origin` with `main` (the clone's folder is `shop-web`), so a worktree's base is `origin/main`. */
function cloneOfOrigin(root: string): { work: string; seed: string } {
    const origin = join(root, 'origin.git');
    const seed = makeRepo(root, 'seed');

    git(root, 'init', '--bare', '-q', '-b', 'main', origin);
    git(seed, 'remote', 'add', 'origin', origin);
    git(seed, 'push', '-q', 'origin', 'main');
    git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    git(root, 'clone', '-q', origin, 'shop-web');

    return { work: join(root, 'shop-web'), seed };
}

/** What a person could lose in the folder's own checkout, as it is: its commit, branch, status, branches and every tracked file. */
function mainState(repo: string): Record<string, string> {
    const files = git(repo, 'ls-files').split('\n').filter(Boolean);

    return {
        head: git(repo, 'rev-parse', 'HEAD'),
        branch: git(repo, 'branch', '--show-current'),
        branches: git(repo, 'branch', '--list'),
        status: git(repo, 'status', '--porcelain'),
        ...Object.fromEntries(files.map(file => [`file:${file}`, readFileSync(join(repo, file), 'utf8')])),
    };
}

/** A daemon with a project of one repository (`Shop`, the folder `shop-web`) whose chats work in worktrees; a chat has made its worktree once `start` has run. */
async function setup(options: { origin?: boolean; script?: Script } = {}) {
    const engine = new ScriptEngine(options.script ?? finishing);
    const h = await startHarness({}, { engines: scriptEngines(engine) });

    harnesses.push(h);

    const root = tempDir('workspace-removal');
    const remote = options.origin ? cloneOfOrigin(root) : undefined;
    const repo = remote?.work ?? makeRepo(root, 'shop-web');
    const { project } = h.ok('project.add', { name: 'Shop', folders: [repo] }) as { project: Project };
    const { store } = h;
    const chatOf = (chatId: string) => getChat(store.db, chatId) as Chat;
    const runOf = (chatId: string) => h.run(chatOf(chatId).orchestratorRunId as string);
    const make = async (workspace: unknown): Promise<Chat> =>
        ((await h.okAsync('chat.create', { projectId: project.id, workspace })) as { chat: Chat }).chat;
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
    const removal = async (chat: Chat): Promise<ChatWorkspaceRemoval> => {
        const response = await h.fetch(`/v1/chats/${chat.id}/workspace`);

        expect(response.status).toBe(200);

        return (await response.json()) as ChatWorkspaceRemoval;
    };
    const remove = (chat: Chat, removeWorkspace = true): Promise<CommandResult> =>
        h.sendAsync('chat.delete', { chatId: chat.id, ...(removeWorkspace && { removeWorkspace }) });
    const refusal = (result: CommandResult) => (result.ok ? undefined : result.error);
    const exists = (chatId: string) => getChat(store.db, chatId) !== undefined;

    return {
        h,
        engine,
        repo,
        remote,
        project,
        store,
        root,
        chatOf,
        runOf,
        make,
        send,
        start,
        removal,
        remove,
        refusal,
        exists,
    };
}

/** Commits a file in the worktree and merges the branch into `main` of the folder, as a person would when the work is done. */
function commitAndMerge(repo: string, path: string, branch: string, file = 'done.txt'): void {
    writeFileSync(join(path, file), 'finished work\n');
    git(path, 'add', file);
    git(path, 'commit', '-q', '-m', 'Work');
    git(repo, 'merge', '-q', '--no-ff', '-m', 'Merge the work', branch);
}

describe('what GET /v1/chats/:id/workspace says', () => {
    test('is removable for a clean worktree Clowdy made whose branch has no work, and gives its path and branch', async () => {
        const { start, removal } = await setup();
        const chat = await start();

        expect(await removal(chat)).toEqual({
            removable: true,
            path: chat.workspace!.path,
            branch: chat.workspace!.branch,
            branchCommit: expect.any(String),
            eligible: true,
            safe: true,
            changes: 0,
            submodules: false,
            missing: false,
            base: 'main',
            branchIntegrated: true,
            isBaseBranch: false,
            stranded: false,
            hasOriginBranch: false,
            unpushed: false,
        });
    });

    test('is removable once the branch was merged into the base, and not while it holds a commit the base lacks', async () => {
        const { repo, start, removal } = await setup();
        const chat = await start();
        const { path, branch } = chat.workspace!;

        writeFileSync(join(path, 'done.txt'), 'finished work\n');
        git(path, 'add', 'done.txt');
        git(path, 'commit', '-q', '-m', 'Work');
        expect(await removal(chat)).toMatchObject({ removable: false, path, branch });

        git(repo, 'merge', '-q', '--no-ff', '-m', 'Merge the work', branch!);
        expect(await removal(chat)).toMatchObject({ removable: true, path, branch });
    });

    test('says no for a chat with no worktree, with no path, and 404 for no chat', async () => {
        const { h, project, removal } = await setup();
        const { chat } = h.ok('chat.create', { projectId: project.id }) as { chat: Chat };

        expect(await removal(chat)).toEqual({ removable: false });
        expect((await h.fetch('/v1/chats/cht_missing/workspace')).status).toBe(404);
    });

    test('says no while anything in the tree is not committed: a changed file, a staged one, a new one, a deleted one', async () => {
        const { start, removal } = await setup();
        const chat = await start();
        const { path } = chat.workspace!;

        expect((await removal(chat)).removable).toBe(true);

        writeFileSync(join(path, 'README.md'), '# Edited\n');
        expect((await removal(chat)).removable).toBe(false);
        git(path, 'checkout', '--', 'README.md');
        expect((await removal(chat)).removable).toBe(true);

        writeFileSync(join(path, 'staged.txt'), 'staged\n');
        git(path, 'add', 'staged.txt');
        expect((await removal(chat)).removable).toBe(false);
        git(path, 'reset', '-q', 'staged.txt');

        // Untracked, and the person's own `status.showUntrackedFiles=no` does not hide it.
        git(path, 'config', 'status.showUntrackedFiles', 'no');
        expect((await removal(chat)).removable).toBe(false);
        rmSync(join(path, 'staged.txt'));
        expect((await removal(chat)).removable).toBe(true);

        rmSync(join(path, 'README.md'));
        expect((await removal(chat)).removable).toBe(false);
    });

    test('does not count what .gitignore hides, which goes with the tree', async () => {
        const { repo, h, project, make, send, removal, remove, exists } = await setup();

        writeFileSync(join(repo, '.gitignore'), '.env\nbuild/\n');
        git(repo, 'add', '.gitignore');
        git(repo, 'commit', '-q', '-m', 'Ignore');

        const chat = await make({ mode: 'new' });

        await send(chat, 'Start');

        const { path } = chat.workspace!;

        writeFileSync(join(path, '.env'), 'SECRET=1\n');
        mkdirSync(join(path, 'build'));
        writeFileSync(join(path, 'build', 'out.js'), 'out\n');
        expect((await removal(chat)).removable).toBe(true);

        expect((await remove(chat)).ok).toBe(true);
        expect(existsSync(path)).toBe(false);
        expect(exists(chat.id)).toBe(false);
        expect(listWorkspacesOfProject(h.store.db, project.id)).toEqual([]);
    });

    test("says no for a worktree on a base that was not fetched yet: the remote's branch as last fetched is what the work is compared with", async () => {
        const { h, repo, start, removal } = await setup({ origin: true });
        h.ok('settings.setWorktreeStart', { value: 'base' });
        const chat = await start();
        const { path, branch } = chat.workspace!;

        commitAndMerge(repo, path, branch!);

        // Merged into the local main, but the base is `origin/main`, which has not got the merge: there is no fetch to find out.
        expect(await removal(chat)).toMatchObject({ removable: false });

        git(repo, 'push', '-q', 'origin', 'main');
        expect(git(repo, 'rev-parse', 'origin/main')).toBe(git(repo, 'rev-parse', 'main'));
        expect(await removal(chat)).toMatchObject({ removable: true });
    });

    test("says no for a worktree that is not Clowdy's: one an agent or a person made, which a chat picked from the list", async () => {
        const { repo, root, make, removal } = await setup();
        const tree = join(root, 'feature-tree');

        git(repo, 'worktree', 'add', '-q', '-b', 'feature', tree);

        const chat = await make({ mode: 'existing', path: tree });

        expect(chat.workspace).toMatchObject({ managed: false });
        expect(await removal(chat)).toMatchObject({ removable: false, branch: 'feature' });
    });

    test('says no for a worktree that is gone from the disk, one git does not list, and one that is locked', async () => {
        const { repo, start, removal } = await setup();
        const chat = await start();
        const { path } = chat.workspace!;

        git(repo, 'worktree', 'lock', path);
        expect((await removal(chat)).removable).toBe(false);
        git(repo, 'worktree', 'unlock', path);
        expect((await removal(chat)).removable).toBe(true);

        rmSync(path, { recursive: true, force: true });
        expect((await removal(chat)).removable).toBe(false);
        git(repo, 'worktree', 'prune');
        expect((await removal(chat)).removable).toBe(false);
    });

    test('says no for another active chat, but not for an archived one or for threads below the chat', async () => {
        const { h, store, project, make, start, removal } = await setup();
        const chat = await start();
        const { path } = chat.workspace!;
        const thread = createChat(store, {
            projectId: project.id,
            parentChatId: chat.id,
            folderId: chat.folderId,
            workspaceId: chat.workspace!.id,
        });
        const deeper = createChat(store, {
            projectId: project.id,
            parentChatId: thread.id,
            folderId: chat.folderId,
            workspaceId: chat.workspace!.id,
        });

        // The threads go with the chat, so they are not sharing.
        expect(chatsOfWorkspace(store.db, chat.workspace!.id)).toEqual([chat.id, thread.id, deeper.id]);
        expect((await removal(chat)).removable).toBe(true);

        const other = await make({ mode: 'existing', path });

        expect(other.workspace!.id).toBe(chat.workspace!.id);
        expect((await removal(chat)).removable).toBe(false);
        expect((await removal(other)).removable).toBe(false);

        expect(await removal(chat)).toMatchObject({ eligible: false, blockedReason: expect.any(String) });

        // One that is brought back makes its worktree again.
        h.ok('chat.setArchived', { chatId: other.id, archived: true });
        expect(await removal(chat)).toMatchObject({ removable: true, eligible: true });
        expect(existsSync(path)).toBe(true);
    });

    test('says no while the branch is checked out in another worktree, and for a tree that was moved to a commit the base lacks', async () => {
        const { repo, root, start, removal } = await setup();
        const chat = await start();
        const { path, branch } = chat.workspace!;

        // The agent moved off its branch, which another worktree took: deleting the branch would fail after the tree was gone.
        git(path, 'checkout', '-q', '--detach');
        git(repo, 'worktree', 'add', '-q', join(root, 'elsewhere'), branch!);
        expect((await removal(chat)).removable).toBe(false);
        git(repo, 'worktree', 'remove', join(root, 'elsewhere'));
        expect((await removal(chat)).removable).toBe(true);

        // A commit made on the detached HEAD belongs to no branch: removing the tree would leave nothing to find it by.
        writeFileSync(join(path, 'lost.txt'), 'only here\n');
        git(path, 'add', 'lost.txt');
        git(path, 'commit', '-q', '-m', 'Detached work');
        expect((await removal(chat)).removable).toBe(false);
    });
});

describe('chat.delete with removeWorkspace', () => {
    test('removes the worktree and its branch, then the chat and the workspace row, and the folders it leaves empty up to the workspaces folder', async () => {
        const { h, repo, store, project, start, remove, exists } = await setup();
        const chat = await start();
        const { path, branch } = chat.workspace!;
        const id8 = chat.id.slice(-8);

        commitAndMerge(repo, path, branch!);

        const merged = mainState(repo);

        expect(existsSync(join(h.config.workspacesDir, 'shop', id8, 'shop-web'))).toBe(true);

        const result = await remove(chat);

        expect(result).toMatchObject({ ok: true, data: { chatId: chat.id } });
        expect(existsSync(path)).toBe(false);
        expect(existsSync(join(h.config.workspacesDir, 'shop'))).toBe(false);
        expect(existsSync(h.config.workspacesDir)).toBe(true);
        expect(git(repo, 'branch', '--list', branch!)).toBe('');
        expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(branch!);
        expect(exists(chat.id)).toBe(false);
        expect(listWorkspacesOfProject(store.db, project.id)).toEqual([]);

        // The folder's own checkout is as the merge left it, apart from the branch that went.
        expect(mainState(repo)).toEqual({ ...merged, branches: '* main' });
    });

    test('removes a worktree that has nothing in it but what the base has, whatever it was named, and the threads below the chat go with it', async () => {
        const { repo, store, project, start, remove, exists } = await setup();
        const chat = await start();
        const { path, branch } = chat.workspace!;
        const thread = createChat(store, {
            projectId: project.id,
            parentChatId: chat.id,
            folderId: chat.folderId,
            workspaceId: chat.workspace!.id,
        });

        expect((await remove(chat)).ok).toBe(true);
        expect(existsSync(path)).toBe(false);
        expect(git(repo, 'branch', '--list', branch!)).toBe('');
        expect(exists(chat.id)).toBe(false);
        expect(exists(thread.id)).toBe(false);
        expect(listWorkspacesOfProject(store.db, project.id)).toEqual([]);
    });

    test("keeps the folders of other chats' worktrees while it prunes its own", async () => {
        const { h, start, remove } = await setup();
        const first = await start();
        const second = await start();
        const slug = join(h.config.workspacesDir, 'shop');

        expect((await remove(first)).ok).toBe(true);
        expect(existsSync(first.workspace!.path)).toBe(false);
        expect(existsSync(join(slug, first.id.slice(-8)))).toBe(false);
        expect(existsSync(second.workspace!.path)).toBe(true);
        expect(existsSync(slug)).toBe(true);
    });

    test('takes only the branch the row names: a tree that moved to another merged branch is removed, and that branch stays', async () => {
        const { repo, start, remove } = await setup();
        const chat = await start();
        const { path, branch } = chat.workspace!;

        git(path, 'checkout', '-q', '-b', 'feature/side');
        expect((await remove(chat)).ok).toBe(true);
        expect(existsSync(path)).toBe(false);
        expect(git(repo, 'branch', '--list', branch!)).toBe('');
        expect(git(repo, 'branch', '--list', 'feature/side')).toContain('feature/side');
    });

    test('is refused with the reason and deletes nothing when a condition fails: a change made after the dialog read the answer', async () => {
        const { repo, store, project, start, removal, remove, refusal, exists } = await setup();
        const chat = await start();
        const { path, branch } = chat.workspace!;

        expect((await removal(chat)).removable).toBe(true);
        writeFileSync(join(path, 'draft.txt'), 'not committed\n');

        const result = await remove(chat);

        expect(refusal(result)).toEqual({
            code: 'conflict',
            message: 'The worktree has changes that are not committed',
        });
        expect(readFileSync(join(path, 'draft.txt'), 'utf8')).toBe('not committed\n');
        expect(git(repo, 'branch', '--list', branch!)).toContain(branch!);
        expect(exists(chat.id)).toBe(true);
        expect(listWorkspacesOfProject(store.db, project.id)).toHaveLength(1);
    });

    test('is refused with its own reason for each other condition, and the chat, the worktree and the branch stay', async () => {
        const { h, repo, root, store, project, make, start, remove, refusal, exists } = await setup();
        const chat = await start();
        const { path, branch } = chat.workspace!;

        // Unmerged.
        writeFileSync(join(path, 'done.txt'), 'finished work\n');
        git(path, 'add', 'done.txt');
        git(path, 'commit', '-q', '-m', 'Work');
        expect(refusal(await remove(chat))).toEqual({
            code: 'conflict',
            message: 'The worktree has commits that are not in main',
        });

        // Shared with another chat.
        git(repo, 'merge', '-q', '--no-ff', '-m', 'Merge the work', branch!);

        const other = await make({ mode: 'existing', path });

        expect(refusal(await remove(chat))).toEqual({
            code: 'conflict',
            message: expect.stringContaining('works in this worktree too') as unknown as string,
        });
        h.ok('chat.delete', { chatId: other.id });

        // Locked.
        git(repo, 'worktree', 'lock', path);
        expect(refusal(await remove(chat))).toEqual({ code: 'conflict', message: 'The worktree is locked' });
        git(repo, 'worktree', 'unlock', path);

        // Not Clowdy's.
        const tree = join(root, 'feature-tree');

        git(repo, 'worktree', 'add', '-q', '-b', 'feature', tree);

        const found = await make({ mode: 'existing', path: tree });

        expect(refusal(await remove(found))).toEqual({
            code: 'conflict',
            message: 'Clowdy did not make this worktree',
        });

        // A chat with no worktree.
        const { chat: bare } = h.ok('chat.create', { projectId: project.id }) as { chat: Chat };

        expect(refusal(await remove(bare))).toEqual({
            code: 'conflict',
            message: 'This chat has no worktree to remove',
        });
        expect(refusal(await h.sendAsync('chat.delete', { chatId: 'cht_missing', removeWorkspace: true }))?.code).toBe(
            'not_found'
        );

        for (const kept of [chat, found, bare]) {
            expect(exists(kept.id)).toBe(true);
        }

        expect(existsSync(path)).toBe(true);
        expect(existsSync(tree)).toBe(true);
        expect(git(repo, 'branch', '--list', branch!)).toContain(branch!);
        expect(listWorkspacesOfProject(store.db, project.id)).toHaveLength(2);
    });

    test('is refused while the chat is working, before anything is removed', async () => {
        const gate = latch();
        const script: Script = async function* ({ number, signal }) {
            yield { type: 'session', sessionId: `s${number}` };

            if (number === 2) {
                await gate.wait(signal);
            }

            yield { type: 'done', result: 'Done' };
        };
        const { repo, start, send, runOf, remove, refusal, exists } = await setup({ script });
        const chat = await start();
        const { path, branch } = chat.workspace!;
        const mainBefore = mainState(repo);

        void send(chat, 'Work on it');
        await waitFor(() => runOf(chat.id).status === 'running', 'the second turn to hold');

        const result = await remove(chat);

        expect(refusal(result)?.code).toBe('conflict');
        expect(refusal(result)?.message).toContain('still working');
        expect(existsSync(path)).toBe(true);
        expect(git(repo, 'branch', '--list', branch!)).toContain(branch!);
        expect(exists(chat.id)).toBe(true);
        expect(mainState(repo)).toEqual(mainBefore);

        gate.release();
        await waitFor(() => runOf(chat.id).status === 'succeeded', 'the turn to end');
        expect((await remove(chat)).ok).toBe(true);
        expect(existsSync(path)).toBe(false);
    });

    test('finishes a partial Git removal when the original directory can still be deleted', async () => {
        if (process.platform === 'win32') return;

        const { repo, start, remove, exists } = await setup();
        const chat = await start();
        const { path, branch } = chat.workspace!;
        const admin = git(path, 'rev-parse', '--absolute-git-dir');
        const bin = tempDir('partial-worktree-removal');
        const realGit = REAL_GIT;
        const previousPath = process.env.PATH;
        const wrapper = join(bin, 'git');
        writeFileSync(
            wrapper,
            [
                '#!/bin/sh',
                'if [ "$3" = worktree ] && [ "$4" = remove ]; then',
                `  rm -rf '${admin}'`,
                '  echo "fatal: Directory not empty" >&2',
                '  exit 1',
                'fi',
                `exec '${realGit}' "$@"`,
            ].join('\n')
        );
        chmodSync(wrapper, 0o755);

        try {
            process.env.PATH = `${bin}:${previousPath}`;
            expect((await remove(chat)).ok).toBe(true);
        } finally {
            process.env.PATH = previousPath;
        }

        expect(existsSync(path)).toBe(false);
        expect(exists(chat.id)).toBe(false);
        expect(git(repo, 'branch', '--list', branch!)).toBe('');
    });

    test("keeps the chat and the branch when git cannot remove the tree, and the chat's next turn says the folder is no worktree instead of starting in it", async () => {
        if (process.platform === 'win32' || process.getuid?.() === 0) {
            return;
        }

        const { h, engine, repo, start, send, removal, remove, refusal, exists, chatOf, runOf } = await setup();
        const chat = await start();
        const { path, branch } = chat.workspace!;
        const folder = join(path, 'locked');

        mkdirSync(folder);
        writeFileSync(join(folder, 'file.txt'), 'x\n');
        git(path, 'add', 'locked');
        git(path, 'commit', '-q', '-m', 'A folder');
        git(repo, 'merge', '-q', '--no-ff', '-m', 'Merge the work', branch!);
        expect((await removal(chat)).removable).toBe(true);

        // The files of a folder that cannot be written to cannot be deleted: git has forgotten the worktree by then and stops half way.
        chmodSync(folder, 0o555);
        removeThroughGit(h.config);

        try {
            const result = await remove(chat);

            expect(refusal(result)?.code).toBe('conflict');
            expect(refusal(result)?.message).toStartWith("Couldn't remove the worktree:");
            expect(refusal(result)?.message).toContain(
                `Git no longer lists ${path}, so what is left of the folder has to be deleted by hand`
            );
            expect(exists(chat.id)).toBe(true);
            expect(git(repo, 'branch', '--list', branch!)).toContain(branch!);
            expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(path);
            expect(existsSync(path)).toBe(true);
            expect(chatOf(chat.id).workspace?.ready).toBe(false);
            expect(await removal(chat)).toMatchObject({ removable: false });

            // The agent is not started in the dead tree: the step refuses a folder that is no worktree, and leaves it alone.
            const turns = engine.turns.length;
            const failed = await send(chat, 'Go on', 'failed');

            expect(failed.error).toStartWith(`${path} exists and is not a worktree of `);
            expect(engine.turns).toHaveLength(turns);
            expect(runOf(chat.id).status).toBe('failed');
        } finally {
            chmodSync(folder, 0o755);
        }

        // Once the folder is gone, the turn makes the worktree again from the branch the chat kept.
        rmSync(path, { recursive: true, force: true });
        await send(chat, 'Again');
        expect(engine.turns.at(-1)?.cwd).toBe(path);
        expect(git(path, 'branch', '--show-current')).toBe(branch!);
        expect(existsSync(join(path, 'locked', 'file.txt'))).toBe(true);
    });

    test('is refused while a turn starts meanwhile, the worktree and the branch stay, and the turn goes on in it', async () => {
        const { engine, repo, store, start, send, remove, refusal, exists, runOf } = await setup();
        const chat = await start();
        const { id, path, branch } = chat.workspace!;
        const turns = engine.turns.length;
        const removing = remove(chat);

        // The removal has taken its place on the line the turn's own `Prepare workspace` waits on.
        expect(isBeingRemoved(store, id)).toBe(true);

        const turn = send(chat, 'Go on');
        const result = await removing;

        await turn;
        expect(refusal(result)?.code).toBe('conflict');
        expect(refusal(result)?.message).toContain('still working');
        expect(isBeingRemoved(store, id)).toBe(false);
        expect(exists(chat.id)).toBe(true);
        expect(existsSync(path)).toBe(true);
        expect(git(repo, 'branch', '--list', branch!)).toContain(branch!);
        expect(engine.turns).toHaveLength(turns + 1);
        expect(engine.turns.at(-1)?.cwd).toBe(path);
        expect(runOf(chat.id).status).toBe('succeeded');
    });

    test('is not offered for a worktree with a submodule checked out, which git would refuse to remove, and is for one whose submodule is not', async () => {
        const { repo, root, start, removal, remove } = await setup();
        const library = makeRepo(root, 'library');
        const chat = await start();
        const { path, branch } = chat.workspace!;

        git(path, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', library, 'vendor/library');
        git(path, 'commit', '-q', '-m', 'Add the library');
        git(repo, 'merge', '-q', '--no-ff', '-m', 'Merge the work', branch!);
        expect(git(path, 'status', '--porcelain')).toBe('');
        expect(await removal(chat)).toMatchObject({ removable: false });
        expect((await remove(chat)).ok).toBe(false);
        expect(existsSync(path)).toBe(true);

        // Another chat's worktree is made from the merged base: the submodule is in it, not checked out.
        const second = await start();

        expect(existsSync(join(second.workspace!.path, 'vendor', 'library', 'README.md'))).toBe(false);
        expect(await removal(second)).toMatchObject({ removable: true });
        expect((await remove(second)).ok).toBe(true);
        expect(existsSync(second.workspace!.path)).toBe(false);
    });

    test('removes a worktree whose branch was deleted by hand and has nothing left to delete there', async () => {
        const { repo, start, removal, remove, exists } = await setup();
        const chat = await start();
        const { path, branch } = chat.workspace!;

        git(path, 'checkout', '-q', '--detach');
        git(repo, 'branch', '-D', branch!);
        expect(await removal(chat)).toMatchObject({ removable: true });
        expect((await remove(chat)).ok).toBe(true);
        expect(existsSync(path)).toBe(false);
        expect(exists(chat.id)).toBe(false);
    });

    test('says so when the worktree is gone and the branch cannot be deleted, keeps the chat, and a retry says the worktree is gone', async () => {
        const { repo, start, remove, refusal, exists } = await setup();
        const chat = await start();
        const { path, branch } = chat.workspace!;

        // A leftover lock of the branch's ref: git cannot take it to delete it.
        writeFileSync(join(repo, '.git', 'refs', 'heads', `${branch!}.lock`), '');

        const result = await remove(chat);

        expect(refusal(result)?.code).toBe('conflict');
        expect(refusal(result)?.message).toStartWith("The worktree was removed. Couldn't delete the branch:");
        expect(existsSync(path)).toBe(false);
        expect(git(repo, 'branch', '--list', branch!)).toContain(branch!);
        expect(exists(chat.id)).toBe(true);
        expect(refusal(await remove(chat))).toEqual({
            code: 'conflict',
            message: 'The worktree is gone from the disk',
        });
        expect((await remove(chat, false)).ok).toBe(true);
        expect(exists(chat.id)).toBe(false);
    });

    test('is not run by a plain delete, which leaves the worktree and the branch, and drops the row only with the last chat that points at it', async () => {
        const { h, repo, store, project, make, start, remove, exists } = await setup();
        const chat = await start();
        const { path, branch } = chat.workspace!;
        const other = await make({ mode: 'existing', path });
        const mainBefore = mainState(repo);

        expect((await remove(chat, false)).ok).toBe(true);
        expect(exists(chat.id)).toBe(false);
        expect(existsSync(path)).toBe(true);
        expect(git(repo, 'branch', '--list', branch!)).toContain(branch!);
        expect(listWorkspacesOfProject(store.db, project.id)).toHaveLength(1);
        expect(chatsOfWorkspace(store.db, chat.workspace!.id)).toEqual([other.id]);

        h.ok('chat.delete', { chatId: other.id });
        expect(exists(other.id)).toBe(false);
        expect(listWorkspacesOfProject(store.db, project.id)).toEqual([]);
        expect(existsSync(path)).toBe(true);
        expect(git(repo, 'branch', '--list', branch!)).toContain(branch!);
        // Git still lists it, so a new chat can pick it from the folder's existing worktrees, as one that is not Clowdy's now.
        expect(git(repo, 'worktree', 'list', '--porcelain')).toContain(`branch refs/heads/${branch}`);

        const again = await make({ mode: 'existing', path });

        expect(again.workspace).toMatchObject({ path: realpathSync(path), managed: false, ready: true });
        expect(mainState(repo)).toEqual(mainBefore);
    });

    test('is not done by archiving, which changes nothing about the worktree, its branch or its row', async () => {
        const { h, repo, store, project, start, removal, chatOf } = await setup();
        const chat = await start();
        const { path, branch } = chat.workspace!;
        const mainBefore = mainState(repo);

        h.ok('chat.setArchived', { chatId: chat.id, archived: true });

        expect(chatOf(chat.id).archivedAt).toBeDefined();
        expect(existsSync(path)).toBe(true);
        expect(git(repo, 'branch', '--list', branch!)).toContain(branch!);
        expect(listWorkspacesOfProject(store.db, project.id)).toHaveLength(1);
        expect(chatOf(chat.id).workspace).toEqual(chat.workspace);
        expect(await removal(chatOf(chat.id))).toMatchObject({ removable: true });
        expect(mainState(repo)).toEqual(mainBefore);

        h.ok('chat.setArchived', { chatId: chat.id, archived: false });
        expect(existsSync(path)).toBe(true);
    });

    test('requires the async path for worktree removal and returns the same answer to a repeated request', async () => {
        const { h, start } = await setup();
        const chat = await start();
        const asked = {
            requestId: 'delete-with-worktree',
            type: 'chat.delete' as const,
            chatId: chat.id,
            removeWorkspace: true,
        };
        const sync = h.send('chat.delete', { chatId: chat.id, removeWorkspace: true });

        // Run without waiting, it would not know what to do with the removal: it refuses rather than delete the chat and leave the worktree behind.
        expect(sync).toMatchObject({
            ok: false,
            error: { code: 'internal', message: expect.stringContaining('executeCommandAsync') },
        });

        const first = await executeCommandAsync(h.daemon.services, asked);
        const again = await executeCommandAsync(h.daemon.services, asked);

        expect(first).toMatchObject({ ok: true, data: { chatId: chat.id } });
        expect(again).toEqual(first);
    });

    test('works over HTTP, and the answer waits for git', async () => {
        const { h, start, exists } = await setup();
        const chat = await start();
        const response = await h.fetch('/v1/commands', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                requestId: 'http-delete',
                type: 'chat.delete',
                chatId: chat.id,
                removeWorkspace: true,
            }),
        });

        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ ok: true, data: { chatId: chat.id } });
        expect(existsSync(chat.workspace!.path)).toBe(false);
        expect(exists(chat.id)).toBe(false);
    });
});

/** Commits a file in the worktree, which its base does not have. */
function commitWork(path: string, file = 'done.txt'): string {
    writeFileSync(join(path, file), `${file}\n`);
    git(path, 'add', file);
    git(path, 'commit', '-q', '-m', `Add ${file}`);

    return git(path, 'rev-parse', 'HEAD');
}

/** The forge answers `read` with a pull request of the branch. */
function withPullRequest(h: Harness, read: () => Promise<Partial<GitPullRequest>>): void {
    Object.assign(h.daemon.services, {
        pullRequests: {
            ...h.daemon.services.pullRequests,
            read: async () => ({
                isRepository: true,
                access: 'ready',
                pullRequest: { number: 7, title: 'Work', url: 'https://github.com/o/r/pull/7', ...(await read()) },
            }),
        },
    });
}

describe('what counts as merged', () => {
    test('a squash merge, and a cherry-pick with the base moved on', async () => {
        const { repo, start, removal, remove } = await setup();
        const squashed = await start();
        const picked = await start();

        commitWork(squashed.workspace!.path, 'one.txt');
        commitWork(squashed.workspace!.path, 'two.txt');
        const commit = commitWork(picked.workspace!.path, 'picked.txt');

        expect(await removal(squashed)).toMatchObject({ removable: false, branchIntegrated: false, unpushed: true });

        git(repo, 'merge', '-q', '--squash', squashed.workspace!.branch!);
        git(repo, 'commit', '-q', '-m', 'Squashed');
        expect(await removal(squashed)).toMatchObject({ removable: true, branchIntegrated: true, unpushed: false });
        expect((await remove(squashed)).ok).toBe(true);

        expect((await removal(picked)).safe).toBe(false);
        git(repo, 'cherry-pick', commit);
        expect(await removal(picked)).toMatchObject({ removable: true, safe: true });
        expect((await remove(picked)).ok).toBe(true);
        expect(existsSync(picked.workspace!.path)).toBe(false);
    });

    test("the comparison branch chosen in Source control, but not the worktree's own branch on origin", async () => {
        const { h, repo, project, start, removal, remove } = await setup({ origin: true });
        const chat = await start();
        const { id, path, branch } = chat.workspace!;
        const compare = (baseBranch: string) =>
            h.ok('workspace.setComparisonBase', { projectId: project.id, workspaceId: id, baseBranch });

        git(repo, 'branch', 'next');
        commitWork(path, 'work.txt');
        git(path, 'push', '-q', 'origin', branch!);
        compare(`origin/${branch}`);
        expect(await removal(chat)).toMatchObject({ safe: false, base: 'origin/main', branchIntegrated: false });

        compare('next');
        expect(await removal(chat)).toMatchObject({ safe: false, base: 'next', branchIntegrated: false });

        git(repo, 'branch', '-f', 'next', branch!);
        expect(await removal(chat)).toMatchObject({ safe: true, base: 'next', branchIntegrated: true });
        expect((await remove(chat)).ok).toBe(true);
    });

    test('a merged pull request at the commit of the branch, and not one the branch has gone past', async () => {
        const { h, start, removal, remove } = await setup();
        const chat = await start();
        const { path, branch } = chat.workspace!;
        const headCommit = commitWork(path);

        withPullRequest(h, async () => ({ state: 'merged', head: branch!, headCommit }));
        expect(await removal(chat)).toMatchObject({ safe: true, pullRequest: { number: 7, state: 'merged' } });

        commitWork(path, 'later.txt');
        expect(await removal(chat)).toMatchObject({ safe: false, branchIntegrated: false });
        git(path, 'reset', '-q', '--hard', headCommit);
        expect((await remove(chat)).ok).toBe(true);
    });

    test('an open pull request is no safe removal, and a forge that fails or hangs says nothing', async () => {
        const { h, start, removal, remove, refusal } = await setup();
        const chat = await start();
        const { branch } = chat.workspace!;

        withPullRequest(h, async () => ({ state: 'draft', head: branch! }));
        expect(await removal(chat)).toMatchObject({
            removable: false,
            safe: false,
            eligible: true,
            pullRequest: { number: 7, title: 'Work', url: 'https://github.com/o/r/pull/7', state: 'draft' },
        });
        expect(refusal(await remove(chat))?.message).toBe(`The branch ${branch} has an open pull request`);

        withPullRequest(h, async () => ({ state: 'open', head: 'another' }));
        expect((await removal(chat)).safe).toBe(true);
        withPullRequest(h, () => Promise.reject(new Error('offline')));
        expect((await removal(chat)).safe).toBe(true);
        withPullRequest(h, () => new Promise(() => undefined));
        expect((await removal(chat)).safe).toBe(true);
    });
});

describe('worktrees and chats that share them', () => {
    test('a worktree made on its own goes with its last chat and takes its row, and a plain delete keeps both', async () => {
        const { h, repo, store, project, make, removal, remove } = await setup();
        const created = (await h.okAsync('workspace.create', {
            projectId: project.id,
            folderId: project.folders[0]!.id,
            branchName: 'own',
        })) as { path: string; branch: string };
        const first = await make({ mode: 'existing', path: created.path });

        expect(await removal(first)).toMatchObject({ removable: true, eligible: true, branch: created.branch });
        expect((await remove(first, false)).ok).toBe(true);
        expect(existsSync(created.path)).toBe(true);
        expect(listWorkspacesOfProject(store.db, project.id)).toHaveLength(1);

        expect((await remove(await make({ mode: 'existing', path: created.path }))).ok).toBe(true);
        expect(existsSync(created.path)).toBe(false);
        expect(git(repo, 'branch', '--list', created.branch)).toBe('');
        expect(listWorkspacesOfProject(store.db, project.id)).toEqual([]);
    });

    test('an archived chat of the worktree stays, is told that it is gone, and makes it again when it goes on', async () => {
        const { h, store, make, start, send, remove, exists, chatOf } = await setup();
        const chat = await start();
        const { id, path } = chat.workspace!;
        const archived = await make({ mode: 'existing', path });

        h.ok('chat.setArchived', { chatId: archived.id, archived: true });
        expect((await remove(chat)).ok).toBe(true);
        expect(exists(chat.id)).toBe(false);
        expect(existsSync(path)).toBe(false);
        expect(chatsOfWorkspace(store.db, id)).toEqual([archived.id]);
        expect(chatOf(archived.id).workspace).toMatchObject({ id, ready: false });

        h.ok('chat.setArchived', { chatId: archived.id, archived: false });
        await send(archived, 'Go on');
        expect(existsSync(path)).toBe(true);
        expect(chatOf(archived.id).workspace?.ready).toBe(true);
    });

    test('a busy terminal in the worktree blocks it, while an idle shell does not', async () => {
        const { h, project, start, removal, remove, refusal } = await setup();
        const chat = await start();

        const baseTerminal = {
            id: 'trm_1',
            projectId: project.id,
            folderId: project.folders[0]!.id,
            cwd: chat.workspace!.path,
            shell: 'sh',
            cols: 80,
            rows: 24,
            state: 'running' as const,
            createdAt: 0,
        };

        h.daemon.services.terminals.list = () => [baseTerminal];
        expect(await removal(chat)).toMatchObject({
            removable: true,
            eligible: true,
            safe: true,
        });

        h.daemon.services.terminals.list = () => [{ ...baseTerminal, busy: true }];
        expect(await removal(chat)).toMatchObject({
            removable: false,
            eligible: true,
            blockedReason: 'A terminal is running in this worktree',
        });
        expect(refusal(await remove(chat))?.message).toBe('A terminal is running in this worktree');
    });
});

describe('workspaceRemoval, what the person chose to remove', () => {
    const chosen = (h: Harness, chat: Chat, workspaceRemoval: Record<string, boolean>) =>
        h.sendAsync('chat.delete', { chatId: chat.id, removeWorkspace: true, workspaceRemoval });

    test('takes changes only with discard, and unmerged work with the branch only with deleteBranch', async () => {
        const { h, repo, start, removal, refusal, exists } = await setup();
        const kept = await start();
        const gone = await start();

        for (const chat of [kept, gone]) {
            commitWork(chat.workspace!.path);
            writeFileSync(join(chat.workspace!.path, 'draft.txt'), 'draft\n');
        }

        expect(await removal(kept)).toMatchObject({ removable: false, eligible: true, safe: false, changes: 1 });
        expect(refusal(await chosen(h, kept, {}))?.message).toBe('The worktree has changes that are not committed');
        expect(existsSync(kept.workspace!.path)).toBe(true);

        expect((await chosen(h, kept, { discard: true })).ok).toBe(true);
        expect(existsSync(kept.workspace!.path)).toBe(false);
        expect(exists(kept.id)).toBe(false);
        expect(git(repo, 'branch', '--list', kept.workspace!.branch!)).not.toBe('');

        expect((await chosen(h, gone, { discard: true, deleteBranch: true })).ok).toBe(true);
        expect(git(repo, 'branch', '--list', gone.workspace!.branch!)).toBe('');
    });

    test('never deletes a base branch, and removes the worktree without it', async () => {
        const { h, repo, project, start, removal, remove, refusal } = await setup();
        const chat = await start();
        const { path, branch } = chat.workspace!;

        h.ok('project.updateFolder', {
            projectId: project.id,
            folderId: project.folders[0]!.id,
            settings: { baseBranch: branch },
        });
        expect(await removal(chat)).toMatchObject({ removable: false, safe: false, isBaseBranch: true });

        const message = `${branch} is a base or default branch and cannot be deleted`;

        expect(refusal(await remove(chat))?.message).toBe(message);
        expect(refusal(await chosen(h, chat, { discard: true, deleteBranch: true }))?.message).toBe(message);
        expect(existsSync(path)).toBe(true);
        expect((await chosen(h, chat, { deleteBranch: false })).ok).toBe(true);
        expect(existsSync(path)).toBe(false);
        expect(git(repo, 'branch', '--list', branch!)).not.toBe('');
    });

    test('says that detached commits are stranded, takes the branch under its new name, and clears a worktree whose folder is gone', async () => {
        const { h, repo, start, removal } = await setup();
        const chat = await start();
        const { path, branch } = chat.workspace!;

        git(path, 'checkout', '-q', '--detach');
        commitWork(path);
        expect(await removal(chat)).toMatchObject({ safe: false, stranded: true, branch });

        git(path, 'checkout', '-q', branch!);
        git(path, 'branch', '-m', 'renamed');
        expect(await removal(chat)).toMatchObject({ safe: true, branch: 'renamed' });

        rmSync(path, { recursive: true, force: true });
        expect(await removal(chat)).toMatchObject({ removable: false, eligible: true, missing: true });
        expect((await chosen(h, chat, { deleteBranch: true })).ok).toBe(true);
        expect(git(repo, 'branch', '--list', 'renamed')).toBe('');
        expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(path);
    });

    test('archives a chat with its worktree, keeps the row, and refuses choices nobody asked to apply', async () => {
        const { h, repo, store, project, start, removal, refusal, chatOf } = await setup();
        const chat = await start();
        const { id, path, branch } = chat.workspace!;
        const archive = (fields: Record<string, unknown>) =>
            h.sendAsync('chat.setArchived', { chatId: chat.id, archived: true, ...fields });

        expect(refusal(await archive({ archived: false, removeWorkspace: true }))?.code).toBe('invalid');
        expect(refusal(await archive({ workspaceRemoval: { discard: true } }))?.code).toBe('invalid');
        expect(chatOf(chat.id).archivedAt).toBeUndefined();

        commitWork(path);
        expect(refusal(await archive({ removeWorkspace: true }))?.message).toContain('commits that are not in main');
        expect(chatOf(chat.id).archivedAt).toBeUndefined();

        const result = await archive({ removeWorkspace: true, workspaceRemoval: { deleteBranch: true } });

        expect(result).toMatchObject({
            ok: true,
            data: { chat: { id: chat.id, archivedAt: expect.any(Number), workspace: { id, ready: false } } },
        });
        expect(existsSync(path)).toBe(false);
        expect(git(repo, 'branch', '--list', branch!)).toBe('');
        expect(listWorkspacesOfProject(store.db, project.id)).toHaveLength(1);
        expect(await removal(chat)).toMatchObject({ removable: false, eligible: false });
    });
});

describe('deleteOrigin', () => {
    /** A chat whose branch is on `origin` too. */
    async function pushed() {
        const context = await setup({ origin: true });
        const chat = await context.start();
        const { path, branch } = chat.workspace!;
        const origin = join(context.root, 'origin.git');

        commitWork(path);
        git(path, 'push', '-q', 'origin', branch!);

        const remove = (workspaceRemoval: Record<string, boolean>, actor?: ActorContext) =>
            executeCommandAsync(
                context.h.daemon.services,
                {
                    requestId: crypto.randomUUID(),
                    type: 'chat.delete',
                    chatId: chat.id,
                    removeWorkspace: true,
                    workspaceRemoval,
                },
                actor
            );
        const tracked = () => git(context.repo, 'branch', '-r', '--list', `origin/${branch}`);

        return { ...context, chat, branch: branch!, origin, remove, tracked };
    }

    test('deletes the branch on origin after the chat, and keeps it when it was not asked to', async () => {
        const { chat, branch, origin, remove, removal, tracked, exists } = await pushed();

        expect(await removal(chat)).toMatchObject({ hasOriginBranch: true, unpushed: false, branchIntegrated: false });
        expect(await remove({ deleteBranch: true, deleteOrigin: true })).toMatchObject({
            ok: true,
            data: { chatId: chat.id },
        });
        expect(exists(chat.id)).toBe(false);
        expect(git(origin, 'branch', '--list', branch)).toBe('');
        expect(tracked()).toBe('');

        const other = await pushed();

        expect((await other.remove({ deleteBranch: true })).ok).toBe(true);
        expect(git(other.origin, 'branch', '--list', other.branch)).not.toBe('');
    });

    test('says nothing of a branch that origin has deleted already, and forgets it', async () => {
        const { chat, branch, origin, remove, tracked } = await pushed();

        git(origin, 'branch', '-D', branch);

        const result = await remove({ deleteBranch: true, deleteOrigin: true });

        expect(result.ok && result.data).toEqual({ chatId: chat.id });
        expect(tracked()).toBe('');
    });

    test('warns and still deletes the chat when origin moved on or cannot be reached', async () => {
        const moved = await pushed();
        const elsewhere = join(moved.root, 'elsewhere');

        git(moved.root, 'clone', '-q', '-b', moved.branch, moved.origin, elsewhere);
        commitWork(elsewhere, 'theirs.txt');
        git(elsewhere, 'push', '-q', 'origin', moved.branch);

        const offline = await pushed();

        renameSync(offline.origin, `${offline.origin}.away`);

        for (const context of [moved, offline]) {
            const result = await context.remove({ deleteBranch: true, deleteOrigin: true });
            const { warning } = (result.ok ? result.data : {}) as { warning?: string };

            expect(warning).toStartWith(`Couldn't delete ${context.branch} on origin: `);
            expect(warning).not.toEndWith('.');
            expect(context.exists(context.chat.id)).toBe(false);
            expect(existsSync(context.chat.workspace!.path)).toBe(false);
        }

        expect(git(moved.origin, 'branch', '--list', moved.branch)).not.toBe('');
    });

    test("does not use the owner's access for a member", async () => {
        const { store, project, chat, branch, origin, remove, exists } = await pushed();
        const member: ActorContext = {
            owner: false,
            backendId: 'b_1',
            userId: 'usr_1',
            visibleProjectIds: new Set([project.id]),
        };

        // The owner's chat is not the member's to remove.
        expect((await remove({ deleteBranch: true, deleteOrigin: true }, member)).ok).toBe(false);
        store.db.run('UPDATE chats SET owner_backend_id = ?, owner_user_id = ?', ['b_1', 'usr_1']);

        const result = await remove({ deleteBranch: true, deleteOrigin: true }, member);

        expect(result).toMatchObject({
            ok: true,
            data: { warning: `Couldn't delete ${branch} on origin: Only the machine owner can delete remote branches` },
        });
        expect(exists(chat.id)).toBe(false);
        expect(git(origin, 'branch', '--list', branch)).not.toBe('');
    });
});

describe('review regressions: pinned branch tip and switched checkout', () => {
    test('refuses deleting a branch when a new commit lands after inspection (expectedBranch pin)', async () => {
        const { h, repo, start, removal, refusal, exists } = await setup();
        const chat = await start();
        const { path, branch } = chat.workspace!;

        const inspected = await removal(chat);
        const inspectedCommit = inspected.branchCommit!;
        expect(typeof inspectedCommit).toBe('string');
        expect(inspected).toMatchObject({ eligible: true, safe: true, branch });

        // A new commit lands after the dialog inspected the safe branch.
        commitWork(path, 'late.txt');

        const result = await h.sendAsync('chat.delete', {
            chatId: chat.id,
            removeWorkspace: true,
            workspaceRemoval: {
                deleteBranch: true,
                expectedBranch: { name: inspected.branch!, commit: inspectedCommit },
            },
        });
        expect(refusal(result)?.code).toBe('conflict');
        expect(exists(chat.id)).toBe(true);
        expect(existsSync(path)).toBe(true);
        expect(git(repo, 'branch', '--list', branch!)).toContain(branch!);
    });

    test('inspects and deletes the checked-out branch when the worktree switched branches', async () => {
        const { h, repo, start, removal, exists } = await setup();
        const chat = await start();
        const { path, branch: originalBranch } = chat.workspace!;

        git(path, 'checkout', '-q', '-b', 'feature/switched');
        const switchedCommit = commitWork(path, 'switched.txt');

        const inspected = await removal(chat);
        expect(inspected).toMatchObject({
            eligible: true,
            safe: false,
            branch: 'feature/switched',
            branchCommit: switchedCommit,
            branchIntegrated: false,
        });

        const result = await h.sendAsync('chat.delete', {
            chatId: chat.id,
            removeWorkspace: true,
            workspaceRemoval: {
                deleteBranch: true,
                expectedBranch: { name: 'feature/switched', commit: switchedCommit },
            },
        });
        expect(result).toMatchObject({ ok: true });
        expect(exists(chat.id)).toBe(false);
        expect(existsSync(path)).toBe(false);
        expect(git(repo, 'branch', '--list', 'feature/switched')).toBe('');
        expect(git(repo, 'branch', '--list', originalBranch!)).toContain(originalBranch!);
    });
});

describe('side chats linked to a worktree', () => {
    test('idle side chats do not block archiving with worktree removal and detach back to the folder', async () => {
        const { h, project, store, start, removal, chatOf, send } = await setup();
        const chat = await start();
        const { path, id: workspaceId, folderId } = chat.workspace!;

        const { chat: sideChat } = (await h.okAsync('chat.create', {
            projectId: project.id,
            folderId,
            sideChat: true,
            workspace: { mode: 'existing', path },
        })) as { chat: Chat };
        expect(sideChat.workspace?.id).toBe(workspaceId);

        // Side chats themselves do not own a worktree.
        expect(await removal(sideChat)).toMatchObject({
            removable: false,
            eligible: false,
            blockedReason: 'Side chats do not own a worktree',
        });

        // The main chat still sees the worktree as removable despite the idle side chat.
        expect(await removal(chat)).toMatchObject({
            removable: true,
            eligible: true,
            safe: true,
            path,
        });

        const archived = await h.sendAsync('chat.setArchived', {
            chatId: chat.id,
            archived: true,
            removeWorkspace: true,
            workspaceRemoval: { deleteBranch: true },
        });
        expect(archived.ok).toBe(true);
        expect(existsSync(path)).toBe(false);
        expect(chatOf(chat.id).archivedAt).toBeDefined();

        // The side chat stays active and unarchived, detached back to the folder instead of pointing at the deleted tree.
        const detached = chatOf(sideChat.id);
        expect(detached.archivedAt).toBeUndefined();
        expect(detached.workspace).toBeUndefined();
        expect(detached.folderId).toBe(folderId);
        expect(chatsOfWorkspace(store.db, workspaceId)).toEqual([chat.id]);

        // Continuing the detached side chat runs in the folder without recreating the removed worktree.
        await send(detached, 'Follow up');
        expect(existsSync(path)).toBe(false);
    });

    test('detaching an already-started side chat resets its session and cwd so a follow-up reconstructs in the folder', async () => {
        const { h, project, store, start, chatOf, send } = await setup();
        const chat = await start();
        const { path, folderId } = chat.workspace!;

        const { chat: sideChat } = (await h.okAsync('chat.create', {
            projectId: project.id,
            folderId,
            sideChat: true,
            workspace: { mode: 'existing', path },
        })) as { chat: Chat };

        // Complete a turn in the side chat while it is attached to the worktree so it has a sessionId (and verify any stored run_work.cwd is cleared).
        const initialRun = await send(sideChat, 'Ask before archive');
        expect(initialRun.sessionId).toBeDefined();
        setRunWork(store.db, initialRun.id, { cwd: path });
        expect(getRunWork(store.db, initialRun.id).cwd).toBe(path);

        const archived = await h.sendAsync('chat.setArchived', {
            chatId: chat.id,
            archived: true,
            removeWorkspace: true,
            workspaceRemoval: { deleteBranch: true },
        });
        expect(archived.ok).toBe(true);
        expect(existsSync(path)).toBe(false);

        const detached = chatOf(sideChat.id);
        expect(detached.workspace).toBeUndefined();
        expect(getRunWork(store.db, initialRun.id).cwd).toBeUndefined();
        expect(getRun(store.db, initialRun.id)?.sessionId).toBe(MOVED_SESSION_PREFIX);

        // Sending another turn reconstructs in the main folder without recreating the deleted worktree.
        await send(detached, 'Ask after archive');
        expect(existsSync(path)).toBe(false);
    });

    test('deleting the last main chat with removeWorkspace detaches idle side chats and drops the workspace row', async () => {
        const { h, project, store, start, chatOf } = await setup();
        const chat = await start();
        const { path, id: workspaceId, folderId } = chat.workspace!;

        const { chat: sideChat } = (await h.okAsync('chat.create', {
            projectId: project.id,
            folderId,
            sideChat: true,
            workspace: { mode: 'existing', path },
        })) as { chat: Chat };

        const deleted = await h.sendAsync('chat.delete', {
            chatId: chat.id,
            removeWorkspace: true,
            workspaceRemoval: { deleteBranch: true },
        });
        expect(deleted.ok).toBe(true);
        expect(existsSync(path)).toBe(false);
        expect(chatOf(sideChat.id).workspace).toBeUndefined();
        expect(chatOf(sideChat.id).archivedAt).toBeUndefined();
        expect(listWorkspacesOfProject(store.db, project.id)).toEqual([]);
    });

    test('an actively running side chat still blocks worktree removal with eligible true', async () => {
        const hold = latch();
        let turn = 0;
        const script: Script = async function* ({ number, signal }) {
            turn++;
            yield { type: 'session', sessionId: `s${number}` };
            if (turn === 2) await hold.wait(signal);
            yield { type: 'text', delta: 'Done', done: false };
            yield { type: 'text', delta: '', done: true, messageId: `m${number}` };
            yield { type: 'done', result: 'Done' };
        };
        const { h, project, start, removal, refusal, chatOf, runOf } = await setup({ script });
        const chat = await start();
        const { path, folderId } = chat.workspace!;

        const { chat: sideChat } = (await h.okAsync('chat.create', {
            projectId: project.id,
            folderId,
            sideChat: true,
            workspace: { mode: 'existing', path },
        })) as { chat: Chat };

        h.ok('chat.send', { chatId: sideChat.id, text: 'Working in side chat' });
        await waitFor(() => {
            const runId = chatOf(sideChat.id).orchestratorRunId;
            return runId !== undefined && runOf(sideChat.id).status === 'running';
        }, 'side chat run to start');

        try {
            expect(await removal(chat)).toMatchObject({
                removable: false,
                eligible: true,
                blockedReason: 'A run is still working in this worktree',
            });

            const blocked = await h.sendAsync('chat.setArchived', {
                chatId: chat.id,
                archived: true,
                removeWorkspace: true,
                workspaceRemoval: { deleteBranch: true },
            });
            expect(refusal(blocked)?.code).toBe('conflict');
            expect(existsSync(path)).toBe(true);
        } finally {
            hold.release();
            await waitFor(() => runOf(sideChat.id).status === 'succeeded', 'side chat run to finish');
        }
    });

    test('worktree listing ignores side chats and workspace.remove detaches them', async () => {
        const { h, project, start, chatOf } = await setup();
        const chat = await start();
        const { path, folderId } = chat.workspace!;

        const { chat: sideChat } = (await h.okAsync('chat.create', {
            projectId: project.id,
            folderId,
            sideChat: true,
            workspace: { mode: 'existing', path },
        })) as { chat: Chat };

        // Archive the main chat without removing the worktree: only the idle side chat remains unarchived.
        h.ok('chat.setArchived', { chatId: chat.id, archived: true });

        const response = await h.fetch(`/v1/projects/${project.id}/worktrees`);
        expect(response.status).toBe(200);
        const groups = (await response.json()) as Array<{
            folderId: string;
            worktrees: Array<{ path: string; chats: Array<{ id: string; archived: boolean }>; blocked?: string }>;
        }>;
        const row = groups[0]!.worktrees.find(item => realpathSync(item.path) === realpathSync(path))!;
        expect(row.chats.map(item => item.id)).toEqual([chat.id]);
        expect(row.blocked).toBeUndefined();

        const removed = await h.sendAsync('workspace.remove', {
            projectId: project.id,
            folderId,
            path,
            deleteBranch: true,
        });
        expect(removed.ok).toBe(true);
        expect(existsSync(path)).toBe(false);
        expect(chatOf(sideChat.id).workspace).toBeUndefined();
        expect(chatOf(sideChat.id).archivedAt).toBeUndefined();
    });
});
