import * as m from '@clowdy/i18n/messages';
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

    if (!setup.glab.installed) return { text: m.desktop_needs_gitlab_cli_first(), tone: 'muted' };
    if (signIn?.status === 'signed-in') {
        return {
            text: signIn.login ? m.desktop_signed_in_as_login({ login: signIn.login }) : m.desktop_signed_in(),
            tone: 'default',
        };
    }

    if (!signIn) return { text: m.desktop_sign_in_status_unavailable(), tone: 'muted' };
    if (signIn.status === 'signed-out')
        return { text: m.desktop_not_signed_in(), tone: 'warning', detail: signIn.detail };

    return { text: m.desktop_sign_in_status_unavailable(), tone: 'muted', detail: signIn.detail };
}

export function isGitLabHostSignedIn(host: GitLabHost): boolean {
    return host.signIn?.status === 'signed-in';
}

/** The host of a repository's GitLab answer as the setup lists it, if it does. */
export function gitLabHostOfSetup(setup: GitLabSetup | undefined, host: string | undefined): GitLabHost | undefined {
    return host === undefined ? undefined : setup?.hosts.find(entry => entry.host === host.toLowerCase());
}
