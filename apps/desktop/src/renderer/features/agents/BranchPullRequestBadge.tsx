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
    const fact = useBranchPullRequests(visible && near ? branchKey : undefined, 'badge');
    const target = fact?.visiblePullRequests[0];
    if (!visible) return null;
    const marker = branchKey && <span ref={setAnchor} hidden />;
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
