import { existsSync } from 'node:fs';
import { localAutomationRef } from '@clowdy/protocol';

import { gitAnswer, gitRead } from '../domain/git';
import { fetchFromOrigin } from '../domain/workspaces';
import { conflict } from '../errors';
import { lastPushed, rememberPushed, setPushBranch } from '../git/pushBranch';

import type { AutomationCheckout } from '@clowdy/protocol';
import type { GitNetwork } from '../github/gitTransport';

/** Why a run does not work on the commit it is about, for people. These name nothing of the device, so Cloud shows them too. */
export const CHECKOUT_REASONS = {
    gone: 'The commit could not be fetched from origin. It may have been replaced, so start the run again',
    changed: 'The worktree of this chat has changes that are not committed, and the pull request has a newer commit',
    ahead: 'The worktree of this chat has commits that are not in the pull request, and the two went different ways',
    blocked: 'The worktree of this chat could not be moved to the commit of the pull request',
} as const;

const SWITCH_TIMEOUT_MS = 5 * 60_000;

const hasCommit = async (root: string, commit: string) =>
    (await gitRead(root, ['cat-file', '-e', `${commit}^{commit}`])).ok;

/** Makes sure that the repository has the commit, and that the local ref says which one it is. Nothing of it is checked out. */
export async function fetchCheckout(
    root: string,
    { ref, commit }: AutomationCheckout,
    network: GitNetwork | undefined,
    signal: AbortSignal
): Promise<void> {
    const local = localAutomationRef(ref);
    if (!(await hasCommit(root, commit))) await fetchFromOrigin(root, `+${ref}:${local}`, network, signal);
    // The pull request has moved on since, or its ref is slower than the event.
    if (!(await hasCommit(root, commit))) await fetchFromOrigin(root, commit, network, signal);
    if (!(await hasCommit(root, commit)) || !(await gitRead(root, ['update-ref', local, commit])).ok)
        throw conflict(CHECKOUT_REASONS.gone);
}

/** The worktree stands on the commit: a push goes to the branch of the pull request from now on. */
export async function standOnCheckout(path: string, branch: string, checkout: AutomationCheckout): Promise<void> {
    await setPushBranch(path, branch, checkout.branch);
    await rememberPushed(path, checkout.commit);
}

/**
 * Brings the worktree of a chat that goes on to the newest commit of its pull request. Work that is nowhere else is never thrown away: commits that the new one is a part of stay
 * on top of it, and everything else that is in the way ends the run.
 */
export async function moveToCheckout(
    root: string,
    path: string,
    branch: string,
    checkout: AutomationCheckout
): Promise<void> {
    const { commit } = checkout;
    const own = `refs/heads/${branch}`;
    const tip = await gitAnswer(root, ['rev-parse', '--verify', '--quiet', `${own}^{commit}`]);
    // Somebody removed the worktree. The next turn of the chat makes it again from its branch.
    const isThere = existsSync(path);
    const head = isThere ? await gitAnswer(path, ['symbolic-ref', '--quiet', 'HEAD']) : own;
    const pushed = isThere ? await lastPushed(path) : undefined;
    const count = await gitAnswer(root, [
        'rev-list',
        '--count',
        ...(tip ? [tip] : []),
        ...(head === undefined ? [(await gitAnswer(path, ['rev-parse', 'HEAD']))!] : []),
        commit,
        '--not',
        commit,
        ...(pushed ? [pushed] : []),
        '--remotes=origin',
    ]);
    const isAhead = count !== '0';
    if (isAhead && !(tip && (await gitRead(root, ['merge-base', '--is-ancestor', commit, tip])).ok))
        throw conflict(CHECKOUT_REASONS.ahead);
    const target = isAhead ? tip! : commit;
    if (!isThere) {
        if (!(await gitRead(root, ['update-ref', own, target])).ok) throw conflict(CHECKOUT_REASONS.blocked);
        return setPushBranch(root, branch, checkout.branch);
    }
    if (head !== own || tip !== target) {
        const changes = await gitRead(path, ['status', '--porcelain', '--untracked-files=no']);
        if (!changes.ok) throw conflict(CHECKOUT_REASONS.blocked);
        if (changes.stdout.trim() !== '') throw conflict(CHECKOUT_REASONS.changed);
        // Git refuses it by itself when a file that it does not know is in the way. One that is ignored, such as `.env`, it would overwrite.
        const moved = await gitRead(
            path,
            ['switch', '--quiet', '--no-track', '--no-overwrite-ignore', '-C', branch, target],
            { timeoutMs: SWITCH_TIMEOUT_MS }
        );
        if (!moved.ok) throw conflict(CHECKOUT_REASONS.blocked);
    }
    await standOnCheckout(path, branch, checkout);
}
