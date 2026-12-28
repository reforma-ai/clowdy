import { Menu, MenuItem, SubmenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { AiStar, ArrowUpRight, ChevronRight } from '@clowdy/icons/14';
import { Github, Gitlab } from '@clowdy/icons/logo';
import { errorMessage } from '@clowdy/lib';
import { observable, runInAction } from 'mobx';

import { TransportError } from '../../daemon/transport';
import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { openEffects, refreshFolderGit } from '../openWith';
import {
    canCreatePullRequest,
    commitsWords,
    gitHubPullRequestLink,
    gitLabMergeRequestLink,
    pullRequestPushState,
    sitePullRequestLink,
} from './changesActions';
import { forgeWords } from './forgeWords';
import { showGitFailure } from './GitFailureDialog';
import { gitFactsOf, placeRef } from './gitFacts';
import { siteOf } from './gitSites';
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

type Kind = 'generated' | 'github' | 'gitlab' | 'site';

/**
 * Whether the daemon verified that the app may push to origin before this kind of creation: `gitLabCreate` for GitLab's form and for a merge request the daemon creates on a GitLab
 * host, `siteCreate` for the form of a site with no sign-in here, `gitHubCreate` for the rest.
 */
function mayPush(info: Extract<GitPullRequestInfo, { isRepository: true }> | undefined, kind: Kind): boolean {
    if (kind === 'site') return info?.siteCreate === true;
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
export interface PullRequestDestination {
    info: Extract<GitPullRequestInfo, { isRepository: true }> & { repo: GitHubRepo };
    base: { name: string; commit: string };
    source: string;
    sourceCommit: string;
}

function canGeneratePullRequest(facts: PlaceFacts, selected?: PullRequestDestination): boolean {
    const status = facts.status.value;

    if (creationOf(facts).request) return true;
    if (selected) {
        return (
            selected.info.access === 'ready' &&
            !openPullRequest(selected.info.pullRequest?.state) &&
            status?.isRepository === true &&
            status.head.kind === 'branch' &&
            status.head.name === selected.source &&
            status.head.commit === selected.sourceCommit &&
            status.head.name !== selected.base.name &&
            !!pullRequestPushState(status)
        );
    }
    return (
        status?.isRepository === true &&
        status.base.state === 'ready' &&
        facts.pullRequest.settled &&
        facts.access === 'ready' &&
        canCreatePullRequest(status)
    );
}

/**
 * Pushes committed work when origin lacks it, then creates a described pull request or opens the host form. On a GitLab host (`provider: 'gitlab'`) the same actions are a merge request's:
 * Generate sends the request through `glab`, and Open in GitLab opens GitLab's form.
 */
export function usePullRequestCreation({
    facts,
    inline = false,
    accessSwitching = false,
    selected,
}: {
    facts: PlaceFacts;
    inline?: boolean;
    accessSwitching?: boolean;
    selected?: PullRequestDestination;
}) {
    const creation = creationOf(facts);
    const { phase } = creation;
    const transport = usePlaceTransport();
    const remote = useRemoteActions(facts);
    const status = facts.status.value;
    const info = selected?.info ?? facts.github;
    const repo = info?.repo;
    const provider = info?.provider;
    const gitlab = provider === 'gitlab';
    const words = forgeWords(provider);
    const site = siteOf(facts.repo);
    const openingSite = gitlab
        ? m.desktop_workspace_opening_gitlab()
        : m.desktop_git_opening_site({ site: site?.name ?? words.site });
    const gitLabLink = gitLabMergeRequestLink(status, facts.repo, provider);
    const siteLink = sitePullRequestLink(status, facts.repo);
    const verifyingFacts =
        facts.status.stale || facts.status.loading || facts.pullRequest.stale || facts.pullRequest.loading;

    const execute = async (kind: Kind, link?: string) => {
        const initial = kind === 'generated' ? status : facts.status.value;
        const pushState = pullRequestPushState(initial);
        if (
            accessSwitching ||
            remote.busy ||
            (kind !== 'generated' && verifyingFacts) ||
            !initial?.isRepository ||
            initial.head.kind !== 'branch' ||
            !pushState ||
            initial !== status ||
            (selected && (initial.head.name !== selected.source || initial.head.commit !== selected.sourceCommit)) ||
            (kind === 'github' &&
                (facts.github?.gitHubCreate !== true || gitHubPullRequestLink(initial, facts.repo) !== link)) ||
            (kind === 'gitlab' &&
                (facts.github?.gitLabCreate !== true ||
                    gitLabMergeRequestLink(initial, facts.repo, provider) !== link)) ||
            (kind === 'site' && (!mayPush(facts.github, kind) || sitePullRequestLink(initial, facts.repo) !== link))
        )
            return;
        const { name: branch, commit } = initial.head;
        const base =
            selected?.base ??
            (initial.base.state === 'ready' ? { name: initial.base.name, commit: initial.base.commit } : undefined);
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
        const progress = toast.progress({
            title: progressLabel,
            icon: request ? AiStar : ArrowUpRight,
            total: 1,
            initialValue: null,
            format: () => progressLabel,
        });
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
                selected
                    ? transport.getGitPullRequest(facts.key.projectId, place, selected.base.name, true)
                    : transport.getGitPullRequest(facts.key.projectId, place),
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
                (kind === 'generated' && !selected && !canCreatePullRequest(current))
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
            if (selected) {
                const target = destination.requestDestination;
                if (target?.name !== selected.base.name || target.commit !== selected.base.commit) throw changed;
            } else if (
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
                        gitLabMergeRequestLink(current, destination.repo, destination.provider) !== link)) ||
                (kind === 'site' &&
                    (!mayPush(destination, kind) || sitePullRequestLink(current, destination.repo) !== link))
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
                if (selected)
                    await transport.pushGit(facts.key.projectId, place, { branch, commit }, selected.info.repo);
                else await transport.pushGit(facts.key.projectId, place, { branch, commit });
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
                        ...(selected && { destination: true as const, expectedRepository: selected.info.repo }),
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
            progress.close();
            runInAction(() => {
                creation.phase = undefined;
                creation.request = undefined;
                creation.stopping = false;
                facts.creatingPullRequest = false;
            });
            gitFacts.refresh(facts.key);
            refreshFolderGit(facts.key.projectId, facts.key.folderId);
            release();
        }
    };

    // GitLab without `glab` (or not signed in on the host), and GitLab.com as the daemon answered before it read GitLab: GitLab's own form is the only way.
    const gitlabFallback =
        !selected &&
        !creation.request &&
        !!gitLabLink &&
        facts.github?.gitLabCreate === true &&
        (facts.access === 'unsupported' || (gitlab && facts.access !== 'ready'));
    const browserKind = site ? 'site' : gitlabFallback || gitlab ? 'gitlab' : 'github';
    const siteName = site?.name ?? (browserKind === 'gitlab' ? 'GitLab' : 'GitHub');
    const browserLabel =
        inline || site
            ? m.desktop_git_request_create_at({ request: words.short, site: siteName })
            : m.desktop_open_in_named({ name: siteName });
    const browserLink = site
        ? siteLink
        : browserKind === 'gitlab'
          ? gitLabLink
          : gitHubPullRequestLink(status, facts.repo);
    const browserAvailable =
        gitlabFallback || (!!browserLink && mayPush(facts.github, browserKind) && facts.pullRequest.settled);
    const browserDisabled = accessSwitching || remote.busy || verifyingFacts;
    const openBrowser = () => void execute(browserKind, browserLink);
    const browserProgress =
        phase === 'push'
            ? m.desktop_workspace_pushing_origin()
            : gitlabFallback
              ? m.desktop_workspace_opening_gitlab()
              : openingSite;
    const canGenerate = !gitlabFallback && canGeneratePullRequest(facts, selected);
    const pushUnverified =
        (selected || !verifyingFacts) && pullRequestPushState(status) === 'push' && !mayPush(info, 'generated');
    const generating = !!creation.request;
    const generateLabel = m.desktop_git_request_generate({ request: words.short });
    const stopLabel = m.desktop_git_request_stop_generation({ request: words.request });
    const disabled = generating ? creation.stopping : accessSwitching || remote.busy || pushUnverified;
    const disabledReason = pushUnverified && !remote.busy && !facts.creatingPullRequest ? pushFirst() : undefined;
    const commitCount =
        !selected && status?.isRepository && status.base.state === 'ready'
            ? commitsWords(status.base.ahead)
            : undefined;
    const detail = disabledReason ?? commitCount;
    const actionLabel = [generating ? stopLabel : generateLabel, detail].filter(Boolean).join(', ');
    const generationProgress = creation.stopping
        ? m.desktop_workspace_stopping()
        : phase === 'check'
          ? m.desktop_git_request_checking_branch()
          : phase === 'push'
            ? m.desktop_workspace_pushing_origin()
            : m.desktop_git_request_creating({ request: words.short });
    const ProviderIcon = browserKind === 'gitlab' ? Gitlab : Github;
    const menuLabel = browserKind === 'gitlab' ? siteName : m.desktop_workspace_create_pull_request();
    const generateOrStop = () => {
        if (creation.request) {
            runInAction(() => {
                creation.stopping = true;
            });
            creation.request.abort();
        } else void execute('generated');
    };

    return {
        generation: canGenerate
            ? {
                  label: generating ? stopLabel : generateLabel,
                  text: generating ? stopLabel : inline ? generateLabel : m.desktop_git_generate(),
                  actionLabel,
                  detail: generating ? generationProgress : disabledReason,
                  count: !facts.creatingPullRequest && !disabledReason ? commitCount : undefined,
                  disabled,
                  generating,
                  run: generateOrStop,
              }
            : undefined,
        browser:
            !selected && browserAvailable
                ? {
                      label: browserLabel,
                      progress: facts.creatingPullRequest && !generating ? browserProgress : undefined,
                      disabled: browserDisabled,
                      run: openBrowser,
                  }
                : undefined,
        ProviderIcon,
        menuLabel,
        /** The form in the browser is all there is, so it needs no menu of its own. */
        single: site !== undefined,
    };
}

