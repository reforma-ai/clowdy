import { randomUUID } from 'node:crypto';

import { actingMember } from '../actor';
import { gitAnswer, gitLine, gitRead } from '../domain/git';
import { anyChatsWorkingIn, mayAdvanceCheckout } from '../domain/places';
import { assertWorkspaceAvailable, exclusive, REF_RACE, workspacePreparationInProgress } from '../domain/workspaces';
import { CommandError, conflict, invalid, unavailable } from '../errors';
import { disconnectedTransport, isStandIn } from '../github/gitTransport';
import { LEFTOVER_GRACE_MS, runProgram } from '../process/run';
import { tryFastForwardLocalBranch } from './advanceBranch';
import { prepareSshEnv } from './cloneEngine';
import { isHookProblem, isHookProgress, printedLines, shownLine, writeLine } from './commit';
import { missingIdentity } from './commitIdentity';
import { isGitHubComRemote, parseRemote, sameGitRepository } from './githubRemote';
import { rememberFetch } from './lastFetch';
import { protectIgnoredFiles } from './mergeFiles';
import { pushBranchOf, rememberPushed } from './pushBranch';
import { checkoutOf, defaultBranchOf, workingTreeRoot } from './state';
import { commitAt, mergeBaseOf, parseStatus } from './status';
import { operationUnderWay, switchRepositoryKey } from './switch';
import { namesSigningKey, SIGNING_HINT, WriteEnvironment } from './writeEnv';

import type {
    GitErrorDetails,
    GitHubRepo,
    GitPushRequest,
    GitRemoteAction,
    GitRemoteResult,
    GitSyncProgress,
    GitSyncResult,
    GitSyncTarget,
    GitUpstream,
} from '@clowdy/protocol';
import type { Place } from '../domain/places';
import type { GitNetwork, GitNetworkKind } from '../github/gitTransport';
import type { GitLabHosts } from '../gitlab/hosts';
import type { RunOptions, RunResult } from '../process/run';
import type { Store } from '../store';
import type { GitWritesOptions } from './commit';
import type { BaseOptions } from './status';

/**
 * A push or a fetch over SSH may wait for the person's fingerprint (a key held by Secretive asks for Touch ID), or for a network that is slow to answer, so each git run gets about two
 * minutes; past it git is asked to stop and the action is `unavailable`. A pull is a fetch and a local merge, each with its own two minutes.
 */
const REMOTE_TIMEOUT_MS = 120_000;

/** The most of what git prints that is kept for diagnostics. */
const MAX_PRINTED_CHARS = 256 * 1024;

/** The only remote the app moves commits to and from. */
const ORIGIN = 'origin';

/** Where a branch's own ref is: `refs/heads/<branch>`. */
const HEADS = 'refs/heads/';

/** Whether what a branch tracks is the branch of its own name: the only upstream the app pulls from and pushes to. */
const ownName = (branch: string, tracking: { merge: string }): boolean => tracking.merge === `${HEADS}${branch}`;

/** The branch of `origin` that a branch goes to: its own name, but for the worktree of a pull request (`standOnCheckout`). */
const destinationOf = async (path: string, branch: string): Promise<string> =>
    (await pushBranchOf(path, branch)) ?? branch;

/** Keeps a fetch to `origin`: git also fetches a submodule from its own remote when the commit of it that the superproject points at has moved, which is another remote and another failure. */
const NO_SUBMODULES = ['--no-recurse-submodules'];

/** What a failed run is said to have been unable to do, when git itself said nothing. */
const FAILURE: Record<GitRemoteAction, string> = {
    fetch: `fetch from ${ORIGIN}`,
    pull: `take what is on ${ORIGIN}`,
    push: `push to ${ORIGIN}`,
    update: 'update from the base',
    abort: 'abort the merge',
};

/** Whether a push stopped because Git LFS, which sends its files from the `pre-push` hook, had no sign-in: the App's credential is gone by then, and is not for hooks. */
const isLfsSignIn = (stderr: string): boolean =>
    /\blfs\b/i.test(stderr) &&
    /authenti|authoriz|credential|could not read (?:username|password)|\b40[13]\b|access denied/i.test(stderr);

const LFS_UNAVAILABLE =
    'Git LFS could not sign in to send its files: the Clowdy GitHub App is used for the commits only. Push from a checkout that signs in to GitHub itself';

type BaseWarning = NonNullable<Extract<GitRemoteResult, { state: 'done' }>['baseWarning']>;

const stripSingleSentencePeriod = (text: string): string =>
    text.endsWith('.') && !text.slice(0, -1).includes('. ') ? text.slice(0, -1) : text;

/** What the person is told beside the hook's line when a hook refused to commit a merge: the merge is still there, with its files staged. */
const MERGE_OPEN_HINT = 'The merge is still open. Change its message and complete it, or abort the merge.';

/**
 * What git says around the line that matters, and says in every failure: the summary after the cause of a failed push, the second line of a failed connection, and the page a fetch
 * and a push name their remote on. These are never the line shown while a more particular one is there. So are the lines that say nothing of a cause: a `warning:`, a `remote:` with
 * nothing after it, and the remote's own progress (`remote: Resolving deltas: 100% ...`), which a remote may print before the line that says why it refused.
 */
const SUMMARY_LINE =
    /^(?:To |From |error: failed to push some refs|fatal: Could not read from remote repository|fatal: the remote end hung up unexpectedly|Please make sure you have the correct access rights|and the repository exists|hint:|warning:|remote:\s*$|remote: (?:Resolving deltas|Counting objects|Enumerating objects|Compressing objects|Total ))/i;

/**
 * The line git writes for a ref it would not send, which says why in its own parentheses: `! [rejected] main -> main (fetch first)`. A ref that the remote declined
 * (`! [remote rejected]`) is not this: the remote said why in its own `remote:` lines before it, which are the better line.
 */
const REJECTED_REF = /^!\s*\[rejected\]/i;

/**
 * What git says first that is the cause: the line that names the signing key, else the refused ref, else the first problem a hook marked (`✖`), else the first line that is not a summary and not a hook's progress
 * (a hook's line, ssh's, a remote's `remote:` line), else the first that is not a summary, else git's own first `fatal:` or `error:`.
 */
export function remoteFailureLine(stderr: string, stdout: string, fallback: string): string {
    const printed = printedLines(stderr);
    const line =
        printed.find(namesSigningKey) ??
        printed.find(candidate => REJECTED_REF.test(candidate))?.replace(/\s+/g, ' ') ??
        printed.find(isHookProblem) ??
        printed.find(candidate => !SUMMARY_LINE.test(candidate) && !isHookProgress(candidate)) ??
        printed.find(candidate => !SUMMARY_LINE.test(candidate)) ??
        printed.find(candidate => /^(?:fatal|error):/i.test(candidate)) ??
        printedLines(stdout)[0] ??
        fallback;

    return shownLine(line);
}

const STAGED_MERGE_OVERWRITE_HEADER = 'error: Your local changes to the following files would be overwritten by merge:';

const MERGE_OVERWRITE_HEADER =
    /^error: (?:Your local changes to the following files would be overwritten by (?:merge|checkout)|The following untracked working tree files would be (?:overwritten|removed) by (?:merge|checkout)|Updating the following directories would lose untracked files in them):$/;

/**
 * `merge-ort` refuses a dirty index with one two-space-indented line of space-joined paths under the overwrite header,
 * unlike `unpack-trees`, which puts one path per tab-indented line.
 */
function spaceJoinedMergeOverwrite(stderr: string): string | undefined {
    let header = false;

    for (const line of stderr.split(/\r?\n/)) {
        if (header) {
            if (line.startsWith('  ') && line.length > 2) return line.slice(2);
            header = false;
        }
        if (line === STAGED_MERGE_OVERWRITE_HEADER) header = true;
    }

    return undefined;
}

/** Read exact staged paths when `merge-ort` printed its space-joined list, so paths containing spaces stay intact. */
export async function stagedOverwriteFiles(cwd: string, stderr: string): Promise<readonly string[] | undefined> {
    if (spaceJoinedMergeOverwrite(stderr) === undefined) return undefined;

    const staged = await gitRead(
        cwd,
        ['diff', '--cached', '--name-only', '-z', '--no-ext-diff', '--ignore-submodules=none', '--'],
        { parsed: true }
    );

    if (!staged.ok) return undefined;
    return staged.stdout.split('\0').filter(Boolean);
}

