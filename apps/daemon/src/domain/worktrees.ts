import { stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { folderNames } from '@clowdy/protocol';

import {
    type ActorContext,
    getChatOwner,
    getRunOwner,
    isOwnerVisible,
    isWorkspaceVisible,
    LOCAL_OWNER_ACTOR,
} from '../actor';
import { getChat } from '../db/chats';
import { getRunWork, listActiveRuns } from '../db/runs';
import { chatsOfWorkspace, listWorkspacesOfProject } from '../db/workspaces';
import { CommandError, unavailable } from '../errors';
import { isBelow } from '../fs/paths';
import {
    baseOf,
    changedFiles,
    countChanges,
    hasCheckedOutSubmodules,
    isOnDisk,
    keptCheckedOutSubmodules,
    keptIsMerged,
    keptRevListCount,
    parseWorktrees,
    placeOf,
    type RefsSnapshot,
    readRefsSnapshot,
    shortHash,
    workingTreeRoot,
} from '../git/state';
import { type BaseOptions, mergeBaseOf, resolveRef } from '../git/status';
import { chosenBase, landedBase, readWorktreeBase } from '../git/worktreeBase';
import { Slots } from '../lib/slots';
import { gitLine, gitRead } from './git';
import { pathKey, placeOf as realPlace } from './workspaces';
import { otherWorkspaceAt, workspacePathsWithChats } from './worktreeOwnership';

import type {
    FolderWorktrees,
    Project,
    ProjectFolder,
    WorktreeBlock,
    WorktreeChat,
    WorktreeInfo,
} from '@clowdy/protocol';
import type { WorkspaceRecord } from '../db/workspaces';
import type { ListedWorktree } from '../git/state';
import type { Store } from '../store';
import type { Place } from './places';

/** How many worktrees of one folder are inspected at once: each inspection starts a few gits, and a repository may have dozens of worktrees. */
const INSPECTIONS = 4;

/** What an inspection of a folder's worktrees shares: where git runs for the refs, and the commit of each base ref it is asked about. */
export interface WorktreeContext {
    /** The folder's own checkout, where git reads the refs (a worktree shares them) and the ancestor checks run. */
    folder: ProjectFolder;
    fresh?: boolean;
    /** The ref new worktrees of the folder start from (`baseOf`), for a worktree whose record keeps none; absent in a repository with no commit. */
    defaultBase?: string;
    /** A repository-wide comparison base, independent of which branch a worktree has checked out. */
    sharedBase?: string;
    /** The comparison ref, resolved once per name for the listing. */
    comparisonRef: (name: string) => ReturnType<typeof resolveRef>;
    comparisonOptions: (place: Place) => Promise<BaseOptions>;
    /** The commit a base ref names as last fetched (`refs/heads/<name>`, then `refs/remotes/<name>`, no network); nothing when the repository has no such branch or git did not say. */
    commitOfBase: (name: string) => Promise<string | undefined | null>;
    /** The commit a local branch names (`refs/heads/<name>`): `null` when the repository has no such branch, nothing when git did not say. */
    commitOfBranch: (name: string) => Promise<string | undefined | null>;
    /** The commit of `origin/<branch>` when the local branch tracks `refs/remotes/origin/<branch>` and that remote-tracking ref exists. */
    upstreamCommitOfBranch: (name: string) => string | undefined;
}

/** Read the same comparison as Source Control, using the HEAD pinned by the worktree listing. */
async function comparisonAhead(
    context: WorktreeContext,
    head: string,
    branch: string,
    owner: WorktreeOwner
): Promise<WorktreeInfo['comparisonAhead']> {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) || /^0+$/.test(head)) return undefined;

    try {
        const workspace = owner.record;
        const place = { path: context.folder.path, folder: context.folder, workspace };
        const options =
            owner.main || workspace?.ready
                ? await context.comparisonOptions({ ...place, path: workspace?.path ?? place.path }).catch(error => {
                      if (error instanceof CommandError && (error.code === 'conflict' || error.code === 'unavailable'))
                          return {};
                      throw error;
                  })
                : {};
        const base = await mergeBaseOf(place, options, {
            head,
            defaultBase: context.sharedBase ?? branch,
            resolve: context.comparisonRef,
        });
        if (base.state !== 'ready' || base.mergeBase === head) return undefined;

        const count = await keptRevListCount(context.folder.path, base.commit, head);
        if (count !== undefined && Number.isSafeInteger(count) && count > 0) return { base: base.name, count };
    } catch (error) {
        if (!(error instanceof CommandError && error.code === 'unavailable')) throw error;
    }
}

