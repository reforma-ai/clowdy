import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import {
    GridList,
    GridListHeader,
    GridListItem,
    GridListSection,
    RowActionButton,
    RowControls,
    useCellEditMode,
} from '@clowdy/components/List';
import { PanelContent, PanelEmptyRow } from '@clowdy/components/Panel';
import { Popover, PopoverTrigger, useContextMenu } from '@clowdy/components/Popover';
import { Show } from '@clowdy/components/Show';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import {
    Archive,
    AttentionCircle,
    Check,
    Close,
    CornerBottomLeft,
    Folder,
    Message,
    More,
    NewChat,
    Plus,
    Robot2,
    Server,
    Summary,
} from '@clowdy/icons/14';
import { OsWindows } from '@clowdy/icons/assets';
import { Apple } from '@clowdy/icons/logo';
import { cn } from '@clowdy/lib';
import { folderNames, isTerminalRunStatus, mainFolder, rebindNewChatDraftKey } from '@clowdy/protocol';
import { when } from 'mobx';
import {
    type CSSProperties,
    type KeyboardEvent,
    type MouseEvent,
    memo,
    type ReactNode,
    useCallback,
    useEffect,
    useRef,
    useState,
} from 'react';

import { parseEnrolledDaemonId } from '../../bridge/daemons';
import { PlaceTransportProvider, usePlaceTransport } from '../../daemon/usePlaceTransport';
import { hotkeys, useCommands, useHotkeyScope } from '../../hotkeys';
import { undoStack } from '../../hotkeys/undo';
import { SidebarHeading, useRunLabel } from '../../shared';
import { displayError } from '../../shared/i18nDaemon';
import { useFileDragHover } from '../../shared/useFileDragHover';
import { useLasting } from '../../shared/useLasting';
import { ProjectSelect } from '../../shell/ProjectSelect';
import { ProjectProvider, useProjectState, useProjectUi, useRootStore } from '../../stores';
import { canDiscardNewChatDraft, type NewChatDraft } from '../../stores/NewChatDrafts';
import { foldFinishedWork } from '../../stream/turns';
import { deviceOrder } from '../backends/deviceOrder';
import {
    type BranchPullRequestKey,
    type BranchPullRequests,
    branchPullRequestsOf,
} from '../changes/branchPullRequests';
import { abandonDraftCapture, reconcileAnnotationCaptures } from '../chats/annotationCapture';
import { archiveChat, archiveRun } from '../chats/archiveChat';
import { ChatMenu } from '../chats/ChatMenu';
import { chatProvider, chatWritability } from '../chats/chatProvider';
import { isRunActive } from '../chats/chatRun';
import { perform } from '../chats/commands';
import { draftOf, hasDraftWords, messageOf, newChatDraftKey, useDraftRevision } from '../chats/composerDrafts';
import { filesOf, useDraftFilesRevision } from '../chats/composerFiles';
import { replyQuoteOf, useReplyQuotesRevision } from '../chats/composerQuotes';
import { deleteChat } from '../chats/deleteChat';
import { DictationRowStatus, isDictatingChat } from '../chats/dictation/DictationRowStatus';
import { discardAnnotationDraft } from '../chats/discardAnnotationDraft';
import { downloadChat } from '../chats/download';
import { isDraftSending } from '../chats/draftSending';
import { hasQuestionDraftForChat } from '../chats/existingChatJournal';
import { forkChat } from '../chats/forkChat';
import { startHandoff } from '../chats/handoff';
import { workspaceHead } from '../openWith/workspaceHead';
import { isFolderMissing } from '../settings/projects/projectView';
import { openSpaceFoldersDialog } from '../settings/projects/SpaceFoldersDialog';
import { ProviderIcon } from '../settings/providers/ProviderIcon';
import { isSideChat } from '../sideChats/sideChatsStore';
import { spaceFolderSetupConnection } from '../spaceFolders/SpaceFolders';
import { spaceClones } from '../spaceFolders/spaceClones';
import { spacePlacementsOf } from '../spaceFolders/spacePlacement';
import { taskDraftDoc } from '../tasks/commands';
import styles from './AgentList.module.css';
import { WorktreeArchiveButton } from './ArchiveButton';
import { AGENTS_SCOPE, agentCommands } from './agentCommands';
import {
    type AgentGroup,
    type AgentRow,
    type AgentSelection,
    agentGroups,
    agentRows,
    agentsWorkingInside,
    ancestorChats,
    asksThePerson,
    busySubagents,
    type ChatRow,
    chatDotTone,
    createThreadVisibility,
    folderById,
    groupFolderOf,
    isActiveThread,
    nativeAgentsByRoot,
    orchestratorOf,
    type SubagentRow,
    visibleChats,
    WORKING_SUMMARY_PREFIX,
    type WorkingSummaryRow,
} from './agentTree';
import { BranchPullRequestBadge } from './BranchPullRequestBadge';
import { ChatIcon, ChatStatus } from './ChatIcon';
import { ChatListCard } from './ChatListCard';
import { chatListPreferences } from './chatListPreferences';
import { openNewChat } from './openNewChat';
import { openWorktreeWorkspace } from './openWorktreeWorkspace';
import { ProjectMenu } from './ProjectMenu';
import { RowFold } from './RowFold';
import { SubagentMenu } from './SubagentMenu';
import { spaceSwitcher } from './spaceSwitcherPreference';
import { useChatListOrder } from './useChatListOrder';
import { WorktreeCardHeader } from './WorktreeCardHeader';
import { samePath, worktreeLabel } from './workspaceChoice';
import { chatWorktreeKey, type WorktreeCard, worktreeCards, worktreeKey, worktreeRank } from './worktreeCards';

import type { Chat, ChatId, FolderId, FolderWorktrees, ProjectInfo, Run } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';
import type { ProjectState } from '../../stores';
import type { DaemonMachineChoice, DaemonProjectBinding } from '../../stores/RootStore';

const NO_RUNS: readonly Run[] = [];
const NO_MISSING: ReadonlySet<FolderId> = new Set();

/** The ids of the rows a grouped list adds: the heading of a folder's group, and the row of a group with no chat. Chat ids never look like them. */
const GROUP_PREFIX = '@folder:';
const EMPTY_PREFIX = '@empty:';
const LINKED_THREAD_PREFIX = '@linked-thread:';
const ARCHIVE_PREFIX = '@archive:';
const DRAFT_PREFIX = '@draft:';
const SETUP_PREFIX = '@setup:';
const SIMPLE_ARCHIVE_KEY = '@simple';
const groupKey = (folderId: FolderId, daemonId?: string) =>
    daemonId ? `${GROUP_PREFIX}${folderId}@${encodeURIComponent(daemonId)}` : `${GROUP_PREFIX}${folderId}`;
const emptyKey = (folderId: FolderId, daemonId?: string) =>
    daemonId ? `${EMPTY_PREFIX}${folderId}@${encodeURIComponent(daemonId)}` : `${EMPTY_PREFIX}${folderId}`;

/** What a line of the list is: a chat (or a thread) or a sub-agent of one; the heading of a folder's group, or the note of a group that has no chat. */
type ListEntry =
    | { kind: 'row'; row: AgentRow }
    | { kind: 'draft'; draft: NewChatDraft }
    | {
          kind: 'group';
          key: string;
          group: AgentGroup;
          binding: DaemonProjectBinding & { state: ProjectState };
          archived: (Chat & { archivedAt: number })[];
          isCollapsed: boolean;
      }
    | { kind: 'empty'; key: string; folderId: FolderId }
    /** In a list without folder headings: a folder of the Space that is not ready on this computer. */
    | { kind: 'setup'; key: string; name: string; isCloning: boolean }
    | {
          kind: 'archive';
          key: string;
          chats: (Chat & { archivedAt: number })[];
          projectState?: ProjectState;
          transport?: Transport;
      }
    | {
          kind: 'worktree';
          domKey: string;
          card: WorktreeCard;
          hasArchive: boolean;
          isCollapsed: boolean;
          rows: AgentRow[];
          drafts: NewChatDraft[];
          linkedThreads: Chat[];
      };

interface DeviceSection {
    daemonId: string;
    machineName: string;
    status: DaemonMachineChoice['status'];
    error?: string;
    showHeader: boolean;
    entries: ListEntry[];
    archived: (Chat & { archivedAt: number })[];
    state?: ProjectState;
    transport?: Transport;
}

type SyncDeviceState = 'loading' | 'done' | 'failed';

interface SyncDeviceItem {
    daemonId: string;
    machineId?: string;
    backendId?: string;
    isLocal: boolean;
    name: string;
    state: SyncDeviceState;
    /** Loading only because the device is (re)connecting, not because its Space is loading for the first time. */
    reconnecting?: boolean;
}

/** How long a device stays connecting before the syncing card shows it. */
const RECONNECTING_CARD_DELAY_MS = 3000;

/** The key of a line's row in the grid list: a chat's id, a sub-agent's run id, or the id of a heading or a note. */
const entryKey = (entry: ListEntry) =>
    entry.kind === 'draft'
        ? `${DRAFT_PREFIX}${entry.draft.id}`
        : entry.kind === 'row'
          ? entry.row.id
          : entry.kind === 'group'
            ? entry.key
            : entry.kind === 'worktree'
              ? entry.domKey
              : entry.kind === 'archive'
                ? `${ARCHIVE_PREFIX}${entry.key}`
                : entry.key;

/** A row's `⋯` button and the right-click menu are the same actions; a rename is a rename of the row it started on. */
interface ChatActions {
    rename: (chat: Chat) => void;
    branch: (chat: Chat, handoff: boolean) => void;
    download: (chat: Chat) => void;
    canFork: (chat: Chat) => boolean;
    archive: (chat: Chat) => void;
    promote: (chat: Chat) => void;
    remove: (chat: Chat) => void;
    /** Why the chat can be neither archived nor deleted now; absent when it can. */
    busy: (chat: Chat) => string | undefined;
}

/**
 * The project's agents: the row that starts a chat, then the chats in use in the person's order, each with what works for it below: the native sub-agents it
 * started and the threads its agents started in one list, oldest first, folded until the person opens them, except a compact working summary row (with Show
 * working summary on) or what waits for the person. Archived chats are in the Space menu's archive and take their threads with them. `missing` are the
 * folders gone from the disk (`Screen` reads them once for the list and the new-chat page): their group is marked and its new-chat button is off. In the
 * folder layout, chats stand under a heading whose chevron folds the group and whose name opens its checkout.
 */
