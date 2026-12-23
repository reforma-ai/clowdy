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
    /** Installing `gh` also installs the missing Git prerequisite when both installers are available. */
    installGitWithGh?: true;
    /** Absent while `gh` is not installed: there is nobody to ask. */
    signIn?: GitHubSignIn;
    /** The sign-in the daemon runs or has just finished (`gh auth login --web --hostname github.com`): its link and one-time code. */
    signInSession?: AgentSignInSession;
}

/** The body of `POST /v1/github/install`. */
export interface GitHubInstallRequest {
    tool: GitHubToolId;
}
export type GitHubAccessProblem = 'login_required' | 'grant_required' | 'unavailable';

/** The `details` of an error a built-in GitHub operation failed with for lack of access: the problem, the repository, and where the user grants access. */
export interface GitHubAccessDetails {
    github: GitHubAccessProblem;
    /** The GitHub.com repository the operation was for. */
    owner?: string;
    name?: string;
    /** `https://github.com/apps/clowdy-app/installations/new`: where the user installs the app or adds the repository to it. */
    installUrl: string;
}

/** A device authorization in progress: the user opens `verificationUri` and types `userCode` before `expiresAt` (epoch milliseconds). */
export interface GitHubAppAuthorization {
    userCode: string;
    verificationUri: string;
    expiresAt: number;
}

/**
 * The answer of `GET /v1/github/app`: whether the daemon holds a Clowdy GitHub App connection, the device authorization in progress, and how the last one ended when it
 * failed (`expired`: the code ran out; `denied`: the user refused it; `unavailable`: GitHub could not be asked). A cancelled one leaves no failure. Every change is
 * announced with `github.changed`. No token is ever part of it.
 */
export interface GitHubAppStatus {
    connected: boolean;
    /** Waiting for GitHub to issue the device code. */
    authorizing?: boolean;
    authorization?: GitHubAppAuthorization;
    failure?: 'expired' | 'denied' | 'unavailable';
    /** Where the user installs the app on an account or organization, or adds repositories to it. */
    installUrl: string;
}

/** The answer of `POST /v1/github/app/disconnect`: the daemon forgot its credentials; GitHub's own revocation is on this page. */
export interface GitHubAppDisconnectResult {
    revokeUrl: string;
}

/**
 * The answer of `GET /v1/projects/:id/git/github-access?folderId=&workspaceId=`: whether built-in GitHub operations can use the place's `origin`. `not_github`: no origin, or one
 * that names no GitHub.com repository (Git runs as before for it). `invalid_remote`: origin mixes a GitHub repository with other addresses, or a Git rewrite of the person's
 * wins over Clowdy's, so nothing is sent; `detail` says which. Else the repository and its state; `grant_required` and `login_required` come with `installUrl`.
 * It asks GitHub for the installations of the connected account; it never fetches or pushes.
 */
export type GitHubRepositoryAccess =
    | { state: 'not_github' }
    | { state: 'invalid_remote'; detail: string }
    | {
          state: 'granted' | 'login_required' | 'grant_required' | 'unavailable';
          mode: GitHubRepositoryAccessMode;
          owner: string;
          name: string;
          installUrl: string;
      };

/** Explicit transport preference; App access state remains independent */
export type GitHubRepositoryAccessMode = 'app' | 'native';

export interface GitHubRepositoryAccessModeRequest {
    folderId: string;
    workspaceId?: string;
    mode: GitHubRepositoryAccessMode;
    repository: { owner: string; name: string };
}
