import { openConfirmModal } from '@clowdy/components/modals';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Archive } from '@clowdy/icons/14';
import { when } from 'mobx';

import { undoStack } from '../../hotkeys/undo';
import { displayError } from '../../shared/i18nDaemon';
import { ancestorChats, ancestorRuns, chatOfRun, visibleChats } from '../agents/agentTree';
import { isSideChat, revealSideChat } from '../sideChats/sideChatsStore';
import { recordUndo, showUndone } from '../tasks/taskUndo';
import {
    applyInitialRemoval,
    createRemovalChoice,
    inspectChatWorkspaceRemoval,
    isLastActiveChatInManagedWorktree,
    refreshAfterChatWorkspaceRemoval,
    renderChatWorktreeRemovalMessage,
} from './chatWorkspaceRemoval';
import { perform } from './commands';

import type { Chat, ChatId, ChatWorkspaceRemovalOptions, Run, RunId } from '@clowdy/protocol';
import type { ProjectState, ProjectUi, RootStore } from '../../stores';

export function archiveMessage(threadCount: number): string {
    if (threadCount === 0) return m.desktop_settings_chat_archive_consequences();

    return m.desktop_settings_chat_archive_threads({ count: threadCount });
}

function advanceAfterArchive(
    root: RootStore,
    ui: ProjectUi,
    chat: Chat,
    isOpen: boolean,
    navigationVersion: number,
    projectState?: ProjectState
) {
    if (!isOpen || ui.navigationVersion !== navigationVersion) return;

    const project = projectState ?? root.projectState(chat.projectId);
    const remaining = project
        ? [...project.chats.values()].filter(
              candidate =>
                  candidate.id !== chat.id &&
                  !ancestorChats(project.chats, candidate.id).some(ancestor => ancestor.id === chat.id)
          )
        : [];
    ui.settleOnChat(visibleChats(remaining, ui.chatOrder)[0]?.id ?? null);
}

function recordArchiveUndo(root: RootStore, project: ProjectState, chat: Chat, affected: Chat[], archivedAt: number) {
    const label = 'Archived chat';
    recordUndo(
        undoStack,
        chat.projectId,
        label,
        async () => {
            // Wait for the archive events before checking whether a later change superseded them.
            try {
                await when(() => project.chats.get(chat.id)?.archivedAt === archivedAt, {
                    timeout: 3000,
                });
            } catch {
                toast.error({ message: m.desktop_conversation_could_not_check_the_archived_chats() });
                return false;
            }
            let restored = 0;
            const blocked = new Set<ChatId>();
            for (const item of affected) {
                const current = project.chats.get(item.id);
                const parentBlocked = ancestorChats(project.chats, item.id).some(parent => blocked.has(parent.id));
                if (parentBlocked || current?.archivedAt !== archivedAt) {
                    if (parentBlocked || !current || current.archivedAt !== undefined) blocked.add(item.id);
                    continue;
                }
                if (!(await unarchiveChat(root, item))) return false;
                if (isSideChat(item)) await revealRestored(root, project, item.id);
                restored++;
            }
            if (restored !== affected.length) {
                toast.error({ message: m.desktop_conversation_some_chats_changed_since_they_were_archived() });
                return false;
            }
            showUndone(label);
            return true;
        },
        { icon: Archive, labelAsTitle: true }
    );
}