export function AgentList({
    selection,
    chats,
    missing,
    isCovered,
    projectInfo,
    sidebarWorktrees,
    unsettledWorkspaces,
    bindings,
    machineChoices,
    worktreesByDaemon,
    unsettledByDaemon,
    infoByDaemon,
    missingByDaemon,
    activeBinding,
    ensuringMachine,
    devicesLoading = false,
    preview = false,
}: {
    selection: AgentSelection;
    chats: readonly Chat[];
    missing: ReadonlySet<FolderId>;
    /** The side panel is in the place of the chat, so the list is a plate of its own. */
    isCovered: boolean;
    projectInfo?: ProjectInfo;
    sidebarWorktrees?: readonly FolderWorktrees[];
    unsettledWorkspaces?: ReadonlySet<string>;
    bindings?: readonly DaemonProjectBinding[];
    machineChoices?: readonly DaemonMachineChoice[];
    worktreesByDaemon?: ReadonlyMap<string, readonly FolderWorktrees[]>;
    unsettledByDaemon?: ReadonlyMap<string, ReadonlySet<string>>;
    infoByDaemon?: ReadonlyMap<string, ProjectInfo>;
    missingByDaemon?: ReadonlyMap<string, ReadonlySet<FolderId>>;
    activeBinding?: DaemonProjectBinding;
    ensuringMachine?: string | null;
    devicesLoading?: boolean;
    preview?: boolean;
}) {
    const root = useRootStore();
    useDraftRevision();
    useDraftFilesRevision();
    useReplyQuotesRevision();
    const project = useProjectState();
    const ui = useProjectUi();

    const runLabel = useRunLabel();
    const [archiveOpenKey, setArchiveOpenKey] = useState<string | null>(null);
    const [discardingDrafts, setDiscardingDrafts] = useState<ReadonlySet<string>>(new Set());
    const archiving = useRef(new Set<ChatId>());
    const [archivingIds, setArchivingIds] = useState<ReadonlySet<ChatId>>(new Set());
    const [renamingId, setRenamingId] = useState<ChatId | null>(null);
    const saveRename = useRef<() => void>(() => {});
    const [menuChat, setMenuChat] = useState<Chat | null>(null);
    // The sub-agent whose right-click menu is open; at most one of this and `menuChat` is set.
    const [menuRun, setMenuRun] = useState<Run | null>(null);
    // The chat whose `⋯` menu is open: its row keeps the hover plate while the pointer is in the menu.
    const [menuOpenId, setMenuOpenId] = useState<ChatId | null>(null);
    const list = useRef<HTMLDivElement>(null);
    const contextMenu = useContextMenu();
    const transport = usePlaceTransport({ projectId: project.id });
    const fallbackBinding: DaemonProjectBinding = {
        daemonId: root.daemons.primaryId,
        isLocal: !root.cloudOnly && root.transport.isLocal !== false,
        status: 'connected',
        transport,
        project: project.project,
        state: project,
    };
    const isTerminalStatus = (status: DaemonMachineChoice['status']) =>
        status === 'offline' || status === 'revoked' || status === 'failed' || status === 'unavailable';
    const isDaemonConnecting = (daemonId: string) =>
        typeof root.isEnrolledDaemonConnecting === 'function' && root.isEnrolledDaemonConnecting(daemonId);
    const choiceRank = new Map((machineChoices ?? []).map((choice, index) => [choice.daemonId, index]));
    const orderKeysOf = (item: { daemonId: string; machineId?: string; backendId?: string }) =>
        typeof root.deviceOrderKeys === 'function'
            ? root.deviceOrderKeys(item)
            : (item.machineId ?? parseEnrolledDaemonId(item.daemonId)?.machineId ?? item.daemonId);
    const compareDevices = (
        a: { daemonId: string; machineId?: string; backendId?: string; isLocal: boolean; name: string },
        b: { daemonId: string; machineId?: string; backendId?: string; isLocal: boolean; name: string }
    ) => {
        if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
        const oa = deviceOrder.rankOf(orderKeysOf(a));
        const ob = deviceOrder.rankOf(orderKeysOf(b));
        if (oa !== undefined && ob !== undefined && oa !== ob) return oa - ob;
        if (oa !== undefined && ob === undefined) return -1;
        if (oa === undefined && ob !== undefined) return 1;
        const ra = choiceRank.get(a.daemonId);
        const rb = choiceRank.get(b.daemonId);
        if (ra !== undefined && rb !== undefined && ra !== rb) return ra - rb;
        if (ra !== undefined && rb === undefined) return -1;
        if (ra === undefined && rb !== undefined) return 1;
        return a.name.localeCompare(b.name) || a.daemonId.localeCompare(b.daemonId);
    };
    const rawBindings = (bindings ?? [fallbackBinding]).filter(
        (binding): binding is DaemonProjectBinding & { state: ProjectState } =>
            Boolean(
                binding.state &&
                    !binding.state.backendOnly &&
                    (binding.isLocal || binding.state.status === 'ready') &&
                    !root.isRemovedDevice?.(binding.daemonId)
            )
    );
    const loadedBindings = [...rawBindings].sort((a, b) =>
        compareDevices(
            {
                daemonId: a.daemonId,
                machineId: a.machineId,
                backendId: a.backendId,
                isLocal: a.isLocal,
                name: root.daemonLabel(a.daemonId),
            },
            {
                daemonId: b.daemonId,
                machineId: b.machineId,
                backendId: b.backendId,
                isLocal: b.isLocal,
                name: root.daemonLabel(b.daemonId),
            }
        )
    );
    const defaultBinding = loadedBindings[0] ?? fallbackBinding;
    const chatBinding = new Map<ChatId, DaemonProjectBinding & { state: ProjectState }>();
    const allChats = new Map<ChatId, Chat>();
    for (const binding of loadedBindings) {
        const info = binding.isLocal
            ? (infoByDaemon?.get(binding.daemonId) ?? projectInfo)
            : infoByDaemon?.get(binding.daemonId);
        if (info) {
            const histories = branchPullRequestsOf(binding.transport);
            for (const workspace of info.workspaces ?? []) {
                if (workspace.exists)
                    histories.rememberWorkspaceBranch(
                        info.projectId,
                        workspace.workspaceId,
                        workspace.detached ? null : (workspace.branch ?? null)
                    );
            }
        }
        for (const chat of binding.state.chats.values()) {
            allChats.set(chat.id, chat);
            chatBinding.set(chat.id, binding);
        }
    }
    const stateOfChat = (chat: Chat) => chatBinding.get(chat.id)?.state ?? project;
    const runOf = (chat: Chat) => orchestratorOf(chat, stateOfChat(chat).runs);
    const branchBusy = useRef(false);
    const actions: ChatActions = {
        download: chat => void downloadChat(root.transportFor({ projectId: chat.projectId, chatId: chat.id }), chat),
        canFork: chat => {
            if (!chat.orchestratorRunId) return false;
            const chatTransport =
                chatBinding.get(chat.id)?.transport ??
                (typeof root.transportFor === 'function'
                    ? root.transportFor({ projectId: chat.projectId, chatId: chat.id })
                    : root.transport);
            const { agents, status } =
                typeof root.agentsFor === 'function'
                    ? root.agentsFor({ transport: chatTransport })
                    : { agents: root.agents, status: root.agentsStatus };
            return chatWritability(chat, runOf(chat), agents, status).writable;
        },
        branch: (chat, handoff) =>
            void (async () => {
                if (branchBusy.current || !chat.orchestratorRunId) return;
                branchBusy.current = true;
                const version = ui.navigationVersion;
                const stillOpen = () => ui.navigationVersion === version;
                const ownerState = stateOfChat(chat);
                try {
                    const stream = root
                        .streamsFor({ projectId: chat.projectId, chatId: chat.id })
                        .of(chat.orchestratorRunId);
                    await stream.load();
                    if (stream.status === 'loading') await when(() => stream.status !== 'loading');
                    if (!stillOpen()) return;
                    if (stream.status !== 'ready') {
                        toast.error({ message: m.desktop_conversation_the_conversation_could_not_be_loaded() });
                        return;
                    }
                    const answer = foldFinishedWork(stream.items, isRunActive(runOf(chat))).findLast(
                        block => block.kind === 'item' && block.answer
                    );
                    if (!answer || answer.kind !== 'item') {
                        toast.error({ message: m.desktop_conversation_there_is_no_answer_to_fork_yet() });
                        return;
                    }
                    const run = runOf(chat);
                    const engine = chatProvider(chat, run);
                    if (!handoff && !answer.item.canFork && !engine) {
                        toast.error({ message: m.desktop_conversation_the_agent_for_this_answer_is_unknown() });
                        return;
                    }
                    if (!handoff && answer.item.canFork) {
                        await forkChat({
                            root,
                            project: ownerState,
                            ui,
                            chatId: chat.id,
                            itemId: answer.item.id,
                            stillOpen,
                        });
                    } else {
                        await startHandoff({
                            root,
                            ui,
                            chat,
                            run,
                            itemId: answer.item.id,
                            engine,
                            stillOpen,
                        });
                    }
                } finally {
                    branchBusy.current = false;
                }
            })(),
        // The popover hands focus back to its trigger as it closes: starting at once would have that blur end the rename.
        rename: chat => void setTimeout(() => setRenamingId(chat.id), 150),
        promote: chat => void perform(root, { type: 'chat.promote', chatId: chat.id }),
        archive: chat => {
            if (archiving.current.has(chat.id)) return;
            archiving.current.add(chat.id);
            setArchivingIds(new Set(archiving.current));
            const ownerState = stateOfChat(chat);
            void (async () => {
                try {
                    const archived = await archiveChat(root, ui, chat, selection.chat?.id === chat.id);
                    if (archived) {
                        // The command can finish before the event that removes the row. Do not hold it forever if the feed is interrupted.
                        await when(
                            () =>
                                !ownerState.chats.has(chat.id) ||
                                ownerState.chats.get(chat.id)?.archivedAt !== undefined,
                            {
                                timeout: 3000,
                            }
                        ).catch(() => {});
                    }
                } finally {
                    archiving.current.delete(chat.id);
                    setArchivingIds(new Set(archiving.current));
                }
            })();
        },
        remove: chat =>
            deleteChat(root, chat, runOf(chat) !== undefined, stateOfChat(chat).threadsBelow(chat.id).length),
        // The daemon refuses both while an agent of the chat works, or an agent of a thread that would go with it.
        busy: chat => {
            if (archivingIds.has(chat.id)) return m.desktop_conversation_archiving_chat();
            if (isRunActive(runOf(chat))) return m.desktop_conversation_stop_the_chat_first();

            return stateOfChat(chat)
                .threadsBelow(chat.id)
                .some(thread => isActiveThread(thread, stateOfChat(chat).runs))
                ? m.desktop_conversation_stop_its_threads_first()
                : undefined;
        },
    };

    // The chat of a sub-agent whose page is open is the open chat too, and the sub-agent's row is the selected one (the chat's row is, while that has none). The new-chat page has none.
    const openChatId = selection.draft ? undefined : selection.chat?.id;
    const openRun = selection.draft ? undefined : selection.run;
    const grouped = ui.groupByFolder;
    const groupedByWorktree = ui.groupByWorktree;
    const draftItems = ui.newChatDrafts.drafts.filter(
        ({ daemonId }) =>
            !daemonId ||
            daemonId === root.daemons.primaryId ||
            (!root.remoteDevicesPaused && !root.isRemovedDevice?.(daemonId))
    );
    const draftScopeProjectId = ui.projectId ?? project.id;
    const draftKeyOf = (draft: NewChatDraft) => `${newChatDraftKey(draftScopeProjectId)}:${draft.id}`;
    const draftAddress = (draft: NewChatDraft) => {
        if (draft.daemonId && root.isRemovedDevice?.(draft.daemonId)) return undefined;
        const binding = draft.daemonId
            ? (bindings ?? [fallbackBinding]).find(item => item.daemonId === draft.daemonId)
            : (loadedBindings.find(item => item.isLocal) ?? defaultBinding);
        if (!binding) return undefined;
        const projectId = binding.project.id;
        const key = draftKeyOf(draft);
        const draftId = rebindNewChatDraftKey(key, draftScopeProjectId, projectId);
        if (draftId)
            return {
                transport: binding.transport,
                projectId,
                key,
                draftId,
                connected: binding.status === 'connected',
            };
    };
    const latestDraftAddress = useRef(draftAddress);
    latestDraftAddress.current = draftAddress;
    const bindingKey = loadedBindings.map(b => `${b.daemonId}:${b.project.id}`).join(',');
    useEffect(() => {
        const reconcile = () => {
            for (const draft of ui.newChatDrafts.drafts) {
                if (draft.annotationCaptures?.length && !draft.deleting) {
                    const address = latestDraftAddress.current(draft);
                    if (address)
                        void reconcileAnnotationCaptures(
                            address.transport,
                            address.projectId,
                            address.key,
                            address.draftId
                        ).catch(() => {});
                }
            }
        };
        reconcile();
        window.addEventListener('focus', reconcile);
        return () => window.removeEventListener('focus', reconcile);
    }, [project, root, ui, bindingKey]);

    const bindingOfDraft = (draft: NewChatDraft) =>
        draft.daemonId
            ? loadedBindings.find(b => b.daemonId === draft.daemonId)
            : (loadedBindings.find(b => b.isLocal) ?? loadedBindings[0]);
    const draftFolder = (draft: NewChatDraft) => {
        const targetFolders = bindingOfDraft(draft)?.project.folders ?? project.project.folders;
        return (targetFolders.find(folder => folder.id === draft.folderId) ?? mainFolder({ folders: targetFolders }))
            ?.id;
    };
    const additionalDraftKey = (draft: NewChatDraft) => {
        const folderId = draftFolder(draft);
        return folderId && draft.workspace?.mode === 'existing'
            ? worktreeKey(folderId, draft.workspace.path)
            : undefined;
    };

    const { showFinishedThreads, showWorkingSummary, showUnusedWorktrees, showWorkProgress } = chatListPreferences;
    const rank = new Map(ui.worktreeOrder.map((key, index) => [key, index]));
    const additionalCards: WorktreeCard[] = [];
    const mainCards: WorktreeCard[] = [];
    const cards: WorktreeCard[] = [];
    const groups: { group: AgentGroup; binding: DaemonProjectBinding & { state: ProjectState } }[] = [];
    const allArchived: (Chat & { archivedAt: number })[] = [];
    const archivedByCard = new Map<string, (Chat & { archivedAt: number })[]>();
    const daemonCardKey = (daemonId: string, key: string) => `${daemonId}\0${key}`;
    const belongsToSideChat = (state: ProjectState, chat: Chat) =>
        isSideChat(chat) || ancestorChats(state.chats, chat.id).some(isSideChat);
    const addArchived = (
        map: Map<string, (Chat & { archivedAt: number })[]>,
        key: string | undefined,
        archived: Chat & { archivedAt: number }
    ) => {
        if (!key) return;
        const list = map.get(key) ?? [];
        list.push(archived);
        map.set(key, list);
    };

    for (const binding of loadedBindings) {
        const bState = binding.state;
        const bFolders = bState.project.folders;
        const bChats =
            bindings === undefined && binding === loadedBindings[0]
                ? chats
                : visibleChats([...bState.chats.values()], ui.chatOrder);
        const bWorktrees = binding.isLocal
            ? (worktreesByDaemon?.get(binding.daemonId) ?? sidebarWorktrees)
            : worktreesByDaemon?.get(binding.daemonId);
        const bUnsettled = binding.isLocal
            ? (unsettledByDaemon?.get(binding.daemonId) ?? unsettledWorkspaces)
            : unsettledByDaemon?.get(binding.daemonId);
        const bInfo = binding.isLocal
            ? (infoByDaemon?.get(binding.daemonId) ?? projectInfo)
            : infoByDaemon?.get(binding.daemonId);
        const bMissing = binding.isLocal
            ? (missingByDaemon?.get(binding.daemonId) ?? missing)
            : (missingByDaemon?.get(binding.daemonId) ?? NO_MISSING);
        const machineName = root.daemonLabel(binding.daemonId);
        const stamp = (card: WorktreeCard): WorktreeCard => ({
            ...card,
            daemonId: binding.daemonId,
            isLocal: binding.isLocal,
            machineName,
            daemonStatus: binding.status,
            ...(binding.error && { daemonError: binding.error }),
            transport: binding.transport,
            projectState: bState,
        });

        const bAdditional = worktreeCards(
            bChats,
            bState.chats.values(),
            bFolders,
            bWorktrees,
            bInfo,
            ui.worktreeOrder,
            bUnsettled
        ).map(stamp);

        for (const draft of draftItems) {
            if (bindingOfDraft(draft) !== binding) continue;
            const key = additionalDraftKey(draft);
            if (!key || bAdditional.some(card => card.key === key) || draft.workspace?.mode !== 'existing') continue;
            const folder = bFolders.find(candidate => candidate.id === draftFolder(draft));
            if (!folder) continue;
            bAdditional.push(
                stamp({
                    key,
                    folder,
                    folderName:
                        agentGroups([], bFolders).find(group => group.folder.id === folder.id)?.name ?? folder.path,
                    path: draft.workspace.path,
                    missing: false,
                    pending: true,
                    used: false,
                    roots: [],
                    linkedChats: [],
                })
            );
        }

        const bGroups = agentGroups(bChats, bFolders);
        for (const group of bGroups) groups.push({ group, binding });

        const bMain: WorktreeCard[] = groupedByWorktree
            ? bGroups.map(group =>
                  stamp({
                      key: worktreeKey(group.folder.id, group.folder.path),
                      main: true,
                      folder: group.folder,
                      folderName: group.name,
                      path: group.folder.path,
                      missing: bMissing.has(group.folder.id),
                      pending: false,
                      used: true,
                      actual: bWorktrees
                          ?.find(entry => entry.folderId === group.folder.id)
                          ?.worktrees.find(tree => tree.main && !tree.missing),
                      roots: group.roots.filter(chat => !chat.workspace),
                      linkedChats: [...bState.chats.values()].filter(
                          chat =>
                              !chat.workspace &&
                              chat.archivedAt === undefined &&
                              folderById(bFolders, chat.folderId).id === group.folder.id
                      ),
                  })
              )
            : [];

        const bCards = [...bMain, ...bAdditional].sort(
            (a, b) =>
                bFolders.indexOf(a.folder) - bFolders.indexOf(b.folder) ||
                Number(Boolean(b.main)) - Number(Boolean(a.main)) ||
                worktreeRank(a, rank) - worktreeRank(b, rank)
        );

        additionalCards.push(...bAdditional);
        mainCards.push(...bMain);
        cards.push(...bCards);

        for (const chat of bState.chats.values()) {
            if (chat.archivedAt === undefined || belongsToSideChat(bState, chat)) continue;
            const archived = chat as Chat & { archivedAt: number };
            allArchived.push(archived);
            const workspace = chat.workspace;
            const folder =
                (workspace && bFolders.find(candidate => candidate.id === workspace.folderId)) ??
                folderById(bFolders, chat.folderId);
            const mainKey = folder && worktreeKey(folder.id, folder.path);
            const cardKey = workspace ? chatWorktreeKey(chat, bCards) : mainKey;
            addArchived(archivedByCard, cardKey ? daemonCardKey(binding.daemonId, cardKey) : undefined, archived);
            if (workspace && cardKey !== mainKey && mainKey)
                addArchived(archivedByCard, daemonCardKey(binding.daemonId, mainKey), archived);
        }
    }

    // Remember Git's canonical path as soon as it is known, including for archived chats.
    useEffect(() => {
        if (preview) return;
        const aliases = new Map(
            additionalCards.flatMap(card => (card.orderAliases ?? []).map(alias => [alias, card.key] as const))
        );
        const next = [
            ...new Set(ui.worktreeOrder.flatMap(key => (aliases.has(key) ? [aliases.get(key)!, key] : [key]))),
        ];
        if (next.length !== ui.worktreeOrder.length || next.some((key, index) => key !== ui.worktreeOrder[index]))
            ui.setWorktreeOrder(next);
    });

    const shownAdditional = additionalCards.filter(
        card =>
            draftItems.some(draft => additionalDraftKey(draft) === card.key) ||
            card.roots.length > 0 ||
            showUnusedWorktrees
    );
    const draftCardKey = (draft: NewChatDraft) =>
        additionalDraftKey(draft) ??
        (draft.workspace?.mode !== 'existing'
            ? mainCards.find(
                  card => card.daemonId === bindingOfDraft(draft)?.daemonId && card.folder.id === draftFolder(draft)
              )?.key
            : undefined);
    const shownCards = cards.filter(card => card.main || shownAdditional.includes(card));
    const cardCounts = new Map<string, number>();
    for (const card of shownCards) cardCounts.set(card.key, (cardCounts.get(card.key) ?? 0) + 1);
    const cardDomKey = (card: WorktreeCard) =>
        (cardCounts.get(card.key) ?? 0) > 1 && card.daemonId
            ? `${card.key}@${encodeURIComponent(card.daemonId)}`
            : card.key;
    const scopeDaemon = (daemonId: string) => (loadedBindings.length > 1 ? daemonId : undefined);
    const orderedChats =
        bindings !== undefined && allChats.size > 0 ? visibleChats([...allChats.values()], ui.chatOrder) : chats;
    const pendingMoves = useRef(new Set<ChatId>());
    const moveTargets = new Map<
        string,
        {
            folderId: FolderId;
            daemonId?: string;
            projectId?: string;
            path?: string;
            label: string;
            card: boolean;
        }
    >(
        shownCards
            .filter(card => !card.missing && !card.pending && card.daemonStatus === 'connected')
            .map(
                card =>
                    [
                        cardDomKey(card),
                        {
                            folderId: card.folder.id,
                            daemonId: card.daemonId,
                            projectId: card.projectState?.id,
                            path: card.main ? undefined : card.path,
                            label: card.main ? card.folderName : (card.branch ?? card.path),
                            card: true,
                        },
                    ] as const
            )
    );
    if (grouped && !groupedByWorktree) {
        for (const { group, binding } of groups) {
            const missingFolders = missingByDaemon?.get(binding.daemonId) ?? (binding.isLocal ? missing : NO_MISSING);
            if (binding.status !== 'connected' || missingFolders.has(group.folder.id)) continue;
            moveTargets.set(groupKey(group.folder.id, scopeDaemon(binding.daemonId)), {
                folderId: group.folder.id,
                daemonId: binding.daemonId,
                projectId: binding.project.id,
                path: undefined,
                label: group.name,
                card: false,
            });
        }
    }
    const chatMove = (id: ChatId, key: string) => {
        const chat = allChats.get(id);
        const binding = chatBinding.get(id);
        const to = moveTargets.get(key);
        if (
            !chat ||
            !binding ||
            !to ||
            pendingMoves.current.has(id) ||
            chat.archivedAt !== undefined ||
            chat.parentChatId ||
            chat.sideChat ||
            chat.workflowRunId ||
            chat.queue?.length ||
            chat.projectId !== to.projectId ||
            binding.daemonId !== to.daemonId
        )
            return undefined;
        const run = runOf(chat);
        if (run && !isTerminalRunStatus(run.status)) return undefined;
        const currentFolder = chat.folderId ?? mainFolder(binding.project).id;
        if (currentFolder === to.folderId && chat.workspace?.path === to.path) return undefined;
        return { chat, to, state: binding.state };
    };
    const order = useChatListOrder(orderedChats, openChatId, cards, shownCards, allChats, {
        canMove: (id, key) => Boolean(chatMove(id, key)),
        move: (id, key) => {
            const move = chatMove(id, key);
            if (!move) return;
            const { chat, to, state } = move;
            pendingMoves.current.add(id);
            void (async () => {
                try {
                    const result = await root.commandForProject(state, {
                        type: 'chat.move',
                        chatId: id,
                        folderId: to.folderId,
                        worktreePath: to.path,
                        expected: { folderId: chat.folderId, workspaceId: chat.workspace?.id },
                    });
                    if (!result.ok) throw new Error(displayError(result.error));
                    if (to.card) ui.expandWorktree(key);
                    else ui.expandFolder(to.folderId);
                    toast.success({ message: m.desktop_conversation_moved_to_place({ place: to.label }) });
                } catch (error) {
                    toast.error({ message: displayError(error) });
                } finally {
                    pendingMoves.current.delete(id);
                }
            })();
        },
    });
    const archiveSubagent = useRef<(run: Run) => void>(() => {});
    archiveSubagent.current = run => {
        const ownerState = loadedBindings.find(b => b.state.runs.has(run.id))?.state ?? project;
        void archiveRun(root, ownerState, ui, run, selection.draft ? undefined : selection.run);
    };
    const onArchiveSubagent = useCallback((run: Run) => archiveSubagent.current(run), []);
    const rowsOf = (roots: readonly Chat[], ownerState?: ProjectState) => {
        const state = ownerState ?? (roots[0] ? stateOfChat(roots[0]) : project);
        const agentsByRoot = nativeAgentsByRoot(state.runs.values());
        const agentsOf = (chat: Chat): readonly Run[] =>
            (chat.orchestratorRunId !== undefined && agentsByRoot.get(chat.orchestratorRunId)) || NO_RUNS;
        return agentRows({
            roots,
            threadsOf: chatId => state.threadsOf(chatId),
            runs: state.runs,
            agentsOf,
            expanded: new Set(ui.expandedChats),
            showFinished: showFinishedThreads,
            showWorkingSummary,
            openChatId,
            openRunId: openRun?.id,
        });
    };
    const rowEntries = (roots: readonly Chat[], ownerState?: ProjectState): ListEntry[] =>
        rowsOf(roots, ownerState).map(row => ({ kind: 'row', row }));
    allArchived.sort((a, b) => b.archivedAt - a.archivedAt);
    for (const list of archivedByCard.values()) list.sort((a, b) => b.archivedAt - a.archivedAt);
    const showDeviceHeader = (binding: DaemonProjectBinding) => Boolean(root.cloudOnly) || !binding.isLocal;
    const needsSetup = (binding: DaemonProjectBinding, folderId: FolderId) => {
        // Another device is set up in the folders window, and says nothing of what is missing here.
        if (!binding.isLocal) return undefined;
        const info = infoByDaemon?.get(binding.daemonId) ?? projectInfo;
        const read = info?.folders.find(folder => folder.folderId === folderId);
        const setup = read?.setup;
        const isCloning = spaceClones.isRunning(binding.project.id, folderId) || Boolean(setup?.cloning);
        // The personal Space makes its folder again by itself.
        const isGone = isFolderMissing(read) && !binding.project.personal;
        return setup || isCloning || isGone ? { isCloning } : undefined;
    };
    const loadedDevices: DeviceSection[] = [];
    const deviceDrafts = new Set<NewChatDraft>();
    let totalSimpleRows = 0;

    for (const binding of loadedBindings) {
        const bState = binding.state;
        const bFolders = bState.project.folders;
        const bChats =
            bindings === undefined && binding === loadedBindings[0]
                ? chats
                : visibleChats([...bState.chats.values()], ui.chatOrder);
        const bDrafts = draftItems.filter(draft => bindingOfDraft(draft) === binding);
        for (const draft of bDrafts) deviceDrafts.add(draft);
        const bShownCards = groupedByWorktree
            ? cards.filter(
                  card =>
                      card.daemonId === binding.daemonId &&
                      (card.main ||
                          draftItems.some(draft => additionalDraftKey(draft) === card.key) ||
                          card.roots.length > 0 ||
                          showUnusedWorktrees)
              )
            : [];
        const bGroups = groups.filter(item => item.binding === binding);
        const bArchived: (Chat & { archivedAt: number })[] = [];
        const bArchivedByFolder = new Map<string, (Chat & { archivedAt: number })[]>();
        for (const chat of bState.chats.values()) {
            if (chat.archivedAt === undefined || belongsToSideChat(bState, chat)) continue;
            const archived = chat as Chat & { archivedAt: number };
            bArchived.push(archived);
            addArchived(bArchivedByFolder, groupFolderOf(bState.chats, bFolders, chat.id), archived);
        }
        bArchived.sort((a, b) => b.archivedAt - a.archivedAt);
        for (const list of bArchivedByFolder.values()) list.sort((a, b) => b.archivedAt - a.archivedAt);

        if (
            !binding.isLocal &&
            !bChats.length &&
            !bDrafts.length &&
            !bArchived.length &&
            !bShownCards.length &&
            !bGroups.length
        )
            continue;

        let bEntries: ListEntry[];
        if (groupedByWorktree) {
            const visibilityByState = new Map<ProjectState, ReturnType<typeof createThreadVisibility>>();
            const visibilityOf = (cardState: ProjectState) => {
                let visibility = visibilityByState.get(cardState);
                if (!visibility) {
                    const agentsByRoot = nativeAgentsByRoot(cardState.runs.values());
                    visibility = createThreadVisibility({
                        threadsOf: chatId => cardState.threadsOf(chatId),
                        runs: cardState.runs,
                        agentsOf: chat =>
                            (chat.orchestratorRunId !== undefined && agentsByRoot.get(chat.orchestratorRunId)) ||
                            NO_RUNS,
                        showFinished: showFinishedThreads,
                        openChatId,
                        openRunId: openRun?.id,
                    });
                    visibilityByState.set(cardState, visibility);
                }
                return visibility;
            };
            bEntries = bShownCards.map(card => {
                const isCollapsed = ui.collapsedWorktrees.includes(card.key);
                const cardState = card.projectState ?? bState;
                return {
                    kind: 'worktree' as const,
                    domKey: cardDomKey(card),
                    card,
                    hasArchive: archivedByCard.has(daemonCardKey(binding.daemonId, card.key)),
                    isCollapsed,
                    rows: isCollapsed ? [] : rowsOf(card.roots, cardState),
                    drafts: isCollapsed
                        ? []
                        : bDrafts.filter(draft => {
                              const targetKey = draftCardKey(draft);
                              return targetKey === card.key;
                          }),
                    linkedThreads: isCollapsed
                        ? []
                        : card.linkedChats.filter(
                              chat =>
                                  chat.parentChatId &&
                                  !belongsToSideChat(cardState, chat) &&
                                  !card.roots.some(root => root.id === chat.id) &&
                                  !ancestorChats(cardState.chats, chat.id).some(ancestor =>
                                      card.roots.some(root => root.id === ancestor.id)
                                  ) &&
                                  visibilityOf(cardState).isThreadShown(chat)
                          ),
                };
            });
        } else if (grouped) {
            const targetDaemon = scopeDaemon(binding.daemonId);
            bEntries = bGroups.flatMap(({ group }): ListEntry[] => {
                const isCollapsed = ui.collapsedFolders.includes(group.folder.id);
                const key = groupKey(group.folder.id, targetDaemon);
                const body = isCollapsed
                    ? []
                    : [
                          ...bDrafts
                              .filter(draft => draftFolder(draft) === group.folder.id)
                              .map(draft => ({ kind: 'draft' as const, draft })),
                          ...rowEntries(group.roots, bState),
                      ];
                const archived = bArchivedByFolder.get(group.folder.id) ?? [];
                return [
                    { kind: 'group', key, group, binding, archived, isCollapsed },
                    ...body,
                    ...(!isCollapsed && !body.length && archived.length
                        ? [
                              {
                                  kind: 'archive' as const,
                                  key,
                                  chats: archived,
                                  projectState: bState,
                                  transport: binding.transport,
                              },
                          ]
                        : !isCollapsed && !body.length && !needsSetup(binding, group.folder.id)
                          ? [
                                {
                                    kind: 'empty' as const,
                                    key: emptyKey(group.folder.id, targetDaemon),
                                    folderId: group.folder.id,
                                },
                            ]
                          : []),
                ];
            });
        } else {
            const simpleRowEntries = rowEntries(bChats, bState);
            totalSimpleRows += simpleRowEntries.length;
            const names = folderNames(bFolders);
            bEntries = [
                ...bFolders.flatMap((folder, index) => {
                    const setup = needsSetup(binding, folder.id);
                    return setup
                        ? [
                              {
                                  kind: 'setup' as const,
                                  key: `${SETUP_PREFIX}${folder.id}`,
                                  name: names[index] ?? folder.path,
                                  isCloning: setup.isCloning,
                              },
                          ]
                        : [];
                }),
                ...bDrafts.map(draft => ({ kind: 'draft' as const, draft })),
                ...simpleRowEntries,
            ];
        }

        loadedDevices.push({
            daemonId: binding.daemonId,
            machineName: root.daemonLabel(binding.daemonId),
            status: binding.status,
            ...(binding.error && { error: binding.error }),
            showHeader: showDeviceHeader(binding),
            entries: bEntries,
            archived: bArchived,
            state: binding.state,
            transport: binding.transport,
        });
    }

    if (!groupedByWorktree && !grouped && allArchived.length && !draftItems.length && totalSimpleRows === 0) {
        const archiveKeyFor = (daemonId: string) =>
            loadedBindings.length === 1 ? SIMPLE_ARCHIVE_KEY : `${SIMPLE_ARCHIVE_KEY}:${daemonId}`;
        for (const device of loadedDevices) {
            if (device.archived.length === 0 || !device.state || !device.transport) continue;
            device.entries.push({
                kind: 'archive',
                key: archiveKeyFor(device.daemonId),
                chats: device.archived,
                projectState: device.state,
                transport: device.transport,
            });
        }
    }

    const devices = loadedDevices.filter(device => device.entries.length > 0);
    const syncItems: SyncDeviceItem[] = [];
    if (
        bindings !== undefined ||
        (machineChoices && machineChoices.length > 0) ||
        devicesLoading ||
        Boolean(ensuringMachine)
    ) {
        const seenSyncIds = new Set<string>();
        const bindingById = new Map((bindings ?? []).map(binding => [binding.daemonId, binding]));
        for (const binding of bindings ?? []) {
            seenSyncIds.add(binding.daemonId);
            if (root.isRemovedDevice?.(binding.daemonId)) continue;
            const ensuring = ensuringMachine === binding.daemonId;
            const loadingState =
                !isTerminalStatus(binding.status) && (!binding.state || binding.state.status === 'loading');
            const connecting =
                binding.status === 'connecting' ||
                (!isTerminalStatus(binding.status) && isDaemonConnecting(binding.daemonId));
            const loading = ensuring || loadingState || connecting;
            const failed = isTerminalStatus(binding.status) || binding.state?.status === 'failed';
            syncItems.push({
                daemonId: binding.daemonId,
                machineId: binding.machineId,
                ...(binding.backendId && { backendId: binding.backendId }),
                isLocal: binding.isLocal,
                name: root.daemonLabel(binding.daemonId),
                state: loading ? 'loading' : failed ? 'failed' : 'done',
                reconnecting: loading && !ensuring && !loadingState,
            });
        }
        for (const choice of machineChoices ?? []) {
            if (seenSyncIds.has(choice.daemonId) || bindingById.has(choice.daemonId)) continue;
            const ensuring = ensuringMachine === choice.daemonId;
            const loading =
                ensuring ||
                choice.status === 'connecting' ||
                (!isTerminalStatus(choice.status) && choice.online && isDaemonConnecting(choice.daemonId));
            const failed = isTerminalStatus(choice.status) && choice.status !== 'offline';
            if (!loading && !choice.online && !failed) continue;
            seenSyncIds.add(choice.daemonId);
            syncItems.push({
                daemonId: choice.daemonId,
                machineId: choice.machineId,
                ...(choice.backendId && { backendId: choice.backendId }),
                isLocal: choice.isLocal,
                name: choice.name || root.daemonLabel(choice.daemonId),
                state: loading ? 'loading' : failed ? 'failed' : 'done',
                reconnecting: loading && !ensuring,
            });
        }
        syncItems.sort(compareDevices);
    }
    const isSyncing =
        Boolean(devicesLoading) ||
        (!root.remoteDevicesPaused && Boolean(ensuringMachine)) ||
        syncItems.some(item => item.state === 'loading');
    const remoteSyncItems = syncItems.filter(item => !item.isLocal);
    // A device that is only reconnecting shows the card once that lasts: a flaky link flaps between states every few seconds.
    const reconnectingLasts = useLasting(
        remoteSyncItems.some(item => item.state === 'loading' && item.reconnecting),
        RECONNECTING_CARD_DELAY_MS
    );
    const showsSyncCard =
        !root.remoteDevicesPaused &&
        (Boolean(devicesLoading && !root.bannerVisible) ||
            Boolean(ensuringMachine) ||
            remoteSyncItems.some(item => item.state === 'loading' && !item.reconnecting) ||
            reconnectingLasts);

    const orphanDrafts = draftItems.filter(draft => !deviceDrafts.has(draft));
    const entries: ListEntry[] = [
        ...orphanDrafts.map(draft => ({ kind: 'draft' as const, draft })),
        ...devices.flatMap(device => device.entries),
    ];
    const canSetUpHere =
        project.backendOnly && Boolean(spaceFolderSetupConnection(root, root.spaceForUiProject(project.id)));
    // There is nothing to set up, and nowhere to chat, before the Space gets a folder.
    const hasNoFolders = canSetUpHere && spacePlacementsOf(root).obstacle === 'empty';
    const hasReadyDevice = loadedBindings.some(
        binding => binding.status === 'connected' && binding.state.status === 'ready'
    );

    const visibleRows = new Map<string, AgentRow>();
    const navigationIds = entries.flatMap(entry => {
        if (entry.kind === 'empty') return [];
        const rows = entry.kind === 'worktree' ? entry.rows : entry.kind === 'row' ? [entry.row] : [];
        for (const row of rows) visibleRows.set(row.id, row);
        return entry.kind === 'worktree'
            ? [
                  entryKey(entry),
                  ...entry.drafts.map(draft => `${DRAFT_PREFIX}${draft.id}`),
                  ...rows.map(row => row.id),
                  ...entry.linkedThreads.map(chat => `${LINKED_THREAD_PREFIX}${chat.id}`),
                  ...(!entry.isCollapsed &&
                  !entry.rows.length &&
                  !entry.drafts.length &&
                  !entry.linkedThreads.length &&
                  entry.hasArchive
                      ? [`${ARCHIVE_PREFIX}${entry.domKey}`]
                      : []),
              ]
            : [entryKey(entry)];
    });
    const checkout = ui.checkout;
    const checkoutEntry =
        checkout &&
        entries.find(entry => {
            if (entry.kind === 'group')
                return (
                    !checkout.workspace &&
                    entry.group.folder.id === checkout.folder.id &&
                    (entry.binding.isLocal ? null : entry.binding.daemonId) === checkout.daemonId
                );
            if (entry.kind !== 'worktree') return false;
            const { card } = entry;
            return (
                (card.isLocal === false ? card.daemonId : null) === checkout.daemonId &&
                card.folder.id === checkout.folder.id &&
                (checkout.workspace
                    ? !card.main &&
                      (card.workspace?.id === checkout.workspace.id ||
                          card.actual?.workspaceId === checkout.workspace.id ||
                          samePath(card.path, checkout.workspace.path))
                    : card.main)
            );
        });
    // If the open sub-agent has no row, keep its chat visibly selected.
    const selectedId = checkoutEntry
        ? entryKey(checkoutEntry)
        : selection.draft
          ? ui.draftId && navigationIds.includes(`${DRAFT_PREFIX}${ui.draftId}`)
              ? `${DRAFT_PREFIX}${ui.draftId}`
              : undefined
          : openRun && navigationIds.includes(openRun.id)
            ? openRun.id
            : openChatId;
    useFileDragHover(
        element => {
            const row = element.closest<HTMLElement>('[role="row"][data-key]');
            const key = row?.dataset.key;
            return row && list.current?.contains(row) && key && (allChats.has(key) || key.startsWith(DRAFT_PREFIX))
                ? key
                : undefined;
        },
        id => {
            if (id === selectedId) {
                if (isCovered) ui.showChat();
            } else if (id.startsWith(DRAFT_PREFIX)) {
                if (navigationIds.includes(id)) ui.openDraftId(id.slice(DRAFT_PREFIX.length));
            } else {
                ui.openChat(id);
            }
        }
    );

    const openRunId = openRun?.id;
    const opened = openChatId ? allChats.get(openChatId) : undefined;
    const openedState = opened ? stateOfChat(opened) : project;
    const openedFolders = openedState.project.folders;
    const ancestors = opened ? ancestorChats(openedState.chats, opened.id) : [];
    const rootChat = opened && [opened, ...ancestors].find(chat => chats.some(root => root.id === chat.id));
    const selectedCard =
        groupedByWorktree && rootChat
            ? (chatWorktreeKey(rootChat, cards) ?? mainCards.find(card => card.roots.includes(rootChat))?.key)
            : undefined;
    const selectedFolder = selectedCard ? cards.find(card => card.key === selectedCard)?.folder.id : undefined;
    const activeDraft = ui.draftId ? ui.newChatDrafts.get(ui.draftId) : undefined;
    const activeDraftFolder = activeDraft ? draftFolder(activeDraft) : undefined;
    const activeDraftCard = activeDraft ? draftCardKey(activeDraft) : undefined;
    useEffect(() => {
        if (preview) return;
        if (!selection.draft) return;
        if (grouped && activeDraftFolder) ui.expandFolder(activeDraftFolder);
        if (groupedByWorktree && activeDraftCard) ui.expandWorktree(activeDraftCard);
    }, [preview, selection.draft, ui.draftId, activeDraftFolder, activeDraftCard, grouped, groupedByWorktree, ui]);
    useEffect(() => {
        if (preview) return;
        if (openChatId === undefined) return;

        ui.expandChats(ancestorChats(openedState.chats, openChatId).map(chat => chat.id));

        const folderId = grouped
            ? (selectedFolder ?? groupFolderOf(openedState.chats, openedFolders, openChatId))
            : undefined;

        if (folderId !== undefined) ui.expandFolder(folderId);
        if (selectedCard) ui.expandWorktree(selectedCard);
    }, [preview, openChatId, openRunId, grouped, selectedCard, selectedFolder, openedState, openedFolders, ui]);

    useHotkeyScope(AGENTS_SCOPE, hotkeys, !preview);
    useCommands(
        AGENTS_SCOPE,
        [
            ...agentCommands({
                list: () => list.current,
                // The headings are rows the arrows stop on, so they are in the order J and K step through; a group's note has no focus.
                ids: () => navigationIds,
                openId: () => selectedId,
            }),
            {
                id: 'agents.undo',
                get title() {
                    return m.desktop_conversation_undo();
                },
                group: 'Agents',
                keys: '$mod+z',
                when: () =>
                    undoStack.canUndo(project.id) ||
                    loadedBindings.some(binding => undoStack.canUndo(binding.project.id)),
                handler: () => {
                    const undoTarget =
                        [project.id, ...loadedBindings.map(b => b.project.id)].find(id => undoStack.canUndo(id)) ??
                        project.id;
                    void undoStack.undoLatest(undoTarget);
                },
            },
        ],
        hotkeys,
        !preview
    );

    // Right-click anywhere on a chat's row, or on the row of a sub-agent that is over: the rows are the list's own elements, so the click is found by its row's key.
    const openContextMenu = (event: MouseEvent) => {
        const key = (event.target as Element).closest('[role="row"]')?.getAttribute('data-key');
        const chat = key ? allChats.get(key) : undefined;
        const row = key ? visibleRows.get(key) : undefined;
        const ownerRuns = chat
            ? stateOfChat(chat).runs
            : (loadedBindings.find(b => b.state.runs.has(key ?? ''))?.state.runs ?? project.runs);
        const busyIds = busySubagents(ownerRuns);
        const run = row?.kind === 'subagent' && !busyIds.has(row.id) ? row.run : undefined;

        if (!chat && !run) return;

        setMenuChat(chat ?? null);
        setMenuRun(run ?? null);
        contextMenu.areaProps.onContextMenu(event);
    };

    const expandFromSummary = (chatId: ChatId, summaryRowId: string) => {
        const restoreFocus = document.activeElement?.getAttribute('data-key') === summaryRowId;
        ui.expandChats([chatId]);
        if (restoreFocus)
            requestAnimationFrame(() =>
                list.current?.querySelector<HTMLElement>(`[role="row"][data-key="${CSS.escape(chatId)}"]`)?.focus()
            );
    };

    /** The fold a row has, if any: the threads of a chat, or the chats of a folder's group. */
    const foldOf = (key: string | undefined): { isExpanded: boolean; toggle: () => void } | undefined => {
        const entry = entries.find(candidate => entryKey(candidate) === key);
        const row = key === undefined ? undefined : visibleRows.get(key);

        // Only a chat has a fold: a sub-agent's row has none. Clicking/expanding a working summary row opens its parent chat.
        if (row?.kind === 'working') return { isExpanded: false, toggle: () => expandFromSummary(row.chat.id, row.id) };
        if (row && row.childCount > 0)
            return { isExpanded: row.isExpanded, toggle: () => ui.toggleChatExpanded(row.id) };
        if (entry?.kind === 'worktree')
            return { isExpanded: !entry.isCollapsed, toggle: () => ui.toggleWorktreeCollapsed(entry.card.key) };

        if (entry?.kind === 'group')
            return { isExpanded: !entry.isCollapsed, toggle: () => ui.toggleFolderCollapsed(entry.group.folder.id) };

        return undefined;
    };

    // The row that is open is wanted on screen; when it is a chat's only because its sub-agent has no listed row, the chat is wanted, not the sub-agent's page.
    const showSelected = () => {
        ui.beginSidePanelNavigation();
        if (openRun && openChatId !== undefined && selectedId === openChatId) ui.openChat(openChatId);
        else ui.showChat();
    };

    // The grid list keeps the arrows between rows; Right opens a fold and Left closes it. Read in the capture phase, because a row with buttons moves
    // the focus into them on these keys and stops the event there; one that toggles a fold does not reach the row.
    const onKeyDownCapture = (event: KeyboardEvent<HTMLDivElement>) => {
        const { target } = event;

        if (!(target instanceof HTMLElement) || target.getAttribute('role') !== 'row') return;

        // Enter or Space on the row of the chat that is open selects nothing new, and the list reports no selection: the chat is still wanted on screen.
        if ((event.key === 'Enter' || event.key === ' ') && target.dataset.key === selectedId) showSelected();

        const folded = foldOf(target.dataset.key);

        if (!folded) return;

        if ((event.key === 'ArrowRight' && !folded.isExpanded) || (event.key === 'ArrowLeft' && folded.isExpanded)) {
            folded.toggle();
            event.preventDefault();
            event.stopPropagation();
        }
    };

    // The grid does not report a selection when the open row is pressed again.
    const onClick = (event: MouseEvent) => {
        const target = event.target as Element;
        if (target.closest('button')) return;
        const key = target.closest('[role="row"]')?.getAttribute('data-key');
        if (key && key === selectedId) showSelected();
    };

    const openCheckout = async (entry: Extract<ListEntry, { kind: 'worktree' | 'group' }>) => {
        const version = ui.beginSidePanelNavigation();
        const navigation = ui.navigationVersion;
        const isCurrent = () =>
            root.selectedProjectId === ui.projectId &&
            ui.navigationVersion === navigation &&
            ui.sidePanelPlaceVersion === version;

        if (entry.kind === 'group') {
            const { group, binding } = entry;
            ui.openCheckout({
                folder: group.folder,
                title: group.name,
                daemonId: binding.isLocal ? null : binding.daemonId,
            });
            return;
        }

        const { card } = entry;
        const daemonId = card.isLocal === false ? (card.daemonId ?? null) : null;
        if (card.main) {
            ui.openCheckout({ folder: card.folder, title: card.folderName, daemonId });
            return;
        }

        if (card.missing || card.pending) {
            toast.error({
                message: card.missing
                    ? m.desktop_conversation_worktree_no_longer_exists()
                    : m.desktop_conversation_worktree_not_prepared_yet(),
            });
            return;
        }

        const projectId = card.projectState?.id ?? project.id;
        try {
            const workspace =
                card.workspace ??
                (await openWorktreeWorkspace(card.transport ?? transport, projectId, card.folder.id, card.path));
            if (!isCurrent()) return;
            if (typeof root.rememberWorkspaceDaemon === 'function')
                root.rememberWorkspaceDaemon(workspace.id, daemonId ?? root.daemons.primaryId);
            ui.openCheckout({ folder: card.folder, workspace, title: worktreeLabel(card), daemonId });
        } catch (error) {
            if (isCurrent())
                toast.error({
                    message: error instanceof Error ? error.message : m.desktop_conversation_couldn_t_open_this_path(),
                });
        }
    };

    const select = (id: string) => {
        const entry = entries.find(candidate => entryKey(candidate) === id);
        // A folder with nothing in it yet, or gone from the disk, has no page worth opening: the window with the Space's folders gets it ready.
        const place =
            entry?.kind === 'group'
                ? { folderId: entry.group.folder.id, binding: entry.binding }
                : entry?.kind === 'worktree' && entry.card.main
                  ? {
                        folderId: entry.card.folder.id,
                        binding: loadedBindings.find(({ daemonId }) => daemonId === entry.card.daemonId),
                    }
                  : undefined;
        if (entry?.kind === 'setup' || (place?.binding && needsSetup(place.binding, place.folderId))) {
            openSpaceFoldersDialog({ root, project: project.project });
            return;
        }
        if (entry?.kind === 'group' || entry?.kind === 'worktree') {
            void openCheckout(entry);
            return;
        }
        const row = visibleRows.get(id);
        if (id.startsWith(ARCHIVE_PREFIX)) setArchiveOpenKey(id.slice(ARCHIVE_PREFIX.length));
        else if (id.startsWith(WORKING_SUMMARY_PREFIX)) expandFromSummary(id.slice(WORKING_SUMMARY_PREFIX.length), id);
        else if (id.startsWith(LINKED_THREAD_PREFIX)) ui.openChat(id.slice(LINKED_THREAD_PREFIX.length));
        else if (id.startsWith(DRAFT_PREFIX)) ui.openDraftId(id.slice(DRAFT_PREFIX.length));
        else if (row?.kind === 'subagent') ui.openRun(row.id);
        else if (row?.kind === 'chat') ui.openChat(id);
    };

    // Decoration follows the visible groups in their displayed order within each device, including reordered cards.
    const folderBoundaries = new Set<string>();
    for (const device of devices) {
        let previousFolderId: string | undefined;
        for (const entry of device.entries) {
            const folderId =
                entry.kind === 'group'
                    ? entry.group.folder.id
                    : entry.kind === 'worktree'
                      ? entry.card.folder.id
                      : undefined;
            if (folderId === undefined) continue;
            if (previousFolderId !== undefined && previousFolderId !== folderId) folderBoundaries.add(entryKey(entry));
            previousFolderId = folderId;
        }
    }

    const renderGroup = (
        key: string,
        group: AgentGroup,
        isCollapsed: boolean,
        ownerBinding: DaemonProjectBinding & { state: ProjectState },
        archived: (Chat & { archivedAt: number })[]
    ) => {
        const bMissing = ownerBinding.isLocal
            ? (missingByDaemon?.get(ownerBinding.daemonId) ?? missing)
            : (missingByDaemon?.get(ownerBinding.daemonId) ?? NO_MISSING);
        const isMissing = bMissing.has(group.folder.id);
        const startChat = () =>
            openNewChat(ownerBinding.state, ui, group.folder.id, ownerBinding.isLocal ? null : ownerBinding.daemonId);

        return (
            <WorktreeCardHeader
                key={key}
                id={key}
                folderBoundary={folderBoundaries.has(key)}
                isChatMoveTarget={order.placeDrop === key}
                card={{
                    key,
                    main: true,
                    folder: group.folder,
                    folderName: group.name,
                    path: group.folder.path,
                    missing: isMissing,
                    pending: false,
                    used: false,
                    roots: [],
                    linkedChats: [],
                    daemonId: ownerBinding.daemonId,
                    isLocal: ownerBinding.isLocal,
                    machineName: root.daemonLabel(ownerBinding.daemonId),
                    daemonStatus: ownerBinding.status,
                    ...(ownerBinding.error && { daemonError: ownerBinding.error }),
                    transport: ownerBinding.transport,
                    projectState: ownerBinding.state,
                }}
                collapsed={isCollapsed}
                onToggle={() => ui.toggleFolderCollapsed(group.folder.id)}
                onNewChat={startChat}
                archivedChats={archived}
            />
        );
    };

    const cardActivity = (card: WorktreeCard) => {
        const state = card.projectState ?? project;
        const active = [...card.linkedChats, ...card.roots.flatMap(chat => state.threadsBelow(chat.id))].filter(
            chat => chat.archivedAt === undefined
        );
        return active.some(chat => asksThePerson(chat, state.runs))
            ? 'asking'
            : active.some(chat => isActiveThread(chat, state.runs) || chat.workPending === true)
              ? 'working'
              : undefined;
    };

    // A draft has nothing to lose when it is empty, or when it holds only the words a task's Start put in it.
    const isUntouched = (draft: NewChatDraft) => {
        const words = messageOf(draft.doc);
        const task = draft.taskId ? project.tasks.get(draft.taskId) : undefined;

        return !words || (task !== undefined && words === messageOf(taskDraftDoc(task)));
    };

    const renderDraft = (draft: NewChatDraft) => {
        const draftKey = draftKeyOf(draft);
        const address = draftAddress(draft);
        const hasContent =
            messageOf(draft.doc) !== '' ||
            Boolean(draft.attachments?.length) ||
            Boolean(draft.reply) ||
            Boolean(
                draft.annotations?.length || draft.annotationEdit || draft.annotationCaptures?.length || draft.deleting
            ) ||
            filesOf(draftKey).length > 0 ||
            ui.pendingFilesFor(draft.id).length > 0;
        const label =
            draft.workspace?.mode === 'new'
                ? m.desktop_conversation_new_worktree()
                : draft.workspace?.mode === 'existing' && !groupedByWorktree
                  ? (cards.find(card => card.key === draftCardKey(draft))?.branch ??
                    draft.workspace.path.split(/[\\/]/).pop())
                  : undefined;
        return (
            <GridListItem
                key={`${DRAFT_PREFIX}${draft.id}`}
                id={`${DRAFT_PREFIX}${draft.id}`}
                text={m.desktop_workspace_new_chat()}
                icon={<Plus />}
                className={styles.chatRow}
                data-depth={0}
                endAffix={
                    <span className={styles.draftActions}>
                        {!isDraftSending(draftKey) &&
                        !discardingDrafts.has(draft.id) &&
                        canDiscardNewChatDraft(draft) &&
                        isUntouched(draft) &&
                        filesOf(draftKey).length === 0 &&
                        ui.pendingFilesFor(draft.id).length === 0 ? (
                            <RowControls className={styles.draftAction}>
                                <RowActionButton
                                    icon={<Close />}
                                    label={m.desktop_conversation_close_draft()}
                                    onPress={async () => {
                                        setDiscardingDrafts(current => new Set(current).add(draft.id));
                                        try {
                                            const closed =
                                                address && address.connected
                                                    ? await discardAnnotationDraft(
                                                          ui.newChatDrafts,
                                                          address.transport,
                                                          address.projectId,
                                                          draft.id,
                                                          address.key,
                                                          address.draftId
                                                      )
                                                    : ui.newChatDrafts.remove(draft.id);
                                            if (closed) {
                                                if (ui.draftId === draft.id && !root.history.backInProject())
                                                    ui.openChat(ui.chatId);
                                            }
                                        } finally {
                                            setDiscardingDrafts(current => {
                                                const next = new Set(current);
                                                next.delete(draft.id);
                                                return next;
                                            });
                                        }
                                    }}
                                />
                            </RowControls>
                        ) : null}
                        {address &&
                        !isDraftSending(draftKey) &&
                        !discardingDrafts.has(draft.id) &&
                        !draft.deleting &&
                        draft.annotationCaptures?.length ? (
                            <RowControls className={styles.draftAction}>
                                <RowActionButton
                                    icon={<Close />}
                                    label={m.desktop_conversation_cancel_pending_captures()}
                                    onPress={async () => {
                                        setDiscardingDrafts(current => new Set(current).add(draft.id));
                                        try {
                                            const results = await Promise.allSettled(
                                                draft.annotationCaptures!.map(pin =>
                                                    abandonDraftCapture(
                                                        address.transport,
                                                        address.projectId,
                                                        address.key,
                                                        pin,
                                                        address.draftId
                                                    )
                                                )
                                            );
                                            if (results.some(result => result.status === 'rejected'))
                                                toast.warning({
                                                    message:
                                                        m.desktop_conversation_could_not_cancel_every_capture_try_again(),
                                                });
                                        } finally {
                                            setDiscardingDrafts(current => {
                                                const next = new Set(current);
                                                next.delete(draft.id);
                                                return next;
                                            });
                                        }
                                    }}
                                />
                            </RowControls>
                        ) : null}
                        {hasContent && <ChatStatus run={undefined} draft className={styles.archiveStatus} />}
                    </span>
                }
            >
                <span className={styles.title}>
                    {label ? m.desktop_chat_new_with_context({ label }) : m.desktop_conversation_new_chat()}
                </span>
            </GridListItem>
        );
    };

    useEffect(() => {
        setArchiveOpenKey(null);
    }, [project.id, grouped, groupedByWorktree]);

    useEffect(() => {
        if (archiveOpenKey && !navigationIds.includes(`${ARCHIVE_PREFIX}${archiveOpenKey}`)) setArchiveOpenKey(null);
    });

    const renderArchive = (
        key: string,
        archived: (Chat & { archivedAt: number })[],
        card?: WorktreeCard,
        ownerState?: ProjectState,
        ownerTransport?: Transport
    ) => {
        const chatCount = archived.filter(chat => !chat.parentChatId).length;
        const threadCount = archived.length - chatCount;
        const label = [
            chatCount ? m.desktop_settings_archived_chat_count({ count: chatCount }) : '',
            threadCount ? m.desktop_settings_archived_thread_count({ count: threadCount }) : '',
        ]
            .filter(Boolean)
            .join(', ');
        const archiveState = card?.projectState ?? ownerState ?? loadedBindings[0]?.state ?? project;
        const archiveTransport = card?.transport ?? ownerTransport ?? transport;
        return (
            <GridListItem
                key={`${ARCHIVE_PREFIX}${key}`}
                id={`${ARCHIVE_PREFIX}${key}`}
                text={label}
                icon={<Archive />}
                className={styles.empty}
                data-open={archiveOpenKey === key || undefined}
            >
                <ProjectProvider value={archiveState}>
                    <PlaceTransportProvider value={archiveTransport}>
                        <WorktreeArchiveButton
                            chats={archived}
                            label={label}
                            isOpen={archiveOpenKey === key}
                            onOpenChange={open => setArchiveOpenKey(open ? key : null)}
                        />
                    </PlaceTransportProvider>
                </ProjectProvider>
            </GridListItem>
        );
    };

    const cardNeedsSetup = (card: WorktreeCard) => {
        const binding = card.main && loadedBindings.find(({ daemonId }) => daemonId === card.daemonId);
        return Boolean(binding && needsSetup(binding, card.folder.id));
    };

    const renderEntry = (entry: ListEntry) => {
        switch (entry.kind) {
            case 'setup':
                return (
                    <GridListItem
                        key={entry.key}
                        id={entry.key}
                        text={
                            entry.isCloning
                                ? m.desktop_space_folders_open_cloning({ name: entry.name })
                                : m.desktop_space_folders_open_setup({ name: entry.name })
                        }
                        icon={entry.isCloning ? <Spinner size="xxs" aria-hidden="true" /> : <Folder />}
                        className={cn(styles.chatRow, styles.setupFolder)}
                        data-depth={0}
                    >
                        <span className={styles.title}>{entry.name}</span>
                    </GridListItem>
                );
            case 'draft':
                return renderDraft(entry.draft);
            case 'row':
                return renderAgentRow(entry.row);
            case 'group':
                return renderGroup(entry.key, entry.group, entry.isCollapsed, entry.binding, entry.archived);
            case 'archive':
                return renderArchive(entry.key, entry.chats, undefined, entry.projectState, entry.transport);
            case 'worktree': {
                const archived = archivedByCard.get(daemonCardKey(entry.card.daemonId ?? '', entry.card.key)) ?? [];
                return (
                    <GridListSection
                        key={entry.domKey}
                        id={entry.domKey + ':section'}
                        className={styles.worktreeCard}
                        data-worktree-card={entry.card.key}
                        data-worktree-daemon={entry.card.daemonId}
                        data-drop-position={
                            order.drop?.indicatorId === entry.card.key &&
                            (!order.drop.daemonId || order.drop.daemonId === entry.card.daemonId)
                                ? order.drop.position
                                : undefined
                        }
                    >
                        <WorktreeCardHeader
                            id={entry.domKey}
                            card={entry.card}
                            folderBoundary={folderBoundaries.has(entry.domKey)}
                            isChatMoveTarget={order.placeDrop === entry.domKey}
                            archivedChats={archived}
                            branchKey={cardBranchKey(
                                entry.card.isLocal === false
                                    ? infoByDaemon?.get(entry.card.daemonId ?? '')
                                    : (infoByDaemon?.get(entry.card.daemonId ?? '') ?? projectInfo),
                                entry.card,
                                branchPullRequestsOf(entry.card.transport ?? transport)
                            )}
                            collapsed={entry.isCollapsed}
                            activity={cardActivity(entry.card)}
                            onToggle={() => ui.toggleWorktreeCollapsed(entry.card.key)}
                            onDragStart={event => order.startCard(event, entry.card.key, entry.card.daemonId)}
                        />
                        {entry.drafts.map(renderDraft)}
                        {entry.rows.map(row => renderAgentRow(row, entry.card))}
                        {entry.linkedThreads.map(chat => (
                            <GridListItem
                                key={`${LINKED_THREAD_PREFIX}${chat.id}`}
                                id={`${LINKED_THREAD_PREFIX}${chat.id}`}
                                text={m.desktop_thread_in_another_chat_name({ name: chat.title })}
                                icon={<Summary />}
                                className={styles.linkedThread}
                            >
                                <span
                                    className={styles.title}
                                    title={m.desktop_conversation_also_shown_under_its_parent_chat()}
                                >
                                    {m.desktop_thread_in_another_chat_name({ name: chat.title })}
                                </span>
                            </GridListItem>
                        ))}
                        {!entry.isCollapsed &&
                            !entry.rows.length &&
                            !entry.drafts.length &&
                            !entry.linkedThreads.length &&
                            (archived.length ? (
                                renderArchive(entry.domKey, archived, entry.card)
                            ) : cardNeedsSetup(entry.card) ? null : (
                                <GridListItem
                                    id={`${EMPTY_PREFIX}${entry.domKey}`}
                                    text={m.desktop_conversation_no_chats()}
                                    icon={<Message />}
                                    className={styles.empty}
                                    isDisabled
                                >
                                    <span className={styles.title}>{m.desktop_conversation_no_chats()}</span>
                                </GridListItem>
                            ))}
                    </GridListSection>
                );
            }
            case 'empty':
                return (
                    <GridListItem
                        key={entryKey(entry)}
                        id={entryKey(entry)}
                        text={m.desktop_conversation_no_chats()}
                        icon={<Message />}
                        className={styles.empty}
                        isDisabled
                    >
                        <span className={styles.title}>{m.desktop_conversation_no_chats()}</span>
                    </GridListItem>
                );
        }
    };

    const renderAgentRow = (row: AgentRow, card?: WorktreeCard) => {
        switch (row.kind) {
            case 'chat':
                return renderRow(row, card);
            case 'subagent':
                return renderSubagent(row);
            case 'working':
                return (
                    <WorkingSummaryItem
                        key={row.id}
                        id={row.id}
                        chatTitle={row.chat.title}
                        depth={row.depth}
                        count={row.count}
                        engines={row.engines}
                    />
                );
        }
    };

    // A sub-agent is the page of its parent's work, not a chat of its own: nothing to rename, delete, move or drag, and the parent's guards and unread mark do not
    // read it. Its row opens the page and shows the state it is in, and once it and what it started are over it offers Archive, as a chat's row does.
    const renderSubagent = ({ run, depth, id }: SubagentRow) => {
        const ownerRuns = loadedBindings.find(b => b.state.runs.has(id))?.state.runs ?? project.runs;
        return (
            <SubagentItem
                key={id}
                run={run}
                label={runLabel(run)}
                depth={depth}
                drop={order.drop?.indicatorId === id ? order.drop.position : undefined}
                canArchive={!busySubagents(ownerRuns).has(id)}
                isMenuOpen={contextMenu.isOpen && menuRun?.id === id}
                onArchive={onArchiveSubagent}
            />
        );
    };

    const renderRow = (row: ChatRow, card?: WorktreeCard) => {
        const { chat } = row;
        const ownerBinding = chatBinding.get(chat.id) ?? defaultBinding;
        const ownerState = ownerBinding.state;
        const ownerFolders = ownerState.project.folders;
        const ownerInfo = ownerBinding.isLocal
            ? (infoByDaemon?.get(ownerBinding.daemonId) ?? projectInfo)
            : infoByDaemon?.get(ownerBinding.daemonId);
        const ownerHistories = branchPullRequestsOf(ownerBinding.transport);
        const ownerAgentsByRoot = nativeAgentsByRoot(ownerState.runs.values());
        const ownerAgentsOf = (target: Chat): readonly Run[] =>
            (target.orchestratorRunId !== undefined && ownerAgentsByRoot.get(target.orchestratorRunId)) || NO_RUNS;
        const run = runOf(chat);
        const busy = actions.busy(chat);
        const below = ownerState.threadsBelow(chat.id);
        // Count working agents inside the chat, including descendants of its threads and sub-agents.
        // The chat's own work and requests for the person take priority in the status indicator.
        const agentsInside = agentsWorkingInside(chat, below, ownerState.runs, ownerAgentsOf);
        const threads = below.some(thread => thread.archivedAt === undefined && asksThePerson(thread, ownerState.runs))
            ? ('asking' as const)
            : agentsInside > 0 ||
                chat.workPending === true ||
                below.some(thread => thread.archivedAt === undefined && thread.workPending === true)
              ? ('working' as const)
              : undefined;
        const draft =
            hasDraftWords(draftOf(chat.id)) ||
            filesOf(chat.id).length > 0 ||
            !!replyQuoteOf(chat.id) ||
            hasQuestionDraftForChat(chat.id);
        const chatCompletions =
            typeof root.activity.chatCompletionsForDaemon === 'function'
                ? root.activity.chatCompletionsForDaemon(ownerBinding.daemonId)
                : root.activity.chatCompletions;
        const unread = ui.hasUnreadChatCompletion(chat, run, chatCompletions);
        // A dictation into the chat's draft, running while another chat is open, takes the place of the chat's status until it ends.
        const dictating = isDictatingChat(chat.id);
        const showPullRequests = !card || (!dictating && chatDotTone(run, threads, draft, unread) === undefined);
        const status = archivingIds.has(chat.id) ? (
            <span
                className={styles.archiveStatus}
                role="status"
                aria-label={m.desktop_conversation_archiving_chat()}
                title={m.desktop_conversation_archiving_chat()}
            >
                <Spinner size="xxs" />
            </span>
        ) : dictating ? (
            <DictationRowStatus className={styles.archiveStatus} />
        ) : (
            <ChatStatus
                run={run}
                threads={threads}
                agentsInside={agentsInside}
                draft={draft}
                unread={unread}
                showWorkProgress={showWorkProgress}
                className={styles.archiveStatus}
            />
        );
        const icon = <ChatIcon chat={chat} run={run} threads={threads} showStatus={false} />;
        const parent = chat.parentChatId ? ownerState.chats.get(chat.parentChatId) : undefined;

        return (
            <GridListItem
                key={chat.id}
                id={chat.id}
                text={chat.title}
                // Only a row with threads below it has a chevron: on hover it takes the place of the icon, so the row needs no room for it.
                icon={
                    row.childCount > 0 && renamingId !== chat.id ? (
                        <RowFold
                            label={`${row.isExpanded ? m.desktop_conversation_collapse() : m.desktop_conversation_expand()} ${chat.title} threads`}
                            isExpanded={row.isExpanded}
                            icon={icon}
                            onToggle={() => ui.toggleChatExpanded(chat.id)}
                        />
                    ) : (
                        icon
                    )
                }
                endAffix={
                    renamingId === chat.id ? (
                        <RowControls>
                            <RowActionButton
                                icon={<Check />}
                                label={m.desktop_conversation_save_chat_title()}
                                tooltip={m.desktop_conversation_save()}
                                onPress={() => saveRename.current()}
                            />
                        </RowControls>
                    ) : (
                        <RowEnd
                            chat={chat}
                            actions={actions}
                            busy={busy}
                            status={status}
                            showPullRequests={showPullRequests}
                            crossWorktree={
                                groupedByWorktree &&
                                row.depth > 0 &&
                                parent !== undefined &&
                                chatWorktreeKey(chat, cards) !== chatWorktreeKey(parent, cards)
                            }
                            isOpen={menuOpenId === chat.id}
                            onOpenChange={open => setMenuOpenId(open ? chat.id : null)}
                            branchKey={
                                card &&
                                (chat.workspace
                                    ? chatWorktreeKey(chat, cards) === card.key
                                    : card.main &&
                                      groupFolderOf(ownerState.chats, ownerFolders, chat.id) === card.folder.id)
                                    ? undefined
                                    : chatBranchKey(
                                          ownerInfo,
                                          chat.workspace?.folderId ??
                                              groupFolderOf(ownerState.chats, ownerFolders, chat.id),
                                          chat,
                                          ownerHistories
                                      )
                            }
                        />
                    )
                }
                className={styles.chatRow}
                style={{ '--depth': row.depth } as CSSProperties}
                // The row of an open menu, from its button or the right click, stays as if hovered: the pointer is in the menu, not on the row.
                data-open={menuOpenId === chat.id || (contextMenu.isOpen && menuChat?.id === chat.id) || undefined}
                data-renaming={renamingId === chat.id || undefined}
                data-depth={row.depth}
                data-drop-position={order.drop?.indicatorId === chat.id ? order.drop.position : undefined}
            >
                {renamingId === chat.id ? (
                    <RenameField chat={chat} onDone={() => setRenamingId(null)} saveRename={saveRename} />
                ) : (
                    <span
                        className={styles.title}
                        draggable={row.depth === 0 ? true : undefined}
                        onDragStart={row.depth === 0 ? event => order.start(event, chat.id) : undefined}
                        onDoubleClick={() => setRenamingId(chat.id)}
                    >
                        {chat.title}
                    </span>
                )}
            </GridListItem>
        );
    };

    return (
        <div className={styles.list}>
            <SidebarHeading
                title={spaceSwitcher.mode !== 'rail' ? <ProjectSelect /> : project.project.name}
                className={styles.heading}
            >
                <ProjectMenu />
            </SidebarHeading>

            <PanelContent contentClass={styles.content}>
                <Button
                    variant="bordered"
                    size="sm"
                    fullWidth
                    aria-label={m.desktop_conversation_new_chat()}
                    className={styles.newChat}
                    isDisabled={(root.remoteDevicesPaused && project.backendOnly) || hasNoFolders}
                    onPress={() => {
                        const candidateState = activeBinding ? activeBinding.state : defaultBinding.state;
                        const targetState =
                            candidateState && !candidateState.backendOnly && candidateState.project.folders.length > 0
                                ? candidateState
                                : undefined;
                        openNewChat(
                            targetState,
                            ui,
                            undefined,
                            activeBinding && !activeBinding.isLocal ? activeBinding.daemonId : null
                        );
                    }}
                >
                    <Plus aria-hidden="true" /> {m.desktop_conversation_new_chat()}
                </Button>
                <div
                    ref={list}
                    onClickCapture={onClick}
                    onContextMenu={openContextMenu}
                    onKeyDownCapture={onKeyDownCapture}
                    {...order.handlers}
                >
                    <GridList
                        aria-label={m.desktop_conversation_agents()}
                        size="sm"
                        className={styles.deviceList}
                        selectionMode="single"
                        disallowEmptySelection
                        selectedKeys={selectedId}
                        renderEmptyState={() =>
                            isSyncing ? null : (
                                <PanelEmptyRow>
                                    {hasReadyDevice || hasNoFolders
                                        ? m.desktop_workspace_no_chats_yet()
                                        : canSetUpHere
                                          ? m.desktop_space_not_here()
                                          : m.desktop_conversation_chats_unavailable()}
                                </PanelEmptyRow>
                            )
                        }
                        onSelectionChange={keys => {
                            const [id] = keys === 'all' ? [] : keys;

                            if (id !== undefined) select(String(id));
                        }}
                    >
                        {orphanDrafts.map(renderDraft)}
                        {devices.flatMap(device => {
                            if (!device.showHeader) return device.entries.map(renderEntry);
                            const sectionId = `@device:${device.daemonId}`;
                            const badgeStatus =
                                device.status === 'revoked'
                                    ? 'revoked'
                                    : device.status === 'offline' ||
                                        device.status === 'failed' ||
                                        device.status === 'unavailable'
                                      ? 'offline'
                                      : device.status === 'connecting'
                                        ? 'connecting'
                                        : undefined;
                            const statusLabel =
                                badgeStatus === 'revoked'
                                    ? m.desktop_conversation_workspace_access_was_revoked()
                                    : badgeStatus === 'connecting'
                                      ? m.desktop_connections_connecting()
                                      : badgeStatus === 'offline'
                                        ? m.desktop_conversation_offline()
                                        : undefined;
                            const platform =
                                typeof root.daemonPlatform === 'function'
                                    ? root.daemonPlatform(device.daemonId)
                                    : undefined;
                            const DeviceIcon =
                                platform === 'darwin' ? Apple : platform === 'windows' ? OsWindows : Server;
                            return [
                                <GridListSection
                                    key={sectionId}
                                    id={sectionId}
                                    aria-label={device.machineName}
                                    className={styles.deviceSection}
                                    data-device-section={device.daemonId}
                                    data-device-status={device.status}
                                >
                                    <GridListHeader
                                        className={styles.deviceHeader}
                                        data-device-header={device.daemonId}
                                        data-device-platform={platform}
                                    >
                                        <span className={styles.deviceLabel}>
                                            <DeviceIcon size={12} className={styles.deviceIcon} aria-hidden="true" />
                                            <span className={styles.deviceName}>{device.machineName}</span>
                                            {statusLabel &&
                                                (device.error && device.error !== statusLabel ? (
                                                    <Tooltip content={device.error} nonInteractiveTrigger>
                                                        <span
                                                            className={styles.deviceStatus}
                                                            data-status={badgeStatus}
                                                            // biome-ignore lint/a11y/noNoninteractiveTabindex: The status badge has a keyboard-accessible tooltip.
                                                            tabIndex={0}
                                                        >
                                                            {statusLabel}
                                                        </span>
                                                    </Tooltip>
                                                ) : (
                                                    <span className={styles.deviceStatus} data-status={badgeStatus}>
                                                        {statusLabel}
                                                    </span>
                                                ))}
                                        </span>
                                    </GridListHeader>
                                    {device.entries.map(renderEntry)}
                                </GridListSection>,
                            ];
                        })}
                    </GridList>
                </div>
            </PanelContent>

            <ChatListCard />

            {showsSyncCard && (
                <div className={styles.syncCard} role="status" data-syncing-devices>
                    <div className={styles.syncHeader}>
                        <Text variant="xs" weight="medium">
                            {m.desktop_syncing_with_devices()}
                        </Text>
                    </div>
                    {remoteSyncItems.length > 0 && (
                        <ul className={styles.syncList}>
                            {remoteSyncItems.map(item => (
                                <li
                                    key={item.daemonId}
                                    className={styles.syncItem}
                                    data-sync-device={item.daemonId}
                                    data-sync-state={item.state}
                                >
                                    <span className={styles.syncIcon} aria-hidden="true">
                                        {item.state === 'done' ? (
                                            <Check size={12} />
                                        ) : item.state === 'failed' ? (
                                            <AttentionCircle size={12} />
                                        ) : (
                                            <Spinner size="unset" className={styles.syncSpinner} />
                                        )}
                                    </span>
                                    <Text variant="xs" color={item.state === 'done' ? 'secondary' : 'default'} truncate>
                                        {item.name}
                                    </Text>
                                </li>
                            ))}
                        </ul>
                    )}
                </div>
            )}

            <Show when={contextMenu.isOpen ? menuChat : null}>
                {chat => (
                    <Popover {...contextMenu.popoverProps} placement="bottom start" spacing="xs">
                        <ChatMenu
                            busy={actions.busy(chat)}
                            onClose={contextMenu.close}
                            canBranch={Boolean(chat.orchestratorRunId)}
                            canFork={actions.canFork(chat)}
                            onFork={() => actions.branch(chat, false)}
                            onHandoff={() => actions.branch(chat, true)}
                            onDownload={() => actions.download(chat)}
                            onRename={() => actions.rename(chat)}
                            onPromote={chat.parentChatId ? () => actions.promote(chat) : undefined}
                            onArchive={() => actions.archive(chat)}
                            onDelete={() => actions.remove(chat)}
                        />
                    </Popover>
                )}
            </Show>
            <Show when={contextMenu.isOpen ? menuRun : null}>
                {run => (
                    <Popover {...contextMenu.popoverProps} placement="bottom start" spacing="xs">
                        <SubagentMenu
                            onClose={contextMenu.close}
                            onArchive={() => {
                                const ownerState = loadedBindings.find(b => b.state.runs.has(run.id))?.state ?? project;
                                void archiveRun(root, ownerState, ui, run, selection.draft ? undefined : selection.run);
                            }}
                        />
                    </Popover>
                )}
            </Show>
        </div>
    );
}

