import { Button } from '@clowdy/components/Button';
import { Scrollable } from '@clowdy/components/Scrollable';
import { Shimmer } from '@clowdy/components/Shimmer';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { cn } from '@clowdy/lib';
import { useState } from 'react';

import { formatDuration } from '../../shared';
import { type BannerSegmentStatus, ComposerBannerSegments } from '../chats/ComposerBanner';
import { CiFailure, CiStateIcon, JobList, JobRows, STATE_WORDS } from './CiJobs';
import styles from './CiRunDetails.module.css';
import { durationOf, failedJobs, finishedJobs, orderedJobs } from './ciRun';
import { useWorkflowView, WorkflowRuns } from './WorkflowRuns';
import { ciGroups } from './workflowGroups';

import type { ChipTone } from '@clowdy/components/Chip';
import type { CiJob, CiRun, CiState } from '@clowdy/protocol';

export { CiFailure, CiLinkButton, CiStateIcon } from './CiJobs';

const NO_OPEN_JOBS: ReadonlySet<string> = new Set();

const SEGMENT_VIEW: Record<CiState, { status: BannerSegmentStatus; tone: ChipTone }> = {
    passed: { status: 'completed', tone: 'success' },
    running: { status: 'in_progress', tone: 'accent' },
    failed: { status: 'failed', tone: 'danger' },
    waiting: { status: 'pending', tone: 'neutral' },
    cancelled: { status: 'cancelled', tone: 'neutral' },
    skipped: { status: 'skipped', tone: 'neutral' },
};

/** The words of a header, which shimmer while the CI runs. */
export function CiRunTitle({ run, children }: { run: CiRun | undefined; children: string }) {
    return run?.state === 'running' ? (
        <Shimmer duration={1} className={styles.runningTitle}>
            {children}
        </Shimmer>
    ) : (
        children
    );
}

/** One bar for each part of the run, in the order given. */
export function CiBars({ parts, className }: { parts: readonly Pick<CiJob, 'id' | 'state'>[]; className?: string }) {
    return (
        <span className={cn(styles.bars, className)} aria-hidden>
            {parts.map(part => (
                <span key={part.id} className={styles.bar} data-state={part.state} />
            ))}
        </span>
    );
}

/** Compact pill progress indicators for a CI card header, matching Work progress: one for each workflow of several, else one for each job. */
export function JobSegments({ run, onToggle }: { run: CiRun; onToggle: () => void }) {
    return (
        <ComposerBannerSegments
            items={progressParts(run).map(({ id, name, state }) => {
                const { status, tone } = SEGMENT_VIEW[state];
                return {
                    key: id,
                    label: name,
                    status,
                    statusLabel: STATE_WORDS[state](),
                    tone,
                };
            })}
            ariaLabel={ciRunSummary(run)}
            onToggle={onToggle}
        />
    );
}

/** Whether the header sums up workflow runs and not jobs. */
export const hasWorkflowSegments = (run: CiRun): boolean => (run.workflows?.length ?? 0) > 1;

/** Share the same grouping between the compact bars and the segments in the chat. */
export const progressParts = (run: CiRun) => (hasWorkflowSegments(run) ? ciGroups(run) : orderedJobs(run.jobs));

/** Where it stands, in a few words, including duration once a run has passed. */
export function ciRunSummary(run: CiRun): string {
    const ended = run.state === 'passed' && run.finishedAt !== undefined ? durationOf(run, run.finishedAt) : undefined;
    const took = ended === undefined ? undefined : formatDuration(ended);

    return ciSummary(run, took);
}

/** Where it stands, in a few words. `took` is the time of one that passed. */
function ciSummary(run: CiRun, took: string | undefined): string {
    const total = run.jobs.length;

    switch (run.state) {
        case 'waiting':
            return m.desktop_ci_waiting();
        case 'running':
            return total > 0 ? m.desktop_ci_jobs_done({ done: finishedJobs(run), total }) : m.desktop_ci_running();
        case 'failed': {
            // GitHub may name none: the run did not start, or the job is one of more than are read.
            const failed = failedJobs(run).length;

            return total > 1 && failed > 0 ? m.desktop_ci_jobs_failed({ failed, total }) : m.desktop_ci_failed();
        }
        case 'cancelled':
            return m.desktop_ci_cancelled();
        default:
            return took === undefined ? m.desktop_ci_passed() : m.desktop_ci_passed_in({ duration: took });
    }
}

/** What started the runs when that was a merge or a push. */
export function causeOf({ afterMerge, mergedInto, afterPush }: CiRun): string | undefined {
    if (afterMerge)
        return mergedInto ? m.desktop_ci_after_merge_to({ branch: mergedInto }) : m.desktop_ci_after_merge();

    return afterPush && m.desktop_ci_after_push({ branch: afterPush });
}

