import { lineDiff } from './lineDiff';

import type { CiRun, GitChangedFile, GitCommit, GitPullRequest, GitStatus, GitStatusEntry } from '@clowdy/protocol';

/** A changed file with its text before and after; `null` where the file is not there. */
export interface DemoFile {
    path: string;
    before: string | null;
    after: string | null;
}

export interface DemoCommit extends GitCommit {
    files: DemoFile[];
}

/** One working tree of the demo: a folder's own checkout, or a worktree. */
export interface DemoCheckout {
    branch: string;
    /** Commits that the base does not have, the newest first. */
    commits: DemoCommit[];
    /** Commits of the base that are in the branch's history. */
    history: DemoCommit[];
    uncommitted: DemoFile[];
    behind?: number;
    /** The branch is on `origin`, except for this many of its newest commits. */
    unpushed?: number;
    pullRequest?: GitPullRequest;
    ci?: CiRun;
}

export interface DemoRepository {
    path: string;
    remoteUrl: string;
    checkout: DemoCheckout;
    worktrees: Array<{ path: string; checkout: DemoCheckout }>;
}

const BASE = 'origin/main';

/** A stable id of 40 hex digits for a text, so the same scenario always has the same commits. */
export function hashOf(text: string): string {
    let state = 0x811c9dc5;
    let hash = '';

    for (let round = 0; hash.length < 40; round++) {
        for (const character of `${round}:${text}`)
            state = Math.imul(state ^ character.charCodeAt(0), 0x01000193) >>> 0;

        hash += state.toString(16).padStart(8, '0');
    }

    return hash.slice(0, 40);
}

const kindOf = ({ before, after }: DemoFile) => (before === null ? 'added' : after === null ? 'deleted' : 'modified');

export function changedFile(file: DemoFile, untracked = false): GitChangedFile {
    const side = (text: string | null) => (text === null ? `000000:${'0'.repeat(40)}` : `100644:${hashOf(text)}`);

    return {
        path: file.path,
        kind: kindOf(file),
        ...(untracked && kindOf(file) === 'added' && { untracked: true as const }),
        ...lineDiff(file.before, file.after),
        revision: `${side(file.before)}:${side(file.after)}`,
    };
}

/** Several changes of the same files as one: each file from its first text to its last. */
export function combine(changes: readonly DemoFile[]): DemoFile[] {
    const files = new Map<string, DemoFile>();

    for (const change of changes) {
        const known = files.get(change.path);

        files.set(change.path, known ? { ...known, after: change.after } : change);
    }

    return [...files.values()].filter(file => file.before !== file.after).sort((a, b) => a.path.localeCompare(b.path));
}

/** What the branch changed, without what is not committed. */
export const branchFiles = ({ commits }: DemoCheckout) => combine(commits.toReversed().flatMap(commit => commit.files));

export const headOf = ({ commits, history }: DemoCheckout) => commits[0]?.sha ?? history[0]!.sha;

const plain = ({ files: _files, ...commit }: DemoCommit): GitCommit => commit;

export function statusOf(checkout: DemoCheckout, isWorktree: boolean, fetchedAt: number): GitStatus {
    const { branch, commits, history, uncommitted, behind = 0, unpushed } = checkout;
    const base = history[0]!.sha;

    return {
        isRepository: true,
        head: { kind: 'branch', name: branch, commit: headOf(checkout) },
        ...(unpushed !== undefined && {
            upstream: { name: `origin/${branch}`, ahead: unpushed, behind: isWorktree ? 0 : behind },
        }),
        origin: true,
        lastFetchedAt: fetchedAt,
        entries: uncommitted.map(
            (file): GitStatusEntry =>
                file.before === null
                    ? { path: file.path, untracked: true }
                    : { path: file.path, unstaged: kindOf(file) }
        ),
        base: {
            state: 'ready',
            name: BASE,
            commit: base,
            mergeBase: base,
            ahead: commits.length,
            behind,
            commits: commits.map(plain),
        },
        ...(!isWorktree && commits.length === 0 && { atDefaultBase: true as const }),
        ...(isWorktree && { mainWorktree: { branch: 'main', ahead: commits.length } }),
    };
}

/** The files of a scope (`GitScope`), and what they are counted from. */
export function scopeOf(
    checkout: DemoCheckout,
    scope: string
): { files: DemoFile[]; from: string; commit?: GitCommit } | undefined {
    const base = checkout.history[0]!.sha;

    if (scope === 'uncommitted') return { files: checkout.uncommitted, from: headOf(checkout) };
    if (scope === 'branch') return { files: branchFiles(checkout), from: base };
    if (scope === 'all') return { files: combine([...branchFiles(checkout), ...checkout.uncommitted]), from: base };

    // `turn:<start>:<end>`, what one run changed: the scenario ends a run with a commit, or with what is not committed.
    if (scope.startsWith('turn:')) {
        const [, start, end] = scope.split(':');
        const commit = checkout.commits.find(({ sha }) => sha === end);

        return { files: commit?.files ?? checkout.uncommitted, from: start! };
    }

    if (!scope.startsWith('commit:')) return undefined;

    const all = [...checkout.commits, ...checkout.history];
    const index = all.findIndex(commit => commit.sha.startsWith(scope.slice('commit:'.length)));
    const found = all[index];

    return found && { files: found.files, from: all[index + 1]?.sha ?? found.sha, commit: plain(found) };
}

export const plainCommits = (checkout: DemoCheckout) => [...checkout.commits, ...checkout.history].map(plain);
