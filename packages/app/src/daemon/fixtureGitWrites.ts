import { MAX_GIT_DISCARD_PATHS } from '@clowdy/protocol';

import { FIXTURE_UNCOMMITTED_PATHS } from './fixtureData';
import { TransportError } from './transport';

import type { GitChangedFile, GitCommitResult, GitDiscardResult, GitInitResult, GitMessage } from '@clowdy/protocol';
import type { FixtureGitHubScript, FixturePublishScript } from './fixtureGitPublish';
import type { FixtureRemoteScript } from './fixtureGitRemote';

/** How the next commit of the fixture ends: it goes through (`ok`), git says the signing agent could not be reached (`signing`), a hook says no (`hook`), or it takes a while before it goes through (`slow`). */
export type FixtureCommitScript = 'ok' | 'signing' | 'hook' | 'slow';

/** How a request for a message ends: it is written (`ok`), the agent fails (`failed`), or it takes a while (`slow`). */
export type FixtureMessageScript = 'ok' | 'failed' | 'slow';

/**
 * How the next discard of the fixture ends: it goes through (`ok`), it takes a while (`slow`), git refuses the file (`refused`), or a `post-checkout` hook fails after discard (`hook`).
 */
export type FixtureDiscardScript = 'ok' | 'slow' | 'refused' | 'hook';

/** How the next `git init` of the fixture ends: the folder becomes a repository (`ok`), it takes a while first (`slow`), or git fails on the first commit (`failed`). */
export type FixtureInitScript = 'ok' | 'slow' | 'failed';

export interface FixtureGitWritesOptions {
    commit?: FixtureCommitScript;
    /** How making a folder a repository ends (the page's `&init=`). */
    init?: FixtureInitScript;
    /** How a discard of a file's changes ends (the page's `&discard=`). */
    discard?: FixtureDiscardScript;
    /** How publishing a repository to GitHub ends (the page's `&publish=`). */
    publish?: FixturePublishScript;
    /** What `GET git/github/account` says (the page's `&github=`). */
    github?: FixtureGitHubScript;
    message?: FixtureMessageScript;
    /** How a fetch, a pull and a push end and where the branch stands against its upstream (`fixtureGitRemote.ts`). */
    remote?: FixtureRemoteScript;
    /** The worktree has nothing uncommitted: its files are already committed, as if a commit had taken them (the page's `&clean`), so the commit box is at its empty state. */
    clean?: true;
}

/** How long a `slow` request takes: long enough for a screenshot of its running state. */
const SLOW_MS = 2500;

/** What the fixture's agent writes for any files. */
export const FIXTURE_MESSAGE = 'feat(booking): add the weekend surcharge';

/** The lines git says when it fails in the fixture: the daemon's answers carry the line as the message and the signing one carries the hint as well. */
export const FIXTURE_SIGNING_LINE =
    'error: No private key found for public key "/Users/dev/Library/Containers/SecretAgent/PublicKeys/6e1d.pub"?';
export const FIXTURE_SIGNING_HINT = "The signing agent couldn't be reached";
export const FIXTURE_HOOK_LINE = 'pre-commit: 2 problems in src/limits.ts';
/** What the daemon says when a file has merge conflicts. */
export const FIXTURE_CONFLICT_LINE = 'Resolve the conflict first';
/** What git says when the first commit of a new repository fails. */
export const FIXTURE_INIT_LINE = 'The initial commit failed: Author identity unknown';
/** What a `post-checkout` hook that fails after a discard says. */
export const FIXTURE_DISCARD_HOOK_LINE = 'post-checkout: git-lfs was not found on your path';

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        signal?.throwIfAborted();

        const abort = () => {
            clearTimeout(timer);
            reject(signal?.reason);
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', abort);
            resolve();
        }, ms);

        signal?.addEventListener('abort', abort, { once: true });
    });
}

/**
 * What `POST git/commit` and `POST git/message` do in the fixtures, judged as the daemon judges them: no paths, no message and a path that is not an uncommitted file of the place are 400, and the scripts say
 * how else a commit can end. A commit takes its files out of the place's uncommitted list for good (`committedOf`: what the fixture's status and changes leave out); nothing else moves, since the fixtures keep
 * no repository.
 */
export class FixtureGitWrites {
    readonly #committed = new Map<string, Set<string>>();
    readonly #discarded = new Map<string, Set<string>>();
    readonly #script: FixtureGitWritesOptions;
    #count = 0;

    constructor(script: FixtureGitWritesOptions = {}) {
        this.#script = script;
    }

    /** The paths already committed in a place, which its uncommitted changes no longer list. A worktree that the page asked to be clean has every one of its files committed. */
    committedOf(place: string): ReadonlySet<string> {
        const committed = this.#committed.get(place) ?? new Set<string>();

        return this.#script.clean && place !== '' ? new Set([...committed, ...FIXTURE_UNCOMMITTED_PATHS]) : committed;
    }

