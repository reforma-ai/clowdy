import { realpath, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isBusyRunStatus, MAX_GIT_BRANCHES } from '@clowdy/protocol';

import { cachedGitRead, gitAnswer, gitLine, gitOutput, gitRead } from '../domain/git';
import { CommandError, conflict, invalid, notFound, unavailable } from '../errors';
import { TtlCache } from '../lib/cache';

import type {
    ClowdyEvent,
    FolderGit,
    GitBranch,
    GitWorktree,
    Project,
    ProjectFolder,
    ProjectFolderInfo,
} from '@clowdy/protocol';

/** How much of a commit's hash a worktree's `head` keeps. */
const SHORT_HASH_LENGTH = 7;

/** One entry of `git worktree list --porcelain`, as git wrote it. */
export interface ListedWorktree {
    path: string;
    /** The commit the worktree is on, in full; empty when git did not say. */
    head: string;
    /** The branch it has checked out, without `refs/heads/`; absent on a detached HEAD. */
    branch?: string;
    /** The entry is a bare repository, which has no files to work in. */
    bare: boolean;
    /** The worktree's folder is gone, and `git worktree prune` would forget it. */
    prunable: boolean;
    /** Git has it locked, with the reason it was locked for (empty when none was given): `initializing` while `git worktree add` makes it, which a crash leaves behind. */
    locked?: string;
}

/** Find the existing checkout of a branch, including worktree paths with spaces or line breaks. */
export async function checkoutOf(cwd: string, branch: string): Promise<string | undefined> {
    const read = await gitRead(cwd, ['worktree', 'list', '--porcelain', '-z']);

    if (!read.ok) throw unavailable('git did not list the worktrees');

    const holders = parseWorktrees(read.stdout).filter(entry => entry.branch === branch && !entry.bare);

    if (holders.length > 1) throw conflict(`${branch} is checked out in more than one worktree`);

    const holder = holders[0];

    if (!holder) return undefined;
    if (holder.prunable || holder.locked !== undefined) throw conflict(`The checkout of ${branch} is unavailable`);

    const path = await placeOf(holder.path);

    if (!path) throw conflict(`The checkout of ${branch} is missing`);

    return path;
}

/** `git worktree list --porcelain`: one block per worktree, with either newline or NUL field delimiters. */
export function parseWorktrees(output: string): ListedWorktree[] {
    const found: ListedWorktree[] = [];
    let current: ListedWorktree | undefined;

    const fields = output.includes('\0') ? output.split('\0') : output.split(/\r?\n/);

    for (const line of fields) {
        if (line.startsWith('worktree ')) {
            current = { path: line.slice('worktree '.length), head: '', bare: false, prunable: false };
            found.push(current);
        } else if (current && line.startsWith('HEAD ')) {
            current.head = line.slice('HEAD '.length);
        } else if (current && line.startsWith('branch ')) {
            const ref = line.slice('branch '.length);

            current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
        } else if (current && line === 'bare') {
            current.bare = true;
        } else if (current && (line === 'locked' || line.startsWith('locked '))) {
            current.locked = line.slice('locked'.length).trim();
        } else if (current && (line === 'prunable' || line.startsWith('prunable '))) {
            current.prunable = true;
        }
    }

    return found;
}

/** The real place of a path, for two paths to be compared (a link, a drive letter's case, `/var` and `/private/var`); nothing when it is not there. */
export async function placeOf(path: string): Promise<string | undefined> {
    try {
        return await realpath(path);
    } catch {
        return undefined;
    }
}

/**
 * Where a folder's HEAD is: the branch it has checked out, or on a detached HEAD the short hash of the commit, with `detached`. Nothing outside a repository
 * (git fails), and nothing in one whose HEAD points at no commit and no branch.
 */
export async function folderHead(folder: string): Promise<Pick<ProjectFolderInfo, 'branch' | 'detached'> | undefined> {
    const branch = await gitLine(folder, ['branch', '--show-current']);

    if (branch) return { branch };

    const commit = await gitLine(folder, ['rev-parse', '--short', 'HEAD']);

    return commit ? { branch: commit, detached: true } : undefined;
}

