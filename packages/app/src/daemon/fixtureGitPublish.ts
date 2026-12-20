import { TransportError } from './transport';

import type { GitHubAccountResult, GitPublishRequest, GitPublishResult } from '@clowdy/protocol';
import type { FixtureMachine } from './fixtureGitHubSetup';

/**
 * How the next publish of the fixture ends (the page's `&publish=`): the repository is made and the branch published (`ok`), it takes a while first (`slow`), it is made and the push then fails
 * (`failed`: `origin` is left set, as the daemon leaves it), or the folder's own name is already a repository of the account (`taken`: a name typed over it goes through).
 */
export type FixturePublishScript = 'ok' | 'slow' | 'failed' | 'taken' | 'create_required' | 'grant_required';

/**
 * What the fixture's `GET git/github/account` says, and what Settings > Source control > GitHub starts from (the page's `&github=`): the account is signed in (`ready`), it takes a while (`slow`),
 * `gh` is not on the machine (`no_gh`), it has no login for github.com (`not_signed_in`), or it cannot be asked (`failed`); and for the block alone, `git` is not on the machine (`no_git`), neither
 * is (`none`), or `gh` is missing and the machine has no installer for it (`no_installer`, which shows the guide).
 */
export type FixtureGitHubScript =
    | 'ready'
    | 'slow'
    | 'no_gh'
    | 'not_signed_in'
    | 'failed'
    | 'no_git'
    | 'none'
    | 'no_installer';

/** The words the page's `&publish=` and `&github=` switches know. */
export const FIXTURE_PUBLISH_SCRIPTS = [
    'slow',
    'failed',
    'taken',
    'create_required',
    'grant_required',
] as const satisfies readonly FixturePublishScript[];
export const FIXTURE_GITHUB_SCRIPTS = [
    'slow',
    'no_gh',
    'not_signed_in',
    'failed',
    'no_git',
    'none',
    'no_installer',
] as const satisfies readonly FixtureGitHubScript[];

export interface FixtureGitPublishOptions {
    publish?: FixturePublishScript;
    github?: FixtureGitHubScript;
}

/** The account `gh` is signed in to in the fixtures, and the organizations it belongs to, in the order GitHub lists them. */
export const FIXTURE_GITHUB_LOGIN = 'dev';
export const FIXTURE_GITHUB_ORGANIZATIONS: readonly string[] = ['acme', 'reforma'];

/** What the daemon says when `gh` cannot be asked in time. */
export const FIXTURE_GITHUB_FAILED_LINE = 'GitHub CLI did not answer in time';
/** What the daemon says when `gh` is missing or has no login, whichever of the two it is. */
export const FIXTURE_GITHUB_SETUP_LINE = 'Install GitHub CLI and sign in';
/** What git says when the push after the repository was made fails. */
export const FIXTURE_PUBLISH_PUSH_LINE =
    "fatal: unable to access 'https://github.com/dev/': Could not resolve host: github.com";

/** The longest description GitHub takes, as the contract says. */
const MAX_DESCRIPTION = 350;
/** How long a `slow` request takes: long enough for a screenshot of its running state. */
const SLOW_MS = 2500;

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** What the daemon says of a name GitHub would not take, or nothing for a name it would. GitLab's fixture judges a project's name the same way. */
export function fixtureRepositoryNameProblem(name: string): string | undefined {
    if (name === '' || name === '.' || name === '..' || name.length > 100 || !/^[A-Za-z0-9._-]+$/.test(name))
        return 'The name can have 1 to 100 letters, digits, dots, dashes and underscores';
}

/** The last part of a folder's path. */
const baseName = (path: string): string => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

/**
 * What `GET git/github/account` and `POST git/publish` do in the fixtures, judged as the daemon judges them: `gh` missing or without a login is `503`, a name or a description GitHub would not take and an
 * organization the account is not in are `400`, a name the owner has already is `409`. A repository made stays: publishing the same name again for the same owner is refused.
 */
