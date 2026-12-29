import * as m from '@clowdy/i18n/messages';
import { isCiFinished } from '@clowdy/protocol';

import type { CiJob, CiRun, CiState, CiStep, GitChecks } from '@clowdy/protocol';

/** More jobs than this do not fit the card: what matters now goes first. */
const MANY_JOBS = 8;

const URGENCY: Record<CiState, number> = { failed: 0, running: 1, waiting: 2, cancelled: 3, passed: 4, skipped: 5 };

/** Whether a pull request has checks to show. */
export const hasChecks = (checks: GitChecks | undefined): checks is GitChecks =>
    checks !== undefined && checks.state !== 'none';

/** Whether checks are still to end. One that failed while others go on is not the end of it. */
export const areChecksRunning = (checks: GitChecks): boolean => checks.state === 'pending' || checks.pending > 0;

export const finishedJobs = (run: CiRun): number => run.jobs.filter(job => isCiFinished(job.state)).length;

export const failedJobs = (run: CiRun): CiJob[] => run.jobs.filter(job => job.state === 'failed');

/** Whether its time still counts. */
export const isTiming = ({ state, startedAt }: Pick<CiStep, 'state' | 'startedAt'>): boolean =>
    Boolean(startedAt) && !isCiFinished(state);

/** How long it took, or has taken so far; nothing for one that has not started, or that ended nobody knows when. */
export function durationOf(item: Pick<CiStep, 'state' | 'startedAt' | 'finishedAt'>, now: number) {
    const end = item.finishedAt ?? (isTiming(item) ? now : undefined);

    return item.startedAt && end !== undefined ? Math.max(0, end - item.startedAt) : undefined;
}

/** The step a running job is at, or the one a failed job stopped at. */
export const currentStep = (job: CiJob): CiStep | undefined => job.steps.find(step => step.state === job.state);

/** The jobs in the order of the workflow, or, when there are many, what failed and what goes on first. */
export function orderedJobs(jobs: readonly CiJob[]): readonly CiJob[] {
    return jobs.length > MANY_JOBS ? [...jobs].sort((a, b) => URGENCY[a.state] - URGENCY[b.state]) : jobs;
}

/** More failed jobs than this tell the agent nothing new. */
const MAX_TOLD_JOBS = 10;

/** What the person asks the agent to fix, in Markdown: each failed job with its step and what its log said, marked as words of the CI and not of the person. */
export function failureDetails(run: CiRun): string {
    const failed = failedJobs(run);
    if (failed.length === 0) return '';

    const jobs = failed
        .slice(0, MAX_TOLD_JOBS)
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
    const more = failed.length - MAX_TOLD_JOBS;

    return [
        m.desktop_ci_fix_source(),
        '',
        jobs,
        ...(more > 0 ? [`- ${m.desktop_ci_fix_more({ count: more })}`] : []),
    ].join('\n');
}

/** What the agent is asked when the person wants CI fixed: from the card in the chat and from the row of the pull request. */
export function fixRequest(run: CiRun): string {
    const { title, afterPush } = run;
    const request = run.afterMerge
        ? m.desktop_ci_fix_request_after_merge({ title })
        : afterPush
          ? m.desktop_ci_fix_request_after_push({ title, branch: afterPush })
          : m.desktop_ci_fix_request({ title });

    return `${request}\n${run.url}\n\n${failureDetails(run)}`.trim();
}