/** The branch `origin/HEAD` names (`origin/main`), when the clone or the last fetch left one; `unavailable` when git did not answer, so no other base is picked on a guess. */
async function originHead(folder: string): Promise<string | undefined> {
    return gitAnswer(folder, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
}

/** The branches in the output of `git for-each-ref --format=%(refname) refs/heads refs/remotes`: the local ones and each remote's, without a remote's `HEAD`, in git's order. */
export function parseBranches(output: string): GitBranch[] {
    const branches: GitBranch[] = [];

    for (const ref of output.split('\n')) {
        if (ref.startsWith('refs/heads/')) {
            branches.push({ name: ref.slice('refs/heads/'.length), remote: false });
        } else if (ref.startsWith('refs/remotes/') && !/^refs\/remotes\/[^/]+\/HEAD$/.test(ref)) {
            branches.push({ name: ref.slice('refs/remotes/'.length), remote: true });
        }
    }

    return branches;
}

/** Every branch of the repository, local ones first and then each remote's (without a remote's `HEAD`); none where git says no (outside a repository), `unavailable` where it does not answer. */
async function readBranches(folder: string): Promise<GitBranch[]> {
    const read = await gitRead(folder, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes']);

    if (!read.ok && read.reason === 'unavailable') throw unavailable('git did not answer');

    return parseBranches(read.ok ? read.stdout : '');
}

/**
 * The first of what `origin/HEAD` names, `origin/main`, `origin/master`, a local `main` and a local `master` that the repository has as a branch, else the branch that is
 * checked out (a short hash on a detached HEAD), which an unborn branch is not: it has nothing to start from. Nothing in a repository with no commit.
 */
export function pickDefaultBranch(
    remoteHead: string | undefined,
    branches: readonly GitBranch[],
    head: Awaited<ReturnType<typeof folderHead>>
): string | undefined {
    const has = (name: string, remote: boolean) =>
        branches.some(branch => branch.name === name && branch.remote === remote);
    const candidates: Array<[string | undefined, boolean]> = [
        [remoteHead, true],
        ['origin/main', true],
        ['origin/master', true],
        ['main', false],
        ['master', false],
    ];

    for (const [name, remote] of candidates) {
        if (name && has(name, remote)) return name;
    }

    return head && (head.detached || has(head.branch ?? '', false)) ? head.branch : undefined;
}

/**
 * The repository's default branch: the branch `origin/HEAD` names (`main`, `master`, `next`… as the remote has it), else `origin/main` or
 * `origin/master`, else a local `main` or `master`, else the branch that is checked out (a short hash on a detached HEAD). Nothing in a repository with no commit.
 * Only refs the repository already has are read: there is no fetch, so `origin/HEAD` is what the last clone or fetch left. The answer is a short name, not a ref git can
 * always take bare (a tag may be called `main` too): whoever starts a worktree from it spells it `refs/heads/<name>` or `refs/remotes/<name>`.
 */
export async function defaultBranchOf(folder: string): Promise<string | undefined> {
    const [remoteHead, branches, head] = await Promise.all([
        originHead(folder),
        readBranches(folder),
        folderHead(folder),
    ]);

    return pickDefaultBranch(remoteHead, branches, head);
}

/**
 * `configured` (a folder's own `baseBranch`) when the repository has it as a branch, written as `readBranches` writes it: `main` for a local one, `origin/next` for a remote's.
 * A configured branch the repository does not have is skipped, so the default is the answer: a setting that went stale (the branch was deleted, the folder is another
 * repository now) must not stop a worktree from being made. The rule is one function over the branch list, so the async read (`baseOf`) and the synchronous one
 * `chat.create` makes (`createWorkspace`) cannot drift apart.
 */
export function pickBase(
    configured: string | undefined,
    branches: readonly GitBranch[],
    pickDefault: () => string | undefined
): string | undefined {
    return configured !== undefined && branches.some(branch => branch.name === configured) ? configured : pickDefault();
}

/**
 * The folder's configured comparison base: the folder's own `settings.baseBranch` when its repository has that branch (local or a remote's), else
 * `defaultBranchOf`. Like it, a short name that whoever starts a worktree spells `refs/heads/<name>` or `refs/remotes/<name>`, nothing in a repository with no commit, and
 * no network.
 */
export async function baseOf(folder: ProjectFolder, { includeHead = true } = {}): Promise<string | undefined> {
    const [remoteHead, branches, head] = await Promise.all([
        originHead(folder.path),
        readBranches(folder.path),
        includeHead ? folderHead(folder.path) : undefined,
    ]);

    return pickBase(folder.settings?.baseBranch, branches, () => pickDefaultBranch(remoteHead, branches, head));
}

/** Whether something is there on the disk, a folder or a file. A path that cannot be looked at is not known to be there, and nothing is removed on a guess. */
export async function isOnDisk(path: string): Promise<boolean> {
    try {
        await stat(path);

        return true;
    } catch {
        return false;
    }
}

export async function rebaseUnderWay(cwd: string): Promise<boolean> {
    const paths = await gitRead(cwd, ['rev-parse', '--git-path', 'rebase-merge', '--git-path', 'rebase-apply']);
    if (!paths.ok) throw unavailable('git did not answer');

    const state = await Promise.all(
        paths.stdout
            .trimEnd()
            .split('\n')
            .filter(Boolean)
            .map(path => isOnDisk(resolve(cwd, path)))
    );
    return state.some(Boolean);
}

/** A `status` of a large tree may take a while; past this it is given up (`unavailable`). One limit for the Changes panel, the worktree list and the checks before a switch or a merge. */
export const STATUS_TIMEOUT_MS = 15_000;

/** The `status` that counts a worktree's changed files: a new file or folder is one, a changed submodule too, whatever the person's configuration says of either. */
const CHANGES_STATUS = [
    '-c',
    'core.longpaths=true',
    'status',
    '--porcelain',
    '--untracked-files=normal',
    '--ignore-submodules=none',
];

/** How many worktrees have their `status` read at once for the worktree list. */
const DIRTY_READS = 4;

/**
 * How many files of a worktree have uncommitted changes, a new file or a changed submodule too, whatever the person's git configuration says of untracked files and of
 * submodules (a renamed file is one, and a new folder is one: `--untracked-files=normal`). Nothing when the `status` fails, is cut short or does not answer in time.
 */
export async function countChanges(path: string): Promise<number | undefined> {
    const output = await gitOutput(path, CHANGES_STATUS, { timeoutMs: STATUS_TIMEOUT_MS });

    return output?.split('\n').filter(line => line !== '').length;
}

/**
 * How long what the lists of worktrees read of a tree (`changedFiles`, which `isDirty` reads too, and `keptCheckedOutSubmodules`) is kept. The lists ask for every worktree of a repository (a hundred of them
 * are a hundred `git status`), each time a window is focused or a chat opens, and several views ask at once: kept, a burst of asks is one read, so a repository with many worktrees does not
 * hold the daemon, and through it every other request of the app, for seconds. A change made through the daemon (any request that is not a read, a git write when it ends, a chat's turn that
 * ends) forgets what is kept (`forgetTreeReads`); one made outside shows after this time. Nothing that removes, discards, switches or merges reads from here: those ask git themselves.
 */
const TREE_KEEP_MS = 10_000;

const changeReads = new TtlCache<number>({ limit: 2048 });
const submoduleReads = new TtlCache<boolean | undefined>({ limit: 2048 });

/** Forgets what the lists of worktrees kept of the trees, and the reads still under way: what is read next is read after the change that called for this. */
export function forgetTreeReads(): void {
    changeReads.clear();
    submoduleReads.clear();
}

/**
 * Forgets what the lists of worktrees kept when a run comes to rest: an agent changes its tree with its own tools, through no request of the daemon's, and the window reads the
 * lists again when a chat's turn ends, so it is shown the tree as the turn left it. `atRest` holds the runs already seen at rest, so a run that stays at rest (archived, renamed)
 * forgets nothing; a run that works again leaves it.
 */
export function treeReadsAfterRest(events: readonly ClowdyEvent[], atRest: Set<string>): void {
    let rested = false;

    for (const { data } of events) {
        if (data.type !== 'run.upserted') continue;

        if (isBusyRunStatus(data.run.status)) atRest.delete(data.run.id);
        else if (!atRest.has(data.run.id)) {
            atRest.add(data.run.id);
            rested = true;
        }
    }

    if (rested) forgetTreeReads();
}

/**
 * `countChanges`, where a `status` git could not give counts as one: the answer is a reason to keep a tree, so it errs toward "changed" and never says clean on a guess. Kept for
 * `TREE_KEEP_MS` (a count git could not give is not kept), so it is for a list of worktrees: a caller that acts on the answer asks `countChanges`.
 */
export function changedFiles(path: string): Promise<number> {
    return cachedGitRead(changeReads, path, async () => {
        const count = await countChanges(path);

        return { value: count ?? 1, keepMs: count === undefined ? 0 : TREE_KEEP_MS };
    });
}

/**
 * Whether a worktree has anything uncommitted: what `changedFiles` counts, the same read, so the two lists of worktrees asked at one focus run one `status` per tree, not two
 * (git walks the whole tree before it prints the first change, so stopping at the first one saves nothing).
 */
async function isDirty(path: string): Promise<boolean> {
    return (await changedFiles(path)) > 0;
}

/**
 * Whether an initialised submodule is checked out in the worktree (`git submodule status` lists the uninitialised ones with a `-`): `git worktree remove` refuses such a tree
 * without `--force`. Nothing when git did not say, which a caller that removes things reads as "do not".
 */
export async function hasCheckedOutSubmodules(path: string): Promise<boolean | undefined> {
    const output = await gitOutput(path, ['submodule', 'status']);

    return output === undefined ? undefined : output.split('\n').some(line => line !== '' && !line.startsWith('-'));
}

/**
 * `hasCheckedOutSubmodules`, kept for `TREE_KEEP_MS` (an answer git did not give is not kept), for a list of worktrees: a caller that acts on the answer asks `hasCheckedOutSubmodules`.
 * A tree with no `.gitmodules` has no submodule to check out, and git is not asked: `git submodule status` is a shell script that starts several processes, the dearest read of a
 * worktree (about 100 ms each, a list of a hundred worktrees spent most of its processes on it).
 */
export function keptCheckedOutSubmodules(path: string): Promise<boolean | undefined> {
    return cachedGitRead(submoduleReads, path, async () => {
        const value = (await isOnDisk(join(path, '.gitmodules'))) ? await hasCheckedOutSubmodules(path) : false;

        return { value, keepMs: value === undefined ? 0 : TREE_KEEP_MS };
    });
}

/** How long whether one commit holds another is kept: it never changes for the same two commits, so only memory bounds it. */
const MERGED_KEEP_MS = 10 * 60_000;

const mergedReads = new TtlCache<boolean>({ limit: 4096 });

/**
 * `isMerged` for two commits named by their full hashes, for a list of worktrees: the answer stays what it is as long as the commits do, so it is kept (`MERGED_KEEP_MS`) and a list
 * asked again does not ask git again for every worktree whose branch and base have not moved. An answer git did not give is not kept.
 */
export function keptIsMerged(cwd: string, commit: string, base: string): Promise<boolean> {
    return cachedGitRead(mergedReads, `${cwd}\0${commit}\0${base}`, async () => {
        const read = await gitRead(cwd, ['merge-base', '--is-ancestor', commit, base]);

        return { value: read.ok, keepMs: read.ok || read.reason === 'failed' ? MERGED_KEEP_MS : 0 };
    });
}

/** The commit a ref names: `null` when the repository has no such ref, `undefined` when git could not be asked (a caller that would remove too much on a guess refuses on it). */
export async function commitOf(folder: string, ref: string): Promise<string | undefined | null> {
    const read = await gitRead(folder, ['show-ref', '--verify', '--hash', ref]);

    if (read.ok) {
        return read.stdout.trim() || null;
    }

    return read.reason === 'unavailable' ? undefined : null;
}

/** Whether `commit` is contained in `base`: the work of a branch is merged when its tip is an ancestor of the base's (`merge-base --is-ancestor`, which says no with exit code 1). */
export async function isMerged(cwd: string, commit: string, base: string): Promise<boolean> {
    return (await gitRead(cwd, ['merge-base', '--is-ancestor', commit, base])).ok;
}

/**
 * The worktrees that can hold work, with the folder's own checkout flagged: the entries of `git worktree list` that are working trees (a bare repository, a folder that is
 * gone though git has not pruned it, and the git directory git names as the main entry when the repository keeps it apart from the checkout are left out; the folder's
 * own entry is then made from what git says in the folder).
 */
async function worktreesOf(
    folder: string,
    root: string,
    head: Awaited<ReturnType<typeof folderHead>>
): Promise<GitWorktree[]> {
    const read = await gitRead(folder, ['worktree', 'list', '--porcelain']);

    // A git too old to list worktrees says no: the folder's own entry below is then the whole list.
    if (!read.ok && read.reason === 'unavailable') throw unavailable('git did not answer');

    const found: Array<{ entry: ListedWorktree; place: string }> = [];

    for (const entry of parseWorktrees(read.ok ? read.stdout : '')) {
        const place = entry.bare || entry.prunable ? undefined : await placeOf(entry.path);

        if (place && (await isOnDisk(join(place, '.git')))) found.push({ entry, place });
    }

    const dirty = await mapLimited(found, DIRTY_READS, ({ place }) => isDirty(place));
    const worktrees: GitWorktree[] = found.map(({ entry, place }, index) => ({
        // Git prints `C:/work/app` on Windows; the project's folders and the app's paths are written as the machine writes them.
        path: resolve(entry.path),
        ...(entry.branch !== undefined && { branch: entry.branch }),
        head: shortHash(entry.head),
        main: place === root,
        dirty: dirty[index] as boolean,
    }));

    if (!worktrees.some(entry => entry.main)) {
        const commit = (await gitLine(folder, ['rev-parse', 'HEAD'])) ?? '';

        worktrees.unshift({
            path: root,
            ...(head && !head.detached && { branch: head.branch }),
            head: shortHash(commit),
            main: true,
            dirty: await isDirty(folder),
        });
    }

    return worktrees;
}

/** `work` for every item, at most `limit` at a time; the answers in the order of the items. */
async function mapLimited<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
    const results: R[] = [];
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const index = next++;

            results[index] = await work(items[index] as T);
        }
    };

    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));

    return results;
}

