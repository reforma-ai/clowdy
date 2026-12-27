import * as m from '@clowdy/i18n/messages';
import { Gitlab } from '@clowdy/icons/logo';
import { reaction } from 'mobx';
import { useEffect } from 'react';

import { useOptionalPlaceTransport } from '../../daemon/usePlaceTransport';
import { useRootStore } from '../../stores';
import { gitLabHostName } from '../settings/gitlab/gitLabView';
import { openDeviceSettings } from '../settings/openDeviceSettings';
import { ForgeSetupCard } from './ForgeSetupCard';
import { gitFactsOf } from './gitFacts';

import type { GitLabSetup as GitLabSetupState } from '@clowdy/protocol';
import type { PlaceFacts } from './gitFacts';

/** What the setup of GitLab says that the merge request read depends on: whether `glab` is there and who it is signed in as on each host. Nothing until something has read it. */
const readiness = (setup: GitLabSetupState | undefined): string | undefined =>
    setup &&
    `${setup.glab.installed}:${setup.hosts.map(host => `${host.host}=${host.signIn?.status}:${host.signIn?.login}`).join(',')}`;

/** What the note says is missing: the GitLab CLI, or a login on the repository's host. */
export function gitLabSetupStatus(facts: Pick<PlaceFacts, 'access' | 'repo'>): string {
    if (facts.access === 'no_gh') return m.desktop_workspace_gitlab_cli_is_not_installed();

    return facts.repo
        ? `Not signed in to ${gitLabHostName(facts.repo.host)}`
        : m.desktop_workspace_gitlab_cli_is_not_signed_in();
}

/**
 * The sidebar's note that GitLab cannot be asked (`glab` is missing, or not signed in on the repository's host): what is missing and the way to Settings > Source control, where GitLab is set
 * up. The merge request is read again when the GitLab setup changes what `glab` is, and on Recheck GitLab for a setup made some other way (`glab auth login` in a terminal of one's own).
 */
export function GitLabSetup({ facts }: { facts: PlaceFacts }) {
    const root = useRootStore();
    const transport = useOptionalPlaceTransport() ?? root.transport;
    const gitlab = root.gitlabFor(transport);
    const { key } = facts;

    useEffect(() => {
        if (gitlab.status === 'idle' && typeof gitlab.refresh === 'function') {
            void gitlab.refresh();
        }
    }, [gitlab]);

    useEffect(
        () =>
            reaction(
                () => readiness(gitlab.setup),
                (_, before) => {
                    if (before !== undefined) gitFactsOf(transport).refresh(key);
                }
            ),
        [gitlab, transport, key]
    );

    return (
        <ForgeSetupCard
            ariaLabel={m.desktop_workspace_gitlab_cli_setup()}
            icon={<Gitlab size={16} />}
            title={gitLabSetupStatus(facts)}
            description={m.desktop_gitlab_required_for_merge_requests()}
            setupLabel={m.desktop_gitlab_setup()}
            recheckLabel={m.desktop_gitlab_recheck()}
            recheckPending={facts.pullRequest.loading}
            onSetup={() => openDeviceSettings(root, 'source-control', transport)}
            onRecheck={() => gitFactsOf(transport).refresh(key)}
        />
    );
}
