import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { CommandError } from '../src/errors';
import { PullRequests } from '../src/git/pullRequest';
import { GitRemote, remoteFailureLine } from '../src/git/remote';
import { WriteEnvironment } from '../src/git/writeEnv';
import { FakeGitHub } from './githubFake';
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

import type {
    GitPushRequest,
    GitRemoteAction,
    GitRemoteResult,
    GitSyncEvent,
    GitSyncTarget,
    GitUpdateRequest,
} from '@clowdy/protocol';
import type { Place } from '../src/domain/places';
import type { Harness } from './helpers';

afterAll(cleanTempDirs);

const posix = process.platform !== 'win32';
/** Hooks and the stand-in programs are POSIX shell scripts: on Windows these cases are skipped, not run against another program. */
const withScripts = posix ? describe : describe.skip;

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

/**
 * The environment of the daemon's writes in a test: the person's own git configuration (which on a developer's machine signs every commit, and asks for a fingerprint)
 * and the system's stay out, and the login shell finds no signing agent. What a test repository needs is in its own config.
 */
const isolated = (extra: Record<string, string> = {}) =>
    new WriteEnvironment({
        env: () => ({
            ...process.env,
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_CONFIG_NOSYSTEM: '1',
            SHELL: '/usr/bin/true',
            ...extra,
        }),
    });

async function start(environment = isolated()): Promise<Harness> {
    const h = await startHarness({}, { gitEnvironment: environment });

    harnesses.push(h);

    return h;
}

/** A bare repository to be somebody's `origin`. */
function bare(): string {
    const path = join(tempDir('git-remote'), 'origin.git');

    mkdirSync(path, { recursive: true });
    git(path, 'init', '-q', '--bare', '-b', 'main');

    return path;
}

/** Gives a working copy an identity and no signing. */
function identify(path: string): void {
    git(path, 'config', 'user.name', 'Test');
    git(path, 'config', 'user.email', 'test@example.com');
    git(path, 'config', 'commit.gpgsign', 'false');
}

/** A repository on `main` whose `origin` is `origin` and which has pushed `main` there, so it tracks `origin/main`. */
function repository(origin = bare()): { path: string; origin: string } {
    const path = makeRepo(tempDir('git-remote'));

    identify(path);
    git(path, 'remote', 'add', 'origin', origin);
    git(path, 'push', '-q', '-u', 'origin', 'main');

    return { path, origin };
}

/** Another working copy of `origin`: where somebody else's work comes from. */
function neighbour(origin: string): string {
    const path = join(tempDir('git-remote'), 'neighbour');

    git(dirname(path), 'clone', '-q', origin, path);
    identify(path);

    return path;
}

/** Writes a file and commits it on the branch that is checked out. */
function commitFile(path: string, name: string, text = `${name}\n`): string {
    mkdirSync(dirname(join(path, name)), { recursive: true });
    writeFileSync(join(path, name), text);
    git(path, 'add', name);
    git(path, 'commit', '-q', '-m', `Add ${name}`);

    return git(path, 'rev-parse', 'HEAD');
}

/** A hook of a working copy, or of a bare repository (whose `hooks` folder is its own). */
function hook(path: string, name: string, ...lines: string[]): void {
    const file = existsSync(join(path, '.git')) ? join(path, '.git', 'hooks', name) : join(path, 'hooks', name);

    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, ['#!/bin/sh', ...lines].join('\n'));
    chmodSync(file, 0o755);
}

/** What is left in the tree and the index as `status --porcelain` says it. */
const left = (path: string): string[] =>
    Bun.spawnSync(['git', 'status', '--porcelain'], { cwd: path, stdout: 'pipe', stderr: 'pipe' })
        .stdout.toString()
        .split('\n')
        .filter(line => line !== '')
        .sort();

const refsOf = (path: string): string => git(path, 'for-each-ref', '--format=%(refname) %(objectname)');

/** The lock files a repository has: what a git that was stopped in the middle of a ref update would leave behind. */
const locksIn = (path: string): string[] =>
    readdirSync(join(path, '.git'), { recursive: true })
        .map(String)
        .filter(name => name.endsWith('.lock'));

/**
 * The locks in `.git` once git's own background maintenance is done: a fetch starts `git maintenance run --auto` detached, and it holds `objects/maintenance.lock`
 * while it runs. A lock a stopped git left behind does not go, so it is still there when the wait ends.
 */
const locksLeft = async (path: string): Promise<string[]> => {
    await waitFor(() => locksIn(path).length === 0, 'the locks to go').catch(() => undefined);

    return locksIn(path);
};

/** A `git` whose first `failures` fetches lose a race for a ref to another fetch; `fetches` says how many were started. */
function racingGit(failures: number): { environment: WriteEnvironment; fetches: () => number } {
    const root = tempDir('git-racing');
    const bin = join(root, 'bin');
    const log = join(root, 'fetches');

    mkdirSync(bin);
    writeFileSync(log, '');
    writeFileSync(
        join(bin, 'git'),
        [
            '#!/bin/sh',
            'if [ "$1" = fetch ]; then',
            `  echo x >> '${log}'`,
            `  if [ "$(wc -l < '${log}')" -le ${failures} ]; then`,
            `    echo "error: cannot lock ref 'refs/remotes/origin/main': is at 1 but expected 2" >&2`,
            '    exit 1',
            '  fi',
            'fi',
            `exec '${REAL_GIT}' "$@"`,
        ].join('\n')
    );
    chmodSync(join(bin, 'git'), 0o755);

    return {
        environment: isolated({ PATH: `${bin}:${process.env.PATH}` }),
        fetches: () => readFileSync(log, 'utf8').split('\n').filter(Boolean).length,
    };
}

const json = async <T>(response: Response) => (await response.json()) as T;

interface Failure {
    ok: false;
    error: { code: string; message: string; details?: { hint?: string } };
}

