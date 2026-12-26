import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { MAX_GIT_COMMITS, MAX_GIT_STATUS_ENTRIES } from '@clowdy/protocol';

import { cachedGitRead, gitAnswer, gitRead, gitRecords } from '../domain/git';
import { unavailable } from '../errors';
import { TtlCache } from '../lib/cache';
import { lastFetchedAt } from './lastFetch';
import { acquirePrivateIndex, resolveGitDirsFast } from './privateIndex';
import {
    baseOf,
    isOnDisk,
    keptAheadBehind,
    keptIsMerged,
    keptMergeBase,
    type RefsSnapshot,
    readRefsSnapshot,
    rebaseUnderWay,
    STATUS_TIMEOUT_MS,
    workingTreeRoot,
} from './state';

import type {
    GitBase,
    GitChangeKind,
    GitCommit,
    GitCommitAuthor,
    GitHead,
    GitStatus,
    GitStatusEntry,
    GitUpstream,
} from '@clowdy/protocol';
import type { Place } from '../domain/places';

/** How many records of `status -z` are read: the branch's four header lines and, for each entry, its record and the second one a rename has, plus one entry to know it was cut. */
const STATUS_RECORDS = 4 + 2 * (MAX_GIT_STATUS_ENTRIES + 1);

/** What a place's base is asked for: the branch the person's pull request is for, when there is one. */
export interface BaseOptions {
    /** A branch name (`main`, `origin/next`), tried before the worktree's own base and the folder's. The pull request of the branch names it (Stage 2). */
    base?: string;
    /** During base sync, resolve origin branch names against their local counterparts too. */
    syncBase?: boolean;
    /** An update confirmed this origin branch was deleted; ignore its stale tracking ref. */
    localOnly?: string;
}

/**
 * The commit a ref or a hash is at, nothing when it is not there; `unavailable` when git did not answer, which is never taken for "not there" (an unborn HEAD, a missing
 * base). `ref` is a full ref name or a hash: a revision expression (`main~1`, `@{u}`) is never passed.
 */
export async function commitAt(cwd: string, ref: string): Promise<string | undefined> {
    return gitAnswer(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
}

/** Whether `ancestor` is `descendant` or one of the commits it is built on. */
export async function isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
    return (await gitRead(cwd, ['merge-base', '--is-ancestor', ancestor, descendant])).ok;
}

