import { Button } from '@clowdy/components/Button';
import { Popover, PopoverTrigger } from '@clowdy/components/Popover';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { MergeInto, WorktreeFolder } from '@clowdy/icons/14';
import { useMediaQuery } from '@clowdy/lib';
import { parsePullRequestUrl } from '@clowdy/protocol';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Dialog } from 'react-aria-components';

import { HoverCard } from '../../shared/HoverCard';
import { baseDisplayName } from '../changes/baseName';
import {
    type BranchPullRequestFact,
    type BranchPullRequestKey,
    partitionPullRequests,
    useBranchPullRequests,
} from '../changes/branchPullRequests';
import { CommitCountBadge } from '../changes/CommitCountBadge';
import { useChatPullRequests } from '../changes/chatPullRequests';
import { pullRequestNumber } from '../changes/forgeWords';
import { gitFactsOf, gitStatusComparison, type PlaceFacts } from '../changes/gitFacts';
import { PULL_REQUEST_STATE_LABEL } from '../changes/gitSummary';
import { PullRequestPreview } from '../changes/PullRequestPreview';
import { useNearViewport } from '../changes/useNearViewport';
import { openEffects } from '../openWith';
import { worktreeCache } from '../worktrees/worktreeCache';
import styles from './BranchPullRequestBadge.module.css';
import { ComparisonAheadMenu, type ComparisonAheadMenuTarget } from './ComparisonAheadMenu';

import type { Chat, ChatPullRequestItem, GitPullRequestSummary, WorktreeInfo } from '@clowdy/protocol';

export type BranchComparison = Pick<WorktreeInfo, 'branch' | 'comparisonAhead' | 'upstreamAhead'>;

/** A chat whose own pull request shows when its branch has none. */
export interface LinkedChat {
    chat: Pick<Chat, 'id' | 'projectId'>;
    /** The branch whose pull request the header over the chat shows already. */
    headerKey?: BranchPullRequestKey;
}

