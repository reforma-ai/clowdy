import { errorMessage } from '@clowdy/lib';
import { BRANCH_PR_ARCHIVE_LIMIT, latestBranchPullRequest, MAX_INTERACTIVE_SLOW } from '@clowdy/protocol';
import { makeAutoObservable, observable, observableRef, runInAction } from 'mobx';
import { useEffect } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { browserStorage, type KeyValueStorage, readStored, writeStored } from '../../stores/storage';
import { onFolderGitRefresh } from '../openWith/useFolderGit';
import { keepEqual } from './keepEqual';

import type {
    GitBranchPullRequests,
    GitBranchPullRequestView,
    GitHubRepo,
    GitPullRequestSummary,
} from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';
import type { WorkspaceHead, WorkspaceRef } from '../openWith/workspaceHead';

export interface BranchPullRequestKey {
    projectId: string;
    folderId: string;
    branch: string;
}

type HistoryTransport = Pick<Transport, 'getGitBranchPullRequests'>;
const REFRESH_MS = 60_000;
const COALESCE_MS = 1000;
/** One slow permit stays free, so a list of worktrees never waits for the badges of its branches. */
const MAX_PENDING = MAX_INTERACTIVE_SLOW - 1;
const MAX_IDLE = 32;
const keyText = ({ projectId, folderId, branch }: BranchPullRequestKey, view: GitBranchPullRequestView) =>
    JSON.stringify([projectId, folderId, branch, view]);
const branchText = ({ projectId, folderId, branch }: BranchPullRequestKey) =>
    JSON.stringify([projectId, folderId, branch]);
const repoKey = ({ host, owner, name }: GitHubRepo) => `${host}/${owner}/${name}`.toLowerCase();
const hidden = () => typeof document !== 'undefined' && document.hidden;
const coversCurrent = (known: GitPullRequestSummary | undefined, pr: GitPullRequestSummary) =>
    known !== undefined &&
    (known.updatedAt > pr.updatedAt ||
        (known.updatedAt === pr.updatedAt && !(known.commitCount === undefined && pr.commitCount !== undefined)));

interface BranchCurrentState {
    current: { repo: GitHubRepo; pr: GitPullRequestSummary } | undefined;
}

/**
 * Keep live PRs, or the newest merged PR when none are live and the branch has not moved past it (`movedPast`): once it has commits of its own since, that PR is history and
 * the branch is not shown as merged. A PR whose CI the chat follows (`isFollowed`) stays below them until the chat lets it go. Legacy manual archive marks do not affect the
 * grouping.
 */
export function partitionPullRequests<T extends Pick<GitPullRequestSummary, 'number' | 'state' | 'movedPast'>>(
    rows: readonly T[],
    isFollowed: (row: T) => boolean = () => false
) {
    const sorted = [...rows].sort((a, b) => b.number - a.number);
    const visible = sorted.filter(pr => pr.state === 'open' || pr.state === 'draft');
    if (!visible.length) {
        const latest = sorted.find(pr => pr.state === 'merged');
        if (latest && !latest.movedPast) visible.push(latest);
    }
    visible.push(...sorted.filter(pr => !visible.includes(pr) && isFollowed(pr)));
    const active = new Set(visible);
    return { visible, archived: sorted.filter(pr => !active.has(pr)).slice(0, BRANCH_PR_ARCHIVE_LIMIT) };
}

/** A branch has one history, regardless of which chat is observing it. */
export class BranchPullRequestFact {
    value: GitBranchPullRequests | undefined;
    loading = false;
    stale = false;
    error: string | undefined;
    #revision = 0;
    #pending: Promise<void> | undefined;
    #starting = false;
    #lastRequested = Number.NEGATIVE_INFINITY;
    #refreshAgain = false;
    readonly #read: () => Promise<void>;
    readonly #shared: BranchCurrentState;
    readonly #onAccept: ((value: GitBranchPullRequests, sourceSeq?: number) => void) | undefined;

