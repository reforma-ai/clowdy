import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, readlink, rm, rmdir } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { isTerminalRunStatus } from '@clowdy/protocol';

import { type ActorContext, getChatOwner, isOwnerVisible, isWorkspaceVisible } from '../actor';
import { getChat, listChatDescendants, runsOfChat } from '../db/chats';
import { getProject, listProjects } from '../db/projects';
import { getRunWork, listActiveRuns } from '../db/runs';
import {
    chatsOfWorkspace,
    deleteWorkspace,
    getWorkspace,
    listWorkspacesOfProject,
    updateWorkspace,
} from '../db/workspaces';
import { conflict, invalid } from '../errors';
import { isBelow } from '../fs/paths';
import {
    baseOf,
    commitOf,
    countChanges,
    hasCheckedOutSubmodules,
    isMerged,
    isOnDisk,
    parseWorktrees,
    workingTreeRoot,
} from '../git/state';
import { readWorktreeBase, resolveWorktreeBase } from '../git/worktreeBase';
import { archiveStoppedChats, deleteChat, parentChain, requireChat, stoppedSubtree } from './chats';
import { gitRead } from './git';
import { setTreeAside } from './removedTrees';
import {
    assertChatAvailable,
    assertWorkspaceAvailable,
    exclusive,
    isStandaloneWorktree,
    mustGit,
    pathKey,
    placeOf,
    reserveRemoval,
    samePlace,
    WorkspaceError,
} from './workspaces';
import { otherWorkspaceChatUse } from './worktreeOwnership';

import type { Stats } from 'node:fs';
import type { Chat, ChatWorkspaceRemoval, Project, ProjectFolder } from '@clowdy/protocol';
import type { AttachmentsService } from '../attachments/service';
import type { Config } from '../config';
import type { WorkspaceRecord } from '../db/workspaces';
import type { ListedWorktree } from '../git/state';
import type { Store } from '../store';

/** Removing a big tree (`node_modules`, build output) may take minutes; this only ends a removal that has hung. */
const REMOVE_TIMEOUT_MS = 5 * 60_000;

/** Deleting a branch is one ref. */
const BRANCH_TIMEOUT_MS = 60_000;

/** The worktree may be removed, with what the removal needs to know. */
interface Removable {
    removable: true;
    /** The row Clowdy keeps of the worktree; none for one no chat has worked in and the new-chat page never opened. */
    record?: WorkspaceRecord;
    /** The folder of the project the worktree is a checkout of: git runs there, and it is never what is removed. */
    folder: string;
    /** The worktree's path as it was asked for: the row's, or the one the person named. */
    path: string;
    /** The worktree's path as git writes it, which `worktree remove` is given. */
    listedPath: string;
    /** Git lists it but its folder is gone from the disk: there are no files to delete, and git forgets that one record. */
    missing: boolean;
    /** Something in the tree is changed and the person agreed to throw it away: `worktree remove` is given `--force`. */
    force: boolean;
    /** The branch that goes with the worktree, and the commit it is at; none when the branch stays, the worktree has none, or the repository no longer names it. */
    branch?: { name: string; commit: string };
    /** Base checked at the start of a tidy operation. */
    tidyBase?: { name: string; recorded?: string; projectId: string; folder: ProjectFolder };
    expectedBranch?: { name: string; commit: string };
}

/** The worktree may not be removed, and why in the words the person reads (the reason of the `conflict` that refuses a removal). */
interface Refused {
    removable: false;
    reason: string;
    record?: WorkspaceRecord;
}

type Verdict = Removable | Refused;

const refused = (reason: string, record?: WorkspaceRecord): Refused => ({
    removable: false,
    reason,
    ...(record && { record }),
});

/** The worktree a removal is asked for, and who may work in it. */
interface Target {
    /** The folder of the project the worktree is a checkout of: git runs there. */
    folder: string;
    /** The paths of the project's other folders: a worktree that is one of them is a place the project works in, and is never removed. */
    siblings: readonly string[];
    /** Where the worktree is: its row's path, or the one the person named. */
    path: string;
    record?: WorkspaceRecord;
    /** The chats that may work in it because they go with the removal (the chat being deleted and the threads below it). Any other unarchived chat refuses it. */
    allowed: ReadonlySet<string>;
}

/** What the removal may do, which the chat delete and the removal by path choose differently. */
interface Choices {
    /** A worktree git lists whose folder is gone is not a refusal: git forgets its record, and there are no files to delete. */
    allowMissing: boolean;
    /** Something changed in the tree (a new file, an initialised submodule) is thrown away with it, as `--force` does; without it any such change is a refusal. */
    discard: boolean;
    /** The branch that goes with the worktree, from what git lists of it: the row's own for a chat's delete, the one checked out for a removal by path. Absent when the branch stays. */
    branch?: (listed: ListedWorktree) => string | undefined;
}

/** The unarchived chat outside the ones that go with the removal that works in the worktree, in the words that refuse it; nothing when there is none. Reads the database only. */
function busyChat(store: Store, target: Pick<Target, 'record' | 'allowed'>): string | undefined {
    const other =
        target.record &&
        chatsOfWorkspace(store.db, target.record.id)
            .filter(id => !target.allowed.has(id))
            .map(id => getChat(store.db, id))
            .find(chat => chat && (chat.archivedAt === undefined || target.allowed.size > 0));

    return other === undefined
        ? undefined
        : `The chat "${other.title}" works in this worktree${target.allowed.size > 0 ? ' too' : ''}`;
}

/**
 * What is in the tree that `git worktree remove` would refuse without `--force`, in the words that refuse it; nothing when the tree is clean. Anything uncommitted counts, a new
 * file included (`git status --porcelain --untracked-files=normal --ignore-submodules=none`, which does not report what `.gitignore` hides: build output and `.env` files go with
 * the tree, as `git worktree remove` takes them), and so does an initialised submodule (uninitialised ones are listed with a `-`). A status that fails or does not answer in time
 * counts as a change, and git not saying whether there are submodules is no answer either: the removal never takes a tree for clean on a guess.
 */
async function unsaved(path: string): Promise<string | undefined> {
    const changes = await countChanges(path);

    if (changes === undefined) {
        return "Couldn't tell what is changed in the worktree";
    }

    if (changes > 0) {
        return 'The worktree has changes that are not committed';
    }

    const submodules = await hasCheckedOutSubmodules(path);

    if (submodules === undefined) {
        return "Couldn't tell whether the worktree has submodules";
    }

    return submodules ? 'The worktree has submodules checked out' : undefined;
}

/**
 * Whether a worktree may be removed, and what in it says no. The rules both removals share, each checked against what is on the disk and in git now, never against what a row
 * remembers: no unarchived chat outside `target.allowed` works in it; the folder is on the disk, and git lists the worktree (with `allowMissing`, a prunable one
 * too, whose folder is gone) and it is not the folder's own checkout, another folder of the project, the repository's primary working tree (git never removes it) or locked, and no
 * other worktree or folder of the project is inside it (it would go with it, unasked); the branch that goes with it is not checked out in another worktree (`branch -D` would fail
 * after the tree was gone); and nothing in the tree is changed, a new file and an initialised submodule included, unless `discard` says it may be thrown away (`force` in the
 * answer). The branch that goes with it is the one `choices.branch` names when the repository still has it. The chat delete's own rules (Clowdy made it, its work is in the base)
 * are `checkRemoval`'s, on top of this.
 *
 * The reads are asynchronous and bounded, so a slow disk does not hold the daemon up; nothing is changed.
 */
