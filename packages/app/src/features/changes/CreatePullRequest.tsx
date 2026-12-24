import { Button } from '@clowdy/components/Button';
import { GridList, GridListItem, MenuItem, MenuSeparator, RowActionButton, RowControls } from '@clowdy/components/List';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { ArrowUpRight } from '@clowdy/icons/14';
import { Github, Gitlab } from '@clowdy/icons/logo';
import { errorMessage } from '@clowdy/lib';
import { observable, runInAction } from 'mobx';

import { TransportError } from '../../daemon/transport';
import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { openEffects } from '../openWith';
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
import cardStyles from './PullRequestChip.module.css';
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

type Creation = {
    phase: 'check' | 'push' | 'create' | undefined;
    request: AbortController | undefined;
    stopping: boolean;
};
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

/** Keep the action visible while generation is in progress so it can still be stopped. */
export function canGeneratePullRequest(facts: PlaceFacts, hasBranchPullRequest = false): boolean {
    const status = facts.status.value;

    return (
        !!creationOf(facts).request ||
        (!hasBranchPullRequest &&
            status?.isRepository === true &&
            status.base.state === 'ready' &&
            facts.pullRequest.settled &&
            facts.access === 'ready' &&
            canCreatePullRequest(status))
    );
}

/**
 * Pushes committed work when origin lacks it, then creates a described pull request or opens the host form. On a GitLab host (`provider: 'gitlab'`) the same actions are a merge request's:
 * Generate MR, whose request the daemon sends through `glab`, and Create MR on GitLab, which opens GitLab's form.
 */
