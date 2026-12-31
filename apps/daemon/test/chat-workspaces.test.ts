import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import {
    chmodSync,
    existsSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { join, sep } from 'node:path';
import { ROUTES, STOPPED_TOOL } from '@clowdy/protocol';

import { getChat } from '../src/db/chats';
import { listItems } from '../src/db/items';
import { getProject } from '../src/db/projects';
import { getRunWork } from '../src/db/runs';
import {
    chatsOfWorkspace,
    getWorkspace,
    insertWorkspace,
    listWorkspacesOfProject,
    updateWorkspace,
} from '../src/db/workspaces';
import { runLines } from '../src/domain/lines';
import { copySetupFiles, setupShell } from '../src/domain/workspaceSetup';
import {
    beginChatChange,
    chatKey,
    ensureWorktree,
    IDLE_WORKSPACE_MS,
    needsPreparing,
    ownsWorktree,
    placeOf,
    prepareWorkspace,
    projectSlug,
    samePlace,
    WORKSPACE_TOOL,
    workspaceLayout,
} from '../src/domain/workspaces';
import { SSH_ACCEPT_NEW_COMMAND } from '../src/git/cloneEngine';
import { baseOf } from '../src/git/state';
import { newId } from '../src/ids';
import { toolsFor } from '../src/runs/tools';
import {
    cleanTempDirs,
    command,
    git,
    latch,
    makeRepo,
    messageOf,
    ScriptEngine,
    SHORT_TIMINGS,
    scriptEngines,
    startHarness,
    tempDir,
    toolDeps,
    waitFor,
} from './helpers';

import type { Chat, CommandResult, Project, Run, StreamItem } from '@clowdy/protocol';
import type { Timings } from '../src/config';
import type { GitNetwork } from '../src/github/gitTransport';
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

/**
 * A clone of a bare `origin` that has `main` and `dev` (the clone's folder is `work`), so it has `origin/main`, `origin/dev` and an `origin/HEAD`. `seed` is the
 * repository the commits come from: a commit made there and pushed is new to the clone until it fetches.
 */
function cloneOfOrigin(root: string): { work: string; origin: string; seed: string } {
    const origin = join(root, 'origin.git');
    const seed = makeRepo(root, 'seed');

    git(root, 'init', '--bare', '-q', '-b', 'main', origin);
    git(seed, 'remote', 'add', 'origin', origin);
    git(seed, 'push', '-q', 'origin', 'main', 'main:dev');
    git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    git(root, 'clone', '-q', origin, 'shop-web');

    return { work: join(root, 'shop-web'), origin, seed };
}

/** Everything a person could lose in a worktree, as it is: its commit and branch, its changes and every file's bytes. */
function stateOf(path: string): Record<string, string> {
    const files = git(path, 'ls-files', '--cached', '--others', '--exclude-standard').split('\n').filter(Boolean);

    return {
        head: git(path, 'rev-parse', 'HEAD'),
        branch: git(path, 'branch', '--show-current'),
        status: git(path, 'status', '--porcelain'),
        stash: git(path, 'stash', 'list'),
        ...Object.fromEntries(files.map(file => [`file:${file}`, readFileSync(join(path, file), 'utf8')])),
    };
}

/** A daemon with a project of one repository (`Shop`, the folder `shop-web`, with a bare `origin` when asked) and an engine whose turns end at once. */
async function setup(options: { origin?: boolean; canFork?: boolean; script?: Script; timings?: Timings } = {}) {
    const engine = new ScriptEngine(options.script ?? finishing);

    engine.canFork = options.canFork ?? false;

    const h = await startHarness(options.timings ? { timings: options.timings } : {}, {
        engines: scriptEngines(engine),
    });

    harnesses.push(h);

    // Existing remote-oriented cases exercise Base branch mode explicitly.
    if (options.origin) h.ok('settings.setWorktreeStart', { value: 'base' });

    const root = tempDir('chat-workspaces');
    const remote = options.origin ? cloneOfOrigin(root) : undefined;
    const repo = remote?.work ?? makeRepo(root, 'shop-web');
    const { project } = h.ok('project.add', { name: 'Shop', folders: [repo] }) as { project: Project };
    const folder = project.folders[0];
    const { store } = h;
    const chatOf = (chatId: string) => getChat(store.db, chatId) as Chat;
    const runOf = (chatId: string) => h.run(chatOf(chatId).orchestratorRunId as string);
    const sentOf = (workspace: { path: string }) => engine.turns.filter(turn => turn.cwd === workspace.path);
    /** The folder's settings, as the Workspace dialog of Settings sets them. */
    const configure = (settings: {
        baseBranch?: string | null;
        setup?: { files?: string[]; command?: string } | null;
    }) =>
        h.ok('project.updateFolder', {
            projectId: project.id,
            folderId: folder.id,
            settings: settings.setup ? { ...settings, setup: { files: [], ...settings.setup } } : settings,
        });
    const create = (workspace?: unknown, extra: Record<string, unknown> = {}) =>
        h.sendAsync('chat.create', {
            projectId: project.id,
            ...(workspace !== undefined && { workspace }),
            ...extra,
        });
    const make = async (workspace?: unknown, extra: Record<string, unknown> = {}) =>
        (
            (await h.okAsync('chat.create', {
                projectId: project.id,
                ...(workspace !== undefined && { workspace }),
                ...extra,
            })) as {
                chat: Chat;
            }
        ).chat;
    /** Sends a message and waits until the chat's run has come to rest again, whatever way. */
    const send = async (chat: Chat, text: string, until: Run['status'] = 'succeeded') => {
        const before = chatOf(chat.id).orchestratorRunId === undefined ? undefined : runOf(chat.id).finishedAt;

        h.ok('chat.send', { chatId: chat.id, text });
        await waitFor(() => {
            const run = chatOf(chat.id).orchestratorRunId ? runOf(chat.id) : undefined;

            return run?.status === until && run.finishedAt !== before;
        }, `the turn on "${text}" to end as ${until}`);

        return runOf(chat.id);
    };
    const items = (chat: Chat): StreamItem[] => listItems(store.db, chatOf(chat.id).orchestratorRunId as string, 0);
    const stepOf = (chat: Chat) =>
        items(chat).flatMap(item =>
            item.body.kind === 'tool' && item.body.name === WORKSPACE_TOOL ? [item.body] : []
        );

    return {
        h,
        engine,
        remote,
        repo: folder.path,
        project,
        folder,
        store,
        chatOf,
        runOf,
        sentOf,
        configure,
        create,
        make,
        send,
        items,
        stepOf,
        root,
    };
}

describe('chat.create with a workspace', () => {
    test('returns canonical paths for simultaneous new worktrees before they exist', async () => {
        const root = tempDir('worktree-order-path');
        const target = join(root, 'actual');
        const link = join(root, 'link');
        mkdirSync(target);
        symlinkSync(target, link, 'dir');
        const h = await startHarness({ workspacesDir: join(link, 'workspaces') });
        harnesses.push(h);
        const repo = makeRepo(root, 'repo');
        const { project } = h.ok('project.add', { folders: [repo] }) as { project: Project };
        const [first, second] = (await Promise.all([
            h.okAsync('chat.create', { projectId: project.id, workspace: { mode: 'new' } }),
            h.okAsync('chat.create', { projectId: project.id, workspace: { mode: 'new' } }),
        ])) as [{ chat: Chat; workspaceOrderPath: string }, { chat: Chat; workspaceOrderPath: string }];
        expect(first.chat.workspace!.path).not.toBe(second.chat.workspace!.path);
        expect([first.workspaceOrderPath, second.workspaceOrderPath]).toEqual([
            placeOf(first.chat.workspace!.path),
            placeOf(second.chat.workspace!.path),
        ]);
        expect(first.workspaceOrderPath).not.toBe(first.chat.workspace!.path);
        expect(existsSync(first.workspaceOrderPath)).toBe(false);
    });

    test('the canonical creation path identifies a worktree after its last chat is deleted', async () => {
        const root = tempDir('worktree-order-delete');
        const target = join(root, 'actual');
        const link = join(root, 'link');
        mkdirSync(target);
        symlinkSync(target, link, 'dir');
        const h = await startHarness(
            { workspacesDir: join(link, 'workspaces') },
            { engines: scriptEngines(new ScriptEngine(finishing)) }
        );
        harnesses.push(h);
        const repo = makeRepo(root, 'repo');
        const { project } = h.ok('project.add', { folders: [repo] }) as { project: Project };
        const { chat, workspaceOrderPath } = (await h.okAsync('chat.create', {
            projectId: project.id,
            workspace: { mode: 'new' },
        })) as { chat: Chat; workspaceOrderPath: string };
        h.ok('chat.send', { chatId: chat.id, text: 'Start' });
        await waitFor(() => {
            const runId = getChat(h.store.db, chat.id)?.orchestratorRunId;
            return runId && h.run(runId).status === 'succeeded';
        }, 'the worktree to be prepared');
        h.ok('chat.delete', { chatId: chat.id });
        const response = await h.fetch(`/v1/projects/${project.id}/worktrees`);
        const groups = (await response.json()) as import('@clowdy/protocol').FolderWorktrees[];
        expect(groups[0].worktrees.map(tree => tree.path)).toContain(workspaceOrderPath);
        expect(getWorkspace(h.store.db, chat.workspace!.id)).toBeUndefined();
    });
    test("records a new worktree under the workspaces folder on a branch of the chat's own, pins the chat to its folder, and makes nothing on the disk", async () => {
        const { h, project, folder, chatOf, make } = await setup();
        const chat = await make({ mode: 'new' });
        const id8 = chat.id.slice(-8);
        const path = join(h.config.workspacesDir, 'shop', id8, 'shop-web');

        expect(chat.workspace).toEqual({
            id: expect.stringMatching(/^wks_/),
            folderId: folder.id,
            path,
            branch: `clowdy/${id8}`,
            managed: true,
            ready: false,
        });
        expect(chat.folderId).toBe(folder.id);
        expect(chatOf(chat.id)).toEqual(chat);
        expect(getWorkspace(h.store.db, chat.workspace!.id)).toMatchObject({
            projectId: project.id,
            folderId: folder.id,
            path,
            base: 'main',
            managed: true,
            ready: false,
        });
        expect(existsSync(h.config.workspacesDir)).toBe(false);
        expect(git(folder.path, 'worktree', 'list')).not.toContain('clowdy/');
        expect(needsPreparing(chat.workspace!)).toBe(true);
        expect(chatsOfWorkspace(h.store.db, chat.workspace!.id)).toEqual([chat.id]);
    });

    test('puts the branch under the prefix the choice names, a prefix with slashes included, and the first turn makes the worktree on it', async () => {
        const { h, make, send } = await setup();
        const plain = await make({ mode: 'new', branchPrefix: 'max' });
        const nested = await make({ mode: 'new', branchPrefix: ' team/max ' });

        expect(plain.workspace).toMatchObject({ branch: `max/${plain.id.slice(-8)}`, managed: true, ready: false });
        expect(nested.workspace?.branch).toBe(`team/max/${nested.id.slice(-8)}`);
        // The path does not follow the prefix: it is the chat's own, as ever.
        expect(plain.workspace?.path).toBe(join(h.config.workspacesDir, 'shop', plain.id.slice(-8), 'shop-web'));
        expect(getWorkspace(h.store.db, plain.workspace!.id)?.branch).toBe(plain.workspace!.branch!);

        await send(plain, 'Start');
        await send(nested, 'Start');
        expect(git(plain.workspace!.path, 'branch', '--show-current')).toBe(plain.workspace!.branch!);
        expect(git(nested.workspace!.path, 'branch', '--show-current')).toBe(nested.workspace!.branch!);
    });

    test('is on clowdy/<chat id8> when no prefix is given, or an empty one', async () => {
        const { make } = await setup();

        for (const choice of [
            { mode: 'new' },
            { mode: 'new', branchPrefix: '' },
            { mode: 'new', branchPrefix: '  ' },
            { mode: 'new', branchPrefix: 'clowdy' },
        ]) {
            const chat = await make(choice);

            expect(chat.workspace?.branch).toBe(`clowdy/${chat.id.slice(-8)}`);
        }
    });

    test('refuses a prefix git would not take at the start of a branch name, saying which rule, and creates nothing', async () => {
        const { h, create } = await setup();
        const refused: [prefix: string, message: string][] = [
            ['two words', 'The branch prefix cannot have a space or a control character'],
            ['a~b', 'The branch prefix cannot have any of ~ ^ : ? * [ \\ " < > |'],
            ['a..b', 'The branch prefix cannot have two dots in a row'],
            ['/max', 'The branch prefix cannot start with / . or -'],
            ['max/', 'The branch prefix cannot end with / or .'],
            ['max.lock', 'A part of the branch prefix cannot end with .lock'],
            ['-max', 'The branch prefix cannot start with / . or -'],
            ['x'.repeat(65), 'The branch prefix is longer than 64 characters'],
        ];

        for (const [branchPrefix, message] of refused) {
            expect(await create({ mode: 'new', branchPrefix })).toMatchObject({
                ok: false,
                error: { code: 'invalid', message },
            });
        }

        expect(h.store.db.query('SELECT COUNT(*) AS n FROM workspaces').get()).toEqual({ n: 0 });
        expect(h.store.db.query('SELECT COUNT(*) AS n FROM chats').get()).toEqual({ n: 0 });
    });

    test('takes only the prefixes git itself takes: what the daemon accepts, git accepts as a branch name', async () => {
        const { repo, make } = await setup();

        for (const branchPrefix of [
            'max',
            'team/max',
            'v1.2',
            'ivan/@home',
            'a-b_c',
            'ünïcode',
            '日本語',
            '@',
            'HEAD',
            'a/b/c/d',
            "it's",
            'a%b',
            'a{b',
            'a=b',
            'x'.repeat(64),
        ]) {
            const chat = await make({ mode: 'new', branchPrefix });

            expect(
                () => git(repo, 'check-ref-format', '--branch', chat.workspace!.branch!),
                branchPrefix
            ).not.toThrow();
        }
    });

    test('refuses a prefix that is the name of a branch the repository has, or a folder of one, since git cannot keep both', async () => {
        const { repo, create, make } = await setup();

        git(repo, 'branch', 'max');
        git(repo, 'branch', 'team/lead');

        expect(await create({ mode: 'new', branchPrefix: 'max' })).toMatchObject({
            ok: false,
            error: {
                code: 'invalid',
                message: 'This repository has a branch called max, so the branch prefix cannot be max',
            },
        });
        expect(await create({ mode: 'new', branchPrefix: 'max/inner' })).toMatchObject({
            ok: false,
            error: {
                code: 'invalid',
                message: 'This repository has a branch called max, so the branch prefix cannot be max/inner',
            },
        });
        expect(await create({ mode: 'new', branchPrefix: 'team/lead' })).toMatchObject({
            ok: false,
            error: {
                code: 'invalid',
                message: 'This repository has a branch called team/lead, so the branch prefix cannot be team/lead',
            },
        });
        // A folder of branches is no branch: `team/other` and `team` itself are fine.
        expect((await make({ mode: 'new', branchPrefix: 'team/other' })).workspace?.branch).toStartWith('team/other/');
        expect((await make({ mode: 'new', branchPrefix: 'team' })).workspace?.branch).toStartWith('team/');
        // The default prefix is no exception.
        git(repo, 'branch', 'clowdy');
        expect(await create({ mode: 'new' })).toMatchObject({
            ok: false,
            error: {
                code: 'invalid',
                message: 'This repository has a branch called clowdy, so the branch prefix cannot be clowdy',
            },
        });
    });

    test("puts the branch under the name the choice gives, in the folder of the chat's id8, and refuses a name git or Windows would not like or one that is taken", async () => {
        const { h, repo, create, make, send } = await setup();
        const named = await make({ mode: 'new', branchName: 'fix-login' });

        expect(named.workspace).toMatchObject({ branch: 'clowdy/fix-login', managed: true, ready: false });
        // The folder is the chat's own, as ever, whatever the branch is called.
        expect(named.workspace?.path).toBe(join(h.config.workspacesDir, 'shop', named.id.slice(-8), 'shop-web'));
        expect((await make({ mode: 'new', branchPrefix: 'max', branchName: 'a.b_c-1' })).workspace?.branch).toBe(
            'max/a.b_c-1'
        );

        await send(named, 'Start');
        expect(git(named.workspace!.path, 'branch', '--show-current')).toBe('clowdy/fix-login');

        for (const [branchName, message] of [
            ['', 'The branch name is empty'],
            ['Fix Login', 'lower-case letters'],
            ['-x', 'starts and ends'],
            ['x.', 'starts and ends'],
            ['a..b', 'two dots'],
            ['a.lock', '.lock'],
            ['con', 'device'],
            ['x'.repeat(49), 'longer than 48'],
        ] as const) {
            expect(await create({ mode: 'new', branchName })).toMatchObject({
                ok: false,
                error: { code: 'invalid', message: expect.stringContaining(message) },
            });
        }

        // The repository has it; another chat that is not made yet is to have it; the repository has branches below it, or a branch above it.
        expect(await create({ mode: 'new', branchName: 'fix-login' })).toMatchObject({
            ok: false,
            error: { code: 'invalid', message: expect.stringContaining('The branch name clowdy/fix-login is taken') },
        });
        await make({ mode: 'new', branchName: 'later' });
        expect(await create({ mode: 'new', branchName: 'later' })).toMatchObject({
            ok: false,
            error: { code: 'invalid', message: expect.stringContaining('is taken') },
        });
        git(repo, 'branch', 'clowdy/deep/er');
        expect(await create({ mode: 'new', branchName: 'deep' })).toMatchObject({
            ok: false,
            error: { code: 'invalid', message: expect.stringContaining('is taken') },
        });
        expect(await create({ mode: 'new', branchName: 'later/inner' })).toMatchObject({ ok: false });
    });

    test('takes the name of the branch of a new worktree only, over HTTP', async () => {
        const { h, project } = await setup();
        const post = async (workspace: unknown) =>
            (
                await h.fetch('/v1/commands', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify(command('chat.create', { projectId: project.id, workspace })),
                })
            ).status;

        expect(await post({ mode: 'new', branchName: 'fix-login' })).toBe(200);
        expect(await post({ mode: 'existing', path: '/x', branchName: 'fix-login' })).toBe(400);
        expect(await post({ mode: 'new', branchName: 'Not Right' })).toBe(400);
    });

    test('takes the prefix of a new worktree only: one that exists has none to give, over HTTP', async () => {
        const { h, project } = await setup();
        const post = async (workspace: unknown) =>
            (
                await h.fetch('/v1/commands', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify(command('chat.create', { projectId: project.id, workspace })),
                })
            ).status;

        expect(await post({ mode: 'existing', path: '/x', branchPrefix: 'max' })).toBe(400);
        expect(await post({ mode: 'new', branchPrefix: 'max' })).toBe(200);
        expect(await post({ mode: 'new', branchPrefix: 'two words' })).toBe(400);
    });

    test('uses the checkout branch by default, and lets the saved Base branch policy or an explicit base override it', async () => {
        const { h, repo, make, send, configure } = await setup();
        expect(await (await h.fetch('/v1/snapshot')).json()).toMatchObject({ worktreeStart: 'checkout' });
        configure({ baseBranch: 'main' });
        git(repo, 'switch', '-q', '-c', 'next');
        writeFileSync(join(repo, 'next.txt'), 'only on next\n');
        git(repo, 'add', '.');
        git(repo, 'commit', '-q', '-m', 'Next');

        const checkout = await make({ mode: 'new' });
        expect(getWorkspace(h.store.db, checkout.workspace!.id)?.base).toBe('next');
        await send(checkout, 'Start on next');
        expect(readFileSync(join(checkout.workspace!.path, 'next.txt'), 'utf8')).toBe('only on next\n');

        const explicit = await make({ mode: 'new', base: 'main' });
        expect(getWorkspace(h.store.db, explicit.workspace!.id)?.base).toBe('main');

        h.ok('settings.setWorktreeStart', { value: 'base' });
        expect(await (await h.fetch('/v1/snapshot')).json()).toMatchObject({ worktreeStart: 'base' });
        const based = await make({ mode: 'new' });
        expect(getWorkspace(h.store.db, based.workspace!.id)?.base).toBe('main');
        expect(getWorkspace(h.store.db, checkout.workspace!.id)?.base).toBe('next');

        h.ok('settings.setWorktreeStart', { value: 'checkout' });
        git(repo, 'switch', '--detach', '-q');
        expect(getWorkspace(h.store.db, (await make({ mode: 'new' })).workspace!.id)?.base).toBe('main');
    });

    test('takes the default branch of the repository as the base, or the one asked for, and keeps it on the row', async () => {
        const { h, make } = await setup({ origin: true });
        const byDefault = await make({ mode: 'new' });
        const asked = await make({ mode: 'new', base: 'origin/dev' });
        const local = await make({ mode: 'new', base: 'main' });

        expect(getWorkspace(h.store.db, byDefault.workspace!.id)?.base).toBe('origin/main');
        expect(getWorkspace(h.store.db, asked.workspace!.id)?.base).toBe('origin/dev');
        expect(getWorkspace(h.store.db, local.workspace!.id)?.base).toBe('main');
    });

    test("starts from the folder's own base branch when the repository has it, a remote's included, and the base of the choice still wins", async () => {
        const { h, repo, make, send, configure } = await setup({ origin: true });

        // A local branch with a commit of its own, so that the worktree can be told by where it started.
        git(repo, 'switch', '-q', '-c', 'develop');
        writeFileSync(join(repo, 'develop.txt'), 'only on develop\n');
        git(repo, 'add', '.');
        git(repo, 'commit', '-q', '-m', 'Develop');
        git(repo, 'switch', '-q', 'main');

        configure({ baseBranch: 'develop' });

        const local = await make({ mode: 'new' });

        expect(getWorkspace(h.store.db, local.workspace!.id)?.base).toBe('develop');
        await send(local, 'Start on develop');
        expect(git(local.workspace!.path, 'rev-parse', 'HEAD')).toBe(git(repo, 'rev-parse', 'develop'));
        expect(readFileSync(join(local.workspace!.path, 'develop.txt'), 'utf8')).toBe('only on develop\n');

        configure({ baseBranch: 'origin/dev' });
        expect(getWorkspace(h.store.db, (await make({ mode: 'new' })).workspace!.id)?.base).toBe('origin/dev');

        // The person's choice in the draft is the base, whatever the folder's setting says.
        expect(getWorkspace(h.store.db, (await make({ mode: 'new', base: 'main' })).workspace!.id)?.base).toBe('main');
        expect(getWorkspace(h.store.db, (await make({ mode: 'new', base: 'origin/main' })).workspace!.id)?.base).toBe(
            'origin/main'
        );
    });

    test('skips a base branch the repository does not have, a tag, a deleted branch and a revision included, and takes the default one', async () => {
        const { h, repo, make, configure } = await setup({ origin: true });
        const baseOfNext = async () => getWorkspace(h.store.db, (await make({ mode: 'new' })).workspace!.id)?.base;

        git(repo, 'tag', 'v1');
        git(repo, 'branch', 'later');

        for (const baseBranch of ['nowhere', 'v1', 'refs/heads/main', 'main~1', 'origin/missing', 'dev']) {
            configure({ baseBranch });
            expect(await baseOfNext(), baseBranch).toBe('origin/main');
        }

        // A branch that was there and is deleted, and a setting that is cleared.
        configure({ baseBranch: 'later' });
        expect(await baseOfNext()).toBe('later');
        git(repo, 'branch', '-D', 'later');
        expect(await baseOfNext()).toBe('origin/main');
        configure({ baseBranch: null });
        expect(await baseOfNext()).toBe('origin/main');
    });

    test('takes the base by the rule the git endpoint uses: chat.create and baseOf agree', async () => {
        const { h, repo, project, folder, make, configure } = await setup({ origin: true });

        git(repo, 'tag', 'v1');
        git(repo, 'branch', 'develop');

        for (const baseBranch of ['develop', 'origin/dev', 'main', 'origin/main', 'v1', 'gone', 'dev', 'origin/HEAD']) {
            configure({ baseBranch });

            const current = getProject(h.store.db, project.id)!.folders.find(candidate => candidate.id === folder.id)!;

            expect(getWorkspace(h.store.db, (await make({ mode: 'new' })).workspace!.id)?.base, baseBranch).toBe(
                await baseOf(current)
            );
        }
    });

    test('refuses a base that is not a branch of the repository: a tag, a name that exists only on a remote, a missing one', async () => {
        const { h, repo, create } = await setup({ origin: true });

        git(repo, 'tag', 'v1');

        // A base is a branch's own name: not a revision that git would read from it (`main~1`, `main^`, `main@{1}`, the commit of a tag).
        for (const base of [
            'v1',
            'dev',
            'nowhere',
            'refs/heads/main',
            '--help',
            'main~1',
            'main^',
            'main@{1}',
            'origin/main~0',
            'main^{commit}',
        ]) {
            expect(await create({ mode: 'new', base })).toMatchObject({
                ok: false,
                error: { code: 'invalid', message: `${base} is not a branch of this repository` },
            });
        }

        // Not even the commit of a branch, spelled as a hash: only the short hash of a detached HEAD is a base.
        expect(await create({ mode: 'new', base: git(repo, 'rev-parse', '--short', 'main') })).toMatchObject({
            ok: false,
            error: { code: 'invalid' },
        });
        expect(h.store.db.query('SELECT COUNT(*) AS n FROM workspaces').get()).toEqual({ n: 0 });
        expect(h.store.db.query('SELECT COUNT(*) AS n FROM chats').get()).toEqual({ n: 0 });
    });

    test('takes the short hash of a detached HEAD as a commit, and no other hash', async () => {
        const { h, repo, make, create } = await setup();
        const first = git(repo, 'rev-parse', '--short', 'HEAD');

        writeFileSync(join(repo, 'more.txt'), 'more\n');
        git(repo, 'add', '.');
        git(repo, 'commit', '-q', '-m', 'More');
        git(repo, 'checkout', '-q', '--detach');

        const head = git(repo, 'rev-parse', '--short', 'HEAD');

        expect(getWorkspace(h.store.db, (await make({ mode: 'new', base: head })).workspace!.id)?.base).toBe(head);
        // A commit that is not the one checked out is not a branch either.
        expect(await create({ mode: 'new', base: first })).toMatchObject({ ok: false, error: { code: 'invalid' } });
    });

    test('refuses a folder that is not the root of a repository, and a repository with no commit, creating nothing', async () => {
        const { h, project, root, create } = await setup();
        const monorepo = makeRepo(root, 'monorepo');
        const inside = join(monorepo, 'packages');
        const plain = join(root, 'notes');
        const empty = join(root, 'empty');

        mkdirSync(inside);
        mkdirSync(plain);
        mkdirSync(empty);
        git(empty, 'init', '-q', '-b', 'main');

        const folders = (
            h.ok('project.update', {
                projectId: project.id,
                folders: [{ id: project.folders[0].id }, { path: inside }, { path: plain }, { path: empty }],
            }) as { project: Project }
        ).project.folders;
        const message = 'A worktree needs the root of a git repository, and this folder is not one';

        // A worktree is made of the whole repository: a folder below its root has none of its own.
        expect(await create({ mode: 'new' }, { folderId: folders[1].id })).toMatchObject({
            ok: false,
            error: { code: 'invalid', message },
        });
        expect(await create({ mode: 'new' }, { folderId: folders[2].id })).toMatchObject({
            ok: false,
            error: { code: 'invalid', message },
        });
        expect(await create({ mode: 'new' }, { folderId: folders[3].id })).toMatchObject({
            ok: false,
            error: { code: 'invalid', message: 'The repository has no commit to start a worktree from' },
        });
        expect(h.store.db.query('SELECT COUNT(*) AS n FROM workspaces').get()).toEqual({ n: 0 });
        expect(h.store.db.query('SELECT COUNT(*) AS n FROM chats').get()).toEqual({ n: 0 });
    });

    test('refuses a folder that is gone from the disk as missing, not as a git that did not answer, creating nothing', async () => {
        const { h, project, root, create } = await setup();
        const gone = makeRepo(root, 'gone');
        const folders = (
            h.ok('project.update', {
                projectId: project.id,
                folders: [{ id: project.folders[0].id }, { path: gone }],
            }) as { project: Project }
        ).project.folders;

        rmSync(gone, { recursive: true });

        for (const workspace of [{ mode: 'new' }, { mode: 'existing', path: join(root, 'gone-tree') }]) {
            expect(await create(workspace, { folderId: folders[1].id })).toMatchObject({
                ok: false,
                error: { code: 'invalid', message: `The folder ${folders[1].path} is missing` },
            });
        }

        expect(h.store.db.query('SELECT COUNT(*) AS n FROM workspaces').get()).toEqual({ n: 0 });
        expect(h.store.db.query('SELECT COUNT(*) AS n FROM chats').get()).toEqual({ n: 0 });
    });

    test("makes the workspace for the folder the chat is made in, not the main one, and refuses a worktree of another folder's repository", async () => {
        const { h, project, repo, root, make, create } = await setup();
        const api = makeRepo(root, 'shop-api');
        const folders = (
            h.ok('project.update', {
                projectId: project.id,
                folders: [{ id: project.folders[0].id }, { path: api }],
            }) as { project: Project }
        ).project.folders;
        const other = join(root, 'shop-api-tree');

        git(api, 'worktree', 'add', '-q', '-b', 'tree', other);

        const chat = await make({ mode: 'new' }, { folderId: folders[1].id });

        expect(chat.folderId).toBe(folders[1].id);
        expect(chat.workspace).toMatchObject({
            folderId: folders[1].id,
            path: join(h.config.workspacesDir, 'shop', chat.id.slice(-8), 'shop-api'),
        });
        expect((await make({ mode: 'existing', path: other }, { folderId: folders[1].id })).workspace).toMatchObject({
            folderId: folders[1].id,
            path: realpathSync(other),
            managed: false,
            ready: true,
        });
        expect(await create({ mode: 'existing', path: other })).toMatchObject({
            ok: false,
            error: { code: 'invalid', message: `${other} is not a worktree of this repository` },
        });
        expect(await create({ mode: 'existing', path: repo }, { folderId: folders[1].id })).toMatchObject({
            ok: false,
            error: { code: 'invalid' },
        });
    });

    test("records a worktree git lists as found, ready and not Clowdy's, and has the chats that pick it share one row", async () => {
        const { h, repo, root, make } = await setup();
        const tree = join(root, 'feature-tree');

        git(repo, 'worktree', 'add', '-q', '-b', 'feature', tree);

        const first = await make({ mode: 'existing', path: tree });
        const second = await make({ mode: 'existing', path: join(tree, '..', 'feature-tree') });

        expect(first.workspace).toEqual({
            id: expect.stringMatching(/^wks_/),
            folderId: first.folderId!,
            path: realpathSync(tree),
            branch: 'feature',
            managed: false,
            ready: true,
        });
        expect(second.workspace).toEqual(first.workspace);
        expect(listWorkspacesOfProject(h.store.db, first.projectId)).toHaveLength(1);
        expect(chatsOfWorkspace(h.store.db, first.workspace!.id)).toEqual([first.id, second.id]);
        expect(needsPreparing(first.workspace!)).toBe(false);
    });

    test('answers a repeat of the request with the first answer, while git is read and after, and makes one chat and one worktree row', async () => {
        const { h, root, repo, project, create } = await setup();
        const tree = join(root, 'feature-tree');

        git(repo, 'worktree', 'add', '-q', '-b', 'feature', tree);

        const chats = () =>
            (h.store.db.query('SELECT COUNT(*) AS n FROM chats WHERE project_id = ?').get(project.id) as { n: number })
                .n;
        const before = chats();

        for (const workspace of [{ mode: 'new' }, { mode: 'existing', path: tree }]) {
            const requestId = `replay-${workspace.mode}`;
            const [first, racing] = await Promise.all([
                create(workspace, { requestId }),
                create(workspace, { requestId }),
            ]);
            const later = await create(workspace, { requestId });

            expect(first).toMatchObject({ ok: true, requestId });
            expect(racing).toEqual(first);
            expect(later).toEqual(first);
        }

        expect(chats()).toBe(before + 2);
        expect(listWorkspacesOfProject(h.store.db, project.id)).toHaveLength(2);
    });

    test('refuses a path that git does not list as a worktree of the folder, the folder itself, a relative path and a worktree that is gone', async () => {
        const { h, repo, root, create } = await setup();
        const stray = join(root, 'stray');
        const gone = join(root, 'gone-tree');

        mkdirSync(stray);
        git(repo, 'worktree', 'add', '-q', '-b', 'gone', gone);
        rmSync(gone, { recursive: true });

        expect(await create({ mode: 'existing', path: stray })).toMatchObject({
            ok: false,
            error: { code: 'invalid', message: `${stray} is not a worktree of this repository` },
        });
        expect(await create({ mode: 'existing', path: join(repo, '.git') })).toMatchObject({
            ok: false,
            error: { code: 'invalid' },
        });
        expect(await create({ mode: 'existing', path: repo })).toMatchObject({
            ok: false,
            error: { code: 'invalid', message: 'That is the folder itself, not a worktree of it' },
        });
        expect(await create({ mode: 'existing', path: 'feature-tree' })).toMatchObject({
            ok: false,
            error: { code: 'invalid', message: 'The path of a worktree must be absolute' },
        });
        expect(await create({ mode: 'existing', path: gone })).toMatchObject({
            ok: false,
            error: { code: 'invalid', message: `The worktree ${gone} is gone from the disk` },
        });
        expect(h.store.db.query('SELECT COUNT(*) AS n FROM workspaces').get()).toEqual({ n: 0 });
    });

    test('refuses over HTTP a choice that is neither a new worktree nor an existing one', async () => {
        const { h, project } = await setup();
        const post = async (workspace: unknown) => {
            const response = await h.fetch('/v1/commands', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(command('chat.create', { projectId: project.id, workspace })),
            });

            return response.status;
        };

        expect(await post({ mode: 'other' })).toBe(400);
        expect(await post({ mode: 'new', path: '/x' })).toBe(400);
        expect(await post({ mode: 'existing' })).toBe(400);
        expect(await post({ mode: 'new', base: '' })).toBe(400);
        expect(await post({ mode: 'new' })).toBe(200);
    });
});

