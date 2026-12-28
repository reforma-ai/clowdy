import { errorMessage } from '@clowdy/lib';
import { makeAutoObservable, observableRef, reaction, runInAction } from 'mobx';

import { type PlaceRef, type Transport, TransportError } from '../../daemon/transport';
import { areChecksRunning } from '../ciRuns/ciRun';
import { type PullRequestCiStore, pullRequestCiOf } from '../ciRuns/pullRequestCi';
import { type BranchPullRequests, branchPullRequestsOf } from './branchPullRequests';
import { keepEqual } from './keepEqual';

import type {
    FolderId,
    GitBase,
    GitBaseState,
    GitChanges,
    GitHubAccess,
    GitHubRepo,
    GitPullRequest,
    GitPullRequestInfo,
    GitStatus,
    ProjectId,
    WorkspaceId,
} from '@clowdy/protocol';

/** How often the pull request is read again while one of its checks is not finished and the window is visible. */
export const GIT_POLL_MS = 60_000;

/**
 * A window that comes back gets a `focus` and a `visibilitychange` together (`UsageStatus` has the same guard): one read answers every trigger of the window that
 * arrives within this time of the one before it. A place that is observed again right after a read of it started does not read again either.
 */
export const GIT_COALESCE_MS = 1_000;

/** How often the status of a place is read while an agent works in it (`GitFacts.watch`). */
export const GIT_WATCH_MS = 4_000;

/** How many places keep their last answer after nothing observes them any more: coming back to a chat of a place shows what it knew while the new read is on its way. */
const MAX_IDLE_PLACES = 8;

const readSeqs = new WeakMap<object, number>();

/** Next monotonic read sequence for a transport, shared between `GitFacts` and `WorktreeCache`. */
export function nextGitReadSeq(transport: object): number {
    const next = (readSeqs.get(transport) ?? 0) + 1;
    readSeqs.set(transport, next);
    return next;
}

export interface GitStatusComparison {
    branch: string;
    comparisonAhead?: { base: string; count: number };
}

/** Derives a sidebar branch/ahead comparison from a settled `GitStatus` read, or `null` when not on a branch. */
export function gitStatusComparison(status: GitStatus | undefined): GitStatusComparison | null | undefined {
    if (status === undefined) return undefined;
    if (!status.isRepository || status.head.kind !== 'branch') return null;
    return {
        branch: status.head.name,
        ...(status.base.state === 'ready' &&
            status.base.ahead > 0 && {
                comparisonAhead: { base: status.base.name, count: status.base.ahead },
            }),
    };
}

/** The place of a project the facts are of: a folder's own checkout, or the worktree of it that a chat works in. */
export interface GitPlaceKey {
    projectId: ProjectId;
    folderId: FolderId;
    workspaceId?: WorkspaceId;
}

const keyText = ({ projectId, folderId, workspaceId }: GitPlaceKey) => `${projectId}/${folderId}/${workspaceId ?? ''}`;

/** What the daemon takes of a place in a git read. */
export const placeRef = ({ folderId, workspaceId }: GitPlaceKey): PlaceRef =>
    workspaceId === undefined ? { folderId } : { folderId, workspaceId };

/** What the app keeps of the changes of the branch (the `branch` scope: what is committed on it, against its base): the counts, never the files. */
export interface BranchSummary {
    /** Files that changed, whether or not the daemon listed them all. */
    files: number;
    additions: number;
    deletions: number;
    /** How the base stood: anything but `ready` means there was nothing to count from, so the counts say nothing. */
    baseState: GitBaseState | undefined;
    /** Every file's lines were counted: when false the additions and deletions are a lower bound. */
    complete: boolean;
}

/** The counts of a `branch` read, or `null` for a place that is no repository. */
export function summarize(changes: GitChanges): BranchSummary | null {
    if (!changes.isRepository) return null;

    return {
        files: changes.fileCount,
        additions: changes.additions,
        deletions: changes.deletions,
        baseState: changes.baseState,
        complete: changes.statsComplete,
    };
}

