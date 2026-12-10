import { gitLabHostOf } from '@clowdy/protocol';

import { gitAnswer } from '../domain/git';
import { exclusive } from '../domain/workspaces';
import { CommandError, conflict, errorMessage, invalid, unavailable } from '../errors';
import { TtlCache } from '../lib/cache';
import { printedLines, shownLine, writeLine } from './commit';
import { parseRemote } from './githubRemote';
import { failureOf, RATE_LIMITED, unanswered } from './nativePullRequest';
import { asObject, asString } from './pullRequestRollup';
import { checkGitWrite, runGitWrite } from './remote';
import { workingTreeRoot } from './state';
import { operationUnderWay, switchRepositoryKey } from './switch';

import type {
    GitErrorDetails,
    GitHubAccountResult,
    GitLabAccountResult,
    GitPublishRequest,
    GitPublishResult,
} from '@clowdy/protocol';
import type { Place } from '../domain/places';
import type { Glab } from '../gitlab/glab';
import type { GitLabHosts } from '../gitlab/hosts';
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
    /** GitLab hosts and the user's `glab`, for publishing to GitLab. */
    gitlab?: {
        hosts: Pick<GitLabHosts, 'has'> & Partial<Pick<GitLabHosts, 'refresh'>>;
        glab: Pick<Glab, 'api' | 'login' | 'find' | 'run' | 'forget'>;
    };
}

/** A GitLab namespace's full path: groups and subgroups. */
const NAMESPACE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/;
/** At most this many pages of groups are read for the dialog. */
const MAX_GROUP_PAGES = 10;

/** What the request asks GitLab for, once it is judged. */
interface WantedGitLab {
    host: string;
    name: string;
    description?: string;
    private: boolean;
    namespace?: string;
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
    readonly #gitlab: GitPublishOptions['gitlab'];
    readonly #gitLabAccounts: TtlCache<GitLabAccountResult>;
    readonly #stopper = new AbortController();

    constructor({ store, pullRequests, remote, now = Date.now, gitlab }: GitPublishOptions) {
        this.#store = store;
        this.#pullRequests = pullRequests;
        this.#remote = remote;
        this.#gitlab = gitlab;
        this.#accounts = new TtlCache({ limit: 4, now });
        this.#gitLabAccounts = new TtlCache({ limit: 16, now });
    }

    /** Refuses new requests and ends the `gh` and the git that are running. */
    stop(): void {
        this.#stopper.abort();
    }

    /** Forgets the account that was read: `gh` was installed or somebody signed in (again), so what the next read finds is what counts. */
    forgetAccount(): void {
        this.#accounts.delete(HOST);
        this.#gitLabAccounts.clear();
    }