async function checkWorkspaceRemoval(store: Store, target: Target, choices: Choices): Promise<Verdict> {
    const { folder, path, record } = target;
    const no = (reason: string) => refused(reason, record);
    const busy = busyChat(store, target);

    if (busy !== undefined) {
        return no(busy);
    }

    if (!(await isOnDisk(folder))) {
        return no('The folder of this worktree is gone');
    }

    const there = await isOnDisk(path);

    if (!there && !choices.allowMissing) {
        return no('The worktree is gone from the disk');
    }

    const listed = await gitRead(folder, ['worktree', 'list', '--porcelain']);

    if (!listed.ok) {
        return no("Couldn't read the list of worktrees from git");
    }

    const all = parseWorktrees(listed.stdout);
    const entries = all.filter(candidate => !candidate.bare);
    const entry = entries.find(candidate => samePlace(candidate.path, path));

    if (!entry || (entry.prunable && !choices.allowMissing)) {
        return no('Git does not list it as a worktree of the folder');
    }

    if (samePlace(entry.path, folder)) {
        return no("That is the folder's own checkout");
    }

    if (target.siblings.some(sibling => samePlace(entry.path, sibling))) {
        return no('That is another folder of the space');
    }

    // The first entry git prints is the repository's primary working tree, which the folder is when it is not a linked worktree.
    if (entry === all[0]) {
        return no("That is the repository's main working tree");
    }

    if (entry.locked !== undefined) {
        return no('The worktree is locked');
    }

    const missing = entry.prunable || !there;

    if (!choices.allowMissing && (missing || !(await isOnDisk(join(path, '.git'))))) {
        return no('The worktree is gone from the disk');
    }

    // Another worktree inside this one (Claude Code makes them under `.claude/worktrees`) is deleted with it when `.gitignore` hides it from the status, with its uncommitted work and
    // past its chats and its lock: the checks here are of this worktree alone, so the inner one has to go first.
    const inside = [
        ...entries.filter(candidate => candidate !== entry).map(candidate => candidate.path),
        ...target.siblings,
    ];

    if (!missing && inside.some(inner => isBelow(placeOf(entry.path), placeOf(inner)))) {
        return no('Another worktree or a folder of the space is inside this one');
    }

    const name = choices.branch?.(entry);

    if (name !== undefined && entries.some(candidate => candidate !== entry && candidate.branch === name)) {
        return no(`The branch ${name} is checked out in another worktree`);
    }

    const changed = missing ? undefined : await unsaved(path);

    if (changed !== undefined && !choices.discard) {
        return no(changed);
    }

    const commit = name === undefined ? null : await commitOf(folder, `refs/heads/${name}`);

    if (commit === undefined) {
        return no("Couldn't read the branch from git");
    }

    return {
        removable: true,
        ...(record && { record }),
        folder,
        path,
        listedPath: entry.path,
        missing,
        force: changed !== undefined,
        ...(name !== undefined && commit !== null && { branch: { name, commit } }),
    };
}

/**
 * Whether the chat's worktree may be removed together with the chat, and what in it says no: the rules of `checkWorkspaceRemoval` with none of them waived (a worktree that is gone,
 * a change, a submodule are refusals), and on top of them:
 *
 * - the chat has a worktree and Clowdy made it (`managed`): one that was found is never removed by a delete;
 * - no other unarchived chat outside the chat and the threads below it works in it;
 * - what it has checked out and the row's branch are ancestors of the base it was made from, as that base was last fetched (`refs/heads/<base>`, then `refs/remotes/<base>`, no
 *   network): the work is merged, or there is none. A base that was merged on the remote and not fetched yet, or a squash merge, is not recognised.
 */
async function checkRemoval(store: Store, chat: Chat): Promise<Verdict> {
    const record = chat.workspace && getWorkspace(store.db, chat.workspace.id);

    if (!record) {
        return refused('This chat has no worktree');
    }

    if (!record.managed) {
        return refused('Clowdy did not make this worktree', record);
    }

    if (isStandaloneWorktree(record)) {
        return refused('This worktree was created separately from the chat', record);
    }

    const project = getProject(store.db, record.projectId);
    const folder = project?.folders.find(candidate => candidate.id === record.folderId)?.path;

    if (folder === undefined) {
        return refused('The folder of this worktree is gone', record);
    }

    const below = new Set([chat.id, ...listChatDescendants(store.db, chat.id).map(entry => entry.chat.id)]);
    const siblings = otherProjectFolders(store, record.projectId, record.folderId);
    if (otherWorkspaceChatUse(store, record.path, record.id) || activeRunInWorktree(store, record.path)) {
        return refused('Another workspace or run is using this worktree', record);
    }
    const verdict = await checkWorkspaceRemoval(
        store,
        { folder, siblings, path: record.path, record, allowed: below },
        { allowMissing: false, discard: false, branch: () => record.branch }
    );

    if (!verdict.removable) {
        return verdict;
    }

    if (record.base === undefined) {
        return refused('The worktree has no base branch to compare its work with', record);
    }

    const base =
        (await commitOf(folder, `refs/heads/${record.base}`)) ??
        (await commitOf(folder, `refs/remotes/${record.base}`));

    if (!base) {
        return refused(`The base ${record.base} is not a branch of the repository`, record);
    }

    // The commit the tree is on counts as well as the branch it was made with: an agent may have moved the tree to another branch or to a detached HEAD, whose commits
    // would be left with nothing to find them by.
    if (!(await isMerged(record.path, 'HEAD', base))) {
        return refused(`The worktree has commits that are not in ${record.base}`, record);
    }

    if (verdict.branch && !(await isMerged(folder, verdict.branch.commit, base))) {
        return refused(`The branch ${verdict.branch.name} has commits that are not in ${record.base}`, record);
    }

    return verdict;
}

/** What `GET /v1/chats/:id/workspace` answers: whether the chat's worktree may go with the chat (`checkRemoval`), and the worktree's path and branch when the chat has one. */
export async function workspaceRemoval(store: Store, chatId: string): Promise<ChatWorkspaceRemoval> {
    const verdict = await checkRemoval(store, requireChat(store, chatId));
    const record = verdict.record;

    return {
        removable: verdict.removable,
        ...(record && { path: record.path, ...(record.branch !== undefined && { branch: record.branch }) }),
    };
}

/**
 * Removes the folders a worktree leaves empty (`<project>/<chat>`), up to but not including the workspaces folder, and no folder that holds anything: `rmdir` refuses those. The
 * path is the one git listed, the real place, so the workspaces folder is compared by its real place too: one written through a link (`/var` for `/private/var`) is the same folder.
 */