/**
 * One kind of fact of a place, as the last good answer and what became of the reads since: `value` is the newest answer there was, kept when a later read fails (`stale`,
 * with the reason in `error`, and the daemon's status in `errorStatus` when it gave one), `loading` while a read is on its way and `settled` once the first read has ended, one
 * way or the other. A read that starts makes the answers of the reads before it, that did not end yet, out of date: they are dropped when they come.
 */
export class Fact<T> {
    value: T | undefined;
    stale = false;
    error: string | undefined;
    errorStatus: number | undefined;
    loading = false;
    settled = false;
    /** Monotonic sequence of the last successful read (0 until one succeeds). */
    seq = 0;
    #request = 0;
    #inFlight: Promise<void> | undefined;
    pending = false;

    constructor(
        private readonly read: () => Promise<T>,
        private readonly nextSeq?: () => number
    ) {
        makeAutoObservable<Fact<T>, 'read' | 'nextSeq'>(this, { read: false, nextSeq: false, value: observableRef });
    }

    /** Reads again. Never rejects: a failure is `stale` and `error`. A `quiet` read does not say it is loading, so what disables itself while a read is on its way does not blink at a read made on a timer. Pass `force` to supersede an in-flight read even when `quiet`. */
    refresh(quiet = false, force = false): Promise<void> {
        if (quiet && !force && this.#inFlight) return this.#inFlight;

        const request = ++this.#request;
        const seq = this.nextSeq?.();
        this.pending = true;

        if (!quiet) this.loading = true;

        const run = (async () => {
            try {
                const value = await this.read();

                if (request !== this.#request) return;

                runInAction(() => {
                    // An answer that says what the last one said keeps its objects, so what draws them is not drawn again.
                    this.value = keepEqual<T | undefined>(this.value, value);
                    this.stale = false;
                    this.error = undefined;
                    this.errorStatus = undefined;
                    this.loading = false;
                    this.settled = true;
                    if (seq !== undefined) this.seq = seq;
                });
            } catch (error) {
                if (request !== this.#request) return;

                runInAction(() => {
                    this.stale = true;
                    this.error = errorMessage(error);
                    this.errorStatus = error instanceof TransportError ? error.status : undefined;
                    this.loading = false;
                    this.settled = true;
                });
            } finally {
                if (request === this.#request)
                    runInAction(() => {
                        this.pending = false;
                    });
            }
        })();
        this.#inFlight = run;
        void run.finally(() => {
            if (this.#inFlight === run) this.#inFlight = undefined;
        });
        return run;
    }
}

/** What `GET git/pull-request` says of a place that is a repository. */
type GitHubFacts = Extract<GitPullRequestInfo, { isRepository: true }>;

/** The facts of one place: its status, the summary of the branch's changes, and its pull request, each with its own reads. Nothing here ever holds the answer for another place. */
export class PlaceFacts {
    readonly status: Fact<GitStatus>;
    readonly changes: Fact<BranchSummary | null>;
    readonly pullRequest: Fact<GitPullRequestInfo>;
    /**
     * How many rounds of reads of the whole place the store has started (the first observer, the window's focus, a `refresh`): a view that draws more than the store keeps, such as
     * the Changes tab's files, reads again when this changes, so it has no triggers of its own. Not counted while the window is hidden, since nothing is read then.
     */
    generation = 0;
    /**
     * A change of the place's branch is under way (`BranchSwitch`). The daemon runs a switch and the moves to and from `origin` one at a time, so a fetch, pull or push pressed meanwhile would
     * act on the NEW branch once the switch ended: while this is set the buttons of those moves are off (`RemoteActions.busy`).
     */
    switching = false;
    /** A pull request is being described and created for this place. */
    creatingPullRequest = false;
    /** A comparison base change is awaiting the daemon. */
    changingBase = false;
    readonly #ci: PullRequestCiStore;

    constructor(
        readonly key: GitPlaceKey,
        transport: Pick<Transport, 'getGitStatus' | 'getGitChanges' | 'getGitPullRequest'>
    ) {
        const place = placeRef(key);
        const ci = pullRequestCiOf(transport);

        this.#ci = ci;
        this.status = new Fact(
            () => transport.getGitStatus(key.projectId, place),
            () => nextGitReadSeq(transport)
        );
        this.changes = new Fact(async () => summarize(await transport.getGitChanges(key.projectId, place, 'branch')));
        this.pullRequest = new Fact(() => transport.getGitPullRequest(key.projectId, place), ci.next);
        makeAutoObservable(this, { key: false, status: false, changes: false, pullRequest: false });
    }

    /** Notes that a round of reads has started. */
    startRound(): void {
        this.generation++;
    }

    /** Monotonic sequence of the last successful `status` read for this place (0 until one succeeds). */
    get statusSeq(): number {
        return this.status.seq;
    }

    /** Whether the place is a repository: `undefined` until the status has answered. */
    get isRepository(): boolean | undefined {
        return this.status.value?.isRepository;
    }

    /**
     * Enough has been read to draw: the status and the changes (both are the daemon's own `git`, quick) have each ended once, either way. The pull request is not waited for, since
     * it goes to the network through `gh`; what it says comes in when it does.
     */
    get ready(): boolean {
        return this.status.settled && this.changes.settled;
    }

    /** The tree has uncommitted files. */
    get dirty(): boolean {
        const { value } = this.status;

        return value?.isRepository === true && value.entries.length > 0;
    }

    /** How the branch stands against its base. */
    get base(): GitBase | undefined {
        const { value } = this.status;

        return value?.isRepository === true ? value.base : undefined;
    }

    /** The summary of what is committed on the branch, when the place is a repository. */
    get branch(): BranchSummary | undefined {
        return this.changes.value ?? undefined;
    }

    /** What GitHub says of the place, when it is a repository: whether `gh` can be asked, and the pull request of the branch. */
    get github(): GitHubFacts | undefined {
        const { value } = this.pullRequest;

        return value?.isRepository === true ? value : undefined;
    }

    /** The pull request of the branch, when there is one, with the newest counts of its checks: the device tells of them between the reads too. */
    get pr(): GitPullRequest | undefined {
        const pr = this.github?.pullRequest;

        if (!pr) return undefined;

        const checks = this.#ci.latest(pr.url, pr.checks, this.pullRequest.seq);

        return checks === pr.checks ? pr : { ...pr, checks };
    }

    /** Why GitHub cannot be asked, when `gh` is missing or not signed in. */
    get access(): GitHubAccess | undefined {
        return this.github?.access;
    }

    /** The repository `origin` names, when it names one. */
    get repo(): GitHubRepo | undefined {
        return this.github?.repo;
    }

    /** `gitlab` when `origin` is on a GitLab host, whose pull requests are merge requests read through `glab`; absent for GitHub. */
    get provider(): 'gitlab' | undefined {
        return this.github?.provider;
    }

    /** A check of an open pull request is not finished: the reason to read it again soon. */
    get checksPending(): boolean {
        const { pr } = this;

        return pr !== undefined && (pr.state === 'open' || pr.state === 'draft') && areChecksRunning(pr.checks);
    }
}

interface Slot {
    facts: PlaceFacts;
    /** How many components read this place now. */
    observers: number;
    /** How many lightweight status-only readers (such as the sidebar checkout badge) keep this slot from eviction. */
    statusObservers: number;
    statusReading: boolean;
    statusRefreshAgain: boolean;
    /** A branch operation may have moved this checkout while it was idle. */
    invalidated?: true;
    /** When the newest round of reads started. */
    startedAt: number;
    watchFailures: number;
    nextWatchAt: number;
    /** The wait for the next read of the pull request while a check is pending. */
    timer: ReturnType<typeof setTimeout> | undefined;
    /** Ends following whether a check is pending: a re-run makes it so between the reads. */
    unfollow: (() => void) | undefined;
}

const isHidden = () => typeof document !== 'undefined' && document.hidden;

/**
 * The git facts of the places the window shows, shared by everything that draws them (the Info tab and the Changes tab): one answer per
 * place instead of one per component. A place is read only while something observes it (`observe`, counted, so the Info tab and the Changes tab together are one reader), and then:
 *
 * - once when the first observer comes (not when another place's observer is added, and not again within a second of a read that just started);
 * - when the window gets focus or becomes visible again (the branch changes in a terminal or by an agent while the app is in the background), one read for both events;
 * - when the caller says so (`refresh`): the end of a run of the open chat, a commit, a fetch, a pull or a push;
 * - every `GIT_WATCH_MS` while an agent works in the place (`watch`, which the chat view asks for): the status alone, and the round only when the status says something new;
 * - every `GIT_POLL_MS` while a check of the place's pull request is not finished, and for the pull request alone.
 *
 * Nothing is read while the window is hidden: the read that was due waits for the window to be visible again, which asks for all of them. A place that turned out to be no repository
 * is asked about its status alone on later reads, until it is one. A failed read keeps the last good answer, marked stale.
 */
export class GitFacts {
    readonly #slots = new Map<string, Slot>();
    #listening = false;
    #lastWindowRead = Number.NEGATIVE_INFINITY;

    constructor(
        private readonly transport: Pick<Transport, 'getGitStatus' | 'getGitChanges' | 'getGitPullRequest'> &
            Partial<Pick<Transport, 'getGitBranchPullRequests'>>
    ) {}

    /** The facts of a place, made when it is first asked for. Asking reads nothing: `observe` does. */
    of(key: GitPlaceKey): PlaceFacts {
        return this.#slot(key).facts;
    }

    /**
     * Reads the place while the caller needs it. Gives back what ends that: a place nobody observes is not read again, keeps its last answer for a while, and is
     * dropped in the end, so a person who visits many places keeps only the latest ones.
     */
    observe(key: GitPlaceKey): () => void {
        const slot = this.#slot(key);
        const { facts } = slot;

        slot.observers++;

        if (slot.observers === 1) {
            this.#listen();
            slot.unfollow = reaction(
                () => facts.checksPending,
                () => this.#schedule(slot)
            );
        }

        const reading = facts.status.loading || facts.changes.loading || facts.pullRequest.loading;
        const known = facts.status.settled;

        // A first observer asks unless a read has just begun for another; a later one only when nothing was ever read (the window was hidden, or the read ended before it came).
        if (
            slot.invalidated ||
            (!reading && (!known || (slot.observers === 1 && Date.now() - slot.startedAt >= GIT_COALESCE_MS)))
        )
            this.#readAll(slot);
        // A place that is back within the second of its last read reads nothing, and the wait that its last observer's leaving ended is made again.
        else if (slot.observers === 1) this.#schedule(slot);

        let released = false;

        return () => {
            if (released) return;

            released = true;
            this.#release(key, slot);
        };
    }

    /** Keeps a place's `status` slot alive without triggering `changes` or `pullRequest` reads. */
    observeStatus(key: GitPlaceKey): () => void {
        const slot = this.#slot(key);
        slot.statusObservers++;
        let released = false;

        return () => {
            if (released) return;

            released = true;
            slot.statusObservers--;
            if (slot.observers === 0 && slot.statusObservers === 0) this.#trimIdle(key, slot);
        };
    }

    /** Refreshes `status` quietly without dropping triggers that land while another read is in flight. */
    async refreshStatus(key: GitPlaceKey): Promise<void> {
        const slot = this.#slot(key);
        if (slot.statusReading) {
            slot.statusRefreshAgain = true;
            return;
        }
        slot.statusReading = true;
        try {
            do {
                slot.statusRefreshAgain = false;
                const { facts } = slot;
                if (facts.status.pending) {
                    // Another read was already in flight before this trigger: wait for it, then read once more so no newer change is dropped.
                    slot.statusRefreshAgain = true;
                    await facts.status.refresh(true);
                    continue;
                }
                const before = facts.status.value;
                const generation = facts.generation;
                await facts.status.refresh(true);
                if (facts.generation === generation && facts.status.value !== before) {
                    if (slot.observers > 0) this.#readAll(slot, true);
                    else slot.invalidated = true;
                }
            } while (this.#slots.get(keyText(key)) === slot && slot.statusReading && slot.statusRefreshAgain);
        } finally {
            slot.statusReading = false;
        }
    }

    /** Reads the place again now, when something observes it and the window is visible. */
    refresh(key: GitPlaceKey): void {
        const slot = this.#slots.get(keyText(key));

        if (slot && slot.observers > 0) this.#readAll(slot, false, true);
    }

    /**
     * Reads the status of an observed place while an agent works in it, so what the agent does with its own tools (a `git add`, a commit, a merge that ends) shows as it happens and not when the run ends.
     * It is one `git status`, asked quietly and not while another is on its way; only when the answer differs from the last one does the whole round of reads follow, so the lists of the Changes
     * tab come with it. The pull request is not read: it goes to the network, and the end of the run asks for it.
     */
    watch(key: GitPlaceKey): void {
        const slot = this.#slots.get(keyText(key));

        if (!slot || slot.observers === 0 || isHidden()) return;

        const { facts } = slot;

        if (facts.status.pending || Date.now() < slot.nextWatchAt) return;

        const before = facts.status.value;
        const generation = facts.generation;

        void facts.status.refresh(true).then(() => {
            if (facts.generation !== generation || facts.status.pending) return;

            slot.watchFailures = facts.status.stale ? Math.min(slot.watchFailures + 1, 4) : 0;
            slot.nextWatchAt = facts.status.stale
                ? Date.now() + Math.min(60_000, GIT_WATCH_MS * 2 ** slot.watchFailures) * (1 + Math.random() * 0.2)
                : 0;
            if (facts.status.value !== before && slot.observers > 0) this.#readAll(slot, true);
        });
    }

    /** Refreshes the observed checkouts and invalidates the idle ones after an operation that can move either. */
    refreshFolder({ projectId, folderId }: GitPlaceKey): void {
        for (const slot of this.#slots.values()) {
            const { key } = slot.facts;

            if (key.projectId !== projectId || key.folderId !== folderId) continue;

            slot.invalidated = true;
            if (slot.observers > 0) this.#readAll(slot, false, true);
        }
    }

    /** Reads every observed place again and marks the idle ones stale: what may be read of GitHub changed (the routed chats became known). */
    refreshAll(): void {
        for (const slot of this.#slots.values()) {
            slot.invalidated = true;
            if (slot.observers > 0) this.#readAll(slot, false, true);
        }
    }

    /** Ends every wait and listener. */
    dispose(): void {
        for (const slot of this.#slots.values()) {
            clearTimeout(slot.timer);
            slot.unfollow?.();
        }

        this.#slots.clear();
        this.#unlisten();
    }

    #slot(key: GitPlaceKey): Slot {
        const text = keyText(key);
        let slot = this.#slots.get(text);

        if (!slot) {
            slot = {
                facts: new PlaceFacts({ ...key }, this.transport),
                observers: 0,
                statusObservers: 0,
                statusReading: false,
                statusRefreshAgain: false,
                startedAt: Number.NEGATIVE_INFINITY,
                watchFailures: 0,
                nextWatchAt: 0,
                timer: undefined,
                unfollow: undefined,
            };
            this.#slots.set(text, slot);
        }

        return slot;
    }

    #release(key: GitPlaceKey, slot: Slot): void {
        slot.observers--;

        if (slot.observers > 0) return;

        clearTimeout(slot.timer);
        slot.timer = undefined;
        slot.unfollow?.();
        slot.unfollow = undefined;

        if (slot.statusObservers === 0) this.#trimIdle(key, slot);

        if (![...this.#slots.values()].some(candidate => candidate.observers > 0)) this.#unlisten();
    }

    #trimIdle(key: GitPlaceKey, slot: Slot): void {
        // Idle places stay in the order they were left, the one left longest ago first, and only the latest few are kept.
        const text = keyText(key);

        if (this.#slots.get(text) === slot) {
            this.#slots.delete(text);
            this.#slots.set(text, slot);
        }

        const idle = [...this.#slots].filter(
            ([, candidate]) => candidate.observers === 0 && candidate.statusObservers === 0
        );

        for (const [name] of idle.slice(0, Math.max(0, idle.length - MAX_IDLE_PLACES))) this.#slots.delete(name);
    }

    readonly #onWindow = (): void => {
        if (isHidden()) return;

        const at = Date.now();

        if (at - this.#lastWindowRead < GIT_COALESCE_MS) return;

        this.#lastWindowRead = at;

        for (const slot of this.#slots.values()) if (slot.observers > 0) this.#readAll(slot);
    };

    #listen(): void {
        if (this.#listening || typeof window === 'undefined') return;

        this.#listening = true;
        window.addEventListener('focus', this.#onWindow);
        document.addEventListener('visibilitychange', this.#onWindow);
    }

    #unlisten(): void {
        if (!this.#listening) return;

        this.#listening = false;
        window.removeEventListener('focus', this.#onWindow);
        document.removeEventListener('visibilitychange', this.#onWindow);
    }

    #branchPullRequests(): BranchPullRequests | undefined {
        if (typeof this.transport.getGitBranchPullRequests !== 'function') return undefined;
        return branchPullRequestsOf(this.transport as Pick<Transport, 'getGitBranchPullRequests'>);
    }

    /** `watched` is a round that goes on from a status `watch` has just read: it does not read the status again, and leaves the pull request, which goes to the network, to the end of the run. */
    #readAll(slot: Slot, watched = false, refreshBranches = false): void {
        if (isHidden()) return;

        slot.invalidated = undefined;
        slot.watchFailures = 0;
        slot.nextWatchAt = 0;
        const { facts } = slot;
        const wasNoRepository = facts.isRepository === false;
        const previousBranch =
            facts.status.value?.isRepository && facts.status.value.head.kind === 'branch'
                ? facts.status.value.head.name
                : undefined;

        facts.startRound();

        if (refreshBranches && !watched && previousBranch) {
            this.#branchPullRequests()?.refreshBranch(
                { projectId: facts.key.projectId, folderId: facts.key.folderId, branch: previousBranch },
                true
            );
        }

        const status = watched ? Promise.resolve() : facts.status.refresh();

        slot.startedAt = Date.now();

        if (refreshBranches && !watched) {
            void status.then(() => {
                const nextBranch =
                    facts.status.value?.isRepository && facts.status.value.head.kind === 'branch'
                        ? facts.status.value.head.name
                        : undefined;
                if (nextBranch && nextBranch !== previousBranch) {
                    this.#branchPullRequests()?.refreshBranch(
                        { projectId: facts.key.projectId, folderId: facts.key.folderId, branch: nextBranch },
                        true
                    );
                }
            });
        }

        if (!wasNoRepository) return this.#readRest(slot, watched);

        // A folder that is no repository is asked about its status alone, until it becomes one.
        void status.then(() => {
            if (facts.isRepository === true) this.#readRest(slot, watched);
        });
    }

    #readRest(slot: Slot, watched: boolean): void {
        void slot.facts.changes.refresh();

        if (!watched) this.#readPullRequest(slot);
    }

    #readPullRequest(slot: Slot): void {
        void slot.facts.pullRequest.refresh().then(() => {
            const { facts } = slot;
            if (!facts.pullRequest.stale && facts.repo && facts.pr) {
                this.#branchPullRequests()?.noteCurrent(
                    { projectId: facts.key.projectId, folderId: facts.key.folderId, branch: facts.pr.head },
                    facts.repo,
                    facts.pr
                );
            }
            this.#schedule(slot);
        });
    }

    /** Waits for the next read of the pull request when a check is not finished and somebody is looking. The wait is not renewed while the window is hidden: the window's return reads again, and that renews it. */
    #schedule(slot: Slot): void {
        clearTimeout(slot.timer);
        slot.timer = undefined;

        if (slot.observers === 0 || !slot.facts.checksPending) return;

        slot.timer = setTimeout(() => {
            slot.timer = undefined;

            if (isHidden() || slot.observers === 0) return;

            this.#readPullRequest(slot);
        }, GIT_POLL_MS);
    }
}

const stores = new WeakMap<object, GitFacts>();

/** The git facts of a transport: made on first use and kept while the app runs, so the Info tab and the Changes tab read the same ones. */
export function gitFactsOf(
    transport: Pick<Transport, 'getGitStatus' | 'getGitChanges' | 'getGitPullRequest'> &
        Partial<Pick<Transport, 'getGitBranchPullRequests'>>
): GitFacts {
    let store = stores.get(transport);

    if (!store) {
        store = new GitFacts(transport);
        stores.set(transport, store);
    }

    return store;
}