/** The first characters of a commit's hash; none for the all-zero hash git gives a branch with no commit yet. */
export function shortHash(hash: string): string {
    return /^0*$/.test(hash) ? '' : hash.slice(0, SHORT_HASH_LENGTH);
}

/**
 * The real path of a folder that is the root of a working tree, and nothing for a folder that is not: one outside a repository, or inside one (a worktree is made of the
 * whole repository, so a folder inside it has none of its own). A git that does not answer (not there, too slow) is `unavailable`, never "no", which a caller would take for the truth.
 */
export async function workingTreeRoot(folder: string): Promise<string | undefined> {
    const [root, top] = await Promise.all([
        placeOf(folder),
        gitRead(folder, ['rev-parse', '--show-toplevel'], { diagnose: true }),
    ]);

    if (!top.ok) {
        if (root !== undefined && top.detail === 'not_found') {
            throw unavailable('Git is not installed', { reason: 'git_not_installed' });
        }
        if (top.reason === 'unavailable') throw unavailable('git did not answer');

        return undefined;
    }

    // `/var` and `/private/var` are one place on a Mac, and git prints `C:/work` on Windows: the places are compared by their real paths.
    return root !== undefined && (await placeOf(top.stdout.trim())) === root ? root : undefined;
}

/**
 * What git says about a folder (`GET /v1/projects/:id/git`). A folder counts as a repository only when it is the root of a working tree (`workingTreeRoot`). A git that does
 * not answer (not there, too slow, too much to say) is `unavailable`, never an empty answer or "no repository", which a caller would take for the truth. The reads of each
 * worktree's status run `DIRTY_READS` at a time, so a repository with many worktrees does not start a crowd of processes.
 * `baseBranch` is the folder's configured base (`pickBase`): `defaultBranch` is that branch when the repository has it.
 */
