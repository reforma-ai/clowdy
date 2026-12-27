import { GITHUB_HOSTS, GITLAB_COM, gitLabHostOf } from '@clowdy/protocol';

import { FIXTURE_GITHUB_CODE, FIXTURE_GITHUB_INSTALL_FAILED_LINE, FIXTURE_GITHUB_STEP_MS } from './fixtureGitHubSetup';
import { FIXTURE_PUBLISH_PUSH_LINE, fixtureRepositoryNameProblem } from './fixtureGitPublish';
import { TransportError } from './transport';

import type {
    AgentMaintenance,
    AgentSignInSession,
    GitHubSignIn,
    GitLabAccountResult,
    GitLabSetup,
    GitLabTool,
    GitPublishRequest,
    GitPublishResult,
} from '@clowdy/protocol';
import type { FixtureGitHubInstallScript, FixtureGitHubSignInScript } from './fixtureGitHubSetup';
import type { FixturePublishScript } from './fixtureGitPublish';

/**
 * What the fixture's GitLab machine starts as (the page's `&gitlab=`): `glab` is installed and signed in on GitLab.com and on the self-managed host the fixture adds (`ready`, the default), the read
 * takes a while (`slow`), `glab` is not installed (`no_glab`), it is installed with no login on either host (`not_signed_in`), it cannot tell who is signed in (`failed`), or it is missing and the
 * machine has no installer for it (`no_installer`, which shows the guide).
 */
export type FixtureGitLabScript = 'ready' | 'slow' | 'no_glab' | 'not_signed_in' | 'failed' | 'no_installer';

export const FIXTURE_GITLAB_SCRIPTS = [
    'slow',
    'no_glab',
    'not_signed_in',
    'failed',
    'no_installer',
] as const satisfies readonly FixtureGitLabScript[];

/**
 * Where the fixture's repositories are (the page's `&forge=`): their `origin` is on GitLab.com (`gitlab`) or on the fixture's self-managed host (`gitlab_self`), so the pull requests the page's `&pr=`
 * scripts are merge requests, or on Bitbucket (`bitbucket`), whose pull requests are not read. Without it they are on GitHub.
 */
export type FixtureForgeScript = 'gitlab' | 'gitlab_self' | 'bitbucket';

export const FIXTURE_FORGE_SCRIPTS = [
    'gitlab',
    'gitlab_self',
    'bitbucket',
] as const satisfies readonly FixtureForgeScript[];

/** The self-managed GitLab host the fixture's machine has added, and the user `glab` is signed in as there and on GitLab.com. */
export const FIXTURE_GITLAB_SELF_HOST = 'gitlab.acme.dev';
export const FIXTURE_GITLAB_LOGIN = 'dev';
export const FIXTURE_GITLAB_SELF_LOGIN = 'dana';
/** The groups each host lists for the login, in the order GitLab lists them. */
export const FIXTURE_GITLAB_GROUPS: Readonly<Record<string, readonly string[]>> = {
    [GITLAB_COM]: ['acme', 'acme/platform'],
    [FIXTURE_GITLAB_SELF_HOST]: ['infra'],
};
export const FIXTURE_GITLAB_SIGN_IN_URL = 'https://gitlab.com/oauth/device';
export const FIXTURE_GITLAB_FAILED_LINE = 'GitLab CLI did not answer in time';
export const FIXTURE_GITLAB_SIGN_IN_FAILED_LINE = 'authentication timed out';
/** What the terminal of a self-managed sign-in shows while `glab auth login` waits for its answers. */
export const FIXTURE_GITLAB_TERMINAL_LINE = 'How would you like to sign in? Token or Web';

/** Whether a fixture repository's host is a GitLab host: GitLab.com or the fixture's own self-managed host. */
export function isFixtureGitLabHost(host: string | undefined): boolean {
    return host === GITLAB_COM || host === FIXTURE_GITLAB_SELF_HOST;
}

const NAME = 'GitLab CLI';
const VERSION = '1.117.0';
const GUIDE = 'https://gitlab.com/gitlab-org/cli#installation';
const SLOW_MS = 2500;
const MAX_DESCRIPTION = 2000;

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export interface FixtureGitLabOptions {
    gitlab?: FixtureGitLabScript;
    install?: FixtureGitHubInstallScript;
    signin?: FixtureGitHubSignInScript;
    publish?: FixturePublishScript;
}

/**
 * What `GET /v1/gitlab`, its commands, `GET git/gitlab/account` and a publish to GitLab do in the fixtures, over one GitLab machine: whether `glab` is installed, the hosts the user added and the
 * login on each. GitLab.com signs in with a one-time code, a self-managed host in a terminal, as the daemon does.
 */
export class FixtureGitLab {
    readonly #script: FixtureGitLabOptions;
    readonly #announce: () => void;
    #installed: boolean;
    readonly #installers: boolean;
    readonly #hosts: string[] = [GITLAB_COM, FIXTURE_GITLAB_SELF_HOST];
    readonly #signedIn = new Set<string>();
    #install: (AgentMaintenance & { log?: string }) | undefined;
    #session: (AgentSignInSession & { host: string }) | undefined;
    #terminal: { host: string; maintenance: AgentMaintenance } | undefined;
    readonly #made = new Set<string>();

