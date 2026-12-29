import { isCiFinished } from '@clowdy/protocol';

import { unavailable } from '../errors';
import {
    ANSI,
    asArray,
    isSettling,
    latest,
    MAX_EXCERPT_LINES,
    overallState,
    tellingLines,
    timed,
    timeOf,
    webUrl,
} from '../git/ciRuns';
import { asObject, asString } from '../git/pullRequestRollup';
import { failureWords, GITLAB_WORDS } from './glab';
import { hostnameOf, projectId } from './hosts';

import type { CiJob, CiState, GitHubRepo } from '@clowdy/protocol';
import type { ActiveRun, CiSnapshot } from '../git/ciRuns';
import type { Json } from '../git/pullRequestRollup';
import type { Glab } from './glab';

/** Logs read in one go: the rest follows with the next read. */
const MAX_LOGS = 5;
const LOG_MAX_CHARS = 16 * 1024 * 1024;
const JOBS_READ = 100;

const MERGE_REQUEST_REF = /^refs\/merge-requests\/(\d+)\/(?:head|merge|train)$/;

/** The state of a job. A failure the pipeline allows does not count, and a job that somebody has to start by hand holds nobody up. */
function jobState(job: Json): CiState {
    switch (asString(job.status)) {
        case 'success':
            return 'passed';
        case 'failed':
            return job.allow_failure === true ? 'passed' : 'failed';
        case 'canceled':
            return 'cancelled';
        case 'skipped':
        case 'manual':
            return 'skipped';
        case 'running':
        case 'canceling':
            return 'running';
        default:
            return 'waiting';
    }
}

/** The state of a pipeline. One that stops at a manual job has ended: nothing more happens in it until somebody starts that job. */
function pipelineState(status: string | undefined, jobs: readonly CiJob[]): CiState {
    switch (status) {
        case 'success':
        case 'skipped':
            return 'passed';
        case 'manual':
            // GitLab says so also when another job has failed.
            return overallState(jobs.filter(({ state }) => isCiFinished(state)));
        case 'failed':
            return 'failed';
        case 'canceled':
            return 'cancelled';
        case 'running':
        case 'canceling':
            return 'running';
        default:
            // Between two stages a pipeline is `pending` again.
            return jobs.some(({ state }) => state === 'running' || state === 'passed' || state === 'failed')
                ? 'running'
                : 'waiting';
    }
}

function titleOf(pipeline: Json): string {
    const ref = asString(pipeline.ref);
    const mergeRequest = ref && MERGE_REQUEST_REF.exec(ref)?.[1];

    return asString(pipeline.name) ?? (ref ? `Pipeline for ${mergeRequest ? `!${mergeRequest}` : ref}` : 'Pipeline');
}

/** `job_execution_timeout` as words; nothing for a script that failed, which its log explains. */
function reasonOf(job: Json): string | undefined {
    const reason = asString(job.failure_reason);

    return reason && !['script_failure', 'unknown_failure'].includes(reason) ? reason.replaceAll('_', ' ') : undefined;
}

/** A pipeline by GitLab's answers for it, its jobs and its trigger jobs, which start a pipeline of their own. */
export function parsePipeline(rawPipeline: unknown, rawJobs: unknown, rawTriggers: unknown): CiSnapshot | undefined {
    const pipeline = asObject(rawPipeline);
    const url = webUrl(pipeline?.web_url);

    if (!pipeline || !url || typeof pipeline.id !== 'number') return undefined;

    const triggers = new Set(asArray(rawTriggers));
    const byHand: string[] = [];
    const jobs = [...asArray(rawJobs), ...triggers]
        .flatMap((item): { id: number; job: CiJob }[] => {
            const raw = asObject(item);
            const name = asString(raw?.name);

            if (!raw || !name || typeof raw.id !== 'number') return [];
            if (raw.status === 'manual' && raw.allow_failure !== true) byHand.push(name);

            const state = jobState(raw);
            const isTrigger = triggers.has(item);
            // A trigger job has no log: what it started tells more.
            const jobUrl = webUrl(isTrigger ? asObject(raw.downstream_pipeline)?.web_url : raw.web_url);
            const reason = state === 'failed' && isTrigger ? reasonOf(raw) : undefined;

            return [
                {
                    id: raw.id,
                    job: {
                        id: String(raw.id),
                        ...timed(name, state, raw.started_at, raw.finished_at),
                        ...(jobUrl && { url: jobUrl }),
                        steps: [],
                        ...(reason && { failure: [reason] }),
                    },
                },
            ];
        })
        // GitLab gives the newest first.
        .sort((a, b) => a.id - b.id)
        .map(({ job }) => job);
    const status = asString(pipeline.status);
    const state = pipelineState(status, jobs);
    const ended = isCiFinished(state);
    const finishedAt = ended
        ? (latest(jobs) ?? timeOf(pipeline.finished_at) ?? timeOf(pipeline.updated_at))
        : undefined;
    const mergeRequest = MERGE_REQUEST_REF.exec(asString(pipeline.ref) ?? '')?.[1];

    return {
        title: titleOf(pipeline),
        url,
        state,
        startedAt: timeOf(pipeline.started_at) ?? timeOf(pipeline.created_at) ?? 0,
        ...(finishedAt !== undefined && { finishedAt }),
        // What is still to come in a pipeline that has ended does not come by itself.
        jobs: ended ? jobs.map(job => (isCiFinished(job.state) ? job : { ...job, state: 'skipped' as const })) : jobs,
        ...(asString(pipeline.sha) && { commit: asString(pipeline.sha) }),
        runIds: [pipeline.id],
        failedRunIds: state === 'failed' || state === 'cancelled' ? [pipeline.id] : [],
        ...(mergeRequest && { pullRequests: [Number(mergeRequest)] }),
        ...(status === 'manual' && byHand.length > 0 && { byHand }),
    };
}

