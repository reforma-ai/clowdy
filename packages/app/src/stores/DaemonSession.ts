import { makeAutoObservable, observable, observableRef, runInAction } from 'mobx';

import { gitFactsOf } from '../features/changes/gitFacts';
import { keepEqual } from '../features/changes/keepEqual';
import { pullRequestCiOf } from '../features/ciRuns/pullRequestCi';
import { refreshFolderGit } from '../features/openWith';
import { afterVisible } from '../shared/afterVisible';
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
    Project,
    ProjectId,
    RootSnapshot,
    WorkerBackendLink,
    WorktreeStart,
} from '@clowdy/protocol';
import type { DaemonEntryKind } from '../daemon/registry';
import type { CommandInput, FeedStatus, FeedStatusListener, Transport } from '../daemon/transport';
import type { RootPhase, SyncStatus } from './RootStore';
import type { KeyValueStorage } from './storage';

const ITEMS_RETRY_MS = 2000;
const ITEMS_RETRY_MAX_MS = 60_000;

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
    /** What the feed told since it was lost, until the snapshot that says what of it still holds is there. */
    #missed?: ClowdyEvent[];
    #catchUps = 0;
    #catchUpTimer?: ReturnType<typeof setTimeout>;
    /** The opened streams lack what the feed skipped. */
    #itemsMissed = false;
    #itemReads = 0;
    #itemsTimer?: ReturnType<typeof setTimeout>;
    #cancelBanner?: () => void;
    #feedRecoveryTimer?: ReturnType<typeof setTimeout>;
    offlineStale = false;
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

    follow(cursor: number, onEvent: (event: ClowdyEvent) => void, onStatus: FeedStatusListener): void {
        if (this.#disposed) return;
        this.stopFeed();
        this.cursor = cursor;
        this.unsubscribe = this.gatedTransport.subscribe(cursor, onEvent, (status, itemsSkipped) => {
            if (itemsSkipped) this.#itemsMissed = true;
            onStatus(status);
            if (status === 'connected' && this.#itemsMissed) void this.#readMissedItems();
        });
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
        this.#pauseCatchUp();
    }

    /** From here on the feed repeats what was missed: nothing of it is news before the device has said what still holds. */
    startCatchUp(): void {
        this.#missed ??= [];
        this.#pauseCatchUp();
    }

    #pauseCatchUp(): void {
        this.#catchUps++;
        clearTimeout(this.#catchUpTimer);
    }

    /** Keeps an event for the end of the catch-up; false when the feed is up to date. */
    keepMissed(event: ClowdyEvent): boolean {
        if (!this.#missed) return false;
        if (event.data.type !== 'stream.item') this.#missed.push(event);
        return true;
    }

    /** The feed does not say where its repeats end, a snapshot does: it holds everything up to its cursor. */
    async #catchUp(
        done: (snapshot: RootSnapshot, later: readonly ClowdyEvent[]) => void,
        retryMs: number
    ): Promise<void> {
        const run = ++this.#catchUps;
        try {
            const snapshot = await this.gatedTransport.getRootSnapshot();
            if (this.#disposed || run !== this.#catchUps || !this.#missed) return;
            const later = this.#missed.filter(event => event.cursor > snapshot.cursor);
            this.#missed = undefined;
            runInAction(() => done(snapshot, later));
        } catch {
            if (this.#disposed || run !== this.#catchUps) return;
            this.#catchUpTimer = setTimeout(() => void this.#catchUp(done, retryMs), retryMs);
        }
    }

    handleFeedStatus(
        status: FeedStatus,
        callbacks: {
            connected: () => void;
            caughtUp: (snapshot: RootSnapshot, later: readonly ClowdyEvent[]) => void;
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
            callbacks.connected();
            if (this.#missed) void this.#catchUp(callbacks.caughtUp, retryMs);
            return;
        }
        this.startCatchUp();
        if (this.syncStatus === 'connected') {
            this.syncStatus = 'reconnecting';
            this.#cancelBanner?.();
            this.#cancelBanner = afterVisible(
                () =>
                    runInAction(() => {
                        this.bannerVisible = true;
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
    applyEvent(event: ClowdyEvent, isActive: () => boolean): void {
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
            this.scheduleAgents(isActive);
        } else if (data.type === 'models.changed') {
            this.scheduleModelChange(data.agentId, isActive);
        } else if (data.type === 'github.changed') {
            this.github.changed();
        } else if (data.type === 'gitlab.changed') {
            this.gitlab.changed();
        } else if (data.type === 'pullRequest.ci.changed') {
            // Panels read through either of the two.
            for (const transport of new Set([this.transport, this.gatedTransport]))
                pullRequestCiOf(transport).note(data.url, data.checks);
        } else if (data.type === 'git.changed') {
            const folderIds = data.folderId
                ? [data.folderId]
                : (
                      this.states.get(event.projectId)?.project.folders ??
                      this.projects.find(project => project.id === event.projectId)?.folders ??
                      []
                  ).map(folder => folder.id);
            for (const transport of new Set([this.transport, this.gatedTransport])) {
                const facts = gitFactsOf(transport);
                for (const folderId of folderIds) facts.refreshFolder({ projectId: event.projectId, folderId });
            }
            for (const folderId of folderIds) refreshFolderGit(event.projectId, folderId);
        } else if (data.type === 'settings.worktreeStart.changed') {
            this.setWorktreeStart(data.value);
        } else if (data.type === 'settings.autopilotProfiles.changed') {
            this.setAutopilotProfiles(data.profiles);
        }
        this.states.get(event.projectId)?.applyEvent(event);
        this.cursor = Math.max(this.cursor, event.cursor);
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
                    this.#missed = undefined;
                    callbacks.publish(snapshot);
                    this.reloadFailing = false;
                });
                void this.refreshAgents(callbacks.active);
                void this.models.reloadOpened(undefined, { background: true });
                this.github.changed();
                this.gitlab.changed();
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
        this.#pendingModelChanges.clear();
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
