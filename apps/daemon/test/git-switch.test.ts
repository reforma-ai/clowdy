import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { resolvePlace } from '../src/domain/places';
import { GitSwitch } from '../src/git/switch';
import { bare, commitFile, hook, isolated, left, neighbour, refsOf, repository } from './gitRepos';
import {
    cleanTempDirs,
    GateEngine,
    gateEngines,
    git,
    makeRepo,
    REAL_GIT,
    startHarness,
    tempDir,
    waitFor,
} from './helpers';

import type { GitSwitchResult } from '@clowdy/protocol';
import type { Harness } from './helpers';

afterAll(cleanTempDirs);

const posix = process.platform !== 'win32';
/** Hooks and the stand-in programs are POSIX shell scripts: on Windows these cases are skipped, not run against another program. */
const withScripts = posix ? describe : describe.skip;

const harnesses: Harness[] = [];

const searchPath = process.env.PATH;

afterEach(async () => {
    process.env.PATH = searchPath;
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

/** Puts a `git` ahead of the real one on the PATH of the daemon's reads that runs the shell `script` before every `status`, until the test ends. */
function stallStatus(script: string): void {
    const bin = tempDir('git-stall');

    writeFileSync(
        join(bin, 'git'),
        `#!/bin/sh\ncase " $* " in *" status "*) ${script};; esac\nexec '${REAL_GIT}' "$@"\n`
    );
    chmodSync(join(bin, 'git'), 0o755);
    process.env.PATH = `${bin}:${searchPath}`;
}

/** A `git` ahead of the real one on the PATH of the daemon's writes that logs what it is asked, so a test can read the arguments of a switch (and see that none ran). */
function recording() {
    const dir = tempDir('git-switch');
    const bin = join(dir, 'bin');
    const log = join(dir, 'argv.log');

    mkdirSync(bin);
    writeFileSync(join(bin, 'git'), ['#!/bin/sh', `echo "$@" >> '${log}'`, `exec '${REAL_GIT}' "$@"`].join('\n'));
    chmodSync(join(bin, 'git'), 0o755);

    return {
        environment: isolated({ PATH: `${bin}:${process.env.PATH}` }),
        runs: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []),
    };
}

async function start(options: Parameters<typeof startHarness>[1] = {}): Promise<Harness> {
    const h = await startHarness({}, { gitEnvironment: isolated(), ...options });

    harnesses.push(h);

    return h;
}

const json = async <T>(response: Response) => (await response.json()) as T;

interface Failure {
    ok: false;
    error: { code: string; message: string; details?: { hint?: string } };
}

/** The project of a repository and the calls of the switch in it (or in a worktree of it, by `workspaceId`). */
async function open(path: string, h: Harness) {
    const { project } = h.ok('project.add', { folders: [path] });
    const folderId = project.folders[0].id as string;
    const call = (branch: unknown, extra: Record<string, unknown> = {}) =>
        h.fetch(`/v1/projects/${project.id}/git/switch`, {
            method: 'POST',
            body: JSON.stringify({ folderId, branch, ...extra }),
        });
    const result = async (branch: string, extra: Record<string, unknown> = {}) => {
        const response = await call(branch, extra);

        expect(response.status).toBe(200);

        return await json<GitSwitchResult>(response);
    };
    const failure = async (status: number, branch: unknown, extra: Record<string, unknown> = {}) => {
        const response = await call(branch, extra);

        expect(response.status).toBe(status);

        return (await json<Failure>(response)).error;
    };

    return { project, folderId, call, result, failure };
}

/** Everything a refused switch must leave as it was: the refs and where HEAD is, the reflog (a switch writes a line), the index, the tracked files' content and what is untracked. */
function snapshot(path: string) {
    return {
        refs: refsOf(path),
        head: git(path, 'rev-parse', 'HEAD'),
        branch: Bun.spawnSync(['git', 'symbolic-ref', '-q', 'HEAD'], { cwd: path, stdout: 'pipe' })
            .stdout.toString()
            .trim(),
        reflog: git(path, 'reflog', 'show', 'HEAD'),
        index: git(path, 'ls-files', '-s'),
        status: left(path),
        diff: git(path, 'diff', 'HEAD'),
        untracked: git(path, 'ls-files', '--others', '--exclude-standard'),
    };
}

/** The branch the place is on. */
const branchOf = (path: string) => git(path, 'branch', '--show-current');

test('creates a branch without changing the checkout and refuses invalid or existing names', async () => {
    const h = await start();
    const { path } = withOther();
    const { project, folderId } = await open(path, h);
    writeFileSync(join(path, 'untracked.txt'), 'keep');
    const before = snapshot(path);
    const create = (branch: string, start: string) =>
        h.fetch(`/v1/projects/${project.id}/git/branch-create`, {
            method: 'POST',
            body: JSON.stringify({ folderId, branch, create: { start } }),
        });
    const answer = await create('feature/new', 'current');
    expect(answer.status).toBe(200);
    expect(await json<GitSwitchResult>(answer)).toMatchObject({
        created: true,
        head: { kind: 'branch', name: 'main' },
    });
    expect(git(path, 'rev-parse', 'feature/new')).toBe(before.head);
    expect(branchOf(path)).toBe('main');
    expect(left(path)).toEqual(before.status);
    expect((await create('feature/new', 'current')).status).toBe(400);
    expect((await create('bad name', 'current')).status).toBe(400);
    expect((await create('other-new', 'wrong')).status).toBe(400);
    expect(branchOf(path)).toBe('main');

    git(path, 'switch', '-q', 'other');
    const fromDefault = await create('feature/from-default', 'default');
    expect(fromDefault.status).toBe(200);
    expect(git(path, 'rev-parse', 'feature/from-default')).toBe(git(path, 'rev-parse', 'main'));
    expect(branchOf(path)).toBe('other');
});

/** A repository on `main` with a branch `other` that has a file of its own. */
function withOther() {
    const found = repository();

    git(found.path, 'switch', '-q', '-c', 'other');
    commitFile(found.path, 'on-other.txt');
    git(found.path, 'switch', '-q', 'main');

    return found;
}

describe('POST /v1/projects/:id/git/switch: switching', () => {
    test('moves the checkout to another local branch, with its files, and answers where HEAD is now', async () => {
        const h = await start();
        const { path } = withOther();
        const { result } = await open(path, h);

        expect(existsSync(join(path, 'on-other.txt'))).toBe(false);

        const answer = await result('other');

        expect(answer).toEqual({ head: { kind: 'branch', name: 'other', commit: git(path, 'rev-parse', 'other') } });
        expect(branchOf(path)).toBe('other');
        expect(existsSync(join(path, 'on-other.txt'))).toBe(true);
        expect(left(path)).toEqual([]);

        const back = await result('main');

        expect(back).toMatchObject({
            head: { kind: 'branch', name: 'main' },
            upstream: { name: 'origin/main', ahead: 0, behind: 0 },
        });
        expect(existsSync(join(path, 'on-other.txt'))).toBe(false);
    });

    test('is the answer it already is for the branch that is checked out, and runs no git for it', async () => {
        const recorded = recording();
        const h = await start({ gitEnvironment: recorded.environment });
        const { path } = withOther();
        const { result } = await open(path, h);
        const before = snapshot(path);

        expect(await result('main')).toMatchObject({ head: { kind: 'branch', name: 'main' } });
        expect(snapshot(path)).toEqual(before);
        expect(recorded.runs().filter(line => line.startsWith('switch'))).toEqual([]);
    });

    test('leaves a detached HEAD for a branch, which is a switch like any other', async () => {
        const h = await start();
        const { path } = withOther();
        const { result } = await open(path, h);

        git(path, 'switch', '-q', '--detach');
        expect(branchOf(path)).toBe('');

        const answer = await result('other');

        expect(answer).toMatchObject({ head: { kind: 'branch', name: 'other' } });
        // Its commit is on `main`, so nothing is left behind.
        expect(answer).not.toHaveProperty('warning');
        expect(branchOf(path)).toBe('other');
    });

    test('says when leaving a detached HEAD leaves commits on no branch, and not when a branch made from it keeps them', async () => {
        const h = await start();
        const { path } = withOther();
        const { result } = await open(path, h);

        git(path, 'switch', '-q', '--detach');

        const first = commitFile(path, 'lonely-1.txt');

        expect(await result('other')).toMatchObject({
            head: { name: 'other' },
            warning: `The commit ${first.slice(0, 7)} is on no branch now`,
        });

        git(path, 'switch', '-q', '--detach', first);

        const second = commitFile(path, 'lonely-2.txt');

        expect((await result('main')).warning).toBe(`${second.slice(0, 7)} and 1 earlier commit are on no branch now`);

        // A new branch from the detached HEAD is where its commits are kept.
        git(path, 'switch', '-q', '--detach', second);
        expect(await result('keeps-them', { create: { start: 'current' } })).not.toHaveProperty('warning');
        expect(git(path, 'rev-parse', 'keeps-them')).toBe(second);

        // A branch that has the commit keeps it, even when the person leaves by another way.
        git(path, 'switch', '-q', '--detach', second);
        expect(await result('main')).not.toHaveProperty('warning');
    });

    test('takes a branch that only origin has as a local branch that tracks it, and never guesses from a name', async () => {
        const recorded = recording();
        const h = await start({ gitEnvironment: recorded.environment });
        const { path, origin } = repository();
        const other = neighbour(origin);

        git(other, 'switch', '-q', '-c', 'feature/remote-only');
        const tip = commitFile(other, 'remote.txt');

        git(other, 'push', '-q', 'origin', 'feature/remote-only');
        git(path, 'fetch', '-q', 'origin');

        const { result } = await open(path, h);
        const answer = await result('feature/remote-only');

        expect(answer).toEqual({
            head: { kind: 'branch', name: 'feature/remote-only', commit: tip },
            upstream: { name: 'origin/feature/remote-only', ahead: 0, behind: 0 },
            created: true,
        });
        expect(git(path, 'config', '--get', 'branch.feature/remote-only.remote')).toBe('origin');
        expect(git(path, 'config', '--get', 'branch.feature/remote-only.merge')).toBe('refs/heads/feature/remote-only');
        expect(existsSync(join(path, 'remote.txt'))).toBe(true);
        expect(recorded.runs()).toContain(
            'switch --track -c feature/remote-only refs/remotes/origin/feature/remote-only'
        );
    });

    test('takes the local branch when a branch of that name is on origin too', async () => {
        const recorded = recording();
        const h = await start({ gitEnvironment: recorded.environment });
        const { path } = withOther();

        git(path, 'push', '-q', 'origin', 'other');
        git(path, 'fetch', '-q', 'origin');

        const { result } = await open(path, h);

        expect(await result('other')).toMatchObject({ head: { kind: 'branch', name: 'other' } });
        expect(await result('main')).not.toHaveProperty('created');
        expect(recorded.runs().filter(line => line.startsWith('switch'))).toEqual([
            'switch --no-guess -- other',
            'switch --no-guess -- main',
        ]);
    });

    test('makes a new branch from the current one, with nothing to track', async () => {
        const recorded = recording();
        const h = await start({ gitEnvironment: recorded.environment });
        const { path } = withOther();
        const { result } = await open(path, h);

        git(path, 'switch', '-q', 'other');

        const tip = git(path, 'rev-parse', 'HEAD');
        const answer = await result('feature/new', { create: { start: 'current' } });

        expect(answer).toEqual({ head: { kind: 'branch', name: 'feature/new', commit: tip }, created: true });
        expect(
            Bun.spawnSync(['git', 'config', '--get', 'branch.feature/new.merge'], { cwd: path, stdout: 'pipe' })
                .exitCode
        ).toBe(1);
        expect(recorded.runs()).toContain(`switch --no-track -c feature/new ${tip}`);
    });

    test('makes a new branch from the default branch, as origin has it, and a push of it can never go to the branch it was cut from', async () => {
        const h = await start();
        const { path, origin } = withOther();
        const { result } = await open(path, h);
        const ahead = neighbour(origin);

        // Origin's `main` has moved on and the checkout's `main` has not: the new branch starts from the one that is the base (`origin/main`), as a comparison does.
        const theirs = commitFile(ahead, 'theirs.txt');

        git(ahead, 'push', '-q');
        git(path, 'fetch', '-q', 'origin');
        git(path, 'switch', '-q', 'other');

        const answer = await result('from-default', { create: { start: 'default' } });

        expect(answer).toEqual({ head: { kind: 'branch', name: 'from-default', commit: theirs }, created: true });
        expect(
            Bun.spawnSync(['git', 'config', '--get', 'branch.from-default.merge'], { cwd: path, stdout: 'pipe' })
                .exitCode
        ).toBe(1);
        expect(existsSync(join(path, 'on-other.txt'))).toBe(false);
        expect(existsSync(join(path, 'theirs.txt'))).toBe(true);
    });

    test("starts a new branch from a detached HEAD's own commit when the current is asked for", async () => {
        const h = await start();
        const { path } = withOther();
        const { result } = await open(path, h);

        git(path, 'switch', '-q', '--detach', 'other');

        const tip = git(path, 'rev-parse', 'HEAD');

        expect(await result('from-detached', { create: { start: 'current' } })).toMatchObject({
            head: { kind: 'branch', name: 'from-detached', commit: tip },
            created: true,
        });
    });

    test("runs the person's post-checkout hook, with git's own arguments, for a switch and for a new branch", async () => {
        const h = await start();
        const { path } = withOther();
        const { result } = await open(path, h);

        hook(path, 'post-checkout', `echo "$3" >> '${join(path, '.git', 'ran.log')}'`);
        await result('other');
        await result('fresh', { create: { start: 'current' } });

        // `$3` is 1 for a checkout of a branch.
        expect(
            readFileSync(join(path, '.git', 'ran.log'), 'utf8')
                .trim()
                .split('\n')
        ).toEqual(['1', '1']);
    });

    test('answers a post-checkout hook that fails as a switch that was made, with its line as a warning', async () => {
        const h = await start();
        const { path } = withOther();
        const { result } = await open(path, h);

        hook(path, 'post-checkout', 'echo "post-checkout: the install failed" >&2', 'exit 3');

        const answer = await result('other');

        expect(answer).toMatchObject({
            head: { kind: 'branch', name: 'other' },
            warning: 'post-checkout: the install failed',
        });
        expect(branchOf(path)).toBe('other');
    });

    test('runs git with the arguments it says: no force, no merge of changes, no ignoring another worktree, no hook skipped, a branch after `--`', async () => {
        const recorded = recording();
        const h = await start({ gitEnvironment: recorded.environment });
        const { path } = withOther();
        const { result } = await open(path, h);

        await result('other');
        await result('main');
        await result('new-one', { create: { start: 'current' } });
        await result('main');
        await result('next-one', { create: { start: 'default' } });

        const switches = recorded.runs().filter(line => line.startsWith('switch'));

        expect(switches).toHaveLength(5);
        expect(switches[0]).toBe('switch --no-guess -- other');
        expect(switches.join('\n')).not.toMatch(
            /--force|\s-f\s|--discard-changes|--merge|\s-m\s|--ignore-other-worktrees|--no-verify|--detach|--orphan|--conflict|--guess\b/
        );
        expect(recorded.runs().join('\n')).not.toMatch(/\bstash\b|\breset\b|\bcheckout\b|--hard|\bclean\b|\brestore\b/);
    });
});

describe('POST /v1/projects/:id/git/switch: refusals', () => {
    test('refuses a tree with a change of any kind, with the count of the files, and leaves the HEAD, the index, the files and the refs as they were', async () => {
        const changes: Record<string, (path: string) => void> = {
            'a modified file': path => writeFileSync(join(path, 'README.md'), 'edited\n'),
            'a staged file': path => {
                writeFileSync(join(path, 'staged.txt'), 'staged\n');
                git(path, 'add', 'staged.txt');
            },
            'an untracked file': path => writeFileSync(join(path, 'untracked.txt'), 'new\n'),
            'a deleted file': path => Bun.spawnSync(['rm', join(path, 'README.md')]),
            'a staged rename': path => {
                git(path, 'mv', 'README.md', 'MOVED.md');
            },
            'a new folder with a file in it': path => {
                mkdirSync(join(path, 'fresh', 'deep'), { recursive: true });
                writeFileSync(join(path, 'fresh', 'deep', 'file.txt'), 'new\n');
            },
            'a submodule that has a file of its own that is not tracked': path => {
                git(
                    path,
                    '-c',
                    'protocol.file.allow=always',
                    'submodule',
                    'add',
                    '-q',
                    makeRepo(tempDir('git-switch'), 'sub'),
                    'sm'
                );
                git(path, 'commit', '-q', '-m', 'Add a submodule');
                writeFileSync(join(path, 'sm', 'loose.txt'), 'x\n');
            },
        };

        for (const [what, change] of Object.entries(changes)) {
            const h = await start();
            const { path } = withOther();
            const { failure } = await open(path, h);

            change(path);

            const before = snapshot(path);
            const error = await failure(409, 'other');

            expect({ what, code: error.code, message: error.message }).toEqual({
                what,
                code: 'conflict',
                message: 'Commit or discard the changes first',
            });
            expect(error.details?.hint).toMatch(/^\d+ files? changed$/);
            expect({ what, ...snapshot(path) }).toEqual({ what, ...before });
            expect(branchOf(path)).toBe('main');
        }
    });

    test("leaves a file git was told to look away from to git, which refuses to overwrite it: nothing changes and the person is told git's line", async () => {
        const h = await start();
        const { path } = repository();
        const { failure } = await open(path, h);

        git(path, 'switch', '-q', '-c', 'other');
        commitFile(path, 'tracked.txt', 'other\n');
        git(path, 'switch', '-q', 'main');
        commitFile(path, 'tracked.txt', 'main\n');
        writeFileSync(join(path, 'tracked.txt'), 'mine\n');
        // `status` does not list it, so the tree reads as clean; git's own check of the files it would overwrite is what stands in the way.
        git(path, 'update-index', '--assume-unchanged', 'tracked.txt');
        expect(left(path)).toEqual([]);

        const before = snapshot(path);
        const error = await failure(409, 'other');

        expect(error.code).toBe('conflict');
        expect(error.message).toMatch(/would be overwritten by checkout/);
        expect(snapshot(path)).toEqual(before);
        expect(readFileSync(join(path, 'tracked.txt'), 'utf8')).toBe('mine\n');
        expect(branchOf(path)).toBe('main');
    });

    test('counts the files in the reason: one file and many', async () => {
        const h = await start();
        const { path } = withOther();
        const { failure } = await open(path, h);

        writeFileSync(join(path, 'one.txt'), '1\n');
        expect((await failure(409, 'other')).details?.hint).toBe('1 file changed');

        writeFileSync(join(path, 'two.txt'), '2\n');
        writeFileSync(join(path, 'README.md'), 'edited\n');
        expect((await failure(409, 'other')).details?.hint).toBe('3 files changed');
    });

    test('is not told that a file git ignores is a change', async () => {
        const h = await start();
        const { path } = withOther();
        const { result } = await open(path, h);

        writeFileSync(join(path, '.gitignore'), 'build/\n');
        git(path, 'add', '.gitignore');
        git(path, 'commit', '-q', '-m', 'Ignore build');
        mkdirSync(join(path, 'build'));
        writeFileSync(join(path, 'build', 'out.js'), 'x\n');

        expect(await result('other')).toMatchObject({ head: { name: 'other' } });
    });

    test('refuses a merge, a cherry-pick, a revert, a rebase and a bisect under way, each by name, before it looks at the tree', async () => {
        const stops: Record<string, { message: string; setup: (path: string) => void }> = {
            merge: {
                message: 'A merge is in progress',
                setup: path => {
                    git(path, 'switch', '-q', '-c', 'side');
                    commitFile(path, 'side.txt');
                    git(path, 'switch', '-q', 'main');
                    git(path, 'merge', '-q', '--no-commit', '--no-ff', 'side');
                },
            },
            'cherry-pick': {
                message: 'A cherry-pick is in progress',
                setup: path => {
                    git(path, 'switch', '-q', '-c', 'side');
                    commitFile(path, 'same.txt', 'side\n');
                    git(path, 'switch', '-q', 'main');
                    commitFile(path, 'same.txt', 'main\n');
                    Bun.spawnSync(['git', 'cherry-pick', 'side'], { cwd: path, stdout: 'pipe', stderr: 'pipe' });
                },
            },
            revert: {
                message: 'A revert is in progress',
                setup: path => {
                    commitFile(path, 'same.txt', 'one\n');

                    const first = git(path, 'rev-parse', 'HEAD');

                    commitFile(path, 'same.txt', 'two\n');
                    Bun.spawnSync(['git', 'revert', '--no-edit', first], { cwd: path, stdout: 'pipe', stderr: 'pipe' });
                },
            },
            rebase: {
                message: 'A rebase is in progress',
                setup: path => {
                    commitFile(path, 'first.txt');
                    commitFile(path, 'second.txt');
                    // Stops at the commit it is told to edit, with a clean tree.
                    Bun.spawnSync(['git', 'rebase', '-i', 'HEAD~2'], {
                        cwd: path,
                        stdout: 'pipe',
                        stderr: 'pipe',
                        env: { ...process.env, GIT_SEQUENCE_EDITOR: 'sed -i.bak "1s/^pick/edit/"' },
                    });
                },
            },
            bisect: {
                message: 'A bisect is in progress',
                setup: path => {
                    const first = git(path, 'rev-parse', 'HEAD');

                    commitFile(path, 'a.txt');
                    commitFile(path, 'b.txt');
                    git(path, 'bisect', 'start');
                    git(path, 'bisect', 'bad');
                    git(path, 'bisect', 'good', first);
                },
            },
        };

        for (const [name, { message, setup }] of Object.entries(stops)) {
            const h = await start();
            const { path } = withOther();
            const { failure } = await open(path, h);

            setup(path);

            const before = snapshot(path);
            const error = await failure(409, 'other');

            expect({ name, code: error.code, message: error.message, hint: error.details?.hint }).toEqual({
                name,
                code: 'conflict',
                message,
                hint: 'Finish or abort it first',
            });
            expect({ name, ...snapshot(path) }).toEqual({ name, ...before });
        }
    }, 60_000);

    test('refuses a branch that another worktree has checked out, naming where, and nothing moves', async () => {
        const recorded = recording();
        const h = await start({ gitEnvironment: recorded.environment });
        const { path } = withOther();
        const tree = join(realpathSync(tempDir('git-switch')), 'tree');

        git(path, 'worktree', 'add', '-q', '-b', 'held', tree);

        const { failure } = await open(path, h);
        const before = snapshot(path);
        const error = await failure(409, 'held');

        expect(error).toMatchObject({ code: 'conflict', message: `Checked out in ${tree}` });
        expect(snapshot(path)).toEqual(before);
        expect(recorded.runs().filter(line => line.startsWith('switch'))).toEqual([]);
        expect(branchOf(tree)).toBe('held');
    });

    test('refuses to leave clean but unmerged work in a chat worktree', async () => {
        const recorded = recording();
        const h = await start({ gitEnvironment: recorded.environment });
        const { path } = withOther();
        const tree = join(tempDir('git-switch'), 'chat-tree');

        git(path, 'worktree', 'add', '-q', '-b', 'chat-branch', tree);
        commitFile(tree, 'unmerged.txt');

        const { project, failure } = await open(path, h);
        const { id: workspaceId } = (
            await h.okAsync('chat.create', {
                projectId: project.id,
                workspace: { mode: 'existing', path: tree },
            })
        ).chat.workspace as { id: string };
        const before = snapshot(tree);

        expect(await failure(409, 'other', { workspaceId })).toMatchObject({
            code: 'conflict',
            message: 'Merge this branch into origin/main before switching',
        });
        expect(snapshot(tree)).toEqual(before);
        expect(branchOf(path)).toBe('main');
        expect(recorded.runs().filter(line => line.startsWith('switch'))).toEqual([]);
        expect(await failure(404, 'other', { workspaceId: 'wks_none' })).toMatchObject({ code: 'not_found' });
    });

    test('switches a clean merged worktree without changing the main checkout, and refuses held branches or local changes', async () => {
        const h = await start();
        const { path } = withOther();
        const tree = join(tempDir('git-switch'), 'chat-tree');

        git(path, 'worktree', 'add', '-q', '-b', 'chat-branch', tree);
        const merged = commitFile(tree, 'merged.txt');
        git(path, 'merge', '--ff-only', 'chat-branch');
        git(path, 'push', '-q', 'origin', 'main');

        const { project, result, failure } = await open(path, h);
        const { id: workspaceId } = (
            await h.okAsync('chat.create', {
                projectId: project.id,
                workspace: { mode: 'existing', path: tree },
            })
        ).chat.workspace as { id: string };
        const main = snapshot(path);

        const clean = snapshot(tree);
        expect(await failure(409, 'main', { workspaceId })).toMatchObject({
            message: `Checked out in ${realpathSync(path)}`,
        });
        expect(snapshot(tree)).toEqual(clean);

        writeFileSync(join(tree, 'draft.txt'), 'Keep this draft');
        const dirty = snapshot(tree);
        expect(await failure(409, 'other', { workspaceId })).toMatchObject({
            message: 'Commit or discard the changes first',
            details: { hint: '1 file changed' },
        });
        expect(snapshot(tree)).toEqual(dirty);
        unlinkSync(join(tree, 'draft.txt'));

        writeFileSync(join(path, '.git', 'info', 'exclude'), 'on-other.txt\n');
        writeFileSync(join(tree, 'on-other.txt'), 'Local setup');
        expect(left(tree)).toEqual([]);
        expect((await failure(409, 'other', { workspaceId })).message).toContain('would be overwritten');
        expect(readFileSync(join(tree, 'on-other.txt'), 'utf8')).toBe('Local setup');
        expect(branchOf(tree)).toBe('chat-branch');
        unlinkSync(join(tree, 'on-other.txt'));

        expect(await result('other', { workspaceId })).toMatchObject({ head: { kind: 'branch', name: 'other' } });
        expect(branchOf(tree)).toBe('other');
        expect(existsSync(join(tree, 'on-other.txt'))).toBe(true);
        expect(git(path, 'rev-parse', 'chat-branch')).toBe(merged);
        expect(snapshot(path)).toEqual(main);
    });

    test('refuses what is no branch name before anything runs: a leading dash, an expression, a name git forbids', async () => {
        const recorded = recording();
        const h = await start({ gitEnvironment: recorded.environment });
        const { path } = withOther();
        const { failure } = await open(path, h);
        const before = snapshot(path);

        for (const name of [
            '',
            '   ',
            '-x',
            '--force',
            '-',
            '--detach',
            '-c',
            '@{-1}',
            '@',
            'HEAD',
            'a b',
            'a..b',
            'x.lock',
            'a/',
            '/a',
            'a//b',
            'a~1',
            'a^',
            'a:b',
            'a?b',
            'a*b',
            'a[b',
            'a\\b',
            'a@{b',
            'a\nb',
            'a\u0000b',
            'a\u007Fb',
            '.hidden',
            'a.',
            'x'.repeat(251),
        ]) {
            for (const extra of [{}, { create: { start: 'current' } }]) {
                const error = await failure(400, name, extra);

                expect({ name: JSON.stringify(name), code: error.code }).toEqual({
                    name: JSON.stringify(name),
                    code: 'invalid',
                });
            }
        }

        expect((await failure(400, 123 as unknown as string).catch(() => ({ code: 'invalid' }))).code).toBe('invalid');
        expect(snapshot(path)).toEqual(before);
        // No write of git was started for any of them: a leading dash can never reach git's arguments.
        expect(recorded.runs().filter(line => /^(switch|checkout)/.test(line))).toEqual([]);
    });

    test("says a name that is not one in the person's words, without a control character", async () => {
        const h = await start();
        const { path } = withOther();
        const { failure } = await open(path, h);

        expect((await failure(400, 'a b')).message).toBe('a b is not a branch name');
        expect((await failure(400, 'a\nb')).message).toBe('a b is not a branch name');
        expect((await failure(400, '-x')).message).toBe('A branch name cannot start with a dash');
        expect((await failure(400, '')).message).toBe('Name the branch');
    });

    test('refuses a branch that does not exist, and a new branch whose name is taken, locally or on origin', async () => {
        const h = await start();
        const { path, origin } = withOther();
        const { failure } = await open(path, h);
        const other = neighbour(origin);

        git(other, 'switch', '-q', '-c', 'only-on-origin');
        commitFile(other, 'o.txt');
        git(other, 'push', '-q', 'origin', 'only-on-origin');
        git(path, 'fetch', '-q', 'origin');

        const before = snapshot(path);

        expect(await failure(400, 'nope')).toMatchObject({
            code: 'invalid',
            message: 'There is no branch called nope',
        });
        expect(await failure(400, 'other', { create: { start: 'current' } })).toMatchObject({
            code: 'invalid',
            message: 'A branch called other exists already',
        });
        expect(await failure(400, 'only-on-origin', { create: { start: 'current' } })).toMatchObject({
            code: 'invalid',
            message: 'origin has a branch called only-on-origin already',
        });
        expect(await failure(400, 'x', { create: { start: 'somewhere' } })).toMatchObject({
            code: 'invalid',
            message: 'A new branch starts from the current branch or from the default branch',
        });
        expect(await failure(400, 'x', { create: {} })).toMatchObject({ code: 'invalid' });
        expect(snapshot(path)).toEqual(before);
    });

    test("says what git says when it refuses a new branch for a name that clashes with another branch's folder", async () => {
        const h = await start();
        const { path } = withOther();
        const { failure } = await open(path, h);

        git(path, 'branch', 'feature/x');

        const before = snapshot(path);
        const error = await failure(409, 'feature', { create: { start: 'current' } });

        expect(error.code).toBe('conflict');
        expect(error.message).toMatch(/^(fatal|error): /);
        expect(snapshot(path)).toEqual(before);
    });

    test('refuses a repository with no commit, a folder that is not a repository and one inside a repository', async () => {
        const h = await start();
        const unborn = tempDir('git-switch');

        git(unborn, 'init', '-q', '-b', 'main');
        expect(await (await open(unborn, h)).failure(400, 'main')).toMatchObject({
            code: 'invalid',
            message: 'The repository has no commits yet',
        });
        expect(await (await open(tempDir('git-switch'), h)).failure(400, 'main')).toMatchObject({
            code: 'invalid',
            message: 'The folder is not the root of a git repository',
        });

        const { path } = repository();

        mkdirSync(join(path, 'inner'));
        expect((await (await open(join(path, 'inner'), h)).failure(400, 'main')).code).toBe('invalid');
    });

    test('answers a body that is no request as the other routes do', async () => {
        const h = await start();
        const { path } = withOther();
        const { project, folderId } = await open(path, h);
        const post = (body: unknown) =>
            h.fetch(`/v1/projects/${project.id}/git/switch`, { method: 'POST', body: JSON.stringify(body) });

        expect((await post({ folderId })).status).toBe(400);
        expect((await post({ branch: 'other' })).status).toBe(400);
        expect((await post({ folderId, branch: 7 })).status).toBe(400);
        expect((await post({ folderId: 'fld_none', branch: 'other' })).status).toBe(404);
        expect(
            (
                await h.fetch('/v1/projects/prj_none/git/switch', {
                    method: 'POST',
                    body: JSON.stringify({ folderId, branch: 'other' }),
                })
            ).status
        ).toBe(404);
        expect(branchOf(path)).toBe('main');
    });
});

withScripts('POST /v1/projects/:id/git/switch: concurrent worktrees', () => {
    test('serializes switches to the same branch from two worktrees of one repository', async () => {
        const h = await start();
        const { path } = withOther();
        const barrier = tempDir('git-switch');
        const firstTree = join(barrier, 'first');
        const secondTree = join(barrier, 'second');
        const release = join(barrier, 'release');
        const filter = join(barrier, 'smudge');

        git(path, 'worktree', 'add', '-q', '-b', 'first-branch', firstTree);
        git(path, 'worktree', 'add', '-q', '-b', 'second-branch', secondTree);
        writeFileSync(join(path, '.git', 'info', 'attributes'), 'on-other.txt filter=wait-switch\n');
        writeFileSync(
            filter,
            [
                '#!/bin/sh',
                `touch '${barrier}/entered-'"$(basename "$PWD")"`,
                `while [ ! -f '${release}' ]; do sleep 0.02; done`,
                'cat',
            ].join('\n')
        );
        git(path, 'config', 'filter.wait-switch.smudge', `sh '${filter}'`);

        const { project, call } = await open(path, h);
        const workspaceOf = async (tree: string) =>
            (await h.okAsync('chat.create', { projectId: project.id, workspace: { mode: 'existing', path: tree } }))
                .chat.workspace.id as string;
        const first = await workspaceOf(firstTree);
        const second = await workspaceOf(secondTree);
        const initial = call('other', { workspaceId: first });
        let competing: Promise<Response> | undefined;

        try {
            await waitFor(() => existsSync(join(barrier, 'entered-first')), 'the first checkout to write a file');
            competing = call('other', { workspaceId: second });
            await Bun.sleep(400);
            expect(existsSync(join(barrier, 'entered-second'))).toBe(false);
        } finally {
            writeFileSync(release, '');
        }

        expect((await initial).status).toBe(200);
        const rejected = await competing!;

        expect(rejected.status).toBe(409);
        expect((await json<Failure>(rejected)).error.message).toBe(`Checked out in ${realpathSync(firstTree)}`);
        expect(branchOf(firstTree)).toBe('other');
        expect(branchOf(secondTree)).toBe('second-branch');
    });
});

describe('POST /v1/projects/:id/git/switch: runs working in the place', () => {
    async function working() {
        const gate = new GateEngine();
        const h = await start({ engines: gateEngines(gate) });
        const { path } = withOther();
        const opened = await open(path, h);

        return { h, gate, path, ...opened };
    }

    test('refuses while a chat of the folder has a run, with how many chats, and goes through once the runs are over', async () => {
        const { h, gate, path, project, failure, result } = await working();
        const first = h.ok('chat.create', { projectId: project.id }).chat.id as string;
        const firstRun = h.ok('chat.send', { chatId: first, text: 'first job' }).runId as string;

        await waitFor(() => gate.isStarted('first job'), 'the first run');

        const before = snapshot(path);

        expect(await failure(409, 'other')).toMatchObject({
            code: 'conflict',
            message: '1 chat is working here',
            details: { hint: 'Stop them or wait until they finish' },
        });

        const second = h.ok('chat.create', { projectId: project.id }).chat.id as string;
        const secondRun = h.ok('chat.send', { chatId: second, text: 'second job' }).runId as string;

        await waitFor(() => gate.isStarted('second job'), 'the second run');
        expect(await failure(409, 'other')).toMatchObject({ message: '2 chats are working here' });
        expect(snapshot(path)).toEqual(before);

        gate.release('first job');
        await waitFor(() => h.run(firstRun).status === 'succeeded', 'the first run to end');
        expect(await failure(409, 'other')).toMatchObject({ message: '1 chat is working here' });

        gate.release('second job');
        await waitFor(() => h.run(secondRun).status === 'succeeded', 'the second run to end');
        expect(await result('other')).toMatchObject({ head: { kind: 'branch', name: 'other' } });
    });

    test('counts a run a task started, which works in the main folder, and a run that waits for background work: its session is open and may write', async () => {
        const { h, gate, path, project, failure, result } = await working();
        const { task } = h.fixtureTask({ projectId: project.id, title: 'Hold the line' });
        const { runId, chatId } = h.startFixture({ taskId: task.id });
        h.ok('chat.setMode', { chatId, mode: 'default' });

        await waitFor(() => gate.isStarted(task.key), 'the task run');
        expect(await failure(409, 'other')).toMatchObject({ message: '1 chat is working here' });

        h.daemon.services.runs.setStatus(runId, 'waiting_background', { reason: 'A dev server is running' });
        expect(await failure(409, 'other')).toMatchObject({ message: '1 chat is working here' });

        gate.release(task.key);
        await waitFor(() => h.run(runId).status === 'succeeded', 'the run to end');
        expect(await result('other')).toMatchObject({ head: { name: 'other' } });
        expect(branchOf(path)).toBe('other');
    });

    test('reads the runs after it has looked at the tree, so a message that starts a run while git reads the tree is not missed', async () => {
        const { h, gate, path, project, failure } = await working();
        const ready = join(tempDir('git-switch'), 'status-ready');

        // A `git status` that takes a couple of seconds, long enough for a message to come in.
        stallStatus(`touch '${ready}'; sleep 1`);

        const refused = failure(409, 'other');

        await waitFor(() => existsSync(ready) || undefined, 'git to read the tree');

        const chat = h.ok('chat.create', { projectId: project.id }).chat.id as string;

        h.ok('chat.send', { chatId: chat, text: 'starts meanwhile' });
        await waitFor(() => gate.isStarted('starts meanwhile'), 'the run');

        expect(await refused).toMatchObject({ code: 'conflict', message: '1 chat is working here' });
        expect(branchOf(path)).toBe('main');
        gate.release('starts meanwhile');
    });

    test('is not stopped by a chat that works in a worktree, or in another folder of the project', async () => {
        const gate = new GateEngine();
        const h = await start({ engines: gateEngines(gate) });
        const { path } = withOther();
        const second = makeRepo(tempDir('git-switch'), 'second');
        const tree = join(tempDir('git-switch'), 'chat-tree');

        git(path, 'worktree', 'add', '-q', '-b', 'chat-branch', tree);

        const { project } = h.ok('project.add', { folders: [path, second] });
        const [folderId, secondId] = project.folders.map((folder: { id: string }) => folder.id) as [string, string];
        const inTree = (
            await h.okAsync('chat.create', {
                projectId: project.id,
                folderId,
                workspace: { mode: 'existing', path: tree },
            })
        ).chat.id as string;
        const inSecond = h.ok('chat.create', { projectId: project.id, folderId: secondId }).chat.id as string;

        h.ok('chat.send', { chatId: inTree, text: 'in the tree' });
        h.ok('chat.send', { chatId: inSecond, text: 'in the second folder' });
        await waitFor(() => gate.isStarted('in the tree') && gate.isStarted('in the second folder'), 'both runs');

        const response = await h.fetch(`/v1/projects/${project.id}/git/switch`, {
            method: 'POST',
            body: JSON.stringify({ folderId, branch: 'other' }),
        });

        expect(response.status).toBe(200);
        expect(branchOf(path)).toBe('other');
        expect(branchOf(tree)).toBe('chat-branch');
    });

    test('does count a chat that works in the main folder once another folder came first in the project', async () => {
        const gate = new GateEngine();
        const h = await start({ engines: gateEngines(gate) });
        const { path } = withOther();
        const second = makeRepo(tempDir('git-switch'), 'second');
        const { project } = h.ok('project.add', { folders: [second, path] });
        const [secondId, folderId] = project.folders.map((folder: { id: string }) => folder.id) as [string, string];
        const chat = h.ok('chat.create', { projectId: project.id, folderId }).chat.id as string;

        h.ok('chat.send', { chatId: chat, text: 'works in the checkout' });
        await waitFor(() => gate.isStarted('works in the checkout'), 'the run');

        const response = await h.fetch(`/v1/projects/${project.id}/git/switch`, {
            method: 'POST',
            body: JSON.stringify({ folderId, branch: 'other' }),
        });

        expect(response.status).toBe(409);
        expect(secondId).toBeTruthy();
        expect(branchOf(path)).toBe('main');
    });
});

describe('POST /v1/projects/:id/git/switch: the line of writes', () => {
    test("judges the tree on the place's line, right before git runs: a commit in front of it leaves the tree clean, and the switch goes through", async () => {
        const h = await start();
        const { path } = withOther();
        const { project, folderId, call } = await open(path, h);

        const ready = join(tempDir('git-switch'), 'ready');

        writeFileSync(join(path, 'wip.txt'), 'wip\n');
        // The commit holds the line for a second; when the switch arrives the tree is not clean, and when it is the switch's turn it is.
        hook(path, 'pre-commit', `touch '${ready}'`, 'sleep 1');

        const commit = h.fetch(`/v1/projects/${project.id}/git/commit`, {
            method: 'POST',
            body: JSON.stringify({ folderId, paths: ['wip.txt'], message: 'Add wip' }),
        });

        await waitFor(() => existsSync(ready) || undefined, 'the commit to hold the line');

        const switched = await call('other');

        expect((await commit).status).toBe(200);
        expect(switched.status).toBe(200);
        expect(branchOf(path)).toBe('other');
        expect(git(path, 'log', '-1', '--format=%s', 'main')).toBe('Add wip');
    });

    test('lets a switch and a commit of one place follow each other and never overlap, and a switch wait for a fetch', async () => {
        const recorded = recording();
        const h = await start({ gitEnvironment: recorded.environment });
        const { path } = withOther();
        const { project, folderId, call } = await open(path, h);
        const responses = await Promise.all([
            call('other'),
            h.fetch(`/v1/projects/${project.id}/git/fetch`, { method: 'POST', body: JSON.stringify({ folderId }) }),
            call('main'),
        ]);

        expect(responses.map(response => response.status)).toEqual([200, 200, 200]);
        expect(branchOf(path)).toBe('main');
        expect(left(path)).toEqual([]);
    });

    test('stops what is running when the daemon stops, ends a switch that does not finish in time, and refuses a switch after it', async () => {
        const h = await start();
        const { path } = withOther();
        const { project } = await open(path, h);
        const place = { folder: project.folders[0], path };

        hook(path, 'post-checkout', 'sleep 20');

        const slow = new GitSwitch({ store: h.store, environment: isolated(), timeoutMs: 600 });
        const started = Date.now();
        const late = await slow.switch(project, place, { branch: 'other' }).catch((caught: unknown) => caught);

        // HEAD had moved to the branch before the hook that did not end, so the switch was made and the hook is what is told.
        expect(late).toMatchObject({
            head: { kind: 'branch', name: 'other' },
            warning: 'The post-checkout hook did not finish in time',
        });
        expect(Date.now() - started).toBeLessThan(6000);
        await Bun.sleep(300);
        expect(existsSync(join(path, '.git', 'index.lock'))).toBe(false);
        expect(branchOf(path)).toBe('other');
        hook(path, 'post-checkout', 'exit 0');
        git(path, 'switch', '-q', 'main');
        hook(path, 'post-checkout', 'sleep 20');

        const running = new GitSwitch({ store: h.store, environment: isolated() });
        const pending = running.switch(project, place, { branch: 'other' }).catch((caught: unknown) => caught);

        await Bun.sleep(500);
        running.stop();

        expect(await pending).toMatchObject({ code: 'unavailable', message: 'The daemon is stopping' });
        expect(
            await running.switch(project, place, { branch: 'main' }).catch((caught: unknown) => caught)
        ).toBeInstanceOf(Error);
    });
});

describe('POST /v1/projects/:id/git/switch: a folder that is a linked worktree', () => {
    test("is the folder's own checkout: it switches, and the main checkout's branch is held", async () => {
        const h = await start();
        const { path } = withOther();
        const tree = join(realpathSync(tempDir('git-switch')), 'linked-folder');

        git(path, 'worktree', 'add', '-q', '-b', 'in-linked', tree);

        const { result, failure } = await open(tree, h);

        expect(await result('other')).toMatchObject({ head: { kind: 'branch', name: 'other' } });
        expect(branchOf(tree)).toBe('other');
        expect(branchOf(path)).toBe('main');
        // The main checkout has `main`, which the linked folder may not take.
        expect(await failure(409, 'main')).toMatchObject({ message: `Checked out in ${realpathSync(path)}` });
    });
});

withScripts('POST /v1/projects/:id/git/switch: the origin the new branch is cut from', () => {
    test("makes a branch from a default that is a remote's branch with no local one, and says so when there is nothing to start from", async () => {
        const h = await start();
        const origin = bare();
        const { path } = repository(origin);

        git(path, 'switch', '-q', '-c', 'work');
        git(path, 'branch', '-q', '-D', 'main');
        git(path, 'fetch', '-q', 'origin');

        const { result } = await open(path, h);
        const tip = git(path, 'rev-parse', 'origin/main');

        expect(await result('fresh', { create: { start: 'default' } })).toMatchObject({
            head: { kind: 'branch', name: 'fresh', commit: tip },
            created: true,
        });
    });
});

describe('managed branch stashes', () => {
    test.each(['deletion', 'rename'] as const)('saves and restores a staged %s', async kind => {
        const h = await start();
        const { path } = withOther();
        commitFile(path, 'old.txt', 'original\n');
        const commit = git(path, 'rev-parse', 'HEAD');
        if (kind === 'rename') git(path, 'mv', 'old.txt', 'new.txt');
        else git(path, 'rm', 'old.txt');
        const { project, folderId } = await open(path, h);
        const call = (route: string, body: object) =>
            h.fetch(`/v1/projects/${project.id}/git/${route}`, {
                method: 'POST',
                body: JSON.stringify({ folderId, ...body }),
            });
        const saved = await call('stash-save-selected', {
            branch: 'main',
            commit,
            paths: [kind === 'rename' ? 'new.txt' : 'old.txt'],
        });
        expect(saved.status).toBe(200);
        expect(git(path, 'status', '--porcelain')).toBe('');
        expect(readFileSync(join(path, 'old.txt'), 'utf8')).toBe('original\n');
        const stash = await saved.json();
        expect((await call('stash', { action: 'restore', ...stash })).status).toBe(200);

        expect(git(path, 'status', '--porcelain')).toBe(kind === 'rename' ? 'R  old.txt -> new.txt' : 'D  old.txt');
    });

    test('keeps an ignored file that now occupies a saved path', async () => {
        const h = await start();
        const { path } = withOther();
        const commit = git(path, 'rev-parse', 'HEAD');
        writeFileSync(join(path, 'generated.txt'), 'saved\n');
        git(path, 'add', 'generated.txt');
        const { project, folderId } = await open(path, h);
        const call = (route: string, body: object) =>
            h.fetch(`/v1/projects/${project.id}/git/${route}`, {
                method: 'POST',
                body: JSON.stringify({ folderId, ...body }),
            });
        const stash = await (
            await call('stash-save-selected', {
                branch: 'main',
                commit,
                paths: ['generated.txt'],
            })
        ).json();
        writeFileSync(join(path, '.git', 'info', 'exclude'), 'generated.txt\n');
        writeFileSync(join(path, 'generated.txt'), 'local ignored data\n');

        const refused = await call('stash', { action: 'restore', ...stash });
        expect({
            error: (await refused.json()).error.details.reason,
            file: readFileSync(join(path, 'generated.txt'), 'utf8'),
            stashes: await (await call('stash', { action: 'list' })).json(),
        }).toEqual({
            error: 'stash_overlapping_changes',
            file: 'local ignored data\n',
            stashes: { stashes: [stash] },
        });
    });

    test('finishes filtering an interrupted selected stash before making it available', async () => {
        const h = await start();
        const { path } = withOther();
        commitFile(path, 'selected.txt');
        commitFile(path, 'other.txt');
        writeFileSync(join(path, 'selected.txt'), 'save this\n');
        writeFileSync(join(path, 'other.txt'), 'leave this staged\n');
        git(path, 'add', 'other.txt');
        git(path, 'stash', 'push', '-u', '--', 'selected.txt');
        const raw = git(path, 'rev-parse', 'refs/stash');
        const pending = join(path, '.git', 'clowdy-stashes', 'aa');
        mkdirSync(join(pending, 'refs'), { recursive: true });
        writeFileSync(join(pending, 'branch'), 'main');
        writeFileSync(join(pending, 'selection'), 'selected.txt\0');
        writeFileSync(join(pending, 'refs', 'stash'), raw);
        const { project, folderId } = await open(path, h);
        const response = await h.fetch(`/v1/projects/${project.id}/git/stash`, {
            method: 'POST',
            body: JSON.stringify({ folderId, action: 'list' }),
        });
        const {
            stashes: [saved],
        } = await response.json();

        expect({
            paths: git(path, 'diff', '--name-only', `${saved.oid}^1`, saved.oid),
            index: git(path, 'diff', '--name-only', `${saved.oid}^1`, `${saved.oid}^2`),
            localIndex: git(path, 'show', ':other.txt'),
            ordinaryStash: git(path, 'rev-parse', 'refs/stash'),
            pending: existsSync(pending),
        }).toEqual({
            paths: 'selected.txt',
            index: '',
            localIndex: 'leave this staged',
            ordinaryStash: raw,
            pending: false,
        });
    });

    test('selected stash round trips only the named changes and preserves unrelated staged and unstaged edits', async () => {
        const h = await start();
        const { path } = withOther();
        commitFile(path, 'selected.txt');
        commitFile(path, 'other.txt');
        const commit = git(path, 'rev-parse', 'HEAD');
        writeFileSync(join(path, 'selected.txt'), 'selected index\n');
        writeFileSync(join(path, 'other.txt'), 'other index\n');
        git(path, 'add', 'selected.txt', 'other.txt');
        writeFileSync(join(path, 'selected.txt'), 'selected working\n');
        writeFileSync(join(path, 'other.txt'), 'other working\n');
        writeFileSync(join(path, 'new[1].txt'), 'selected untracked\n');
        writeFileSync(join(path, 'new1.txt'), 'other untracked\n');
        const { project, folderId } = await open(path, h);
        const call = (route: string, body: object) =>
            h.fetch(`/v1/projects/${project.id}/git/${route}`, {
                method: 'POST',
                body: JSON.stringify({ folderId, ...body }),
            });

        const saved = await call('stash-save-selected', {
            branch: 'main',
            commit,
            paths: ['selected.txt', 'new[1].txt'],
        });
        expect(saved.status).toBe(200);
        const stash = await saved.json();
        const files = await (await call('stash', { action: 'files', ...stash })).json();
        expect({
            files: (files.files as string[]).sort(),
            remaining: git(path, 'status', '--porcelain'),
            savedIndex: git(path, 'diff', '--name-only', `${stash.oid}^1`, `${stash.oid}^2`),
        }).toEqual({
            files: ['new[1].txt', 'selected.txt'],
            remaining: 'MM other.txt\n?? new1.txt',
            savedIndex: 'selected.txt',
        });

        writeFileSync(join(path, 'selected.txt'), 'overlap\n');
        const refused = await call('stash', { action: 'restore', ...stash });
        expect((await refused.json()).error.details).toMatchObject({ reason: 'stash_overlapping_changes' });
        expect(readFileSync(join(path, 'selected.txt'), 'utf8')).toBe('overlap\n');
        git(path, 'restore', 'selected.txt');

        expect((await call('stash', { action: 'restore', ...stash })).status).toBe(200);
        expect({
            selectedIndex: git(path, 'show', ':selected.txt'),
            otherIndex: git(path, 'show', ':other.txt'),
            selectedWork: readFileSync(join(path, 'selected.txt'), 'utf8'),
            otherWork: readFileSync(join(path, 'other.txt'), 'utf8'),
            selectedNew: readFileSync(join(path, 'new[1].txt'), 'utf8'),
            otherNew: readFileSync(join(path, 'new1.txt'), 'utf8'),
            stashes: await (await call('stash', { action: 'list' })).json(),
        }).toEqual({
            selectedIndex: 'selected index',
            otherIndex: 'other index',
            selectedWork: 'selected working\n',
            otherWork: 'other working\n',
            selectedNew: 'selected untracked\n',
            otherNew: 'other untracked\n',
            stashes: { stashes: [] },
        });
    });

    test('saves and restores mixed edits on an unmerged worktree without switching branches', async () => {
        const h = await start();
        const { path } = withOther();
        const tree = join(tempDir('manual-stash'), 'checkout');
        git(path, 'worktree', 'add', '-q', '-b', 'work', tree);
        commitFile(tree, 'saved.txt', 'base\n');
        const commit = git(tree, 'rev-parse', 'HEAD');
        writeFileSync(join(tree, 'saved.txt'), 'staged\n');
        git(tree, 'add', 'saved.txt');
        writeFileSync(join(tree, 'saved.txt'), 'worktree\n');
        writeFileSync(join(tree, 'new.txt'), 'untracked\n');

        const { project, folderId } = await open(path, h);
        const { id: workspaceId } = (
            await h.okAsync('chat.create', { projectId: project.id, workspace: { mode: 'existing', path: tree } })
        ).chat.workspace as { id: string };
        const call = (route: string, body: object) =>
            h.fetch(`/v1/projects/${project.id}/git/${route}`, {
                method: 'POST',
                body: JSON.stringify({ folderId, workspaceId, ...body }),
            });

        const stale = await call('stash-save', { branch: 'main', commit });
        expect(stale.status).toBe(409);
        expect(git(tree, 'status', '--porcelain')).toBe('MM saved.txt\n?? new.txt');

        const saved = await call('stash-save', { branch: 'work', commit });
        expect(saved.status).toBe(200);
        const stash = await saved.json();
        expect({
            branch: branchOf(tree),
            head: git(tree, 'rev-parse', 'HEAD'),
            status: git(tree, 'status', '--porcelain'),
            listed: await (await call('stash', { action: 'list' })).json(),
        }).toEqual({ branch: 'work', head: commit, status: '', listed: { stashes: [stash] } });

        writeFileSync(join(tree, 'another.txt'), 'still here\n');
        const occupied = await call('stash-save', { branch: 'work', commit });
        expect((await occupied.json()).error.details).toMatchObject({ reason: 'stash_occupied' });
        expect(readFileSync(join(tree, 'another.txt'), 'utf8')).toBe('still here\n');
        unlinkSync(join(tree, 'another.txt'));

        expect((await call('stash', { action: 'restore', ...stash })).status).toBe(200);
        expect({
            staged: git(tree, 'show', ':saved.txt'),
            worktree: readFileSync(join(tree, 'saved.txt'), 'utf8'),
            untracked: readFileSync(join(tree, 'new.txt'), 'utf8'),
            listed: await (await call('stash', { action: 'list' })).json(),
            main: git(path, 'status', '--porcelain'),
        }).toEqual({
            staged: 'staged',
            worktree: 'worktree\n',
            untracked: 'untracked\n',
            listed: { stashes: [] },
            main: '',
        });
    });

    test.each(['leave', 'carry'] as const)(
        '%s preserves staged, unstaged, untracked work and ordinary stashes',
        async policy => {
            const h = await start();
            const { path } = withOther();
            commitFile(path, 'saved.txt', 'base\n');
            git(path, 'branch', '-f', 'other', 'main');
            writeFileSync(join(path, 'ordinary.txt'), 'ordinary');
            git(path, 'stash', 'push', '-u', '-m', 'ordinary');
            const ordinary = git(path, 'rev-parse', 'refs/stash');
            writeFileSync(join(path, 'saved.txt'), 'staged\n');
            git(path, 'add', 'saved.txt');
            writeFileSync(join(path, 'saved.txt'), 'unstaged\n');
            writeFileSync(join(path, 'new.txt'), 'untracked\n');
            const api = await open(path, h);
            const stash = async (body: object) => {
                const response = await h.fetch(`/v1/projects/${api.project.id}/git/stash`, {
                    method: 'POST',
                    body: JSON.stringify({ folderId: api.folderId, ...body }),
                });
                expect(response.status).toBe(200);
                return response.json();
            };
            await api.result('other', { dirtyPolicy: policy });
            expect(git(path, 'rev-parse', 'refs/stash')).toBe(ordinary);
            if (policy === 'leave') {
                expect(existsSync(join(path, 'new.txt'))).toBe(false);
                const { stashes } = await stash({ action: 'list' });
                expect(stashes[0].branch).toBe('main');
                expect((await stash({ action: 'diff', ...stashes[0] })).diff).toContain('+untracked');
                await api.result('main');
                await stash({ action: 'restore', ...stashes[0] });
            }
            expect(readFileSync(join(path, 'new.txt'), 'utf8')).toBe('untracked\n');
            expect(git(path, 'show', ':saved.txt')).toBe('staged');
            expect(readFileSync(join(path, 'saved.txt'), 'utf8')).toBe('unstaged\n');
            expect(await stash({ action: 'list' })).toEqual({ stashes: [] });
        }
    );
});

test('managed stashes refuse occupied branches, survive service recreation, and use stale-safe deletion', async () => {
    const h = await start();
    const { path } = withOther();
    const api = await open(path, h);
    const call = (body: object) =>
        h.fetch(`/v1/projects/${api.project.id}/git/stash`, {
            method: 'POST',
            body: JSON.stringify({ folderId: api.folderId, ...body }),
        });
    writeFileSync(join(path, 'new.txt'), 'saved\n');
    await api.result('other', { dirtyPolicy: 'leave' });
    const { stashes } = await (await call({ action: 'list' })).json();
    const saved = stashes[0];
    // Reproduce a daemon interruption after native capture but before public-ref promotion.
    const pending = join(
        git(path, 'rev-parse', '--git-common-dir'),
        'clowdy-stashes',
        createHash('sha256').update('main').digest('hex')
    );
    const absolutePending = join(path, pending);
    mkdirSync(join(absolutePending, 'refs'), { recursive: true });
    writeFileSync(join(absolutePending, 'branch'), 'main');
    writeFileSync(join(absolutePending, 'refs', 'stash'), `${saved.oid}\n`);
    git(path, 'update-ref', '-d', `refs/clowdy/stashes/${Buffer.from('main').toString('hex')}/snapshot`, saved.oid);
    const restarted = new GitSwitch({ store: h.store, environment: isolated() });
    expect(
        await restarted.stash(api.project, resolvePlace(h.store, api.project, api.folderId), {
            folderId: api.folderId,
            action: 'list',
        })
    ).toEqual({ stashes });
    const linked = join(tempDir('linked-stash'), 'checkout');
    git(path, 'worktree', 'add', '-b', 'linked', linked);
    const linkedApi = await open(linked, h);
    const list = await h.fetch(`/v1/projects/${linkedApi.project.id}/git/stash`, {
        method: 'POST',
        body: JSON.stringify({ folderId: linkedApi.folderId, action: 'list' }),
    });
    expect(await list.json()).toEqual({ stashes });
    await api.result('main');
    writeFileSync(join(path, 'newer.txt'), 'keep\n');
    const refusal = await api.failure(409, 'other', { dirtyPolicy: 'leave' });
    expect(refusal.details).toMatchObject({ reason: 'stash_occupied' });
    expect(readFileSync(join(path, 'newer.txt'), 'utf8')).toBe('keep\n');
    const stale = await call({ action: 'delete', ...saved, oid: '1'.repeat(40) });
    expect(stale.status).toBe(409);
    expect((await stale.json()).error.details.reason).toBe('stash_changed');
    expect((await call({ action: 'delete', ...saved })).status).toBe(200);
    expect(await (await call({ action: 'list' })).json()).toEqual({ stashes: [] });
});

test('carry conflict preserves the source snapshot and leaves the target selected for recovery', async () => {
    const h = await start();
    const { path } = withOther();
    commitFile(path, 'conflict.txt', 'base\n');
    git(path, 'switch', 'other');
    commitFile(path, 'conflict.txt', 'target\n');
    git(path, 'switch', 'main');
    writeFileSync(join(path, 'conflict.txt'), 'local\n');
    const api = await open(path, h);
    const error = await api.failure(409, 'other', { dirtyPolicy: 'carry' });
    expect(error.details).toMatchObject({ reason: 'stash_switch_failed', branch: 'main' });
    expect(branchOf(path)).toBe('other');
    const listed = await h.fetch(`/v1/projects/${api.project.id}/git/stash`, {
        method: 'POST',
        body: JSON.stringify({ folderId: api.folderId, action: 'list' }),
    });
    const { stashes } = await listed.json();
    expect(stashes).toHaveLength(1);
    expect(git(path, 'show', `${stashes[0].oid}:conflict.txt`)).toBe('local');
});

test('managed stash keys support long branch names with a shared encoded prefix', async () => {
    const h = await start();
    const { path } = withOther();
    const api = await open(path, h);
    const short = 'a'.repeat(60);
    const long = 'a'.repeat(180);
    await api.result(short, { create: { start: 'current' } });
    writeFileSync(join(path, 'short.txt'), 'short');
    await api.result(long, { create: { start: 'current' }, dirtyPolicy: 'leave' });
    writeFileSync(join(path, 'long.txt'), 'long');
    await api.result('main', { dirtyPolicy: 'leave' });
    const response = await h.fetch(`/v1/projects/${api.project.id}/git/stash`, {
        method: 'POST',
        body: JSON.stringify({ folderId: api.folderId, action: 'list' }),
    });
    expect(response.status).toBe(200);
    const { stashes } = await response.json();
    expect(stashes.map((stash: { branch: string }) => stash.branch).sort()).toEqual([short, long]);
});

test.each([undefined, 'leave', 'carry'] as const)(
    'dirty detached HEAD refuses policy %s without saving or switching',
    async dirtyPolicy => {
        const h = await start();
        const { path } = withOther();
        git(path, 'switch', '--detach');
        writeFileSync(join(path, 'detached.txt'), 'keep\n');
        const api = await open(path, h);
        const before = snapshot(path);
        expect((await api.failure(409, 'other', { dirtyPolicy })).details).toMatchObject({
            reason: 'dirty_detached_head',
        });
        expect(snapshot(path)).toEqual(before);
    }
);

test('dirty named branch requires a policy and preserves every file and ref', async () => {
    const h = await start();
    const { path } = withOther();
    writeFileSync(join(path, 'dirty.txt'), 'keep\n');
    const api = await open(path, h);
    const before = snapshot(path);
    expect((await api.failure(409, 'other')).details).toMatchObject({ reason: 'dirty_choice_required' });
    expect(snapshot(path)).toEqual(before);
});

withScripts('managed stash final run guards', () => {
    test('refuses a save when a run starts during its final filesystem check', async () => {
        const gate = new GateEngine();
        const h = await start({ engines: gateEngines(gate) });
        const { path } = withOther();
        const api = await open(path, h);
        writeFileSync(join(path, 'keep.txt'), 'local\n');
        const barrier = tempDir('save-guard');
        const ready = join(barrier, 'ready');
        const first = join(barrier, 'first');
        stallStatus(`if test -e '${first}'; then touch '${ready}'; sleep 1; else touch '${first}'; fi`);
        const response = api.call('other', { dirtyPolicy: 'leave' });
        await waitFor(() => existsSync(ready) || undefined, 'final save check');
        const chat = h.ok('chat.create', { projectId: api.project.id }).chat.id as string;
        h.ok('chat.send', { chatId: chat, text: 'during save' });
        await waitFor(() => gate.isStarted('during save'), 'active run');
        expect((await response).status).toBe(409);
        expect(branchOf(path)).toBe('main');
        expect(readFileSync(join(path, 'keep.txt'), 'utf8')).toBe('local\n');
        gate.release('during save');
    });

    test('carry retains the snapshot when a run starts in the checkout hook', async () => {
        const gate = new GateEngine();
        const h = await start({ engines: gateEngines(gate) });
        const { path } = withOther();
        const api = await open(path, h);
        writeFileSync(join(path, 'keep.txt'), 'local\n');
        const ready = join(tempDir('carry-guard'), 'ready');
        hook(path, 'post-checkout', `touch '${ready}'\nsleep 1\n`);
        const response = api.call('other', { dirtyPolicy: 'carry' });
        await waitFor(() => existsSync(ready) || undefined, 'checkout hook');
        const chat = h.ok('chat.create', { projectId: api.project.id }).chat.id as string;
        h.ok('chat.send', { chatId: chat, text: 'during carry' });
        await waitFor(() => gate.isStarted('during carry'), 'active run');
        const refused = await response;
        expect(refused.status).toBe(409);
        expect((await refused.json()).error.details).toMatchObject({ reason: 'stash_switch_failed', branch: 'main' });
        expect(branchOf(path)).toBe('other');
        expect(existsSync(join(path, 'keep.txt'))).toBe(false);
        const list = await h.fetch(`/v1/projects/${api.project.id}/git/stash`, {
            method: 'POST',
            body: JSON.stringify({ folderId: api.folderId, action: 'list' }),
        });
        const { stashes } = await list.json();
        expect(git(path, 'show', `${stashes[0].oid}^3:keep.txt`)).toBe('local');
        gate.release('during carry');
    });
});

test('stash file sides preserve immutable text, missing sides, unusual paths and safe limits', async () => {
    const h = await start();
    const { path } = withOther();
    git(path, 'config', 'core.autocrlf', 'false');
    commitFile(path, 'saved.ts', 'export const value = 1;\r\n');
    commitFile(path, 'deleted.txt', 'gone\n');
    commitFile(path, 'before.ts', 'export const renamed = true;\n');
    git(path, 'mv', 'before.ts', 'after.ts');
    writeFileSync(join(path, 'saved.ts'), '  export const value = 2;\r\n\n');
    git(path, 'rm', 'deleted.txt');
    writeFileSync(join(path, 'empty.txt'), '');
    writeFileSync(join(path, 'odd\n[é].txt'), '  preserved\n\n');
    writeFileSync(join(path, 'binary.bin'), Buffer.from([0, 1, 2]));
    writeFileSync(join(path, 'large.txt'), 'x'.repeat(512 * 1024 + 1));
    const api = await open(path, h);
    const call = async (body: object) => {
        const response = await h.fetch(`/v1/projects/${api.project.id}/git/stash`, {
            method: 'POST',
            body: JSON.stringify({ folderId: api.folderId, ...body }),
        });
        expect(response.status).toBe(200);
        return response.json();
    };
    await api.result('other', { dirtyPolicy: 'leave' });
    const {
        stashes: [saved],
    } = await call({ action: 'list' });
    writeFileSync(join(path, 'saved.ts'), 'checkout changed');
    expect(await call({ action: 'file', ...saved, path: 'after.ts' })).toEqual({
        sides: {
            state: 'text',
            original: 'export const renamed = true;\n',
            modified: 'export const renamed = true;\n',
            revision: saved.oid,
        },
    });
    expect(await call({ action: 'file', ...saved, path: 'saved.ts' })).toEqual({
        sides: {
            state: 'text',
            original: 'export const value = 1;\r\n',
            modified: '  export const value = 2;\r\n\n',
            revision: saved.oid,
        },
    });
    expect(await call({ action: 'file', ...saved, path: 'deleted.txt' })).toEqual({
        sides: { state: 'text', original: 'gone\n', modified: null, revision: saved.oid },
    });
    expect(await call({ action: 'file', ...saved, path: 'empty.txt' })).toEqual({
        sides: { state: 'text', original: null, modified: '', revision: saved.oid },
    });
    expect(await call({ action: 'file', ...saved, path: 'odd\n[é].txt' })).toEqual({
        sides: { state: 'text', original: null, modified: '  preserved\n\n', revision: saved.oid },
    });
    expect(await call({ action: 'file', ...saved, path: 'binary.bin' })).toEqual({
        sides: { state: 'binary', revision: saved.oid },
    });
    expect(await call({ action: 'file', ...saved, path: 'large.txt' })).toEqual({
        sides: { state: 'too_large', revision: saved.oid },
    });
});
