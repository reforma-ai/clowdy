import { isCiFinished, parsePullRequestUrl } from '@clowdy/protocol';

import { conflict, errorMessage, unavailable } from '../errors';
import { checksOf, restarted, resultOf } from './ciRuns';

import type { GitChecks, GitPullRequest, GitPullRequestInfo } from '@clowdy/protocol';
import type { Place } from '../domain/places';
import type { CiReader, CiSnapshot } from './ciRuns';
import type { PullRequestAddress } from './pullRequestTriage';

export type PullRequestCiSource = Pick<CiReader, 'readChecks' | 'rerunFailed' | 'repoOf'>;

/** The CI of a pull request and when the read that gave it began: what happened later may be missing from it. */
export interface CiReading {
    snapshot: CiSnapshot;
    at: number;
    /** When the graphs of a finished snapshot were published after its checks. */
    graphsAt?: number;
}

export interface CiReadOptions {
    /** A reading that is not older is good enough. */
    maxAgeMs?: number;
    /** The card may fetch just after a graph update even if its checks are older. */
    acceptRecentGraphs?: boolean;
    /** What is known from before a restart: its logs are not read again. */
    known?: CiSnapshot;
}

interface Entry {
    reading?: CiReading;
    pending?: Promise<CiReading>;
    /** The result that a re-run replaces, and when it was asked for. */
    rerun?: { of: string; at: number };
    /** The projects whose rows show it, each with the folder it was read in when that is known. */
    projects: Map<string, string | undefined>;
}

export interface PullRequestCiDeps {
    /** Absent when no CI can be read. */
    source?: PullRequestCiSource;
    /** Tells the clients of a project that shows the pull request that its CI changed. */
    announce?: (projectId: string, url: string, checks: GitChecks) => void;
    now?: () => number;
}

/** How long a site may go on giving the result that a re-run replaces. */
export const RERUN_MS = 60_000;
/** How old the counts of a row may be when it is read. */
const ROW_AGE_MS = 15_000;
/** How long a row waits for its checks: one that takes longer shows what is known, and hears of the rest. */
const ROW_WAIT_MS = 3000;
const MAX_KEPT = 200;

const keyOf = (url: string): string => (parsePullRequestUrl(url)?.url ?? url).toLowerCase();

/**
 * The CI of pull requests: the only place that reads it and the only one that keeps the last reading. The card of a chat, the row in Changes and Info, its popover and Merge when ready all
 * take it from here, so they show one state and change together, whoever asked for the read.
 */
export class PullRequestCi {
    readonly #now: () => number;
    readonly #entries = new Map<string, Entry>();
    readonly #listeners = new Set<(url: string, reading: CiReading) => void>();

    constructor(private readonly deps: PullRequestCiDeps) {
        this.#now = deps.now ?? Date.now;
    }

    /** Calls back with every reading, also one that says what the last one did: it is newer. */
    subscribe(listener: (url: string, reading: CiReading) => void): () => void {
        this.#listeners.add(listener);

        return () => this.#listeners.delete(listener);
    }

    /** The last reading of a pull request. */
    of(url: string): CiReading | undefined {
        return this.#entries.get(keyOf(url))?.reading;
    }

    /** The CI of a pull request, read when what is known is too old. Two that ask at once share a read. Fails when it cannot be read. */
    async read(
        place: Place | undefined,
        link: PullRequestAddress,
        { maxAgeMs = 0, acceptRecentGraphs = false, known }: CiReadOptions = {}
    ): Promise<CiReading> {
        const entry = this.#entry(link.url);

        const cached = entry.reading;
        if (cached) {
            const at = (acceptRecentGraphs ? cached.graphsAt : undefined) ?? cached.at;
            if (this.#now() - at < maxAgeMs) return cached;
        }

        entry.pending ??= this.#load(entry, place, link, known).finally(() => {
            entry.pending = undefined;
        });

        const reading = await entry.pending;

