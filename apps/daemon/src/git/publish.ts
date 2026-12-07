import { gitAnswer } from '../domain/git';
import { exclusive } from '../domain/workspaces';
import { CommandError, conflict, errorMessage, invalid, unavailable } from '../errors';
import { accessProblemOf, LOGIN as GITHUB_LOGIN, GitHubApi, okBody, UNREADABLE } from '../github/api';
import { GITHUB_INSTALL_URL, GitHubAppError } from '../github/appAuth';
import { TtlCache } from '../lib/cache';
import { shownLine, writeLine } from './commit';
import { asObject, asString } from './pullRequestRollup';
import { checkGitWrite, runGitWrite } from './remote';
import { workingTreeRoot } from './state';
import { operationUnderWay, switchRepositoryKey } from './switch';

import type {
    GitErrorDetails,
    GitHubAccountResult,
    GitPublishDetails,
    GitPublishRequest,
    GitPublishResult,
} from '@clowdy/protocol';
import type { Place } from '../domain/places';
import type { GitHubTokens } from '../github/access';
import type { GitHubCall } from '../github/api';
import type { Store } from '../store';
import type { GitRemote } from './remote';

/** The only host: GitHub Enterprise is not reached. */
const HOST = 'github.com';

/** The remote every repository the app publishes is given. */
const ORIGIN = 'origin';

/** How long the answer about the account is kept: opening the dialog twice in a row asks GitHub once, and a connection that changed shows within it. */
const ACCOUNT_TTL_MS = 5000;

/** The most pages of organizations read (100 each). */
const MAX_ORGANIZATION_PAGES = 10;

/** How long `git remote add` may take: it writes one line of the repository's configuration. */
const REMOTE_ADD_TIMEOUT_MS = 20_000;

/** What GitHub takes as a name of a repository (`.` and `..` are no name), as the contract has it. */
const NAME = /^[A-Za-z0-9._-]{1,100}$/;

/** The longest description GitHub takes, in characters. */
const MAX_DESCRIPTION = 350;

/** A character that is no part of a line of text (a tab and a line break stay). */
// biome-ignore lint/suspicious/noControlCharactersInRegex: this is the check for them
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

/** A login of GitHub: letters, digits and `-`, as an account or an organization is named (the longest is 39). It is part of a path of the API, so nothing else may be in it. */
const LOGIN = GITHUB_LOGIN;

/** `<owner>/<name>` as GitHub says a repository's full name. */
const FULL_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;

/** What the request asks GitHub for, once it is judged. */
interface Wanted {
    name: string;
    description?: string;
    private: boolean;
    organization?: string;
}

/** The repository published into: its full name as GitHub has it, its page and the address `origin` is given. */
interface Target {
    fullName: string;
    url: string;
    remote: string;
}

/** Judges the request before GitHub is asked anything; a name or a description GitHub would not take, or an organization that is no login, is `invalid`. */
function wantedOf(request: GitPublishRequest): Wanted {
    const { name, organization } = request;

    if (!NAME.test(name) || name === '.' || name === '..')
        throw invalid('A name has 1 to 100 letters, digits, dots, dashes and underscores');

    const description = request.description?.trim() ?? '';

    if ([...description].length > MAX_DESCRIPTION)
        throw invalid(`A description has at most ${MAX_DESCRIPTION} characters`);

    if (CONTROL.test(description)) throw invalid('The description has a character GitHub does not take');

    // An empty organization is none, as an absent one is.
    if (organization && !LOGIN.test(organization)) throw invalid('The organization is not a GitHub login');

    return {
        name,
        ...(description !== '' && { description }),
        private: request.private === true,
        ...(organization && { organization }),
    };
}

/** The github.com/new address with the repository prefilled: where the user creates it, since the daemon never does. */
function createUrlOf(owner: string, wanted: Wanted): string {
    const url = new URL('https://github.com/new');
    url.searchParams.set('name', wanted.name);
    url.searchParams.set('owner', owner);
    url.searchParams.set('visibility', wanted.private ? 'private' : 'public');
    if (wanted.description !== undefined) url.searchParams.set('description', wanted.description);
    return url.href;
}