    /** `GET /v1/git/gitlab/account?host=`: who `glab` is signed in as on a GitLab host, and the groups where they may create a project. */
    async gitLabAccount(text: string): Promise<GitLabAccountResult> {
        await this.#gitlab?.hosts.refresh?.();
        const host = this.#gitLabHost(text);

        return this.#gitLabAccounts.get(host, async () => {
            const login = await this.#gitlab!.glab.login(host);

            if (!login) return { value: { state: 'no_gh', host }, keepMs: 0 };
            if (!login.signedIn) return { value: { state: 'not_signed_in', host }, keepMs: 0 };

            return {
                value: { state: 'ready', host, login: login.login, groups: await this.#groups(host) },
                keepMs: ACCOUNT_TTL_MS,
            };
        });
    }

    /** A GitLab host the user added, else `invalid`: no other host is asked anything. */
    #gitLabHost(text: string | undefined): string {
        const host = gitLabHostOf(text ?? '');

        if (!this.#gitlab || !host || !this.#gitlab.hosts.has(host)) throw invalid('Add this GitLab host first');

        return host;
    }

    /** The full paths of the groups where the user is at least a Developer, page by page. A read that fails is no groups. */
    async #groups(host: string): Promise<string[]> {
        const groups: string[] = [];

        for (let page = 1; page <= MAX_GROUP_PAGES; page++) {
            const answer = await this.#gitlab!.glab.api(host, [
                `groups?min_access_level=30&order_by=path&sort=asc&per_page=100&page=${page}`,
            ]);

            if (!answer.ok || !Array.isArray(answer.body)) return groups;

            for (const group of answer.body) {
                const path = asString(asObject(group)?.full_path);

                if (path !== undefined && NAMESPACE.test(path)) groups.push(path);
            }

            if (answer.body.length < 100) break;
        }

        return [...new Set(groups)];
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
        if (request.provider === 'gitlab') {
            await this.#gitlab?.hosts.refresh?.();
            const gitlab = this.#wantedGitLab(request);

            return exclusive(this.#store, writeLine(place), this.#stopper.signal, async () => {
                if (!(await workingTreeRoot(place.path)))
                    throw invalid('The folder is not the root of a git repository');

                const repository = await switchRepositoryKey(place.path);

                return exclusive(this.#store, repository, this.#stopper.signal, () =>
                    this.#publishGitLabLocked(place, gitlab)
                );
            });
        }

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

    /** Judges a GitLab request before GitLab is asked anything. */
    #wantedGitLab(request: GitPublishRequest): WantedGitLab {
        const host = this.#gitLabHost(request.host);
        const { name, namespace } = request;

        if (!NAME.test(name) || /^[.-]/.test(name) || /\.(?:git|atom)$/i.test(name))
            throw invalid('A name has 1 to 100 letters, digits, dots, dashes and underscores');

        const description = request.description?.trim() ?? '';

        if ([...description].length > MAX_DESCRIPTION)
            throw invalid(`A description has at most ${MAX_DESCRIPTION} characters`);
        if (CONTROL.test(description)) throw invalid('The description has a character GitLab does not take');
        if (namespace && (namespace.length > 255 || !NAMESPACE.test(namespace)))
            throw invalid('The group is not a GitLab group path');

        return {
            host,
            name,
            ...(description !== '' && { description }),
            private: request.private === true,
            ...(namespace && { namespace }),
        };
    }

    async #publishGitLabLocked(place: Place, wanted: WantedGitLab): Promise<GitPublishResult> {
        const branch = await this.#judge(place);
        const login = await this.#gitlab!.glab.login(wanted.host);

        if (!login?.signedIn) throw unavailable('Install GitLab CLI and sign in');

        const created = await this.#createGitLab(wanted);
        const made = `Created ${created.fullName} on GitLab`;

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

    /** Makes an empty project on GitLab in the namespace (the user's own without one), and gives the address `origin` takes in `glab`'s protocol for the host. */
    async #createGitLab(wanted: WantedGitLab): Promise<Created> {
        const { glab } = this.#gitlab!;
        const { host, namespace } = wanted;
        let namespaceId: number | undefined;

        if (namespace !== undefined) {
            const found = await glab.api(host, [`namespaces/${encodeURIComponent(namespace)}`]);
            const id = found.ok ? asObject(found.body)?.id : undefined;

            if (!found.ok && found.status === 401) throw unavailable('Install GitLab CLI and sign in');
            if (typeof id !== 'number') throw invalid(`${namespace} isn't a group you can create a project in`);
            namespaceId = id;
        }

        const answer = await glab.api(
            host,
            [
                'projects',
                '--method',
                'POST',
                '-f',
                `name=${wanted.name}`,
                '-f',
                `path=${wanted.name}`,
                '-f',
                `visibility=${wanted.private ? 'private' : 'public'}`,
                ...(namespaceId === undefined ? [] : ['-f', `namespace_id=${namespaceId}`]),
                ...(wanted.description === undefined ? [] : ['-f', `description=${wanted.description}`]),
            ],
            CREATE_TIMEOUT_MS
        );

        if (!answer.ok) {
            const said = JSON.stringify(asObject(answer.body)?.message ?? '');

            if (answer.status === 401) {
                glab.forget(host);
                this.#gitLabAccounts.delete(host);

                throw unavailable('Install GitLab CLI and sign in');
            }
            if (answer.status === 400 && /has already been taken/i.test(said))
                throw conflict(`A project named ${wanted.name} already exists`);
            if (answer.status === 400) throw invalid("GitLab doesn't take this project");
            if (answer.status === 403)
                throw namespace === undefined
                    ? unavailable("The login of GitLab CLI can't create projects")
                    : invalid(`You can't create a project in ${namespace}`);
            if (answer.status === 404 && namespace !== undefined)
                throw invalid(`${namespace} isn't a group you can create a project in`);

            throw unavailable("GitLab didn't create the project");
        }

        const body = asObject(answer.body);
        const fullName = asString(body?.path_with_namespace);
        const url = asString(body?.web_url);
        const protocol = await this.#gitLabProtocol(host);
        const remote = asString(body?.[protocol === 'https' ? 'http_url_to_repo' : 'ssh_url_to_repo']);
        const named = remote === undefined ? undefined : parseRemote(remote);

        // The address goes into the repository's configuration: only one that names the project GitLab made is taken.
        if (
            fullName === undefined ||
            url === undefined ||
            !/^https?:\/\//.test(url) ||
            remote === undefined ||
            named === undefined ||
            `${named.owner}/${named.name}`.toLowerCase() !== fullName.toLowerCase() ||
            (protocol === 'https' && named.host.replace(/:\d+$/, '') !== host)
        )
            throw unavailable("GitLab's answer couldn't be read, the project may have been created");

        return { fullName, url, remote };
    }

    /** `glab`'s git protocol for the host: `https` when it says so, `ssh` otherwise, which is `glab`'s own default. */
    async #gitLabProtocol(host: string): Promise<'ssh' | 'https'> {
        const { glab } = this.#gitlab!;
        const program = await glab.find();

        if (program === undefined) return 'ssh';

        const run = await glab.run(program, ['config', 'get', 'git_protocol', '--host', host], CONFIG_TIMEOUT_MS);

        return run.code === 0 && run.stdout.trim() === 'https' ? 'https' : 'ssh';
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