        return entry.reading ?? reading;
    }

    /** Starts the failed jobs again. They show as waiting at once, and the next reads bring what became of them. */
    async rerun(place: Place | undefined, link: PullRequestAddress): Promise<CiReading> {
        const { source } = this.deps;
        const { snapshot } = await this.read(place, link, { maxAgeMs: ROW_AGE_MS });
        const result = resultOf(snapshot);

        if (!source || result === undefined || snapshot.failedRunIds.length === 0) {
            throw conflict('There are no failed jobs to run again');
        }

        const repo = await source.repoOf(place, link);

        if (!repo) throw conflict("This repository can't be reached");

        await source.rerunFailed(place, repo, snapshot.failedRunIds);

        const at = this.#now();
        const entry = this.#entry(link.url);
        const latest = entry.reading?.snapshot;
        const finished = latest && resultOf(latest) === result ? latest : snapshot;

        entry.rerun = { of: result, at };

        return this.#keep(entry, link.url, { snapshot: restarted(finished, at), at });
    }

    /** What a place answers of its pull request, with the checks filled in. */
    async withChecks(projectId: string, place: Place, info: GitPullRequestInfo): Promise<GitPullRequestInfo> {
        if (!info.isRepository || !info.pullRequest) return info;

        const checks = await this.checksFor(projectId, place, info.pullRequest);

        return checks ? { ...info, pullRequest: { ...info.pullRequest, checks } } : info;
    }

    /** The checks for the row of a pull request, or nothing when they are not known. The project hears of them from then on. */
    async checksFor(
        projectId: string,
        place: Place,
        pr: Pick<GitPullRequest, 'url' | 'state'> & { headCommit?: string }
    ): Promise<GitChecks | undefined> {
        const link = parsePullRequestUrl(pr.url);

        if (!link || !this.deps.source) return undefined;

        this.watch(projectId, pr.url, place.folder.id);

        const last = this.of(pr.url)?.snapshot;
        const closed = pr.state === 'merged' || pr.state === 'closed';
        const isOfCommit = last !== undefined && (pr.headCommit === undefined || last.commit === pr.headCommit);
        const isCurrent = isOfCommit && (last.closed === true) === closed;
        // Nothing more is expected of a pull request that is closed, or whose merge has started all its runs.
        const isFinal = closed && !last?.settling && last !== undefined && isCiFinished(last.state);
        const maxAgeMs = !isCurrent ? 0 : isFinal ? Number.POSITIVE_INFINITY : ROW_AGE_MS;
        const reading = await within(
            ROW_WAIT_MS,
            this.read(place, link, { maxAgeMs }).catch(() => undefined)
        );

        if (reading) return checksOf(reading.snapshot);
        if (!last) return undefined;

        // The checks of the commit before say nothing of this one: its own are still to be read, and the row asks again.
        return isOfCommit || closed ? checksOf(last) : checksOf({ jobs: [], state: 'waiting', expected: true });
    }

    /** Tells the project of every change from now on. `folderId` is the folder whose repository has it. */
    watch(projectId: string, url: string, folderId?: string): void {
        const { projects } = this.#entry(url);

        projects.set(projectId, folderId ?? projects.get(projectId));
    }

    /**
     * The folder in which a project was shown a pull request. Its address may be another than the one of `origin`: GitHub answers with the new one for a repository that was renamed. Only
     * what the site itself said of that folder counts, never an address that a client sent.
     */
    folderOf(projectId: string, url: string): string | undefined {
        return this.#entries.get(keyOf(url))?.projects.get(projectId);
    }

    async #load(
        entry: Entry,
        place: Place | undefined,
        link: PullRequestAddress,
        known: CiSnapshot | undefined
    ): Promise<CiReading> {
        const { source } = this.deps;

        if (!source) throw unavailable("CI can't be read");

        const at = this.#now();
        let lateGraphs: Promise<CiSnapshot | undefined> | undefined;
        const snapshot = await source.readChecks(place, link, entry.reading?.snapshot ?? known, update => {
            lateGraphs = update;
        });
        const { rerun, reading } = entry;

        // The site has not taken in the re-run yet, or the read began before it.
        const preservingRerun =
            rerun && reading && resultOf(snapshot) === rerun.of && this.#now() - rerun.at < RERUN_MS;

        if (!preservingRerun) entry.rerun = undefined;

        const current = this.#keep(entry, link.url, { snapshot: preservingRerun ? reading.snapshot : snapshot, at });

        void lateGraphs
            ?.then(updated => {
                if (!updated || preservingRerun || this.of(link.url) !== current) return;

                this.#keep(entry, link.url, {
                    snapshot: updated,
                    at,
                    ...(isCiFinished(updated.state) && { graphsAt: this.#now() }),
                });
            })
            .catch(error => console.error(`[clowdy] updating CI workflow graphs failed: ${errorMessage(error)}`));

        return current;
    }

    #keep(entry: Entry, url: string, reading: CiReading): CiReading {
        const changed = JSON.stringify(entry.reading?.snapshot) !== JSON.stringify(reading.snapshot);

        entry.reading = reading;

        for (const listener of this.#listeners) listener(url, reading);

        if (changed) {
            for (const projectId of entry.projects.keys())
                this.deps.announce?.(projectId, url, checksOf(reading.snapshot));
        }

        return reading;
    }

    #entry(url: string): Entry {
        const key = keyOf(url);
        const entry = this.#entries.get(key) ?? { projects: new Map() };

        // The ones asked for longest ago are let go.
        this.#entries.delete(key);
        this.#entries.set(key, entry);

        if (this.#entries.size > MAX_KEPT) this.#entries.delete(this.#entries.keys().next().value!);

        return entry;
    }
}

/** What a promise gives, or nothing when it takes longer. */
async function within<T>(ms: number, promise: Promise<T>): Promise<T | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), ms);
    });

    try {
        return await Promise.race([promise, late]);
    } finally {
        clearTimeout(timer);
    }
}
