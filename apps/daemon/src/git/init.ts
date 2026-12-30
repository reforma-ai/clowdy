import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { git } from '../domain/git';
import { exclusive, samePlace } from '../domain/workspaces';
import { conflict, invalid, unavailable } from '../errors';
import { writeLine } from './commit';

import type { GitInitResult } from '@clowdy/protocol';
import type { MemberProfile } from '../db/memberProfiles';
import type { Place } from '../domain/places';
import type { Store } from '../store';

/** The branch a new repository starts on. */
const INITIAL_BRANCH = 'main';

/**
 * `git init -b main` plus an empty first commit, so worktrees work. The commit is made with `Clowdy <clowdy@localhost>` when the person has no identity of their own, and never
 * signed: a new repository has no hook of its own and no signing key to wait for. It is for a folder that is no repository: whoever calls it has checked that.
 */
export function initRepository(folder: string, person?: MemberProfile): void {
    const init = git(folder, ['init', '-b', INITIAL_BRANCH]);

    if (!init.ok) {
        throw unavailable(`git init failed: ${init.stderr}`);
    }

    const hasIdentity = ['user.name', 'user.email'].every(key => git(folder, ['config', key]).stdout !== '');
    const { name, email } = person ?? { name: 'Clowdy', email: 'clowdy@localhost' };
    const identity = hasIdentity && !person ? [] : ['-c', `user.name=${name}`, '-c', `user.email=${email}`];
    const commit = git(folder, [
        ...identity,
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--allow-empty',
        '-m',
        'Initial commit',
    ]);

    if (!commit.ok) {
        throw unavailable(`The initial commit failed: ${commit.stderr}`);
    }
}

export interface GitInitOptions {
    /** Where the one-at-a-time line of each place is kept (`exclusive`). */
    store: Store;
    /** The member the repository is made for, whose first commit it is. */
    person?: () => MemberProfile | undefined;
}

/**
 * What makes a folder of a project a repository (`POST /v1/projects/:id/git/init`): the same `initRepository` a new space's folder gets, on the place's line of writes
 * (`writeLine`), so it never overlaps a commit or a fetch there. Only a plain folder can be one (a worktree always is a repository, so a request that names one is a `conflict`). A
 * folder that already is a repository, or is inside one (`git rev-parse` says so, and so does a `.git` in it, whatever git says of it), is a `conflict` and is left as it is: an existing
 * `.git` is never touched. A folder that is gone from the disk is `unavailable` and one that is not a directory is `invalid`. Files that are in the folder stay as they are, untracked.
 * When `git init` goes through and the commit after it fails, the repository stays, with no commit yet, and the error says which step failed.
 */
export class GitInit {
    readonly #store: Store;
    readonly #person?: GitInitOptions['person'];
    readonly #stopper = new AbortController();

    constructor({ store, person }: GitInitOptions) {
        this.#store = store;
        this.#person = person;
    }

    /** Refuses new requests. A request under way is short and ends on its own. */
    stop(): void {
        this.#stopper.abort();
    }

    async init(place: Place): Promise<GitInitResult> {
        const person = this.#person?.();

        if (place.workspace) throw conflict('A worktree is already a git repository');

        // Judged and written on one line, so a commit or a second init of the place reads what the one before it left.
        return exclusive(this.#store, writeLine(place), this.#stopper.signal, async () => {
            const folder = place.path;

            refuseRepository(folder);
            initRepository(folder, person);

            const sha = git(folder, ['rev-parse', 'HEAD']).stdout;

            return { branch: INITIAL_BRANCH, sha, shortSha: sha.slice(0, 7) };
        });
    }
}

/** Throws unless the folder is there, is a directory and is outside every repository. */
function refuseRepository(folder: string): void {
    let isFolder: boolean;

    try {
        isFolder = statSync(folder).isDirectory();
    } catch {
        throw unavailable(`${folder} is not on the disk`);
    }

    if (!isFolder) throw invalid(`${folder} is not a folder`);

    // A `.git` of its own counts whatever git answers: a repository that git refuses to read (its owner is somebody else) is still the person's.
    if (existsSync(join(folder, '.git'))) throw conflict(`${folder} is already a git repository`);

    const inside = git(folder, ['rev-parse', '--git-dir']);

    if (inside.ok) {
        const top = git(folder, ['rev-parse', '--show-toplevel']);

        throw conflict(
            top.ok && top.stdout !== '' && !samePlace(top.stdout, folder)
                ? `${folder} is inside the git repository ${top.stdout}`
                : `${folder} is already a git repository`
        );
    }
}