    constructor(
        readonly key: BranchPullRequestKey,
        read: (fact: BranchPullRequestFact) => Promise<void>,
        shared: BranchCurrentState = observable.object<BranchCurrentState>({ current: undefined }, {}, { deep: false }),
        onAccept?: (value: GitBranchPullRequests, sourceSeq?: number) => void
    ) {
        this.#read = () => read(this);
        this.#shared = shared;
        this.#onAccept = onAccept;
        makeAutoObservable(this, { key: false, value: observableRef, current: false });
    }

    get pending(): boolean {
        return this.#pending !== undefined;
    }

    /** The current-PR read may see a new PR before the branch history catches up. */
    get current(): { repo: GitHubRepo; pr: GitPullRequestSummary } | undefined {
        return this.#shared.current;
    }

    set current(value: { repo: GitHubRepo; pr: GitPullRequestSummary } | undefined) {
        this.#shared.current = value;
    }

    /** Use all known PRs, including a current PR that has not appeared in history yet. */
    get pullRequests(): readonly GitPullRequestSummary[] {
        const list = this.value?.pullRequests ?? [];
        const pr = this.current?.pr;
        if (!pr) return list;

        const known = list.find(item => item.url === pr.url);
        if (coversCurrent(known, pr)) return list;

        return [
            ...list.filter(item => item.url !== pr.url),
            { ...pr, archived: pr.state === 'merged' || pr.state === 'closed' ? known?.archived : undefined },
        ];
    }

    get visiblePullRequests(): readonly GitPullRequestSummary[] {
        return partitionPullRequests(this.pullRequests).visible;
    }

    noteCurrent(repo: GitHubRepo, pr: GitPullRequestSummary): void {
        if (pr.head !== this.key.branch) return;
        if (this.value && (!this.value.repo || repoKey(this.value.repo) !== repoKey(repo))) return;

        const known = this.value?.pullRequests.find(item => item.url === pr.url);
        if (coversCurrent(known, pr)) return;

        if (this.current?.pr.url === pr.url && this.current.pr.updatedAt > pr.updatedAt) return;
        // A place supplies the full PR, including CI checks. The shared history only keeps its summary.
        const { number, title, url, state, base, head, updatedAt, commitCount } = pr;
        this.current = keepEqual(this.current, {
            repo,
            pr: { number, title, url, state, base, head, updatedAt, ...(commitCount !== undefined && { commitCount }) },
        });
    }

