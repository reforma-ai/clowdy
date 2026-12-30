import * as m from '@clowdy/i18n/messages';

import { worktreeKey } from '../agents/worktreeCards';
import { baseDisplayName } from '../changes/baseName';

import type { FolderId, FolderWorktrees, ProjectFolder, WorktreeInfo } from '@clowdy/protocol';

const countOf = (changes: number) => m.desktop_workspace_worktree_change_count({ count: changes });

/** How much a worktree has changed, in a word: `No local changes`, or `3 changes` (git's status entries, an untracked folder as one). */
export function changesLabel(changes: number): string {
    return changes === 0 ? m.desktop_workspace_no_local_changes_text() : countOf(changes);
}

/** The mark a worktree's work has in the base: what it says, why, and the colour of its badge. */
export interface MergedMark {
    label: string;
    tip: string;
    color: 'success' | 'warning';
}

/**
 * Whether the worktree's work is in the base (`WorktreeInfo.merged`), for the badge. Nothing for the folder's own checkout, which is the base's own place, and for a
 * worktree with no base to compare with. A squash merge reads as not merged, so the tip of that mark says so.
 */
export function mergedMark({
    main,
    merged,
    base,
}: Pick<WorktreeInfo, 'main' | 'merged' | 'base'>): MergedMark | undefined {
    if (main || merged === undefined) return undefined;

    const into = base === undefined ? m.desktop_worktree_merge_base_fallback() : baseDisplayName(base);

    if (merged)
        return {
            get label() {
                return m.desktop_workspace_merged_text();
            },
            tip: m.desktop_workspace_worktree_commits_in({ into }),
            color: 'success',
        };

    return {
        get label() {
            return m.desktop_workspace_not_merged_text();
        },
        tip: m.desktop_workspace_worktree_commits_out({ into }),
        color: 'warning',
    };
}

/** What a lock says on hover: git's reason when it gave one. */
export function lockTip(locked: string): string {
    return locked === ''
        ? m.desktop_workspace_git_has_it_locked_text()
        : m.desktop_workspace_worktree_locked_reason({ reason: locked });
}

/** The one badge of a worktree's row: what it says, why (the tooltip), and the colour (the neutral grey when it has none). */
export interface WorktreeMark {
    label: string;
    tip: string;
    color?: MergedMark['color'];
    merged?: boolean;
}

/**
 * The single badge of a row: of everything that could be said of a worktree, the one that matters most, from the most to the least. The folder's own checkout is what it is
 * and has nothing else to say. A worktree used by another space or folder cannot be removed from here. A worktree gone from the disk has only its record left, so its lock and its work mean nothing. A locked one is held: git was told to keep it
 * (an agent that works in it locks it for as long as it does), and that outweighs whether its work has reached the base. The base only comes last: `Merged` or `Not merged`,
 * and nothing where there is no base to compare with.
 */
export function worktreeMark(
    worktree: Pick<WorktreeInfo, 'main' | 'missing' | 'locked' | 'merged' | 'base' | 'blocked'>
): WorktreeMark | undefined {
    if (worktree.main)
        return {
            get label() {
                return m.desktop_conversation_main_worktree();
            },
            get tip() {
                return m.desktop_workspace_the_checkout_used_when_no_separate_worktree_is_selected_text();
            },
        };

    if (worktree.blocked === 'other-space')
        return {
            get label() {
                return m.desktop_workspace_used_elsewhere_text();
            },
            get tip() {
                return m.desktop_workspace_another_space_or_folder_has_chats_in_this_worktree_text();
            },
            color: 'warning',
        };

    if (worktree.missing)
        return {
            get label() {
                return m.desktop_workspace_missing_on_disk_text();
            },
            get tip() {
                return m.desktop_workspace_git_lists_it_but_its_folder_is_gone_text();
            },
            color: 'warning',
        };

    if (worktree.locked !== undefined)
        return {
            get label() {
                return m.desktop_workspace_locked_text();
            },
            tip: lockTip(worktree.locked),
        };

    const mark = mergedMark(worktree);
    return mark && { ...mark, merged: worktree.merged };
}