/** Git lists the paths on tab-indented lines (`unpack-trees`) or on one two-space-indented line (`merge-ort` dirty index). */
function mergeOverwriteFailure(
    stderr: string,
    stagedFiles?: readonly string[]
): { message: string; files: string[] } | undefined {
    const files: string[] = [];
    let header: string | undefined;
    let message: string | undefined;

    for (const line of stderr.split(/\r?\n/)) {
        if (header && line.startsWith('\t')) {
            message ??= header;
            files.push(line.slice(1));
        } else {
            header = MERGE_OVERWRITE_HEADER.test(line) ? line : undefined;
        }
    }

    if (message !== undefined) return { message, files };

    const joined = spaceJoinedMergeOverwrite(stderr);
    if (joined === undefined) return undefined;

    const resolved =
        stagedFiles && stagedFiles.length > 0 && stagedFiles.join(' ') === joined
            ? [...stagedFiles]
            : joined.split(' ').filter(Boolean);

    return resolved.length > 0 ? { message: STAGED_MERGE_OVERWRITE_HEADER, files: resolved } : undefined;
}

/** Run the user's git with the write environment and give it a chance to clean locks after a timeout. `watch` is what a caller that follows the run (a clone's progress) adds. */
export function runGitWrite(
    cwd: string,
    args: string[],
    env: Record<string, string>,
    signal: AbortSignal,
    timeoutMs = REMOTE_TIMEOUT_MS,
    watch: Pick<RunOptions, 'onStderr' | 'untilGone'> = {}
): Promise<RunResult> {
    return runProgram('git', args, {
        env,
        cwd,
        timeoutMs,
        maxChars: MAX_PRINTED_CHARS,
        signal,
        stopSignal: 'SIGTERM',
        leftoverGraceMs: LEFTOVER_GRACE_MS,
        ...watch,
    });
}

/** Report the cause of a failed write and reset the cached signing agent when necessary. */
export function checkGitWrite(
    run: RunResult,
    environment: WriteEnvironment,
    action: string,
    failure: string,
    hint?: string,
    stagedFiles?: readonly string[]
): void {
    if (run.error === 'stopped') throw unavailable('The daemon is stopping');

    if (run.timedOut) throw unavailable(`The ${action} did not finish in time`);

    if (run.error !== undefined) throw unavailable('git is not installed or not on PATH');

    if (run.code === 0) return;

    // A filename in an overwrite error may contain words that look like a signing failure.
    // Pull and update also run `git merge`, so parse overwrite paths regardless of the caller's action label.
    const overwrite = mergeOverwriteFailure(run.stderr, stagedFiles);
    if (overwrite)
        throw conflict(overwrite.message, {
            ...(hint !== undefined && { hint }),
            overwrittenFiles: overwrite.files,
        } satisfies GitErrorDetails);

    const nobody = missingIdentity(run.stderr);
    if (nobody) throw nobody;

    const line = remoteFailureLine(run.stderr, run.stdout, `git could not ${failure}`);

    if (namesSigningKey(`${run.stderr}\n${run.stdout}`)) {
        environment.forgetAgent();

        throw conflict(line, { hint: SIGNING_HINT } satisfies GitErrorDetails);
    }

    throw conflict(line, hint === undefined ? undefined : ({ hint } satisfies GitErrorDetails));
}

/** Whether whoever asked may have work done in another checkout of the repository, which a request reaches by naming its branch (`mayUseCheckout`). */
export type CheckoutGuard = (path: string) => boolean;

/** The refusal of a checkout that is not the caller's. It says nothing of where it is or whose. */
export const othersCheckout = (branch: string) =>
    conflict(`${branch} is checked out in a worktree you can't use`, undefined, {
        key: 'daemon_git_others_checkout',
        values: { branch },
    });

/** Where the place's HEAD is, as far as the actions need to know it, and where the branch is set to go. */
interface Head {
    /** The branch checked out; absent on a detached HEAD. */
    branch?: string;
    /** The branch has a commit. */
    born: boolean;
    /** The remote and the branch the branch tracks, as `branch.<name>.remote` and `.merge` say; absent when it tracks nothing. */
    tracking?: { remote: string; merge: string };
}

/**
 * What the daemon does between a person's branch and their `origin`: fetch, pull and push (which is also how a branch is published). The three run the person's own `git`
 * in the place, no shell, with their configuration and the write environment (`WriteEnvironment`: no prompt for a password, the signing agent's socket), on the place's one line
 * of writes (`writeLine`), so a commit and a push never overlap; nothing here runs on its own. **Only `origin` counts**, and nothing is ever forced:
 *
 * - fetch is `git fetch --no-recurse-submodules origin`: the submodules' own remotes are not asked (git does that by itself for a submodule whose commit moved, and a failure there ends the
 *   fetch with an error though `origin` was fetched);
 * - pull fetches, then takes what the upstream has with `git merge --no-edit --no-squash @{upstream}`, for a branch whose upstream is the branch of its own name (`invalid` for one that tracks another): a fast-forward when the branch has nothing of its own, a merge commit when it has (`merged`), and `conflicts` when the merge stops on conflicts (the merge has started). No rebase, no reset. It merges itself, and does not call `git pull`, so the network is asked once;
 * - update fetches, then merges the place's base the same way (`git merge --no-edit --no-squash <base ref>`), refused when HEAD is that base branch;
 * - abort is `git merge --abort`, and only while a merge is in progress;
 * - push is `git push origin refs/heads/<branch>:refs/heads/<branch>` for a branch whose upstream is `origin/<branch>`, the branch of its own name, and `git push -u origin
 *   refs/heads/<branch>:refs/heads/<branch>` (publish) for any other: one that tracks nothing, one whose upstream is gone from origin and one that tracks a branch of another name
 *   (`git switch -c feat origin/main`), which is sent under its own name and never to the branch it tracks, so a push cannot update `main` from `feat`. The branch is spelled as a full ref, never `HEAD`, so a branch that an agent or the person switched to while the push waited is not sent in its place, and a tag of its name
 *   is not meant. The refspec is given on the command line, so what the person's configuration says (`push.default`, `remote.origin.push`, a `+` in it) cannot widen it, and `--no-follow-tags`
 *   and `--no-recurse-submodules` keep a tag and a submodule from going with it. Never `--force`, never `--no-verify`.
 *
 * A place that is not a repository, a repository with no `origin`, a detached HEAD, a branch with no commit (pull and push), a branch that tracks another remote and, for a pull, a branch that tracks a branch of another name are `invalid`. A
 * refusal by git is `conflict` with the line that says why (`remoteFailureLine`) and, for a signing or agent failure, the hint of `writeEnv`; a run that does not end in time and the daemon stopping are `unavailable`.
 */
export class GitRemote {
    readonly environment: WriteEnvironment;
    /** How git reaches a remote: what else fetches for the person (a new worktree's base) goes the same way. */
    readonly network: GitNetwork;
    readonly #store: Store;
    readonly #timeoutMs: number;
    readonly #gitLabHosts?: Pick<GitLabHosts, 'holds'>;
    readonly #stopper = new AbortController();

    constructor({
        store,
        environment = new WriteEnvironment(),
        timeoutMs = REMOTE_TIMEOUT_MS,
        network = disconnectedTransport(),
        gitLabHosts,
    }: GitWritesOptions & { network?: GitNetwork; gitLabHosts?: Pick<GitLabHosts, 'holds'> }) {
        this.#store = store;
        this.environment = environment;
        this.#timeoutMs = timeoutMs;
        this.network = network;
        this.#gitLabHosts = gitLabHosts;
    }

    /** Ends the git that is running, and refuses new actions. */
    stop(): void {
        this.#stopper.abort();
    }