// The runner may put a time and a stream before each line, with a `+` when it goes on with the line before.
const LINE_START = /^\d{4}-\d\d-\d\dT[\d:.]+Z \d\d[OE]([+ ]?)/;
const SECTION = /section_(start|end):\d+:([\w.-]+)(?:\[[^\]\n]{0,200}\])?\r?/g;

/** What is left to read of a line that a progress bar wrote over. */
function lastWritten(line: string): string {
    let end = line.length;
    while (line[end - 1] === '\r') end--;

    return end === 0 ? '' : line.slice(line.lastIndexOf('\r', end - 1) + 1, end);
}

/** The lines of a GitLab job's log that say why it failed: those of its script, or of the runner when the script did not start or was stopped. */
export function gitLabFailureExcerpt(log: string): string[] {
    const lines: string[] = [];

    for (const raw of log.replace(ANSI, '').split('\n')) {
        const start = LINE_START.exec(raw);
        const text = start ? raw.slice(start[0].length) : raw;

        if (start?.[1] === '+' && lines.length > 0) lines[lines.length - 1] += text;
        else lines.push(text);
    }

    const plain = lines.join('\n');
    const sections = [...plain.matchAll(SECTION)].filter(match => match[2] === 'step_script');
    const from = sections.findLast(match => match[1] === 'start');
    const to = from && sections.find(match => match[1] === 'end' && match.index > from.index);
    // The last word of the runner says more than an exit code when it stopped the job.
    const verdict = /ERROR: Job failed[^\r\n]*/.exec(plain)?.[0];
    const stopped = verdict !== undefined && !/exit (?:code|status) \d+/.test(verdict);
    const script = from ? plain.slice(from.index, to?.index) : plain;
    const own = script.replace(SECTION, '').split('\n').map(lastWritten);
    const telling = tellingLines(own.filter(line => !line.startsWith('$ ')));

    return stopped && !telling.includes(verdict) ? [verdict, ...telling].slice(0, MAX_EXCERPT_LINES) : telling;
}

/** How long after a push its pipeline is expected. */
const PIPELINE_EXPECTED_MS = 5 * 60_000;

/** Reads the pipelines of a GitLab project with the person's own `glab`, and starts their failed jobs again. */
export class GitLabPipelines {
    constructor(
        private readonly glab: Pick<Glab, 'api' | 'text'>,
        private readonly now: () => number = Date.now
    ) {}

    /** One pipeline. `known` is what the last read gave: its logs are not read again. */
    readPipeline(repo: GitHubRepo, id: number, known?: CiSnapshot): Promise<CiSnapshot> {
        return this.#read(repo, projectId(repo), id, known);
    }

