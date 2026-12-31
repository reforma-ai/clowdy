import { Text } from '@clowdy/components/Text';

import { GitHubModeRow } from './GitHubModeMenu';

import type { GitHubAccessController } from '../../shared/useGitHubRepositoryAccess';

/** The choice between GitHub CLI and the GitHub App on top of the access card. Nothing before the repository is known, for another host, and for a member of a shared device. */
export function GitHubCardAccess({ controller }: { controller: GitHubAccessController }) {
    if (controller.restricted || !controller.access || !('owner' in controller.access)) return null;

    return <GitHubModeRow controller={controller} />;
}

/** Why the access could not be read or switched, or what is wrong with the address of `origin`. */
export function GitHubAccessNotice({ controller: { access, error } }: { controller: GitHubAccessController }) {
    if (error)
        return (
            <Text variant="xs" color="danger" select="text" role="alert">
                {error}
            </Text>
        );
    if (access?.state === 'invalid_remote')
        return (
            <Text variant="xs" color="warning">
                {access.detail}
            </Text>
        );
    return null;
}
