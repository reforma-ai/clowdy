import { gitAnswer } from '../domain/git';
import { exclusive } from '../domain/workspaces';
import { CommandError, conflict, errorMessage, invalid, unavailable } from '../errors';
import { TtlCache } from '../lib/cache';
import { printedLines, shownLine, writeLine } from './commit';
import { failureOf, RATE_LIMITED, unanswered } from './nativePullRequest';
import { asObject, asString } from './pullRequestRollup';
import { checkGitWrite, runGitWrite } from './remote';
import { workingTreeRoot } from './state';
import { operationUnderWay, switchRepositoryKey } from './switch';

import type { GitErrorDetails, GitHubAccountResult, GitPublishRequest, GitPublishResult } from '@clowdy/protocol';
import type { Place } from '../domain/places';
import type { RunResult } from '../process/run';
import type { Store } from '../store';
import type { PullRequests } from './nativePullRequest';
import type { GitRemote } from './remote';

/** The only host: GitHub Enterprise is not reached. */
const HOST = 'github.com';

/** The remote every repository the app publishes is given. */
const ORIGIN = 'origin';

/** How long the answer about the account is kept: opening the dialog twice in a row asks GitHub once, and a sign-in that changed shows within it. */
const ACCOUNT_TTL_MS = 5000;

/** What `gh` is given to do: a read of GitHub, the creation of a repository (which can take a while), and one local read of its configuration. */
const READ_TIMEOUT_MS = 30_000;
const CREATE_TIMEOUT_MS = 60_000;
const CONFIG_TIMEOUT_MS = 10_000;

/** The most `gh` prints of a read: the organizations of an account are a short list, and a repository's answer is about 10 KB. */
const READ_MAX_CHARS = 1024 * 1024;

/** How long `git remote add` may take: it writes one line of the repository's configuration. */
const REMOTE_ADD_TIMEOUT_MS = 20_000;

/** What the person is told when `gh` cannot be used: it is not on the machine, or it has no login for github.com. */
const SIGN_IN = 'Install GitHub CLI and sign in';

/** What GitHub takes as a name of a repository (`.` and `..` are no name), as the contract has it. */
const NAME = /^[A-Za-z0-9._-]{1,100}$/;

/** The longest description GitHub takes, in characters. */
const MAX_DESCRIPTION = 350;

/** A character that is no part of a line of text (a tab and a line break stay): a program's arguments cannot hold a NUL, and nothing else of these is in a description. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: this is the check for them
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

/** A login of GitHub: letters, digits, `-` and `_`, as an account or an organization is named (the longest is 39). It is part of a path of the API, so nothing else may be in it. */
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;

/** `<owner>/<name>` as GitHub says a repository's full name. */
const FULL_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}\/[A-Za-z0-9._-]{1,100}$/;

/** What the request asks GitHub for, once it is judged. */
interface Wanted {
    name: string;
    description?: string;
    private: boolean;
    organization?: string;
}