/**
 * Why a worktree has no Remove to press, in a few words, or `undefined` when nothing stops it (the folder's own checkout has no Remove at all). The daemon's `blocked` says
 * which reason holds first; `main` on a row that is not the folder's own checkout is protected. Linked chats alone are no longer a blocker: the confirmation checks their runs and offers disposition.
 */
export function removeHint({ blocked, locked }: Pick<WorktreeInfo, 'blocked' | 'locked'>): string | undefined {
    if (blocked === 'locked') return lockTip(locked ?? '');

    if (blocked === 'other-space') return m.desktop_workspace_another_space_or_folder_has_chats_in_this_worktree_text();

    if (blocked === 'main')
        return m.desktop_workspace_the_repository_s_own_working_tree_which_git_does_not_remove_text();

    return undefined;
}

/** What the branch of a worktree being removed may be deleted with it: its name, whether the box starts ticked, and what is known of its work. */
export interface BranchChoice {
    name: string;
    /** Ticked from the start only for a branch whose work is in the base; a branch that is not, or whose standing is unknown, is the person's to tick. */
    selected: boolean;
    /**
     * `merged`: the work is in the base. `unmerged`: it is not, so it is lost with the branch. `unknown`: no base to compare with. `base`: the branch is the base itself (or its local
     * copy), whose work is "in the base" by being it, so nothing shows another branch keeps it.
     */
    standing: 'merged' | 'unmerged' | 'unknown' | 'base';
}

/** Whether a branch is the base the worktree is compared with, or the local branch of the same name as a remote's (`main` for `origin/main`). */
const isBaseBranch = (branch: string, base: string | undefined) =>
    base !== undefined && (branch === base || branch === base.slice(base.indexOf('/') + 1));

function branchChoice(name: string, merged: boolean | undefined, base: string | undefined): BranchChoice {
    if (merged === undefined) return { name, selected: false, standing: 'unknown' };

    if (!merged) return { name, selected: false, standing: 'unmerged' };

    return isBaseBranch(name, base)
        ? { name, selected: false, standing: 'base' }
        : { name, selected: true, standing: 'merged' };
}

/**
 * What the confirmation of a removal asks and says, from the worktree as the list read it. `record`: the folder is gone from the disk, so only git's record of the worktree
 * goes. `discard`: something in the tree is not committed (a new file, an initialised submodule), which only a red confirmation removes (`discard: true`). `plain`: nothing is
 * lost with the folder but what git ignores. `changes` counts git's status entries, an untracked folder as one, so the warning counts changes and not files.
 */
export interface RemovalPlan {
    kind: 'record' | 'discard' | 'plain';
    title: string;
    confirmLabel: string;
    /** What goes, a phrase for each line. */
    notes: string[];
    /** Absent on a detached HEAD: there is no branch to delete. */
    branch?: BranchChoice;
    /** A detached HEAD whose commits are not in the base, and so may be in no branch: they can be lost with the worktree. */
    stranded: boolean;
}

/** What removing this worktree asks and says. The folder's own checkout has no removal, so it never gets here. */
export function removalPlan({
    branch,
    base,
    merged,
    missing,
    changes,
    submodules,
}: Pick<WorktreeInfo, 'branch' | 'base' | 'merged' | 'missing' | 'changes' | 'submodules'>): RemovalPlan {
    const choice = branch === undefined ? undefined : branchChoice(branch, merged, base);
    const common = { ...(choice && { branch: choice }), stranded: branch === undefined && merged === false };

    if (missing) {
        return {
            ...common,
            kind: 'record',
            get title() {
                return m.desktop_workspace_remove_record_text();
            },
            get confirmLabel() {
                return m.desktop_workspace_remove_record();
            },
            get notes() {
                return [m.desktop_worktree_forget_missing()];
            },
        };
    }

    return {
        ...common,
        kind: changes > 0 || submodules ? 'discard' : 'plain',
        get title() {
            return m.desktop_workspace_remove_worktree_text();
        },
        get confirmLabel() {
            return m.desktop_worktree_remove_action();
        },
        get notes() {
            const notes: string[] = [];
            if (changes > 0) notes.push(m.desktop_worktree_changes_lost({ count: changes }));
            if (submodules) notes.push(m.desktop_worktree_remove_submodules());
            return notes.length ? notes : [m.desktop_worktree_remove_folder()];
        },
    };
}

