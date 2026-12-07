import { TransportError } from './transport';

import type {
    AgentMaintenance,
    GitHubAppStatus,
    GitHubRepositoryAccess,
    GitHubSetup,
    GitHubTool,
    GitHubToolId,
} from '@clowdy/protocol';
import type { FixtureGitHubScript } from './fixtureGitPublish';

export type FixtureGitHubInstallScript = 'running' | 'failed';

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

    signedIn: boolean;
    installers: boolean;
}

export function fixtureMachine(script: FixtureGitHubScript | undefined): FixtureMachine {
    return {
        git: script !== 'no_git' && script !== 'none',

        signedIn: script !== 'not_signed_in',
        installers: script !== 'no_installer',
    };
}

/** How long a step of the fixture's install and sign-in takes: long enough to see its state, short enough not to wait for it. */
export const FIXTURE_GITHUB_STEP_MS = 800;
const SLOW_MS = 2500;

const VERSIONS: Record<GitHubToolId, string> = { git: '2.49.0' };
const NAMES: Record<GitHubToolId, string> = { git: 'Git' };
const GUIDES: Record<GitHubToolId, string> = {
    git: 'https://git-scm.com/downloads',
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

export class FixtureGitHubSetup {
    readonly #machine: FixtureMachine;
    readonly #script: FixtureGitHubSetupOptions;
    readonly #announce: () => void;
    readonly #jobs = new Map<GitHubToolId, AgentMaintenance & { log?: string }>();

    constructor(machine: FixtureMachine, script: FixtureGitHubSetupOptions, announce: () => void) {
        this.#machine = machine;
        this.#script = script;
        this.#announce = announce;
    }

    #authorization: GitHubAppStatus['authorization'];
    #failure: GitHubAppStatus['failure'];
    #generation = 0;
    readonly #grants = new Set(['acme/car-rental', 'acme/clowdy', 'acme/car-rental-api']);

    async readApp(): Promise<GitHubAppStatus> {
        return structuredClone({
            connected: this.#machine.signedIn,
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
            else this.#machine.signedIn = true;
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
        this.#machine.signedIn = false;
        this.#announce();
    }

    grantRepository(owner: string, name: string): void {
        this.#grants.add(`${owner}/${name}`.toLowerCase());
        this.#announce();
    }

    async repositoryAccess(owner: string, name: string): Promise<GitHubRepositoryAccess> {
        return {
            state: !this.#machine.signedIn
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

        return structuredClone({
            git: this.#tool('git'),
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
                this.#machine[tool] = true;
                this.#jobs.set(tool, { state: 'done', action: 'install', message: `Installed ${VERSIONS[tool]}` });
            }

            this.#announce();
        }, FIXTURE_GITHUB_STEP_MS);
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
}
