import * as m from '@clowdy/i18n/messages';
import { Github } from '@clowdy/icons/logo';
import { reaction } from 'mobx';
import { useEffect } from 'react';

import { useOptionalPlaceTransport } from '../../daemon/usePlaceTransport';
import { useRootStore } from '../../stores';
import { openDeviceSettings } from '../settings/openDeviceSettings';
import { ForgeSetupCard } from './ForgeSetupCard';
import { GitHubAccessNotice, GitHubCardAccess } from './GitHubCardAccess';
import { gitFactsOf } from './gitFacts';

import type { GitHubSetup as GitHubSetupState } from '@clowdy/protocol';
import type { GitHubAccessController } from '../../shared/useGitHubRepositoryAccess';
import type { PlaceFacts } from './gitFacts';

/** What the setup of GitHub says that the pull request read depends on: whether `gh` is there and who it is signed in as. Nothing until Settings has read it. */
const readiness = (setup: GitHubSetupState | undefined): string | undefined =>
    setup && `${setup.gh.installed}:${setup.signIn?.status}:${setup.signIn?.login}`;

/**
 * The sidebar's note that GitHub cannot be asked (`gh` is missing or not signed in): what is missing and the way to Settings > Source control, where it is set up on the machine the daemon
 * runs on, or the switch to the GitHub App, which needs no `gh`. The pull request is read again when that page changes what `gh` is, and on Recheck GitHub for a setup made some other way.
 */
export function GitHubSetup({ facts, controller }: { facts: PlaceFacts; controller?: GitHubAccessController }) {
    const root = useRootStore();
    const transport = useOptionalPlaceTransport() ?? root.transport;
    const status =
        facts.access === 'no_gh'
            ? m.desktop_workspace_github_cli_is_not_installed()
            : m.desktop_workspace_github_cli_is_not_signed_in();
    const { key } = facts;

    const github = root.githubFor(transport);

    useEffect(() => {
        if (github.status === 'idle' && typeof github.refresh === 'function') {
            void github.refresh();
        }
    }, [github]);

    useEffect(
        () =>
            reaction(
                () => readiness(github.setup),
                (_, before) => {
                    if (before !== undefined) gitFactsOf(transport).refresh(key);
                }
            ),
        [github, transport, key]
    );

    return (
        <ForgeSetupCard
            ariaLabel={m.desktop_workspace_github_cli_setup()}
            access={controller && <GitHubCardAccess controller={controller} />}
            notice={controller && <GitHubAccessNotice controller={controller} />}
            icon={<Github size={16} />}
            title={status}
            description={m.desktop_github_required_for_pull_requests()}
            setupLabel={m.desktop_github_setup()}
            recheckLabel={m.desktop_github_recheck()}
            recheckPending={facts.pullRequest.loading}
            onSetup={() => openDeviceSettings(root, 'source-control', transport)}
            onRecheck={() => {
                controller?.recheck();
                gitFactsOf(transport).refresh(key);
            }}
        />
    );
}