/** The refusal of a repository that is not there to publish into, with what the user does about it. */
function createRequired(owner: string, wanted: Wanted): CommandError {
    const details: GitPublishDetails = {
        reason: 'create_required',
        owner,
        name: wanted.name,
        createUrl: createUrlOf(owner, wanted),
        installUrl: GITHUB_INSTALL_URL,
    };
    return conflict(`Create ${owner}/${wanted.name} on GitHub and grant Clowdy access to it`, details);
}

export interface GitPublishOptions {
    /** Where the one-at-a-time lines of each place and repository are kept (`exclusive`). */
    store: Store;
    /** The GitHub App connection: the account, and the repository's grant, are read with it and nothing else. */
    github: GitHubTokens;
    /** The HTTP client of the API: the global `fetch` unless a test gives one. */
    fetch?: typeof fetch;
    /** The first-publish push of a branch, and the environment of its git: what the sidebar's own Publish branch runs. */
    remote: Pick<GitRemote, 'environment' | 'pushOnLine'>;
    /** The clock, in milliseconds. */
    now?: () => number;
}

/**
 * Publishes a repository that has no `origin` to an existing, empty github.com repository granted to the Clowdy GitHub App, as GitHub Desktop's Publish repository does
 * once a repository exists. The daemon never creates a repository: it has no Administration permission. No `gh`, SSH key or other credential of the machine is used.
 *
 * - `account` is the connected account and its organizations (kept for a few seconds). An organizations read that fails is no organizations, not a failure.
 * - `publish` runs on the place's line of git writes (`writeLine`) and then on the repository's, so two places of one repository never publish twice. The place is judged
 *   first (a repository, no `origin`, a HEAD on a branch with a commit, nothing under way, a branch that is free to be sent to `origin`), then the owner (the organization or
 *   the account), then the repository: granted (else `GitHubAccessDetails`, or `GitPublishDetails` when GitHub shows no such repository), existing and without branches. Then
 *   `origin` is looked at again and set to `https://github.com/<owner>/<name>.git`, and the branch goes with the first-publish push of `GitRemote` on the line this holds.
 * - A push that fails leaves `origin` set, and says so: `Connected <owner>/<name>, but publishing the branch failed: <reason>`. The sidebar offers Publish branch.
 */
export class GitPublish {
    readonly #store: Store;
    readonly #api: GitHubApi;
    readonly #remote: GitPublishOptions['remote'];
    readonly #accounts: TtlCache<GitHubAccountResult>;
    readonly #stopper = new AbortController();

    constructor({ store, github, fetch, remote, now = Date.now }: GitPublishOptions) {
        this.#store = store;
        this.#api = new GitHubApi({ tokens: github, ...(fetch && { fetch }) });
        this.#remote = remote;
        this.#accounts = new TtlCache({ limit: 4, now });
    }

    /** Refuses new requests and ends the requests and the git that are running. */
    stop(): void {
        this.#stopper.abort();
        this.#api.stop();
    }

    /** Forgets the account that was read: an account was connected or disconnected, so what the next read finds is what counts. */
    forgetAccount(): void {
        this.#accounts.delete(HOST);
    }

