import { Button } from '@clowdy/components/Button';
import { Collapsible, CollapsibleMotionContent, CollapsibleTrigger } from '@clowdy/components/Collapsible';
import { GridList, GridListItem } from '@clowdy/components/List';
import { Scrollable } from '@clowdy/components/Scrollable';
import { Shimmer } from '@clowdy/components/Shimmer';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown, Circle, CircleCheck, CircleMinus, CircleWarning } from '@clowdy/icons/14';
import { isCiFinished } from '@clowdy/protocol';
import { Fragment, useState } from 'react';

import { formatDuration } from '../../shared';
import { useNow } from '../../shared/useNow';
import { ComposerBanner, ComposerBannerHeader } from '../chats/ComposerBanner';
import { openEffects } from '../openWith';
import { LinkIcon } from '../tasks/LinkIcon';
import styles from './CiRunCard.module.css';
import { currentStep, durationOf, failedJobs, finishedJobs, isTiming, orderedJobs } from './ciRun';
import { cardViewOf, rememberCardView } from './ciRunMemory';

import type { ChatCiRun, CiJob, CiState, CiStep } from '@clowdy/protocol';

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

function StateIcon({ state }: { state: CiState }) {
    if (state === 'running') return <Spinner className={styles.stateIcon} data-state={state} />;
    const Icon = STATE_ICONS[state];

    return <Icon className={styles.stateIcon} data-state={state} />;
}

/** One bar for each job, in the order of the rows. */
function JobBars({ jobs }: { jobs: readonly CiJob[] }) {
    return (
        <span className={styles.bars} aria-hidden>
            {jobs.map(job => (
                <span key={job.id} className={styles.bar} data-state={job.state} />
            ))}
        </span>
    );
}

function runSummary(run: ChatCiRun): string {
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
        default: {
            const took = run.finishedAt === undefined ? undefined : durationOf(run, run.finishedAt);

            return took === undefined
                ? m.desktop_ci_passed()
                : m.desktop_ci_passed_in({ duration: formatDuration(took) });
        }
    }
}

function jobNote(job: CiJob): string | undefined {
    if (job.state === 'waiting' && job.waitsFor) return m.desktop_ci_after_jobs({ jobs: job.waitsFor.join(', ') });
    if (job.state === 'skipped' || job.state === 'cancelled') return STATE_WORDS[job.state]();

    return job.state === 'running' || job.state === 'failed' ? currentStep(job)?.name : undefined;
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
                            icon={<StateIcon state={job.state} />}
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
                                <span className={styles.jobName} title={job.name}>
                                    {job.name}
                                </span>
                                {note && (
                                    <Text variant="xs" color="secondary" truncate className={styles.note}>
                                        {job.state === 'running' ? <Shimmer duration={1}>{note}</Shimmer> : note}
                                    </Text>
                                )}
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
                                    icon={<StateIcon state={step.state} />}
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
function Failure({ jobs }: { jobs: readonly CiJob[] }) {
    const shown = jobs.find(job => job.failure?.length);
    if (!shown) return null;

    return (
        <div className={styles.failure}>
            <div className={styles.log} role="group" aria-label={m.desktop_ci_why_failed({ job: shown.name })}>
                <Text variant="xs" color="danger" weight="medium">
                    {shown.name}
                </Text>
                {shown.failure!.map((line, index) => (
                    <Text key={index} variant="code" className={styles.logLine}>
                        {line}
                    </Text>
                ))}
            </div>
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

/**
 * CI the chat follows: open while it works or when it failed, one line once it passed, unless the person opened or closed it or is in it. Without a handler its button is not there.
 */
export function CiRunCard({
    run,
    onFix,
    onRerun,
}: {
    run: ChatCiRun;
    onFix?: () => Promise<unknown>;
    onRerun?: () => Promise<unknown>;
}) {
    const jobs = orderedJobs(run.jobs);
    const settled = run.state === 'passed' || run.state === 'cancelled';
    const [view, setView] = useState(() => cardViewOf(run.id));
    const change = (next: Partial<typeof view>) => {
        const changed = { ...view, ...next };

        rememberCardView(run.id, changed);
        setView(changed);
    };
    const toggleJob = (id: string) => {
        const next = new Set(view.jobs);
        if (!next.delete(id)) next.add(id);

        change({ jobs: next });
    };
    const openLabel = m.desktop_ci_open({ title: run.title });

    return (
        // Its own box: a banner right after another joins it and loses its top corners.
        <div>
            <ComposerBanner role="group" className={styles.card} aria-label={run.title}>
                <Collapsible as="Fragment" open={view.open ?? !settled} onOpenChange={open => change({ open })}>
                    {({ state }) => (
                        <>
                            <CollapsibleTrigger asChild>
                                <ComposerBannerHeader
                                    icon={<StateIcon state={run.state} />}
                                    expanded={state.isExpanded}
                                    summary={
                                        <Text variant="xs" color={run.state === 'failed' ? 'danger' : 'secondary'}>
                                            {runSummary(run)}
                                        </Text>
                                    }
                                    action={
                                        <Button
                                            size="xs"
                                            variant="filling"
                                            color="secondary"
                                            iconOnly
                                            tooltip={openLabel}
                                            aria-label={openLabel}
                                            onPress={() => openEffects.openUrl(run.url)}
                                        >
                                            <LinkIcon href={run.url} isPullRequest={run.kind === 'checks'} />
                                        </Button>
                                    }
                                >
                                    {run.title}
                                </ComposerBannerHeader>
                            </CollapsibleTrigger>
                            <CollapsibleMotionContent>
                                {jobs.length > 0 ? (
                                    // Who reads the jobs is not to lose them when the run ends.
                                    <div onFocusCapture={() => view.open === undefined && change({ open: true })}>
                                        <JobBars jobs={jobs} />
                                        <Scrollable className={styles.viewport}>
                                            <JobRows jobs={jobs} open={view.jobs} onToggle={toggleJob} />
                                        </Scrollable>
                                    </div>
                                ) : (
                                    <Text variant="xs" color="secondary" className={styles.empty}>
                                        {m.desktop_ci_no_jobs()}
                                    </Text>
                                )}
                                {run.state === 'failed' && <Failure jobs={failedJobs(run)} />}
                                {onFix || onRerun ? (
                                    <div className={styles.actions}>
                                        {onFix && <ActionButton primary label={m.desktop_ci_fix()} onPress={onFix} />}
                                        {onRerun && (
                                            <ActionButton
                                                label={
                                                    run.state === 'cancelled'
                                                        ? m.desktop_ci_rerun_all()
                                                        : m.desktop_ci_rerun()
                                                }
                                                onPress={onRerun}
                                            />
                                        )}
                                    </div>
                                ) : (
                                    <div className={styles.foot} />
                                )}
                            </CollapsibleMotionContent>
                        </>
                    )}
                </Collapsible>
            </ComposerBanner>
        </div>
    );
}
