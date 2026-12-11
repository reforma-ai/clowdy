import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import {
    GridList,
    GridListItem,
    GridListSection,
    RowActionButton,
    RowControls,
    useCellEditMode,
} from '@clowdy/components/List';
import { PanelContent } from '@clowdy/components/Panel';
import { Popover, PopoverTrigger, useContextMenu } from '@clowdy/components/Popover';
import { Show } from '@clowdy/components/Show';
import { Spinner } from '@clowdy/components/Spinner';
import { toast } from '@clowdy/components/Toast';
import { Archive, Check, Close, Message, More, NewChat, Plus, Robot2, Summary } from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';
import { mainFolder } from '@clowdy/protocol';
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

import { hotkeys, useCommands, useHotkeyScope } from '../../hotkeys';
import { undoStack } from '../../hotkeys/undo';
import { SidebarHeading, useRunLabel } from '../../shared';
import { useFileDragHover } from '../../shared/useFileDragHover';
import { ProjectSelect } from '../../shell/ProjectSelect';
import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { foldFinishedWork } from '../../stream/turns';
import { backends } from '../backends/backendsStore';
import { linkedSharedChats, linkedSpaceChoice } from '../backends/linkedSharedChats';
import { routedChatKey, routedIdentity, useRoutedChats } from '../backends/routedChats';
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
import { draftOf, messageOf, useDraftRevision } from '../chats/composerDrafts';
import { filesOf, useDraftFilesRevision } from '../chats/composerFiles';
import { deleteChat } from '../chats/deleteChat';
import { DictationRowStatus, isDictatingChat } from '../chats/dictation/DictationRowStatus';
import { discardAnnotationDraft } from '../chats/discardAnnotationDraft';
import { downloadChat } from '../chats/download';
import { isDraftSending } from '../chats/draftSending';
import { forkChat } from '../chats/forkChat';
import { startHandoff } from '../chats/handoff';
import { workspaceHead } from '../openWith/workspaceHead';
import { isSideChat } from '../sideChats/sideChatsStore';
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
    folderById,
    groupFolderOf,
    isActiveThread,
    nativeAgentsByRoot,
    orchestratorOf,
    type SubagentRow,
} from './agentTree';
import { BranchPullRequestBadge } from './BranchPullRequestBadge';
import { ChatIcon, ChatStatus } from './ChatIcon';
import { chatListPreferences } from './chatListPreferences';
import { openNewChat } from './openNewChat';
import { ProjectMenu } from './ProjectMenu';
import { RowFold } from './RowFold';
import { StarCard } from './StarCard';
import { SubagentMenu } from './SubagentMenu';
import { spaceSwitcher } from './spaceSwitcherPreference';
import { useChatListOrder } from './useChatListOrder';
import { WorktreeCardHeader } from './WorktreeCardHeader';
import { chatWorktreeKey, type WorktreeCard, worktreeCards, worktreeKey, worktreeRank } from './worktreeCards';

import type { Chat, ChatId, FolderId, FolderWorktrees, ProjectInfo, Run } from '@clowdy/protocol';
import type { NewChatDraft } from '../../stores/NewChatDrafts';

const NO_RUNS: readonly Run[] = [];

/** The ids of the rows a grouped list adds: the heading of a folder's group, and the row of a group with no chat. Chat ids never look like them. */
const GROUP_PREFIX = '@folder:';
const EMPTY_PREFIX = '@empty:';
const LINKED_THREAD_PREFIX = '@linked-thread:';
const ARCHIVE_PREFIX = '@archive:';
const SIMPLE_ARCHIVE_KEY = '@simple';
const groupKey = (folderId: FolderId) => `${GROUP_PREFIX}${folderId}`;

/** What a line of the list is: a chat (or a thread) or a sub-agent of one; the heading of a folder's group, or the note of a group that has no chat. */
type ListEntry =
    | { kind: 'row'; row: AgentRow }
    | { kind: 'draft'; draft: NewChatDraft }
    | { kind: 'group'; group: AgentGroup; isCollapsed: boolean }
    | { kind: 'empty'; folderId: FolderId }
    | { kind: 'archive'; key: string; chats: (Chat & { archivedAt: number })[] }
    | {
          kind: 'worktree';
          card: WorktreeCard;
          isCollapsed: boolean;
          rows: AgentRow[];
          drafts: NewChatDraft[];
          linkedThreads: Chat[];
      };

/** The key of a line's row in the grid list: a chat's id, a sub-agent's run id, or the id of a heading or a note. */
const entryKey = (entry: ListEntry) =>
    entry.kind === 'draft'
        ? `@draft:${entry.draft.id}`
        : entry.kind === 'row'
          ? entry.row.id
          : entry.kind === 'group'
            ? groupKey(entry.group.folder.id)
            : entry.kind === 'worktree'
              ? entry.card.key
              : entry.kind === 'archive'
                ? `${ARCHIVE_PREFIX}${entry.key}`
                : `${EMPTY_PREFIX}${entry.folderId}`;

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
 * started and the threads its agents started in one list, oldest first, folded until the person opens them, except what works (with Expand working threads on)
 * or waits for the person. Archived chats are in the Space menu's archive and take their threads with them. `missing` are the folders gone from the disk
 * (`Screen` reads them once for the list and the new-chat page): their group is marked and its new-chat button is off. In the folder layout, chats stand
 * under a heading whose icon folds the group and whose name opens its actions.
 */
