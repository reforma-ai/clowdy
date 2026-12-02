import { Button } from '@clowdy/components/Button';
import { Menu, MenuItem } from '@clowdy/components/List';
import { SplitButton } from '@clowdy/components/SplitButton';
import { Text } from '@clowdy/components/Text';
import { Github } from '@clowdy/icons/logo';
import { errorMessage } from '@clowdy/lib';
import { runInAction } from 'mobx';
import { useId, useState } from 'react';

import { TransportError } from '../../daemon/transport';
import { useRootStore } from '../../stores';
import { openEffects } from '../openWith';
import { CommitCountBadge } from './CommitCountBadge';
import styles from './CreatePullRequest.module.css';
import {
    canCreatePullRequest,
    commitsWords,
    gitHubPullRequestLink,
    gitLabMergeRequestLink,
    pullRequestPushState,
} from './changesActions';
import { gitFactsOf, placeRef } from './gitFacts';
import { currentPullRequestAttribution } from './sourceControlPreferences';
import { useRemoteActions } from './useRemoteActions';

import type { GitHubRepo } from '@clowdy/protocol';
import type { PlaceFacts } from './gitFacts';

/** Shown when this button must not push because the daemon has not verified the push destination. */
const PUSH_FIRST = 'Push the commits to origin first';

function sameRepository(left: GitHubRepo | undefined, right: GitHubRepo | undefined): boolean {
    return (
        left !== undefined &&
        right !== undefined &&
        left.host === right.host &&
        left.owner === right.owner &&
        left.name === right.name
    );
}

function openPullRequest(state: string | undefined): boolean {
    return state === 'open' || state === 'draft';
}