export class FixtureGitPublish {
    readonly #script: FixtureGitPublishOptions;
    /** What the machine has: the same one the GitHub block of Settings installs into and signs in on. */
    readonly #machine: FixtureMachine | undefined;
    /** The repositories made so far, as `owner/name` in lower case, which GitHub treats as one. */
    readonly #made = new Set<string>();

    constructor(script: FixtureGitPublishOptions = {}, machine?: FixtureMachine) {
        this.#script = script;
        this.#machine = machine;
    }

    async account(): Promise<GitHubAccountResult> {
        if (this.#script.github === 'slow') await sleep(SLOW_MS);

        return this.#account();
    }

    /**
     * Makes the repository of `request` for a folder at `folderPath`, whose checked-out branch is `branch`: `onCreated` is called once it is on GitHub (the caller adds `origin` then), and the answer
     * is what the daemon answers once the branch is published too. The script says how else it ends: a push that fails after the repository was made is `409` with the line that says so.
     */
    async publish(
        request: Pick<GitPublishRequest, 'name' | 'description' | 'private' | 'organization'>,
        { folderPath, branch, onCreated }: { folderPath: string; branch: string; onCreated: (remote: string) => void }
    ): Promise<GitPublishResult> {
        const account = this.#signedIn();
        const { name, description, organization } = request;
        const problem = fixtureRepositoryNameProblem(name);

        if (problem) throw new TransportError(problem, 400);

        if ((description ?? '').length > MAX_DESCRIPTION)
            throw new TransportError(`The description can have at most ${MAX_DESCRIPTION} characters`, 400);

        if (organization !== undefined && !account.organizations.includes(organization))
            throw new TransportError(`${account.login} is not a member of ${organization}`, 400);

        if (this.#script.publish === 'slow') await sleep(SLOW_MS);

        const owner = organization ?? account.login;
        const key = `${owner}/${name}`.toLowerCase();
        const installUrl = 'https://github.com/apps/clowdy-app/installations/new';
        // The refusals of a repository switched to the Clowdy GitHub App, which never creates one.
        if (this.#script.publish === 'create_required') {
            throw new TransportError('Create the repository on GitHub, then grant Clowdy access', 409, undefined, {
                reason: 'create_required',
                owner,
                name,
                createUrl: `https://github.com/new?name=${encodeURIComponent(name)}`,
                installUrl,
            });
        }
        if (this.#script.publish === 'grant_required') {
            throw new TransportError('Grant Clowdy access to this repository', 409, undefined, {
                github: 'grant_required',
                owner,
                name,
                installUrl,
            });
        }
        const own = this.#script.publish === 'taken' && name.toLowerCase() === baseName(folderPath).toLowerCase();

        if (own || this.#made.has(key)) throw new TransportError(`A repository named ${name} already exists`, 409);

        this.#made.add(key);

        const url = `https://github.com/${owner}/${name}`;
        const remote = `${url}.git`;

        onCreated(remote);

        if (this.#script.publish === 'failed')
            throw new TransportError(
                `Created ${owner}/${name} on GitHub, but publishing the branch failed: ${FIXTURE_PUBLISH_PUSH_LINE}`,
                409
            );

        return { url, remote, branch };
    }

    /** What `gh` says, with no wait. */
    #account(): GitHubAccountResult {
        const { github } = this.#script;
        const machine = this.#machine;

        if (machine ? !machine.gh : github === 'no_gh') return { state: 'no_gh' };

        if (machine ? !machine.signedIn : github === 'not_signed_in') return { state: 'not_signed_in' };

        if (github === 'failed') throw new TransportError(FIXTURE_GITHUB_FAILED_LINE, 503);

        return {
            state: 'ready',
            host: 'github.com',
            login: FIXTURE_GITHUB_LOGIN,
            organizations: [...FIXTURE_GITHUB_ORGANIZATIONS],
        };
    }

    /** The signed-in account, or the refusal the daemon gives when there is none. */
    #signedIn(): Extract<GitHubAccountResult, { state: 'ready' }> {
        const account = this.#account();

        if (account.state !== 'ready') throw new TransportError(FIXTURE_GITHUB_SETUP_LINE, 503);

        return account;
    }
}
