import { Button } from '@clowdy/components/Button';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { MergeInto, WorktreeFolder } from '@clowdy/icons/14';
import { useCallback, useState } from 'react';

import { type BranchPullRequestKey, useBranchPullRequests } from '../changes/branchPullRequests';
import { useNearViewport } from '../changes/useNearViewport';
import { openEffects } from '../openWith';

/** Every chat observing the same branch shares its PR state and opens the latest open PR. */
export function BranchPullRequestBadge({
    branchKey,
    visible,
    crossWorktree,
    hoverOnly = false,
    className,
}: {
    branchKey?: BranchPullRequestKey;
    visible: boolean;
    crossWorktree: boolean;
    /** Show alongside row actions when another status takes its idle position. */
    hoverOnly?: boolean;
    /** The room the row gives it, and the colours of its states (`data-pr-state`, `data-stale`). */
    className?: string;
}) {
    const [row, setRow] = useState<HTMLElement | null>(null);
    // Observe the row even before the badge has anything to render.
    const setAnchor = useCallback((anchor: HTMLSpanElement | null) => {
        setRow(anchor?.closest<HTMLElement>('[role="row"]') ?? anchor?.parentElement ?? null);
    }, []);
    const { near } = useNearViewport(row, '0px');
    const fact = useBranchPullRequests(visible && near ? branchKey : undefined);
    const pullRequests = fact?.visiblePullRequests ?? [];
    if (!visible) return null;
    const marker = branchKey && <span ref={setAnchor} hidden />;
    if (pullRequests.length === 0)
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

    const state = pullRequests.some(pr => pr.state === 'open')
        ? 'open'
        : pullRequests.some(pr => pr.state === 'draft')
          ? 'draft'
          : 'merged';
    const detail = (['open', 'draft', 'merged'] as const)
        .flatMap(state => {
            const count = pullRequests.filter(pr => pr.state === state).length;
            return count ? [`${count} ${state}`] : [];
        })
        .join(', ');
    const first = pullRequests[0]!;
    const summary =
        pullRequests.length === 1
            ? `${first.state === 'open' ? 'Open' : first.state === 'draft' ? 'Draft' : 'Merged'} PR #${first.number}`
            : detail;
    const prLabel = `${summary}${fact?.stale ? ' (last known)' : ''}`;
    const target = pullRequests.find(pr => pr.state === 'open') ?? first;
    const label = crossWorktree
        ? `${m.desktop_conversation_thread_works_in_a_different_worktree()}\n${prLabel}`
        : prLabel;
    const accessibleLabel = pullRequests.length > 1 ? `${label}, open PR #${target.number}` : label;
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
                aria-label={accessibleLabel}
                tooltip={tooltip}
                onPress={() => openEffects.openUrl(target.url)}
            >
                <MergeInto size={12} aria-hidden="true" />
            </Button>
        </>
    );
}
