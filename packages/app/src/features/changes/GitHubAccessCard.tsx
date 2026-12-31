import { Button } from '@clowdy/components/Button';
import * as m from '@clowdy/i18n/messages';
import { Github } from '@clowdy/icons/logo';

import { useOptionalPlaceTransport } from '../../daemon/usePlaceTransport';
import { useRootStore } from '../../stores';
import { openEffects } from '../openWith';
import { GitHubAppConnection } from '../settings/github/GitHubAppConnection';
import { ForgeCard, ForgeCardHeader } from './ForgeSetupCard';
import { GitHubAccessNotice, GitHubCardAccess } from './GitHubCardAccess';
import { GitHubSetup } from './GitHubSetup';

import type { GitHubAccessController } from '../../shared/useGitHubRepositoryAccess';
import type { PlaceFacts } from './gitFacts';

/**
 * What is missing to reach the repository on GitHub, in context: one card with the choice between GitHub CLI and the GitHub App on top, and under it the next step of the chosen one. Nothing
 * when the chosen one works.
 */
export function GitHubAccessCard({
    facts,
    controller,
    needsSetup,
}: {
    facts: PlaceFacts;
    controller: GitHubAccessController;
    /** GitHub CLI is missing or signed out, which matters only while the repository uses it. */
    needsSetup: boolean;
}) {
    const root = useRootStore();
    const transport = useOptionalPlaceTransport() ?? root.transport;
    const { access, error, loading, switching, recheck } = controller;
    const repository = access && 'owner' in access && access.mode === 'app' ? access : undefined;

    if (!repository && needsSetup) return <GitHubSetup facts={facts} controller={controller} />;
    if (!error && (repository ? repository.state === 'granted' : access?.state !== 'invalid_remote')) return null;

    const icon = <Github size={16} />;
    const connects = repository?.state === 'login_required';
    const grants = repository?.state === 'grant_required';
    const unavailable = repository?.state === 'unavailable';

    return (
        <ForgeCard
            ariaLabel={m.desktop_workspace_github_access()}
            access={<GitHubCardAccess controller={controller} />}
        >
            {connects ? (
                <GitHubAppConnection
                    transport={transport}
                    onChanged={recheck}
                    compact
                    intro={
                        <ForgeCardHeader
                            icon={icon}
                            title={m.desktop_github_app_not_connected()}
                            description={m.desktop_github_app_required()}
                        />
                    }
                />
            ) : grants ? (
                <ForgeCardHeader
                    icon={icon}
                    title={m.desktop_github_app_no_access()}
                    description={`${repository.owner}/${repository.name}`}
                />
            ) : (
                <ForgeCardHeader
                    icon={icon}
                    title={m.desktop_github_access_problem()}
                    description={
                        unavailable
                            ? m.desktop_github_access_read_failed({
                                  repository: `${repository.owner}/${repository.name}`,
                              })
                            : undefined
                    }
                />
            )}
            <GitHubAccessNotice controller={controller} />
            {grants && (
                <Button
                    size="sm"
                    variant="bordered"
                    color="secondary"
                    isDisabled={switching !== undefined}
                    onPress={() => openEffects.openUrl(repository.installUrl)}
                >
                    {m.desktop_github_grant()}
                </Button>
            )}
            {(error || unavailable) && (
                <Button
                    size="sm"
                    variant="bordered"
                    color="secondary"
                    isDisabled={switching !== undefined}
                    isPending={loading}
                    onPress={recheck}
                >
                    {m.desktop_try_again()}
                </Button>
            )}
        </ForgeCard>
    );
}