    /** `POST .../git/fetch`: `git fetch --no-recurse-submodules origin`. */
    fetch(place: Place): Promise<GitRemoteResult> {
        return this.#alone(place, async () => {
            await this.#inspect(place);
            await this.#runRemote(place, 'fetch', 'read', ['fetch', ...NO_SUBMODULES, ORIGIN]);
            await rememberFetch(place.path);

            const upstream = await this.#upstream(place);

            return { state: 'done', action: 'fetch', ...(upstream && { upstream }) };
        });
    }

    /** `POST .../git/pull`: fetches `origin` and merges the upstream (`--no-edit`, a fast-forward when it can). A merge that stops on conflicts is `conflicts`, not an error. */
    pull(place: Place): Promise<GitRemoteResult> {
        return this.#alone(place, async () => {
            const { branch, tracking } = await this.#branchOf(place, 'pull');

            if (!tracking) throw invalid(`${branch} has no upstream to pull from, publish it first`);

            if (!ownName(await destinationOf(place.path, branch), tracking))
                throw invalid(
                    `${branch} tracks ${ORIGIN}/${tracking.merge.slice(HEADS.length)}, not a branch of its own, publish it first`
                );

            await this.#runRemote(place, 'pull', 'read', ['fetch', ...NO_SUBMODULES, ORIGIN]);
            await rememberFetch(place.path);

            const underway = await this.#conflictCount(place);

            if (underway !== undefined) return { state: 'conflicts', action: 'pull', conflicts: underway };

            const apart = await this.#apart(place);

            if (!apart) throw invalid(`${tracking.merge.replace(/^refs\/heads\//, '')} is no longer on origin`);

            if (apart.behind > 0) {
                const stopped = await this.#merge(place, 'pull', '@{upstream}', ['--no-squash']);

                if (stopped) return { state: 'conflicts', action: 'pull', conflicts: stopped.conflicts };

                // A repository can leave a clean merge unfinished with --no-commit.
                const unfinished = await this.#conflictCount(place);
                if (unfinished !== undefined) return { state: 'conflicts', action: 'pull', conflicts: unfinished };
            }

            const upstream = await this.#upstream(place);

            return {
                state: 'done',
                action: 'pull',
                pulled: apart.behind,
                ...(apart.behind > 0 && apart.ahead > 0 && { merged: true as const }),
                ...(upstream && { upstream }),
            };
        });
    }

    /**
     * `POST .../git/update`: fetches `origin` and merges the place's base into the branch. Already being that branch is `invalid`. With `syncBase` the local base is brought up to origin
     * too: a diverged base that merges cleanly with `origin` is merged and pushed first before updating this branch, falling back to merging the local base with `baseWarning` when syncing
     * the base is blocked; a strictly-behind checked-out base is moved last once this place's locks are released, reporting `baseWarning` if it cannot be fast-forwarded.
     */
    async update(
        place: Place,
        baseOptions: () => Promise<BaseOptions> = async () => ({}),
        syncBase = false
    ): Promise<GitRemoteResult> {
        const member = actingMember();
        let outcome = await this.#updateOnce(place, baseOptions, syncBase, true);

        if ('diverged' in outcome) {
            const { branch, local, remote } = outcome.diverged;
            let fallbackWarning: BaseWarning | undefined;
            try {
                await this.#reconcileDivergedBase(place, branch, local, remote, member);
            } catch (error) {
                if (this.#stopper.signal.aborted) throw error;
                fallbackWarning = this.#reconcileBaseWarning(branch, error);
            }
            outcome = await this.#updateOnce(place, baseOptions, syncBase, false, fallbackWarning);
        }

        const { result, checkedOutBase } = outcome;
        if (result.state !== 'done' || !checkedOutBase) return result;

        const { status } = await tryFastForwardLocalBranch({
            store: this.#store,
            cwd: place.path,
            ...checkedOutBase,
            signal: this.#stopper.signal,
            environment: this.environment,
            timeoutMs: this.#timeoutMs,
            mayUse: path => mayAdvanceCheckout(this.#store, place.folder.path, path, member),
        });

        if (status !== 'advanced' && status !== 'unchanged') return result;

        const { baseWarning: _, ...settled } = result;

        return settled;
    }

    async #updateOnce(
        place: Place,
        baseOptions: () => Promise<BaseOptions>,
        syncBase: boolean,
        allowReconcile: true
    ): Promise<
        | { diverged: { branch: string; local: string; remote: string } }
        | { result: GitRemoteResult; checkedOutBase?: { branch: string; commit: string } }
    >;
    async #updateOnce(
        place: Place,
        baseOptions: () => Promise<BaseOptions>,
        syncBase: boolean,
        allowReconcile: false,
        fallbackWarning?: BaseWarning
    ): Promise<{ result: GitRemoteResult; checkedOutBase?: { branch: string; commit: string } }>;
    async #updateOnce(
        place: Place,
        baseOptions: () => Promise<BaseOptions>,
        syncBase: boolean,
        allowReconcile: boolean,
        fallbackWarning?: BaseWarning
    ): Promise<
        | { diverged: { branch: string; local: string; remote: string } }
        | { result: GitRemoteResult; checkedOutBase?: { branch: string; commit: string } }
    > {
        let checkedOutBase: { branch: string; commit: string } | undefined;
        let diverged: { branch: string; local: string; remote: string } | undefined;
        const result = await this.#alone<GitRemoteResult | undefined>(place, async () => {
            const { branch, born } = await this.#inspect(place);

            if (branch === undefined) throw invalid('HEAD is detached, switch to a branch to update');

            if (!born) throw invalid(`${branch} has no commits yet`);

            const repo = await switchRepositoryKey(place.path);
            return exclusive(this.#store, repo, this.#stopper.signal, async () => {
                const before = await this.#syncHead(place, repo, branch);
                await this.#runRemote(place, 'update', 'read', ['fetch', ...NO_SUBMODULES, ORIGIN]);
                await rememberFetch(place.path);
                await this.#syncHead(place, repo, branch, before);

                const underway = await this.#conflictCount(place);

                if (underway !== undefined) return { state: 'conflicts', action: 'update', conflicts: underway };

                let localOnly: string | undefined;
                const resolveBase = async () => mergeBaseOf(place, { ...(await baseOptions()), syncBase, localOnly });
                let base = await resolveBase();

                if (base.state === 'no_base') throw invalid('There is no branch to update from');

                if (base.state === 'no_merge_base') throw invalid(`${branch} shares no history with ${base.name}`);

                if (base.state !== 'ready') throw invalid(`${branch} has no commits yet`);

                const baseBranch = base.name.startsWith(`${ORIGIN}/`) ? base.name.slice(ORIGIN.length + 1) : base.name;

                if (branch === baseBranch || branch === base.name) throw invalid(`Already on ${branch}`);

                const sync =
                    syncBase || base.name.startsWith(`${ORIGIN}/`)
                        ? await this.#advanceUpdateBase(
                              place,
                              baseBranch,
                              base.commit,
                              syncBase,
                              allowReconcile,
                              fallbackWarning
                          )
                        : undefined;
                if (sync && typeof sync === 'object' && 'diverged' in sync) {
                    diverged = sync.diverged;
                    return undefined;
                }
                if (sync === 'local') {
                    localOnly = baseBranch;
                    base = await resolveBase();
                    if (base.state !== 'ready' || base.name !== baseBranch)
                        throw conflict(`${baseBranch} changed while updating; try again`);
                }
                const baseWarning = sync === 'local' ? undefined : sync;
                if (baseWarning?.reason === 'checked_out') checkedOutBase = { branch: baseBranch, commit: base.commit };

                const counts = await gitAnswer(place.path, [
                    'rev-list',
                    '--left-right',
                    '--count',
                    `${base.commit}...${before}`,
                ]);
                const [behind, ahead] = (counts ?? '').split(/\s+/).map(Number);

                if (
                    counts === undefined ||
                    behind === undefined ||
                    ahead === undefined ||
                    Number.isNaN(behind) ||
                    Number.isNaN(ahead)
                )
                    throw unavailable('git did not answer');

                let updatedHead: { branch: string; commit: string } | undefined;
                if (behind > 0) {
                    const env = await this.environment.of(place.path);
                    await this.#syncHead(place, repo, branch, before);
                    const latestBase = await resolveBase();
                    if (
                        latestBase.state !== 'ready' ||
                        latestBase.name !== base.name ||
                        latestBase.commit !== base.commit
                    )
                        throw conflict('The comparison base changed; refresh and try again');
                    const stopped = await this.#merge(
                        place,
                        'update',
                        base.commit,
                        ['--no-squash', '-m', `Merge branch '${base.name.replace(/^origin\//, '')}' into ${branch}`],
                        env
                    );

                    if (stopped) return { state: 'conflicts', action: 'update', conflicts: stopped.conflicts };

                    // A repository can leave a clean merge unfinished with --no-commit.
                    const unfinished = await this.#conflictCount(place);
                    if (unfinished !== undefined)
                        return { state: 'conflicts', action: 'update', conflicts: unfinished };

                    const commit = await this.#syncHead(place, repo, branch);
                    if (commit !== before) {
                        await this.#checkMergedTip(place, branch, commit, [before, base.commit]);
                        updatedHead = { branch, commit };
                    }
                }

                const upstream = await this.#upstream(place);

                return {
                    state: 'done',
                    action: 'update',
                    pulled: updatedHead ? behind : 0,
                    ...(updatedHead && ahead > 0 && { merged: true as const }),
                    ...(updatedHead && { updatedHead }),
                    ...(baseWarning && { baseWarning }),
                    ...(upstream && { upstream }),
                };
            });
        });

        if (diverged) return { diverged };
        if (!result) throw unavailable('git did not answer');

        return { result, checkedOutBase };
    }

    /** Check the remote base; fall back to an existing local branch on deletion. Only advance an unchecked-out base when sync is enabled. */
    async #advanceUpdateBase(
        place: Place,
        branch: string,
        selected: string,
        syncBase: boolean,
        allowReconcile: boolean,
        fallbackWarning?: BaseWarning
    ): Promise<BaseWarning | 'local' | { diverged: { branch: string; local: string; remote: string } } | undefined> {
        const localRef = `${HEADS}${branch}`;
        const remoteRef = `refs/remotes/${ORIGIN}/${branch}`;
        const [local, remote] = await Promise.all([commitAt(place.path, localRef), commitAt(place.path, remoteRef)]);
        // A plain fetch keeps deleted tracking refs. Verify the actual remote before treating one as current.
        const advertised = await this.#remoteGit(place, 'read', [
            'ls-remote',
            '--exit-code',
            '--refs',
            ORIGIN,
            localRef,
        ]);
        if (advertised.code === 2 && !advertised.timedOut && advertised.error === undefined) {
            if (local) return 'local';
            throw conflict(`${ORIGIN}/${branch} no longer exists`);
        }
        this.#check(advertised, 'fetch');
        const [tip, ref] = advertised.stdout.trim().split(/\s+/);
        if (ref !== localRef || !remote || tip !== remote)
            throw conflict(`${ORIGIN}/${branch} changed while updating; try again`);
        if (!syncBase) return undefined;
        if (!local || local === remote) {
            if (selected !== remote) throw conflict(`${ORIGIN}/${branch} changed while updating; try again`);
            return undefined;
        }
        const counts = await this.#apart(place, `${local}...${remote}`);
        if (!counts) throw unavailable("Couldn't compare the base with origin");
        if (counts.ahead && counts.behind) {
            if (selected !== local) throw conflict(`${branch} changed while updating; try again`);
            if (!allowReconcile)
                return fallbackWarning?.branch === branch ? fallbackWarning : { branch, reason: 'unavailable' };
            return { diverged: { branch, local, remote } };
        }
        if (counts.ahead) {
            // The local base already contains origin. Keep it intact and merge the selected tip without publishing.
            if (selected !== local) throw conflict(`${branch} changed while updating; try again`);
            return fallbackWarning?.branch === branch ? fallbackWarning : undefined;
        }
        if (selected !== remote) throw conflict(`${ORIGIN}/${branch} changed while updating; try again`);
        const { status, checkedOutPath } = await tryFastForwardLocalBranch({
            store: this.#store,
            cwd: place.path,
            branch,
            commit: remote,
            signal: this.#stopper.signal,
            environment: this.environment,
            timeoutMs: this.#timeoutMs,
            alreadyLockedRepo: true,
        });
        if (checkedOutPath) return { branch, reason: 'checked_out' };
        return status === 'advanced' || status === 'unchanged' ? undefined : { branch, reason: 'unavailable' };
    }

    /** Turn a blocked diverged-base sync into a non-blocking `baseWarning` so the current branch can still merge local base commits. */
    #reconcileBaseWarning(branch: string, error: unknown): BaseWarning {
        if (!(error instanceof CommandError)) return { branch, reason: 'unavailable' };

        const details = error.details as GitErrorDetails | undefined;
        const message = stripSingleSentencePeriod(error.message.trim());
        const stayedLocalPrefix = `Merged ${ORIGIN}/${branch} into local ${branch}`;
        let detail: string;

        if (details?.hint?.startsWith(stayedLocalPrefix)) {
            const hint = stripSingleSentencePeriod(details.hint.trim());
            detail = message ? `${hint}: ${message}` : hint;
        } else if (details?.overwrittenFiles && details.overwrittenFiles.length > 0) {
            const shown = details.overwrittenFiles.slice(0, 3).join(', ');
            const more = details.overwrittenFiles.length > 3 ? ` and ${details.overwrittenFiles.length - 3} more` : '';
            detail = `Couldn't sync ${branch}: local changes to ${shown}${more} would be overwritten`;
        } else if (message.startsWith(`Couldn't sync ${branch}`)) {
            detail = message;
        } else if (message) {
            detail = `Couldn't sync ${branch}: ${message}`;
        } else {
            return { branch, reason: 'unavailable' };
        }

        return { branch, reason: 'unavailable', detail };
    }

    /**
     * Reconcile a diverged base branch with `origin` before updating from it (when base sync is enabled): merge `origin/<branch>` into `<branch>` and push it.
     * For a checked-out base, this runs under its own checkout lock (before the repo lock), refuses staged changes, active chats, operations in progress, or ignored-file collisions,
     * pre-checks conflicts with `merge-tree`, and lets git preserve unrelated unstaged or untracked files while refusing any overlap.
     * For an unchecked-out base, a clean `merge-tree` + `commit-tree` (no working tree, so working-tree hooks do not run) moves the ref with `git fetch .` (which git refuses if the branch
     * is mid-rebase in any worktree) before pushing. If the push fails in either path, the local base is restored to its prior commit so nothing is left half-synced.
     */
    async #reconcileDivergedBase(
        place: Place,
        branch: string,
        local: string,
        remote: string,
        member: ReturnType<typeof actingMember>
    ): Promise<void> {
        const localRef = `${HEADS}${branch}`;
        const remoteRef = `refs/remotes/${ORIGIN}/${branch}`;
        const repo = await switchRepositoryKey(place.path);
        const basePath = await checkoutOf(place.path, branch);

        const checkTracking = async (cwd: string) => {
            const [trackingRemote, trackingMerge] = await Promise.all([
                gitAnswer(cwd, ['config', '--get', `branch.${branch}.remote`]),
                gitAnswer(cwd, ['config', '--get', `branch.${branch}.merge`]),
            ]);
            if (trackingRemote !== undefined && trackingRemote !== ORIGIN)
                throw conflict(
                    `${branch} tracks ${trackingRemote === '.' ? 'a local branch' : shownLine(trackingRemote)}, not ${ORIGIN}`
                );
            if (trackingMerge !== undefined && trackingMerge !== localRef)
                throw conflict(`${branch} tracks ${shownLine(trackingMerge)}, not ${ORIGIN}/${branch}`);
        };

        const checkMergeTree = async (cwd: string, env: Record<string, string>, hint: string): Promise<string> => {
            const check = await runGitWrite(
                cwd,
                ['merge-tree', '--write-tree', local, remote],
                env,
                this.#stopper.signal,
                this.#timeoutMs
            );
            if (check.code === 1 && !check.timedOut && check.error === undefined)
                throw conflict(`${branch} and ${ORIGIN}/${branch} have conflicts`, {
                    hint,
                } satisfies GitErrorDetails);
            checkGitWrite(check, this.environment, 'merge conflict check', 'check for merge conflicts');
            return check.stdout.trim();
        };

        const withLocalMergeHint = (error: unknown): never => {
            if (error instanceof CommandError)
                throw new CommandError(error.code, error.message, {
                    ...((error.details as GitErrorDetails | undefined) ?? {}),
                    hint: `Merged ${ORIGIN}/${branch} into local ${branch}, but pushing failed and the merge stayed local`,
                } satisfies GitErrorDetails);
            throw error;
        };

        if (basePath === undefined) {
            await exclusive(this.#store, repo, this.#stopper.signal, async () => {
                if ((await checkoutOf(place.path, branch)) !== undefined)
                    throw conflict(`${branch} changed while updating; try again`);

                const [localNow, remoteNow] = await Promise.all([
                    commitAt(place.path, localRef),
                    commitAt(place.path, remoteRef),
                ]);
                if (localNow !== local || remoteNow !== remote)
                    throw conflict(`${branch} changed while updating; try again`);

                await checkTracking(place.path);

                const env = await this.environment.of(place.path);
                const tree = await checkMergeTree(
                    place.path,
                    env,
                    `Check out ${branch}, sync it, and resolve the conflicts first`
                );

                const gpgSign = await runGitWrite(
                    place.path,
                    ['config', '--type=bool', '--get', 'commit.gpgsign'],
                    env,
                    this.#stopper.signal,
                    5000
                );
                const sign = gpgSign.code === 0 && gpgSign.stdout.trim() === 'true';
                const committed = await runGitWrite(
                    place.path,
                    [
                        'commit-tree',
                        tree,
                        '-p',
                        local,
                        '-p',
                        remote,
                        ...(sign ? ['-S'] : []),
                        '-m',
                        `Merge ${ORIGIN}/${branch}`,
                    ],
                    env,
                    this.#stopper.signal,
                    this.#timeoutMs
                );
                checkGitWrite(committed, this.environment, 'commit', `merge ${ORIGIN}/${branch} into ${branch}`);
                const tip = committed.stdout.trim();
                if (!tip) throw unavailable("Couldn't create the merge commit");

                // Use `fetch .` (without `+` or `--update-head-ok`) so git refuses if the branch is checked out or mid-rebase in any worktree.
                const moved = await runGitWrite(
                    place.path,
                    [
                        'fetch',
                        ...NO_SUBMODULES,
                        '--no-tags',
                        '--no-prune',
                        '--no-prune-tags',
                        '--no-write-fetch-head',
                        '.',
                        `${tip}:${localRef}`,
                    ],
                    env,
                    this.#stopper.signal,
                    this.#timeoutMs
                );
                if (
                    moved.code !== 0 &&
                    !moved.timedOut &&
                    moved.error === undefined &&
                    /refusing to fetch into branch|checked out at|used by worktree/i.test(moved.stderr)
                )
                    throw conflict(`Couldn't sync ${branch}: it's checked out or being rebased in another worktree`);
                checkGitWrite(moved, this.environment, 'update', `update ${branch}`);

                try {
                    await this.#runRemote(place, 'push', 'write', [
                        'push',
                        '--no-follow-tags',
                        '--no-recurse-submodules',
                        ORIGIN,
                        `${tip}:${localRef}`,
                    ]);
                } catch (error) {
                    const rolled = await runGitWrite(
                        place.path,
                        ['update-ref', localRef, local, tip],
                        env,
                        this.#stopper.signal,
                        this.#timeoutMs
                    ).catch(() => undefined);
                    if (!rolled || rolled.code !== 0) withLocalMergeHint(error);
                    throw error;
                }
            });
            return;
        }

        if (basePath === place.path) throw conflict(`${branch} changed while updating; try again`);
        if (!mayAdvanceCheckout(this.#store, place.folder.path, basePath, member)) throw othersCheckout(branch);

        const basePlace: Place = { folder: place.folder, path: basePath };
        const checkIdle = () => {
            assertWorkspaceAvailable(this.#store, basePath);
            if (workspacePreparationInProgress(this.#store, basePath) || anyChatsWorkingIn(this.#store, basePath) > 0)
                throw conflict(`Couldn't sync ${branch}: a chat is working in its checkout`);
        };

        await this.#alone(basePlace, async () => {
            if ((await checkoutOf(place.path, branch)) !== basePath)
                throw conflict(`${branch} changed while updating; try again`);
            if (!mayAdvanceCheckout(this.#store, place.folder.path, basePath, member)) throw othersCheckout(branch);

            await exclusive(this.#store, repo, this.#stopper.signal, async () => {
                await this.#syncHead(basePlace, repo, branch, local);
                const [localNow, remoteNow] = await Promise.all([
                    commitAt(basePath, localRef),
                    commitAt(basePath, remoteRef),
                ]);
                if (localNow !== local || remoteNow !== remote)
                    throw conflict(`${branch} changed while updating; try again`);

                await checkTracking(basePath);

                const operation = await operationUnderWay(basePath);
                if (operation !== undefined) throw conflict(`${operation} is in progress in ${branch}`);

                await this.#checkSyncIndex(basePlace, branch);
                checkIdle();

                const env = await this.environment.of(basePath);
                const mergedTree = await checkMergeTree(
                    basePath,
                    env,
                    `Sync ${branch} and resolve the conflicts first`
                );
                await protectIgnoredFiles(basePath, local, mergedTree, branch, `${ORIGIN}/${branch}`);

                // Re-verify HEAD first, then run the idle check synchronously right before spawning git so a newly started chat is never disturbed.
                await this.#syncHead(basePlace, repo, branch, local);
                checkIdle();

                const merged = await runGitWrite(
                    basePath,
                    [
                        'merge',
                        '--no-edit',
                        '--no-autostash',
                        '--no-overwrite-ignore',
                        '--no-squash',
                        '--commit',
                        '--ff',
                        '-m',
                        `Merge ${ORIGIN}/${branch}`,
                        '--',
                        remote,
                    ],
                    env,
                    this.#stopper.signal,
                    this.#timeoutMs
                );
                if (merged.code !== 0) {
                    const open = await this.#conflictCount(basePlace);
                    if (open !== undefined) {
                        await runGitWrite(basePath, ['merge', '--abort'], env, this.#stopper.signal, this.#timeoutMs);
                        if (open > 0)
                            throw conflict(`${branch} and ${ORIGIN}/${branch} have conflicts`, {
                                hint: `Sync ${branch} and resolve the conflicts first`,
                            } satisfies GitErrorDetails);
                    }
                    checkGitWrite(
                        merged,
                        this.environment,
                        'pull',
                        `merge ${ORIGIN}/${branch} into ${branch}`,
                        `Sync ${branch} in its checkout first`,
                        await stagedOverwriteFiles(basePath, merged.stderr)
                    );
                }

                const tip = await this.#syncHead(basePlace, repo, branch);
                await this.#checkMergedTip(basePlace, branch, tip, [local, remote]);

                try {
                    await this.#runRemote(basePlace, 'push', 'write', [
                        'push',
                        '--no-follow-tags',
                        '--no-recurse-submodules',
                        ORIGIN,
                        `${tip}:${localRef}`,
                    ]);
                } catch (error) {
                    let rolledBack = false;
                    try {
                        await this.#syncHead(basePlace, repo, branch, tip);
                        const reset = await runGitWrite(
                            basePath,
                            ['reset', '--keep', local],
                            env,
                            this.#stopper.signal,
                            this.#timeoutMs
                        );
                        rolledBack =
                            reset.code === 0 &&
                            (await gitAnswer(basePath, ['rev-parse', '--verify', '--quiet', 'HEAD'])) === local;
                    } catch {
                        rolledBack = false;
                    }
                    if (!rolledBack) withLocalMergeHint(error);
                    throw error;
                }
            });
        });
    }

    /** `POST .../git/abort`: `git merge --abort`, and only while a merge is in progress. */
    abort(place: Place): Promise<GitRemoteResult> {
        return this.#alone(place, async () => {
            if (!(await workingTreeRoot(place.path))) throw invalid('The folder is not the root of a git repository');

            if ((await this.#conflictCount(place)) === undefined) throw invalid('No merge to abort');

            await this.#run(place, 'abort', ['merge', '--abort']);

            return { state: 'done', action: 'abort' };
        });
    }

    /** `POST .../git/push`: the branch to its upstream, or published to `origin` with an upstream when it has none. */
    push(
        place: Place,
        expectedHead?: GitPushRequest['expectedHead'],
        expectedRepository?: GitHubRepo
    ): Promise<GitRemoteResult> {
        return this.#alone(place, () => this.#push(place, expectedHead, expectedRepository));
    }

    /**
     * `push` for a caller that already holds the place's line of writes (`writeLine`), which a second `push` would wait on for ever: publishing a new repository adds `origin` and sends
     * the branch in one go on that line, so nothing else writes in between. The push is the same one, with the same refusals and errors; whoever calls this has taken the line.
     */
    pushOnLine(place: Place): Promise<GitRemoteResult> {
        return this.#push(place);
    }

    async #push(
        place: Place,
        expectedHead?: GitPushRequest['expectedHead'],
        expectedRepository?: GitHubRepo
    ): Promise<GitRemoteResult> {
        if (expectedRepository && !expectedHead) throw invalid('Choose a source commit before publishing');
        const { branch, tracking } = await this.#branchOf(place, 'push');

        if (expectedHead && branch !== expectedHead.branch)
            throw conflict(`The checkout switched from ${expectedHead.branch} to ${branch}`);

        const own = `${HEADS}${branch}`;
        // A branch is sent only to the branch of its own name. What it tracks is its own only under that name: a branch made from another one (`git switch -c feat origin/main` tracks `origin/main`)
        // would be sent to `main` itself, which git's own `push.default=simple` refuses and a refspec to the upstream's ref would not. Such a branch, and one that tracks nothing or whose
        // upstream is gone from origin, is published under its own name instead, with `-u`, so its upstream is the new branch. The source is spelled as a full ref (never `HEAD`, which is
        // whatever is checked out when git runs, not the branch that was judged), so a tag of the branch's name is not meant, and git names the ref as the branch in what it says of a refusal.
        // The worktree of a pull request is marked as such, and goes to the branch of that.
        const destination = await destinationOf(place.path, branch);
        const isMarked = destination !== branch;
        const published =
            isMarked ||
            (tracking !== undefined &&
                ownName(destination, tracking) &&
                (await gitAnswer(place.path, ['rev-parse', '--verify', '--quiet', '@{upstream}'])) !== undefined);

        if (
            expectedHead &&
            (await gitAnswer(place.path, ['rev-parse', '--verify', '--quiet', own])) !== expectedHead.commit
        )
            throw conflict(`${branch} changed after the commit`);

        const pinned = expectedRepository && expectedHead?.commit;
        await this.#runRemote(
            place,
            'push',
            'write',
            [
                'push',
                '--no-follow-tags',
                '--no-recurse-submodules',
                ...(published || pinned ? [] : ['-u']),
                ORIGIN,
                `${pinned || own}:${HEADS}${destination}`,
            ],
            expectedRepository
        );
        if (pinned && !published) await this.#setSyncUpstream(place, branch, own);
        if (isMarked) await rememberPushed(place.path, own);

        const upstream = await this.#upstream(place);

        return {
            state: 'done',
            action: 'push',
            ...(!published && { published: true as const }),
            ...(upstream && { upstream }),
        };
    }

    /** Sync holds the same checkout's write lock from the first read through the final push. The default branch is advanced after it, under the locks of its own checkout. */
    async sync(
        source: Place,
        target: GitSyncTarget,
        progress: (step: GitSyncProgress) => void,
        finished: (place: Place) => Promise<void>,
        mayUse: CheckoutGuard = () => true
    ): Promise<GitSyncResult> {
        if (!(await workingTreeRoot(source.path))) throw invalid('The folder is not the root of a git repository');

        const { branch, destination } = target;
        const repo = await switchRepositoryKey(source.path);
        const path = destination ? await checkoutOf(source.path, branch) : source.path;

        if (path === undefined) throw conflict(`Check out ${branch} before syncing it`);

        const guard = () => {
            if (path !== source.path && !mayUse(path)) throw othersCheckout(branch);
        };
        guard();

        const place = path === source.path ? source : { folder: source.folder, path };

        try {
            const result = await this.#alone(place, async () => {
                if (destination && (await checkoutOf(source.path, branch)) !== path)
                    throw conflict(`The checkout of ${branch} changed. Try again`);
                // It may have become somebody else's while this waited.
                guard();
                if (!(await workingTreeRoot(place.path)) || (await switchRepositoryKey(place.path)) !== repo)
                    throw conflict(`The checkout of ${branch} moved`);

                return exclusive(this.#store, repo, this.#stopper.signal, () =>
                    this.#syncBranch(place, repo, target, progress)
                );
            });

            if (result.state === 'done') await this.#advanceDefaultBranch(place, branch, mayUse);

            return result;
        } finally {
            await finished(place);
        }
    }

    async #syncBranch(
        place: Place,
        repo: string,
        { branch, commit }: GitSyncTarget,
        progress: (step: GitSyncProgress) => void
    ): Promise<GitSyncResult> {
        const before = await this.#syncHead(place, repo, branch, commit);
        const { tracking } = await this.#branchOf(place, 'push');
        const paused = await this.#syncConflict(place, branch);
        if (paused) return paused;

        // A private ref keeps the fetched commit available through the merge and is never used by another fetch.
        const snapshot = `refs/clowdy/sync/${randomUUID()}`;
        try {
            progress({ phase: 'fetch' });
            const incoming = await this.#fetchSyncBranch(place, branch, snapshot);
            await this.#syncHead(place, repo, branch, before);
            let tip = before;
            let pulled = 0;

            if (incoming) {
                const apart = await this.#apart(place, `${before}...${incoming}`);
                if (!apart) throw unavailable("Couldn't compare the branch with origin");

                pulled = apart.behind;
                if (pulled > 0) {
                    // Prepare the Git environment before the final checks so it cannot delay the merge after they pass.
                    const env = await this.environment.of(place.path);
                    await this.#checkSyncIndex(place, branch);
                    const paused = await this.#syncConflict(place, branch);
                    if (paused) return paused;
                    await this.#syncHead(place, repo, branch, before);

                    progress({ phase: 'merge' });
                    const merged = await this.#merge(
                        place,
                        'pull',
                        incoming,
                        [
                            '--no-autostash',
                            '--no-overwrite-ignore',
                            '--no-squash',
                            '--commit',
                            apart.ahead > 0 ? '--ff' : '--ff-only',
                            '-m',
                            `Merge origin/${branch}`,
                        ],
                        env
                    );
                    if (merged) return { state: 'conflicts', branch, path: place.path, conflicts: merged.conflicts };

                    tip = await this.#syncHead(place, repo, branch);
                    await this.#checkMergedTip(place, branch, tip, [before, incoming]);
                }
            }

            const pauseBeforePush = await this.#syncConflict(place, branch);
            if (pauseBeforePush) return pauseBeforePush;
            await this.#syncHead(place, repo, branch, tip);

            const setUpstream = tracking === undefined || !ownName(branch, tracking);
            const pushed = setUpstream || tip !== incoming;

            if (pushed) {
                const ref = `${HEADS}${branch}`;
                progress({ phase: 'push', commit: tip });
                // Use the checked commit even on first publish. A local ref can advance before Git starts.
                await this.#runRemote(place, 'push', 'write', [
                    'push',
                    '--no-follow-tags',
                    '--no-recurse-submodules',
                    ORIGIN,
                    `${tip}:${ref}`,
                ]);
                if (setUpstream) await this.#setSyncUpstream(place, branch, ref);
            }

            return { state: 'done', branch, pulled, pushed };
        } finally {
            // Best effort even when shutdown stopped the fetch after it installed the ref.
            await gitRead(place.path, ['update-ref', '-d', snapshot]);
        }
    }

    /**
     * Brings the repository's default branch (`main`, as `origin/HEAD` and the branch list name it) up to what origin has, so a branch that was merged there does not leave the local
     * `main` behind. Only a fast-forward of a branch the person already has, checked out nowhere or in a clean checkout nothing works in (`tryFastForwardLocalBranch`); otherwise it stays
     * as it is. The branch that was just synced is the default one when it is `main` itself, and has been brought up to date. Best effort, after the sync has done its work and released
     * its locks: a refusal, a remote that does not answer or a timeout never fails the sync, and the branch is tried again at the next one.
     */
    async #advanceDefaultBranch(place: Place, synced: string, mayUse: CheckoutGuard): Promise<void> {
        const snapshot = `refs/clowdy/sync/${randomUUID()}`;

        try {
            const name = (await defaultBranchOf(place.path))?.replace(/^origin\//, '');

            if (!name || name === synced) return;

            // A branch the person has: Sync makes no branch of its own.
            if (!(await gitAnswer(place.path, ['rev-parse', '--verify', '--quiet', `${HEADS}${name}`]))) return;

            try {
                const commit = await this.#alone(place, () => this.#fetchSyncBranch(place, name, snapshot));

                if (!commit) return;

                await tryFastForwardLocalBranch({
                    store: this.#store,
                    cwd: place.path,
                    branch: name,
                    commit,
                    signal: this.#stopper.signal,
                    environment: this.environment,
                    timeoutMs: this.#timeoutMs,
                    mayUse,
                });
            } finally {
                await gitRead(place.path, ['update-ref', '-d', snapshot]);
            }
        } catch {
            // The sync is done; this is a courtesy that the next sync tries again.
        }
    }

    /** Git only applies push -u when the refspec names a local branch. Configure tracking after pushing the pinned commit. */
    async #setSyncUpstream(place: Place, branch: string, ref: string): Promise<void> {
        const write = async (key: string, value: string) => {
            const run = await this.#git(place, ['config', '--local', '--replace-all', '--', key, value]);
            checkGitWrite(run, this.environment, 'upstream setup', 'set the upstream');
        };

        try {
            await write(`branch.${branch}.remote`, ORIGIN);
            await write(`branch.${branch}.merge`, ref);
        } catch (error) {
            if (!(error instanceof CommandError)) throw error;

            throw new CommandError(error.code, `Pushed ${branch} to origin. Couldn't set its upstream`, {
                hint: error.message,
            } satisfies GitErrorDetails);
        }
    }

    /** A sync can leave unstaged edits in place, but a merge must never commit the user's existing index. */
    async #checkSyncIndex(place: Place, branch: string): Promise<void> {
        const staged = await gitRead(
            place.path,
            ['diff', '--cached', '--name-only', '-z', '--no-ext-diff', '--ignore-submodules=none', '--'],
            { parsed: true }
        );

        if (!staged.ok) throw unavailable("Couldn't read the staging area");
        if (staged.stdout.length > 0)
            throw conflict(`Commit or stash the staged changes in ${branch} before merging from origin`);
    }

    /** Verify both inputs to a merge are included before using its result for a push. */
    async #checkMergedTip(place: Place, branch: string, tip: string, inputs: readonly string[]): Promise<void> {
        const ancestors = await Promise.all(
            inputs.map(commit => gitRead(place.path, ['merge-base', '--is-ancestor', commit, tip]))
        );
        if (ancestors.some(result => !result.ok)) throw conflict(`The merge into ${branch} did not finish`);
    }

    async #syncHead(place: Place, repo: string, branch: string, expected?: string): Promise<string> {
        if (!(await workingTreeRoot(place.path)) || (await switchRepositoryKey(place.path)) !== repo)
            throw conflict(`The checkout of ${branch} moved`);

        const [checkedOut, tip] = await Promise.all([
            gitAnswer(place.path, ['symbolic-ref', '--quiet', 'HEAD']),
            gitAnswer(place.path, ['rev-parse', '--verify', '--quiet', 'HEAD']),
        ]);

        if (checkedOut !== `${HEADS}${branch}`) throw conflict(`The checkout is no longer on ${branch}`);
        if (!tip) throw invalid(`${branch} has no commits yet`);
        if (expected !== undefined && expected !== tip) throw conflict(`${branch} changed before it could sync`);

        return tip;
    }

    async #syncConflict(
        place: Place,
        branch: string
    ): Promise<Extract<GitSyncResult, { state: 'conflicts' }> | undefined> {
        const operation = await operationUnderWay(place.path);
        if (operation === undefined) return undefined;
        if (operation !== 'A merge') throw conflict(`${operation} is in progress in ${branch}`);

        return { state: 'conflicts', branch, path: place.path, conflicts: (await this.#conflictCount(place)) ?? 0 };
    }

    /** Use a private ref for the fetched tip. Neither a stale tracking ref nor another fetch can supply it. */
    async #fetchSyncBranch(place: Place, branch: string, snapshot: string): Promise<string | undefined> {
        const ref = `${HEADS}${branch}`;
        const run = await this.#remoteGit(place, 'read', [
            'fetch',
            ...NO_SUBMODULES,
            '--no-tags',
            '--no-prune',
            '--no-prune-tags',
            ORIGIN,
            `${ref}:${snapshot}`,
        ]);
        // An explicit refspec has a distinct error when the remote was reachable and does not have the branch.
        if (
            run.code === 128 &&
            !run.timedOut &&
            run.error === undefined &&
            printedLines(run.stderr).includes(`fatal: couldn't find remote ref ${ref}`)
        ) {
            await rememberFetch(place.path);
            return undefined;
        }

        this.#check(run, 'fetch');
        const tip = await gitAnswer(place.path, ['rev-parse', '--verify', `${snapshot}^{commit}`]);
        if (!tip) throw unavailable("Couldn't read the fetched branch");
        await rememberFetch(place.path);
        return tip;
    }

    /** Runs `work` once the place's earlier writes have ended, and not while another starts. */
    #alone<T>(place: Place, work: () => Promise<T>): Promise<T> {
        return exclusive(this.#store, writeLine(place), this.#stopper.signal, work);
    }

    /** That the place is the root of a repository with an `origin`, and where its HEAD is. Judged on the place's line, so what it says is what the action finds. */
    async #inspect(place: Place): Promise<Head> {
        const cwd = place.path;

        if (!(await workingTreeRoot(cwd))) throw invalid('The folder is not the root of a git repository');

        if ((await gitAnswer(cwd, ['remote', 'get-url', ORIGIN])) === undefined)
            throw invalid('The repository has no origin');

        const ref = await gitAnswer(cwd, ['symbolic-ref', '--quiet', 'HEAD']);
        const branch = ref?.startsWith(HEADS) ? ref.slice(HEADS.length) : undefined;

        if (branch === undefined)
            return { born: (await gitAnswer(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'])) !== undefined };

        const [remote, merge, commit] = await Promise.all([
            gitAnswer(cwd, ['config', '--get', `branch.${branch}.remote`]),
            gitAnswer(cwd, ['config', '--get', `branch.${branch}.merge`]),
            gitAnswer(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']),
        ]);

        return {
            branch,
            born: commit !== undefined,
            ...(remote !== undefined && merge !== undefined && { tracking: { remote, merge } }),
        };
    }

    /**
     * The branch a pull or a push is about: it has to be on a branch that has a commit and, when it tracks something, track a branch of `origin` (a branch of another remote, a local
     * branch and a tag are not the app's to move).
     */
    async #branchOf(
        place: Place,
        action: 'pull' | 'push'
    ): Promise<{ branch: string; tracking?: { remote: string; merge: string } }> {
        const head = await this.#inspect(place);

        if (head.branch === undefined) throw invalid(`HEAD is detached, switch to a branch to ${action}`);

        if (!head.born) throw invalid(`${head.branch} has no commits yet`);

        const { tracking } = head;

        if (tracking && tracking.remote !== ORIGIN)
            throw invalid(
                `${head.branch} tracks ${tracking.remote === '.' ? 'a local branch' : shownLine(tracking.remote)}, and only ${ORIGIN} is used`
            );

        if (tracking && !tracking.merge.startsWith('refs/heads/'))
            throw invalid(`${head.branch} tracks ${tracking.merge}, which is not a branch of ${ORIGIN}`);

        return { branch: head.branch, ...(tracking && { tracking }) };
    }

    /** How many commits the branch has that its upstream lacks and the other way round, as last fetched; nothing when the upstream is not there. */
    async #apart(place: Place, range = 'HEAD...@{upstream}'): Promise<{ ahead: number; behind: number } | undefined> {
        const counts = await gitAnswer(place.path, ['rev-list', '--left-right', '--count', range]);
        const [ahead, behind] = (counts ?? '').split(/\s+/).map(Number);

        return counts === undefined ||
            ahead === undefined ||
            behind === undefined ||
            Number.isNaN(ahead) ||
            Number.isNaN(behind)
            ? undefined
            : { ahead, behind };
    }

    /** The branch's upstream as it stands now, with how far apart the two are; nothing for a branch that tracks none and for a HEAD that is on no branch. */
    async #upstream(place: Place): Promise<GitUpstream | undefined> {
        const read = await gitRead(place.path, ['status', '--porcelain=v2', '--branch', '--untracked-files=no', '-z'], {
            parsed: true,
        });

        return read.ok ? parseStatus(read.stdout.split('\0')).upstream : undefined;
    }

    /**
     * How many paths are still unmerged, when a merge is in progress (`MERGE_HEAD`); nothing when no merge is. The count is the whole tree, not the status list, which is cut.
     */
    async #conflictCount(place: Place): Promise<number | undefined> {
        if ((await gitAnswer(place.path, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])) === undefined)
            return undefined;

        const unmerged = await gitRead(place.path, ['diff', '--name-only', '--diff-filter=U', '-z'], { parsed: true });

        return unmerged.ok ? unmerged.stdout.split('\0').filter(path => path !== '').length : 0;
    }

    /**
     * `git merge --no-edit <ref>` in the place. A clean merge (a fast-forward or a merge commit) is nothing; a merge that stops on conflicts is how many paths are unmerged, and the merge is
     * left in progress. A refusal before a merge starts (a local change in the way) is thrown, and nothing was started. So is a merge that a hook refused to commit (`commit-msg` rejecting the
     * message): it has no path unmerged, so it is no conflict, but git leaves it open, and the hook's line is the error, with a hint that the merge can be completed with another message.
     */
    async #merge(
        place: Place,
        action: 'pull' | 'update',
        ref: string,
        options: string[] = [],
        env?: Record<string, string>
    ): Promise<{ conflicts: number } | undefined> {
        const run = await this.#git(place, ['merge', '--no-edit', ...options, ref], env);

        if (run.code === 0) return undefined;

        const conflicts = await this.#conflictCount(place);

        if (conflicts !== undefined && conflicts > 0) return { conflicts };

        checkGitWrite(
            run,
            this.environment,
            action,
            FAILURE[action],
            conflicts === undefined ? undefined : MERGE_OPEN_HINT,
            await stagedOverwriteFiles(place.path, run.stderr)
        );

        return undefined;
    }

    /** `git <args>` in the place with the write environment, asked to stop with `SIGTERM` so it removes its lock files when the time is up. */
    async #git(place: Place, args: string[], prepared?: Record<string, string>): Promise<RunResult> {
        const env = prepared ?? (await this.environment.of(place.path));

        return runGitWrite(place.path, args, env, this.#stopper.signal, this.#timeoutMs);
    }

    /**
     * `git <args>` that talks to `origin`, through the network transport: a GitHub.com origin runs with the GitHub App's access to that repository only, and
     * fails without it; any other origin runs as `#git` does. A read is run once more when another fetch of the repository (a new worktree's, the background update's) held a ref or
     * moved it first; a push never is.
     */
    async #remoteGit(
        place: Place,
        kind: GitNetworkKind,
        args: string[],
        expectedRepository?: GitHubRepo
    ): Promise<RunResult> {
        const run = await this.#remoteGitOnce(place, kind, args, expectedRepository);
        const raced =
            kind === 'read' && run.code !== 0 && !run.timedOut && run.error === undefined && REF_RACE.test(run.stderr);

        return raced ? this.#remoteGitOnce(place, kind, args, expectedRepository) : run;
    }

    async #remoteGitOnce(
        place: Place,
        kind: GitNetworkKind,
        args: string[],
        expectedRepository?: GitHubRepo
    ): Promise<RunResult> {
        const baseEnv = await this.environment.of(place.path);
        const env = (await gitLine(place.path, ['config', '--get', 'core.sshCommand']))
            ? baseEnv
            : await prepareSshEnv(baseEnv);
        if (expectedRepository) await this.#checkPushRepository(place, env, expectedRepository);
        let upstream: string | undefined;
        let transported = false;
        // Every push names the branch it changes in full, as its last word.
        const pushed = kind === 'write' ? args.at(-1)?.split(`:${HEADS}`)[1] : undefined;

        const run = await this.network.run(
            { cwd: place.path, remote: ORIGIN, ...(pushed && { branch: pushed }) },
            kind,
            env,
            async (config, scoped, remote) => {
                // `origin` stands where the remote goes; the transport may name a remote of its own there (a GitHub.com origin), which `-u` must not record.
                const standIn = isStandIn(remote);
                transported = standIn;
                if (expectedRepository) {
                    await this.#checkPushRepository(place, standIn ? env : scoped, expectedRepository);
                    if (standIn) {
                        const [address, ...others] = await this.#remoteAddresses(place, scoped, [
                            ...config,
                            'ls-remote',
                            '--get-url',
                            '--',
                            remote,
                        ]);
                        if (!address || others.length || !sameGitRepository(parseRemote(address), expectedRepository))
                            throw conflict('The origin repository changed; refresh and try again');
                    }
                }
                const named = args
                    .filter(arg => !(standIn && arg === '-u'))
                    .map(arg => (arg === ORIGIN ? remote : arg));

                if (standIn && args.includes('-u')) upstream = args.at(-1)?.split(':')[1];

                return runGitWrite(place.path, [...config, ...named], scoped, this.#stopper.signal, this.#timeoutMs);
            }
        );

        // The first publish over a stand-in remote: the upstream `-u` would have set, to `origin`, once the push went through.
        if (transported && run.code !== 0 && isLfsSignIn(run.stderr)) throw conflict(LFS_UNAVAILABLE);

        if (upstream?.startsWith(HEADS) && run.code === 0 && run.error === undefined && !run.timedOut)
            await this.#setSyncUpstream(place, upstream.slice(HEADS.length), upstream);

        return run;
    }

    /** Read effective URLs with the same environment as the write, without contacting a remote. */
    async #remoteAddresses(place: Place, env: Record<string, string>, args: string[]): Promise<string[]> {
        const run = await runProgram('git', args, {
            cwd: place.path,
            env,
            timeoutMs: 5000,
            maxChars: 64 * 1024,
            signal: this.#stopper.signal,
        });
        if (run.error !== undefined || run.timedOut || run.code !== 0 || !run.stdout.endsWith('\n')) return [];
        return run.stdout.slice(0, -1).split('\n');
    }

    async #checkPushRepository(place: Place, env: Record<string, string>, expected: GitHubRepo) {
        const [fetch, push] = await Promise.all([
            this.#remoteAddresses(place, env, ['remote', 'get-url', '--all', '--', ORIGIN]),
            this.#remoteAddresses(place, env, ['remote', 'get-url', '--push', '--all', '--', ORIGIN]),
        ]);
        const gitlab = expected.host === 'gitlab.com' || this.#gitLabHosts?.holds(expected);
        const matches = (address: string) =>
            sameGitRepository(parseRemote(address), expected) &&
            (expected.host === 'github.com' ? isGitHubComRemote(address) : gitlab || address === fetch[0]);
        if (!fetch.length || !push.length || ![...fetch, ...push].every(matches))
            throw conflict('The origin repository changed; refresh and try again');
    }

    /** `#remoteGit`, throwing what a run that did not succeed came to. */
    async #runRemote(
        place: Place,
        action: GitRemoteAction,
        kind: GitNetworkKind,
        args: string[],
        expectedRepository?: GitHubRepo
    ): Promise<void> {
        this.#check(await this.#remoteGit(place, kind, args, expectedRepository), action);
    }

    /** `git <args>` in the place; throws what a run that did not succeed came to. */
    async #run(place: Place, action: GitRemoteAction, args: string[]): Promise<void> {
        this.#check(await this.#git(place, args), action);
    }

    /** Throws what a run that did not succeed came to, in words the person reads; returns when it did. */
    #check(run: RunResult, action: GitRemoteAction): void {
        checkGitWrite(run, this.environment, action, FAILURE[action]);
    }
}
