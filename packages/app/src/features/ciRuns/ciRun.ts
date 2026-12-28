/** Where a run, a job or a step of CI stands. `waiting` is a job that waits for others. */
export type CiState = 'waiting' | 'running' | 'passed' | 'failed' | 'skipped';

export interface CiStep {
    name: string;
    state: CiState;
    startedAt?: number;
    finishedAt?: number;
}

export interface CiJob extends CiStep {
    id: string;
    steps: CiStep[];
    /** The names of the unfinished jobs it waits for. */
    waitsFor?: string[];
    /** The lines of its log that say why it failed. */
    failure?: string[];
}

export interface CiRun {
    title: string;
    url: string;
    state: CiState;
    startedAt: number;
    finishedAt?: number;
    /** How long runs of this workflow usually take, in milliseconds. */
    usualDuration?: number;
    jobs: CiJob[];
}

const isDone = ({ state }: CiStep): boolean => state === 'passed' || state === 'failed' || state === 'skipped';

export const finishedJobs = (run: CiRun): number => run.jobs.filter(isDone).length;

export const failedJobs = (run: CiRun): CiJob[] => run.jobs.filter(job => job.state === 'failed');

/** How long it took, or has taken so far; nothing for one that has not started. */
export function durationOf({ startedAt, finishedAt }: Pick<CiStep, 'startedAt' | 'finishedAt'>, now: number) {
    return startedAt === undefined ? undefined : Math.max(0, (finishedAt ?? now) - startedAt);
}

/** The step a running job is at, or the one a failed job stopped at. */
export const currentStep = (job: CiJob): CiStep | undefined => job.steps.find(step => step.state === job.state);

/** Whole minutes left by the usual time of the workflow; nothing when it is unknown or already used up. */
export function minutesLeft(run: CiRun, now: number): number | undefined {
    if (run.usualDuration === undefined || run.finishedAt !== undefined) return undefined;
    const left = run.startedAt + run.usualDuration - now;

    return left > 0 ? Math.max(1, Math.round(left / 60_000)) : undefined;
}