/** The repository GitHub made: its full name, its page and the address `origin` is given. */
interface Created {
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

/** What `gh` printed as JSON, nothing when it is none. */
function jsonOf(text: string): Record<string, unknown> | undefined {
    if (!text.trimStart().startsWith('{')) return undefined;

    try {
        return asObject(JSON.parse(text));
    } catch {
        return undefined;
    }
}

/** The first thing GitHub says went wrong in its answer to a refused request, on one line, from what it sent (`errors[0].message`, else `message`). */
function detailOf(stdout: string): string | undefined {
    const body = jsonOf(stdout);
    const errors = Array.isArray(body?.errors) ? body.errors : [];
    const said = asString(asObject(errors[0])?.message) ?? asString(body?.message);

    // One line, cut, without the full stop GitHub ends its sentences with: what the dialog shows has none.
    return said === undefined ? undefined : shownLine(printedLines(said)[0] ?? '').replace(/\.$/, '') || undefined;
}

/** The status `gh` names at the end of its line on a failed request: `gh: Not Found (HTTP 404)`. */
function statusOf(stderr: string): number | undefined {
    const status = /\(HTTP (\d{3})\)/.exec(stderr)?.[1];

    return status === undefined ? undefined : Number(status);
}

/** The repository GitHub made, read from its answer to the creation, with the address `origin` is given in the protocol `gh` uses. Nothing when the answer is not what GitHub sends. */
function createdOf(stdout: string, protocol: 'ssh' | 'https'): Created | undefined {
    const body = jsonOf(stdout);
    const fullName = asString(body?.full_name);

    if (!body || fullName === undefined || !FULL_NAME.test(fullName)) return undefined;

    const remote = asString(body[protocol === 'ssh' ? 'ssh_url' : 'clone_url']);
    const expected = protocol === 'ssh' ? `git@${HOST}:${fullName}.git` : `https://${HOST}/${fullName}.git`;

    // The address goes into the repository's configuration: only the one GitHub's own pattern gives for this repository is taken.
    if (remote === undefined || remote.toLowerCase() !== expected.toLowerCase()) return undefined;

    return { fullName, url: `https://${HOST}/${fullName}`, remote };
}

/** What a request that GitHub did not take is said to be, in words of our own: `invalid` when the person can change it, `unavailable` when they cannot. */
function refusal(run: RunResult, wanted: Wanted): CommandError {
    const failure = failureOf(run, "GitHub didn't create the repository");
    const status = statusOf(run.stderr);
    const detail = detailOf(run.stdout);

    if (!failure.signedIn) return unavailable(SIGN_IN);

    if (status === 422) {
        if (/already exists/i.test(detail ?? run.stderr))
            return conflict(`A repository named ${wanted.name} already exists`);

        return invalid(
            detail === undefined
                ? "GitHub doesn't take this repository"
                : `GitHub doesn't take this repository: ${detail}`
        );
    }

    // A message of ours is better than GitHub's for the two things a person can do about it: the organization is not theirs, or the login of `gh` lacks the right.
    if (status === 404)
        return wanted.organization === undefined
            ? unavailable("The login of GitHub CLI can't create repositories")
            : invalid(`${wanted.organization} isn't an organization you can create a repository in`);

    if (status === 403 && wanted.organization !== undefined && !RATE_LIMITED.test(run.stderr))
        return invalid(`You can't create a repository in ${wanted.organization}`);

    return unavailable(failure.message);
}

export interface GitPublishOptions {
    /** Where the one-at-a-time lines of each place and repository are kept (`exclusive`). */
    store: Store;
    /** What finds `gh`, asks whether it is signed in and runs it: the one the pull request reads use, so `gh` is not looked for or asked twice. */
    pullRequests: Pick<PullRequests, 'access' | 'forgetLogin' | 'runGh'>;
    /** The first-publish push of a branch, and the environment of its git: what the sidebar's own Publish branch runs. */
    remote: Pick<GitRemote, 'environment' | 'pushOnLine'>;
    /** The clock, in milliseconds. */
    now?: () => number;
}

/**
 * Publishes a repository that has no `origin` to github.com, as GitHub Desktop's Publish repository does, through the person's own `gh` and nothing else: no token is read, kept,
 * logged or asked for, the account of `gh` that is active for github.com is the only one used, and `gh`'s own state is never changed (no `gh auth switch`).
 *
 * - `account` is who `gh` is signed in as and the organizations of that account (kept for a few seconds). An organizations read that fails is no organizations, not a failure.
 * - `publish` runs on the place's line of git writes (`writeLine`) and then on the repository's, so two places of one repository (a checkout and its worktree) never make two. The
 *   place is judged first (a repository, no `origin`, a HEAD on a branch with a commit, nothing under way, a branch that is free to be sent to `origin`), then the repository is made on
 *   GitHub (`POST user/repos` or `POST orgs/<organization>/repos`, no `auto_init`), then `origin` is looked at again before it is added (the address in the protocol `gh` is set to use),
 *   then the branch goes with the first-publish push of `GitRemote`, which is the one the sidebar's Publish branch runs, on the line this holds.
 * - A failure after the repository was made is never undone, and says so: `Created <owner>/<name> on GitHub, but publishing the branch failed: <reason>`. `origin` stays set, and the
 *   sidebar offers Publish branch.
 */
export class GitPublish {
    readonly #store: Store;
    readonly #pullRequests: GitPublishOptions['pullRequests'];
    readonly #remote: GitPublishOptions['remote'];
    readonly #accounts: TtlCache<GitHubAccountResult>;
    readonly #stopper = new AbortController();

