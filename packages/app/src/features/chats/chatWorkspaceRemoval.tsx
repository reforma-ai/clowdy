import { Alert, AlertAction, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { useModalContext } from '@clowdy/components/Modal';
import { Show } from '@clowdy/components/Show';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { AttentionCircle } from '@clowdy/icons/14';
import { errorMessage } from '@clowdy/lib';
import { observable, observableRef, runInAction } from 'mobx';
import { observer } from 'mobx-react-lite';
import { createElement, type ReactElement, useEffect, useRef, useState } from 'react';

import { displayError } from '../../shared/i18nDaemon';
import { branchMergeOptions, openBranchMergeDialog } from '../changes/BranchMergeDialog';
import { gitAutoSyncOf } from '../changes/gitAutoSync';
import { gitFactsOf } from '../changes/gitFacts';
import { refreshFolderGit } from '../openWith';

import type { Chat, ChatWorkspaceRemoval, ChatWorkspaceRemovalOptions } from '@clowdy/protocol';
import type { ProjectState, RootStore } from '../../stores';

/** What the person chose in the Delete or Archive dialog besides acting on the chat. Read when Confirm is pressed, and observable so the button can follow it. */
export interface ChatWorkspaceRemovalChoice {
    removeWorkspace: boolean;
    workspaceRemoval?: ChatWorkspaceRemovalOptions;
    /** Confirm deletes something that restoring the chat does not bring back: a branch, changes that are not committed, or commits that no branch has. */
    losesWork?: boolean;
}

export const createRemovalChoice = (): ChatWorkspaceRemovalChoice =>
    observable<ChatWorkspaceRemovalChoice>(
        { removeWorkspace: false, workspaceRemoval: undefined, losesWork: false },
        { workspaceRemoval: observableRef }
    );

/**
 * Whether `chat` is the last active (unarchived) main chat in a ready Clowdy-managed worktree, ignoring its own threads below it,
 * archived sibling chats, and Ask side chats (which detach back to the folder if the worktree is removed). Used to decide when an
 * unused delete or an archive opens the confirmation modal.
 */
export function isLastActiveChatInManagedWorktree(
    root: RootStore,
    chat: Pick<Chat, 'id' | 'projectId' | 'workspace' | 'sideChat'>,
    projectState?: ProjectState
): boolean {
    if (chat.sideChat) return false;

    const workspace = chat.workspace;
    if (!workspace?.managed || !workspace.ready) return false;

    const project = projectState ?? root.projectState(chat.projectId);
    if (!project || project.status !== 'ready') return true;

    const below = new Set([chat.id, ...project.threadsBelow(chat.id).map(thread => thread.id)]);

    return ![...project.chats.values()].some(
        other =>
            !other.sideChat &&
            other.workspace?.id === workspace.id &&
            other.archivedAt === undefined &&
            !below.has(other.id)
    );
}

/** Refreshes Git facts, sidebar worktree cards, and navigation history after a chat action removes its worktree. */
export function refreshAfterChatWorkspaceRemoval(
    root: RootStore,
    chat: Pick<Chat, 'id' | 'projectId' | 'workspace'>
): void {
    const workspace = chat.workspace;
    if (!workspace) return;

    const transport = root.transportFor({ projectId: chat.projectId, chatId: chat.id });
    refreshFolderGit(chat.projectId, workspace.folderId);
    gitFactsOf(transport).refreshFolder({ projectId: chat.projectId, folderId: workspace.folderId });

    const daemonId = root.resolveDaemonId({ projectId: chat.projectId, chatId: chat.id });
    root.history.forgetWorktree(
        root.uiProjectIdFor(chat.projectId),
        daemonId,
        workspace.folderId,
        workspace.path,
        workspace.id
    );
}

type InspectionState =
    | { kind: 'idle' }
    | { kind: 'loading' }
    | { kind: 'error'; reason: string }
    | { kind: 'ready'; answer: ChatWorkspaceRemoval; legacy: boolean };

export interface InitialWorkspaceRemoval {
    inspection: Extract<InspectionState, { kind: 'ready' | 'error' }>;
    autoSync: boolean;
}

/** Reads the daemon's worktree inspection and Source Control Sync preference together before opening a modal. */
export async function inspectChatWorkspaceRemoval(
    root: RootStore,
    chat: Pick<Chat, 'id' | 'projectId'>
): Promise<InitialWorkspaceRemoval> {
    const transport = root.transportFor({ projectId: chat.projectId, chatId: chat.id });
    const sync = gitAutoSyncOf(transport, root.sessionForTransport(transport));
    const [autoSync, inspection] = await Promise.all([
        sync.known().catch(() => false),
        transport.getChatWorkspaceRemoval(chat.id).then(
            raw => {
                const legacy = raw.eligible === undefined;
                const answer: ChatWorkspaceRemoval = legacy
                    ? { ...raw, eligible: raw.removable, safe: raw.removable }
                    : raw;
                return { kind: 'ready' as const, answer, legacy };
            },
            error => {
                const reason =
                    error instanceof Error && error.message
                        ? displayError({ code: 'unavailable', message: error.message })
                        : errorMessage(error, m.desktop_settings_chat_worktree_check_failed());
                return { kind: 'error' as const, reason };
            }
        ),
    ]);

    return { inspection, autoSync };
}

/** Seeds a removal choice from an already-completed inspection so Confirm is accurate even before the modal effect runs. */
export function applyInitialRemoval(choice: ChatWorkspaceRemovalChoice, initial: InitialWorkspaceRemoval): void {
    if (initial.inspection.kind !== 'ready') {
        writeChoice(choice, undefined, false, false, false, initial.autoSync);
        return;
    }

    const { answer, legacy } = initial.inspection;
    const defaultOn = Boolean(answer.eligible && !answer.blockedReason && answer.safe);
    writeChoice(choice, answer, legacy, defaultOn, defaultOn && Boolean(answer.branch), initial.autoSync);
}

function baseDisplayName(base: string): string {
    return base.startsWith('origin/') ? base.slice('origin/'.length) : base;
}

function buildWarnings(
    answer: ChatWorkspaceRemoval,
    removeWorktree: boolean,
    deleteBranch: boolean,
    autoSync: boolean
): string[] {
    const warnings: string[] = [];

    if (removeWorktree) {
        const changes = answer.changes ?? 0;
        if (changes > 0) warnings.push(m.desktop_worktree_changes_lost({ count: changes }));
        if (answer.submodules) warnings.push(m.desktop_worktree_remove_submodules());
        if (answer.stranded) warnings.push(m.desktop_worktree_stranded_warning());
    }

    if (deleteBranch && answer.branch) {
        const pr = answer.pullRequest;
        const isOpenPr = pr?.state === 'open' || pr?.state === 'draft';
        const willDeleteOrigin = Boolean(autoSync && answer.hasOriginBranch);

        if (isOpenPr && pr) {
            warnings.push(
                willDeleteOrigin
                    ? m.desktop_settings_chat_worktree_open_pr_origin({ number: pr.number })
                    : m.desktop_settings_chat_worktree_open_pr_local({ number: pr.number })
            );
        }

        if (answer.branchIntegrated === false) {
            const baseName = answer.base ? baseDisplayName(answer.base) : undefined;
            if (answer.unpushed) {
                warnings.push(
                    baseName
                        ? m.desktop_settings_chat_worktree_branch_unpushed({ branch: answer.branch, base: baseName })
                        : m.desktop_worktree_branch_unmerged()
                );
            } else if (!isOpenPr) {
                if (willDeleteOrigin && baseName) {
                    warnings.push(
                        m.desktop_settings_chat_worktree_branch_unmerged_origin({
                            branch: answer.branch,
                            base: baseName,
                        })
                    );
                } else if (baseName) {
                    warnings.push(
                        m.desktop_settings_chat_worktree_branch_unmerged_base({ branch: answer.branch, base: baseName })
                    );
                } else {
                    warnings.push(m.desktop_worktree_branch_unmerged());
                }
            }
        }
    }

    return warnings;
}

/** What the switches ask of the daemon: nothing while the worktree stays. */
function choiceOf(
    answer: ChatWorkspaceRemoval | undefined,
    legacy: boolean,
    removeWorktree: boolean,
    deleteBranch: boolean,
    autoSync: boolean
): ChatWorkspaceRemovalChoice {
    if (!answer?.eligible || answer.blockedReason || !removeWorktree) return { removeWorkspace: false };
    if (legacy) return { removeWorkspace: true };

    const discard = Boolean((answer.changes ?? 0) > 0 || answer.submodules);
    const wantBranch = Boolean(deleteBranch && answer.branch && !answer.isBaseBranch);
    const wantOrigin = Boolean(wantBranch && answer.hasOriginBranch && autoSync);
    const expectedBranch =
        wantBranch && answer.branch && answer.branchCommit
            ? { name: answer.branch, commit: answer.branchCommit }
            : undefined;

    return {
        removeWorkspace: true,
        losesWork: discard || wantBranch || Boolean(answer.stranded),
        workspaceRemoval: {
            ...(discard && { discard: true }),
            deleteBranch: wantBranch,
            ...(wantOrigin && { deleteOrigin: true }),
            ...(expectedBranch && { expectedBranch }),
        },
    };
}

function writeChoice(choice: ChatWorkspaceRemovalChoice, ...picked: Parameters<typeof choiceOf>): void {
    const { removeWorkspace, workspaceRemoval, losesWork = false } = choiceOf(...picked);

    runInAction(() => {
        choice.removeWorkspace = removeWorkspace;
        choice.workspaceRemoval = workspaceRemoval;
        choice.losesWork = losesWork;
    });
}

export interface ChatWorktreeRemovalMessageProps {
    root: RootStore;
    chat: Pick<Chat, 'id' | 'projectId' | 'workspace'>;
    text?: string;
    choice: ChatWorkspaceRemovalChoice;
    project?: ProjectState;
    /** Pre-fetched inspection from the caller (used by Archive and unused-chat Delete so the modal never opens empty). */
    initial?: InitialWorkspaceRemoval;
}

const WorktreeMergeOffer = observer(function WorktreeMergeOffer({
    root,
    chat,
    workspace,
    branch,
}: {
    root: RootStore;
    chat: Pick<Chat, 'id' | 'projectId'>;
    workspace: NonNullable<Chat['workspace']>;
    branch: string;
}) {
    const { modal } = useModalContext();
    const transport = root.transportFor({ projectId: chat.projectId, chatId: chat.id });
    const store = gitFactsOf(transport);
    const facts = store.of({ projectId: chat.projectId, folderId: workspace.folderId, workspaceId: workspace.id });

    useEffect(() => {
        const release = store.observeStatus(facts.key);
        void store.refreshStatus(facts.key);
        return release;
    }, [store, facts]);

    const options = branchMergeOptions(facts, transport);
    const base = facts.base;
    if (facts.status.stale || options?.current !== branch || base?.state !== 'ready' || base.ahead === 0) return null;

    return (
        <Alert color="warning">
            <AlertIcon>
                <AttentionCircle />
            </AlertIcon>
            <AlertDescription>
                {m.desktop_git_stage_ahead({ count: base.ahead, base: baseDisplayName(base.name) })}
            </AlertDescription>
            <AlertAction>
                <Button
                    size="sm"
                    variant="ghost"
                    isDisabled={!modal.dismissable || facts.switching}
                    onPress={async () => {
                        if (modal.isClosing || !modal.dismissable) return;
                        await modal.close();
                        openBranchMergeDialog({ ...options, direction: 'into' });
                    }}
                >
                    {m.desktop_git_merge_into_branch()}
                </Button>
            </AlertAction>
        </Alert>
    );
});

/**
 * Confirmation body for deleting or archiving a chat with adaptive worktree removal controls:
 * - Safe (clean, integrated, no open PR): one combined switch, ON by default.
 * - Obstacles (dirty, unmerged/unpushed, open PR, base branch, stranded HEAD): two switches, OFF by default, with dynamic warning Alerts.
 * - Blocked (or failed check): locked full-opacity Switch with handle lock icon and hover tooltip.
 */
export function ChatWorktreeRemovalMessage({
    root,
    chat,
    text,
    choice,
    project,
    initial,
}: ChatWorktreeRemovalMessageProps) {
    const asked = initial !== undefined || isLastActiveChatInManagedWorktree(root, chat, project);
    const initialAnswer = initial?.inspection.kind === 'ready' ? initial.inspection.answer : undefined;
    const initialLegacy = initial?.inspection.kind === 'ready' ? initial.inspection.legacy : false;
    const initialDefaultOn = Boolean(initialAnswer?.eligible && !initialAnswer.blockedReason && initialAnswer.safe);

    const [inspection, setInspection] = useState<InspectionState>(() =>
        initial ? initial.inspection : asked ? { kind: 'loading' } : { kind: 'idle' }
    );
    const [autoSync, setAutoSync] = useState(() => initial?.autoSync ?? false);
    const [removeWorktree, setRemoveWorktree] = useState(initialDefaultOn);
    const [deleteBranch, setDeleteBranch] = useState(() => initialDefaultOn && Boolean(initialAnswer?.branch));
    const latest = useRef({
        answer: initialAnswer,
        legacy: initialLegacy,
        removeWorktree: initialDefaultOn,
        deleteBranch: initialDefaultOn && Boolean(initialAnswer?.branch),
        autoSync: initial?.autoSync ?? false,
    });

    const syncFromLatest = () => {
        const current = latest.current;
        writeChoice(
            choice,
            current.answer,
            current.legacy,
            current.removeWorktree,
            current.deleteBranch,
            current.autoSync
        );
    };

    const setSelection = (nextRemove: boolean, nextBranch: boolean) => {
        latest.current.removeWorktree = nextRemove;
        latest.current.deleteBranch = nextBranch;
        syncFromLatest();
        setRemoveWorktree(nextRemove);
        setDeleteBranch(nextBranch);
    };

    useEffect(() => {
        if (initial) {
            syncFromLatest();
            return undefined;
        }

        if (!asked) {
            latest.current = {
                answer: undefined,
                legacy: false,
                removeWorktree: false,
                deleteBranch: false,
                autoSync: false,
            };
            syncFromLatest();
            setInspection({ kind: 'idle' });
            return undefined;
        }

        let current = true;
        latest.current = {
            answer: undefined,
            legacy: false,
            removeWorktree: false,
            deleteBranch: false,
            autoSync: false,
        };
        syncFromLatest();
        setInspection({ kind: 'loading' });

        const transport = root.transportFor({ projectId: chat.projectId, chatId: chat.id });
        const sync = gitAutoSyncOf(transport, root.sessionForTransport(transport));
        void sync.known().then(enabled => {
            if (!current) return;
            latest.current.autoSync = enabled;
            syncFromLatest();
            setAutoSync(enabled);
        });

        transport.getChatWorkspaceRemoval(chat.id).then(
            raw => {
                if (!current) return;
                const legacy = raw.eligible === undefined;
                const answer: ChatWorkspaceRemoval = legacy
                    ? { ...raw, eligible: raw.removable, safe: raw.removable }
                    : raw;

                const defaultOn = Boolean(answer.eligible && !answer.blockedReason && answer.safe);
                const nextRemove = defaultOn;
                const nextBranch = defaultOn && Boolean(answer.branch);

                latest.current.answer = answer;
                latest.current.legacy = legacy;
                latest.current.removeWorktree = nextRemove;
                latest.current.deleteBranch = nextBranch;
                syncFromLatest();

                setInspection({ kind: 'ready', answer, legacy });
                setRemoveWorktree(nextRemove);
                setDeleteBranch(nextBranch);
            },
            error => {
                if (!current) return;
                latest.current.answer = undefined;
                latest.current.legacy = false;
                latest.current.removeWorktree = false;
                latest.current.deleteBranch = false;
                syncFromLatest();
                setRemoveWorktree(false);
                setDeleteBranch(false);
                const reason =
                    error instanceof Error && error.message
                        ? displayError({ code: 'unavailable', message: error.message })
                        : errorMessage(error, m.desktop_settings_chat_worktree_check_failed());
                setInspection({ kind: 'error', reason });
            }
        );

        return () => {
            current = false;
        };
    }, [root, chat.id, chat.projectId, asked, choice, initial]);

    const lockedLabel = (branch?: string) =>
        branch ? m.desktop_settings_chat_delete_worktree() : m.desktop_settings_chat_delete_worktree_only();

    const answer = inspection.kind === 'ready' ? inspection.answer : undefined;
    const isBlocked = Boolean(answer?.eligible && answer.blockedReason);
    const isSafe = Boolean(answer?.eligible && !answer.blockedReason && answer.safe);
    const hasObstacles = Boolean(answer?.eligible && !answer.blockedReason && !answer.safe);
    const warnings = hasObstacles && answer ? buildWarnings(answer, removeWorktree, deleteBranch, autoSync) : [];
    const hasWorktreeUi =
        inspection.kind === 'loading' || inspection.kind === 'error' || isBlocked || isSafe || hasObstacles;

    if (!text && !hasWorktreeUi) return null;

    return (
        <Box gap="lg">
            <Show when={text}>
                {copy => (
                    <Text variant="md" color="secondary">
                        {copy}
                    </Text>
                )}
            </Show>

            {hasObstacles &&
                !answer?.missing &&
                answer?.branchIntegrated === false &&
                answer.branch &&
                chat.workspace && (
                    <WorktreeMergeOffer root={root} chat={chat} workspace={chat.workspace} branch={answer.branch} />
                )}

            <Show when={inspection.kind === 'loading'}>
                <Switch size="sm" isPending isSelected={false}>
                    {m.desktop_settings_chat_checking_worktree()}
                </Switch>
            </Show>

            <Show when={inspection.kind === 'error'}>
                <Switch
                    size="sm"
                    locked
                    isSelected={false}
                    disabledReason={inspection.kind === 'error' ? inspection.reason : undefined}
                >
                    {lockedLabel(chat.workspace?.branch)}
                </Switch>
            </Show>

            <Show when={isBlocked && answer}>
                {blocked => (
                    <Switch size="sm" locked isSelected={false} disabledReason={blocked.blockedReason}>
                        {lockedLabel(blocked.branch)}
                    </Switch>
                )}
            </Show>

            <Show when={isSafe && answer}>
                {safeAnswer => (
                    <Switch
                        size="sm"
                        isSelected={removeWorktree}
                        onChange={selected => setSelection(selected, selected && Boolean(safeAnswer.branch))}
                    >
                        {safeAnswer.branch
                            ? m.desktop_settings_chat_delete_worktree()
                            : m.desktop_settings_chat_delete_worktree_only()}
                    </Switch>
                )}
            </Show>

            <Show when={hasObstacles && answer}>
                {obstacleAnswer => (
                    <Box gap="lg">
                        <Box gap="sm">
                            <Switch
                                size="sm"
                                isSelected={removeWorktree}
                                onChange={selected => setSelection(selected, selected ? deleteBranch : false)}
                            >
                                {m.desktop_settings_chat_delete_worktree_only()}
                            </Switch>

                            <Show when={obstacleAnswer.branch}>
                                {branch =>
                                    obstacleAnswer.isBaseBranch ? (
                                        <Switch
                                            size="sm"
                                            locked
                                            isSelected={false}
                                            disabledReason={m.desktop_settings_chat_worktree_base_branch_locked({
                                                branch,
                                            })}
                                        >
                                            {m.desktop_settings_chat_delete_branch()}
                                        </Switch>
                                    ) : (
                                        <Switch
                                            size="sm"
                                            isSelected={deleteBranch}
                                            onChange={selected =>
                                                setSelection(selected ? true : removeWorktree, selected)
                                            }
                                        >
                                            {m.desktop_settings_chat_delete_branch()}
                                        </Switch>
                                    )
                                }
                            </Show>
                        </Box>

                        <Show when={warnings.length > 0}>
                            <Alert color="warning" role="status">
                                <AlertIcon>
                                    <AttentionCircle />
                                </AlertIcon>
                                <AlertDescription>
                                    <Box gap="xs">
                                        {warnings.map(warning => (
                                            <div key={warning}>{warning}</div>
                                        ))}
                                    </Box>
                                </AlertDescription>
                            </Alert>
                        </Show>
                    </Box>
                )}
            </Show>
        </Box>
    );
}

/** Element helper so non-JSX callers (`archiveChat.ts`) can render the shared confirmation body cleanly. */
export function renderChatWorktreeRemovalMessage(props: ChatWorktreeRemovalMessageProps): ReactElement {
    return createElement(ChatWorktreeRemovalMessage, props);
}
