import { gitAnswer, gitRead } from '../domain/git';
import { anyChatsWorkingIn } from '../domain/places';
import { assertWorkspaceAvailable, exclusive, workspacePreparationInProgress } from '../domain/workspaces';
import { inheritedEnv } from '../process/env';
import { LEFTOVER_GRACE_MS, runProgram } from '../process/run';
import { writeLine } from './commit';
import { checkoutOf, countChanges, workingTreeRoot } from './state';
import { operationUnderWay, switchRepositoryKey } from './switch';

import type { Place } from '../domain/places';
import type { Store } from '../store';
import type { WriteEnvironment } from './writeEnv';

/** A fast-forward checks files out and may run a `post-merge` hook, so it gets as long as the other local writes. */
const ADVANCE_TIMEOUT_MS = 120_000;

const MAX_PRINTED_CHARS = 64 * 1024;

/**
 * What came of a fast-forward:
 * - `advanced`: the branch is at the commit now, with the files of its checkout when it has one;
 * - `unchanged`: it was there already;
 * - `not_behind`: there is no such branch, or it has commits the target lacks;
 * - `dirty`, `operation`, `busy`: its checkout has uncommitted changes, a merge or a rebase under way, or a chat working in it;
 * - `skipped`: anything else, such as a checkout the caller may not use, a git that refused, or one that did not answer.
 */
export type FastForwardResult = 'advanced' | 'unchanged' | 'not_behind' | 'dirty' | 'busy' | 'operation' | 'skipped';

export interface FastForwardOutcome {
    status: FastForwardResult;
    /** The checkout that has the branch, when one does: with `advanced`, its files moved too. */
    checkedOutPath?: string;
}

export interface FastForwardOptions {
    store: Store;
    /** Any checkout of the repository. */
    cwd: string;
    /** The local branch, without `refs/heads/`. */
    branch: string;
    /** The full hash of a commit the repository has. */
    commit: string;
    /** Ends the wait for the locks. A merge that has started is left to finish, so a stop never leaves a checkout half updated. */
    signal?: AbortSignal;
    environment?: WriteEnvironment;
    timeoutMs?: number;
    /** Whether whoever asked may have the files of this checkout moved. */
    mayUse?: (path: string) => boolean;
    /** The caller holds the repository's lock already. Then a checked-out branch is `skipped`, since its checkout's lock has to be taken before the repository's. */
    alreadyLockedRepo?: boolean;
}

/** Why the branch has nothing to fast-forward to, or nothing when it is strictly behind the commit. */
async function settled(cwd: string, branch: string, commit: string): Promise<'unchanged' | 'not_behind' | undefined> {
    const local = await gitAnswer(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]);

    if (!local) return 'not_behind';
    if (local === commit) return 'unchanged';

    return (await gitRead(cwd, ['merge-base', '--is-ancestor', local, commit])).ok ? undefined : 'not_behind';
}

/**
 * Fast-forwards a local branch to a commit when nothing can be lost by it: the branch is strictly behind, and it is checked out nowhere, or in a clean checkout where no git operation
 * is under way and no chat of any project works. Best effort: it never throws, and whatever stands in the way leaves the branch and its checkout as they are.
 *
 * Locks are taken in the order of every other write, the checkout's line and then the repository's. The caller must hold neither (see `alreadyLockedRepo`).
 */
export async function tryFastForwardLocalBranch(options: FastForwardOptions): Promise<FastForwardOutcome> {
    const { store, cwd, branch, commit, signal, environment, mayUse, alreadyLockedRepo } = options;
    let checkedOutPath: string | undefined;

    const run = (path: string, args: string[], env: Record<string, string>) =>
        runProgram('git', args, {
            cwd: path,
            env,
            timeoutMs: options.timeoutMs ?? ADVANCE_TIMEOUT_MS,
            maxChars: MAX_PRINTED_CHARS,
            stopSignal: 'SIGTERM',
            leftoverGraceMs: LEFTOVER_GRACE_MS,
        });
    const envOf = async (path: string) =>
        environment
            ? await environment.of(path)
            : { ...inheritedEnv(), GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LANGUAGE: 'C' };

    const moveRef = async (): Promise<FastForwardResult> => {
        const env = await envOf(cwd);

        if (await checkoutOf(cwd, branch)) return 'skipped';

        const done = await settled(cwd, branch, commit);

        if (done) return done;
        if (signal?.aborted) return 'skipped';

        // No `+` and no `--update-head-ok`: git itself refuses a rewind and a branch that is checked out.
        const moved = await run(
            cwd,
            [
                'fetch',
                '--no-recurse-submodules',
                '--no-tags',
                '--no-prune',
                '--no-prune-tags',
                '--no-write-fetch-head',
                '.',
                `${commit}:refs/heads/${branch}`,
            ],
            env
        );

        return moved.code === 0 ? 'advanced' : 'skipped';
    };

    const moveCheckout = async (path: string, repo: string): Promise<FastForwardResult> => {
        const env = await envOf(path);

        if (!(await workingTreeRoot(path)) || (await switchRepositoryKey(path)) !== repo) return 'skipped';
        if ((await gitAnswer(path, ['symbolic-ref', '--quiet', 'HEAD'])) !== `refs/heads/${branch}`) return 'skipped';

        const done = await settled(path, branch, commit);

        if (done) return done;
        if ((await operationUnderWay(path)) !== undefined) return 'operation';
        if ((await countChanges(path)) !== 0) return 'dirty';

        // Last, with nothing awaited before git starts: a message may start a run at any moment.
        if (signal?.aborted) return 'skipped';
        assertWorkspaceAvailable(store, path);
        if (workspacePreparationInProgress(store, path) || anyChatsWorkingIn(store, path) > 0) return 'busy';

        // `--no-squash` and `--no-overwrite-ignore`: the branch's own merge options must not leave the files moved without the branch, and an ignored file (`.env`) is not replaced.
        const merged = await run(
            path,
            ['merge', '--ff-only', '--no-autostash', '--no-squash', '--no-overwrite-ignore', '--', commit],
            env
        );

        return merged.code === 0 ? 'advanced' : 'skipped';
    };

    try {
        const done = await settled(cwd, branch, commit);

        if (done) return { status: done };

        const repo = await switchRepositoryKey(cwd);
        const path = await checkoutOf(cwd, branch);

        if (path === undefined)
            return { status: alreadyLockedRepo ? await moveRef() : await exclusive(store, repo, signal, moveRef) };

        checkedOutPath = path;

        if (alreadyLockedRepo || (mayUse && !mayUse(path))) return { status: 'skipped', checkedOutPath };

        const status = await exclusive(store, writeLine({ path } as Place), signal, () =>
            exclusive(store, repo, signal, () => moveCheckout(path, repo))
        );

        return { status, checkedOutPath };
    } catch {
        return { status: 'skipped', ...(checkedOutPath !== undefined && { checkedOutPath }) };
    }
}
