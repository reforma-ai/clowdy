import { Collapsible, CollapsibleMotionContent, CollapsibleTrigger } from '@clowdy/components/Collapsible';
import { useEffect, useRef, useState } from 'react';

import { ComposerBanner, ComposerBannerHeader } from '../chats/ComposerBanner';
import styles from './CiRunCard.module.css';
import {
    CiLinkButton,
    CiRunDetails,
    CiRunIcon,
    CiRunSummary,
    CiRunTitle,
    ciRunSummary,
    JobSegments,
} from './CiRunDetails';
import { cardViewOf, rememberCardView } from './ciRunMemory';

import type { ChatCiRun } from '@clowdy/protocol';

/**
 * CI the chat follows: one collapsed line by default with compact job progress segments, expanding on click to show jobs, logs, site link, and actions.
 * Without a handler its button is not there.
 */
export function CiRunCard({
    run,
    collapseSignal = 0,
    onFix,
    onRerun,
}: {
    run: ChatCiRun;
    /** Bumped when the user sends a new message so an expanded card folds back out of the way. */
    collapseSignal?: number;
    onFix?: () => Promise<unknown>;
    onRerun?: () => Promise<unknown>;
}) {
    const isPullRequest = run.kind === 'checks';
    const hasJobs = run.jobs.length > 0;
    const [view, setView] = useState(() => cardViewOf(run.id));
    const lastCollapse = useRef(collapseSignal);
    const change = (next: Partial<typeof view>) => {
        const changed = { ...view, ...next };

        rememberCardView(run.id, changed);
        setView(changed);
    };

    useEffect(() => {
        if (collapseSignal === lastCollapse.current) return;
        lastCollapse.current = collapseSignal;
        setView(current => {
            if (!current.open) return current;
            const closed = { ...current, open: false };
            rememberCardView(run.id, closed);
            return closed;
        });
    }, [collapseSignal, run.id]);

    const open = view.open ?? false;
    const linkButton = open ? <CiLinkButton url={run.url} title={run.title} isPullRequest={isPullRequest} /> : null;
    const segments = hasJobs ? <JobSegments run={run} onToggle={() => change({ open: !open })} /> : null;
    const headerAction =
        linkButton && segments ? (
            <span className={styles.headerControls}>
                {linkButton}
                {segments}
            </span>
        ) : (
            (segments ?? linkButton ?? undefined)
        );

    return (
        // Its own box: a banner right after another joins it and loses its top corners.
        <div>
            <ComposerBanner role="group" className={styles.card} aria-label={run.title}>
                <Collapsible as="Fragment" open={open} onOpenChange={nextOpen => change({ open: nextOpen })}>
                    {({ state }) => (
                        <>
                            <CollapsibleTrigger asChild>
                                <ComposerBannerHeader
                                    icon={<CiRunIcon run={run} isPullRequest={isPullRequest} />}
                                    expanded={state.isExpanded}
                                    aria-label={hasJobs ? `${run.title}, ${ciRunSummary(run)}` : undefined}
                                    summary={hasJobs ? undefined : <CiRunSummary run={run} besideMark />}
                                    action={headerAction}
                                >
                                    <CiRunTitle run={run}>{run.title}</CiRunTitle>
                                </ComposerBannerHeader>
                            </CollapsibleTrigger>
                            <CollapsibleMotionContent>
                                <CiRunDetails
                                    run={run}
                                    showBars={false}
                                    openJobs={view.jobs}
                                    onOpenJobsChange={jobs => change({ jobs })}
                                    onFix={onFix}
                                    onRerun={onRerun}
                                />
                            </CollapsibleMotionContent>
                        </>
                    )}
                </Collapsible>
            </ComposerBanner>
        </div>
    );
}
