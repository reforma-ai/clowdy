import { Button } from '@clowdy/components/Button';
import { Menu, MenuItem } from '@clowdy/components/List';
import { Spinner } from '@clowdy/components/Spinner';
import { SplitButton } from '@clowdy/components/SplitButton';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { ArrowUpRight } from '@clowdy/icons/14';
import { Github, Gitlab } from '@clowdy/icons/logo';
import { errorMessage } from '@clowdy/lib';
import { observable, runInAction } from 'mobx';
import { useId } from 'react';

import { TransportError } from '../../daemon/transport';
import { usePlaceTransport } from '../../daemon/usePlaceTransport';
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
import { forgeWords } from './forgeWords';
import { showGitFailure } from './GitFailureDialog';
import { gitFactsOf, placeRef } from './gitFacts';
import { currentPullRequestAttribution } from './sourceControlPreferences';
import { useRemoteActions } from './useRemoteActions';

import type { GitHubRepo, GitPullRequestInfo } from '@clowdy/protocol';
import type { PlaceFacts } from './gitFacts';

/** Shown when this button must not push because the daemon has not verified the push destination. */
const pushFirst = m.desktop_git_pull_request_push_first;

function sameRepository(left: GitHubRepo | undefined, right: GitHubRepo | undefined): boolean {
    return (
        left !== undefined &&
        right !== undefined &&
        left.host === right.host &&
        left.owner === right.owner &&
        left.name === right.name
    );
}

type Kind = 'generated' | 'github' | 'gitlab';

/**
 * Whether the daemon verified that the app may push to origin before this kind of creation: `gitLabCreate` for GitLab's form and for a merge request the daemon creates on a GitLab
 * host, `gitHubCreate` for the rest.
 */