/** Pushes committed work when origin lacks it, then creates a described pull request or opens the host form. */
export function CreatePullRequest({ facts }: { facts: PlaceFacts }) {
    const comparisonId = useId();
    const [phase, setPhase] = useState<'push' | 'create'>();
    const { transport } = useRootStore();
    const remote = useRemoteActions(facts);
    const status = facts.status.value;
    const gitLabLink = gitLabMergeRequestLink(status, facts.repo);

    const failure = facts.pullRequestFailure && (
        <div role="alert">
            <Text variant="xs">{facts.pullRequestFailure.message}</Text>
            {facts.pullRequestFailure.hint && <Text variant="xs">{facts.pullRequestFailure.hint}</Text>}
        </div>
    );
    const execute = async (kind: 'generated' | 'github' | 'gitlab', link?: string) => {
        const initial = facts.status.value;
        const needsPush = pullRequestPushState(initial) === 'push';
        if (
            remote.busy ||
            facts.creatingPullRequest ||
            facts.status.stale ||
            facts.status.loading ||
            facts.pullRequest.stale ||
            facts.pullRequest.loading ||
            !initial?.isRepository ||
            initial.head.kind !== 'branch' ||
            !pullRequestPushState(initial) ||
            initial !== status ||
            (needsPush &&
                (kind === 'gitlab' ? facts.github?.gitLabCreate !== true : facts.github?.gitHubCreate !== true)) ||
            (kind === 'github' &&
                (facts.github?.gitHubCreate !== true || gitHubPullRequestLink(initial, facts.repo) !== link)) ||
            (kind === 'gitlab' &&
                (facts.github?.gitLabCreate !== true || gitLabMergeRequestLink(initial, facts.repo) !== link))
        )
            return;
        const { name: branch, commit } = initial.head;
        const base =
            initial.base.state === 'ready' ? { name: initial.base.name, commit: initial.base.commit } : undefined;
        const repo = facts.repo;
        const place = placeRef(facts.key);
        runInAction(() => {
            facts.creatingPullRequest = true;
            facts.pullRequestFailure = undefined;
        });
        try {
            setPhase(needsPush ? 'push' : 'create');
            if (needsPush) {
                const destination = await transport.getGitPullRequest(facts.key.projectId, place);
                if (!destination.isRepository || !sameRepository(destination.repo, repo)) {
                    throw new Error('Cannot verify the push destination. Refresh and try again');
                }
                if (kind === 'gitlab' ? destination.gitLabCreate !== true : destination.gitHubCreate !== true) {
                    throw new Error(PUSH_FIRST);
                }
                await transport.pushGit(facts.key.projectId, place, { branch, commit });
            }
            setPhase('create');
            const [current, destination] = await Promise.all([
                transport.getGitStatus(facts.key.projectId, place),
                transport.getGitPullRequest(facts.key.projectId, place),
            ]);
            const changed = new Error('Branch or destination changed. Refresh and try again');
            if (
                !current.isRepository ||
                current.head.kind !== 'branch' ||
                current.head.name !== branch ||
                current.head.commit !== commit ||
                pullRequestPushState(current) !== 'ready'
            ) {
                throw changed;
            }
            if (!destination.isRepository || !sameRepository(destination.repo, repo)) {
                throw new Error('Cannot verify the push destination. Refresh and try again');
            }
            if (openPullRequest(destination.pullRequest?.state)) {
                throw new Error('A pull request already exists for this branch');
            }
            if (
                base &&
                (current.base.state !== 'ready' ||
                    current.base.name !== base.name ||
                    current.base.commit !== base.commit)
            ) {
                throw changed;
            }
            if (
                (kind === 'github' &&
                    (destination.gitHubCreate !== true || gitHubPullRequestLink(current, destination.repo) !== link)) ||
                (kind === 'generated' && needsPush && destination.gitHubCreate !== true) ||
                (kind === 'gitlab' &&
                    (destination.gitLabCreate !== true || gitLabMergeRequestLink(current, destination.repo) !== link))
            ) {
                throw changed;
            }
            if (kind === 'generated') {
                if (!base) throw changed;
                await transport.createGitPullRequest(facts.key.projectId, place, {
                    branch,
                    commit,
                    base,
                    attribution: await currentPullRequestAttribution(transport),
                });
            } else if (link) {
                openEffects.openUrl(link);
            }
        } catch (error) {
            runInAction(() => {
                facts.pullRequestFailure = {
                    message: errorMessage(error),
                    ...(error instanceof TransportError && error.hint !== undefined && { hint: error.hint }),
                };
            });
        } finally {
            setPhase(undefined);
            runInAction(() => {
                facts.creatingPullRequest = false;
            });
            gitFactsOf(transport).refresh(facts.key);
        }
    };

    if (gitLabLink && facts.github?.gitLabCreate === true && facts.access === 'unsupported') {
        const disabled =
            remote.busy ||
            facts.status.stale ||
            facts.status.loading ||
            facts.pullRequest.stale ||
            facts.pullRequest.loading;
        return (
            <>
                <Button
                    variant="bordered"
                    color="secondary"
                    size="sm"
                    className={styles.button}
                    isDisabled={disabled}
                    aria-label="Create merge request"
                    tooltip="Open GitLab to create a merge request"
                    tooltipPlacement="bottom"
                    isPending={facts.creatingPullRequest}
                    onPress={() => void execute('gitlab', gitLabLink)}
                >
                    <Text truncate>
                        {facts.creatingPullRequest
                            ? phase === 'push'
                                ? 'Pushing origin'
                                : 'Opening GitLab'
                            : 'Create merge request'}
                    </Text>
                </Button>
                {failure}
            </>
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
    const openBrowser = () => void execute('github', gitHubLink);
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
            <Text truncate>
                {facts.creatingPullRequest
                    ? phase === 'push'
                        ? 'Pushing origin'
                        : 'Opening GitHub'
                    : 'Create PR on GitHub'}
            </Text>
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
        return browserButton ? (
            <>
                {browserButton}
                {failure}
            </>
        ) : null;
    }

    const { ahead } = status.base;
    const comparison = ahead ? `${commitsWords(ahead)} to include in the pull request` : undefined;
    const held =
        remote.busy ||
        facts.status.stale ||
        facts.status.loading ||
        facts.pullRequest.stale ||
        facts.pullRequest.loading;
    const pushUnverified = pullRequestPushState(status) === 'push' && facts.github?.gitHubCreate !== true;
    const label = facts.creatingPullRequest ? (phase === 'push' ? 'Pushing origin' : 'Creating PR') : 'Generate PR';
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
        isDisabled: (held || pushUnverified) && !facts.creatingPullRequest,
        disabledReason: pushUnverified && !facts.creatingPullRequest && !held ? PUSH_FIRST : undefined,
        'aria-label': 'Generate PR',
        'aria-describedby': comparison ? comparisonId : undefined,
        tooltip: 'AI writes the title and description, then creates the pull request',
        tooltipPlacement: 'bottom' as const,
        onPress: () => void execute('generated'),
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
            {failure}
        </>
    );
}