const BRANCH_WARNINGS: Record<BranchChoice['standing'], string | undefined> = {
    merged: undefined,
    get unmerged() {
        return m.desktop_worktree_branch_unmerged();
    },
    get unknown() {
        return m.desktop_worktree_branch_unknown();
    },
    get base() {
        return m.desktop_worktree_branch_base();
    },
};

/** What a branch that may be lost says beside its box, or `undefined` when its work is in the base. */
export function branchWarning({ standing }: BranchChoice): string | undefined {
    return BRANCH_WARNINGS[standing];
}

/** What a detached HEAD whose commits are not in the base says: git may know no branch that keeps them once the worktree is gone. */
export const strandedWarning = () => m.desktop_worktree_stranded_warning();

/** What the person chose in a removal's confirmation besides removing. `branchTouched` and `chatsTouched` say they changed a switch themselves. */
export interface RemoveChoice {
    deleteBranch: boolean;
    disposition: 'archive' | 'delete';
    branchTouched?: boolean;
    chatsTouched?: boolean;
}

type RemovedWorktree = Pick<WorktreeInfo, 'branch' | 'base' | 'merged' | 'missing' | 'changes' | 'submodules'>;

/** Whether the branch switch starts on: only for a clean worktree still on disk whose branch's work is in the base. */
export function deleteBranchByDefault(worktree: RemovedWorktree): boolean {
    return (
        !worktree.missing && worktree.changes === 0 && !worktree.submodules && !!removalPlan(worktree).branch?.selected
    );
}

/** The chats a removal takes with it, as counted: their ids and how many of them are threads in other places. */
export interface RemovedChats {
    ids: ReadonlySet<string>;
    outside: number;
}

/** What the confirmation showed before Git was read again: the row of the list, or only the branch name it showed, and the chats counted from the store. */
export interface RemovalPreview {
    worktree?: WorktreeInfo;
    label?: string;
    chats?: RemovedChats;
}

/** What changed between the preview and the worktree read now: the branch or its work, or the chats a removal takes. */
export interface RemovalDrift {
    branch: boolean;
    chats: boolean;
}

/** Compares the preview the person saw with the worktree and chats read now. Nothing previewed is nothing changed. */
export function removalDrift(preview: RemovalPreview, worktree: WorktreeInfo, chats: RemovedChats): RemovalDrift {
    const shown = preview.worktree;
    const identity = !!shown && (shown.path !== worktree.path || shown.workspaceId !== worktree.workspaceId);
    const branch = shown
        ? identity ||
          shown.headOid !== worktree.headOid ||
          shown.branch !== worktree.branch ||
          shown.head !== worktree.head ||
          shown.base !== worktree.base ||
          shown.merged !== worktree.merged ||
          shown.missing !== worktree.missing ||
          shown.changes !== worktree.changes ||
          shown.submodules !== worktree.submodules
        : preview.label !== undefined && preview.label !== worktree.branch;
    const before = preview.chats;
    const chatsChanged =
        identity ||
        (!!before &&
            (before.outside !== chats.outside ||
                before.ids.size !== chats.ids.size ||
                [...before.ids].some(id => !chats.ids.has(id))));

    return { branch, chats: chatsChanged };
}

/**
 * The choice once the worktree is read again. An untouched branch switch follows the worktree read now. A change the person did not see turns off what they chose:
 * the branch switch when the branch changed, and both switches when anything changed after they touched one.
 */
export function reconcileChoice(choice: RemoveChoice, worktree: RemovedWorktree, drift: RemovalDrift): RemoveChoice {
    if ((drift.branch || drift.chats) && (choice.branchTouched || choice.chatsTouched))
        return { ...choice, deleteBranch: false, disposition: 'archive' };

    if (!choice.branchTouched) return { ...choice, deleteBranch: deleteBranchByDefault(worktree) };

    return drift.branch ? { ...choice, deleteBranch: false } : choice;
}