async function pruneEmptyParents(root: string, path: string): Promise<void> {
    const place = placeOf(root);

    for (let dir = dirname(path); isBelow(place, dir); dir = dirname(dir)) {
        try {
            await rmdir(dir);
        } catch {
            return;
        }
    }
}

/** The workspaces whose removal is running or waiting, with how many (two removals of one worktree may overlap): the driver's `Prepare workspace` step waits for them. */
const removing = new WeakMap<Store, Map<string, number>>();

/**
 * Whether the worktree is being removed, with a chat (`removeChatWorkspace`) or by its path (`removeWorktree`). A turn that starts meanwhile goes through the same `exclusive` line
 * as the removal before it opens its session (`RunDriver.prepareWorkspace`), so it does not start inside a tree that is being deleted: it waits, finds the tree gone and makes it
 * again (or fails, for a worktree Clowdy did not make).
 */
export function isBeingRemoved(store: Store, workspaceId: string): boolean {
    return (removing.get(store)?.get(workspaceId) ?? 0) > 0;
}

function markRemoving(store: Store, workspaceId: string, on: boolean): void {
    const counts = removing.get(store) ?? new Map<string, number>();
    const next = (counts.get(workspaceId) ?? 0) + (on ? 1 : -1);

    removing.set(store, counts);

    if (next > 0) {
        counts.set(workspaceId, next);
    } else {
        counts.delete(workspaceId);
    }
}

/**
 * Finishes partial removal when possible; otherwise says what Git failed with and what it left. Git deletes its own record of the worktree before it deletes the files, so a failure part way (a file an
 * editor or a virus scanner holds open, say) leaves the folder with a `.git` file that points nowhere and no worktree in `git worktree list`. A row that chats still use is then
 * marked not `ready`, so the chat's next turn runs `Prepare workspace`, which refuses a folder that is no worktree and says so, instead of the agent starting in a dead tree; once the
 * folder is deleted by hand the turn makes the worktree again from the branch. The chat stays. A row that no chat uses (a removal by path) has nothing left to be a record of, and goes.
 */
async function failedRemoval(store: Store, verdict: Removable, reason: string, original?: Stats): Promise<void> {
    const { record, folder, path } = verdict;
    const listed = await gitRead(folder, ['worktree', 'list', '--porcelain']);
    const forgotten =
        listed.ok && !parseWorktrees(listed.stdout).some(entry => !entry.bare && samePlace(entry.path, path));

    if (forgotten && original?.isDirectory()) {
        // Only finish deleting the same directory Git was authorized to remove.
        // Never remove a replacement, a symlink, or a newly registered nested worktree.
        const remaining = await lstat(verdict.listedPath).catch(() => undefined);
        const nested = parseWorktrees(listed.stdout).some(entry =>
            isBelow(placeOf(verdict.listedPath), placeOf(entry.path), { allowSelf: true })
        );

        if (remaining?.isDirectory() && remaining.dev === original.dev && remaining.ino === original.ino && !nested) {
            try {
                await rm(verdict.listedPath, { recursive: true, force: true, maxRetries: 3 });
                return;
            } catch {
                // Preserve the branch and chats when even the fallback cannot finish.
            }
        }
    }

    if (forgotten) {
        try {
            await lstat(verdict.listedPath);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        }
    }

    if (forgotten && (await isOnDisk(path))) {
        if (record) {
            store.tx(() => {
                const chats = chatsOfWorkspace(store.db, record.id);

                if (chats.length === 0) {
                    deleteWorkspace(store.db, record.id);

                    return;
                }

                updateWorkspace(store.db, record.id, { ready: false });

                for (const chatId of chats) {
                    const chat = getChat(store.db, chatId);

                    if (chat) {
                        store.emit(chat.projectId, { type: 'chat.upserted', chat });
                    }
                }
            });
        }

        throw conflict(
            `${reason}. Git no longer lists ${path}, so what is left of the folder has to be deleted by hand.`
        );
    }

    throw conflict(reason);
}

/**
 * Removes a worktree the checks said may go: the tree, then (`afterTree`) whatever the caller drops with it, then the folders it leaves empty, and the branch last. The worktree
 * goes first and a failure of it leaves the branch alone; a failure of the branch says the worktree was removed. `--force` only when the verdict says something is changed and the
 * person agreed (`force`): otherwise a tree that changed since the check is still refused, by git itself or by the check `setTreeAside` makes once the tree is moved. The files are
 * deleted after the answer (`removedTrees.ts`). A worktree whose folder is gone has git forget that one record
 * (`git worktree remove <path>`; `git worktree prune` would forget every stale record of the repository, which are not ours to touch).
 */
async function removeWorktreeAndBranch(
    store: Store,
    config: Pick<Config, 'workspacesDir'>,
    verdict: Removable,
    afterTree?: () => void,
    beforeTree?: () => void | (() => void) | Promise<void | (() => void)>,
    beforeBranch?: () => void,
    afterBranch?: () => void
): Promise<void> {
    const step = { log: () => undefined };

    const original = await lstat(verdict.listedPath).catch(() => undefined);

    const validateTreeRemoval = await beforeTree?.();
    if (typeof validateTreeRemoval === 'function') validateTreeRemoval();

    // Nearly always the tree is moved away and its files are deleted later. One that cannot be moved, or whose folder is gone, is removed by git itself.
    if (verdict.missing || !(await setTreeAside(store, config, verdict))) {
        try {
            // `core.longpaths` as the checkout has it: a deep `node_modules` made by the setup is still removable on Windows.
            await mustGit(
                verdict.folder,
                [
                    '-c',
                    'core.longpaths=true',
                    'worktree',
                    'remove',
                    ...(verdict.force ? ['--force'] : []),
                    verdict.listedPath,
                ],
                step,
                REMOVE_TIMEOUT_MS,
                'remove the worktree'
            );
        } catch (error) {
            if (error instanceof WorkspaceError) {
                await failedRemoval(store, verdict, error.message, original);
            } else {
                throw error;
            }
        }
    }

    afterTree?.();
    await pruneEmptyParents(config.workspacesDir, verdict.listedPath);

    // The tree is gone and the branch is still named by the repository: a chat that stays after this has the branch it can make the worktree from again.
    if (verdict.branch) {
        if (verdict.tidyBase) {
            const guard = verdict.tidyBase;
            let base: Awaited<ReturnType<typeof resolveWorktreeBase>>;
            try {
                const folder = getProject(store.db, guard.projectId)?.folders.find(item => item.id === guard.folder.id);
                if (folder && folder.path === guard.folder.path) {
                    base = await resolveWorktreeBase(
                        guard.recorded,
                        () => baseOf(folder),
                        name => readWorktreeBase(folder.path, name)
                    );
                }
            } catch {
                // A read failure leaves the branch in place.
            }
            const current = await commitOf(verdict.folder, `refs/heads/${verdict.branch.name}`);
            if (
                !base ||
                base.name !== guard.name ||
                current !== verdict.branch.commit ||
                !(await isMerged(verdict.folder, current, base.commit))
            ) {
                throw conflict('The worktree was removed, but the branch or base changed. The branch was kept');
            }
        }
        try {
            if (verdict.expectedBranch) {
                // External Git processes do not take our lock. Check occupancy immediately before the
                // atomic ref deletion; a concurrent checkout can still race the occupancy read.
                const listed = await gitRead(verdict.folder, ['worktree', 'list', '--porcelain', '-z']);
                if (!listed.ok || parseWorktrees(listed.stdout).some(row => row.branch === verdict.branch!.name)) {
                    throw conflict('The worktree was removed, but the branch may be checked out. The branch was kept');
                }
                const symbolic = await gitRead(verdict.folder, [
                    'symbolic-ref',
                    '-q',
                    `refs/heads/${verdict.branch.name}`,
                ]);
                if (symbolic.ok || symbolic.reason === 'unavailable') {
                    throw conflict(
                        'The worktree was removed, but the branch could not be verified. The branch was kept'
                    );
                }
                beforeBranch?.();
                const deleted = await gitRead(verdict.folder, [
                    'update-ref',
                    '--no-deref',
                    '-d',
                    `refs/heads/${verdict.branch.name}`,
                    verdict.expectedBranch.commit,
                ]);
                if (!deleted.ok)
                    throw conflict(
                        beforeBranch
                            ? 'The worktree was removed, but the branch deletion could not be confirmed'
                            : 'The worktree was removed, but the branch changed. The branch was kept'
                    );
                afterBranch?.();
                return;
            }
            beforeBranch?.();
            await mustGit(
                verdict.folder,
                ['branch', '-D', '--', verdict.branch.name],
                step,
                BRANCH_TIMEOUT_MS,
                'delete the branch'
            );
            afterBranch?.();
        } catch (error) {
            throw error instanceof WorkspaceError ? conflict(`The worktree was removed. ${error.message}`) : error;
        }
    }
}