function mayPush(info: Extract<GitPullRequestInfo, { isRepository: true }> | undefined, kind: Kind): boolean {
    const onGitLab = kind === 'gitlab' || (kind === 'generated' && info?.provider === 'gitlab');

    return (onGitLab ? info?.gitLabCreate : info?.gitHubCreate) === true;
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

/**
 * Pushes committed work when origin lacks it, then creates a described pull request or opens the host form. On a GitLab host (`provider: 'gitlab'`) the same actions are a merge request's:
 * Generate MR, whose request the daemon sends through `glab`, and Create MR on GitLab, which opens GitLab's form.
 */
export function CreatePullRequest({ facts }: { facts: PlaceFacts }) {
    const comparisonId = useId();
    const creation = creationOf(facts);
    const { phase } = creation;
    const transport = usePlaceTransport();
    const remote = useRemoteActions(facts);
    const status = facts.status.value;
    const provider = facts.github?.provider;
    const gitlab = provider === 'gitlab';
    const words = forgeWords(provider);
    const gitLabLink = gitLabMergeRequestLink(status, facts.repo, provider);

    const execute = async (kind: Kind, link?: string) => {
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
            (needsPush && !mayPush(facts.github, kind)) ||
            (kind === 'github' &&
                (facts.github?.gitHubCreate !== true || gitHubPullRequestLink(initial, facts.repo) !== link)) ||
            (kind === 'gitlab' &&
                (facts.github?.gitLabCreate !== true || gitLabMergeRequestLink(initial, facts.repo, provider) !== link))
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
                  title: m.desktop_git_request_creating({ request: words.request }),
                  total: 1,
                  initialValue: null,
                  format: () => m.desktop_git_request_creating({ request: words.request }),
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
                    throw new Error(m.desktop_git_push_destination_unverified());
                }
                if (!mayPush(destination, kind)) {
                    throw new Error(pushFirst());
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
                throw new Error(m.desktop_git_push_destination_unverified());
            }
            if (openPullRequest(destination.pullRequest?.state)) {
                throw new Error(m.desktop_git_request_existing({ request: words.request }));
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
                (kind === 'generated' && needsPush && !mayPush(destination, 'generated')) ||
                (kind === 'gitlab' &&
                    (destination.gitLabCreate !== true ||
                        gitLabMergeRequestLink(current, destination.repo, destination.provider) !== link))
            ) {
                throw changed;
            }
            if (kind === 'generated') {
                if (!base) throw changed;
                const attribution = await currentPullRequestAttribution(transport);
                if (request?.signal.aborted) return;
                const { url } = await transport.createGitPullRequest(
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
                const number = URL.parse(url)?.pathname.match(/\/(?:pull|merge_requests)\/(\d+)\/?$/)?.[1];
                const reference = number ? `${words.short} ${words.reference(Number(number))}` : undefined;
                toast.success({
                    message: m.desktop_git_request_created({ request: reference ?? words.Request }),
                    timeout: 8_000,
                    press: {
                        label: m.desktop_git_request_open({ request: reference ?? words.request }),
                        onPress: () => openEffects.openUrl(url),
                    },
                });
            } else if (link) {
                openEffects.openUrl(link);
            }
        } catch (error) {
            if (!request?.signal.aborted)
                runInAction(() => {
                    showGitFailure(
                        m.desktop_git_request_create_failed({ request: words.request }),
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

    // GitLab without `glab` (or not signed in on the host), and GitLab.com as the daemon answered before it read GitLab: GitLab's own form is the only way.
    if (
        !creation.request &&
        gitLabLink &&
        facts.github?.gitLabCreate === true &&
        (facts.access === 'unsupported' || (gitlab && facts.access !== 'ready'))
    ) {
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
                    aria-label={m.desktop_workspace_create_merge_request()}
                    tooltip={m.desktop_workspace_open_gitlab_to_create_a_merge_request()}
                    tooltipPlacement="bottom"
                    isPending={facts.creatingPullRequest}
                    onPress={() => void execute('gitlab', gitLabLink)}
                >
                    <Text truncate>
                        {facts.creatingPullRequest
                            ? phase === 'push'
                                ? m.desktop_workspace_pushing_origin()
                                : m.desktop_workspace_opening_gitlab()
                            : m.desktop_workspace_create_merge_request()}
                    </Text>
                    {!facts.creatingPullRequest && <ArrowUpRight aria-hidden="true" />}
                </Button>
            </>
        );
    }

    const browserKind = gitlab ? 'gitlab' : 'github';
    const browserLabel = m.desktop_git_request_create_at({ request: words.short, site: words.site });
    const browserLink = gitlab ? gitLabLink : gitHubPullRequestLink(status, facts.repo);
    const browserAvailable = !!browserLink && mayPush(facts.github, browserKind) && facts.pullRequest.settled;
    const browserDisabled =
        remote.busy ||
        facts.creatingPullRequest ||
        facts.status.stale ||
        facts.status.loading ||
        facts.pullRequest.stale ||
        facts.pullRequest.loading;
    const openBrowser = () => void execute(browserKind, browserLink);
    const browserButton = browserAvailable && (
        <Button
            variant="bordered"
            color="secondary"
            size="sm"
            className={styles.button}
            aria-label={m.desktop_git_request_create_at({ request: words.request, site: words.site })}
            tooltip={m.desktop_git_request_open_to_create({ request: words.request, site: words.site })}
            tooltipPlacement="bottom"
            isDisabled={browserDisabled}
            onPress={openBrowser}
        >
            <Text truncate>
                {facts.creatingPullRequest
                    ? phase === 'push'
                        ? m.desktop_workspace_pushing_origin()
                        : `Opening ${words.site}`
                    : browserLabel}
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
    const comparison = ahead
        ? m.desktop_git_request_commits({ commits: commitsWords(ahead), request: words.request })
        : undefined;
    const held =
        remote.busy ||
        facts.status.stale ||
        facts.status.loading ||
        facts.pullRequest.stale ||
        facts.pullRequest.loading;
    const pushUnverified = pullRequestPushState(status) === 'push' && !mayPush(facts.github, 'generated');
    const generating = !!creation.request;
    const label = facts.creatingPullRequest
        ? creation.stopping
            ? m.desktop_workspace_stopping()
            : phase === 'push'
              ? m.desktop_workspace_pushing_origin()
              : generating
                ? m.desktop_git_request_creating({ request: words.short })
                : `Opening ${words.site}`
        : m.desktop_git_request_generate({ request: words.short });
    const content = (
        <>
            {generating ? (
                <Spinner size="xxs" className={styles.generateProgress} aria-hidden="true" />
            ) : !facts.creatingPullRequest ? (
                gitlab ? (
                    <Gitlab size={14} aria-hidden="true" />
                ) : (
                    <Github size={14} aria-hidden="true" />
                )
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
        disabledReason: pushUnverified && !facts.creatingPullRequest && !held ? pushFirst() : undefined,
        'aria-label': generating
            ? m.desktop_git_request_stop_generation({ request: words.request })
            : m.desktop_git_request_generate({ request: words.short }),
        'aria-describedby': comparison ? comparisonId : undefined,
        tooltip: generating
            ? m.desktop_git_request_stop_generation({ request: words.request })
            : m.desktop_git_request_ai_help({ request: words.request }),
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
                menuLabel={m.desktop_git_request_more({ request: words.request })}
                menuWidth={220}
                menu={
                    <Menu
                        aria-label={m.desktop_git_request_actions({ request: words.Request })}
                        size="sm"
                        onAction={openBrowser}
                    >
                        <MenuItem id="browser" text={browserLabel} />
                    </Menu>
                }
            >
                {content}
            </SplitButton>
        </>
    );
}