/** Count local commits ahead of the branch's `origin/<branch>` upstream, matching Source Control's Push count. */
async function upstreamAhead(context: WorktreeContext, head: string, branch: string): Promise<number | undefined> {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) || /^0+$/.test(head)) return undefined;

    const upstreamOid = context.upstreamCommitOfBranch(branch);
    if (!upstreamOid || upstreamOid === head) return undefined;

    try {
        const count = await keptRevListCount(context.folder.path, upstreamOid, head);
        if (count !== undefined && Number.isSafeInteger(count) && count > 0) return count;
    } catch (error) {
        if (!(error instanceof CommandError && error.code === 'unavailable')) throw error;
    }
}

/** The worktree's own facts that the database and the folder give: whether it is the folder's checkout, the record Clowdy keeps of it, and the chats that work in it. */
export interface WorktreeOwner {
    /** The folder's own checkout. */
    main: boolean;
    /** The repository's primary working tree, which git itself never removes (the folder's own checkout is it, unless the folder is a linked worktree). */
    primary?: boolean;
    /** Another folder of the project: a place the project works in, which a removal refuses even when it is a worktree of this folder's repository. */
    sibling?: boolean;
    active?: boolean;
    otherSpace?: boolean;
    otherActor?: boolean;
    record?: WorkspaceRecord;
    chats?: WorktreeChat[];
}

/** Whether a folder is there: a file in its place (a folder replaced by a file) is no folder, and git cannot be run in it. */
const isFolder = (path: string): Promise<boolean> =>
    stat(path).then(
        entry => entry.isDirectory(),
        () => false
    );

/**
 * A path as a key to compare it with another, as `samePlace` reads paths: its real place, and for a worktree whose folder is gone the real place of the nearest folder that is
 * there with the rest of the path after it. A link in the way (`/var` and `/private/var` on a Mac, a drive letter's case) must not part a gone worktree from its record and chats:
 * git writes the real path, and the record keeps the path as it was configured.
 */
async function keyOf(path: string): Promise<string> {
    const full = resolve(path);
    const place = await placeOf(full);
    const parent = dirname(full);

    return pathKey(place ?? (parent === full ? full : join(await keyOf(parent), basename(full))));
}

/** The commit of a base ref, read from the folder's batched ref snapshot when clean, else verified per name. */
function baseCommits(folder: string, refs: RefsSnapshot): WorktreeContext['commitOfBase'] {
    const known = new Map<string, Promise<string | undefined | null>>();

    return name => {
        let commit = known.get(name);

        if (!commit) {
            if (refs.clean) {
                commit = Promise.resolve(refs.heads.get(name) ?? refs.remotes.get(name) ?? null);
            } else {
                commit = readWorktreeBase(folder, name);
            }
            known.set(name, commit);
        }

        return commit;
    };
}

/** The commit of every local branch, served directly from the folder's single batched `for-each-ref` snapshot. */
function branchCommits(refs: RefsSnapshot): WorktreeContext['commitOfBranch'] {
    return async name => refs.heads.get(name) ?? null;
}

/**
 * Whether what the worktree has is in the base: the commit it is on, and its branch when it has one that the repository still names (a detached HEAD has none). Nothing when
 * git cannot say: no commit to look at (a branch with none yet), or a ref that could not be asked. The checks run in the folder's checkout, which shares the refs and the objects
 * with every worktree, so a worktree whose folder is gone is checked the same.
 */