export async function folderGit(folder: string, baseBranch?: string): Promise<FolderGit> {
    const root = await workingTreeRoot(folder);

    if (!root) return { isRepository: false };

    const [head, remoteHead, all] = await Promise.all([folderHead(folder), originHead(folder), readBranches(folder)]);
    const defaultBranch = pickBase(baseBranch, all, () => pickDefaultBranch(remoteHead, all, head));
    const worktrees = await worktreesOf(folder, root, head);

    return {
        isRepository: true,
        ...head,
        ...(defaultBranch !== undefined && { defaultBranch }),
        branches: all.slice(0, MAX_GIT_BRANCHES),
        ...(all.length > MAX_GIT_BRANCHES && { truncated: true as const }),
        worktrees,
    };
}

/**
 * `folderGit` for one folder of a project, by its id: `invalid` for none, `not_found` for a folder the project does not have, `unavailable` for one gone from the disk. The
 * `defaultBranch` is the folder's base, `baseOf`: its configured base branch when the repository has it (read from the one list of branches, not a second time).
 */
export async function projectFolderGit(project: Project, folderId: string): Promise<FolderGit> {
    if (!folderId) throw invalid('The folder is not given');

    const folder = project.folders.find(candidate => candidate.id === folderId);

    if (!folder) throw notFound('Folder', folderId);

    try {
        if ((await stat(folder.path)).isDirectory()) return await folderGit(folder.path, folder.settings?.baseBranch);
    } catch (error) {
        // A git that did not answer is its own failure; the rest is a folder that is not there, or cannot be read.
        if (error instanceof CommandError) throw error;
    }

    throw unavailable(`The folder ${folder.path} is missing`);
}