    /** `GET /v1/git/github/account`. */
    account(): Promise<GitHubAccountResult> {
        return this.#accounts.get(HOST, async () => {
            const value = await this.#readAccount();

            // Only an account that was found is kept: a connection made a moment later shows at once.
            return { value, keepMs: value.state === 'ready' ? ACCOUNT_TTL_MS : 0 };
        });
    }

    async #readAccount(): Promise<GitHubAccountResult> {
        try {
            return await this.#api.account(async call => {
                const login = await loginOf(call);
                return { state: 'ready', host: HOST, login, organizations: await organizationsOf(call) };
            });
        } catch (error) {
            if (accessProblemOf(error) === 'login_required') return { state: 'not_signed_in' };
            throw error;
        }
    }

    /** `POST /v1/projects/:id/git/publish`. */
    async publish(place: Place, request: GitPublishRequest): Promise<GitPublishResult> {
        const wanted = wantedOf(request);

        // On the place's line, so it never overlaps a commit, a push or a second publish there; and on the repository's, so a worktree and its checkout never publish twice.
        return exclusive(this.#store, writeLine(place), this.#stopper.signal, async () => {
            if (!(await workingTreeRoot(place.path))) throw invalid('The folder is not the root of a git repository');

            const repository = await switchRepositoryKey(place.path);

            return exclusive(this.#store, repository, this.#stopper.signal, () => this.#publishLocked(place, wanted));
        });
    }

    async #publishLocked(place: Place, wanted: Wanted): Promise<GitPublishResult> {
        const branch = await this.#judge(place);
        const owner = wanted.organization ?? (await this.#api.account(loginOf));
        const target = await this.#target(owner, wanted);
        const made = `Connected ${target.fullName}`;

        await this.#connect(place, target, made);

        try {
            if ((await gitAnswer(place.path, ['symbolic-ref', '--quiet', 'HEAD'])) !== `refs/heads/${branch}`)
                throw conflict(`The checkout switched from ${branch}`);

            await this.#remote.pushOnLine(place);
        } catch (error) {
            throw after(made, 'publishing the branch failed', error);
        }

        return { url: target.url, remote: target.remote, branch };
    }

    /**
     * The repository to publish into: granted to the app, existing, and with no branch, so the app never pushes into a project that has history by accident. A repository not
     * granted is told apart from one GitHub shows nobody (missing, or private and not granted) by an anonymous read, which carries no credential.
     */
    async #target(owner: string, wanted: Wanted): Promise<Target> {
        try {
            return await this.#api.repository(owner, wanted.name, async call => {
                const found = await call('GET', `/repos/${owner}/${wanted.name}`);
                if (found.status === 404) throw createRequired(owner, wanted);
                const fullName = asString(asObject(okBody(found))?.full_name);
                if (
                    !fullName ||
                    !FULL_NAME.test(fullName) ||
                    fullName.toLowerCase() !== `${owner}/${wanted.name}`.toLowerCase()
                )
                    throw unavailable(UNREADABLE);

                const branches = await call('GET', `/repos/${owner}/${wanted.name}/branches?per_page=1`);
                // GitHub answers an empty repository with no branch, or with 409 `Git Repository is empty`.
                if (branches.status !== 409) {
                    const list = okBody(branches);
                    if (!Array.isArray(list)) throw unavailable(UNREADABLE);
                    if (list.length > 0)
                        throw conflict(`${fullName} already has commits, publish only into an empty repository`);
                }

                return { fullName, url: `https://${HOST}/${fullName}`, remote: `https://${HOST}/${fullName}.git` };
            });
        } catch (error) {
            if (accessProblemOf(error) !== 'grant_required') throw error;
            // GitHub shows a public repository to anybody: one it shows is there and only needs the grant; one it does not is missing or private.
            const shown = await this.#api.anonymous(call => call('GET', `/repos/${owner}/${wanted.name}`));
            if (shown.status === 404) throw createRequired(owner, wanted);
            throw error;
        }
    }

    /** That the place is a repository with no `origin`, on a branch that has a commit, with nothing under way, and the branch is one `origin` can have. Gives the branch. */
    async #judge(place: Place): Promise<string> {
        const cwd = place.path;

        if (!(await workingTreeRoot(cwd))) throw invalid('The folder is not the root of a git repository');

        if ((await gitAnswer(cwd, ['remote', 'get-url', ORIGIN])) !== undefined)
            throw conflict('The repository already has an origin');

        const ref = await gitAnswer(cwd, ['symbolic-ref', '--quiet', 'HEAD']);

        if (!ref?.startsWith('refs/heads/')) throw conflict('HEAD is detached, switch to a branch to publish');

        const branch = ref.slice('refs/heads/'.length);

        if ((await gitAnswer(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'])) === undefined)
            throw conflict(`${branch} has no commits yet`);

        const underWay = await operationUnderWay(cwd);

        if (underWay !== undefined)
            throw conflict(`${underWay} is in progress`, {
                hint: 'Finish or abort it first',
            } satisfies GitErrorDetails);

        // The push refuses a branch that tracks something but `origin`, once the repository is made: it is said before, so none is made for a branch that cannot be sent.
        const [remote, merge] = await Promise.all([
            gitAnswer(cwd, ['config', '--get', `branch.${branch}.remote`]),
            gitAnswer(cwd, ['config', '--get', `branch.${branch}.merge`]),
        ]);

        if (remote !== undefined && merge !== undefined) {
            if (remote !== ORIGIN)
                throw invalid(
                    `${branch} tracks ${remote === '.' ? 'a local branch' : shownLine(remote)}, and only ${ORIGIN} is used`
                );

            if (!merge.startsWith('refs/heads/'))
                throw invalid(`${branch} tracks ${shownLine(merge)}, which is not a branch of ${ORIGIN}`);
        }

        return branch;
    }

    /** Adds the repository as `origin`, once it is looked at again: it may have been added by somebody else since the check, and then it is theirs. */
    async #connect(place: Place, target: Target, made: string): Promise<void> {
        const cwd = place.path;

        try {
            if ((await gitAnswer(cwd, ['remote', 'get-url', ORIGIN])) !== undefined)
                throw conflict('An origin was added meanwhile, so the repository was not connected');

            const environment = this.#remote.environment;
            const run = await runGitWrite(
                cwd,
                ['remote', 'add', ORIGIN, target.remote],
                await environment.of(cwd, target.remote),
                this.#stopper.signal,
                REMOTE_ADD_TIMEOUT_MS
            );

            checkGitWrite(run, environment, 'adding of the remote', 'add the remote');
        } catch (error) {
            throw after(`${made} (${target.remote})`, 'adding it as origin failed', error);
        }
    }
}