async function isInBase(context: WorktreeContext, entry: ListedWorktree, base: string): Promise<boolean | undefined> {
    const folder = context.folder.path;

    if (/^0*$/.test(entry.head)) {
        return undefined;
    }

    if (!(await keptIsMerged(folder, entry.head, base))) {
        return false;
    }

    if (entry.branch === undefined) {
        return true;
    }

    const branch = await context.commitOfBranch(entry.branch);

    if (branch === undefined) {
        return undefined;
    }

    return branch === null || branch === entry.head || (await keptIsMerged(folder, branch, base));
}

/**
 * Why Remove is not offered, the first that holds: the folder's own checkout, another folder of the project and the repository's primary working tree (the last git never removes), a
 * lock, and unarchived chats that work in the worktree. `workspace.remove` refuses the same worktrees for the same reasons.
 */
function blockOf(owner: WorktreeOwner, locked: boolean, chats: readonly WorktreeChat[]): WorktreeBlock | undefined {
    if (owner.main || owner.primary || owner.sibling) return 'main';
    if (locked) return 'locked';
    if (owner.otherSpace) return 'other-space';

    return owner.otherActor || chats.some(chat => !chat.archived) ? 'chats' : undefined;
}

/** Whether the branch is what one of the bases names, `origin/<branch>` too: it stays marked as a base, whatever it is compared with. */
const isBase = (branch: string | undefined, ...bases: (string | undefined)[]): boolean =>
    branch !== undefined && bases.some(base => base === branch || base === `origin/${branch}`);

/**
 * What the Manage dialog shows of one worktree git lists: what is checked out, whether its folder is there, how many files are changed and whether a submodule is checked out
 * (read in the worktree itself, so only when it is there), whether its work is in the base, who works in it and why it cannot be removed. The base is the one that has the work: the
 * comparison branch the person chose or the one it was made from (`landedBase`), else the folder's own; the folder's own checkout has none, and a base the repository no longer has says nothing about merging. Every read is asynchronous,
 * bounded in time, and changes nothing.
 */
export async function inspectWorktree(
    context: WorktreeContext,
    entry: ListedWorktree,
    owner: WorktreeOwner
): Promise<WorktreeInfo> {
    const place = entry.prunable || entry.bare ? undefined : await placeOf(entry.path);
    const present = place !== undefined && (await isOnDisk(join(place, '.git'))) ? place : undefined;
    const base = owner.main
        ? undefined
        : await landedBase(
              isBase(entry.branch, owner.record?.base, context.defaultBase)
                  ? undefined
                  : chosenBase(owner.record, entry.branch),
              owner.record?.base,
              () => context.defaultBase,
              context.commitOfBase,
              commit => isInBase(context, entry, commit)
          );
    const counts =
        present === undefined
            ? ([0, undefined] as const)
            : await Promise.all([
                  context.fresh ? countChanges(present).then(count => count ?? 1) : changedFiles(present),
                  context.fresh
                      ? isOnDisk(join(present, '.gitmodules')).then(hasModules =>
                            hasModules ? hasCheckedOutSubmodules(present) : false
                        )
                      : keptCheckedOutSubmodules(present),
              ]);
    const merged = base?.merged;
    const [ahead, unpushed] =
        present !== undefined && entry.branch !== undefined
            ? await Promise.all([
                  comparisonAhead(context, entry.head, entry.branch, owner),
                  upstreamAhead(context, entry.head, entry.branch),
              ])
            : [undefined, undefined];
    const chats = owner.chats ?? [];
    const blocked = blockOf(owner, entry.locked !== undefined, chats);

    return {
        // Git prints `C:/work/app` on Windows; the app's paths are written as the machine writes them.
        path: resolve(entry.path),
        ...(entry.branch !== undefined && { branch: entry.branch }),
        head: shortHash(entry.head),
        ...(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(entry.head) && { headOid: entry.head }),
        main: owner.main,
        missing: present === undefined,
        ...(entry.locked !== undefined && { locked: entry.locked }),
        changes: counts[0],
        // Unknown is not "yes": the red removal that follows a "yes" forces it, and git alone refuses a tree with submodules on a plain removal.
        submodules: counts[1] === true,
        ...(merged !== undefined && base !== undefined && { merged, base: base.name }),
        ...(ahead && { comparisonAhead: ahead }),
        ...(unpushed !== undefined && { upstreamAhead: unpushed }),
        ...(owner.record && { workspaceId: owner.record.id }),
        managed: owner.record?.managed ?? false,
        ...(owner.active && { active: true }),
        chats,
        ...(blocked && { blocked }),
    };
}

