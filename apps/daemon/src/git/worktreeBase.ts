import { gitRead } from '../domain/git';

import type { WorkspaceRecord } from '../db/workspaces';

/**
 * The comparison branch the person chose in Source control, which the work of a worktree may have landed in. The worktree's own branch, `origin/<branch>` too, says nothing about where the
 * work landed, so choosing it to see what is not pushed counts for nothing here.
 */
export function chosenBase(
    record: Pick<WorkspaceRecord, 'branch' | 'comparisonBase'> | undefined,
    checkedOut?: string
): string | undefined {
    const chosen = record?.comparisonBase;
    if (!chosen) return undefined;
    const names = [chosen, chosen.slice(chosen.indexOf('/') + 1)];

    return [record.branch, checkedOut].some(branch => branch !== undefined && names.includes(branch))
        ? undefined
        : chosen;
}

/** A ref's commit, null when both names are absent, undefined when Git could not verify them. */
export async function readWorktreeBase(folder: string, name: string): Promise<string | null | undefined> {
    const local = `refs/heads/${name}`;
    const remote = `refs/remotes/${name}`;
    // for-each-ref succeeds with empty output for absent refs, but also skips broken refs with a warning.
    // Only a read without warnings can establish absence.
    const result = await gitRead(folder, ['for-each-ref', '--format=%(refname)%00%(objectname)', local, remote], {
        rejectStderr: true,
    });
    if (!result.ok) return undefined;
    const found = new Map<string, string>();
    for (const line of result.stdout.split('\n')) {
        if (!line) continue;
        const separator = line.indexOf('\0');
        if (separator < 0) return undefined;
        const ref = line.slice(0, separator);
        if (ref !== local && ref !== remote) continue;
        const commit = line.slice(separator + 1);
        if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit) || found.has(ref)) return undefined;
        found.set(ref, commit);
    }
    return found.get(local) ?? found.get(remote) ?? null;
}

/** Keep an existing recorded base; only a definitively absent one may fall back to the folder's current base. */
export async function resolveWorktreeBase(
    recorded: string | undefined,
    readFallback: () => string | undefined | Promise<string | undefined>,
    read: (name: string) => Promise<string | null | undefined>
): Promise<{ name: string; commit: string } | undefined> {
    if (recorded !== undefined) {
        const commit = await read(recorded);
        if (commit === undefined) return undefined;
        if (commit !== null) return { name: recorded, commit };
    }
    const fallback = await readFallback();
    if (fallback === undefined || fallback === recorded) return undefined;
    const commit = await read(fallback);
    return commit ? { name: fallback, commit } : undefined;
}

/** The base that has the work: the chosen one (`chosenBase`), else the one the worktree was made from. When neither has it, the chosen one is what the work is missing in. */
export async function landedBase<T extends boolean | undefined>(
    chosen: string | undefined,
    recorded: string | undefined,
    readFallback: () => string | undefined | Promise<string | undefined>,
    read: (name: string) => Promise<string | null | undefined>,
    contains: (commit: string) => Promise<T>
): Promise<{ name: string; commit: string; merged: T } | undefined> {
    const first = await resolveWorktreeBase(chosen, () => undefined, read);
    const inFirst = first && { ...first, merged: await contains(first.commit) };
    if (inFirst?.merged) return inFirst;
    const second = await resolveWorktreeBase(recorded, readFallback, read);
    const inSecond = second && { ...second, merged: await contains(second.commit) };

    return inSecond?.merged || !inFirst ? inSecond : inFirst;
}
