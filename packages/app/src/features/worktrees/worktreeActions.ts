import { formatList } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { isTerminalRunStatus } from '@clowdy/protocol';

import { displayError } from '../../shared/i18nDaemon';
import { ancestorChats, chatOfRun } from '../agents/agentTree';
import { samePath } from '../agents/workspaceChoice';
import { gitFactsOf } from '../changes/gitFacts';
import { refreshFolderGit } from '../openWith/useFolderGit';
import { confirmedRemovalDrift, removalDrift, removalPlan, removeHint } from './worktreeView';

import type { Chat, FolderId, ProjectId, ProjectSnapshot, WorktreeInfo } from '@clowdy/protocol';
import type { CommandInput } from '../../daemon/transport';
import type { RootStore } from '../../stores';
import type { RemovalDrift, RemovalPlan, RemovalPreview, RemoveChoice } from './worktreeView';

export interface WorktreeTarget {
    root: RootStore;
    projectId: ProjectId;
    /** The device the worktree is on, when the caller shows one device's list. Otherwise the owner of the workspace or the Space. */
    daemonId?: string;
    folderId: FolderId;
    path: string;
    workspaceId?: string;
    reload?: () => Promise<void>;
    preview?: WorktreeInfo;
    previewLabel?: string;
    deferRefresh?: boolean;
}

export async function readOriginRemoval(
    { root, projectId, daemonId, folderId }: Pick<WorktreeTarget, 'root' | 'projectId' | 'daemonId' | 'folderId'>,
    row: WorktreeInfo,
    tidy = false
) {
    if (!row.workspaceId || !row.branch || !row.headOid) return;
    const transport = root.transportFor({ projectId, daemonId, workspaceId: row.workspaceId });
    const preview = await transport.getWorktreeRemovalOptions?.(projectId, folderId, row.workspaceId, tidy);
    const pin = preview?.confirmation;
    if (
        preview?.removable &&
        samePath(preview.path, row.path) &&
        preview.folderId === folderId &&
        preview.workspaceId === row.workspaceId &&
        pin?.branch?.name === row.branch &&
        pin.branch.commit === row.headOid &&
        pin.origin?.branch === row.branch &&
        pin.dirty === (row.changes > 0 || row.submodules)
    )
        return { expectedBranch: pin.branch, expectedOrigin: pin.origin, expectedContentPin: pin.contentPin };
}

export type OriginRemoval = NonNullable<Awaited<ReturnType<typeof readOriginRemoval>>>;

export async function runWorktreeRemoval(
    root: RootStore,
    command: Extract<CommandInput, { type: 'workspace.remove' }>,
    daemonId?: string
) {
    if (!command.expectedOrigin) return root.command(command, daemonId);
    const requestId = crypto.randomUUID();
    const operationId = `native-worktree:${requestId}`;
    const result = await root.command({ ...command, requestId }, daemonId);
    if (!result.ok && result.requestId !== 'unsent') return result;
    const data = result.ok
        ? result.data
        : await root
              .transportFor({ projectId: command.projectId, daemonId })
              .getWorktreeRemovalStatus?.(command.projectId, operationId)
              .catch(() => undefined);
    const outcome = data as { originOutcome?: string; error?: string } | undefined;
    if (outcome?.originOutcome !== 'deleted')
        throw new Error(outcome?.error ?? m.desktop_worktree_origin_deletion_unconfirmed({ id: operationId }));
    return { ok: true as const, requestId, data };
}

/** The worktree as git has it now (`fresh`: not what the daemon kept for the lists), for a removal to act on. */
export async function readWorktree({ root, projectId, daemonId, folderId, path, workspaceId }: WorktreeTarget) {
    const transport = root.transportFor({ projectId, daemonId, workspaceId });
    const folders = await transport.getProjectWorktrees(projectId, { fresh: true, folderId, path, workspaceId });
    const rows = folders.find(group => group.folderId === folderId)?.worktrees ?? [];
    const worktree = workspaceId
        ? rows.find(row => row.workspaceId === workspaceId)
        : rows.find(row => samePath(row.path, path));
    const snapshot = await transport.getProjectSnapshot(projectId);
    if (worktree) return { worktree, snapshot, forgotten: false };
    const fallback: WorktreeInfo = {
        path,
        workspaceId,
        head: '',
        main: false,
        missing: true,
        changes: 0,
        submodules: false,
        managed: false,
        chats: [],
    };
    if (!affectedChats(fallback, snapshot, folderId).ids.size) throw new Error(m.desktop_worktree_no_longer_listed());
    return { worktree: fallback, snapshot, forgotten: true };
}