/** What the database says of the project's worktrees: the records, and the chats that point at each (archived ones too, oldest first). */
function readWorkspaces(
    store: Store,
    projectId: string,
    actor: ActorContext
): { records: WorkspaceRecord[]; chatsOf: Map<string, WorktreeChat[]>; foreignRecords: WorkspaceRecord[] } {
    return store.read(() => {
        const all = listWorkspacesOfProject(store.db, projectId);
        const records: WorkspaceRecord[] = [];
        const chatsOf = new Map<string, WorktreeChat[]>();
        const foreignRecords: WorkspaceRecord[] = [];

        for (const record of all) {
            if (!isWorkspaceVisible(store.db, record.id, actor)) {
                foreignRecords.push(record);
                continue;
            }
            records.push(record);
            chatsOf.set(
                record.id,
                chatsOfWorkspace(store.db, record.id).flatMap(id => {
                    if (!isOwnerVisible(getChatOwner(store.db, id), actor)) return [];
                    const chat = getChat(store.db, id);

                    return chat && !chat.sideChat
                        ? [{ id: chat.id, title: chat.title, archived: chat.archivedAt !== undefined }]
                        : [];
                })
            );
        }

        return { records, chatsOf, foreignRecords };
    });
}

/**
 * Where a worktree stands in a folder's list, from the top: the folder's own checkout, then worktrees with active (unarchived) chats, then the rest of what is the person's own or
 * ours (Clowdy made it, archived chats point at it, or it is the repository's primary working tree or another folder's checkout, which `blocked: 'main'` says), then the rest
 * (an agent's own worktree, one made by hand or by another program), and last one whose folder is gone, of which only the record is left.
 */
function rank({
    main,
    missing,
    managed,
    chats,
    blocked,
}: Pick<WorktreeInfo, 'main' | 'missing' | 'managed' | 'chats' | 'blocked'>): number {
    if (main) return 0;

    if (missing) return 4;

    if (chats.some(chat => !chat.archived)) return 1;

    return managed || chats.length > 0 || blocked === 'main' ? 2 : 3;
}

/** A folder's worktrees with active-chat worktrees and ours above the others (`rank`), each kind in the order git lists them. */
export function orderWorktrees(worktrees: readonly WorktreeInfo[]): WorktreeInfo[] {
    return worktrees
        .map((worktree, index) => ({ worktree, index }))
        .sort((a, b) => rank(a.worktree) - rank(b.worktree) || a.index - b.index)
        .map(({ worktree }) => worktree);
}

/**
 * One folder's group: nothing for a folder gone from the disk (or replaced by a file) or that is no repository (a folder inside one has no worktree of its own), else the folder's own checkout first and
 * every worktree git lists after it, ours above the others (`orderWorktrees`), git's order within each kind. Git lists the folder's checkout by its real place, so the row carries the folder's path as the project holds it; when the
 * folder is itself a linked worktree, the repository's primary one is among the others, flagged because git never removes it, and so is the checkout of another folder of the
 * project (`siblings`), which the project works in. A git that does not answer is `unavailable` for the whole read, as for `GET /v1/projects/:id/git`.
 */
