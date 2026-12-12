import { makeAutoObservable, observable, observableRef, reaction, runInAction, when } from 'mobx';

import { chatOfRun, visibleChats } from '../features/agents/agentTree';
import { prepareLocalSpace } from '../features/backends/backendActions';
import { linkedSharedChats, linkedSpaceChoice } from '../features/backends/linkedSharedChats';
import { keyOf, readSharedSpaces, type SharedSpace } from '../features/backends/sharedSpaceDirectory';
import { BackendTaskSource, isTaskCommand } from '../features/backends/taskSource';
import { keepEqual } from '../features/changes/keepEqual';
import { currentPullRequestAttribution } from '../features/changes/sourceControlPreferences';
import { branchPrefix } from '../features/chats/branchPrefix';
import { isSideChat, sideChatsOf } from '../features/sideChats/sideChatsStore';
import { panelPlace, placeKey } from '../features/sidePanel/currentPlace';
import { panelOrder } from '../features/sidePanel/panelOrder';
import { homeFolder } from '../shared/homeFolder';
import { ActivityStore } from './ActivityStore';
import { BrowserSettingsStore } from './BrowserSettingsStore';
import { GitHubStore } from './GitHubStore';
import { GitLabStore } from './GitLabStore';
import { ModelsStore } from './ModelsStore';
import { NavHistory } from './NavHistory';
import { ProjectIconsStore } from './ProjectIconsStore';
import { ProjectState } from './ProjectState';
import { StreamStore } from './StreamStore';
import { browserStorage, type KeyValueStorage, readStored, writeStored } from './storage';
import { type InitialProjectUi, type ProjectUi, UiStore } from './UiStore';

import type { AgentInfo, ClowdyEvent, CommandResult, Project, ProjectId, WorktreeStart } from '@clowdy/protocol';
import type { CommandInput, CommunicationStatus, FeedStatus, Transport } from '../daemon/transport';
import type { Backends } from '../features/backends/backendsStore';

/** How long the feed must stay down before the person is told. A reconnect inside this time is invisible. */
export const BANNER_DELAY_MS = 3000;
const RESYNC_RETRY_MS = 2000;
const SELECTED_PROJECT_KEY = 'clowdy:selected-project';

export type RootPhase = 'loading' | 'ready' | 'unreachable';
export type SyncStatus = 'connected' | 'reconnecting';

export interface Notice {
    level: 'info' | 'warn' | 'error';
    text: string;
}

/** Resolves the active chat key for per-chat side panel memory, matching what the Agents screen displays. */
function resolveChatPanelKey(project: ProjectState | undefined, ui: ProjectUi): string | null {
    if (ui.draft) return ui.draftId ? `draft:${ui.draftId}` : 'draft';
    if (!project) return ui.chatId ? `chat:${ui.chatId}` : null;

    if (ui.runId !== null) {
        const run = project.runs.get(ui.runId);
        const owner = run ? chatOfRun(project.chats.values(), run) : undefined;
        if (owner && owner.archivedAt === undefined && !isSideChat(owner)) return `chat:${owner.id}`;
    }

    if (ui.chatId !== null) {
        const remembered = project.chats.get(ui.chatId);
        if (remembered && remembered.archivedAt === undefined && !isSideChat(remembered))
            return `chat:${remembered.id}`;
    }

    const first = visibleChats([...project.chats.values()], ui.chatOrder)[0];
    return first ? `chat:${first.id}` : 'draft';
}

/** The person's order: the personal space first, then by `position`, then by when the project was added. */
function sortProjects(projects: readonly Project[]): Project[] {
    return [...projects].sort(
        (a, b) =>
            Number(b.personal === true) - Number(a.personal === true) ||
            a.position - b.position ||
            a.createdAt - b.createdAt ||
            a.id.localeCompare(b.id)
    );
}

/** What `project.add` answers: the project added, or the one that already had the same folders (`existing`). */
export interface AddedProject {
    project: Project;
    existing: boolean;
}

export interface RootStoreOptions {
    storage?: KeyValueStorage;
    /** Shows a daemon notice to the person. */
    notify?: (notice: Notice) => void;
    activityEvent?: (event: ClowdyEvent, root: RootStore) => void;
    /** Selections every project's window starts with (fixtures mode reads them from the page URL). */
    initialUi?: InitialProjectUi;
    /** The collaboration backends: a project of this computer linked to a backend Space shows that Space's tasks. */
    backends?: Backends;
    canonicalLocalSpaces?: boolean;
}

