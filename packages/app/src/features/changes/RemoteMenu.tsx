import { Menu, MenuItem, MenuSeparator, SubmenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { Spinner } from '@clowdy/components/Spinner';
import { SplitButton } from '@clowdy/components/SplitButton';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Attention } from '@clowdy/icons/12';
import { ArrowDown, ArrowDownRight, ArrowUp, ArrowUpRight, ChevronRight, Refresh, Undo } from '@clowdy/icons/14';
import { Github } from '@clowdy/icons/logo';
import { parsePullRequestUrl } from '@clowdy/protocol';
import { useEffect, useId, useRef, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useNow } from '../../shared/useNow';
import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { openEffects } from '../openWith';
import { openDeviceSettings } from '../settings/openDeviceSettings';
import { openSpaceFoldersDialog } from '../settings/projects/SpaceFoldersDialog';
import { spaceClones } from '../spaceFolders/spaceClones';
import { useFolderClone } from '../spaceFolders/useFolderSetupState';
import { branchMergeOptions, openBaseMerge, openBranchMergeDialog } from './BranchMergeDialog';
import { CreatePullRequest, usePullRequestCreation } from './CreatePullRequest';
import {
    cloneRepositoryButton,
    commitsWords,
    createRepositoryButton,
    githubBaseName,
    isFetchFirst,
    lastFetchedWords,
    type RemoteActionView,
    remoteActions,
    type SyncView,
    syncButton,
    syncIntegration,
} from './changesActions';
import { abortMerge, askAgentToResolveConflicts } from './conflictActions';
import { forgeWords, pullRequestNumber } from './forgeWords';
import { retryGitSync, showGitFailure } from './GitFailureDialog';
import { GitHubModeMenu } from './GitHubModeMenu';
import { openPublishRepositoryDialog } from './PublishRepositoryDialog';
import styles from './RemoteMenu.module.css';
import { useCreateRepository } from './useCreateRepository';
import { useRemoteActions } from './useRemoteActions';

import type { GitPullRequestSummary } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { GitHubAccessController } from '../../shared/useGitHubRepositoryAccess';
import type { PlaceFacts } from './gitFacts';
import type { RemoteActions } from './RemoteActions';

const ICONS: Record<'fetch' | 'pull' | 'push', ReactNode> = {
    fetch: <Refresh />,
    pull: <ArrowDown />,
    push: <ArrowUp />,
};

type SyncCopy = Pick<SyncView, 'label' | 'line' | 'tone'>;

function SyncWords({ label, line, tone }: SyncCopy) {
    const [copy, setCopy] = useState<{ current: SyncCopy; outgoing?: SyncCopy }>({ current: { label, line, tone } });
    const { current, outgoing } = copy;

    if (current.label !== label || current.line !== line || current.tone !== tone) {
        // Keep the latest subtitle, but don't replay the transition when only the fetch clock ticks.
        setCopy({ current: { label, line, tone }, outgoing: current.label === label ? outgoing : current });
    }

    const words = ({ label, line, tone }: SyncCopy) => (
        <>
            {tone === 'danger' ? (
                <span className={styles.dangerLabel}>
                    <Attention aria-hidden="true" className={styles.lineIcon} />
                    <Text variant="xs" weight="medium" color="danger" truncate className={styles.label}>
                        {label}
                    </Text>
                </span>
            ) : (
                <Text
                    variant="xs"
                    weight="medium"
                    color={tone === 'warning' ? 'warning' : undefined}
                    truncate
                    className={styles.label}
                >
                    {label}
                </Text>
            )}
            {line && (
                <Text
                    variant="xs"
                    color={tone === 'warning' ? 'warning' : 'secondary'}
                    truncate
                    className={styles.line}
                >
                    {line}
                </Text>
            )}
        </>
    );

    return (
        <span className={styles.words}>
            <span key={label} className={styles.copy} data-sync-copy data-entering={!!outgoing || undefined}>
                {words({ label, line, tone })}
            </span>
            {outgoing && (
                <span
                    key={outgoing.label}
                    className={styles.copy}
                    data-outgoing
                    aria-hidden="true"
                    onAnimationEnd={() => setCopy(copy => ({ current: copy.current }))}
                >
                    {words(outgoing)}
                </span>
            )}
        </span>
    );
}

/** Target branch and commit for an explicit push from a branch menu. */
export function pushTargetOf(facts: PlaceFacts): { branch: string; commit: string } | undefined {
    const status = facts.status.value;
    if (
        facts.creatingPullRequest ||
        facts.status.loading ||
        facts.status.stale ||
        !status?.isRepository ||
        status.head.kind !== 'branch'
    ) {
        return undefined;
    }
    return { branch: status.head.name, commit: status.head.commit };
}

