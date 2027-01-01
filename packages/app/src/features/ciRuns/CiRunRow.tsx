import { Collapsible, CollapsibleMotionContent, CollapsibleTrigger } from '@clowdy/components/Collapsible';
import { useEffect, useRef, useState } from 'react';

import { ComposerBannerHeader } from '../chats/ComposerBanner';
import {
    CiLinkButton,
    CiRunDetails,
    CiRunSummary,
    CiRunTitle,
    ciRunSummary,
    hasWorkflowSegments,
    JobSegments,
} from './CiRunDetails';
import styles from './CiRuns.module.css';
import { cardViewOf, rememberCardView } from './ciRunMemory';

import type { ChatCiRun } from '@clowdy/protocol';

/**
 * CI the chat follows: a collapsed line with the forge link and a status summary or job segments, expanding on click to show jobs, logs, and actions.
 * Without a handler its button is not there.
 */
export function CiRunRow({
    run,
    collapseSignal = 0,
    onGraphOpenChange,
    onFix,
    onRerun,
}: {
    run: ChatCiRun;
    /** Bumped when the user sends a new message so an expanded card folds back out of the way. */
    collapseSignal?: number;
    onGraphOpenChange?: (id: string, open: boolean) => void;
    onFix?: () => Promise<unknown>;
    onRerun?: () => Promise<unknown>;
}) {
    const isPullRequest = run.kind === 'checks';
    const showSegments = run.jobs.length > 1 || hasWorkflowSegments(run);
    const [view, setView] = useState(() => cardViewOf(run.id));
    const [isGraphOpen, setIsGraphOpen] = useState(false);
    const lastCollapse = useRef(collapseSignal);
    const change = (next: Partial<typeof view>) => {
        const changed = { ...view, ...next };

        rememberCardView(run.id, changed);
        setView(changed);
    };

    useEffect(() => {
        // The graph goes away with the card, so the card folds once the person has closed it.
        if (collapseSignal === lastCollapse.current || isGraphOpen) return;
        lastCollapse.current = collapseSignal;
        setView(current => {
            if (!current.open) return current;
            const closed = { ...current, open: false };
            rememberCardView(run.id, closed);
            return closed;
        });
    }, [collapseSignal, run.id, isGraphOpen]);

    const open = view.open ?? false;

    return (
        <div role="group" className={styles.row} aria-label={run.title}>
            <Collapsible as="Fragment" open={open} onOpenChange={nextOpen => change({ open: nextOpen })}>
                {({ state }) => (
                    <>
                        <CollapsibleTrigger asChild>
                            <ComposerBannerHeader
                                leadingAction={
                                    <CiLinkButton url={run.url} title={run.title} isPullRequest={isPullRequest} />
                                }
                                expanded={state.isExpanded}
                                aria-label={showSegments ? `${run.title}, ${ciRunSummary(run)}` : undefined}
                                summary={
                                    showSegments ? undefined : (
                                        <CiRunSummary run={run} statusOnly={run.jobs.length === 1} />
                                    )
                                }
                                action={
                                    showSegments ? (
                                        <JobSegments run={run} onToggle={() => change({ open: !open })} />
                                    ) : undefined
                                }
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
                                onGraphOpenChange={isOpen => {
                                    setIsGraphOpen(isOpen);
                                    onGraphOpenChange?.(run.id, isOpen);
                                }}
                                onFix={onFix}
                                onRerun={onRerun}
                            />
                        </CollapsibleMotionContent>
                    </>
                )}
            </Collapsible>
        </div>
    );
}
