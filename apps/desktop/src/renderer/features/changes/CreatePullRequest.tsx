import { Button } from '@clowdy/components/Button';
import { Menu, MenuItem } from '@clowdy/components/List';
import { Spinner } from '@clowdy/components/Spinner';
import { SplitButton } from '@clowdy/components/SplitButton';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { ArrowUpRight } from '@clowdy/icons/14';
import { Github } from '@clowdy/icons/logo';
import { errorMessage } from '@clowdy/lib';
import { observable, runInAction } from 'mobx';
import { useId } from 'react';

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
import { showGitFailure } from './GitFailureDialog';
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

type Creation = { phase: 'push' | 'create' | undefined; request: AbortController | undefined; stopping: boolean };
const creations = new WeakMap<PlaceFacts, Creation>();

function creationOf(facts: PlaceFacts): Creation {
    let creation = creations.get(facts);
    if (!creation) {
        creation = observable.object<Creation>(
            { phase: undefined, request: undefined, stopping: false },
            {},
            { deep: false }
        );
        creations.set(facts, creation);
    }
    return creation;
}

/** Pushes committed work when origin lacks it, then creates a described pull request or opens the host form. */
export function CreatePullRequest({ facts }: { facts: PlaceFacts }) {
    const comparisonId = useId();
    const creation = creationOf(facts);
    const { phase } = creation;
    const { transport } = useRootStore();
    const remote = useRemoteActions(facts);
    const status = facts.status.value;
    const gitLabLink = gitLabMergeRequestLink(status, facts.repo);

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
        // Keep the place alive if its sidebar is unmounted while the request is running.
        const gitFacts = gitFactsOf(transport);
        const release = gitFacts.observe(facts.key);
        const request = kind === 'generated' ? new AbortController() : undefined;
        const progress = request
            ? toast.progress({
                  title: 'Creating pull request',
                  total: 1,
                  initialValue: null,
                  format: () => 'Creating pull request',
              })
            : undefined;
        runInAction(() => {
            facts.creatingPullRequest = true;
            creation.request = request;
            creation.stopping = false;
            creation.phase = needsPush ? 'push' : 'create';
        });
        try {
            if (needsPush) {
                const destination = await transport.getGitPullRequest(facts.key.projectId, place);
                if (request?.signal.aborted) return;
                if (!destination.isRepository || !sameRepository(destination.repo, repo)) {
                    throw new Error('Cannot verify the push destination. Refresh and try again');
                }
                if (kind === 'gitlab' ? destination.gitLabCreate !== true : destination.gitHubCreate !== true) {
                    throw new Error(PUSH_FIRST);
                }
                await transport.pushGit(facts.key.projectId, place, { branch, commit });
            }
            if (request?.signal.aborted) return;
            runInAction(() => {
                creation.phase = 'create';
            });
            const [current, destination] = await Promise.all([
                transport.getGitStatus(facts.key.projectId, place),
                transport.getGitPullRequest(facts.key.projectId, place),
            ]);
            if (request?.signal.aborted) return;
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
                const attribution = await currentPullRequestAttribution(transport);
                if (request?.signal.aborted) return;
                await transport.createGitPullRequest(
                    facts.key.projectId,
                    place,
                    {
                        branch,
                        commit,
                        base,
                        attribution,
                    },
                    request?.signal
                );
                toast.success({ message: 'Pull request created' });
            } else if (link) {
                openEffects.openUrl(link);
            }
        } catch (error) {
            if (!request?.signal.aborted)
                runInAction(() => {
                    showGitFailure(
                        'Could not create pull request',
                        {
                            message: errorMessage(error),
                            details: error instanceof TransportError ? error.details : undefined,
                            ...(error instanceof TransportError && error.hint !== undefined && { hint: error.hint }),
                        },
                        undefined,
                        transport
                    );
                });
        } finally {
            progress?.close();
            runInAction(() => {
                creation.phase = undefined;
                creation.request = undefined;
                creation.stopping = false;
                facts.creatingPullRequest = false;
            });
            gitFacts.refresh(facts.key);
            release();
        }
    };

    if (!creation.request && gitLabLink && facts.github?.gitLabCreate === true && facts.access === 'unsupported') {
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
                    {!facts.creatingPullRequest && <ArrowUpRight aria-hidden="true" />}
                </Button>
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
            {!facts.creatingPullRequest && <ArrowUpRight aria-hidden="true" />}
        </Button>
    );

    if (
        !creation.request &&
        (status?.isRepository !== true ||
            status.head.kind !== 'branch' ||
            status.base.state !== 'ready' ||
            !facts.pullRequest.settled ||
            facts.access !== 'ready' ||
            !canCreatePullRequest(status))
    ) {
        return browserButton ? <>{browserButton}</> : null;
    }

    const ahead = status?.isRepository && status.base.state === 'ready' ? status.base.ahead : 0;
    const comparison = ahead ? `${commitsWords(ahead)} to include in the pull request` : undefined;
    const held =
        remote.busy ||
        facts.status.stale ||
        facts.status.loading ||
        facts.pullRequest.stale ||
        facts.pullRequest.loading;
    const pushUnverified = pullRequestPushState(status) === 'push' && facts.github?.gitHubCreate !== true;
    const generating = !!creation.request;
    const label = facts.creatingPullRequest
        ? creation.stopping
            ? 'Stopping'
            : phase === 'push'
              ? 'Pushing origin'
              : generating
                ? 'Creating PR'
                : 'Opening GitHub'
        : 'Generate PR';
    const content = (
        <>
            {generating ? (
                <Spinner size="xxs" className={styles.generateProgress} aria-hidden="true" />
            ) : !facts.creatingPullRequest ? (
                <Github size={14} aria-hidden="true" />
            ) : null}
            <Text truncate>{label}</Text>
            {!facts.creatingPullRequest && ahead > 0 && <CommitCountBadge direction="up" count={ahead} />}
        </>
    );
    const main = {
        variant: 'bordered' as const,
        color: 'secondary' as const,
        size: 'sm' as const,
        isPending: facts.creatingPullRequest && !generating,
        isDisabled: generating ? creation.stopping : facts.creatingPullRequest || held || pushUnverified,
        disabledReason: pushUnverified && !facts.creatingPullRequest && !held ? PUSH_FIRST : undefined,
        'aria-label': generating ? 'Stop generating pull request' : 'Generate PR',
        'aria-describedby': comparison ? comparisonId : undefined,
        tooltip: generating
            ? 'Stop generating pull request'
            : 'AI writes the title and description, then creates the pull request',
        tooltipPlacement: 'bottom' as const,
        onPress: () => {
            if (creation.request) {
                runInAction(() => {
                    creation.stopping = true;
                });
                creation.request.abort();
            } else void execute('generated');
        },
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
        </>
    );
}