/** The same words in their colour. */
export function CiRunSummary({
    run,
    timeOnly,
    statusOnly,
    className,
}: {
    run: CiRun;
    /** The bars of the jobs stand under it: the time alone says how one that passed went. */
    timeOnly?: boolean;
    statusOnly?: boolean;
    className?: string;
}) {
    const ended =
        !statusOnly && run.state === 'passed' && run.finishedAt !== undefined
            ? durationOf(run, run.finishedAt)
            : undefined;
    const took = ended === undefined ? undefined : formatDuration(ended);
    const words = statusOnly ? STATE_WORDS[run.state]() : ciSummary(run, took);
    const color = run.state === 'failed' ? 'danger' : statusOnly && run.state === 'passed' ? 'success' : 'secondary';

    return (
        <Text variant="xs" color={color} className={className}>
            {timeOnly && took !== undefined ? (
                <>
                    <span aria-hidden>{took}</span>
                    <span className={styles.stateWord}>{words}</span>
                </>
            ) : (
                words
            )}
        </Text>
    );
}

/** A button that waits for what it started. */
function ActionButton({
    primary,
    label,
    onPress,
}: {
    primary?: boolean;
    label: string;
    onPress: () => Promise<unknown>;
}) {
    const [pending, setPending] = useState(false);

    return (
        <Button
            size="xs"
            variant="filled"
            color={primary ? 'primary' : 'secondary'}
            isPending={pending}
            onPress={() => {
                setPending(true);
                void onPress().finally(() => setPending(false));
            }}
        >
            {label}
        </Button>
    );
}

/** The jobs of CI, what stopped it and what can be done about it: the body of the card in a chat and of the popover of a pull request. Without a handler its button is not there. */
export function CiRunDetails({
    run,
    openJobs = NO_OPEN_JOBS,
    onOpenJobsChange,
    onGraphOpenChange,
    onJobsFocus,
    onFix,
    onRerun,
    showBars = true,
}: {
    run: CiRun;
    /** The jobs whose steps are shown. */
    openJobs?: ReadonlySet<string>;
    /** Omitted in a preview, which shows all workflows without controls. */
    onOpenJobsChange?: (jobs: ReadonlySet<string>) => void;
    /** A graph opened in its own window, or closed: it goes away with these details. */
    onGraphOpenChange?: (open: boolean) => void;
    onJobsFocus?: () => void;
    onFix?: () => Promise<unknown>;
    onRerun?: () => Promise<unknown>;
    /** Whether to draw the full-width bar strip above the jobs (omitted when the header already shows job segments). */
    showBars?: boolean;
}) {
    const jobs = orderedJobs(run.jobs);
    const groups = ciGroups(run);
    const view = useWorkflowView(run, groups);
    // What the person looks at says first why it failed.
    const inView = new Set(view.group?.jobs.map(job => job.id));
    const failed = failedJobs(run).sort((a, b) => Number(inView.has(b.id)) - Number(inView.has(a.id)));
    const toggleJob = (id: string) => {
        const next = new Set(openJobs);
        if (!next.delete(id)) next.add(id);

        onOpenJobsChange?.(next);
    };

    return (
        <div className={styles.details}>
            {!onOpenJobsChange && jobs.length > 0 ? (
                <div className={styles.jobsArea}>
                    {showBars && (
                        <CiBars parts={hasWorkflowSegments(run) ? groups : jobs} className={styles.barsInset} />
                    )}
                    <Scrollable className={styles.viewport}>
                        {groups.length > 1 ? (
                            groups.map(group => (
                                <div key={group.id} className={styles.previewGroup}>
                                    <Text variant="xs" weight="medium" className={styles.previewGroupTitle}>
                                        <CiStateIcon state={group.state} decorative />
                                        {group.name}
                                        <span className={styles.stateWord}>{STATE_WORDS[group.state]()}</span>
                                    </Text>
                                    <JobList jobs={orderedJobs(group.jobs)} />
                                </div>
                            ))
                        ) : (
                            <JobList jobs={jobs} />
                        )}
                    </Scrollable>
                </div>
            ) : onOpenJobsChange && groups.length > 0 ? (
                <div className={styles.jobsArea} onFocusCapture={onJobsFocus}>
                    {showBars && (
                        <CiBars parts={hasWorkflowSegments(run) ? groups : jobs} className={styles.barsInset} />
                    )}
                    <WorkflowRuns
                        run={run}
                        groups={groups}
                        view={view}
                        openJobs={openJobs}
                        onOpenJobsChange={onOpenJobsChange}
                        onGraphOpenChange={onGraphOpenChange}
                    />
                </div>
            ) : jobs.length > 0 ? (
                <div className={styles.jobsArea} data-plain={!showBars || undefined} onFocusCapture={onJobsFocus}>
                    {showBars && <CiBars parts={jobs} className={styles.barsInset} />}
                    <Scrollable className={styles.viewport}>
                        <JobRows jobs={jobs} open={openJobs} onToggle={toggleJob} />
                    </Scrollable>
                </div>
            ) : (
                <Text variant="xs" color="secondary" className={styles.empty}>
                    {m.desktop_ci_no_jobs()}
                </Text>
            )}
            {run.state === 'failed' && <CiFailure jobs={failed} brief={!onOpenJobsChange} className={styles.failure} />}
            {onFix || onRerun ? (
                <div className={styles.actions}>
                    {onFix && <ActionButton primary label={m.desktop_ci_fix()} onPress={onFix} />}
                    {onRerun && (
                        <ActionButton
                            label={run.state === 'cancelled' ? m.desktop_ci_rerun_all() : m.desktop_ci_rerun()}
                            onPress={onRerun}
                        />
                    )}
                </div>
            ) : (
                <div className={styles.foot} />
            )}
        </div>
    );
}
