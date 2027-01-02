import { Slots } from '../lib/slots';
import { asObject, asString } from './pullRequestRollup';

import type { CiGraphNode, CiJob, GitHubRepo } from '@clowdy/protocol';
import type { GitHubActionsApi } from './ciRuns';

/** A job as a workflow file defines it. */
export interface WorkflowJob {
    key: string;
    /** What it is called when it runs, with its expressions as they are written. */
    name: string;
    needs: string[];
    /** It runs once for each combination of its matrix. */
    matrix?: true;
    /** The reusable workflow that it calls. */
    uses?: string;
    /** The jobs of that workflow, when its file could be read. */
    children?: WorkflowJob[];
}

/** The jobs of a workflow run by its files at the commit it ran from, which never change. */
export interface WorkflowDefinition {
    jobs: WorkflowJob[];
    /** The file of a reusable workflow couldn't be read, so it is worth another try. */
    partial?: true;
}

/** Where the definition of a run is. */
interface WorkflowFile {
    path: string;
    commit: string;
}

/** What is known of the definitions of some runs by now. */
export interface FoundDefinitions {
    definitions: Record<string, WorkflowDefinition>;
    /** Some of them are on their way or couldn't be read, so a later reading may have more. */
    pending: boolean;
}

const EXPRESSION = /\$\{\{.*?\}\}/g;
const LOCAL_WORKFLOW = /^\.\/(\.github\/workflows\/[^/]+\.ya?ml)$/;

/** Jobs of one run that are followed through its reusable workflows. */
const MAX_JOBS = 500;
const MAX_DEPTH = 10;
/** Runs of one reading whose definition is looked for. */
const MAX_RUNS = 30;
const READS_AT_ONCE = 6;
const MAX_KEPT = 500;
/** When what couldn't be read is asked for again. */
const FAILED_MS = 60_000;

/** The events whose workflows run from a merge of the pull request into its base that GitHub makes to test it. */
const EVENTS_OF_TEST_MERGE = new Set(['pull_request', 'pull_request_review', 'pull_request_review_comment']);
const TEST_MERGE = /^refs\/pull\/\d+\/merge$/;

const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** The jobs of a workflow file: none when it is no workflow. */
export function workflowJobs(source: string): WorkflowJob[] {
    let jobs: Record<string, unknown> | undefined;

    try {
        jobs = asObject(asObject(Bun.YAML.parse(source))?.jobs);
    } catch {
        return [];
    }

    return Object.entries(jobs ?? {}).map(([key, value]) => {
        const job = asObject(value);
        const needs = typeof job?.needs === 'string' ? [job.needs] : listOf(job?.needs);
        const uses = asString(job?.uses);

        return {
            key,
            name: asString(job?.name) ?? key,
            needs: needs.flatMap(need => asString(need) ?? []),
            ...(asObject(job?.strategy)?.matrix !== undefined && { matrix: true as const }),
            ...(uses && { uses }),
        };
    });
}

/** What a job is called before it runs: its key when its name has expressions. */
export const labelOf = ({ key, name }: Pick<WorkflowJob, 'key' | 'name'>): string =>
    name.replace(EXPRESSION, '').trim() === name ? name : key;

/** A regular expression for the names a job may have when it runs. */
export const patternOf = (name: string): string =>
    name
        .split(EXPRESSION)
        .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*');

/** The file a run is of and the commit GitHub gives for it, or nothing for a workflow that GitHub made up itself (`dynamic/…`). */
export function workflowFileOf(rawRun: unknown): WorkflowFile | undefined {
    const run = asObject(rawRun);
    const path = asString(run?.path)?.replace(/@.*$/, '');
    const commit = asString(run?.head_sha);

    return path?.startsWith('.github/workflows/') && commit ? { path, commit } : undefined;
}

/** The test merge a run is of, when GitHub names it as the place of a workflow of the repository that the run calls. */
function testMergeOf(rawRun: unknown, repo: GitHubRepo): string | undefined {
    const own = `${repo.owner}/${repo.name}/`.toLowerCase();
    const commits = listOf(asObject(rawRun)?.referenced_workflows).flatMap(item => {
        const called = asObject(item);
        const sha = asString(called?.sha);
        const path = asString(called?.path)?.toLowerCase();

        // A call that names its own ref has that after the `@`, and may be of any commit.
        return sha && path?.startsWith(own) && path.endsWith(`@${sha}`) && TEST_MERGE.test(asString(called?.ref) ?? '')
            ? [sha]
            : [];
    });

    return new Set(commits).size === 1 ? commits[0] : undefined;
}

// ---------------------------------------------------------------------------------------------------------------------
// The graph
// ---------------------------------------------------------------------------------------------------------------------

