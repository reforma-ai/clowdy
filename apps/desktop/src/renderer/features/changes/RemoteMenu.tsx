import { Menu, MenuItem, MenuSeparator } from '@clowdy/components/List';
import { Spinner } from '@clowdy/components/Spinner';
import { SplitButton } from '@clowdy/components/SplitButton';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ArrowDown as ArrowDown8, ArrowUp as ArrowUp8 } from '@clowdy/icons/8';
import { ArrowDown, ArrowDownRight, ArrowUp, ArrowUpRight, Refresh } from '@clowdy/icons/14';
import { useEffect, useId, useRef, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useNow } from '../../shared/useNow';
import { useRootStore } from '../../stores';
import { openBaseMerge, openBranchMergeDialog } from './BranchMergeDialog';
import { cachedBranchListing } from './branchListings';
import {
    commitsWords,
    createRepositoryButton,
    githubBaseName,
    isFetchFirst,
    isProtectedBranch,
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
import type { PlaceChanges } from './PlaceChanges';

const ICONS: Record<'fetch' | 'pull' | 'push', ReactNode> = {
    fetch: <Refresh />,
    pull: <ArrowDown />,
    push: <ArrowUp />,
};

/** How many commits each way, as the arrows GitHub Desktop draws beside its button: up for what the branch has, down for what origin has. */
function Counts({ ahead, behind }: Pick<SyncView, 'ahead' | 'behind'>) {
    if (!ahead && !behind) return null;

    return (
        <span className={styles.counts} aria-hidden="true">
            {ahead ? (
                <span className={styles.count}>
                    <ArrowUp8 size={8} />
                    {ahead}
                </span>
            ) : null}
            {behind ? (
                <span className={styles.count}>
                    <ArrowDown8 size={8} />
                    {behind}
                </span>
            ) : null}
        </span>
    );
}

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
    model,
    github,
}: {
    facts: PlaceFacts;
    checkoutBranch?: string;
    protectedBranch?: string;
    /** The folder's path, whose last part is the name Publish repository offers for the repository. */
    folderPath: string;
    model: PlaceChanges;
    github?: GitHubAccessController;
}) {
    const root = useRootStore();
    const transport = usePlaceTransport();
    const remote = useRemoteActions(facts);
    const repository = useCreateRepository(facts);
    const now = useNow();
    const mergeRequest = useRef<AbortController | undefined>(undefined);
    const detailId = useId();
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
    const detail = off ? undefined : (tip ?? view.line);
    const base = model.base;
    const sync = () => {
        if (current !== undefined) void remote.sync({ branch: current });
    };

    const run = (key: string) => {
        if (key === 'merge-from' || key === 'merge-into' || key === 'merge-into-base') {
            if (key === 'merge-into-base' && !targetBase) return;
            if (current !== undefined && !facts.switching && !facts.creatingPullRequest) {
                mergeRequest.current?.abort();
                const options = {
                    transport,
                    remote,
                    placeKey: facts.key,
                    current,
                    hasOrigin,
                    mainBranch: checkoutBranch,
                    comparisonBase: base?.state === 'ready' ? base.name : undefined,
                };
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
                tooltip={tip ?? view.label}
                tooltipDisabled={!mergePrimary || facts.changingBase || running !== undefined}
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
                isMenuDisabled={creating || facts.changingBase}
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
                        {github && hasOrigin && (
                            <GitHubModeMenu controller={github} disabled={remote.busy || creating} />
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
                {view.kind !== 'update' && <Counts ahead={view.ahead} behind={view.behind} />}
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
