import type { AgentMaintenance, AgentSignInSession } from './agents';
import type { GitHubSignIn } from './github';

/**
 * Settings > Source control > GitLab: the official GitLab CLI (`glab`) on the machine the daemon runs on, the GitLab hosts Clowdy works with, and who `glab` is signed in as on each.
 * `glab` holds every login: no token is read, kept or asked for here. GitLab.com is always a GitLab host; a self-managed instance is one only when the user added its hostname, so
 * no other host is guessed, probed or sent a credential.
 */

/** The hostname of GitLab.com, always a GitLab host. */
export const GITLAB_COM = 'gitlab.com';

/** The GitLab CLI as found on the machine: the shape of `GitHubTool`, for the same card. */
export interface GitLabTool {
    id: 'glab';
    /** `GitLab CLI`. */
    name: string;
    installed: boolean;
    /** The version it printed (`1.117.0`). */
    version?: string;
    /** This machine has an installer for it (Homebrew, winget, a package manager). */
    canInstall?: boolean;
    /** What the installer runs (`brew install glab`), present with `canInstall`. */
    installCommand?: string;
    /** The CLI's official installation instructions. */
    installGuide: string;
    /** The install the daemon runs or ran last. */
    maintenance?: AgentMaintenance;
}

/** One GitLab host and who `glab` is signed in as there. */
export interface GitLabHost {
    /** Lower-case hostname without a port (`gitlab.com`, `gitlab.example.com`). */
    host: string;
    /** GitLab.com, which cannot be removed. */
    builtIn?: true;
    /** Absent while `glab` is not installed. `login` is the GitLab username. */
    signIn?: GitHubSignIn;
    /**
     * How the daemon signs in here: `device` prints a one-time code and a link (GitLab.com); `terminal` runs `glab auth login` in a terminal the user answers, where they choose a token
     * or a browser (a self-managed instance, where device and browser sign-in need an OAuth application of that instance).
     */
    signInMethod: 'device' | 'terminal';
}

/** The answer of `GET /v1/gitlab`. */
export interface GitLabSetup {
    glab: GitLabTool;
    /** GitLab.com first, then the self-managed hosts in the order they were added. */
    hosts: GitLabHost[];
    /** The device sign-in the daemon runs or has just finished, with its link and one-time code. `host` is the host it signs in to. */
    signInSession?: AgentSignInSession & { host: string };
    /** A terminal sign-in the daemon runs or ran last: the host, its state and the terminal it runs in. */
    terminalSignIn?: { host: string; maintenance: AgentMaintenance };
}

/** The body of `POST /v1/gitlab/sign-in`. */
export interface GitLabSignInRequest {
    host: string;
}

/** The body of `POST /v1/gitlab/hosts` and `DELETE /v1/gitlab/hosts`. */
export interface GitLabHostRequest {
    host: string;
}

/** The longest hostname a GitLab host may have. */
export const MAX_GITLAB_HOST = 253;

/**
 * The hostname the user typed, as a GitLab host is kept (`gitlab.example.com`), or nothing when it is not one: lower case, no scheme, path, port, user or space. A pasted address
 * (`https://gitlab.example.com/group/project`) gives its hostname.
 */
export function gitLabHostOf(text: string): string | undefined {
    let value = text.trim().toLowerCase();

    const scheme = /^[a-z][a-z0-9+.-]*:\/\//.exec(value);

    if (scheme) value = value.slice(scheme[0].length);

    value = value.replace(/[/?#].*$/, '');
    if (value.includes('@')) return undefined;
    value = value.replace(/:\d+$/, '').replace(/\.$/, '');

    if (
        value.length === 0 ||
        value.length > MAX_GITLAB_HOST ||
        !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(value)
    )
        return undefined;

    return value;
}

/** Hostnames that are GitHub's and never a GitLab host. */
export const GITHUB_HOSTS: readonly string[] = ['github.com', 'ssh.github.com', 'www.github.com'];