interface BoundJob {
    job: WorkflowJob;
    node: CiGraphNode;
    /** Neither it nor what calls it has a matrix. */
    once: boolean;
    children?: BoundJob[];
}

interface Match {
    path: BoundJob[];
    /** How sure it is: 0 for the name itself, 1 for the name with the values of a matrix, 2 for a name with expressions. */
    doubt: number;
}

/** Whether the parts of a name with anything between them make up the text. */
function fits(parts: readonly string[], text: string): boolean {
    const first = parts[0]!;
    const last = parts.at(-1)!;
    const end = text.length - last.length;
    let at = first.length;

    if (!text.startsWith(first) || !text.endsWith(last) || end < at) return false;

    for (const part of parts.slice(1, -1)) {
        const found = text.indexOf(part, at);

        if (found === -1 || found + part.length > end) return false;
        at = found + part.length;
    }

    return true;
}

/** The places in a text where a separator stands. */
function* placesOf(text: string, separator: string): Generator<number> {
    for (let at = text.indexOf(separator); at !== -1; at = text.indexOf(separator, at + 1)) yield at;
}

/** How surely a name is the one of a job, or nothing when it is not. */
function doubtOf({ name, matrix }: WorkflowJob, text: string): number | undefined {
    const parts = name.split(EXPRESSION);

    if (parts.length === 1) {
        if (text === name) return 0;
        return matrix && text.startsWith(`${name} (`) && text.endsWith(')') ? 1 : undefined;
    }

    const isNamed =
        fits(parts, text) ||
        // The values follow a name that has other expressions than those of the matrix.
        (matrix && text.endsWith(')') && [...placesOf(text, ' (')].some(at => fits(parts, text.slice(0, at))));

    return isNamed ? 2 : undefined;
}

function matchesOf(jobs: readonly BoundJob[], text: string): Match[] {
    return jobs.flatMap(bound => {
        const own = doubtOf(bound.job, text);
        const matches: Match[] = own === undefined ? [] : [{ path: [bound], doubt: own }];

        if (!bound.job.uses) return matches;

        // A job of a reusable workflow has the name of the job that calls it before its own.
        for (const at of placesOf(text, ' / ')) {
            const doubt = doubtOf(bound.job, text.slice(0, at));

            if (doubt === undefined) continue;

            const inner = matchesOf(bound.children ?? [], text.slice(at + 3));

            if (inner.length === 0) matches.push({ path: [bound], doubt });
            for (const match of inner) {
                matches.push({ path: [bound, ...match.path], doubt: Math.max(doubt, match.doubt) });
            }
        }

        return matches;
    });
}

/** The jobs that a name certainly belongs to: a call and what it calls. Of several that fit as well, only the calls they share. */
function pathOf(matches: readonly Match[]): BoundJob[] {
    const surest = Math.min(...matches.map(({ doubt }) => doubt));
    const [first, ...others] = matches.filter(({ doubt }) => doubt === surest).map(({ path }) => path);
    const shared = (first ?? []).findIndex((bound, depth) => others.some(path => path[depth] !== bound));

    return shared === -1 ? (first ?? []) : first!.slice(0, shared);
}

function bind(jobs: readonly WorkflowJob[], parent?: BoundJob): BoundJob[] {
    const idOf = (key: string) => (parent ? `${parent.node.id}/${key}` : key);
    const keys = new Set(jobs.map(({ key }) => key));

    return jobs.map(job => {
        const needs = [...new Set(job.needs)].filter(key => key !== job.key && keys.has(key));
        const bound: BoundJob = {
            job,
            once: !job.matrix && parent?.once !== false,
            node: { id: idOf(job.key), name: labelOf(job), needs: needs.map(idOf), jobIds: [] },
        };

        if (job.children?.length) {
            bound.children = bind(job.children, bound);
            bound.node.children = bound.children.map(({ node }) => node);
        }

        return bound;
    });
}

/** A job that runs once has one runtime job. When more fit its name, nobody knows which one is meant. */
function dropGuesses(jobs: readonly BoundJob[]): void {
    for (const { job, node, once, children } of jobs) {
        if (once && !job.uses && node.jobIds.length > 1) node.jobIds = [];
        if (children) dropGuesses(children);
    }
}

/**
 * The graph of a run: what its definition says, with the jobs that GitHub lists by the names it gives them there. A call has the jobs of everything it calls. A job that fits none for sure is
 * in no node, and there is no graph when that is so for all of them: the definition is of something else.
 */