describe('workspace.open', () => {
    /** A repository's worktree made by hand, as a person or another tool makes one. */
    const addTree = (repo: string, root: string, name: string) => {
        const tree = join(root, name);

        git(repo, 'worktree', 'add', '-q', '-b', name, tree);

        return tree;
    };
    const open = (h: Harness, projectId: string, path: string, extra: Record<string, unknown> = {}) =>
        h.send('workspace.open', { projectId, path, ...extra });

    test('answers the row of a worktree git lists, found and ready, with no chat, and the places read the worktree through it', async () => {
        const { h, project, folder, repo, root } = await setup();
        const tree = addTree(repo, root, 'feature-tree');

        writeFileSync(join(tree, 'only-here.txt'), 'x\n');

        const { workspace } = h.ok('workspace.open', { projectId: project.id, path: tree }) as {
            workspace: Chat['workspace'];
        };

        expect(workspace).toEqual({
            id: expect.stringMatching(/^wks_/),
            folderId: folder.id,
            path: realpathSync(tree),
            branch: 'feature-tree',
            managed: false,
            ready: true,
        });
        expect(chatsOfWorkspace(h.store.db, workspace!.id)).toEqual([]);
        // Asking again answers the same row, however the path is spelled.
        expect(
            (
                h.ok('workspace.open', {
                    projectId: project.id,
                    path: join(tree, '..', 'feature-tree'),
                    folderId: folder.id,
                }) as { workspace: Chat['workspace'] }
            ).workspace
        ).toEqual(workspace);
        expect(listWorkspacesOfProject(h.store.db, project.id)).toHaveLength(1);
        expect(h.store.db.query('SELECT SUM(worktrees) AS n FROM usage_totals').get()).toEqual({ n: 1 });

        // The file system reads the worktree through the row before any chat works there.
        const listed = (await (
            await h.fetch(`/v1/projects/${project.id}/fs/list?folderId=${folder.id}&workspaceId=${workspace!.id}&path=`)
        ).json()) as Array<{ path: string }>;

        expect(listed.map(entry => entry.path)).toContain('only-here.txt');
    });

    test('is the row the chat made with the same path later shares, so the id is the same before and after the first message', async () => {
        const { h, project, repo, root, make, send } = await setup();
        const tree = addTree(repo, root, 'feature-tree');
        const { workspace } = h.ok('workspace.open', { projectId: project.id, path: tree }) as {
            workspace: NonNullable<Chat['workspace']>;
        };
        const chat = await make({ mode: 'existing', path: tree });

        expect(chat.workspace).toEqual(workspace);
        expect(chatsOfWorkspace(h.store.db, workspace.id)).toEqual([chat.id]);
        expect(listWorkspacesOfProject(h.store.db, project.id)).toHaveLength(1);
        // The other way round: the row a chat made is the one a page is given.
        expect(
            (h.ok('workspace.open', { projectId: project.id, path: tree }) as { workspace: Chat['workspace'] })
                .workspace
        ).toEqual(workspace);
        // A worktree Clowdy made for a chat is the chat's own row, whoever asks, once its first turn has made it; before that git does not list it.
        const own = await make({ mode: 'new' });

        expect(open(h, project.id, own.workspace!.path)).toMatchObject({ ok: false, error: { code: 'invalid' } });

        await send(own, 'Work on it');

        expect(
            (
                h.ok('workspace.open', { projectId: project.id, path: own.workspace!.path }) as {
                    workspace: Chat['workspace'];
                }
            ).workspace
        ).toEqual({ ...own.workspace!, ready: true });
        expect(listWorkspacesOfProject(h.store.db, project.id)).toHaveLength(2);
    });

    test('takes the folder of the project it is asked for, and the main one when none is named', async () => {
        const { h, project, root } = await setup();
        const api = makeRepo(root, 'shop-api');
        const folders = (
            h.ok('project.update', {
                projectId: project.id,
                folders: [{ id: project.folders[0].id }, { path: api }],
            }) as { project: Project }
        ).project.folders;
        const tree = addTree(api, root, 'api-tree');

        expect(
            (
                h.ok('workspace.open', { projectId: project.id, path: tree, folderId: folders[1].id }) as {
                    workspace: Chat['workspace'];
                }
            ).workspace
        ).toMatchObject({ folderId: folders[1].id, path: realpathSync(tree) });
        expect(open(h, project.id, tree)).toMatchObject({
            ok: false,
            error: { code: 'invalid', message: `${tree} is not a worktree of this repository` },
        });
    });

    test('refuses what chat.create refuses of an existing worktree, and makes no row', async () => {
        const { h, project, repo, root } = await setup();
        const stray = join(root, 'stray');
        const gone = addTree(repo, root, 'gone-tree');
        const initializing = addTree(repo, root, 'initializing-tree');

        mkdirSync(stray);
        rmSync(gone, { recursive: true });
        git(repo, 'worktree', 'lock', '--reason', 'initializing', initializing);

        expect(open(h, project.id, stray)).toMatchObject({
            ok: false,
            error: { code: 'invalid', message: `${stray} is not a worktree of this repository` },
        });
        expect(open(h, project.id, repo)).toMatchObject({
            ok: false,
            error: { code: 'invalid', message: 'That is the folder itself, not a worktree of it' },
        });
        expect(open(h, project.id, 'feature-tree')).toMatchObject({
            ok: false,
            error: { code: 'invalid', message: 'The path of a worktree must be absolute' },
        });
        expect(open(h, project.id, gone)).toMatchObject({
            ok: false,
            error: { code: 'invalid', message: `The worktree ${gone} is gone from the disk` },
        });
        expect(open(h, project.id, initializing)).toMatchObject({ ok: false, error: { code: 'conflict' } });
        expect(open(h, project.id, stray, { folderId: 'fld_unknown' })).toMatchObject({
            ok: false,
            error: { code: 'invalid' },
        });
        expect(open(h, 'prj_unknown', stray)).toMatchObject({ ok: false, error: { code: 'not_found' } });
        expect(h.store.db.query('SELECT COUNT(*) AS n FROM workspaces').get()).toEqual({ n: 0 });
        expect(h.store.db.query('SELECT TOTAL(worktrees) AS n FROM usage_totals').get()).toEqual({ n: 0 });
    });

    test('refuses a folder of another project and a folder that is no repository', async () => {
        const { h, project, root, repo } = await setup();
        const tree = addTree(repo, root, 'feature-tree');
        const plain = join(root, 'notes');

        mkdirSync(plain);

        const { project: other } = h.ok('project.add', { name: 'Notes', folders: [plain] }) as { project: Project };

        // The folder of Notes is not one of Shop's, and Notes' own folder has no repository to list worktrees of.
        expect(open(h, project.id, tree, { folderId: other.folders[0].id })).toMatchObject({
            ok: false,
            error: { code: 'invalid' },
        });
        expect(open(h, other.id, tree)).toMatchObject({
            ok: false,
            error: {
                code: 'invalid',
                message: 'A worktree needs the root of a git repository, and this folder is not one',
            },
        });
        expect(h.store.db.query('SELECT COUNT(*) AS n FROM workspaces').get()).toEqual({ n: 0 });
    });

    test('drops, when it is asked, the rows of the project that nobody uses and Clowdy did not make once a day has passed, and nothing else', async () => {
        const { h, project, folder, repo, root, make } = await setup();
        const idle = addTree(repo, root, 'idle-tree');
        const young = addTree(repo, root, 'young-tree');
        const used = addTree(repo, root, 'used-tree');
        const fresh = addTree(repo, root, 'fresh-tree');
        const shelved = addTree(repo, root, 'shelved-tree');
        const rowOf = (path: string) =>
            (h.ok('workspace.open', { projectId: project.id, path }) as { workspace: NonNullable<Chat['workspace']> })
                .workspace;
        const old = Date.now() - IDLE_WORKSPACE_MS - 60_000;
        const age = (id: string, createdAt: number) =>
            h.store.db.query('UPDATE workspaces SET created_at = ? WHERE id = ?').run(createdAt, id);
        const ids = () => listWorkspacesOfProject(h.store.db, project.id).map(record => record.id);

        const idleRow = rowOf(idle);
        const youngRow = rowOf(young);
        const usedRow = rowOf(used);

        await make({ mode: 'existing', path: used });

        // A chat that was put away still works in its worktree: it keeps the row too.
        const shelvedRow = rowOf(shelved);
        const shelvedChat = await make({ mode: 'existing', path: shelved });

        h.ok('chat.setArchived', { chatId: shelvedChat.id, archived: true });
        age(shelvedRow.id, old);
        // A worktree Clowdy made whose chat is gone: kept, whoever removes it knows it.
        const managedId = newId('wks');

        insertWorkspace(h.store.db, {
            id: managedId,
            projectId: project.id,
            folderId: folder.id,
            path: join(h.config.workspacesDir, 'shop', 'x', 'shop-web'),
            base: 'main',
            managed: true,
            ready: true,
            createdAt: old,
        });
        age(idleRow.id, old);
        age(usedRow.id, old);
        age(youngRow.id, Date.now() - IDLE_WORKSPACE_MS + 60_000);

        // A project of its own has its own rows, which a call for Shop leaves alone.
        const notes = makeRepo(root, 'notes-repo');
        const { project: other } = h.ok('project.add', { name: 'Notes', folders: [notes] }) as { project: Project };
        const otherTree = addTree(notes, root, 'notes-tree');
        const otherRow = (
            h.ok('workspace.open', { projectId: other.id, path: otherTree }) as {
                workspace: NonNullable<Chat['workspace']>;
            }
        ).workspace;

        age(otherRow.id, old);

        rowOf(fresh);

        expect(ids()).not.toContain(idleRow.id);
        expect(ids()).toEqual(expect.arrayContaining([youngRow.id, usedRow.id, shelvedRow.id, managedId]));
        expect(getWorkspace(h.store.db, otherRow.id)).toBeDefined();
        // The worktree on the disk is not touched.
        expect(existsSync(idle)).toBe(true);
        // Asking for the dropped worktree again makes a new row.
        expect(rowOf(idle).id).not.toBe(idleRow.id);
    });

    test('answers a repeated request with the first answer, and refuses a request the schema does not know over HTTP', async () => {
        const { h, project, repo, root } = await setup();
        const tree = addTree(repo, root, 'feature-tree');
        const same = command('workspace.open', { projectId: project.id, path: tree });
        const post = async (body: unknown) => {
            const response = await h.fetch('/v1/commands', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body),
            });

            return {
                status: response.status,
                body: (await response.json()) as { data?: { workspace: { id: string } } },
            };
        };
        const first = await post(same);
        const again = await post(same);

        expect(first.status).toBe(200);
        expect(again.body).toEqual(first.body);
        expect((await post(command('workspace.open', { projectId: project.id }))).status).toBe(400);
        expect((await post(command('workspace.open', { projectId: project.id, path: '' }))).status).toBe(400);
    });
});