export function CreatePullRequest({ facts, inMenu = false }: { facts: PlaceFacts; inMenu?: boolean }) {
    const creation = creationOf(facts);
    const { phase } = creation;
    const transport = usePlaceTransport();
    const remote = useRemoteActions(facts);
    const status = facts.status.value;
    const repo = facts.repo;
    const provider = facts.github?.provider;
    const gitlab = provider === 'gitlab';
    const words = forgeWords(provider);
    const openingSite = gitlab ? m.desktop_workspace_opening_gitlab() : `Opening ${words.site}`;
    const gitLabLink = gitLabMergeRequestLink(status, facts.repo, provider);
    const verifyingFacts =
        facts.status.stale || facts.status.loading || facts.pullRequest.stale || facts.pullRequest.loading;

    const execute = async (kind: Kind, link?: string) => {
        const initial = kind === 'generated' ? status : facts.status.value;
        const pushState = pullRequestPushState(initial);
        if (
            remote.busy ||
            (kind !== 'generated' && verifyingFacts) ||
            !initial?.isRepository ||
            initial.head.kind !== 'branch' ||
            !pushState ||
            initial !== status ||
            (kind === 'github' &&
                (facts.github?.gitHubCreate !== true || gitHubPullRequestLink(initial, facts.repo) !== link)) ||
            (kind === 'gitlab' &&
                (facts.github?.gitLabCreate !== true || gitLabMergeRequestLink(initial, facts.repo, provider) !== link))
        )
            return;
        const { name: branch, commit } = initial.head;
        const base =
            initial.base.state === 'ready' ? { name: initial.base.name, commit: initial.base.commit } : undefined;
        if (kind === 'generated' && !base) return;
        const place = placeRef(facts.key);
        // Keep the place alive if its sidebar is unmounted while the request is running.
        const gitFacts = gitFactsOf(transport);
        const release = gitFacts.observe(facts.key);
        const request = kind === 'generated' ? new AbortController() : undefined;
        const progressLabel = request
            ? m.desktop_git_request_creating({ request: words.request })
            : kind === 'gitlab'
              ? m.desktop_workspace_opening_gitlab()
              : openingSite;
        const progress =
            request || inMenu
                ? toast.progress({
                      title: progressLabel,
                      total: 1,
                      initialValue: null,
                      format: () => progressLabel,
                  })
                : undefined;
        runInAction(() => {
            facts.creatingPullRequest = true;
            creation.request = request;
            creation.stopping = false;
            creation.phase = 'check';
        });
        const changed = new Error(m.desktop_git_request_target_changed());
        const checkTarget = async (afterPush = false) => {
            const [current, destination] = await Promise.all([
                transport.getGitStatus(facts.key.projectId, place),
                transport.getGitPullRequest(facts.key.projectId, place),
            ]);
            if (request?.signal.aborted) return;
            const nextPushState = pullRequestPushState(current);
            if (
                !current.isRepository ||
                current.head.kind !== 'branch' ||
                current.head.name !== branch ||
                current.head.commit !== commit ||
                !nextPushState ||
                (afterPush && nextPushState !== 'ready') ||
                (kind === 'generated' && !canCreatePullRequest(current))
            ) {
                throw changed;
            }
            if (!destination.isRepository || !sameRepository(destination.repo, repo)) {
                throw new Error(m.desktop_git_push_destination_unverified());
            }
            if (kind === 'generated' && destination.access !== 'ready') {
                throw new Error(m.desktop_git_request_status_unavailable({ site: words.site, request: words.request }));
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
                (kind === 'generated' && afterPush && !mayPush(destination, 'generated')) ||
                (kind === 'gitlab' &&
                    (destination.gitLabCreate !== true ||
                        gitLabMergeRequestLink(current, destination.repo, destination.provider) !== link))
            ) {
                throw changed;
            }
            if (nextPushState === 'push' && !mayPush(destination, kind)) throw new Error(pushFirst());
            return nextPushState;
        };

        try {
            const target = await checkTarget();
            if (!target || request?.signal.aborted) return;
            if (target === 'push') {
                runInAction(() => {
                    creation.phase = 'push';
                });
                await transport.pushGit(facts.key.projectId, place, { branch, commit });
                if (request?.signal.aborted || !(await checkTarget(true))) return;
            }
            runInAction(() => {
                creation.phase = 'create';
            });
            if (kind === 'generated' && base) {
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
    const gitlabFallback =
        !creation.request &&
        !!gitLabLink &&
        facts.github?.gitLabCreate === true &&
        (facts.access === 'unsupported' || (gitlab && facts.access !== 'ready'));
    const browserKind = gitlabFallback || gitlab ? 'gitlab' : 'github';
    const browserLabel = gitlabFallback
        ? m.desktop_workspace_create_merge_request()
        : m.desktop_git_request_create_at({ request: words.request, site: words.site });
    const browserLink = browserKind === 'gitlab' ? gitLabLink : gitHubPullRequestLink(status, facts.repo);
    const browserAvailable =
        gitlabFallback || (!!browserLink && mayPush(facts.github, browserKind) && facts.pullRequest.settled);
    const browserDisabled = remote.busy || verifyingFacts;
    const openBrowser = () => void execute(browserKind, browserLink);
    const browserProgress =
        phase === 'push'
            ? m.desktop_workspace_pushing_origin()
            : gitlabFallback
              ? m.desktop_workspace_opening_gitlab()
              : openingSite;
    const canGenerate = !gitlabFallback && canGeneratePullRequest(facts);
    if (!canGenerate && !browserAvailable) return null;

    const pushUnverified =
        !verifyingFacts && pullRequestPushState(status) === 'push' && !mayPush(facts.github, 'generated');
    const generating = !!creation.request;
    const generateLabel = m.desktop_git_request_generate({ request: words.short });
    const stopLabel = m.desktop_git_request_stop_generation({ request: words.request });
    const disabled = generating ? creation.stopping : remote.busy || pushUnverified;
    const disabledReason = pushUnverified && !remote.busy && !facts.creatingPullRequest ? pushFirst() : undefined;
    const commitCount =
        status?.isRepository && status.base.state === 'ready' ? commitsWords(status.base.ahead) : undefined;
    const detail = disabledReason ?? commitCount;
    const actionLabel = [generating ? stopLabel : generateLabel, detail].filter(Boolean).join(', ');
    const label = facts.creatingPullRequest
        ? creation.stopping
            ? m.desktop_workspace_stopping()
            : phase === 'check' && generating
              ? m.desktop_git_request_checking_branch()
              : phase === 'push'
                ? m.desktop_workspace_pushing_origin()
                : generating
                  ? m.desktop_git_request_creating({ request: words.short })
                  : `Opening ${words.site}`
        : generateLabel;
    const ProviderIcon = gitlab ? Gitlab : Github;
    const generateOrStop = () => {
        if (creation.request) {
            runInAction(() => {
                creation.stopping = true;
            });
            creation.request.abort();
        } else void execute('generated');
    };

    if (inMenu) {
        return (
            <>
                {canGenerate && (
                    <MenuItem
                        id="generate-pull-request"
                        text={generating ? stopLabel : generateLabel}
                        aria-label={actionLabel}
                        icon={<ProviderIcon size={14} aria-hidden="true" />}
                        description={generating ? label : disabledReason}
                        endAffix={
                            !facts.creatingPullRequest && !disabledReason && commitCount ? (
                                <Text variant="xs" color="secondary">
                                    {commitCount}
                                </Text>
                            ) : undefined
                        }
                        isDisabled={disabled}
                        onAction={generateOrStop}
                    />
                )}
                {browserAvailable && (
                    <MenuItem
                        id="open-pull-request-form"
                        text={browserLabel}
                        aria-label={browserLabel}
                        icon={<ArrowUpRight aria-hidden="true" />}
                        description={facts.creatingPullRequest && !generating ? browserProgress : undefined}
                        isDisabled={browserDisabled}
                        onAction={openBrowser}
                    />
                )}
                <MenuSeparator />
            </>
        );
    }

    if (!canGenerate) {
        return (
            <Button
                variant="bordered"
                color="secondary"
                size="sm"
                className={styles.button}
                aria-label={browserLabel}
                tooltip={
                    gitlabFallback
                        ? m.desktop_workspace_open_gitlab_to_create_a_merge_request()
                        : m.desktop_git_request_open_to_create({ request: words.request, site: words.site })
                }
                tooltipPlacement="bottom"
                isDisabled={browserDisabled}
                isPending={gitlabFallback && facts.creatingPullRequest}
                onPress={openBrowser}
            >
                <Text truncate>
                    {facts.creatingPullRequest
                        ? browserProgress
                        : gitlabFallback
                          ? browserLabel
                          : m.desktop_git_request_create_at({ request: words.short, site: words.site })}
                </Text>
                {!facts.creatingPullRequest && <ArrowUpRight aria-hidden="true" />}
            </Button>
        );
    }

    return (
        <GridList
            size="sm"
            keyboardNavigationBehavior="tab"
            aria-label={m.desktop_git_request_actions({ request: words.Request })}
        >
            <GridListItem
                id="generate"
                className={cardStyles.row}
                textValue={label}
                aria-label={actionLabel}
                isDisabled={disabled}
                onAction={generateOrStop}
                icon={
                    facts.creatingPullRequest ? (
                        <Spinner className={styles.generateProgress} aria-hidden="true" />
                    ) : (
                        <ProviderIcon size={14} aria-hidden="true" />
                    )
                }
                endAffix={
                    browserAvailable && (
                        <RowControls>
                            <RowActionButton
                                icon={<ArrowUpRight aria-hidden="true" />}
                                label={browserLabel}
                                tooltip={m.desktop_git_request_open_to_create({
                                    request: words.request,
                                    site: words.site,
                                })}
                                variant="ghost"
                                isDisabled={browserDisabled}
                                onPress={openBrowser}
                            />
                        </RowControls>
                    )
                }
            >
                <Text
                    slot="label"
                    className={cardStyles.copy}
                    title={
                        disabledReason ??
                        (generating ? stopLabel : m.desktop_git_request_ai_help({ request: words.request }))
                    }
                >
                    <Text variant="sm" weight="medium" truncate>
                        {label}
                    </Text>
                    {detail && (
                        <Text
                            variant="xs"
                            color="secondary"
                            truncate={!disabledReason}
                            whitespace={disabledReason ? 'normal' : undefined}
                        >
                            {detail}
                        </Text>
                    )}
                </Text>
            </GridListItem>
        </GridList>
    );
}