/**
 * A sub-agent's row. A component of its own that the list draws again only when its run, its place, its drop mark or what it can do changes, since a chat that
 * ran a workflow lists hundreds of them and every change to any run draws the list again (so `onArchive` must be the same function every time). While it or a
 * sub-agent it started works, the row shows its state; once they are over, its state gives way to Archive on hover, as a chat's row does.
 */
const SubagentItem = memo(function SubagentItem({
    run,
    label,
    depth,
    drop,
    canArchive,
    isMenuOpen,
    onArchive,
}: {
    run: Run;
    label: string;
    depth: number;
    drop: 'before' | 'after' | undefined;
    canArchive: boolean;
    /** Its right-click menu is open: the row stays as if hovered, since the pointer is in the menu. */
    isMenuOpen: boolean;
    onArchive: (run: Run) => void;
}) {
    return (
        <GridListItem
            id={run.id}
            text={label}
            icon={<Robot2 />}
            endAffix={
                canArchive ? (
                    <span className={styles.chatActions}>
                        <ChatStatus run={run} className={styles.archiveStatus} />
                        <RowControls>
                            <RowActionButton
                                className={cn(styles.rowAction, styles.archiveAction)}
                                icon={<Archive />}
                                label={m.desktop_conversation_archive()}
                                onPress={() => onArchive(run)}
                            />
                        </RowControls>
                    </span>
                ) : (
                    <span className={styles.agentStatus}>
                        <ChatStatus run={run} />
                    </span>
                )
            }
            className={cn(styles.agentRow, canArchive && styles.archivable)}
            style={{ '--depth': depth } as CSSProperties}
            data-depth={depth}
            data-drop-position={drop}
            data-open={isMenuOpen || undefined}
        >
            <span className={styles.title} title={label}>
                {label}
            </span>
        </GridListItem>
    );
});

