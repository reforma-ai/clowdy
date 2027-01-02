import { makeAutoObservable, observable, observableRef, runInAction } from 'mobx';

import { gitFactsOf } from '../features/changes/gitFacts';
import { keepEqual } from '../features/changes/keepEqual';
import { pullRequestCiOf } from '../features/ciRuns/pullRequestCi';
import { refreshFolderGit } from '../features/openWith';
import { afterVisible } from '../shared/afterVisible';
import { DeviceToolsStore } from './DeviceToolsStore';
import { GitHubStore } from './GitHubStore';
import { GitLabStore } from './GitLabStore';
import { ModelsStore } from './ModelsStore';
import { ProjectState } from './ProjectState';
import { StreamStore } from './StreamStore';

import type {
    AgentInfo,
    AutopilotLevelProfiles,
    ClowdyEvent,
    CommandResult,
    DelegationSettings,
    EventData,
    Project,
    ProjectId,
    RootSnapshot,
    WorkerBackendLink,
    WorktreeStart,
} from '@clowdy/protocol';
import type { DaemonEntryKind } from '../daemon/registry';
import type { CommandInput, FeedConnectedInfo, FeedStatus, Transport } from '../daemon/transport';
import type { SudoApprovalsStore } from '../features/sudo/SudoApprovalsStore';
import type { RootPhase, SyncStatus } from './RootStore';
import type { KeyValueStorage } from './storage';

const ITEMS_RETRY_MS = 2000;
const ITEMS_RETRY_MAX_MS = 60_000;
const SUDO_RETRY_MS = 2000;
const SUDO_RETRIES = 3;
/** Max missed events buffered during catch-up from a daemon without a server-side replay cap before falling back to a snapshot resync. */
export const MAX_LEGACY_CATCHUP_EVENTS = 200;
/** Idle window before falling back to a snapshot resync when a legacy daemon's replay has not reached `snapshot.cursor` (stalled, slow, or filtered tail). */
export const LEGACY_CATCHUP_SETTLE_MS = 500;

export interface SessionEventBatchEffects {
    agentsChanged: boolean;
    sudoChanged: boolean;
    modelsChanged: Set<string>;
    githubChanged: boolean;
    gitlabChanged: boolean;
    toolsChanged: boolean;
    gitChanged: Map<ProjectId, Set<string> | 'all'>;
    pullRequestCi: Map<string, Extract<EventData, { type: 'pullRequest.ci.changed' }>['checks']>;
    sharedRefresh: boolean;
    legacyLinkReload: boolean;
    skillsChanged: boolean;
    mcpChanged: boolean;
}

export function createSessionEventBatchEffects(): SessionEventBatchEffects {
    return {
        agentsChanged: false,
        sudoChanged: false,
        modelsChanged: new Set(),
        githubChanged: false,
        gitlabChanged: false,
        toolsChanged: false,
        gitChanged: new Map(),
        pullRequestCi: new Map(),
        sharedRefresh: false,
        legacyLinkReload: false,
        skillsChanged: false,
        mcpChanged: false,
    };
}

export interface SessionCatchUpResult {
    snapshot?: RootSnapshot;
    missed: readonly ClowdyEvent[];
    later: readonly ClowdyEvent[];
    caughtUpCursor: number;
}

/** Fields of an agent that determine which models it offers; usage and release checks are excluded so polls do not reload models. */
function modelIdentity(agent: AgentInfo): string {
    return JSON.stringify([
        agent.enabled,
        agent.status,
        agent.path,
        agent.version,
        agent.customCommand,
        agent.overrides,
        agent.settings,
        agent.signIn?.status,
        agent.signIn?.account,
        agent.signInSession?.step === 'done' ? agent.signInSession.startedAt : undefined,
    ]);
}

function changedModelAgentIds(previous: readonly AgentInfo[], next: readonly AgentInfo[]): string[] {
    const prevById = new Map(previous.map(agent => [agent.id, modelIdentity(agent)]));
    const changed: string[] = [];

    for (const agent of next) {
        const prev = prevById.get(agent.id);
        if (prev === undefined || prev !== modelIdentity(agent)) {
            changed.push(agent.id);
        }
    }

    return changed;
}

