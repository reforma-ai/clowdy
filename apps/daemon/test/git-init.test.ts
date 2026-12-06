import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { CommandError } from '../src/errors';
import { GitInit } from '../src/git/init';
import { cleanTempDirs, git, makeRepo, startHarness, tempDir } from './helpers';

import type { GitInitResult, GitStatus } from '@clowdy/protocol';
import type { Place } from '../src/domain/places';
import type { Harness } from './helpers';

afterAll(cleanTempDirs);

const posix = process.platform !== 'win32';
/** Hooks are POSIX shell scripts: on Windows these cases are skipped, not run against another program. */
const withScripts = posix ? describe : describe.skip;

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

/** The variables the person's git configuration comes from: the daemon's `git` reads them from its own environment, so a test sets them for itself and gives them back. */
const CONFIG_VARIABLES = [
    'GIT_CONFIG_GLOBAL',
    'GIT_CONFIG_NOSYSTEM',
    'GIT_AUTHOR_NAME',
    'GIT_AUTHOR_EMAIL',
    'GIT_COMMITTER_NAME',
    'GIT_COMMITTER_EMAIL',
] as const;

let saved: Partial<Record<(typeof CONFIG_VARIABLES)[number], string | undefined>>;

/** Makes the person's own git configuration say `lines` (and the system's and the environment's nothing): `[]` is a machine where nobody has set an identity. */
function configure(lines: string[] = []): void {
    const file = join(tempDir('git-init-config'), 'gitconfig');

    writeFileSync(file, `${lines.join('\n')}\n`);
    process.env.GIT_CONFIG_GLOBAL = file;
    process.env.GIT_CONFIG_NOSYSTEM = '1';

    for (const name of CONFIG_VARIABLES.slice(2)) delete process.env[name];
}

beforeEach(() => {
    saved = Object.fromEntries(CONFIG_VARIABLES.map(name => [name, process.env[name]]));
    configure();
});