    /** The last pipeline of a merge request: no jobs while its last commit has none. Once it is merged and its merge has a pipeline, that one. */
    async readMergeRequest(repo: GitHubRepo, iid: number, known?: CiSnapshot): Promise<CiSnapshot> {
        const mr = asObject(await this.#api(repo, [`projects/${projectId(repo)}/merge_requests/${iid}`]));
        const url = webUrl(mr?.web_url);

        if (!mr || !url) throw unavailable(GITLAB_WORDS.unreadable);

        const commit = asString(mr.sha);
        const merged = mr.state === 'merged' ? await this.#readMerge(repo, mr, commit, known) : undefined;
        const own = {
            title: `#${iid} ${asString(mr.title) ?? ''}`.trim(),
            url,
            ...(commit && { commit }),
            // `locked` is one that GitLab is merging right now.
            ...(mr.state !== 'opened' && mr.state !== 'locked' && { closed: true }),
            ...(mr.state === 'merged' && { mergedAt: timeOf(mr.merged_at) ?? 0 }),
            ...(mr.state === 'merged' &&
                isSettling(timeOf(mr.merged_at), merged?.finishedAt, this.now()) && { settling: true as const }),
        };

        if (merged) return { ...merged, ...own };

        const head = asObject(mr.head_pipeline);
        // After a push GitLab goes on giving the pipeline before it for a moment. One of the merged result has a commit of its own.
        const isOfMergedResult = /\/(?:merge|train)$/.test(asString(head?.ref) ?? '');
        const isOld = isOfMergedResult
            ? !(await this.#isOfLastPush(repo, iid, commit, head))
            : asString(head?.sha) !== commit;

        if (typeof head?.id !== 'number' || isOld) {
            // A push that skips CI makes none, so it is not waited for long.
            const expected = head !== undefined && !own.closed && (await this.#wasJustPushed(repo, iid));

            return {
                ...own,
                state: 'waiting',
                startedAt: 0,
                jobs: [],
                runIds: [],
                failedRunIds: [],
                ...(expected && { expected }),
            };
        }

        // The pipeline of a fork's merge request may run in the fork, where it cannot be started again from here.
        const elsewhere = typeof head.project_id === 'number' && head.project_id !== mr.project_id;
        const project = elsewhere ? String(head.project_id) : projectId(repo);
        const pipeline = await this.#read(repo, project, head.id, own.closed ? undefined : known, !own.closed);

        return { ...pipeline, ...own, ...(elsewhere && { failedRunIds: [] }) };
    }

    /** The newest pipeline that the merge of a merge request started in the branch it went into. */
    async #readMerge(
        repo: GitHubRepo,
        mr: Json,
        head: string | undefined,
        known: CiSnapshot | undefined
    ): Promise<CiSnapshot | undefined> {
        // Without a merge commit the branch was moved forward: to the squashed commit, or to the last one of the merge request.
        const commit = asString(mr.merge_commit_sha) ?? asString(mr.squash_commit_sha) ?? head;
        const branch = asString(mr.target_branch);

        if (!commit || !branch) return undefined;

        const snapshot = await this.#readPipelineOf(repo, commit, branch, known);

        return snapshot && { ...snapshot, merge: { commit, at: timeOf(mr.merged_at) ?? 0, branch } };
    }

    /** The newest pipeline that the push of a commit to a branch started: no jobs while there is none. */
    async readPush(repo: GitHubRepo, commit: string, branch: string, known?: CiSnapshot): Promise<CiSnapshot> {
        const snapshot = await this.#readPipelineOf(repo, commit, branch, known);

        return {
            ...(snapshot ?? {
                title: 'Pipeline',
                url: `https://${repo.host}/${repo.owner}/${repo.name}/-/commit/${commit}`,
                state: 'waiting',
                startedAt: 0,
                jobs: [],
                runIds: [],
                failedRunIds: [],
            }),
            commit,
            push: { branch },
        };
    }

    async #readPipelineOf(
        repo: GitHubRepo,
        commit: string,
        branch: string,
        known: CiSnapshot | undefined
    ): Promise<CiSnapshot | undefined> {
        const project = projectId(repo);
        const found = await this.#api(
            repo,
            [`projects/${project}/pipelines?sha=${commit}&ref=${encodeURIComponent(branch)}&per_page=20`],
            { optional: true }
        );
        const pipeline = asArray(found)
            .map(asObject)
            // One that a clock started has nothing to do with the merge or the push.
            .find(each => typeof each?.id === 'number' && each.source !== 'schedule');

        return typeof pipeline?.id === 'number' ? this.#read(repo, project, pipeline.id, known) : undefined;
    }

