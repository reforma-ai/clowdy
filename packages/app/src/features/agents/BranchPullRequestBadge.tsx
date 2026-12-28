import { Button } from '@clowdy/components/Button';
import { Popover, PopoverTrigger } from '@clowdy/components/Popover';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { MergeInto, WorktreeFolder } from '@clowdy/icons/14';
import { parsePullRequestUrl } from '@clowdy/protocol';
import { useCallback, useEffect, useRef, useState } from 'react';

import { HoverCard } from '../../shared/HoverCard';
import { baseDisplayName } from '../changes/baseName';
import { type BranchPullRequestKey, useBranchPullRequests } from '../changes/branchPullRequests';
import { CommitCountBadge } from '../changes/CommitCountBadge';
import { pullRequestNumber } from '../changes/forgeWords';
import { PULL_REQUEST_STATE_LABEL } from '../changes/gitSummary';
import { PullRequestPreview } from '../changes/PullRequestPreview';
import { useNearViewport } from '../changes/useNearViewport';
import { openEffects } from '../openWith';
import styles from './BranchPullRequestBadge.module.css';
import { ComparisonAheadMenu, type ComparisonAheadMenuTarget } from './ComparisonAheadMenu';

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
    aheadMenu,
}: {
    branchKey?: BranchPullRequestKey;
    visible: boolean;
    crossWorktree: boolean;
    /** Show alongside row actions when another status takes its idle position. */
    hoverOnly?: boolean;
    /** The room the row gives it. */
    className?: string;
    worktree?: BranchComparison;
    aheadMenu?: ComparisonAheadMenuTarget;
}) {
    const [row, setRow] = useState<HTMLElement | null>(null);
    const [menuOpen, setMenuOpen] = useState(false);
    // Observe the row even before the badge has anything to render.
    const setAnchor = useCallback((anchor: HTMLSpanElement | null) => {
        setRow(anchor?.closest<HTMLElement>('[role="row"]') ?? anchor?.parentElement ?? null);
    }, []);
    const { near } = useNearViewport(row, '0px');
    const fact = useBranchPullRequests(visible && near ? branchKey : undefined, 'badge');
    const target = fact?.visiblePullRequests[0];
    const ahead = worktree?.comparisonAhead;
    const branch = worktree?.branch;
    const showingAheadButton = Boolean(
        visible && !target && ahead && branch && (!branchKey || branchKey.branch === branch) && aheadMenu
    );
    const onOpenChangeRef = useRef(aheadMenu?.onOpenChange);
    onOpenChangeRef.current = aheadMenu?.onOpenChange;
    const onMenuOpenChange = useCallback((open: boolean) => {
        setMenuOpen(open);
        onOpenChangeRef.current?.(open);
    }, []);
    const closeMenu = useCallback(() => onMenuOpenChange(false), [onMenuOpenChange]);
    useEffect(() => {
        if (!showingAheadButton && menuOpen) {
            setMenuOpen(false);
            onOpenChangeRef.current?.(false);
        }
    }, [showingAheadButton, menuOpen]);
    useEffect(() => () => onOpenChangeRef.current?.(false), []);
    if (!visible) return null;
    const marker = branchKey && <span ref={setAnchor} hidden />;
    if (!target && ahead && branch && (!branchKey || branchKey.branch === branch)) {
        const label = m.desktop_workspace_comparison_base_ahead({
            current: branch,
            base: baseDisplayName(ahead.base),
            ahead: m.desktop_settings_git_commit_count({ count: ahead.count }),
        });

        return (
            <>
                {marker}
                {aheadMenu ? (
                    <PopoverTrigger isOpen={menuOpen} onOpenChange={onMenuOpenChange}>
                        <Button
                            variant="transparent"
                            color="secondary"
                            size="unset"
                            preventFocusOnPress
                            className={className}
                            data-comparison-ahead
                            aria-label={label}
                            tooltip={label}
                            tooltipDisabled={menuOpen}
                        >
                            <CommitCountBadge ahead={ahead.count} />
                        </Button>
                        <Popover placement="bottom end" spacing="xs">
                            <ComparisonAheadMenu target={aheadMenu} onClose={closeMenu} />
                        </Popover>
                    </PopoverTrigger>
                ) : (
                    <Tooltip content={label} nonInteractiveTrigger>
                        <span className={className} data-comparison-ahead role="img" aria-label={label}>
                            <CommitCountBadge ahead={ahead.count} />
                        </span>
                    </Tooltip>
                )}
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
    // One that was just made is known before the branch's list, which says the site.
    const provider =
        fact?.value?.provider ?? (parsePullRequestUrl(target.url)?.provider === 'gitlab' ? 'gitlab' : undefined);
    const summary = `${PULL_REQUEST_STATE_LABEL[state]} ${pullRequestNumber(target.number, provider)}`;
    const prLabel = fact?.stale ? `${summary}, ${m.desktop_git_request_last_known_status()}` : summary;
    const placeNote = crossWorktree ? m.desktop_conversation_thread_works_in_a_different_worktree() : undefined;

    return (
        <>
            {marker}
            <Button
                variant="filling"
                color="secondary"
                size="xs"
                iconOnly
                preventFocusOnPress
                className={`${styles.pullRequest} ${className ?? ''}`}
                data-hover-only={hoverOnly || undefined}
                data-pr-state={state}
                data-stale={fact?.stale || undefined}
                aria-label={placeNote ? `${placeNote}\n${prLabel}` : prLabel}
                onPress={() => openEffects.openUrl(target.url)}
            >
                <MergeInto size={12} aria-hidden="true" />
                {branchKey && (
                    <HoverCard rowSelector="[data-pr-state]" placement="right" wide closeOnPress>
                        <PullRequestPreview
                            projectId={branchKey.projectId}
                            pr={target}
                            provider={provider}
                            stale={fact?.stale}
                            note={placeNote}
                        />
                    </HoverCard>
                )}
            </Button>
        </>
    );
}
