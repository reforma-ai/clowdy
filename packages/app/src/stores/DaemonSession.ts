import { makeAutoObservable, observable, observableRef, runInAction } from 'mobx';

import { keepEqual } from '../features/changes/keepEqual';
import { GitHubStore } from './GitHubStore';
import { GitLabStore } from './GitLabStore';
import { ModelsStore } from './ModelsStore';
import { ProjectState } from './ProjectState';
import { StreamStore } from './StreamStore';

import type {
    AgentInfo,
    ClowdyEvent,
    CommandResult,
    Project,
    ProjectId,
    RootSnapshot,
    WorkerBackendLink,
} from '@clowdy/protocol';
import type { DaemonEntryKind } from '../daemon/registry';
import type { CommandInput, FeedStatus, Transport } from '../daemon/transport';
import type { RootPhase, SyncStatus } from './RootStore';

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
    agents: AgentInfo[] = [];
    agentsStatus: 'loading' | 'ready' | 'failed' = 'loading';
    agentsError = '';
    home?: string;
    cursor = 0;
    syncStatus: SyncStatus = 'connected';
    offlineStale = false;
    unsubscribe?: () => void;
    resyncTimer?: ReturnType<typeof setTimeout>;
    offlineStaleTimer?: ReturnType<typeof setTimeout>;
    #agentsSeq = 0;
    #agentsInflight: Promise<void> | undefined;
    #agentsScheduled = false;
    #disposed = false;

    constructor(
        readonly daemonId: string,
        readonly kind: DaemonEntryKind,
        readonly transport: Transport,
        readonly gatedTransport: Transport = transport,
        readonly connectionId?: string,
        readonly machineId?: string,
        readonly backendId?: string
    ) {
        this.streams = new StreamStore(gatedTransport);
        this.models = new ModelsStore(gatedTransport);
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
        });
    }

    follow(cursor: number, onEvent: (event: ClowdyEvent) => void, onStatus: (status: FeedStatus) => void): void {
        if (this.#disposed) return;
        this.unsubscribe?.();
        this.cursor = cursor;
        this.unsubscribe = this.gatedTransport.subscribe(cursor, onEvent, onStatus);
    }

    /** Applies the feed updates shared by local and enrolled daemons. */
    applyEvent(event: ClowdyEvent, isActive: () => boolean): void {
        if (this.#disposed) return;
        const { data } = event;
        if (data.type === 'stream.item') {
            this.streams.applyItem(data.item, event.cursor);
        } else if (data.type === 'stream.truncated') {
            this.streams.applyTruncation(data.runId, data.fromSeq, event.cursor);
            this.streams.forget(data.removedRunIds);
        } else if (data.type === 'chat.deleted') {
            this.streams.forget(data.runIds);
        } else if (data.type === 'agents.changed') {
            this.scheduleAgents(isActive);
        } else if (data.type === 'github.changed') {
            this.github.changed();
        } else if (data.type === 'gitlab.changed') {
            this.gitlab.changed();
        }
        this.states.get(event.projectId)?.applyEvent(event);
        this.cursor = Math.max(this.cursor, event.cursor);
    }

    /** Takes a complete snapshot and reloads opened projects and streams before the caller publishes it. */
    async resync(
        active: () => boolean,
        beforeReload: (snapshot: RootSnapshot) => void,
        includeState: (state: ProjectState) => boolean = () => true
    ): Promise<RootSnapshot | undefined> {
        const isActive = () => !this.#disposed && active();
        this.unsubscribe?.();
        this.unsubscribe = undefined;
        clearTimeout(this.resyncTimer);
        if (!isActive()) return undefined;
        const snapshot = await this.gatedTransport.getRootSnapshot();
        if (!isActive()) return undefined;
        beforeReload(snapshot);
        const loaded = await Promise.all([...this.states.values()].filter(includeState).map(state => state.load()));
        if (!isActive()) return undefined;
        if (loaded.includes(false)) throw new Error('A space did not reload');
        await this.streams.reloadAll().catch(() => undefined);
        return isActive() ? snapshot : undefined;
    }

    async command(input: CommandInput, onSuccess?: (data: unknown) => void): Promise<CommandResult> {
        try {
            const result = await this.gatedTransport.command(input);
            if (result.ok) onSuccess?.(result.data);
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
            runInAction(() => {
                const kept = keepEqual(this.agents, agents);
                if (kept !== this.agents) this.agents = kept;
                this.agentsStatus = 'ready';
                this.agentsError = '';
            });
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
            void this.models.reloadOpened();
        });
    }

    dispose(): void {
        if (this.#disposed) return;
        this.#disposed = true;
        this.#agentsSeq++;
        this.unsubscribe?.();
        this.unsubscribe = undefined;
        clearTimeout(this.resyncTimer);
        this.resyncTimer = undefined;
        clearTimeout(this.offlineStaleTimer);
        this.offlineStaleTimer = undefined;
        this.streams.dispose();
    }
}