/** What a confirmed removal still needs to hold when it is sent, beyond what the daemon checks itself. */
export interface ConfirmedRemoval {
    deleteBranch: boolean;
    discard: boolean;
    /** The confirmation counted no linked chat, so it asked nothing about chats. */
    noChats: boolean;
}

/**
 * Why a confirmed removal must not be sent now that the worktree reads as `current`, or `undefined` when it may. The branch switch authorises deleting the branch that was
 * shown, not a different checkout or new commits; the red confirmation discards the changes that were counted, not new ones; a confirmation that named no chat archives none.
 */
export function confirmedRemovalDrift(
    shown: WorktreeInfo,
    current: WorktreeInfo,
    linkedNow: number,
    { deleteBranch, discard, noChats }: ConfirmedRemoval
): string | undefined {
    if (shown.path !== current.path || shown.workspaceId !== current.workspaceId)
        return m.desktop_workspace_the_worktree_changed_try_again_text();

    if (noChats && linkedNow > 0) return m.desktop_workspace_the_chats_linked_to_this_worktree_changed_try_again_text();

    if (
        deleteBranch &&
        (current.branch !== shown.branch ||
            current.head !== shown.head ||
            current.headOid !== shown.headOid ||
            current.base !== shown.base ||
            current.merged !== shown.merged)
    )
        return m.desktop_workspace_the_branch_changed_try_again_text();

    if (
        discard &&
        (current.changes !== shown.changes ||
            current.submodules !== shown.submodules ||
            current.branch !== shown.branch ||
            current.head !== shown.head ||
            current.headOid !== shown.headOid)
    )
        return m.desktop_workspace_the_local_changes_in_this_worktree_changed_try_again_text();

    return undefined;
}

function worktreeBucket(worktree: WorktreeInfo): number {
    if (worktree.main) return 0;
    if (worktree.missing) return 3;
    return worktree.chats.some(chat => !chat.archived) ? 1 : 2;
}

function unusedSubBucket(worktree: WorktreeInfo): number {
    return worktree.managed || worktree.chats.length > 0 || worktree.blocked === 'main' ? 0 : 1;
}

/**
 * Orders a folder's worktrees for Settings: main checkout first, active-chat worktrees next, then unused worktrees,
 * and missing ones last. Within each bucket, keeps the saved sidebar order; for unordered unused worktrees,
 * keeps Clowdy/protected worktrees ahead of external ones with daemon/Git order as fallback.
 */
export function orderWorktreeRows(
    folderId: FolderId,
    worktrees: readonly WorktreeInfo[],
    worktreeOrder: readonly string[],
    aliasesByWorkspaceId?: ReadonlyMap<string, readonly string[]>
): WorktreeInfo[] {
    const rank = new Map(worktreeOrder.map((key, index) => [key, index]));
    const rankOf = (worktree: WorktreeInfo) => {
        const keys = [
            worktreeKey(folderId, worktree.path),
            ...(worktree.workspaceId ? (aliasesByWorkspaceId?.get(worktree.workspaceId) ?? []) : []),
        ];
        return Math.min(...keys.map(key => rank.get(key) ?? Infinity));
    };

    return worktrees
        .map(worktree => ({
            worktree,
            bucket: worktreeBucket(worktree),
            rank: rankOf(worktree),
            subBucket: unusedSubBucket(worktree),
        }))
        .sort((a, b) => a.bucket - b.bucket || (a.rank === b.rank ? 0 : a.rank - b.rank) || a.subBucket - b.subBucket)
        .map(({ worktree }) => worktree);
}

/** The folder groups still in the project, including folders that are not repositories. */
export function repositoryGroups(
    groups: readonly FolderWorktrees[],
    folders: readonly ProjectFolder[]
): { group: FolderWorktrees; folder: ProjectFolder }[] {
    return groups.flatMap(group => {
        const folder = folders.find(candidate => candidate.id === group.folderId);

        return folder ? [{ group, folder }] : [];
    });
}