const MAX_STACKED_PROVIDERS = 4;

/**
 * Compact summary row shown directly below a collapsed chat when active threads or sub-agents are tucked inside it.
 * Clicking or activating it expands the parent chat.
 */
const WorkingSummaryItem = memo(function WorkingSummaryItem({
    id,
    chatTitle,
    depth,
    count,
    engines,
}: {
    id: string;
    chatTitle: string;
    depth: number;
    count: number;
    engines: readonly string[];
}) {
    const label = m.desktop_conversation_working_summary_count({ count });
    const ariaLabel = m.desktop_conversation_expand_working_summary({ title: chatTitle, count });
    const shownEngines = engines.slice(0, MAX_STACKED_PROVIDERS);

    return (
        <GridListItem
            id={id}
            text={label}
            aria-label={ariaLabel}
            plateless
            icon={
                <span className={styles.workingSummaryLeading} aria-hidden="true">
                    <CornerBottomLeft className={styles.workingConnector} />
                    {shownEngines.length === 0 ? (
                        <Robot2 className={styles.workingAgentIcon} />
                    ) : shownEngines.length === 1 ? (
                        <ProviderIcon
                            agentId={shownEngines[0]}
                            size={12}
                            data-provider={shownEngines[0]}
                            className={styles.workingProviderIcon}
                        />
                    ) : (
                        <span className={styles.workingStack}>
                            {shownEngines.map(engine => (
                                <span key={engine} className={styles.workingStackItem} data-provider={engine}>
                                    <ProviderIcon agentId={engine} size={10} />
                                </span>
                            ))}
                        </span>
                    )}
                </span>
            }
            className={styles.workingRow}
            style={{ '--depth': depth } as CSSProperties}
            data-depth={depth}
        >
            <span className={cn(styles.title, styles.workingLabel)}>{label}</span>
        </GridListItem>
    );
});

