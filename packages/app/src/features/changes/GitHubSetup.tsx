import { Button } from '@clowdy/components/Button';
import { Card } from '@clowdy/components/Card';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { reaction } from 'mobx';
import { useEffect, useId } from 'react';

import { useOptionalPlaceTransport } from '../../daemon/usePlaceTransport';
import { useRootStore } from '../../stores';
import { openDeviceSettings } from '../settings/openDeviceSettings';
import styles from './GitHubSetup.module.css';
import { gitFactsOf } from './gitFacts';

import type { GitHubSetup as GitHubSetupState } from '@clowdy/protocol';
import type { PlaceFacts } from './gitFacts';

/** What the setup of GitHub says that the pull request read depends on: whether `gh` is there and who it is signed in as. Nothing until Settings has read it. */
const readiness = (setup: GitHubSetupState | undefined): string | undefined =>
    setup && `${setup.gh.installed}:${setup.signIn?.status}:${setup.signIn?.login}`;

/**
 * The sidebar's note that GitHub cannot be asked (`gh` is missing or not signed in): what is missing and the way to Settings > Source control, where it is set up on the machine the daemon
 * runs on. The pull request is read again when that page changes what `gh` is, and on Recheck GitHub for a setup made some other way.
 */
export function GitHubSetup({ facts }: { facts: PlaceFacts }) {
    const root = useRootStore();
    const transport = useOptionalPlaceTransport() ?? root.transport;
    const statusId = useId();
    const status =
        facts.access === 'no_gh'
            ? m.desktop_workspace_github_cli_is_not_installed()
            : m.desktop_workspace_github_cli_is_not_signed_in();
    const { key } = facts;

    const github = typeof root.githubFor === 'function' ? root.githubFor(transport) : root.github;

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
        <Card
            variant="bordered"
            size="sm"
            padding="md"
            className={styles.group}
            gap="sm"
            align="start"
            role="group"
            aria-label={m.desktop_workspace_github_cli_setup()}
        >
            <Text id={statusId} variant="xs" color="secondary" role="status">
                {status}
            </Text>
            <Button
                size="sm"
                variant="bordered"
                color="secondary"
                aria-describedby={statusId}
                onPress={() => openDeviceSettings(root, 'source-control', transport)}
            >
                {m.desktop_github_setup()}
            </Button>
            <Button
                size="sm"
                variant="bordered"
                color="secondary"
                isDisabled={facts.pullRequest.loading}
                onPress={() => gitFactsOf(transport).refresh(key)}
            >
                {m.desktop_github_recheck()}
            </Button>
        </Card>
    );
}