export function graphOf(
    definition: WorkflowDefinition,
    jobs: readonly Pick<CiJob, 'id' | 'name'>[]
): CiGraphNode[] | undefined {
    const bound = bind(definition.jobs);
    let found = false;

    for (const { id, name } of jobs) {
        const planned = bound.find(({ job }) => id === `planned:${job.key}`);
        const path = planned ? [planned] : pathOf(matchesOf(bound, name));

        for (const { node } of path) node.jobIds.push(id);
    }

    dropGuesses(bound);
    for (const { node } of bound) found ||= node.jobIds.length > 0;

    return bound.length > 0 && (found || jobs.length === 0) ? bound.map(({ node }) => node) : undefined;
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------------------------------------------------

interface Kept<T> {
    value: Promise<T | undefined>;
    /** When to ask again; absent while it is read and once it is known. */
    until?: number;
}

/** Opens GitHub's API for as long as a task takes. */
type OpenApi = <T>(task: (api: GitHubActionsApi) => Promise<T>) => Promise<T>;

interface DefinitionRequest {
    repo: GitHubRepo;
    runIds: readonly number[];
    /** What an earlier reading found. */
    known?: Readonly<Record<string, WorkflowDefinition>>;
    /** GitHub's REST answers for the runs that were read already. */
    runs?: ReadonlyMap<number, unknown>;
    /** How long to wait for what isn't known. The rest goes on and is there for a later reading. */
    waitMs: number;
}

const sizeOf = (jobs: readonly WorkflowJob[]): number =>
    jobs.reduce((size, { children }) => size + 1 + sizeOf(children ?? []), 0);

const fuller = (read: WorkflowDefinition | undefined, known: WorkflowDefinition | undefined) =>
    read && (!known || !read.partial || sizeOf(read.jobs) > sizeOf(known.jobs)) ? read : known;

/**
 * Reads the definitions of workflow runs. A run keeps its commit and a commit its files, so both are asked for once with each credential: what one can't see says nothing of another. A
 * definition that can't be read leaves its run without a graph and never fails or holds up the reading of CI.
 */
export class CiWorkflows {
    readonly #files = new Map<string, Kept<WorkflowJob[]>>();
    readonly #runs = new Map<string, Kept<WorkflowFile | 'none'>>();

    constructor(private readonly now: () => number = Date.now) {}

    /** The definitions of runs by their IDs, as far as they are known after `waitMs`. */
    async definitionsOf(
        open: OpenApi,
        { repo, runIds, known = {}, runs = new Map(), waitMs }: DefinitionRequest
    ): Promise<FoundDefinitions & { remaining?: Promise<FoundDefinitions> }> {
        const found = new Map<number, WorkflowDefinition>();
        /** Those that have no definition anybody could tell. */
        const without = new Set<number>();

        for (const id of runIds) if (known[id]) found.set(id, known[id]);

        const unread = runIds.filter(id => !found.has(id) || found.get(id)?.partial);

        const collected = (): FoundDefinitions => ({
            // In the order of the runs, so that two readings of the same are equal.
            definitions: Object.fromEntries(runIds.flatMap(id => (found.has(id) ? [[id, found.get(id)!]] : []))),
            pending: unread.some(id => !without.has(id) && (!found.has(id) || found.get(id)?.partial === true)),
        });

        if (unread.length === 0) return collected();

        // It has an authorization of its own, which ends when all of this has, however long the reading that started it waits.
        const reads = open(api => {
            const slots = new Slots(READS_AT_ONCE);
            const bounded = {
                ...api,
                call: (...of: Parameters<typeof api.call>) => slots.run(() => api.call(...of)),
            };

            return Promise.allSettled(
                unread.slice(0, MAX_RUNS).map(async id => {
                    const file = await this.#fileOf(bounded, repo, id, runs.get(id));

                    if (file === 'none') without.add(id);
                    if (!file || file === 'none') return;

                    const definition = fuller(await this.#definitionOf(bounded, repo, file), known[id]);

                    if (definition) found.set(id, definition);
                })
            );
        }).then(collected, collected);

        return (await within(waitMs, reads)) ?? { ...collected(), remaining: reads };
    }

    /** The jobs of a workflow file and of the workflows of its repository that they call, or nothing when it can't be read. */
    async #definitionOf(
        api: GitHubActionsApi,
        repo: GitHubRepo,
        { path, commit }: WorkflowFile
    ): Promise<WorkflowDefinition | undefined> {
        const root = await this.jobsOf(api, repo, { path, commit });

        if (!root) return undefined;

        let left = MAX_JOBS - root.length;
        let partial = false;
        const expand = (jobs: readonly WorkflowJob[], callers: readonly string[]): Promise<WorkflowJob[]> =>
            Promise.all(
                jobs.map(async job => {
                    const called = job.uses && LOCAL_WORKFLOW.exec(job.uses)?.[1];

                    if (!called || callers.includes(called) || callers.length >= MAX_DEPTH) return job;

                    const children = await this.jobsOf(api, repo, { path: called, commit });

                    if (!children) partial = true;
                    if (!children?.length || children.length > left) return job;
                    left -= children.length;

                    return { ...job, children: await expand(children, [...callers, called]) };
                })
            );
        const jobs = await expand(root, [path]);

        return partial ? { jobs, partial: true } : { jobs };
    }

    /** The jobs of one workflow file, or nothing when it can't be read. */
    jobsOf(
        api: GitHubActionsApi,
        repo: GitHubRepo,
        { path, commit }: WorkflowFile
    ): Promise<WorkflowJob[] | undefined> {
        const file = path.split('/').map(encodeURIComponent).join('/');
        const address = `${repoPath(repo)}/contents/${file}?ref=${encodeURIComponent(commit)}`;

        return this.#keep(this.#files, keyOf(api, repo, address), async () => {
            const content = asString(asObject(await bodyOf(api, address))?.content);

            return content === undefined ? undefined : workflowJobs(Buffer.from(content, 'base64').toString('utf8'));
        });
    }

    /** The file that a run was made from: `none` when there is none, or when nobody can tell of which commit it is. */
    #fileOf(
        api: GitHubActionsApi,
        repo: GitHubRepo,
        runId: number,
        known: unknown
    ): Promise<WorkflowFile | 'none' | undefined> {
        const address = `${repoPath(repo)}/actions/runs/${runId}`;

        return this.#keep(this.#runs, keyOf(api, repo, address), async () => {
            const run = known ?? (await bodyOf(api, address));
            const file = workflowFileOf(run);
            const event = asString(asObject(run)?.event);

            if (!run) return undefined;
            // For `pull_request_target` GitHub gives the commit of the pull request and runs the file of its base.
            if (!file || event === 'pull_request_target') return 'none';
            if (!event || !EVENTS_OF_TEST_MERGE.has(event)) return file;

            const named = testMergeOf(run, repo);
            const merge = named ? { commit: named } : await this.#currentTestMerge(api, repo, run);

            return merge && merge !== 'none' ? { path: file.path, ...merge } : merge;
        });
    }

    /**
     * The test merge of the pull request that a run is for. It is surely the one the run was made from when it is of the same commit of the pull request and older than the run: GitHub only
     * ever replaces it with a newer one.
     */
    async #currentTestMerge(
        api: GitHubActionsApi,
        repo: GitHubRepo,
        rawRun: unknown
    ): Promise<{ commit: string } | 'none' | undefined> {
        const run = asObject(rawRun);
        const [pullRequest, ...others] = listOf(run?.pull_requests);
        const number = asObject(pullRequest)?.number;
        const createdAt = Date.parse(asString(run?.created_at) ?? '');

        // GitHub names none for a fork. Two may have the same commit.
        if (typeof number !== 'number' || others.length > 0) return 'none';

        const ref = asObject(await bodyOf(api, `${repoPath(repo)}/git/ref/pull/${number}/merge`));
        const sha = asString(asObject(ref?.object)?.sha);
        const merge = sha && asObject(await bodyOf(api, `${repoPath(repo)}/git/commits/${encodeURIComponent(sha)}`));

        if (!merge) return undefined;

        const parents = listOf(merge.parents).map(parent => asString(asObject(parent)?.sha));
        const mergedAt = Date.parse(asString(asObject(merge.committer)?.date) ?? '');

        return parents.length === 2 && parents[1] === run?.head_sha && mergedAt <= createdAt ? { commit: sha } : 'none';
    }

    /** What is read once. Two that ask at once share the request, and one that fails is asked again after a while. */
    #keep<T>(kept: Map<string, Kept<T>>, key: string, read: () => Promise<T | undefined>): Promise<T | undefined> {
        const known = kept.get(key);

        if (known && (known.until === undefined || known.until > this.now())) return known.value;

        const entry: Kept<T> = {
            value: Promise.resolve()
                .then(read)
                .catch(() => undefined)
                .then(value => {
                    if (value === undefined) entry.until = this.now() + FAILED_MS;

                    return value;
                }),
        };

        kept.delete(key);
        kept.set(key, entry);
        if (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value!);

        return entry.value;
    }
}

const keyOf = ({ authority }: GitHubActionsApi, { host }: GitHubRepo, address: string): string =>
    [authority, host, address].join('\n');

async function bodyOf(api: GitHubActionsApi, address: string): Promise<unknown> {
    const answer = await api.call('GET', address);

    return answer.status === 200 ? answer.body : undefined;
}

async function within<T>(ms: number, work: Promise<T>): Promise<T | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), ms);
    });

    try {
        return await Promise.race([work, late]);
    } finally {
        clearTimeout(timer);
    }
}

export const repoPath = (repo: GitHubRepo): string =>
    `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