export function CreatePullRequest({
    actions: { generation, browser, ProviderIcon, menuLabel, single },
    inline,
    onAction,
}: {
    actions: ReturnType<typeof usePullRequestCreation>;
    inline: boolean;
    onAction?: () => void;
}) {
    if (!generation && !browser) return null;

    // The rows of a menu of their own tell it; in the menu around them they have to say so themselves.
    const runBrowser = () => {
        browser?.run();
        if (single) onAction?.();
    };
    const rows = (
        <>
            {generation && (
                <MenuItem
                    id="generate-pull-request"
                    text={generation.text}
                    icon={<AiStar aria-hidden="true" />}
                    aria-label={generation.actionLabel}
                    description={generation.detail}
                    endAffix={
                        generation.count ? (
                            <Text variant="xs" color="secondary">
                                {generation.count}
                            </Text>
                        ) : undefined
                    }
                    isDisabled={generation.disabled}
                    onAction={generation.run}
                />
            )}
            {browser && (
                <MenuItem
                    id="open-pull-request-form"
                    text={browser.label}
                    aria-label={browser.label}
                    icon={<ArrowUpRight aria-hidden="true" />}
                    description={browser.progress}
                    isDisabled={browser.disabled}
                    onAction={runBrowser}
                />
            )}
        </>
    );

    if (inline || single) return rows;

    return (
        <SubmenuTrigger>
            <MenuItem
                id="create-pull-request"
                icon={<ProviderIcon size={14} aria-hidden="true" />}
                text={menuLabel}
                endAffix={<ChevronRight aria-hidden="true" />}
            />
            <Popover spacing="xs" width={240}>
                <Menu aria-label={menuLabel} size="sm" onAction={() => onAction?.()}>
                    {rows}
                </Menu>
            </Popover>
        </SubmenuTrigger>
    );
}
