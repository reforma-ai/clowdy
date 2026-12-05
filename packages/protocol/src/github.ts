import type { AgentMaintenance, AgentSignInSession, SignInStatus } from './agents';

/**
 * Settings > Source control > GitHub: what a clean machine needs to work with GitHub, and how the daemon takes it there. Everything acts on the machine the daemon runs on (a remote
 * Linux server included), through the person's own programs: `git`, and `gh`, which holds the login (no token is read, kept or asked for here, only github.com and the active account).
 * The shapes are the Providers page's: an install is a job in a terminal the person watches (`AgentMaintenance`), a sign-in is a session that prints a link and a one-time code
 * (`AgentSignInSession`).
 */

/** The two programs: `git` for everything in Source control, `gh` for pull requests, Create PR and Publish repository. */
export const GITHUB_TOOL_IDS = ['git', 'gh'] as const;

export type GitHubToolId = (typeof GITHUB_TOOL_IDS)[number];

/** One of the two programs, as found on the machine. */
export interface GitHubTool {
    id: GitHubToolId;
    /** `Git`, `GitHub CLI`. */
    name: string;
    installed: boolean;
    /** The version the program printed, when it is installed (`2.49.0`, `2.98.0`). */
    version?: string;
    /** Whether `POST /v1/github/install` can run here: this machine has an installer for it (a package manager). Pressing the button is the consent. Absent: only the guide. */
    canInstall?: boolean;
    /** What the installer runs, as a person would type it (`brew install gh`), for the tooltip. Present with `canInstall`. */
    installCommand?: string;
    /** The tool's official installation instructions: the way out where there is no installer, and when one fails. */
    installGuide: string;
    /** The install the daemon runs or ran last: a running one with what it printed last, a finished one, and the terminal it runs in. A restart forgets it. */
    maintenance?: AgentMaintenance;
}

/** Who `gh` is signed in as on github.com. `unknown`: the read did not answer (no network, GitHub down); `detail` says why. */
export interface GitHubSignIn {
    status: SignInStatus;
    /** The login of the active account, when signed in (`octocat`, without the `@`). */
    login?: string;
    /** Epoch milliseconds of the read. */
    checkedAt: number;
    detail?: string;
}

/** The answer of `GET /v1/github`. */
export interface GitHubSetup {
    git: GitHubTool;
    gh: GitHubTool;
    /** Absent while `gh` is not installed: there is nobody to ask. */
    signIn?: GitHubSignIn;
    /** The sign-in the daemon runs or has just finished (`gh auth login --web --hostname github.com`): its link and one-time code. */
    signInSession?: AgentSignInSession;
}

/** The body of `POST /v1/github/install`. */
export interface GitHubInstallRequest {
    tool: GitHubToolId;
}