/**
 * Removes the chat's worktree and its branch, the first half of a delete that asks for it (`chat.delete` with `removeWorkspace`): the caller deletes the chat only when this
 * has returned. Refuses with a `conflict` that says why when any condition of `checkRemoval` fails now, and when the chat or a thread below it still works (the worktree
 * would be gone from under a delete that then fails). Nothing is forced: `git worktree remove` is run without `--force`, so git itself still says no to a tree that
 * changed since the check, and the branch is deleted with `branch -D` only after the check that it is contained in the base. The worktree goes first, the branch after it,
 * and a failure of the first leaves the second alone.
 *
 * It runs on the same `exclusive` line as the turn's own `Prepare workspace` for the path, and a turn that starts while it runs waits there (`isBeingRemoved`): the stopped
 * check is made once more on the line, right before git is run, so a turn that came while the removal waited its turn refuses it. The path and affected chat IDs are then
 * reserved for the Git mutation so a turn or attachment cannot start in a worktree that is being deleted.
 */
export async function removeChatWorkspace(
    store: Store,
    config: Pick<Config, 'workspacesDir'>,
    chatId: string
): Promise<void> {
    const chat = requireChat(store, chatId);

    for (const each of stoppedSubtree(store, chat)) assertChatAvailable(store, each.id);

    const record = chat.workspace && getWorkspace(store.db, chat.workspace.id);

    if (!record) {
        throw conflict('This chat has no worktree to remove');
    }

    markRemoving(store, record.id, true);

    try {
        await exclusive(store, pathKey(record.path), undefined, async () => {
            const verdict = await checkRemoval(store, requireChat(store, chatId));

            if (!verdict.removable) {
                throw conflict(verdict.reason);
            }

            const stopped = stoppedSubtree(store, requireChat(store, chatId));
            const allowed = new Set(stopped.map(each => each.id));
            const busy = busyChat(store, { record, allowed });
            if (busy !== undefined) throw conflict(busy);
            if (otherWorkspaceChatUse(store, record.path, record.id)) {
                throw conflict('Another space or folder has chats in this worktree');
            }
            if (
                otherProjectFolders(store, record.projectId, record.folderId).some(
                    path => samePlace(path, record.path) || isBelow(placeOf(record.path), placeOf(path))
                )
            ) {
                throw conflict('The space folders changed. Try again');
            }
            if (activeRunInWorktree(store, record.path)) {
                throw conflict('A run is still working in this worktree');
            }
            store.assertIdleSessionsStopped({ chatIds: allowed, path: record.path });
            const release = reserveRemoval(store, chat.projectId, record.path, allowed);
            try {
                await removeWorktreeAndBranch(store, config, verdict);
            } finally {
                release();
            }
        });
    } finally {
        markRemoving(store, record.id, false);
    }
}

/** A linked thread is a root only if none of its ancestors is linked: disposition cascades exactly once. */
function linkedRoots(store: Store, record: WorkspaceRecord | undefined): Chat[] {
    const linked = record ? chatsOfWorkspace(store.db, record.id).map(id => requireChat(store, id)) : [];
    const ids = new Set(linked.map(chat => chat.id));
    return linked.filter(chat => !parentChain(store, chat).some(parent => ids.has(parent.id)));
}

function affectedChats(store: Store, record: WorkspaceRecord | undefined): { roots: Chat[]; ids: Set<string> } {
    const roots = linkedRoots(store, record);
    return {
        roots,
        ids: new Set(
            roots.flatMap(root => [root.id, ...listChatDescendants(store.db, root.id).map(entry => entry.chat.id)])
        ),
    };
}

/** Native closure used to confirm every chat a disposition will cascade to, including descendants on another place. */
export function worktreeRemovalSnapshot(store: Store, projectId: string, workspaceId: string) {
    const record = getWorkspace(store.db, workspaceId);
    if (!record || record.projectId !== projectId) throw conflict('The worktree binding changed');
    return {
        projectId,
        workspaceId,
        folderId: record.folderId,
        path: record.path,
        localChatIds: [...affectedChats(store, record).ids].sort(),
        folderPath: getProject(store.db, projectId)?.folders.find(folder => folder.id === record.folderId)?.path,
        workspace: record,
        participantRecords: [...affectedChats(store, record).ids].sort().map(id => {
            const chat = requireChat(store, id);
            return {
                id: chat.id,
                projectId: chat.projectId,
                parentChatId: chat.parentChatId,
                folderId: chat.folderId,
                workspace: chat.workspace,
            };
        }),
    };
}

export type WorktreeRemovalSnapshot = ReturnType<typeof worktreeRemovalSnapshot>;