/** Shared Fetch / Pull / Push menu row rendered by Source Control and worktree branch menus. */
export function RemoteActionMenuItem({
    action,
    facts,
    remote,
    creating,
}: {
    action: RemoteActionView;
    facts: PlaceFacts;
    remote: RemoteActions;
    creating: boolean;
}) {
    return (
        <MenuItem
            id={action.id}
            icon={ICONS[action.id]}
            text={action.label}
            endAffix={
                action.count !== undefined ? (
                    <Text variant="xs" color="secondary">
                        {commitsWords(action.count)}
                    </Text>
                ) : undefined
            }
            isDisabled={
                action.disabled ||
                creating ||
                (action.id === 'push'
                    ? remote.busy || facts.status.loading || facts.status.stale
                    : remote.isPending(action.id))
            }
        />
    );
}

export function OpenPullRequestMenuItem({
    request,
    onAction,
}: {
    request: GitPullRequestSummary;
    onAction?: () => void;
}) {
    const provider = parsePullRequestUrl(request.url)?.provider === 'gitlab' ? 'gitlab' : undefined;

    return (
        <MenuItem
            id="open-pull-request"
            text={m.desktop_git_request_open({ request: pullRequestNumber(request.number, provider) })}
            icon={<ArrowUpRight aria-hidden="true" />}
            onAction={() => {
                onAction?.();
                openEffects.openUrl(request.url);
            }}
        />
    );
}

/** Shared GitHub submenu with repository access and the actions for the branch's PR. */
export function GitHubMenuSubmenu({
    githubRepository,
    remoteBusy,
    creating,
    showPullRequestActions,
    requestActions,
    openRequest,
    loadingPullRequest = false,
    onAction,
}: {
    githubRepository: { url: string; access: GitHubAccessController };
    remoteBusy: boolean;
    creating: boolean;
    showPullRequestActions: boolean;
    requestActions: ReturnType<typeof usePullRequestCreation>;
    openRequest?: GitPullRequestSummary;
    loadingPullRequest?: boolean;
    onAction?: () => void;
}) {
    const githubPopoverId = useId();

    return (
        <SubmenuTrigger>
            <MenuItem
                id="github"
                icon={<Github size={14} aria-hidden="true" />}
                text="GitHub"
                endAffix={<ChevronRight aria-hidden="true" />}
                render={props =>
                    'href' in props ? (
                        <a {...props} />
                    ) : (
                        <div
                            {...props}
                            aria-haspopup="dialog"
                            aria-controls={props['aria-expanded'] === 'true' ? githubPopoverId : undefined}
                        />
                    )
                }
            />
            <Popover
                aria-label="GitHub"
                spacing="xs"
                width={260}
                render={props => <div {...props} id={githubPopoverId} />}
            >
                <GitHubModeMenu controller={githubRepository.access} disabled={remoteBusy || creating} />
                <Menu aria-label="GitHub" size="sm" autoFocus={false} onAction={() => onAction?.()}>
                    <MenuItem
                        id="open-github-repository"
                        text={m.desktop_connections_open_in_github()}
                        icon={<Github size={14} aria-hidden="true" />}
                        onAction={() => openEffects.openUrl(githubRepository.url)}
                    />
                    {openRequest ? (
                        <OpenPullRequestMenuItem request={openRequest} />
                    ) : loadingPullRequest ? (
                        <MenuItem
                            id="loading-pull-request"
                            icon={<Spinner size="xxs" aria-hidden="true" />}
                            text={m.desktop_loading_details()}
                            isDisabled
                        />
                    ) : (
                        showPullRequestActions && <CreatePullRequest actions={requestActions} inline />
                    )}
                </Menu>
            </Popover>
        </SubmenuTrigger>
    );
}

/**
 * One split button recommends the next action. Its menu keeps explicit Fetch, Pull, Push and branch merges available.
 */