/** Every chat observing the same branch shares its PR state and opens the latest open PR. */
export function BranchPullRequestBadge({
    branchKey,
    linked,
    visible,
    crossWorktree,
    hoverOnly = false,
    className,
    worktree,
    aheadMenu,
    worktreeFacts,
}: {
    branchKey?: BranchPullRequestKey;
    linked?: LinkedChat;
    visible: boolean;
    crossWorktree: boolean;
    /** Show alongside row actions when another status takes its idle position. */
    hoverOnly?: boolean;
    /** The room the row gives it. */
    className?: string;
    worktree?: BranchComparison;
    aheadMenu?: ComparisonAheadMenuTarget;
    /** Status kept by a sidebar worktree row, including while its checkout is closed. */
    worktreeFacts?: PlaceFacts;
}) {
    const [row, setRow] = useState<HTMLElement | null>(null);
    const [menuOpen, setMenuOpen] = useState(false);
    const [previewOpen, setPreviewOpen] = useState(false);
    const badgeRef = useRef<HTMLButtonElement | HTMLAnchorElement | null>(null);
    const noHover = useMediaQuery('(hover: none)');
    const isNarrow = useMediaQuery('(max-width: 767px)');
    // Observe the row even before the badge has anything to render.
    const setAnchor = useCallback((anchor: HTMLSpanElement | null) => {
        setRow(anchor?.closest<HTMLElement>('[role="row"]') ?? anchor?.parentElement ?? null);
    }, []);
    const { near } = useNearViewport(row, '0px');
    const fact = useBranchPullRequests(visible && near ? branchKey : undefined, 'badge');
    const header = useBranchPullRequests(visible && near ? linked?.headerKey : undefined, 'badge');
    const ofBranch = fact?.visiblePullRequests[0];
    // Only what the branch and the header do not show is asked for, once both are known: the icon must not change under the pointer.
    const wantsLinked = near && !ofBranch && isKnown(branchKey, fact) && isKnown(linked?.headerKey, header);
    const { items } = useChatPullRequests({
        projectId: linked?.chat.projectId ?? '',
        chatId: visible && wantsLinked ? linked?.chat.id : undefined,
        inTurn: true,
    });
    const ofChat = ofBranch
        ? undefined
        : linkedPullRequest(
              items,
              header?.visiblePullRequests.map(pr => pr.url)
          );
    const target = ofBranch ?? ofChat?.pr;
    const branch = worktree?.branch;
    const matchingBranch = Boolean(branch && (!branchKey || branchKey.branch === branch));
    const ahead = !target && matchingBranch ? worktree?.comparisonAhead : undefined;
    const openBranchRequest = ofBranch?.state === 'open' || ofBranch?.state === 'draft';
    const fallback =
        openBranchRequest && matchingBranch && worktree?.upstreamAhead === undefined ? worktreeFacts : undefined;
    const transport = aheadMenu?.transport;
    const listedSeq = fallback && transport ? worktreeCache(transport).projectSeq(fallback.key.projectId) : 0;
    useEffect(() => {
        if (fallback && transport && fallback.statusSeq <= listedSeq)
            void gitFactsOf(transport).refreshStatus(fallback.key);
    }, [fallback, listedSeq, transport]);
    // Some daemons omit the count from the list. Keep the last matching status until the quiet read finishes.
    const comparison = gitStatusComparison(fallback?.status.value);
    const upstreamAhead =
        worktree?.upstreamAhead ?? (comparison?.branch === branch ? comparison?.upstreamAhead : undefined);
    const unpushedCount =
        openBranchRequest && matchingBranch && upstreamAhead !== undefined && upstreamAhead > 0
            ? upstreamAhead
            : undefined;
    const showingAheadButton = Boolean(visible && aheadMenu && (unpushedCount !== undefined || ahead));
    const projectId = branchKey?.projectId ?? linked?.chat.projectId;
    const showingPreviewButton = Boolean(visible && target && projectId && !showingAheadButton);
    const onOpenChangeRef = useRef(aheadMenu?.onOpenChange);
    onOpenChangeRef.current = aheadMenu?.onOpenChange;
    const onMenuOpenChange = useCallback((open: boolean) => {
        setMenuOpen(open);
        onOpenChangeRef.current?.(open);
    }, []);
    const onPreviewOpenChange = useCallback((open: boolean) => {
        setPreviewOpen(open);
        onOpenChangeRef.current?.(open);
    }, []);
    const closeMenu = useCallback(() => onMenuOpenChange(false), [onMenuOpenChange]);
    const closePreview = useCallback(() => onPreviewOpenChange(false), [onPreviewOpenChange]);
    useEffect(() => {
        if (!showingAheadButton && menuOpen) {
            setMenuOpen(false);
            onOpenChangeRef.current?.(false);
        }
    }, [showingAheadButton, menuOpen]);
    useEffect(() => {
        if (!showingPreviewButton && previewOpen) {
            setPreviewOpen(false);
            onOpenChangeRef.current?.(false);
        }
    }, [showingPreviewButton, previewOpen]);
    useEffect(() => () => onOpenChangeRef.current?.(false), []);
    if (!visible) return null;
    const marker = (branchKey || linked) && <span ref={setAnchor} hidden />;
    const unpushedLabel =
        unpushedCount !== undefined ? m.desktop_workspace_unpushed_commits({ count: unpushedCount }) : undefined;
    const aheadLabel =
        unpushedLabel ??
        (ahead && branch
            ? m.desktop_workspace_comparison_base_ahead({
                  current: branch,
                  base: baseDisplayName(ahead.base),
                  ahead: m.desktop_settings_git_commit_count({ count: ahead.count }),
              })
            : undefined);
    const count = unpushedCount ?? ahead?.count;
    if (aheadLabel && count !== undefined && (!target || aheadMenu)) {
        const badge = <CommitCountBadge ahead={count} tone={unpushedLabel ? 'warning' : undefined} />;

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
                            data-hover-only={(unpushedLabel && hoverOnly) || undefined}
                            data-comparison-ahead={ahead ? true : undefined}
                            data-upstream-ahead={unpushedLabel ? true : undefined}
                            aria-label={aheadLabel}
                            tooltip={aheadLabel}
                            tooltipDisabled={menuOpen}
                        >
                            {badge}
                        </Button>
                        <Popover placement="bottom end" spacing="xs">
                            <ComparisonAheadMenu
                                target={target ? { ...aheadMenu, openRequest: target } : aheadMenu}
                                onClose={closeMenu}
                            />
                        </Popover>
                    </PopoverTrigger>
                ) : (
                    <Tooltip content={aheadLabel} nonInteractiveTrigger>
                        <span className={className} data-comparison-ahead role="img" aria-label={aheadLabel}>
                            {badge}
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
    const stale = ofChat ? ofChat.stale : fact?.stale;
    const prDetails = [summary, unpushedLabel, stale ? m.desktop_git_request_last_known_status() : undefined]
        .filter(Boolean)
        .join(', ');
    const placeNote = crossWorktree ? m.desktop_conversation_thread_works_in_a_different_worktree() : undefined;
    const openRequest = () => {
        if (previewOpen) closePreview();
        openEffects.openUrl(target.url);
    };

    return (
        <>
            {marker}
            <Button
                ref={badgeRef}
                variant={unpushedCount ? 'transparent' : 'filling'}
                color="secondary"
                size={unpushedCount ? 'unset' : 'xs'}
                iconOnly={!unpushedCount}
                preventFocusOnPress
                className={unpushedCount ? className : `${styles.pullRequest} ${className ?? ''}`}
                data-hover-only={hoverOnly || undefined}
                data-upstream-ahead={unpushedCount ? true : undefined}
                data-pr-state={state}
                data-stale={stale || undefined}
                data-open={previewOpen || undefined}
                aria-label={placeNote ? `${placeNote}\n${prDetails}` : prDetails}
                aria-haspopup={projectId && (noHover || previewOpen) ? 'dialog' : undefined}
                aria-expanded={projectId && (noHover || previewOpen) ? previewOpen : undefined}
                onPress={event => {
                    if (projectId && (noHover || event.pointerType === 'touch')) {
                        onPreviewOpenChange(!previewOpen);
                        return;
                    }
                    openEffects.openUrl(target.url);
                }}
            >
                {unpushedCount ? (
                    <CommitCountBadge ahead={unpushedCount} tone="warning" />
                ) : (
                    <MergeInto size={12} aria-hidden="true" />
                )}
                {projectId && !noHover && !previewOpen && (
                    <HoverCard rowSelector="[data-pr-state]" placement="right" wide closeOnPress>
                        <PullRequestPreview
                            projectId={projectId}
                            pr={target}
                            provider={provider}
                            stale={stale}
                            warning={unpushedLabel}
                            note={placeNote}
                        />
                    </HoverCard>
                )}
            </Button>
            {projectId && previewOpen && (
                <Popover
                    triggerRef={badgeRef}
                    isOpen={previewOpen}
                    onOpenChange={onPreviewOpenChange}
                    shouldCloseOnInteractOutside={element => !badgeRef.current?.contains(element)}
                    placement={isNarrow ? 'bottom end' : 'right'}
                    offset={6}
                    spacing="none"
                    className={styles.previewPopover}
                >
                    <Dialog
                        className={styles.previewDialog}
                        aria-label={prDetails}
                        onContextMenu={event => event.stopPropagation()}
                    >
                        <PullRequestPreview
                            projectId={projectId}
                            pr={target}
                            provider={provider}
                            stale={stale}
                            warning={unpushedLabel}
                            note={placeNote}
                            onOpen={openRequest}
                        />
                    </Dialog>
                </Popover>
            )}
        </>
    );
}

const isKnown = (key: BranchPullRequestKey | undefined, fact: BranchPullRequestFact | undefined): boolean =>
    !key || fact?.value !== undefined || fact?.error !== undefined;

/** The pull request linked to a chat that matters now, unless the header over it has it. One whose state was never read says nothing. */
function linkedPullRequest(
    items: readonly ChatPullRequestItem[],
    shown: readonly string[] = []
): (Pick<ChatPullRequestItem, 'stale'> & { pr: GitPullRequestSummary }) | undefined {
    // A device before this one gave a link it could not read as an open pull request without a base.
    const known = items.flatMap(({ pr, stale }) => (pr && !(stale && !pr.base) ? [{ pr, stale }] : []));
    const [first] = partitionPullRequests(known.map(({ pr }) => pr)).visible;

    return first && !shown.includes(first.url) ? known.find(({ pr }) => pr.url === first.url) : undefined;
}
