import { Button } from '@clowdy/components/Button';
import { GridList, GridListItem } from '@clowdy/components/List';
import { Shimmer } from '@clowdy/components/Shimmer';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown, Circle, CircleCheck, CircleMinus, CircleWarning } from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';
import { Fragment } from 'react';

import { formatDuration } from '../../shared';
import { titleWhenCut } from '../../shared/titleWhenCut';
import { useNow } from '../../shared/useNow';
import { openEffects } from '../openWith';
import { LinkIcon } from '../tasks/LinkIcon';
import styles from './CiRunDetails.module.css';
import { currentStep, durationOf, isTiming } from './ciRun';

import type { ButtonSize } from '@clowdy/components/Button';
import type { CiJob, CiState, CiStep } from '@clowdy/protocol';

/** A time that no longer counts is drawn again only now and then. */
const LIVE_MS = 1000;
const STILL_MS = 60 * 60_000;

export const STATE_WORDS: Record<CiState, () => string> = {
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

/** The step a job is at or failed in, or what it waits for: the line under its name. */
function jobNote(job: CiJob): string | undefined {
    if (job.state === 'waiting' && job.waitsFor) return m.desktop_ci_after_jobs({ jobs: job.waitsFor.join(', ') });
    // Between two steps none runs, and the row keeps its height.
    if (job.state === 'running' && job.steps.length > 0) return currentStep(job)?.name ?? STATE_WORDS.running();

    return job.state === 'failed' ? currentStep(job)?.name : undefined;
}

/** Its own clock: only the times that count are drawn again every second. */
export function Duration({ of: item }: { of: CiStep }) {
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
            <span className={styles.jobName} onPointerEnter={titleWhenCut(job.name)}>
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
        <Text variant="xs" color="secondary" truncate className={styles.note} onPointerEnter={titleWhenCut(note)}>
            {job.state === 'running' ? (
                <Shimmer className={styles.note} duration={1}>
                    {note}
                </Shimmer>
            ) : (
                note
            )}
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

export function JobRows({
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
            data-native-context-menu=""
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

/** Opens CI on its site. */
export function CiLinkButton({
    url,
    title,
    isPullRequest,
    size = 'xs',
}: {
    url: string;
    title: string;
    isPullRequest: boolean;
    size?: ButtonSize;
}) {
    const label = m.desktop_ci_open({ title });

    return (
        <Button
            size={size}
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
