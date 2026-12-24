import { Menu, MenuItem, MenuSeparator, SubmenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { Spinner } from '@clowdy/components/Spinner';
import { SplitButton } from '@clowdy/components/SplitButton';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ArrowDown, ArrowDownRight, ArrowUp, ArrowUpRight, ChevronRight, Refresh } from '@clowdy/icons/14';
import { Github } from '@clowdy/icons/logo';
import { useEffect, useId, useRef, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useNow } from '../../shared/useNow';
import { useRootStore } from '../../stores';
import { openEffects } from '../openWith';
import { branchMergeOptions, openBaseMerge, openBranchMergeDialog } from './BranchMergeDialog';
import { cachedBranchListing } from './branchListings';
import { CreatePullRequest } from './CreatePullRequest';
import {
    commitsWords,
    createRepositoryButton,
    githubBaseName,
    isFetchFirst,
    isProtectedBranch,
    lastFetchedWords,
    remoteActions,
    type SyncView,
    syncButton,
} from './changesActions';
import { forgeWords } from './forgeWords';
import { retryGitSync, showGitFailure } from './GitFailureDialog';
import { GitHubModeMenu } from './GitHubModeMenu';
import { openPublishRepositoryDialog } from './PublishRepositoryDialog';
import styles from './RemoteMenu.module.css';
import { useCreateRepository } from './useCreateRepository';
import { useRemoteActions } from './useRemoteActions';

import type { ReactNode } from 'react';
import type { GitHubAccessController } from '../../shared/GitHubRepositoryAccess';
import type { PlaceFacts } from './gitFacts';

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
            <Text variant="xs" weight="medium" color={tone === 'warning' ? 'warning' : undefined} truncate>
                {label}
            </Text>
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

/**
 * One split button recommends the next action. Its menu keeps explicit Fetch, Pull, Push and branch merges available.
 */
