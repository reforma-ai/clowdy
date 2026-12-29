import { Button } from '@clowdy/components/Button';
import { GridList, GridListItem } from '@clowdy/components/List';
import { Scrollable } from '@clowdy/components/Scrollable';
import { Shimmer } from '@clowdy/components/Shimmer';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import {
    ChevronDown,
    Circle,
    CircleCheck,
    CircleMinus,
    CircleWarning,
    CommitPush,
    Merge,
    MergeInto,
    Workflow,
} from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';
import { isCiFinished } from '@clowdy/protocol';
import { Fragment, useState } from 'react';

import { formatDuration } from '../../shared';
import { useNow } from '../../shared/useNow';
import { type BannerSegmentStatus, ComposerBannerSegments } from '../chats/ComposerBanner';
import { openEffects } from '../openWith';
import { LinkIcon } from '../tasks/LinkIcon';
import styles from './CiRunDetails.module.css';
import { currentStep, durationOf, failedJobs, finishedJobs, isTiming, orderedJobs } from './ciRun';

import type { ChipTone } from '@clowdy/components/Chip';
import type { CiJob, CiRun, CiState, CiStep } from '@clowdy/protocol';

/** A time that no longer counts is drawn again only now and then. */
const LIVE_MS = 1000;
const STILL_MS = 60 * 60_000;

const STATE_WORDS: Record<CiState, () => string> = {
    waiting: m.desktop_ci_waiting,
    running: m.desktop_ci_running,
    passed: m.desktop_ci_passed,
    failed: m.desktop_ci_failed,
    cancelled: m.desktop_ci_cancelled,
    skipped: m.desktop_ci_skipped,
};

const STATE_ICONS = {
    waiting: Circle,
    passed: CircleCheck,
    failed: CircleWarning,
    cancelled: CircleMinus,
    skipped: CircleMinus,
};

const SEGMENT_VIEW: Record<CiState, { status: BannerSegmentStatus; tone: ChipTone }> = {
    passed: { status: 'completed', tone: 'success' },
    running: { status: 'in_progress', tone: 'accent' },
    failed: { status: 'failed', tone: 'danger' },
    waiting: { status: 'pending', tone: 'neutral' },
    cancelled: { status: 'cancelled', tone: 'neutral' },
    skipped: { status: 'skipped', tone: 'neutral' },
};

/** `decorative` where a word beside it says the same. */
export function CiStateIcon({ state, decorative }: { state: CiState; decorative?: boolean }) {
    if (state === 'running')
        return (
            <Spinner
                className={styles.stateIcon}
                data-state={state}
                {...(decorative && { role: 'presentation', 'aria-label': undefined })}
            />
        );
    const Icon = STATE_ICONS[state];

    return <Icon className={styles.stateIcon} data-state={state} />;
}

/** The mark of the whole: how it ended, and until then what started it, since the jobs below have the spinners. */
export function CiRunIcon({ run, isPullRequest }: { run: CiRun; isPullRequest: boolean }) {
    if (isCiFinished(run.state)) return <CiStateIcon state={run.state} />;
    const Icon = run.afterMerge ? Merge : run.afterPush ? CommitPush : isPullRequest ? MergeInto : Workflow;

    return <Icon className={styles.stateIcon} aria-hidden="true" />;
}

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

/** One bar for each job, in the order of the rows. */
export function JobBars({ jobs, className }: { jobs: readonly CiJob[]; className?: string }) {
    return (
        <span className={cn(styles.bars, className)} aria-hidden>
            {jobs.map(job => (
                <span key={job.id} className={styles.bar} data-state={job.state} />
            ))}
        </span>
    );
}

