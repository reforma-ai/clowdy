import { Button } from '@clowdy/components/Button';
import { Menu, MenuItem } from '@clowdy/components/List';
import { SplitButton } from '@clowdy/components/SplitButton';
import { Text } from '@clowdy/components/Text';
import { Github } from '@clowdy/icons/logo';
import { errorMessage } from '@clowdy/lib';
import { runInAction } from 'mobx';
import { useId } from 'react';

import { TransportError } from '../../daemon/transport';
import { useRootStore } from '../../stores';
import { openEffects } from '../openWith';
import { CommitCountBadge } from './CommitCountBadge';
import styles from './CreatePullRequest.module.css';
import { canCreatePullRequest, commitsWords, gitHubPullRequestLink, gitLabMergeRequestLink } from './changesActions';
import { gitFactsOf, placeRef } from './gitFacts';
import { currentPullRequestAttribution } from './sourceControlPreferences';
import { useRemoteActions } from './useRemoteActions';

import type { PlaceFacts } from './gitFacts';

/** Creates a described PR for the published branch, and refreshes the place after the request. */
export function CreatePullRequest({ facts }: { facts: PlaceFacts }) {
    const comparisonId = useId();
    const { transport } = useRootStore();
    const remote = useRemoteActions(facts);
    const status = facts.status.value;
    const gitLabLink = gitLabMergeRequestLink(status, facts.repo);

    if (gitLabLink && facts.github?.gitLabCreate === true && facts.access === 'unsupported') {
        const disabled =
            remote.busy ||
            facts.status.stale ||
            facts.status.loading ||
            facts.pullRequest.stale ||
            facts.pullRequest.loading;
        return (
            <Button
                variant="bordered"
                color="secondary"
                size="sm"
                className={styles.button}
                isDisabled={disabled}
                aria-label="Create merge request"
                tooltip="Open GitLab to create a merge request"
                tooltipPlacement="bottom"
                onPress={() => {
                    if (
                        !remote.busy &&
                        !facts.status.stale &&
                        !facts.status.loading &&
                        !facts.pullRequest.stale &&
                        !facts.pullRequest.loading &&
                        facts.github?.gitLabCreate === true &&
                        gitLabMergeRequestLink(facts.status.value, facts.repo) === gitLabLink
                    )
                        openEffects.openUrl(gitLabLink);
                }}
            >
                <Text truncate>Create merge request</Text>
            </Button>
        );
    }

    const gitHubLink = gitHubPullRequestLink(status, facts.repo);
    const browserAvailable = !!gitHubLink && facts.github?.gitHubCreate === true && facts.pullRequest.settled;
    const browserDisabled =
        remote.busy ||
        facts.creatingPullRequest ||
        facts.status.stale ||
        facts.status.loading ||
        facts.pullRequest.stale ||
        facts.pullRequest.loading;
    const openBrowser = () => {
        if (
            gitHubLink &&
            !remote.busy &&
            !facts.creatingPullRequest &&
            !facts.status.stale &&
            !facts.status.loading &&
            !facts.pullRequest.stale &&
            !facts.pullRequest.loading &&
            facts.github?.gitHubCreate === true &&
            gitHubPullRequestLink(facts.status.value, facts.repo) === gitHubLink
        )
            openEffects.openUrl(gitHubLink);
    };
    const browserButton = browserAvailable && (
        <Button
            variant="bordered"
            color="secondary"
            size="sm"
            className={styles.button}
            aria-label="Create pull request on GitHub"
            tooltip="Open GitHub to create a pull request"
            tooltipPlacement="bottom"
            isDisabled={browserDisabled}
            onPress={openBrowser}
        >
            <Text truncate>Create PR on GitHub</Text>
        </Button>
    );

    if (
        status?.isRepository !== true ||
        status.head.kind !== 'branch' ||
        status.base.state !== 'ready' ||
        !facts.pullRequest.settled ||
        facts.access !== 'ready' ||
        !canCreatePullRequest(status)
    ) {
        return browserButton || null;
    }

    const { name: branch, commit } = status.head;
    const { name: baseName, commit: baseCommit, ahead } = status.base;
    const comparison = ahead ? `${commitsWords(ahead)} to include in the pull request` : undefined;
    const create = async () => {
        const current = facts.status.value;
        if (
            remote.busy ||
            facts.creatingPullRequest ||
            facts.status.stale ||
            facts.status.loading ||
            !current?.isRepository ||
            current.head.kind !== 'branch' ||
            current.head.name !== branch ||
            current.head.commit !== commit ||
            current.base.state !== 'ready' ||
            current.base.name !== baseName ||
            current.base.commit !== baseCommit
        )
            return;
        runInAction(() => {
            facts.creatingPullRequest = true;
            facts.pullRequestFailure = undefined;
        });
        try {
            await transport.createGitPullRequest(facts.key.projectId, placeRef(facts.key), {
                branch,
                commit,
                base: { name: baseName, commit: baseCommit },
                attribution: await currentPullRequestAttribution(transport),
            });
        } catch (error) {
            runInAction(() => {
                facts.pullRequestFailure = {
                    message: errorMessage(error),
                    ...(error instanceof TransportError && error.hint !== undefined && { hint: error.hint }),
                };
            });
        } finally {
            runInAction(() => {
                facts.creatingPullRequest = false;
            });
            gitFactsOf(transport).refresh(facts.key);
        }
    };

    const label = facts.creatingPullRequest ? 'Creating PR' : 'Generate PR';
    const content = (
        <>
            {!facts.creatingPullRequest && <Github size={14} aria-hidden="true" />}
            <Text truncate>{label}</Text>
            {!facts.creatingPullRequest && ahead > 0 && <CommitCountBadge direction="up" count={ahead} />}
        </>
    );
    const main = {
        variant: 'bordered' as const,
        color: 'secondary' as const,
        size: 'sm' as const,
        isPending: facts.creatingPullRequest,
        isDisabled: (remote.busy || facts.status.stale || facts.status.loading) && !facts.creatingPullRequest,
        'aria-label': 'Generate PR',
        'aria-describedby': comparison ? comparisonId : undefined,
        tooltip: 'AI writes the title and description, then creates the pull request',
        tooltipPlacement: 'bottom' as const,
        onPress: () => void create(),
    };

    return (
        <>
            {comparison && (
                <span id={comparisonId} hidden>
                    {comparison}
                </span>
            )}
            <SplitButton
                {...main}
                fullWidth
                showMenu={browserAvailable}
                isMenuDisabled={browserDisabled}
                menuLabel="More pull request actions"
                menuWidth={220}
                menu={
                    <Menu aria-label="Pull request actions" size="sm" onAction={openBrowser}>
                        <MenuItem id="browser" text="Create PR on GitHub" />
                    </Menu>
                }
            >
                {content}
            </SplitButton>
            {facts.pullRequestFailure && (
                <div role="alert">
                    <Text variant="xs">{facts.pullRequestFailure.message}</Text>
                    {facts.pullRequestFailure.hint && <Text variant="xs">{facts.pullRequestFailure.hint}</Text>}
                </div>
            )}
        </>
    );
}