describe('POST /v1/projects/:id/git/sync', () => {
    async function open(path: string, environment = isolated()) {
        const h = await start(environment);
        const { project } = h.ok('project.add', { folders: [path] });
        const folderId = project.folders[0].id as string;
        const call = (target: GitSyncTarget) =>
            h.fetch(`/v1/projects/${project.id}/git/sync`, {
                method: 'POST',
                body: JSON.stringify({ folderId, ...target }),
            });

        return async (target: GitSyncTarget = { branch: 'main' }): Promise<GitSyncEvent[]> => {
            const response = await call(target);
            expect(response.status).toBe(200);
            expect(response.headers.get('content-type')).toStartWith('text/event-stream');

            return (await response.text())
                .trimEnd()
                .split('\n\n')
                .map(line => JSON.parse(line.slice('data: '.length)) as GitSyncEvent);
        };
    }

    test('fetches once, pushes the selected tip and skips a push when already level', async () => {
        const { path, origin } = repository();
        const sync = await open(path);
        const mine = commitFile(path, 'mine.txt');
        git(path, 'tag', '-a', '-m', 'An annotated tag', 'local-only');
        git(path, 'config', 'push.followTags', 'true');

        expect(await sync()).toEqual([
            { type: 'phase', phase: 'fetch' },
            { type: 'phase', phase: 'push', commit: mine },
            { type: 'result', result: { state: 'done', branch: 'main', pulled: 0, pushed: true } },
        ]);
        expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(mine);
        expect(refsOf(origin)).not.toContain('refs/tags/local-only');
        expect(git(path, 'for-each-ref', 'refs/clowdy/sync')).toBe('');
        expect(await sync()).toEqual([
            { type: 'phase', phase: 'fetch' },
            { type: 'result', result: { state: 'done', branch: 'main', pulled: 0, pushed: false } },
        ]);
    });

    test('fast-forwards a branch that only origin moved and leaves unrelated remote mappings alone', async () => {
        const { path, origin } = repository();
        const sync = await open(path);
        const other = neighbour(origin);
        const theirs = commitFile(other, 'theirs.txt');
        git(other, 'push', '-q');
        git(path, 'config', 'merge.ff', 'false');
        git(path, 'config', '--replace-all', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/custom/*');
        const oldStandardRef = git(path, 'rev-parse', 'refs/remotes/origin/main');

        expect(await sync()).toEqual([
            { type: 'phase', phase: 'fetch' },
            { type: 'phase', phase: 'merge' },
            { type: 'result', result: { state: 'done', branch: 'main', pulled: 1, pushed: false } },
        ]);
        expect(git(path, 'rev-parse', 'HEAD')).toBe(theirs);
        expect(git(path, 'rev-parse', 'refs/remotes/custom/main')).toBe(theirs);
        expect(git(path, 'rev-parse', 'refs/remotes/origin/main')).toBe(oldStandardRef);
    });

    test.skipIf(!posix)('fetches once more when another fetch was in the way', async () => {
        const { path, origin } = repository();
        const racing = racingGit(1);
        const sync = await open(path, racing.environment);
        const other = neighbour(origin);
        const theirs = commitFile(other, 'theirs.txt');
        git(other, 'push', '-q');

        expect((await sync()).at(-1)).toMatchObject({ result: { state: 'done', pulled: 1 } });
        expect(git(path, 'rev-parse', 'HEAD')).toBe(theirs);
        expect(racing.fetches()).toBe(2);
    });

    describe('the default branch', () => {
        /** A repository on `topic`, made from `main`, with `main` moved on origin by somebody else. */
        function behind() {
            const { path, origin } = repository();
            const old = git(path, 'rev-parse', 'main');

            git(path, 'switch', '-q', '-c', 'topic');
            commitFile(path, 'topic.txt');

            const other = neighbour(origin);
            const theirs = commitFile(other, 'theirs.txt');

            git(other, 'push', '-q');

            return { path, origin, old, theirs };
        }

        test('is fast-forwarded to origin while another branch is synced', async () => {
            const { path, theirs } = behind();
            const sync = await open(path);

            expect((await sync({ branch: 'topic' })).at(-1)).toEqual({
                type: 'result',
                result: { state: 'done', branch: 'topic', pulled: 0, pushed: true },
            });
            expect(git(path, 'rev-parse', 'refs/heads/main')).toBe(theirs);
            expect(git(path, 'rev-parse', 'HEAD')).not.toBe(theirs);
            // Nothing of the branch that was synced changed: it still has none of main's commits.
            expect(git(path, 'branch', '--contains', theirs, '--list', 'topic')).toBe('');
        });

        test('keeps a local main with commits of its own, and the sync still ends well', async () => {
            const { path, theirs } = behind();

            git(path, 'switch', '-q', 'main');
            const mine = commitFile(path, 'mine.txt');
            git(path, 'switch', '-q', 'topic');

            const sync = await open(path);

            expect((await sync({ branch: 'topic' })).at(-1)).toMatchObject({ result: { state: 'done' } });
            expect(git(path, 'rev-parse', 'refs/heads/main')).toBe(mine);
            expect(git(path, 'rev-parse', 'refs/heads/main')).not.toBe(theirs);
        });

        test('is not made when the person has no local main', async () => {
            const { path } = behind();

            git(path, 'branch', '-q', '-D', 'main');

            const sync = await open(path);

            expect((await sync({ branch: 'topic' })).at(-1)).toMatchObject({ result: { state: 'done' } });
            expect(git(path, 'branch', '--list', 'main')).toBe('');
        });

        test('is fast-forwarded with its files in a clean checkout nothing works in', async () => {
            const { path, theirs } = behind();
            const elsewhere = join(tempDir('git-remote'), 'main-checkout');

            git(path, 'worktree', 'add', '-q', elsewhere, 'main');
            // The branch's own merge options do not turn the fast-forward into staged changes.
            git(path, 'config', 'branch.main.mergeOptions', '--squash');

            const sync = await open(path);

            expect((await sync({ branch: 'topic' })).at(-1)).toMatchObject({ result: { state: 'done' } });
            expect(git(elsewhere, 'rev-parse', 'HEAD')).toBe(theirs);
            expect(git(elsewhere, 'branch', '--show-current')).toBe('main');
            expect(existsSync(join(elsewhere, 'theirs.txt'))).toBe(true);
            expect(left(elsewhere)).toEqual([]);
            expect(git(path, 'for-each-ref', 'refs/clowdy/sync')).toBe('');
        });

        test.each(['a changed file', 'an ignored file in the way', 'a merge under way'])(
            'is left where it is while its checkout has %s',
            async obstacle => {
                const { path, old } = behind();
                const elsewhere = join(tempDir('git-remote'), 'main-checkout');

                git(path, 'worktree', 'add', '-q', elsewhere, 'main');

                if (obstacle === 'a changed file') writeFileSync(join(elsewhere, 'README.md'), 'edited\n');

                if (obstacle === 'an ignored file in the way') {
                    writeFileSync(join(path, '.git', 'info', 'exclude'), 'theirs.txt\n');
                    writeFileSync(join(elsewhere, 'theirs.txt'), 'mine\n');
                }

                if (obstacle === 'a merge under way') {
                    const file = git(elsewhere, 'rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD');
                    writeFileSync(file, `${git(path, 'rev-parse', 'topic')}\n`);
                }

                const before = left(elsewhere);
                const sync = await open(path);

                expect((await sync({ branch: 'topic' })).at(-1)).toMatchObject({ result: { state: 'done' } });
                expect(git(elsewhere, 'rev-parse', 'HEAD')).toBe(old);
                expect(left(elsewhere)).toEqual(before);
                if (obstacle === 'an ignored file in the way')
                    expect(readFileSync(join(elsewhere, 'theirs.txt'), 'utf8')).toBe('mine\n');
            }
        );

        test('is not touched by a sync of the branch itself beyond that branch', async () => {
            const { path, origin } = repository();
            const sync = await open(path);
            const other = neighbour(origin);
            const theirs = commitFile(other, 'theirs.txt');

            git(other, 'push', '-q');

            expect((await sync()).at(-1)).toEqual({
                type: 'result',
                result: { state: 'done', branch: 'main', pulled: 1, pushed: false },
            });
            expect(git(path, 'rev-parse', 'refs/heads/main')).toBe(theirs);
        });
    });

    test('merges diverged commits and then sends the new merge tip', async () => {
        const { path, origin } = repository();
        const sync = await open(path);
        const other = neighbour(origin);
        const mine = commitFile(path, 'mine.txt');
        const theirs = commitFile(other, 'theirs.txt');
        writeFileSync(join(path, 'mine.txt'), 'unrelated unstaged edit\n');
        git(other, 'push', '-q');
        git(path, 'config', 'merge.ff', 'only');
        git(path, 'config', 'branch.main.mergeOptions', '--squash');

        const events = await sync({ branch: 'main', commit: mine });
        const merged = git(path, 'rev-parse', 'HEAD');

        expect(events).toEqual([
            { type: 'phase', phase: 'fetch' },
            { type: 'phase', phase: 'merge' },
            { type: 'phase', phase: 'push', commit: merged },
            { type: 'result', result: { state: 'done', branch: 'main', pulled: 1, pushed: true } },
        ]);
        expect(git(path, 'rev-parse', 'HEAD^1')).toBe(mine);
        expect(git(path, 'rev-parse', 'HEAD^2')).toBe(theirs);
        expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(merged);
        expect(left(path)).toEqual([' M mine.txt']);
        expect(git(origin, 'show', 'refs/heads/main:mine.txt')).toBe('mine.txt');
        expect(readFileSync(join(path, 'mine.txt'), 'utf8')).toBe('unrelated unstaged edit\n');
    });

    test('keeps conflicts local and pushes the completed merge on the next sync', async () => {
        const { path, origin } = repository();
        commitFile(path, 'same.txt', 'base\n');
        git(path, 'push', '-q');
        const other = neighbour(origin);
        const mine = commitFile(path, 'same.txt', 'local\n');
        const theirs = commitFile(other, 'same.txt', 'remote\n');
        git(other, 'push', '-q');
        const sync = await open(path);
        const checkoutPath = realpathSync(path);

        expect(await sync()).toEqual([
            { type: 'phase', phase: 'fetch' },
            { type: 'phase', phase: 'merge' },
            { type: 'result', result: { state: 'conflicts', branch: 'main', path: checkoutPath, conflicts: 1 } },
        ]);
        expect(left(path)).toEqual(['UU same.txt']);
        expect(git(path, 'rev-parse', 'HEAD')).toBe(mine);
        expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(theirs);
        expect(await sync()).toEqual([
            { type: 'result', result: { state: 'conflicts', branch: 'main', path: checkoutPath, conflicts: 1 } },
        ]);

        const resolved = commitFile(path, 'same.txt', 'local and remote\n');
        expect(
            (await sync({ branch: 'main', commit: resolved })).map(event => event.type === 'phase' && event.phase)
        ).toEqual(['fetch', 'push', false]);
        expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(resolved);
    });

    test('publishes a renamed tracking branch and ignores its stale ref when origin deletes it', async () => {
        const { path, origin } = repository();
        const main = git(origin, 'rev-parse', 'refs/heads/main');
        git(path, 'switch', '-q', '-c', 'topic', '--track', 'origin/main');
        const mine = commitFile(path, 'topic.txt');
        const sync = await open(path);

        expect((await sync({ branch: 'topic' })).at(-1)).toEqual({
            type: 'result',
            result: { state: 'done', branch: 'topic', pulled: 0, pushed: true },
        });
        expect(git(path, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('origin/topic');

        const other = neighbour(origin);
        git(other, 'switch', '-q', '--track', 'origin/topic');
        const stale = commitFile(other, 'stale.txt');
        git(other, 'push', '-q');
        git(path, 'fetch', '-q', 'origin');
        git(other, 'push', '-q', 'origin', ':topic');
        expect(git(path, 'rev-parse', 'refs/remotes/origin/topic')).toBe(stale);

        expect((await sync({ branch: 'topic' })).at(-1)).toEqual({
            type: 'result',
            result: { state: 'done', branch: 'topic', pulled: 0, pushed: true },
        });
        expect(git(origin, 'rev-parse', 'refs/heads/topic')).toBe(mine);
        expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(main);
    });

    test('publishes the checked commit even when a terminal advances the branch during push preparation', async () => {
        const { path, origin } = repository();
        git(path, 'switch', '-q', '-c', 'topic');
        const tip = commitFile(path, 'topic.txt');
        git(path, 'switch', '-q', '-c', 'other');
        const newerTip = commitFile(path, 'other.txt');
        git(path, 'switch', '-q', 'topic');

        const environment = isolated();
        const readEnvironment = environment.of.bind(environment);
        let writes = 0;
        environment.of = async cwd => {
            if (++writes === 2) git(cwd, 'update-ref', 'refs/heads/topic', newerTip, tip);
            return readEnvironment(cwd);
        };
        const sync = await open(path, environment);

        expect(await sync({ branch: 'topic', commit: tip })).toEqual([
            { type: 'phase', phase: 'fetch' },
            { type: 'phase', phase: 'push', commit: tip },
            { type: 'result', result: { state: 'done', branch: 'topic', pulled: 0, pushed: true } },
        ]);
        expect(git(origin, 'rev-parse', 'refs/heads/topic')).toBe(tip);
        expect(git(path, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('origin/topic');
        expect(git(path, 'rev-parse', 'refs/heads/topic')).toBe(newerTip);
    });

    test('does not merge into an unrelated branch after a terminal switches the checkout during merge preparation', async () => {
        const { path, origin } = repository();
        const base = git(path, 'rev-parse', 'HEAD');
        git(path, 'branch', 'other');
        const other = neighbour(origin);
        commitFile(other, 'incoming.txt');
        git(other, 'push', '-q');

        const environment = isolated();
        const readEnvironment = environment.of.bind(environment);
        let writes = 0;
        environment.of = async cwd => {
            if (++writes === 2) git(cwd, 'switch', '-q', 'other');
            return readEnvironment(cwd);
        };
        const sync = await open(path, environment);

        expect(await sync({ branch: 'main', commit: base })).toEqual([
            { type: 'phase', phase: 'fetch' },
            { type: 'error', status: 409, message: 'The checkout is no longer on main' },
        ]);
        expect(git(path, 'branch', '--show-current')).toBe('other');
        expect(git(path, 'rev-parse', 'refs/heads/main')).toBe(base);
        expect(git(path, 'rev-parse', 'refs/heads/other')).toBe(base);
        expect(left(path)).toEqual([]);
    });

    test('checks the destination tip and syncs in its existing worktree', async () => {
        const { path, origin } = repository();
        const destination = join(tempDir('git-sync'), 'target checkout');
        const main = git(path, 'rev-parse', 'HEAD');
        git(path, 'worktree', 'add', '-q', '-b', 'topic', destination);
        const tip = commitFile(destination, 'topic.txt');
        git(destination, 'push', '-q', '-u', 'origin', 'topic');
        const other = neighbour(origin);
        git(other, 'switch', '-q', '--track', 'origin/topic');
        const theirs = commitFile(other, 'theirs.txt');
        git(other, 'push', '-q');
        const sync = await open(path);

        expect(await sync({ branch: 'topic', commit: main, destination: true })).toMatchObject([
            { type: 'error', status: 409 },
        ]);
        expect(await sync({ branch: 'topic', commit: tip })).toMatchObject([{ type: 'error', status: 409 }]);
        expect(git(destination, 'rev-parse', 'HEAD')).toBe(tip);
        expect((await sync({ branch: 'topic', commit: tip, destination: true })).at(-1)).toEqual({
            type: 'result',
            result: { state: 'done', branch: 'topic', pulled: 1, pushed: false },
        });
        expect(git(destination, 'rev-parse', 'HEAD')).toBe(theirs);
        expect(git(path, 'rev-parse', 'HEAD')).toBe(main);
    });

    test('keeps staged and untracked changes if syncing would require a merge', async () => {
        const { path, origin } = repository();
        const sync = await open(path);
        const other = neighbour(origin);
        const mine = commitFile(path, 'mine.txt');
        commitFile(other, 'theirs.txt');
        git(other, 'push', '-q');
        writeFileSync(join(path, 'staged.txt'), 'staged\n');
        git(path, 'add', 'staged.txt');
        writeFileSync(join(path, 'untracked.txt'), 'untracked\n');

        expect(await sync()).toMatchObject([
            { type: 'phase', phase: 'fetch' },
            {
                type: 'error',
                status: 409,
                message: 'Commit or stash the staged changes in main before merging from origin',
            },
        ]);
        expect(left(path)).toEqual(['?? untracked.txt', 'A  staged.txt']);
        expect(git(path, 'rev-parse', 'HEAD')).toBe(mine);
    });

    test('keeps an overlapping unstaged edit and stops before push', async () => {
        const { path, origin } = repository();
        const mine = commitFile(path, 'same.txt', 'base\n');
        git(path, 'push', '-q');
        const other = neighbour(origin);
        const theirs = commitFile(other, 'same.txt', 'remote\n');
        git(other, 'push', '-q');
        writeFileSync(join(path, 'same.txt'), 'unsaved local work\n');
        const sync = await open(path);

        expect(await sync()).toMatchObject([
            { type: 'phase', phase: 'fetch' },
            { type: 'phase', phase: 'merge' },
            {
                type: 'error',
                status: 409,
                message: expect.stringContaining('would be overwritten by merge'),
                details: { overwrittenFiles: ['same.txt'] },
            },
        ]);
        expect(left(path)).toEqual([' M same.txt']);
        expect(readFileSync(join(path, 'same.txt'), 'utf8')).toBe('unsaved local work\n');
        expect(git(path, 'rev-parse', 'HEAD')).toBe(mine);
        expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(theirs);
    });
});

withScripts('Git sync progress', () => {
    test('finishes automatic sync after the merge client disconnects', async () => {
        const { path, origin } = repository();
        const before = git(origin, 'rev-parse', 'refs/heads/main');
        const source = join(tempDir('git-sync'), 'source');
        git(path, 'worktree', 'add', '-q', '-b', 'topic', source);
        const tip = commitFile(source, 'ahead.txt');
        const hold = join(tempDir('git-sync'), 'hold');
        const entered = `${hold}.entered`;
        writeFileSync(hold, '');
        hook(path, 'post-merge', `touch "${entered}"; while test -f "${hold}"; do sleep 0.01; done`);
        const h = await start();
        const { project } = h.ok('project.add', { folders: [source] });
        const controller = new AbortController();
        const request = h
            .fetch(`/v1/projects/${project.id}/git/merge`, {
                method: 'POST',
                signal: controller.signal,
                body: JSON.stringify({
                    folderId: project.folders[0].id,
                    action: 'merge',
                    direction: 'into',
                    current: 'topic',
                    branch: 'main',
                    sourceCommit: tip,
                    targetCommit: before,
                    expectedMode: 'fast-forward',
                    autoSync: true,
                }),
            })
            .catch(() => undefined);
        try {
            await waitFor(() => existsSync(entered), 'merge hook');
            controller.abort();
            await request;
            expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(before);
            rmSync(hold);
            await waitFor(() => git(origin, 'rev-parse', 'refs/heads/main') === tip, 'automatic push', 10000);
            expect(git(path, 'rev-parse', 'HEAD')).toBe(tip);
        } finally {
            rmSync(hold, { force: true });
        }
    });

    test('reports an automatic sync failure after completing the merge', async () => {
        const { path, origin } = repository();
        const before = git(origin, 'rev-parse', 'refs/heads/main');
        const source = join(tempDir('git-sync'), 'source');
        git(path, 'worktree', 'add', '-q', '-b', 'topic', source);
        const tip = commitFile(source, 'ahead.txt');
        hook(path, 'pre-push', 'exit 1');
        const h = await start();
        const { project } = h.ok('project.add', { folders: [source] });
        const response = await h.fetch(`/v1/projects/${project.id}/git/merge`, {
            method: 'POST',
            body: JSON.stringify({
                folderId: project.folders[0].id,
                action: 'merge',
                direction: 'into',
                current: 'topic',
                branch: 'main',
                sourceCommit: tip,
                targetCommit: before,
                expectedMode: 'fast-forward',
                autoSync: true,
            }),
        });
        expect(await response.json()).toMatchObject({
            state: 'done',
            target: 'main',
            commit: tip,
            sync: { state: 'failed' },
        });
        expect(git(path, 'rev-parse', 'HEAD')).toBe(tip);
        expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(before);
    });

    test('keeps the destination merge and its streamed sync alive during an automatic restart', async () => {
        const { path, origin } = repository();
        const before = git(origin, 'rev-parse', 'refs/heads/main');
        const source = join(tempDir('git-sync'), 'source');
        git(path, 'worktree', 'add', '-q', '-b', 'topic', source);
        const tip = commitFile(source, 'ahead.txt');
        const h = await start();
        const { project } = h.ok('project.add', { folders: [source] });
        const folderId = project.folders[0].id;
        const shutdown = () => h.fetch('/v1/shutdown?ifGitIdle=1', { method: 'POST' });
        const merged = await h.fetch(`/v1/projects/${project.id}/git/merge`, {
            method: 'POST',
            body: JSON.stringify({
                folderId,
                action: 'merge',
                direction: 'into',
                current: 'topic',
                branch: 'main',
                sourceCommit: tip,
                targetCommit: before,
                expectedMode: 'fast-forward',
            }),
        });
        expect(merged.status).toBe(200);
        expect(await merged.json()).toMatchObject({ state: 'done', target: 'main', commit: tip, canPush: true });
        // The watcher can see the new files before the client starts the follow-up sync.
        expect((await shutdown()).status).toBe(409);
        const hold = join(tempDir('git-sync'), 'wait');
        writeFileSync(hold, '');
        hook(path, 'pre-push', `while test -f "${hold}"; do sleep 0.01; done`);

        let output = '';
        try {
            const response = await h.fetch(`/v1/projects/${project.id}/git/sync`, {
                method: 'POST',
                body: JSON.stringify({ folderId, branch: 'main', commit: tip, destination: true }),
                signal: AbortSignal.timeout(4000),
            });
            const reader = response.body?.getReader();
            if (!reader) throw new Error('Expected a sync event stream');

            const decoder = new TextDecoder();
            const pushing = `data: ${JSON.stringify({ type: 'phase', phase: 'push', commit: tip })}\n\n`;
            while (!output.includes(pushing)) {
                const next = await reader.read();
                if (next.done) throw new Error('Sync ended before its push phase');
                output += decoder.decode(next.value, { stream: true });
            }

            expect(output).toStartWith('data: {"type":"phase","phase":"fetch"}\n\n');
            expect(output).not.toContain('"type":"result"');
            expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(before);
            expect((await shutdown()).status).toBe(409);

            rmSync(hold);
            for (let next = await reader.read(); !next.done; next = await reader.read())
                output += decoder.decode(next.value, { stream: true });
            expect(output).toContain('"pushed":true');
            expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(tip);
            expect(git(source, 'rev-parse', 'HEAD')).toBe(tip);
            await Bun.sleep(1050);
            expect((await shutdown()).status).toBe(200);
        } finally {
            rmSync(hold, { force: true });
        }
    });
});

withScripts('remoteFailureLine', () => {
    test("is the cause and not the summary that follows it: the refused ref, a hook's line, ssh's line, a remote's line", () => {
        expect(
            remoteFailureLine(
                "To /srv/origin.git\n ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs to '/srv/origin.git'\nhint: Updates were rejected\n",
                '',
                'x'
            )
        ).toBe('! [rejected] main -> main (fetch first)');
        expect(
            remoteFailureLine("lint: 2 problems\nerror: failed to push some refs to '/srv/origin.git'\n", '', 'x')
        ).toBe('lint: 2 problems');
        expect(
            remoteFailureLine(
                'git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.\n',
                '',
                'x'
            )
        ).toBe('git@github.com: Permission denied (publickey).');
        expect(
            remoteFailureLine(
                "remote: Permission to acme/app.git denied to dev.\nfatal: unable to access 'https://github.com/acme/app.git/': The requested URL returned error: 403\n",
                '',
                'x'
            )
        ).toBe('remote: Permission to acme/app.git denied to dev.');
        expect(
            remoteFailureLine(
                "fatal: unable to access 'https://github.com/acme/app.git/': Could not resolve host: github.com\n",
                '',
                'x'
            )
        ).toBe("fatal: unable to access 'https://github.com/acme/app.git/': Could not resolve host: github.com");
    });

    test('is the problem a hook marked, not the lines of its progress or the input it echoes', () => {
        expect(
            remoteFailureLine(
                "[STARTED] Backing up original state...\n⧗   input: Merge origin/main\n✖   type may not be empty [type-empty]\n✖   found 1 problems, 0 warnings\nNot committing merge; use 'git commit' to complete the merge.\n",
                '',
                'x'
            )
        ).toBe('✖   type may not be empty [type-empty]');
        expect(remoteFailureLine('[STARTED] Preparing\nlint: 2 problems\n', '', 'x')).toBe('lint: 2 problems');
        expect(remoteFailureLine('[STARTED] Preparing\n[COMPLETED] Preparing\n', '', 'x')).toBe('[STARTED] Preparing');
    });

    test('is the line that names the signing key before any other, and the first of a summary only when nothing says more', () => {
        expect(
            remoteFailureLine(
                'sign_and_send_pubkey: signing failed for ED25519 "k" from agent: agent refused operation\ngit@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.\n',
                '',
                'x'
            )
        ).toContain('agent refused operation');
        expect(remoteFailureLine('fatal: Could not read from remote repository.\n', '', 'x')).toBe(
            'fatal: Could not read from remote repository.'
        );
        expect(remoteFailureLine('', 'only on the output\n', 'x')).toBe('only on the output');
        expect(remoteFailureLine('', '', 'git could not push to origin')).toBe('git could not push to origin');
    });

    test("is not a warning, a bare `remote:` or the remote's own progress, which come before the line that says why", () => {
        expect(
            remoteFailureLine(
                "warning: redirecting to https://github.com/acme/app.git/\nremote: Repository not found.\nfatal: repository 'https://github.com/acme/app.git/' not found\n",
                '',
                'x'
            )
        ).toBe('remote: Repository not found.');
        expect(
            remoteFailureLine(
                'remote: Resolving deltas: 100% (1/1), completed with 1 local object.\nremote: error: GH006: Protected branch update failed for refs/heads/main.\nTo github.com:acme/app.git\n ! [remote rejected] main -> main (protected branch hook declined)\n',
                '',
                'x'
            )
        ).toBe('remote: error: GH006: Protected branch update failed for refs/heads/main.');
        expect(
            remoteFailureLine(
                'remote:\nremote: error: GH013: Repository rule violations found for refs/heads/main.\n',
                '',
                'x'
            )
        ).toBe('remote: error: GH013: Repository rule violations found for refs/heads/main.');
        // Nothing the remote said besides what git says of the ref: that is the line.
        expect(
            remoteFailureLine(
                "To github.com:acme/app.git\n ! [remote rejected] main -> main (pre-receive hook declined)\nerror: failed to push some refs to 'github.com:acme/app.git'\n",
                '',
                'x'
            )
        ).toBe('! [remote rejected] main -> main (pre-receive hook declined)');
    });

    test('is one line, with no colour and no credential of an address', () => {
        expect(
            remoteFailureLine(
                '\u001B[31mfatal:\u001B[0m unable to access https://user:s3cret@github.com/acme/app.git/',
                '',
                'x'
            )
        ).toBe('fatal: unable to access https://github.com/acme/app.git/');
        // A password that has an `@` in it goes whole, whatever the form of the address.
        expect(
            remoteFailureLine(
                "fatal: unable to access 'https://user:p@ss@github.com/acme/app.git/': Could not resolve host",
                '',
                'x'
            )
        ).toBe("fatal: unable to access 'https://github.com/acme/app.git/': Could not resolve host");
        expect(
            remoteFailureLine('fatal: unable to connect to ssh://git:t0k@n@github.com:22/acme/app.git', '', 'x')
        ).toBe('fatal: unable to connect to ssh://github.com:22/acme/app.git');
        expect(remoteFailureLine(`remote: ${'x'.repeat(1000)}`, '', 'x')).toHaveLength(300);
    });
});

withScripts('POST /v1/projects/:id/git/fetch, pull and push', () => {
    /** The project of a repository, and the call that runs an action in it (or in a worktree of it, by `place`). */
    async function open(path: string, h: Harness) {
        const { project } = h.ok('project.add', { folders: [path] });
        const folderId = project.folders[0].id as string;
        const call = (action: GitRemoteAction, place: Partial<GitPushRequest & GitUpdateRequest> = {}) =>
            h.fetch(`/v1/projects/${project.id}/git/${action}`, {
                method: 'POST',
                body: JSON.stringify({ folderId, ...place }),
            });
        const result = async (action: GitRemoteAction, place: Partial<GitPushRequest & GitUpdateRequest> = {}) => {
            const response = await call(action, place);

            expect(response.status).toBe(200);

            return await json<GitRemoteResult>(response);
        };
        const failure = async (
            action: GitRemoteAction,
            status: number,
            place: Partial<GitPushRequest & GitUpdateRequest> = {}
        ) => {
            const response = await call(action, place);

            expect(response.status).toBe(status);

            return (await json<Failure>(response)).error;
        };

        return { project, folderId, call, result, failure };
    }

    describe('fetch', () => {
        test.skipIf(!posix).each(['fetch', 'pull'] as const)(
            'is tried once more when another fetch was in the way: %s',
            async action => {
                const racing = racingGit(1);
                const h = await start(racing.environment);
                const { path, origin } = repository();
                const { result } = await open(path, h);
                const other = neighbour(origin);
                const theirs = commitFile(other, 'theirs.txt');
                git(other, 'push', '-q');

                expect(await result(action)).toMatchObject({ state: 'done', action });
                expect(git(path, 'rev-parse', 'origin/main')).toBe(theirs);
                expect(racing.fetches()).toBe(2);
            }
        );

        test.skipIf(!posix)('is not tried a third time', async () => {
            const racing = racingGit(5);
            const h = await start(racing.environment);
            const { path } = repository();
            const { failure } = await open(path, h);

            expect((await failure('fetch', 409)).message).toContain('cannot lock ref');
            expect(racing.fetches()).toBe(2);
        });

        test("brings in what origin has and moves nothing of the person's own, and says how far the branch is from its upstream", async () => {
            const h = await start();
            const { path, origin } = repository();
            const { result } = await open(path, h);
            const other = neighbour(origin);
            const theirs = commitFile(other, 'theirs.txt');

            git(other, 'push', '-q');
            writeFileSync(join(path, 'wip.txt'), 'wip\n');

            const before = git(path, 'rev-parse', 'HEAD');

            expect(await result('fetch')).toEqual({
                state: 'done',
                action: 'fetch',
                upstream: { name: 'origin/main', ahead: 0, behind: 1 },
            });
            expect(git(path, 'rev-parse', 'origin/main')).toBe(theirs);
            expect(git(path, 'rev-parse', 'HEAD')).toBe(before);
            expect(left(path)).toEqual(['?? wip.txt']);
        });

        test('is what the status says was the last fetch the moment it ends, and nothing before it: a repository that never fetched has none', async () => {
            const h = await start();
            const { path } = repository();
            const { project, folderId, result } = await open(path, h);
            const lastFetchedAt = async () =>
                (
                    await json<{ lastFetchedAt?: number }>(
                        await h.fetch(`/v1/projects/${project.id}/git/status?folderId=${folderId}`)
                    )
                ).lastFetchedAt;

            // `git push -u` in the setup is no fetch.
            expect(await lastFetchedAt()).toBeUndefined();

            const before = Date.now();

            await result('fetch');
            expect(await lastFetchedAt()).toBeGreaterThanOrEqual(before - 1000);
            expect(await lastFetchedAt()).toBeLessThanOrEqual(Date.now() + 1000);
        });

        test('keeps saying when the last fetch went through after a later one failed, which empties FETCH_HEAD, and a pull is a fetch too', async () => {
            const h = await start();
            const { path, origin } = repository();
            const { project, folderId, result, failure } = await open(path, h);
            const lastFetchedAt = async () =>
                (
                    await json<{ lastFetchedAt?: number }>(
                        await h.fetch(`/v1/projects/${project.id}/git/status?folderId=${folderId}`)
                    )
                ).lastFetchedAt;

            await result('fetch');

            const fetched = await lastFetchedAt();

            expect(fetched).toBeDefined();

            // Origin is gone: git empties FETCH_HEAD before it asks, so the file no longer says when the refs were brought up to date, and the daemon's own record does.
            renameSync(origin, `${origin}.away`);
            await failure('fetch', 409);
            expect(statSync(join(path, '.git', 'FETCH_HEAD')).size).toBe(0);
            expect(await lastFetchedAt()).toBe(fetched);

            await failure('pull', 409);
            expect(await lastFetchedAt()).toBe(fetched);

            // Back, a pull fetches and the time moves on.
            renameSync(`${origin}.away`, origin);
            await new Promise(done => setTimeout(done, 20));
            await result('pull');
            expect(await lastFetchedAt()).toBeGreaterThan(fetched!);
        });

        test('does not prune: a branch that is gone from origin is still known afterwards', async () => {
            const h = await start();
            const { path, origin } = repository();
            const { result } = await open(path, h);
            const other = neighbour(origin);

            git(other, 'push', '-q', 'origin', 'HEAD:refs/heads/short-lived');
            await result('fetch');
            expect(git(path, 'branch', '-r', '--list', 'origin/short-lived')).toContain('origin/short-lived');

            git(other, 'push', '-q', 'origin', '--delete', 'short-lived');
            await result('fetch');
            expect(git(path, 'branch', '-r', '--list', 'origin/short-lived')).toContain('origin/short-lived');
        });

        test('asks origin and nothing else: a submodule whose remote cannot be reached does not fail it', async () => {
            const h = await start();
            const { path, origin } = repository();
            const { result } = await open(path, h);
            const library = makeRepo(tempDir('git-remote'), 'library');

            git(path, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', library, 'library');
            git(path, 'commit', '-q', '-m', 'Add the library');
            git(path, 'push', '-q');

            // Somebody moves the commit the submodule is at, which is what makes git fetch the submodule by itself.
            const other = neighbour(origin);

            git(other, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '-q');
            commitFile(join(other, 'library'), 'newer.txt');
            git(other, 'add', 'library');
            git(other, 'commit', '-q', '-m', 'Bump the library');
            git(other, 'push', '-q');
            git(path, '-C', 'library', 'config', 'remote.origin.url', join(tempDir('git-remote'), 'gone.git'));

            expect(await result('fetch')).toMatchObject({
                state: 'done',
                action: 'fetch',
                upstream: { name: 'origin/main', ahead: 0, behind: 1 },
            });
        });

        test('works on a detached HEAD and on a branch that tracks nothing, with no upstream in the answer', async () => {
            const h = await start();
            const { path } = repository();
            const { result } = await open(path, h);

            git(path, 'switch', '-q', '-c', 'local-only');
            expect(await result('fetch')).toEqual({ state: 'done', action: 'fetch' });

            git(path, 'switch', '-q', '--detach');
            expect(await result('fetch')).toEqual({ state: 'done', action: 'fetch' });
        });

        test("says a remote that cannot be reached with git's own line and without the credential of the address", async () => {
            const h = await start();
            const { path } = repository();
            const { failure } = await open(path, h);

            git(path, 'remote', 'set-url', 'origin', 'https://user:s3cret@127.0.0.1:1/acme/app.git');

            const error = await failure('fetch', 409);

            expect(error.code).toBe('conflict');
            expect(error.message).toMatch(/^fatal: unable to access/);
            expect(error.message).not.toContain('s3cret');
            expect(error.details).toBeUndefined();
        });
    });

    describe('pull', () => {
        test("fast-forwards a branch that is behind, and leaves the person's uncommitted work where it was", async () => {
            const h = await start();
            const { path, origin } = repository();
            const { result } = await open(path, h);
            const other = neighbour(origin);

            commitFile(other, 'one.txt');

            const theirs = commitFile(other, 'two.txt');

            git(other, 'push', '-q');
            writeFileSync(join(path, 'wip.txt'), 'wip\n');

            expect(await result('pull')).toEqual({
                state: 'done',
                action: 'pull',
                pulled: 2,
                upstream: { name: 'origin/main', ahead: 0, behind: 0 },
            });
            expect(git(path, 'rev-parse', 'HEAD')).toBe(theirs);
            expect(readFileSync(join(path, 'two.txt'), 'utf8')).toBe('two.txt\n');
            expect(left(path)).toEqual(['?? wip.txt']);
        });

        test('has nothing to do for a branch that is level, or only ahead, and moves nothing', async () => {
            const h = await start();
            const { path } = repository();
            const { result } = await open(path, h);
            const level = git(path, 'rev-parse', 'HEAD');

            expect(await result('pull')).toEqual({
                state: 'done',
                action: 'pull',
                pulled: 0,
                upstream: { name: 'origin/main', ahead: 0, behind: 0 },
            });

            const mine = commitFile(path, 'mine.txt');

            expect(level).not.toBe(mine);
            expect(await result('pull')).toEqual({
                state: 'done',
                action: 'pull',
                pulled: 0,
                upstream: { name: 'origin/main', ahead: 1, behind: 0 },
            });
            expect(git(path, 'rev-parse', 'HEAD')).toBe(mine);
        });

        test('merges a branch that diverged from its upstream, and leaves uncommitted work that does not overlap', async () => {
            const h = await start();
            const { path, origin } = repository();
            const { result } = await open(path, h);
            const other = neighbour(origin);
            const theirs = commitFile(other, 'theirs.txt');

            git(other, 'push', '-q');
            writeFileSync(join(path, 'wip.txt'), 'wip\n');

            const mine = commitFile(path, 'mine.txt');

            expect(await result('pull')).toEqual({
                state: 'done',
                action: 'pull',
                pulled: 1,
                merged: true,
                upstream: { name: 'origin/main', ahead: 2, behind: 0 },
            });
            expect(git(path, 'rev-parse', 'HEAD^1')).toBe(mine);
            expect(git(path, 'rev-parse', 'HEAD^2')).toBe(theirs);
            expect(existsSync(join(path, 'theirs.txt'))).toBe(true);
            expect(existsSync(join(path, 'mine.txt'))).toBe(true);
            expect(existsSync(join(path, '.git', 'MERGE_HEAD'))).toBe(false);
            expect(left(path)).toEqual(['?? wip.txt']);
        });

        test('pulls diverged history when the branch config requests squash', async () => {
            const h = await start();
            const { path, origin } = repository();
            const { result } = await open(path, h);
            const other = neighbour(origin);
            const theirs = commitFile(other, 'theirs.txt');
            git(other, 'push', '-q');
            const mine = commitFile(path, 'mine.txt');
            git(path, 'config', 'branch.main.mergeOptions', '--squash');

            expect(await result('pull')).toMatchObject({ state: 'done', action: 'pull', pulled: 1, merged: true });
            expect(git(path, 'rev-parse', 'HEAD^1')).toBe(mine);
            expect(git(path, 'rev-parse', 'HEAD^2')).toBe(theirs);
            expect(git(path, 'diff', '--cached', '--name-only')).toBe('');
            expect(await result('pull')).toMatchObject({ state: 'done', action: 'pull', pulled: 0 });
        });

        test('reports an unfinished pull when the branch config requests no commit', async () => {
            const h = await start();
            const { path, origin } = repository();
            const { result } = await open(path, h);
            const other = neighbour(origin);
            const theirs = commitFile(other, 'theirs.txt');
            git(other, 'push', '-q');
            const mine = commitFile(path, 'mine.txt');
            git(path, 'config', 'branch.main.mergeOptions', '--no-commit');

            expect(await result('pull')).toEqual({ state: 'conflicts', action: 'pull', conflicts: 0 });
            expect(git(path, 'rev-parse', 'HEAD')).toBe(mine);
            expect(git(path, 'rev-parse', 'MERGE_HEAD')).toBe(theirs);
        });

        test('stops a pull on a conflict, says so, and abort puts the branch back as it was', async () => {
            const h = await start();
            const { path, origin } = repository();
            const { project, folderId, result } = await open(path, h);
            const other = neighbour(origin);

            commitFile(other, 'README.md', 'theirs\n');
            git(other, 'push', '-q');

            const mine = commitFile(path, 'README.md', 'mine\n');
            const pulled = await result('pull');

            expect(pulled).toMatchObject({ state: 'conflicts', action: 'pull', conflicts: 1 });
            expect(existsSync(join(path, '.git', 'MERGE_HEAD'))).toBe(true);
            expect(git(path, 'rev-parse', 'HEAD')).toBe(mine);

            const status = await json<{ merging?: { conflicts: number; subject?: string } }>(
                await h.fetch(`/v1/projects/${project.id}/git/status?folderId=${folderId}`)
            );

            expect(status.merging?.conflicts).toBe(1);
            expect(status.merging?.subject).toMatch(/Merge/);

            expect(await result('abort')).toEqual({ state: 'done', action: 'abort' });
            expect(existsSync(join(path, '.git', 'MERGE_HEAD'))).toBe(false);
            expect(git(path, 'rev-parse', 'HEAD')).toBe(mine);
            expect(readFileSync(join(path, 'README.md'), 'utf8')).toBe('mine\n');
        });

        test("does not touch an uncommitted change that the incoming commits would overwrite, and says git's own line", async () => {
            const h = await start();
            const { path, origin } = repository();
            const { failure } = await open(path, h);
            const other = neighbour(origin);

            commitFile(other, 'README.md', 'their readme\n');
            git(other, 'push', '-q');
            writeFileSync(join(path, 'README.md'), 'my readme\n');

            const before = git(path, 'rev-parse', 'HEAD');
            const error = await failure('pull', 409);

            expect(error).toMatchObject({ code: 'conflict', details: { overwrittenFiles: ['README.md'] } });
            expect(error.message).toMatch(
                /^error: Your local changes to the following files would be overwritten by merge/
            );
            expect(git(path, 'rev-parse', 'HEAD')).toBe(before);
            expect(readFileSync(join(path, 'README.md'), 'utf8')).toBe('my readme\n');
        });

        test('refuses a branch with no upstream, one whose upstream is gone from origin, and a detached HEAD, and moves nothing', async () => {
            const h = await start();
            const { path, origin } = repository();
            const { failure } = await open(path, h);

            git(path, 'switch', '-q', '-c', 'local-only');
            expect((await failure('pull', 400)).message).toMatch(/local-only has no upstream to pull from/);

            // Set to track a branch that origin does not have, and no fetch brings: there is nothing to take.
            git(path, 'switch', '-q', '-c', 'short-lived');
            git(path, 'config', 'branch.short-lived.remote', 'origin');
            git(path, 'config', 'branch.short-lived.merge', 'refs/heads/short-lived');
            expect((await failure('pull', 400)).message).toBe('short-lived is no longer on origin');

            git(path, 'switch', '-q', '--detach');
            expect((await failure('pull', 400)).message).toMatch(/HEAD is detached/);
        });

        test('refuses a branch that tracks a branch of another name, as one that is not published, and moves nothing: `feat` made from origin/main is not fast-forwarded to main', async () => {
            const h = await start();
            const { path, origin } = repository();
            const { failure } = await open(path, h);
            const other = neighbour(origin);

            git(path, 'switch', '-q', '-c', 'feat', 'origin/main');

            const before = git(path, 'rev-parse', 'HEAD');

            commitFile(other, 'theirs.txt');
            git(other, 'push', '-q');
            git(path, 'fetch', '-q', 'origin');
            expect(git(path, 'rev-list', '--count', 'HEAD..@{upstream}')).toBe('1');

            expect((await failure('pull', 400)).message).toBe(
                'feat tracks origin/main, not a branch of its own, publish it first'
            );
            expect(git(path, 'rev-parse', 'HEAD')).toBe(before);
        });
    });

    describe('update and abort', () => {
        test('leaves the local base alone when automatic sync is off', async () => {
            const h = await start();
            const { path, origin } = repository();
            git(path, 'switch', '-q', '-c', 'feature');
            const before = git(path, 'rev-parse', 'main');
            const other = neighbour(origin);
            commitFile(other, 'base.txt');
            git(other, 'push', '-q');
            const { result } = await open(path, h);
            await result('update', { syncBase: false });
            expect(git(path, 'rev-parse', 'main')).toBe(before);
        });

        test('advances a base checked out in a clean checkout, and warns of nothing', async () => {
            const h = await start();
            const { path, origin } = repository();
            git(path, 'switch', '-q', '-c', 'feature');
            const checkout = join(tempDir('base-checkout'), 'main');
            git(path, 'worktree', 'add', '-q', checkout, 'main');
            const other = neighbour(origin);
            const theirs = commitFile(other, 'base.txt');
            git(other, 'push', '-q');
            const { result } = await open(path, h);
            const updated = await result('update', { syncBase: true });
            expect(updated).toMatchObject({ state: 'done', pulled: 1 });
            expect(updated).not.toHaveProperty('baseWarning');
            expect(git(checkout, 'rev-parse', 'HEAD')).toBe(theirs);
            expect(left(checkout)).toEqual([]);
        });

        test('leaves a checked-out base with changes as it is and reports it', async () => {
            const h = await start();
            const { path, origin } = repository();
            git(path, 'switch', '-q', '-c', 'feature');
            const checkout = join(tempDir('base-checkout'), 'main');
            git(path, 'worktree', 'add', '-q', checkout, 'main');
            const before = git(checkout, 'rev-parse', 'HEAD');
            writeFileSync(join(checkout, 'draft.txt'), 'draft\n');
            const other = neighbour(origin);
            commitFile(other, 'base.txt');
            git(other, 'push', '-q');
            const { result } = await open(path, h);
            expect(await result('update', { syncBase: true })).toMatchObject({
                baseWarning: { branch: 'main', reason: 'checked_out' },
                pulled: 1,
            });
            expect(git(checkout, 'rev-parse', 'HEAD')).toBe(before);
            expect(left(checkout)).toEqual(['?? draft.txt']);
        });

        test('reconciles an unchecked-out diverged base and pushes it when sync is enabled', async () => {
            const h = await start();
            const { path, origin } = repository();
            const local = commitFile(path, 'local.txt');
            git(path, 'switch', '-q', '-c', 'feature');
            const other = neighbour(origin);
            const remote = commitFile(other, 'remote.txt');
            git(other, 'push', '-q');
            const { result } = await open(path, h);

            expect(await result('update', { syncBase: true })).toMatchObject({ state: 'done', pulled: 2 });
            const merged = git(path, 'rev-parse', 'main');
            expect(merged).not.toBe(local);
            expect(merged).not.toBe(remote);
            expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(merged);
            expect(git(path, 'rev-parse', 'HEAD')).toBe(merged);
            expect(existsSync(join(path, 'local.txt'))).toBe(true);
            expect(existsSync(join(path, 'remote.txt'))).toBe(true);
            expect(await result('update', { syncBase: true })).toMatchObject({ state: 'done', pulled: 0 });
        });

        test('reconciles a checked-out diverged base when idle even with unrelated unstaged and untracked files', async () => {
            const h = await start();
            const { path, origin } = repository();
            commitFile(path, 'unrelated.txt', 'original\n');
            git(path, 'push', '-q');
            const local = commitFile(path, 'local.txt');
            git(path, 'branch', 'feature', local);
            const feature = join(tempDir('feature-checkout'), 'feature');
            git(path, 'worktree', 'add', '-q', feature, 'feature');
            const other = neighbour(origin);
            const remote = commitFile(other, 'remote.txt');
            git(other, 'push', '-q');
            // Unrelated unstaged edit and untracked file in the main checkout should be preserved.
            writeFileSync(join(path, 'unrelated.txt'), 'wip edit\n');
            writeFileSync(join(path, 'scratch.txt'), 'untracked note\n');
            const { result } = await open(feature, h);

            expect(await result('update', { syncBase: true })).toMatchObject({ state: 'done', pulled: 2 });
            const merged = git(path, 'rev-parse', 'HEAD');
            expect(merged).not.toBe(local);
            expect(merged).not.toBe(remote);
            expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(merged);
            expect(git(feature, 'rev-parse', 'HEAD')).toBe(merged);
            expect(readFileSync(join(path, 'unrelated.txt'), 'utf8')).toBe('wip edit\n');
            expect(readFileSync(join(path, 'scratch.txt'), 'utf8')).toBe('untracked note\n');
        });

        test('falls back to the local diverged base when an unstaged edit overlaps incoming changes', async () => {
            const h = await start();
            const { path, origin } = repository();
            commitFile(path, 'shared.txt', 'initial\n');
            git(path, 'push', '-q');
            const local = commitFile(path, 'local.txt');
            git(path, 'branch', 'feature', local);
            const feature = join(tempDir('feature-overlap'), 'feature');
            git(path, 'worktree', 'add', '-q', feature, 'feature');
            const other = neighbour(origin);
            const remote = commitFile(other, 'shared.txt', 'from remote\n');
            git(other, 'push', '-q');
            writeFileSync(join(path, 'shared.txt'), 'local dirty edit\n');
            const { result } = await open(feature, h);

            const updated = await result('update', { syncBase: true });
            expect(updated).toMatchObject({
                state: 'done',
                pulled: 0,
                baseWarning: { branch: 'main', reason: 'unavailable' },
            });
            expect(updated.state === 'done' && updated.baseWarning?.detail).toContain(
                'shared.txt would be overwritten'
            );
            expect(git(path, 'rev-parse', 'HEAD')).toBe(local);
            expect(git(feature, 'rev-parse', 'HEAD')).toBe(local);
            expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(remote);
            expect(readFileSync(join(path, 'shared.txt'), 'utf8')).toBe('local dirty edit\n');
        });

        test('falls back to the local diverged base when its checkout has staged changes', async () => {
            const h = await start();
            const { path, origin } = repository();
            const local = commitFile(path, 'local.txt');
            git(path, 'branch', 'feature', local);
            const feature = join(tempDir('feature-staged'), 'feature');
            git(path, 'worktree', 'add', '-q', feature, 'feature');
            const other = neighbour(origin);
            const remote = commitFile(other, 'remote.txt');
            git(other, 'push', '-q');
            writeFileSync(join(path, 'staged.txt'), 'staged\n');
            git(path, 'add', 'staged.txt');
            const { result } = await open(feature, h);

            const updated = await result('update', { syncBase: true });
            expect(updated).toMatchObject({
                state: 'done',
                pulled: 0,
                baseWarning: { branch: 'main', reason: 'unavailable' },
            });
            expect(updated.state === 'done' && updated.baseWarning?.detail).toContain('staged changes in main');
            expect(git(path, 'rev-parse', 'HEAD')).toBe(local);
            expect(git(feature, 'rev-parse', 'HEAD')).toBe(local);
            expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(remote);
            expect(left(path)).toEqual(['A  staged.txt']);
        });

        test('merges the local diverged base with a warning while a chat is actively working in its checkout', async () => {
            const gate = new GateEngine();
            const h = await startHarness({}, { engines: gateEngines(gate), gitEnvironment: isolated() });
            harnesses.push(h);
            const { path, origin } = repository();
            git(path, 'branch', 'feature');
            const feature = join(tempDir('feature-busy'), 'feature');
            git(path, 'worktree', 'add', '-q', feature, 'feature');
            commitFile(feature, 'feature.txt');
            const local = commitFile(path, 'local.txt');
            const other = neighbour(origin);
            const remote = commitFile(other, 'remote.txt');
            git(other, 'push', '-q');

            const mainProject = h.ok('project.add', { folders: [path] });
            const mainFolderId = mainProject.project.folders[0]!.id;
            const { chat } = await h.okAsync('chat.create', {
                projectId: mainProject.project.id,
                folderId: mainFolderId,
            });
            const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'busy in main' });
            await waitFor(() => gate.isStarted('busy in main'), 'the run in main');

            try {
                const { result } = await open(feature, h);
                const updated = await result('update', { syncBase: true });
                expect(updated).toMatchObject({
                    state: 'done',
                    pulled: 1,
                    merged: true,
                    baseWarning: {
                        branch: 'main',
                        reason: 'unavailable',
                        detail: "Couldn't sync main: a chat is working in its checkout",
                    },
                });
                expect(existsSync(join(feature, 'feature.txt'))).toBe(true);
                expect(existsSync(join(feature, 'local.txt'))).toBe(true);
                expect(existsSync(join(feature, 'remote.txt'))).toBe(false);
                expect(git(path, 'rev-parse', 'HEAD')).toBe(local);
                expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(remote);
            } finally {
                gate.release('busy in main');
                await waitFor(() => h.run(runId).status === 'succeeded', 'the run in main to end');
            }
        });

        test.each([false, true])(
            'falls back to the local diverged base when it conflicts with origin (checkedOut: %s)',
            async checkedOut => {
                const h = await start();
                const { path, origin } = repository();
                commitFile(path, 'conflict.txt', 'base\n');
                git(path, 'push', '-q');
                const local = commitFile(path, 'conflict.txt', 'local change\n');
                let feature = path;
                if (checkedOut) {
                    git(path, 'branch', 'feature', local);
                    feature = join(tempDir('feature-conflict'), 'feature');
                    git(path, 'worktree', 'add', '-q', feature, 'feature');
                } else {
                    git(path, 'switch', '-q', '-c', 'feature');
                }
                const other = neighbour(origin);
                const remote = commitFile(other, 'conflict.txt', 'remote change\n');
                git(other, 'push', '-q');
                const { result } = await open(feature, h);

                const updated = await result('update', { syncBase: true });
                expect(updated).toMatchObject({
                    state: 'done',
                    pulled: 0,
                    baseWarning: { branch: 'main', reason: 'unavailable' },
                });
                expect(updated.state === 'done' && updated.baseWarning?.detail).toContain('have conflicts');
                expect(git(feature, 'rev-parse', 'HEAD')).toBe(local);
                expect(git(path, 'rev-parse', 'main')).toBe(local);
                expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(remote);
                expect(existsSync(join(path, '.git', 'MERGE_HEAD'))).toBe(false);
            }
        );

        test('leaves a diverged base unpushed when syncBase is off', async () => {
            const h = await start();
            const { path, origin } = repository();
            git(path, 'branch', 'feature');
            const local = commitFile(path, 'local.txt');
            git(path, 'switch', '-q', 'feature');
            const other = neighbour(origin);
            const remote = commitFile(other, 'remote.txt');
            git(other, 'push', '-q');
            const { result } = await open(path, h);

            expect(await result('update', { syncBase: false })).toMatchObject({ state: 'done', pulled: 1 });
            expect(git(path, 'rev-parse', 'main')).toBe(local);
            expect(git(path, 'rev-parse', 'HEAD')).toBe(remote);
            expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(remote);
        });

        test('falls back to the local diverged base when its checkout has an ignored file colliding with incoming changes', async () => {
            const h = await start();
            const { path, origin } = repository();
            commitFile(path, '.gitignore', '.env\n');
            git(path, 'push', '-q');
            const local = commitFile(path, 'local.txt');
            git(path, 'branch', 'feature', local);
            const feature = join(tempDir('feature-ignored'), 'feature');
            git(path, 'worktree', 'add', '-q', feature, 'feature');
            const other = neighbour(origin);
            writeFileSync(join(other, '.env'), 'REMOTE_ENV=1\n');
            git(other, 'add', '-f', '.env');
            git(other, 'commit', '-q', '-m', 'Add .env on remote');
            const remote = git(other, 'rev-parse', 'HEAD');
            git(other, 'push', '-q');
            writeFileSync(join(path, '.env'), 'SECRET=keep\n');
            const { result } = await open(feature, h);

            const updated = await result('update', { syncBase: true });
            expect(updated).toMatchObject({
                state: 'done',
                pulled: 0,
                baseWarning: { branch: 'main', reason: 'unavailable' },
            });
            expect(updated.state === 'done' && updated.baseWarning?.detail).toContain('ignored file at .env');
            expect(readFileSync(join(path, '.env'), 'utf8')).toBe('SECRET=keep\n');
            expect(git(path, 'rev-parse', 'HEAD')).toBe(local);
            expect(git(feature, 'rev-parse', 'HEAD')).toBe(local);
            expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(remote);
        });

        test('falls back to the local diverged base when it is mid-rebase in another worktree without breaking the rebase', async () => {
            const h = await start();
            const { path, origin } = repository();
            commitFile(path, 'conflict.txt', 'base\n');
            git(path, 'push', '-q');
            git(path, 'branch', 'onto');
            const local = commitFile(path, 'conflict.txt', 'local\n');
            git(path, 'branch', 'feature', local);
            const feature = join(tempDir('feature-rebase-clean'), 'feature');
            git(path, 'worktree', 'add', '-q', feature, 'feature');
            const other = neighbour(origin);
            const cleanRemote = commitFile(other, 'remote-only.txt', 'clean\n');
            git(other, 'push', '-q');
            // Pause `main` mid-rebase onto a conflicting side branch `onto` (HEAD becomes detached) while `origin/main` has only non-conflicting changes.
            const ontoWt = join(tempDir('onto-wt'), 'onto');
            git(path, 'worktree', 'add', '-q', ontoWt, 'onto');
            commitFile(ontoWt, 'conflict.txt', 'onto\n');
            const paused = Bun.spawnSync(['git', 'rebase', 'onto'], { cwd: path, stdout: 'pipe', stderr: 'pipe' });
            expect(paused.exitCode).not.toBe(0);

            const { result } = await open(feature, h);
            const updated = await result('update', { syncBase: true });
            expect(updated).toMatchObject({
                state: 'done',
                pulled: 0,
                baseWarning: {
                    branch: 'main',
                    reason: 'unavailable',
                    detail: "Couldn't sync main: it's checked out or being rebased in another worktree",
                },
            });
            expect(updated.state === 'done' && updated.baseWarning?.detail).not.toContain(path);
            expect(git(path, 'rev-parse', 'refs/heads/main')).toBe(local);
            expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(cleanRemote);
            expect(git(feature, 'rev-parse', 'HEAD')).toBe(local);
            // Resolve and continue the rebase to verify the ref was never corrupted.
            writeFileSync(join(path, 'conflict.txt'), 'resolved\n');
            git(path, 'add', 'conflict.txt');
            const resumed = Bun.spawnSync(['git', 'rebase', '--continue'], {
                cwd: path,
                env: { ...process.env, GIT_EDITOR: 'true' },
                stdout: 'pipe',
                stderr: 'pipe',
            });
            expect(resumed.exitCode).toBe(0);
        });

        test('falls back to the local diverged base when it tracks a non-origin remote', async () => {
            const h = await start();
            const { path, origin } = repository();
            const upstream = bare();
            git(path, 'remote', 'add', 'upstream', upstream);
            git(path, 'push', '-q', '-u', 'upstream', 'main');
            const local = commitFile(path, 'local.txt');
            git(path, 'switch', '-q', '-c', 'feature');
            const other = neighbour(origin);
            const remote = commitFile(other, 'remote.txt');
            git(other, 'push', '-q');
            const { result } = await open(path, h);

            const updated = await result('update', { syncBase: true });
            expect(updated).toMatchObject({
                state: 'done',
                pulled: 0,
                baseWarning: { branch: 'main', reason: 'unavailable' },
            });
            expect(updated.state === 'done' && updated.baseWarning?.detail).toContain('tracks upstream, not origin');
            expect(git(path, 'rev-parse', 'main')).toBe(local);
            expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(remote);
        });

        test('allows a diverged base when only the local side untracked and ignored a file or has non-colliding files in an ignored folder', async () => {
            const h = await start();
            const { path, origin } = repository();
            commitFile(path, '.env', 'OLD=1\n');
            commitFile(path, '.gitignore', 'logs/*.log\n');
            git(path, 'push', '-q');
            // Local commit untracks .env and adds it to .gitignore; origin does not touch .env, and adds logs/readme.md.
            git(path, 'rm', '-q', '--cached', '.env');
            writeFileSync(join(path, '.gitignore'), 'logs/*.log\n.env\n');
            git(path, 'add', '.gitignore');
            git(path, 'commit', '-q', '-m', 'Stop tracking .env');
            const local = git(path, 'rev-parse', 'HEAD');
            git(path, 'branch', 'feature', local);
            const feature = join(tempDir('feature-ignored-safe'), 'feature');
            git(path, 'worktree', 'add', '-q', feature, 'feature');
            const other = neighbour(origin);
            const remote = commitFile(other, 'logs/readme.md', 'docs\n');
            git(other, 'push', '-q');
            // Local ignored .env and ignored file inside logs/ should not trigger false collisions.
            writeFileSync(join(path, '.env'), 'LOCAL_SECRET=1\n');
            mkdirSync(join(path, 'logs'), { recursive: true });
            writeFileSync(join(path, 'logs/app.log'), 'log line\n');
            const { result } = await open(feature, h);

            expect(await result('update', { syncBase: true })).toMatchObject({ state: 'done', pulled: 2 });
            const merged = git(path, 'rev-parse', 'HEAD');
            expect(merged).not.toBe(local);
            expect(merged).not.toBe(remote);
            expect(readFileSync(join(path, '.env'), 'utf8')).toBe('LOCAL_SECRET=1\n');
            expect(readFileSync(join(path, 'logs/app.log'), 'utf8')).toBe('log line\n');
            expect(readFileSync(join(path, 'logs/readme.md'), 'utf8')).toBe('docs\n');
        });

        withScripts(
            'rolls back a diverged base merge and falls back to the local base when pushing the base fails',
            () => {
                test.each([false, true])('checkedOut: %s', async checkedOut => {
                    const h = await start();
                    const { path, origin } = repository();
                    commitFile(path, 'unrelated.txt', 'original\n');
                    git(path, 'push', '-q');
                    const local = commitFile(path, 'local.txt');
                    let feature = path;
                    if (checkedOut) {
                        git(path, 'branch', 'feature', local);
                        feature = join(tempDir('feature-push-fail'), 'feature');
                        git(path, 'worktree', 'add', '-q', feature, 'feature');
                        writeFileSync(join(path, 'unrelated.txt'), 'wip edit\n');
                        writeFileSync(join(path, 'scratch.txt'), 'untracked note\n');
                    } else {
                        git(path, 'switch', '-q', '-c', 'feature');
                    }
                    const other = neighbour(origin);
                    const remote = commitFile(other, 'remote.txt');
                    git(other, 'push', '-q');
                    hook(origin, 'pre-receive', 'echo "remote: protected branch" >&2', 'exit 1');

                    const { result } = await open(feature, h);
                    const updated = await result('update', { syncBase: true });
                    expect(updated).toMatchObject({
                        state: 'done',
                        pulled: 0,
                        baseWarning: { branch: 'main', reason: 'unavailable' },
                    });
                    expect(updated.state === 'done' && updated.baseWarning?.detail).toContain('protected branch');
                    expect(git(path, 'rev-parse', 'refs/heads/main')).toBe(local);
                    expect(git(feature, 'rev-parse', 'HEAD')).toBe(local);
                    expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(remote);
                    if (checkedOut) {
                        expect(readFileSync(join(path, 'unrelated.txt'), 'utf8')).toBe('wip edit\n');
                        expect(readFileSync(join(path, 'scratch.txt'), 'utf8')).toBe('untracked note\n');
                    }
                });

                test('skips rollback on failed push if the base checkout moved during the push', async () => {
                    const h = await start();
                    const { path, origin } = repository();
                    const local = commitFile(path, 'local.txt');
                    git(path, 'branch', 'feature', local);
                    const feature = join(tempDir('feature-push-moved'), 'feature');
                    git(path, 'worktree', 'add', '-q', feature, 'feature');
                    const other = neighbour(origin);
                    const remote = commitFile(other, 'remote.txt');
                    git(other, 'push', '-q');
                    // Simulate another commit landing in the base checkout while push is in flight, then push fails.
                    hook(
                        origin,
                        'pre-receive',
                        'unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_QUARANTINE_PATH GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES',
                        `echo extra > '${path}/extra.txt'`,
                        `'${REAL_GIT}' -C '${path}' add extra.txt`,
                        `'${REAL_GIT}' -C '${path}' commit -q -m 'Commit during push'`,
                        'echo "remote: rejected push" >&2',
                        'exit 1'
                    );

                    const { result } = await open(feature, h);
                    const updated = await result('update', { syncBase: true });
                    expect(updated).toMatchObject({
                        state: 'done',
                        pulled: 3,
                        baseWarning: { branch: 'main', reason: 'unavailable' },
                    });
                    const detail = updated.state === 'done' ? updated.baseWarning?.detail : undefined;
                    expect(detail).toContain('rejected push');
                    expect(detail).toContain('merge stayed local');
                    // The concurrent commit made during push must not be lost by rollback.
                    expect(git(path, 'log', '-1', '--format=%s')).toBe('Commit during push');
                    expect(existsSync(join(path, 'extra.txt'))).toBe(true);
                    expect(existsSync(join(feature, 'extra.txt'))).toBe(true);
                    expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(remote);
                });
            }
        );

        test.each([undefined, 'main', 'origin/main'])(
            'merges an ahead base without publishing its local commits: %s',
            async baseBranch => {
                const h = await start();
                const { path, origin } = repository();
                git(path, 'branch', 'feature');
                const remote = git(origin, 'rev-parse', 'refs/heads/main');
                const local = commitFile(path, 'local.txt');
                git(path, 'switch', '-q', 'feature');
                const { project, folderId, result } = await open(path, h);
                if (baseBranch)
                    h.ok('project.updateFolder', { projectId: project.id, folderId, settings: { baseBranch } });

                expect(await result('update', { syncBase: true })).toMatchObject({ state: 'done', pulled: 1 });
                expect(git(path, 'rev-parse', 'main')).toBe(local);
                expect(git(path, 'rev-parse', 'HEAD')).toBe(local);
                expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(remote);
                expect(await result('update', { syncBase: true })).toMatchObject({ state: 'done', pulled: 0 });
            }
        );

        test.each([
            [true, true],
            [true, false],
            [false, true],
            [false, false],
        ])(
            'updates from a deleted origin base only when local exists (local: %s, sync: %s)',
            async (keepLocal, syncBase) => {
                class WithPullRequestBase extends PullRequests {
                    override async baseHint(): Promise<string> {
                        return 'next';
                    }
                }
                const pullRequests = new WithPullRequestBase({ github: new FakeGitHub().tokens });
                const h = await startHarness({}, { gitEnvironment: isolated(), pullRequests });
                harnesses.push(h);
                const { path, origin } = repository();
                git(path, 'branch', 'feature');
                git(path, 'switch', '-q', '-c', 'next');
                const local = commitFile(path, 'local-base.txt');
                git(path, 'push', '-q', 'origin', 'next');
                const stale = commitFile(path, 'remote-only.txt');
                git(path, 'push', '-q', 'origin', 'next');
                git(path, 'switch', '-q', 'feature');
                if (keepLocal) {
                    git(path, 'update-ref', 'refs/heads/next', local);
                    git(path, 'worktree', 'add', '-q', join(tempDir('local-base'), 'next'), 'next');
                } else git(path, 'branch', '-D', 'next');
                git(origin, 'update-ref', '-d', 'refs/heads/next');
                const before = git(path, 'rev-parse', 'HEAD');
                const { failure, result } = await open(path, h);

                if (keepLocal) {
                    expect(await result('update', { syncBase })).toMatchObject({ state: 'done', pulled: 1 });
                    expect(git(path, 'rev-parse', 'HEAD')).toBe(local);
                    expect(git(path, 'rev-parse', 'next')).toBe(local);
                    expect(await result('update', { syncBase })).toMatchObject({ state: 'done', pulled: 0 });
                } else {
                    expect((await failure('update', 409, { syncBase })).message).toContain('no longer exists');
                    expect(git(path, 'rev-parse', 'HEAD')).toBe(before);
                }
                expect(git(path, 'rev-parse', 'refs/remotes/origin/next')).toBe(stale);
                pullRequests.stop();
            }
        );

        test('refuses when the origin base moves after fetching', async () => {
            const { path, origin } = repository();
            const other = neighbour(origin);
            const next = commitFile(other, 'new-base.txt');
            git(other, 'push', '-q', 'origin', 'HEAD:refs/heads/new-tip');
            git(path, 'switch', '-q', '-c', 'feature');
            const before = git(path, 'rev-parse', 'HEAD');
            const bin = join(tempDir('git-wrapper'), 'bin');
            mkdirSync(bin);
            const real = REAL_GIT;
            writeFileSync(
                join(bin, 'git'),
                [
                    '#!/bin/sh',
                    `if [ "$1" = ls-remote ]; then '${real}' -C '${origin}' update-ref refs/heads/main '${next}'; fi`,
                    `exec '${real}' "$@"`,
                ].join('\n')
            );
            chmodSync(join(bin, 'git'), 0o755);
            const h = await start(isolated({ PATH: `${bin}:${process.env.PATH}` }));
            const { failure } = await open(path, h);

            expect((await failure('update', 409, { syncBase: true })).message).toContain('changed while updating');
            expect(git(path, 'rev-parse', 'HEAD')).toBe(before);
            expect(git(path, 'rev-parse', 'main')).toBe(before);
        });

        test('updates from the pull request base after a squash merge and settles on repeat', async () => {
            class WithPullRequestBase extends PullRequests {
                override async baseHint(): Promise<string> {
                    return 'next';
                }
            }
            const pullRequests = new WithPullRequestBase({ github: new FakeGitHub().tokens });
            const h = await startHarness({}, { gitEnvironment: isolated(), pullRequests });
            harnesses.push(h);
            const { path, origin } = repository();
            git(path, 'branch', 'next');
            git(path, 'switch', '-q', '-c', 'feature');
            commitFile(path, 'feature.txt');
            const other = neighbour(origin);
            git(other, 'switch', '-q', '-c', 'next');
            git(other, 'fetch', '-q', path, 'feature');
            git(other, 'merge', '--squash', 'FETCH_HEAD');
            git(other, 'commit', '-q', '-m', 'Squash feature');
            const base = git(other, 'rev-parse', 'HEAD');
            git(other, 'push', '-q', 'origin', 'next');
            const { project, folderId, result } = await open(path, h);
            h.ok('project.updateFolder', { projectId: project.id, folderId, settings: { baseBranch: 'main' } });

            expect(await result('update', { syncBase: true })).toMatchObject({
                state: 'done',
                action: 'update',
                pulled: 1,
            });
            expect(git(path, 'rev-parse', 'next')).toBe(base);
            expect(git(path, 'merge-base', '--is-ancestor', base, 'HEAD')).toBe('');
            expect(await result('update')).toMatchObject({ state: 'done', action: 'update', pulled: 0 });
            pullRequests.stop();
        });

        test('merges the base into a branch that fell behind it, and does nothing when the branch already has it', async () => {
            const h = await start();
            const { path, origin } = repository();
            const { result } = await open(path, h);
            const other = neighbour(origin);

            git(path, 'switch', '-q', '-c', 'feature');

            const level = await result('update');

            expect(level).toMatchObject({ state: 'done', action: 'update', pulled: 0 });
            expect(level).not.toHaveProperty('merged');
            expect(level).not.toHaveProperty('updatedHead');

            const base = commitFile(other, 'base.txt');

            git(other, 'push', '-q');
            commitFile(path, 'feature.txt');

            const updated = await result('update');

            expect(updated).toMatchObject({
                state: 'done',
                action: 'update',
                pulled: 1,
                merged: true,
                updatedHead: { branch: 'feature', commit: git(path, 'rev-parse', 'HEAD') },
            });
            expect(updated).not.toHaveProperty('upstream');
            expect(git(path, 'rev-parse', 'HEAD^2')).toBe(base);
            expect(existsSync(join(path, 'base.txt'))).toBe(true);
            expect(existsSync(join(path, 'feature.txt'))).toBe(true);
        });

        test('updates and settles on repeat when the branch config requests squash', async () => {
            const h = await start();
            const { path, origin } = repository();
            const { result } = await open(path, h);
            const other = neighbour(origin);

            git(path, 'switch', '-q', '-c', 'feature');
            git(path, 'config', 'branch.feature.mergeOptions', '--squash');
            commitFile(path, 'feature.txt');
            const base = commitFile(other, 'base.txt');
            git(other, 'push', '-q');

            expect(await result('update')).toMatchObject({ state: 'done', action: 'update', pulled: 1 });
            expect(git(path, 'merge-base', '--is-ancestor', base, 'HEAD')).toBe('');
            expect(git(path, 'diff', '--cached', '--name-only')).toBe('');
            expect(await result('update')).toMatchObject({ state: 'done', action: 'update', pulled: 0 });
        });

        test('preserves staged changes when an update cannot merge them', async () => {
            const h = await start();
            const { path, origin } = repository();
            const { failure } = await open(path, h);
            const other = neighbour(origin);

            git(path, 'switch', '-q', '-c', 'feature');
            git(path, 'config', 'branch.feature.mergeOptions', '--squash');
            const before = commitFile(path, 'feature.txt');
            commitFile(other, 'base.txt');
            git(other, 'push', '-q');
            writeFileSync(join(path, 'staged.txt'), 'staged\n');
            writeFileSync(join(path, 'has space.txt'), 'spaced\n');
            git(path, 'add', 'staged.txt', 'has space.txt');

            expect(await failure('update', 409)).toMatchObject({
                code: 'conflict',
                message: 'error: Your local changes to the following files would be overwritten by merge:',
                details: { overwrittenFiles: ['has space.txt', 'staged.txt'] },
            });
            expect(git(path, 'rev-parse', 'HEAD')).toBe(before);
            expect(git(path, 'show', ':staged.txt')).toBe('staged');
            expect(git(path, 'show', ':has space.txt')).toBe('spaced');
            expect(git(path, 'diff', '--cached', '--name-only').split('\n')).toEqual(['has space.txt', 'staged.txt']);
        });

        test('keeps the configured merge policy when a base update could fast-forward', async () => {
            const h = await start();
            const { path, origin } = repository();
            const { result } = await open(path, h);
            const other = neighbour(origin);

            git(path, 'switch', '-q', '-c', 'feature');
            git(path, 'config', 'merge.ff', 'false');
            const before = git(path, 'rev-parse', 'HEAD');
            const base = commitFile(other, 'base.txt');
            git(other, 'push', '-q');

            const updated = await result('update');

            expect(updated).toMatchObject({
                state: 'done',
                pulled: 1,
                updatedHead: { branch: 'feature', commit: git(path, 'rev-parse', 'HEAD') },
            });
            expect(git(path, 'log', '-1', '--format=%P')).toBe(`${before} ${base}`);
        });

        test('does not expose a new tip when the configured update still needs a merge commit', async () => {
            const h = await start();
            const { path, origin } = repository();
            const { result } = await open(path, h);
            const other = neighbour(origin);

            git(path, 'switch', '-q', '-c', 'feature');
            git(path, 'config', 'branch.feature.mergeOptions', '--no-commit');
            const before = commitFile(path, 'feature.txt');
            const base = commitFile(other, 'base.txt');
            git(other, 'push', '-q');

            expect(await result('update')).toEqual({ state: 'conflicts', action: 'update', conflicts: 0 });
            expect(git(path, 'rev-parse', 'HEAD')).toBe(before);
            expect(git(path, 'rev-parse', 'MERGE_HEAD')).toBe(base);
        });

        test('says what a hook refused of the merge commit, and leaves the merge open with its files staged', async () => {
            const h = await start();
            const { path, origin } = repository();
            const { failure, result } = await open(path, h);
            const other = neighbour(origin);

            git(path, 'switch', '-q', '-c', 'feature');
            commitFile(path, 'feature.txt');
            const base = commitFile(other, 'base.txt');
            git(other, 'push', '-q');
            hook(
                path,
                'commit-msg',
                'echo "[STARTED] Backing up original state..." >&2',
                'echo "✖   type may not be empty [type-empty]" >&2',
                'exit 1'
            );

            const refused = await failure('update', 409);

            expect(refused.message).toBe('✖   type may not be empty [type-empty]');
            expect(refused.details?.hint).toBe(
                'The merge is still open. Change its message and complete it, or abort the merge.'
            );
            expect(git(path, 'rev-parse', 'MERGE_HEAD')).toBe(base);
            expect(git(path, 'diff', '--cached', '--name-only')).toBe('base.txt');
            expect(await result('abort')).toEqual({ state: 'done', action: 'abort' });
        });

        test('refuses to update the branch that is the base, and moves nothing', async () => {
            const h = await start();
            const { path, origin } = repository();
            const { failure } = await open(path, h);
            const other = neighbour(origin);

            commitFile(other, 'base.txt');
            git(other, 'push', '-q');

            const before = git(path, 'rev-parse', 'HEAD');

            expect((await failure('update', 400)).message).toBe('Already on main');
            expect(git(path, 'rev-parse', 'HEAD')).toBe(before);
        });

        test('stops an update on a conflict, and abort is refused when nothing is merging', async () => {
            const h = await start();
            const { path, origin } = repository();
            const { failure, result } = await open(path, h);
            const other = neighbour(origin);

            git(path, 'switch', '-q', '-c', 'feature');
            commitFile(path, 'README.md', 'feature\n');
            commitFile(other, 'README.md', 'base\n');
            git(other, 'push', '-q');

            const before = git(path, 'rev-parse', 'HEAD');

            expect(await result('update')).toMatchObject({ state: 'conflicts', action: 'update', conflicts: 1 });
            expect(existsSync(join(path, '.git', 'MERGE_HEAD'))).toBe(true);
            expect(await result('abort')).toEqual({ state: 'done', action: 'abort' });
            expect(git(path, 'rev-parse', 'HEAD')).toBe(before);
            expect((await failure('abort', 400)).message).toBe('No merge to abort');
        });
    });

    describe('push', () => {
        test('sends the commits of a branch that has an upstream to it, and says the branch is level', async () => {
            const h = await start();
            const { path, origin } = repository();
            const { result } = await open(path, h);
            const mine = commitFile(path, 'mine.txt');

            expect(await result('push')).toEqual({
                state: 'done',
                action: 'push',
                upstream: { name: 'origin/main', ahead: 0, behind: 0 },
            });
            expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(mine);
        });

        test('publishes a branch that has no upstream with `-u`, so it tracks origin afterwards', async () => {
            const h = await start();
            const { path, origin } = repository();
            const { result } = await open(path, h);

            git(path, 'switch', '-q', '-c', 'feature/new-menu');

            const mine = commitFile(path, 'menu.txt');

            expect(await result('push')).toEqual({
                state: 'done',
                action: 'push',
                published: true,
                upstream: { name: 'origin/feature/new-menu', ahead: 0, behind: 0 },
            });
            expect(git(origin, 'rev-parse', 'refs/heads/feature/new-menu')).toBe(mine);
            expect(git(path, 'config', 'branch.feature/new-menu.remote')).toBe('origin');
            expect(git(path, 'config', 'branch.feature/new-menu.merge')).toBe('refs/heads/feature/new-menu');

            // A second push is a plain one: it publishes nothing.
            commitFile(path, 'more.txt');
            expect(await result('push')).toEqual({
                state: 'done',
                action: 'push',
                upstream: { name: 'origin/feature/new-menu', ahead: 0, behind: 0 },
            });
        });

        test('publishes a branch whose upstream is set to a branch that origin does not have, as a new one', async () => {
            const h = await start();
            const { path, origin } = repository();
            const { result } = await open(path, h);

            git(path, 'switch', '-q', '-c', 'short-lived');
            git(path, 'config', 'branch.short-lived.remote', 'origin');
            git(path, 'config', 'branch.short-lived.merge', 'refs/heads/short-lived');

            const mine = commitFile(path, 'mine.txt');

            expect(await result('push')).toMatchObject({
                state: 'done',
                action: 'push',
                published: true,
                upstream: { name: 'origin/short-lived', ahead: 0, behind: 0 },
            });
            expect(git(origin, 'rev-parse', 'refs/heads/short-lived')).toBe(mine);
            // Now it is there: the next push is a plain one.
            expect(await result('push')).toEqual({
                state: 'done',
                action: 'push',
                upstream: { name: 'origin/short-lived', ahead: 0, behind: 0 },
            });
        });

        test("reports a push that origin rejects with git's own line, changes nothing and does not try again", async () => {
            const h = await start();
            const { path, origin } = repository();
            const { failure } = await open(path, h);
            const other = neighbour(origin);
            const theirs = commitFile(other, 'theirs.txt');

            git(other, 'push', '-q');
            commitFile(path, 'mine.txt');

            const error = await failure('push', 409);

            expect(error).toEqual({ code: 'conflict', message: '! [rejected] main -> main (fetch first)' });
            expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(theirs);
        });

        test('refuses a commit follow-up push when the branch or commit does not match', async () => {
            const h = await start();
            const { path, origin } = repository();
            const { failure, result } = await open(path, h);
            const original = git(origin, 'rev-parse', 'refs/heads/main');
            const committed = commitFile(path, 'mine.txt');

            git(path, 'switch', '-q', '-c', 'side');
            const side = commitFile(path, 'side.txt');

            const expectedHead = { branch: 'main', commit: committed };

            expect(await failure('push', 409, { expectedHead })).toMatchObject({
                message: 'The checkout switched from main to side',
            });
            expect(refsOf(origin)).not.toContain('refs/heads/side');

            git(path, 'switch', '-q', 'main');
            expect(await failure('push', 409, { expectedHead: { branch: 'main', commit: side } })).toMatchObject({
                message: 'main changed after the commit',
            });
            expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(original);
            expect(await result('push', { expectedHead })).toMatchObject({ action: 'push' });
            expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(committed);
        });

        test.each(['fetch URL', 'second push URL'])(
            'refuses publication when the %s names a different repository',
            async kind => {
                const h = await start();
                const { path, origin } = repository();
                const { failure } = await open(path, h);
                const original = git(origin, 'rev-parse', 'refs/heads/main');
                const commit = commitFile(path, 'mine.txt');
                if (kind === 'second push URL') {
                    git(path, 'remote', 'set-url', 'origin', 'https://github.com/acme/app.git');
                    git(path, 'config', '--add', 'remote.origin.pushurl', 'https://github.com/acme/app.git');
                    git(path, 'config', '--add', 'remote.origin.pushurl', origin);
                }
                const refusal = await failure('push', 409, {
                    expectedHead: { branch: 'main', commit },
                    expectedRepository: { host: 'github.com', owner: 'acme', name: 'app' },
                });
                expect(refusal).toMatchObject({
                    code: 'conflict',
                    message: 'The origin repository changed; refresh and try again',
                });
                expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(original);
            }
        );

        test('reports a failing pre-push hook by its own line', async () => {
            const h = await start();
            const { path, origin } = repository();
            const { failure } = await open(path, h);
            const before = git(origin, 'rev-parse', 'refs/heads/main');

            commitFile(path, 'mine.txt');
            hook(path, 'pre-push', 'echo "lint: 2 problems in mine.txt" >&2', 'exit 1');

            expect(await failure('push', 409)).toEqual({ code: 'conflict', message: 'lint: 2 problems in mine.txt' });
            expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(before);
        });

        test("reports a remote that refuses the update with the remote's own line", async () => {
            const h = await start();
            const { path, origin } = repository();
            const { failure } = await open(path, h);

            commitFile(path, 'mine.txt');
            hook(origin, 'pre-receive', 'echo "protected branch: use a pull request" >&2', 'exit 1');

            const error = await failure('push', 409);

            expect(error.code).toBe('conflict');
            expect(error.message).toBe('remote: protected branch: use a pull request');
        });

        test("sends the branch alone, to its own upstream: no tag, no other branch, no force, whatever the person's configuration says", async () => {
            const h = await start();
            const { path, origin } = repository();
            const { result } = await open(path, h);

            // What a person's configuration may say: tags with every push, every branch with a force.
            git(path, 'config', 'push.followTags', 'true');
            git(path, 'config', 'remote.origin.push', '+refs/heads/*:refs/heads/*');
            git(path, 'switch', '-q', '-c', 'side');
            commitFile(path, 'side.txt');
            git(path, 'switch', '-q', 'main');

            const mine = commitFile(path, 'mine.txt');

            git(path, 'tag', '-a', '-m', 'release', 'v1.0');

            expect(await result('push')).toMatchObject({ state: 'done', action: 'push' });
            expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(mine);
            expect(refsOf(origin)).not.toContain('refs/tags/v1.0');
            expect(refsOf(origin)).not.toContain('refs/heads/side');
        });

        test('works in a folder and against an origin whose paths have spaces and odd characters, with a branch named with non-ASCII letters and a hash', async () => {
            const h = await start();
            const origin = join(tempDir('git remote'), 'my origin (bare).git');

            mkdirSync(origin, { recursive: true });
            git(origin, 'init', '-q', '--bare', '-b', 'main');

            const path = makeRepo(tempDir('git remote'), 'my repo #1');

            identify(path);
            git(path, 'remote', 'add', 'origin', origin);
            git(path, 'push', '-q', '-u', 'origin', 'main');

            const { result } = await open(path, h);

            git(path, 'switch', '-q', '-c', 'feat/ünï-#7');

            const mine = commitFile(path, 'mine.txt');

            expect(await result('push')).toEqual({
                state: 'done',
                action: 'push',
                published: true,
                upstream: { name: 'origin/feat/ünï-#7', ahead: 0, behind: 0 },
            });
            expect(git(origin, 'rev-parse', 'refs/heads/feat/ünï-#7')).toBe(mine);
            expect(await result('fetch')).toMatchObject({ state: 'done', action: 'fetch' });
            expect(await result('pull')).toMatchObject({ state: 'done', action: 'pull', pulled: 0 });
        });

        test("is never forced, and goes to origin, whatever the person's configuration says: a `+` refspec, `pushRemote` and `remote.pushDefault` of another remote", async () => {
            const h = await start();
            const { path, origin } = repository();
            const { failure } = await open(path, h);
            const other = neighbour(origin);
            const theirs = commitFile(other, 'theirs.txt');
            const elsewhere = bare();

            git(other, 'push', '-q');
            commitFile(path, 'mine.txt');
            git(path, 'remote', 'add', 'elsewhere', elsewhere);
            git(path, 'config', 'remote.origin.push', '+refs/heads/main:refs/heads/main');
            git(path, 'config', 'push.default', 'matching');
            git(path, 'config', 'branch.main.pushRemote', 'elsewhere');
            git(path, 'config', 'remote.pushDefault', 'elsewhere');

            expect((await failure('push', 409)).message).toBe('! [rejected] main -> main (fetch first)');
            expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(theirs);
            expect(refsOf(elsewhere)).toBe('');
        });

        test('never sends a branch to the branch it tracks under another name: `git switch -c feat origin/main` is published as feat, and main on origin is left where it was', async () => {
            const h = await start();
            const { path, origin } = repository();
            const { result } = await open(path, h);
            const main = git(origin, 'rev-parse', 'refs/heads/main');

            // git's own default: a branch started from a remote-tracking branch tracks it.
            git(path, 'switch', '-q', '-c', 'feat', 'origin/main');
            expect(git(path, 'config', 'branch.feat.merge')).toBe('refs/heads/main');

            const mine = commitFile(path, 'mine.txt');

            // The upstream is `origin/main`, so the commit is 1 ahead of it: what a plain push to the upstream's ref would have sent to main (a fast-forward, with no pull request).
            expect(await result('push')).toEqual({
                state: 'done',
                action: 'push',
                published: true,
                upstream: { name: 'origin/feat', ahead: 0, behind: 0 },
            });
            expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(main);
            expect(git(origin, 'rev-parse', 'refs/heads/feat')).toBe(mine);
            // Published under its own name, it tracks that, and the next push is a plain one.
            expect(git(path, 'config', 'branch.feat.merge')).toBe('refs/heads/feat');
            commitFile(path, 'more.txt');
            expect(await result('push')).toEqual({
                state: 'done',
                action: 'push',
                upstream: { name: 'origin/feat', ahead: 0, behind: 0 },
            });
            expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(main);
        });

        test('publishes a branch that tracks another one under its own name whether that one is there or gone from origin, and a name that only begins like its own is another branch', async () => {
            const h = await start();
            const { path, origin } = repository();
            const { result } = await open(path, h);

            git(path, 'push', '-q', 'origin', 'main:refs/heads/shared');
            git(path, 'fetch', '-q', 'origin');
            git(path, 'switch', '-q', '-c', 'shared-2', '--track', 'origin/shared');

            const mine = commitFile(path, 'mine.txt');

            expect(await result('push')).toMatchObject({
                state: 'done',
                action: 'push',
                published: true,
                upstream: { name: 'origin/shared-2' },
            });
            expect(git(origin, 'rev-parse', 'refs/heads/shared-2')).toBe(mine);
            expect(git(origin, 'rev-parse', 'refs/heads/shared')).not.toBe(mine);

            // The branch it tracked is deleted from origin and pruned: it is another name that is gone, and the branch is still sent under its own.
            git(path, 'switch', '-q', '-c', 'orphan', 'origin/shared');
            git(path, 'push', '-q', 'origin', '--delete', 'shared');
            git(path, 'fetch', '-q', '--prune', 'origin');

            const orphan = commitFile(path, 'orphan.txt');

            expect(await result('push')).toMatchObject({
                state: 'done',
                action: 'push',
                published: true,
                upstream: { name: 'origin/orphan' },
            });
            expect(git(origin, 'rev-parse', 'refs/heads/orphan')).toBe(orphan);
            expect(refsOf(origin)).not.toContain('refs/heads/shared ');
        });

        test('refuses a detached HEAD, a branch with no commit, a repository with no origin and a folder that is no repository, and sends nothing', async () => {
            const h = await start();
            const { path, origin } = repository();
            const { failure } = await open(path, h);
            const before = refsOf(origin);

            git(path, 'switch', '-q', '--detach');
            commitFile(path, 'floating.txt');
            expect((await failure('push', 400)).message).toMatch(/HEAD is detached/);
            expect(refsOf(origin)).toBe(before);

            const fresh = tempDir('git-remote');

            git(fresh, 'init', '-q', '-b', 'main');
            git(fresh, 'remote', 'add', 'origin', origin);
            expect((await (await open(fresh, h)).failure('push', 400)).message).toBe('main has no commits yet');
            expect(refsOf(origin)).toBe(before);

            const lonely = makeRepo(tempDir('git-remote'));

            expect((await (await open(lonely, h)).failure('push', 400)).message).toBe('The repository has no origin');
            expect((await (await open(lonely, h)).failure('fetch', 400)).message).toBe('The repository has no origin');
            expect((await (await open(tempDir('git-remote'), h)).failure('fetch', 400)).message).toMatch(
                /not the root of a git repository/
            );
        });

        test('refuses a branch that tracks another remote, a local branch or something that is not a branch, and sends nothing', async () => {
            const h = await start();
            const { path, origin } = repository();
            const { failure } = await open(path, h);
            const elsewhere = bare();
            const before = refsOf(origin);

            git(path, 'remote', 'add', 'elsewhere', elsewhere);
            git(path, 'config', 'branch.main.remote', 'elsewhere');
            expect((await failure('push', 400)).message).toBe('main tracks elsewhere, and only origin is used');
            expect((await failure('pull', 400)).message).toBe('main tracks elsewhere, and only origin is used');

            // A remote that is an address names no credential in what is said.
            git(path, 'config', 'branch.main.remote', 'https://user:s3cret@example.invalid/acme/app.git');
            expect((await failure('push', 400)).message).toBe(
                'main tracks https://example.invalid/acme/app.git, and only origin is used'
            );

            git(path, 'config', 'branch.main.remote', '.');
            expect((await failure('push', 400)).message).toBe('main tracks a local branch, and only origin is used');

            git(path, 'config', 'branch.main.remote', 'origin');
            git(path, 'config', 'branch.main.merge', 'refs/tags/v1');
            expect((await failure('push', 400)).message).toBe(
                'main tracks refs/tags/v1, which is not a branch of origin'
            );
            expect(refsOf(origin)).toBe(before);
            expect(refsOf(elsewhere)).toBe('');
        });

        test('says what git said about the signing agent with a hint, and anything else without one', async () => {
            const h = await start();
            const { path } = repository();
            const { failure } = await open(path, h);
            const dir = tempDir('git-remote');
            const ssh = join(dir, 'ssh-stand-in');

            // What ssh says when the agent that holds the key refuses to sign (a cancelled fingerprint), and then what git adds.
            writeFileSync(
                ssh,
                [
                    '#!/bin/sh',
                    'echo \'sign_and_send_pubkey: signing failed for ED25519 "key" from agent: agent refused operation\' >&2',
                    "echo 'git@github.com: Permission denied (publickey).' >&2",
                    'exit 255',
                ].join('\n')
            );
            chmodSync(ssh, 0o755);
            git(path, 'remote', 'set-url', 'origin', 'git@example.invalid:acme/app.git');
            git(path, 'config', 'core.sshCommand', ssh);
            commitFile(path, 'mine.txt');

            const signing = await failure('push', 409);

            expect(signing.message).toBe(
                'sign_and_send_pubkey: signing failed for ED25519 "key" from agent: agent refused operation'
            );
            expect(signing.details).toEqual({ hint: "The signing agent couldn't be reached" });

            writeFileSync(
                ssh,
                ['#!/bin/sh', "echo 'git@github.com: Permission denied (publickey).' >&2", 'exit 255'].join('\n')
            );

            const denied = await failure('fetch', 409);

            expect(denied.message).toBe('git@github.com: Permission denied (publickey).');
            expect(denied.details).toBeUndefined();
        });

        test("publishes a chat's worktree on its own and leaves the checkout and its branch alone", async () => {
            const h = await start();
            const { path, origin } = repository();
            const tree = join(tempDir('git-remote'), 'chat-tree');

            git(path, 'worktree', 'add', '-q', '-b', 'chat-branch', tree);

            const mine = commitFile(tree, 'in-the-tree.txt');
            const { project } = h.ok('project.add', { folders: [path] });
            const folderId = project.folders[0].id as string;
            const workspaceId = (
                (await h.okAsync('chat.create', { projectId: project.id, workspace: { mode: 'existing', path: tree } }))
                    .chat.workspace as { id: string }
            ).id;
            const response = await h.fetch(`/v1/projects/${project.id}/git/push`, {
                method: 'POST',
                body: JSON.stringify({ folderId, workspaceId }),
            });

            expect(response.status).toBe(200);
            expect(await json<GitRemoteResult>(response)).toMatchObject({
                state: 'done',
                action: 'push',
                published: true,
            });
            expect(git(origin, 'rev-parse', 'refs/heads/chat-branch')).toBe(mine);
            expect(git(path, 'config', '--get', 'branch.chat-branch.remote')).toBe('origin');
            expect(refsOf(origin)).not.toContain('refs/heads/side');
        });
    });

    test('has the pull request of the branch asked of GitHub again after an action, whether it worked or not, so a push shows at once', async () => {
        class Watching extends PullRequests {
            forgotten: string[] = [];

            override async forget(place: Place): Promise<void> {
                this.forgotten.push(place.path);
                await super.forget(place);
            }
        }

        const pullRequests = new Watching({ github: new FakeGitHub().tokens });
        const h = await startHarness({}, { gitEnvironment: isolated(), pullRequests });

        harnesses.push(h);

        const { path, origin } = repository();
        const { result, failure } = await open(path, h);

        commitFile(path, 'mine.txt');
        await result('push');
        expect(pullRequests.forgotten).toHaveLength(1);

        const other = neighbour(origin);

        commitFile(other, 'theirs.txt');
        git(other, 'push', '-q');
        commitFile(path, 'more.txt');
        await failure('push', 409);
        expect(pullRequests.forgotten).toHaveLength(2);

        await result('fetch');
        await result('pull');
        expect(pullRequests.forgotten).toHaveLength(4);
        pullRequests.stop();
    });

    test('is behind the token, and says a project, a folder or a place that is none, and a body that is none', async () => {
        const h = await start();
        const { path } = repository();
        const { project, folderId, call } = await open(path, h);
        const url = `/v1/projects/${project.id}/git/push`;

        expect((await fetch(`${h.url}${url}`, { method: 'POST', body: JSON.stringify({ folderId }) })).status).toBe(
            401
        );
        expect(
            (
                await h.fetch('/v1/projects/prj_unknown/git/fetch', {
                    method: 'POST',
                    body: JSON.stringify({ folderId }),
                })
            ).status
        ).toBe(404);
        expect((await call('fetch', { folderId: 'fld_unknown' })).status).toBe(404);
        expect((await call('pull', { workspaceId: 'wks_unknown' })).status).toBe(404);
        expect((await h.fetch(url, { method: 'POST', body: JSON.stringify({}) })).status).toBe(400);
        expect((await h.fetch(url, { method: 'POST', body: 'not json' })).status).toBe(400);
        expect(
            (
                await h.fetch(`/v1/projects/${project.id}/git/force`, {
                    method: 'POST',
                    body: JSON.stringify({ folderId }),
                })
            ).status
        ).toBe(404);
    });
});

withScripts('GitRemote', () => {
    /** A place at a checkout that tracks a bare origin, and the actions of a daemon that was started. */
    async function remote(options: { timeoutMs?: number; environment?: WriteEnvironment } = {}) {
        const h = await start();
        const { path, origin } = repository();
        const place: Place = { folder: { id: 'fld_test', path }, path };

        return {
            h,
            path,
            origin,
            place,
            remote: new GitRemote({ store: h.store, environment: isolated(), ...options }),
        };
    }

    test('publishes only the checked commit when the source advances while the repository connection starts', async () => {
        const h = await start();
        const { path, origin } = repository();
        const place: Place = { folder: { id: 'fld_test', path }, path };
        git(path, 'remote', 'set-url', 'origin', 'git@github.com:acme/app.git');
        git(path, 'switch', '-qc', 'feature');
        const published = commitFile(path, 'published.txt');
        const ssh = join(tempDir('git-remote-ssh'), 'ssh');
        writeFileSync(ssh, `#!/bin/sh\nexec '${REAL_GIT}' receive-pack '${origin}'\n`, { mode: 0o755 });
        const action = new GitRemote({
            store: h.store,
            environment: isolated({ GIT_SSH_COMMAND: ssh, GIT_SSH_VARIANT: 'ssh' }),
            network: {
                run: async (_target, _kind, env, invoke) => {
                    commitFile(path, 'later.txt');
                    return invoke([], env, 'origin');
                },
            },
        });
        try {
            await action.push(
                place,
                { branch: 'feature', commit: published },
                { host: 'github.com', owner: 'acme', name: 'app' }
            );
            expect(git(origin, 'rev-parse', 'refs/heads/feature')).toBe(published);
            expect(git(path, 'rev-parse', 'HEAD')).not.toBe(published);
            expect(git(path, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('origin/feature');
        } finally {
            action.stop();
        }
    });

    test('refuses an update if its comparison changes before the merge', async () => {
        const { path, origin, place, remote: action } = await remote();
        git(path, 'switch', '-q', '-c', 'feature');
        const before = git(path, 'rev-parse', 'HEAD');
        const other = neighbour(origin);
        commitFile(other, 'new-base.txt');
        git(other, 'push', '-q');
        git(origin, 'update-ref', 'refs/heads/other', before);
        let reads = 0;
        await expect(
            action.update(place, async () => ({ base: ++reads === 1 ? 'origin/main' : 'origin/other' }))
        ).rejects.toMatchObject({ code: 'conflict' });
        expect(git(path, 'rev-parse', 'HEAD')).toBe(before);
        expect(existsSync(join(path, 'new-base.txt'))).toBe(false);
        action.stop();
    });

    test('stops a push that takes longer than its limit, as unavailable, and a daemon that stops ends one that is running', async () => {
        const { h, path, place, remote: slow } = await remote({ timeoutMs: 500 });

        commitFile(path, 'mine.txt');
        hook(path, 'pre-push', 'sleep 20');

        const started = Date.now();
        const error = await slow.push(place).catch((caught: unknown) => caught);

        expect(error).toBeInstanceOf(CommandError);
        expect(error).toMatchObject({ code: 'unavailable', message: 'The push did not finish in time' });
        expect(Date.now() - started).toBeLessThan(5000);
        expect(await locksLeft(path)).toEqual([]);

        const running = new GitRemote({ store: h.store, environment: isolated() });
        const pending = running.push(place).catch((caught: unknown) => caught);

        await Bun.sleep(400);
        running.stop();

        expect(await pending).toMatchObject({ code: 'unavailable', message: 'The daemon is stopping' });
        expect(await running.fetch(place).catch((caught: unknown) => caught)).toBeInstanceOf(Error);
    });

    test("never runs two of the place's writes together: a fetch and a pull, a commit and a push, one after the other", async () => {
        const dir = tempDir('git-remote');
        const bin = join(dir, 'bin');
        const log = join(dir, 'order.log');
        const real = REAL_GIT;

        mkdirSync(bin);
        // A `git` that says when each of its runs starts and ends, and takes a while, so a second run that was let in would show between the two.
        writeFileSync(
            join(bin, 'git'),
            [
                '#!/bin/sh',
                // One line per run: a commit's message has line breaks (its trailer), and a break inside a line would be read as a run of its own.
                `printf 'start %s\\n' "$(printf '%s' "$*" | tr '\\n' ' ')" >> '${log}'`,
                'sleep 0.3',
                `'${real}' "$@"`,
                'code=$?',
                `printf 'end %s\\n' "$(printf '%s' "$*" | tr '\\n' ' ')" >> '${log}'`,
                'exit $code',
            ].join('\n')
        );
        chmodSync(join(bin, 'git'), 0o755);

        const environment = isolated({ PATH: `${bin}:${process.env.PATH}` });
        const h = await start(environment);
        const { path, origin } = repository();
        const { project } = h.ok('project.add', { folders: [path] });
        const folderId = project.folders[0].id as string;
        const post = (action: string, body: Record<string, unknown> = {}) =>
            h.fetch(`/v1/projects/${project.id}/git/${action}`, {
                method: 'POST',
                body: JSON.stringify({ folderId, ...body }),
            });
        const other = neighbour(origin);

        commitFile(other, 'theirs.txt');
        git(other, 'push', '-q');
        writeFileSync(join(path, 'a.txt'), 'a\n');

        const responses = await Promise.all([
            post('fetch'),
            post('pull'),
            post('commit', { paths: ['a.txt'], message: 'Add a' }),
            post('push'),
        ]);

        expect(responses.map(response => response.status)).toEqual([200, 200, 200, 200]);

        const runs = readFileSync(log, 'utf8').trim().split('\n');

        // A fetch, a pull's fetch and merge, a commit's add and commit, and a push: each run that was started ended before the next began.
        expect(runs.length).toBeGreaterThanOrEqual(10);
        runs.forEach((line, index) => expect(line.startsWith(index % 2 === 0 ? 'start ' : 'end ')).toBe(true));
    });

    test('runs git with the arguments it says: nothing forced, no hook skipped, no tag, no pruning, and a refspec for the branch alone', async () => {
        const dir = tempDir('git-remote');
        const bin = join(dir, 'bin');
        const log = join(dir, 'argv.log');
        const real = REAL_GIT;

        mkdirSync(bin);
        writeFileSync(join(bin, 'git'), ['#!/bin/sh', `echo "$@" >> '${log}'`, `exec '${real}' "$@"`].join('\n'));
        chmodSync(join(bin, 'git'), 0o755);

        const {
            path,
            origin,
            place,
            remote: recorded,
        } = await remote({ environment: isolated({ PATH: `${bin}:${process.env.PATH}` }) });
        const other = neighbour(origin);

        commitFile(other, 'theirs.txt');
        git(other, 'push', '-q');
        await recorded.fetch(place);
        await recorded.pull(place);
        commitFile(path, 'mine.txt');
        await recorded.push(place);
        git(path, 'switch', '-q', '-c', 'feature');
        await recorded.push(place);
        // A branch made from another one tracks it, and is still sent under its own name, never to the one it tracks.
        git(path, 'switch', '-q', '-c', 'side', 'origin/main');
        commitFile(path, 'side.txt');
        await recorded.push(place);

        const runs = readFileSync(log, 'utf8').trim().split('\n');

        expect(runs).toContain('fetch --no-recurse-submodules origin');
        expect(runs).toContain('merge --no-edit --no-squash @{upstream}');
        expect(runs).toContain('push --no-follow-tags --no-recurse-submodules origin refs/heads/main:refs/heads/main');
        // A branch that was never published is sent as a full ref too, never as `HEAD`, which is whatever is checked out when git runs.
        expect(runs).toContain(
            'push --no-follow-tags --no-recurse-submodules -u origin refs/heads/feature:refs/heads/feature'
        );
        expect(runs).toContain(
            'push --no-follow-tags --no-recurse-submodules -u origin refs/heads/side:refs/heads/side'
        );
        expect(runs.filter(run => run.startsWith('push ') && run.includes('refs/heads/side')).join('\n')).not.toContain(
            ':refs/heads/main'
        );
        // The transport's reads of origin's addresses (`config --get-all`, `remote get-url --all`) change nothing.
        expect(
            runs.filter(run => !/^(?:config --get-all -- remote\.origin\.|remote get-url )/.test(run)).join('\n')
        ).not.toMatch(
            /--force|\s-f\s|--no-verify|--tags|--mirror|--all|--prune|\+refs|--delete|--rebase|reset|pull\b|\bHEAD\b/
        );
    });

    test('publishes the branch it judged, not the one that is checked out by the time git runs', async () => {
        const dir = tempDir('git-remote');
        const bin = join(dir, 'bin');
        const real = REAL_GIT;

        mkdirSync(bin);
        // A `git` that checks out another branch just before it pushes, as an agent working in the same place may.
        writeFileSync(
            join(bin, 'git'),
            ['#!/bin/sh', 'if [ "$1" = push ]; then', `  '${real}' switch -q side`, 'fi', `exec '${real}' "$@"`].join(
                '\n'
            )
        );
        chmodSync(join(bin, 'git'), 0o755);

        const {
            path,
            origin,
            place,
            remote: publishing,
        } = await remote({ environment: isolated({ PATH: `${bin}:${process.env.PATH}` }) });

        git(path, 'switch', '-q', '-c', 'side');
        commitFile(path, 'side.txt');
        git(path, 'switch', '-q', '-c', 'feature');

        const feature = commitFile(path, 'feature.txt');

        await publishing.push(place);

        expect(git(origin, 'rev-parse', 'refs/heads/feature')).toBe(feature);
        expect(refsOf(origin)).not.toContain('refs/heads/side');
        expect(git(path, 'config', 'branch.feature.merge')).toBe('refs/heads/feature');
    });

    test('lets two worktrees of one repository fetch and push at once, each on its own line, with nothing corrupted or left locked', async () => {
        const { path, origin, place, remote: actions } = await remote();
        const trees = ['b', 'c'].map(name => {
            const tree = join(tempDir('git-remote'), `tree-${name}`);

            git(path, 'worktree', 'add', '-q', '-b', `wt-${name}`, tree);

            return { name: `wt-${name}`, place: { folder: place.folder, path: tree } satisfies Place };
        });

        for (let round = 0; round < 4; round++) {
            for (const tree of trees) commitFile(tree.place.path, `${tree.name}-${round}.txt`);

            // The first round publishes both branches, the next ones push them: a fetch of the checkout and of a worktree run between.
            const results = await Promise.all([
                actions.fetch(place),
                actions.push(trees[0]!.place),
                actions.push(trees[1]!.place),
                actions.fetch(trees[0]!.place),
            ]);

            expect(results.map(result => result.state)).toEqual(['done', 'done', 'done', 'done']);
        }

        for (const tree of trees)
            expect(git(origin, 'rev-parse', `refs/heads/${tree.name}`)).toBe(git(tree.place.path, 'rev-parse', 'HEAD'));

        expect(await locksLeft(path)).toEqual([]);
        expect(git(path, 'fsck', '--no-progress')).not.toMatch(/error|missing/i);
    });

    test('leaves no lock file when a fetch that waits for the network is stopped at its limit', async () => {
        const { path, place, remote: slow } = await remote({ timeoutMs: 400 });
        const ssh = join(tempDir('git-remote'), 'ssh-that-waits');

        // What ssh does while a fingerprint is waited for, or a network does not answer.
        writeFileSync(ssh, ['#!/bin/sh', 'sleep 20'].join('\n'));
        chmodSync(ssh, 0o755);
        git(path, 'remote', 'set-url', 'origin', 'git@example.invalid:acme/app.git');
        git(path, 'config', 'core.sshCommand', ssh);

        const started = Date.now();

        expect(await slow.fetch(place).catch((caught: unknown) => caught)).toMatchObject({
            code: 'unavailable',
            message: 'The fetch did not finish in time',
        });
        expect(Date.now() - started).toBeLessThan(5000);
        expect(await locksLeft(path)).toEqual([]);
        // What git was running when it was stopped is gone, not left waiting.
        expect(Bun.spawnSync(['pgrep', '-f', ssh]).exitCode).not.toBe(0);
    });

    test("gives the place's writes the environment of the daemon: no prompt for a password, and the signing agent that was found", async () => {
        const dir = tempDir('git-remote');
        const bin = join(dir, 'bin');
        const seen = join(dir, 'env.log');
        const real = REAL_GIT;

        mkdirSync(bin);
        writeFileSync(
            join(bin, 'git'),
            [
                '#!/bin/sh',
                `echo "$GIT_TERMINAL_PROMPT $SSH_AUTH_SOCK $LANGUAGE" >> '${seen}'`,
                `exec '${real}' "$@"`,
            ].join('\n')
        );
        chmodSync(join(bin, 'git'), 0o755);

        const sshBin = join(dir, 'ssh-bin');

        mkdirSync(sshBin);
        writeFileSync(
            join(sshBin, 'ssh'),
            ['#!/bin/sh', 'echo "identityagent /tmp/clowdy-test/secretive.sock"'].join('\n')
        );
        chmodSync(join(sshBin, 'ssh'), 0o755);

        const environment = isolated({
            PATH: `${bin}:${sshBin}:${process.env.PATH}`,
            SSH_AUTH_SOCK: '/var/run/com.apple.launchd.abc/Listeners',
        });
        const { path, place, remote: asked } = await remote({ environment });

        // `ssh -G` is asked for a host: a path as origin has none, so the login shell is asked, which stands in for no agent here, and the inherited socket stays.
        await asked.fetch(place);
        expect(readFileSync(seen, 'utf8').trim().split('\n')[0]).toBe('0 /var/run/com.apple.launchd.abc/Listeners C');

        git(path, 'remote', 'set-url', 'origin', 'git@github.com:acme/app.git');
        git(path, 'config', 'core.sshCommand', 'false');
        await asked.fetch(place).catch(() => undefined);
        expect(readFileSync(seen, 'utf8').trim().split('\n').at(-1)).toBe('0 /tmp/clowdy-test/secretive.sock C');
    });

    test('serializes update with destination sync on the same repository without comparison base conflicts', async () => {
        const { path, origin } = repository();
        const mainCommit = git(path, 'rev-parse', 'refs/heads/main');
        const treeA = join(tempDir('git-remote'), 'tree-a');
        const treeB = join(tempDir('git-remote'), 'tree-b');
        git(path, 'worktree', 'add', '-q', '-b', 'topic-a', treeA);
        git(path, 'worktree', 'add', '-q', '-b', 'topic-b', treeB);
        const commitA = commitFile(treeA, 'a.txt');
        commitFile(treeB, 'b.txt');

        // Merge topic-a into main so main has a commit to sync to origin.
        git(path, 'merge', '--ff-only', commitA);
        const hold = join(tempDir('git-remote'), 'hold-push');
        const entered = `${hold}.entered`;
        writeFileSync(hold, '');
        hook(path, 'pre-push', `touch "${entered}"; while test -f "${hold}"; do sleep 0.01; done`);

        const h = await start();
        const { project } = h.ok('project.add', { folders: [path, treeB] });
        const folderId = project.folders[1].id;

        // Start destination sync on main (slow pre-push hook) and immediately start update on treeB.
        const syncPromise = h.fetch(`/v1/projects/${project.id}/git/sync`, {
            method: 'POST',
            body: JSON.stringify({ folderId, branch: 'main', commit: commitA, destination: true }),
        });
        await waitFor(() => existsSync(entered), 'pre-push hook');

        const updatePromise = h.fetch(`/v1/projects/${project.id}/git/update`, {
            method: 'POST',
            body: JSON.stringify({ folderId, syncBase: true }),
        });

        // Release sync push; update must wait on the repo lock and finish cleanly against commitA.
        rmSync(hold);
        const [syncRes, updateRes] = await Promise.all([syncPromise, updatePromise]);
        expect(syncRes.status).toBe(200);
        expect(updateRes.status).toBe(200);
        expect(git(origin, 'rev-parse', 'refs/heads/main')).toBe(commitA);
        expect(await updateRes.json()).toMatchObject({ state: 'done', action: 'update', pulled: 1 });
        expect(mainCommit).not.toBe(commitA);
    });
});