describe('Prepare workspace', () => {
    test("makes the worktree at the chat's first turn from the default branch, and the agent starts in it", async () => {
        const { h, engine, repo, store, chatOf, make, send, stepOf } = await setup();
        const chat = await make({ mode: 'new' });
        const { path, branch } = chat.workspace!;
        const cursor = h.store.headCursor();

        await send(chat, 'Fix the page');

        expect(engine.turns.map(turn => turn.cwd)).toEqual([path]);
        expect(existsSync(join(path, 'README.md'))).toBe(true);
        expect(git(path, 'branch', '--show-current')).toBe(branch!);
        expect(git(path, 'rev-parse', 'HEAD')).toBe(git(repo, 'rev-parse', 'main'));
        expect(git(repo, 'branch', '--show-current')).toBe('main');
        expect(git(repo, 'status', '--porcelain')).toBe('');
        expect(git(repo, 'worktree', 'list', '--porcelain')).toContain(`branch refs/heads/${branch}`);
        expect(chatOf(chat.id).workspace).toMatchObject({ path, ready: true });
        expect(getWorkspace(store.db, chat.workspace!.id)?.ready).toBe(true);

        const [step] = stepOf(chat);

        expect(stepOf(chat)).toHaveLength(1);
        expect(step).toMatchObject({
            kind: 'tool',
            toolCallId: `workspace:${chat.workspace!.id}`,
            name: 'workspace',
            state: 'done',
            input: { path, branch, base: 'main' },
        });
        expect(step.output).toContain(`Preparing worktree (new branch '${branch}')`);
        expect(step.output).toContain('HEAD is now at');

        // It comes before everything the agent says, and after the person's message.
        expect(h.run(chatOf(chat.id).orchestratorRunId as string).status).toBe('succeeded');
        expect(listItems(store.db, chatOf(chat.id).orchestratorRunId as string, 0).map(item => item.body.kind)).toEqual(
            ['user', 'tool', 'assistant']
        );

        // It is published as it runs, and the chat is published once it is ready.
        const events = h.published(cursor);
        const steps = events.flatMap(event =>
            event.data.type === 'stream.item' &&
            event.data.item.body.kind === 'tool' &&
            event.data.item.body.name === 'workspace'
                ? [event.data.item.body.state]
                : []
        );
        const upserted = events.flatMap(event =>
            event.data.type === 'chat.upserted' && event.data.chat.id === chat.id ? [event.data.chat] : []
        );

        expect(steps[0]).toBe('running');
        expect(steps.at(-1)).toBe('done');
        expect(upserted.at(-1)?.workspace?.ready).toBe(true);
    });

    test("starts the branch from the base the chat chose, a remote's fetched first", async () => {
        const { remote, engine, repo, make, send } = await setup({ origin: true });
        const { seed } = remote!;

        writeFileSync(join(seed, 'news.txt'), 'new on the remote\n');
        git(seed, 'add', '.');
        git(seed, 'commit', '-q', '-m', 'News');
        git(seed, 'push', '-q', 'origin', 'main');

        const behind = git(repo, 'rev-parse', 'origin/main');
        const chat = await make({ mode: 'new' });

        await send(chat, 'Start');

        expect(git(chat.workspace!.path, 'rev-parse', 'HEAD')).toBe(git(seed, 'rev-parse', 'HEAD'));
        expect(git(chat.workspace!.path, 'rev-parse', 'HEAD')).not.toBe(behind);
        expect(readFileSync(join(chat.workspace!.path, 'news.txt'), 'utf8')).toBe('new on the remote\n');
        // The branch has no upstream: a push of it would not go to `main`.
        expect(
            Bun.spawnSync(['git', 'rev-parse', '--abbrev-ref', `${chat.workspace!.branch}@{upstream}`], {
                cwd: repo,
                stderr: 'pipe',
            }).exitCode
        ).not.toBe(0);
        expect(engine.turns[0].cwd).toBe(chat.workspace!.path);

        const dev = await make({ mode: 'new', base: 'origin/dev' });

        await send(dev, 'Start on dev');
        expect(git(dev.workspace!.path, 'rev-parse', 'HEAD')).toBe(git(repo, 'rev-parse', 'origin/dev'));
    });

    describe('from a local base', () => {
        /** The clone on `main`, which somebody has moved on origin since. */
        async function behind(script?: Script) {
            const context = await setup({ origin: true, ...(script && { script }) });
            const { seed } = context.remote!;

            context.h.ok('settings.setWorktreeStart', { value: 'checkout' });
            const old = git(context.repo, 'rev-parse', 'main');
            git(seed, 'commit', '--allow-empty', '-q', '-m', 'News');
            git(seed, 'push', '-q', 'origin', 'main');

            return { ...context, old, fresh: git(seed, 'rev-parse', 'HEAD') };
        }

        const headOf = (path: string) => git(path, 'rev-parse', 'HEAD');

        test('starts from what origin has and brings the clean main checkout up too', async () => {
            const { repo, store, make, send, stepOf, fresh } = await behind();
            const chat = await make({ mode: 'new' });

            expect(getWorkspace(store.db, chat.workspace!.id)?.base).toBe('main');
            await send(chat, 'Start');

            expect(headOf(chat.workspace!.path)).toBe(fresh);
            expect(headOf(repo)).toBe(fresh);
            expect(git(repo, 'branch', '--show-current')).toBe('main');
            expect(git(repo, 'status', '--porcelain')).toBe('');
            expect(stepOf(chat)[0].output).toContain('Updated the local main to origin/main');
        });

        test('is moved without a checkout when it is checked out nowhere', async () => {
            const { repo, make, send, fresh } = await behind();

            git(repo, 'switch', '-q', '-c', 'other');
            const chat = await make({ mode: 'new', base: 'main' });
            await send(chat, 'Start');

            expect(headOf(chat.workspace!.path)).toBe(fresh);
            expect(git(repo, 'rev-parse', 'main')).toBe(fresh);
            expect(git(repo, 'branch', '--show-current')).toBe('other');
        });

        test('is not moved to the branch it was made from when that is what it tracks', async () => {
            const { repo, make, send, old, fresh } = await behind();

            git(repo, 'branch', '-q', '--track', 'feat', 'origin/main');
            git(repo, 'fetch', '-q', 'origin');
            expect(git(repo, 'config', 'branch.feat.merge')).toBe('refs/heads/main');
            expect(git(repo, 'rev-parse', 'origin/main')).toBe(fresh);

            const chat = await make({ mode: 'new', base: 'feat' });
            await send(chat, 'Start');

            expect(headOf(chat.workspace!.path)).toBe(old);
            expect(git(repo, 'rev-parse', 'feat')).toBe(old);
        });

        test.each([undefined, 'ssh -i mine'])('fetches without asking anything (core.sshCommand: %s)', async own => {
            const { repo, root, fresh } = await behind();
            const seen: Record<string, string>[] = [];
            const network: GitNetwork = {
                run: (_target, _kind, env, run) => {
                    seen.push(env);
                    return run([], env, 'origin');
                },
            };

            if (own) git(repo, 'config', 'core.sshCommand', own);
            const path = join(root, 'quiet');
            await ensureWorktree({
                folder: repo,
                path,
                branch: 'quiet',
                base: 'main',
                managed: true,
                log: () => undefined,
                network,
            });

            expect(headOf(path)).toBe(fresh);
            expect(seen).toHaveLength(1);
            expect(seen[0]).toMatchObject({ GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' });
            // `GIT_SSH_COMMAND` would win over the person's own `core.sshCommand`.
            const inherited = process.env.GIT_SSH_COMMAND;
            expect(seen[0].GIT_SSH_COMMAND).toBe((own ? inherited : (inherited ?? SSH_ACCEPT_NEW_COMMAND)) as string);
        });

        test('starts from what origin has and leaves a main checkout with changes alone', async () => {
            const { repo, make, send, old, fresh } = await behind();

            writeFileSync(join(repo, 'draft.txt'), 'draft\n');
            const chat = await make({ mode: 'new' });
            await send(chat, 'Start');

            expect(headOf(chat.workspace!.path)).toBe(fresh);
            expect(headOf(repo)).toBe(old);
            expect(git(repo, 'status', '--porcelain')).toBe('?? draft.txt');
        });

        test('leaves the main checkout alone while a chat of another project works in it', async () => {
            const gate = latch();
            let repoPath: string | undefined;
            const { h, repo, make, send, chatOf, runOf, old, fresh } = await behind(async function* (turn) {
                if (turn.options.cwd === repoPath) await gate.wait(turn.signal);
                yield { type: 'session', sessionId: `s${turn.number}` };
                yield { type: 'done', result: 'Done' };
            });
            repoPath = repo;
            const other = h.ok('project.add', { name: 'Same folder', folders: [repo] }) as { project: Project };
            const { chat: busy } = (await h.okAsync('chat.create', { projectId: other.project.id })) as { chat: Chat };

            h.ok('chat.send', { chatId: busy.id, text: 'Hold' });
            await waitFor(
                () => chatOf(busy.id).orchestratorRunId !== undefined && runOf(busy.id).status === 'running',
                'the other chat to work'
            );

            const chat = await make({ mode: 'new' });
            await send(chat, 'Start');

            expect(headOf(chat.workspace!.path)).toBe(fresh);
            expect(headOf(repo)).toBe(old);
            gate.release();
        });

        test.each([false, true])('keeps commits that were never pushed (diverged: %s)', async diverged => {
            const { repo, make, send } = await behind();

            if (!diverged) git(repo, 'pull', '-q', '--ff-only');
            git(repo, 'commit', '--allow-empty', '-q', '-m', 'Mine');
            const mine = headOf(repo);
            const chat = await make({ mode: 'new' });
            await send(chat, 'Start');

            expect(headOf(chat.workspace!.path)).toBe(mine);
            expect(headOf(repo)).toBe(mine);
        });

        test("starts from what origin has and leaves another member's checkout of the base alone", async () => {
            const { repo, root, store, project, folder, make, send, old, fresh } = await behind();
            const theirs = join(root, 'theirs');

            git(repo, 'switch', '-q', '-c', 'other');
            git(repo, 'worktree', 'add', '-q', theirs, 'main');
            insertWorkspace(store.db, {
                id: newId('wks'),
                projectId: project.id,
                folderId: folder.id,
                path: realpathSync(theirs),
                branch: 'main',
                managed: false,
                ready: true,
                createdAt: Date.now(),
                ownerBackendId: 'backend',
                ownerUserId: 'member',
            });
            const chat = await make({ mode: 'new', base: 'main' });
            await send(chat, 'Start');

            expect(headOf(chat.workspace!.path)).toBe(fresh);
            expect(headOf(theirs)).toBe(old);
        });

        test('uses the local branch when origin cannot be reached', async () => {
            const { root, repo, make, send, stepOf, old } = await behind();

            git(repo, 'remote', 'set-url', 'origin', join(root, 'not-there.git'));
            const chat = await make({ mode: 'new' });
            await send(chat, 'Start');

            expect(headOf(chat.workspace!.path)).toBe(old);
            expect(stepOf(chat)[0].output).toContain('Could not fetch origin/main, using the local main');
        });

        test('gives chats that start together the same fresh commit', async () => {
            const { make, send, fresh } = await behind();
            const chats = await Promise.all([1, 2, 3, 4].map(() => make({ mode: 'new' })));

            await Promise.all(chats.map(chat => send(chat, 'Start')));

            expect(chats.map(chat => headOf(chat.workspace!.path))).toEqual(chats.map(() => fresh));
        });

        test.each(['checkout', 'base'] as const)(
            'a standalone worktree starts from what origin has too (start from: %s)',
            async value => {
                const { h, repo, project, folder, old, fresh } = await behind();

                h.ok('settings.setWorktreeStart', { value });
                const created = (await h.okAsync('workspace.create', {
                    projectId: project.id,
                    folderId: folder.id,
                    branchName: 'standalone',
                })) as { path: string };

                expect(headOf(created.path)).toBe(fresh);
                // Only a local base is brought up; `origin/main` is a base of its own.
                expect(headOf(repo)).toBe(value === 'checkout' ? fresh : old);
            }
        );
    });

    test('says in the log that it used the last fetched ref when the fetch fails, and goes on', async () => {
        const { remote, root, repo, make, send, stepOf } = await setup({ origin: true });
        const chat = await make({ mode: 'new' });
        const known = git(repo, 'rev-parse', 'origin/main');

        git(repo, 'remote', 'set-url', 'origin', join(root, 'not-there.git'));
        expect(remote).toBeDefined();
        await send(chat, 'Start');

        expect(git(chat.workspace!.path, 'rev-parse', 'HEAD')).toBe(known);

        const [step] = stepOf(chat);

        expect(step.state).toBe('done');
        expect(step.error).toBeUndefined();
        expect(step.output).toContain('Could not fetch, using the last fetched origin/main');
    });

    test('fails the turn with the reason when there is no ref to fall back on, makes nothing, and the next message tries again', async () => {
        const { remote, engine, root, repo, chatOf, make, send, stepOf, items } = await setup({ origin: true });
        const chat = await make({ mode: 'new', base: 'origin/dev' });
        const origin = remote!.origin;

        git(repo, 'update-ref', '-d', 'refs/remotes/origin/dev');
        git(repo, 'remote', 'set-url', 'origin', join(root, 'not-there.git'));

        const failed = await send(chat, 'Start', 'failed');

        // The reason is git's first fatal line, not its last line (which is advice for someone at a terminal).
        expect(failed.error).toMatch(/^Couldn't fetch origin\/dev: .* does not appear to be a git repository$/);
        expect(engine.turns).toHaveLength(0);
        expect(existsSync(chat.workspace!.path)).toBe(false);
        expect(chatOf(chat.id).workspace?.ready).toBe(false);
        expect(stepOf(chat)).toEqual([expect.objectContaining({ state: 'error', error: failed.error })]);
        expect(items(chat).map(item => item.body.kind)).toEqual(['user', 'tool', 'error']);

        git(repo, 'remote', 'set-url', 'origin', origin);

        await send(chat, 'Try again');

        expect(engine.turns.map(turn => turn.cwd)).toEqual([chat.workspace!.path]);
        expect(git(chat.workspace!.path, 'rev-parse', 'HEAD')).toBe(git(repo, 'rev-parse', 'origin/dev'));
        expect(stepOf(chat).map(body => body.state)).toEqual(['error', 'done']);
        expect(chatOf(chat.id).workspace?.ready).toBe(true);
    });

    test('uses an existing worktree as it is: no step, and the agent starts in it', async () => {
        const { engine, repo, root, make, send, stepOf, chatOf } = await setup();
        const tree = join(root, 'feature-tree');

        git(repo, 'worktree', 'add', '-q', '-b', 'feature', tree);
        writeFileSync(join(tree, 'wip.txt'), 'not committed\n');
        writeFileSync(join(tree, 'README.md'), '# Changed, not committed\n');

        const before = stateOf(tree);
        const chat = await make({ mode: 'existing', path: tree });

        await send(chat, 'Carry on');

        expect(engine.turns.map(turn => turn.cwd)).toEqual([realpathSync(tree)]);
        expect(stepOf(chat)).toEqual([]);
        expect(stateOf(tree)).toEqual(before);
        expect(chatOf(chat.id).workspace?.ready).toBe(true);
    });

    test('leaves a worktree with uncommitted and committed work exactly as it is on later turns, and for another chat that works in it', async () => {
        const { engine, repo, make, send, stepOf, sentOf } = await setup();
        const chat = await make({ mode: 'new' });
        const { path, branch } = chat.workspace!;

        await send(chat, 'Start');

        // The agent worked: a commit, a change that is not committed, a new file, a stash.
        writeFileSync(join(path, 'done.txt'), 'committed work\n');
        git(path, 'add', 'done.txt');
        git(path, 'commit', '-q', '-m', 'Work');
        writeFileSync(join(path, 'README.md'), '# Edited, not committed\n');
        writeFileSync(join(path, 'draft.txt'), 'untracked\n');
        writeFileSync(join(path, 'stashed.txt'), 'to the stash\n');
        git(path, 'add', 'stashed.txt');
        git(path, 'stash', 'push', '-q', '-m', 'aside');

        const before = stateOf(path);
        const mainBefore = stateOf(repo);

        await send(chat, 'Go on');
        expect(stateOf(path)).toEqual(before);
        expect(stepOf(chat)).toHaveLength(1);

        // Another chat on the same worktree, picked from the list of existing ones.
        const second = await make({ mode: 'existing', path });

        expect(second.workspace).toMatchObject({ path, managed: true, ready: true, branch });
        await send(second, 'Join in');
        expect(stateOf(path)).toEqual(before);
        expect(stepOf(second)).toEqual([]);
        expect(sentOf({ path })).toHaveLength(3);
        expect(engine.turns.at(-1)?.cwd).toBe(path);

        expect(stateOf(repo)).toEqual(mainBefore);
    });

    test('leaves a worktree that is there but was never marked ready as it is, and marks it ready', async () => {
        const { store, repo, make, send, stepOf, chatOf } = await setup();
        const chat = await make({ mode: 'new' });

        await send(chat, 'Make it');
        writeFileSync(join(chat.workspace!.path, 'draft.txt'), 'work\n');
        git(chat.workspace!.path, 'checkout', '-q', '-b', 'moved-on');

        // The process died after git made the worktree and before the row said so.
        store.tx(() => updateWorkspace(store.db, chat.workspace!.id, { ready: false }));
        expect(needsPreparing(chatOf(chat.id).workspace!)).toBe(true);

        const before = stateOf(chat.workspace!.path);

        await send(chat, 'Again');

        expect(stateOf(chat.workspace!.path)).toEqual(before);
        expect(git(chat.workspace!.path, 'branch', '--show-current')).toBe('moved-on');
        expect(stepOf(chat).map(body => body.state)).toEqual(['done', 'done']);
        expect(stepOf(chat)[1].output).toContain('is there already, left as it is');
        expect(chatOf(chat.id).workspace?.ready).toBe(true);
        expect(git(repo, 'status', '--porcelain')).toBe('');
    });

    test('refuses a path that is there and is no worktree of the repository, leaving it as it is, and makes the worktree once the way is clear', async () => {
        const { engine, repo, root, make, send, stepOf, chatOf } = await setup();
        const chat = await make({ mode: 'new' });
        const { path, branch } = chat.workspace!;

        // Somebody's folder with a file in it, and then another repository's worktree, where the chat's worktree should go.
        mkdirSync(path, { recursive: true });
        writeFileSync(join(path, 'mine.txt'), 'not yours\n');

        const failed = await send(chat, 'Start', 'failed');

        expect(failed.error).toBe(`${path} exists and is not a worktree of ${repo}, so it was left alone`);
        expect(readFileSync(join(path, 'mine.txt'), 'utf8')).toBe('not yours\n');
        expect(git(repo, 'branch', '--list', branch!)).toBe('');
        expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(path);
        expect(engine.turns).toHaveLength(0);
        expect(chatOf(chat.id).workspace?.ready).toBe(false);
        expect(stepOf(chat)).toEqual([expect.objectContaining({ state: 'error', error: failed.error })]);

        rmSync(path, { recursive: true });

        const stranger = makeRepo(root, 'stranger');

        git(stranger, 'worktree', 'add', '-q', '-b', 'theirs', path);
        writeFileSync(join(path, 'theirs.txt'), 'their work\n');

        const before = stateOf(path);
        const refused = await send(chat, 'Start again', 'failed');

        expect(refused.error).toBe(`${path} exists and is not a worktree of ${repo}, so it was left alone`);
        expect(stateOf(path)).toEqual(before);
        expect(git(repo, 'branch', '--list', branch!)).toBe('');
        expect(engine.turns).toHaveLength(0);

        git(stranger, 'worktree', 'remove', '--force', path);
        await send(chat, 'Start for good');
        expect(engine.turns.map(turn => turn.cwd)).toEqual([path]);
        expect(stepOf(chat).map(body => body.state)).toEqual(['error', 'error', 'done']);
    });

    test('refuses a branch another worktree has checked out, taking nothing over, and uses the branch as it is when the way is clear', async () => {
        const { engine, repo, root, make, send, stepOf } = await setup();
        const chat = await make({ mode: 'new' });
        const { path, branch } = chat.workspace!;
        const elsewhere = join(root, 'by-hand');

        // A person made the branch and has work on it, in a worktree of their own.
        git(repo, 'worktree', 'add', '-q', '-b', branch!, elsewhere);
        writeFileSync(join(elsewhere, 'theirs.txt'), 'their work\n');
        git(elsewhere, 'add', '.');
        git(elsewhere, 'commit', '-q', '-m', 'Theirs');
        writeFileSync(join(elsewhere, 'wip.txt'), 'not committed\n');

        const before = stateOf(elsewhere);
        const failed = await send(chat, 'Start', 'failed');

        expect(failed.error).toBe(`The branch ${branch} is already checked out in ${realpathSync(elsewhere)}`);
        expect(existsSync(path)).toBe(false);
        expect(stateOf(elsewhere)).toEqual(before);
        expect(engine.turns).toHaveLength(0);

        git(repo, 'worktree', 'remove', '--force', elsewhere);
        await send(chat, 'Try again');

        // The branch is checked out as it is, with the commit the person made on it.
        expect(engine.turns.map(turn => turn.cwd)).toEqual([path]);
        expect(readFileSync(join(path, 'theirs.txt'), 'utf8')).toBe('their work\n');
        expect(existsSync(join(path, 'wip.txt'))).toBe(false);
        expect(stepOf(chat).map(body => body.state)).toEqual(['error', 'done']);
    });

    test('makes a worktree of its own again when it is gone from the disk, from the branch with its work, and forgets the stale record', async () => {
        const { engine, repo, make, send, stepOf, chatOf } = await setup();
        const chat = await make({ mode: 'new' });
        const { path, branch } = chat.workspace!;

        await send(chat, 'Start');
        writeFileSync(join(path, 'done.txt'), 'committed\n');
        git(path, 'add', '.');
        git(path, 'commit', '-q', '-m', 'Work');

        const commit = git(path, 'rev-parse', 'HEAD');

        expect(needsPreparing(chatOf(chat.id).workspace!)).toBe(false);
        rmSync(path, { recursive: true });
        expect(needsPreparing(chatOf(chat.id).workspace!)).toBe(true);
        // Git still thinks the worktree is there.
        expect(git(repo, 'worktree', 'list', '--porcelain')).toContain('prunable');

        await send(chat, 'Come back');

        expect(engine.turns.map(turn => turn.cwd)).toEqual([path, path]);
        expect(git(path, 'rev-parse', 'HEAD')).toBe(commit);
        expect(git(path, 'branch', '--show-current')).toBe(branch!);
        expect(readFileSync(join(path, 'done.txt'), 'utf8')).toBe('committed\n');
        expect(
            git(repo, 'worktree', 'list', '--porcelain')
                .split('\n')
                .filter(line => line.startsWith('worktree '))
        ).toHaveLength(2);
        expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain('prunable');
        expect(stepOf(chat).map(body => body.state)).toEqual(['done', 'done']);
        expect(stepOf(chat)[1].output).toContain('is gone from the disk');
        expect(chatOf(chat.id).workspace?.ready).toBe(true);
    });

    test('sets a worktree up again when it is made again, being a new tree without its ignored files, and retries a setup that failed then', async () => {
        const { engine, repo, make, send, chatOf, configure } = await setup();

        writeFileSync(join(repo, '.env'), 'TOKEN=1\n');
        configure({ setup: { files: ['.env'], command: 'test -f .env' } });

        const chat = await make({ mode: 'new' });
        const { path } = chat.workspace!;

        await send(chat, 'Start');
        expect(readFileSync(join(path, '.env'), 'utf8')).toBe('TOKEN=1\n');

        // The tree goes by hand, with its `.env`; the next turn makes it again and copies the file again.
        rmSync(path, { recursive: true });
        await send(chat, 'Come back');
        expect(readFileSync(join(path, '.env'), 'utf8')).toBe('TOKEN=1\n');
        expect(chatOf(chat.id).workspace?.ready).toBe(true);
        expect(engine.turns.map(turn => turn.cwd)).toEqual([path, path]);

        // And a setup that fails on a tree made again is not forgotten: the worktree is not ready, so the turn after runs it again.
        rmSync(path, { recursive: true });
        configure({ setup: { files: ['.env'], command: 'test -f never-there' } });
        await send(chat, 'Again', 'failed');

        expect(chatOf(chat.id).workspace?.ready).toBe(false);
        configure({ setup: { files: ['.env'], command: 'test -f .env' } });
        await send(chat, 'Once more');
        expect(chatOf(chat.id).workspace?.ready).toBe(true);
    });

    test('never makes again a worktree it found: a turn on one that is gone fails saying so, and nothing is made', async () => {
        const { engine, repo, root, make, send, stepOf } = await setup();
        const tree = join(root, 'feature-tree');

        git(repo, 'worktree', 'add', '-q', '-b', 'feature', tree);

        const chat = await make({ mode: 'existing', path: tree });
        const path = chat.workspace!.path;

        rmSync(tree, { recursive: true });

        const failed = await send(chat, 'Carry on', 'failed');

        expect(failed.error).toBe(`The folder ${path} no longer exists`);
        expect(existsSync(tree)).toBe(false);
        expect(engine.turns).toHaveLength(0);
        expect(stepOf(chat)).toEqual([]);
        expect(git(repo, 'worktree', 'list', '--porcelain')).toContain('prunable');
    });

    test('refuses a worktree git still has locked as being made, which a crash leaves, and leaves it as it is', async () => {
        const { engine, repo, store, make, send, stepOf, chatOf } = await setup();
        const chat = await make({ mode: 'new' });
        const { path } = chat.workspace!;

        await send(chat, 'Start');
        writeFileSync(join(path, 'half.txt'), 'who knows\n');
        // What `git worktree add` leaves when the process dies in the middle of the checkout.
        git(repo, 'worktree', 'lock', '--reason', 'initializing', path);
        store.tx(() => updateWorkspace(store.db, chat.workspace!.id, { ready: false }));

        const before = stateOf(path);
        const failed = await send(chat, 'Again', 'failed');

        expect(failed.error).toBe(
            `A previous attempt to make the worktree ${path} was cut off, and git still has it locked, so it was left alone`
        );
        expect(stateOf(path)).toEqual(before);
        expect(git(repo, 'worktree', 'list', '--porcelain')).toContain('locked initializing');
        expect(engine.turns).toHaveLength(1);
        expect(chatOf(chat.id).workspace?.ready).toBe(false);
        expect(stepOf(chat).map(body => body.state)).toEqual(['done', 'error']);
    });

    test("does not force the record of a missing worktree that is locked: the turn fails with git's reason and nothing is made", async () => {
        const { repo, make, send, chatOf } = await setup();
        const chat = await make({ mode: 'new' });
        const { path, branch } = chat.workspace!;

        await send(chat, 'Start');
        git(repo, 'worktree', 'lock', path);
        rmSync(path, { recursive: true });

        const failed = await send(chat, 'Again', 'failed');

        expect(failed.error).toMatch(/^Couldn't forget the missing worktree: cannot remove a locked working tree/);
        expect(failed.error).not.toContain('-f -f');
        expect(existsSync(path)).toBe(false);
        expect(git(repo, 'worktree', 'list', '--porcelain')).toContain(`branch refs/heads/${branch}`);
        expect(chatOf(chat.id).workspace?.ready).toBe(true);
    });

    test('is made once when two chats come to one worktree together, and the second finds it ready', async () => {
        const { h, repo, project, store, make } = await setup();
        const chat = await make({ mode: 'new' });
        const { path } = chat.workspace!;
        const { runs } = h.daemon.services;
        // Two runs of the chat that were never launched: only their streams are written to.
        const runOf = () =>
            runs.createRun({
                project,
                role: 'orchestrator',
                chatId: chat.id,
                summary: 'Race',
                engine: 'fake',
                nextPrompt: 'Go',
            });
        const first = runOf();
        const second = runOf();

        await Promise.all([
            prepareWorkspace(store, chat.workspace!.id, { runId: first.id }),
            prepareWorkspace(store, chat.workspace!.id, { runId: second.id }),
            prepareWorkspace(store, chat.workspace!.id, { runId: second.id }),
        ]);

        const steps = [first, second].map(run =>
            listItems(store.db, run.id, 0).filter(item => item.body.kind === 'tool')
        );

        expect(existsSync(join(path, 'README.md'))).toBe(true);
        expect(steps.map(list => list.length)).toEqual([1, 0]);
        expect(
            git(repo, 'worktree', 'list', '--porcelain')
                .split('\n')
                .filter(line => line.startsWith('worktree '))
        ).toHaveLength(2);
        expect(getWorkspace(store.db, chat.workspace!.id)?.ready).toBe(true);
    });

    test('is ended by a stop that came first: nothing is written and nothing is made', async () => {
        const { h, project, store, make } = await setup();
        const chat = await make({ mode: 'new' });
        const run = h.daemon.services.runs.createRun({
            project,
            role: 'orchestrator',
            chatId: chat.id,
            summary: 'Stop',
            engine: 'fake',
            nextPrompt: 'Go',
        });
        const stop = new AbortController();

        stop.abort();

        await expect(
            prepareWorkspace(store, chat.workspace!.id, { runId: run.id, signal: stop.signal })
        ).rejects.toThrow();
        expect(listItems(store.db, run.id, 0)).toEqual([]);
        expect(existsSync(chat.workspace!.path)).toBe(false);
        expect(getWorkspace(store.db, chat.workspace!.id)?.ready).toBe(false);
    });

    test.skipIf(process.platform === 'win32')(
        'is ended by a stop in the middle of a fetch that hangs: git and what it started are killed, and the step ends as stopped',
        async () => {
            const { h, project, repo, remote, store, make } = await setup({ origin: true });
            const chat = await make({ mode: 'new' });
            const run = h.daemon.services.runs.createRun({
                project,
                role: 'orchestrator',
                chatId: chat.id,
                summary: 'Stop',
                engine: 'fake',
                nextPrompt: 'Go',
            });
            const stop = new AbortController();

            // A remote whose transport never answers (git runs the command as the transport, once it is let to).
            const allowed = process.env.GIT_ALLOW_PROTOCOL;

            process.env.GIT_ALLOW_PROTOCOL = 'ext';
            git(repo, 'remote', 'set-url', 'origin', 'ext::sleep 30');

            const startedAt = Date.now();
            const preparing = prepareWorkspace(store, chat.workspace!.id, { runId: run.id, signal: stop.signal });

            try {
                await waitFor(
                    () =>
                        listItems(store.db, run.id, 0).some(
                            item =>
                                item.body.kind === 'tool' && String(item.body.output).includes('Fetching origin/main')
                        ),
                    'the fetch to start'
                );
                // The fetch is running: it has had time to start its transport.
                await Bun.sleep(300);
                stop.abort();

                await expect(preparing).rejects.toThrow(STOPPED_TOOL);
            } finally {
                if (allowed === undefined) {
                    delete process.env.GIT_ALLOW_PROTOCOL;
                } else {
                    process.env.GIT_ALLOW_PROTOCOL = allowed;
                }
            }

            expect(Date.now() - startedAt).toBeLessThan(8000);
            expect(listItems(store.db, run.id, 0).map(item => item.body)).toEqual([
                expect.objectContaining({ kind: 'tool', name: 'workspace', state: 'error', error: STOPPED_TOOL }),
            ]);
            expect(existsSync(chat.workspace!.path)).toBe(false);
            expect(getWorkspace(store.db, chat.workspace!.id)?.ready).toBe(false);

            // Nobody holds the place any more: a later turn is not kept waiting.
            git(repo, 'remote', 'set-url', 'origin', remote!.origin);
            await prepareWorkspace(store, chat.workspace!.id, { runId: run.id });
            expect(existsSync(join(chat.workspace!.path, 'README.md'))).toBe(true);
        }
    );
});

const posix = process.platform !== 'win32';

describe('the setup of a new worktree', () => {
    /** The text of the step's log, as the person reads it. */
    const logOf = (step: { output?: unknown } | undefined) => String(step?.output ?? '');

    test('copies the files the folder lists that exist in the main checkout, a `*` pattern too, into the same place, and says so in the log', async () => {
        const { repo, make, send, stepOf, chatOf, configure } = await setup();

        writeFileSync(join(repo, '.env'), 'TOKEN=1\n');
        writeFileSync(join(repo, '.env.local'), 'LOCAL=1\n');
        writeFileSync(join(repo, '.envrc'), 'use flake\n');
        writeFileSync(join(repo, 'secret.txt'), 'not listed\n');
        mkdirSync(join(repo, '.env.d'));
        writeFileSync(join(repo, '.env.d', 'inside.txt'), 'in a folder\n');
        mkdirSync(join(repo, 'apps', 'web'), { recursive: true });
        writeFileSync(join(repo, 'apps', 'web', '.env'), 'WEB=1\n');

        if (posix) {
            chmodSync(join(repo, '.env'), 0o600);
        }

        configure({ setup: { files: ['.env*', 'apps/web/.env', 'missing.txt', 'nowhere/.env', 'nowhere/*.env'] } });

        const chat = await make({ mode: 'new' });
        const { path } = chat.workspace!;

        await send(chat, 'Start');

        // The worktree has them, in the same places; the folder is as it was; what is not listed, and a folder, stays out.
        expect(readFileSync(join(path, '.env'), 'utf8')).toBe('TOKEN=1\n');
        expect(readFileSync(join(path, '.env.local'), 'utf8')).toBe('LOCAL=1\n');
        expect(readFileSync(join(path, '.envrc'), 'utf8')).toBe('use flake\n');
        expect(readFileSync(join(path, 'apps', 'web', '.env'), 'utf8')).toBe('WEB=1\n');
        expect(existsSync(join(path, 'secret.txt'))).toBe(false);
        expect(existsSync(join(path, '.env.d'))).toBe(false);
        expect(existsSync(join(path, 'nowhere'))).toBe(false);
        expect(readFileSync(join(repo, '.env'), 'utf8')).toBe('TOKEN=1\n');

        if (posix) {
            expect(statSync(join(path, '.env')).mode & 0o777).toBe(0o600);
        }

        // A file the folder has and the worktree has not is worked on in the worktree only: git sees nothing new in the folder.
        expect(
            git(repo, 'status', '--porcelain', '--untracked-files=all')
                .split('\n')
                .filter(line => line.includes('apps/web'))
        ).toEqual(['?? apps/web/.env']);

        const [step] = stepOf(chat);
        const log = logOf(step);

        expect(step.state).toBe('done');
        expect(log.split('\n').filter(line => line.startsWith('Copied '))).toEqual([
            'Copied .env',
            'Copied .env.local',
            'Copied .envrc',
            'Copied apps/web/.env',
        ]);
        // A file that is not in the folder is not worth a line, and no command is run when there is none.
        expect(log).not.toContain('missing.txt');
        expect(log).not.toContain('nowhere');
        expect(log).not.toContain('Running the setup command');
        expect(chatOf(chat.id).workspace?.ready).toBe(true);
    });

    test("leaves a file the worktree has already as it is, and git's own `.git` file of it, when the folder lists them", async () => {
        const { repo, make, send, stepOf, configure } = await setup();

        writeFileSync(join(repo, 'config.json'), 'committed\n');
        writeFileSync(join(repo, 'start.sh'), 'echo start\n');
        git(repo, 'add', '.');
        git(repo, 'commit', '-q', '-m', 'Config');
        // The person's own changes in the folder, which the worktree (a checkout of the commit) does not have.
        writeFileSync(join(repo, 'config.json'), 'changed in the folder, not committed\n');
        writeFileSync(join(repo, '.env'), 'FROM=folder\n');

        configure({ setup: { files: ['config.json', 'start.sh', '.env', '.*'] } });

        const chat = await make({ mode: 'new' });
        const { path } = chat.workspace!;

        await send(chat, 'Start');

        expect(readFileSync(join(path, 'config.json'), 'utf8')).toBe('committed\n');
        expect(readFileSync(join(path, '.env'), 'utf8')).toBe('FROM=folder\n');
        // The `.git` of a worktree is the file that points at the repository: the folder's `.git` folder is never copied over it.
        expect(statSync(join(path, '.git')).isFile()).toBe(true);
        expect(readFileSync(join(path, '.git'), 'utf8')).toMatch(/^gitdir: /);
        expect(git(path, 'rev-parse', '--show-toplevel')).toBe(realpathSync(path));

        const log = logOf(stepOf(chat)[0]);

        expect(log).toContain('Kept config.json: the worktree has it already');
        expect(log).toContain('Copied .env');
        expect(log).not.toContain('Copied config.json');
        expect(log).not.toContain('.git/');
        expect(log).not.toContain('Copied .git');
    });

    test.skipIf(!posix)(
        'copies what lies inside the folder and nothing that a path, a link or a pattern would reach outside it or in .git',
        async () => {
            const root = tempDir('chat-workspaces-copy');
            const main = join(root, 'main');
            const tree = join(root, 'tree');
            const outside = join(root, 'outside');
            const treeOutside = join(root, 'tree-outside');
            const lines: string[] = [];

            for (const dir of [
                main,
                tree,
                outside,
                treeOutside,
                join(main, '.git'),
                join(main, 'dir'),
                join(main, 'ext'),
                join(main, 'config'),
                join(main, 'dang'),
            ]) {
                mkdirSync(dir, { recursive: true });
            }

            writeFileSync(join(outside, 'secret.txt'), 'outside the folder\n');
            writeFileSync(join(main, '.git', 'config'), 'the repository\n');
            writeFileSync(join(main, '.git', 'HEAD'), 'ref\n');
            writeFileSync(join(main, 'a.txt'), 'a\n');
            writeFileSync(join(main, 'dir', 'f.txt'), 'in a folder\n');
            writeFileSync(join(main, 'ext', '.env'), 'for the link in the worktree\n');
            writeFileSync(join(root, 'above.txt'), 'above the folder\n');
            // Links of the folder: out of it to a file and to a folder, and one to a file inside it.
            symlinkSync(join(outside, 'secret.txt'), join(main, 'link-out.txt'));
            symlinkSync(outside, join(main, 'linkdir'), 'dir');
            symlinkSync(join(main, '.git', 'config'), join(main, 'link-git.txt'));
            symlinkSync('a.txt', join(main, 'in-link.txt'));
            symlinkSync(join(root, 'gone.txt'), join(main, 'dangling.txt'));
            // A link of the worktree to a place outside it, where `ext/.env` would be written.
            symlinkSync(treeOutside, join(tree, 'ext'), 'dir');
            // What the worktree has on the way or in the place: a file where a folder is wanted, a link with nothing behind it, and a link at the file itself.
            writeFileSync(join(main, 'config', '.env'), 'for a file in the worktree\n');
            writeFileSync(join(main, 'dang', '.env'), 'for a dangling link in the worktree\n');
            writeFileSync(join(main, 'kept.txt'), 'for a link in the worktree\n');
            writeFileSync(join(tree, 'config'), 'a file, tracked\n');
            symlinkSync(join(root, 'nowhere'), join(tree, 'dang'), 'dir');
            symlinkSync(join(root, 'nowhere-file'), join(tree, 'kept.txt'));
            // A link of the folder that loops: only a `*` matches it, and that is no reason to stop.
            symlinkSync('loop-b', join(main, 'loop-a'));
            symlinkSync('loop-a', join(main, 'loop-b'));

            await copySetupFiles({
                root: main,
                workspace: tree,
                files: [
                    '../outside/secret.txt',
                    '../above.txt',
                    join(outside, 'secret.txt'),
                    'sub/../../outside/secret.txt',
                    '.git/config',
                    '.GIT/HEAD',
                    '.git./HEAD',
                    'git~1/HEAD',
                    'a\\b',
                    'C:/x',
                    'link-out.txt',
                    'link-git.txt',
                    'linkdir/secret.txt',
                    'linkdir/*',
                    'dir',
                    'dir/*',
                    'in-link.txt',
                    'dangling.txt',
                    'ext/.env',
                    'config/.env',
                    'dang/.env',
                    'kept.txt',
                    'a.txt',
                    '.*',
                    '*',
                ],
                log: line => lines.push(line),
            });

            // Only what lies inside the folder, as a plain file: a link to a file inside it is copied as the file it leads to.
            expect(readdirSync(tree).sort()).toEqual([
                'a.txt',
                'config',
                'dang',
                'dir',
                'ext',
                'in-link.txt',
                'kept.txt',
            ]);
            expect(readFileSync(join(tree, 'a.txt'), 'utf8')).toBe('a\n');
            expect(readFileSync(join(tree, 'dir', 'f.txt'), 'utf8')).toBe('in a folder\n');
            expect(lstatSync(join(tree, 'in-link.txt')).isFile()).toBe(true);
            expect(readFileSync(join(tree, 'in-link.txt'), 'utf8')).toBe('a\n');
            // Nothing went through the worktree's link, nothing was made outside, and the folder's own files are as they were.
            expect(readdirSync(treeOutside)).toEqual([]);
            expect(readdirSync(outside)).toEqual(['secret.txt']);
            expect(readdirSync(root).sort()).toEqual(['above.txt', 'main', 'outside', 'tree', 'tree-outside']);
            // The worktree's own file, link and dangling link are as they were, and nothing was made through them.
            expect(readFileSync(join(tree, 'config'), 'utf8')).toBe('a file, tracked\n');
            expect(lstatSync(join(tree, 'dang')).isSymbolicLink()).toBe(true);
            expect(lstatSync(join(tree, 'kept.txt')).isSymbolicLink()).toBe(true);
            expect(existsSync(join(root, 'nowhere'))).toBe(false);
            expect(existsSync(join(root, 'nowhere-file'))).toBe(false);
            expect(readFileSync(join(main, '.git', 'config'), 'utf8')).toBe('the repository\n');
            expect(lines.filter(line => line.startsWith('Copied '))).toEqual([
                'Copied dir/f.txt',
                'Copied in-link.txt',
                'Copied a.txt',
            ]);
            expect(lines.join('\n')).toContain('Skipped ../outside/secret.txt: it is not a path inside the folder');
            expect(lines.join('\n')).toContain('Skipped .git/config: it is in .git');
            expect(lines.join('\n')).toContain('Skipped link-out.txt: it leads out of the folder');
            expect(lines.join('\n')).toContain(
                'Skipped ext/.env: the worktree has a link on its way that leads out of it'
            );
            expect(lines.join('\n')).toContain('Skipped config/.env: the worktree has something else on its way');
            expect(lines.join('\n')).toContain('Skipped dang/.env: the worktree has something else on its way');
            expect(lines.join('\n')).toContain('Kept kept.txt: the worktree has it already');
            expect(lines.join('\n')).toContain("Skipped loop-a: couldn't copy it (ELOOP)");
        }
    );

    test.skipIf(!posix)(
        "fails the step with the errno for a file the entry names and cannot be read, and takes a pattern's misses as lines; a pattern of many stars is quick",
        async () => {
            const root = tempDir('chat-workspaces-copy-errors');
            const main = join(root, 'main');
            const tree = join(root, 'tree');
            const lines: string[] = [];

            mkdirSync(main);
            mkdirSync(tree);
            symlinkSync('loop-b', join(main, 'loop-a'));
            symlinkSync('loop-a', join(main, 'loop-b'));
            writeFileSync(join(main, 'a'.repeat(40)), 'a long name\n');

            // An entry that names a link that loops is the person's mistake, which the step says.
            await expect(
                copySetupFiles({ root: main, workspace: tree, files: ['loop-a'], log: line => lines.push(line) })
            ).rejects.toThrow("Couldn't copy loop-a: ELOOP");

            // Backtracking over a long name made a regular expression of the same pattern take about half a second, and more with every star.
            const startedAt = Date.now();

            await copySetupFiles({
                root: main,
                workspace: tree,
                files: ['*a*a*a*a*a*a*a*a*a*a*b'],
                log: line => lines.push(line),
            });
            expect(Date.now() - startedAt).toBeLessThan(200);
            expect(readdirSync(tree)).toEqual([]);

            await copySetupFiles({
                root: main,
                workspace: tree,
                files: ['a*a*a*', '*aaa', 'a**a'],
                log: line => lines.push(line),
            });
            expect(readdirSync(tree)).toEqual(['a'.repeat(40)]);
        }
    );

    test.skipIf(!posix)(
        'runs the command in the worktree after the copy, with the paths and the branch in its environment, and its output in the log',
        async () => {
            const { h, engine, repo, folder, make, send, stepOf, chatOf, configure } = await setup();
            const marker = 'CLOWDY_SETUP_TEST_LEAK';
            const own = process.env.CLOWDY_ROOT_PATH;

            writeFileSync(join(repo, '.env'), 'TOKEN=1\n');
            configure({
                setup: {
                    files: ['.env'],
                    command:
                        'echo "root=$CLOWDY_ROOT_PATH"\necho "workspace=$CLOWDY_WORKSPACE_PATH"\necho "branch=$CLOWDY_BRANCH"\necho "leak=$CLOWDY_SETUP_TEST_LEAK"\necho "problem" >&2\npwd > cwd.txt\ncat .env > seen-env.txt\ntouch ready',
                },
            });

            const chat = await make({ mode: 'new' });
            const { path, branch } = chat.workspace!;

            // The daemon's own variables of the same names must not stand in for the three, and its settings are not handed on.
            process.env.CLOWDY_ROOT_PATH = '/the/daemons/own';
            process.env[marker] = 'secret';

            try {
                await send(chat, 'Start');
            } finally {
                if (own === undefined) {
                    delete process.env.CLOWDY_ROOT_PATH;
                } else {
                    process.env.CLOWDY_ROOT_PATH = own;
                }

                delete process.env[marker];
            }

            // `ready` is what the command made, in the worktree; the `.env` was copied before it ran, so it saw it.
            expect(existsSync(join(path, 'ready'))).toBe(true);
            expect(readFileSync(join(path, 'seen-env.txt'), 'utf8')).toBe('TOKEN=1\n');
            expect(readFileSync(join(path, 'cwd.txt'), 'utf8').trim()).toBe(realpathSync(path));
            expect(existsSync(join(repo, 'ready'))).toBe(false);

            const [step] = stepOf(chat);
            const lines = logOf(step).split('\n');

            expect(step.state).toBe('done');
            // In order: git's lines, the copy, the command's own lines (what it wrote to stderr too).
            expect(lines.indexOf('Copied .env')).toBeGreaterThan(
                lines.findIndex(line => line.startsWith('HEAD is now at'))
            );
            expect(lines.indexOf('Running the setup command')).toBeGreaterThan(lines.indexOf('Copied .env'));
            expect(lines.slice(lines.indexOf('Running the setup command') + 1).sort()).toEqual(
                [`branch=${branch}`, 'leak=', 'problem', `root=${folder.path}`, `workspace=${path}`].sort()
            );
            expect(chatOf(chat.id).workspace?.ready).toBe(true);
            expect(engine.turns.map(turn => turn.cwd)).toEqual([path]);
            expect(h.run(chatOf(chat.id).orchestratorRunId as string).status).toBe('succeeded');
        }
    );

    test.skipIf(!posix)(
        'keeps the start of a line that is very long, so the log that is written again and again stays small',
        async () => {
            const { make, send, stepOf, configure } = await setup();
            const chat = await make({ mode: 'new' });

            configure({ setup: { command: 'head -c 5000 /dev/zero | tr "\\0" x; echo\necho after' } });
            await send(chat, 'Start');

            const lines = logOf(stepOf(chat)[0]).split('\n');
            const long = lines.find(line => line.startsWith('xxxx'))!;

            expect(long).toBe(`${'x'.repeat(400)}…`);
            expect(lines.at(-1)).toBe('after');
        }
    );

    test.skipIf(!posix)(
        'fails the turn with the reason when the command fails, keeps the worktree and its files, and the next message runs only the setup again',
        async () => {
            const { engine, repo, root, make, send, stepOf, chatOf, configure } = await setup();
            const flag = join(root, 'flag');

            writeFileSync(join(repo, '.env'), 'FROM=folder\n');
            configure({
                setup: {
                    files: ['.env'],
                    command: `echo trying\ntest -f '${flag}' || { echo "no flag yet"; exit 7; }\ntouch done`,
                },
            });

            const chat = await make({ mode: 'new' });
            const { path } = chat.workspace!;
            const failed = await send(chat, 'Start', 'failed');

            expect(failed.error).toBe('The setup command failed with exit code 7');
            expect(engine.turns).toHaveLength(0);
            expect(chatOf(chat.id).workspace?.ready).toBe(false);
            expect(stepOf(chat)).toEqual([expect.objectContaining({ state: 'error', error: failed.error })]);
            expect(logOf(stepOf(chat)[0])).toContain('no flag yet');
            // The worktree is made, and stays with what was copied.
            expect(git(path, 'rev-parse', '--show-toplevel')).toBe(realpathSync(path));
            expect(readFileSync(join(path, '.env'), 'utf8')).toBe('FROM=folder\n');
            expect(existsSync(join(path, 'done'))).toBe(false);

            // The person worked in the worktree meanwhile, and the cause is gone.
            writeFileSync(join(path, '.env'), 'EDITED=1\n');
            writeFileSync(join(path, 'wip.txt'), 'not committed\n');
            writeFileSync(flag, '');
            await send(chat, 'Again');

            expect(engine.turns.map(turn => turn.cwd)).toEqual([path]);
            expect(chatOf(chat.id).workspace?.ready).toBe(true);
            expect(existsSync(join(path, 'done'))).toBe(true);
            // The worktree was not made again, and a copy never goes over a file.
            expect(readFileSync(join(path, '.env'), 'utf8')).toBe('EDITED=1\n');
            expect(readFileSync(join(path, 'wip.txt'), 'utf8')).toBe('not committed\n');
            expect(stepOf(chat).map(body => body.state)).toEqual(['error', 'done']);

            const log = logOf(stepOf(chat)[1]);

            expect(log).toContain('is there already, left as it is');
            expect(log).toContain('Kept .env: the worktree has it already');
            expect(log).toContain('trying');
            expect(log).not.toContain('Preparing worktree');
        }
    );

    describe('its steps, and trying it again', () => {
        const kinds = (step: ReturnType<Awaited<ReturnType<typeof setup>>['stepOf']>[number]) =>
            step.setup?.steps.map(({ kind, command, state }) => `${command ?? kind} ${state}`);
        const failure = (result: CommandResult) => {
            if (result.ok) throw new Error('The command went through');

            return result.error;
        };

        /** A chat whose first message has a file, a quote and a reply, and whose setup needs `flag`: `test -f flag`, then `touch after`. */
        async function failing() {
            const context = await setup();
            const { h, repo, root, project, make, chatOf, runOf } = context;
            const flag = join(root, 'flag');

            mkdirSync(join(repo, '.clowdy'));
            writeFileSync(
                join(repo, '.clowdy', 'config.json'),
                JSON.stringify({ worktree: { init: [`test -f '${flag}'`, 'touch after'] } })
            );
            writeFileSync(join(repo, '.env'), 'TOKEN=1\n');
            context.configure({ setup: { files: ['.env'] } });

            const chat = await make({ mode: 'new' });
            const uploaded = await h.fetch(`${ROUTES.projectAttachments(project.id)}?name=plan.txt`, {
                method: 'POST',
                body: 'The plan',
            });
            const { id: fileId } = (await uploaded.json()) as { id: string };

            h.ok('chat.send', {
                chatId: chat.id,
                text: 'Start here',
                attachmentIds: [fileId],
                quotes: [{ id: 'q1', kind: 'file', path: 'src/app.ts', from: 1, to: 2, text: 'quoted words' }],
                reply: { chatId: 'cht_other', itemId: 'itm_other', role: 'assistant', text: 'an earlier answer' },
            });
            await waitFor(
                () => chatOf(chat.id).orchestratorRunId && runOf(chat.id).status === 'failed',
                'the setup to fail'
            );

            const retry = async (extra: { skipFailed?: true } = {}) =>
                h.sendAsync('chat.retrySetup', { chatId: chat.id, ...extra });

            return { ...context, chat, fileId, flag, retry };
        }

        test.skipIf(!posix)('are all listed from the start, each with its state and time', async () => {
            const { make, h, chatOf, stepOf, configure, repo, root, runOf } = await setup({ origin: true });
            const gate = join(root, 'gate');

            writeFileSync(join(repo, '.env'), 'TOKEN=1\n');
            configure({ setup: { files: ['.env'], command: `while [ ! -f '${gate}' ]; do sleep 0.05; done` } });

            const chat = await make({ mode: 'new', base: 'origin/main' });

            h.ok('chat.send', { chatId: chat.id, text: 'Start' });
            await waitFor(
                () =>
                    chatOf(chat.id).orchestratorRunId &&
                    stepOf(chat)[0]?.setup?.steps.some(step => step.kind === 'command' && step.state === 'running'),
                'the command to run'
            );
            expect(stepOf(chat)[0].setup?.steps.map(({ kind, state }) => `${kind} ${state}`)).toEqual([
                'fetch done',
                'worktree done',
                'files done',
                'command running',
            ]);

            writeFileSync(gate, '');
            await waitFor(() => runOf(chat.id).status === 'succeeded', 'the turn to end');

            const [{ setup: progress }] = stepOf(chat);

            expect(progress?.canContinue).toBeUndefined();
            for (const step of progress!.steps) {
                expect(step.state).toBe('done');
                expect(step.endedAt!).toBeGreaterThanOrEqual(step.startedAt!);
            }
        });

        test('a fetch that fails with an earlier copy to use is skipped with its reason, and one without fails with only another try', async () => {
            const { make, send, stepOf, remote, h } = await setup({ origin: true });
            const chat = await make({ mode: 'new', base: 'origin/main' });
            const other = await make({ mode: 'new', base: 'origin/dev' });

            rmSync(remote!.origin, { recursive: true, force: true });
            await send(chat, 'Start');
            expect(stepOf(chat)[0].setup?.steps[0]).toMatchObject({
                kind: 'fetch',
                state: 'skipped',
                error: expect.any(String),
            });

            git(remote!.work, 'update-ref', '-d', 'refs/remotes/origin/dev');
            await send(other, 'Start', 'failed');
            expect(kinds(stepOf(other)[0])).toEqual(['fetch error', 'worktree pending']);
            expect(stepOf(other)[0].setup?.canContinue).toBeUndefined();
            expect(await h.sendAsync('chat.retrySetup', { chatId: other.id, skipFailed: true })).toMatchObject({
                ok: false,
                error: { code: 'invalid' },
            });
        });

        test.skipIf(!posix)('names the program the shell did not find', async () => {
            const { make, send, stepOf, configure } = await setup();
            const chat = await make({ mode: 'new' });

            configure({ setup: { command: 'clowdy-no-such-program install' } });
            await send(chat, 'Start', 'failed');
            expect(stepOf(chat)[0].setup).toMatchObject({
                canContinue: true,
                steps: [{ kind: 'worktree' }, { state: 'error', missingProgram: 'clowdy-no-such-program' }],
            });
        });

        test.skipIf(!posix)(
            'run again for the same message, with all it carries, in place of the failure',
            async () => {
                const { engine, chat, fileId, flag, retry, items, stepOf, runOf, chatOf, h } = await failing();
                const [message] = items(chat);

                expect(kinds(stepOf(chat)[0])).toEqual([
                    'worktree done',
                    'files done',
                    `test -f '${flag}' error`,
                    'touch after pending',
                ]);
                expect(items(chat).map(({ body }) => body.kind)).toEqual(['user', 'tool', 'error']);

                // Still broken: it fails again, and only the latest failure shows.
                expect((await retry()).ok).toBe(true);
                await waitFor(() => runOf(chat.id).status === 'failed', 'the setup to fail again');
                expect(items(chat).map(({ body }) => body.kind)).toEqual(['user', 'tool', 'error']);
                expect(engine.turns).toHaveLength(0);

                writeFileSync(flag, '');
                expect(await retry()).toMatchObject({ data: { chatId: chat.id, runId: runOf(chat.id).id } });
                await waitFor(() => runOf(chat.id).status === 'succeeded', 'the turn to end');

                expect(items(chat).filter(({ body }) => body.kind === 'user')).toEqual([message]);
                expect(items(chat).map(({ body }) => body.kind)).toEqual(['user', 'tool', 'assistant']);
                expect(kinds(stepOf(chat)[0])).toEqual([
                    'worktree done',
                    'files done',
                    `test -f '${flag}' done`,
                    'touch after done',
                ]);
                expect(engine.turns).toHaveLength(1);
                expect(engine.turns[0].prompt.split('Start here')).toHaveLength(2);
                expect(engine.turns[0].prompt).toContain('quoted words');
                expect(engine.turns[0].prompt).toContain('cht_other');
                expect(engine.turns[0].prompt).not.toContain('did not finish');
                expect(engine.turns[0].files?.map(({ id }) => id)).toEqual([fileId]);
                expect(chatOf(chat.id).workspace?.ready).toBe(true);
                expect(failure(await retry()).code).toBe('invalid');
                expect(failure(await h.sendAsync('chat.retrySetup', { chatId: 'cht_none' })).code).toBe('not_found');
            }
        );

        test.skipIf(!posix)(
            'left out by Continue anyway: the agent starts in the worktree, is told what is missing, and no later turn runs them',
            async () => {
                const { engine, chat, fileId, flag, retry, items, stepOf, runOf, chatOf, send } = await failing();
                const { path } = chat.workspace!;

                expect(stepOf(chat)[0].setup?.canContinue).toBe(true);
                expect((await retry({ skipFailed: true })).ok).toBe(true);
                await waitFor(() => runOf(chat.id).status === 'succeeded', 'the turn to end');

                expect(items(chat).map(({ body }) => body.kind)).toEqual(['user', 'tool', 'assistant']);
                expect(stepOf(chat)[0]).toMatchObject({ state: 'done' });
                expect(stepOf(chat)[0].error).toBeUndefined();
                expect(stepOf(chat)[0].setup?.canContinue).toBeUndefined();
                expect(kinds(stepOf(chat)[0])).toEqual([
                    'worktree done',
                    'files done',
                    `test -f '${flag}' skipped`,
                    'touch after skipped',
                ]);
                expect(engine.turns.map(({ cwd }) => cwd)).toEqual([path]);
                expect(engine.turns[0].prompt).toContain('Start here');
                expect(engine.turns[0].prompt).toContain('failed with exit code 1');
                expect(engine.turns[0].prompt).toContain('"touch after": did not run');
                expect(engine.turns[0].files?.map(({ id }) => id)).toEqual([fileId]);
                expect(chatOf(chat.id).workspace?.ready).toBe(true);

                await send(chat, 'Go on');
                expect(stepOf(chat)).toHaveLength(1);
                expect(existsSync(join(path, 'after'))).toBe(false);
            }
        );

        test.skipIf(!posix)('are not left out once the worktree is gone, which the item does not know', async () => {
            const { chat, retry, repo, flag, runOf, items } = await failing();
            const before = items(chat);

            git(repo, 'worktree', 'remove', '--force', chat.workspace!.path);
            expect(failure(await retry({ skipFailed: true }))).toMatchObject({
                code: 'invalid',
                message: 'The worktree is gone. Try the setup again',
            });
            expect(items(chat)).toEqual(before);

            writeFileSync(flag, '');
            expect((await retry()).ok).toBe(true);
            await waitFor(() => runOf(chat.id).status === 'succeeded', 'the worktree to be made again');
        });

        test.skipIf(!posix)(
            'keep a later message of a conversation, and let the queue it held go on once the turn does',
            async () => {
                const { engine, make, send, configure, root, repo, h, runOf, chatOf, items, stepOf } = await setup();
                const flag = join(root, 'flag');
                const chat = await make({ mode: 'new' });

                writeFileSync(flag, '');
                configure({ setup: { command: `sleep 0.3; test -f '${flag}'` } });
                await send(chat, 'First');
                git(repo, 'worktree', 'remove', '--force', chat.workspace!.path);
                rmSync(flag);

                h.ok('chat.send', { chatId: chat.id, text: 'Second' });
                h.ok('chat.send', { chatId: chat.id, text: 'Third' });
                await waitFor(() => runOf(chat.id).status === 'failed', 'the setup to fail');
                await waitFor(() => chatOf(chat.id).queuePaused === 'failed', 'the queue to be held');
                expect(engine.turns).toHaveLength(1);

                writeFileSync(flag, '');
                expect((await h.sendAsync('chat.retrySetup', { chatId: chat.id })).ok).toBe(true);
                expect(failure(await h.sendAsync('chat.retrySetup', { chatId: chat.id })).code).toBe('conflict');
                await waitFor(() => engine.turns.length === 3 && runOf(chat.id).status === 'succeeded', 'both turns');

                expect(engine.turns[1].prompt).toContain('Second');
                expect(engine.turns[1].resumeSessionId).toBe('s1');
                expect(engine.turns[2].prompt).toContain('Third');
                expect(items(chat).flatMap(({ body }) => (body.kind === 'user' ? [body.text] : []))).toEqual([
                    'First',
                    'Second',
                    'Third',
                ]);
                expect(stepOf(chat).map(({ state }) => state)).toEqual(['done', 'done']);
            }
        );

        test.skipIf(!posix)(
            'of a worktree another chat went on in: trying again runs them, and leaving them out says they may have run since',
            async () => {
                const { engine, chat, flag, retry, make, send, h, chatOf, runOf, stepOf } = await failing();
                const { path } = chat.workspace!;
                const again = await make({ mode: 'existing', path });
                const late = await make({ mode: 'existing', path });

                await send(again, 'Again', 'failed');
                await send(late, 'Late', 'failed');
                expect(chatOf(again.id).workspace?.id).toBe(chat.workspace!.id);

                // The first chat starts without the setup, which makes the worktree ready for all of them.
                expect((await retry({ skipFailed: true })).ok).toBe(true);
                await waitFor(() => runOf(chat.id).status === 'succeeded', 'the first chat to go on');
                expect(engine.turns[0].prompt).not.toContain('may have run them since');

                writeFileSync(flag, '');
                expect((await h.sendAsync('chat.retrySetup', { chatId: again.id })).ok).toBe(true);
                await waitFor(() => runOf(again.id).status === 'succeeded', 'the setup to run again');
                expect(existsSync(join(path, 'after'))).toBe(true);
                expect(kinds(stepOf(again)[0])).toContain('touch after done');

                expect((await h.sendAsync('chat.retrySetup', { chatId: late.id, skipFailed: true })).ok).toBe(true);
                await waitFor(() => runOf(late.id).status === 'succeeded', 'the last chat to go on');
                expect(engine.turns.at(-1)!.prompt).toContain('may have run them since');
                expect(chatOf(late.id).workspace?.ready).toBe(true);
            }
        );

        test.skipIf(!posix)('are not left out for the worktree a chat moved to after the failure', async () => {
            const { engine, chat, retry, make, send, h, chatOf, runOf } = await failing();
            const target = await make({ mode: 'new' });

            await send(target, 'Target', 'failed');
            await h.okAsync('chat.move', {
                chatId: chat.id,
                folderId: target.folderId!,
                worktreePath: target.workspace!.path,
                expected: { folderId: chat.folderId, workspaceId: chat.workspace!.id },
            });

            expect(failure(await retry({ skipFailed: true })).code).toBe('invalid');
            expect(chatOf(target.id).workspace?.ready).toBe(false);
            expect(runOf(chat.id).status).toBe('failed');
            expect(engine.turns).toHaveLength(0);
        });

        test('are not tried again after a turn that failed for another reason', async () => {
            const { make, send, h } = await setup({
                // biome-ignore lint/correctness/useYield: a session that fails at once
                script: async function* () {
                    throw new Error('the agent broke');
                },
            });
            const chat = await make({ mode: 'new' });

            expect(failure(await h.sendAsync('chat.retrySetup', { chatId: chat.id })).code).toBe('invalid');
            await send(chat, 'Start', 'failed');
            expect(failure(await h.sendAsync('chat.retrySetup', { chatId: chat.id })).code).toBe('invalid');
        });
    });

    test.skipIf(!posix)(
        'stops a command that runs over the time, with everything it started, and fails the turn; the next message runs it again',
        async () => {
            const { engine, repo, make, send, stepOf, chatOf, configure } = await setup({
                timings: { ...SHORT_TIMINGS, setupMs: 1000 },
            });
            const survived = join(repo, 'survived');
            const chat = await make({ mode: 'new' });
            const { path } = chat.workspace!;

            // A child in the background, which would leave its mark after the command was stopped if the stop reached the command only.
            configure({ setup: { command: `(sleep 2; touch '${survived}') &\necho started\nsleep 30` } });

            const startedAt = Date.now();
            const failed = await send(chat, 'Start', 'failed');

            expect(failed.error).toBe('The setup command was stopped after 1 second');
            expect(Date.now() - startedAt).toBeLessThan(8000);
            expect(logOf(stepOf(chat)[0])).toContain('started');
            expect(engine.turns).toHaveLength(0);
            expect(chatOf(chat.id).workspace?.ready).toBe(false);
            expect(existsSync(path)).toBe(true);

            await Bun.sleep(2500);
            expect(existsSync(survived)).toBe(false);

            configure({ setup: { command: 'touch done' } });
            await send(chat, 'Again');
            expect(existsSync(join(path, 'done'))).toBe(true);
            expect(chatOf(chat.id).workspace?.ready).toBe(true);
            expect(stepOf(chat).map(body => body.state)).toEqual(['error', 'done']);
        }
    );

    test.skipIf(!posix)(
        'is stopped by the Stop of the turn: the command and what it started are killed, the item ends as stopped and the worktree is not ready',
        async () => {
            const { h, engine, repo, make, stepOf, chatOf, runOf, configure } = await setup();
            const survived = join(repo, 'survived');
            const chat = await make({ mode: 'new' });

            configure({ setup: { command: `(sleep 2; touch '${survived}') &\necho started\nsleep 30` } });
            h.ok('chat.send', { chatId: chat.id, text: 'Start' });
            await waitFor(
                () => chatOf(chat.id).orchestratorRunId && logOf(stepOf(chat)[0]).includes('started'),
                'the command to start'
            );

            const stoppedAt = Date.now();

            h.ok('run.cancel', { runId: chatOf(chat.id).orchestratorRunId });
            await waitFor(
                () => runOf(chat.id).status === 'cancelled' && stepOf(chat)[0]?.state === 'error',
                'the run to be cancelled and the step to end'
            );
            expect(Date.now() - stoppedAt).toBeLessThan(5000);
            expect(stepOf(chat)).toEqual([expect.objectContaining({ state: 'error', error: STOPPED_TOOL })]);
            expect(engine.turns).toHaveLength(0);
            expect(chatOf(chat.id).workspace?.ready).toBe(false);

            await Bun.sleep(2500);
            expect(existsSync(survived)).toBe(false);

            // The next message finds the worktree there and runs the setup again.
            configure({ setup: { command: 'touch done' } });
            h.ok('chat.send', { chatId: chat.id, text: 'Go on' });
            await waitFor(() => chatOf(chat.id).workspace?.ready, 'the worktree to be set up');
            expect(existsSync(join(chat.workspace!.path, 'done'))).toBe(true);
        }
    );

    test.skipIf(!posix)('does not wait for a process that a command leaves behind holding its output', async () => {
        const { make, send, stepOf, configure } = await setup();
        const chat = await make({ mode: 'new' });

        configure({ setup: { command: 'echo bye\nsleep 8 &' } });

        const startedAt = Date.now();

        await send(chat, 'Start');
        expect(Date.now() - startedAt).toBeLessThan(5000);
        expect(logOf(stepOf(chat)[0])).toContain('bye');
    });

    test.skipIf(!posix)(
        'is not run for a folder that has none, a folder whose settings are only a base branch, nor again for a worktree that is ready',
        async () => {
            const { repo, root, make, send, stepOf, configure } = await setup();
            const runs = join(root, 'runs.log');
            const plain = await make({ mode: 'new' });

            configure({ baseBranch: 'main' });
            await send(plain, 'No setup');
            expect(logOf(stepOf(plain)[0])).not.toContain('Running the setup command');

            writeFileSync(join(repo, '.env'), 'TOKEN=1\n');
            configure({ setup: { files: ['.env'], command: `echo run >> '${runs}'` } });

            const chat = await make({ mode: 'new' });

            await send(chat, 'Set up');
            await send(chat, 'Again');
            await send(chat, 'And again');

            expect(readFileSync(runs, 'utf8')).toBe('run\n');
            expect(stepOf(chat)).toHaveLength(1);
            // A worktree that was made before the setting is not set up by it either.
            expect(existsSync(join(plain.workspace!.path, '.env'))).toBe(false);
            await send(plain, 'Still no setup');
            expect(existsSync(join(plain.workspace!.path, '.env'))).toBe(false);
            expect(readFileSync(runs, 'utf8')).toBe('run\n');
        }
    );

    test.skipIf(!posix)('is not run for a worktree that was found: it is used as it is, with no step', async () => {
        const { repo, root, make, send, stepOf, configure } = await setup();
        const tree = join(root, 'feature-tree');
        const ran = join(root, 'ran');

        git(repo, 'worktree', 'add', '-q', '-b', 'feature', tree);
        writeFileSync(join(repo, '.env'), 'TOKEN=1\n');
        configure({ setup: { files: ['.env'], command: `touch '${ran}'` } });

        const chat = await make({ mode: 'existing', path: tree });

        await send(chat, 'Carry on');

        expect(stepOf(chat)).toEqual([]);
        expect(existsSync(ran)).toBe(false);
        expect(existsSync(join(tree, '.env'))).toBe(false);
    });

    test('reads the settings when the worktree is made, not when the chat is: a setting changed in between counts', async () => {
        const { repo, make, send, stepOf, configure } = await setup();

        writeFileSync(join(repo, '.env'), 'TOKEN=1\n');

        const chat = await make({ mode: 'new' });

        configure({ setup: { files: ['.env'] } });
        await send(chat, 'Start');
        expect(existsSync(join(chat.workspace!.path, '.env'))).toBe(true);
        expect(logOf(stepOf(chat)[0])).toContain('Copied .env');
    });

    test("is a command for the system's shell: sh -c as written, and on Windows one cmd line with the lines joined and the quotes left alone", () => {
        expect(setupShell('bun install\nbun run build', 'linux')).toEqual({
            argv: ['sh', '-c', 'bun install\nbun run build'],
            verbatim: false,
        });
        expect(setupShell('echo hi', 'darwin')).toEqual({ argv: ['sh', '-c', 'echo hi'], verbatim: false });
        expect(setupShell('bun install\r\n\r\n  bun run "build all"  \n', 'win32', {})).toEqual({
            argv: ['cmd.exe', '/d', '/s', '/c', '"bun install & bun run "build all""'],
            verbatim: true,
        });
        expect(setupShell('echo %CLOWDY_BRANCH%', 'win32', { ComSpec: 'C:\\Windows\\System32\\cmd.exe' }).argv).toEqual(
            ['C:\\Windows\\System32\\cmd.exe', '/d', '/s', '/c', '"echo %CLOWDY_BRANCH%"']
        );
    });

    test.skipIf(!posix)(
        'runs .clowdy/config.json worktree.init alongside folder setup, supporting JSONC, file fallback, and list commands',
        async () => {
            const { engine, repo, root, make, send, stepOf, chatOf, configure } = await setup();
            const orderLog = join(root, 'order.log');

            mkdirSync(join(repo, '.clowdy'), { recursive: true });
            writeFileSync(join(repo, '.env'), 'SECRET=1\n');
            writeFileSync(join(repo, '.env.local'), 'LOCAL=1\n');
            writeFileSync(
                join(repo, '.clowdy', 'config.json'),
                `{
                    // repo-checked init hook
                    "worktree": {
                        "files": [".env", ".env.local",],
                        "init": [
                            "echo init1:$CLOWDY_BRANCH >> '${orderLog}'",
                            "test -f .env && test -f .env.local && echo init2:$CLOWDY_WORKSPACE_PATH >> '${orderLog}'",
                        ],
                    },
                }`
            );
            git(repo, 'add', '.clowdy/config.json');
            git(repo, 'commit', '-q', '-m', 'add clowdy config');

            configure({
                setup: {
                    files: ['.env'],
                    command: `echo folder >> '${orderLog}'`,
                },
            });

            const chat = await make({ mode: 'new' });
            const { path, branch } = chat.workspace!;

            await send(chat, 'Start');

            expect(readFileSync(orderLog, 'utf8').trim().split('\n')).toEqual([
                'folder',
                `init1:${branch}`,
                `init2:${path}`,
            ]);
            expect(readFileSync(join(path, '.env'), 'utf8')).toBe('SECRET=1\n');
            expect(readFileSync(join(path, '.env.local'), 'utf8')).toBe('LOCAL=1\n');

            const log = logOf(stepOf(chat)[0]);
            expect(log.match(/Copied \.env$/gm)).toHaveLength(1);
            expect(log).toContain('Running the setup command');
            expect(log).toContain('Running .clowdy/config.json worktree init');
            expect(chatOf(chat.id).workspace?.ready).toBe(true);
            expect(engine.turns).toHaveLength(1);
        }
    );

    test.skipIf(!posix)(
        'names the command that was not found instead of the exit code, and keeps the code when the shell named none',
        async () => {
            const { make, send, configure } = await setup();
            const chat = await make({ mode: 'new' });

            configure({ setup: { command: 'clowdy-no-such-tool install' } });
            expect((await send(chat, 'Tool', 'failed')).error).toBe(
                'The setup command failed: clowdy-no-such-tool is not installed or not on the PATH'
            );

            configure({ setup: { command: "echo 'zsh:1: command not found: pnpm'; exit 127" } });
            expect((await send(chat, 'Zsh', 'failed')).error).toBe(
                'The setup command failed: pnpm is not installed or not on the PATH'
            );

            configure({ setup: { command: './no-such-script.sh' } });
            expect((await send(chat, 'Script', 'failed')).error).toBe(
                'The setup command failed: ./no-such-script.sh was not found'
            );

            configure({ setup: { command: 'exit 127' } });
            expect((await send(chat, 'Silent', 'failed')).error).toBe('The setup command failed with exit code 127');
        }
    );

    test.skipIf(!posix)(
        'runs .clowdy/config.json when folder settings have no setup, prefers the worktree copy over main checkout, and falls back when absent',
        async () => {
            const { repo, root, make, send, chatOf } = await setup();
            const runs = join(root, 'runs.log');

            // Uncommitted in main checkout only: new worktree falls back to main checkout's copy.
            mkdirSync(join(repo, '.clowdy'), { recursive: true });
            writeFileSync(
                join(repo, '.clowdy', 'config.json'),
                JSON.stringify({ worktree: { init: `echo from-root >> '${runs}'` } })
            );

            const fallbackChat = await make({ mode: 'new' });
            await send(fallbackChat, 'Fallback');
            expect(readFileSync(runs, 'utf8')).toBe('from-root\n');
            expect(chatOf(fallbackChat.id).workspace?.ready).toBe(true);

            // Committed on the branch: worktree's own copy overrides main checkout's copy.
            const worktreeChat = await make({ mode: 'new' });
            writeFileSync(
                join(repo, '.clowdy', 'config.json'),
                JSON.stringify({ worktree: { init: `echo from-branch >> '${runs}'` } })
            );
            git(repo, 'add', '.clowdy/config.json');
            git(repo, 'commit', '-q', '-m', 'commit branch config');
            writeFileSync(
                join(repo, '.clowdy', 'config.json'),
                JSON.stringify({ worktree: { init: `echo root-edited >> '${runs}'` } })
            );

            const committedChat = await make({ mode: 'new' });
            await send(committedChat, 'Branch');
            expect(readFileSync(runs, 'utf8').trim().split('\n')).toEqual(['from-root', 'from-branch']);
            expect(chatOf(worktreeChat.id).workspace?.ready).toBe(false);
        }
    );

    test.skipIf(!posix)(
        'fails setup cleanly when .clowdy/config.json is invalid or escapes via symlink, and retries on the next turn',
        async () => {
            const { engine, repo, root, make, send, chatOf } = await setup();
            const outside = join(root, 'outside.json');

            writeFileSync(outside, JSON.stringify({ worktree: { init: 'touch pwned' } }));
            mkdirSync(join(repo, '.clowdy'), { recursive: true });
            symlinkSync(outside, join(repo, '.clowdy', 'config.json'));

            const symlinkChat = await make({ mode: 'new' });
            const symlinkFailed = await send(symlinkChat, 'Start', 'failed');

            expect(symlinkFailed.error).toContain("Couldn't read .clowdy/config.json");
            expect(engine.turns).toHaveLength(0);
            expect(chatOf(symlinkChat.id).workspace?.ready).toBe(false);
            expect(existsSync(join(symlinkChat.workspace!.path, 'pwned'))).toBe(false);

            // Replace with invalid JSON, verify error, then fix and verify retry succeeds.
            rmSync(join(repo, '.clowdy', 'config.json'));
            writeFileSync(join(repo, '.clowdy', 'config.json'), '{not json');

            const badChat = await make({ mode: 'new' });
            const badFailed = await send(badChat, 'Start', 'failed');
            expect(badFailed.error).toContain('Invalid .clowdy/config.json');
            expect(chatOf(badChat.id).workspace?.ready).toBe(false);

            writeFileSync(
                join(repo, '.clowdy', 'config.json'),
                JSON.stringify({ worktree: { init: 'touch recovered' } })
            );
            await send(badChat, 'Retry');
            expect(existsSync(join(badChat.workspace!.path, 'recovered'))).toBe(true);
            expect(chatOf(badChat.id).workspace?.ready).toBe(true);
        }
    );
});

/** The messages of a conversation the tests hold: the agent's first turn is held by the gate while a thread is made, and the others end at once. */
const holding = (gate: ReturnType<typeof latch>): Script =>
    async function* (turn) {
        if (turn.options.prompt.includes('Hold the line')) {
            yield { type: 'session', sessionId: `s${turn.number}` };
            await gate.wait(turn.signal);
            yield { type: 'text', delta: 'Done', done: true };
            yield { type: 'done', result: 'Done' };

            return;
        }

        yield* finishing(turn);
    };

describe('moving a chat', () => {
    test('creates a new worktree from the chat checkout and continues the same conversation there', async () => {
        const { h, engine, repo, root, make, send } = await setup({ origin: true });
        const source = join(root, 'source');
        git(repo, 'worktree', 'add', '-q', '-b', 'feature', source);
        git(source, 'commit', '--allow-empty', '-m', 'Feature commit');
        const chat = await make({ mode: 'existing', path: source });
        await send(chat, 'Inspect the feature');
        writeFileSync(join(source, 'notes.txt'), 'Local notes');

        const moved = await h.okAsync('chat.moveToNewWorktree', {
            chatId: chat.id,
            branchName: 'follow-up',
            branchPrefix: 'dev',
            expected: { folderId: chat.folderId, workspaceId: chat.workspace!.id },
        });

        await send(chat, 'Continue');
        expect({
            id: moved.chat.id,
            workspace: moved.chat.workspace,
            head: git(moved.path, 'rev-parse', 'HEAD'),
            sourceBranch: git(source, 'branch', '--show-current'),
            sourceNotes: readFileSync(join(source, 'notes.txt'), 'utf8'),
            movedNotes: existsSync(join(moved.path, 'notes.txt')),
            nextTurn: engine.turns[1],
        }).toMatchObject({
            id: chat.id,
            workspace: { path: moved.path, branch: 'dev/follow-up', ready: true },
            head: git(source, 'rev-parse', 'HEAD'),
            sourceBranch: 'feature',
            sourceNotes: 'Local notes',
            movedNotes: false,
            nextTurn: { cwd: realpathSync(moved.path), reconstruct: true },
        });
    });

    test('starts from the checkout containing a promoted thread’s own working directory', async () => {
        const gate = latch();
        const { h, repo, root, make, runOf, chatOf } = await setup({ script: holding(gate) });
        const other = join(root, 'other');
        git(repo, 'worktree', 'add', '-q', '-b', 'feature', other);
        git(other, 'commit', '--allow-empty', '-m', 'Feature commit');
        const cwd = join(other, 'subdir');
        mkdirSync(cwd);
        const chat = await make();
        h.ok('chat.send', { chatId: chat.id, text: 'Hold the line' });
        await waitFor(() => runOf(chat.id).status === 'running', 'the parent turn to start');
        try {
            const spawn = toolsFor(toolDeps(h.daemon.services), runOf(chat.id), 'autopilot').find(
                tool => tool.name === 'thread_spawn'
            )!;
            const { threadId } = (await spawn.execute(
                { prompt: 'Look around', cwd },
                new AbortController().signal
            )) as {
                threadId: string;
            };
            await waitFor(() => runOf(threadId).status === 'succeeded', 'the thread to finish');
            h.ok('chat.promote', { chatId: threadId });

            const moved = await h.okAsync('chat.moveToNewWorktree', {
                chatId: threadId,
                branchName: 'from-subdirectory',
                expected: { folderId: chatOf(threadId).folderId },
            });
            expect(git(moved.path, 'rev-parse', 'HEAD')).toBe(git(other, 'rev-parse', 'HEAD'));
        } finally {
            gate.release();
        }
    });

    test('closes the idle session and carries the conversation to an existing worktree', async () => {
        const script: Script = async function* (turn) {
            yield* finishing(turn);
            await turn.received();
        };
        const { h, engine, repo, root, make, send, chatOf, items, store } = await setup({ script, canFork: true });
        engine.sendAnswer = () => true;
        const source = join(root, 'source');
        const target = join(root, 'target');
        git(repo, 'worktree', 'add', '-q', '-b', 'source', source);
        git(repo, 'worktree', 'add', '-q', '-b', 'target', target);
        const chat = await make({ mode: 'existing', path: source });
        const destination = await make({ mode: 'existing', path: target });
        const first = await send(chat, 'Investigate the checkout');
        const originalItems = items(chat);
        const originalAnswer = listItems(store.db, first.id, 0, true).find(item => item.canFork);
        expect(originalAnswer?.body.kind).toBe('assistant');
        writeFileSync(join(source, 'notes.txt'), 'Keep this in the original checkout');
        const input = {
            chatId: chat.id,
            folderId: destination.folderId!,
            worktreePath: target,
            expected: { folderId: chat.folderId, workspaceId: chat.workspace!.id },
        };

        const moved = await h.okAsync('chat.move', input);

        expect(moved.chat).toMatchObject({
            id: chat.id,
            orchestratorRunId: first.id,
            workspace: destination.workspace!,
        });
        expect(items(chat)).toEqual(originalItems);
        expect(
            listItems(store.db, first.id, 0, true).find(item => item.id === originalAnswer?.id)?.canFork
        ).toBeUndefined();
        expect(engine.closed).toBe(1);
        expect(readFileSync(join(source, 'notes.txt'), 'utf8')).toBe('Keep this in the original checkout');
        expect(existsSync(join(target, 'notes.txt'))).toBe(false);
        expect(await h.sendAsync('chat.move', input)).toMatchObject({ ok: false, error: { code: 'conflict' } });

        const second = await send(chat, 'Continue from the findings');
        expect(chatOf(chat.id).workspace).toEqual(destination.workspace);
        expect(engine.turns[1]).toMatchObject({ cwd: realpathSync(target), reconstruct: true });
        expect(engine.turns[1]!.resumeSessionId).toBeUndefined();
        expect(engine.turns[1]!.history!()).toContain('Investigate the checkout');
        expect(engine.turns[1]!.history!()).toContain('Done');
        expect(second.sessionId).toBe('s2');
        const forkable = listItems(store.db, first.id, 0, true).filter(item => item.canFork);
        expect(forkable).toHaveLength(1);
        expect(forkable[0]!.id).not.toBe(originalAnswer?.id);
    });

    test('moves same-worktree threads with their parent, closes their idle sessions, and leaves own-worktree, custom-cwd, and archived threads behind', async () => {
        const gate = latch();
        const script: Script = async function* (turn) {
            if (turn.options.prompt.includes('Start root')) {
                yield { type: 'session', sessionId: `s-${turn.number}` };
                await gate.wait(turn.signal);
                yield { type: 'text', delta: 'Done', done: true };
                yield { type: 'done', result: 'Done' };
                return;
            }
            yield* finishing(turn);
            if (!turn.options.prompt.includes('Continue')) await turn.received();
        };
        const { h, engine, repo, root, make, send, chatOf, runOf } = await setup({ script });
        engine.sendAnswer = () => true;
        const source = join(root, 'source');
        const target = join(root, 'target');
        const customCwd = join(root, 'custom');
        mkdirSync(customCwd);
        git(repo, 'worktree', 'add', '-q', '-b', 'source', source);
        git(repo, 'worktree', 'add', '-q', '-b', 'target', target);
        const chat = await make({ mode: 'existing', path: source });
        const destination = await make({ mode: 'existing', path: target });

        h.ok('chat.send', { chatId: chat.id, text: 'Start root' });
        await waitFor(() => runOf(chat.id).status === 'running', 'root turn to start');

        let sharedId = '';
        let isolatedId = '';
        let customId = '';
        let archivedId = '';
        try {
            const spawn = toolsFor(toolDeps(h.daemon.services), runOf(chat.id), 'autopilot').find(
                tool => tool.name === 'thread_spawn'
            )!;
            sharedId = (
                (await spawn.execute({ prompt: 'Shared work' }, new AbortController().signal)) as {
                    threadId: string;
                }
            ).threadId;
            isolatedId = (
                (await spawn.execute(
                    { prompt: 'Isolated work', worktree: true, title: 'Isolated thread' },
                    new AbortController().signal
                )) as { threadId: string }
            ).threadId;
            customId = (
                (await spawn.execute(
                    { prompt: 'Custom folder work', cwd: customCwd },
                    new AbortController().signal
                )) as { threadId: string }
            ).threadId;
            archivedId = (
                (await spawn.execute({ prompt: 'Old shared work' }, new AbortController().signal)) as {
                    threadId: string;
                }
            ).threadId;
        } finally {
            gate.release();
        }

        await waitFor(
            () => [chat.id, sharedId, isolatedId, customId, archivedId].every(id => runOf(id).status === 'succeeded'),
            'root and all threads to settle'
        );
        h.ok('chat.setArchived', { chatId: archivedId, archived: true });

        const moved = await h.okAsync('chat.move', {
            chatId: chat.id,
            folderId: destination.folderId!,
            worktreePath: target,
            expected: { folderId: chat.folderId, workspaceId: chat.workspace!.id },
        });

        expect(moved.chat.workspace).toEqual(destination.workspace);
        expect(chatOf(sharedId).workspace).toEqual(destination.workspace);
        expect(runOf(sharedId).sessionId).toBe('clowdy-moved:');
        expect(chatOf(isolatedId).workspace?.id).not.toBe(destination.workspace!.id);
        expect(chatOf(customId).workspace).toEqual(chat.workspace);
        expect(getRunWork(h.store.db, runOf(customId).id).cwd).toBe(customCwd);
        expect(chatOf(archivedId).workspace).toEqual(chat.workspace);
        expect(
            h
                .events()
                .some(
                    event =>
                        event.data.type === 'chat.upserted' &&
                        event.data.chat.id === sharedId &&
                        event.data.chat.workspace?.id === destination.workspace!.id
                )
        ).toBe(true);

        const turnsBefore = engine.turns.length;
        await send(chatOf(sharedId), 'Continue shared thread');
        expect(engine.turns[turnsBefore]).toMatchObject({
            cwd: realpathSync(target),
            reconstruct: true,
            resumeSessionId: undefined,
        });
    });

    test('refuses to move when a descendant has an in-flight chat change or a same-worktree descendant has queued messages', async () => {
        const gate = latch();
        const threadGate = latch();
        const script: Script = async function* (turn) {
            if (turn.options.prompt.includes('Start root')) {
                yield { type: 'session', sessionId: `s-${turn.number}` };
                await gate.wait(turn.signal);
                yield { type: 'text', delta: 'Done', done: true };
                yield { type: 'done', result: 'Done' };
                return;
            }
            if (turn.options.prompt.includes('Hold for queue')) {
                yield { type: 'session', sessionId: `s-${turn.number}` };
                await threadGate.wait(turn.signal);
                yield { type: 'text', delta: 'Done', done: true };
                yield { type: 'done', result: 'Done' };
                return;
            }
            yield* finishing(turn);
        };
        const { h, repo, root, make, chatOf, runOf } = await setup({ script });
        const source = join(root, 'source');
        const target = join(root, 'target');
        git(repo, 'worktree', 'add', '-q', '-b', 'source', source);
        git(repo, 'worktree', 'add', '-q', '-b', 'target', target);
        const chat = await make({ mode: 'existing', path: source });
        const destination = await make({ mode: 'existing', path: target });

        h.ok('chat.send', { chatId: chat.id, text: 'Start root' });
        await waitFor(() => runOf(chat.id).status === 'running', 'root turn to start');
        let threadId = '';
        try {
            const spawn = toolsFor(toolDeps(h.daemon.services), runOf(chat.id), 'autopilot').find(
                tool => tool.name === 'thread_spawn'
            )!;
            threadId = (
                (await spawn.execute({ prompt: 'Descendant work' }, new AbortController().signal)) as {
                    threadId: string;
                }
            ).threadId;
        } finally {
            gate.release();
        }
        await waitFor(
            () => runOf(chat.id).status === 'succeeded' && runOf(threadId).status === 'succeeded',
            'root and descendant to settle'
        );

        const releaseChange = beginChatChange(h.store, threadId);
        try {
            expect(
                await h.sendAsync('chat.move', {
                    chatId: chat.id,
                    folderId: destination.folderId!,
                    worktreePath: target,
                    expected: { folderId: chat.folderId, workspaceId: chat.workspace!.id },
                })
            ).toMatchObject({ ok: false, error: { code: 'conflict' } });
        } finally {
            releaseChange();
        }

        h.ok('chat.send', { chatId: threadId, text: 'Hold for queue' });
        await waitFor(() => runOf(threadId).status === 'running', 'thread second turn to start');
        h.ok('chat.send', { chatId: threadId, text: 'Queued for old worktree', mode: 'queue' });
        h.ok('run.cancel', { runId: runOf(threadId).id });
        threadGate.release();
        await waitFor(() => runOf(threadId).status === 'cancelled', 'thread to stop with queued message');
        expect(chatOf(threadId).queue?.length).toBe(1);
        expect(
            await h.sendAsync('chat.move', {
                chatId: chat.id,
                folderId: destination.folderId!,
                worktreePath: target,
                expected: { folderId: chat.folderId, workspaceId: chat.workspace!.id },
            })
        ).toMatchObject({ ok: false, error: { code: 'conflict' } });
    });

    test('refuses to move the chat while it has a running turn', async () => {
        const gate = latch();
        const { h, repo, root, folder, make, runOf, chatOf, engine } = await setup({ script: holding(gate) });
        const target = join(root, 'target');
        git(repo, 'worktree', 'add', '-q', '-b', 'target', target);
        const chat = await make();
        h.ok('chat.send', { chatId: chat.id, text: 'Hold the line' });
        await waitFor(() => engine.turns.length === 1, 'the agent to start');
        try {
            expect(
                await h.sendAsync('chat.move', {
                    chatId: chat.id,
                    folderId: folder.id,
                    worktreePath: target,
                    expected: { folderId: chat.folderId },
                })
            ).toMatchObject({ ok: false, error: { code: 'conflict' } });
            expect(chatOf(chat.id).workspace).toBeUndefined();
            expect(runOf(chat.id).status).toBe('running');
        } finally {
            gate.release();
        }
    });

    test('keeps the first prompt and its attachment if the chat was stopped before starting', async () => {
        const gate = latch();
        const { h, root, project, folder, make, engine, runOf, send } = await setup({ script: holding(gate) });
        const targetPath = join(root, 'notes');
        mkdirSync(targetPath);
        const { project: updated } = h.ok('project.update', {
            projectId: project.id,
            folders: [{ id: folder.id }, { path: targetPath }],
            settings: { maxParallelRuns: 1 },
        }) as { project: Project };
        const blocker = await make();
        const chat = await make();
        const file = await h.fetch(`${ROUTES.projectAttachments(project.id)}?name=brief.txt`, {
            method: 'POST',
            body: 'Checkout brief',
        });
        expect(file.status).toBe(200);
        const { id: attachmentId } = (await file.json()) as { id: string };

        h.ok('chat.send', { chatId: blocker.id, text: 'Hold the line' });
        await waitFor(() => engine.turns.length === 1, 'the only slot to be held');
        try {
            const { runId } = h.ok('chat.send', {
                chatId: chat.id,
                text: 'Read this brief',
                attachmentIds: [attachmentId],
            });
            expect(runOf(chat.id).status).toBe('queued');
            h.ok('run.cancel', { runId });

            await h.okAsync('chat.move', {
                chatId: chat.id,
                folderId: updated.folders[1]!.id,
                expected: { folderId: chat.folderId },
            });
            expect(runOf(chat.id).sessionId).toBeUndefined();
        } finally {
            gate.release();
        }

        await send(chat, 'Continue');
        expect(engine.turns[1]?.cwd).toBe(realpathSync(targetPath));
        expect(engine.turns[1]?.prompt).toContain('Read this brief');
        expect(engine.turns[1]?.files?.map(file => file.id)).toEqual([attachmentId]);
    });

    test('worktree_move creates and prepares a worktree mid-turn, updates the chat immediately, and switches cwd on the next turn', async () => {
        const gate = latch();
        const { h, engine, configure, make, runOf, chatOf, items, store } = await setup({
            script: holding(gate),
            canFork: true,
        });
        engine.sendAnswer = () => true;
        configure({ setup: { command: 'touch .prepared' } });
        const chat = await make();
        h.ok('chat.send', { chatId: chat.id, text: 'Hold the line in main checkout' });
        await waitFor(() => engine.turns.length === 1, 'the first turn to start');

        let movedPath = '';
        try {
            const moveTool = toolsFor(toolDeps(h.daemon.services), runOf(chat.id), 'default').find(
                tool => tool.name === 'worktree_move'
            )!;
            const outcome = (await moveTool.execute({ name: 'Fix login redirect' }, new AbortController().signal)) as {
                path: string;
                branch: string;
                moved: boolean;
            };
            movedPath = outcome.path;

            expect(outcome).toMatchObject({ branch: 'clowdy/fix-login-redirect', moved: true });
            expect(chatOf(chat.id).workspace).toMatchObject({
                path: movedPath,
                branch: 'clowdy/fix-login-redirect',
                managed: true,
                ready: true,
            });
            expect(existsSync(join(movedPath, '.prepared'))).toBe(true);
            expect(runOf(chat.id).sessionId).toBe('clowdy-moved:');
            expect(() => h.ok('chat.compact', { chatId: chat.id })).toThrow('Send a message before compacting');
            expect(items(chat).some(item => item.body.kind === 'tool' && item.body.name === WORKSPACE_TOOL)).toBe(true);
            expect(
                h
                    .events()
                    .some(
                        event =>
                            event.data.type === 'chat.upserted' &&
                            event.data.chat.id === chat.id &&
                            event.data.chat.workspace?.path === movedPath
                    )
            ).toBe(true);
        } finally {
            gate.release();
        }

        await waitFor(() => runOf(chat.id).status === 'succeeded', 'the first turn to finish');
        expect(engine.closed).toBe(1);
        expect(listItems(store.db, runOf(chat.id).id, 0, true).some(item => item.canFork)).toBe(false);

        h.ok('chat.send', { chatId: chat.id, text: 'Continue in the worktree' });
        await waitFor(() => engine.turns.length === 2, 'the second turn to start');
        expect(engine.turns[1]).toMatchObject({
            cwd: realpathSync(movedPath),
            reconstruct: true,
            resumeSessionId: undefined,
        });
        expect(engine.turns[1]!.history!()).toContain('Hold the line in main checkout');
        await waitFor(() => runOf(chat.id).status === 'succeeded', 'the second turn to finish');
    });

    test('worktree_move attaches an existing worktree mid-turn, refuses invalid calls or active threads, and cleans up failed setup', async () => {
        const gate = latch();
        const { h, engine, project, repo, root, configure, make, runOf, chatOf } = await setup({
            script: holding(gate),
        });
        const existing = join(root, 'existing-wt');
        git(repo, 'worktree', 'add', '-q', '-b', 'feature/existing', existing);
        const chat = await make();
        h.ok('chat.send', { chatId: chat.id, text: 'Hold the line and investigate' });
        await waitFor(() => engine.turns.length === 1, 'the turn to start');

        try {
            const tools = toolsFor(toolDeps(h.daemon.services), runOf(chat.id), 'default');
            const moveTool = tools.find(tool => tool.name === 'worktree_move')!;
            const spawnTool = tools.find(tool => tool.name === 'thread_spawn')!;

            await expect(moveTool.execute({}, new AbortController().signal)).rejects.toThrow('Pass either name');
            await expect(moveTool.execute({ name: 'a', path: existing }, new AbortController().signal)).rejects.toThrow(
                'Pass either name'
            );
            await expect(
                moveTool.execute({ path: existing, base: 'main' }, new AbortController().signal)
            ).rejects.toThrow('--base can only be used');

            const { threadId } = (await spawnTool.execute({ prompt: 'Subtask' }, new AbortController().signal)) as {
                threadId: string;
            };
            expect(toolsFor(toolDeps(h.daemon.services), runOf(threadId), 'default').map(t => t.name)).not.toContain(
                'worktree_move'
            );
            await expect(moveTool.execute({ path: existing }, new AbortController().signal)).rejects.toThrow(
                'still working'
            );
            h.ok('run.cancel', { runId: runOf(threadId).id });
            await waitFor(() => runOf(threadId).status === 'cancelled', 'the thread to stop');

            configure({ setup: { command: 'exit 1' } });
            await expect(moveTool.execute({ name: 'broken-setup' }, new AbortController().signal)).rejects.toThrow();
            expect(chatOf(chat.id).workspace).toBeUndefined();
            expect(listWorkspacesOfProject(h.store.db, project.id)).toHaveLength(0);

            const moved = (await moveTool.execute({ path: existing }, new AbortController().signal)) as {
                path: string;
                branch: string;
                moved: boolean;
            };
            expect(moved).toMatchObject({ path: realpathSync(existing), branch: 'feature/existing', moved: true });
            expect(chatOf(chat.id).workspace).toMatchObject({
                path: realpathSync(existing),
                branch: 'feature/existing',
                managed: false,
                ready: true,
            });
        } finally {
            gate.release();
        }

        await waitFor(() => runOf(chat.id).status === 'succeeded', 'the first turn to finish');
        h.ok('chat.send', { chatId: chat.id, text: 'Follow up' });
        await waitFor(() => engine.turns.length === 3, 'the second turn to start');
        expect(engine.turns[2]).toMatchObject({
            cwd: realpathSync(existing),
            reconstruct: true,
        });
        await waitFor(() => runOf(chat.id).status === 'succeeded', 'the second turn to finish');
    });

    test('worktree_move supports another folder in a multi-folder space without --base and closes a lingering session', async () => {
        const gate = latch();
        const holdingBg: Script = async function* (turn) {
            if (turn.options.prompt.includes('Hold lingering')) {
                yield { type: 'session', sessionId: `s${turn.number}` };
                yield {
                    type: 'background',
                    items: [{ kind: 'command', id: 'cmd-1', title: 'npm run watch' }],
                };
                await gate.wait(turn.signal);
                yield { type: 'text', delta: 'Moved', done: true };
                yield { type: 'done', result: 'Moved' };
                return;
            }
            yield* finishing(turn);
        };
        const { h, engine, project, root, make, runOf, chatOf } = await setup({ script: holdingBg });
        engine.sendAnswer = () => true;
        const api = makeRepo(root, 'shop-api');
        const updated = (
            h.ok('project.update', {
                projectId: project.id,
                folders: [{ id: project.folders[0].id }, { path: api }],
            }) as { project: Project }
        ).project;
        const apiFolder = updated.folders[1]!;

        const chat = await make();
        h.ok('chat.send', { chatId: chat.id, text: 'Hold lingering' });
        await waitFor(() => engine.turns.length === 1, 'the lingering turn to start');

        let movedPath = '';
        try {
            const moveTool = toolsFor(toolDeps(h.daemon.services), runOf(chat.id), 'default').find(
                tool => tool.name === 'worktree_move'
            )!;
            const moved = (await moveTool.execute(
                { name: 'api-endpoint', folder: apiFolder.id },
                new AbortController().signal
            )) as { path: string; branch: string; moved: boolean };
            movedPath = moved.path;
            expect(moved).toMatchObject({ branch: 'clowdy/api-endpoint', moved: true });
            expect(chatOf(chat.id).folderId).toBe(apiFolder.id);
            expect(chatOf(chat.id).workspace?.folderId).toBe(apiFolder.id);
        } finally {
            gate.release();
        }

        await waitFor(() => runOf(chat.id).status === 'succeeded', 'the moved turn to settle instead of lingering');
        expect(engine.closed).toBe(1);
        expect(runOf(chat.id).sessionId).toBe('clowdy-moved:');

        h.ok('chat.send', { chatId: chat.id, text: 'Continue in api worktree' });
        await waitFor(() => engine.turns.length === 2, 'the second turn to start');
        expect(engine.turns[1]).toMatchObject({
            cwd: realpathSync(movedPath),
            reconstruct: true,
        });
        await waitFor(() => runOf(chat.id).status === 'succeeded', 'the second turn to finish');
    });

    test('worktree_move moves same-worktree idle threads along with the parent and leaves own-worktree threads behind', async () => {
        const gate = latch();
        const script: Script = async function* (turn) {
            if (turn.options.prompt.includes('Hold root')) {
                yield { type: 'session', sessionId: `s-${turn.number}` };
                await gate.wait(turn.signal);
                yield { type: 'text', delta: 'Root done', done: true };
                yield { type: 'done', result: 'Root done' };
                return;
            }
            yield* finishing(turn);
            if (!turn.options.prompt.includes('Follow up shared')) await turn.received();
        };
        const { h, engine, make, runOf, chatOf, send } = await setup({ script });
        engine.sendAnswer = () => true;
        const chat = await make();
        h.ok('chat.send', { chatId: chat.id, text: 'Hold root' });
        await waitFor(() => engine.turns.length === 1, 'root turn to start');

        let movedPath = '';
        let sharedId = '';
        let isolatedId = '';
        try {
            const tools = toolsFor(toolDeps(h.daemon.services), runOf(chat.id), 'default');
            const spawn = tools.find(tool => tool.name === 'thread_spawn')!;
            const moveTool = tools.find(tool => tool.name === 'worktree_move')!;

            sharedId = (
                (await spawn.execute({ prompt: 'Shared idle thread' }, new AbortController().signal)) as {
                    threadId: string;
                }
            ).threadId;
            isolatedId = (
                (await spawn.execute(
                    { prompt: 'Isolated idle thread', worktree: true, title: 'Own wt' },
                    new AbortController().signal
                )) as { threadId: string }
            ).threadId;

            await waitFor(
                () => runOf(sharedId).status === 'succeeded' && runOf(isolatedId).status === 'succeeded',
                'both threads to finish'
            );

            const moved = (await moveTool.execute({ name: 'move-with-threads' }, new AbortController().signal)) as {
                path: string;
            };
            movedPath = moved.path;

            expect(chatOf(sharedId).workspace?.path).toBe(movedPath);
            expect(runOf(sharedId).sessionId).toBe('clowdy-moved:');
            expect(chatOf(isolatedId).workspace?.path).not.toBe(movedPath);
        } finally {
            gate.release();
        }

        await waitFor(() => runOf(chat.id).status === 'succeeded', 'root turn to finish');
        const turnsBefore = engine.turns.length;
        await send(chatOf(sharedId), 'Follow up shared');
        expect(engine.turns[turnsBefore]).toMatchObject({
            cwd: realpathSync(movedPath),
            reconstruct: true,
            resumeSessionId: undefined,
        });
    });
});

describe('what a turn works in', () => {
    test("is the worktree: the agent is not handed the main checkout of it, gets the project's other folders, and is told where it is", async () => {
        const { h, engine, project, repo, root, make, send } = await setup();
        const notes = join(root, 'notes');

        mkdirSync(notes);

        const folders = (
            h.ok('project.update', {
                projectId: project.id,
                folders: [{ id: project.folders[0].id }, { path: notes }],
            }) as { project: Project }
        ).project.folders;
        const chat = await make({ mode: 'new' });
        const plain = await make();
        const { path, branch } = chat.workspace!;

        await send(chat, 'Fix the page');
        await send(plain, 'Fix the page too');

        // The main checkout is left out; its git directory, which a commit in the worktree is written to, is handed over in its place.
        expect(engine.turns[0]).toMatchObject({
            cwd: path,
            additionalDirectories: [folders[1].path, join(repo, '.git')],
        });
        expect(engine.turns[0].additionalDirectories).not.toContain(repo);
        // The worktree and its branch are named, and the folder list marks the checkout the worktree is of.
        expect(engine.turns[0].systemPrompt).toContain(path);
        expect(engine.turns[0].systemPrompt).toContain(branch!);
        expect(engine.turns[0].systemPrompt).toContain(
            `- ${repo} (main, you work in a worktree of it)\n- ${folders[1].path}\n`
        );

        // A chat of the same project with no worktree is as it was.
        expect(engine.turns[1]).toMatchObject({ cwd: repo, additionalDirectories: [folders[1].path] });
        expect(engine.turns[1].systemPrompt).not.toContain(path);
        expect(engine.turns[1].systemPrompt).toContain(`- ${repo} (main, you work here)`);
    });

    test("of a chat of another folder is that folder's worktree, and the main folder's checkout is among the other folders", async () => {
        const { h, engine, project, repo, root, make, send } = await setup();
        const api = makeRepo(root, 'shop-api');
        const folders = (
            h.ok('project.update', {
                projectId: project.id,
                folders: [{ id: project.folders[0].id }, { path: api }],
            }) as { project: Project }
        ).project.folders;
        const chat = await make({ mode: 'new' }, { folderId: folders[1].id });

        await send(chat, 'Fix the endpoint');

        // The other folder's checkout, and the git directory of the one the worktree belongs to.
        expect(engine.turns[0]).toMatchObject({
            cwd: chat.workspace!.path,
            additionalDirectories: [repo, join(realpathSync(api), '.git')],
        });
        expect(chat.workspace!.path.endsWith(`${sep}shop-api`)).toBe(true);
        expect(git(chat.workspace!.path, 'rev-parse', '--show-toplevel')).toBe(realpathSync(chat.workspace!.path));
        expect(git(api, 'worktree', 'list', '--porcelain')).toContain(`branch refs/heads/${chat.workspace!.branch}`);
    });

    test("is the run's own cwd before the worktree, and a thread of a chat in a worktree works in the same one, the same row", async () => {
        const gate = latch();
        const { h, engine, repo, store, make, stepOf, chatOf, runOf } = await setup({ script: holding(gate) });
        const chat = await make({ mode: 'new' });
        const { path } = chat.workspace!;

        h.ok('chat.send', { chatId: chat.id, text: 'Hold the line' });
        await waitFor(() => engine.turns.length === 1 && runOf(chat.id).status === 'running', 'the first turn to hold');

        const exec = (input: Record<string, unknown>) =>
            toolsFor(toolDeps(h.daemon.services), runOf(chat.id), 'autopilot')
                .find(tool => tool.name === 'thread_spawn')!
                .execute(input, new AbortController().signal) as Promise<{ threadId: string }>;
        const thread = await exec({ prompt: 'Look around' });
        const elsewhere = tempDir('chat-workspaces-own');
        const own = await exec({ prompt: 'Look elsewhere', cwd: elsewhere });

        await waitFor(() => engine.turns.length === 3, 'both threads to start');

        const turnOf = (text: string) => engine.turns.find(turn => messageOf(turn.prompt).endsWith(text));

        // The thread is in the parent's worktree, with its row; the run's own cwd still wins.
        expect(chatOf(thread.threadId).workspace).toEqual(chatOf(chat.id).workspace);
        expect(chatOf(thread.threadId).folderId).toBe(chat.folderId);
        expect(turnOf('Look around')).toMatchObject({ cwd: path });
        expect(turnOf('Look around')?.additionalDirectories).toEqual([join(repo, '.git')]);
        expect(stepOf(chatOf(thread.threadId))).toEqual([]);
        expect(turnOf('Look elsewhere')).toMatchObject({ cwd: elsewhere });
        expect(chatOf(own.threadId).workspace?.id).toBe(chat.workspace!.id);
        expect(chatsOfWorkspace(store.db, chat.workspace!.id)).toEqual([chat.id, thread.threadId, own.threadId]);
        expect(listWorkspacesOfProject(store.db, chat.projectId)).toHaveLength(1);
        expect(turnOf('Look around')?.systemPrompt).toContain(path);
        expect(turnOf('Look elsewhere')?.systemPrompt).not.toContain(path);
        expect(turnOf('Look elsewhere')?.additionalDirectories).toEqual([repo]);

        gate.release();
        await waitFor(() => runOf(chat.id).status === 'succeeded', 'the first turn to end');
    });

    test("of a fork is the source's worktree, the same row, and its session is opened there", async () => {
        const { h, engine, repo, make, send, stepOf, chatOf } = await setup({ canFork: true });
        const chat = await make({ mode: 'new' });
        const { path } = chat.workspace!;

        await send(chat, 'Start');

        const read = async (chatId: string) =>
            (await (await h.fetch(`/v1/chats/${chatId}/items`)).json()) as StreamItem[];
        const answer = (await read(chat.id)).find(item => item.body.kind === 'assistant')!;
        const { chat: fork } = (await h.okAsync('chat.fork', { chatId: chat.id, itemId: answer.id })) as { chat: Chat };

        expect(engine.forked[0]).toMatchObject({ cwd: path, additionalDirectories: [join(repo, '.git')] });
        expect(engine.forked[0].systemPrompt).toContain(path);
        expect(fork.workspace).toEqual(chatOf(chat.id).workspace);
        expect(fork.folderId).toBe(chat.folderId);
        expect(chatOf(fork.id).workspace?.id).toBe(chat.workspace!.id);

        const before = stepOf(fork).length;

        await send(fork, 'Go on');
        expect(engine.turns.at(-1)).toMatchObject({ cwd: path });
        // The fork's turn made nothing: the worktree is there and ready.
        expect(stepOf(fork)).toHaveLength(before);
    });

    test('archives a chat when its worktree folder leaves the project and restores it into the main folder', async () => {
        const { h, engine, project, repo, root, store, make, send, chatOf } = await setup();
        const api = makeRepo(root, 'shop-api');
        const folders = (
            h.ok('project.update', {
                projectId: project.id,
                folders: [{ id: project.folders[0].id }, { path: api }],
            }) as { project: Project }
        ).project.folders;
        const chat = await make({ mode: 'new' }, { folderId: folders[1].id });
        const inMain = await make({ mode: 'new' });

        await send(chat, 'In the api');
        await send(inMain, 'In the web');

        const cursor = h.store.headCursor();

        const { archiveToken } = await (await h.fetch(ROUTES.folderRemovalPreview(project.id, folders[1].id))).json();
        h.ok('project.update', {
            projectId: project.id,
            folders: [{ id: folders[0].id }],
            folderArchiveToken: archiveToken,
        });

        expect(chatOf(chat.id).archivedAt).toBeTypeOf('number');
        expect(chatOf(chat.id)).not.toHaveProperty('workspace');
        expect(chatOf(chat.id)).not.toHaveProperty('folderId');
        expect(chatOf(inMain.id).workspace?.id).toBe(inMain.workspace!.id);
        expect(
            h
                .events(cursor)
                .flatMap(event => (event.data.type === 'chat.upserted' ? [event.data.chat] : []))
                .at(-1)
        ).toMatchObject({ id: chat.id, archivedAt: expect.any(Number) });
        expect(existsSync(chat.workspace!.path)).toBe(true);
        expect(getWorkspace(store.db, chat.workspace!.id)).toBeDefined();
        h.ok('chat.setArchived', { chatId: chat.id, archived: false });
        await send(chat, 'Again');
        expect(engine.turns.at(-1)?.cwd).toBe(repo);
    });

    test('the rows of a project go with it', async () => {
        const { h, project, store, make } = await setup();

        await make({ mode: 'new' });
        await make({ mode: 'new' });
        expect(listWorkspacesOfProject(store.db, project.id)).toHaveLength(2);

        h.ok('project.delete', { projectId: project.id });
        expect(store.db.query('SELECT COUNT(*) AS n FROM workspaces').get()).toEqual({ n: 0 });
    });
});

describe('the layout of a worktree', () => {
    test('is <workspaces folder>/<project slug>/<chat id8>/<folder name> on clowdy/<chat id8>', () => {
        const project = {
            id: 'prj_X',
            name: 'Shop',
            folders: [
                { id: 'fld_1', path: '/code/shop-web' },
                { id: 'fld_2', path: '/other/shop-web' },
                { id: 'fld_3', path: '/code/api' },
            ],
        } as Project;
        const config = { workspacesDir: join(tempDir(), 'ws') };
        const chatId = 'cht_01M82S6FRZH43TGT47XZCBJ2Y7';

        expect(chatKey(chatId)).toBe('XZCBJ2Y7');
        expect(workspaceLayout(config, project, project.folders[0], chatId)).toEqual({
            path: join(config.workspacesDir, 'shop', 'XZCBJ2Y7', 'shop-web'),
            branch: 'clowdy/XZCBJ2Y7',
        });
        // Two folders of one name are told apart as everywhere else.
        expect(workspaceLayout(config, project, project.folders[1], chatId).path).toBe(
            join(config.workspacesDir, 'shop', 'XZCBJ2Y7', 'shop-web-2')
        );
        expect(workspaceLayout(config, project, project.folders[2], chatId).path.endsWith(`${sep}api`)).toBe(true);
        const renamed = {
            ...project,
            folders: project.folders.map(folder => ({ ...folder, settings: { name: 'Custom' } })),
        };
        expect(workspaceLayout(config, renamed, renamed.folders[1], chatId).path).toBe(
            join(config.workspacesDir, 'shop', 'XZCBJ2Y7', 'shop-web-2')
        );
        // A name Windows does not allow for a folder, and characters it does not allow in one.
        const odd = {
            id: 'prj_X',
            name: 'Shop',
            folders: [
                { id: 'fld_1', path: '/code/aux' },
                { id: 'fld_2', path: '/code/a:b?' },
            ],
        } as Project;

        expect(workspaceLayout(config, odd, odd.folders[0], chatId).path.endsWith(`${sep}aux-folder`)).toBe(true);
        expect(workspaceLayout(config, odd, odd.folders[1], chatId).path.endsWith(`${sep}a-b-`)).toBe(true);
    });

    test('puts the prefix before the chat id8 in the branch, clowdy when there is none, and leaves the path as it is', () => {
        const project = { id: 'prj_X', name: 'Shop', folders: [{ id: 'fld_1', path: '/code/shop-web' }] } as Project;
        const config = { workspacesDir: join(tempDir(), 'ws') };
        const chatId = 'cht_01M82S6FRZH43TGT47XZCBJ2Y7';
        const path = join(config.workspacesDir, 'shop', 'XZCBJ2Y7', 'shop-web');

        expect(workspaceLayout(config, project, project.folders[0], chatId, 'max')).toEqual({
            path,
            branch: 'max/XZCBJ2Y7',
        });
        expect(workspaceLayout(config, project, project.folders[0], chatId, 'team/max')).toEqual({
            path,
            branch: 'team/max/XZCBJ2Y7',
        });
        expect(workspaceLayout(config, project, project.folders[0], chatId, '')).toEqual({
            path,
            branch: 'clowdy/XZCBJ2Y7',
        });
        expect(workspaceLayout(config, project, project.folders[0], chatId, undefined)).toEqual({
            path,
            branch: 'clowdy/XZCBJ2Y7',
        });
        // A name given for the branch replaces the id8 in it only: the folder is still the chat's id8, which nothing renames.
        expect(workspaceLayout(config, project, project.folders[0], chatId, 'max', 'fix-login')).toEqual({
            path,
            branch: 'max/fix-login',
        });
    });

    test("is a chat's own when Clowdy made it and it stands in the folder named by the chat's id8, whatever its branch is called", () => {
        const chatId = 'cht_01M82S6FRZH43TGT47XZCBJ2Y7';
        const at = (id8: string) => join('/home/me/Clowdy/workspaces/shop', id8, 'shop-web');

        expect(ownsWorktree({ id: chatId }, { managed: true, path: at('XZCBJ2Y7') })).toBe(true);
        // Another chat's folder, a folder that only ends alike, one that was found, and the folder itself with no id8 above it.
        expect(ownsWorktree({ id: chatId }, { managed: true, path: at('AAAAAAAA') })).toBe(false);
        expect(ownsWorktree({ id: chatId }, { managed: true, path: at('clowdy-XZCBJ2Y7') })).toBe(false);
        expect(ownsWorktree({ id: chatId }, { managed: false, path: at('XZCBJ2Y7') })).toBe(false);
        expect(ownsWorktree({ id: chatId }, { managed: true, path: '/home/me/shop-web' })).toBe(false);
    });

    test('names the project in kebab case, by its id when the name has nothing a folder can take, and not with a name Windows reserves', () => {
        expect(projectSlug({ id: 'prj_1', name: 'Car Rental' })).toBe('car-rental');
        expect(projectSlug({ id: 'prj_1', name: '  Café  Müller / 2024!  ' })).toBe('cafe-muller-2024');
        expect(projectSlug({ id: 'prj_1', name: 'Магазин' })).toBe('prj_1');
        expect(projectSlug({ id: 'prj_1', name: '***' })).toBe('prj_1');
        expect(projectSlug({ id: 'prj_1', name: 'CON' })).toBe('con-project');
        expect(projectSlug({ id: 'prj_1', name: 'a'.repeat(80) })).toBe('a'.repeat(32));
        expect(projectSlug({ id: 'prj_1', name: `${'a'.repeat(31)} b` })).toBe('a'.repeat(31));
    });

    test('compares places by what is on the disk, a path that is not there yet included', () => {
        const root = tempDir('chat-workspaces-places');
        const real = join(root, 'real');

        mkdirSync(real);
        symlinkSync(real, join(root, 'link'), 'dir');

        expect(samePlace(join(root, 'link', 'later', 'tree'), join(real, 'later', 'tree'))).toBe(true);
        expect(samePlace(join(real, '.', 'x', '..'), real)).toBe(true);
        expect(samePlace(join(real, 'a'), join(real, 'b'))).toBe(false);
        expect(placeOf(join(real, 'a', 'b'))).toBe(join(realpathSync(real), 'a', 'b'));
    });
});

describe('what a stopped or slow program comes to', () => {
    test('a stop kills it, and so does the time; the lines come as they are printed', async () => {
        const program = [
            process.execPath,
            '-e',
            'console.log("one"); console.error("two"); setTimeout(() => {}, 30000)',
        ];
        const lines: string[] = [];
        const stop = new AbortController();
        const timer = setTimeout(() => stop.abort(), 300);
        const stopped = await runLines(program, {
            cwd: tempDir(),
            onLine: line => lines.push(line),
            signal: stop.signal,
        });

        clearTimeout(timer);
        expect(stopped).toEqual({ code: null, timedOut: false, aborted: true });
        expect(lines.sort()).toEqual(['one', 'two']);
        expect(await runLines(program, { cwd: tempDir(), onLine: () => undefined, timeoutMs: 300 })).toEqual({
            code: null,
            timedOut: true,
            aborted: false,
        });
        expect(
            await runLines([process.execPath, '-e', 'process.exit(3)'], { cwd: tempDir(), onLine: () => undefined })
        ).toEqual({ code: 3, timedOut: false, aborted: false });
    });

    test.skipIf(process.platform === 'win32')(
        'a stop ends what the program started and does not wait for it, and one that is stopped already starts nothing',
        async () => {
            const root = tempDir('chat-workspaces-lines');
            const stop = new AbortController();
            const timer = setTimeout(() => stop.abort(), 200);
            const startedAt = Date.now();
            // A program that starts another and waits for it, both holding the pipes: the stop has to reach both, or the call would wait the thirty seconds out.
            const stopped = await runLines(['sh', '-c', 'sleep 30 & sleep 30'], {
                cwd: root,
                onLine: () => undefined,
                signal: stop.signal,
            });

            clearTimeout(timer);
            expect(stopped).toEqual({ code: null, timedOut: false, aborted: true });
            expect(Date.now() - startedAt).toBeLessThan(5000);

            const timedAt = Date.now();

            expect(
                await runLines(['sh', '-c', 'sleep 30 & sleep 30'], {
                    cwd: root,
                    onLine: () => undefined,
                    timeoutMs: 200,
                })
            ).toEqual({ code: null, timedOut: true, aborted: false });
            expect(Date.now() - timedAt).toBeLessThan(5000);

            // A program that ends and leaves a child holding its pipes: the call waits a moment for the lines, not for the child.
            const leftAt = Date.now();

            expect(await runLines(['sh', '-c', 'echo bye; sleep 4 &'], { cwd: root, onLine: () => undefined })).toEqual(
                { code: 0, timedOut: false, aborted: false }
            );
            expect(Date.now() - leftAt).toBeLessThan(3500);

            const aborted = new AbortController();

            aborted.abort();
            expect(
                await runLines(['sh', '-c', 'touch started'], {
                    cwd: root,
                    onLine: () => undefined,
                    signal: aborted.signal,
                })
            ).toEqual({ code: null, timedOut: false, aborted: true });
            expect(existsSync(join(root, 'started'))).toBe(false);
        }
    );

    test.skipIf(process.platform === 'win32')(
        'a line its reader cannot take ends the program and is thrown',
        async () => {
            const startedAt = Date.now();

            await expect(
                runLines(['sh', '-c', 'echo first; sleep 30'], {
                    cwd: tempDir(),
                    onLine() {
                        throw new Error('the log is gone');
                    },
                })
            ).rejects.toThrow('the log is gone');
            expect(Date.now() - startedAt).toBeLessThan(5000);
        }
    );
});