/** Chat actions appear to the left of the status indicators. */
function RowEnd({
    chat,
    actions,
    busy,
    status,
    isOpen,
    onOpenChange,
    branchKey,
    showPullRequests,
    crossWorktree,
}: {
    chat: Chat;
    actions: ChatActions;
    busy: string | undefined;
    status: ReactNode;
    isOpen: boolean;
    onOpenChange: (isOpen: boolean) => void;
    branchKey?: BranchPullRequestKey;
    showPullRequests: boolean;
    crossWorktree: boolean;
}) {
    const close = () => onOpenChange(false);

    return (
        <span className={styles.chatActions}>
            <RowControls className={styles.actionControls}>
                <PopoverTrigger isOpen={isOpen} onOpenChange={onOpenChange}>
                    <RowActionButton
                        className={styles.rowAction}
                        icon={<More />}
                        label={m.desktop_conversation_chat_actions()}
                        tooltip={null}
                    />
                    <Popover placement="bottom end" spacing="xs">
                        <ChatMenu
                            busy={busy}
                            onClose={close}
                            canBranch={Boolean(chat.orchestratorRunId)}
                            canFork={actions.canFork(chat)}
                            onFork={() => actions.branch(chat, false)}
                            onHandoff={() => actions.branch(chat, true)}
                            onDownload={() => actions.download(chat)}
                            onRename={() => actions.rename(chat)}
                            onPromote={chat.parentChatId ? () => actions.promote(chat) : undefined}
                            onArchive={() => actions.archive(chat)}
                            onDelete={() => actions.remove(chat)}
                        />
                    </Popover>
                </PopoverTrigger>
                {!busy && (
                    <RowActionButton
                        className={cn(styles.rowAction, styles.archiveAction)}
                        icon={<Archive />}
                        label={m.desktop_conversation_archive()}
                        onPress={() => actions.archive(chat)}
                    />
                )}
                <BranchPullRequestBadge
                    className={styles.pullRequests}
                    branchKey={branchKey}
                    visible
                    hoverOnly={!showPullRequests}
                    crossWorktree={crossWorktree}
                />
            </RowControls>
            {status}
        </span>
    );
}