    /** Whether a pipeline of the merged result, whose commit is one GitLab made, came after the last push. */
    async #isOfLastPush(
        repo: GitHubRepo,
        iid: number,
        commit: string | undefined,
        head: Json | undefined
    ): Promise<boolean> {
        const last = await this.#lastVersion(repo, iid);

        return (
            asString(last?.head_commit_sha) === commit &&
            (timeOf(head?.created_at) ?? 0) >= (timeOf(last?.created_at) ?? Number.POSITIVE_INFINITY)
        );
    }

    async #wasJustPushed(repo: GitHubRepo, iid: number): Promise<boolean> {
        const pushedAt = timeOf((await this.#lastVersion(repo, iid))?.created_at);

        return pushedAt !== undefined && this.now() - pushedAt < PIPELINE_EXPECTED_MS;
    }

    async #lastVersion(repo: GitHubRepo, iid: number): Promise<Json | undefined> {
        const path = `projects/${projectId(repo)}/merge_requests/${iid}/versions?per_page=1`;

        return asObject(asArray(await this.#api(repo, [path]))[0]);
    }

    /** The newest pipeline of a branch when it has not ended: the one `glab ci status` shows. */
    async activeRuns(repo: GitHubRepo, branch: string): Promise<ActiveRun[]> {
        const answer = await this.#api(repo, [
            `projects/${projectId(repo)}/pipelines?ref=${encodeURIComponent(branch)}&per_page=1`,
        ]);
        const pipeline = asObject(asArray(answer)[0]);

        if (typeof pipeline?.id !== 'number' || isCiFinished(pipelineState(asString(pipeline.status), []))) return [];

        const commit = asString(pipeline.sha);

        return [{ id: pipeline.id, createdAt: timeOf(pipeline.created_at) ?? 0, ...(commit && { commit }) }];
    }

    async retry(repo: GitHubRepo, ids: readonly number[]): Promise<void> {
        for (const id of ids) {
            await this.#api(repo, ['--method', 'POST', `projects/${projectId(repo)}/pipelines/${id}/retry`], {
                fallback: "GitLab didn't start the jobs again",
            });
        }
    }

    async #read(
        repo: GitHubRepo,
        project: string,
        id: number,
        known: CiSnapshot | undefined,
        withLogs = true
    ): Promise<CiSnapshot> {
        const path = `projects/${project}/pipelines/${id}`;
        const [pipeline, page, triggers] = await Promise.all([
            this.#api(repo, [path]),
            this.#api(repo, [`${path}/jobs?per_page=${JOBS_READ}`]),
            // Newer servers call them `trigger_jobs` and answer to both. A server that gives none is no reason to show nothing.
            this.#api(repo, [`${path}/bridges?per_page=${JOBS_READ}`], { optional: true }),
        ]);
        let jobs = asArray(page);

        // A page holds the newest jobs, so it may lack the ones that failed first.
        if (jobs.length >= JOBS_READ) {
            const failed = asArray(await this.#api(repo, [`${path}/jobs?scope=failed&per_page=${JOBS_READ}`]));
            const held = new Set(jobs.map(job => asObject(job)?.id));

            jobs = [...jobs, ...failed.filter(job => !held.has(asObject(job)?.id))];
        }

        const snapshot = parsePipeline(pipeline, jobs, triggers);

        if (!snapshot) throw unavailable(GITLAB_WORDS.unreadable);
        if (withLogs) await this.#addFailures(repo, project, snapshot, jobs, known);

        return snapshot;
    }

    /** Gives the failed jobs the lines of their log that say why. A log that cannot be read leaves its job without them. */
    async #addFailures(
        repo: GitHubRepo,
        project: string,
        snapshot: CiSnapshot,
        rawJobs: unknown,
        known: CiSnapshot | undefined
    ): Promise<void> {
        const read = new Map(known?.jobs.map(job => [job.id, job.failure]));
        const raw = new Map(asArray(rawJobs).map(item => [String(asObject(item)?.id), asObject(item)]));
        const unread: CiJob[] = [];

        for (const job of snapshot.jobs) {
            if (job.state !== 'failed' || job.failure || !raw.has(job.id)) continue;

            const failure = read.get(job.id);

            if (failure) job.failure = failure;
            else unread.push(job);
        }

        await Promise.all(
            unread.slice(0, MAX_LOGS).map(async job => {
                const log = await this.glab
                    .text(hostnameOf(repo), [`projects/${project}/jobs/${job.id}/trace`], LOG_MAX_CHARS)
                    .catch(() => undefined);

                if (log === undefined) return;

                const lines = gitLabFailureExcerpt(log);
                const reason = reasonOf(raw.get(job.id) ?? {});

                job.failure = lines.length === 0 && reason ? [reason] : lines;
            })
        );
    }

    /** GitLab's answer; nothing for an `optional` read that it refuses. */
    async #api(
        repo: GitHubRepo,
        args: string[],
        { fallback = "Couldn't read the pipeline", optional = false } = {}
    ): Promise<unknown> {
        const answer = await this.glab.api(hostnameOf(repo), args);

        if (answer.ok) return answer.body;
        if (optional && (answer.status === 403 || answer.status === 404)) return undefined;

        throw unavailable(failureWords(answer, fallback) ?? 'Sign in to GitLab with GitLab CLI');
    }
}