/** The app's state: the daemon connection, the project list, and the loaded projects. */
export class RootStore {
    /** `unreachable` when the first snapshot could not be fetched. */
    phase: RootPhase = 'loading';
    loadError = '';
    projects: Project[] = [];
    worktreeStart: WorktreeStart = 'checkout';
    worktreeStartRevision = 0;
    sharedSpaces: SharedSpace[] = [];
    #sharedRead = 0;
    #sharedReading: Promise<void> | undefined;
    get navigationProjects(): Project[] {
        return [...this.projects, ...this.sharedSpaces.map(choice => this.sharedProject(choice))];
    }

    setWorktreeStart(value: WorktreeStart, expectedRevision?: number): void {
        if (expectedRevision !== undefined && expectedRevision !== this.worktreeStartRevision) return;
        this.worktreeStart = value;
        this.worktreeStartRevision++;
    }

    sharedProject(choice: SharedSpace): Project {
        return {
            id: keyOf(choice),
            name: choice.space.name,
            folders: [],
            taskPrefix: '',
            settings: {},
            createdAt: 0,
            position: 0,
        };
    }

    refreshSharedSpaces(replace = false): Promise<void> {
        const backends = this.#backends;
        if (!backends) return Promise.resolve();
        if (this.#sharedReading && !replace) return this.#sharedReading;
        const current = this.sharedSpaces.filter(
            ({ connection, space }) =>
                backends.connected.some(
                    c =>
                        c.id === connection.id &&
                        c.backendId === connection.backendId &&
                        c.user?.id === connection.user?.id
                ) &&
                !backends.worker.links.some(
                    link => link.backendId === connection.backendId && link.spaceId === space.id
                )
        );
        if (current.length !== this.sharedSpaces.length) this.#applySharedSpaces(current);
        const read = ++this.#sharedRead;
        const pending = readSharedSpaces(backends)
            .then(({ spaces }) => {
                if (read === this.#sharedRead && !this.disposed) runInAction(() => this.#applySharedSpaces(spaces));
            })
            .finally(() => {
                if (this.#sharedReading === pending) this.#sharedReading = undefined;
            });
        this.#sharedReading = pending;
        return pending;
    }

    #applySharedSpaces(spaces: SharedSpace[]): void {
        this.sharedSpaces = spaces;
        for (const state of this.#states.values()) {
            if (state.backendOnly && !spaces.some(choice => keyOf(choice) === state.id)) {
                state.forgetBackendData();
                this.#states.delete(state.id);
                this.ui.forgetProject(state.id);
            }
        }
        if (this.selectedProjectId && !this.navigationProjects.some(project => project.id === this.selectedProjectId)) {
            this.selectedProjectId = null;
            const first = this.navigationProjects[0];
            if (first) this.selectProject(first.id, { instant: true });
        } else if (
            this.phase === 'ready' &&
            !this.selectedProjectId &&
            this.projects.length === 0 &&
            this.sharedSpaces[0]
        ) {
            this.selectProject(keyOf(this.sharedSpaces[0]), { instant: true });
        }
    }
    selectedProjectId: ProjectId | null = null;
    syncStatus: SyncStatus = 'connected';
    /** True once the feed has been down for `BANNER_DELAY_MS`. */
    bannerVisible = false;
    communication: CommunicationStatus = { requests: [], unavailableWatches: 0 };
    communicationRecovered = false;
    /** Counts `skills.changed` events; the Skills settings refetch the catalog when it changes. */
    skillsRevision = 0;
    /** Counts `mcp.changed` events; the MCP settings refetch the catalog when it changes. */
    mcpRevision = 0;
    /** The agents the daemon knows, with who is signed in to each, their usage and settings. Loaded at start, and again on every `agents.changed`. */
    agents: AgentInfo[] = [];
    /** `loading` until the first answer; `failed` when the last fetch failed (`agents` then keeps what was known). */
    agentsStatus: 'loading' | 'ready' | 'failed' = 'loading';
    agentsError = '';
    readonly ui: UiStore;
    readonly activity: ActivityStore;
    readonly streams: StreamStore;
    /** The models each agent offers, read when a model picker first asks. */
    readonly models: ModelsStore;
    /** The pictures the projects show in place of the folder icon. */
    readonly projectIcons: ProjectIconsStore;
    /** `git` and `gh` on the machine the daemon runs on, and the sign-in to GitHub, for Settings > Source control. Read when the page first asks. */
    readonly github: GitHubStore;
    /** What Settings > Source control > GitLab shows: `glab`, the GitLab hosts and the sign-ins (`GET /v1/gitlab`). */
    readonly gitlab: GitLabStore;
    /** The daemon's browser settings, with the switch that turns the built-in browser off. The one reader of them: a second one would fence the first one's writes. */
    readonly browserSettings: BrowserSettingsStore;
    /** Back and forward through what the window showed. */
    readonly history: NavHistory;
    readonly #states = observable.map<ProjectId, ProjectState>({}, { deep: false });
    readonly #storage: KeyValueStorage | undefined;
    readonly #notify: ((notice: Notice) => void) | undefined;
    readonly #activityEvent: ((event: ClowdyEvent, root: RootStore) => void) | undefined;
    #unsubscribe: (() => void) | undefined;
    #agentsSeq = 0;
    #agentsInflight: Promise<void> | undefined;
    #agentsScheduled = false;
    #bannerTimer: ReturnType<typeof setTimeout> | undefined;
    #communicationTimer: ReturnType<typeof setTimeout> | undefined;
    #unsubscribeCommunication: (() => void) | undefined;
    #resyncTimer: ReturnType<typeof setTimeout> | undefined;
    #activityRetryTimer: ReturnType<typeof setTimeout> | undefined;
    #activityRefreshId = 0;
    #activityRefreshing = false;
    #activityQueue: ClowdyEvent[] | undefined;
    #activityTargetCursor: number | undefined;
    #feedCursor = 0;
    disposed = false;
    readonly #disposeCallbacks = new Set<() => void>();
    readonly #backends: Backends | undefined;
    readonly #canonicalLocalSpaces: boolean;
    #spaceSwitch: ((apply: () => void) => void) | undefined;

    constructor(
        readonly transport: Transport,
        {
            storage = browserStorage(),
            notify,
            initialUi,
            activityEvent,
            backends,
            canonicalLocalSpaces = false,
        }: RootStoreOptions = {}
    ) {
        this.#backends = backends;
        this.#canonicalLocalSpaces = canonicalLocalSpaces;
        this.#storage = storage;
        this.#notify = notify;
        this.#activityEvent = activityEvent;
        this.browserSettings = new BrowserSettingsStore(transport, storage);
        this.ui = new UiStore(
            storage,
            initialUi,
            projectId => this.projectState(projectId)?.tasks,
            () => this.browserSettings.enabled,
            {
                placeKey: (projectId, ui) => {
                    const project = this.projectState(projectId);
                    return project && project.project.folders.length > 0 ? placeKey(panelPlace(project, ui)) : null;
                },
                chatKey: (projectId, ui) => resolveChatPanelKey(this.projectState(projectId), ui),
            }
        );
        this.activity = new ActivityStore({
            projects: () => this.projects,
            projectUi: projectId => this.ui.forProject(projectId),
            projectState: projectId => this.projectState(projectId),
            connected: () => this.syncStatus === 'connected',
            open: (projectId, chatId, runId) => {
                this.selectProject(projectId, {
                    after: () => {
                        this.ui.closeSettings();
                        const ui = this.ui.forProject(projectId);
                        const state = this.projectState(projectId);
                        let navigationVersion = ++ui.navigationVersion;
                        const panelVersion = ui.sidePanelPlaceVersion;
                        const side = sideChatsOf(projectId);
                        const sideSelection = side.selected;
                        const reveal = () => {
                            if (
                                this.selectedProjectId !== projectId ||
                                ui.navigationVersion !== navigationVersion ||
                                ui.sidePanelPlaceVersion !== panelVersion ||
                                side.selected !== sideSelection
                            )
                                return;
                            const chat = state?.chats.get(chatId);
                            if (!chat || chat.archivedAt !== undefined) return;
                            if (chat.sideChat) {
                                const side = sideChatsOf(projectId);
                                side.add(chatId);
                                if (side.docked) ui.openSidePanelTab('sideChats');
                            } else {
                                ui.openChat(chatId);
                                if (runId) ui.openRun(runId);
                            }
                        };
                        const known = this.activity.chats.get(chatId);
                        if (!(known && 'sideChat' in known && known.sideChat) && state?.status === 'loading') {
                            ui.openChat(chatId);
                            if (runId) ui.openRun(runId);
                            navigationVersion = ui.navigationVersion;
                        }
                        if (state?.status === 'loading') {
                            void when(() => state.status !== 'loading').then(() => runInAction(reveal));
                        } else reveal();
                    },
                });
            },
        });
        this.streams = new StreamStore(transport);
        this.models = new ModelsStore(transport);
        this.projectIcons = new ProjectIconsStore(transport);
        this.github = new GitHubStore(transport);
        this.gitlab = new GitLabStore(transport);
        makeAutoObservable<RootStore, 'transport'>(this, {
            transport: false,
            ui: false,
            activity: false,
            streams: false,
            models: false,
            projectIcons: false,
            github: false,
            browserSettings: false,
            history: false,
            projects: observableRef,
            agents: observableRef,
        });
        // After `makeAutoObservable`: the history watches `selectedProjectId`, which is not observable before it.
        this.history = new NavHistory(this);
        // The rail, its keys and the panel's order settings list the tabs of `panelOrder`, which has no Browser tab while the built-in browser is off.
        this.#disposeCallbacks.add(
            reaction(
                () => this.browserSettings.enabled,
                enabled => panelOrder.setHidden(enabled ? [] : ['browser']),
                { fireImmediately: true }
            )
        );
        this.#unsubscribeCommunication = transport.subscribeCommunication?.(status => {
            if (typeof window !== 'undefined') window.desktop?.reportCommunication?.(status);
            runInAction(() => {
                const hadWarning = this.communication.requests.length > 0 || this.communication.unavailableWatches > 0;
                const hasWarning = status.requests.length > 0 || status.unavailableWatches > 0;
                this.communication = status;
                clearTimeout(this.#communicationTimer);
                this.communicationRecovered = hadWarning && !hasWarning;
                if (this.communicationRecovered) {
                    this.#communicationTimer = setTimeout(
                        () =>
                            runInAction(() => {
                                this.communicationRecovered = false;
                            }),
                        BANNER_DELAY_MS
                    );
                }
            });
        });
    }

    /** The selected project, once it has a state (it may still be loading). */
    get selectedProject(): ProjectState | undefined {
        return this.selectedProjectId ? this.#states.get(this.selectedProjectId) : undefined;
    }

    /** The window's state of the selected project, `undefined` while none is selected. */
    get selectedProjectUi(): ProjectUi | undefined {
        return this.selectedProjectId ? this.ui.forProject(this.selectedProjectId) : undefined;
    }

    /**
     * The selected project shows a backend Space's shared chats: a Space with no folder here, or a linked project switched to its
     * Space's chats. Those chats run on the machines of the backend, so this computer's side panel, file search, terminal and
     * local new chat are not offered beside them.
     */
    get sharedChatsShown(): boolean {
        const project = this.selectedProject;
        if (!project) return false;
        if (project.backendOnly) return true;
        const backends = this.#backends;
        if (!backends) return false;
        const choice = linkedSpaceChoice(project.id, project.project.name, backends);
        return linkedSharedChats.of(project.id, choice) !== undefined;
    }

    /** A project's own screen can be drawn, with its side panel: the projects are loaded and the selected project has arrived. Settings is a window over it and does not end that. */
    get projectScreenReady(): boolean {
        return this.phase === 'ready' && this.selectedProject?.status === 'ready';
    }

    /** A project's own screen is the one in use: it is ready, and Settings is shut, so the keys of the screen and of its panel act. */
    get showsProjectScreen(): boolean {
        return this.projectScreenReady && !this.ui.settingsOpen;
    }

    /** A project's state, once the project was selected. */
    projectState(projectId: ProjectId): ProjectState | undefined {
        return this.#states.get(projectId);
    }

    /** Fetches the project list and follows the event feed. Called at start and by the retry button. */
    async load(): Promise<void> {
        this.phase = 'loading';
        // In step with the snapshot: the Browser tab shows or not by the time the screen is drawn.
        void this.browserSettings.load();

        try {
            const prefixRevision = branchPrefix.revision;
            const snapshot = await this.transport.getRootSnapshot();
            // An old opt-out is imported before this window starts a chat; a failed import is retried by the PR controls.
            await currentPullRequestAttribution(this.transport).catch(() => undefined);

            homeFolder.set(snapshot.home);
            runInAction(() => {
                this.projects = sortProjects(snapshot.projects);
                this.setWorktreeStart(snapshot.worktreeStart ?? 'base');
                this.activity.applySnapshot(snapshot.activity, this.projects, snapshot.cursor);
                this.phase = 'ready';
                this.loadError = '';
            });
            this.#connectBranchPrefix(snapshot.branchPrefix, prefixRevision);
            this.#follow(snapshot.cursor);
            void this.refreshAgents();

            const stored = readStored(this.#storage, SELECTED_PROJECT_KEY);
            // Nothing remembered: the first project of the person's own, and the personal space when there is none.
            const first =
                this.projects.find(project => project.id === stored) ??
                this.projects.find(project => !project.personal) ??
                this.projects[0];

            if (first) this.selectProject(first.id);
        } catch (error) {
            runInAction(() => {
                this.phase = 'unreachable';
                this.loadError = error instanceof Error ? error.message : String(error);
            });
        }
    }

    prepareProject(projectId: ProjectId): ProjectState | undefined {
        const project = this.navigationProjects.find(candidate => candidate.id === projectId);

        if (!project) return;

        if (!this.#states.has(projectId)) {
            const state = new ProjectState(this.transport, project);

            this.#states.set(projectId, state);
            const choice = this.sharedSpaces.find(choice => keyOf(choice) === projectId);
            if (choice && this.#backends) {
                state.backendOnly = true;
                state.useSource(
                    new BackendTaskSource(
                        {
                            backendId: choice.connection.backendId!,
                            spaceId: choice.space.id,
                            uiProjectId: state.id,
                            connectionId: choice.connection.id,
                            userId: choice.connection.user?.id,
                        },
                        this.#backends
                    )
                );
                state.status = 'ready';
            } else {
                this.#syncSource(state);
                void state.load();
            }
        }

        return this.#states.get(projectId);
    }

    /**
     * Shows another project. A switch from one project to another goes through the window's space switch when one is set
     * (`setSpaceSwitch`), which may apply it a frame later, after it has captured what the window shows; `after` runs with
     * it. `instant` applies it at once, for a gesture that already moved the content to the new project.
     */
    selectProject(
        projectId: ProjectId,
        { instant = false, after }: { instant?: boolean; after?: () => void } = {}
    ): void {
        const state = this.prepareProject(projectId);
        if (!state) return;
        if (state.backendOnly && state.source) {
            state.source.loaded = false;
            void state.source.refresh();
        }

        const apply = () => {
            if (this.#states.get(projectId) !== state) return;
            runInAction(() => {
                this.selectedProjectId = projectId;
            });
            writeStored(this.#storage, SELECTED_PROJECT_KEY, projectId);
            after?.();
        };
        const from = this.selectedProjectId;

        if (instant || !this.#spaceSwitch || from === null || from === projectId) apply();
        else this.#spaceSwitch(apply);
    }

    /** How the window shows a switch of project (a fade of the content); without one, a switch applies at once. */
    setSpaceSwitch(spaceSwitch: ((apply: () => void) => void) | undefined): void {
        this.#spaceSwitch = spaceSwitch;
    }

    /**
     * Fetches the agents again. The newest request wins, so a slow answer never replaces a newer one, and the promise ends
     * only when the newest request has: a caller that waits for the list to change (a switch that stays pending until then)
     * must not be released by an answer that was already replaced. Never rejects: a failure is `agentsStatus` and
     * `agentsError`, and the list keeps what it had.
     */
    async refreshAgents(): Promise<void> {
        const fetched = this.#fetchAgents(++this.#agentsSeq);
        let waited = fetched;

        this.#agentsInflight = fetched;
        await fetched;

        // A newer request started meanwhile: its answer is the one that counts, so wait for it as well.
        while (this.#agentsInflight !== waited) {
            waited = this.#agentsInflight!;
            await waited;
        }
    }

    async #fetchAgents(request: number): Promise<void> {
        try {
            const agents = await this.transport.getAgents();

            if (request !== this.#agentsSeq) return;

            runInAction(() => {
                // The daemon answers with the same agents in new objects, as JSON does, on every focus and `agents.changed`: what did not change stays the object it was, so the
                // badges, the model pickers and the settings that read it are not drawn again for a read that found nothing.
                const kept = keepEqual(this.agents, agents);

                if (kept !== this.agents) this.agents = kept;

                this.agentsStatus = 'ready';
                this.agentsError = '';
            });
        } catch (error) {
            if (request !== this.#agentsSeq) return;

            runInAction(() => {
                this.agentsStatus = 'failed';
                this.agentsError = error instanceof Error ? error.message : String(error);
            });
        }
    }

    /**
     * Gives the project the tasks of its backend Space when it is linked to one, and takes them away when it no longer is. The source is keyed by the backend and the
     * Space; the project's own id is only what the window shows them under.
     */
    #syncSource(state: ProjectState): void {
        if (state.backendOnly) return;
        const link = this.#backends?.linkOf(state.id);
        const current = state.source;

        if (link && current?.target.backendId === link.backendId && current.target.spaceId === link.spaceId) return;

        if (!link && !current) return;

        state.useSource(
            link && this.#backends
                ? new BackendTaskSource(
                      { backendId: link.backendId, spaceId: link.spaceId, uiProjectId: state.id },
                      this.#backends
                  )
                : undefined
        );
    }

    /** Follows the links of the projects to backend Spaces: they arrive after the window starts, and change when the person links or unlinks a Space. */
    watchLinks(): () => void {
        const backends = this.#backends;

        if (!backends) return () => undefined;

        return reaction(
            () => JSON.stringify([backends.worker.links, backends.connected.map(c => [c.id, c.backendId, c.user?.id])]),
            () => {
                this.#states.forEach(state => this.#syncSource(state));
                void this.refreshSharedSpaces(true);
            },
            { fireImmediately: true }
        );
    }

    /** The project that holds the task or the label a task command names, when it has a backend source. */
    #sourceStateOf(input: CommandInput): ProjectState | undefined {
        const fields = input as { projectId?: string; taskId?: string; labelId?: string };
        const byProject = fields.projectId ? this.#states.get(fields.projectId) : undefined;

        if (byProject) return byProject.source ? byProject : undefined;

        for (const state of this.#states.values()) {
            if (!state.source || state.backendOnly) continue;

            if (fields.taskId && state.taskById(fields.taskId)) return state;

            if (fields.labelId && state.labels.some(label => label.id === fields.labelId)) return state;
        }

        return undefined;
    }

    /** Sends a command. A daemon that cannot be reached comes back as an `unavailable` result, like any refusal. A task command of a backend Space goes to the backend, never to the daemon. */
    async commandForProject(project: ProjectState, input: CommandInput): Promise<CommandResult> {
        if (this.#states.get(project.id) !== project && project.backendOnly)
            return { ok: false, requestId: 'unsent', error: { code: 'unavailable', message: 'Space unavailable' } };
        if (project.source && isTaskCommand(input)) return project.source.command(input);
        if (project.backendOnly)
            return { ok: false, requestId: 'unsent', error: { code: 'unavailable', message: 'Space unavailable' } };
        return this.#commandLocal(input);
    }

    async command(input: CommandInput): Promise<CommandResult> {
        if (
            isTaskCommand(input) &&
            'projectId' in input &&
            typeof input.projectId === 'string' &&
            input.projectId.startsWith('[\"')
        )
            return { ok: false, requestId: 'unsent', error: { code: 'unavailable', message: 'Space unavailable' } };
        if (isTaskCommand(input)) {
            const state = this.#sourceStateOf(input);

            if (state?.source) return state.source.command(input);
        }

        return this.#commandLocal(input);
    }

    async #commandLocal(input: CommandInput): Promise<CommandResult> {
        try {
            return await this.transport.command(input);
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

    /**
     * Adds a project of `folders` (the first is the main one; none makes a new folder named after `name`) and switches to it. The daemon
     * answers a project that already has exactly these folders instead of adding one, and the window switches to that: `existing` says so.
     * With `select: false` the window stays where it is, for a project that is added long after the person asked for it (the end of a clone).
     */
    async addProject(
        input: { name?: string; folders: string[] },
        { select = true }: { select?: boolean } = {}
    ): Promise<CommandResult<AddedProject>> {
        let backend: { backendId: string; spaceId: string } | undefined;
        const known =
            input.folders.length > 0 &&
            this.projects.find(
                project =>
                    project.folders.length === input.folders.length &&
                    project.folders.every(folder => input.folders.includes(folder.path))
            );
        if (this.#canonicalLocalSpaces && this.#backends?.available && known) {
            if (select) this.selectProject(known.id);
            return { ok: true, requestId: 'existing', data: { project: known, existing: true } };
        }
        if (this.#canonicalLocalSpaces && this.#backends?.available) {
            try {
                const name = input.name || input.folders[0]?.split(/[\\/]/).filter(Boolean).at(-1);
                if (!name) throw new Error('Enter a Space name');
                backend = await prepareLocalSpace(this.#backends, name);
            } catch (error) {
                return {
                    ok: false,
                    requestId: 'unsent',
                    error: {
                        code: 'unavailable',
                        message: error instanceof Error ? error.message : 'Local backend unavailable',
                    },
                };
            }
        }
        const result = await this.command({
            type: 'project.add',
            ...(backend && { backend }),
            ...(input.name && { name: input.name }),
            ...(input.folders.length > 0 && { folders: input.folders }),
        });

        if (!result.ok) return result;

        const { project, existing } = result.data as { project: Project; existing?: boolean };
        if (backend) await this.#backends?.refreshWorker();

        try {
            const { projects } = await this.transport.getRootSnapshot();

            runInAction(() => {
                this.projects = sortProjects(projects);

                if (select && projects.some(candidate => candidate.id === project.id)) this.selectProject(project.id);
            });
        } catch {
            // The command went through; the `project.upserted` event adds the project.
        }

        return { ...result, data: { project, existing: existing === true } };
    }

    /**
     * Puts the projects in the order given (the personal space stays first, a project that is not named keeps its place after the named ones),
     * at once, and tells the daemon. A refusal puts the order back.
     */
    async reorderProjects(projectIds: readonly ProjectId[]): Promise<CommandResult> {
        const before = this.projects;
        const named = projectIds.flatMap(id => before.find(project => project.id === id && !project.personal) ?? []);
        const rest = before.filter(project => !project.personal && !named.includes(project));

        this.projects = [
            ...before.filter(project => project.personal),
            ...[...named, ...rest].map((project, index) => ({ ...project, position: index + 1 })),
        ];

        const result = await this.command({ type: 'project.reorder', projectIds: [...projectIds] });

        if (!result.ok) this.projects = before;

        return result;
    }

    /** Registers work tied to this store, returning a function that unregisters it. */
    onDispose(callback: () => void): () => void {
        if (this.disposed) {
            callback();
            return () => {};
        }
        this.#disposeCallbacks.add(callback);
        return () => this.#disposeCallbacks.delete(callback);
    }

    /** Ends the feed and the timers: for a replaced store (hot reload) and for tests. */
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        for (const callback of this.#disposeCallbacks) callback();
        this.#disposeCallbacks.clear();
        this.#activityRefreshId++;
        clearTimeout(this.#activityRetryTimer);
        this.activity.dispose();
        this.#states.forEach(state => state.source?.dispose());
        this.history.dispose();
        this.streams.dispose();
        this.#unsubscribe?.();
        this.#unsubscribeCommunication?.();
        clearTimeout(this.#communicationTimer);
        clearTimeout(this.#bannerTimer);
        clearTimeout(this.#resyncTimer);
    }

    /** What the feed reports. Public for tests and for the dev console. */
    handleFeedStatus(status: FeedStatus): void {
        if (status === 'connected') {
            if (this.syncStatus === 'reconnecting' && !this.activity.resyncing) void this.#refreshActivity();
            void branchPrefix.flush();
            clearTimeout(this.#bannerTimer);
            this.syncStatus = 'connected';
            this.bannerVisible = false;

            // A fetch that failed while the daemon was away is asked again by no event: nothing may have changed since.
            if (this.agentsStatus === 'failed') void this.refreshAgents();

            return;
        }

        this.#activityRefreshId++;
        this.#activityQueue = undefined;
        this.#activityTargetCursor = undefined;
        clearTimeout(this.#activityRetryTimer);
        if (this.#activityRefreshing) {
            this.#activityRefreshing = false;
            this.activity.resyncing = false;
        }

        if (this.syncStatus === 'connected') {
            this.syncStatus = 'reconnecting';
            this.#bannerTimer = setTimeout(
                () =>
                    runInAction(() => {
                        this.bannerVisible = true;
                    }),
                BANNER_DELAY_MS
            );
        }

        if (status === 'resync') void this.#resync();
    }

    handleEvent(event: ClowdyEvent): void {
        const { data } = event;

        this.#activityQueue?.push(event);
        if (
            this.activity.supported &&
            event.cursor > this.activity.cursor &&
            this.syncStatus === 'connected' &&
            !this.activity.resyncing
        ) {
            this.#activityEvent?.(event, this);
        }
        this.activity.applyEvent(event);

        if (data.type === 'project.upserted') {
            const known = this.projects.some(project => project.id === data.project.id);

            this.projects = sortProjects(
                known
                    ? this.projects.map(project => (project.id === data.project.id ? data.project : project))
                    : [...this.projects, data.project]
            );

            // The first project to appear, opened from another client or by the daemon, is the one to show.
            if (!known && !this.selectedProjectId) this.selectProject(data.project.id);
        } else if (data.type === 'project.deleted') {
            this.#dropProject(event.projectId);
        } else if (data.type === 'stream.item') {
            this.streams.applyItem(data.item, event.cursor);
        } else if (data.type === 'stream.truncated') {
            this.streams.applyTruncation(data.runId, data.fromSeq, event.cursor);
            // The sub-agent runs the dropped part started are gone; `ProjectState` drops their rows.
            this.streams.forget(data.removedRunIds);
        } else if (data.type === 'chat.deleted') {
            this.streams.forget(data.runIds);
        } else if (data.type === 'notice') {
            this.#notify?.({ level: data.level, text: data.text });
        } else if (data.type === 'skills.changed') {
            this.skillsRevision++;
        } else if (data.type === 'mcp.changed') {
            this.mcpRevision++;
        } else if (data.type === 'settings.worktreeStart.changed') {
            this.setWorktreeStart(data.value);
        } else if (data.type === 'agents.changed') {
            // The daemon announces it once per project: one fetch answers them all.
            this.#scheduleAgents();
        } else if (data.type === 'github.changed') {
            // Once per project too: the store reads once for all of them.
            this.github.changed();
        } else if (data.type === 'gitlab.changed') {
            this.gitlab.changed();
        }

        this.#states.get(event.projectId)?.applyEvent(event);
        this.#feedCursor = Math.max(this.#feedCursor, event.cursor);
        if (this.#activityTargetCursor !== undefined && this.#feedCursor >= this.#activityTargetCursor) {
            this.#activityTargetCursor = undefined;
            this.#activityRefreshing = false;
            this.activity.resyncing = false;
        }
    }

    #scheduleAgents(): void {
        if (this.#agentsScheduled) return;

        this.#agentsScheduled = true;
        queueMicrotask(() => {
            this.#agentsScheduled = false;
            void this.refreshAgents();
            // The model lists the UI opened follow the agents: a sign-in or a switch changes what an agent offers.
            void this.models.reloadOpened();
        });
    }

    /** Reconciles the branch prefix with the daemon's in the background: the window does not wait for the command. */
    #connectBranchPrefix(prefix: string | undefined, revision: number): void {
        void branchPrefix.connect(
            prefix,
            async next => {
                try {
                    return (await this.transport.command({ type: 'settings.setBranchPrefix', prefix: next })).ok
                        ? 'ok'
                        : 'refused';
                } catch {
                    return 'unreachable';
                }
            },
            revision
        );
    }

    #follow(cursor: number): void {
        this.#unsubscribe?.();
        this.#feedCursor = cursor;
        this.#unsubscribe = this.transport.subscribe(
            cursor,
            event => this.handleEvent(event),
            status => this.handleFeedStatus(status)
        );
    }

    /** Reconcile the compact activity snapshot while the feed replays its backlog after a disconnect. */
    async #refreshActivity(): Promise<void> {
        const id = ++this.#activityRefreshId;
        this.#activityRefreshing = true;
        this.activity.resyncing = true;
        const events: ClowdyEvent[] = [];
        this.#activityQueue = events;
        try {
            const snapshot = await this.transport.getRootSnapshot();
            if (id !== this.#activityRefreshId) return;
            runInAction(() => {
                this.#activityQueue = undefined;
                this.activity.applySnapshot(snapshot.activity, snapshot.projects, snapshot.cursor);
                for (const event of events) {
                    if (this.activity.supported && event.cursor > this.activity.cursor)
                        this.#activityEvent?.(event, this);
                    this.activity.applyEvent(event);
                }
                if (this.#feedCursor < snapshot.cursor) {
                    // The snapshot may include Spaces whose upsert/delete has not reached the root store yet.
                    this.#activityTargetCursor = snapshot.cursor;
                } else {
                    this.#activityRefreshing = false;
                    this.activity.resyncing = false;
                }
            });
        } catch {
            if (id !== this.#activityRefreshId) return;
            this.#activityQueue = undefined;
            this.#activityRetryTimer = setTimeout(() => void this.#refreshActivity(), RESYNC_RETRY_MS);
        }
    }

    /** The daemon no longer holds the events after our cursor: take every snapshot again, then follow from there. */
    async #resync(): Promise<void> {
        this.#unsubscribe?.();
        this.activity.resyncing = true;

        try {
            const prefixRevision = branchPrefix.revision;
            const worktreeRevision = this.worktreeStartRevision;
            const snapshot = await this.transport.getRootSnapshot();

            this.#connectBranchPrefix(snapshot.branchPrefix, prefixRevision);
            homeFolder.set(snapshot.home);
            // A project removed while the feed was away has no snapshot to load.
            runInAction(() => {
                for (const id of [...this.#states.keys()]) {
                    if (!this.#states.get(id)?.backendOnly && !snapshot.projects.some(project => project.id === id))
                        this.#dropProject(id);
                }
            });

            const loaded = await Promise.all(
                [...this.#states.values()].filter(state => !state.backendOnly).map(state => state.load())
            );

            if (loaded.includes(false)) throw new Error('A space did not reload');

            await this.streams.reloadAll();
            runInAction(() => {
                this.projects = sortProjects(snapshot.projects);
                this.setWorktreeStart(snapshot.worktreeStart ?? 'base', worktreeRevision);
                this.activity.applySnapshot(snapshot.activity, this.projects, snapshot.cursor);
                this.activity.resyncing = false;
            });
            this.#follow(snapshot.cursor);
            void this.refreshAgents();
            // An `agents.changed` may have been lost in the gap, and the lists that were opened follow it.
            void this.models.reloadOpened();
            // So may a `github.changed` and a `gitlab.changed`.
            this.github.changed();
            this.gitlab.changed();
        } catch {
            this.#resyncTimer = setTimeout(() => void this.#resync(), RESYNC_RETRY_MS);
        }
    }

    /** The project is gone from the daemon: its state, streams and remembered window go, and a window that was on it moves to the first project. */
    #dropProject(projectId: ProjectId): void {
        const state = this.#states.get(projectId);

        if (state) this.streams.forget([...state.runs.keys()]);

        this.#states.delete(projectId);
        this.projects = this.projects.filter(project => project.id !== projectId);
        this.ui.forgetProject(projectId);

        if (this.selectedProjectId !== projectId) return;

        this.selectedProjectId = null;

        const next = this.projects[0];

        if (next) this.selectProject(next.id);
    }
}