export function RemoteMenu({
    facts,
    checkoutBranch,
    folderPath,
    github,
    showPullRequestActions,
    openRequest,
}: {
    facts: PlaceFacts;
    checkoutBranch?: string;
    /** The folder's path, whose last part is the name Publish repository offers for the repository. */
    folderPath: string;
    github?: { url: string; access: GitHubAccessController };
    showPullRequestActions?: boolean;
    openRequest?: GitPullRequestSummary;
}) {
    const root = useRootStore();
    const ui = useProjectUi();
    const transport = usePlaceTransport();
    const remote = useRemoteActions(facts);
    const repository = useCreateRepository(facts);
    const { project } = useProjectState();
    const { projectId, folderId, workspaceId } = facts.key;
    const clone = useFolderClone(transport, projectId, workspaceId ? undefined : { id: folderId, path: folderPath });
    const isCloning = !workspaceId && (spaceClones.isRunning(projectId, folderId) || Boolean(clone?.cloning));
    const now = useNow();
    const mergeRequest = useRef<AbortController | undefined>(undefined);
    const detailId = useId();
    const status = facts.status.value;
    const current = status?.isRepository && status.head.kind === 'branch' ? status.head.name : undefined;
    const baseName = status?.isRepository ? githubBaseName(status.base) : undefined;
    const { changingBase, switching } = facts;
    useEffect(
        () => () => mergeRequest.current?.abort(),
        [facts, current, baseName, changingBase, switching, transport]
    );
    const normalView =
        cloneRepositoryButton(clone, isCloning) ??
        createRepositoryButton(status, facts.key.workspaceId, repository.creating) ??
        syncButton(status, remote.running, now, remote.syncPhase);
    const githubRepository = status?.isRepository === true && status.origin ? github : undefined;
    const accessSwitching = githubRepository?.access.switching !== undefined;
    const requestActions = usePullRequestCreation({
        facts,
        inline: !!githubRepository,
        accessSwitching,
    });
    const { generation, browser } = requestActions;
    const recommendation =
        !openRequest &&
        !accessSwitching &&
        !remote.busy &&
        !switching &&
        !facts.status.stale &&
        !facts.status.loading &&
        !facts.pullRequest.stale &&
        !facts.pullRequest.loading
            ? syncIntegration(
                  status,
                  facts.github,
                  normalView,
                  !!showPullRequestActions && !!generation && !generation.disabled
              )
            : undefined;
    const creating = facts.creatingPullRequest;
    const activity = remote.activityLabel;
    const creatingLabel = creating
        ? generation?.generating
            ? generation.detail
            : (browser?.progress ?? m.desktop_git_request_creating({ request: forgeWords(facts.provider).short }))
        : undefined;
    const view: SyncView | undefined =
        changingBase && normalView
            ? {
                  kind: 'running',
                  get label() {
                      return m.desktop_conversation_changing_base();
                  },
              }
            : creatingLabel && normalView
              ? {
                    kind: 'running',
                    label: creatingLabel,
                }
              : activity && normalView
                ? {
                      kind: 'running',
                      label: activity,
                  }
                : recommendation?.action === 'generate' && generation?.count
                  ? {
                        kind: 'generate',
                        label: generation.label,
                        line: m.desktop_git_commits_into_base({
                            commits: generation.count,
                            branch: recommendation.branch,
                        }),
                    }
                  : recommendation?.action === 'merge'
                    ? {
                          kind: 'merge',
                          label: m.desktop_git_merge_into_target({ branch: recommendation.branch }),
                          line: status?.isRepository ? lastFetchedWords(status.lastFetchedAt, now) : undefined,
                      }
                    : normalView;

    const failure = remote.failure;
    useEffect(() => {
        if (!failure || remote.failure !== failure) return;
        const branch = failure.syncBranch;
        const retry =
            failure.action === 'sync' && isFetchFirst(failure.message) && branch
                ? () => {
                      retryGitSync(remote, branch);
                  }
                : undefined;
        showGitFailure('Git operation failed', failure, retry, transport);
        remote.dismiss();
    }, [facts, failure, remote]);

    if (!view) return null;

    const actions = remoteActions(status, facts.switching);
    const pullRequest = openRequest ? (
        <OpenPullRequestMenuItem request={openRequest} />
    ) : (
        showPullRequestActions && <CreatePullRequest actions={requestActions} inline={!!githubRepository} />
    );
    const { running, notice } = remote;
    const initializing = repository.creating;
    const pending =
        isCloning || running !== undefined || initializing || facts.changingBase || creating || activity !== undefined;
    const off = !pending && ((!recommendation && view.action === undefined) || facts.switching);
    const offHint = facts.switching
        ? m.desktop_workspace_the_branch_is_being_changed_text()
        : (view.title ?? view.line);
    const tip = off || pending ? undefined : view.title;
    const detail = off ? offHint : view.kind === 'push' || view.kind === 'pull' ? view.line : (tip ?? view.line);
    const sync = () => {
        if (current !== undefined) void remote.sync({ branch: current });
    };

    const hasConflicts = () => {
        const now = facts.status.value;
        return now?.isRepository === true && (now.merging?.conflicts ?? 0) > 0;
    };
    const mayAbortMerge = () => hasConflicts() && !remote.busy;

    const run = (key: string) => {
        if (key === 'abort') abortMerge(remote, mayAbortMerge);
        else if (key === 'merge-from' || key === 'merge-into') {
            const options = branchMergeOptions(facts, transport, checkoutBranch);
            if (options && !facts.switching && !facts.creatingPullRequest) {
                mergeRequest.current?.abort();
                openBranchMergeDialog({ ...options, direction: key === 'merge-from' ? 'from' : 'into' });
            }
        } else if (key === 'push') {
            const target = pushTargetOf(facts);
            if (target) void remote.push(target);
        } else if (key === 'fetch' || key === 'pull') {
            void remote.run(key);
        }
    };

    return (
        <div className={styles.root} data-sync={view.kind} data-sync-tone={view.tone}>
            <SplitButton
                variant="filled"
                color="secondary"
                size="sm"
                wrap
                className={styles.plate}
                contentClassName={styles.content}
                isDisabled={off}
                isPending={pending}
                spinnerPlacement="none"
                aria-label={view.label}
                aria-describedby={detail ? detailId : undefined}
                onPress={() => {
                    if (pending || facts.switching) return;
                    if (view.action === 'clone') {
                        // The window says what is in the way and offers to move it.
                        if (clone?.hasFiles)
                            openSpaceFoldersDialog({
                                root,
                                project,
                                initialDaemonId: root.daemonIdForTransport(transport),
                            });
                        else if (clone) void spaceClones.clone(clone);
                    } else if (view.action === 'init') void repository.create();
                    else if (view.action === 'publish_repository')
                        openPublishRepositoryDialog({
                            transport,
                            facts,
                            folderPath,
                            openSettings: () => openDeviceSettings(root, 'source-control', transport),
                        });
                    else if (view.kind === 'generate') generation?.run();
                    else if (view.kind === 'merge' && recommendation) {
                        const options = branchMergeOptions(facts, transport, checkoutBranch);
                        if (!options) return;
                        mergeRequest.current?.abort();
                        const request = new AbortController();
                        mergeRequest.current = request;
                        void openBaseMerge(options, recommendation.branch, request.signal);
                    } else if (view.action === 'resolve_conflicts') askAgentToResolveConflicts(ui, facts.status.value);
                    else if (view.action === 'sync') sync();
                    else if (view.action) void remote.run(view.action);
                }}
                // Everything in the menu is of a repository: the folder that is none has the one button.
                showMenu={status?.isRepository === true}
                isMenuDisabled={(creating && !showPullRequestActions) || facts.changingBase}
                menuLabel="More source control actions"
                menuTooltip={m.desktop_workspace_source_control_actions()}
                menuWidth={260}
                menu={
                    <Menu
                        aria-label={m.desktop_workspace_source_control_actions()}
                        size="sm"
                        onAction={key => run(String(key))}
                    >
                        {hasConflicts() && (
                            <MenuItem
                                id="abort"
                                icon={<Undo />}
                                text={m.desktop_workspace_abort_merge()}
                                isDanger
                                isDisabled={!mayAbortMerge()}
                            />
                        )}
                        {hasConflicts() && <MenuSeparator />}
                        {actions.map(action => (
                            <RemoteActionMenuItem
                                key={action.id}
                                action={action}
                                facts={facts}
                                remote={remote}
                                creating={creating}
                            />
                        ))}
                        {githubRepository ? (
                            <GitHubMenuSubmenu
                                githubRepository={githubRepository}
                                remoteBusy={remote.busy}
                                creating={creating}
                                showPullRequestActions={!!showPullRequestActions}
                                requestActions={requestActions}
                                openRequest={openRequest}
                            />
                        ) : (
                            pullRequest
                        )}
                        <MenuSeparator />
                        <MenuItem
                            id="merge-from"
                            icon={<ArrowDownRight />}
                            text={m.desktop_git_merge_from_branch()}
                            isDisabled={current === undefined || facts.switching || creating}
                        />
                        <MenuItem
                            id="merge-into"
                            icon={<ArrowUpRight />}
                            text={m.desktop_git_merge_into_branch()}
                            isDisabled={current === undefined || facts.switching || creating}
                        />
                    </Menu>
                }
            >
                <SyncWords label={view.label} line={view.line} tone={view.tone} />
                {pending && <Spinner size="xxs" className={styles.spinner} aria-hidden />}
            </SplitButton>
            {detail && (
                <span id={detailId} hidden>
                    {detail}
                </span>
            )}

            {notice && !(notice.tone === 'warning' && status?.isRepository && status.merging) && (
                <Text
                    variant="xs"
                    color={notice.tone === 'warning' ? 'warning' : 'secondary'}
                    role="status"
                    select="text"
                >
                    {notice.words}
                </Text>
            )}
        </div>
    );
}