/** Raw content confirmation, including ignored files and link targets; never runs filters or follows a link. */
export async function worktreeRemovalContentPin(path: string): Promise<string> {
    const hash = createHash('sha256');
    let bytes = 0;
    let entries = 0;
    const limitBytes = 128 * 1024 * 1024;
    const limitEntries = 25_000;
    const deadline = Date.now() + 15_000;
    const inspected: { path: string; stamp: string }[] = [];
    const stamp = (info: Awaited<ReturnType<typeof lstat>>) =>
        `${info.dev}:${info.ino}:${info.mode}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
    const visit = async (relative: string): Promise<void> => {
        if (++entries > limitEntries || Date.now() > deadline)
            throw conflict('The worktree is too large to confirm safely');
        const full = relative ? join(path, relative) : path;
        const before = await lstat(full);
        hash.update(JSON.stringify([relative, before.mode, before.dev, before.ino]));
        if (before.isSymbolicLink()) {
            if (!relative) throw conflict('The worktree root changed to a symbolic link');
            const target = await readlink(full, { encoding: 'buffer' });
            bytes += target.byteLength;
            if (bytes > limitBytes) throw conflict('The worktree is too large to confirm safely');
            hash.update(JSON.stringify(['link', target.byteLength]));
            hash.update(target);
        } else if (before.isDirectory()) {
            const names = (await readdir(full)).sort();
            hash.update(JSON.stringify(['directory', names]));
            for (const name of names) await visit(relative ? join(relative, name) : name);
            if (JSON.stringify((await readdir(full)).sort()) !== JSON.stringify(names))
                throw conflict('The worktree contents changed. Preview the removal again');
        } else if (before.isFile()) {
            if (bytes + before.size > limitBytes) throw conflict('The worktree is too large to confirm safely');
            const file = await open(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
            try {
                if (stamp(await file.stat()) !== stamp(before))
                    throw conflict('The worktree contents changed. Preview the removal again');
                hash.update(JSON.stringify(['file', before.size]));
                const buffer = Buffer.alloc(64 * 1024);
                let count = 0;
                while (true) {
                    const read = await file.read(buffer, 0, buffer.length, null);
                    if (!read.bytesRead) break;
                    count += read.bytesRead;
                    bytes += read.bytesRead;
                    if (bytes > limitBytes || Date.now() > deadline)
                        throw conflict('The worktree is too large to confirm safely');
                    hash.update(buffer.subarray(0, read.bytesRead));
                }
                if (count !== before.size || stamp(await file.stat()) !== stamp(before))
                    throw conflict('The worktree contents changed. Preview the removal again');
            } finally {
                await file.close();
            }
        } else throw conflict('The worktree contains a file type that cannot be confirmed safely');
        if (stamp(await lstat(full)) !== stamp(before))
            throw conflict('The worktree contents changed. Preview the removal again');
        inspected.push({ path: full, stamp: stamp(before) });
    };
    // Index content lives outside a linked worktree; include semantic staged state and HEAD as well as raw files.
    const index = await gitRead(path, ['ls-files', '--stage', '-z']);
    const head = await gitRead(path, ['rev-parse', '--verify', 'HEAD']);
    const branch = await gitRead(path, ['symbolic-ref', '--quiet', 'HEAD']);
    if (!index.ok || !head.ok || (!branch.ok && branch.reason === 'unavailable'))
        throw conflict('The worktree state could not be confirmed');
    hash.update(JSON.stringify([index.stdout, head.stdout, branch.ok ? branch.stdout : null]));
    await visit('');
    const afterIndex = await gitRead(path, ['ls-files', '--stage', '-z']);
    const afterHead = await gitRead(path, ['rev-parse', '--verify', 'HEAD']);
    const afterBranch = await gitRead(path, ['symbolic-ref', '--quiet', 'HEAD']);
    if (
        !afterIndex.ok ||
        !afterHead.ok ||
        afterIndex.stdout !== index.stdout ||
        afterHead.stdout !== head.stdout ||
        afterBranch.ok !== branch.ok ||
        (afterBranch.ok && (!branch.ok || afterBranch.stdout !== branch.stdout))
    )
        throw conflict('The worktree state changed. Preview the removal again');
    for (const entry of inspected) {
        if (Date.now() > deadline) throw conflict('The worktree is too large to confirm safely');
        if (stamp(await lstat(entry.path)) !== entry.stamp)
            throw conflict('The worktree contents changed. Preview the removal again');
    }
    return hash.digest('hex');
}

export interface NativeWorktreeRemovalOrigin {
    branch: string;
    commit: string;
    /** Exact configured effective push URL; a precondition, never a supplied destination. */
    url: string;
}

/** Credential-bearing HTTP addresses are not copied into confirmations or durable journals. */
export function worktreeRemovalOriginUrlSafe(value: string): boolean {
    try {
        const url = new URL(value);
        return !url.password && (!['http:', 'https:'].includes(url.protocol) || !url.username);
    } catch {
        // Native Git also accepts local paths and scp-style SSH addresses.
        return !/^[a-z][a-z0-9+.-]*:\/\//i.test(value);
    }
}

/** Read-only origin tracking/configuration pin. Authorization for a network write is separate. */
export async function worktreeRemovalOriginPin(
    path: string,
    branch: string
): Promise<NativeWorktreeRemovalOrigin | undefined> {
    const urls = await gitRead(path, ['remote', 'get-url', '--push', '--all', 'origin']);
    const commit = await commitOf(path, `refs/remotes/origin/${branch}`);
    const values = urls.ok ? urls.stdout.trim().split('\n').filter(Boolean) : [];
    if (
        values.length !== 1 ||
        !commit ||
        /[\r\n\0]/.test(values[0]!) ||
        values[0]!.length > 4096 ||
        !worktreeRemovalOriginUrlSafe(values[0]!)
    )
        return undefined;
    return { branch, commit, url: values[0]! };
}

/** Explicit clean removal keeps the branch and may dispose of the whole confirmed shared closure. */
export async function previewWorktreeRemoval(
    store: Store,
    projectId: string,
    workspaceId: string,
    extended = false,
    tidy = false
) {
    const snapshot = worktreeRemovalSnapshot(store, projectId, workspaceId);
    const record = getWorkspace(store.db, workspaceId)!;
    const project = getProject(store.db, projectId);
    if (!project || !snapshot.folderPath) throw conflict('The folder of this worktree is gone');
    assertWorkspaceAvailable(store, snapshot.path);
    const verdict = await checkWorkspaceRemoval(
        store,
        {
            folder: snapshot.folderPath,
            siblings: otherProjectFolders(store, projectId, snapshot.folderId),
            path: snapshot.path,
            record,
            allowed: new Set(snapshot.localChatIds),
        },
        { allowMissing: false, discard: extended }
    );
    if (!verdict.removable) return { snapshot, removable: false as const, reason: verdict.reason };
    try {
        if (tidy) {
            const folder = project.folders.find(candidate => candidate.id === snapshot.folderId)!;
            if (verdict.force) throw conflict('Tidy cannot discard changes');
            await checkTidy(verdict, folder, record);
        }
        if (otherWorkspaceChatUse(store, snapshot.path, workspaceId) || activeRunInWorktree(store, snapshot.path))
            throw conflict('Another workspace or run is using this worktree');
        for (const root of affectedChats(store, record).roots) stoppedSubtree(store, root);
        store.assertIdleSessionsStopped({ chatIds: new Set(snapshot.localChatIds), path: snapshot.path });
        if (JSON.stringify(worktreeRemovalSnapshot(store, projectId, workspaceId)) !== JSON.stringify(snapshot))
            throw conflict('The worktree binding or affected chats changed');
        assertWorkspaceAvailable(store, snapshot.path);
    } catch (error) {
        return {
            snapshot,
            removable: false as const,
            reason: error instanceof Error ? error.message : 'The worktree is unavailable',
        };
    }
    if (!extended) return { snapshot, removable: true as const };
    const contentPin = await worktreeRemovalContentPin(snapshot.path);
    const symbolic = await gitRead(snapshot.path, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    const name = symbolic.ok ? symbolic.stdout.trim() : undefined;
    const commit = name ? await commitOf(snapshot.folderPath, `refs/heads/${name}`) : undefined;
    const origin = name ? await worktreeRemovalOriginPin(snapshot.path, name) : undefined;
    if (JSON.stringify(worktreeRemovalSnapshot(store, projectId, workspaceId)) !== JSON.stringify(snapshot))
        throw conflict('The worktree binding or affected chats changed');
    assertWorkspaceAvailable(store, snapshot.path);
    return {
        snapshot,
        removable: true as const,
        confirmation: {
            dirty: verdict.force,
            contentPin,
            ...(name && commit && { branch: { name, commit } }),
            ...(origin && { origin }),
        },
    };
}

/** Shared synchronous disposition, atomic with the journal checkpoint when supplied. */
function disposeWorktreeChats(
    store: Store,
    record: WorkspaceRecord,
    affected: ReturnType<typeof affectedChats>,
    disposition: 'archive' | 'delete' | 'keep' | undefined,
    attachments: AttachmentsService,
    afterLocalDisposition?: () => void
): void {
    store.tx(() => {
        if (disposition === 'delete') {
            for (const root of affected.roots) deleteChat(store, root.id, attachments);
        } else if (disposition === 'archive') {
            archiveStoppedChats(
                store,
                [...affected.ids].map(id => requireChat(store, id))
            );
        }
        if (chatsOfWorkspace(store.db, record.id).length === 0) deleteWorkspace(store.db, record.id);
        afterLocalDisposition?.();
    });
}

/** Internal recovery only after a durable positive tree-removed checkpoint; this never calls Git or examines disk absence. */
export async function completeRemovedWorktreeDisposition(
    store: Store,
    snapshot: WorktreeRemovalSnapshot,
    disposition: 'archive' | 'delete' | 'keep',
    attachments: AttachmentsService,
    hooks: Pick<WorktreeRemovalHooks, 'beforeEffects' | 'beforeChatDisposition' | 'afterLocalDisposition'>
): Promise<void> {
    await exclusive(store, pathKey(snapshot.path), undefined, async () => {
        assertWorkspaceAvailable(store, snapshot.path);
        const check = () => {
            if (
                JSON.stringify(worktreeRemovalSnapshot(store, snapshot.projectId, snapshot.workspaceId)) !==
                JSON.stringify(snapshot)
            )
                throw conflict('The pinned worktree records or affected chats changed');
            if (otherWorkspaceChatUse(store, snapshot.path, snapshot.workspaceId))
                throw conflict('Another space or folder has chats in this worktree');
            if (
                otherProjectFolders(store, snapshot.projectId, snapshot.folderId).some(
                    path => samePlace(path, snapshot.path) || isBelow(placeOf(snapshot.path), placeOf(path))
                )
            )
                throw conflict('The space folders changed. Try again');
            if (activeRunInWorktree(store, snapshot.path)) throw conflict('A run is still working in this worktree');
            store.assertIdleSessionsStopped({ chatIds: new Set(snapshot.localChatIds), path: snapshot.path });
        };
        check();
        let release = reserveRemoval(store, snapshot.projectId, snapshot.path, new Set(snapshot.localChatIds));
        try {
            await hooks.beforeEffects?.();
            check();
            const record = getWorkspace(store.db, snapshot.workspaceId)!;
            const affected = affectedChats(store, record);
            hooks.beforeChatDisposition?.(affected.roots);
            for (const root of affected.roots) stoppedSubtree(store, root);
            check();
            // Disposition is synchronous; release only the ephemeral self-reservation, retaining the durable journal reservation.
            release();
            release = () => undefined;
            disposeWorktreeChats(store, record, affected, disposition, attachments, hooks.afterLocalDisposition);
        } finally {
            release();
        }
    });
}

function sameIds(first: ReadonlySet<string>, second: ReadonlySet<string>): boolean {
    return first.size === second.size && [...first].every(id => second.has(id));
}

/** Only chat-created worktrees with a recorded branch and old archived history are automatic candidates. */
export function idleArchivedWorktree(store: Store, record: WorkspaceRecord | undefined, cutoff: number): boolean {
    if (!record?.managed || !record.ready || !record.branch || !record.base || isStandaloneWorktree(record))
        return false;
    const { ids } = affectedChats(store, record);
    return (
        ids.size > 0 &&
        [...ids].every(id => {
            const chat = getChat(store.db, id);
            return chat?.archivedAt !== undefined && chat.archivedAt <= cutoff && chat.updatedAt <= cutoff;
        })
    );
}

/** An explicit run cwd can use a worktree without a workspace row (e.g. a thread started in a hand-made checkout). */
function activeRunInWorktree(store: Store, path: string): boolean {
    const target = placeOf(path);
    return listActiveRuns(store.db).some(run => {
        const { cwd } = getRunWork(store.db, run.id);
        return cwd !== undefined && (samePlace(target, cwd) || isBelow(target, placeOf(cwd)));
    });
}

function otherProjectFolders(store: Store, projectId: string, folderId: string): string[] {
    return listProjects(store.db).flatMap(project =>
        project.folders.filter(folder => project.id !== projectId || folder.id !== folderId).map(folder => folder.path)
    );
}

async function checkTidy(
    verdict: Removable,
    folder: ProjectFolder,
    record: WorkspaceRecord | undefined,
    allowFallback = true
): Promise<string> {
    const base = await resolveWorktreeBase(
        record?.base,
        () => (allowFallback ? baseOf(folder) : undefined),
        name => readWorktreeBase(folder.path, name)
    );
    if (!base || !(await isMerged(verdict.path, 'HEAD', base.commit))) {
        throw conflict('The worktree is not merged into its base');
    }
    if (verdict.branch) {
        if (verdict.branch.name === base.name || verdict.branch.name === base.name.slice(base.name.indexOf('/') + 1)) {
            throw conflict('The base branch cannot be deleted by Tidy up');
        }
        if (!(await isMerged(folder.path, verdict.branch.commit, base.commit))) {
            throw conflict('The branch is not merged into its base');
        }
    }
    return base.name;
}

/** What a removal by path asks for (`workspace.remove`). */
export interface WorktreeRemoval {
    /** The folder of the project whose repository lists the worktree. */
    folderId: string;
    path: string;
    /** Throw away what is changed in the tree (a new file, an initialised submodule too) with it; without this a changed tree is refused. */
    discard?: boolean;
    /** Delete the branch the worktree has checked out (`branch -D`, merged or not) once the worktree is gone; without this the branch stays and no commit is lost. */
    deleteBranch?: boolean;
    /** Optional confirmation pinned to the checkout and branch tip; legacy callers may omit it. */
    expectedBranch?: { name: string; commit: string };
    chatDisposition?: 'archive' | 'delete';
    expectedChatIds?: readonly string[];
    tidy?: boolean;
    forgetMissing?: boolean;
}

/** What a caller adds to a removal by path without the domain knowing about it. */
export interface WorktreeRemovalHooks {
    /** Actor invoking the removal: checked before mutating state and re-verified inside the exclusive lock. */
    actor?: ActorContext;
    /** Internal durable admission while the exact native path and chat set are reserved. */
    beforeEffects?: () => Promise<void>;
    beforeTreeRemoval?: () => void | (() => void) | Promise<void | (() => void)>;
    beforeBranchRemoval?: () => void;
    afterBranchRemoved?: () => void;
    afterTreeRemoved?: () => void;
    /** Runs in the same Store transaction as archive/delete. */
    afterLocalDisposition?: () => void;
    /** Internal daemon-only cleanup guard, never accepted from a workspace.remove command. */
    idleCleanup?: { workspaceId: string; cutoff: number; inUse: () => boolean; signal: AbortSignal };

    /**
     * Called with the root chats that a removal with a `chatDisposition` is about to archive or delete, once the worktree is known to be removable and before their
     * subtrees are checked for work still running, so the caller can stop what it owns (the workers of a workflow) and let the check pass. It may refuse with a `conflict`,
     * which refuses the removal. Not called without a disposition. Later checks can still refuse the removal after it ran.
     */
    beforeChatDisposition?: (roots: readonly Chat[]) => void;
}

/** What a removal by path did. */
export interface RemovedWorktree {
    path: string;
    /** The branch was deleted too. */
    branchDeleted: boolean;
}

/**
 * Removes a worktree git lists for a folder of the project, whoever made it (`workspace.remove`). Refused with a `conflict` that says why for: the folder's own checkout, another
 * folder of the project and the repository's primary working tree; a locked worktree; one an unarchived chat works in; a changed tree (a new file, an initialised
 * submodule) unless `discard` is true, which runs `git worktree remove --force`; a path git does not list for the folder; and, with `deleteBranch`, a branch that is checked out in
 * another worktree. `invalid` for a path that is not absolute, a folder the project does not have, gone from the disk or not the root of a repository. The branch is deleted only with
 * `deleteBranch`, merged or not, and whatever its name; a worktree removed with its branch kept loses no commit.
 *
 * With `forgetMissing`, confirmed chat disposition can finish when Git no longer lists the worktree; any files and the branch stay.
 *
 * A worktree whose folder is gone (git lists it as prunable) has its record removed alone, and the branch with it when asked; every other stale record of the repository stays.
 *
 * The removal waits on the same `exclusive` line as workspace preparation. Once validated, the path and affected chats are reserved until Git finishes. New chats, turns,
 * forks, edits, archive/restore and deletes cannot change the disposition while the tree is being removed. A late attachment before reservation refuses explicit disposition.
 * Tidy additionally checks the current base and merge state, rejects missing trees, and never forces a removal. External Git operations and files are not locked by the daemon.
 * A pinned branch is checked immediately before removal and deleted with compare-and-delete after an occupancy check. External checkouts or ref-type changes can still race
 * those checks. The ref deletion leaves branch configuration intact; cleaning it could race a newly created branch of the same name.
 */
export async function removeWorktree(
    store: Store,
    config: Pick<Config, 'workspacesDir'>,
    project: Project,
    request: WorktreeRemoval,
    attachments: AttachmentsService,
    hooks: WorktreeRemovalHooks = {}
): Promise<RemovedWorktree> {
    const folder = project.folders.find(candidate => candidate.id === request.folderId);

    if (!folder) {
        throw invalid(`Folder ${request.folderId} does not belong to space ${project.id}`);
    }

    if (!isAbsolute(request.path)) {
        throw invalid('The path of a worktree must be absolute');
    }

    if (request.expectedBranch && !request.deleteBranch) {
        throw invalid('Expected branch requires an individual branch deletion');
    }
    if (request.expectedChatIds !== undefined && !request.chatDisposition) {
        throw invalid('Expected chats require a chat disposition');
    }

    if (
        request.forgetMissing &&
        (!request.chatDisposition ||
            request.expectedChatIds === undefined ||
            request.deleteBranch ||
            request.discard ||
            request.tidy)
    ) {
        throw invalid('Finishing a missing worktree requires confirmed chats and leaves files and branch untouched');
    }

    if (request.tidy && (request.discard || request.chatDisposition === 'delete')) {
        throw invalid('Tidy up cannot discard changes or delete chats');
    }
    if (request.tidy && request.chatDisposition === 'archive' && request.expectedChatIds === undefined) {
        throw invalid('Tidy up requires the confirmed chat IDs when archiving');
    }

    const otherFolders = () => otherProjectFolders(store, project.id, folder.id);
    const siblings = otherFolders();
    const recordOf = () =>
        listWorkspacesOfProject(store.db, project.id).find(
            candidate => candidate.folderId === folder.id && samePlace(candidate.path, request.path)
        );
    const choices: Choices = {
        allowMissing: !request.tidy,
        discard: request.discard === true,
        ...(request.deleteBranch === true && { branch: (listed: ListedWorktree) => listed.branch }),
    };
    const target = (): Target => ({
        folder: folder.path,
        siblings,
        path: request.path,
        record: recordOf(),
        allowed: request.chatDisposition ? initial.ids : new Set(),
    });
    let marked: string | undefined;
    const mark = (workspaceId: string) => {
        if (marked === undefined) {
            marked = workspaceId;
            markRemoving(store, workspaceId, true);
        }
    };
    // A worktree some chat has used has its row already, and it is marked before anything is waited for, as a chat's removal marks its own.
    const first = recordOf();
    const initial = affectedChats(store, first);
    const automatic = hooks.idleCleanup;
    const assertIdle = (record: WorkspaceRecord | undefined) => {
        if (
            automatic &&
            (automatic.signal.aborted ||
                record?.id !== automatic.workspaceId ||
                record.branch !== first?.branch ||
                record.base !== first?.base ||
                !idleArchivedWorktree(store, record, automatic.cutoff) ||
                automatic.inUse())
        ) {
            throw conflict('The worktree is no longer idle');
        }
    };
    assertIdle(first);
    if (
        hooks.actor &&
        first &&
        (!isWorkspaceVisible(store.db, first.id, hooks.actor) ||
            chatsOfWorkspace(store.db, first.id).some(id => !isOwnerVisible(getChatOwner(store.db, id), hooks.actor)))
    ) {
        throw conflict('Another member owns or has chats in this worktree');
    }
    if (request.expectedChatIds !== undefined && !sameIds(new Set(request.expectedChatIds), initial.ids)) {
        throw conflict('The chats linked to this worktree changed. Try again');
    }

    if (first) {
        mark(first.id);
    }

    try {
        if (!(await isOnDisk(folder.path))) {
            throw invalid(`The folder ${folder.path} is missing`);
        }

        if (!(await workingTreeRoot(folder.path))) {
            throw invalid('A worktree needs the root of a git repository, and this folder is not one');
        }

        return await exclusive(store, pathKey(first?.path ?? request.path), automatic?.signal, async () => {
            assertWorkspaceAvailable(store, request.path);
            let verdict: Removable | undefined;
            if (request.forgetMissing) {
                const listed = await gitRead(folder.path, ['worktree', 'list', '--porcelain']);
                if (!listed.ok) throw conflict("Couldn't read the list of worktrees from git");
                if (parseWorktrees(listed.stdout).some(entry => samePlace(entry.path, request.path)))
                    throw conflict('Git lists this worktree again. Close and reopen the dialog');
                if (!recordOf() || initial.ids.size === 0) throw conflict('The linked chats changed. Try again');
            } else {
                const checked = await checkWorkspaceRemoval(store, target(), choices);
                if (!checked.removable) throw conflict(checked.reason);
                verdict = checked;
            }

            const tidyBase =
                request.tidy && verdict ? await checkTidy(verdict, folder, recordOf(), !automatic) : undefined;
            if (automatic) {
                // Do not remove a checkout that has changed to a different or detached branch.
                const branch = await gitRead(request.path, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
                if (!branch.ok || branch.stdout.trim() !== first?.branch) throw conflict('The worktree branch changed');
            }
            const current = target();
            const affected = affectedChats(store, current.record);
            const busy = busyChat(store, current);

            if (busy !== undefined) throw conflict(busy);

            // Do not unexpectedly dispose of a newly attached chat or descendant, even one already stopped.
            if ((request.chatDisposition || automatic) && !sameIds(affected.ids, initial.ids)) {
                throw conflict('The chats linked to this worktree changed. Try again');
            }
            assertWorkspaceAvailable(store, request.path);
            if (hooks.beforeEffects) {
                const releaseAdmission = reserveRemoval(store, project.id, request.path, affected.ids);
                try {
                    await hooks.beforeEffects();
                } finally {
                    releaseAdmission();
                }
            }
            if (request.chatDisposition || automatic) {
                if (!automatic) hooks.beforeChatDisposition?.(affected.roots);
                for (const root of affected.roots) stoppedSubtree(store, root);
            } else if (
                current.record &&
                chatsOfWorkspace(store.db, current.record.id).some(id =>
                    runsOfChat(store.db, id).some(run => !isTerminalRunStatus(run.status))
                )
            ) {
                throw conflict('A chat in this worktree is still working');
            }

            // Re-verify ownership inside the exclusive lock to close TOCTOU windows with concurrent worktree/chat ops.
            if (
                hooks.actor &&
                current.record &&
                (!isWorkspaceVisible(store.db, current.record.id, hooks.actor) ||
                    [...affected.ids].some(id => !isOwnerVisible(getChatOwner(store.db, id), hooks.actor)))
            ) {
                throw conflict('Another member owns or has chats in this worktree');
            }
            // Other projects may use the same physical directory; their chats are not in this command's preview.
            if (otherWorkspaceChatUse(store, request.path, current.record?.id)) {
                throw conflict('Another space or folder has chats in this worktree');
            }
            const latest = getProject(store.db, project.id)?.folders.find(candidate => candidate.id === folder.id);
            if (
                !latest ||
                latest.path !== folder.path ||
                (request.tidy && latest.settings?.baseBranch !== folder.settings?.baseBranch) ||
                otherFolders().some(
                    path => samePlace(path, request.path) || isBelow(placeOf(request.path), placeOf(path))
                )
            ) {
                throw conflict('The space folders or base changed. Try again');
            }

            if (activeRunInWorktree(store, request.path)) {
                throw conflict('A run is still working in this worktree');
            }

            store.assertIdleSessionsStopped({ chatIds: affected.ids, path: request.path });

            const record = current.record;
            assertIdle(record);
            if (record) mark(record.id);

            let release = reserveRemoval(
                store,
                project.id,
                request.path,
                request.chatDisposition || automatic ? affected.ids : new Set()
            );
            try {
                if (request.expectedBranch) {
                    const listed = await gitRead(folder.path, ['worktree', 'list', '--porcelain', '-z']);
                    const entry =
                        listed.ok && parseWorktrees(listed.stdout).find(row => samePlace(row.path, request.path));
                    const tip = await commitOf(folder.path, `refs/heads/${request.expectedBranch.name}`);
                    const symbolic = await gitRead(folder.path, [
                        'symbolic-ref',
                        '-q',
                        `refs/heads/${request.expectedBranch.name}`,
                    ]);
                    if (symbolic.ok || symbolic.reason === 'unavailable')
                        throw conflict('The branch cannot be verified. Try again');
                    if (
                        verdict?.branch?.name !== request.expectedBranch.name ||
                        verdict?.branch?.commit !== request.expectedBranch.commit ||
                        !entry ||
                        entry.branch !== request.expectedBranch.name ||
                        entry.head !== request.expectedBranch.commit ||
                        tip !== request.expectedBranch.commit
                    ) {
                        throw conflict('The branch or worktree changed. Close and reopen the dialog');
                    }
                }
                const disposeChats = () => {
                    if (automatic && record) {
                        store.tx(() => {
                            updateWorkspace(store.db, record.id, { ready: false });
                            for (const id of chatsOfWorkspace(store.db, record.id)) {
                                const chat = requireChat(store, id);
                                store.emit(chat.projectId, { type: 'chat.upserted', chat });
                            }
                        });
                        return;
                    }
                    release();
                    if (record)
                        disposeWorktreeChats(
                            store,
                            record,
                            affected,
                            request.chatDisposition,
                            attachments,
                            hooks.afterLocalDisposition
                        );
                    else store.tx(() => hooks.afterLocalDisposition?.());
                    release = reserveRemoval(store, project.id, request.path, new Set());
                };
                if (request.forgetMissing) {
                    const listed = await gitRead(folder.path, ['worktree', 'list', '--porcelain']);
                    if (!listed.ok || parseWorktrees(listed.stdout).some(entry => samePlace(entry.path, request.path)))
                        throw conflict('The worktree could not be verified. Try again');
                    disposeChats();
                } else if (verdict)
                    await removeWorktreeAndBranch(
                        store,
                        config,
                        {
                            ...verdict,
                            ...(record && { record }),
                            ...(tidyBase && {
                                tidyBase: { name: tidyBase, recorded: record?.base, projectId: project.id, folder },
                            }),
                            expectedBranch: request.expectedBranch,
                        },
                        () => {
                            hooks.afterTreeRemoved?.();
                            disposeChats();
                        },
                        hooks.beforeTreeRemoval,
                        hooks.beforeBranchRemoval,
                        hooks.afterBranchRemoved
                    );
            } finally {
                release();
            }

            // Git prints `C:/work/app` on Windows; the app's paths are written as the machine writes them.
            return { path: resolve(verdict?.listedPath ?? request.path), branchDeleted: verdict?.branch !== undefined };
        });
    } finally {
        if (marked !== undefined) {
            markRemoving(store, marked, false);
        }
    }
}
