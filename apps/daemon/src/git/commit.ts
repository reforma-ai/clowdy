import { MAX_GIT_MESSAGE_CHARS } from '@clowdy/protocol';

import { readPullRequestAttribution } from '../db/appSettings';
import { gitLine, gitRead } from '../domain/git';
import { exclusive, pathKey, placeOf } from '../domain/workspaces';
import { conflict, invalid, unavailable } from '../errors';
import { LEFTOVER_GRACE_MS, runProgram } from '../process/run';
import { COMMIT_ATTRIBUTION } from '../runs/prompts';
import { missingIdentity } from './commitIdentity';
import { selectChanged } from './selection';
import { rebaseUnderWay } from './state';
import { namesSigningKey, SIGNING_HINT, WriteEnvironment } from './writeEnv';

import type { GitCommitRequest, GitCommitResult, GitErrorDetails } from '@clowdy/protocol';
import type { Place } from '../domain/places';
import type { RunResult } from '../process/run';
import type { Store } from '../store';

/** A commit may wait for the person's fingerprint (a signing key that asks for one), so it gets time to be reached; a hung agent or hook still ends. */
const COMMIT_TIMEOUT_MS = 120_000;

/** The most of what git and its hooks print that is kept: only one line of it is ever shown. */
const MAX_PRINTED_CHARS = 256 * 1024;

/** The longest line of git's that is shown. */
const MAX_LINE_CHARS = 300;

/** The lines a hook prints about its own progress, which say nothing of a cause: lint-staged's `[STARTED] Backing up original state...` and its kin. */
const HOOK_PROGRESS = /^\[(?:STARTED|COMPLETED|SKIPPED|TITLE|DATA|SUCCESS|FAILED|ROLLING_BACK|ROLLED_BACK)\]/;

/** The mark a hook puts in front of a line that names a problem it found: commitlint's and lint-staged's `✖`. */
const PROBLEM_MARK = /^[✖✗✘×]/u;

/** What git says when there is nothing to commit, on its standard output. */
const NOTHING_TO_COMMIT = /nothing (?:added )?to commit|no changes added to commit/i;

export interface GitWritesOptions {
    /** Where the one-at-a-time line of each place is kept (`exclusive`). */
    store: Store;
    /** The environment of every write and its signing agent; the daemon's own by default. */
    environment?: WriteEnvironment;
    /** How long a commit may take: `COMMIT_TIMEOUT_MS`. */
    timeoutMs?: number;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: it strips terminal color escapes
const COLOR_ESCAPES = /\u001B\[[0-9;]*[A-Za-z]/g;

/** The lines of what a program printed that have something in them, without colour codes. */
export function printedLines(text: string): string[] {
    return text
        .replace(COLOR_ESCAPES, '')
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => line !== '');
}

/** A line of git's as the person is shown it: without the credential of an address in it (everything before the last `@` of its authority, so a password with an `@` in it goes whole), and cut. */
export function shownLine(line: string): string {
    const plain = line.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/]*@/gi, '$1');

    return plain.length > MAX_LINE_CHARS ? `${plain.slice(0, MAX_LINE_CHARS - 1)}…` : plain;
}

/** Whether a hook printed the line about its progress, not about what it found. */
export const isHookProgress = (line: string): boolean => HOOK_PROGRESS.test(line);

/** Whether a hook marked the line as a problem it found. */
export const isHookProblem = (line: string): boolean => PROBLEM_MARK.test(line);

/**
 * The first line of what git and its hooks printed that says what went wrong: the line that names the signing key when there is one, else git's own `fatal:` or `error:` line, else
 * the first problem a hook marked (`✖`), else the first line of what was printed on its error stream (a hook's) that is not about its progress, else of its output. One line, cut, without colour codes and without a credential in an address: never the whole of it, since a hook may print anything.
 */
export function failureLine(stderr: string, stdout: string, fallback = 'git could not make the commit'): string {
    const errors = printedLines(stderr);
    const output = printedLines(stdout);
    const printed = [...errors, ...output];
    // Hook errors may be on stdout while stderr only contains progress or a wrapper failure.
    const line =
        printed.find(namesSigningKey) ??
        printed.find(candidate => /^(?:fatal|error):/i.test(candidate)) ??
        printed.find(isHookProblem) ??
        printed.find(candidate => !isHookProgress(candidate)) ??
        fallback;

    return shownLine(line);
}

/** The line of writes that a place has (`exclusive`): everything that changes the place's repository, a commit, a fetch, a pull and a push, waits for the one before it, keyed by the place's real path so two paths to one folder are one line. */
export const writeLine = (place: Place): string => `git:${pathKey(placeOf(place.path))}`;

/**
 * The commit, the write the daemon makes to a person's repository that stays on their machine (fetch, pull and push are `GitRemote`'s, on the same line of writes). Every write runs the person's own `git` in the place,
 * no shell, with their configuration: their signing, their hooks, their identity; nothing is turned off (`--no-verify`, `commit.gpgsign=false` are never passed), and the environment is
 * `WriteEnvironment`'s. Writes to one place run one after the other (`exclusive`, keyed by the place's real path, so two paths to one folder are one line), since git itself would refuse a
 * second one while the first holds its index lock; reads never wait for them.
 */