function isLinkedToWorktree(
    chat: Chat,
    worktree: Pick<WorktreeInfo, 'path' | 'workspaceId'>,
    folderId: FolderId
): boolean {
    return Boolean(
        chat.workspace &&
            ((worktree.workspaceId && chat.workspace.id === worktree.workspaceId) ||
                (chat.workspace.folderId === folderId && samePath(chat.workspace.path, worktree.path)))
    );
}

/** Direct non-side-chat links as reported by Git's worktree list or the more recent chat snapshot. */
export function linkedChatIds(
    worktree: Pick<WorktreeInfo, 'path' | 'workspaceId' | 'chats'>,
    snapshot: Pick<ProjectSnapshot, 'chats' | 'runs'>,
    folderId: FolderId
): Set<string> {
    const linked = new Set(worktree.chats.map(chat => chat.id));
    for (const chat of snapshot.chats) {
        if (!chat.sideChat && isLinkedToWorktree(chat, worktree, folderId)) linked.add(chat.id);
    }
    return linked;
}

function compactChatTitle(title: string): string {
    const stripped = title
        .replace(/`?cht_[A-Za-z0-9_-]+`?/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    const clean = stripped || title.replace(/\s+/g, ' ').trim();
    return clean.length > 48 ? `${clean.slice(0, 47).trimEnd()}…` : clean;
}

/** The linked roots and the full cascade, including threads that work in a different place. */
export function affectedChats(
    worktree: Pick<WorktreeInfo, 'path' | 'workspaceId' | 'chats'>,
    snapshot: Pick<ProjectSnapshot, 'chats' | 'runs'>,
    folderId: FolderId
) {
    const chats = new Map(snapshot.chats.map(chat => [chat.id, chat]));
    const linked = linkedChatIds(worktree, snapshot, folderId);
    if ([...linked].some(id => !chats.has(id))) throw new Error(m.desktop_worktree_linked_chats_changed());
    const affected = snapshot.chats.filter(
        chat => linked.has(chat.id) || ancestorChats(chats, chat.id).some(parent => linked.has(parent.id))
    );
    const candidates = affected.filter(chat => linked.has(chat.id));
    const candidateIds = new Set(candidates.map(chat => chat.id));
    const roots = candidates.filter(chat => !ancestorChats(chats, chat.id).some(parent => candidateIds.has(parent.id)));
    const ids = new Set(affected.map(chat => chat.id));
    const linkedSideChats = snapshot.chats.filter(
        chat => chat.sideChat && isLinkedToWorktree(chat, worktree, folderId)
    );
    const runTargets = [...affected, ...linkedSideChats];
    const busy = snapshot.runs.find(
        run =>
            !isTerminalRunStatus(run.status) &&
            runTargets.some(chat => run.chatId === chat.id || run.rootRunId === chat.orchestratorRunId)
    );
    const busyChat = busy && (chats.get(busy.chatId ?? '') ?? chatOfRun(runTargets, busy));
    return {
        roots,
        affected,
        ids,
        outside: affected.filter(chat => !linked.has(chat.id)).length,
        outsideUnarchived: affected.filter(chat => !linked.has(chat.id) && chat.archivedAt === undefined).length,
        blocker: busyChat && m.desktop_worktree_chat_running({ title: compactChatTitle(busyChat.title) }),
    };
}

/** Root chats and the threads under them, in the order a sentence reads them. */
function chatsAndThreads(roots: number, threads: number): string {
    return formatList([
        ...(roots ? [m.desktop_workspace_chat_count({ count: roots })] : []),
        ...(threads ? [m.desktop_worktree_thread_count({ count: threads })] : []),
    ]);
}

function splitRoots(chats: readonly Chat[]): { roots: number; threads: number } {
    let roots = 0;
    let threads = 0;
    for (const chat of chats) {
        if (chat.parentChatId === undefined) roots++;
        else threads++;
    }
    return { roots, threads };
}

/**
 * The one line for a removal. Archive names only what is still open, and `outsideUnarchived` is how many of those
 * threads work in another worktree. Permanent deletion names everything the switch destroys, archived included.
 */
export function removalConsequence(
    chats: readonly Chat[],
    disposition: 'archive' | 'delete',
    outsideUnarchived: number
): string {
    if (disposition === 'delete') {
        const { roots, threads } = splitRoots(chats);
        const subject = chatsAndThreads(roots, threads);
        return subject ? m.desktop_worktree_delete_consequence({ subject }) : '';
    }
    const live = chats.filter(chat => chat.archivedAt === undefined);
    const subject = chatsAndThreads(splitRoots(live).roots, splitRoots(live).threads);
    if (!subject) return '';
    if (!outsideUnarchived) return m.desktop_worktree_archive_consequence({ subject });
    return m.desktop_worktree_archive_outside({ subject, count: outsideUnarchived });
}

/** The deletion switch, naming threads when the removal takes any. */
export function deleteSwitchLabel(chats: readonly Chat[]): string {
    const { roots, threads } = splitRoots(chats);
    if (!threads)
        return roots === 1
            ? m.desktop_worktree_delete_chat_permanently()
            : m.desktop_worktree_delete_chats_permanently();
    if (!roots)
        return threads === 1
            ? m.desktop_worktree_delete_thread_permanently()
            : m.desktop_worktree_delete_threads_permanently();
    return roots === 1 ? m.desktop_worktree_delete_chat_and_threads() : m.desktop_worktree_delete_chats_and_threads();
}

/** Archive state can change without the ids changing. Titles are not shown, so a rename does not refuse the removal. */
export function chatPreviewChanged(shown: readonly Chat[], current: readonly Chat[]): boolean {
    const byId = new Map(current.map(chat => [chat.id, chat]));
    return shown.some(chat => {
        const now = byId.get(chat.id);
        return !!now && (now.archivedAt === undefined) !== (chat.archivedAt === undefined);
    });
}

export async function refreshWorktreeTarget(target: Omit<WorktreeTarget, 'path'>, affected: readonly Chat[] = []) {
    const { root, projectId, folderId, reload } = target;
    const transport = root.transportFor({ projectId, daemonId: target.daemonId, workspaceId: target.workspaceId });
    // Bulk cleanup refreshes lists once after all removals; selection cleanup still runs below.
    if (!target.deferRefresh) {
        refreshFolderGit(projectId, folderId);
        gitFactsOf(transport).refreshFolder({ projectId, folderId });
        if (reload) await reload();
        const ui = root.projectUi(projectId);
        if (!ui.groupByWorktree) await transport.getProjectWorktrees(projectId).catch(() => undefined);
    }
    // Read actual chat state after even a partial failure. Only clear the selection if it still
    // points to a chat that went away; never select a different project or override a new draft.
    if (!affected.length) return;
    try {
        const snapshot = await transport.getProjectSnapshot(projectId);
        const ui = root.projectUi(projectId);
        const selected = ui.runId ? undefined : ui.chatId;
        if (
            root.selectedProjectId === root.uiProjectIdFor(projectId) &&
            !ui.draft &&
            !ui.sidePanelCoversChat &&
            selected &&
            affected.some(chat => chat.id === selected) &&
            !snapshot.chats.some(chat => chat.id === selected && chat.archivedAt === undefined)
        ) {
            ui.openChat(null);
        }
    } catch {
        // The event feed also resolves archived/deleted selections.
    }
}

export type AffectedChats = ReturnType<typeof affectedChats>;

/** A worktree read again for its removal: the row, what removing it asks, the chats it takes, and whether any of it changed since the preview. */
export interface RemovalRead {
    worktree: WorktreeInfo;
    plan: RemovalPlan;
    chats: AffectedChats;
    drift: RemovalDrift;
    forgotten: boolean;
}

/** Reads the worktree and its chats for the confirmation, and refuses one that moved, is the project checkout, or cannot be removed now. */
export async function readRemoval(target: WorktreeTarget, preview: RemovalPreview): Promise<RemovalRead> {
    const { worktree, snapshot, forgotten } = await readWorktree(target);
    if (!samePath(worktree.path, target.path)) throw new Error(m.desktop_worktree_location_changed());
    const chats = affectedChats(worktree, snapshot, target.folderId);
    const hint = worktree.main
        ? m.desktop_workspace_this_is_the_folder_checkout_text()
        : (removeHint(worktree) ?? chats.blocker);
    if (hint) throw new Error(hint);
    const plan: RemovalPlan = forgotten
        ? {
              kind: 'record',
              get title() {
                  return m.desktop_workspace_finish_removal_text();
              },
              get confirmLabel() {
                  return m.desktop_workspace_finish_removal_text();
              },
              get notes() {
                  return [m.desktop_worktree_forgotten_note()];
              },
              stranded: false,
          }
        : removalPlan(worktree);
    return { worktree, plan, chats, drift: removalDrift(preview, worktree, chats), forgotten };
}

/**
 * Removes the worktree the confirmation showed, with the person's choice. When the removal would delete the branch, discard changes or archive no chat, Git and the chats
 * are read again first, and anything that changed since the confirmation refuses it (the daemon checks the chat ids and the branch commit itself).
 */
export async function removeWorktree(
    target: WorktreeTarget,
    { worktree, plan, chats, forgotten }: Pick<RemovalRead, 'worktree' | 'plan' | 'chats' | 'forgotten'>,
    { deleteBranch, disposition }: RemoveChoice,
    origin?: OriginRemoval
): Promise<void> {
    if (deleteBranch && (!worktree.branch || !worktree.headOid))
        throw new Error(m.desktop_worktree_verify_branch_failed());
    const discard = plan.kind === 'discard';
    const noChats = chats.ids.size === 0;
    try {
        const current = await readWorktree(target);
        if (current.forgotten !== forgotten) throw new Error(m.desktop_worktree_removal_target_changed());
        const currentChats = affectedChats(current.worktree, current.snapshot, target.folderId);
        if (chatPreviewChanged(chats.affected, currentChats.affected))
            throw new Error(m.desktop_worktree_removal_chats_changed());
        const linkedNow = noChats ? currentChats.ids.size : 0;
        const drift = confirmedRemovalDrift(worktree, current.worktree, linkedNow, {
            deleteBranch,
            discard,
            noChats,
        });
        if (drift) throw new Error(drift);
    } catch (error) {
        await refreshWorktreeTarget(target);
        throw error;
    }
    const result = await runWorktreeRemoval(
        target.root,
        {
            type: 'workspace.remove',
            projectId: target.projectId,
            folderId: target.folderId,
            path: worktree.path,
            ...(forgotten && { forgetMissing: true }),
            ...(discard && { discard: true }),
            ...(plan.branch &&
                deleteBranch &&
                worktree.headOid && {
                    deleteBranch: true,
                    expectedBranch: { name: plan.branch.name, commit: worktree.headOid },
                }),
            ...(!noChats && { chatDisposition: disposition, expectedChatIds: [...chats.ids] }),
            ...(deleteBranch && origin),
        },
        target.daemonId
    ).finally(() => refreshWorktreeTarget(target, chats.affected));
    if (!result.ok) throw new Error(displayError(result.error));

    const { root, projectId, folderId } = target;
    const daemonId = root.resolveDaemonId({ projectId, daemonId: target.daemonId });
    root.history.forgetWorktree(
        root.uiProjectIdFor(projectId),
        daemonId,
        folderId,
        worktree.path,
        worktree.workspaceId ?? target.workspaceId
    );
}