export function AgentList({
    selection,
    chats,
    missing,
    isCovered,
    projectInfo,
    sidebarWorktrees,
    preview = false,
}: {
    selection: AgentSelection;
    chats: readonly Chat[];
    missing: ReadonlySet<FolderId>;
    /** The side panel is in the place of the chat, so the list is a plate of its own. */
    isCovered: boolean;
    projectInfo?: ProjectInfo;
    sidebarWorktrees?: readonly FolderWorktrees[];
    preview?: boolean;
}) {
    const root = useRootStore();
    useDraftRevision();
    useDraftFilesRevision();
    const project = useProjectState();
    const linked = linkedSpaceChoice(project.id, project.project.name);
    const ui = useProjectUi();
    const routed = useRoutedChats(linked).filter(
        chat =>
            !backends.worker.chats?.some(
                link =>
                    link.backendId === linked?.connection.backendId &&
                    link.chatId === chat.id &&
                    link.projectId === project.id &&
                    project.chats.has(link.localChatId)
            )
    );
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
    const histories = branchPullRequestsOf(root.transport);
    useEffect(() => {
        if (!projectInfo) return;
        for (const workspace of projectInfo.workspaces ?? []) {
            if (workspace.exists)
                histories.rememberWorkspaceBranch(
                    projectInfo.projectId,
                    workspace.workspaceId,
                    workspace.detached ? null : (workspace.branch ?? null)
                );
        }
    }, [projectInfo, histories]);

    const runOf = (chat: Chat) => orchestratorOf(chat, project.runs);
    const branchBusy = useRef(false);
    const actions: ChatActions = {
        download: chat => void downloadChat(root.transport, chat),
        canFork: chat =>
            Boolean(chat.orchestratorRunId) &&
            chatWritability(chat, runOf(chat), root.agents, root.agentsStatus).writable,
        branch: (chat, handoff) =>
            void (async () => {
                if (branchBusy.current || !chat.orchestratorRunId) return;
                branchBusy.current = true;
                const version = ui.navigationVersion;
                const stillOpen = () => ui.navigationVersion === version;
                try {
                    const stream = root.streams.of(chat.orchestratorRunId);
                    await stream.load();
                    if (stream.status === 'loading') await when(() => stream.status !== 'loading');
                    if (!stillOpen()) return;
                    if (stream.status !== 'ready') {
                        toast.error({ message: 'The conversation could not be loaded' });
                        return;
                    }
                    const answer = foldFinishedWork(stream.items, isRunActive(runOf(chat))).findLast(
                        block => block.kind === 'item' && block.answer
                    );
                    if (!answer || answer.kind !== 'item') {
                        toast.error({ message: 'There is no answer to fork yet' });
                        return;
                    }
                    const run = runOf(chat);
                    const engine = chatProvider(chat, run);
                    if (!handoff && !answer.item.canFork && !engine) {
                        toast.error({ message: 'The agent for this answer is unknown' });
                        return;
                    }
                    if (!handoff && answer.item.canFork) {
                        await forkChat({ root, project, ui, chatId: chat.id, itemId: answer.item.id, stillOpen });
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
            void (async () => {
                try {
                    const archived = await archiveChat(root, ui, chat, selection.chat?.id === chat.id);
                    if (archived) {
                        // The command can finish before the event that removes the row. Do not hold it forever if the feed is interrupted.
                        await when(
                            () => !project.chats.has(chat.id) || project.chats.get(chat.id)?.archivedAt !== undefined,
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
        remove: chat => deleteChat(root, chat, runOf(chat) !== undefined, project.threadsBelow(chat.id).length),
        // The daemon refuses both while an agent of the chat works, or an agent of a thread that would go with it.
        busy: chat => {
            if (archivingIds.has(chat.id)) return 'Archiving chat';
            if (isRunActive(runOf(chat))) return 'Stop the chat first';

            return project.threadsBelow(chat.id).some(thread => isActiveThread(thread, project.runs))
                ? 'Stop its threads first'
                : undefined;
        },
    };

    // The chat of a sub-agent whose page is open is the open chat too, and the sub-agent's row is the selected one (the chat's row is, while that has none). The new-chat page has none.
    const openChatId = selection.draft ? undefined : selection.chat?.id;
    const openRun = selection.draft ? undefined : selection.run;
    const { folders } = project.project;
    const grouped = ui.groupByFolder;
    const groupedByWorktree = ui.groupByWorktree;
    const actual = sidebarWorktrees;
    const draftItems = ui.newChatDrafts.drafts;
    useEffect(() => {
        const reconcile = () => {
            for (const draft of ui.newChatDrafts.drafts) {
                if (draft.annotationCaptures?.length && !draft.deleting)
                    void reconcileAnnotationCaptures(
                        root.transport,
                        project.id,
                        `@new-chat:${project.id}:${draft.id}`
                    ).catch(() => {});
            }
        };
        reconcile();
        window.addEventListener('focus', reconcile);
        return () => window.removeEventListener('focus', reconcile);
    }, [project.id, root.transport, ui]);
    const draftFolder = (draft: NewChatDraft) =>
        folders.find(folder => folder.id === draft.folderId)?.id ?? mainFolder(project.project).id;
    const additionalDraftKey = (draft: NewChatDraft) =>
        draft.workspace?.mode === 'existing' ? worktreeKey(draftFolder(draft), draft.workspace.path) : undefined;
    const additionalCards = worktreeCards(
        chats,
        project.chats.values(),
        folders,
        actual,
        projectInfo,
        ui.worktreeOrder
    );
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
    for (const draft of draftItems) {
        const key = additionalDraftKey(draft);
        if (!key || additionalCards.some(card => card.key === key) || draft.workspace?.mode !== 'existing') continue;
        const folder = folders.find(candidate => candidate.id === draftFolder(draft));
        if (!folder) continue;
        additionalCards.push({
            key,
            folder,
            folderName: agentGroups([], folders).find(group => group.folder.id === folder.id)?.name ?? folder.path,
            path: draft.workspace.path,
            missing: false,
            pending: true,
            used: false,
            roots: [],
            linkedChats: [],
        });
    }
    const { showFinishedThreads, expandRunningAgents, showUnusedWorktrees } = chatListPreferences;
    const shownAdditional = additionalCards.filter(
        card =>
            draftItems.some(draft => additionalDraftKey(draft) === card.key) ||
            card.roots.length > 0 ||
            showUnusedWorktrees
    );
    const mainCards: WorktreeCard[] = groupedByWorktree
        ? agentGroups(chats, folders).flatMap(group => {
              const roots = group.roots.filter(chat => !chat.workspace);
              return [
                  {
                      key: worktreeKey(group.folder.id, group.folder.path),
                      main: true,
                      folder: group.folder,
                      folderName: group.name,
                      path: group.folder.path,
                      missing: missing.has(group.folder.id),
                      pending: false,
                      used: true,
                      roots,
                      linkedChats: [...project.chats.values()].filter(
                          chat =>
                              !chat.workspace &&
                              chat.archivedAt === undefined &&
                              folderById(folders, chat.folderId).id === group.folder.id
                      ),
                  },
              ];
          })
        : [];
    const draftCardKey = (draft: NewChatDraft) =>
        additionalDraftKey(draft) ??
        (draft.workspace?.mode !== 'existing'
            ? mainCards.find(card => card.folder.id === draftFolder(draft))?.key
            : undefined);
    const rank = new Map(ui.worktreeOrder.map((key, index) => [key, index]));
    const cards = [...mainCards, ...additionalCards].sort(
        (a, b) =>
            folders.indexOf(a.folder) - folders.indexOf(b.folder) ||
            Number(Boolean(b.main)) - Number(Boolean(a.main)) ||
            worktreeRank(a, rank) - worktreeRank(b, rank)
    );
    const shownCards = cards.filter(card => card.main || shownAdditional.includes(card));
    const order = useChatListOrder(chats, openChatId, cards, shownCards);
    // The sub-agents of every chat, found in one pass over the project's runs and not once per chat.
    const agentsByRoot = nativeAgentsByRoot(project.runs.values());
    const agentsOf = (chat: Chat): readonly Run[] =>
        (chat.orchestratorRunId !== undefined && agentsByRoot.get(chat.orchestratorRunId)) || NO_RUNS;
    // Put away from a row of a sub-agent. The rows are memoised, so the handler they get never changes; it reads the page that is open when it is pressed.
    const archiveSubagent = useRef<(run: Run) => void>(() => {});
    archiveSubagent.current = run =>
        void archiveRun(root, project, ui, run, selection.draft ? undefined : selection.run);
    const onArchiveSubagent = useCallback((run: Run) => archiveSubagent.current(run), []);
    // The daemon refuses a sub-agent that works, or that started one that does: the row offers no Archive then.
    const busySubagentIds = busySubagents(project.runs);
    const rowsOf = (roots: readonly Chat[]) =>
        agentRows({
            roots,
            threadsOf: chatId => project.threadsOf(chatId),
            runs: project.runs,
            agentsOf,
            expanded: new Set(ui.expandedChats),
            showFinished: showFinishedThreads,
            expandRunning: expandRunningAgents,
            openChatId,
            openRunId: openRun?.id,
        });
    const rowEntries = (roots: readonly Chat[]): ListEntry[] => rowsOf(roots).map(row => ({ kind: 'row', row }));
    const archivedByFolder = new Map<string, (Chat & { archivedAt: number })[]>();
    const allArchived: (Chat & { archivedAt: number })[] = [];
    const archivedByCard = new Map<string, (Chat & { archivedAt: number })[]>();
    const belongsToSideChat = (chat: Chat) =>
        isSideChat(chat) || ancestorChats(project.chats, chat.id).some(isSideChat);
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
    for (const chat of project.chats.values()) {
        if (chat.archivedAt === undefined || belongsToSideChat(chat)) continue;
        const archived = chat as Chat & { archivedAt: number };
        allArchived.push(archived);
        addArchived(archivedByFolder, groupFolderOf(project.chats, folders, chat.id), archived);
        const workspace = chat.workspace;
        const folder =
            (workspace && folders.find(candidate => candidate.id === workspace.folderId)) ??
            folderById(folders, chat.folderId);
        const mainKey = folder && worktreeKey(folder.id, folder.path);
        const cardKey = workspace ? chatWorktreeKey(chat, cards) : mainKey;
        addArchived(archivedByCard, cardKey, archived);
        // The main checkout card's archive covers the whole folder, including chats from its worktrees.
        if (workspace && cardKey !== mainKey) addArchived(archivedByCard, mainKey, archived);
    }
    allArchived.sort((a, b) => b.archivedAt - a.archivedAt);
    for (const list of archivedByFolder.values()) list.sort((a, b) => b.archivedAt - a.archivedAt);
    for (const list of archivedByCard.values()) list.sort((a, b) => b.archivedAt - a.archivedAt);
    const simpleRows = !groupedByWorktree && !grouped ? rowEntries(chats) : [];
    const entries: ListEntry[] = groupedByWorktree
        ? shownCards.map(card => {
              const isCollapsed = ui.collapsedWorktrees.includes(card.key);
              return {
                  kind: 'worktree' as const,
                  card,
                  isCollapsed,
                  rows: isCollapsed ? [] : rowsOf(card.roots),
                  drafts: isCollapsed ? [] : draftItems.filter(draft => draftCardKey(draft) === card.key),
                  linkedThreads: isCollapsed
                      ? []
                      : card.linkedChats.filter(
                            chat =>
                                chat.parentChatId &&
                                !belongsToSideChat(chat) &&
                                !card.roots.some(root => root.id === chat.id) &&
                                !ancestorChats(project.chats, chat.id).some(ancestor =>
                                    card.roots.some(root => root.id === ancestor.id)
                                )
                        ),
              };
          })
        : grouped
          ? agentGroups(chats, folders).flatMap((group): ListEntry[] => {
                const isCollapsed = ui.collapsedFolders.includes(group.folder.id);
                const body = isCollapsed
                    ? []
                    : [
                          ...draftItems
                              .filter(draft => draftFolder(draft) === group.folder.id)
                              .map(draft => ({ kind: 'draft' as const, draft })),
                          ...rowEntries(group.roots),
                      ];
                const archived = archivedByFolder.get(group.folder.id) ?? [];
                return [
                    { kind: 'group', group, isCollapsed },
                    ...body,
                    ...(!isCollapsed && !body.length && archived.length
                        ? [{ kind: 'archive' as const, key: groupKey(group.folder.id), chats: archived }]
                        : !isCollapsed && !body.length
                          ? [{ kind: 'empty' as const, folderId: group.folder.id }]
                          : []),
                ];
            })
          : [
                ...draftItems.map(draft => ({ kind: 'draft' as const, draft })),
                ...simpleRows,
                ...(allArchived.length && !draftItems.length && !simpleRows.length
                    ? [{ kind: 'archive' as const, key: SIMPLE_ARCHIVE_KEY, chats: allArchived }]
                    : []),
            ];

    const visibleRows = new Map<string, AgentRow>();
    const navigationIds = entries.flatMap(entry => {
        if (entry.kind === 'empty') return [];
        const rows = entry.kind === 'worktree' ? entry.rows : entry.kind === 'row' ? [entry.row] : [];
        for (const row of rows) visibleRows.set(row.id, row);
        return entry.kind === 'worktree'
            ? [
                  entryKey(entry),
                  ...entry.drafts.map(draft => `@draft:${draft.id}`),
                  ...rows.map(row => row.id),
                  ...entry.linkedThreads.map(chat => `${LINKED_THREAD_PREFIX}${chat.id}`),
                  ...(!entry.isCollapsed &&
                  !entry.rows.length &&
                  !entry.drafts.length &&
                  !entry.linkedThreads.length &&
                  archivedByCard.has(entry.card.key)
                      ? [`${ARCHIVE_PREFIX}${entry.card.key}`]
                      : []),
              ]
            : [entryKey(entry)];
    });
    // A sub-agent that has no row (its chat's folder group is folded, or it is no native sub-agent) leaves its chat's row as the open one, so the list never shows nothing open.
    navigationIds.push(...(linked ? routed.map(chat => routedChatKey(routedIdentity(linked, chat))) : []));
    const selectedId = ui.routedChat
        ? routedChatKey(ui.routedChat)
        : selection.draft
          ? ui.draftId && navigationIds.includes(`@draft:${ui.draftId}`)
              ? `@draft:${ui.draftId}`
              : undefined
          : openRun && navigationIds.includes(openRun.id)
            ? openRun.id
            : openChatId;
    useFileDragHover(
        element => {
            const row = element.closest<HTMLElement>('[role="row"][data-key]');
            const key = row?.dataset.key;
            return row && list.current?.contains(row) && key && project.chats.has(key) ? key : undefined;
        },
        id => {
            if (id !== selectedId) ui.openChat(id);
            else if (isCovered) ui.showChat();
        }
    );

    // A thread opened from elsewhere (a chip, a card, back and forward, the keyboard) may sit below a fold: open the folds above it, and the folded group of
    // the chat it belongs to. A sub-agent needs no fold of its chat opened: its row stands below a folded chat while it is the open page. When the open page
    // changes, and when the list turns grouped; not on other changes, so the person can still fold the chat or the group it sits in.
    const openRunId = openRun?.id;
    const opened = openChatId ? project.chats.get(openChatId) : undefined;
    const ancestors = opened ? ancestorChats(project.chats, opened.id) : [];
    // An unarchived child whose parent is archived/missing is itself a visible root.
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

        ui.expandChats(ancestorChats(project.chats, openChatId).map(chat => chat.id));

        const folderId = grouped
            ? (selectedFolder ?? groupFolderOf(project.chats, project.project.folders, openChatId))
            : undefined;

        if (folderId !== undefined) ui.expandFolder(folderId);
        if (selectedCard) ui.expandWorktree(selectedCard);
    }, [preview, openChatId, openRunId, grouped, selectedCard, selectedFolder, project, ui]);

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
                title: 'Undo',
                group: 'Agents',
                keys: '$mod+z',
                when: () => undoStack.canUndo(project.id),
                handler: () => void undoStack.undoLatest(project.id),
            },
        ],
        hotkeys,
        !preview
    );

    // Right-click anywhere on a chat's row, or on the row of a sub-agent that is over: the rows are the list's own elements, so the click is found by its row's key.
    const openContextMenu = (event: MouseEvent) => {
        const key = (event.target as Element).closest('[role="row"]')?.getAttribute('data-key');
        const chat = key ? project.chats.get(key) : undefined;
        const row = key ? visibleRows.get(key) : undefined;
        const run = row?.kind === 'subagent' && !busySubagentIds.has(row.id) ? row.run : undefined;

        if (!chat && !run) return;

        setMenuChat(chat ?? null);
        setMenuRun(run ?? null);
        contextMenu.areaProps.onContextMenu(event);
    };

    /** The fold a row has, if any: the threads of a chat, or the chats of a folder's group. */
    const foldOf = (key: string | undefined): { isExpanded: boolean; toggle: () => void } | undefined => {
        const entry = entries.find(candidate => entryKey(candidate) === key);
        const row = key === undefined ? undefined : visibleRows.get(key);

        // Only a chat has a fold: a sub-agent's row has none.
        if (row && row.childCount > 0)
            return { isExpanded: row.isExpanded, toggle: () => ui.toggleChatExpanded(row.id) };
        if (entry?.kind === 'worktree')
            return { isExpanded: !entry.isCollapsed, toggle: () => ui.toggleWorktreeCollapsed(entry.card.key) };

        if (entry?.kind === 'group')
            return { isExpanded: !entry.isCollapsed, toggle: () => ui.toggleFolderCollapsed(entry.group.folder.id) };

        return undefined;
    };

    // The row that is open is wanted on screen; when it is a chat's only because its sub-agent has no listed row, the chat is wanted, not the sub-agent's page.
    const showSelected = () =>
        openRun && openChatId !== undefined && selectedId === openChatId ? ui.openChat(openChatId) : ui.showChat();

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

    // Row controls handle their own clicks; an open chat stays selected and a folded worktree opens.
    const onClick = (event: MouseEvent) => {
        const target = event.target as Element;
        if (target.closest('button')) return;
        const key = target.closest('[role="row"]')?.getAttribute('data-key');
        const entry = entries.find(candidate => entryKey(candidate) === key);

        if (
            entry?.kind === 'worktree' &&
            entry.isCollapsed &&
            (entry.card.used || draftItems.some(draft => draftCardKey(draft) === entry.card.key))
        )
            ui.expandWorktree(entry.card.key);
        else if (key === selectedId) showSelected();
    };

    const select = (id: string) => {
        const row = visibleRows.get(id);
        const routedChat = linked && routed.find(chat => routedChatKey(routedIdentity(linked, chat)) === id);

        if (routedChat && linked) ui.openRoutedChat(routedIdentity(linked, routedChat));
        else if (id.startsWith(ARCHIVE_PREFIX)) setArchiveOpenKey(id.slice(ARCHIVE_PREFIX.length));
        else if (id.startsWith(LINKED_THREAD_PREFIX)) ui.openChat(id.slice(LINKED_THREAD_PREFIX.length));
        else if (id.startsWith('@draft:')) ui.openDraftId(id.slice('@draft:'.length));
        else if (row?.kind === 'subagent') ui.openRun(row.id);
        // A heading is a label, not a page: only its chevron, and Right and Left on it, fold the group.
        else if (row?.kind === 'chat') ui.openChat(id);
    };

    // Decoration follows the visible groups in their displayed order, including reordered cards.
    const folderBoundaries = new Set<string>();
    let previousFolderId: string | undefined;
    for (const entry of entries) {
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

    const renderGroup = (group: AgentGroup, isCollapsed: boolean) => {
        const isMissing = missing.has(group.folder.id);
        const startChat = () => openNewChat(project, ui, group.folder.id);

        return (
            <WorktreeCardHeader
                key={groupKey(group.folder.id)}
                id={groupKey(group.folder.id)}
                folderBoundary={folderBoundaries.has(groupKey(group.folder.id))}
                card={{
                    key: groupKey(group.folder.id),
                    main: true,
                    folder: group.folder,
                    folderName: group.name,
                    path: group.folder.path,
                    missing: isMissing,
                    pending: false,
                    used: false,
                    roots: [],
                    linkedChats: [],
                }}
                collapsed={isCollapsed}
                onToggle={() => ui.toggleFolderCollapsed(group.folder.id)}
                onNewChat={startChat}
                archivedChats={archivedByFolder.get(group.folder.id) ?? []}
            />
        );
    };

    const cardActivity = (card: WorktreeCard) => {
        const active = [...card.linkedChats, ...card.roots.flatMap(chat => project.threadsBelow(chat.id))].filter(
            chat => chat.archivedAt === undefined
        );
        return active.some(chat => asksThePerson(chat, project.runs))
            ? 'asking'
            : active.some(chat => isActiveThread(chat, project.runs))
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
        const draftKey = `@new-chat:${project.id}:${draft.id}`;
        const hasContent =
            messageOf(draft.doc) !== '' ||
            Boolean(draft.attachments?.length) ||
            Boolean(
                draft.annotations?.length ||
                    draft.annotationEdit ||
                    draft.annotationCaptures?.length ||
                    draft.deleting ||
                    draft.boundChatId
            ) ||
            filesOf(draftKey).length > 0 ||
            ui.pendingFilesFor(draft.id).length > 0;
        const label =
            draft.workspace?.mode === 'new'
                ? 'New worktree'
                : draft.workspace?.mode === 'existing' && !groupedByWorktree
                  ? (cards.find(card => card.key === draftCardKey(draft))?.branch ??
                    draft.workspace.path.split(/[\\/]/).pop())
                  : undefined;
        return (
            <GridListItem
                key={`@draft:${draft.id}`}
                id={`@draft:${draft.id}`}
                text="New chat"
                icon={<Plus />}
                className={styles.chatRow}
                data-depth={0}
                endAffix={
                    <>
                        {!isDraftSending(draftKey) &&
                        !discardingDrafts.has(draft.id) &&
                        !draft.operation &&
                        !draft.firstMessage &&
                        !draft.createdChat &&
                        !draft.boundChatId &&
                        isUntouched(draft) &&
                        !draft.attachments?.length &&
                        !draft.annotations?.length &&
                        !draft.annotationEdit &&
                        !draft.annotationCaptures?.length &&
                        !draft.reply &&
                        filesOf(`@new-chat:${project.id}:${draft.id}`).length === 0 &&
                        ui.pendingFilesFor(draft.id).length === 0 ? (
                            <RowControls className={styles.actionControls}>
                                <RowActionButton
                                    icon={<Close />}
                                    label="Close draft"
                                    onPress={async () => {
                                        setDiscardingDrafts(current => new Set(current).add(draft.id));
                                        try {
                                            if (
                                                await discardAnnotationDraft(
                                                    ui.newChatDrafts,
                                                    root.transport,
                                                    project.id,
                                                    draft.id,
                                                    draftKey
                                                )
                                            ) {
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
                        {!isDraftSending(draftKey) &&
                        !discardingDrafts.has(draft.id) &&
                        !draft.deleting &&
                        draft.annotationCaptures?.length ? (
                            <RowControls className={styles.actionControls}>
                                <RowActionButton
                                    icon={<Close />}
                                    label="Cancel pending captures"
                                    onPress={async () => {
                                        setDiscardingDrafts(current => new Set(current).add(draft.id));
                                        try {
                                            const results = await Promise.allSettled(
                                                draft.annotationCaptures!.map(pin =>
                                                    abandonDraftCapture(root.transport, project.id, draftKey, pin)
                                                )
                                            );
                                            if (results.some(result => result.status === 'rejected'))
                                                toast.warning({ message: 'Could not cancel every capture; try again' });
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
                    </>
                }
            >
                <span className={styles.title}>{label ? `New chat — ${label}` : 'New chat'}</span>
            </GridListItem>
        );
    };

    useEffect(() => {
        setArchiveOpenKey(null);
    }, [project.id, grouped, groupedByWorktree]);

    useEffect(() => {
        if (archiveOpenKey && !navigationIds.includes(`${ARCHIVE_PREFIX}${archiveOpenKey}`)) setArchiveOpenKey(null);
    });

    const renderArchive = (key: string, archived: (Chat & { archivedAt: number })[]) => {
        const chatCount = archived.filter(chat => !chat.parentChatId).length;
        const threadCount = archived.length - chatCount;
        const label = [
            chatCount ? `${chatCount} archived ${chatCount === 1 ? 'chat' : 'chats'}` : '',
            threadCount ? `${threadCount} archived ${threadCount === 1 ? 'thread' : 'threads'}` : '',
        ]
            .filter(Boolean)
            .join(', ');
        return (
            <GridListItem
                key={`${ARCHIVE_PREFIX}${key}`}
                id={`${ARCHIVE_PREFIX}${key}`}
                text={label}
                icon={<Archive />}
                className={styles.empty}
                data-open={archiveOpenKey === key || undefined}
            >
                <WorktreeArchiveButton
                    chats={archived}
                    label={label}
                    isOpen={archiveOpenKey === key}
                    onOpenChange={open => setArchiveOpenKey(open ? key : null)}
                />
            </GridListItem>
        );
    };

    const renderEntry = (entry: ListEntry) => {
        switch (entry.kind) {
            case 'draft':
                return renderDraft(entry.draft);
            case 'row':
                return renderAgentRow(entry.row);
            case 'group':
                return renderGroup(entry.group, entry.isCollapsed);
            case 'archive':
                return renderArchive(entry.key, entry.chats);
            case 'worktree': {
                const archived = archivedByCard.get(entry.card.key) ?? [];
                return (
                    <GridListSection
                        key={entry.card.key}
                        id={entry.card.key + ':section'}
                        className={styles.worktreeCard}
                        data-worktree-card={entry.card.key}
                        data-drop-position={
                            order.drop?.indicatorId === entry.card.key ? order.drop.position : undefined
                        }
                    >
                        <WorktreeCardHeader
                            card={entry.card}
                            folderBoundary={folderBoundaries.has(entry.card.key)}
                            archivedChats={archived}
                            pullRequestStatus={
                                <BranchPullRequestBadge
                                    className={styles.pullRequests}
                                    branchKey={cardBranchKey(projectInfo, entry.card, histories)}
                                    visible
                                    crossWorktree={false}
                                />
                            }
                            collapsed={entry.isCollapsed}
                            activity={cardActivity(entry.card)}
                            onToggle={() => ui.toggleWorktreeCollapsed(entry.card.key)}
                            onDragStart={event => order.startCard(event, entry.card.key)}
                        />
                        {entry.drafts.map(renderDraft)}
                        {entry.rows.map(row => renderAgentRow(row, entry.card))}
                        {entry.linkedThreads.map(chat => (
                            <GridListItem
                                key={`${LINKED_THREAD_PREFIX}${chat.id}`}
                                id={`${LINKED_THREAD_PREFIX}${chat.id}`}
                                text={`Thread in another chat: ${chat.title}`}
                                icon={<Summary />}
                                className={styles.linkedThread}
                            >
                                <span
                                    className={styles.title}
                                    title="Also shown under its parent chat"
                                >{`Thread in another chat: ${chat.title}`}</span>
                            </GridListItem>
                        ))}
                        {!entry.isCollapsed &&
                            !entry.rows.length &&
                            !entry.drafts.length &&
                            !entry.linkedThreads.length &&
                            (archived.length ? (
                                renderArchive(entry.card.key, archived)
                            ) : (
                                <GridListItem
                                    id={`${EMPTY_PREFIX}${entry.card.key}`}
                                    text="No chats"
                                    icon={<Message />}
                                    className={styles.empty}
                                    isDisabled
                                >
                                    <span className={styles.title}>No chats</span>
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
                        text="No chats"
                        icon={<Message />}
                        className={styles.empty}
                        isDisabled
                    >
                        <span className={styles.title}>No chats</span>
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
        }
    };

    // A sub-agent is the page of its parent's work, not a chat of its own: nothing to rename, delete, move or drag, and the parent's guards and unread mark do not
    // read it. Its row opens the page and shows the state it is in, and once it and what it started are over it offers Archive, as a chat's row does.
    const renderSubagent = ({ run, depth, id }: SubagentRow) => (
        <SubagentItem
            key={id}
            run={run}
            label={runLabel(run)}
            depth={depth}
            drop={order.drop?.indicatorId === id ? order.drop.position : undefined}
            canArchive={!busySubagentIds.has(id)}
            isMenuOpen={contextMenu.isOpen && menuRun?.id === id}
            onArchive={onArchiveSubagent}
        />
    );

    const renderRow = (row: ChatRow, card?: WorktreeCard) => {
        const { chat } = row;
        const run = runOf(chat);
        const busy = actions.busy(chat);
        const below = project.threadsBelow(chat.id);
        // Count working agents inside the chat, including descendants of its threads and sub-agents.
        // The chat's own work and requests for the person take priority in the status indicator.
        const agentsInside = agentsWorkingInside(chat, below, project.runs, agentsOf);
        const threads = below.some(thread => thread.archivedAt === undefined && asksThePerson(thread, project.runs))
            ? ('asking' as const)
            : agentsInside > 0
              ? ('working' as const)
              : undefined;
        const draft = messageOf(draftOf(chat.id)) !== '' || filesOf(chat.id).length > 0;
        const unread = ui.hasUnreadChatCompletion(chat, run, root.activity.chatCompletions);
        // A dictation into the chat's draft, running while another chat is open, takes the place of the chat's status until it ends.
        const dictating = isDictatingChat(chat.id);
        const showPullRequests = !card || (!dictating && chatDotTone(run, threads, draft, unread) === undefined);
        const status = archivingIds.has(chat.id) ? (
            <span className={styles.archiveStatus} role="status" aria-label="Archiving chat" title="Archiving chat">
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
                className={styles.archiveStatus}
            />
        );
        const icon = <ChatIcon chat={chat} run={run} threads={threads} showStatus={false} />;
        const parent = chat.parentChatId ? project.chats.get(chat.parentChatId) : undefined;

        return (
            <GridListItem
                key={chat.id}
                id={chat.id}
                text={chat.title}
                // Only a row with threads below it has a chevron: on hover it takes the place of the icon, so the row needs no room for it.
                icon={
                    row.childCount > 0 && renamingId !== chat.id ? (
                        <RowFold
                            label={`${row.isExpanded ? 'Collapse' : 'Expand'} ${chat.title} threads`}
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
                                label="Save chat title"
                                tooltip="Save"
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
                                    : card.main && groupFolderOf(project.chats, folders, chat.id) === card.folder.id)
                                    ? undefined
                                    : chatBranchKey(
                                          projectInfo,
                                          chat.workspace?.folderId ?? groupFolderOf(project.chats, folders, chat.id),
                                          chat,
                                          histories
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
                    aria-label="New chat"
                    className={styles.newChat}
                    onPress={() => openNewChat(project, ui)}
                >
                    <Plus aria-hidden="true" /> New chat
                </Button>
                {linked && (
                    <Button
                        variant="bordered"
                        size="sm"
                        fullWidth
                        className={styles.newChat}
                        onPress={() => linkedSharedChats.show(project.id, linked)}
                    >
                        Shared chats
                    </Button>
                )}
                <div
                    ref={list}
                    onClickCapture={onClick}
                    onContextMenu={openContextMenu}
                    onKeyDownCapture={onKeyDownCapture}
                    {...order.handlers}
                >
                    <GridList
                        aria-label="Agents"
                        size="sm"
                        selectionMode="single"
                        disallowEmptySelection
                        selectedKeys={selectedId}
                        onSelectionChange={keys => {
                            const [id] = keys === 'all' ? [] : keys;

                            if (id !== undefined) {
                                const chat =
                                    linked && routed.find(chat => routedChatKey(routedIdentity(linked, chat)) === id);
                                if (chat && linked) ui.openRoutedChat(routedIdentity(linked, chat));
                                else select(String(id));
                            }
                        }}
                    >
                        {entries.map(renderEntry)}
                        {linked &&
                            routed.map(chat => {
                                const identity = routedIdentity(linked, chat);
                                const directory = backends.directories.get(linked.connection.id);
                                const machine = directory?.machines.find(machine => machine.id === chat.machineId);
                                const status =
                                    !directory || directory.error
                                        ? 'Status unavailable'
                                        : !machine
                                          ? 'Access unavailable'
                                          : !machine.online
                                            ? 'Offline'
                                            : chat.state === 'ready'
                                              ? 'Ready'
                                              : chat.state === 'pending'
                                                ? 'Preparing'
                                                : 'Failed';
                                return (
                                    <GridListItem
                                        key={routedChatKey(identity)}
                                        id={routedChatKey(identity)}
                                        text={chat.title}
                                        description={`${machine?.name ?? 'Machine'}: ${status}`}
                                    />
                                );
                            })}
                    </GridList>
                </div>
            </PanelContent>

            <StarCard />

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
                        <SubagentMenu onClose={contextMenu.close} onArchive={() => onArchiveSubagent(run)} />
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
                                label="Archive"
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
                    <RowActionButton className={styles.rowAction} icon={<More />} label="Chat actions" tooltip={null} />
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
                        label="Archive"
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
            aria-label="Chat title"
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