    /** Reads once for all callers sharing this branch. */
    refresh(force = false): Promise<void> {
        if (this.#pending) {
            if (force && !this.#starting) this.#refreshAgain = true;
            return this.#pending ?? Promise.resolve();
        }
        if (!force && Date.now() - this.#lastRequested < COALESCE_MS) return Promise.resolve();
        this.#lastRequested = Date.now();

        this.loading = true;
        this.#starting = true;
        queueMicrotask(() => {
            this.#starting = false;
        });
        const revision = ++this.#revision;
        this.#pending = this.#read().finally(() => {
            this.#pending = undefined;
            this.#starting = false;
            if (revision === this.#revision)
                runInAction(() => {
                    this.loading = false;
                });
            this.#refreshIfQueued();
        });
        return this.#pending;
    }

    /** Reads as a queued job. A rejected read leaves the last good answer visible. */
    async read(load: () => Promise<GitBranchPullRequests>, sourceSeq?: number): Promise<void> {
        const revision = this.#revision;
        try {
            const value = await load();
            if (revision === this.#revision) this.accept(value, sourceSeq);
        } catch (error) {
            if (revision !== this.#revision) return;
            runInAction(() => {
                this.stale = true;
                this.error = errorMessage(error);
            });
        }
    }

    /** Replaces the branch's known answer; also invalidates any older read on another matching view. */
    accept(value: GitBranchPullRequests, sourceSeq?: number): void {
        runInAction(() => {
            this.applyValue(value);
            this.#onAccept?.(value, sourceSeq);
        });
    }

    /** Applies a read or cross-view sync without re-entering cross-view propagation. */
    applyValue(value: GitBranchPullRequests, keepCurrent = false, bumpRevision = true): void {
        if (bumpRevision) this.#revision++;
        if (this.current && !keepCurrent) {
            const { repo, pr } = this.current;
            const known = value.pullRequests.find(item => item.url === pr.url);
            if (!value.repo || repoKey(value.repo) !== repoKey(repo) || coversCurrent(known, pr))
                this.current = undefined;
        }
        this.value = keepEqual(this.value, value);
        this.stale = value.stale === true;
        this.error = undefined;
        this.loading = false;
    }

    #refreshIfQueued(): void {
        if (!this.#refreshAgain || this.#pending) return;
        this.#refreshAgain = false;
        void this.refresh(true);
    }
}

interface Slot {
    fact: BranchPullRequestFact;
    observers: number;
    startedAt: number;
    readSeq: number;
}

/** Only observed branches get network reads. The shared queue caps the number of simultaneous requests. */
export class BranchPullRequests {
    readonly #slots = new Map<string, Slot>();
    readonly #currents = new Map<string, BranchCurrentState>();
    readonly #workspaceBranches = new Map<string, string | null | undefined>();
    readonly #queue: Record<GitBranchPullRequestView, Array<() => Promise<void>>> = { badge: [], history: [] };
    #active = 0;
    #activeHistory = 0;
    #nextReadSeq = 0;
    #timer: ReturnType<typeof setInterval> | undefined;
    #stopFolder: (() => void) | undefined;
    #lastWindowRead = Number.NEGATIVE_INFINITY;

    constructor(
        private readonly transport: HistoryTransport,
        private readonly storage: KeyValueStorage | undefined = browserStorage()
    ) {}

    /** Retain the last actual head even when a workspace's folder has gone, including after an app restart. */
    rememberWorkspaceBranch(projectId: string, workspaceId: string, branch: string | null): void {
        const key = this.#workspaceBranchKey(projectId, workspaceId);
        if (this.#rememberedBranch(key) === branch) return;
        this.#workspaceBranches.set(key, branch);
        writeStored(this.storage, key, branch);
    }

    workspaceHistoryBranch(
        projectId: string,
        workspace: WorkspaceRef,
        head: WorkspaceHead | undefined
    ): string | undefined {
        if (!workspace.ready || !head) return undefined;
        if (!head.gone) return head.detached ? undefined : head.branch;
        const remembered = this.#rememberedBranch(this.#workspaceBranchKey(projectId, workspace.id));
        return remembered === undefined ? workspace.branch : (remembered ?? undefined);
    }

    #workspaceBranchKey(projectId: string, workspaceId: string): string {
        return `clowdy:branch-pull-requests:workspace:${JSON.stringify([projectId, workspaceId])}`;
    }

    #rememberedBranch(key: string): string | null | undefined {
        if (!this.#workspaceBranches.has(key)) {
            const stored = readStored(this.storage, key);
            this.#workspaceBranches.set(key, typeof stored === 'string' || stored === null ? stored : undefined);
        }
        return this.#workspaceBranches.get(key);
    }

    of(key: BranchPullRequestKey, view: GitBranchPullRequestView = 'history'): BranchPullRequestFact {
        return this.#slot(key, view).fact;
    }

    observe(key: BranchPullRequestKey, view: GitBranchPullRequestView = 'history'): () => void {
        const slot = this.#slot(key, view);
        slot.observers++;
        this.#listen();
        if (slot.observers === 1 && Date.now() - slot.startedAt >= COALESCE_MS && !hidden()) void slot.fact.refresh();

        let released = false;
        return () => {
            if (released) return;
            released = true;
            if (--slot.observers > 0) return;

            // Retain a short cache of the branches the person recently left.
            const text = keyText(key, view);
            this.#slots.delete(text);
            this.#slots.set(text, slot);
            const idle = [...this.#slots].filter(([, candidate]) => candidate.observers === 0);
            for (const [id] of idle.slice(0, Math.max(0, idle.length - MAX_IDLE))) this.#slots.delete(id);
            for (const branchKey of [...this.#currents.keys()]) {
                const parsed = JSON.parse(branchKey) as [string, string, string];
                const candidate: BranchPullRequestKey = {
                    projectId: parsed[0],
                    folderId: parsed[1],
                    branch: parsed[2],
                };
                if (!this.#slots.has(keyText(candidate, 'badge')) && !this.#slots.has(keyText(candidate, 'history'))) {
                    this.#currents.delete(branchKey);
                }
            }
            if (![...this.#slots.values()].some(candidate => candidate.observers > 0)) this.#unlisten();
        };
    }

    /** Records a newly discovered current PR for every view (`badge` and `history`) of the branch. */
    noteCurrent(key: BranchPullRequestKey, repo: GitHubRepo, pr: GitPullRequestSummary): void {
        if (pr.head !== key.branch) return;
        const historySlot = this.#slots.get(keyText(key, 'history'));
        const badgeSlot = this.#slots.get(keyText(key, 'badge'));
        const target = historySlot?.fact ?? badgeSlot?.fact;
        if (target) {
            target.noteCurrent(repo, pr);
            return;
        }
        const shared = this.#sharedFor(key);
        if (shared.current?.pr.url === pr.url && shared.current.pr.updatedAt > pr.updatedAt) return;
        const { number, title, url, state, base, head, updatedAt, commitCount } = pr;
        shared.current = keepEqual(shared.current, {
            repo,
            pr: { number, title, url, state, base, head, updatedAt, ...(commitCount !== undefined && { commitCount }) },
        });
    }

    /** Refreshes observed slots for this branch across views (`badge` and `history`). */
    refreshBranch(key: BranchPullRequestKey, force = true): void {
        if (hidden()) return;
        for (const view of ['badge', 'history'] as const) {
            const slot = this.#slots.get(keyText(key, view));
            if (slot?.observers) void slot.fact.refresh(force);
        }
    }

    refreshFolder(projectId: string, folderId: string): void {
        for (const { fact, observers } of this.#slots.values())
            if (observers && fact.key.projectId === projectId && fact.key.folderId === folderId && !hidden())
                void fact.refresh(true);
    }

    #sharedFor(key: BranchPullRequestKey): BranchCurrentState {
        const id = branchText(key);
        let shared = this.#currents.get(id);
        if (!shared) {
            shared = observable.object<BranchCurrentState>({ current: undefined }, {}, { deep: false });
            this.#currents.set(id, shared);
        }
        return shared;
    }

    #slot(key: BranchPullRequestKey, view: GitBranchPullRequestView): Slot {
        const text = keyText(key, view);
        let slot = this.#slots.get(text);
        if (!slot) {
            const { projectId, folderId, branch } = key;
            const shared = this.#sharedFor(key);
            const fact = new BranchPullRequestFact(
                { ...key },
                fact =>
                    this.#enqueue(view, async () => {
                        const current = this.#slots.get(text);
                        if (!current?.observers || current.fact !== fact || hidden()) return;
                        current.startedAt = Date.now();
                        const readSeq = ++this.#nextReadSeq;
                        current.readSeq = readSeq;
                        await fact.read(async () => {
                            const value = await this.transport.getGitBranchPullRequests(
                                projectId,
                                folderId,
                                branch,
                                view
                            );
                            if (
                                view === 'badge' &&
                                value.stale &&
                                !value.pullRequests.length &&
                                value.repo &&
                                fact.value?.repo &&
                                repoKey(value.repo) === repoKey(fact.value.repo)
                            ) {
                                return { ...value, pullRequests: fact.value.pullRequests };
                            }
                            return value;
                        }, readSeq);
                    }),
                shared,
                (value, sourceSeq) => this.#syncAcrossViews(key, view, value, shared, sourceSeq)
            );
            slot = { fact, observers: 0, startedAt: Number.NEGATIVE_INFINITY, readSeq: 0 };
            this.#slots.set(text, slot);
        }
        return slot;
    }

    #syncAcrossViews(
        key: BranchPullRequestKey,
        sourceView: GitBranchPullRequestView,
        value: GitBranchPullRequests,
        shared: BranchCurrentState,
        sourceSeq?: number
    ): void {
        const seq = sourceSeq ?? ++this.#nextReadSeq;
        if (sourceView === 'history') {
            const badgeSlot = this.#slots.get(keyText(key, 'badge'));
            if (badgeSlot) {
                const latest = latestBranchPullRequest(value.pullRequests);
                const badgeNewerInFlight = badgeSlot.fact.pending && badgeSlot.readSeq > seq;
                badgeSlot.fact.applyValue(
                    { ...value, pullRequests: latest ? [latest] : [] },
                    true,
                    !badgeNewerInFlight
                );
            }
            return;
        }
        const historySlot = this.#slots.get(keyText(key, 'history'));
        if (!historySlot) return;
        const latest = value.pullRequests[0];
        if (!value.stale && value.repo && latest) {
            const historyValue = historySlot.fact.value;
            const knownInHistory = historyValue?.pullRequests.find(item => item.url === latest.url);
            if (!coversCurrent(knownInHistory, latest)) {
                historySlot.fact.noteCurrent(value.repo, latest);
            }
            return;
        }
        if (
            !value.stale &&
            value.pullRequests.length === 0 &&
            historySlot.observers &&
            historySlot.fact.visiblePullRequests.length > 0
        ) {
            if (shared.current && (shared.current.pr.state === 'open' || shared.current.pr.state === 'draft')) {
                shared.current = undefined;
            }
            void historySlot.fact.refresh(true);
        }
    }

    #enqueue(view: GitBranchPullRequestView, run: () => Promise<void>): Promise<void> {
        return new Promise(resolve => {
            this.#queue[view].push(async () => {
                try {
                    await run();
                } finally {
                    resolve();
                }
            });
            this.#pump();
        });
    }

    #pump(): void {
        while (this.#active < MAX_PENDING) {
            const view = this.#queue.badge.length > 0 ? 'badge' : 'history';
            // Leave one provider read permit free for the next visible badge when history is slow.
            if (view === 'history' && this.#activeHistory >= MAX_PENDING - 1) return;
            const next = this.#queue[view].shift();
            if (!next) return;
            this.#active++;
            if (view === 'history') this.#activeHistory++;
            void next().finally(() => {
                this.#active--;
                if (view === 'history') this.#activeHistory--;
                this.#pump();
            });
        }
    }

    readonly #onWindow = (): void => {
        if (hidden() || Date.now() - this.#lastWindowRead < COALESCE_MS) return;
        this.#lastWindowRead = Date.now();
        for (const { fact, observers } of this.#slots.values()) if (observers) void fact.refresh();
    };

    #listen(): void {
        if (this.#timer !== undefined || typeof window === 'undefined') return;
        this.#timer = setInterval(this.#onWindow, REFRESH_MS);
        window.addEventListener('focus', this.#onWindow);
        document.addEventListener('visibilitychange', this.#onWindow);
        this.#stopFolder = onFolderGitRefresh((projectId, folderId) => this.refreshFolder(projectId, folderId));
    }

    #unlisten(): void {
        clearInterval(this.#timer);
        this.#timer = undefined;
        if (typeof window === 'undefined') return;
        window.removeEventListener('focus', this.#onWindow);
        document.removeEventListener('visibilitychange', this.#onWindow);
        this.#stopFolder?.();
        this.#stopFolder = undefined;
    }
}

const stores = new WeakMap<HistoryTransport, BranchPullRequests>();
export function branchPullRequestsOf(transport: HistoryTransport): BranchPullRequests {
    let store = stores.get(transport);
    if (!store) {
        store = new BranchPullRequests(transport);
        stores.set(transport, store);
    }
    return store;
}

export function useBranchPullRequests(
    key: BranchPullRequestKey | undefined,
    view: GitBranchPullRequestView = 'history',
    transport?: HistoryTransport
): BranchPullRequestFact | undefined {
    const contextTransport = usePlaceTransport();
    const store = branchPullRequestsOf(transport ?? contextTransport);
    const fact = key && store.of(key, view);
    useEffect(() => (fact ? store.observe(fact.key, view) : undefined), [store, fact, view]);
    return fact;
}
