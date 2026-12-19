import * as m from '@clowdy/i18n/messages';
import { MAX_GIT_STATUS_ENTRIES } from '@clowdy/protocol';

import { baseDisplayName } from './baseName';
import { syncButton } from './changesActions';

import type { GitPullRequest, GitStatus } from '@clowdy/protocol';

/** What the first tooltip line of the rail is about: nothing, commits that are not in the base yet, a pull request that is open or merged, or something that needs a person. */
export type ChangesStage = 'clean' | 'ahead' | 'pullRequest' | 'merged' | 'problem';

/** What the tooltip of the Changes tab says of a place's changes: the stage, the commits to send or take, and the uncommitted files, each as the line it adds under the label. */
export interface ChangesSummary {
    stage: ChangesStage;
    /** How many paths are uncommitted. */
    uncommitted: number;
    /** Why the stage is what it is; none while it is clean. */
    stageLine?: string;
    /**
     * What the sync button of Source Control says of the commits it counts (`syncButton`, its tooltip: `2 commits to pull and 3 commits to push`, `17 commits to merge from main`);
     * none while the button counts nothing (level with its upstream and its base, not published, blocked, no origin).
     */
    syncLine?: string;
    /** The kind of sync action represented by `syncLine`. */
    syncKind?: 'update' | 'pull' | 'push' | 'sync';
    /** `4 uncommitted files`, with a `+` when git listed fewer than there are; none while the tree is clean. */
    uncommittedLine?: string;
}

/** The first thing wrong, as a line, or nothing: a merge or rebase stopped, or an open pull request that checks, a reviewer or its base block. */
function problemOf(status: Extract<GitStatus, { isRepository: true }>, pr: GitPullRequest | undefined) {
    if (status.merging && status.merging.conflicts > 0) return m.desktop_git_stage_merge_conflicts();
    if (status.rebasing) return m.desktop_git_stage_rebase_paused();
    if (!pr) return undefined;
    if (pr.checks.state === 'failing') return m.desktop_git_stage_checks_failed({ number: pr.number });
    if (pr.reviewDecision === 'changes_requested') return m.desktop_git_stage_changes_requested({ number: pr.number });
    if (pr.mergeability === 'conflicts')
        return m.desktop_git_stage_request_conflicts({ number: pr.number, base: pr.base });

    return undefined;
}

/**
 * The stage of a place from its git status and the pull request of its branch, with the lines that say why. Nothing until the status is read, and for a folder that is no repository.
 * A pull request counts only when it comes from the branch the status has checked out: the facts keep the last answer while the next is on its way, so after a switch of branch
 * (or a detached HEAD) the answer in hand can be the previous branch's.
 */
export function changesSummary(
    status: GitStatus | undefined,
    answer: GitPullRequest | undefined
): ChangesSummary | undefined {
    if (status?.isRepository !== true) return undefined;

    const pr = answer && status.head.kind === 'branch' && answer.head === status.head.name ? answer : undefined;
    const open = pr !== undefined && (pr.state === 'open' || pr.state === 'draft');
    const uncommitted = status.entries.length;
    const cut = status.truncated === true || uncommitted >= MAX_GIT_STATUS_ENTRIES;
    const problem = problemOf(status, open ? pr : undefined);
    const summary: ChangesSummary = { stage: 'clean', uncommitted };

    if (problem) {
        summary.stage = 'problem';
        summary.stageLine = problem;
    } else if (open) {
        const checksRunning = pr.checks.state === 'pending';
        const { number } = pr;
        summary.stage = 'pullRequest';
        summary.stageLine =
            pr.state === 'draft'
                ? checksRunning
                    ? m.desktop_git_stage_draft_pending({ number })
                    : m.desktop_git_stage_draft({ number })
                : checksRunning
                  ? m.desktop_git_stage_open_pending({ number })
                  : m.desktop_git_stage_open({ number });
    } else if (pr?.state === 'merged') {
        summary.stage = 'merged';
        summary.stageLine = m.desktop_git_stage_merged({ number: pr.number });
    } else if (status.base.state === 'ready' && status.base.ahead > 0) {
        summary.stage = 'ahead';
        summary.stageLine = m.desktop_git_stage_ahead({
            count: status.base.ahead,
            base: baseDisplayName(status.base.name),
        });
    }

    // The words are the button's own, so the tab and the panel never say different things about what is to push, to pull or to merge from the base. No action is running in this view of
    // the button (the status does not say), and `now` only feeds its `Last fetched` line, which the rail does not use.
    const view = syncButton(status, undefined, 0);

    if (view?.title && (view.ahead || view.behind)) {
        summary.syncLine = view.title;
        if (view.kind === 'update' || view.kind === 'pull' || view.kind === 'push' || view.kind === 'sync')
            summary.syncKind = view.kind;
    }

    if (uncommitted > 0)
        summary.uncommittedLine = m.desktop_git_stage_uncommitted({ count: uncommitted, suffix: cut ? '+' : '' });

    return summary;
}