async function folderWorktrees(
    folder: ProjectFolder,
    name: string,
    siblings: readonly string[],
    records: readonly WorkspaceRecord[],
    chatsOf: ReadonlyMap<string, WorktreeChat[]>,
    activePaths: readonly string[],
    usedPaths: readonly { id: string; path: string }[],
    foreignRecords: readonly WorkspaceRecord[],
    comparisonOptions: WorktreeContext['comparisonOptions'],
    inspectSlots: Slots,
    targetPath?: string,
    targetWorkspaceId?: string,
    fresh?: boolean
): Promise<FolderWorktrees> {
    const none: FolderWorktrees = { folderId: folder.id, name, isRepository: false, worktrees: [] };
    const root = (await isFolder(folder.path)) ? await workingTreeRoot(folder.path) : undefined;

    if (!root) {
        return none;
    }

    const [read, refs] = await Promise.all([
        gitRead(folder.path, ['worktree', 'list', '--porcelain']),
        readRefsSnapshot(folder.path),
    ]);

    if (!read.ok && read.reason === 'unavailable') {
        throw unavailable('git did not answer');
    }

    const rootKey = pathKey(root);
    const all = parseWorktrees(read.ok ? read.stdout : '');
    // The first entry git prints is the repository's primary working tree, unless that is a bare repository, which has none.
    const primary = all[0]?.bare ? undefined : all[0];
    // A repository that keeps its git directory apart from the checkout (`git init --separate-git-dir`) has that directory named as the first entry: it is there, it holds no files
    // to work in, and it has no `.git` of its own. A primary tree whose folder is gone is a row, as any worktree whose folder is gone is.
    const apart =
        primary !== undefined && (await isOnDisk(primary.path)) && !(await isOnDisk(join(primary.path, '.git')));
    const listed = all.filter(entry => !entry.bare && !(apart && entry === primary));
    const keys = await Promise.all(listed.map(entry => keyOf(entry.path)));
    const ownIndex = keys.indexOf(rootKey);
    // The checkout of a repository that keeps its git directory apart is not in the list under its own name: it is made from what git says in the folder.
    const branch = ownIndex >= 0 ? undefined : await gitLine(folder.path, ['branch', '--show-current']);
    const own: ListedWorktree =
        ownIndex >= 0
            ? listed[ownIndex]
            : {
                  path: root,
                  head: (await gitLine(folder.path, ['rev-parse', 'HEAD'])) ?? '',
                  ...(branch !== undefined && { branch }),
                  bare: false,
                  prunable: false,
              };
    const sharedBase = await baseOf(folder, { includeHead: false, refs });
    const defaultBase = sharedBase ?? (await baseOf(folder, { refs }));
    const knownComparisonRefs = new Map<string, ReturnType<typeof resolveRef>>();
    const context: WorktreeContext = {
        folder,
        fresh,
        ...(defaultBase !== undefined && { defaultBase }),
        sharedBase,
        comparisonOptions,
        comparisonRef: name => {
            let ref = knownComparisonRefs.get(name);
            if (!ref) {
                ref = resolveRef(folder.path, name, refs);
                knownComparisonRefs.set(name, ref);
            }
            return ref;
        },
        commitOfBase: baseCommits(folder.path, refs),
        commitOfBranch: branchCommits(refs),
        upstreamCommitOfBranch: name =>
            refs.upstreams.get(name) === `refs/remotes/origin/${name}` ? refs.remotes.get(`origin/${name}`) : undefined,
    };
    const recordKeys = await Promise.all(
        records
            .filter(record => record.folderId === folder.id)
            .map(async record => [await keyOf(record.path), record] as const)
    );
    const recordAt = new Map(recordKeys);
    const siblingKeys = new Set(await Promise.all(siblings.map(keyOf)));
    const others = listed.flatMap((entry, index) =>
        index === ownIndex ||
        (targetPath !== undefined &&
            keys[index] !== targetPath &&
            (targetWorkspaceId === undefined || recordAt.get(keys[index])?.id !== targetWorkspaceId))
            ? []
            : [{ entry, key: keys[index], primary: entry === primary, sibling: siblingKeys.has(keys[index]) }]
    );

    const hidden = foreignRecords.filter(record => record.folderId === folder.id);
    const hiddenIds = new Set(hidden.map(record => record.id));
    const foreignPaths = new Set(await Promise.all(hidden.map(record => keyOf(record.path))));
    const folderUsedPaths = usedPaths.filter(use => !hiddenIds.has(use.id));

    const tasks: Array<() => Promise<WorktreeInfo>> = [
        // The folder's own checkout is the first row, with no record and no chats: it is where chats work when they have no worktree.
        ...(targetPath === undefined || targetPath === rootKey
            ? [() => inspectWorktree(context, { ...own, path: resolve(folder.path) }, { main: true })]
            : []),
        ...others.map(({ entry, key, primary, sibling }) => () => {
            const record = recordAt.get(key);

            return inspectWorktree(context, entry, {
                main: false,
                primary,
                sibling,
                // Use the already-resolved Git row key, not a synchronous realpath for every pair.
                active: activePaths.some(cwd => isBelow(key, cwd, { allowSelf: true })),
                otherSpace: otherWorkspaceAt(key, record?.id, folderUsedPaths),
                otherActor: foreignPaths.has(key),
                ...(record && { record, chats: chatsOf.get(record.id) }),
            });
        }),
    ];

    const worktrees = await Promise.all(tasks.map(task => inspectSlots.run(task)));

    return { ...none, isRepository: true, worktrees: orderWorktrees(worktrees) };
}