export class GitWrites {
    readonly environment: WriteEnvironment;
    readonly #store: Store;
    readonly #timeoutMs: number;
    readonly #stopper = new AbortController();

    constructor({ store, environment = new WriteEnvironment(), timeoutMs = COMMIT_TIMEOUT_MS }: GitWritesOptions) {
        this.#store = store;
        this.environment = environment;
        this.#timeoutMs = timeoutMs;
    }

    /** Ends the git that is running, and refuses new writes. */
    stop(): void {
        this.#stopper.abort();
    }

    /**
     * Commits the files a client ticked (`POST /v1/projects/:id/git/commit`): `git add -- <new paths>`, then `git commit -m <message> -- <paths>`, which takes those files alone and leaves
     * everything else changed or staged in the place as it was. The paths are judged against the place's uncommitted changes as the moment finds them (`selectChanged`), a merge, a
     * cherry-pick or a revert in progress and a file with merge conflicts are refused (a partial commit would settle what the person has not looked at), and git's own refusal is the
     * error, as one line (`failureLine`). A commit that was refused takes back what the add staged: a path that was staged before the add stays staged as the person left it.
     */
    async commit(
        place: Place,
        request: Pick<GitCommitRequest, 'paths' | 'message' | 'conclude'>,
        admit?: () => Promise<void | (() => void)>
    ): Promise<GitCommitResult> {
        const { message } = request;

        if (typeof message !== 'string' || message.trim() === '') throw invalid('Write a message for the commit');

        if (message.length > MAX_GIT_MESSAGE_CHARS)
            throw invalid(`The message is over ${MAX_GIT_MESSAGE_CHARS} characters`);

        if (message.includes('\0')) throw invalid('The message has a character that cannot be in a commit');

        if (request.conclude) {
            if (admit) throw invalid('Selected-path admission cannot conclude an operation');
            return this.#conclude(place, message);
        }

        // Judged and written on one line, so a second commit of the place reads what the first one left.
        return exclusive(this.#store, writeLine(place), this.#stopper.signal, async () => {
            const { files, gitPaths } = await selectChanged(place, request.paths);

            await this.#refuseUnsettled(
                place,
                files.map(file => file.path)
            );

            const env = await this.environment.of(place.path);
            const run = (args: string[]) => this.#git(place.path, env, args);
            const text = await this.#attributed(place.path, env, message);
            const [toAdd, stagedBefore] = await Promise.all([
                this.#untracked(place.path, gitPaths),
                this.#staged(place.path, gitPaths),
            ]);

            // Only untracked files need to be staged before a path-limited commit. Git takes tracked paths from the working tree itself.
            const newlyStaged = toAdd.filter(path => !stagedBefore.has(path));
            // Admission failure must never enter rollback: nothing has been staged by this operation yet.
            const validate = await admit?.();
            validate?.();
            try {
                if (newlyStaged.length > 0) this.#check(await run(['add', '--', ...newlyStaged]));

                this.#check(await run(['commit', '-m', text, '--', ...gitPaths]));
            } catch (error) {
                // Best effort to unstage new files. On shutdown git may not run, leaving them staged; external staging may also race this reset.
                if (newlyStaged.length > 0) await run(['reset', '-q', '--', ...newlyStaged]);

                throw error;
            }

            const sha = await gitLine(place.path, ['rev-parse', 'HEAD']);

            if (!sha) throw unavailable('The commit was made, but git did not say which');

            return { sha, shortSha: sha.slice(0, 7), subject: message.trim().split('\n')[0]!.trim() };
        });
    }

    /** Selected paths outside the index need adding before a path-limited commit. */
    async #untracked(cwd: string, paths: string[]): Promise<string[]> {
        const indexed = await gitRead(cwd, [
            'ls-files',
            '-z',
            '--cached',
            '--',
            ...paths.map(path => `:(literal)${path}`),
        ]);
        if (!indexed.ok) throw unavailable('Could not read the Git index');
        const known = new Set(indexed.stdout.split('\0'));

        return paths.filter(path => !known.has(path));
    }

    /** The paths the index already holds differently from HEAD (staged by the person, or by an agent in the place): what a failed commit must leave staged. When git does not say, every path counts as staged. */
    async #staged(cwd: string, paths: string[]): Promise<Set<string>> {
        const read = await gitRead(
            cwd,
            ['diff', '--cached', '--name-only', '-z', '--no-renames', '--', ...paths.map(path => `:(literal)${path}`)],
            { parsed: true }
        );

        return new Set(read.ok ? read.stdout.split('\0').filter(path => path !== '') : paths);
    }

    /**
     * Finishes a merge that has no conflict left: `git commit -m <message>` of the index as it is, not limited to paths. A cherry-pick or a revert, a tree that is not merging, and a path that is
     * still unmerged are refused, and nothing is committed.
     */
    #conclude(place: Place, message: string): Promise<GitCommitResult> {
        return exclusive(this.#store, writeLine(place), this.#stopper.signal, async () => {
            const cwd = place.path;
            const [merging, cherry, revert, unmerged] = await Promise.all([
                gitRead(cwd, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']),
                gitRead(cwd, ['rev-parse', '-q', '--verify', 'CHERRY_PICK_HEAD']),
                gitRead(cwd, ['rev-parse', '-q', '--verify', 'REVERT_HEAD']),
                gitRead(cwd, ['diff', '--name-only', '--diff-filter=U', '-z'], { parsed: true }),
            ]);

            if (cherry.ok || revert.ok) throw conflict('A cherry-pick or revert is in progress here, finish it first');

            if (!merging.ok) throw invalid('No merge to commit');

            const conflicted = unmerged.ok ? unmerged.stdout.split('\0').filter(path => path !== '') : [];

            if (conflicted.length > 0) throw conflict('Resolve the conflicts first');

            const env = await this.environment.of(cwd);

            this.#check(await this.#git(cwd, env, ['commit', '-m', await this.#attributed(cwd, env, message)]));

            const sha = await gitLine(cwd, ['rev-parse', 'HEAD']);

            if (!sha) throw unavailable('The commit was made, but git did not say which');

            return { sha, shortSha: sha.slice(0, 7), subject: message.trim().split('\n')[0]!.trim() };
        });
    }

    /**
     * The message with the Clowdy trailer when attribution is on (`COMMIT_ATTRIBUTION`), added the way `git interpret-trailers` does it: an existing trailer block is extended, a message
     * with no body gets a block of its own, and a message that has the trailer already is left as it is, whatever its case and place in the block. The message the person typed is not
     * changed, and a commit never fails for this: with the preference off or unreadable (a conflict, a stored value that is no choice), or with a `git` that cannot add the trailer, the message goes as it was.
     */
    async #attributed(cwd: string, env: Record<string, string>, message: string): Promise<string> {
        try {
            if (!readPullRequestAttribution(this.#store.db)) return message;
        } catch {
            return message;
        }

        // `--no-divider`: a `---` line in a message is its own, not the start of a patch.
        const run = await this.#git(
            cwd,
            env,
            ['interpret-trailers', '--no-divider', '--if-exists', 'addIfDifferent', '--trailer', COMMIT_ATTRIBUTION],
            message
        );

        return run.code === 0 && run.stdout.trim() !== '' ? run.stdout : message;
    }

    /** A commit of some paths cannot be made in the middle of a merge (git says `cannot do a partial commit during a merge`), and a file with conflicts is not the person's to commit as it is. */
    async #refuseUnsettled(place: Place, paths: string[]): Promise<void> {
        const cwd = place.path;
        const [merging, unmerged, rebasing] = await Promise.all([
            Promise.all(
                ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'].map(ref =>
                    gitRead(cwd, ['rev-parse', '-q', '--verify', ref])
                )
            ),
            gitRead(cwd, ['diff', '--name-only', '--diff-filter=U', '-z'], { parsed: true }),
            rebaseUnderWay(cwd),
        ]);

        if (merging.some(read => read.ok))
            throw conflict('A merge, cherry-pick or revert is in progress here, finish it first');
        if (rebasing) throw conflict('A rebase is in progress here, finish it first');

        const conflicted = unmerged.ok
            ? unmerged.stdout.split('\0').filter(path => path !== '' && paths.includes(path))
            : [];

        if (conflicted.length > 0) throw conflict(`${conflicted[0]} has merge conflicts`);
    }

    /** `git` in the place with the write environment, asked to stop with `SIGTERM` so it removes its lock files when the time is up; `input` is what it reads on its standard input. */
    #git(cwd: string, env: Record<string, string>, args: string[], input?: string): Promise<RunResult> {
        // The paths are plain names, never patterns: `*`, `[` and a leading `:` in a file's name are the file's own.
        return runProgram('git', ['--literal-pathspecs', ...args], {
            env,
            cwd,
            input,
            timeoutMs: this.#timeoutMs,
            maxChars: MAX_PRINTED_CHARS,
            signal: this.#stopper.signal,
            stopSignal: 'SIGTERM',
            leftoverGraceMs: LEFTOVER_GRACE_MS,
        });
    }

    /** Throws what a run that did not succeed came to, in words the person reads; returns when it did. */
    #check(run: RunResult): void {
        if (run.error === 'stopped') throw unavailable('The daemon is stopping');

        if (run.timedOut) throw unavailable('The commit did not finish in time');

        if (run.error !== undefined) throw unavailable('git is not installed or not on PATH');

        if (run.code === 0) return;

        if (NOTHING_TO_COMMIT.test(run.stdout) || NOTHING_TO_COMMIT.test(run.stderr))
            throw invalid('Nothing to commit');

        const nobody = missingIdentity(run.stderr);
        if (nobody) throw nobody;

        const line = failureLine(run.stderr, run.stdout);

        if (namesSigningKey(`${run.stderr}\n${run.stdout}`)) {
            // What was found of the agent may be what failed: it is looked for again at the next write.
            this.environment.forgetAgent();

            throw conflict(line, { hint: SIGNING_HINT } satisfies GitErrorDetails);
        }

        throw conflict(line);
    }
}
