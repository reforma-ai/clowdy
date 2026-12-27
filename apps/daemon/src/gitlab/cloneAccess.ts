import { GLAB_NEVER_INHERITED_NAMES } from './glab';

import type { Glab } from './glab';
import type { GitLabHosts } from './hosts';

/** What a clone may use of the user's GitLab when git's own access did not do (`cloneWithFallbacks`). Hosts are hostnames, without a port. */
export interface GitLabCloneAccess {
    /** Whether the host is GitLab.com, one the user added, or one `glab` is signed in to: no other host is asked for anything. */
    isGitLab: (host: string) => Promise<boolean>;
    /** The `glab` that is signed in to the host, which git asks for the password. */
    signedInGlab: (host: string) => Promise<string | undefined>;
}

/**
 * What goes before `glab` in a credential helper that stays in a repository: whoever runs git there later (a fetch of the daemon, an agent) may have a token in its environment, which `glab` would
 * answer with for every host.
 */
export const GLAB_HELPER_ENV = `env ${GLAB_NEVER_INHERITED_NAMES.map(name => `-u ${name}`).join(' ')}`;

export function gitLabCloneAccess(
    glab: Pick<Glab, 'find' | 'login'>,
    hosts: Pick<GitLabHosts, 'has' | 'refresh'>
): GitLabCloneAccess {
    return {
        isGitLab: async host => {
            if (!hosts.has(host)) await hosts.refresh(host);

            return hosts.has(host);
        },
        signedInGlab: async host => {
            const login = await glab.login(host).catch(() => undefined);

            return login?.signedIn ? glab.find() : undefined;
        },
    };
}