    constructor({ store, pullRequests, remote, now = Date.now }: GitPublishOptions) {
        this.#store = store;
        this.#pullRequests = pullRequests;
        this.#remote = remote;
        this.#accounts = new TtlCache({ limit: 4, now });
    }

    /** Refuses new requests and ends the `gh` and the git that are running. */
    stop(): void {
        this.#stopper.abort();
    }

    /** Forgets the account that was read: `gh` was installed or somebody signed in (again), so what the next read finds is what counts. */
    forgetAccount(): void {
        this.#accounts.delete(HOST);
    }

    /** `GET /v1/git/github/account`. */
    account(): Promise<GitHubAccountResult> {
        return this.#accounts.get(HOST, async () => {
            const value = await this.#readAccount();

            // Only an account that was found is kept: what was found missing (no `gh`, no login) has its own short memory in `PullRequests`, and is asked again at once after.
            return { value, keepMs: value.state === 'ready' ? ACCOUNT_TTL_MS : 0 };
        });
    }

    async #readAccount(): Promise<GitHubAccountResult> {
        const access = await this.#pullRequests.access(HOST);

        if (access.kind === 'no_gh') return { state: 'no_gh' };

        if (access.kind !== 'ready') return { state: 'not_signed_in' };

        const user = await this.#pullRequests.runGh(
            access.gh,
            ['api', '--hostname', HOST, 'user'],
            READ_TIMEOUT_MS,
            READ_MAX_CHARS
        );
        const failed = unanswered(user, 'GitHub');

        if (failed) throw failed;

        if (user.code !== 0) {
            const failure = failureOf(user, "Couldn't read the GitHub account");

            // The login that was believed good a moment ago is not: ask again next time.
            if (!failure.signedIn) {
                this.#pullRequests.forgetLogin(HOST);

                return { state: 'not_signed_in' };
            }

            throw unavailable(failure.message);
        }

        const login = asString(jsonOf(user.stdout)?.login);

        if (login === undefined || !LOGIN.test(login)) throw unavailable("GitHub's answer couldn't be read");

        return { state: 'ready', host: HOST, login, organizations: await this.#organizations(access.gh) };
    }

    /** The organizations of the active account, by login, in the order GitHub lists them. A read that fails (no `read:org` scope, no answer) is no organizations. */
    async #organizations(gh: string): Promise<string[]> {
        const run = await this.#pullRequests.runGh(
            gh,
            ['api', '--hostname', HOST, 'user/orgs', '--paginate', '--jq', '.[].login'],
            READ_TIMEOUT_MS,
            READ_MAX_CHARS
        );

        if (run.error === 'stopped') throw unavailable('The daemon is stopping');

        if (run.code !== 0 || run.timedOut || run.error !== undefined) return [];

        return [...new Set(printedLines(run.stdout).filter(line => LOGIN.test(line)))];
    }

    /** `POST /v1/projects/:id/git/publish`. */
    async publish(place: Place, request: GitPublishRequest): Promise<GitPublishResult> {
        const wanted = wantedOf(request);

        // On the place's line, so it never overlaps a commit, a push or a second publish there; and on the repository's, so a worktree and its checkout never make two repositories.
        return exclusive(this.#store, writeLine(place), this.#stopper.signal, async () => {
            if (!(await workingTreeRoot(place.path))) throw invalid('The folder is not the root of a git repository');

            const repository = await switchRepositoryKey(place.path);

            return exclusive(this.#store, repository, this.#stopper.signal, () => this.#publishLocked(place, wanted));
        });
    }

    async #publishLocked(place: Place, wanted: Wanted): Promise<GitPublishResult> {
        const branch = await this.#judge(place);
        const access = await this.#pullRequests.access(HOST);

        if (access.kind !== 'ready') throw unavailable(SIGN_IN);

        const protocol = await this.#protocol(access.gh);
        const created = await this.#create(access.gh, wanted, protocol);
        const made = `Created ${created.fullName} on GitHub`;

        // From here the repository is there, and whatever fails is said with that: it is never deleted.
        await this.#connect(place, created, made);

        try {
            if ((await gitAnswer(place.path, ['symbolic-ref', '--quiet', 'HEAD'])) !== `refs/heads/${branch}`)
                throw conflict(`The checkout switched from ${branch}`);

            await this.#remote.pushOnLine(place);
        } catch (error) {
            throw after(made, 'publishing the branch failed', error);
        }

        return { url: created.url, remote: created.remote, branch };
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

    /** The protocol of the addresses of `gh` (`gh config get git_protocol`): `ssh` when it says so, `https` for anything else, which is also what `gh` uses when it is not set. */
    async #protocol(gh: string): Promise<'ssh' | 'https'> {
        const run = await this.#pullRequests.runGh(
            gh,
            ['config', 'get', 'git_protocol', '--host', HOST],
            CONFIG_TIMEOUT_MS
        );

        return run.code === 0 && run.stdout.trim() === 'ssh' ? 'ssh' : 'https';
    }

    /** Makes the repository on GitHub, for the account or its organization, empty (no `auto_init`): the branch goes to it after. */
    async #create(gh: string, wanted: Wanted, protocol: 'ssh' | 'https'): Promise<Created> {
        const endpoint = wanted.organization === undefined ? 'user/repos' : `orgs/${wanted.organization}/repos`;
        const run = await this.#pullRequests.runGh(
            gh,
            [
                'api',
                endpoint,
                '--hostname',
                HOST,
                '--method',
                'POST',
                '-f',
                `name=${wanted.name}`,
                ...(wanted.description === undefined ? [] : ['-f', `description=${wanted.description}`]),
                '-F',
                `private=${wanted.private}`,
            ],
            CREATE_TIMEOUT_MS,
            READ_MAX_CHARS
        );

        if (run.error === 'stopped') throw unavailable('The daemon is stopping');

        if (run.error !== undefined) throw unavailable("Couldn't run gh");

        // A creation that was not answered may have gone through: the person is told to look before they try again.
        if (run.timedOut)
            throw unavailable("GitHub didn't confirm the repository was created, check github.com before trying again");

        if (run.code !== 0) {
            const refused = refusal(run, wanted);

            if (refused.message === SIGN_IN) {
                // The login is no good: the account that was kept for the dialog is not the one `gh` has, so the next read asks again.
                this.#pullRequests.forgetLogin(HOST);
                this.#accounts.delete(HOST);
            }

            throw refused;
        }

        const created = createdOf(run.stdout, protocol);

        if (!created) throw unavailable("GitHub's answer couldn't be read, the repository may have been created");

        return created;
    }

    /** Adds the repository as `origin`, once it is looked at again: it may have been added by somebody else since the check, and then it is theirs. */
    async #connect(place: Place, created: Created, made: string): Promise<void> {
        const cwd = place.path;

        try {
            if ((await gitAnswer(cwd, ['remote', 'get-url', ORIGIN])) !== undefined)
                throw conflict('An origin was added meanwhile, so the repository was not connected');

            const environment = this.#remote.environment;
            const run = await runGitWrite(
                cwd,
                ['remote', 'add', ORIGIN, created.remote],
                await environment.of(cwd, created.remote),
                this.#stopper.signal,
                REMOTE_ADD_TIMEOUT_MS
            );

            checkGitWrite(run, environment, 'adding of the remote', 'add the remote');
        } catch (error) {
            throw after(`${made} (${created.remote})`, 'adding it as origin failed', error);
        }
    }
}

/** What a step that failed after the repository was made says: that it was made, then what failed and why. The code of the failure stays, with its hint. */
function after(made: string, step: string, error: unknown): CommandError {
    if (error instanceof CommandError)
        return new CommandError(error.code, `${made}, but ${step}: ${error.message}`, error.details);

    return unavailable(`${made}, but ${step}: ${errorMessage(error)}`);
}
