import type { Chat } from '@clowdy/protocol';

export type ReadyWorkspaceTokens = ReadonlyMap<string, string>;

const EMPTY_SET: ReadonlySet<string> = new Set();

/** Active chats whose worktree is marked ready, keyed by workspace ID with its path token. */
export function readyWorkspaceTokens(chats: Iterable<Chat>): Map<string, string> {
    const entries = new Map<string, string>();
    for (const chat of chats) {
        if (chat.archivedAt === undefined && chat.workspace?.ready) {
            entries.set(chat.workspace.id, `${chat.workspace.id}\0${chat.workspace.path}`);
        }
    }
    return entries;
}

/** Ready workspaces not yet confirmed by a worktree read since becoming ready or changing path. */
export function unsettledWorkspaceIds(
    ready: ReadyWorkspaceTokens,
    settled: ReadyWorkspaceTokens | undefined
): ReadonlySet<string> {
    const unsettled = new Set<string>();
    for (const [id, token] of ready) {
        if (settled?.get(id) !== token) unsettled.add(id);
    }
    return unsettled.size === 0 ? EMPTY_SET : unsettled;
}

export function sameReadyTokens(a: ReadyWorkspaceTokens, b: ReadyWorkspaceTokens): boolean {
    if (a.size !== b.size) return false;
    for (const [id, token] of a) {
        if (b.get(id) !== token) return false;
    }
    return true;
}

/** Drop entries whose workspace stopped being ready or changed path, keeping unchanged state intact. */
export function retainSettledTokens(settled: ReadyWorkspaceTokens, ready: ReadyWorkspaceTokens): ReadyWorkspaceTokens {
    let changed = false;
    const next = new Map<string, string>();
    for (const [id, token] of settled) {
        if (ready.get(id) === token) next.set(id, token);
        else changed = true;
    }
    return changed ? next : settled;
}