/** The branch of the actual worktree, falling back to its last known branch only if the worktree is gone. */
function chatBranchKey(
    info: ProjectInfo | undefined,
    folderId: FolderId | undefined,
    chat: Chat,
    histories: BranchPullRequests
): BranchPullRequestKey | undefined {
    const folder = info?.folders.find(folder => folder.folderId === folderId);
    if (!info || !folder?.exists || !folder.remoteUrl) return undefined;

    const workspace = chat.workspace?.folderId === folder.folderId ? chat.workspace : undefined;
    const branch = workspace
        ? histories.workspaceHistoryBranch(info.projectId, workspace, workspaceHead(workspace, info.workspaces))
        : folder.detached
          ? undefined
          : folder.branch;

    return branch ? { projectId: info.projectId, folderId: folder.folderId, branch } : undefined;
}

/** Read the checkout itself, including cards with no chats, and never use a pending checkout's recorded branch. */
function cardBranchKey(
    info: ProjectInfo | undefined,
    card: WorktreeCard,
    histories: BranchPullRequests
): BranchPullRequestKey | undefined {
    const folder = info?.folders.find(folder => folder.folderId === card.folder.id);
    if (!info || !folder?.exists || !folder.remoteUrl || card.pending) return undefined;
    const branch = card.main
        ? folder.detached
            ? undefined
            : folder.branch
        : card.workspace
          ? histories.workspaceHistoryBranch(
                info.projectId,
                card.workspace,
                workspaceHead(card.workspace, info.workspaces)
            )
          : card.missing
            ? undefined
            : card.branch;
    return branch ? { projectId: info.projectId, folderId: folder.folderId, branch } : undefined;
}