/** Archives at once, with Undo and without offering to remove a worktree: what `archiveChat` does for most chats, and closing a side chat for every one. */
export async function archiveChatDirect(
    root: RootStore,
    ui: ProjectUi,
    chat: Chat,
    isOpen: boolean,
    navigationVersion: number,
    options?: {
        removeWorkspace?: boolean;
        workspaceRemoval?: ChatWorkspaceRemovalOptions;
        throwOnError?: boolean;
        project?: ProjectState;
    }
): Promise<boolean> {
    const project = options?.project ?? root.projectState(chat.projectId);
    const affected = project
        ? [chat, ...project.threadsBelow(chat.id)].filter(item => item.archivedAt === undefined)
        : [];
    const command = {
        type: 'chat.setArchived' as const,
        chatId: chat.id,
        archived: true,
        ...(options?.removeWorkspace && {
            removeWorkspace: true,
            ...(options.workspaceRemoval && { workspaceRemoval: options.workspaceRemoval }),
        }),
    };
    const result = options?.throwOnError ? await root.command(command) : await perform(root, command);

    if (!result.ok) {
        if (options?.throwOnError) throw new Error(displayError(result.error));
        return false;
    }

    if (options?.removeWorkspace) {
        refreshAfterChatWorkspaceRemoval(root, chat);
        const warning = (result.data as { warning?: string } | undefined)?.warning;
        if (warning) toast.warning({ message: warning, timeout: 0 });
        else toast.success({ message: m.desktop_settings_chat_archived_removed_worktree() });
    } else if (affected.length > 0 && project) {
        const archivedAt = (result.data as { chat: Chat }).chat.archivedAt;
        if (archivedAt !== undefined) recordArchiveUndo(root, project, chat, affected, archivedAt);
    }

    advanceAfterArchive(root, ui, chat, isOpen, navigationVersion, project);

    return true;
}

/**
 * Puts the chat in the archive and tells the person when the daemon refused (its agents are working). The daemon puts the chat's threads away with it.
 * For the last active chat in a ready Clowdy worktree, opens a confirmation dialog offering to remove the worktree and branch too; every other archive runs at once with Undo.
 * The chat that is open goes out of sight with it, so the page moves on to the first chat that is still listed.
 */
export async function archiveChat(
    root: RootStore,
    ui: ProjectUi,
    chat: Chat,
    isOpen: boolean,
    projectState?: ProjectState
): Promise<boolean> {
    const navigationVersion = ui.navigationVersion;
    const project = projectState ?? root.projectState(chat.projectId);

    if (chat.archivedAt === undefined && isLastActiveChatInManagedWorktree(root, chat, project)) {
        const initial = await inspectChatWorkspaceRemoval(root, chat);
        // Only prompt when the daemon actually has a worktree removal control to show (and supports rev 7 archive removal).
        const offerModal =
            initial.inspection.kind === 'error' ||
            (!initial.inspection.legacy && Boolean(initial.inspection.answer.eligible));

        if (!offerModal) {
            return archiveChatDirect(root, ui, chat, isOpen, navigationVersion, { project });
        }

        const threadCount = project
            ? project.threadsBelow(chat.id).filter(item => item.archivedAt === undefined).length
            : 0;
        const choice = createRemovalChoice();
        applyInitialRemoval(choice, initial);

        return new Promise<boolean>(resolve => {
            let settled = false;
            const finish = (archived: boolean) => {
                if (settled) return;
                settled = true;
                resolve(archived);
            };

            openConfirmModal(
                {
                    title: m.desktop_settings_chat_archive_title({ title: chat.title }),
                    message: renderChatWorktreeRemovalMessage({
                        root,
                        chat,
                        text: archiveMessage(threadCount),
                        choice,
                        project,
                        initial,
                    }),
                    confirmLabel: m.desktop_settings_chat_archive_action(),
                    confirmColor: 'contrast',
                    destructive: () => choice.losesWork === true,
                    errorIn: 'dialog',
                    onConfirm: async () => {
                        const ok = await archiveChatDirect(root, ui, chat, isOpen, navigationVersion, {
                            removeWorkspace: choice.removeWorkspace,
                            workspaceRemoval: choice.workspaceRemoval,
                            throwOnError: true,
                            project,
                        });
                        finish(ok);
                    },
                },
                {
                    width: 440,
                    onCancel: () => finish(false),
                    onClose: () => finish(false),
                }
            );
        });
    }

    return archiveChatDirect(root, ui, chat, isOpen, navigationVersion, { project });
}

/** Brings the chat out of the archive, into the list: only the chat itself, its threads stay put away. False when the daemon refused (the person has been told). */
export async function unarchiveChat(root: RootStore, chat: Chat): Promise<boolean> {
    return (await perform(root, { type: 'chat.setArchived', chatId: chat.id, archived: false })).ok;
}

