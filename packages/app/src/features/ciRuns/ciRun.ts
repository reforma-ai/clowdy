import { isCiFinished } from '@clowdy/protocol';

import type { ChatCiRun, CiJob, CiState, CiStep } from '@clowdy/protocol';

/** More jobs than this do not fit the card: what matters now goes first. */
const MANY_JOBS = 8;

const URGENCY: Record<CiState, number> = { failed: 0, running: 1, waiting: 2, cancelled: 3, passed: 4, skipped: 5 };

export const finishedJobs = (run: ChatCiRun): number => run.jobs.filter(job => isCiFinished(job.state)).length;

export const failedJobs = (run: ChatCiRun): CiJob[] => run.jobs.filter(job => job.state === 'failed');

/** How long it took, or has taken so far; nothing for one that has not started. */
export function durationOf({ startedAt, finishedAt }: Pick<CiStep, 'startedAt' | 'finishedAt'>, now: number) {
    return startedAt ? Math.max(0, (finishedAt ?? now) - startedAt) : undefined;
}

/** The step a running job is at, or the one a failed job stopped at. */
export const currentStep = (job: CiJob): CiStep | undefined => job.steps.find(step => step.state === job.state);

/** The jobs in the order of the workflow, or, when there are many, what failed and what goes on first. */
export function orderedJobs(jobs: readonly CiJob[]): readonly CiJob[] {
    return jobs.length > MANY_JOBS ? [...jobs].sort((a, b) => URGENCY[a.state] - URGENCY[b.state]) : jobs;
}

/** What the person asks the agent to fix, in Markdown: each failed job with its step and what its log said. */
export function failureDetails(run: ChatCiRun): string {
    return failedJobs(run)
        .map(job => {
            const step = currentStep(job)?.name;
            const title = `- **${job.name}**${step ? `: ${step}` : ''}`;
            // A fence longer than any in the log, so the log cannot end it.
            const fence = '`'.repeat(
                Math.max(3, ...(job.failure ?? []).map(line => /`+/.exec(line)?.[0].length ?? 0)) + 1
            );

            return job.failure?.length
                ? [title, '', `  ${fence}`, ...job.failure.map(line => `  ${line}`), `  ${fence}`].join('\n')
                : title;
        })
        .join('\n');
}