export function RemoteMenu({
    facts,
    checkoutBranch,
    protectedBranch,
    folderPath,
    github,
    showPullRequestActions,
}: {
    facts: PlaceFacts;
    checkoutBranch?: string;
    protectedBranch?: string;
    /** The folder's path, whose last part is the name Publish repository offers for the repository. */
    folderPath: string;
    github?: { url: string; access: GitHubAccessController };
    showPullRequestActions?: boolean;
}) {
    const root = useRootStore();
    const transport = usePlaceTransport();
    const remote = useRemoteActions(facts);
    const repository = useCreateRepository(facts);
    const now = useNow();
    const mergeRequest = useRef<AbortController | undefined>(undefined);
    const detailId = useId();
    const githubPopoverId = useId();
    const status = facts.status.value;
    const current = status?.isRepository && status.head.kind === 'branch' ? status.head.name : undefined;
    const switching = facts.switching;
    useEffect(() => () => mergeRequest.current?.abort(), [facts, current, switching, transport]);
    const normalView =
        createRepositoryButton(status, facts.key.workspaceId, repository.creating) ??
        syncButton(status, remote.running, now, remote.syncPhase);
    const hasOrigin = status?.isRepository === true && status.origin;
    const baseStatus = status?.isRepository === true ? status.base : undefined;
    const baseName = baseStatus ? githubBaseName(baseStatus) : undefined;
    const cachedListing = cachedBranchListing(transport, facts.key);
    const hasLocalTargetBase =
        baseName !== undefined &&
        (!cachedListing?.isRepository ||
            Boolean(cachedListing.truncated) ||
            cachedListing.local.some(branch => branch.name === baseName));
    const targetBase =
        facts.key.workspaceId &&
        hasLocalTargetBase &&
        baseName !== current &&
        baseStatus?.state === 'ready' &&
        baseStatus.name !== current
            ? baseName
            : undefined;
    const baseProtected = isProtectedBranch({
        branch: targetBase,
        protectedBranch,
        hasOrigin,
    });
    const mergePrimary =
        normalView?.kind === 'fetch' &&
        targetBase !== undefined &&
        !baseProtected &&
        baseStatus?.state === 'ready' &&
        baseStatus.ahead > 0 &&
        !facts.status.stale &&
        !facts.status.loading;
    const view: SyncView | undefined =
        facts.changingBase && normalView
            ? {
                  kind: 'running',
                  get label() {
                      return m.desktop_conversation_changing_base();
                  },
              }
            : mergePrimary && normalView && targetBase
              ? { ...normalView, label: m.desktop_git_merge_into_target({ branch: targetBase }), action: undefined }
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
    const githubRepository = hasOrigin ? github : undefined;
    const pullRequest = showPullRequestActions && (
        <CreatePullRequest
            facts={facts}
            inline={!!githubRepository}
            accessSwitching={githubRepository?.access.switching !== undefined}
        />
    );
    const { running, notice } = remote;
    const creating = facts.creatingPullRequest;
    const initializing = repository.creating;
    const off =
        running === undefined &&
        !initializing &&
        !facts.changingBase &&
        (creating || (!mergePrimary && view.action === undefined) || facts.switching);
    const offHint = creating
        ? m.desktop_git_request_creating({ request: forgeWords(facts.provider).request })
        : facts.switching
          ? m.desktop_workspace_the_branch_is_being_changed_text()
          : view.title;
    const tip = off || running !== undefined ? undefined : view.title;
    const detail = off ? undefined : view.kind === 'push' || view.kind === 'pull' ? view.line : (tip ?? view.line);
    const diverged = view.kind === 'sync';
    const tooltip =
        diverged && status?.isRepository
            ? `${view.line}. ${lastFetchedWords(status.lastFetchedAt, now)}`
            : (tip ?? view.label);
    const sync = () => {
        if (current !== undefined) void remote.sync({ branch: current });
    };

    const run = (key: string) => {
        if (key === 'merge-from' || key === 'merge-into' || key === 'merge-into-base') {
            if (key === 'merge-into-base' && !targetBase) return;
            const options = branchMergeOptions(facts, transport, checkoutBranch);
            if (options && !facts.switching && !facts.creatingPullRequest) {
                mergeRequest.current?.abort();
                if (key === 'merge-into-base' && targetBase) {
                    const request = new AbortController();
                    mergeRequest.current = request;
                    void openBaseMerge(options, targetBase, request.signal);
                } else openBranchMergeDialog({ ...options, direction: key === 'merge-from' ? 'from' : 'into' });
            }
        } else if (key === 'push') {
            if (
                !facts.creatingPullRequest &&
                !facts.status.loading &&
                !facts.status.stale &&
                status?.isRepository &&
                status.head.kind === 'branch'
            ) {
                const { name: branch, commit } = status.head;
                void remote.push({ branch, commit });
            }
        } else if (key === 'fetch' || key === 'pull') {
            void remote.run(key);
        }
    };

    return (
        <div className={styles.root} data-sync={view.kind}>
            <SplitButton
                variant="filled"
                color="secondary"
                size="sm"
                wrap
                fullWidth
                contentClassName={styles.content}
                isDisabled={off}
                disabledReason={off ? offHint : undefined}
                isPending={running !== undefined || initializing || facts.changingBase}
                spinnerPlacement="none"
                aria-label={view.label}
                aria-describedby={detail ? detailId : undefined}
                // Keep the tooltip wrapper mounted so changing the action does not drop button focus.
                tooltip={tooltip}
                tooltipDisabled={(!mergePrimary && !diverged) || facts.changingBase || running !== undefined}
                tooltipPlacement="bottom"
                onPress={() => {
                    if (creating || facts.switching || facts.changingBase) return;
                    if (view.action === 'init') void repository.create();
                    else if (view.action === 'publish_repository')
                        openPublishRepositoryDialog({
                            transport,
                            facts,
                            folderPath,
                            openSettings: () => root.ui.openSettings('source-control'),
                        });
                    else if (mergePrimary) run('merge-into-base');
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
                        {actions.map(action => (
                            <MenuItem
                                key={action.id}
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
                        ))}
                        {githubRepository ? (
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
                                                aria-controls={
                                                    props['aria-expanded'] === 'true' ? githubPopoverId : undefined
                                                }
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
                                    <GitHubModeMenu
                                        controller={githubRepository.access}
                                        disabled={remote.busy || creating}
                                    />
                                    <Menu aria-label="GitHub" size="sm" autoFocus={false}>
                                        <MenuItem
                                            id="open-github-repository"
                                            text={m.desktop_connections_open_in_github()}
                                            icon={<Github size={14} aria-hidden="true" />}
                                            onAction={() => openEffects.openUrl(githubRepository.url)}
                                        />
                                        {pullRequest}
                                    </Menu>
                                </Popover>
                            </SubmenuTrigger>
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
                {(running !== undefined || initializing || facts.changingBase) && (
                    <Spinner size="xxs" className={styles.spinner} aria-hidden />
                )}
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
