import { Menu, MenuItem, MenuSeparator } from '@clowdy/components/List';
import { Spinner } from '@clowdy/components/Spinner';
import { SplitButton } from '@clowdy/components/SplitButton';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import {
    ArrowDown,
    ArrowDownRight,
    ArrowUp,
    ArrowUpRight,
    Merge,
    MergeBase,
    MergeInto,
    Refresh,
} from '@clowdy/icons/14';
import { useEffect, useId, useRef, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useNow } from '../../shared/useNow';
import { useRootStore } from '../../stores';
import { openBranchMergeDialog } from './BranchMergeDialog';
import { baseDisplayName } from './baseName';
import { CommitCountBadge } from './CommitCountBadge';
import { ComparisonBasePicker } from './ComparisonBasePicker';
import { changeComparisonBase } from './changeComparisonBase';
import {
    commitsWords,
    createRepositoryButton,
    isFetchFirst,
    remoteActions,
    type SyncView,
    syncButton,
    updateFromBase,
} from './changesActions';
import { forgeWords } from './forgeWords';
import { retryGitSync, showGitFailure } from './GitFailureDialog';
import { GitHubModeMenu } from './GitHubModeMenu';
import { NOT_WITH_TEAM } from './gitHubIdentityRules';
import { openPublishRepositoryDialog } from './PublishRepositoryDialog';
import styles from './RemoteMenu.module.css';
import { useActionGate, useIssuingChat } from './useChatGitHubIdentity';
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
                    <ArrowUp size={10} />
                    {ahead}
                </span>
            ) : null}
            {behind ? (
                <span className={styles.count}>
                    <ArrowDown size={10} />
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
 * One split button recommends the next action. Its menu keeps explicit Fetch, Pull, Update and branch merges available.
 */
export function RemoteMenu({
    facts,
    checkoutBranch,
    folderPath,
    model,
    github,
}: {
    facts: PlaceFacts;
    checkoutBranch?: string;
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
    const anchor = useRef<HTMLDivElement>(null);
    const [baseOpen, setBaseOpen] = useState(false);
    const detailId = useId();
    const status = facts.status.value;
    const current = status?.isRepository && status.head.kind === 'branch' ? status.head.name : undefined;
    const destination = facts.key.workspaceId && checkoutBranch !== current ? checkoutBranch : undefined;
    const normalView =
        createRepositoryButton(status, facts.key.workspaceId, repository.creating) ??
        syncButton(status, remote.running, now, remote.syncPhase);
    const mainComparison = status?.isRepository ? status.mainWorktree : undefined;
    const mergePrimary =
        normalView?.kind === 'fetch' &&
        !!destination &&
        current !== undefined &&
        mainComparison?.branch === destination &&
        mainComparison.ahead > 0 &&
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
            : mergePrimary && normalView
              ? { ...normalView, label: m.desktop_git_merge_main_worktree(), action: undefined }
              : normalView;

    // A chat on a GitHub identity other than this computer's own Git: what each move to origin may do, and why not.
    // The open chat's own identity, checked again by the transport when the action runs. This computer's account confirmed by the backend acts as before.
    const chatGate = useActionGate(facts);
    const gate = chatGate?.kind === 'personal' ? undefined : chatGate;
    const { issue } = useIssuingChat();
    const gatedOff = (id: 'fetch' | 'pull' | 'push' | 'update' | 'sync'): string | undefined =>
        !gate
            ? undefined
            : gate.kind === 'blocked'
              ? gate.reason
              : id === 'fetch'
                ? gate.reasons.fetch
                : id === 'push'
                  ? gate.reasons.push
                  : NOT_WITH_TEAM;
    // The team identity pushes the checked-out branch: the button that only pushes (or publishes) it does that.
    const teamPush =
        gate?.kind === 'team' &&
        view?.action === 'sync' &&
        (view?.kind === 'push' || view?.kind === 'publish') &&
        !view?.behind;
    const mainGated =
        !gate || mergePrimary || view?.action === undefined || view?.action === 'init'
            ? undefined
            : view?.action === 'fetch'
              ? gatedOff('fetch')
              : teamPush
                ? gatedOff('push')
                : view?.action === 'publish_repository'
                  ? gate.kind === 'blocked'
                      ? gate.reason
                      : NOT_WITH_TEAM
                  : gatedOff(view?.action === 'update' ? 'update' : 'sync');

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
    const update = updateFromBase(status);
    const { running, notice } = remote;
    const creating = facts.creatingPullRequest;
    const initializing = repository.creating;
    const off =
        running === undefined &&
        !initializing &&
        !facts.changingBase &&
        (creating || (!mergePrimary && view.action === undefined) || facts.switching || mainGated !== undefined);
    const offHint = creating
        ? m.desktop_git_request_creating({ request: forgeWords(facts.provider).request })
        : facts.switching
          ? m.desktop_workspace_the_branch_is_being_changed_text()
          : (mainGated ?? view.title);
    const hasOrigin = status?.isRepository === true && status.origin;
    const updateBlocked =
        !hasOrigin || facts.switching || creating || remote.isPending('update') || gatedOff('update') !== undefined;
    const tip = off || running !== undefined ? undefined : view.title;
    const detail = off ? undefined : (tip ?? view.line);
    const base = model.base;
    const selectedBase = base && 'name' in base ? base.name : undefined;
    const baseLabel =
        !base && facts.status.loading
            ? m.desktop_workspace_loading()
            : base?.state === 'no_base' && selectedBase
              ? `${baseDisplayName(selectedBase)} (unavailable)`
              : base?.state === 'no_merge_base'
                ? `${baseDisplayName(base.name)} (no common history)`
                : selectedBase !== undefined
                  ? baseDisplayName(selectedBase)
                  : m.desktop_workspace_unavailable();
    const sync = () => {
        if (current !== undefined) void issue(() => remote.sync({ branch: current }));
    };

    const run = (key: string) => {
        if (key === 'change-base') {
            setBaseOpen(true);
        } else if (key === 'merge-from' || key === 'merge-into' || key === 'merge-into-checkout') {
            if (key === 'merge-into-checkout' && !destination) return;
            if (current !== undefined && !facts.switching && !facts.creatingPullRequest) {
                openBranchMergeDialog({
                    transport,
                    remote,
                    placeKey: facts.key,
                    current,
                    direction: key === 'merge-from' ? 'from' : 'into',
                    hasOrigin,
                    mainBranch: checkoutBranch,
                    comparisonBase: base?.state === 'ready' ? base.name : undefined,
                    ...(key === 'merge-into-checkout' && { checkoutBranch: destination }),
                });
            }
        } else if (key === 'push') {
            if (
                gatedOff('push') === undefined &&
                !facts.creatingPullRequest &&
                !facts.status.loading &&
                !facts.status.stale &&
                status?.isRepository &&
                status.head.kind === 'branch'
            ) {
                const { name: branch, commit } = status.head;
                void issue(() => remote.push({ branch, commit }));
            }
        } else if (key === 'fetch' || key === 'pull' || key === 'update') {
            if (gatedOff(key) === undefined) void issue(() => remote.run(key));
        }
    };

    return (
        <div ref={anchor} className={styles.root} data-sync={view.kind}>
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
                tooltipDisabled={!mergePrimary}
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
                    else if (mergePrimary) run('merge-into-checkout');
                    else if (mainGated !== undefined) return;
                    else if (teamPush) run('push');
                    else if (view.action === 'sync') sync();
                    else if (view.action) {
                        const action = view.action;
                        void issue(() => remote.run(action));
                    }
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
                                {...(gatedOff(action.id) && { description: gatedOff(action.id), stacked: true })}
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
                                    gatedOff(action.id) !== undefined ||
                                    (action.id === 'push'
                                        ? remote.busy || facts.status.loading || facts.status.stale
                                        : remote.isPending(action.id))
                                }
                            />
                        ))}
                        <MenuItem
                            id="change-base"
                            icon={<MergeBase aria-hidden="true" />}
                            preserveLabel
                            text={m.desktop_git_change_base()}
                            isDisabled={remote.busy}
                            endAffix={
                                <Text variant="xs" color="secondary" truncate title={baseLabel}>
                                    {baseLabel}
                                </Text>
                            }
                        />
                        {github && hasOrigin && !gate && (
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
                        {update && (
                            <MenuItem
                                id="update"
                                icon={<Merge />}
                                text={update.label}
                                isDisabled={updateBlocked}
                                {...(gatedOff('update') && { description: gatedOff('update'), stacked: true })}
                            />
                        )}
                        {destination && (
                            <MenuItem
                                id="merge-into-checkout"
                                icon={<MergeInto />}
                                text={m.desktop_git_merge_main_worktree()}
                                isDisabled={current === undefined || facts.switching || creating}
                            />
                        )}
                    </Menu>
                }
            >
                <SyncWords label={view.label} line={view.line} tone={view.tone} />
                {view.kind === 'update' && view.behind ? (
                    <CommitCountBadge direction="down" count={view.behind} />
                ) : (
                    <Counts ahead={view.ahead} behind={view.behind} />
                )}
                {(running !== undefined || initializing || facts.changingBase) && (
                    <Spinner size="xxs" className={styles.spinner} aria-hidden />
                )}
            </SplitButton>
            {baseOpen && (
                <ComparisonBasePicker
                    facts={facts}
                    selected={selectedBase}
                    anchor={anchor.current}
                    onPick={base => {
                        setBaseOpen(false);
                        void changeComparisonBase(root, facts, base);
                    }}
                    onClose={() => setBaseOpen(false)}
                />
            )}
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
