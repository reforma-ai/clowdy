import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import * as localizedMessages from '@clowdy/i18n/messages';

import { openEffects } from '../openWith';
import { GitHubAppConnection } from '../settings/github/GitHubAppConnection';

import type { GitHubAccessDetails } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

export function gitHubAccessDetails(details: unknown): GitHubAccessDetails | undefined {
    if (!details || typeof details !== 'object' || !('github' in details) || !('installUrl' in details)) return;
    if (!['login_required', 'grant_required', 'unavailable'].includes(String(details.github))) return;
    if (typeof details.installUrl !== 'string') return;
    return details as GitHubAccessDetails;
}

/** Recovery never repeats a write automatically */
export function GitHubAccessActions({ details, transport }: { details: unknown; transport?: Transport }) {
    const access = gitHubAccessDetails(details);
    if (!access) return null;
    if (access.github === 'login_required' && transport) return <GitHubAppConnection transport={transport} />;
    return (
        <>
            <Text variant="sm" color="secondary">
                {access.github === 'unavailable'
                    ? 'GitHub could not verify access — try the operation again when it is available'
                    : `Grant Clowdy access to ${access.owner ?? 'the account'}/${access.name ?? 'repository'}, then retry the operation`}
            </Text>
            {access.github === 'grant_required' && (
                <Button size="sm" variant="bordered" onPress={() => openEffects.openUrl(access.installUrl)}>
                    {localizedMessages.desktop_git_grant_repo_access()}
                </Button>
            )}
        </>
    );
}