/** What a step that failed after `origin` was set says: that it was connected, then what failed and why. The code of the failure stays, with its hint. */
function after(made: string, step: string, error: unknown): CommandError {
    if (error instanceof CommandError)
        return new CommandError(error.code, `${made}, but ${step}: ${error.message}`, error.details);

    return unavailable(`${made}, but ${step}: ${errorMessage(error)}`);
}

/** The connected account's login (`GET /user`). */
async function loginOf(call: GitHubCall): Promise<string> {
    const login = asString(asObject(okBody(await call('GET', '/user'), "Couldn't read the GitHub account"))?.login);

    if (login === undefined || !LOGIN.test(login)) throw unavailable(UNREADABLE);

    return login;
}

/** The organizations of the connected account, by login, in the order GitHub lists them. A read that fails (the app may not see them) is no organizations. */
async function organizationsOf(call: GitHubCall): Promise<string[]> {
    const logins: string[] = [];

    for (let page = 1; page <= MAX_ORGANIZATION_PAGES; page++) {
        let list: unknown;
        try {
            const response = await call('GET', `/user/orgs?per_page=100&page=${page}`);
            list = response.status === 200 ? response.body : undefined;
        } catch (error) {
            // A token GitHub no longer takes is no account at all, and a stop is a stop; anything else is no organizations.
            if (error instanceof GitHubAppError) throw error;
            if (error instanceof CommandError && error.message === 'The daemon is stopping') throw error;
            return [];
        }
        if (!Array.isArray(list)) return [];
        for (const entry of list) {
            const login = asString(asObject(entry)?.login);
            if (login !== undefined && LOGIN.test(login)) logins.push(login);
        }
        if (list.length < 100) break;
    }

    return [...new Set(logins)];
}