/** The short name of a full ref: `refs/heads/main` is `main`, `refs/remotes/origin/main` is `origin/main`. */
function shortRef(ref: string): string {
    return ref.replace(/^refs\/(?:heads|remotes)\//, '');
}

/** A commit that HEAD is at, nothing for a branch with no commit yet. */
export function headCommit(cwd: string): Promise<string | undefined> {
    return commitAt(cwd, 'HEAD');
}

/** What a ref's name may not have (`git check-ref-format`): control characters and spaces, `~ ^ : ? * [ \`, `..` and `@{`. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: a ref name may not have control characters
const NOT_A_REF_NAME = /[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{/;

/** What a base resolves to: its short name, exact ref when present, and commit. */
interface ResolvedRef {
    name: string;
    commit: string;
    ref?: string;
}

function resolvedRef(ref: string, commit: string): ResolvedRef {
    return { name: shortRef(ref), commit, ref };
}

/**
 * The ref a base name means. A full ref (`refs/...`) is taken as it is. A name that is a local branch is `origin/<name>` when that
 * is where the local branch is or behind where it is (the person has not pulled; the remote's is the base that counts), and the local branch when it is ahead or has
 * diverged (its own commits are the base's). A name that is a remote branch already (`origin/main`) is taken as it is. A bare name with no local branch is `origin/<name>`.
 * Last, a hash is a commit. The refs are spelled out, `refs/heads/<name>` and `refs/remotes/<name>`, since a tag may be called `main` too.
 */
export async function resolveRef(cwd: string, name: string, refs?: RefsSnapshot): Promise<ResolvedRef | undefined> {
    // Only a name a ref can have: `main~1` or `main^` would be read as a revision, and a name starting with `-` as an option.
    if (name === '' || name.startsWith('-') || NOT_A_REF_NAME.test(name)) return undefined;

    if (name.startsWith('refs/')) {
        if (refs) {
            if (name.startsWith('refs/heads/')) {
                const commit = refs.heads.get(name.slice('refs/heads/'.length));
                if (commit) return resolvedRef(name, commit);
                if (refs.clean) return undefined;
            } else if (name.startsWith('refs/remotes/')) {
                const commit = refs.remotes.get(name.slice('refs/remotes/'.length));
                if (commit) return resolvedRef(name, commit);
                if (refs.clean) return undefined;
            }
        }
        const commit = await commitAt(cwd, name);

        return commit ? resolvedRef(name, commit) : undefined;
    }

    const localRef = `refs/heads/${name}`;
    const remoteRef = `refs/remotes/${name}`;
    const trackedRef = `refs/remotes/origin/${name}`;
    let local: string | undefined;
    let remote: string | undefined;
    let tracked: string | undefined;

    if (refs?.clean) {
        local = refs.heads.get(name);
        remote = refs.remotes.get(name);
        tracked = refs.remotes.get(`origin/${name}`);
    } else {
        [local, remote, tracked] = await Promise.all([
            commitAt(cwd, localRef),
            commitAt(cwd, remoteRef),
            commitAt(cwd, trackedRef),
        ]);
    }

    if (local) {
        if (tracked && (tracked === local || (await keptIsMerged(cwd, local, tracked))))
            return resolvedRef(trackedRef, tracked);

        return resolvedRef(localRef, local);
    }

    if (remote) return resolvedRef(remoteRef, remote);

    if (tracked) return resolvedRef(trackedRef, tracked);

    if (/^[0-9a-f]{7,40}$/i.test(name)) {
        const commit = await commitAt(cwd, name);

        return commit ? { name: commit.slice(0, 7), commit } : undefined;
    }

    return undefined;
}

/** What the comparison of HEAD with the base comes to before anything is counted: the merge base, or why there is none. */
export type MergeBase =
    | (ResolvedRef & { state: 'ready'; mergeBase: string; head: string })
    | Exclude<GitBase, { state: 'ready' }>;

/**
 * HEAD's merge base with the place's base. An explicit worktree comparison is authoritative, even if missing. Otherwise the base is the first that resolves (`resolveRef`): the branch asked for (`options.base`), the base the worktree was
 * made from (`WorkspaceRecord.base`), the folder's own (`baseOf`: its configured base branch, else the default branch). A branch with no commit is `unborn`, a repository
 * with nothing to compare with is `no_base`, and a base that shares no history with HEAD is `no_merge_base`.
 */
export async function mergeBaseOf(
    place: Place,
    options: BaseOptions = {},
    listing?: { head: string; defaultBase?: string; resolve: (name: string) => Promise<ResolvedRef | undefined> }
): Promise<MergeBase> {
    const cwd = place.path;
    const head = listing?.head ?? (await headCommit(cwd));

    if (!head) return { state: 'unborn' };

    let refsPromise: Promise<RefsSnapshot> | undefined;
    const loadRefs = () => {
        refsPromise ??= readRefsSnapshot(cwd);
        return refsPromise;
    };
    const resolve = listing?.resolve ?? (async (name: string) => resolveRef(cwd, name, await loadRefs()));
    const resolveBase = (name: string) => {
        const branch = name.replace(/^(?:refs\/remotes\/)?origin\//, '');
        if (branch === options.localOnly) return resolve(`refs/heads/${branch}`);
        return resolve(options.syncBase ? branch : name);
    };
    const sharedCommit = (commit: string) => (commit === head ? head : keptMergeBase(cwd, commit, head));
    const withMergeBase = async (base: ResolvedRef): Promise<MergeBase> => {
        const mergeBase = await sharedCommit(base.commit);
        if (mergeBase) return { state: 'ready', ...base, mergeBase, head };
        // The list of refs names a commit without looking whether the repository has it.
        if (!(await commitAt(cwd, base.commit))) return { state: 'no_base', name: base.name };
        return { state: 'no_merge_base', name: base.name, commit: base.commit };
    };
    const explicit = place.workspace?.comparisonBase;
    if (explicit) {
        const base = await resolveBase(explicit);
        if (!base) return { state: 'no_base', name: explicit };
        return withMergeBase(base);
    }
    const asked = [options.base, place.workspace?.base].filter(
        (name): name is string => name !== undefined && name !== ''
    );
    let base: ResolvedRef | undefined;

    for (const name of asked) {
        base = await resolveBase(name);

        if (base) break;
    }

    if (!base) {
        // The folder's own base reads the repository's branches, which a worktree shares with its folder: the place's path is read, so a folder that moved does not matter.
        const fallback = listing
            ? listing.defaultBase
            : await baseOf({ ...place.folder, path: cwd }, { refs: await loadRefs() });

        if (fallback && !asked.includes(fallback)) base = await resolveBase(fallback);

        if (!base) {
            const name = asked[0] ?? fallback;

            return name === undefined ? { state: 'no_base' } : { state: 'no_base', name };
        }
    }

    return withMergeBase(base);
}

/** A read of git that must have an answer to go on: where git said nothing, it did not answer. */
function required<T>(value: T | undefined): T {
    if (value === undefined) throw unavailable('git did not answer');

    return value;
}

/** Log format carrying hash, author name/email, timestamp, subject, and body. */
export const GIT_COMMIT_DETAIL_FORMAT = '%H%x1f%an%x1f%ae%x1f%ct%x1f%s%x1f%b';

const CO_AUTHOR_LINE = /^\s*co-authored-by:\s*(.+?)\s*$/i;
const NAME_AND_EMAIL = /^(.*?)\s*<([^>]+)>\s*$/;

function parseCoAuthorLine(raw: string): GitCommitAuthor | undefined {
    const match = NAME_AND_EMAIL.exec(raw.trim());
    if (match) {
        const name = (match[1] ?? '').trim();
        const email = (match[2] ?? '').trim();
        if (!name && !email) return undefined;
        return { name: name || email, ...(email !== '' && { email }) };
    }
    const name = raw.trim();
    return name ? { name } : undefined;
}

function samePerson(a: GitCommitAuthor, b: GitCommitAuthor): boolean {
    if (a.email && b.email) return a.email.toLowerCase() === b.email.toLowerCase();
    return a.name.toLowerCase() === b.name.toLowerCase() && !a.email && !b.email;
}

/** Extract unique co-authors from `Co-Authored-By:` lines, excluding the primary author. */
export function parseCoAuthors(body: string, primary: GitCommitAuthor): GitCommitAuthor[] {
    const coAuthors: GitCommitAuthor[] = [];
    for (const line of body.split(/\r?\n/)) {
        const match = CO_AUTHOR_LINE.exec(line);
        if (!match) continue;
        const parsed = parseCoAuthorLine(match[1] ?? '');
        if (!parsed || samePerson(parsed, primary)) continue;
        if (coAuthors.some(existing => samePerson(existing, parsed))) continue;
        coAuthors.push(parsed);
    }
    return coAuthors;
}

function stripCoAuthorTrailers(body: string): string | undefined {
    const kept = body
        .split(/\r?\n/)
        .filter(line => !CO_AUTHOR_LINE.test(line))
        .join('\n')
        .trim();
    return kept === '' ? undefined : kept;
}

/** The commits `git log -z --format=%H%x1f%an%x1f%ct%x1f%s` printed, newest first. */
export function parseCommits(output: string): GitCommit[] {
    return output
        .split('\0')
        .filter(record => record !== '')
        .map(record => {
            const [sha = '', author = '', time = '0', ...subject] = record.split('\x1f');

            return {
                sha,
                shortSha: sha.slice(0, 7),
                subject: subject.join('\x1f'),
                author,
                committedAt: Number(time) * 1000,
            };
        });
}

/** Parse `git log -z` records formatted with `GIT_COMMIT_DETAIL_FORMAT`. */
export function parseCommitRecords(output: string, options: { includeBody?: boolean } = {}): GitCommit[] {
    return output
        .split('\0')
        .filter(record => record !== '')
        .map(record => {
            const [sha = '', author = '', rawEmail = '', time = '0', subject = '', ...bodyParts] = record.split('\x1f');
            const email = rawEmail.trim();
            const rawBody = bodyParts.join('\x1f');
            const coAuthors = parseCoAuthors(rawBody, { name: author, ...(email !== '' && { email }) });
            const body = options.includeBody ? stripCoAuthorTrailers(rawBody) : undefined;

            return {
                sha,
                shortSha: sha.slice(0, 7),
                subject,
                ...(body !== undefined && { body }),
                author,
                ...(email !== '' && { authorEmail: email }),
                ...(coAuthors.length > 0 && { coAuthors }),
                committedAt: Number(time) * 1000,
            };
        });
}

/** Read full commit metadata for one commit SHA. */
export async function readCommitDetails(cwd: string, commit: string): Promise<GitCommit | undefined> {
    const read = await gitRead(
        cwd,
        ['log', '-n', '1', '-z', '--no-color', '--no-show-signature', `--format=${GIT_COMMIT_DETAIL_FORMAT}`, commit],
        { parsed: true }
    );

    if (!read.ok) return undefined;

    return parseCommitRecords(read.stdout, { includeBody: true })[0];
}

/** Commit list between two full commit OIDs is immutable; cached for 10 minutes. */
const COMMIT_LOG_KEEP_MS = 10 * 60_000;
const commitLogReads = new TtlCache<GitCommit[]>({ limit: 512 });

/** How the branch stands against its base: `mergeBaseOf`, with the commits counted and listed when there is a base. */
export async function readBase(place: Place, options: BaseOptions = {}): Promise<GitBase> {
    const merged = await mergeBaseOf(place, options);

    if (merged.state !== 'ready') return merged;

    const { name, commit, mergeBase, head } = merged;
    const cwd = place.path;
    const [{ behind, ahead }, commits] = await Promise.all([
        keptAheadBehind(cwd, commit, head),
        commit === head
            ? Promise.resolve<GitCommit[]>([])
            : cachedGitRead(commitLogReads, `${cwd}\0${commit}\0${head}`, async () => {
                  const log = await gitRead(
                      cwd,
                      [
                          'log',
                          '-z',
                          '--no-color',
                          '--no-show-signature',
                          `--max-count=${MAX_GIT_COMMITS}`,
                          `--format=${GIT_COMMIT_DETAIL_FORMAT}`,
                          `${commit}..${head}`,
                      ],
                      { parsed: true }
                  );
                  if (!log.ok) throw unavailable('git did not answer');
                  return { value: parseCommitRecords(log.stdout), keepMs: COMMIT_LOG_KEEP_MS };
              }),
    ]);

    return { state: 'ready', name, commit, mergeBase, ahead, behind, commits };
}

/** What `git status --porcelain=v2 --branch -z` says, before it is made into a `GitStatus`. */
export interface ParsedStatus {
    /** `# branch.oid`: the commit HEAD is at; absent for a branch with no commit yet (`(initial)`). */
    commit?: string;
    /** `# branch.head`: the branch's name; absent on a detached HEAD. */
    branch?: string;
    upstream?: GitUpstream;
    entries: GitStatusEntry[];
}

const KINDS: Record<string, GitChangeKind> = {
    A: 'added',
    M: 'modified',
    D: 'deleted',
    R: 'renamed',
    C: 'copied',
    T: 'typechange',
    U: 'conflicted',
};

/** A status letter of git (`M`, `A`, `D`, `R`, `C`, `T`, `U`) as a change; `.` (nothing) and a letter git may add one day are none. */
export function kindOf(letter: string | undefined): GitChangeKind | undefined {
    return letter === undefined ? undefined : KINDS[letter];
}

/** The first `count` space-separated fields of a record and what follows them, which is a path and may have spaces in it. */
function fieldsOf(record: string, count: number): string[] {
    const fields: string[] = [];
    let start = 0;

    for (let index = 0; index < count; index++) {
        const end = record.indexOf(' ', start);

        if (end === -1) return [];

        fields.push(record.slice(start, end));
        start = end + 1;
    }

    return [...fields, record.slice(start)];
}

/**
 * The NUL-separated records of `git status --porcelain=v2 --branch -z`: `# branch.*` headers, then `1` (changed), `2` (renamed or copied, followed by the record of its
 * old path), `u` (unmerged) and `?` (untracked) entries. An ignored entry (`!`) and a header this does not know are skipped.
 */
export function parseStatus(records: readonly string[]): ParsedStatus {
    const parsed: ParsedStatus = { entries: [] };
    let upstream: string | undefined;
    let counts: { ahead: number; behind: number } | undefined;

    for (let index = 0; index < records.length; index++) {
        const record = records[index]!;

        if (record.startsWith('# branch.oid ')) {
            const commit = record.slice('# branch.oid '.length);

            if (commit !== '(initial)') parsed.commit = commit;
        } else if (record.startsWith('# branch.head ')) {
            const branch = record.slice('# branch.head '.length);

            if (branch !== '(detached)') parsed.branch = branch;
        } else if (record.startsWith('# branch.upstream ')) {
            upstream = record.slice('# branch.upstream '.length);
        } else if (record.startsWith('# branch.ab ')) {
            const found = /^\+(\d+) -(\d+)$/.exec(record.slice('# branch.ab '.length));

            if (found) counts = { ahead: Number(found[1]), behind: Number(found[2]) };
        } else if (record.startsWith('1 ') || record.startsWith('2 ')) {
            const fields = fieldsOf(record, record.startsWith('1 ') ? 8 : 9);
            const xy = fields[1];
            const path = fields.at(-1);

            if (xy === undefined || path === undefined) continue;

            const staged = kindOf(xy[0]);
            const unstaged = kindOf(xy[1]);
            const oldPath = record.startsWith('2 ') ? records[++index] : undefined;

            parsed.entries.push({
                path,
                ...(oldPath !== undefined && { oldPath }),
                ...(staged && { staged }),
                ...(unstaged && { unstaged }),
            });
        } else if (record.startsWith('u ')) {
            const path = fieldsOf(record, 10).at(-1);

            if (path !== undefined) parsed.entries.push({ path, unstaged: 'conflicted' });
        } else if (record.startsWith('? ')) {
            parsed.entries.push({ path: record.slice(2), untracked: true });
        }
    }

    // `# branch.ab` is left out for an upstream that is named but gone.
    if (upstream !== undefined)
        parsed.upstream = {
            name: upstream,
            ahead: counts?.ahead ?? 0,
            behind: counts?.behind ?? 0,
            ...(counts === undefined && { gone: true as const }),
        };

    return parsed;
}

/** Whether the repository has a remote called `origin`. */
async function hasOrigin(cwd: string): Promise<boolean> {
    const remotes = await gitRead(cwd, ['remote']);

    return remotes.ok && remotes.stdout.split('\n').some(name => name.trim() === 'origin');
}

const STATUS_PORCELAIN_V2_NORMAL = [
    'status',
    '--porcelain=v2',
    '--branch',
    '-z',
    '--untracked-files=normal',
    '--ahead-behind',
];
const STATUS_PORCELAIN_V2_ALL = [
    'status',
    '--porcelain=v2',
    '--branch',
    '-z',
    '--untracked-files=all',
    '--ahead-behind',
];
const MAX_EXPANDED_UNTRACKED_DIRS = 50;

/**
 * Runs `status --porcelain=v2 --branch -z --ahead-behind` using `--untracked-files=normal` with a private index copy
 * so git's `UNTR` untracked cache stays active (git disables `UNTR` under `--untracked-files=all`, turning a 95 ms
 * read on a 68k-file tree into 380 ms). When any untracked directories (`? dir/`) are reported, only those directories
 * are expanded with `git ls-files --others --exclude-standard -z` so the returned entries match `--untracked-files=all`.
 */
async function readStatusRecords(cwd: string) {
    const lease = await acquirePrivateIndex(cwd);
    let read;
    if (lease) {
        let failed = false;
        try {
            read = await gitRecords(cwd, [...lease.configArgs, ...STATUS_PORCELAIN_V2_NORMAL], {
                maxRecords: STATUS_RECORDS,
                timeoutMs: STATUS_TIMEOUT_MS,
                parsed: true,
                env: lease.env,
            });
            if (!read.ok || !lease.intact()) {
                failed = true;
                if (!read.ok && read.reason !== 'failed') return read;
                read = undefined;
            }
        } finally {
            lease.release(failed);
        }
        if (!read) await lease.invalidate();
    }

    if (!read) {
        read = await gitRecords(cwd, STATUS_PORCELAIN_V2_ALL, {
            maxRecords: STATUS_RECORDS,
            timeoutMs: STATUS_TIMEOUT_MS,
            parsed: true,
        });
        return read;
    }

    if (read.truncated) return read;

    const untrackedDirs: string[] = [];
    for (const record of read.records) {
        if (record.startsWith('? ') && record.endsWith('/')) {
            untrackedDirs.push(record.slice(2));
        }
    }
    if (untrackedDirs.length === 0) return read;

    if (untrackedDirs.length > MAX_EXPANDED_UNTRACKED_DIRS) {
        return gitRecords(cwd, STATUS_PORCELAIN_V2_ALL, {
            maxRecords: STATUS_RECORDS,
            timeoutMs: STATUS_TIMEOUT_MS,
            parsed: true,
        });
    }

    let baseEntries = 0;
    for (let index = 0; index < read.records.length; index++) {
        const record = read.records[index]!;
        if (record.startsWith('# ')) continue;
        if (record.startsWith('2 ')) {
            baseEntries++;
            index++;
            continue;
        }
        if (record.startsWith('? ') && record.endsWith('/')) continue;
        baseEntries++;
    }
    const remaining = Math.max(1, MAX_GIT_STATUS_ENTRIES + 1 - baseEntries);
    const expanded = await gitRecords(
        cwd,
        // The names are taken as they are: a folder may be called `:x` or `[a]`, which is a pattern to git.
        ['--literal-pathspecs', 'ls-files', '--others', '--exclude-standard', '-z', '--', ...untrackedDirs],
        {
            maxRecords: remaining,
            timeoutMs: STATUS_TIMEOUT_MS,
            parsed: true,
        }
    );
    if (!expanded.ok) {
        return gitRecords(cwd, STATUS_PORCELAIN_V2_ALL, {
            maxRecords: STATUS_RECORDS,
            timeoutMs: STATUS_TIMEOUT_MS,
            parsed: true,
        });
    }

    const byDir = new Map<string, string[]>(untrackedDirs.map(dir => [dir, []]));
    for (const path of expanded.records) {
        for (const dir of untrackedDirs) {
            if (path === dir || path.startsWith(dir)) {
                byDir.get(dir)!.push(path);
                break;
            }
        }
    }
    const merged: string[] = [];
    for (const record of read.records) {
        if (record.startsWith('? ') && record.endsWith('/')) {
            const list = byDir.get(record.slice(2));
            if (list) {
                for (const path of list) merged.push(`? ${path}`);
                continue;
            }
        }
        merged.push(record);
    }

    return { ok: true as const, records: merged, truncated: expanded.truncated };
}

/**
 * What git says of a place (`GET /v1/projects/:id/git/status`): its branch and upstream, its uncommitted files (one `status --porcelain=v2 --branch -z
 * --untracked-files=all`, read as it comes and stopped at `MAX_GIT_STATUS_ENTRIES` entries), how far it is from its base (`readBase`) and when the repository last fetched
 * (`lastFetchedAt`, the time of a file). Nothing is fetched, and the user's index is not locked. A place that is not the root of a working tree is `isRepository: false`; a git that does not answer is `unavailable`.
 */
export async function placeStatus(place: Place, options: BaseOptions = {}): Promise<GitStatus> {
    const cwd = place.path;

    if (!(await workingTreeRoot(cwd))) return { isRepository: false };

    const [status, origin, base, fetched, merging] = await Promise.all([
        readStatusRecords(cwd),
        hasOrigin(cwd),
        readBase(place, options),
        lastFetchedAt(cwd),
        mergeUnderWay(cwd),
    ]);

    if (!status.ok) throw unavailable('git did not answer');

    const { commit, branch, upstream, entries } = parseStatus(status.records);
    const rebasing = branch === undefined && (await rebaseUnderWay(cwd));
    const head: GitHead =
        branch === undefined
            ? { kind: 'detached', commit: commit ?? '' }
            : commit === undefined
              ? { kind: 'unborn', name: branch }
              : { kind: 'branch', name: branch, commit };
    const mainWorktree = place.workspace && head.kind === 'branch' ? await compareMainWorktree(place, head) : undefined;
    const atDefaultBase =
        head.kind === 'branch' &&
        base.state === 'ready' &&
        base.ahead === 0 &&
        base.behind === 0 &&
        (await isDefaultComparison(place, head.name, base.name));
    const truncated = status.truncated || entries.length > MAX_GIT_STATUS_ENTRIES;

    return {
        isRepository: true,
        head,
        ...(upstream && { upstream }),
        origin,
        // A repository with no `origin` has nothing to fetch it from: what another remote wrote to `FETCH_HEAD` is not said.
        ...(origin && fetched !== undefined && { lastFetchedAt: fetched }),
        entries: entries.slice(0, MAX_GIT_STATUS_ENTRIES),
        ...(truncated && { truncated: true as const }),
        ...(merging && { merging }),
        ...(rebasing && { rebasing: true as const }),
        base,
        ...(atDefaultBase && { atDefaultBase: true as const }),
        ...(mainWorktree && { mainWorktree }),
    };
}

/** An origin tracking ref can stand for the default comparison of the same name. */
async function isDefaultComparison(place: Place, branch: string, base: string): Promise<boolean> {
    const tracking = `origin/${branch}`;
    if (base !== branch && base !== tracking) return false;

    try {
        const defaultBranch = await baseOf({ ...place.folder, path: place.path });
        if (defaultBranch === branch && base === branch) return true;
        if (defaultBranch !== branch && defaultBranch !== tracking) return false;

        // A local branch can also be named origin/<branch>; keep the comparison visible if that name is ambiguous.
        return (await commitAt(place.path, `refs/heads/${tracking}`)) === undefined;
    } catch {
        return false;
    }
}

/** Compare the pinned worktree HEAD with the branch actually checked out in the folder. */
async function compareMainWorktree(
    place: Place,
    head: Extract<GitHead, { kind: 'branch' }>
): Promise<{ branch: string; ahead: number } | undefined> {
    try {
        const ref = await gitAnswer(place.folder.path, ['symbolic-ref', '--quiet', 'HEAD']);
        if (!ref?.startsWith('refs/heads/')) return undefined;
        const branch = ref.slice('refs/heads/'.length);
        if (!branch || branch === head.name) return undefined;
        const target = await commitAt(place.path, `refs/heads/${branch}`);
        if (!target) return undefined;
        const count = await gitAnswer(place.path, ['rev-list', '--count', `${target}..${head.commit}`]);
        if (!count || !/^\d+$/.test(count)) return undefined;
        return { branch, ahead: Number(count) };
    } catch {
        return undefined;
    }
}

/** A merge that is in progress, with how many paths are still unmerged and the first line of the message git prepared. Nothing when no merge is. */
async function mergeUnderWay(cwd: string): Promise<{ conflicts: number; subject?: string } | undefined> {
    const dirs = await resolveGitDirsFast(cwd);
    if (dirs) {
        if (!(await isOnDisk(join(dirs.gitDir, 'MERGE_HEAD')))) return undefined;
        const [unmerged] = await Promise.all([
            gitRead(cwd, ['diff', '--name-only', '--diff-filter=U', '-z'], { parsed: true }),
        ]);
        const conflicts = unmerged.ok ? unmerged.stdout.split('\0').filter(path => path !== '').length : 0;
        const subject = mergeSubject(cwd, join(dirs.gitDir, 'MERGE_MSG'));
        return { conflicts, ...(subject && { subject }) };
    }

    const head = await gitRead(cwd, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']);

    if (!head.ok || head.stdout.trim() === '') return undefined;

    const [unmerged, message] = await Promise.all([
        gitRead(cwd, ['diff', '--name-only', '--diff-filter=U', '-z'], { parsed: true }),
        gitRead(cwd, ['rev-parse', '--git-path', 'MERGE_MSG']),
    ]);
    const conflicts = unmerged.ok ? unmerged.stdout.split('\0').filter(path => path !== '').length : 0;
    const subject = message.ok ? mergeSubject(cwd, message.stdout.trim()) : undefined;

    return { conflicts, ...(subject && { subject }) };
}

/** The first line of `MERGE_MSG` that is a line of the message, not a comment git leaves in it. Nothing when the file cannot be read. */
function mergeSubject(cwd: string, gitPath: string): string | undefined {
    if (gitPath === '') return undefined;

    try {
        const text = readFileSync(isAbsolute(gitPath) ? gitPath : join(cwd, gitPath), 'utf8');
        const line = text.split('\n').find(candidate => candidate.trim() !== '' && !candidate.startsWith('#'));

        return line === undefined ? undefined : line.trim().slice(0, 240);
    } catch {
        return undefined;
    }
}
