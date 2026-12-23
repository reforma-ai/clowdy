import { FIXTURE_GITHUB_FAILED_LINE, FIXTURE_GITHUB_LOGIN } from './fixtureGitPublish';
import { TransportError } from './transport';

import type {
    AgentMaintenance,
    AgentSignInSession,
    GitHubAppStatus,
    GitHubRepositoryAccess,
    GitHubSetup,
    GitHubSignIn,
    GitHubTool,
    GitHubToolId,
} from '@clowdy/protocol';
import type { FixtureGitHubScript } from './fixtureGitPublish';

/** How the next install of the fixture's `git` or `gh` ends (the page's `&install=`): it never ends (`running`), or it fails with the installer's words (`failed`). Without it, it ends well. */
export type FixtureGitHubInstallScript = 'running' | 'failed';

/** How the next sign-in of the fixture's `gh`, or authorization of the Clowdy GitHub App, ends (the page's `&signin=`): it waits for ever (`running`), or it times out (`failed`). Without it, it ends well. */
export type FixtureGitHubSignInScript = 'running' | 'failed';

export const FIXTURE_GITHUB_INSTALL_SCRIPTS = [
    'running',
    'failed',
] as const satisfies readonly FixtureGitHubInstallScript[];
export const FIXTURE_GITHUB_SIGNIN_SCRIPTS = [
    'running',
    'failed',
] as const satisfies readonly FixtureGitHubSignInScript[];

export interface FixtureGitHubSetupOptions {
    github?: FixtureGitHubScript;
    install?: FixtureGitHubInstallScript;
    signin?: FixtureGitHubSignInScript;
}

/**
 * What the fixture's machine has: the programs, the login, and whether it has an installer for them. One of them is shared by the Publish dialog's account read
 * (`FixtureGitPublish`) and the GitHub block of Settings, so an install and a sign-in made in one show in the other. The page's `&github=` says where it starts.
 */
export interface FixtureMachine {
    git: boolean;
    gh: boolean;
    /** `gh` has a login for github.com. */
    signedIn: boolean;
    /** The optional Clowdy GitHub App is connected. */
    app: boolean;
    installers: boolean;
}

export function fixtureMachine(script: FixtureGitHubScript | undefined): FixtureMachine {
    const gh = script !== 'no_gh' && script !== 'none' && script !== 'no_installer';

    return {
        git: script !== 'no_git' && script !== 'none',
        gh,
        signedIn: gh && script !== 'not_signed_in',
        app: script !== 'not_signed_in',
        installers: script !== 'no_installer',
    };
}

/** How long a step of the fixture's install and sign-in takes: long enough to see its state, short enough not to wait for it. */
export const FIXTURE_GITHUB_STEP_MS = 800;
const SLOW_MS = 2500;

const VERSIONS: Record<GitHubToolId, string> = { git: '2.49.0', gh: '2.98.0' };
const NAMES: Record<GitHubToolId, string> = { git: 'Git', gh: 'GitHub CLI' };
const GUIDES: Record<GitHubToolId, string> = {
    git: 'https://git-scm.com/downloads',
    gh: 'https://github.com/cli/cli#installation',
};

/** What the installer says while it works and what it says when it fails: the log of the window, and the line of the card. */
const WORKING_LOG = (tool: GitHubToolId) =>
    `==> Fetching ${tool}\n==> Pouring ${tool}--${VERSIONS[tool]}.bottle.tar.gz`;
export const FIXTURE_GITHUB_INSTALL_FAILED_LINE = 'Error: no bottle available for this machine';

/** The one-time code and the page of the fixture's sign-in. */
export const FIXTURE_GITHUB_CODE = 'ABCD-1234';
export const FIXTURE_GITHUB_SIGN_IN_URL = 'https://github.com/login/device';
export const FIXTURE_GITHUB_SIGN_IN_FAILED_LINE = 'authentication timed out';

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * What `GET /v1/github` and its commands do in the fixtures: the install of `git` and `gh` and the sign-in of `gh`, over the machine's state (`FixtureMachine`), the way the daemon does them, and
 * the optional Clowdy GitHub App: its authorization, its repository grants and which repositories the person switched to it.
 */
export class FixtureGitHubSetup {
    readonly #machine: FixtureMachine;
    readonly #script: FixtureGitHubSetupOptions;
    readonly #announce: () => void;
    readonly #jobs = new Map<GitHubToolId, AgentMaintenance & { log?: string }>();
    #session: AgentSignInSession | undefined;

    constructor(machine: FixtureMachine, script: FixtureGitHubSetupOptions, announce: () => void) {
        this.#machine = machine;
        this.#script = script;
        this.#announce = announce;
    }

    #authorization: GitHubAppStatus['authorization'];
    #failure: GitHubAppStatus['failure'];
    #generation = 0;
    readonly #grants = new Set(['acme/car-rental', 'acme/clowdy', 'acme/car-rental-api']);
    /** The repositories the person switched to the Clowdy GitHub App; every other one uses Git and GitHub CLI. */
    readonly #app = new Set<string>();

    async readApp(): Promise<GitHubAppStatus> {
        return structuredClone({
            connected: this.#machine.app,
            authorization: this.#authorization,
            failure: this.#failure,
            installUrl: 'https://github.com/apps/clowdy-app/installations/new',
        });
    }