    /** The paths a discard put back at the last commit in a place (or deleted, for a new file): no longer changed there, though the branch's own changes to a file stay in `all`. */
    discardedOf(place: string): ReadonlySet<string> {
        return this.#discarded.get(place) ?? new Set<string>();
    }

    /** The paths the place's uncommitted changes and status do not list any more: what a commit took and what a discard put back. */
    settledOf(place: string): ReadonlySet<string> {
        return new Set([...this.committedOf(place), ...this.discardedOf(place)]);
    }

    /**
     * Discards the changes of `paths` in a place that has `uncommitted` as its uncommitted files, judged as the daemon judges it (none, too many, and a path that is not an uncommitted file are 400;
     * a file that is new is removed and any other restored). The scripts say how else it can end. A file leaves the place's uncommitted list for good, and the answer says where its copy is.
     */
    async discard(
        place: string,
        uncommitted: readonly GitChangedFile[],
        paths: readonly string[]
    ): Promise<GitDiscardResult> {
        if (paths.length === 0) throw new TransportError('Pick at least one file', 400);

        if (paths.length > MAX_GIT_DISCARD_PATHS)
            throw new TransportError(`Pick at most ${MAX_GIT_DISCARD_PATHS} files`, 400);

        const open = uncommitted.filter(file => !this.settledOf(place).has(file.path));
        const files = paths.map(path => {
            const file = open.find(candidate => candidate.path === path);

            if (!file) throw new TransportError(`${path} is not a changed file`, 400);

            return file;
        });

        if (this.#script.discard === 'slow') await sleep(SLOW_MS);

        if (this.#script.discard === 'refused') throw new TransportError(FIXTURE_CONFLICT_LINE, 409);

        this.#discarded.set(place, new Set([...this.discardedOf(place), ...paths]));

        return {
            discarded: files.map(file => ({
                path: file.path,
                action: file.untracked || file.kind === 'added' ? 'removed' : 'restored',
            })),
            ...(this.#script.discard === 'hook' && { warning: FIXTURE_DISCARD_HOOK_LINE }),
        };
    }

    /** Commits `paths` of the place, which has `uncommitted` as its uncommitted files. */
    async commit(
        place: string,
        uncommitted: readonly string[],
        paths: readonly string[],
        message: string
    ): Promise<GitCommitResult> {
        if (message.trim() === '') throw new TransportError('Write a message for the commit', 400);

        if (paths.length === 0) throw new TransportError('Pick at least one file', 400);

        const open = uncommitted.filter(path => !this.settledOf(place).has(path));
        const unknown = paths.find(path => !open.includes(path));

        if (unknown !== undefined) throw new TransportError(`${unknown} is not a changed file`, 400);

        if (this.#script.commit === 'slow') await sleep(SLOW_MS);

        if (this.#script.commit === 'signing')
            throw new TransportError(FIXTURE_SIGNING_LINE, 409, FIXTURE_SIGNING_HINT);

        if (this.#script.commit === 'hook') throw new TransportError(FIXTURE_HOOK_LINE, 409);

        this.#committed.set(place, new Set([...this.committedOf(place), ...paths]));

        const sha = (0xc0ffee00 + ++this.#count).toString(16).padEnd(40, '0');

        return { sha, shortSha: sha.slice(0, 7), subject: message.trim().split('\n')[0]!.trim() };
    }

    /** Ends a `git init` as the script says: it takes a while, or git fails on the first commit; otherwise it is made, and the caller makes the folder a repository. */
    async init(): Promise<GitInitResult> {
        if (this.#script.init === 'slow') await sleep(SLOW_MS);

        if (this.#script.init === 'failed') throw new TransportError(FIXTURE_INIT_LINE, 503);

        const sha = (0xc1ea7000 + ++this.#count).toString(16).padEnd(40, '0');

        return { branch: 'main', sha, shortSha: sha.slice(0, 7) };
    }

    /** The message of the files, or why it could not be written. */
    async message(
        place: string,
        uncommitted: readonly string[],
        paths: readonly string[],
        signal?: AbortSignal
    ): Promise<GitMessage> {
        signal?.throwIfAborted();
        const open = uncommitted.filter(path => !this.settledOf(place).has(path));

        if (paths.length === 0 || paths.some(path => !open.includes(path)))
            throw new TransportError('Pick at least one changed file', 400);

        if (this.#script.message === 'slow') await sleep(SLOW_MS, signal);

        if (this.#script.message === 'failed') throw new TransportError("Couldn't write the message", 503);

        return { message: FIXTURE_MESSAGE };
    }
}
