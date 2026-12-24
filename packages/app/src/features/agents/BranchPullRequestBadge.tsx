import { Button } from '@clowdy/components/Button';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { MergeInto, WorktreeFolder } from '@clowdy/icons/14';
import { useCallback, useState } from 'react';

import { baseDisplayName } from '../changes/baseName';
import { type BranchPullRequestKey, useBranchPullRequests } from '../changes/branchPullRequests';
import { CommitCountBadge } from '../changes/CommitCountBadge';
import { useNearViewport } from '../changes/useNearViewport';
import { openEffects } from '../openWith';

import type { WorktreeInfo } from '@clowdy/protocol';

export type BranchComparison = Pick<WorktreeInfo, 'branch' | 'comparisonAhead'>;

/** Every chat observing the same branch shares its PR state and opens the latest open PR. */
export function BranchPullRequestBadge({
    branchKey,
    visible,
    crossWorktree,
    hoverOnly = false,
    className,
    worktree,
}: {
    branchKey?: BranchPullRequestKey;
    visible: boolean;
    crossWorktree: boolean;
    /** Show alongside row actions when another status takes its idle position. */
    hoverOnly?: boolean;
    /** The room the row gives it, and the colours of its states (`data-pr-state`, `data-stale`). */
    className?: string;
    worktree?: BranchComparison;
}) {
    const [row, setRow] = useState<HTMLElement | null>(null);
    // Observe the row even before the badge has anything to render.
    const setAnchor = useCallback((anchor: HTMLSpanElement | null) => {
        setRow(anchor?.closest<HTMLElement>('[role="row"]') ?? anchor?.parentElement ?? null);
    }, []);
    const { near } = useNearViewport(row, '0px');
    const fact = useBranchPullRequests(visible && near ? branchKey : undefined, 'badge');
    const target = fact?.visiblePullRequests[0];
    if (!visible) return null;
    const marker = branchKey && <span ref={setAnchor} hidden />;
    const ahead = worktree?.comparisonAhead;
    const branch = worktree?.branch;
    if (!target && ahead && branch && (!branchKey || branchKey.branch === branch)) {
        const label = m.desktop_workspace_comparison_base_ahead({
            current: branch,
            base: baseDisplayName(ahead.base),
            ahead: m.desktop_settings_git_commit_count({ count: ahead.count }),
        });

        return (
            <>
                {marker}
                <Tooltip content={label} nonInteractiveTrigger>
                    <span className={className} data-comparison-ahead role="img" aria-label={label}>
                        <CommitCountBadge ahead={ahead.count} />
                    </span>
                </Tooltip>
            </>
        );
    }
    if (!target)
        return (
            <>
                {marker}
                {crossWorktree && (
                    <Tooltip content={m.desktop_conversation_thread_works_in_a_different_worktree()}>
                        <span
                            className={className}
                            data-hover-only={hoverOnly || undefined}
                            role="img"
                            aria-label={m.desktop_conversation_thread_works_in_a_different_worktree()}
                        >
                            <WorktreeFolder aria-hidden="true" />
                        </span>
                    </Tooltip>
                )}
            </>
        );

    const state = target.state;
    const summary = `${state === 'open' ? 'Open' : state === 'draft' ? 'Draft' : 'Merged'} PR #${target.number}`;
    const prLabel = `${summary}${fact?.stale ? ' (last known)' : ''}`;
    const label = crossWorktree
        ? `${m.desktop_conversation_thread_works_in_a_different_worktree()}\n${prLabel}`
        : prLabel;
    const tooltip = crossWorktree ? (
        <>
            {m.desktop_conversation_thread_works_in_a_different_worktree()}
            <br />
            {prLabel}
        </>
    ) : (
        prLabel
    );

    return (
        <>
            {marker}
            <Button
                variant="filling"
                color="secondary"
                size="xs"
                iconOnly
                preventFocusOnPress
                className={className}
                data-hover-only={hoverOnly || undefined}
                data-pr-state={state}
                data-stale={fact?.stale || undefined}
                aria-label={label}
                tooltip={tooltip}
                onPress={() => openEffects.openUrl(target.url)}
            >
                <MergeInto size={12} aria-hidden="true" />
            </Button>
        </>
    );
}
