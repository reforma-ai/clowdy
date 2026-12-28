import { Button } from '@clowdy/components/Button';
import { Collapsible, CollapsibleMotionContent, CollapsibleTrigger } from '@clowdy/components/Collapsible';
import { GridList, GridListItem } from '@clowdy/components/List';
import { Shimmer } from '@clowdy/components/Shimmer';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import { ChevronDown, Circle, CircleCheck, CircleMinus, CircleWarning } from '@clowdy/icons/14';
import { Github } from '@clowdy/icons/logo';
import { Fragment, useState } from 'react';

import { formatDuration } from '../../shared';
import { useNow } from '../../shared/useNow';
import { ComposerBanner, ComposerBannerHeader } from '../chats/ComposerBanner';
import styles from './CiRunCard.module.css';
import { currentStep, durationOf, failedJobs, finishedJobs, minutesLeft } from './ciRun';

import type { CiJob, CiRun, CiState } from './ciRun';

const STATE_WORDS: Record<CiState, string> = {
    waiting: 'Waiting',
    running: 'Running',
    passed: 'Passed',
    failed: 'Failed',
    skipped: 'Skipped',
};

function StateIcon({ state }: { state: CiState }) {
    if (state === 'running') return <Spinner className={styles.stateIcon} data-state={state} />;
    const Icon = { waiting: Circle, passed: CircleCheck, failed: CircleWarning, skipped: CircleMinus }[state];

    return <Icon className={styles.stateIcon} data-state={state} />;
}

/** One bar for each job, in the order of the rows. */
function JobBars({ jobs }: { jobs: CiJob[] }) {
    return (
        <span className={styles.bars} aria-hidden>
            {jobs.map(job => (
                <span key={job.id} className={styles.bar} data-state={job.state} />
            ))}
        </span>
    );
}

function runSummary(run: CiRun, now: number): string {
    const failed = failedJobs(run).length;
    if (run.finishedAt !== undefined) {
        const took = formatDuration(run.finishedAt - run.startedAt);

        return failed > 0 ? `${failed} of ${run.jobs.length} failed` : `Passed in ${took}`;
    }
    const left = minutesLeft(run, now);
    const done = `${finishedJobs(run)} of ${run.jobs.length} done`;

    return left === undefined ? done : `${done}, about ${left} min left`;
}

function jobNote(job: CiJob): string | undefined {
    if (job.state === 'waiting' && job.waitsFor) return `After ${job.waitsFor.join(', ')}`;

    if (job.state === 'skipped') return STATE_WORDS.skipped;

    return job.state === 'running' || job.state === 'failed' ? currentStep(job)?.name : undefined;
}

function Duration({ value }: { value: number | undefined }) {
    if (value === undefined) return null;

    return (
        <Text variant="xs" color="secondary">
            {formatDuration(value)}
        </Text>
    );
}

function JobRows({ jobs, now }: { jobs: CiJob[]; now: number }) {
    const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
    const toggle = (id: string) =>
        setOpen(current => {
            const next = new Set(current);
            if (!next.delete(id)) next.add(id);

            return next;
        });

    return (
        <GridList aria-label="Jobs" size="sm" className={styles.jobs} onAction={key => toggle(String(key))}>
            {jobs.map(job => {
                const note = jobNote(job);
                const hasSteps = job.steps.length > 0;
                const expanded = open.has(job.id);

                return (
                    <Fragment key={job.id}>
                        <GridListItem
                            id={job.id}
                            textValue={`${job.name}, ${STATE_WORDS[job.state]}${note ? `, ${note}` : ''}`}
                            plateless={hasSteps ? undefined : 'always'}
                            aria-expanded={hasSteps ? expanded : undefined}
                            icon={<StateIcon state={job.state} />}
                            endAffix={
                                <span className={styles.end}>
                                    <Duration value={durationOf(job, now)} />
                                    <ChevronDown
                                        className={styles.chevron}
                                        data-expanded={expanded || undefined}
                                        data-hidden={!hasSteps || undefined}
                                    />
                                </span>
                            }
                        >
                            <Text slot="label" variant="xs" className={styles.job}>
                                <span className={styles.jobName}>{job.name}</span>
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
                                    textValue={`${step.name}, ${STATE_WORDS[step.state]}`}
                                    icon={<StateIcon state={step.state} />}
                                    endAffix={
                                        <span className={styles.stepEnd}>
                                            <Duration value={durationOf(step, now)} />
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

/** What stopped the run, from the log of the first failed job. */
function Failure({ jobs }: { jobs: CiJob[] }) {
    const shown = jobs.find(job => job.failure);
    if (!shown?.failure) return null;

    return (
        <div className={styles.failure}>
            {
                <div className={styles.log} role="group" aria-label={`Why ${shown.name} failed`}>
                    <Text variant="xs" color="danger" weight="medium">
                        {shown.name}
                    </Text>
                    {shown.failure.map((line, index) => (
                        <Text key={index} variant="code" className={styles.logLine}>
                            {line}
                        </Text>
                    ))}
                </div>
            }
        </div>
    );
}

/** A CI run the chat follows: open while it works or when it failed, one line once it passed. */
export function CiRunCard({ run, onFix, onRerun }: { run: CiRun; onFix: () => void; onRerun: () => void }) {
    const now = useNow(1000);
    const failed = failedJobs(run);
    const passed = run.finishedAt !== undefined && failed.length === 0;

    return (
        // Its own box: a banner right after another joins it and loses its top corners.
        <div>
            <ComposerBanner role="group" className={styles.card} aria-label={run.title}>
                <Collapsible as="Fragment" defaultOpen={!passed} key={String(passed)}>
                    {({ state }) => (
                        <>
                            <CollapsibleTrigger asChild>
                                <ComposerBannerHeader
                                    icon={<StateIcon state={run.state} />}
                                    expanded={state.isExpanded}
                                    summary={
                                        <Text variant="xs" color={failed.length > 0 ? 'danger' : 'secondary'}>
                                            {runSummary(run, now)}
                                        </Text>
                                    }
                                >
                                    {run.title}
                                </ComposerBannerHeader>
                            </CollapsibleTrigger>
                            <CollapsibleMotionContent>
                                <JobBars jobs={run.jobs} />
                                <JobRows jobs={run.jobs} now={now} />
                                <Failure jobs={failed} />
                                <div className={styles.actions}>
                                    {failed.length > 0 && (
                                        <>
                                            <Button size="xs" variant="filled" color="primary" onPress={onFix}>
                                                Fix with the agent
                                            </Button>
                                            <Button size="xs" variant="filled" color="secondary" onPress={onRerun}>
                                                Re-run failed
                                            </Button>
                                        </>
                                    )}
                                    <Button
                                        size="xs"
                                        variant="filling"
                                        color="secondary"
                                        className={styles.link}
                                        href={run.url}
                                        aria-label="Open on GitHub"
                                    >
                                        <Github className={styles.logo} aria-hidden />
                                        GitHub
                                    </Button>
                                </div>
                            </CollapsibleMotionContent>
                        </>
                    )}
                </Collapsible>
            </ComposerBanner>
        </div>
    );
}