/**
 * What `GET /v1/projects/:id/worktrees` answers: a group per folder of the project in its order, the worktrees of each folder with who works in them and how far their work is from
 * the base. The database is read once up front, folders run in parallel, and a shared concurrency cap bounds simultaneous worktree inspections across all folders so a project with
 * many worktrees never starts a crowd of processes; each git read gives up after its own timeout.
 */
export async function projectWorktrees(
    store: Store,
    project: Project,
    target?: { folderId: string; path: string; workspaceId?: string; fresh?: boolean },
    actor: ActorContext = LOCAL_OWNER_ACTOR,
    comparisonOptions: WorktreeContext['comparisonOptions'] = async () => ({})
): Promise<FolderWorktrees[]> {
    const { records, chatsOf, foreignRecords } = readWorkspaces(store, project.id, actor);
    const activePaths = store.read(() =>
        listActiveRuns(store.db).flatMap(run => {
            if (!isOwnerVisible(getRunOwner(store.db, run.id), actor)) return [];
            const { cwd } = getRunWork(store.db, run.id);
            const path = cwd ?? (run.chatId ? getChat(store.db, run.chatId)?.workspace?.path : undefined);
            return path === undefined ? [] : [realPlace(path)];
        })
    );
    const used = store.read(() => workspacePathsWithChats(store));
    const usedPaths = await Promise.all(used.map(async use => ({ id: use.id, path: await keyOf(use.path) })));
    const names = folderNames(project.folders);
    const targetKey = target ? await keyOf(target.path) : undefined;
    const inspectSlots = new Slots(INSPECTIONS);
    const selected = project.folders
        .map((folder, index) => ({ folder, index }))
        .filter(({ folder }) => !target || folder.id === target.folderId);

    return Promise.all(
        selected.map(({ folder, index }) =>
            folderWorktrees(
                folder,
                names[index],
                project.folders.filter(other => other.id !== folder.id).map(other => other.path),
                records,
                chatsOf,
                activePaths,
                usedPaths,
                foreignRecords,
                comparisonOptions,
                inspectSlots,
                targetKey,
                target?.workspaceId,
                target?.fresh
            )
        )
    );
}