/**
 * Brings back what the chat needs to be listed: the chats above it that are in the archive, the farthest first, then the chat itself. A thread is a row
 * under its parent, so a thread of an archived chat comes back with the path to it. False when the daemon refused one.
 */
export async function bringBack(root: RootStore, project: ProjectState, chat: Chat): Promise<boolean> {
    const path = [...ancestorChats(project.chats, chat.id).reverse(), chat].filter(
        candidate => candidate.archivedAt !== undefined
    );

    for (const archived of path) {
        if (!(await unarchiveChat(root, archived))) return false;
    }

    return true;
}

/**
 * Shows the chat in the Agents section. A chat in the archive has no row and no page, so a link to one (a chip, a task's chat, a thread's card) brings
 * it back first, as picking it in the archive's list does, and with it the archived chats above it. A side chat opens in Ask.
 */
export async function openChat(root: RootStore, project: ProjectState, ui: ProjectUi, chatId: ChatId): Promise<void> {
    const chat = project.chats.get(chatId);

    if (chat && !(await bringBack(root, project, chat))) return;

    // A thread of a side chat has no row of its own either: the side chat it belongs to comes back with it.
    const side = chat && [chat, ...ancestorChats(project.chats, chatId)].find(isSideChat);
    if (side) await revealRestored(root, project, side.id);
    if (side?.id !== chatId) ui.openChat(chatId);
}

/** Opens a side chat in Ask once the event that takes it out of the archive is here: Ask drops the tab of a chat that is still archived. */
async function revealRestored(root: RootStore, project: ProjectState, chatId: ChatId): Promise<void> {
    try {
        await when(() => project.chats.get(chatId)?.archivedAt === undefined, { timeout: 3000 });
    } catch {
        return;
    }
    if (project.chats.has(chatId)) revealSideChat(root.projectUi(project.id), chatId);
}

/**
 * Puts the finished sub-agent in the archive, with the sub-agents it started, and tells the person when the daemon refused (it or one of them works). `open` is the
 * sub-agent whose page is open: when it is the one archived, or one it started, the page moves on to the chat of the sub-agent, since it has no row in the list now.
 */
export async function archiveRun(
    root: RootStore,
    project: ProjectState,
    ui: ProjectUi,
    run: Run,
    open: Run | undefined
): Promise<void> {
    const result = await perform(root, { type: 'run.setArchived', runId: run.id, archived: true });

    if (result.ok && open && (open.id === run.id || ancestorRuns(project.runs, open).some(({ id }) => id === run.id)))
        ui.settleOnChat(chatOfRun(project.chats.values(), run)?.id ?? null);
}

/** Brings the sub-agent out of the archive, into the list: only the sub-agent itself, what it started stays put away. False when the daemon refused (the person has been told). */
async function unarchiveRun(root: RootStore, run: Run): Promise<boolean> {
    return (await perform(root, { type: 'run.setArchived', runId: run.id, archived: false })).ok;
}

/** Brings back the sub-agents above a sub-agent that are in the archive, the farthest first, then the sub-agent itself. False when the daemon refused one. */
async function bringBackRun(root: RootStore, project: ProjectState, run: Run): Promise<boolean> {
    const path = [...ancestorRuns(project.runs, run).reverse(), run].filter(
        candidate => candidate.archivedAt !== undefined
    );

    for (const archived of path) {
        if (!(await unarchiveRun(root, archived))) return false;
    }

    return true;
}

/**
 * Shows the run below its chat in the Agents section, bringing the chat (and the archived chats above it) out of the archive first, and a sub-agent in the
 * archive with the archived sub-agents above it: it has no row until then, and the card in its parent's stream, a breadcrumb or a task's link are how it is found.
 */
export async function openRun(root: RootStore, project: ProjectState, ui: ProjectUi, runId: RunId): Promise<void> {
    const run = project.runs.get(runId);
    const owner = run ? chatOfRun(project.chats.values(), run) : undefined;

    if (owner && !(await bringBack(root, project, owner))) return;

    if (run && !(await bringBackRun(root, project, run))) return;

    ui.openRun(runId);
}
