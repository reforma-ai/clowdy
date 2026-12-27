import { Button } from '@clowdy/components/Button';
import { Card } from '@clowdy/components/Card';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { reaction } from 'mobx';
import { useEffect, useId } from 'react';

import { useOptionalPlaceTransport } from '../../daemon/usePlaceTransport';
import { useRootStore } from '../../stores';
import { gitLabHostName } from '../settings/gitlab/gitLabView';
import { openDeviceSettings } from '../settings/openDeviceSettings';
import styles from './GitHubSetup.module.css';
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
    const gitlab = typeof root.gitlabFor === 'function' ? root.gitlabFor(transport) : root.gitlab;
    const statusId = useId();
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
        <Card
            variant="bordered"
            size="sm"
            padding="md"
            className={styles.group}
            gap="sm"
            align="start"
            role="group"
            aria-label={m.desktop_workspace_gitlab_cli_setup()}
        >
            <Text id={statusId} variant="xs" color="secondary" role="status">
                {gitLabSetupStatus(facts)}
            </Text>
            <Button
                size="sm"
                variant="bordered"
                color="secondary"
                aria-describedby={statusId}
                onPress={() => openDeviceSettings(root, 'source-control', transport)}
            >
                {m.desktop_gitlab_setup()}
            </Button>
            <Button
                size="sm"
                variant="bordered"
                color="secondary"
                isDisabled={facts.pullRequest.loading}
                onPress={() => gitFactsOf(transport).refresh(key)}
            >
                {m.desktop_gitlab_recheck()}
            </Button>
        </Card>
    );
}