/** The title as a field in the title's own place: Enter or leaving it renames, Escape keeps the old name. */
function RenameField({
    chat,
    onDone,
    saveRename,
}: {
    chat: Chat;
    onDone: () => void;
    saveRename: { current: () => void };
}) {
    const root = useRootStore();
    const [title, setTitle] = useState(chat.title);
    const finished = useRef(false);
    const inputRef = useRef<HTMLInputElement>(null);

    const commit = () => {
        if (finished.current) return;
        finished.current = true;
        const next = title.trim();

        onDone();

        if (next && next !== chat.title) void perform(root, { type: 'chat.rename', chatId: chat.id, title: next });
    };
    saveRename.current = commit;
    const edit = useCellEditMode(event => {
        if (event.isComposing) return;
        if (event.key === 'Enter') {
            event.preventDefault();
            commit();
        } else if (event.key === 'Escape') {
            event.preventDefault();
            finished.current = true;
            onDone();
        }
    }, inputRef);

    return (
        <Input
            type="text"
            variant="inline"
            aria-label={m.desktop_conversation_chat_title()}
            autoFocus
            autoSelect
            inputRef={inputRef}
            value={title}
            onChange={setTitle}
            onFocus={edit.onFocus}
            onBlur={event => {
                edit.onBlur(event);
                commit();
            }}
        />
    );
}