afterEach(() => {
    for (const name of CONFIG_VARIABLES) {
        const value = saved[name];

        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
});

async function start(): Promise<Harness> {
    const h = await startHarness();

    harnesses.push(h);

    return h;
}

const json = async <T>(response: Response) => (await response.json()) as T;

interface Failure {
    ok: false;
    error: { code: string; message: string };
}

/** A folder with `files` in it that no git knows of, which is where the person's work is. */
function plainFolder(files: Record<string, string> = {}): string {
    const path = tempDir('git-init');

    for (const [name, text] of Object.entries(files)) {
        mkdirSync(join(path, name, '..'), { recursive: true });
        writeFileSync(join(path, name), text);
    }

    return path;
}

/** The project of `path` and the request that makes its folder a repository. */
function open(h: Harness, path: string) {
    const { project } = h.ok('project.add', { folders: [path] });
    const folderId = project.folders[0].id as string;
    const init = (place: Record<string, string> = {}) =>
        h.fetch(`/v1/projects/${project.id}/git/init`, {
            method: 'POST',
            body: JSON.stringify({ folderId, ...place }),
        });

    return { project, folderId, init };
}

const porcelain = (path: string): string[] =>
    git(path, 'status', '--porcelain', '--untracked-files=all')
        .split('\n')
        .filter(line => line !== '');

/** Everything under `.git` as a list of names and sizes, to tell that a refusal touched nothing. */
function gitFolder(path: string): string[] {
    const walk = (directory: string): string[] =>
        readdirSync(directory, { withFileTypes: true }).flatMap(entry =>
            entry.isDirectory()
                ? [`${entry.name}/`, ...walk(join(directory, entry.name)).map(name => `${entry.name}/${name}`)]
                : [`${entry.name}:${readFileSync(join(directory, entry.name)).length}`]
        );

    return walk(join(path, '.git')).sort();
}

describe('POST /v1/projects/:id/git/init', () => {
    test('makes the folder a repository on main with one empty commit, and leaves its files untracked', async () => {
        const h = await start();
        const path = plainFolder({ 'notes.txt': 'notes\n', 'src/app.ts': 'export {};\n' });
        const { init } = open(h, path);
        const response = await init();
        const result = await json<GitInitResult>(response);

        expect(response.status).toBe(200);
        expect(git(path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
        expect(git(path, 'rev-list', '--count', 'HEAD')).toBe('1');
        expect(git(path, 'log', '-1', '--format=%s')).toBe('Initial commit');
        expect(git(path, 'show', '--format=', '--name-only', 'HEAD')).toBe('');
        expect(result).toEqual({ branch: 'main', sha: git(path, 'rev-parse', 'HEAD'), shortSha: expect.any(String) });
        expect(result.shortSha).toBe(result.sha.slice(0, 7));
        // What was there is still there, and not committed.
        expect(porcelain(path)).toEqual(['?? notes.txt', '?? src/app.ts']);
        expect(readFileSync(join(path, 'notes.txt'), 'utf8')).toBe('notes\n');
    });

    test('is a repository to the status read afterwards, with the files as changes', async () => {
        const h = await start();
        const path = plainFolder({ 'notes.txt': 'notes\n' });
        const { project, folderId, init } = open(h, path);
        const statusOf = async () =>
            json<GitStatus>(await h.fetch(`/v1/projects/${project.id}/git/status?folderId=${folderId}`));

        expect(await statusOf()).toEqual({ isRepository: false });
        expect((await init()).status).toBe(200);

        const status = await statusOf();

        expect(status).toMatchObject({ isRepository: true, head: { kind: 'branch', name: 'main' } });
        expect((status as { entries: unknown[] }).entries).toEqual([{ path: 'notes.txt', untracked: true }]);
    });

    test('makes the commit as Clowdy when the person has no identity, and as the person when they have one', async () => {
        const h = await start();
        const anonymous = plainFolder();

        expect((await open(h, anonymous).init()).status).toBe(200);
        expect(git(anonymous, 'log', '-1', '--format=%an <%ae>|%cn <%ce>')).toBe(
            'Clowdy <clowdy@localhost>|Clowdy <clowdy@localhost>'
        );

        configure(['[user]', '\tname = Ada Lovelace', '\temail = ada@example.com']);

        const known = plainFolder();

        expect((await open(h, known).init()).status).toBe(200);
        expect(git(known, 'log', '-1', '--format=%an <%ae>')).toBe('Ada Lovelace <ada@example.com>');
    });

    test('never signs the first commit, whatever the person has set', async () => {
        configure(['[commit]', '\tgpgsign = true', '[gpg]', '\tprogram = /nonexistent/gpg-that-fails']);

        const h = await start();
        const path = plainFolder();

        expect((await open(h, path).init()).status).toBe(200);
        expect(git(path, 'rev-list', '--count', 'HEAD')).toBe('1');
        expect(git(path, 'log', '-1', '--format=%G?')).toBe('N');
    });

    test('refuses a folder that already is a repository, and leaves it exactly as it was', async () => {
        const h = await start();
        const path = makeRepo(tempDir('git-init'));

        writeFileSync(join(path, 'wip.txt'), 'in progress\n');

        const head = git(path, 'rev-parse', 'HEAD');
        const before = gitFolder(path);
        const response = await open(h, path).init();

        expect(response.status).toBe(409);
        expect((await json<Failure>(response)).error).toMatchObject({
            code: 'conflict',
            message: expect.stringContaining('already a git repository'),
        });
        expect(git(path, 'rev-parse', 'HEAD')).toBe(head);
        expect(git(path, 'rev-list', '--count', 'HEAD')).toBe('1');
        expect(gitFolder(path)).toEqual(before);
        expect(porcelain(path)).toEqual(['?? wip.txt']);
    });

    test('refuses a folder inside a repository, names the repository and makes none of its own', async () => {
        const h = await start();
        const root = makeRepo(tempDir('git-init'));
        const inside = join(root, 'packages', 'app');

        mkdirSync(inside, { recursive: true });

        const response = await open(h, inside).init();
        const { error } = await json<Failure>(response);

        expect(response.status).toBe(409);
        expect(error.code).toBe('conflict');
        expect(error.message).toContain('is inside the git repository');
        expect(existsSync(join(inside, '.git'))).toBe(false);
        expect(git(root, 'rev-list', '--count', 'HEAD')).toBe('1');
    });

    test('never touches a `.git` that is there, even one git cannot read', async () => {
        const h = await start();
        const path = plainFolder({ 'keep.txt': 'keep\n' });

        // Not a repository to git (it has no HEAD), but somebody's: a repository that is broken, or being made, or owned by somebody else.
        mkdirSync(join(path, '.git'));
        writeFileSync(join(path, '.git', 'precious'), 'precious');

        const response = await open(h, path).init();

        expect(response.status).toBe(409);
        expect(readdirSync(join(path, '.git'))).toEqual(['precious']);
        expect(readFileSync(join(path, '.git', 'precious'), 'utf8')).toBe('precious');

        // A `.git` file, which a worktree and a submodule have, counts as well.
        const linked = plainFolder();

        writeFileSync(join(linked, '.git'), 'gitdir: /elsewhere/.git/worktrees/x\n');
        expect((await open(h, linked).init()).status).toBe(409);
        expect(readFileSync(join(linked, '.git'), 'utf8')).toBe('gitdir: /elsewhere/.git/worktrees/x\n');
    });

    test('says the folder is not on the disk when it is gone, and that it is not a folder when a file took its place', async () => {
        const h = await start();
        const gone = plainFolder();
        const { init } = open(h, gone);

        rmSync(gone, { recursive: true });

        const missing = await init();

        expect(missing.status).toBe(503);
        expect((await json<Failure>(missing)).error).toMatchObject({
            code: 'unavailable',
            message: expect.stringContaining('is not on the disk'),
        });
        expect(existsSync(gone)).toBe(false);

        const replaced = plainFolder();
        const second = open(h, replaced);

        rmSync(replaced, { recursive: true });
        writeFileSync(replaced, 'a file now');

        const notFolder = await second.init();

        expect(notFolder.status).toBe(400);
        expect((await json<Failure>(notFolder)).error).toMatchObject({
            code: 'invalid',
            message: expect.stringContaining('is not a folder'),
        });
        expect(readFileSync(replaced, 'utf8')).toBe('a file now');
    });

    test('is one at a time per folder: of two requests together one makes it and the other is refused', async () => {
        const h = await start();
        const path = plainFolder({ 'a.txt': 'a\n' });
        const { init } = open(h, path);
        const answers = await Promise.all([init(), init()]);

        expect(answers.map(answer => answer.status).sort()).toEqual([200, 409]);
        expect(git(path, 'rev-list', '--count', 'HEAD')).toBe('1');
    });

    test("refuses a chat's worktree, which is a repository already, and a worktree or a folder that is not the project's", async () => {
        const h = await start();
        const path = makeRepo(tempDir('git-init'));
        const tree = join(tempDir('git-init'), 'chat-tree');

        git(path, 'worktree', 'add', '-q', '-b', 'chat-branch', tree);

        const { project, folderId, init } = open(h, path);
        const workspaceId = (
            (await h.okAsync('chat.create', { projectId: project.id, workspace: { mode: 'existing', path: tree } }))
                .chat.workspace as { id: string }
        ).id;
        const refused = await init({ workspaceId });

        expect(refused.status).toBe(409);
        expect((await json<Failure>(refused)).error.message).toContain('worktree is already a git repository');
        expect((await init({ workspaceId: 'wks_unknown' })).status).toBe(404);
        expect((await init({ folderId: 'fld_unknown' })).status).toBe(404);
        expect(
            (
                await h.fetch('/v1/projects/prj_unknown/git/init', {
                    method: 'POST',
                    body: JSON.stringify({ folderId }),
                })
            ).status
        ).toBe(404);
        expect(
            (
                await h.fetch(`/v1/projects/${project.id}/git/init`, {
                    method: 'POST',
                    body: JSON.stringify({ folderId: '' }),
                })
            ).status
        ).toBe(400);
        expect(
            (
                await fetch(`${h.url}/v1/projects/${project.id}/git/init`, {
                    method: 'POST',
                    body: JSON.stringify({ folderId }),
                })
            ).status
        ).toBe(401);
        expect(git(path, 'rev-list', '--count', 'HEAD')).toBe('1');
    });
});

withScripts('a first commit that git refuses', () => {
    test('says which step failed, and leaves the repository there with no commit, as a person could go on from it', async () => {
        const h = await start();
        const hooks = tempDir('git-init-hooks');
        const hook = join(hooks, 'pre-commit');

        writeFileSync(hook, '#!/bin/sh\necho "blocked by a hook" >&2\nexit 1\n');
        chmodSync(hook, 0o755);
        configure(['[core]', `\thooksPath = ${hooks}`]);

        const path = plainFolder({ 'notes.txt': 'notes\n' });
        const response = await open(h, path).init();
        const { error } = await json<Failure>(response);

        expect(response.status).toBe(503);
        expect(error.code).toBe('unavailable');
        expect(error.message).toContain('The initial commit failed');
        expect(git(path, 'symbolic-ref', '--short', 'HEAD')).toBe('main');
        expect(Bun.spawnSync(['git', 'rev-parse', '--verify', 'HEAD'], { cwd: path }).exitCode).not.toBe(0);
        expect(porcelain(path)).toEqual(['?? notes.txt']);
    });
});

describe('GitInit', () => {
    test('refuses a place that is a worktree without looking at the disk', async () => {
        const h = await start();
        const path = plainFolder();
        const place = {
            folder: { id: 'fld_x', name: 'x', path },
            workspace: { id: 'wks_x', path },
            path,
        } as unknown as Place;
        const error = await new GitInit({ store: h.store }).init(place).catch((caught: unknown) => caught);

        expect(error).toBeInstanceOf(CommandError);
        expect(error).toMatchObject({ code: 'conflict' });
        expect(existsSync(join(path, '.git'))).toBe(false);
    });

    test('refuses a request after it was stopped, and makes nothing', async () => {
        const h = await start();
        const path = plainFolder();
        const init = new GitInit({ store: h.store });
        const place = { folder: { id: 'fld_x', name: 'x', path }, path } as unknown as Place;

        init.stop();

        await expect(init.init(place)).rejects.toBeDefined();
        expect(existsSync(join(path, '.git'))).toBe(false);
    });
});
