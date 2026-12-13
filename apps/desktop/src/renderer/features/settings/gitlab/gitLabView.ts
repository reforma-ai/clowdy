import { GITLAB_COM } from '@clowdy/protocol';

import type { GitLabHost, GitLabSetup } from '@clowdy/protocol';
import type { ToolLine } from '../github/gitHubView';

/** How a GitLab host is named in the app: `GitLab.com` for GitLab's own, the hostname for a self-managed one. */
export function gitLabHostName(host: string): string {
    return host === GITLAB_COM ? 'GitLab.com' : host;
}

/** What a host's row says of the login there, in the words of the GitHub card. `detail` is the daemon's reason, for a note below the sign-in status. */
export function gitLabHostLine(setup: GitLabSetup, host: GitLabHost): ToolLine {
    const { signIn } = host;

    if (!setup.glab.installed) return { text: 'Needs GitLab CLI first', tone: 'muted' };
    if (signIn?.status === 'signed-in') {
        return { text: signIn.login ? `Signed in as @${signIn.login}` : 'Signed in', tone: 'default' };
    }

    if (!signIn) return { text: 'Sign-in status unavailable', tone: 'muted' };
    if (signIn.status === 'signed-out') return { text: 'Not signed in', tone: 'warning', detail: signIn.detail };

    return { text: 'Sign-in status unavailable', tone: 'muted', detail: signIn.detail };
}

export function isGitLabHostSignedIn(host: GitLabHost): boolean {
    return host.signIn?.status === 'signed-in';
}

/** The host of a repository's GitLab answer as the setup lists it, if it does. */
export function gitLabHostOfSetup(setup: GitLabSetup | undefined, host: string | undefined): GitLabHost | undefined {
    return host === undefined ? undefined : setup?.hosts.find(entry => entry.host === host.toLowerCase());
}