/** Compact pill progress indicators for a CI card header, matching Work progress. */
export function JobSegments({ run, onToggle }: { run: CiRun; onToggle: () => void }) {
    const jobs = orderedJobs(run.jobs);

    return (
        <ComposerBannerSegments
            items={jobs.map(job => {
                const { status, tone } = SEGMENT_VIEW[job.state];
                return {
                    key: job.id,
                    label: job.name,
                    status,
                    statusLabel: STATE_WORDS[job.state](),
                    tone,
                };
            })}
            ariaLabel={ciRunSummary(run)}
            onToggle={onToggle}
        />
    );
}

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
    besideMark,
    statusOnly,
    className,
}: {
    run: CiRun;
    /** Its mark stands in the same line: the time alone says how one that passed went. */
    besideMark?: boolean;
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
            {besideMark && took !== undefined ? (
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

/** The step a job is at or failed in, or what it waits for: the line under its name. */
function jobNote(job: CiJob): string | undefined {
    if (job.state === 'waiting' && job.waitsFor) return m.desktop_ci_after_jobs({ jobs: job.waitsFor.join(', ') });
    // Between two steps none runs, and the row keeps its height.
    if (job.state === 'running' && job.steps.length > 0) return currentStep(job)?.name ?? STATE_WORDS.running();

    return job.state === 'failed' ? currentStep(job)?.name : undefined;
}

/** Its own clock: only the times that count are drawn again every second. */
function Duration({ of: item }: { of: CiStep }) {
    const now = useNow(isTiming(item) ? LIVE_MS : STILL_MS);
    const value = durationOf(item, now);

    if (value === undefined) return null;

    return (
        <Text variant="xs" color="secondary">
            {formatDuration(value)}
        </Text>
    );
}

/** The name of a job, with a word on one that did not run to its end. */
function JobName({ job }: { job: CiJob }) {
    return (
        <>
            <span className={styles.jobName} title={job.name}>
                {job.name}
            </span>
            {(job.state === 'skipped' || job.state === 'cancelled') && (
                <Text variant="xs" color="secondary">
                    {STATE_WORDS[job.state]()}
                </Text>
            )}
        </>
    );
}

function JobNote({ job, note }: { job: CiJob; note: string }) {
    return (
        <Text variant="xs" color="secondary" truncate className={styles.note} title={note}>
            {job.state === 'running' ? <Shimmer duration={1}>{note}</Shimmer> : note}
        </Text>
    );
}

/** The jobs to read, with nothing to press: for a card that shows on hover. */
export function JobList({ jobs }: { jobs: readonly CiJob[] }) {
    return (
        <ul className={styles.list} aria-label={m.desktop_ci_jobs()}>
            {jobs.map(job => {
                const note = jobNote(job);

                return (
                    <li key={job.id} className={styles.listItem} data-job={job.state}>
                        <CiStateIcon state={job.state} decorative />
                        <span className={styles.stateWord}>{STATE_WORDS[job.state]()}</span>
                        <span className={styles.listWords}>
                            <Text variant="xs" className={styles.job}>
                                <JobName job={job} />
                            </Text>
                            {note && <JobNote job={job} note={note} />}
                        </span>
                        <Duration of={job} />
                    </li>
                );
            })}
        </ul>
    );
}

function JobRows({
    jobs,
    open,
    onToggle,
}: {
    jobs: readonly CiJob[];
    open: ReadonlySet<string>;
    onToggle: (id: string) => void;
}) {
    // GitLab names no steps: no row has a chevron then, and none keeps its place.
    const anySteps = jobs.some(job => job.steps.length > 0);

    return (
        <GridList
            aria-label={m.desktop_ci_jobs()}
            size="sm"
            className={styles.jobs}
            onAction={key => onToggle(String(key))}
        >
            {jobs.map(job => {
                const note = jobNote(job);
                const hasSteps = job.steps.length > 0;
                const expanded = hasSteps && open.has(job.id);

                return (
                    <Fragment key={job.id}>
                        <GridListItem
                            id={job.id}
                            textValue={[...new Set([job.name, STATE_WORDS[job.state](), note])]
                                .filter(Boolean)
                                .join(', ')}
                            plateless={hasSteps ? undefined : 'always'}
                            expanded={hasSteps ? expanded : undefined}
                            align={note === undefined ? undefined : 'start'}
                            stacked={note !== undefined}
                            className={note === undefined ? undefined : styles.twoLines}
                            description={note && <JobNote job={job} note={note} />}
                            icon={<CiStateIcon state={job.state} />}
                            endAffix={
                                <span className={styles.end}>
                                    <Duration of={job} />
                                    {anySteps && (
                                        <ChevronDown
                                            className={styles.chevron}
                                            data-expanded={expanded || undefined}
                                            data-hidden={!hasSteps || undefined}
                                        />
                                    )}
                                </span>
                            }
                        >
                            <Text slot="label" variant="xs" className={styles.job}>
                                <JobName job={job} />
                            </Text>
                        </GridListItem>
                        {expanded &&
                            job.steps.map((step, index) => (
                                <GridListItem
                                    key={`${job.id}-${index}`}
                                    id={`${job.id}-${index}`}
                                    plateless="always"
                                    className={styles.step}
                                    textValue={`${step.name}, ${STATE_WORDS[step.state]()}`}
                                    icon={<CiStateIcon state={step.state} />}
                                    endAffix={
                                        <span className={styles.stepEnd}>
                                            <Duration of={step} />
                                        </span>
                                    }
                                >
                                    <Text slot="label" variant="xs" color="secondary" truncate>
                                        {step.name}
                                    </Text>
                                </GridListItem>
                            ))}
                    </Fragment>
                );
            })}
        </GridList>
    );
}

/** What stopped the run, from the log of the first failed job that has one. */
export function CiFailure({
    jobs,
    brief,
    className,
}: {
    jobs: readonly CiJob[];
    /** Cuts long lines short. */
    brief?: boolean;
    className?: string;
}) {
    const shown = jobs.find(job => job.failure?.length);
    if (!shown) return null;

    return (
        <div
            className={cn(styles.log, className)}
            data-brief={brief || undefined}
            role="group"
            aria-label={m.desktop_ci_why_failed({ job: shown.name })}
        >
            <Text variant="xs" color="danger" weight="medium">
                {shown.name}
            </Text>
            {shown.failure!.map((line, index) => (
                <Text key={index} variant="code" className={styles.logLine}>
                    {line}
                </Text>
            ))}
        </div>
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

/** Opens CI on its site. */
export function CiLinkButton({ url, title, isPullRequest }: { url: string; title: string; isPullRequest: boolean }) {
    const label = m.desktop_ci_open({ title });

    return (
        <Button
            size="xs"
            variant="filling"
            color="secondary"
            iconOnly
            tooltip={label}
            aria-label={label}
            onPress={() => openEffects.openUrl(url)}
        >
            <LinkIcon href={url} isPullRequest={isPullRequest} />
        </Button>
    );
}

/** The jobs of CI, what stopped it and what can be done about it: the body of the card in a chat and of the popover of a pull request. Without a handler its button is not there. */
export function CiRunDetails({
    run,
    openJobs,
    onOpenJobsChange,
    onJobsFocus,
    onFix,
    onRerun,
    showBars = true,
}: {
    run: CiRun;
    /** The jobs whose steps are shown. */
    openJobs: ReadonlySet<string>;
    onOpenJobsChange: (jobs: ReadonlySet<string>) => void;
    onJobsFocus?: () => void;
    onFix?: () => Promise<unknown>;
    onRerun?: () => Promise<unknown>;
    /** Whether to draw the full-width bar strip above the jobs (omitted when the header already shows job segments). */
    showBars?: boolean;
}) {
    const jobs = orderedJobs(run.jobs);
    const toggleJob = (id: string) => {
        const next = new Set(openJobs);
        if (!next.delete(id)) next.add(id);

        onOpenJobsChange(next);
    };

    return (
        <div className={styles.details}>
            {jobs.length > 0 ? (
                <div className={styles.jobsArea} data-plain={!showBars || undefined} onFocusCapture={onJobsFocus}>
                    {showBars && <JobBars jobs={jobs} className={styles.barsInset} />}
                    <Scrollable className={styles.viewport}>
                        <JobRows jobs={jobs} open={openJobs} onToggle={toggleJob} />
                    </Scrollable>
                </div>
            ) : (
                <Text variant="xs" color="secondary" className={styles.empty}>
                    {m.desktop_ci_no_jobs()}
                </Text>
            )}
            {run.state === 'failed' && <CiFailure jobs={failedJobs(run)} className={styles.failure} />}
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