    authorizeApp(): void {
        const generation = ++this.#generation;
        this.#failure = undefined;
        this.#authorization = {
            userCode: FIXTURE_GITHUB_CODE,
            verificationUri: FIXTURE_GITHUB_SIGN_IN_URL,
            expiresAt: Date.now() + 900000,
        };
        this.#announce();
        if (this.#script.signin === 'running') return;
        setTimeout(() => {
            if (generation !== this.#generation) return;
            this.#authorization = undefined;
            if (this.#script.signin === 'failed') this.#failure = 'expired';
            else this.#machine.app = true;
            this.#announce();
        }, FIXTURE_GITHUB_STEP_MS);
    }

    cancelApp(): void {
        ++this.#generation;
        this.#authorization = undefined;
        this.#failure = undefined;
        this.#announce();
    }

    disconnectApp(): void {
        this.cancelApp();
        this.#machine.app = false;
        this.#announce();
    }

    grantRepository(owner: string, name: string): void {
        this.#grants.add(`${owner}/${name}`.toLowerCase());
        this.#announce();
    }

    setRepositoryMode(owner: string, name: string, mode: 'app' | 'native'): void {
        const key = `${owner}/${name}`.toLowerCase();
        if (mode === 'app') this.#app.add(key);
        else this.#app.delete(key);
        this.#announce();
    }

    async repositoryAccess(owner: string, name: string): Promise<GitHubRepositoryAccess> {
        return {
            mode: this.#app.has(`${owner}/${name}`.toLowerCase()) ? 'app' : 'native',
            state: !this.#machine.app
                ? 'login_required'
                : this.#grants.has(`${owner}/${name}`.toLowerCase())
                  ? 'granted'
                  : 'grant_required',
            owner,
            name,
            installUrl: 'https://github.com/apps/clowdy-app/installations/new',
        };
    }

    async read(): Promise<GitHubSetup> {
        if (this.#script.github === 'slow') await sleep(SLOW_MS);

        const signIn = this.#signIn();

        return structuredClone({
            git: this.#tool('git'),
            gh: this.#tool('gh'),
            ...(!this.#machine.git && !this.#machine.gh && this.#machine.installers && { installGitWithGh: true }),
            ...(signIn && { signIn }),
            ...(this.#session && { signInSession: this.#session }),
        });
    }

    install(tool: GitHubToolId): void {
        const name = NAMES[tool];

        if (this.#jobs.get(tool)?.state === 'running')
            throw new TransportError(`${name} is being installed already`, 409);

        if (this.#machine[tool]) throw new TransportError(`${name} is installed already`, 400);

        if (!this.#machine.installers)
            throw new TransportError(`Clowdy has no installer for ${name} on this machine`, 400);

        this.#jobs.set(tool, {
            state: 'running',
            action: 'install',
            message: `Fetching ${tool}`,
            log: WORKING_LOG(tool),
        });
        this.#announce();

        if (this.#script.install === 'running') return;

        setTimeout(() => {
            if (this.#jobs.get(tool)?.state !== 'running') return;

            if (this.#script.install === 'failed') {
                this.#jobs.set(tool, {
                    state: 'failed',
                    action: 'install',
                    message: FIXTURE_GITHUB_INSTALL_FAILED_LINE,
                    log: `${WORKING_LOG(tool)}\n${FIXTURE_GITHUB_INSTALL_FAILED_LINE}`,
                });
            } else {
                if (tool === 'gh') this.#machine.git = true;
                this.#machine[tool] = true;
                this.#jobs.set(tool, { state: 'done', action: 'install', message: `Installed ${VERSIONS[tool]}` });
            }

            this.#announce();
        }, FIXTURE_GITHUB_STEP_MS);
    }

    signIn(): void {
        if (!this.#machine.gh) throw new TransportError(`${NAMES.gh} is not installed`, 400);

        if (this.#session?.step === 'starting' || this.#session?.step === 'waiting')
            throw new TransportError('A sign-in to GitHub CLI is already running', 409);

        const startedAt = Date.now();

        this.#session = { step: 'waiting', url: FIXTURE_GITHUB_SIGN_IN_URL, code: FIXTURE_GITHUB_CODE, startedAt };
        this.#announce();

        if (this.#script.signin === 'running') return;

        setTimeout(() => {
            if (this.#session?.startedAt !== startedAt || this.#session.step !== 'waiting') return;

            if (this.#script.signin === 'failed') {
                this.#session = { step: 'failed', message: FIXTURE_GITHUB_SIGN_IN_FAILED_LINE, startedAt };
            } else {
                this.#machine.signedIn = true;
                this.#session = { step: 'done', startedAt };
            }

            this.#announce();
        }, FIXTURE_GITHUB_STEP_MS);
    }

    cancelSignIn(): void {
        if (this.#session?.step !== 'starting' && this.#session?.step !== 'waiting') return;

        this.#session = { step: 'cancelled', message: 'Sign-in cancelled', startedAt: this.#session.startedAt };
        this.#announce();
    }

    #tool(id: GitHubToolId): GitHubTool {
        const installed = this.#machine[id];
        const job = this.#jobs.get(id);
        // An install that failed is no news once the tool is there.
        const shown = job && !(job.state === 'failed' && installed) ? job : undefined;

        return {
            id,
            name: NAMES[id],
            installed,
            ...(installed && { version: VERSIONS[id] }),
            ...(!installed && this.#machine.installers && { canInstall: true, installCommand: `brew install ${id}` }),
            installGuide: GUIDES[id],
            ...(shown && { maintenance: shown }),
        };
    }

    #signIn(): GitHubSignIn | undefined {
        if (!this.#machine.gh) return undefined;

        const checkedAt = Date.now();

        if (this.#script.github === 'failed')
            return { status: 'unknown', checkedAt, detail: FIXTURE_GITHUB_FAILED_LINE };

        return this.#machine.signedIn
            ? { status: 'signed-in', login: FIXTURE_GITHUB_LOGIN, checkedAt }
            : { status: 'signed-out', checkedAt };
    }
}