    constructor(script: FixtureGitLabOptions, announce: () => void) {
        this.#script = script;
        this.#announce = announce;
        this.#installed = script.gitlab !== 'no_glab' && script.gitlab !== 'no_installer';
        this.#installers = script.gitlab !== 'no_installer';

        if (this.#installed && script.gitlab !== 'not_signed_in') {
            this.#signedIn.add(GITLAB_COM);
            this.#signedIn.add(FIXTURE_GITLAB_SELF_HOST);
        }
    }

    async read(): Promise<GitLabSetup> {
        if (this.#script.gitlab === 'slow') await sleep(SLOW_MS);

        return structuredClone({
            glab: this.#tool(),
            hosts: this.#hosts.map(host => {
                const signIn = this.#signInOf(host);

                return {
                    host,
                    ...(host === GITLAB_COM && { builtIn: true as const }),
                    ...(signIn && { signIn }),
                    signInMethod: host === GITLAB_COM ? ('device' as const) : ('terminal' as const),
                };
            }),
            ...(this.#session && { signInSession: this.#session }),
            ...(this.#terminal && { terminalSignIn: this.#terminal }),
        });
    }

    install(): void {
        if (this.#install?.state === 'running') throw new TransportError(`${NAME} is being installed already`, 409);
        if (this.#installed) throw new TransportError(`${NAME} is installed already`, 400);
        if (!this.#installers) throw new TransportError(`Clowdy has no installer for ${NAME} on this machine`, 400);

        const log = `==> Fetching glab\n==> Pouring glab--${VERSION}.bottle.tar.gz`;

        this.#install = { state: 'running', action: 'install', message: 'Fetching glab', log };
        this.#announce();

        if (this.#script.install === 'running') return;

        setTimeout(() => {
            if (this.#install?.state !== 'running') return;

            if (this.#script.install === 'failed') {
                this.#install = {
                    state: 'failed',
                    action: 'install',
                    message: FIXTURE_GITHUB_INSTALL_FAILED_LINE,
                    log: `${log}\n${FIXTURE_GITHUB_INSTALL_FAILED_LINE}`,
                };
            } else {
                this.#installed = true;
                this.#install = { state: 'done', action: 'install', message: `Installed ${VERSION}` };
            }

            this.#announce();
        }, FIXTURE_GITHUB_STEP_MS);
    }

    signIn(text: string): void {
        const host = gitLabHostOf(text);

        if (!host || !this.#hosts.includes(host)) throw new TransportError('Add this GitLab host first', 400);
        if (!this.#installed) throw new TransportError(`${NAME} is not installed`, 400);

        if (host === GITLAB_COM) {
            if (this.#session?.step === 'starting' || this.#session?.step === 'waiting')
                throw new TransportError('A sign-in to GitLab CLI is already running', 409);

            const startedAt = Date.now();

            this.#session = {
                step: 'waiting',
                url: FIXTURE_GITLAB_SIGN_IN_URL,
                code: FIXTURE_GITHUB_CODE,
                startedAt,
                host,
            };
            this.#announce();

            if (this.#script.signin === 'running') return;

            setTimeout(() => {
                if (this.#session?.startedAt !== startedAt || this.#session.step !== 'waiting') return;

                if (this.#script.signin === 'failed') {
                    this.#session = { step: 'failed', message: FIXTURE_GITLAB_SIGN_IN_FAILED_LINE, startedAt, host };
                } else {
                    this.#signedIn.add(host);
                    this.#session = { step: 'done', startedAt, host };
                }

                this.#announce();
            }, FIXTURE_GITHUB_STEP_MS);

            return;
        }

        if (this.#terminal?.maintenance.state === 'running')
            throw new TransportError('A sign-in to GitLab is already running', 409);

        const log = `$ glab auth login --hostname ${host}\n? ${FIXTURE_GITLAB_TERMINAL_LINE}`;

        this.#terminal = {
            host,
            maintenance: { state: 'running', action: 'install', message: FIXTURE_GITLAB_TERMINAL_LINE, log },
        };
        this.#announce();

        if (this.#script.signin === 'running') return;

        setTimeout(() => {
            if (this.#terminal?.host !== host || this.#terminal.maintenance.state !== 'running') return;

            if (this.#script.signin === 'failed') {
                this.#terminal = {
                    host,
                    maintenance: {
                        state: 'failed',
                        action: 'install',
                        message: FIXTURE_GITLAB_SIGN_IN_FAILED_LINE,
                        log,
                    },
                };
            } else {
                this.#signedIn.add(host);
                this.#terminal = { host, maintenance: { state: 'done', action: 'install', message: 'Signed in' } };
            }

            this.#announce();
        }, FIXTURE_GITHUB_STEP_MS);
    }

    cancelSignIn(): void {
        if (this.#session?.step === 'starting' || this.#session?.step === 'waiting') {
            const { startedAt, host } = this.#session;

            this.#session = { step: 'cancelled', message: 'Sign-in cancelled', startedAt, host };
        }

        if (this.#terminal?.maintenance.state === 'running')
            this.#terminal = {
                host: this.#terminal.host,
                maintenance: { state: 'failed', action: 'install', message: 'Sign-in cancelled' },
            };

        this.#announce();
    }

    async addHost(text: string): Promise<GitLabSetup> {
        const host = gitLabHostOf(text);

        if (!host) throw new TransportError('Enter a hostname such as gitlab.example.com', 400);
        if (host === GITLAB_COM) throw new TransportError('GitLab.com is always a GitLab host', 400);
        if (GITHUB_HOSTS.includes(host)) throw new TransportError('This is a GitHub host', 400);
        if (!this.#hosts.includes(host)) this.#hosts.push(host);

        this.#announce();

        return this.read();
    }

    async removeHost(text: string): Promise<GitLabSetup> {
        const host = gitLabHostOf(text);

        if (host === GITLAB_COM) throw new TransportError('GitLab.com cannot be removed', 400);

        const index = host ? this.#hosts.indexOf(host) : -1;

        if (index >= 0) this.#hosts.splice(index, 1);

        this.#announce();

        return this.read();
    }

    async account(host: string): Promise<GitLabAccountResult> {
        if (this.#script.gitlab === 'slow') await sleep(SLOW_MS);

        return this.#account(host);
    }

    /**
     * Makes the project of `request` on its GitLab host, in the group it names or the login's own namespace: `onCreated` is called once the project is there (the caller adds `origin`). The page's
     * `&publish=` says how else it ends, as for GitHub.
     */
    async publish(
        request: Pick<GitPublishRequest, 'name' | 'description' | 'private' | 'host' | 'namespace'>,
        { folderPath, branch, onCreated }: { folderPath: string; branch: string; onCreated: (remote: string) => void }
    ): Promise<GitPublishResult> {
        const host = request.host ?? GITLAB_COM;
        const account = this.#account(host);

        if (account.state !== 'ready') throw new TransportError(`Install GitLab CLI and sign in to ${host}`, 503);

        const { name, description, namespace } = request;
        const problem = fixtureRepositoryNameProblem(name);

        if (problem) throw new TransportError(problem, 400);
        if ((description ?? '').length > MAX_DESCRIPTION)
            throw new TransportError(`The description can have at most ${MAX_DESCRIPTION} characters`, 400);
        if (namespace !== undefined && !account.groups.includes(namespace))
            throw new TransportError(`${account.login} cannot create projects in ${namespace}`, 400);
        if (this.#script.publish === 'slow') await sleep(SLOW_MS);

        const owner = namespace ?? account.login;
        const key = `${host}/${owner}/${name}`.toLowerCase();
        const folder = folderPath.split(/[\\/]/).filter(Boolean).at(-1) ?? folderPath;

        if ((this.#script.publish === 'taken' && name.toLowerCase() === folder.toLowerCase()) || this.#made.has(key))
            throw new TransportError(`A project named ${name} already exists in ${owner}`, 409);

        this.#made.add(key);

        const url = `https://${host}/${owner}/${name}`;
        const remote = `git@${host}:${owner}/${name}.git`;

        onCreated(remote);

        if (this.#script.publish === 'failed')
            throw new TransportError(
                `Created ${owner}/${name} on GitLab, but publishing the branch failed: ${FIXTURE_PUBLISH_PUSH_LINE}`,
                409
            );

        return { url, remote, branch };
    }

    #account(host: string): GitLabAccountResult {
        if (!this.#installed) return { state: 'no_gh', host };
        if (!this.#hosts.includes(host) || !this.#signedIn.has(host)) return { state: 'not_signed_in', host };
        if (this.#script.gitlab === 'failed') throw new TransportError(FIXTURE_GITLAB_FAILED_LINE, 503);

        return {
            state: 'ready',
            host,
            login: host === GITLAB_COM ? FIXTURE_GITLAB_LOGIN : FIXTURE_GITLAB_SELF_LOGIN,
            groups: [...(FIXTURE_GITLAB_GROUPS[host] ?? [])],
        };
    }

    #tool(): GitLabTool {
        // An install that failed is no news once the tool is there.
        const shown =
            this.#install && !(this.#install.state === 'failed' && this.#installed) ? this.#install : undefined;

        return {
            id: 'glab',
            name: NAME,
            installed: this.#installed,
            ...(this.#installed && { version: VERSION }),
            ...(!this.#installed && this.#installers && { canInstall: true, installCommand: 'brew install glab' }),
            installGuide: GUIDE,
            ...(shown && { maintenance: shown }),
        };
    }

    #signInOf(host: string): GitHubSignIn | undefined {
        if (!this.#installed) return undefined;

        const checkedAt = Date.now();

        if (this.#script.gitlab === 'failed')
            return { status: 'unknown', checkedAt, detail: FIXTURE_GITLAB_FAILED_LINE };

        return this.#signedIn.has(host)
            ? {
                  status: 'signed-in',
                  login: host === GITLAB_COM ? FIXTURE_GITLAB_LOGIN : FIXTURE_GITLAB_SELF_LOGIN,
                  checkedAt,
              }
            : { status: 'signed-out', checkedAt };
    }
}