/** One daemon's observable data and feed, regardless of how its transport reaches the daemon. */
export class DaemonSession {
    readonly streams: StreamStore;
    readonly models: ModelsStore;
    readonly github: GitHubStore;
    readonly gitlab: GitLabStore;
    readonly tools: DeviceToolsStore;
    readonly states = observable.map<ProjectId, ProjectState>({}, { deep: false });
    phase: RootPhase = 'loading';
    loadError = '';
    projects: Project[] = [];
    spaceLinks: WorkerBackendLink[] = [];
    spaceLinksKnown = false;
    spaceLinkEvents = false;
    worktreeStart: WorktreeStart = 'checkout';
    worktreeStartRevision = 0;
    autopilotProfiles: Partial<AutopilotLevelProfiles> = {};
    autopilotProfilesRevision = 0;
    /** As the last snapshot or this window's last save has it. */
    delegation: DelegationSettings = {};
    agents: AgentInfo[] = [];
    agentsStatus: 'loading' | 'ready' | 'failed' = 'loading';
    agentsError = '';
    home?: string;
    cursor = 0;
    syncStatus: SyncStatus = 'connected';
    bannerVisible = false;
    #delegationRevision = 0;
    #feedLive = false;
    /** Events buffered while catching up after a lost feed or during a replay, flushed atomically in one action. */
    #missed?: ClowdyEvent[];
    #missedCursor = -1;
    /** True when the feed was lost (or a peer resumed) and catch-up needs a fresh `RootSnapshot` for ActivityStore. */
    #needSnapshot = false;
    /** True while the daemon confirmed `subscribed` with `head > cursor` and has not sent `caught-up` yet. */
    #awaitingFeedCatchUp = false;
    /** Whether the daemon reports `head` and `caught-up` on `subscribed` (and enforces server-side replay caps). */
    #serverSignalsCatchUp = false;
    /** Whether the connected daemon explicitly omitted `head` on `subscribed` (older daemon without `caught-up`). */
    #legacyCatchUp = false;
    /** For a legacy daemon whose snapshot returned before replay finished: buffer until events reach this cursor or go idle. */
    #legacyBoundary?: number;
    #legacySettleTimer?: ReturnType<typeof setTimeout>;
    /** Whether this catch-up's `connected` status reported `itemsSkipped` (retained across `#readMissedItems` until catch-up finishes). */
    #catchUpItemsSkipped = false;
    /** Highest cursor confirmed caught up by the daemon's `caught-up` frame during this catch-up. */
    #caughtUpCursor = 0;
    /** Snapshot fetched during catch-up, waiting for `caught-up` when `getRootSnapshot` finishes first. */
    #catchUpSnapshot?: RootSnapshot;
    #catchUpCallbacks?: {
        caughtUp: (result: SessionCatchUpResult) => void;
        resync: () => void;
    };
    #catchUps = 0;
    #catchUpTimer?: ReturnType<typeof setTimeout>;
    /** The opened streams lack what the feed skipped. */
    #itemsMissed = false;
    #itemReads = 0;
    #itemsTimer?: ReturnType<typeof setTimeout>;
    #cancelBanner?: () => void;
    #feedRecoveryTimer?: ReturnType<typeof setTimeout>;
    offlineStale = false;
    wentOffline = false;
    unsubscribe?: () => void;
    resyncTimer?: ReturnType<typeof setTimeout>;
    offlineStaleTimer?: ReturnType<typeof setTimeout>;
    resumeCursor?: number;
    resuming?: { done: Promise<void>; finish: () => void };
    retryAt = 0;
    reloadPromise?: Promise<RootSnapshot | undefined>;
    reloadStartedAt?: number;
    reloadFailing = false;
    reloadRevision = 0;
    #projectReads = 0;
    #appliedProjectRead = 0;
    #agentsSeq = 0;
    #agentsInflight: Promise<void> | undefined;
    #agentsScheduled = false;
    #sudo?: { approvals: SudoApprovalsStore; deviceName: () => string };
    #sudoSeq = 0;
    #sudoScheduled = false;
    #sudoTimer?: ReturnType<typeof setTimeout>;
    readonly #pendingModelChanges = new Set<string>();
    #modelChangesScheduled = false;
    #disposed = false;

    constructor(
        readonly daemonId: string,
        readonly kind: DaemonEntryKind,
        readonly transport: Transport,
        readonly gatedTransport: Transport = transport,
        readonly connectionId?: string,
        readonly machineId?: string,
        readonly backendId?: string,
        storage?: KeyValueStorage
    ) {
        this.streams = new StreamStore(gatedTransport);
        this.models = new ModelsStore(gatedTransport, { storage, scopeKey: daemonId });
        this.github = new GitHubStore(gatedTransport);
        this.gitlab = new GitLabStore(gatedTransport);
        this.tools = new DeviceToolsStore(gatedTransport);
        makeAutoObservable<DaemonSession, 'transport' | 'gatedTransport' | 'daemonId' | 'kind'>(this, {
            daemonId: false,
            kind: false,
            transport: false,
            gatedTransport: false,
            connectionId: false,
            machineId: false,
            backendId: false,
            streams: false,
            models: false,
            github: false,
            gitlab: false,
            tools: false,
            states: false,
            agents: observableRef,
            projects: observableRef,
            spaceLinks: observableRef,
            unsubscribe: false,
            resyncTimer: false,
            offlineStaleTimer: false,
            resumeCursor: false,
            resuming: false,
            retryAt: false,
            reloadPromise: false,
            reloadStartedAt: false,
            reloadRevision: false,
        });
    }

    /** True while catch-up is still buffering missed events or waiting for its snapshot and caught-up boundary. */
    get catchingUp(): boolean {
        return this.#missed !== undefined;
    }

    follow(cursor: number, onEvent: (event: ClowdyEvent) => void, onStatus: (status: FeedStatus) => void): void {
        if (this.#disposed) return;
        this.stopFeed();
        this.cursor = cursor;
        this.unsubscribe = this.gatedTransport.subscribe(cursor, onEvent, (status, itemsSkipped, info) => {
            if (info?.caughtUp) {
                this.#onFeedCaughtUp(info.head);
                return;
            }
            if (itemsSkipped) this.#itemsMissed = true;
            if (status === 'connected') this.#onFeedConnected(itemsSkipped, info);
            onStatus(status);
            if (status === 'connected' && this.#itemsMissed) void this.#readMissedItems();
        });
    }

    #onFeedConnected(itemsSkipped?: boolean, info?: FeedConnectedInfo): void {
        this.#serverSignalsCatchUp = info?.head !== undefined;
        this.#legacyCatchUp = info?.legacy === true;
        this.#awaitingFeedCatchUp = Boolean(info?.catchingUp);
        this.#clearLegacyBoundary();
        if (itemsSkipped) this.#catchUpItemsSkipped = true;
        this.#caughtUpCursor = 0;
        if (this.#awaitingFeedCatchUp && !this.#missed) {
            this.#missed = [];
            this.#missedCursor = -1;
        }
    }

    #clearLegacyBoundary(): void {
        this.#legacyBoundary = undefined;
        clearTimeout(this.#legacySettleTimer);
        this.#legacySettleTimer = undefined;
    }

    #armLegacySettle(): void {
        clearTimeout(this.#legacySettleTimer);
        this.#legacySettleTimer = setTimeout(() => {
            this.#legacySettleTimer = undefined;
            const resync = this.#catchUpCallbacks?.resync;
            this.#clearCatchUp();
            resync?.();
        }, LEGACY_CATCHUP_SETTLE_MS);
    }

    #onFeedCaughtUp(cursor?: number): void {
        if (this.#disposed) return;
        if (cursor !== undefined) this.#caughtUpCursor = Math.max(this.#caughtUpCursor, cursor);
        this.#awaitingFeedCatchUp = false;
        this.#tryFinishCatchUp();
    }

    /** The feed left out what the opened streams said during a long gap: they are read again until that works, over a later connection too. */
    async #readMissedItems(retryMs = ITEMS_RETRY_MS): Promise<void> {
        const read = ++this.#itemReads;
        clearTimeout(this.#itemsTimer);
        try {
            await this.streams.reloadAll();
            if (read === this.#itemReads) this.#itemsMissed = false;
        } catch {
            if (this.#disposed || read !== this.#itemReads || !this.#feedLive) return;
            this.#itemsTimer = setTimeout(
                () => void this.#readMissedItems(Math.min(retryMs * 2, ITEMS_RETRY_MAX_MS)),
                retryMs
            );
        }
    }

    stopFeed(): void {
        this.unsubscribe?.();
        this.unsubscribe = undefined;
        this.#feedLive = false;
        this.#itemReads++;
        clearTimeout(this.#itemsTimer);
        this.#awaitingFeedCatchUp = false;
        this.#clearLegacyBoundary();
        this.#pauseCatchUp();
    }

    /** From here on the feed repeats what was missed: nothing of it is applied live before catch-up completes. */
    startCatchUp(): void {
        if (!this.#missed) {
            this.#missed = [];
            this.#missedCursor = -1;
        }
        this.#needSnapshot = true;
        this.#awaitingFeedCatchUp = false;
        this.#serverSignalsCatchUp = false;
        this.#legacyCatchUp = false;
        this.#clearLegacyBoundary();
        this.#catchUpItemsSkipped = false;
        this.#caughtUpCursor = 0;
        this.#catchUpSnapshot = undefined;
        this.#pauseCatchUp();
    }

    #clearCatchUp(): void {
        this.#missed = undefined;
        this.#missedCursor = -1;
        this.#needSnapshot = false;
        this.#awaitingFeedCatchUp = false;
        this.#serverSignalsCatchUp = false;
        this.#legacyCatchUp = false;
        this.#clearLegacyBoundary();
        this.#catchUpItemsSkipped = false;
        this.#caughtUpCursor = 0;
        this.#catchUpSnapshot = undefined;
        this.#catchUpCallbacks = undefined;
        this.#pauseCatchUp();
    }

    #pauseCatchUp(): void {
        this.#catchUps++;
        clearTimeout(this.#catchUpTimer);
    }

    /** Keeps an event for the end of the catch-up; false when the feed is up to date. */
    keepMissed(event: ClowdyEvent): boolean {
        if (!this.#missed) return false;
        if (event.cursor > this.#missedCursor) {
            this.#missed.push(event);
            this.#missedCursor = event.cursor;
        } else if (!this.#missed.some(existing => existing.cursor === event.cursor)) {
            this.#missed.push(event);
            this.#missed.sort((a, b) => a.cursor - b.cursor);
        }
        if (!this.#serverSignalsCatchUp && this.#missed.length > MAX_LEGACY_CATCHUP_EVENTS) {
            const resync = this.#catchUpCallbacks?.resync;
            this.#clearCatchUp();
            resync?.();
            return true;
        }
        if (this.#legacyBoundary !== undefined) {
            if (event.cursor >= this.#legacyBoundary) {
                this.#clearLegacyBoundary();
                this.#tryFinishCatchUp();
            } else {
                this.#armLegacySettle();
            }
        }
        return true;
    }

    /** Fetches the catch-up root snapshot, then flushes buffered events once the feed has also caught up. */
    async #catchUp(retryMs: number): Promise<void> {
        const run = ++this.#catchUps;
        try {
            const snapshot = await this.gatedTransport.getRootSnapshot();
            if (this.#disposed || run !== this.#catchUps || !this.#missed) return;
            const reached = Math.max(this.cursor, this.#missedCursor);
            if (!this.#serverSignalsCatchUp) {
                if (
                    (this.#legacyCatchUp || this.#catchUpItemsSkipped) &&
                    snapshot.cursor - reached > MAX_LEGACY_CATCHUP_EVENTS
                ) {
                    const resync = this.#catchUpCallbacks?.resync;
                    this.#clearCatchUp();
                    resync?.();
                    return;
                }
                if (this.#legacyCatchUp && snapshot.cursor > reached) {
                    this.#catchUpSnapshot = snapshot;
                    this.#legacyBoundary = snapshot.cursor;
                    this.#armLegacySettle();
                    return;
                }
            }
            this.#catchUpSnapshot = snapshot;
            this.#tryFinishCatchUp();
        } catch {
            if (this.#disposed || run !== this.#catchUps) return;
            this.#catchUpTimer = setTimeout(() => void this.#catchUp(retryMs), retryMs);
        }
    }

    #tryFinishCatchUp(): void {
        if (this.#disposed || !this.#missed || this.#awaitingFeedCatchUp || this.#legacyBoundary !== undefined) return;
        if (this.#needSnapshot && !this.#catchUpSnapshot) return;
        const snapshot = this.#catchUpSnapshot;
        const missed = this.#missed;
        const caughtUpCursor = this.#caughtUpCursor;
        const done = this.#catchUpCallbacks?.caughtUp;
        this.#clearCatchUp();
        if (!done) return;
        const later = snapshot ? missed.filter(event => event.cursor > snapshot.cursor) : missed;
        runInAction(() => done({ snapshot, missed, later, caughtUpCursor }));
    }

    handleFeedStatus(
        status: FeedStatus,
        callbacks: {
            connected: () => void;
            caughtUp: (result: SessionCatchUpResult) => void;
            resync: () => void;
            recover: () => void;
        },
        bannerDelay: number,
        recoveryDelay: number,
        retryMs: number
    ): void {
        if (this.#disposed) return;
        this.#feedLive = status === 'connected';
        if (status === 'connected') {
            clearTimeout(this.#feedRecoveryTimer);
            this.#feedRecoveryTimer = undefined;
            this.#cancelBanner?.();
            this.syncStatus = 'connected';
            this.bannerVisible = false;
            if (this.agentsStatus === 'failed') void this.refreshAgents();
            void this.refreshSudoRequests();
            this.streams.retryFailed();
            this.#catchUpCallbacks = { caughtUp: callbacks.caughtUp, resync: callbacks.resync };
            callbacks.connected();
            if (this.#needSnapshot) {
                void this.#catchUp(retryMs);
            } else if (this.#missed && !this.#awaitingFeedCatchUp) {
                this.#tryFinishCatchUp();
            }
            return;
        }
        this.startCatchUp();
        this.#catchUpCallbacks = { caughtUp: callbacks.caughtUp, resync: callbacks.resync };
        if (this.syncStatus === 'connected') {
            this.syncStatus = 'reconnecting';
            this.#cancelBanner?.();
            this.#cancelBanner = afterVisible(
                () =>
                    runInAction(() => {
                        this.bannerVisible = true;
                        // A reconnect that nobody sees keeps the question, and the password typed in it.
                        this.dropSudoRequests();
                    }),
                bannerDelay
            );
        }
        this.armFeedRecovery(callbacks.recover, recoveryDelay);
        if (status === 'resync') callbacks.resync();
    }

    armFeedRecovery(recover: () => void, delay: number): void {
        if (this.#disposed || this.#feedRecoveryTimer !== undefined) return;
        this.#feedRecoveryTimer = setTimeout(() => {
            this.#feedRecoveryTimer = undefined;
            if (this.#disposed || this.#feedLive) return;
            recover();
            this.armFeedRecovery(recover, delay);
        }, delay);
    }

    /** Applies the feed updates shared by local and enrolled daemons. */
    applyEvent(event: ClowdyEvent, isActive: () => boolean, batchEffects?: SessionEventBatchEffects): void {
        if (this.#disposed) return;
        const { data } = event;
        if (data.type === 'project.spaceLink.changed') {
            this.spaceLinkEvents = true;
            this.spaceLinksKnown = true;
            this.spaceLinks = [
                ...this.spaceLinks.filter(link => link.projectId !== event.projectId),
                ...(data.link ? [data.link] : []),
            ];
        } else if (data.type === 'stream.item') {
            this.streams.applyItem(data.item, event.cursor);
        } else if (data.type === 'stream.truncated') {
            this.streams.applyTruncation(data.runId, data.fromSeq, event.cursor);
            this.streams.forget(data.removedRunIds);
        } else if (data.type === 'chat.deleted') {
            this.streams.forget(data.runIds);
        } else if (data.type === 'agents.changed') {
            if (batchEffects) batchEffects.agentsChanged = true;
            else this.scheduleAgents(isActive);
        } else if (data.type === 'sudo.requests.changed') {
            if (batchEffects) batchEffects.sudoChanged = true;
            else this.scheduleSudoRequests(isActive);
        } else if (data.type === 'models.changed') {
            if (batchEffects) batchEffects.modelsChanged.add(data.agentId);
            else this.scheduleModelChange(data.agentId, isActive);
        } else if (data.type === 'github.changed') {
            if (batchEffects) batchEffects.githubChanged = true;
            else this.github.changed();
            if (!batchEffects) this.tools.changed();
        } else if (data.type === 'tools.changed') {
            if (batchEffects) batchEffects.toolsChanged = true;
            else this.tools.changed();
        } else if (data.type === 'gitlab.changed') {
            if (batchEffects) batchEffects.gitlabChanged = true;
            else this.gitlab.changed();
            if (!batchEffects) this.tools.changed();
        } else if (data.type === 'pullRequest.ci.changed') {
            if (batchEffects) {
                batchEffects.pullRequestCi.set(data.url, data.checks);
            } else {
                // Panels read through either of the two.
                for (const transport of new Set([this.transport, this.gatedTransport]))
                    pullRequestCiOf(transport).note(data.url, data.checks);
            }
        } else if (data.type === 'git.changed') {
            if (batchEffects) {
                const current = batchEffects.gitChanged.get(event.projectId);
                if (!data.folderId) {
                    batchEffects.gitChanged.set(event.projectId, 'all');
                } else if (current !== 'all') {
                    const set = current ?? new Set<string>();
                    set.add(data.folderId);
                    batchEffects.gitChanged.set(event.projectId, set);
                }
            } else {
                this.#refreshGitFolders(event.projectId, data.folderId);
            }
        } else if (data.type === 'settings.worktreeStart.changed') {
            this.setWorktreeStart(data.value);
        } else if (data.type === 'settings.autopilotProfiles.changed') {
            this.setAutopilotProfiles(data.profiles);
        }
        this.states.get(event.projectId)?.applyEvent(event);
        this.cursor = Math.max(this.cursor, event.cursor);
    }

    /** Flushes coalesced side-effects collected across a catch-up batch. */
    flushBatchEffects(batchEffects: SessionEventBatchEffects, isActive: () => boolean): void {
        if (this.#disposed) return;
        if (batchEffects.agentsChanged) this.scheduleAgents(isActive);
        if (batchEffects.sudoChanged) this.scheduleSudoRequests(isActive);
        for (const agentId of batchEffects.modelsChanged) this.scheduleModelChange(agentId, isActive);
        if (batchEffects.githubChanged) this.github.changed();
        if (batchEffects.gitlabChanged) this.gitlab.changed();
        if (batchEffects.toolsChanged || batchEffects.githubChanged || batchEffects.gitlabChanged) this.tools.changed();
        if (batchEffects.pullRequestCi.size > 0) {
            const transports = [...new Set([this.transport, this.gatedTransport])];
            for (const [url, checks] of batchEffects.pullRequestCi) {
                for (const transport of transports) pullRequestCiOf(transport).note(url, checks);
            }
        }
        for (const [projectId, folders] of batchEffects.gitChanged) {
            if (folders === 'all') {
                this.#refreshGitFolders(projectId, undefined);
            } else {
                for (const folderId of folders) this.#refreshGitFolders(projectId, folderId);
            }
        }
    }

    #refreshGitFolders(projectId: ProjectId, folderId: string | undefined): void {
        const folderIds = folderId
            ? [folderId]
            : (
                  this.states.get(projectId)?.project.folders ??
                  this.projects.find(project => project.id === projectId)?.folders ??
                  []
              ).map(folder => folder.id);
        for (const transport of new Set([this.transport, this.gatedTransport])) {
            const facts = gitFactsOf(transport);
            for (const id of folderIds) facts.refreshFolder({ projectId, folderId: id });
        }
        for (const id of folderIds) refreshFolderGit(projectId, id);
    }

    setWorktreeStart(value: WorktreeStart, expectedRevision?: number): void {
        if (expectedRevision !== undefined && expectedRevision !== this.worktreeStartRevision) return;
        this.worktreeStart = value;
        this.worktreeStartRevision++;
    }

    setAutopilotProfiles(value: Partial<AutopilotLevelProfiles>, expectedRevision?: number): void {
        if (expectedRevision !== undefined && expectedRevision !== this.autopilotProfilesRevision) return;
        this.autopilotProfiles = value;
        this.autopilotProfilesRevision++;
    }

    setDelegation(value: DelegationSettings, expectedRevision?: number): void {
        if (expectedRevision !== undefined && expectedRevision !== this.#delegationRevision) return;
        this.delegation = value;
        this.#delegationRevision++;
    }

    /** Refreshes the project catalog without restarting the feed or open streams. A read older than the feed is taken again. */
    async refreshProjects(active: () => boolean): Promise<RootSnapshot | undefined> {
        const revision = this.reloadRevision;
        const request = ++this.#projectReads;
        let snapshot: RootSnapshot | undefined;
        for (let attempt = 0; attempt < 3; attempt++) {
            snapshot = await this.gatedTransport.getRootSnapshot();
            if (this.#disposed || revision !== this.reloadRevision || !active() || request < this.#appliedProjectRead)
                return undefined;
            if (snapshot.cursor >= this.cursor) break;
            snapshot = undefined;
        }
        if (!snapshot) throw new Error('The device changed while its projects were being read');
        this.#applyProjects(snapshot, request);
        return snapshot;
    }

    #applyProjects(snapshot: RootSnapshot, request: number): void {
        this.#appliedProjectRead = request;
        runInAction(() => {
            this.home = snapshot.home;
            this.projects = keepEqual(this.projects, sortProjects(snapshot.projects));
            this.spaceLinksKnown = snapshot.spaceLinks !== undefined;
            this.spaceLinks = keepEqual(this.spaceLinks, snapshot.spaceLinks ?? []);
            for (const project of this.projects) {
                const state = this.states.get(project.id);
                if (state) state.project = project;
            }
        });
    }

    /** Initial load and recovery share cancellation, joining, snapshot reads and retry. */
    reload(
        callbacks: {
            active: () => boolean;
            beforeReload: (snapshot: RootSnapshot) => void;
            publish: (snapshot: RootSnapshot) => void;
            failed: (error: unknown) => void;
            retry: () => void;
        },
        retryMs: number,
        supersede = false
    ): Promise<RootSnapshot | undefined> {
        if (!supersede && this.reloadPromise) return this.reloadPromise;
        const revision = ++this.reloadRevision;
        const active = () => !this.#disposed && revision === this.reloadRevision && callbacks.active();
        this.reloadStartedAt = Date.now();
        const work = (async () => {
            try {
                const snapshot = await this.resync(active, callbacks.beforeReload, state => !state.backendOnly);
                if (!snapshot || !active()) return undefined;
                runInAction(() => {
                    // The feed is stopped and follows from this snapshot, so it wins over every other read, even with a lower cursor: a device whose database was reset counts from the start again.
                    this.#applyProjects(snapshot, ++this.#projectReads);
                    this.phase = 'ready';
                    this.loadError = '';
                    this.offlineStale = false;
                    this.cursor = snapshot.cursor;
                    this.#clearCatchUp();
                    callbacks.publish(snapshot);
                    this.reloadFailing = false;
                });
                void this.refreshAgents(callbacks.active);
                void this.models.reloadOpened(undefined, { background: true });
                this.github.changed();
                this.gitlab.changed();
                this.tools.changed();
                return snapshot;
            } catch (error) {
                if (!active()) return undefined;
                runInAction(() => {
                    this.reloadFailing = true;
                    callbacks.failed(error);
                });
                clearTimeout(this.resyncTimer);
                if (!this.#disposed) this.resyncTimer = setTimeout(callbacks.retry, retryMs);
                return undefined;
            } finally {
                if (revision === this.reloadRevision) {
                    this.reloadPromise = undefined;
                    this.reloadStartedAt = undefined;
                }
            }
        })();
        this.reloadPromise = work;
        return work;
    }

    finishResume(): void {
        this.resuming?.finish();
        this.resuming = undefined;
    }

    cancelReload(): void {
        this.reloadRevision++;
        this.reloadPromise = undefined;
        this.reloadStartedAt = undefined;
        clearTimeout(this.resyncTimer);
    }

    /** Takes a complete snapshot and reloads opened projects and streams before the caller publishes it. */
    async resync(
        active: () => boolean,
        beforeReload: (snapshot: RootSnapshot) => void,
        includeState: (state: ProjectState) => boolean = () => true
    ): Promise<RootSnapshot | undefined> {
        const isActive = () => !this.#disposed && active();
        this.stopFeed();
        clearTimeout(this.resyncTimer);
        if (!isActive()) return undefined;
        const worktreeRevision = this.worktreeStartRevision;
        const profilesRevision = this.autopilotProfilesRevision;
        const delegationRevision = this.#delegationRevision;
        const snapshot = await this.gatedTransport.getRootSnapshot();
        if (!isActive()) return undefined;
        runInAction(() => beforeReload(snapshot));
        const [loaded] = await Promise.all([
            Promise.all([...this.states.values()].filter(includeState).map(state => state.load())),
            this.streams.reloadAll().then(
                () => {
                    this.#itemsMissed = false;
                },
                () => undefined
            ),
        ]);
        if (!isActive()) return undefined;
        if (loaded.includes(false)) throw new Error('A space did not reload');
        this.setWorktreeStart(snapshot.worktreeStart ?? 'checkout', worktreeRevision);
        this.setAutopilotProfiles(snapshot.autopilotProfiles ?? {}, profilesRevision);
        this.setDelegation(snapshot.delegation ?? {}, delegationRevision);
        return isActive() ? snapshot : undefined;
    }

    async command(input: CommandInput, onSuccess?: (data: unknown) => void): Promise<CommandResult> {
        try {
            const result = await this.gatedTransport.command(input);
            if (result.ok) {
                onSuccess?.(result.data);
                if (!this.#disposed && input.type === 'agents.refresh' && !input.failedOnly) {
                    // A full refresh clears the daemon's catalog even when the agent details stay the same.
                    // Custom agents require a separate explicit model probe.
                    const providers = this.agents.filter(agent => !agent.custom).map(agent => agent.id);
                    void this.models.reloadOpened(providers, { background: true });
                }
            }
            return result;
        } catch (error) {
            return {
                ok: false,
                requestId: 'unsent',
                error: {
                    code: 'unavailable',
                    message: error instanceof Error ? error.message : 'The daemon cannot be reached',
                },
            };
        }
    }

    async refreshAgents(isActive: () => boolean = () => true): Promise<void> {
        if (this.#disposed) return;
        const request = ++this.#agentsSeq;
        const fetched = this.#fetchAgents(request, isActive);
        let waited = fetched;
        this.#agentsInflight = fetched;
        await fetched;
        while (!this.#disposed && this.#agentsInflight !== waited) {
            const current = this.#agentsInflight;
            if (!current) break;
            waited = current;
            await waited;
        }
    }

    async #fetchAgents(request: number, isActive: () => boolean): Promise<void> {
        try {
            const agents = await this.gatedTransport.getAgents();
            if (this.#disposed || !isActive() || request !== this.#agentsSeq) return;
            const changedModels = this.agents.length > 0 ? changedModelAgentIds(this.agents, agents) : [];
            runInAction(() => {
                const kept = keepEqual(this.agents, agents);
                if (kept !== this.agents) this.agents = kept;
                this.agentsStatus = 'ready';
                this.agentsError = '';
            });
            if (changedModels.length > 0) void this.models.reloadOpened(changedModels);
        } catch (error) {
            if (this.#disposed || !isActive() || request !== this.#agentsSeq) return;
            runInAction(() => {
                this.agentsStatus = 'failed';
                this.agentsError = error instanceof Error ? error.message : String(error);
            });
        }
    }

    scheduleAgents(isActive: () => boolean = () => true): void {
        if (this.#disposed || this.#agentsScheduled) return;
        this.#agentsScheduled = true;
        queueMicrotask(() => {
            this.#agentsScheduled = false;
            if (this.#disposed || !isActive()) return;
            void this.refreshAgents(isActive);
        });
    }

    /** Where the sudo questions of this device are shown, and the name it has there. */
    showSudoRequestsIn(approvals: SudoApprovalsStore, deviceName: () => string): void {
        this.#sudo = { approvals, deviceName };
    }

    async refreshSudoRequests(isActive: () => boolean = () => true, retries = SUDO_RETRIES): Promise<void> {
        const sudo = this.#sudo;
        if (this.#disposed || !sudo) return;
        const request = ++this.#sudoSeq;
        clearTimeout(this.#sudoTimer);
        const isCurrent = () => !this.#disposed && isActive() && request === this.#sudoSeq;
        try {
            const requests = await this.gatedTransport.sudoRequests();
            if (!isCurrent()) return;
            sudo.approvals.setSessionRequests(this.daemonId, sudo.deviceName(), requests, async (id, answer) => {
                try {
                    await this.gatedTransport.answerSudoRequest(id, answer);
                } catch (error) {
                    // A refusal can close the question on the device.
                    this.scheduleSudoRequests(isActive);
                    throw error;
                }
            });
        } catch {
            if (!isCurrent() || !this.#feedLive || retries === 0) return;
            this.#sudoTimer = setTimeout(() => void this.refreshSudoRequests(isActive, retries - 1), SUDO_RETRY_MS);
        }
    }

    scheduleSudoRequests(isActive: () => boolean = () => true): void {
        if (this.#disposed || this.#sudoScheduled) return;
        this.#sudoScheduled = true;
        queueMicrotask(() => {
            this.#sudoScheduled = false;
            if (this.#disposed || !isActive()) return;
            void this.refreshSudoRequests(isActive);
        });
    }

    /** The device cannot be answered any more: its questions go, and a read under way brings none back. */
    dropSudoRequests(): void {
        this.#sudoSeq++;
        clearTimeout(this.#sudoTimer);
        this.#sudo?.approvals.dropSession(this.daemonId);
    }

    scheduleModelChange(agentId: string, isActive: () => boolean = () => true): void {
        if (this.#disposed) return;
        this.#pendingModelChanges.add(agentId);
        if (this.#modelChangesScheduled) return;
        this.#modelChangesScheduled = true;
        queueMicrotask(() => {
            this.#modelChangesScheduled = false;
            const ids = [...this.#pendingModelChanges];
            this.#pendingModelChanges.clear();
            if (this.#disposed || !isActive() || ids.length === 0) return;
            void this.models.reloadChanged(ids);
        });
    }

    dispose(): void {
        if (this.#disposed) return;
        this.#disposed = true;
        this.cancelReload();
        this.finishResume();
        this.#cancelBanner?.();
        clearTimeout(this.#feedRecoveryTimer);
        this.#agentsSeq++;
        this.dropSudoRequests();
        this.#pendingModelChanges.clear();
        this.#clearCatchUp();
        this.stopFeed();
        clearTimeout(this.resyncTimer);
        this.resyncTimer = undefined;
        clearTimeout(this.offlineStaleTimer);
        this.offlineStaleTimer = undefined;
        this.streams.dispose();
    }
}

export function sortProjects(projects: readonly Project[]): Project[] {
    return [...projects].sort(
        (a, b) =>
            Number(b.personal === true) - Number(a.personal === true) ||
            a.position - b.position ||
            a.createdAt - b.createdAt ||
            a.id.localeCompare(b.id)
    );
}
