import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import {
    chatIdFromReadTargetKey,
    MAX_CHAT_READ_ENTRIES,
    NO_PROJECT_ICON,
    placeInOrder,
    resolveSpaceAutopilotProfiles,
} from '@clowdy/protocol';
import {
    makeAutoObservable,
    type ObservableMap,
    observable,
    observableRef,
    reaction,
    runInAction,
    toJS,
    when,
} from 'mobx';

import { CLOUD_BACKEND_CONNECTION_ID } from '../bridge/backends';
import { enrolledDaemonId, isValidDaemonId, LOCAL_DAEMON_ID, parseEnrolledDaemonId } from '../bridge/daemons';
import { createUnavailableTransport } from '../daemon/config';
import { DaemonRegistry } from '../daemon/registry';
import {
    type CommandInput,
    type CommunicationStatus,
    type FeedStatus,
    type Transport,
    TransportError,
} from '../daemon/transport';
import { chatOfRun, resolveSelection, visibleChats } from '../features/agents/agentTree';
import { discardSpace, prepareRemoteSpace, prepareSpaceForMachine } from '../features/backends/backendActions';
import { onProvisionalRenamed, watchOutboxes } from '../features/backends/backendOutbox';
import { accountOf, BackendRequestError } from '../features/backends/backendsStore';
import { isConnected, localPlatform } from '../features/backends/backendsView';
import { createCloudWebAuth } from '../features/backends/cloudWebAuth';
import { DeviceOrder, deviceOrder } from '../features/backends/deviceOrder';
import { watchPersonalSpace } from '../features/backends/personalSpace';
import {
    flattenSharedReads,
    keyOf,
    readSharedSpaces,
    retainSharedReads,
    type SavedSharedRead,
    SHARED_PART,
    type SharedConnectionRead,
    type SharedSpace,
    type SharedSpacesResult,
    sharedConnectionGone,
} from '../features/backends/sharedSpaceDirectory';
import { goneFolderIds, portableGitUrl, syncLocalSpaceFolders } from '../features/backends/spaceSync';
import { BackendTaskSource, isTaskCommand } from '../features/backends/taskSource';
import { keepEqual } from '../features/changes/keepEqual';
import { currentPullRequestAttribution, syncGitAutoSync } from '../features/changes/sourceControlPreferences';
import { branchPrefix } from '../features/chats/branchPrefix';
import { readAutopilotProfiles } from '../features/chats/chatModeMemory';
import { composerDraftSync } from '../features/chats/draftSync';
import { MemorySettingsStore } from '../features/memory/memoryDelivery';
import { reasonOf } from '../features/remote/remoteActions';
import { remoteEnvironments } from '../features/remote/remoteStore';
import { sshDistroOf, thisComputerName } from '../features/remote/remoteView';
import { blobToBinary, dataUrlToBinary } from '../features/settings/projects/spaceIconCodec';
import { isSideChat, sideChatsOf } from '../features/sideChats/sideChatsStore';
import { panelPlace, placeKey } from '../features/sidePanel/currentPlace';
import { panelOrder } from '../features/sidePanel/panelOrder';
import { homeFolder } from '../shared/homeFolder';
import { displayError } from '../shared/i18nDaemon';
import { ActivityStore } from './ActivityStore';
import { BrowserSettingsStore } from './BrowserSettingsStore';
import { DaemonSession } from './DaemonSession';
import { GitHubStore } from './GitHubStore';
import { GitLabStore } from './GitLabStore';
import { HiddenFoldersStore, toKeyList } from './hiddenFolders';
import { ModelsStore } from './ModelsStore';
import { NavHistory } from './NavHistory';
import { ProjectIconsStore } from './ProjectIconsStore';
import { ProjectState } from './ProjectState';
import { StreamStore } from './StreamStore';
import { browserStorage, type KeyValueStorage, readStored, writeStored } from './storage';
import {
    folderIdFromWorktreeKey,
    type InitialProjectUi,
    isEmptyProjectUiOrder,
    isWorktreeKeyInScope,
    type MarkChatReadPayload,
    type ProjectUi,
    sameProjectUiOrder,
    sanitizeProjectUiOrderInput,
    type UiOrderPreserveScope,
    UiStore,
} from './UiStore';
import { type WorkspaceBinding, workspaceBinding } from './WorkspaceBinding';

import type {
    AgentInfo,
    AutopilotLevel,
    AutopilotLevelProfiles,
    AutopilotPreferences,
    BackendBrowserDirectory,
    BackendBrowserOrganization,
    BackendInvitation,
    BackendMachinePlatform,
    BackendSpace,
    BackendSpaceEnsureResult,
    BackendSpaceOrderInput,
    Chat,
    ChatId,
    ChatReadState,
    ChatReadUpdate,
    ClowdyEvent,
    CommandResult,
    Project,
    ProjectId,
    ProjectSnapshot,
    ProjectUiOrder,
    ProjectUiOrderInput,
    WorkerBackendLink,
    WorkerSpaceFolderAttachRequest,
    WorkerSpaceFolderPlaceRequest,
    WorkerSpaceFolderPlaceResult,
    WorkspaceId,
    WorktreeStart,
} from '@clowdy/protocol';
import type { BackendWorkspaceBinding, BackendWorkspaceStatus } from '../bridge/backends';
import type { WebAuthBridge } from '../bridge/webAuth';
import type { DaemonEntryStatus } from '../daemon/registry';
import type { PlaceTransportTarget } from '../daemon/usePlaceTransport';
import type { Backends } from '../features/backends/backendsStore';

export const UNRESOLVED_DAEMON_ID = '__unresolved__';

/** How long the feed must stay down before the person is told. A reconnect inside this time is invisible. */
export const BANNER_DELAY_MS = 3000;
/** How long an enrolled machine may stay offline before its frozen chat list clears until reconnect. */
export const ENROLLED_OFFLINE_STALE_MS = 30_000;
const RESYNC_RETRY_MS = 2000;
/**
 * The feed has been down this long while the window is loaded: whatever the sockets and the resync are doing, the window takes everything again
 * from the daemon and follows anew, and does so again each time this passes until the feed is back. A reconnect that works never waits for it.
 */
export const FEED_RECOVERY_MS = 30_000;
/** A resync still running is left alone by the recovery until it has run this long: a big snapshot over a slow link may need more than one period. */
export const RESYNC_STALL_MS = 60_000;
const ENROLLED_RETRY_COOLDOWN_MS = 10_000;
/** Wakes closer together than this run once more at the end of the window instead of each at once. */
export const WAKE_DEBOUNCE_MS = 5000;

/** What woke the window: the computer resumed from sleep, the network came back, or a browser tab became visible again. */
export type WakeReason = 'resume' | 'online' | 'visible';
const SELECTED_PROJECT_KEY = 'clowdy:selected-project';
const SELECTED_ORG_PREFIX = 'clowdy:selected-organization:';
const HIDDEN_SPACES_KEY = 'clowdy:hidden-spaces';
const SPACE_ORDER_KEY = 'clowdy:space-order';

export type RootPhase = 'loading' | 'ready' | 'unreachable';
export type SyncStatus = 'connected' | 'reconnecting';

interface SelectedProjectRecord {
    projectId: ProjectId;
    daemonId: string;
}

interface ProjectUiOrderSyncEntry {
    inFlight: boolean;
    pendingPush: boolean;
    localVersion: number;
    deferredRemote?: ProjectUiOrder;
    lastSyncedOrder?: ProjectUiOrderInput;
    migrated: boolean;
    unsupported: boolean;
}

function readSelectedProject(storage: KeyValueStorage | undefined): SelectedProjectRecord | undefined {
    const raw = readStored(storage, SELECTED_PROJECT_KEY);
    if (typeof raw === 'string' && raw) return { projectId: raw, daemonId: LOCAL_DAEMON_ID };
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const candidate = raw as { projectId?: unknown; daemonId?: unknown };
        if (typeof candidate.projectId === 'string' && candidate.projectId) {
            return {
                projectId: candidate.projectId,
                daemonId:
                    typeof candidate.daemonId === 'string' && isValidDaemonId(candidate.daemonId)
                        ? candidate.daemonId
                        : LOCAL_DAEMON_ID,
            };
        }
    }
    return undefined;
}

function writeSelectedProject(storage: KeyValueStorage | undefined, projectId: ProjectId, daemonId: string): void {
    writeStored(storage, SELECTED_PROJECT_KEY, daemonId === LOCAL_DAEMON_ID ? projectId : { projectId, daemonId });
}

function isConnectivityMessage(message: string): boolean {
    return (
        message === "Couldn't reach the daemon" ||
        message === 'The daemon did not answer' ||
        message === 'The machine is offline' ||
        message === 'The machine went offline' ||
        message === 'The machine did not answer' ||
        message === 'Workspace access was revoked' ||
        message === 'This machine is offline' ||
        message === 'This remote machine is unavailable' ||
        message === 'Backends are unavailable' ||
        message === 'Connection not found'
    );
}

function isMachineConnectivityError(error: unknown): boolean {
    if (error instanceof BackendRequestError) {
        if (error.status === 0 || error.status === 502 || error.status === 503 || error.status === 504) return true;
        if (error.status === 404 && error.message !== 'Space not found' && error.message !== 'Space folder not found') {
            return true;
        }
    }
    if (error instanceof TransportError) {
        if (error.status === 0 || error.status === 502 || error.status === 503 || error.status === 504) return true;
        if (error.status === 409 && isConnectivityMessage(error.message)) return true;
    }
    const message = error instanceof Error ? error.message : '';
    return isConnectivityMessage(message);
}

export interface EnrolledDaemonSession {
    readonly daemonId: string;
    readonly connectionId: string;
    readonly machineId: string;
    readonly backendId?: string;
    readonly transport: Transport;
    readonly gatedTransport: Transport;
    readonly streams: StreamStore;
    readonly models: ModelsStore;
    readonly github: GitHubStore;
    readonly gitlab: GitLabStore;
    readonly states: Map<ProjectId, ProjectState>;
    phase: RootPhase;
    loadError: string;
    projects: Project[];
    spaceLinks: WorkerBackendLink[];
    agents: AgentInfo[];
    agentsStatus: 'loading' | 'ready' | 'failed';
    agentsError: string;
    home?: string;
    cursor: number;
    offlineStale?: boolean;
    unsubscribe?: () => void;
    resyncTimer?: ReturnType<typeof setTimeout>;
    offlineStaleTimer?: ReturnType<typeof setTimeout>;
    follow?: DaemonSession['follow'];
    refreshAgents?: DaemonSession['refreshAgents'];
    scheduleAgents?: DaemonSession['scheduleAgents'];
    applyEvent?: DaemonSession['applyEvent'];
    resync?: DaemonSession['resync'];
    dispose?: DaemonSession['dispose'];
}

export interface DaemonProjectBinding {
    daemonId: string;
    machineId?: string;
    backendId?: string;
    spaceId?: string;
    isLocal: boolean;
    status: DaemonEntryStatus;
    error?: string;
    transport: Transport;
    project: Project;
    state?: ProjectState;
}

type EnsuredSpace = {
    peer: EnrolledDaemonSession;
    project: Project;
    state: ProjectState;
    folders: BackendSpaceEnsureResult['folders'];
};

/** What a device runs. Absent parts are not known. */
export interface DeviceSystem {
    platform?: BackendMachinePlatform;
    distro?: string;
}

export interface DaemonMachineChoice {
    daemonId: string;
    isLocal: boolean;
    name: string;
    machineId?: string;
    connectionId?: string;
    backendId?: string;
    spaceId?: string;
    online: boolean;
    linked: boolean;
    status: DaemonEntryStatus;
    error?: string;
    binding?: DaemonProjectBinding;
}

export interface Notice {
    level: 'info' | 'warn' | 'error';
    text: string;
}

/** Resolves the active chat key for per-chat side panel memory, matching what the Agents screen displays. */
function resolveChatPanelKey(project: ProjectState | undefined, ui: ProjectUi): string | null {
    if (ui.checkout) return null;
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
/** Structural equality of plain JSON data: a poll's answer against what the store already holds. */
function sameJson(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (a === undefined || b === undefined) return false;
    return JSON.stringify(a) === JSON.stringify(b);
}

function sameEntries<K, V>(a: ReadonlyMap<K, V>, b: ReadonlyMap<K, V>): boolean {
    if (a.size !== b.size) return false;
    for (const [key, value] of a) {
        if (b.get(key) !== value) return false;
    }
    return true;
}

function sameStructure(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((value, index) => sameStructure(value, b[index]));
}

/** The same shared Spaces in the same order, each with the same fields. */
function sameSharedSpaces(a: readonly SharedSpace[], b: readonly SharedSpace[]): boolean {
    if (a.length !== b.length) return false;
    return a.every((choice, index) => keyOf(choice) === keyOf(b[index]!) && sameJson(choice.space, b[index]!.space));
}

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
    activityEvent?: (event: ClowdyEvent, root: RootStore, daemonId?: string) => void;
    /** Selections every project's window starts with (fixtures mode reads them from the page URL). */
    initialUi?: InitialProjectUi;
    /** The collaboration backends: a project of this computer linked to a backend Space shows that Space's tasks. */
    backends?: Backends;
    primaryDaemonId?: string;
    ensureWorkspace?: (input: { connectionId: string; machineId: string }) => Promise<BackendWorkspaceBinding>;
    wrapEnrolledTransport?: (transport: Transport) => Transport;
    createEnrolledTransport?: (binding: BackendWorkspaceBinding) => Transport;
    remoteDevicesPaused?: boolean;
    /** Runs without a local daemon (e.g. the hosted web app), using only cloud backends and enrolled machines. */
    cloudOnly?: boolean;
    /** Browser session bridge (`/auth/*`) used by Settings > Account, Organization, and People in the web app. */
    webAuth?: WebAuthBridge;
}

/** The app's state: the daemon connection, the project list, and the loaded projects. */
export class RootStore {
    remoteDevicesPaused: boolean;
    #remoteDevicesRevision = 0;
    /** `unreachable` when the first snapshot could not be fetched. */
    private webPhase: RootPhase = 'loading';
    private webLoadErrorData: unknown = '';
    get phase(): RootPhase {
        return this.primarySession?.phase ?? this.webPhase;
    }
    set phase(value: RootPhase) {
        if (this.primarySession) this.primarySession.phase = value;
        else this.webPhase = value;
    }
    get loadErrorData(): unknown {
        return this.primarySession?.loadError ?? this.webLoadErrorData;
    }
    set loadErrorData(value: unknown) {
        if (this.primarySession) this.primarySession.loadError = displayError(value);
        else this.webLoadErrorData = value;
    }
    get loadError(): string {
        return displayError(this.loadErrorData);
    }
    set loadError(value: unknown) {
        this.loadErrorData = value;
    }
    private webProjects: Project[] = [];
    get projects(): Project[] {
        return this.primarySession?.projects ?? this.webProjects;
    }
    set projects(value: Project[]) {
        if (this.primarySession) this.primarySession.projects = value;
        else this.webProjects = value;
    }
    get worktreeStart(): WorktreeStart {
        return this.primarySession?.worktreeStart ?? 'checkout';
    }
    get worktreeStartRevision(): number {
        return this.primarySession?.worktreeStartRevision ?? 0;
    }
    get autopilotProfiles(): Partial<AutopilotLevelProfiles> {
        return this.primarySession?.autopilotProfiles ?? {};
    }
    get autopilotProfilesRevision(): number {
        return this.primarySession?.autopilotProfilesRevision ?? 0;
    }
    allSharedSpaces: SharedSpace[] = [];
    private readonly allBackendSpaces = new Map<string, BackendSpace>();
    private readonly invitationConnections = new Map<string, string>();
    organizations: BackendBrowserOrganization[] = [];
    pendingInvitations: BackendInvitation[] = [];
    activeOrganizationId: string | null = null;
    #sharedRead = 0;
    #sharedReading: Promise<void> | undefined;
    #sharedReadQueued = false;
    #refreshTimer: ReturnType<typeof setTimeout> | undefined;
    #refreshInFlight: Promise<void> | undefined;
    #refreshNeedDirectory = false;
    #refreshNeedShared = false;
    /** The last good shared-space read of each remote connection, kept while a connection is only unreachable. */
    #sharedReads = new Map<string, SharedConnectionRead>();
    /** The Spaces hidden on this device (`#spaceKeysOf`). */
    readonly #hiddenSpaces = observable.set<string>();
    readonly #hiddenFolders: HiddenFoldersStore;
    readonly #spaceOrder: DeviceOrder;
    #spaceOrderWrite = 0;
    /** By backend, the order an account is asked to keep, until it answers: it shows over what the account says meanwhile. The next save waits for `sent`. */
    readonly #pendingSpaceOrders = observable.map<string, { order: string[]; sent: Promise<unknown> }>(undefined, {
        deep: false,
    });
    readonly #spaceOrderOffered = new Set<string>();
    /** The linked Spaces the last read of the account missed, which this computer was asked to check. */
    #missingSpaces = '';
    /** The navigation Project of each shared Space, kept while its name stays so its identity is stable across polls. */
    readonly #sharedProjects = new Map<string, Project>();

    get activeOrganization(): BackendBrowserOrganization | undefined {
        return this.organizations.find(org => org.id === this.activeOrganizationId) ?? this.organizations[0];
    }

    get sharedSpaces(): SharedSpace[] {
        if (this.organizations.length < 2 || !this.activeOrganizationId) return this.allSharedSpaces;
        return this.allSharedSpaces.filter(choice => choice.space.teamId === this.activeOrganizationId);
    }

    set sharedSpaces(choices: SharedSpace[]) {
        this.allSharedSpaces = choices;
    }

    /** What the window read last of the signed-in user's account on `backendId`, for a page to show at once while it reads the account again. */
    lastAccountRead(
        backendId: string,
        userId: string
    ): Pick<BackendBrowserDirectory, 'organizations' | 'spaces'> | undefined {
        // The reads are not observable, what is made of them is: a screen that shows this follows the next read by it.
        void [this.organizations, this.allBackendSpaces.size];
        for (const { connection, organizations, rawSpaces } of this.#sharedReads.values()) {
            if (connection.backendId === backendId && connection.user?.id === userId)
                return { organizations, spaces: rawSpaces };
        }
        return undefined;
    }

    get navigationProjects(): Project[] {
        const shared = this.sharedSpaces.map(choice => this.sharedProject(choice));
        if (this.organizations.length < 2 || !this.activeOrganizationId) {
            return this.inSpaceOrder([...this.projects, ...shared]);
        }
        const activeOrg = this.activeOrganization;
        const scopedLocal = this.projects.filter(project => {
            const link = this.#backends?.linkOf(project.id);
            if (link) {
                const space = this.allBackendSpaces.get(`${link.backendId}:${link.spaceId}`);
                if (space) return space.teamId === this.activeOrganizationId;
            }
            return Boolean(activeOrg?.personal) || !this.organizations.some(org => org.personal);
        });
        return this.inSpaceOrder([...scopedLocal, ...shared]);
    }

    /**
     * Personal first, then the Spaces as they were arranged on this device, where each account puts its own Spaces in the order it keeps for the person. So the order is the same on every
     * device, and a Space that is only here, or in another account, stays between the ones it was put between.
     */
    inSpaceOrder(projects: readonly Project[]): Project[] {
        const arranged = this.#spaceOrder.sort(
            projects.filter(project => !project.personal),
            project => this.#spaceKeysOf(project.id)
        );
        const places = new Map<string, { index: number; project: Project; position: number }[]>();
        arranged.forEach((project, index) => {
            const space = this.spaceForUiProject(project.id);
            if (!space) return;
            const position = this.#spacePosition(space);
            places.set(space.backendId, [...(places.get(space.backendId) ?? []), { index, project, position }]);
        });
        for (const own of places.values()) {
            const sorted = [...own].sort((a, b) => a.position - b.position || a.index - b.index);
            own.forEach(({ index }, at) => {
                arranged[index] = sorted[at]!.project;
            });
        }
        return [...projects.filter(project => project.personal), ...arranged];
    }

    /** The place of a Space in its account's order, or past all of them when it has none. */
    #spacePosition({ backendId, spaceId }: { backendId: string; spaceId: string }): number {
        const pending = this.#pendingSpaceOrders.get(backendId)?.order.indexOf(spaceId) ?? -1;
        if (pending >= 0) return pending;
        return this.allBackendSpaces.get(`${backendId}:${spaceId}`)?.position ?? Number.MAX_SAFE_INTEGER;
    }

    /** By backend, the Spaces of the account among the projects, in the same order. */
    #spacesByAccount(projectIds: readonly ProjectId[]): Map<string, string[]> {
        const accounts = new Map<string, string[]>();
        for (const id of projectIds) {
            const space = this.spaceForUiProject(id);
            if (space) accounts.set(space.backendId, [...(accounts.get(space.backendId) ?? []), space.spaceId]);
        }
        return accounts;
    }

    /**
     * Puts the Spaces in the order given, at once: here, and in the account whose Spaces changed places, for the person's other devices. A Space that is not named keeps its place. An older
     * backend keeps no order: the one of this device holds then. Answers what went wrong.
     */
    async reorderSpaces(projectIds: readonly ProjectId[]): Promise<string | undefined> {
        const write = ++this.#spaceOrderWrite;
        const arranged = this.#spaceOrder.order;
        const shown = this.inSpaceOrder(projectIds.flatMap(id => this.projectById(id) ?? []));
        const before = this.#spacesByAccount(shown.map(project => project.id));
        const changed = [...this.#spacesByAccount(projectIds)].filter(
            ([backendId, spaceIds]) => !sameJson(before.get(backendId), spaceIds)
        );
        const projects = this.projects.filter(project => !project.personal).map(project => project.id);
        const localIds = projectIds.filter(id => projects.includes(id));
        const localChanged = !sameJson(
            projects.filter(id => localIds.includes(id)),
            localIds
        );

        this.#spaceOrder.setOrder(projectIds.flatMap(id => this.#spaceKeysOf(id).map(primaryKey => ({ primaryKey }))));
        const [local, ...saved] = await Promise.all([
            localChanged ? this.reorderProjects(localIds) : undefined,
            ...changed.map(([backendId, spaceIds]) => this.#saveSpaceOrder(backendId, spaceIds)),
        ]);
        if (local?.ok !== false && saved.every(Boolean)) return undefined;
        // The Spaces may have been moved again meanwhile: that order stays.
        if (write === this.#spaceOrderWrite) {
            this.#spaceOrder.restore(arranged);
            if (local?.ok) void this.reorderProjects(projects);
        }
        return local?.ok === false ? displayError(local.error) : m.desktop_space_order_failed();
    }

    /** Saves the order in the account, after the saves before it. Answers whether the order holds. */
    async #saveSpaceOrder(backendId: string, spaceIds: string[]): Promise<boolean> {
        const connection = this.#backends?.connectionOfBackend(backendId);
        const read = connection && this.#sharedReads.get(connection.id);
        if (!connection || !read) return true;
        const before = this.#pendingSpaceOrders.get(backendId);
        const current = before?.order ?? read.rawSpaces.filter(space => !space.personal).map(space => space.id);
        const send = () => this.#sendSpaceOrder(connection.id, { spaceIds });
        const sent = before ? before.sent.then(send, send) : send();
        const pending = { order: placeInOrder(current, spaceIds), sent };
        runInAction(() => this.#pendingSpaceOrders.set(backendId, pending));
        const settle = () => {
            if (this.#pendingSpaceOrders.get(backendId) === pending) this.#pendingSpaceOrders.delete(backendId);
        };
        try {
            const spaces = await sent;
            runInAction(() => {
                this.#keepSpaces(connection.id, spaces);
                settle();
            });
            return true;
        } catch (error) {
            runInAction(settle);
            return error instanceof BackendRequestError && error.status === 404;
        }
    }

    #sendSpaceOrder(connectionId: string, order: BackendSpaceOrderInput): Promise<BackendSpace[]> {
        return this.#backends!.request<BackendSpace[]>(connectionId, 'PUT', '/v1/space-order', order);
    }

    /** Puts what an account answered about its Spaces in place of what was read last. A read on its way may be older, so its answer is dropped. */
    #keepSpaces(connectionId: string, rawSpaces: BackendSpace[]): void {
        const read = this.#sharedReads.get(connectionId);
        if (!read || !this.#backends || this.disposed) return;
        this.#sharedRead++;
        const { connection, ...lists } = { ...read, rawSpaces };
        this.#sharedReads = new Map(this.#sharedReads).set(connectionId, { connection, ...lists });
        const account = accountOf(connection);
        if (account) this.#backends.cache.save(account, SHARED_PART, lists satisfies SavedSharedRead);
        this.#applySharedReadResult(flattenSharedReads(this.#backends, this.#sharedReads));
    }

    /** An account that keeps no order yet takes the one of this device, when it has several of its Spaces: the person arranged them here before accounts kept an order. */
    #offerSpaceOrder(reads: ReadonlyMap<string, SharedConnectionRead>): void {
        if (this.phase !== 'ready') return;
        for (const { connection, rawSpaces } of reads.values()) {
            const { backendId } = connection;
            if (!backendId || this.#spaceOrderOffered.has(backendId)) continue;
            if (rawSpaces.some(space => space.position !== undefined)) continue;
            const mine = this.inSpaceOrder(this.projects).filter(project => !project.personal);
            const spaceIds = this.#spacesByAccount(mine.map(project => project.id)).get(backendId) ?? [];
            if (spaceIds.length < 2) continue;
            this.#spaceOrderOffered.add(backendId);
            void this.#sendSpaceOrder(connection.id, { spaceIds, onlyIfUnset: true }).then(
                () => this.refreshSharedSpaces(true),
                error => {
                    // An older backend is asked again when the app starts next, one that was out of reach at the next read.
                    if (!(error instanceof BackendRequestError && error.status === 404))
                        this.#spaceOrderOffered.delete(backendId);
                }
            );
        }
    }

    /** The Spaces the window lists: without those hidden on this device, except the one that is open. */
    get shownProjects(): Project[] {
        const shown = this.navigationProjects.filter(
            project => project.id === this.selectedProjectId || !this.isSpaceHidden(project)
        );
        return shown.length > 0 ? shown : this.navigationProjects;
    }

    isSpaceHidden(project: Pick<Project, 'id' | 'personal'>): boolean {
        return !project.personal && this.#spaceKeysOf(project.id).some(key => this.#hiddenSpaces.has(key));
    }

    /** Keeps the Space out of the lists on this device, or puts it back. Leaves a Space that is open for another one. */
    setSpaceHidden(project: Pick<Project, 'id' | 'personal'>, hidden: boolean): void {
        if (project.personal) return;
        this.#readHiddenSpaces();
        for (const key of this.#spaceKeysOf(project.id)) {
            if (hidden) this.#hiddenSpaces.add(key);
            else this.#hiddenSpaces.delete(key);
        }
        writeStored(this.#storage, HIDDEN_SPACES_KEY, [...this.#hiddenSpaces]);
        if (!hidden || this.selectedProjectId !== project.id) return;
        const next =
            this.navigationProjects.find(other => other.id !== project.id && !this.isSpaceHidden(other)) ??
            this.projects.find(other => other.personal);
        if (next) this.selectProject(next.id);
    }

    /** Another window may have hidden a Space since this one started. */
    #readHiddenSpaces(): void {
        const stored = readStored(this.#storage, HIDDEN_SPACES_KEY);
        if (Array.isArray(stored)) this.#hiddenSpaces.replace(stored.filter(key => typeof key === 'string'));
    }

    /** A Space hidden before it had a folder here is hidden under its project too, which is what is left once the Space is deleted. */
    #keepHidden(): void {
        for (const { projectId } of this.#backends?.worker.links ?? []) {
            if (this.#hiddenSpaces.has(projectId)) continue;
            const project = this.projects.find(({ id }) => id === projectId);
            if (project && this.isSpaceHidden(project)) this.setSpaceHidden(project, true);
        }
    }

    /** A Space is hidden and placed under its project here and under its ID in the account: that holds when it gets a folder here, and when it is deleted there. */
    #spaceKeysOf(projectId: ProjectId): string[] {
        const space = this.spaceForUiProject(projectId);
        return [projectId, ...(space ? [JSON.stringify([space.backendId, space.spaceId])] : [])];
    }

    #deviceHiddenKeys(daemonId: string): string[] {
        if (!daemonId || daemonId === this.daemons.primaryId) {
            return toKeyList([LOCAL_DAEMON_ID, this.daemons.primaryId]);
        }
        return toKeyList(this.deviceOrderKeys({ daemonId }));
    }

    isFolderHidden(
        projectId: ProjectId,
        daemonId: string,
        folderKeys: string | readonly (string | undefined)[]
    ): boolean {
        return this.#hiddenFolders.isHidden(
            this.#spaceKeysOf(projectId),
            this.#deviceHiddenKeys(daemonId),
            toKeyList(folderKeys)
        );
    }

    setFolderHidden(
        projectId: ProjectId,
        daemonId: string,
        folderKeys: string | readonly (string | undefined)[],
        hidden: boolean
    ): void {
        this.#hiddenFolders.setHidden(
            this.#spaceKeysOf(projectId),
            this.#deviceHiddenKeys(daemonId),
            toKeyList(folderKeys),
            hidden
        );
    }

    setWorktreeStart(value: WorktreeStart, expectedRevision?: number): void {
        this.primarySession?.setWorktreeStart(value, expectedRevision);
    }

    setAutopilotProfiles(value: Partial<AutopilotLevelProfiles>, expectedRevision?: number): void {
        this.primarySession?.setAutopilotProfiles(value, expectedRevision);
    }

    async saveAutopilotProfiles(
        profiles: Partial<AutopilotLevelProfiles>,
        { silent = false }: { silent?: boolean } = {}
    ): Promise<boolean> {
        const plain = toJS(profiles);
        const previous = this.autopilotProfiles;
        this.setAutopilotProfiles(plain);
        const result = await this.#commandOn(
            this.transport,
            { type: 'settings.setAutopilotProfiles', profiles: plain },
            LOCAL_DAEMON_ID
        );
        if (result.ok) {
            const saved = (result.data as { profiles?: Partial<AutopilotLevelProfiles> } | undefined)?.profiles;
            if (saved) this.setAutopilotProfiles(saved);
            return true;
        }
        this.setAutopilotProfiles(previous);
        if (!silent) toast.error({ message: displayError(result.error) });
        return false;
    }

    /** Effective Autopilot profiles for a space: per-space overrides layered over global profiles. */
    profilesForProject(projectId?: ProjectId): Partial<AutopilotLevelProfiles> {
        const project = projectId ? this.projectById(projectId) : undefined;
        return resolveSpaceAutopilotProfiles(this.autopilotProfiles, project?.settings.autopilotProfiles);
    }

    #applyUpdatedProject(updated: Project): void {
        runInAction(() => {
            if (this.projects.some(candidate => candidate.id === updated.id)) {
                this.projects = sortProjects(
                    this.projects.map(candidate => (candidate.id === updated.id ? updated : candidate))
                );
            }
            for (const peer of this.enrolled.values()) {
                if (peer.projects.some(candidate => candidate.id === updated.id)) {
                    peer.projects = sortProjects(
                        peer.projects.map(candidate => (candidate.id === updated.id ? updated : candidate))
                    );
                }
            }
            const loaded = this.projectState(updated.id);
            if (loaded) loaded.project = updated;
        });
    }

    async saveSpaceAutopilotProfiles(
        projectId: ProjectId,
        profiles: Partial<AutopilotLevelProfiles>
    ): Promise<boolean> {
        const project = this.projectById(projectId);
        const previous = project?.settings.autopilotProfiles;
        const plain = toJS(profiles);
        const clean = Object.keys(plain).length > 0 ? plain : null;
        if (project) {
            const nextSettings = clean
                ? { ...project.settings, autopilotProfiles: clean }
                : (() => {
                      const { autopilotProfiles: _, ...rest } = project.settings;
                      return rest;
                  })();
            this.#applyUpdatedProject({ ...project, settings: nextSettings });
        }
        const result = await this.command({
            type: 'project.update',
            projectId,
            settings: { autopilotProfiles: clean },
        });
        if (result.ok) {
            const updated = (result.data as { project?: Project } | undefined)?.project;
            if (updated) this.#applyUpdatedProject(updated);
            return true;
        }
        if (project) {
            const restoredSettings = previous
                ? { ...project.settings, autopilotProfiles: previous }
                : (() => {
                      const { autopilotProfiles: _, ...rest } = project.settings;
                      return rest;
                  })();
            this.#applyUpdatedProject({ ...project, settings: restoredSettings });
        }
        toast.error({ message: displayError(result.error) });
        return false;
    }

    async applyAutopilotProfileToAll(level: AutopilotLevel, preferences: AutopilotPreferences): Promise<boolean> {
        const plainPrefs = toJS(preferences);
        const nextGlobal: Partial<AutopilotLevelProfiles> = {
            ...toJS(this.autopilotProfiles),
            [level]: plainPrefs,
        };
        const globalOk = await this.saveAutopilotProfiles(nextGlobal);
        if (!globalOk) return false;

        const targets = new Map<ProjectId, Project>();
        for (const project of this.projects) targets.set(project.id, project);
        for (const peer of this.enrolled.values()) {
            for (const project of peer.projects) {
                if (!targets.has(project.id)) targets.set(project.id, project);
            }
        }

        const spaceResults = await Promise.all(
            [...targets.values()].map(project =>
                this.saveSpaceAutopilotProfiles(project.id, {
                    ...toJS(project.settings.autopilotProfiles),
                    [level]: plainPrefs,
                })
            )
        );

        return globalOk && spaceResults.every(Boolean);
    }

    sharedProject(choice: SharedSpace): Project {
        const key = keyOf(choice);
        const personal = Boolean(choice.space.personal);
        const cached = this.#sharedProjects.get(key);
        // One Project per Space while its name stays: a poll that changes nothing keeps the identities the screens hold.
        if (cached && cached.name === choice.space.name && Boolean(cached.personal) === personal) return cached;
        const project: Project = {
            id: key,
            name: choice.space.name,
            ...(personal && { personal: true }),
            folders: [],
            taskPrefix: '',
            settings: {},
            createdAt: 0,
            position: 0,
        };
        this.#sharedProjects.set(key, project);
        return project;
    }

    refreshSharedSpaces(replace = false): Promise<void> {
        const backends = this.#backends;
        if (!backends) return Promise.resolve();
        if (this.#sharedReading) {
            if (replace) this.#sharedReadQueued = true;
            return this.#sharedReading;
        }
        // Connections that are gone (signed out, removed, another user) lose their Spaces at once; unreachable ones keep their last read.
        const retained = retainSharedReads(backends, this.#sharedReads);
        if (retained.size !== this.#sharedReads.size) {
            this.#sharedReads = retained;
            this.#sharedRead++;
            this.#applySharedReadResult(flattenSharedReads(backends, retained));
        }
        if (backends.connected.length === 0) {
            if (retained.size === 0 && this.#hasSharedData()) {
                this.#applySharedReadResult(flattenSharedReads(backends, retained));
            }
            return Promise.resolve();
        }
        const read = ++this.#sharedRead;
        const pending = readSharedSpaces(backends, retained)
            .then(({ reads, spaces, allSpaces, organizations, pendingInvitations, invitationConnections }) => {
                if (read === this.#sharedRead && !this.disposed) {
                    this.#sharedReads = reads;
                    for (const [id, { connection, ...lists }] of reads) {
                        const account = accountOf(connection);
                        const { connection: _, ...before } = retained.get(id) ?? {};

                        if (account && !sameJson(before, lists))
                            backends.cache.save(account, SHARED_PART, lists satisfies SavedSharedRead);
                    }
                    runInAction(() =>
                        this.#applySharedReadResult({
                            spaces,
                            allSpaces,
                            organizations,
                            pendingInvitations,
                            invitationConnections,
                        })
                    );
                    this.#keepHidden();
                    this.#checkMissingSpaces(reads);
                    this.#offerSpaceOrder(reads);
                    if (!this.primarySession) this.retryOfflineEnrolledDaemons(false);
                }
            })
            .finally(() => {
                if (this.#sharedReading === pending) {
                    this.#sharedReading = undefined;
                    if (this.#sharedReadQueued && !this.disposed) {
                        this.#sharedReadQueued = false;
                        void this.refreshSharedSpaces();
                    }
                }
            });
        this.#sharedReading = pending;
        return pending;
    }

    /** A Space linked here that its account no longer lists was deleted, or is out of reach: this computer finds out which, once for each set of them. */
    #checkMissingSpaces(reads: ReadonlyMap<string, SharedConnectionRead>): void {
        const missing = (this.#backends?.worker.links ?? [])
            .filter(link =>
                [...reads.values()].some(
                    ({ connection, rawSpaces }) =>
                        connection.backendId === link.backendId && !rawSpaces.some(space => space.id === link.spaceId)
                )
            )
            .map(link => `${link.backendId}:${link.spaceId}`)
            .sort()
            .join();
        if (missing === this.#missingSpaces) return;
        this.#missingSpaces = missing;
        if (missing) void this.#backends?.verifyLinks();
    }

    /** Debounces every automatic directory and shared-Space trigger into one read at a time. */
    scheduleSharedRefresh({ directory = false }: { directory?: boolean } = {}): void {
        if (this.disposed || !this.#backends) return;
        this.#refreshNeedShared = true;
        this.#refreshNeedDirectory ||= directory;
        if (this.#refreshTimer || this.#refreshInFlight) return;
        this.#refreshTimer = setTimeout(() => {
            this.#refreshTimer = undefined;
            void this.#runSharedRefresh();
        }, 100);
    }

    async #runSharedRefresh(): Promise<void> {
        const backends = this.#backends;
        if (!backends || this.disposed || this.#refreshInFlight) return;
        const directory = this.#refreshNeedDirectory;
        this.#refreshNeedDirectory = false;
        this.#refreshNeedShared = false;
        const work = (async () => {
            if (directory) {
                await backends.refresh();
                if (this.cloudOnly) this.retryOfflineEnrolledDaemons(false);
            }
            await this.refreshSharedSpaces();
        })().finally(() => {
            if (this.#refreshInFlight === work) this.#refreshInFlight = undefined;
            if ((this.#refreshNeedShared || this.#refreshNeedDirectory) && !this.disposed) {
                this.scheduleSharedRefresh({ directory: this.#refreshNeedDirectory });
            }
        });
        this.#refreshInFlight = work;
        await work;
    }

    /** Starts the single automatic refresh clock for a window. */
    startSharedRefresh(): () => void {
        const backends = this.#backends;
        if (backends?.transport && backends.workerStatus === 'loading') void backends.refreshWorker();
        const stopSaved = this.#showSavedSpaces();
        const stopWorkerLinks = backends
            ? reaction(
                  () => [
                      backends.workerStatus,
                      backends.worker.links.map(link => `${link.projectId}:${link.backendId}:${link.spaceId}`),
                  ],
                  () => {
                      if (this.#sharedReads.size === 0) return;
                      runInAction(() => this.#applySharedReadResult(flattenSharedReads(backends, this.#sharedReads)));
                  },
                  { equals: sameStructure }
              )
            : () => undefined;
        const stopConnections = reaction(
            () =>
                this.#backends?.connected.map(c => [
                    c.id,
                    c.backendId,
                    c.user?.id,
                    this.#backends?.directories.get(c.id)?.cached === undefined &&
                        this.#backends?.directories.has(c.id),
                ]),
            connections => {
                if (connections?.some(connection => !connection[3])) this.scheduleSharedRefresh({ directory: true });
            },
            { fireImmediately: true, equals: sameStructure }
        );
        const refresh = () => {
            if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
            if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
            this.scheduleSharedRefresh({ directory: true });
        };
        const timer = setInterval(refresh, 15_000);
        if (typeof window !== 'undefined') window.addEventListener('focus', refresh);
        return () => {
            stopSaved();
            stopWorkerLinks();
            stopConnections();
            clearInterval(timer);
            if (typeof window !== 'undefined') window.removeEventListener('focus', refresh);
            clearTimeout(this.#refreshTimer);
            this.#refreshTimer = undefined;
        };
    }

    #waitingForWorkerLinks(): boolean {
        return !this.cloudOnly && Boolean(this.#backends?.transport) && this.#backends?.workerStatus === 'loading';
    }

    #applySharedReadResult(result: SharedSpacesResult): void {
        // Until the local daemon reports its Space links, a cached or fetched list cannot tell which Spaces already have a local folder.
        this.#applySharedSpaces(this.#waitingForWorkerLinks() ? { ...result, spaces: [] } : result);
    }

    /** Lists the Spaces and organizations read last for every account the window has not read yet: a backend that is away shows them all the same. */
    #showSavedSpaces(): () => void {
        const backends = this.#backends;

        if (!backends) return () => undefined;

        return reaction(
            () => backends.connections.filter(connection => !sharedConnectionGone(backends, connection)),
            connections => {
                for (const connection of connections) {
                    const account = accountOf(connection);

                    if (account && !this.#sharedReads.has(connection.id))
                        void backends.cache.read<SavedSharedRead>(account, SHARED_PART).then(saved => {
                            if (
                                !saved ||
                                this.disposed ||
                                this.#sharedReads.has(connection.id) ||
                                sharedConnectionGone(backends, connection)
                            )
                                return;

                            this.#sharedReads = new Map(this.#sharedReads).set(connection.id, { connection, ...saved });
                            runInAction(() =>
                                this.#applySharedReadResult(flattenSharedReads(backends, this.#sharedReads))
                            );
                        });
                }
            },
            { fireImmediately: true, equals: (a, b) => sameJson(a.map(accountOf), b.map(accountOf)) }
        );
    }

    #hasSharedData(): boolean {
        return (
            this.allSharedSpaces.length > 0 ||
            this.allBackendSpaces.size > 0 ||
            this.organizations.length > 0 ||
            this.pendingInvitations.length > 0 ||
            this.activeOrganizationId !== null
        );
    }

    /**
     * Applies a shared-space read. Each part is replaced only when it differs from what is shown (by ids and contents), so a poll that
     * changes nothing re-renders nothing and keeps the organization, the backend-only Space states and the selection where they are.
     */
    #applySharedSpaces({
        spaces,
        allSpaces,
        organizations,
        pendingInvitations,
        invitationConnections,
    }: {
        spaces: SharedSpace[];
        allSpaces: Map<string, BackendSpace>;
        organizations: BackendBrowserOrganization[];
        pendingInvitations: BackendInvitation[];
        invitationConnections?: Map<string, string>;
    }): void {
        const selectedSpace = this.selectedProjectId ? this.spaceForUiProject(this.selectedProjectId) : undefined;
        const selectedShared = this.allSharedSpaces.find(choice => keyOf(choice) === this.selectedProjectId);
        const materialized =
            selectedSpace &&
            selectedShared &&
            this.#backends &&
            !sharedConnectionGone(this.#backends, selectedShared.connection) &&
            this.#backends?.worker.links.find(
                link => link.backendId === selectedSpace.backendId && link.spaceId === selectedSpace.spaceId
            );
        // A link event may beat the local project snapshot. Keep its cloud identity until materialization is visible.
        if (materialized && !this.projects.some(project => project.id === materialized.projectId)) {
            const previous = this.allSharedSpaces.find(
                choice =>
                    choice.connection.backendId === selectedSpace?.backendId &&
                    choice.space.id === selectedSpace.spaceId
            );
            if (
                previous &&
                !spaces.some(choice => keyOf(choice) === keyOf(previous)) &&
                allSpaces.has(`${materialized.backendId}:${materialized.spaceId}`)
            )
                spaces = [...spaces, previous];
        }
        const sorted = [...spaces].sort(
            (a, b) => Number(Boolean(b.space.personal)) - Number(Boolean(a.space.personal))
        );
        const spacesChanged = !sameSharedSpaces(this.allSharedSpaces, sorted);
        if (spacesChanged) {
            this.allSharedSpaces = sorted;
            const kept = new Set(sorted.map(keyOf));
            for (const key of this.#sharedProjects.keys()) {
                if (!kept.has(key)) this.#sharedProjects.delete(key);
            }
        }
        let backendSpacesChanged = false;
        for (const key of [...this.allBackendSpaces.keys()]) {
            if (allSpaces.has(key)) continue;
            this.allBackendSpaces.delete(key);
            backendSpacesChanged = true;
        }
        for (const [key, space] of allSpaces) {
            if (sameJson(this.allBackendSpaces.get(key), space)) continue;
            this.allBackendSpaces.set(key, space);
            backendSpacesChanged = true;
        }
        if (invitationConnections && !sameEntries(invitationConnections, this.invitationConnections)) {
            this.invitationConnections.clear();
            for (const [id, connId] of invitationConnections) this.invitationConnections.set(id, connId);
        }
        const organizationsChanged = !sameJson(this.organizations, organizations);
        if (organizationsChanged) this.organizations = organizations;
        if (!sameJson(this.pendingInvitations, pendingInvitations)) this.pendingInvitations = pendingInvitations;
        if ((spacesChanged || backendSpacesChanged) && this.enrolled.size > 0) this.activity.rehydratePeerReadStates();

        const backendId = this.#backends?.activeRemote?.backendId ?? this.webAuth?.session.backendId;
        if (!organizationsChanged && (organizations.length === 0) === (this.activeOrganizationId === null)) {
            // The organizations did not change: the active one stays.
        } else if (organizations.length === 0) {
            this.activeOrganizationId = null;
        } else if (!this.activeOrganizationId || !organizations.some(org => org.id === this.activeOrganizationId)) {
            const storedOrg =
                backendId !== undefined ? readStored(this.#storage, `${SELECTED_ORG_PREFIX}${backendId}`) : undefined;
            const matched = typeof storedOrg === 'string' ? organizations.find(org => org.id === storedOrg) : undefined;
            this.activeOrganizationId =
                matched?.id ?? organizations.find(org => org.personal)?.id ?? organizations[0]!.id;
        }

        for (const state of spacesChanged ? this.#states.values() : []) {
            if (state.backendOnly && !this.allSharedSpaces.some(choice => keyOf(choice) === state.id)) {
                state.forgetBackendData();
                this.#states.delete(state.id);
                this.ui.forgetProject(state.id);
            }
        }
        if (
            this.cloudOnly &&
            this.#pendingSelection &&
            this.selectedProjectId === this.#pendingSelection.projectId &&
            !this.#states.has(this.#pendingSelection.projectId) &&
            !this.#enrolledUiStates.has(this.#pendingSelection.projectId) &&
            !this.#restoringPendingTokens.has(this.#pendingSelection.daemonId) &&
            !this.isEnrolledDaemonConnecting(this.#pendingSelection.daemonId) &&
            this.sharedSpaces.some(choice => keyOf(choice) === this.#pendingSelection!.projectId)
        ) {
            const pendingStatus = this.daemons.entryOf(this.#pendingSelection.daemonId)?.status;
            if (
                pendingStatus === 'offline' ||
                pendingStatus === 'revoked' ||
                pendingStatus === 'failed' ||
                pendingStatus === 'unavailable'
            ) {
                this.selectProject(this.#pendingSelection.projectId, {
                    instant: true,
                    daemonId: this.#pendingSelection.daemonId,
                });
                return;
            }
        }
        if (this.selectedProjectId && !this.navigationProjects.some(project => project.id === this.selectedProjectId)) {
            if (this.#pendingSelection?.projectId === this.selectedProjectId) return;
            if (materialized) {
                if (!this.projects.some(project => project.id === materialized.projectId)) return;
                this.selectProject(materialized.projectId, { instant: true });
                return;
            }
            this.selectedProjectId = null;
            const first = this.shownProjects[0];
            if (first) this.selectProject(first.id, { instant: true });
        } else if (
            this.phase === 'ready' &&
            !this.selectedProjectId &&
            !this.#pendingSelection &&
            this.projects.length === 0 &&
            this.sharedSpaces[0]
        ) {
            const stored = readSelectedProject(this.#storage);
            const restored = stored && this.sharedSpaces.find(choice => keyOf(choice) === stored.projectId);
            const shown = this.sharedSpaces.find(choice => !this.isSpaceHidden(this.sharedProject(choice)));
            this.selectProject(keyOf(restored ?? shown ?? this.sharedSpaces[0]), { instant: true });
        }
    }

    setActiveOrganization(organizationId: string | null): void {
        if (organizationId && !this.organizations.some(org => org.id === organizationId)) return;
        this.activeOrganizationId = organizationId;
        const backendId = this.#backends?.activeRemote?.backendId ?? this.webAuth?.session.backendId;
        if (backendId && organizationId) {
            writeStored(this.#storage, `${SELECTED_ORG_PREFIX}${backendId}`, organizationId);
        }
        if (this.ui.settingsOpen) this.ui.setSettingsOrganization(organizationId, true);
        if (
            !this.selectedProjectId ||
            !this.navigationProjects.some(project => project.id === this.selectedProjectId)
        ) {
            this.selectedProjectId = null;
            this.#pendingSelection = null;
            const first = this.shownProjects[0];
            if (first) this.selectProject(first.id, { instant: true });
        }
    }

    /** Records directory Spaces so their uploaded icons resolve cleanly in Settings. */
    recordDirectorySpaces(backendId: string, spaces: readonly BackendSpace[]): void {
        if (!backendId) return;
        for (const space of spaces) {
            this.allBackendSpaces.set(`${backendId}:${space.id}`, space);
        }
    }

    #webAuthForInvitation(invitationId: string): WebAuthBridge | undefined {
        const connId = this.invitationConnections.get(invitationId);
        if (connId && this.#backends) {
            const conn = this.#backends.connectionOf(connId);
            if (conn && isConnected(conn) && conn.backendId && conn.user?.id) {
                if (this.webAuth && this.webAuth.session.backendId === conn.backendId) return this.webAuth;
                return createCloudWebAuth(this.#backends, conn);
            }
        }
        return this.webAuth;
    }

    async acceptInvitation(invitation: BackendInvitation): Promise<void> {
        const auth = this.#webAuthForInvitation(invitation.id);
        if (!auth) throw new Error('Cloud connection is required');
        await auth.request('invitations/accept', { id: invitation.id });
        runInAction(() => {
            this.pendingInvitations = this.pendingInvitations.filter(item => item.id !== invitation.id);
            this.invitationConnections.delete(invitation.id);
        });
        await this.#backends?.refresh().catch(() => undefined);
        await this.refreshSharedSpaces(true).catch(() => undefined);
        if (this.organizations.some(org => org.id === invitation.teamId)) {
            this.setActiveOrganization(invitation.teamId);
        }
    }

    async declineInvitation(invitation: BackendInvitation): Promise<void> {
        const auth = this.#webAuthForInvitation(invitation.id);
        if (!auth) throw new Error('Cloud connection is required');
        await auth.request('invitations/decline', { id: invitation.id });
        runInAction(() => {
            this.pendingInvitations = this.pendingInvitations.filter(item => item.id !== invitation.id);
            this.invitationConnections.delete(invitation.id);
        });
    }
    selectedProjectId: ProjectId | null = null;
    get syncStatus(): SyncStatus {
        return this.primarySession?.syncStatus ?? 'connected';
    }
    set syncStatus(value: SyncStatus) {
        if (this.primarySession) this.primarySession.syncStatus = value;
    }
    /** True once the feed has been down for `BANNER_DELAY_MS`. */
    bannerVisible = false;
    communication: CommunicationStatus = { requests: [], unavailableWatches: 0 };
    communicationRecovered = false;
    /** Counts `skills.changed` events; the Skills settings refetch the catalog when it changes. */
    skillsRevision = 0;
    /** Counts `mcp.changed` events; the MCP settings refetch the catalog when it changes. */
    mcpRevision = 0;
    /** The agents the daemon knows, with who is signed in to each, their usage and settings. Loaded at start, and again on every `agents.changed`. */
    private webAgents: AgentInfo[] = [];
    get agents(): AgentInfo[] {
        return this.primarySession?.agents ?? this.webAgents;
    }
    set agents(value: AgentInfo[]) {
        if (this.primarySession) this.primarySession.agents = value;
        else this.webAgents = value;
    }
    /** `loading` until the first answer; `failed` when the last fetch failed (`agents` then keeps what was known). */
    private webAgentsStatus: 'loading' | 'ready' | 'failed' = 'loading';
    private webAgentsErrorData: unknown = '';
    get agentsStatus(): 'loading' | 'ready' | 'failed' {
        return this.primarySession?.agentsStatus ?? this.webAgentsStatus;
    }
    set agentsStatus(value: 'loading' | 'ready' | 'failed') {
        if (this.primarySession) this.primarySession.agentsStatus = value;
        else this.webAgentsStatus = value;
    }
    get agentsErrorData(): unknown {
        return this.primarySession?.agentsError ?? this.webAgentsErrorData;
    }
    set agentsErrorData(value: unknown) {
        if (this.primarySession) this.primarySession.agentsError = displayError(value);
        else this.webAgentsErrorData = value;
    }
    get agentsError(): string {
        return displayError(this.agentsErrorData);
    }
    set agentsError(value: unknown) {
        this.agentsErrorData = value;
    }
    readonly ui: UiStore;
    readonly activity: ActivityStore;
    readonly daemons: DaemonRegistry;
    readonly primarySession?: DaemonSession;
    readonly enrolled = observable.map<string, EnrolledDaemonSession>({}, { deep: false });
    readonly #emptyStreams: StreamStore;
    get streams(): StreamStore {
        return this.primarySession?.streams ?? this.#emptyStreams;
    }
    /** The models each agent offers on the primary daemon, read when a model picker first asks. */
    readonly #emptyModels: ModelsStore;
    get models(): ModelsStore {
        return this.primarySession?.models ?? this.#emptyModels;
    }
    /** The pictures the projects show in place of the folder icon. */
    readonly projectIcons: ProjectIconsStore;
    /** `git` and `gh` on the machine the daemon runs on, and the sign-in to GitHub, for Settings > Source control. Read when the page first asks. */
    readonly #emptyGithub: GitHubStore;
    get github(): GitHubStore {
        return this.primarySession?.github ?? this.#emptyGithub;
    }
    /** What Settings > Source control > GitLab shows: `glab`, the GitLab hosts and the sign-ins (`GET /v1/gitlab`). */
    readonly #emptyGitlab: GitLabStore;
    get gitlab(): GitLabStore {
        return this.primarySession?.gitlab ?? this.#emptyGitlab;
    }
    /** The daemon's browser settings, with the switch that turns the built-in browser off. The one reader of them: a second one would fence the first one's writes. */
    readonly browserSettings: BrowserSettingsStore;
    /** Agent memory on the daemon: the switch, and the home of the user's personal notes that the window keeps it told of. */
    readonly memory: MemorySettingsStore;
    /** Back and forward through what the window showed. */
    readonly history: NavHistory;
    readonly #states: ObservableMap<ProjectId, ProjectState>;
    readonly #enrolledUiStates = observable.map<ProjectId, ProjectState>({}, { deep: false });
    readonly #chatDaemons = new Map<string, string>();
    readonly #runDaemons = new Map<string, string>();
    readonly #workspaceDaemons = new Map<string, string>();
    readonly #projectDaemons = new Map<string, string>();
    readonly #enrolledConnecting = new Map<string, Promise<EnrolledDaemonSession>>();
    readonly #openingEnrolledTokens = observable.map<string, symbol>({}, { deep: false });
    readonly #restoringPendingTokens = observable.map<string, symbol>({}, { deep: false });
    readonly #enrolledEnsuring = new Map<string, Promise<EnsuredSpace>>();
    readonly #peerResyncSeq = new Map<string, number>();
    /** The resync running for each device, joined by any other reason to resync it while it runs. */
    readonly #peerResyncing = new Map<string, { peer: EnrolledDaemonSession; seq: number; promise: Promise<void> }>();
    /** A short workspace outage can resume its feed while all cached state is still intact. */
    readonly #peerResumeCursors = new Map<string, number>();
    /** The resumed feeds the device has not answered yet; `done` when its last state is shown again, or cannot be. */
    readonly #peerResuming = new Map<string, { done: Promise<void>; finish: () => void }>();
    readonly #enrolledRetryAt = new Map<string, number>();
    #wakeTimer: ReturnType<typeof setTimeout> | undefined;
    #wakeQueued: 'probe' | 'full' | undefined;
    #forcedRetryAt = Number.NEGATIVE_INFINITY;
    readonly #syncedSpaceFolders = new Map<string, string>();
    readonly #attachingSpaceFolders = new Map<string, number>();
    readonly #placingSpaceFolders = new Map<string, Promise<WorkerSpaceFolderPlaceResult>>();
    readonly #syncedSpaceIcons = new Set<string>();
    readonly #pendingReadUpdates = new Map<string, Record<string, string>>();
    readonly #draftSyncProjects = new Set<string>();
    readonly #uiOrderSync = new Map<string, ProjectUiOrderSyncEntry>();
    readonly #uiOrderPushScheduled = new Set<ProjectId>();
    readonly #pendingSpaceEnsure = new Map<
        string,
        Map<
            string,
            {
                connectionId: string;
                machineId: string;
                backendId?: string;
                spaceId: string;
                folderIds?: readonly string[];
            }
        >
    >();
    readonly #transportStreams = new WeakMap<Transport, StreamStore>();
    readonly #transportModels = new WeakMap<Transport, ModelsStore>();
    readonly #transportGithub = new WeakMap<Transport, GitHubStore>();
    readonly #transportGitlab = new WeakMap<Transport, GitLabStore>();
    #pendingSelection: SelectedProjectRecord | null = null;
    readonly #storage: KeyValueStorage | undefined;
    readonly #notify: ((notice: Notice) => void) | undefined;
    readonly #activityEvent: ((event: ClowdyEvent, root: RootStore, daemonId?: string) => void) | undefined;
    #unsubscribe: (() => void) | undefined;
    #bannerTimer: ReturnType<typeof setTimeout> | undefined;
    #communicationTimer: ReturnType<typeof setTimeout> | undefined;
    #unsubscribeCommunication: (() => void) | undefined;
    #resyncTimer: ReturnType<typeof setTimeout> | undefined;
    #resyncSeq = 0;
    /** The feed answered `connected` since it was last followed or lost. */
    #feedLive = false;
    #lastFeedStatus: FeedStatus | undefined;
    #feedRecoveryTimer: ReturnType<typeof setTimeout> | undefined;
    #resyncFailing = false;
    /** When the resync under way started; undefined while none runs (one waiting for `RESYNC_RETRY_MS` does not count). */
    #resyncStartedAt: number | undefined;
    #activityRetryTimer: ReturnType<typeof setTimeout> | undefined;
    #activityRefreshId = 0;
    #activityRefreshing = false;
    #activityQueue: ClowdyEvent[] | undefined;
    #activityTargetCursor: number | undefined;
    #feedCursor = 0;
    disposed = false;
    readonly cloudOnly: boolean;
    readonly #explicitWebAuth: WebAuthBridge | undefined;
    #desktopCloudAuth: { key: string; bridge: WebAuthBridge } | undefined;
    readonly #disposeCallbacks = new Set<() => void>();
    readonly #backends: Backends | undefined;
    readonly #hasEnrolledFactory: boolean;
    #spaceSwitch: ((apply: () => void) => void) | undefined;

    constructor(
        readonly transport: Transport = createUnavailableTransport('No local daemon is running in the browser', false),
        {
            storage = browserStorage(),
            notify,
            initialUi,
            activityEvent,
            backends,
            primaryDaemonId,
            ensureWorkspace,
            wrapEnrolledTransport,
            createEnrolledTransport,
            remoteDevicesPaused = false,
            cloudOnly = false,
            webAuth,
        }: RootStoreOptions = {}
    ) {
        this.cloudOnly = cloudOnly;
        this.remoteDevicesPaused = !cloudOnly && remoteDevicesPaused;
        this.#explicitWebAuth = webAuth;
        this.#backends = backends;
        this.#hasEnrolledFactory = Boolean(createEnrolledTransport);
        this.#storage = storage;
        this.#readHiddenSpaces();
        this.#hiddenFolders = new HiddenFoldersStore(storage);
        this.#spaceOrder = new DeviceOrder(storage, SPACE_ORDER_KEY);
        this.#notify = notify;
        this.#activityEvent = activityEvent;
        this.daemons = new DaemonRegistry(transport, {
            primaryId: primaryDaemonId,
            registerPrimary: !cloudOnly,
            ensureWorkspace,
            wrapTransport: wrapEnrolledTransport,
            createEnrolledTransport,
        });
        this.primarySession = cloudOnly
            ? undefined
            : new DaemonSession(
                  this.daemons.primaryId,
                  'local',
                  transport,
                  transport,
                  undefined,
                  undefined,
                  undefined,
                  this.#storage
              );
        if (this.primarySession) this.daemons.registerSession(this.primarySession);
        this.#states = this.primarySession?.states ?? observable.map<ProjectId, ProjectState>({}, { deep: false });
        this.#emptyStreams = new StreamStore(transport);
        this.#emptyModels = new ModelsStore(transport, { storage: this.#storage, scopeKey: this.daemons.primaryId });
        this.#emptyGithub = new GitHubStore(transport);
        this.#emptyGitlab = new GitLabStore(transport);
        this.daemons.setEnrolledPaused(this.remoteDevicesPaused);
        this.browserSettings = new BrowserSettingsStore(transport, storage, { forcedDisabled: this.cloudOnly });
        this.memory = new MemorySettingsStore(backends);
        this.ui = new UiStore(
            storage,
            initialUi,
            projectId => this.projectState(projectId)?.tasks,
            () => this.browserSettings.enabled,
            {
                placeKey: (projectId, ui) => {
                    const project = this.activePlaceBinding(projectId)?.state ?? this.projectState(projectId);
                    return project && project.project.folders.length > 0 ? placeKey(panelPlace(project, ui)) : null;
                },
                chatKey: (projectId, ui) =>
                    resolveChatPanelKey(this.activePlaceBinding(projectId)?.state ?? this.projectState(projectId), ui),
            },
            payload => this.#pushMarkChatRead(payload),
            {
                resolveTarget: (uiProjectId, draftDaemonId) =>
                    this.#resolveNewChatDraftTarget(uiProjectId, draftDaemonId),
                onSynced: (daemonId, draft) => {
                    this.activity.recordRemoteNewChatDraft(
                        daemonId === this.daemons.primaryId ? undefined : daemonId,
                        draft
                    );
                },
                onDeleted: (_daemonId, _projectId, draftId) => {
                    this.activity.clearRemoteNewChatDraft(draftId);
                },
            },
            uiProjectId => this.#scheduleUiOrderPush(uiProjectId)
        );
        this.activity = new ActivityStore({
            projects: () => this.navigationProjects,
            projectUi: projectId => this.projectUi(projectId),
            projectState: projectId => this.projectState(projectId),
            uiProjectId: projectId => this.uiProjectIdFor(projectId),
            connected: () => this.syncStatus === 'connected',
            peerConnected: () =>
                [...this.enrolled.values()].some(
                    peer => peer.phase === 'ready' && this.daemons.entryOf(peer.daemonId)?.status === 'connected'
                ),
            isRemovedDevice: daemonId => this.isRemovedDevice(daemonId),
            isLocalDaemon: daemonId => {
                if (!this.primarySession) return false;
                if (daemonId && daemonId !== this.daemons.primaryId) return false;
                return this.primarySession.transport.capabilities?.localFilesystem ?? this.transport.isLocal !== false;
            },
            syncReadState: (daemonId, projectId, update) => {
                void this.#syncChatReadUpdate(daemonId ?? this.daemons.primaryId, projectId, update, {
                    markMigrated: true,
                    ...(update.seen && { pendingSeen: update.seen }),
                });
            },
            flushPendingReadState: (daemonId, projectId, remote, chatIds) => {
                this.#flushPendingReadUpdates(daemonId ?? this.daemons.primaryId, projectId, remote, chatIds);
            },
            open: (projectId, chatId, runId) => {
                const uiProjectId = this.uiProjectIdFor(projectId);
                this.selectProject(uiProjectId, {
                    after: () => {
                        this.ui.closeSettings();
                        const ui = this.ui.forProject(uiProjectId);
                        const resolveState = (): ProjectState | undefined => {
                            const entryProjectId =
                                this.activity.chats.get(chatId)?.projectId ??
                                (runId ? this.activity.runs.get(runId)?.projectId : undefined);
                            if (entryProjectId) {
                                const entryState = this.projectState(entryProjectId);
                                if (entryState && !entryState.backendOnly) return entryState;
                            }
                            const direct = this.projectState(projectId);
                            if (direct && !direct.backendOnly) return direct;
                            const bindings = this.projectBindings(uiProjectId);
                            return (
                                bindings.find(binding => binding.state?.chats.has(chatId))?.state ??
                                bindings.find(binding => binding.state?.status === 'loading')?.state ??
                                bindings.find(binding => binding.state)?.state ??
                                direct ??
                                this.projectState(uiProjectId)
                            );
                        };
                        const state = resolveState();
                        let navigationVersion = ++ui.navigationVersion;
                        const panelVersion = ui.sidePanelPlaceVersion;
                        const side = sideChatsOf(uiProjectId);
                        const sideSelection = side.selected;
                        const reveal = () => {
                            if (
                                this.selectedProjectId !== uiProjectId ||
                                ui.navigationVersion !== navigationVersion ||
                                ui.sidePanelPlaceVersion !== panelVersion ||
                                side.selected !== sideSelection
                            )
                                return;
                            const chat = resolveState()?.chats.get(chatId);
                            if (!chat || chat.archivedAt !== undefined) return;
                            if (chat.sideChat) {
                                const side = sideChatsOf(uiProjectId);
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
        this.projectIcons = new ProjectIconsStore(
            projectId => this.transportFor({ projectId }),
            projectId => this.#externalProjectIcon(projectId)
        );
        makeAutoObservable<RootStore, 'transport' | 'webProjects' | 'webAgents'>(this, {
            transport: false,
            ui: false,
            activity: false,
            daemons: false,
            primarySession: false,
            projectIcons: false,
            browserSettings: false,
            memory: false,
            history: false,
            webProjects: observableRef,
            webAgents: observableRef,
        });
        this.#disposeCallbacks.add(
            composerDraftSync.registerAdapter({
                resolveTarget: chatId => {
                    if (this.disposed) return undefined;
                    const daemonProjectId = this.#daemonProjectIdForChat(chatId, '');
                    if (!daemonProjectId) return undefined;
                    const daemonId = this.resolveDaemonId({ projectId: daemonProjectId, chatId });
                    if (!this.#isDraftSyncSupported(daemonId, daemonProjectId)) return undefined;
                    return {
                        daemonId,
                        projectId: daemonProjectId,
                        transport: this.daemons.transportOf(daemonId),
                    };
                },
                onLocalDraftSynced: draft => {
                    const daemonId = this.resolveDaemonId({ projectId: draft.projectId, chatId: draft.chatId });
                    this.activity.recordRemoteComposerDraft(
                        daemonId === this.daemons.primaryId ? undefined : daemonId,
                        draft
                    );
                },
                onLocalDraftDeleted: (_daemonId, _projectId, _chatId, key) => {
                    this.activity.clearRemoteComposerDraft(key);
                },
            })
        );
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
        // Hydrate the active Space's deferred backend task board (and active peer place's source when hosting chats) once Tasks is open or the open chat stream settles.
        this.#disposeCallbacks.add(
            reaction(
                () => {
                    const projectId = this.selectedProjectId;
                    if (!projectId) return [] as BackendTaskSource[];
                    const ui = this.ui.forProject(projectId);
                    const tasksVisible = ui.sidePanelOpen && ui.sidePanelTab === 'tasks';
                    if (!tasksVisible && !this.openChatSettled(projectId)) return [] as BackendTaskSource[];
                    const seen = new Set<BackendTaskSource>();
                    const candidates = [
                        this.selectedProject?.source,
                        this.activePlaceBinding(projectId)?.state?.source,
                    ];
                    const pending: BackendTaskSource[] = [];
                    for (const source of candidates) {
                        if (!source || source.loaded || source.failure !== '' || seen.has(source)) continue;
                        seen.add(source);
                        pending.push(source);
                    }
                    return pending;
                },
                sources => {
                    for (const source of sources) void source.ensureLoaded();
                },
                {
                    fireImmediately: true,
                    equals: (a, b) => a.length === b.length && a.every((source, i) => source === b[i]),
                }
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

    get webAuth(): WebAuthBridge | undefined {
        if (this.#explicitWebAuth) return this.#explicitWebAuth;
        const conn = this.#backends?.activeRemote;
        if (!this.#backends || !conn || !isConnected(conn) || !conn.user || !conn.backendId) return undefined;
        const key = `${conn.id}:${conn.backendId}:${conn.user.id}:${conn.url}`;
        if (this.#desktopCloudAuth?.key === key) return this.#desktopCloudAuth.bridge;
        const bridge = createCloudWebAuth(this.#backends, conn);
        this.#desktopCloudAuth = { key, bridge };
        return bridge;
    }

    /** The selected project, once it has a state (it may still be loading). */
    get selectedProject(): ProjectState | undefined {
        return this.selectedProjectId
            ? (this.#states.get(this.selectedProjectId) ?? this.#enrolledUiStates.get(this.selectedProjectId))
            : undefined;
    }

    /** The window's state of the selected project, `undefined` while none is selected. */
    get selectedProjectUi(): ProjectUi | undefined {
        return this.selectedProjectId ? this.ui.forProject(this.selectedProjectId) : undefined;
    }

    get backendOnlySelected(): boolean {
        return this.selectedProject?.backendOnly ?? false;
    }

    /** True when the selected project is local or backed by a bound online machine with a ready snapshot. */
    get hasActivePlace(): boolean {
        const binding = this.panelPlaceBinding();
        return (
            !this.backendOnlySelected ||
            Boolean(binding?.state && binding.state.status === 'ready' && binding.status === 'connected')
        );
    }

    /** True while an enrolled daemon is opening its tunnel/snapshot or still loading its initial root state. */
    isEnrolledDaemonConnecting(daemonId: string): boolean {
        if (this.#openingEnrolledTokens.has(daemonId)) return true;
        if (this.enrolled.get(daemonId)?.phase === 'loading') return true;
        return this.daemons.entryOf(daemonId)?.status === 'connecting';
    }

    /** True while the active collaboration backend is still loading its machine directory or connecting Space devices. */
    isSpaceDevicesLoading(uiProjectId: ProjectId): boolean {
        if (!this.cloudOnly || !this.#backends) return false;
        if (this.pendingRemoteSelection?.status === 'connecting') return true;
        if (!this.#backends.loaded) return true;
        const space = this.spaceForUiProject(uiProjectId);
        const conn = space ? this.#backends.connectionOfBackend(space.backendId) : this.#backends.activeRemote;
        if (!conn) return false;
        if (conn.status === 'starting') return true;
        if (!isConnected(conn)) return false;
        const dir = this.#backends.directories.get(conn.id);
        if (!dir) return true;
        if (!space) return false;
        const ownMachineId = this.#backends.worker.memberships.find(m => m.backendId === space.backendId)?.machineId;
        for (const machine of dir.machines) {
            if (machine.id === ownMachineId || !machine.online || machine.workspace?.access !== 'owner') {
                continue;
            }
            if (this.isEnrolledDaemonConnecting(enrolledDaemonId(conn.id, machine.id))) return true;
        }
        return false;
    }

    /**
     * True once `projectId`'s active place snapshot is ready and its open chat stream has settled
     * (`'ready'`, `'failed'`, or no open chat run). Covers both Web `cloudOnly` and Desktop local/linked Spaces.
     */
    openChatSettled(projectId: ProjectId | null | undefined = this.selectedProjectId): boolean {
        if (!projectId) return false;
        const state = this.projectState(projectId);
        if (!state) return false;
        const binding = this.activePlaceBinding(projectId);
        if (state.backendOnly && !binding) {
            if (this.isSpaceDevicesLoading(projectId)) return false;
            if (
                this.pendingRemoteSelection?.projectId === projectId &&
                this.pendingRemoteSelection.status === 'connecting'
            )
                return false;
            if (this.spaceMachineChoices(projectId).some(choice => choice.online || choice.status === 'connecting'))
                return false;
            return state.status === 'ready';
        }
        const activeProject = binding ? binding.state : state;
        if (!activeProject || activeProject.status !== 'ready') return false;
        const ui = this.ui.forProject(projectId);
        const chats = visibleChats([...activeProject.chats.values()], ui.chatOrder);
        const { chat, run } = resolveSelection(
            activeProject.chats,
            chats,
            activeProject.runs,
            ui.chatId,
            ui.runId,
            ui.draft,
            !!ui.checkout
        );
        const streamRunId = run?.id ?? chat?.orchestratorRunId;
        if (!streamRunId) return true;
        const streams = this.streamsFor({
            projectId: activeProject.id,
            ...(chat && { chatId: chat.id }),
            ...(binding && { transport: binding.transport }),
        });
        const stream = typeof streams.peek === 'function' ? streams.peek(streamRunId) : streams.of(streamRunId);
        return stream?.status === 'ready' || stream?.status === 'failed';
    }

    /**
     * True once secondary worktree, Git, and side-panel reads can run without competing with the active Space's
     * chat list or open chat messages. On local desktop connections this is always ready as soon as the project is.
     */
    get secondaryDataReady(): boolean {
        if (!this.projectScreenReady || !this.hasActivePlace || !this.selectedProjectId) return false;
        const binding = this.activePlaceBinding(this.selectedProjectId);
        if (!this.cloudOnly && (binding?.isLocal ?? true)) return true;
        return this.openChatSettled(this.selectedProjectId);
    }

    /** A project's own screen can be drawn, with its side panel: the projects are loaded and the selected project has arrived. Settings is a window over it and does not end that. */
    get projectScreenReady(): boolean {
        return this.phase === 'ready' && this.selectedProject?.status === 'ready';
    }

    /** A project's own screen is the one in use: it is ready, and Settings is shut, so the keys of the screen and of its panel act. */
    get showsProjectScreen(): boolean {
        return this.projectScreenReady && !this.ui.settingsOpen;
    }

    /** On web, an enrolled target awaiting approval gets the confirmation screen instead of first-device setup. */
    get needsWebClientConfirmation(): boolean {
        if (!this.cloudOnly || this.phase !== 'ready') return false;
        const backends = this.#backends;
        const connection = backends?.activeRemote;
        if (!connection?.user || !isConnected(connection)) return false;
        const directory = backends?.directories.get(connection.id);
        if (!directory) return false;

        const machines = directory.machines;
        return (
            machines.some(
                machine =>
                    machine.ownerUserId === connection.user?.id &&
                    machine.controllerRequired &&
                    machine.workspace?.access === 'none'
            ) && !machines.some(machine => machine.workspace?.access === 'owner')
        );
    }

    /** Which daemon owns a project/chat/workspace place (`local`, `remote:<id>`, `enrolled:<conn>:<mach>`). */
    resolveDaemonId(target?: PlaceTransportTarget): string {
        if (target?.daemonId) return target.daemonId;
        if (target?.chatId) {
            const remembered = this.#chatDaemons.get(target.chatId);
            if (remembered) return remembered;
            for (const peer of this.enrolled.values()) {
                for (const state of peer.states.values()) {
                    if (state.chats.has(target.chatId)) {
                        this.#chatDaemons.set(target.chatId, peer.daemonId);
                        return peer.daemonId;
                    }
                }
            }
            for (const state of this.#states.values()) {
                if (!state.backendOnly && state.chats.has(target.chatId)) return this.daemons.primaryId;
            }
        }
        if (target?.runId) {
            const remembered = this.#runDaemons.get(target.runId);
            if (remembered) return remembered;
            for (const peer of this.enrolled.values()) {
                for (const state of peer.states.values()) {
                    if (state.runs.has(target.runId)) {
                        this.#runDaemons.set(target.runId, peer.daemonId);
                        return peer.daemonId;
                    }
                }
            }
            for (const state of this.#states.values()) {
                if (!state.backendOnly && state.runs.has(target.runId)) return this.daemons.primaryId;
            }
        }
        if (target?.workspaceId) {
            const remembered = this.#workspaceDaemons.get(target.workspaceId);
            if (remembered) return remembered;
            for (const peer of this.enrolled.values()) {
                for (const state of peer.states.values()) {
                    for (const chat of state.chats.values()) {
                        if (chat.workspace?.id === target.workspaceId) {
                            this.#workspaceDaemons.set(target.workspaceId, peer.daemonId);
                            return peer.daemonId;
                        }
                    }
                }
            }
            for (const state of this.#states.values()) {
                if (state.backendOnly) continue;
                for (const chat of state.chats.values()) {
                    if (chat.workspace?.id === target.workspaceId) return this.daemons.primaryId;
                }
            }
        }
        const projectId =
            target?.projectId ??
            (target?.chatId || target?.runId || target?.workspaceId ? undefined : this.selectedProjectId);
        if (projectId) {
            if (this.#pendingSelection?.projectId === projectId) return this.#pendingSelection.daemonId;
            const projectDaemon = this.#projectDaemons.get(projectId);
            if (projectDaemon) return projectDaemon;
            const state = this.#states.get(projectId);
            const isBackendOnly = projectId.startsWith('[') || state?.backendOnly === true;
            if (
                !isBackendOnly &&
                !this.cloudOnly &&
                (this.projects.some(local => local.id === projectId) || state !== undefined)
            ) {
                return this.daemons.primaryId;
            }
            for (const peer of this.enrolled.values()) {
                if (peer.states.has(projectId) || peer.projects.some(candidate => candidate.id === projectId)) {
                    this.#projectDaemons.set(projectId, peer.daemonId);
                    return peer.daemonId;
                }
            }
            if (this.phase === 'ready' || this.cloudOnly || isBackendOnly) {
                return UNRESOLVED_DAEMON_ID;
            }
            return this.daemons.primaryId;
        }
        if (this.cloudOnly || ((target?.chatId || target?.runId || target?.workspaceId) && this.phase === 'ready')) {
            return UNRESOLVED_DAEMON_ID;
        }
        return this.daemons.primaryId;
    }

    /** Records which daemon owns a newly created chat synchronously before SSE `chat.upserted` arrives. */
    rememberChatDaemon(chatId: ChatId, daemonId: string): void {
        if (chatId && daemonId) this.#chatDaemons.set(chatId, daemonId);
    }

    /** Records which daemon owns an opened/created worktree synchronously. */
    rememberWorkspaceDaemon(workspaceId: WorkspaceId, daemonId: string): void {
        if (workspaceId && daemonId) this.#workspaceDaemons.set(workspaceId, daemonId);
    }

    /** Returns the bound daemon `Transport` for the target place (never falls back to local for non-local/offline/revoked daemons). */
    transportFor(target?: PlaceTransportTarget): Transport {
        return this.daemons.transportOf(this.resolveDaemonId(target));
    }

    /** Returns every project ID known across the primary daemon and connected enrolled peers (for GitHub policy / lookups). */
    allProjectIds(): ProjectId[] {
        const ids = new Set<ProjectId>(this.projects.map(project => project.id));
        for (const peer of this.enrolled.values()) {
            for (const project of peer.projects) ids.add(project.id);
            for (const projectId of peer.states.keys()) ids.add(projectId);
        }
        return [...ids];
    }

    /** Metadata of a project by ID across the primary daemon and enrolled peers (even before its state loads). */
    projectById(projectId: ProjectId): Project | undefined {
        const local = this.projects.find(candidate => candidate.id === projectId);
        if (local) return local;
        const sharedChoice = this.allSharedSpaces.find(choice => keyOf(choice) === projectId);
        if (sharedChoice) return this.sharedProject(sharedChoice);
        const loaded = this.projectState(projectId)?.project;
        if (loaded) return loaded;
        for (const peer of this.enrolled.values()) {
            const remote = peer.projects.find(candidate => candidate.id === projectId);
            if (remote) return remote;
        }
        return undefined;
    }

    /** Resolves one daemon project for settings and actions that start from a project rather than an open place. */
    workspaceBindingFor(projectId: ProjectId): WorkspaceBinding {
        const uiProjectId = this.uiProjectIdFor(projectId);
        const bindings = this.projectBindings(uiProjectId);
        const exact = bindings.find(candidate => candidate.project.id === projectId);
        const binding =
            exact ??
            (uiProjectId === projectId
                ? (bindings.find(
                      candidate => candidate.status === 'connected' && candidate.state?.status === 'ready'
                  ) ??
                  bindings.find(candidate => candidate.status === 'connected') ??
                  bindings[0])
                : undefined);
        return workspaceBinding(
            this,
            uiProjectId,
            binding,
            binding?.daemonId ?? this.resolveDaemonId({ projectId }),
            binding?.project.id ?? projectId
        );
    }

    #peerForTransport(transport: Transport | undefined): EnrolledDaemonSession | undefined {
        if (!transport) return undefined;
        const daemonId = this.daemons.daemonIdOf(transport);
        return daemonId ? this.enrolled.get(daemonId) : undefined;
    }

    /** The registered session behind a raw, gated, or unavailable daemon transport. */
    sessionForTransport(transport: Transport | undefined): DaemonSession | undefined {
        return this.daemons.sessionForTransport(transport);
    }

    /** Returns the device behind a transport, including an enrolled peer's gated transport. */
    daemonIdForTransport(transport: Transport): string | undefined {
        return this.#peerForTransport(transport)?.daemonId ?? this.daemons.daemonIdOf(transport);
    }

    #gatedTransport(daemonId: string): Transport {
        const daemons = this.daemons;
        return new Proxy({} as Transport, {
            get(_target, prop) {
                const active = daemons.transportOf(daemonId);
                const value = Reflect.get(active, prop, active);
                return typeof value === 'function' ? value.bind(active) : value;
            },
            has(_target, prop) {
                return prop in daemons.transportOf(daemonId);
            },
        });
    }

    /** Returns the `StreamStore` bound to the daemon owning the target chat/project/transport. */
    streamsFor(target?: PlaceTransportTarget & { transport?: Transport }): StreamStore {
        if (target?.transport) {
            if (target.transport === this.transport) return this.streams;
            const peer = this.#peerForTransport(target.transport);
            if (peer) return peer.streams;
            let store = this.#transportStreams.get(target.transport);
            if (!store) {
                store = new StreamStore(target.transport);
                this.#transportStreams.set(target.transport, store);
            }
            return store;
        }
        const daemonId = this.resolveDaemonId(target);
        const transport = this.daemons.transportOf(daemonId);
        if (daemonId === this.daemons.primaryId) return this.streams;
        const peer = this.enrolled.get(daemonId);
        if (peer && (peer.transport === transport || peer.gatedTransport === transport)) return peer.streams;
        let store = this.#transportStreams.get(transport);
        if (!store) {
            store = new StreamStore(transport);
            this.#transportStreams.set(transport, store);
        }
        return store;
    }

    /** Returns the `ModelsStore` bound to the daemon owning the target chat/project/transport. */
    modelsFor(target?: PlaceTransportTarget & { transport?: Transport }): ModelsStore {
        if (target?.transport) {
            if (target.transport === this.transport) return this.models;
            const peer = this.#peerForTransport(target.transport);
            if (peer) return peer.models;
            let store = this.#transportModels.get(target.transport);
            if (!store) {
                store = new ModelsStore(target.transport, { storage: this.#storage });
                this.#transportModels.set(target.transport, store);
            }
            return store;
        }
        const daemonId = this.resolveDaemonId(target);
        const transport = this.daemons.transportOf(daemonId);
        if (daemonId === this.daemons.primaryId) return this.models;
        const peer = this.enrolled.get(daemonId);
        if (peer && (peer.transport === transport || peer.gatedTransport === transport)) return peer.models;
        let store = this.#transportModels.get(transport);
        if (!store) {
            store = new ModelsStore(transport, { storage: this.#storage, scopeKey: daemonId });
            this.#transportModels.set(transport, store);
        }
        return store;
    }

    /** Returns the agents state for the daemon owning `transport` (or primary daemon when unbound). */
    agentsFor(target?: { transport?: Transport }): {
        agents: AgentInfo[];
        status: 'loading' | 'ready' | 'failed';
        error: string;
        refresh: () => Promise<void>;
    } {
        const peer = this.#peerForTransport(target?.transport);
        if (peer) {
            return {
                agents: peer.agents,
                status: peer.agentsStatus,
                error: peer.agentsError,
                refresh: () => this.refreshPeerAgents(peer),
            };
        }
        const daemonId = this.daemons.daemonIdOf(target?.transport);
        if (daemonId && daemonId !== this.daemons.primaryId) {
            const entry = this.daemons.entryOf(daemonId);
            const status = entry?.status === 'connecting' ? 'loading' : 'failed';
            return {
                agents: [],
                status,
                error: status === 'failed' ? (entry?.error ?? 'This machine is unavailable') : '',
                refresh: async () => undefined,
            };
        }
        return {
            agents: this.agents,
            status: this.agentsStatus,
            error: this.agentsError,
            refresh: () => this.refreshAgents(),
        };
    }

    /** Runs `input` against `transport`, wrapping transport errors into standard `CommandResult` failures. */
    commandFor(transport: Transport, input: CommandInput): Promise<CommandResult> {
        return this.#commandOn(transport, input, this.daemons.daemonIdOf(transport) ?? this.daemons.primaryId);
    }

    /** Refreshes agents on `transport` (primary or enrolled peer daemon). */
    refreshAgentsFor(transport?: Transport): Promise<void> {
        const peer = this.#peerForTransport(transport);
        return peer ? this.refreshPeerAgents(peer) : this.refreshAgents();
    }

    /** Projects living on the daemon behind `transport` (or primary daemon when local/unset). */
    projectsFor(transport?: Transport): Project[] {
        const peer = this.#peerForTransport(transport);
        return peer ? peer.projects : this.projects;
    }

    /** Returns the `GitHubStore` for the daemon owning `transport` (or primary daemon). */
    githubFor(transport?: Transport): GitHubStore {
        const peer = this.#peerForTransport(transport);
        if (peer) return peer.github;
        const daemonId = this.daemons.daemonIdOf(transport);
        if (transport && daemonId && daemonId !== this.daemons.primaryId) {
            let store = this.#transportGithub.get(transport);
            if (!store) {
                store = new GitHubStore(transport);
                this.#transportGithub.set(transport, store);
            }
            return store;
        }
        return this.github;
    }

    /** Returns the `GitLabStore` for the daemon owning `transport` (or primary daemon). */
    gitlabFor(transport?: Transport): GitLabStore {
        const peer = this.#peerForTransport(transport);
        if (peer) return peer.gitlab;
        const daemonId = this.daemons.daemonIdOf(transport);
        if (transport && daemonId && daemonId !== this.daemons.primaryId) {
            let store = this.#transportGitlab.get(transport);
            if (!store) {
                store = new GitLabStore(transport);
                this.#transportGitlab.set(transport, store);
            }
            return store;
        }
        return this.gitlab;
    }

    /** Returns the daemon home directory (`~`) for the target place's daemon. */
    homeFor(target?: PlaceTransportTarget & { transport?: Transport }): string | undefined {
        const transport = target?.transport ?? this.transportFor(target);
        return homeFolder.forTransport(transport);
    }

    /** Retries connecting to a remembered remote/enrolled selection. */
    async retryPendingSelection(): Promise<void> {
        if (this.remoteDevicesPaused) return;
        const pending = this.#pendingSelection;
        if (!pending) return;
        this.daemons.applyWorkspaceStatus({ daemonId: pending.daemonId, status: 'connecting' });
        await this.#restorePendingEnrolledSelection(pending);
    }

    /** Clears an unavailable remembered remote selection and moves to the first available local project. */
    clearPendingSelection(): void {
        this.#pendingSelection = null;
        this.selectedProjectId = null;
        const next =
            this.projects.find(project => !project.personal && !this.isSpaceHidden(project)) ?? this.shownProjects[0];
        if (next) this.selectProject(next.id, { instant: true });
    }

    /** Returns the status of a remembered remote/enrolled selection when unavailable, offline, revoked, or connecting. */
    get pendingRemoteSelection():
        | { projectId: ProjectId; daemonId: string; status: DaemonEntryStatus; error?: string }
        | undefined {
        const pending = this.#pendingSelection;
        if (!pending || this.selectedProjectId !== pending.projectId) return undefined;
        const entry = this.daemons.entryOf(pending.daemonId);
        const connecting =
            this.#restoringPendingTokens.has(pending.daemonId) || this.isEnrolledDaemonConnecting(pending.daemonId);
        return {
            projectId: pending.projectId,
            daemonId: pending.daemonId,
            status: connecting ? 'connecting' : (entry?.status ?? 'connecting'),
            ...(entry?.error && !connecting && { error: entry.error }),
        };
    }

    get backends(): Backends | undefined {
        return this.#backends;
    }

    /** Maps a daemon-local project ID to its Space/sidebar UI project ID when represented inside a Space. */
    uiProjectIdFor(projectId: ProjectId): ProjectId {
        if (
            this.#states.has(projectId) ||
            this.#enrolledUiStates.has(projectId) ||
            this.projects.some(candidate => candidate.id === projectId)
        )
            return projectId;
        for (const peer of this.enrolled.values()) {
            const link = peer.spaceLinks.find(candidate => candidate.projectId === projectId);
            if (!link) continue;
            const local = this.projects.find(candidate => {
                const own = this.#backends?.linkOf(candidate.id);
                return own?.backendId === link.backendId && own?.spaceId === link.spaceId;
            });
            if (local) return local.id;
            const shared = this.allSharedSpaces.find(
                choice => choice.connection.backendId === link.backendId && choice.space.id === link.spaceId
            );
            if (shared) return keyOf(shared);
        }
        return projectId;
    }

    /** The `ProjectUi` owning a sidebar Space or project ID. */
    projectUi(projectId: ProjectId): ProjectUi {
        return this.ui.forProject(this.uiProjectIdFor(projectId));
    }

    #daemonProjectIdForChat(chatId: ChatId | undefined, fallbackProjectId: ProjectId): ProjectId {
        if (!chatId) return fallbackProjectId;
        const fromActivity = this.activity.chats.get(chatId)?.projectId;
        if (fromActivity) return fromActivity;
        for (const state of this.#states.values()) {
            const chat = state.chats.get(chatId);
            if (chat) return chat.projectId;
        }
        for (const peer of this.enrolled.values()) {
            for (const state of peer.states.values()) {
                const chat = state.chats.get(chatId);
                if (chat) return chat.projectId;
            }
        }
        return fallbackProjectId;
    }

    #isLocalDaemon(daemonId: string): boolean {
        if (!this.primarySession) return false;
        if (daemonId !== this.daemons.primaryId) return false;
        return this.primarySession.transport.capabilities?.localFilesystem ?? this.transport.isLocal !== false;
    }

    #isDraftSyncSupported(daemonId: string, projectId: ProjectId): boolean {
        return (
            this.#draftSyncProjects.has(`${daemonId}\0${projectId}`) ||
            this.activity.draftSyncSupportedForDaemon(daemonId === this.daemons.primaryId ? undefined : daemonId)
        );
    }

    #resolveNewChatDraftTarget(uiProjectId: ProjectId, draftDaemonId?: string) {
        if (this.disposed) return undefined;
        const bindings = this.projectBindings(uiProjectId);
        const binding = draftDaemonId
            ? bindings.find(candidate => candidate.daemonId === draftDaemonId)
            : (bindings.find(candidate => candidate.isLocal) ?? bindings[0]);
        const daemonId = binding?.daemonId ?? draftDaemonId ?? this.resolveDaemonId({ projectId: uiProjectId });
        const resolved = workspaceBinding(this, uiProjectId, binding, daemonId);
        if (!this.#isDraftSyncSupported(resolved.daemonId, resolved.nativeProjectId)) return undefined;
        return {
            daemonId: resolved.daemonId,
            projectId: resolved.nativeProjectId,
            isLocal: resolved.isLocal,
            transport: resolved.transport,
        };
    }

    #onProjectSnapshot(daemonId: string, snapshot: ProjectSnapshot): void {
        if (this.disposed || (this.remoteDevicesPaused && !this.#isLocalDaemon(daemonId))) return;
        const projectId = snapshot.project.id;
        const isLocal = this.#isLocalDaemon(daemonId);
        if (snapshot.composerDrafts !== undefined || snapshot.newChatDrafts !== undefined) {
            this.#draftSyncProjects.add(`${daemonId}\0${projectId}`);
        }
        if (snapshot.composerDrafts !== undefined) {
            const chatIds = new Set(snapshot.chats.map(chat => chat.id));
            composerDraftSync.reconcileProjectSnapshot(daemonId, projectId, snapshot.composerDrafts, chatIds);
        }
        if (snapshot.newChatDrafts !== undefined) {
            this.projectUi(projectId).reconcileRemoteNewChatDrafts(
                daemonId,
                projectId,
                isLocal,
                snapshot.newChatDrafts
            );
        }
        this.#reconcileProjectUiOrder(daemonId, snapshot);
    }

    #uiOrderSyncEntry(syncKey: string): ProjectUiOrderSyncEntry {
        let entry = this.#uiOrderSync.get(syncKey);
        if (!entry) {
            entry = {
                inFlight: false,
                pendingPush: false,
                localVersion: 0,
                migrated: false,
                unsupported: false,
            };
            this.#uiOrderSync.set(syncKey, entry);
        }
        return entry;
    }

    #uiOrderTargets(uiProjectId: ProjectId): DaemonProjectBinding[] {
        const bindings = this.projectBindings(uiProjectId);
        if (bindings.length > 0) return bindings;
        const enrolledState = this.#enrolledUiStates.get(uiProjectId);
        if (enrolledState) {
            for (const peer of this.enrolled.values()) {
                if (peer.states.get(uiProjectId) === enrolledState) {
                    const entry = this.daemons.entryOf(peer.daemonId);
                    return [
                        {
                            daemonId: peer.daemonId,
                            machineId: peer.machineId,
                            isLocal: false,
                            status: entry?.status ?? 'connected',
                            ...(entry?.error && { error: entry.error }),
                            transport: entry ? this.daemons.transportOf(peer.daemonId) : peer.transport,
                            project: enrolledState.project,
                            state: enrolledState,
                        },
                    ];
                }
            }
        }
        return [];
    }

    #otherDaemonUiOrderScope(
        uiProjectId: ProjectId,
        daemonId: string,
        daemonProjectId: ProjectId
    ): UiOrderPreserveScope | undefined {
        const targets = this.#uiOrderTargets(uiProjectId);
        const others = targets.filter(
            binding => !(binding.daemonId === daemonId && binding.project.id === daemonProjectId)
        );
        if (others.length === 0) return undefined;

        const selfFolderIds = new Set<string>();
        const selfChatIds = new Set<ChatId>();
        const selfBinding = targets.find(
            binding => binding.daemonId === daemonId && binding.project.id === daemonProjectId
        );
        if (selfBinding) {
            for (const folder of selfBinding.project.folders) selfFolderIds.add(folder.id);
            for (const folder of selfBinding.state?.project.folders ?? []) selfFolderIds.add(folder.id);
            for (const chatId of selfBinding.state?.chats.keys() ?? []) selfChatIds.add(chatId);
        }
        for (const chat of this.activity.chats.values()) {
            if (chat.projectId === daemonProjectId) selfChatIds.add(chat.id);
        }

        const folderIds = new Set<string>();
        const chatIds = new Set<ChatId>();
        const worktreeKeys = new Set<string>();

        for (const other of others) {
            for (const folder of other.project.folders) {
                if (!selfFolderIds.has(folder.id)) folderIds.add(folder.id);
            }
            for (const folder of other.state?.project.folders ?? []) {
                if (!selfFolderIds.has(folder.id)) folderIds.add(folder.id);
            }
            for (const chatId of other.state?.chats.keys() ?? []) {
                if (!selfChatIds.has(chatId)) chatIds.add(chatId);
            }
            for (const chat of this.activity.chats.values()) {
                if (chat.projectId === other.project.id && !selfChatIds.has(chat.id)) chatIds.add(chat.id);
            }
            const otherSynced = this.#uiOrderSync.get(`${other.daemonId}\0${other.project.id}`)?.lastSyncedOrder;
            if (otherSynced) {
                const addWorktreeKey = (key: string) => {
                    const folderId = folderIdFromWorktreeKey(key);
                    if (folderId === undefined || !selfFolderIds.has(folderId)) worktreeKeys.add(key);
                };
                for (const key of otherSynced.worktreeOrder) addWorktreeKey(key);
                for (const key of otherSynced.worktreeMoves) addWorktreeKey(key);
                for (const key of Object.keys(otherSynced.worktreeCreations)) addWorktreeKey(key);
                for (const chatId of otherSynced.chatOrder) {
                    if (!selfChatIds.has(chatId)) chatIds.add(chatId);
                }
            }
        }

        return { folderIds, chatIds, worktreeKeys };
    }

    #scopedUiOrderForDaemon(ui: ProjectUi, daemonId: string, daemonProjectId: ProjectId): ProjectUiOrderInput {
        const raw = ui.uiOrderInput();
        const otherScope = this.#otherDaemonUiOrderScope(ui.projectId, daemonId, daemonProjectId);
        if (!otherScope) return raw;

        const belongsToOtherWorktree = (key: string) => isWorktreeKeyInScope(key, otherScope);

        const worktreeCreations: ProjectUiOrderInput['worktreeCreations'] = {};
        for (const [key, entry] of Object.entries(raw.worktreeCreations)) {
            if (!belongsToOtherWorktree(key)) worktreeCreations[key] = entry;
        }

        return sanitizeProjectUiOrderInput({
            worktreeOrder: raw.worktreeOrder.filter(key => !belongsToOtherWorktree(key)),
            worktreeCreations,
            worktreeMoves: raw.worktreeMoves.filter(key => !belongsToOtherWorktree(key)),
            chatOrder: raw.chatOrder.filter(id => !otherScope.chatIds.has(id)),
        });
    }

    #reconcileProjectUiOrder(daemonId: string, snapshot: ProjectSnapshot): void {
        const projectId = snapshot.project.id;
        if (snapshot.uiOrder) {
            this.#applyRemoteProjectUiOrder(daemonId, projectId, snapshot.uiOrder);
            return;
        }

        // Only a local daemon client auto-migrates non-empty localStorage order once when the daemon has none yet;
        // remote/Web clients never upload stale browser localStorage order until the user mutates order.
        if (!this.#isLocalDaemon(daemonId)) return;

        const syncKey = `${daemonId}\0${projectId}`;
        const entry = this.#uiOrderSyncEntry(syncKey);
        if (entry.migrated || entry.unsupported || entry.inFlight || entry.pendingPush) return;

        const ui = this.projectUi(projectId);
        const scoped = this.#scopedUiOrderForDaemon(ui, daemonId, projectId);
        if (isEmptyProjectUiOrder(scoped)) return;

        entry.migrated = true;
        entry.localVersion++;
        entry.pendingPush = true;
        void this.#pushProjectUiOrder(daemonId, projectId);
    }

    #applyRemoteProjectUiOrder(daemonId: string, daemonProjectId: ProjectId, uiOrder: ProjectUiOrder): void {
        if (this.disposed) return;
        const syncKey = `${daemonId}\0${daemonProjectId}`;
        const entry = this.#uiOrderSyncEntry(syncKey);
        const ui = this.projectUi(daemonProjectId);
        if (uiOrder.revision <= ui.uiOrderRevision(syncKey)) return;

        if (entry.inFlight || entry.pendingPush) {
            if (!entry.deferredRemote || uiOrder.revision > entry.deferredRemote.revision) {
                entry.deferredRemote = uiOrder;
            }
            return;
        }

        entry.unsupported = false;
        entry.migrated = true;
        entry.lastSyncedOrder = sanitizeProjectUiOrderInput(uiOrder);
        const preserve = this.#otherDaemonUiOrderScope(ui.projectId, daemonId, daemonProjectId);
        ui.applyRemoteUiOrder(syncKey, uiOrder, preserve);
    }

    #scheduleUiOrderPush(uiProjectId: ProjectId): void {
        if (this.disposed) return;
        const targets = this.#uiOrderTargets(uiProjectId);
        if (targets.length === 0) return;

        const ui = this.ui.forProject(uiProjectId);
        let anyDirty = false;

        for (const binding of targets) {
            const syncKey = `${binding.daemonId}\0${binding.project.id}`;
            const entry = this.#uiOrderSyncEntry(syncKey);
            if (entry.unsupported) continue;
            const scoped = this.#scopedUiOrderForDaemon(ui, binding.daemonId, binding.project.id);
            if (!entry.inFlight) {
                if (entry.lastSyncedOrder === undefined && isEmptyProjectUiOrder(scoped)) continue;
                if (sameProjectUiOrder(scoped, entry.lastSyncedOrder)) {
                    entry.pendingPush = false;
                    continue;
                }
            }
            entry.localVersion++;
            entry.pendingPush = true;
            entry.deferredRemote = undefined;
            anyDirty = true;
        }

        if (!anyDirty || this.#uiOrderPushScheduled.has(uiProjectId)) return;
        this.#uiOrderPushScheduled.add(uiProjectId);
        queueMicrotask(() => {
            this.#uiOrderPushScheduled.delete(uiProjectId);
            this.#flushUiOrderPush(uiProjectId);
        });
    }

    #flushUiOrderPush(uiProjectId: ProjectId): void {
        if (this.disposed) return;
        for (const binding of this.#uiOrderTargets(uiProjectId)) {
            const syncKey = `${binding.daemonId}\0${binding.project.id}`;
            const entry = this.#uiOrderSync.get(syncKey);
            if (!entry || !entry.pendingPush || entry.inFlight || entry.unsupported) continue;
            void this.#pushProjectUiOrder(binding.daemonId, binding.project.id);
        }
    }

    async #pushProjectUiOrder(daemonId: string, daemonProjectId: ProjectId): Promise<void> {
        if (this.disposed) return;
        const syncKey = `${daemonId}\0${daemonProjectId}`;
        const entry = this.#uiOrderSyncEntry(syncKey);
        if (entry.inFlight || entry.unsupported) return;

        const transport = this.daemons.transportOf(daemonId);
        const saveProjectUiOrder = transport.saveProjectUiOrder;
        if (typeof saveProjectUiOrder !== 'function') {
            entry.pendingPush = false;
            return;
        }

        const ui = this.projectUi(daemonProjectId);
        const scoped = this.#scopedUiOrderForDaemon(ui, daemonId, daemonProjectId);
        if (
            (entry.lastSyncedOrder === undefined && isEmptyProjectUiOrder(scoped)) ||
            sameProjectUiOrder(scoped, entry.lastSyncedOrder)
        ) {
            entry.pendingPush = false;
            return;
        }

        const sendVersion = entry.localVersion;
        entry.pendingPush = false;
        entry.deferredRemote = undefined;
        entry.inFlight = true;

        try {
            const saved = await saveProjectUiOrder.call(transport, daemonProjectId, scoped);
            if (this.disposed) return;
            runInAction(() => {
                ui.recordSyncedUiOrderRevision(syncKey, saved.revision);
                entry.migrated = true;
                entry.lastSyncedOrder = sanitizeProjectUiOrderInput(saved);
            });
        } catch (error) {
            if (
                error instanceof TransportError &&
                ((error.status === 404 && !error.message.includes('Project')) || error.status === 501)
            ) {
                entry.unsupported = true;
            }
        } finally {
            entry.inFlight = false;
        }

        if (this.disposed) return;

        if ((entry.localVersion > sendVersion || entry.pendingPush) && !entry.unsupported) {
            entry.pendingPush = false;
            void this.#pushProjectUiOrder(daemonId, daemonProjectId);
            return;
        }

        const deferred = (entry as ProjectUiOrderSyncEntry).deferredRemote;
        if (deferred) {
            entry.deferredRemote = undefined;
            if (deferred.revision > ui.uiOrderRevision(syncKey)) {
                runInAction(() => {
                    this.#applyRemoteProjectUiOrder(daemonId, daemonProjectId, deferred);
                });
            }
        }
    }

    #pushMarkChatRead(payload: MarkChatReadPayload): void {
        if (this.disposed) return;
        const chatId = chatIdFromReadTargetKey(payload.targetKey);
        const daemonProjectId = payload.projectId ?? this.#daemonProjectIdForChat(chatId, payload.uiProjectId);
        const daemonId = this.resolveDaemonId({
            projectId: daemonProjectId,
            ...(chatId && { chatId }),
        });
        if (!this.activity.readSyncSupportedForDaemon(daemonId)) return;
        const ui = this.projectUi(daemonProjectId);
        ui.notePendingReadPush(payload.targetKey, payload.generationId);
        void this.#syncChatReadUpdate(
            daemonId,
            daemonProjectId,
            { seen: { [payload.targetKey]: payload.generationId } },
            { pendingSeen: { [payload.targetKey]: payload.generationId } }
        );
    }

    #flushPendingReadUpdates(
        daemonId: string,
        daemonProjectId: ProjectId,
        remote: ChatReadState | undefined,
        chatIds: ReadonlySet<string>
    ): void {
        const key = `${daemonId}\0${daemonProjectId}`;
        const queued = this.#pendingReadUpdates.get(key);
        if (!queued) return;

        const ui = this.projectUi(daemonProjectId);
        const remaining: Record<string, string> = {};
        for (const [targetKey, generationId] of Object.entries(queued)) {
            const chatId = chatIdFromReadTargetKey(targetKey);
            const alreadySynced = remote?.seen[targetKey] === generationId;
            if (!chatId || !chatIds.has(chatId) || alreadySynced) {
                ui.clearPendingReadPush(targetKey, generationId, alreadySynced);
                continue;
            }
            remaining[targetKey] = generationId;
        }

        if (Object.keys(remaining).length === 0) {
            this.#pendingReadUpdates.delete(key);
            return;
        }
        this.#pendingReadUpdates.set(key, remaining);
        void this.#syncChatReadUpdate(daemonId, daemonProjectId, { seen: remaining }, { pendingSeen: remaining });
    }

    async #syncChatReadUpdate(
        daemonId: string,
        daemonProjectId: ProjectId,
        update: ChatReadUpdate,
        options?: { markMigrated?: boolean; pendingSeen?: Record<string, string> }
    ): Promise<void> {
        const clearPending = (synced: boolean, keepPendingGuard = false) => {
            if (!options?.pendingSeen) return;
            const ui = this.projectUi(daemonProjectId);
            for (const [targetKey, generationId] of Object.entries(options.pendingSeen)) {
                ui.clearPendingReadPush(targetKey, generationId, synced, keepPendingGuard);
            }
        };

        if (this.disposed) {
            clearPending(false);
            return;
        }

        const transport = this.daemons.transportOf(daemonId);
        const updateChatReadState = transport.updateChatReadState;
        if (typeof updateChatReadState !== 'function') {
            clearPending(false);
            return;
        }

        const queueKey = `${daemonId}\0${daemonProjectId}`;
        const queued = this.#pendingReadUpdates.get(queueKey);
        const mergedSeenEntries = Object.entries({ ...(queued ?? {}), ...(update.seen ?? {}) });
        const boundedSeen =
            mergedSeenEntries.length > 0
                ? Object.fromEntries(mergedSeenEntries.slice(-MAX_CHAT_READ_ENTRIES))
                : undefined;

        const body: ChatReadUpdate = {
            ...(update.seedSince !== undefined && { seedSince: update.seedSince }),
            ...(update.since !== undefined && { since: update.since }),
            ...(boundedSeen && { seen: boundedSeen }),
        };

        try {
            const saved = await updateChatReadState.call(transport, daemonProjectId, body);
            if (this.disposed) return;

            if (boundedSeen) {
                const currentQueued = this.#pendingReadUpdates.get(queueKey);
                if (currentQueued) {
                    for (const [targetKey, generationId] of Object.entries(boundedSeen)) {
                        if (currentQueued[targetKey] === generationId) delete currentQueued[targetKey];
                    }
                    if (Object.keys(currentQueued).length === 0) this.#pendingReadUpdates.delete(queueKey);
                }
            }

            runInAction(() => {
                clearPending(true);
                this.activity.recordPeerReadState(daemonId, daemonProjectId, saved);
                const ui = this.projectUi(daemonProjectId);
                ui.applyRemoteReadState(daemonProjectId, saved);
                if (options?.markMigrated) ui.markReadStateMigrated(daemonProjectId);
            });
        } catch (error) {
            const isClientError =
                error instanceof TransportError &&
                error.status !== undefined &&
                error.status >= 400 &&
                error.status < 500;
            const willQueue =
                !isClientError && Boolean(update.seen && Object.keys(update.seen).length > 0) && !this.disposed;
            clearPending(false, willQueue);
            if (willQueue && update.seen) {
                const nextQueued = { ...(this.#pendingReadUpdates.get(queueKey) ?? {}), ...update.seen };
                this.#pendingReadUpdates.set(queueKey, nextQueued);
            }
        }
    }

    /** Display name of a daemon (`This Mac` / `This computer` or its machine name). */
    daemonLabel(daemonId: string): string {
        if (daemonId === this.daemons.primaryId) {
            return thisComputerName();
        }
        const parsed = parseEnrolledDaemonId(daemonId);
        if (parsed) {
            const machine = this.#backends?.directories
                .get(parsed.connectionId)
                ?.machines.find(m => m.id === parsed.machineId);
            if (machine) return machine.name;
        }
        return 'Remote machine';
    }

    /** A remembered device that is no longer in its backend's successfully read machine list. */
    isRemovedDevice(daemonId: string): boolean {
        const status = this.daemons.entryOf(daemonId)?.status;
        if (status === 'connected' || status === 'connecting') return false;
        const parsed = parseEnrolledDaemonId(daemonId);
        const directory = parsed && this.#backends?.directories.get(parsed.connectionId);
        // A failed read leaves an empty or old list: only a list the cloud did give can say the device is gone.
        return Boolean(
            parsed && directory && !directory.machinesError && !directory.machines.some(m => m.id === parsed.machineId)
        );
    }

    /** The operating system of a daemon's device, and its Linux distribution, as far as they are known. */
    daemonSystem(daemonId: string): DeviceSystem {
        if (daemonId === this.daemons.primaryId) return { platform: localPlatform() };
        const parsed = parseEnrolledDaemonId(daemonId);
        if (!parsed) return {};

        const machine = this.#backends?.directories
            .get(parsed.connectionId)
            ?.machines.find(m => m.id === parsed.machineId);
        const backendId = this.#backends?.connectionOf(parsed.connectionId)?.backendId;
        const ssh = this.#pairedSshEnvironment(backendId, parsed.machineId);
        const distro = (ssh && sshDistroOf(ssh, remoteEnvironments.statusOf(ssh.id))) ?? machine?.capabilities?.distro;

        return { ...(machine && { platform: machine.platform }), ...(distro && { distro }) };
    }

    /** The Space `(backendId, spaceId)` for a sidebar project ID, when linked on local or a connected backend. */
    spaceForUiProject(uiProjectId: ProjectId): { backendId: string; spaceId: string } | undefined {
        const local = this.#backends?.linkOf(uiProjectId);
        if (local) return { backendId: local.backendId, spaceId: local.spaceId };
        const shared = this.allSharedSpaces.find(choice => keyOf(choice) === uiProjectId);
        if (shared?.connection.backendId) return { backendId: shared.connection.backendId, spaceId: shared.space.id };
        for (const peer of this.enrolled.values()) {
            const link = peer.spaceLinks.find(candidate => candidate.projectId === uiProjectId);
            if (link) return { backendId: link.backendId, spaceId: link.spaceId };
        }
        return undefined;
    }

    /** All daemon project bindings belonging to one sidebar project/Space (`local` + connected enrolled peers). */
    projectBindings(uiProjectId: ProjectId): DaemonProjectBinding[] {
        const bindings: DaemonProjectBinding[] = [];
        const localState = this.#states.get(uiProjectId);
        const space = this.spaceForUiProject(uiProjectId);
        const primaryEntry = this.daemons.entryOf(this.daemons.primaryId);
        if (localState && !localState.backendOnly) {
            const machineId = space
                ? this.#backends?.worker.memberships.find(m => m.backendId === space.backendId)?.machineId
                : undefined;
            bindings.push({
                daemonId: this.daemons.primaryId,
                ...(machineId && { machineId }),
                ...(space && { backendId: space.backendId, spaceId: space.spaceId }),
                isLocal: this.transport.isLocal !== false,
                status: primaryEntry?.status ?? 'connected',
                ...(primaryEntry?.error && { error: primaryEntry.error }),
                transport: this.transport,
                project: localState.project,
                state: localState,
            });
        }
        if (space) {
            for (const peer of this.enrolled.values()) {
                const link = peer.spaceLinks.find(
                    candidate => candidate.backendId === space.backendId && candidate.spaceId === space.spaceId
                );
                const project = link ? peer.projects.find(candidate => candidate.id === link.projectId) : undefined;
                if (!project) continue;
                const entry = this.daemons.entryOf(peer.daemonId);
                bindings.push({
                    daemonId: peer.daemonId,
                    machineId: peer.machineId,
                    backendId: space.backendId,
                    spaceId: space.spaceId,
                    isLocal: false,
                    status: entry?.status ?? 'connecting',
                    ...(entry?.error && { error: entry.error }),
                    transport: entry ? this.daemons.transportOf(peer.daemonId) : peer.transport,
                    project,
                    state: peer.offlineStale ? undefined : peer.states.get(project.id),
                });
            }
        }
        return bindings;
    }

    /** The Space identity + machineId owning a given project or chat for GitHub identity checks. */
    spaceTargetFor(target: {
        projectId: ProjectId;
        chatId?: ChatId;
    }): { backendId: string; spaceId: string; machineId: string; transport: Transport } | undefined {
        const space = this.spaceForUiProject(target.projectId);
        if (!space) return undefined;
        const daemonId = this.resolveDaemonId({
            projectId: target.projectId,
            ...(target.chatId && { chatId: target.chatId }),
        });
        if (daemonId !== this.daemons.primaryId) {
            const peer = this.enrolled.get(daemonId);
            return peer
                ? {
                      backendId: space.backendId,
                      spaceId: space.spaceId,
                      machineId: peer.machineId,
                      transport: this.daemons.transportOf(peer.daemonId),
                  }
                : undefined;
        }
        const machineId = this.#backends?.worker.memberships.find(m => m.backendId === space.backendId)?.machineId;
        return machineId
            ? {
                  backendId: space.backendId,
                  spaceId: space.spaceId,
                  machineId,
                  transport: this.daemons.transportOf(this.daemons.primaryId),
              }
            : undefined;
    }

    #pairedSshIndexByKey(backendId?: string | null, machineId?: string): number {
        if (this.cloudOnly || !machineId) return -1;
        const environments = remoteEnvironments.environments;
        if (backendId) {
            return environments.findIndex(env => env.remoteMachineIds?.[backendId] === machineId);
        }
        return environments.findIndex(env => Object.values(env.remoteMachineIds ?? {}).includes(machineId));
    }

    /** Paired SSH environment matching `(backendId, machineId)`, when this window manages SSH hosts. */
    #pairedSshEnvironment(backendId?: string | null, machineId?: string) {
        const index = this.#pairedSshIndexByKey(backendId, machineId);
        return index >= 0 ? remoteEnvironments.environments[index] : undefined;
    }

    #remoteConnections() {
        const connected = this.#backends?.connected ?? [];
        const cloud = connected.find(conn => conn.id === CLOUD_BACKEND_CONNECTION_ID);
        return [...(cloud ? [cloud] : []), ...connected.filter(conn => conn.id !== CLOUD_BACKEND_CONNECTION_ID)];
    }

    /** Orders unordered remote choices like Settings > Cloud & Devices (Cloud first, then paired SSH), then applies saved `deviceOrder`. */
    #sortRemoteChoices<T extends { daemonId: string; machineId?: string; backendId?: string }>(
        choices: readonly T[]
    ): T[] {
        const defaultOrdered = choices
            .map((choice, index) => {
                const parsed = parseEnrolledDaemonId(choice.daemonId);
                const machineId = choice.machineId ?? parsed?.machineId;
                const connBackendId = parsed ? this.#backends?.connectionOf(parsed.connectionId)?.backendId : undefined;
                return {
                    choice,
                    index,
                    sshIndex: this.#pairedSshIndexByKey(connBackendId ?? choice.backendId, machineId),
                };
            })
            .sort((a, b) => {
                const aSsh = a.sshIndex >= 0;
                const bSsh = b.sshIndex >= 0;
                if (aSsh !== bSsh) return aSsh ? 1 : -1;
                if (aSsh && bSsh && a.sshIndex !== b.sshIndex) return a.sshIndex - b.sshIndex;
                return a.index - b.index;
            })
            .map(entry => entry.choice);
        return deviceOrder.sort(defaultOrdered, choice => this.deviceOrderKeys(choice));
    }

    /** Canonical identity key merging paired SSH and Cloud routes for the same physical machine. */
    deviceIdentityKey(backendId?: string | null, machineId?: string): string | undefined {
        const ssh = this.#pairedSshEnvironment(backendId, machineId);
        return ssh ? `ssh:${ssh.id}` : machineId;
    }

    /** Keys used to match a device against `deviceOrder`, spanning paired SSH and Cloud registrations. */
    deviceOrderKeys(choice: { daemonId: string; machineId?: string; backendId?: string }): string | readonly string[] {
        const parsed = parseEnrolledDaemonId(choice.daemonId);
        const machineId = choice.machineId ?? parsed?.machineId;
        const connBackendId = parsed ? this.#backends?.connectionOf(parsed.connectionId)?.backendId : undefined;
        const ssh = this.#pairedSshEnvironment(connBackendId ?? choice.backendId, machineId);
        if (!ssh) return machineId ?? choice.daemonId;
        return [
            ...new Set([
                ...(machineId ? [machineId] : []),
                ...Object.values(ssh.remoteMachineIds ?? {}),
                `ssh:${ssh.id}`,
            ]),
        ];
    }

    /** Online local and connected remote/SSH machines available when creating a Space or configuring a device. */
    availableCreateMachines(options?: { ownerOnly?: boolean; preferredDaemonId?: string }): Array<{
        daemonId: string;
        name: string;
        isLocal: boolean;
        connectionId?: string;
        machineId?: string;
        backendId?: string;
    }> {
        type CreateMachineChoice = {
            daemonId: string;
            name: string;
            isLocal: boolean;
            connectionId?: string;
            machineId?: string;
            backendId?: string;
        };
        const localChoices: CreateMachineChoice[] = this.cloudOnly
            ? []
            : [{ daemonId: LOCAL_DAEMON_ID, name: thisComputerName(), isLocal: true }];
        if (!this.#backends || this.remoteDevicesPaused) return localChoices;
        const byKey = new Map<string, CreateMachineChoice>();
        for (const conn of this.#remoteConnections()) {
            const ownId = this.#backends.worker.memberships.find(m => m.backendId === conn.backendId)?.machineId;
            const machines = this.#backends.directories.get(conn.id)?.machines ?? [];
            for (const machine of machines) {
                if (machine.id === ownId || !machine.online) continue;
                const access = machine.workspace?.access;
                if (access !== 'owner') continue;
                const daemonId = enrolledDaemonId(conn.id, machine.id);
                const key = this.deviceIdentityKey(conn.backendId, machine.id) ?? machine.id;
                const existing = byKey.get(key);
                if (existing && daemonId !== options?.preferredDaemonId) continue;
                byKey.set(key, {
                    daemonId,
                    name: machine.name,
                    isLocal: false,
                    connectionId: conn.id,
                    machineId: machine.id,
                    ...(conn.backendId && { backendId: conn.backendId }),
                });
            }
        }
        const remoteChoices = this.#sortRemoteChoices([...byKey.values()]);
        return [...localChoices, ...remoteChoices];
    }

    /** All online/known machines available for starting chats in a sidebar project/Space. */
    spaceMachineChoices(uiProjectId: ProjectId): DaemonMachineChoice[] {
        const bindings = this.projectBindings(uiProjectId);
        const space = this.spaceForUiProject(uiProjectId);
        const localChoices: DaemonMachineChoice[] = [];
        const seen = new Set<string>();
        const localBinding = bindings.find(binding => binding.isLocal);
        if (localBinding) {
            seen.add(localBinding.daemonId);
            localChoices.push({
                daemonId: localBinding.daemonId,
                isLocal: true,
                name: thisComputerName(),
                ...(localBinding.machineId && { machineId: localBinding.machineId }),
                ...(space && { backendId: space.backendId, spaceId: space.spaceId }),
                online: true,
                linked: true,
                status: localBinding.status,
                ...(localBinding.error && { error: localBinding.error }),
                binding: localBinding,
            });
        }
        if (this.remoteDevicesPaused) return localChoices;
        const spaceConn = space && this.#backends?.connectionOfBackend(space.backendId);
        const machineConnections = space ? (spaceConn ? [spaceConn] : []) : this.#remoteConnections();
        const seenDeviceKeys = new Set<string>(
            localChoices.flatMap(choice => {
                const key = this.deviceIdentityKey(choice.backendId, choice.machineId);
                return key ? [key] : [];
            })
        );
        const byDeviceKey = new Map<string, DaemonMachineChoice>();
        const prefersCandidate = (existing: DaemonMachineChoice | undefined, next: DaemonMachineChoice): boolean => {
            if (!existing) return true;
            if (next.online !== existing.online) return next.online;
            if (next.linked !== existing.linked) return next.linked;
            return false;
        };
        for (const conn of machineConnections) {
            const ownMachineId = this.#backends?.worker.memberships.find(
                m => m.backendId === conn.backendId
            )?.machineId;
            const machines = this.#backends?.directories.get(conn.id)?.machines ?? [];
            for (const machine of machines) {
                if (machine.id === ownMachineId) continue;
                const access = machine.workspace?.access;
                if (access !== 'owner') continue;
                const binding = bindings.find(candidate => candidate.machineId === machine.id);
                const daemonId = binding?.daemonId ?? `enrolled:${conn.id}:${machine.id}`;
                const deviceKey = this.deviceIdentityKey(conn.backendId, machine.id) ?? machine.id;
                if (seen.has(daemonId) || seenDeviceKeys.has(deviceKey)) continue;
                const entry = this.daemons.entryOf(daemonId);
                const effectiveStatus: DaemonEntryStatus =
                    binding?.status ?? entry?.status ?? (machine.online ? 'connected' : 'offline');
                const effectiveError = binding?.error ?? entry?.error;
                const effectiveOnline =
                    machine.online &&
                    effectiveStatus !== 'offline' &&
                    effectiveStatus !== 'revoked' &&
                    effectiveStatus !== 'failed' &&
                    effectiveStatus !== 'unavailable';
                const candidate: DaemonMachineChoice = {
                    daemonId,
                    isLocal: false,
                    name: machine.name,
                    machineId: machine.id,
                    connectionId: conn.id,
                    ...(conn.backendId && { backendId: conn.backendId }),
                    ...(space && { spaceId: space.spaceId }),
                    online: effectiveOnline,
                    linked: Boolean(binding),
                    status: effectiveStatus,
                    ...(effectiveError && { error: effectiveError }),
                    ...(binding && { binding }),
                };
                if (!prefersCandidate(byDeviceKey.get(deviceKey), candidate)) continue;
                seen.add(daemonId);
                byDeviceKey.set(deviceKey, candidate);
            }
        }
        for (const binding of bindings) {
            const parsed = parseEnrolledDaemonId(binding.daemonId);
            const connBackendId = parsed ? this.#backends?.connectionOf(parsed.connectionId)?.backendId : undefined;
            const deviceKey = binding.machineId
                ? (this.deviceIdentityKey(connBackendId ?? binding.backendId, binding.machineId) ?? binding.machineId)
                : binding.daemonId;
            if (seen.has(binding.daemonId) || seenDeviceKeys.has(deviceKey) || this.isRemovedDevice(binding.daemonId))
                continue;
            const candidate: DaemonMachineChoice = {
                daemonId: binding.daemonId,
                isLocal: binding.isLocal,
                name: this.daemonLabel(binding.daemonId),
                ...(binding.machineId && { machineId: binding.machineId }),
                ...(binding.backendId && { backendId: binding.backendId }),
                ...(binding.spaceId && { spaceId: binding.spaceId }),
                online: binding.status === 'connected',
                linked: true,
                status: binding.status,
                ...(binding.error && { error: binding.error }),
                binding,
            };
            if (!prefersCandidate(byDeviceKey.get(deviceKey), candidate)) continue;
            seen.add(binding.daemonId);
            byDeviceKey.set(deviceKey, candidate);
        }
        const remoteChoices = this.#sortRemoteChoices([...byDeviceKey.values()]);
        return [...localChoices, ...remoteChoices];
    }

    /** Finds and prepares the daemon project for a Space, keeping one machine selection rule for chats and tasks. */
    async ensureSpaceMachine(
        uiProjectId: ProjectId,
        preferredDaemonId?: string,
        folderIds?: readonly string[]
    ): Promise<(DaemonProjectBinding & { ensuredFolders?: BackendSpaceEnsureResult['folders'] }) | undefined> {
        const choices = this.spaceMachineChoices(uiProjectId);
        const usable = (choice: DaemonMachineChoice) => choice.online && choice.status !== 'revoked';
        const choice = preferredDaemonId
            ? choices.find(candidate => candidate.daemonId === preferredDaemonId && usable(candidate))
            : (choices.find(candidate => usable(candidate) && candidate.binding?.state) ?? choices.find(usable));
        if (!choice) return undefined;
        if (choice.isLocal || (choice.binding?.state && !folderIds?.length)) return choice.binding;
        if (!choice.connectionId || !choice.machineId || !choice.spaceId) return undefined;
        const ensured = await this.ensureEnrolledSpace({
            connectionId: choice.connectionId,
            machineId: choice.machineId,
            backendId: choice.backendId,
            spaceId: choice.spaceId,
            ...(folderIds?.length && { folderIds }),
        });
        const binding = this.projectBindings(uiProjectId).find(binding => binding.daemonId === ensured.peer.daemonId);
        return binding && { ...binding, ensuredFolders: ensured.folders };
    }

    /** Resolves which daemon project binding is active for the currently displayed chat, run, or draft in `uiProjectId`. */
    activePlaceBinding(
        uiProjectId: ProjectId | undefined = this.selectedProjectId ?? undefined
    ): DaemonProjectBinding | undefined {
        if (!uiProjectId) return undefined;
        const bindings = this.projectBindings(uiProjectId);
        if (bindings.length === 0) return undefined;
        const ui = this.ui.forProject(uiProjectId);
        const availableBindings = bindings.filter(binding => !this.isRemovedDevice(binding.daemonId));
        const preferredReady = () =>
            availableBindings.find(binding => binding.isLocal && binding.state?.status === 'ready') ??
            availableBindings.find(binding => binding.state?.status === 'ready') ??
            availableBindings.find(binding => binding.isLocal && binding.state) ??
            availableBindings[0];
        if (ui.checkout || ui.draft) {
            const daemonId = ui.checkout?.daemonId ?? ui.draftDaemonId;
            return daemonId ? bindings.find(binding => binding.daemonId === daemonId) : preferredReady();
        }
        if (ui.runId !== null) {
            const knownRunDaemon = this.#runDaemons.get(ui.runId);
            if (knownRunDaemon) return bindings.find(binding => binding.daemonId === knownRunDaemon);
            const owner = bindings.find(binding => binding.state?.runs.has(ui.runId!));
            if (owner) return owner;
        }
        if (ui.chatId !== null) {
            const knownChatDaemon = this.#chatDaemons.get(ui.chatId);
            if (knownChatDaemon) return bindings.find(binding => binding.daemonId === knownChatDaemon);
            const owner = bindings.find(binding => binding.state?.chats.has(ui.chatId!));
            if (owner) return owner;
        }
        for (const binding of availableBindings) {
            if (binding.state && visibleChats([...binding.state.chats.values()], ui.chatOrder).length > 0) {
                return binding;
            }
        }
        return preferredReady();
    }

    /** Resolves the daemon binding shown in the SidePanel (`ui.sidePanelPlace` if explicitly opened, else the active chat/draft). */
    panelPlaceBinding(
        uiProjectId: ProjectId | undefined = this.selectedProjectId ?? undefined
    ): DaemonProjectBinding | undefined {
        if (!uiProjectId) return undefined;
        const bindings = this.projectBindings(uiProjectId);
        const ui = this.ui.forProject(uiProjectId);
        const selectedFolderId = ui.sidePanelPlace?.folder.id;
        if (selectedFolderId) {
            const byFolder = bindings.find(binding =>
                binding.project.folders.some(folder => folder.id === selectedFolderId)
            );
            if (byFolder) return byFolder;
        }
        return this.activePlaceBinding(uiProjectId);
    }

    /** A project's state, once the project was selected (including enrolled peer project IDs). */
    projectState(projectId: ProjectId): ProjectState | undefined {
        const direct = this.#states.get(projectId) ?? this.#enrolledUiStates.get(projectId);
        if (direct) return direct;
        for (const peer of this.enrolled.values()) {
            const peerState = peer.states.get(projectId);
            if (peerState) return peerState;
        }
        return undefined;
    }

    /** Fetches the project list and follows the event feed. Called at start and by the retry button. */
    async load(): Promise<void> {
        if (!this.primarySession) {
            runInAction(() => {
                this.phase = 'loading';
                this.projects = [];
                this.activity.applySnapshot({ chatCompletions: true, chats: [], runs: [] }, [], 0);
                this.loadError = '';
                this.agentsStatus = 'ready';
                this.agents = [];
            });
            const stored = readSelectedProject(this.#storage);
            const hasPendingRemote = Boolean(
                stored && stored.daemonId !== LOCAL_DAEMON_ID && stored.daemonId !== this.daemons.primaryId
            );
            if (hasPendingRemote && stored) {
                runInAction(() => {
                    this.#pendingSelection = stored;
                    this.selectedProjectId = stored.projectId;
                });
                void this.#restorePendingEnrolledSelection(stored);
            }
            const backends = this.#backends;
            if (backends) {
                if (!backends.loaded && !backends.readFailed) {
                    await when(() => backends.loaded || backends.readFailed || this.disposed);
                    if (this.disposed) return;
                }
                if (backends.connected.length > 0 && (this.#sharedRead === 0 || this.#sharedReading)) {
                    await this.refreshSharedSpaces().catch(() => undefined);
                    if (this.disposed) return;
                }
            }
            runInAction(() => {
                this.phase = 'ready';
            });
            if (!hasPendingRemote && !this.selectedProjectId) {
                const first =
                    (stored && this.navigationProjects.find(project => project.id === stored.projectId)) ??
                    this.shownProjects[0];
                if (first) this.selectProject(first.id);
            }
            return;
        }

        this.phase = 'loading';
        // In step with the snapshot: the Browser tab shows or not by the time the screen is drawn.
        void this.browserSettings.load();

        try {
            const prefixRevision = branchPrefix.revision;
            const profilesRevision = this.autopilotProfilesRevision;
            const snapshot = await this.transport.getRootSnapshot();
            // An old opt-out is imported before this window starts a chat; a failed import is retried by the PR controls.
            await currentPullRequestAttribution(this.transport).catch(() => undefined);
            await syncGitAutoSync(this.transport).catch(() => undefined);

            homeFolder.set(snapshot.home);
            homeFolder.setFor(this.transport, snapshot.home);
            runInAction(() => {
                this.projects = sortProjects(snapshot.projects);
                this.setWorktreeStart(snapshot.worktreeStart ?? 'base');
                this.setAutopilotProfiles(snapshot.autopilotProfiles ?? {}, profilesRevision);
                this.activity.applySnapshot(snapshot.activity, this.projects, snapshot.cursor);
                this.phase = 'ready';
                this.loadError = '';
            });
            if (Object.keys(snapshot.autopilotProfiles ?? {}).length === 0) {
                const legacyProfiles = readAutopilotProfiles(this.#storage);
                if (Object.keys(legacyProfiles).length > 0) {
                    void this.saveAutopilotProfiles(legacyProfiles, { silent: true });
                }
            }
            this.#connectBranchPrefix(snapshot.branchPrefix, prefixRevision);
            this.memory.connect(snapshot.memory, this.transport);
            this.#follow(snapshot.cursor);
            void this.refreshAgents();

            const stored = readSelectedProject(this.#storage);
            if (
                !this.remoteDevicesPaused &&
                stored &&
                stored.daemonId !== LOCAL_DAEMON_ID &&
                stored.daemonId !== this.daemons.primaryId
            ) {
                // Fail closed on remembered remote/enrolled projects: never fall back silently to a local project.
                runInAction(() => {
                    this.#pendingSelection = stored;
                    this.selectedProjectId = stored.projectId;
                });
                void this.#restorePendingEnrolledSelection(stored);
                return;
            }
            // Nothing remembered: the first project of the person's own, and the personal space when there is none.
            const first =
                (stored && this.projects.find(project => project.id === stored.projectId)) ??
                this.projects.find(project => !project.personal && !this.isSpaceHidden(project)) ??
                this.projects[0];

            if (first) this.selectProject(first.id);
        } catch (error) {
            runInAction(() => {
                this.phase = 'unreachable';
                this.loadError = error;
            });
        }
    }

    spaceFolderDeviceProject(
        space: Pick<WorkerSpaceFolderAttachRequest, 'backendId' | 'spaceId'>,
        daemonId: string
    ): Project | undefined {
        const local = daemonId === this.daemons.primaryId;
        const peer = local ? undefined : this.enrolled.get(daemonId);
        const links = local ? this.#backends?.worker.links : peer?.spaceLinks;
        const link = links?.find(item => item.backendId === space.backendId && item.spaceId === space.spaceId);
        return link && (local ? this.projects : peer?.projects)?.find(project => project.id === link.projectId);
    }

    /** An attachment consumes cloud identities; its local projection must not be published as a new catalog. */
    async attachSpaceFolders(input: WorkerSpaceFolderAttachRequest, daemonId = this.daemons.primaryId): Promise<void> {
        await this.#changeSpaceFolders(input, daemonId, transport => transport.attachSpaceFolders(input));
    }

    /** Gives every folder of the Space a place on the device. The window and the Space that opens behind it ask for the same thing at once: one search answers both. */
    placeSpaceFolders(
        input: WorkerSpaceFolderPlaceRequest,
        daemonId = this.daemons.primaryId
    ): Promise<WorkerSpaceFolderPlaceResult> {
        const key = JSON.stringify([daemonId, input]);
        let running = this.#placingSpaceFolders.get(key);
        if (!running) {
            running = this.#changeSpaceFolders(input, daemonId, transport =>
                transport.placeSpaceFolders(input)
            ).finally(() => this.#placingSpaceFolders.delete(key));
            this.#placingSpaceFolders.set(key, running);
        }
        return running;
    }

    async #changeSpaceFolders<T extends { projectId?: string }>(
        input: Pick<WorkerSpaceFolderAttachRequest, 'backendId' | 'spaceId'>,
        daemonId: string,
        change: (transport: Transport) => Promise<T>
    ): Promise<T> {
        if (daemonId !== this.daemons.primaryId) {
            const peer = this.enrolled.get(daemonId);
            if (!peer || this.daemons.entryOf(daemonId)?.status !== 'connected') {
                throw new Error(m.desktop_settings_space_remote_unavailable());
            }
            const changed = await change(peer.gatedTransport);
            if (this.enrolled.get(daemonId) !== peer) return changed;
            await this.#resyncPeer(peer, { supersede: true });
            const project = peer.projects.find(candidate => candidate.id === changed.projectId);
            if (project && this.enrolled.get(daemonId) === peer) await this.#ensurePeerProjectLoaded(peer, project);
            return changed;
        }
        if (this.cloudOnly || !this.transport.isLocal) throw new Error('A local daemon is required');
        const key = JSON.stringify([input.backendId, input.spaceId]);
        this.#attachingSpaceFolders.set(key, (this.#attachingSpaceFolders.get(key) ?? 0) + 1);
        try {
            const changed = await change(this.transport);
            await this.refreshAttachedSpace();
            return changed;
        } finally {
            for (const project of this.projects) {
                const link = this.#backends?.linkOf(project.id);
                if (link?.backendId === input.backendId && link.spaceId === input.spaceId) {
                    this.#syncedSpaceFolders.set(
                        project.id,
                        `${link.backendId}:${link.spaceId}:${project.folders.map(f => `${f.id}:${f.path}`).join('|')}`
                    );
                }
            }
            const remaining = (this.#attachingSpaceFolders.get(key) ?? 1) - 1;
            if (remaining) this.#attachingSpaceFolders.set(key, remaining);
            else this.#attachingSpaceFolders.delete(key);
        }
    }

    /** Refreshes local materialization without publishing the folder catalog or changing another Space's selection. */
    async refreshAttachedSpace(): Promise<void> {
        if (this.cloudOnly || !this.primarySession || !this.transport.isLocal) return;
        const snapshot = await this.transport.getRootSnapshot();
        if (this.disposed) return;
        runInAction(() => {
            this.projects = sortProjects(snapshot.projects);
            for (const project of snapshot.projects) {
                const state = this.#states.get(project.id);
                if (state && !state.backendOnly) state.project = project;
            }
        });
        await this.#backends?.refreshWorker();
        await this.refreshSharedSpaces();
    }

    prepareProject(projectId: ProjectId): ProjectState | undefined {
        const project = this.projectById(projectId);

        if (!project) return;

        if (!this.#states.has(projectId) && !this.#enrolledUiStates.has(projectId)) {
            const enrolledPeer = [...this.enrolled.values()].find(
                peer => peer.states.has(projectId) || peer.projects.some(candidate => candidate.id === projectId)
            );
            const enrolledProject =
                enrolledPeer?.states.get(projectId)?.project ??
                enrolledPeer?.projects.find(candidate => candidate.id === projectId);
            const linkedSpace = enrolledPeer?.spaceLinks.find(candidate => candidate.projectId === projectId);
            const blockedByOrgScope =
                this.organizations.length >= 2 &&
                ((linkedSpace &&
                    this.allBackendSpaces.has(`${linkedSpace.backendId}:${linkedSpace.spaceId}`) &&
                    !this.navigationProjects.some(candidate => candidate.id === this.uiProjectIdFor(projectId))) ||
                    (!linkedSpace && !this.navigationProjects.some(candidate => candidate.id === projectId)));
            if (
                enrolledPeer &&
                enrolledProject &&
                !blockedByOrgScope &&
                !this.projects.some(local => local.id === projectId)
            ) {
                const peerState =
                    enrolledPeer.states.get(projectId) ??
                    new ProjectState(enrolledPeer.gatedTransport, enrolledProject, snapshot =>
                        this.#onProjectSnapshot(enrolledPeer.daemonId, snapshot)
                    );
                this.#syncPeerSource(enrolledPeer, peerState);
                enrolledPeer.states.set(projectId, peerState);
                this.#enrolledUiStates.set(projectId, peerState);
                this.#projectDaemons.set(projectId, enrolledPeer.daemonId);
                void peerState.load().then(() => this.#indexPeerState(enrolledPeer, peerState));
                return peerState;
            }
            if (!this.navigationProjects.some(candidate => candidate.id === projectId)) return undefined;
            const state = new ProjectState(this.transport, project, snapshot =>
                this.#onProjectSnapshot(this.daemons.primaryId, snapshot)
            );

            this.#states.set(projectId, state);
            const choice = this.allSharedSpaces.find(choice => keyOf(choice) === projectId);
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
                    ),
                    { deferInitialRefresh: true }
                );
                state.status = 'ready';
            } else {
                this.#syncSource(state);
                void state.load();
            }
        }

        // Also prepare/load any connected enrolled peer project linked to the same Space.
        this.#connectSpaceEnrolledPeers(projectId);

        return this.#states.get(projectId) ?? this.#enrolledUiStates.get(projectId);
    }

    #connectSpaceEnrolledPeers(projectId: ProjectId | null | undefined): void {
        if (!projectId || this.remoteDevicesPaused) return;
        const space = this.spaceForUiProject(projectId);
        if (!space) return;
        for (const peer of this.enrolled.values()) {
            const link = peer.spaceLinks.find(
                candidate => candidate.backendId === space.backendId && candidate.spaceId === space.spaceId
            );
            const remoteProject = link && peer.projects.find(candidate => candidate.id === link.projectId);
            if (remoteProject && this.#states.has(projectId)) void this.#ensurePeerProjectLoaded(peer, remoteProject);
        }
        const canAutoOpen =
            this.#hasEnrolledFactory || (typeof window !== 'undefined' && Boolean(window.desktop?.backends));
        if (!canAutoOpen) return;
        const conn = this.#backends?.connected.find(c => c.backendId === space.backendId);
        if (!conn) return;
        const dir = this.#backends?.directories.get(conn.id);
        if (!dir) {
            void this.#backends?.refreshDirectory(conn).catch(() => undefined);
            return;
        }
        const ownMachineId = this.#backends?.worker.memberships.find(m => m.backendId === space.backendId)?.machineId;
        for (const machine of dir.machines) {
            if (machine.id === ownMachineId || !machine.online || machine.workspace?.access !== 'owner') continue;
            const daemonId = `enrolled:${conn.id}:${machine.id}`;
            if (
                !this.enrolled.has(daemonId) &&
                !this.#enrolledConnecting.has(daemonId) &&
                !this.#openingEnrolledTokens.has(daemonId)
            ) {
                void this.openEnrolledDaemon({
                    connectionId: conn.id,
                    machineId: machine.id,
                    backendId: space.backendId,
                }).catch(() => undefined);
            }
        }
    }

    /**
     * Shows another project. A switch from one project to another goes through the window's space switch when one is set
     * (`setSpaceSwitch`), which may apply it a frame later, after it has captured what the window shows; `after` runs with
     * it. `instant` applies it at once, for a gesture that already moved the content to the new project.
     */
    selectProject(
        projectId: ProjectId,
        { instant = false, after, daemonId }: { instant?: boolean; after?: () => void; daemonId?: string } = {}
    ): void {
        if (this.organizations.length >= 2 && !this.navigationProjects.some(project => project.id === projectId)) {
            const prevOrgId = this.activeOrganizationId;
            const targetShared = this.allSharedSpaces.find(choice => keyOf(choice) === projectId);
            if (targetShared) {
                this.activeOrganizationId = targetShared.space.teamId;
            } else {
                const targetLocal = this.projects.find(project => project.id === projectId);
                if (targetLocal) {
                    const link = this.#backends?.linkOf(targetLocal.id);
                    const linkedSpace = link && this.allBackendSpaces.get(`${link.backendId}:${link.spaceId}`);
                    if (linkedSpace) {
                        this.activeOrganizationId = linkedSpace.teamId;
                    } else {
                        const personalOrg = this.organizations.find(org => org.personal);
                        if (personalOrg) this.activeOrganizationId = personalOrg.id;
                    }
                }
            }
            if (this.activeOrganizationId && this.activeOrganizationId !== prevOrgId) {
                const backendId = this.#backends?.activeRemote?.backendId ?? this.webAuth?.session.backendId;
                if (backendId) {
                    writeStored(this.#storage, `${SELECTED_ORG_PREFIX}${backendId}`, this.activeOrganizationId);
                }
            }
        }
        const from = this.selectedProjectId;
        const state = this.prepareProject(projectId);
        if (!state) return;
        if (from !== projectId) {
            if (state.source?.loaded) void state.source.poll();
            const peerSource = this.activePlaceBinding(projectId)?.state?.source;
            if (peerSource && peerSource !== state.source && peerSource.loaded) void peerSource.poll();
        }

        const resolvedDaemon = daemonId ?? this.#projectDaemons.get(projectId) ?? this.daemons.primaryId;
        const apply = () => {
            if ((this.#states.get(projectId) ?? this.#enrolledUiStates.get(projectId)) !== state) return;
            runInAction(() => {
                this.#pendingSelection = null;
                if (this.selectedProjectId && this.selectedProjectId !== projectId)
                    this.ui.forProject(this.selectedProjectId).beginSidePanelNavigation();
                this.selectedProjectId = projectId;
            });
            writeSelectedProject(this.#storage, projectId, resolvedDaemon);
            after?.();
        };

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
        if (!this.primarySession) {
            this.agentsStatus = 'ready';
            return;
        }
        await this.primarySession.refreshAgents(() => !this.disposed);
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
                : undefined,
            { deferInitialRefresh: true }
        );
    }

    #syncPeerSource(peer: EnrolledDaemonSession, state: ProjectState): void {
        if (!this.#backends) return;
        const link = peer.spaceLinks.find(candidate => candidate.projectId === state.id);
        const uiProjectId = this.uiProjectIdFor(state.id);
        const current = state.source;
        if (link && current?.target.backendId === link.backendId && current.target.spaceId === link.spaceId) return;
        if (!link && !current) return;
        state.useSource(
            link
                ? new BackendTaskSource(
                      { backendId: link.backendId, spaceId: link.spaceId, uiProjectId },
                      this.#backends
                  )
                : undefined,
            { deferInitialRefresh: true }
        );
    }

    /** Sends the changes that wait, and lets what the window remembers follow the ids the backend gives. */
    watchOutboxes(): () => void {
        const backends = this.#backends;

        if (!backends) return () => undefined;

        const stopSending = watchOutboxes(backends);
        const stopRenames = onProvisionalRenamed((from, to) =>
            runInAction(() => {
                // The history first: the window is then where its entry says, and makes no new one.
                this.history.renameTask(from, to);
                this.ui.renameTask(from, to);
            })
        );

        return () => {
            stopSending();
            stopRenames();
        };
    }

    /** Keeps this computer's personal project on the Personal Space of the account that is signed in. */
    watchPersonalSpace(): () => void {
        const backends = this.#backends;

        if (!backends || this.cloudOnly) return () => undefined;

        return watchPersonalSpace(backends, () => this.projects.find(project => project.personal), {
            onLinked: project => {
                void this.syncProjectFolders(project);
                this.scheduleSharedRefresh();
            },
            onFailure: error =>
                this.#notify?.({
                    level: 'error',
                    text: `${m.desktop_connections_personal_setup_failed()}: ${reasonOf(error)}`,
                }),
        });
    }

    /** Follows the links of the projects to backend Spaces: they arrive after the window starts, and change when the person links or unlinks a Space. */
    watchLinks(): () => void {
        const backends = this.#backends;

        if (!backends) return () => undefined;
        let sharedSignature: unknown;
        let sharedLive: unknown;

        return reaction(
            () => [
                backends.worker.links.map(link => [link.projectId, link.backendId, link.spaceId]),
                backends.connected.map(c => [c.id, c.backendId, c.user?.id]),
                [...backends.directories.entries()].map(([id, dir]) => [
                    id,
                    dir.machines.map(m => [m.id, m.online, m.workspace?.access]),
                ]),
                [...this.#states.values()].map(state => [
                    state.id,
                    state.project.folders.map(folder => [folder.id, folder.path]),
                ]),
            ],
            () => {
                this.#states.forEach(state => {
                    this.#syncSource(state);
                    if (!state.backendOnly) {
                        const link = backends.linkOf(state.id);
                        const signature = link
                            ? `${link.backendId}:${link.spaceId}:${state.project.folders.map(f => `${f.id}:${f.path}`).join('|')}`
                            : undefined;
                        if (signature && this.#syncedSpaceFolders.get(state.id) !== signature) {
                            this.#syncedSpaceFolders.set(state.id, signature);
                            if (
                                !link ||
                                !this.#attachingSpaceFolders.has(JSON.stringify([link.backendId, link.spaceId]))
                            ) {
                                void this.syncProjectFolders(state.project);
                            }
                        } else if (!signature) {
                            this.#syncedSpaceFolders.delete(state.id);
                        }
                        if (link && !state.project.personal) {
                            void this.#syncLinkedSpaceIcon(backends, state.project, link);
                        }
                    }
                });
                this.#connectSpaceEnrolledPeers(this.selectedProjectId);
                // Only links and connections change the shared Spaces: a device going online or offline in a directory does not.
                // A new link, sign-in or sign-out reads again at once; a connection that comes back from unreachable joins the
                // read in flight instead of restarting it.
                const signature = [
                    backends.worker.links.map(link => [link.projectId, link.backendId, link.spaceId]),
                    backends.connections.map(c => [c.id, c.backendId, c.user?.id, sharedConnectionGone(backends, c)]),
                ];
                const live = backends.connected.map(c => c.id);
                if (!sameStructure(signature, sharedSignature)) {
                    sharedSignature = signature;
                    sharedLive = live;
                    this.scheduleSharedRefresh();
                } else if (!sameStructure(live, sharedLive)) {
                    sharedLive = live;
                    this.scheduleSharedRefresh();
                }
            },
            { fireImmediately: true, equals: sameStructure }
        );
    }

    /** The project that holds the task or the label a task command names, when it has a backend source. */
    #sourceStateOf(input: CommandInput): ProjectState | undefined {
        const fields = input as { projectId?: string; taskId?: string; labelId?: string };
        const byProject = fields.projectId ? this.projectState(fields.projectId) : undefined;

        if (byProject) return byProject.source ? byProject : undefined;

        for (const state of this.#states.values()) {
            if (!state.source || state.backendOnly) continue;

            if (fields.taskId && state.taskById(fields.taskId)) return state;

            if (fields.labelId && state.labels.some(label => label.id === fields.labelId)) return state;
        }
        for (const peer of this.enrolled.values()) {
            for (const state of peer.states.values()) {
                if (!state.source) continue;
                if (fields.taskId && state.taskById(fields.taskId)) return state;
                if (fields.labelId && state.labels.some(label => label.id === fields.labelId)) return state;
            }
        }

        return undefined;
    }

    /** Sends a command. A daemon that cannot be reached comes back as an `unavailable` result, like any refusal. A task command of a backend Space goes to the backend, never to the daemon. */
    async commandForProject(project: ProjectState, input: CommandInput): Promise<CommandResult> {
        const localState = this.#states.get(project.id);
        let peerOwner: EnrolledDaemonSession | undefined;
        for (const peer of this.enrolled.values()) {
            if (peer.states.get(project.id) === project) {
                peerOwner = peer;
                break;
            }
        }
        const isPeerState = Boolean(peerOwner) || (localState !== project && !project.backendOnly);
        if (!isPeerState && localState !== project && project.backendOnly)
            return {
                ok: false,
                requestId: 'unsent',
                error: { code: 'unavailable', message: m.desktop_connections_space_unavailable() },
            };
        if (project.source && isTaskCommand(input)) return project.source.command(input);
        if (project.backendOnly)
            return {
                ok: false,
                requestId: 'unsent',
                error: { code: 'unavailable', message: m.desktop_connections_space_unavailable() },
            };
        const daemonId = peerOwner
            ? peerOwner.daemonId
            : localState === project
              ? this.daemons.primaryId
              : this.resolveDaemonId({ projectId: project.id });
        const transport = peerOwner
            ? this.daemons.transportOf(peerOwner.daemonId)
            : localState === project
              ? this.daemons.transportOf(this.daemons.primaryId)
              : project.transport;
        return this.#commandOn(transport, input, daemonId);
    }

    async command(input: CommandInput, boundDaemonId?: string): Promise<CommandResult> {
        if (
            isTaskCommand(input) &&
            'projectId' in input &&
            typeof input.projectId === 'string' &&
            input.projectId.startsWith('[\"')
        )
            return {
                ok: false,
                requestId: 'unsent',
                error: { code: 'unavailable', message: m.desktop_connections_space_unavailable() },
            };
        if (isTaskCommand(input)) {
            const state = this.#sourceStateOf(input);

            if (state?.source) return state.source.command(input);
        }

        const fields = input as { projectId?: string; chatId?: string; runId?: string; workspaceId?: string };
        // A command that names no place (a setting, a new Space) is this computer's, whichever Space is open: one that is only in the account has no machine.
        const placed = fields.projectId || fields.chatId || fields.runId || fields.workspaceId;
        const daemonId = this.resolveDaemonId({
            daemonId: boundDaemonId ?? (placed || this.cloudOnly ? undefined : this.daemons.primaryId),
            projectId: fields.projectId,
            chatId: fields.chatId,
            runId: fields.runId,
            workspaceId: fields.workspaceId,
        });
        const transport = this.daemons.transportOf(daemonId);
        return this.#commandOn(transport, input, daemonId);
    }

    async #commandOn(transport: Transport, input: CommandInput, daemonId: string): Promise<CommandResult> {
        const session = this.sessionForTransport(transport);
        if (session) return session.command(input, data => this.#recordCommandOwnership(input, data, daemonId));
        try {
            const result = await transport.command(input);
            if (result.ok) this.#recordCommandOwnership(input, result.data, daemonId);
            return result;
        } catch (error) {
            return {
                ok: false,
                requestId: 'unsent',
                error: {
                    code: 'unavailable',
                    message: error instanceof Error ? error.message : m.desktop_the_daemon_cannot_be_reached(),
                },
            };
        }
    }

    #recordCommandOwnership(input: CommandInput, data: unknown, daemonId: string): void {
        if (!data || typeof data !== 'object') return;
        if (input.type === 'chat.create') {
            const { chat } = data as { chat?: { id?: string; workspace?: { id?: string } } };
            if (chat?.id) this.#chatDaemons.set(chat.id, daemonId);
            if (chat?.workspace?.id) this.#workspaceDaemons.set(chat.workspace.id, daemonId);
        } else if (input.type === 'workspace.open' || input.type === 'workspace.create') {
            const { workspace } = data as { workspace?: { id?: string } };
            if (workspace?.id) this.#workspaceDaemons.set(workspace.id, daemonId);
        }
    }

    /**
     * Adds a project of `folders` (the first is the main one; none makes a new folder named after `name`) and switches to it. The daemon
     * answers a project that already has exactly these folders instead of adding one, and the window switches to that: `existing` says so.
     * With `select: false` the window stays where it is, for a project that is added long after the person asked for it (the end of a clone).
     */
    async addProject(
        input: { name?: string; folders: string[]; teamId?: string },
        { select = true, daemonId }: { select?: boolean; daemonId?: string } = {}
    ): Promise<CommandResult<AddedProject>> {
        const enrolled = daemonId && daemonId !== LOCAL_DAEMON_ID ? parseEnrolledDaemonId(daemonId) : undefined;
        if (enrolled) {
            let peer: EnrolledDaemonSession;
            try {
                peer = await this.openEnrolledDaemon(enrolled);
            } catch (error) {
                return {
                    ok: false,
                    requestId: 'unsent',
                    error: {
                        code: 'unavailable',
                        message: error instanceof Error ? error.message : m.desktop_settings_space_remote_unavailable(),
                    },
                };
            }
            const knownRemote =
                input.folders.length > 0 &&
                peer.projects.find(
                    project =>
                        project.folders.length === input.folders.length &&
                        project.folders.every(folder => input.folders.includes(folder.path))
                );
            if (knownRemote) {
                await this.#ensurePeerProjectLoaded(peer, knownRemote);
                if (select) this.selectProject(knownRemote.id, { daemonId: peer.daemonId });
                return { ok: true, requestId: 'existing', data: { project: knownRemote, existing: true } };
            }
            let remoteBackend: { backendId: string; spaceId: string } | undefined;
            if (this.#backends?.available) {
                try {
                    const name = input.name || input.folders[0]?.split(/[\\/]/).filter(Boolean).at(-1);
                    if (!name) throw new Error('Enter a Space name');
                    remoteBackend = await prepareSpaceForMachine(
                        this.#backends,
                        enrolled.connectionId,
                        name,
                        input.teamId
                    );
                } catch (error) {
                    return {
                        ok: false,
                        requestId: 'unsent',
                        error: {
                            code: 'unavailable',
                            message:
                                error instanceof Error ? error.message : m.desktop_connections_backend_unavailable(),
                        },
                    };
                }
            }
            const remoteResult = await this.#commandOn(
                peer.transport,
                {
                    type: 'project.add',
                    ...(remoteBackend && { backend: remoteBackend }),
                    ...(input.name && { name: input.name }),
                    ...(input.folders.length > 0 && { folders: input.folders }),
                },
                peer.daemonId
            );
            // An answer that never came says nothing about the project: it may be there, linked to the Space.
            const unanswered = !remoteResult.ok && remoteResult.error.code === 'unavailable';
            if (!unanswered) await this.#discardUnusedSpace(remoteBackend, remoteResult);
            if (!remoteResult.ok) return remoteResult;
            const { project, existing } = remoteResult.data as { project: Project; existing?: boolean };
            await this.#resyncPeer(peer).catch(() => undefined);
            const refreshedProject = peer.projects.find(candidate => candidate.id === project.id) ?? project;
            await this.#ensurePeerProjectLoaded(peer, refreshedProject).catch(() => undefined);
            if (select) {
                this.selectProject(refreshedProject.id, { daemonId: peer.daemonId });
                this.ui.forProject(refreshedProject.id).setDraftDaemon(peer.daemonId);
            }
            return { ...remoteResult, data: { project: refreshedProject, existing: existing === true } };
        }

        let backend: { backendId: string; spaceId: string } | undefined;
        const known =
            input.folders.length > 0 &&
            this.projects.find(
                project =>
                    project.folders.length === input.folders.length &&
                    project.folders.every(folder => input.folders.includes(folder.path))
            );
        if (this.#backends?.available && known) {
            const link = this.#backends.linkOf(known.id);
            const knownBackend =
                link && link.backendId !== 'local' ? this.#backends.connectionOfBackend(link.backendId) : undefined;
            const remote = this.#backends.activeRemote;
            if (
                !known.personal &&
                (!link || link.backendId === 'local' || !knownBackend) &&
                remote &&
                isConnected(remote)
            ) {
                const name = input.name || known.name;
                try {
                    const linked = await prepareRemoteSpace(this.#backends, remote, name, input.teamId);
                    try {
                        await this.transport.linkProjectToBackend(known.id, linked);
                    } catch (error) {
                        await discardSpace(this.#backends, linked);
                        throw error;
                    }
                } catch (error) {
                    return {
                        ok: false,
                        requestId: 'unsent',
                        error: {
                            code: 'unavailable',
                            message:
                                error instanceof Error ? error.message : m.desktop_connections_backend_unavailable(),
                        },
                    };
                }
                await this.#backends.refreshWorker();
            }
            if (select) this.selectProject(known.id);
            return { ok: true, requestId: 'existing', data: { project: known, existing: true } };
        }
        if (this.#backends?.available) {
            try {
                const name = input.name || input.folders[0]?.split(/[\\/]/).filter(Boolean).at(-1);
                if (!name) throw new Error('Enter a Space name');
                const remote = this.#backends.activeRemote;
                if (!remote || !isConnected(remote)) throw new Error(m.desktop_connections_backend_unavailable());
                backend = await prepareRemoteSpace(this.#backends, remote, name, input.teamId);
            } catch (error) {
                return {
                    ok: false,
                    requestId: 'unsent',
                    error: {
                        code: 'unavailable',
                        message: error instanceof Error ? error.message : m.desktop_connections_backend_unavailable(),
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

        await this.#discardUnusedSpace(backend, result);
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

        if (backend) void this.syncProjectFolders(project);

        return { ...result, data: { project, existing: existing === true } };
    }

    /** Takes away the cloud Space made for a project the daemon then did not add, or already had. */
    async #discardUnusedSpace(
        space: { backendId: string; spaceId: string } | undefined,
        result: CommandResult
    ): Promise<void> {
        if (!space || !this.#backends) return;
        if (!result.ok || (result.data as { existing?: boolean }).existing) await discardSpace(this.#backends, space);
    }

    /** Reconciles the local Space's folder names and portable `origin` git URLs with its linked backend. */
    async syncProjectFolders(
        target: ProjectId | Pick<Project, 'id' | 'folders' | 'personal'>,
        options?: { removedFolderNames?: readonly string[] }
    ): Promise<void> {
        if (!this.#backends || this.disposed) return;
        const projectId = typeof target === 'string' ? target : target.id;
        const binding = this.workspaceBindingFor(projectId);
        const session = this.sessionForTransport(binding.transport);
        if (!session || binding.status !== 'connected') return;
        const project =
            typeof target === 'string'
                ? session.projects.find(candidate => candidate.id === binding.nativeProjectId)
                : target;
        if (!project) return;
        const linkOf = (id: ProjectId) =>
            session.spaceLinks.find(link => link.projectId === id) ??
            (session === this.primarySession ? this.#backends?.linkOf(id) : undefined);
        const isAttaching = () => {
            const link = linkOf(project.id);
            return link && this.#attachingSpaceFolders.has(JSON.stringify([link.backendId, link.spaceId]));
        };
        if (isAttaching()) return;
        const infos = await binding.transport.getProjectsInfo?.(project.id).catch(() => undefined);
        if (this.disposed || isAttaching()) return;
        const info = infos?.find(candidate => candidate.projectId === project.id) ?? infos?.[0];
        const folderRemoteUrls = new Map(
            (info?.folders ?? []).map(folder => [folder.folderId, portableGitUrl(folder.remoteUrl)])
        );
        await syncLocalSpaceFolders({
            backends: this.#backends,
            transport: binding.transport,
            linkOf,
            project,
            folderRemoteUrls,
            goneFolderIds: goneFolderIds(info),
            removedFolderNames: options?.removedFolderNames,
            refreshSource: () => {
                const source = session.states.get(project.id)?.source;
                if (source?.loaded) void source.refresh({ force: true });
            },
        });
    }

    async #syncLinkedSpaceIcon(backends: Backends, project: Project, link: WorkerBackendLink): Promise<void> {
        if (this.cloudOnly || project.personal || project.settings?.icon === NO_PROJECT_ICON) return;
        const conn = backends.connectionOfBackend(link.backendId);
        if (!conn || !isConnected(conn)) return;
        const syncKey = `${conn.id}:${link.backendId}:${link.spaceId}:${project.settings?.icon ?? 'auto'}`;
        if (this.#syncedSpaceIcons.has(syncKey)) return;
        this.#syncedSpaceIcons.add(syncKey);

        try {
            const space = await backends
                .request<BackendSpace>(conn.id, 'GET', `/v1/spaces/${encodeURIComponent(link.spaceId)}`)
                .catch(() => undefined);
            if (space?.iconUpdatedAt != null || this.disposed) return;
            let binary: { bytes: ArrayBuffer; mediaType: string } | null = null;
            if (project.settings?.icon) {
                binary = dataUrlToBinary(project.settings.icon);
            } else {
                const blob = await this.transportFor({ projectId: project.id })
                    .getProjectIcon(project.id)
                    .catch(() => undefined);
                if (blob) binary = await blobToBinary(blob);
            }
            if (!binary || this.disposed) return;
            const currentLink = backends.linkOf(project.id);
            const currentConn = backends.connectionOfBackend(link.backendId);
            if (
                currentLink?.backendId !== link.backendId ||
                currentLink.spaceId !== link.spaceId ||
                !currentConn ||
                !isConnected(currentConn)
            )
                return;
            await backends.uploadBinary(
                currentConn.id,
                'PUT',
                `/v1/spaces/${encodeURIComponent(link.spaceId)}/icon`,
                binary
            );
        } catch {
            // Best-effort backfill of existing local Space icon to cloud; allow retry on failure.
            this.#syncedSpaceIcons.delete(syncKey);
        }
    }

    #externalProjectIcon(projectId: ProjectId) {
        const backends = this.#backends;
        if (!backends) return undefined;
        let choice = this.allSharedSpaces.find(c => keyOf(c) === projectId);
        if (!choice && projectId.startsWith('[')) {
            try {
                const parsed = JSON.parse(projectId) as unknown;
                if (
                    Array.isArray(parsed) &&
                    typeof parsed[0] === 'string' &&
                    typeof parsed[1] === 'string' &&
                    typeof parsed[3] === 'string'
                ) {
                    const connection = backends.connectionOf(parsed[0]);
                    const space = this.allBackendSpaces.get(`${parsed[1]}:${parsed[3]}`);
                    if (connection && connection.backendId === parsed[1] && space) {
                        choice = { connection, space };
                    }
                }
            } catch {
                // Ignore non-JSON project IDs.
            }
        }
        if (!choice || choice.space.personal) return undefined;
        if (choice.space.iconUpdatedAt != null) {
            return {
                cacheKey: `backend:${choice.space.id}:${choice.space.iconUpdatedAt}`,
                read: async () => {
                    try {
                        const res = await backends.readBinary(
                            choice.connection.id,
                            `/v1/spaces/${encodeURIComponent(choice.space.id)}/icon`
                        );
                        return new Blob([res.bytes], { type: res.mediaType });
                    } catch (error) {
                        if (error instanceof BackendRequestError && error.status === 404) return undefined;
                        throw error;
                    }
                },
            };
        }
        const binding = this.panelPlaceBinding(projectId);
        const boundFolder = binding?.state?.project.folders[0]?.path;
        if (!binding?.state || !boundFolder) return undefined;
        const stateId = binding.state.id;
        const placeTransport = binding.transport;
        return {
            cacheKey: `place:${stateId}:${boundFolder}`,
            read: () => placeTransport.getProjectIcon(stateId),
        };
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

    /** Provisions (or finds) a Space project on an enrolled machine and opens its project state ready for drafts/panels. */
    ensureEnrolledSpace({
        connectionId,
        machineId,
        backendId,
        spaceId,
        folderIds,
    }: {
        connectionId: string;
        machineId: string;
        backendId?: string;
        spaceId: string;
        folderIds?: readonly string[];
    }): Promise<EnsuredSpace> {
        if (this.remoteDevicesPaused) return Promise.reject(new Error(m.desktop_connections_remote_devices_paused()));
        const revision = this.#remoteDevicesRevision;
        const daemonId = enrolledDaemonId(connectionId, machineId);
        const normalizedFolderIds = folderIds?.length ? [...new Set(folderIds)].sort() : undefined;
        const key = `${daemonId}:${spaceId}:${normalizedFolderIds?.join(',') ?? 'all'}`;
        const inflight = this.#enrolledEnsuring.get(key);
        if (inflight) return inflight;

        const work = (async () => {
            if (!this.#backends) throw new Error('Backends are unavailable');
            const existingEntry = this.daemons.entryOf(daemonId);
            if (existingEntry && existingEntry.status !== 'connected') {
                this.daemons.applyWorkspaceStatus({ daemonId, status: 'connecting' });
            }
            let ensureSucceeded = false;
            try {
                const ensured = await this.#backends.request<BackendSpaceEnsureResult>(
                    connectionId,
                    'POST',
                    `/v1/machines/${machineId}/spaces/${spaceId}/ensure`,
                    normalizedFolderIds ? { folderIds: normalizedFolderIds } : {}
                );
                if (revision !== this.#remoteDevicesRevision)
                    throw new Error(m.desktop_connections_remote_devices_paused());
                ensureSucceeded = true;
                const peer = await this.openEnrolledDaemon({ connectionId, machineId, backendId });
                if (peer.phase !== 'ready') throw new Error(peer.loadError || 'This remote machine is unavailable');
                if (normalizedFolderIds || !peer.projects.some(candidate => candidate.id === ensured.projectId)) {
                    await this.#resyncPeer(peer);
                }
                const project = peer.projects.find(candidate => candidate.id === ensured.projectId);
                if (!project) throw new Error('The provisioned Space project was not reported by the machine');
                const state = await this.#ensurePeerProjectLoaded(peer, project);
                if (revision !== this.#remoteDevicesRevision)
                    throw new Error(m.desktop_connections_remote_devices_paused());
                return { peer, project, state, folders: ensured.folders ?? [] };
            } catch (error) {
                if (revision !== this.#remoteDevicesRevision) throw error;
                const message = error instanceof Error ? error.message : 'This remote machine is unavailable';
                if (ensureSucceeded || isMachineConnectivityError(error)) {
                    const status = this.daemons.entryOf(daemonId)?.status;
                    if (status !== 'revoked' && status !== 'failed') {
                        this.daemons.applyWorkspaceStatus({ daemonId, status: 'offline', error: message });
                    }
                } else if (this.daemons.entryOf(daemonId)?.status === 'connecting') {
                    // The machine responded with a Space-level provisioning error (e.g. git clone failure), so re-probe its actual connectivity instead of marking it offline.
                    void this.openEnrolledDaemon({ connectionId, machineId, backendId }).catch(() => undefined);
                }
                throw error;
            }
        })().finally(() => {
            if (this.#enrolledEnsuring.get(key) === work) this.#enrolledEnsuring.delete(key);
        });
        this.#enrolledEnsuring.set(key, work);
        return work;
    }

    /** Retries opening (and ensuring, when a Space needs provisioning) an enrolled daemon, including after a cold offline start. */
    async retryEnrolledDaemon(daemonId: string, uiProjectId?: ProjectId, folderIds?: readonly string[]): Promise<void> {
        if (this.remoteDevicesPaused) return;
        const revision = this.#remoteDevicesRevision;
        const session = this.enrolled.get(daemonId);
        const parsed = parseEnrolledDaemonId(daemonId);
        const connectionId = session?.connectionId ?? parsed?.connectionId;
        const machineId = session?.machineId ?? parsed?.machineId;
        if (!connectionId || !machineId) return;
        const space = uiProjectId ? this.spaceForUiProject(uiProjectId) : undefined;
        const backendId =
            session?.backendId ??
            this.daemons.entryOf(daemonId)?.backendId ??
            this.#backends?.connectionOf(connectionId)?.backendId ??
            space?.backendId;
        if (space) {
            let pending = this.#pendingSpaceEnsure.get(daemonId);
            if (!pending) {
                pending = new Map();
                this.#pendingSpaceEnsure.set(daemonId, pending);
            }
            pending.set(space.spaceId, {
                connectionId,
                machineId,
                backendId: backendId ?? space.backendId,
                spaceId: space.spaceId,
                ...(folderIds?.length && { folderIds: [...folderIds] }),
            });
        }
        this.daemons.applyWorkspaceStatus({ daemonId, status: 'connecting' });
        try {
            const peer = await this.openEnrolledDaemon({ connectionId, machineId, backendId: backendId ?? undefined });
            if (revision !== this.#remoteDevicesRevision) return;
            if (peer.phase !== 'ready') {
                const status = this.daemons.entryOf(daemonId)?.status;
                if (status !== 'revoked' && status !== 'connecting' && status !== 'failed') {
                    this.applyWorkspaceStatus({
                        daemonId,
                        status: 'offline',
                        error: peer.loadError || 'This remote machine is unavailable',
                    });
                }
                return;
            }
            await this.#flushPendingSpaceEnsure(peer);
        } catch (error) {
            if (revision !== this.#remoteDevicesRevision) return;
            const message = error instanceof Error ? error.message : 'This remote machine is unavailable';
            const status = this.daemons.entryOf(daemonId)?.status;
            if (status !== 'revoked' && status !== 'failed') {
                this.applyWorkspaceStatus({ daemonId, status: 'offline', error: message });
            }
        }
    }

    async #flushPendingSpaceEnsure(peer: EnrolledDaemonSession): Promise<void> {
        if (this.disposed || peer.phase !== 'ready' || this.enrolled.get(peer.daemonId) !== peer) return;
        const pending = this.#pendingSpaceEnsure.get(peer.daemonId);
        if (!pending || pending.size === 0) return;
        const items = [...pending.values()];
        this.#pendingSpaceEnsure.delete(peer.daemonId);
        for (const item of items) {
            if (this.disposed || peer.phase !== 'ready' || this.enrolled.get(peer.daemonId) !== peer) return;
            const link = peer.spaceLinks.find(
                candidate =>
                    (!item.backendId || candidate.backendId === item.backendId) && candidate.spaceId === item.spaceId
            );
            const project = link && peer.projects.find(candidate => candidate.id === link.projectId);
            if (project && !item.folderIds?.length) {
                await this.#ensurePeerProjectLoaded(peer, project);
            } else if (this.#backends) {
                await this.ensureEnrolledSpace(item);
            }
        }
    }

    /** Opens (or reuses) a live enrolled daemon session, loads its snapshot & active Space states, and subscribes to its feed. */
    async openEnrolledDaemon({
        connectionId,
        machineId,
        backendId,
    }: {
        connectionId: string;
        machineId: string;
        backendId?: string;
    }): Promise<EnrolledDaemonSession> {
        if (this.remoteDevicesPaused) throw new Error(m.desktop_connections_remote_devices_paused());
        const revision = this.#remoteDevicesRevision;
        const targetDaemonId = enrolledDaemonId(connectionId, machineId);
        const existingEarly = this.enrolled.get(targetDaemonId);
        const existingEntry = this.daemons.entryOf(targetDaemonId);
        if (
            existingEarly &&
            existingEarly.phase === 'ready' &&
            existingEntry?.status === 'connected' &&
            existingEarly.transport === existingEntry.transport
        ) {
            return existingEarly;
        }
        const openingToken = Symbol('opening');
        runInAction(() => {
            this.#openingEnrolledTokens.set(targetDaemonId, openingToken);
        });
        try {
            const entry = await this.daemons.openEnrolled({ connectionId, machineId, backendId });
            if (revision !== this.#remoteDevicesRevision)
                throw new Error(m.desktop_connections_remote_devices_paused());
            const existing = this.enrolled.get(entry.daemonId);
            if (existing && existing.phase === 'ready' && existing.transport === entry.transport) return existing;
            const inflight = this.#enrolledConnecting.get(entry.daemonId);
            if (inflight && existing?.transport === entry.transport) return await inflight;

            const entryStatus = this.daemons.entryOf(entry.daemonId)?.status ?? entry.status;
            // Never tear down an existing peer's cached Space states or 30s offline grace timer when a retry is still non-connected.
            if (existing && entryStatus !== 'connected') {
                if (entry.transport !== existing.transport) entry.transport.close?.();
                if (entryStatus === 'connecting') return existing;
                runInAction(() => {
                    existing.phase = 'unreachable';
                    existing.loadError =
                        entry.error ??
                        (entryStatus === 'revoked' ? 'Workspace access was revoked' : 'This machine is offline');
                });
                return existing;
            }

            const replaced = Boolean(existing && existing.transport !== entry.transport);
            const resuming = existing && !replaced ? this.#resumePeer(existing) : undefined;
            if (existing && resuming) {
                await resuming;
                return existing;
            }
            const resyncing = existing && !replaced ? this.#peerResyncing.get(existing.daemonId) : undefined;
            if (
                existing &&
                resyncing?.peer === existing &&
                resyncing.seq === this.#peerResyncSeq.get(existing.daemonId)
            ) {
                // The device is resyncing already over this transport: one full reload per reconnect.
                await resyncing.promise;
                return existing;
            }
            if (existing && replaced) this.#disposePeer(existing);
            const makePeer = (): EnrolledDaemonSession =>
                new DaemonSession(
                    entry.daemonId,
                    'enrolled',
                    entry.transport,
                    this.#gatedTransport(entry.daemonId),
                    connectionId,
                    machineId,
                    backendId,
                    this.#storage
                ) as EnrolledDaemonSession;
            const peer: EnrolledDaemonSession = existing && !replaced ? existing : makePeer();
            runInAction(() => {
                if (existing && !replaced) {
                    peer.phase = 'loading';
                    peer.loadError = '';
                } else {
                    this.enrolled.set(peer.daemonId, peer);
                    if (peer instanceof DaemonSession) this.daemons.registerSession(peer);
                }
            });

            const currentStatus = this.daemons.entryOf(peer.daemonId)?.status ?? entry.status;
            if (currentStatus === 'connecting') {
                return peer;
            }
            if (currentStatus !== 'connected') {
                runInAction(() => {
                    peer.phase = 'unreachable';
                    peer.loadError =
                        entry.error ??
                        (currentStatus === 'revoked' ? 'Workspace access was revoked' : 'This machine is offline');
                });
                return peer;
            }

            const connect = (async () => {
                try {
                    const snapshot = await peer.gatedTransport.getRootSnapshot();
                    if (
                        this.disposed ||
                        this.enrolled.get(peer.daemonId) !== peer ||
                        this.daemons.entryOf(peer.daemonId)?.status !== 'connected'
                    ) {
                        return peer;
                    }
                    homeFolder.setFor(peer.transport, snapshot.home);
                    homeFolder.setFor(peer.gatedTransport, snapshot.home);
                    clearTimeout(peer.offlineStaleTimer);
                    peer.offlineStaleTimer = undefined;
                    runInAction(() => {
                        peer.phase = 'ready';
                        peer.loadError = '';
                        peer.offlineStale = false;
                        peer.home = snapshot.home;
                        peer.projects = keepEqual(peer.projects, sortProjects(snapshot.projects));
                        peer.spaceLinks = keepEqual(peer.spaceLinks, snapshot.spaceLinks ?? []);
                        if (peer instanceof DaemonSession) {
                            peer.setWorktreeStart(snapshot.worktreeStart ?? 'base');
                            peer.setAutopilotProfiles(snapshot.autopilotProfiles ?? {});
                        }
                        peer.cursor = snapshot.cursor;
                    });
                    this.#indexPeerProjects(peer);
                    runInAction(() => {
                        this.activity.applyPeerSnapshot(
                            peer.daemonId,
                            snapshot.activity,
                            peer.projects,
                            snapshot.cursor
                        );
                    });
                    this.#followPeer(peer, snapshot.cursor);
                    void this.refreshPeerAgents(peer);
                    this.#syncLoadedPeerProjects(peer, Boolean(existing && !replaced));
                    void peer.streams.reloadAll().catch(() => undefined);
                } catch (error) {
                    runInAction(() => {
                        peer.phase = 'unreachable';
                        peer.loadError = error instanceof Error ? error.message : String(error);
                    });
                }
                return peer;
            })().finally(() => {
                if (this.#enrolledConnecting.get(peer.daemonId) === connect)
                    this.#enrolledConnecting.delete(peer.daemonId);
            });

            this.#enrolledConnecting.set(peer.daemonId, connect);
            const ready = await connect;
            if (revision !== this.#remoteDevicesRevision)
                throw new Error(m.desktop_connections_remote_devices_paused());
            return ready;
        } finally {
            runInAction(() => {
                if (this.#openingEnrolledTokens.get(targetDaemonId) === openingToken) {
                    this.#openingEnrolledTokens.delete(targetDaemonId);
                }
            });
        }
    }

    async refreshPeerAgents(peer: EnrolledDaemonSession): Promise<void> {
        return (
            peer.refreshAgents?.(() => !this.disposed && this.enrolled.get(peer.daemonId) === peer) ?? Promise.resolve()
        );
    }

    async #restorePendingEnrolledSelection(pending: SelectedProjectRecord): Promise<void> {
        const parsed = parseEnrolledDaemonId(pending.daemonId);
        if (!parsed) return;
        const token = Symbol('restore');
        runInAction(() => {
            this.#restoringPendingTokens.set(pending.daemonId, token);
        });
        try {
            const backends = this.#backends;
            if (backends && !backends.loaded) {
                await when(() => backends.loaded || this.disposed);
            }
            if (this.disposed || this.#pendingSelection?.daemonId !== pending.daemonId) return;
            const connection = backends?.connectionOf(parsed.connectionId);
            if (!connection || connection.status !== 'connected') {
                this.daemons.applyWorkspaceStatus({
                    daemonId: pending.daemonId,
                    status: 'offline',
                    error: 'Connect to the collaboration backend to open this Space',
                });
                return;
            }
            try {
                const peer = await this.openEnrolledDaemon({
                    connectionId: parsed.connectionId,
                    machineId: parsed.machineId,
                    backendId: connection.backendId ?? undefined,
                });
                if (this.disposed || this.#pendingSelection?.daemonId !== pending.daemonId) return;
                if (this.cloudOnly && this.#sharedReading) {
                    await this.#sharedReading.catch(() => undefined);
                    if (this.disposed || this.#pendingSelection?.daemonId !== pending.daemonId) return;
                }
                const uiProjectId = this.#resolveUiProjectForPending(peer, pending.projectId);
                if (uiProjectId) {
                    this.selectProject(uiProjectId, { instant: true, daemonId: peer.daemonId });
                } else if (this.daemons.entryOf(pending.daemonId)?.status !== 'failed') {
                    this.daemons.applyWorkspaceStatus({
                        daemonId: pending.daemonId,
                        status: 'offline',
                        error: 'This remote Space is no longer available on this machine',
                    });
                }
            } catch (error) {
                this.daemons.applyWorkspaceStatus({
                    daemonId: pending.daemonId,
                    status: 'offline',
                    error: error instanceof Error ? error.message : 'This remote machine is unavailable',
                });
            }
        } finally {
            runInAction(() => {
                if (this.#restoringPendingTokens.get(pending.daemonId) === token) {
                    this.#restoringPendingTokens.delete(pending.daemonId);
                }
            });
        }
        if (
            this.cloudOnly &&
            !this.disposed &&
            this.#pendingSelection?.daemonId === pending.daemonId &&
            this.selectedProjectId === pending.projectId &&
            !this.#states.has(pending.projectId) &&
            !this.#enrolledUiStates.has(pending.projectId) &&
            this.sharedSpaces.some(choice => keyOf(choice) === pending.projectId)
        ) {
            this.selectProject(pending.projectId, { instant: true, daemonId: pending.daemonId });
        }
    }

    #resolveUiProjectForPending(peer: EnrolledDaemonSession, targetProjectId: ProjectId): ProjectId | undefined {
        if (this.navigationProjects.some(project => project.id === targetProjectId)) return targetProjectId;
        const link = peer.spaceLinks.find(candidate => candidate.projectId === targetProjectId);
        if (!link) return undefined;
        const local = this.projects.find(project => {
            const own = this.#backends?.linkOf(project.id);
            return own?.backendId === link.backendId && own?.spaceId === link.spaceId;
        });
        if (local) return local.id;
        const shared = this.allSharedSpaces.find(
            choice => choice.connection.backendId === link.backendId && choice.space.id === link.spaceId
        );
        return shared ? keyOf(shared) : undefined;
    }

    #indexPeerProjects(peer: EnrolledDaemonSession): void {
        for (const project of peer.projects) {
            if (!this.projects.some(local => local.id === project.id) && !this.#projectDaemons.has(project.id)) {
                this.#projectDaemons.set(project.id, peer.daemonId);
            }
        }
    }

    async #ensurePeerProjectLoaded(peer: EnrolledDaemonSession, project: Project): Promise<ProjectState> {
        let state = peer.states.get(project.id);
        const created = !state;
        if (!state) {
            state = new ProjectState(peer.gatedTransport, project, snapshot =>
                this.#onProjectSnapshot(peer.daemonId, snapshot)
            );
            this.#syncPeerSource(peer, state);
            runInAction(() => {
                peer.states.set(project.id, state!);
            });
        }
        if (created || state.status === 'failed') {
            const loaded = await state.load();
            if (loaded) this.#indexPeerState(peer, state);
        }
        return state;
    }

    #clearProjectIndexes(projectId: ProjectId, daemonId: string, state?: ProjectState): void {
        if (this.#projectDaemons.get(projectId) === daemonId) this.#projectDaemons.delete(projectId);
        if (!state) return;
        for (const chat of state.chats.values()) {
            if (this.#chatDaemons.get(chat.id) === daemonId) this.#chatDaemons.delete(chat.id);
            if (chat.workspace?.id && this.#workspaceDaemons.get(chat.workspace.id) === daemonId) {
                this.#workspaceDaemons.delete(chat.workspace.id);
            }
        }
        for (const runId of state.runs.keys()) {
            if (this.#runDaemons.get(runId) === daemonId) this.#runDaemons.delete(runId);
        }
    }

    #indexPeerState(peer: EnrolledDaemonSession, state: ProjectState): void {
        if (this.enrolled.get(peer.daemonId) !== peer) return;
        for (const chat of state.chats.values()) {
            this.#chatDaemons.set(chat.id, peer.daemonId);
            if (chat.workspace?.id) this.#workspaceDaemons.set(chat.workspace.id, peer.daemonId);
        }
        for (const runId of state.runs.keys()) {
            this.#runDaemons.set(runId, peer.daemonId);
        }
    }

    #followPeer(peer: EnrolledDaemonSession, cursor: number): void {
        peer.follow?.(
            cursor,
            event => {
                // An event is an answer too, and the state it changes has to be there for it.
                this.#showResumedPeer(peer);
                this.#handleSessionEvent(peer, event);
            },
            status => {
                if (status === 'connected') this.#showResumedPeer(peer);
                else if (status === 'resync')
                    void this.#resyncPeer(peer).finally(() => this.#finishResume(peer.daemonId));
            }
        );
    }

    #handleSessionEvent(session: DaemonSession | EnrolledDaemonSession, event: ClowdyEvent): void {
        const { data } = event;
        const peer = session === this.primarySession ? undefined : (session as EnrolledDaemonSession);
        if (!peer) {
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
        }
        runInAction(() => {
            if (peer?.phase === 'ready' && this.activity.peerAcceptsEvent(peer.daemonId, event.cursor)) {
                this.#activityEvent?.(event, this, peer.daemonId);
            }
            if (peer) this.activity.applyPeerEvent(peer.daemonId, event);
            if (data.type === 'project.upserted') {
                const known = session.projects.some(project => project.id === data.project.id);
                session.projects = sortProjects(
                    known
                        ? session.projects.map(project => (project.id === data.project.id ? data.project : project))
                        : [...session.projects, data.project]
                );
                if (peer) this.#indexPeerProjects(peer);
                else if (!known && !this.selectedProjectId) this.selectProject(data.project.id);
            } else if (data.type === 'project.deleted') {
                if (peer) {
                    const dropped = peer.states.get(event.projectId);
                    if (dropped) {
                        peer.streams.forget([...dropped.runs.keys()]);
                        dropped.source?.dispose();
                    }
                    this.#clearProjectIndexes(event.projectId, peer.daemonId, dropped);
                    this.#uiOrderSync.delete(`${peer.daemonId}\0${event.projectId}`);
                    if (this.#enrolledUiStates.get(event.projectId) === dropped)
                        this.#enrolledUiStates.delete(event.projectId);
                    peer.states.delete(event.projectId);
                    peer.projects = peer.projects.filter(project => project.id !== event.projectId);
                } else {
                    this.#dropProject(event.projectId);
                }
            } else if (data.type === 'stream.truncated') {
                if (peer) {
                    for (const runId of data.removedRunIds) {
                        if (this.#runDaemons.get(runId) === peer.daemonId) this.#runDaemons.delete(runId);
                    }
                }
            } else if (data.type === 'chat.deleted') {
                composerDraftSync.forgetChat(data.chatId);
                if (peer) {
                    this.#chatDaemons.delete(data.chatId);
                    for (const runId of data.runIds) this.#runDaemons.delete(runId);
                }
            } else if (data.type === 'composerDraft.upserted') {
                this.#draftSyncProjects.add(`${session.daemonId}\0${event.projectId}`);
                composerDraftSync.applyRemoteDraft(data.draft, session.daemonId);
            } else if (data.type === 'composerDraft.deleted') {
                composerDraftSync.applyRemoteDelete(data.key, session.daemonId, event.projectId);
            } else if (data.type === 'newChatDraft.upserted') {
                const stampedDaemonId = this.#isLocalDaemon(session.daemonId) ? undefined : session.daemonId;
                this.#draftSyncProjects.add(`${session.daemonId}\0${event.projectId}`);
                this.projectUi(event.projectId).applyRemoteNewChatDraft(data.draft, stampedDaemonId, session.daemonId);
            } else if (data.type === 'newChatDraft.deleted') {
                this.projectUi(event.projectId).applyRemoteNewChatDraftDelete(
                    data.draftId,
                    session.daemonId,
                    event.projectId
                );
            } else if (data.type === 'projectOrder.upserted') {
                this.#applyRemoteProjectUiOrder(session.daemonId, event.projectId, data.uiOrder);
            } else if (data.type === 'chat.upserted') {
                if (peer) {
                    this.#chatDaemons.set(data.chat.id, peer.daemonId);
                    if (data.chat.workspace?.id) this.#workspaceDaemons.set(data.chat.workspace.id, peer.daemonId);
                }
            } else if (data.type === 'run.upserted') {
                if (peer) this.#runDaemons.set(data.run.id, peer.daemonId);
            } else if (data.type === 'notice') {
                if (event.cursor > session.cursor) {
                    this.#notify?.({
                        level: data.level,
                        text: peer ? `${this.daemonLabel(session.daemonId)}: ${data.text}` : data.text,
                    });
                }
            } else if (data.type === 'skills.changed') {
                this.skillsRevision++;
            } else if (data.type === 'mcp.changed') {
                this.mcpRevision++;
            } else if (data.type === 'backend.taskUpdate' && peer && event.cursor > peer.cursor) {
                // The board of the Space can be open separately from the project on the enrolled device.
                for (const state of this.#states.values()) {
                    const source = state.source;
                    if (source?.connection?.id === peer.connectionId) source.applyAgentTaskUpdate(data);
                }
            }
            session.applyEvent?.(event, () => !this.disposed && (!peer || this.enrolled.get(peer.daemonId) === peer));
            if (!peer) {
                this.#feedCursor = session.cursor;
                if (this.#activityTargetCursor !== undefined && this.#feedCursor >= this.#activityTargetCursor) {
                    this.#activityTargetCursor = undefined;
                    this.#activityRefreshing = false;
                    this.activity.resyncing = false;
                }
            }
        });
    }

    /**
     * One resync per device at a time: a reconnect reports itself several ways (the workspace status, the feed's `resync`, an open that
     * retries), and each used to reload the whole device. A call while a resync of the same session runs, or while `openEnrolledDaemon`
     * still loads it, joins that work instead. A cancelled resync (the device went offline, or was replaced) is not joined, and `supersede`
     * (the device's address changed) starts over.
     */
    #resyncPeer(peer: EnrolledDaemonSession, { supersede = false }: { supersede?: boolean } = {}): Promise<void> {
        const running = this.#peerResyncing.get(peer.daemonId);
        if (!supersede && running && running.peer === peer && running.seq === this.#peerResyncSeq.get(peer.daemonId)) {
            return running.promise;
        }
        const connecting = this.#enrolledConnecting.get(peer.daemonId);
        if (!supersede && connecting && this.enrolled.get(peer.daemonId) === peer) {
            return connecting.then(() => {
                // The open this joined failed while the device still reports connected: retry as a failed resync would.
                if (
                    this.disposed ||
                    this.enrolled.get(peer.daemonId) !== peer ||
                    peer.phase === 'ready' ||
                    this.daemons.entryOf(peer.daemonId)?.status !== 'connected'
                ) {
                    return;
                }
                clearTimeout(peer.resyncTimer);
                peer.resyncTimer = setTimeout(() => void this.#resyncPeer(peer), RESYNC_RETRY_MS);
            });
        }
        const seq = (this.#peerResyncSeq.get(peer.daemonId) ?? 0) + 1;
        const promise = this.#runPeerResync(peer, seq).finally(() => {
            if (this.#peerResyncing.get(peer.daemonId)?.promise === promise) this.#peerResyncing.delete(peer.daemonId);
        });
        this.#peerResyncing.set(peer.daemonId, { peer, seq, promise });
        return promise;
    }

    async #runPeerResync(peer: EnrolledDaemonSession, seq: number): Promise<void> {
        this.#peerResyncSeq.set(peer.daemonId, seq);
        const active = () =>
            !this.disposed &&
            this.enrolled.get(peer.daemonId) === peer &&
            this.#peerResyncSeq.get(peer.daemonId) === seq &&
            this.daemons.entryOf(peer.daemonId)?.status === 'connected';
        if (!active()) return;
        this.#peerResumeCursors.delete(peer.daemonId);
        try {
            const snapshot = await peer.resync?.(active, current => {
                homeFolder.setFor(peer.transport, current.home);
                homeFolder.setFor(peer.gatedTransport, current.home);
                runInAction(() => {
                    for (const [id, state] of [...peer.states.entries()]) {
                        if (!current.projects.some(project => project.id === id)) {
                            peer.streams.forget([...state.runs.keys()]);
                            state.source?.dispose();
                            this.#clearProjectIndexes(id, peer.daemonId, state);
                            if (this.#enrolledUiStates.get(id) === state) this.#enrolledUiStates.delete(id);
                            peer.states.delete(id);
                        }
                    }
                    for (const project of peer.projects) {
                        if (
                            !current.projects.some(candidate => candidate.id === project.id) &&
                            this.#projectDaemons.get(project.id) === peer.daemonId
                        ) {
                            this.#projectDaemons.delete(project.id);
                        }
                    }
                });
            });
            if (!snapshot) return;
            clearTimeout(peer.offlineStaleTimer);
            peer.offlineStaleTimer = undefined;
            runInAction(() => {
                peer.phase = 'ready';
                peer.loadError = '';
                peer.offlineStale = false;
                peer.home = snapshot.home;
                peer.projects = keepEqual(peer.projects, sortProjects(snapshot.projects));
                peer.spaceLinks = keepEqual(peer.spaceLinks, snapshot.spaceLinks ?? []);
                if (peer instanceof DaemonSession) {
                    peer.setWorktreeStart(snapshot.worktreeStart ?? 'base');
                    peer.setAutopilotProfiles(snapshot.autopilotProfiles ?? {});
                }
                peer.cursor = snapshot.cursor;
                this.activity.applyPeerSnapshot(peer.daemonId, snapshot.activity, peer.projects, snapshot.cursor);
            });
            this.#indexPeerProjects(peer);
            for (const state of peer.states.values()) {
                this.#syncPeerSource(peer, state);
                this.#indexPeerState(peer, state);
            }
            this.#syncLoadedPeerProjects(peer, false);
            this.#followPeer(peer, snapshot.cursor);
            void this.refreshPeerAgents(peer);
            void peer.models.reloadOpened(undefined, { background: true });
            peer.github.changed();
            peer.gitlab.changed();
            void this.#flushPendingSpaceEnsure(peer).catch(() => undefined);
        } catch (error) {
            if (!active()) return;
            if (isMachineConnectivityError(error)) {
                this.applyWorkspaceStatus({
                    daemonId: peer.daemonId,
                    status: 'offline',
                    error: error instanceof Error ? error.message : 'This machine is offline',
                });
                return;
            }
            clearTimeout(peer.resyncTimer);
            peer.resyncTimer = setTimeout(() => void this.#resyncPeer(peer), RESYNC_RETRY_MS);
        }
    }

    /** Updates an active daemon's loopback address without reloading the Electron window. */
    applyDaemonChange(payload: { daemonId?: string; url: string; token: string }): void {
        this.daemons.applyDaemonChange(payload);
        const daemonId = payload.daemonId ?? this.daemons.primaryId;
        if (daemonId === this.daemons.primaryId) {
            connectionLog(
                `The daemon moved to ${hostOf(payload.url)}; ${this.phase === 'unreachable' ? 'loading' : 'resyncing'}`
            );
            if (this.phase === 'unreachable') void this.load();
            else {
                void this.#resync();
                this.#armFeedRecovery();
            }
            return;
        }
        const peer = this.enrolled.get(daemonId);
        // A new address is a new connection: what was read over the old one is superseded, not joined.
        if (peer) void this.#resyncPeer(peer, { supersede: true });
    }

    /**
     * The one recovery path after the computer wakes (`resume`), the network comes back (`online`) or a browser tab shows again
     * (`visible`). A full wake probes or reconnects every transport and retries offline devices; a `visible` wake only probes the
     * transports (a tab back from sleep may get no `online` event), never retries devices. Wakes are coalesced: the first runs at once, the
     * ones that follow within `WAKE_DEBOUNCE_MS` run once at the end of the window, as full when any of them was. Only one device retry per
     * `ENROLLED_RETRY_COOLDOWN_MS` skips the per-device cooldown, so repeated wakes cause no burst of forced retries.
     */
    wake(reason: WakeReason = 'resume'): void {
        if (this.disposed) return;
        const full = reason !== 'visible';
        if (this.#wakeTimer !== undefined) {
            this.#wakeQueued = this.#wakeQueued === 'full' || full ? 'full' : 'probe';
            return;
        }
        this.#runWake(full);
        this.#wakeTimer = setTimeout(() => this.#endWakeWindow(), WAKE_DEBOUNCE_MS);
    }

    #endWakeWindow(): void {
        this.#wakeTimer = undefined;
        const queued = this.#wakeQueued;
        this.#wakeQueued = undefined;
        if (!queued || this.disposed) return;
        this.#runWake(queued === 'full');
        this.#wakeTimer = setTimeout(() => this.#endWakeWindow(), WAKE_DEBOUNCE_MS);
    }

    #runWake(full: boolean): void {
        this.transport.wake?.();
        for (const entry of this.daemons.entries.values()) {
            if (entry.transport !== this.transport) entry.transport.wake?.();
        }
        if (full && this.#hasOfflineEnrolledPeers()) {
            const now = Date.now();
            const force = now - this.#forcedRetryAt >= ENROLLED_RETRY_COOLDOWN_MS;
            if (force) this.#forcedRetryAt = now;
            this.retryOfflineEnrolledDaemons(force);
        }
        if (this.cloudOnly) {
            this.scheduleSharedRefresh({ directory: true });
        }
    }

    #syncLoadedPeerProjects(peer: EnrolledDaemonSession, reloadExisting: boolean): void {
        if (reloadExisting) {
            for (const state of peer.states.values()) {
                if (!peer.projects.some(project => project.id === state.id)) continue;
                void state.load().then(loaded => {
                    if (loaded) this.#indexPeerState(peer, state);
                });
            }
        }
        const orderedProjects = this.selectedProjectId
            ? [
                  ...this.navigationProjects.filter(project => project.id === this.selectedProjectId),
                  ...this.navigationProjects.filter(project => project.id !== this.selectedProjectId),
              ]
            : this.navigationProjects;
        for (const uiProject of orderedProjects) {
            const space = this.spaceForUiProject(uiProject.id);
            if (!space) continue;
            const link = peer.spaceLinks.find(
                candidate => candidate.backendId === space.backendId && candidate.spaceId === space.spaceId
            );
            const remoteProject = link && peer.projects.find(candidate => candidate.id === link.projectId);
            if (remoteProject && this.#states.has(uiProject.id)) {
                void this.#ensurePeerProjectLoaded(peer, remoteProject);
            }
        }
    }

    #hasOfflineEnrolledPeers(): boolean {
        for (const entry of this.daemons.entries.values()) {
            if (entry.kind === 'enrolled' && entry.status === 'offline') return true;
        }
        for (const peer of this.enrolled.values()) {
            if (peer.phase === 'unreachable' && this.daemons.entryOf(peer.daemonId)?.status !== 'revoked') return true;
        }
        return false;
    }

    /** Retries offline/unreachable enrolled daemons when backend directory says they are online or on an explicit wake. */
    retryOfflineEnrolledDaemons(force = false): void {
        if (this.disposed || this.remoteDevicesPaused || !this.#backends) return;
        const now = Date.now();
        const uiProjectId = this.selectedProjectId ?? undefined;
        for (const entry of this.daemons.entries.values()) {
            if (entry.kind !== 'enrolled') continue;
            const peer = this.enrolled.get(entry.daemonId);
            const isOffline = entry.status === 'offline' || peer?.phase === 'unreachable';
            if (!isOffline || entry.status === 'revoked' || this.isEnrolledDaemonConnecting(entry.daemonId)) continue;
            const parsed = parseEnrolledDaemonId(entry.daemonId);
            if (!parsed) continue;
            const conn = this.#backends.connectionOf(parsed.connectionId);
            if (!conn || !isConnected(conn)) continue;
            const dir = this.#backends.directories.get(conn.id);
            const machine = dir?.machines.find(candidate => candidate.id === parsed.machineId);
            if (machine && (!machine.online || machine.workspace?.access !== 'owner') && !force) continue;
            if (!force && now - (this.#enrolledRetryAt.get(entry.daemonId) ?? 0) < ENROLLED_RETRY_COOLDOWN_MS) continue;
            this.#enrolledRetryAt.set(entry.daemonId, now);
            void this.retryEnrolledDaemon(entry.daemonId, uiProjectId).catch(() => undefined);
        }
    }

    applyRemoteDevicesPaused(paused: boolean): void {
        if (this.disposed || this.cloudOnly || this.remoteDevicesPaused === paused) return;
        this.remoteDevicesPaused = paused;
        this.#remoteDevicesRevision++;
        this.daemons.setEnrolledPaused(paused);
        if (!paused) {
            this.#connectSpaceEnrolledPeers(this.selectedProjectId);
            return;
        }

        const selected = this.selectedProjectId;
        if (selected && this.projects.some(project => project.id === selected)) {
            const ui = this.ui.forProject(selected);
            const target =
                ui.checkout?.daemonId ??
                ui.draftDaemonId ??
                (ui.chatId ? this.#chatDaemons.get(ui.chatId) : undefined) ??
                (ui.runId ? this.#runDaemons.get(ui.runId) : undefined);
            if (target && !this.#isLocalDaemon(target)) ui.openChat(null);
        } else if (selected) {
            this.clearPendingSelection();
        }

        for (const peer of this.enrolled.values()) this.#disposePeer(peer);
        this.enrolled.clear();
        this.#openingEnrolledTokens.clear();
        this.#restoringPendingTokens.clear();
        this.#enrolledConnecting.clear();
        this.#enrolledEnsuring.clear();
        this.#enrolledRetryAt.clear();
        this.#pendingSpaceEnsure.clear();
    }

    #disposePeer(peer: EnrolledDaemonSession): void {
        this.#peerResumeCursors.delete(peer.daemonId);
        this.#finishResume(peer.daemonId);
        this.#peerResyncSeq.set(peer.daemonId, (this.#peerResyncSeq.get(peer.daemonId) ?? 0) + 1);
        peer.dispose?.();
        if (peer instanceof DaemonSession) this.daemons.unregisterSession(peer);
        peer.offlineStaleTimer = undefined;
        peer.transport.close?.();
        this.activity.dropPeer(peer.daemonId);
        for (const state of peer.states.values()) {
            this.#clearProjectIndexes(state.id, peer.daemonId, state);
            if (this.#enrolledUiStates.get(state.id) === state) this.#enrolledUiStates.delete(state.id);
            state.source?.dispose();
        }
        for (const project of peer.projects) {
            if (this.#projectDaemons.get(project.id) === peer.daemonId) this.#projectDaemons.delete(project.id);
            this.#uiOrderSync.delete(`${peer.daemonId}\0${project.id}`);
        }
    }

    #expireOfflinePeer(peer: EnrolledDaemonSession): void {
        this.#peerResumeCursors.delete(peer.daemonId);
        runInAction(() => {
            peer.offlineStale = true;
            this.activity.dropPeer(peer.daemonId);
            for (const [id, state] of [...peer.states.entries()]) {
                peer.streams.forget([...state.runs.keys()]);
                state.source?.dispose();
                if (this.#enrolledUiStates.get(id) === state) this.#enrolledUiStates.delete(id);
                peer.states.delete(id);
            }
        });
    }

    /**
     * Follows the feed again from where it stopped; `undefined` when there is nothing to go on from. The last known state stays hidden until the device answers: a discarded cursor answers
     * `resync` and never shows it, and what was missed comes right behind any other answer, so a chat deleted meanwhile is not shown for a round trip.
     */
    #resumePeer(peer: EnrolledDaemonSession): Promise<void> | undefined {
        const running = this.#peerResuming.get(peer.daemonId);
        if (running) return running.done;
        const cursor = this.#peerResumeCursors.get(peer.daemonId);
        if (cursor === undefined || peer.offlineStale || this.daemons.entryOf(peer.daemonId)?.status !== 'connected')
            return undefined;
        const { promise: done, resolve: finish } = Promise.withResolvers<void>();
        this.#peerResuming.set(peer.daemonId, { done, finish });
        this.#followPeer(peer, cursor);
        return done;
    }

    #showResumedPeer(peer: EnrolledDaemonSession): void {
        if (!this.#peerResuming.has(peer.daemonId) || !this.#peerResumeCursors.delete(peer.daemonId)) return;
        runInAction(() => {
            this.activity.resumePeer(peer.daemonId);
            clearTimeout(peer.offlineStaleTimer);
            peer.offlineStaleTimer = undefined;
            peer.phase = 'ready';
            peer.loadError = '';
        });
        this.#finishResume(peer.daemonId);
        if (peer.agentsStatus !== 'ready') void this.refreshPeerAgents(peer);
        void this.#flushPendingSpaceEnsure(peer).catch(() => undefined);
    }

    #finishResume(daemonId: string): void {
        this.#peerResuming.get(daemonId)?.finish();
        this.#peerResuming.delete(daemonId);
    }

    /** Updates an enrolled workspace connection status (`open` | `connecting` | `revoked` | `closed`) without falling back to local. */
    applyWorkspaceStatus(payload: { daemonId: string; status: BackendWorkspaceStatus; error?: string }): void {
        if (this.remoteDevicesPaused) return;
        this.daemons.applyWorkspaceStatus(payload);
        if (payload.status === 'revoked') {
            this.#pendingSpaceEnsure.delete(payload.daemonId);
        }
        const peer = this.enrolled.get(payload.daemonId);
        if (!peer) {
            if (payload.status === 'connected' && this.#pendingSpaceEnsure.has(payload.daemonId)) {
                const parsed = parseEnrolledDaemonId(payload.daemonId);
                if (parsed) {
                    const entry = this.daemons.entryOf(payload.daemonId);
                    void this.openEnrolledDaemon({
                        connectionId: parsed.connectionId,
                        machineId: parsed.machineId,
                        backendId: entry?.backendId,
                    })
                        .then(opened => this.#flushPendingSpaceEnsure(opened))
                        .catch(() => undefined);
                }
            }
            return;
        }
        if (payload.status === 'revoked' || payload.status === 'offline' || payload.status === 'incompatible') {
            const resumable =
                payload.status === 'offline' &&
                !peer.offlineStale &&
                (this.#peerResumeCursors.has(peer.daemonId) ||
                    (peer.phase === 'ready' &&
                        !this.#peerResyncing.has(peer.daemonId) &&
                        !this.#enrolledConnecting.has(peer.daemonId)));
            if (resumable) {
                this.#peerResumeCursors.set(peer.daemonId, peer.cursor);
                this.activity.pausePeer(peer.daemonId);
            } else {
                this.#peerResumeCursors.delete(peer.daemonId);
            }
            this.#finishResume(peer.daemonId);
            this.#peerResyncSeq.set(peer.daemonId, (this.#peerResyncSeq.get(peer.daemonId) ?? 0) + 1);
            peer.unsubscribe?.();
            peer.unsubscribe = undefined;
            clearTimeout(peer.resyncTimer);
            if (payload.status === 'offline' && !peer.offlineStale && !peer.offlineStaleTimer) {
                const expire = () => {
                    peer.offlineStaleTimer = undefined;
                    if (this.disposed || this.enrolled.get(peer.daemonId) !== peer) return;
                    const status = this.daemons.entryOf(peer.daemonId)?.status;
                    if (status === 'connected') return;
                    // A device that is reconnecting right now keeps its Spaces for another spell: a flap does not drop them.
                    if (status === 'connecting' || this.isEnrolledDaemonConnecting(peer.daemonId)) {
                        peer.offlineStaleTimer = setTimeout(expire, ENROLLED_OFFLINE_STALE_MS);
                        return;
                    }
                    this.#expireOfflinePeer(peer);
                };
                peer.offlineStaleTimer = setTimeout(expire, ENROLLED_OFFLINE_STALE_MS);
            }
            runInAction(() => {
                peer.phase = 'unreachable';
                peer.loadError =
                    payload.error ??
                    this.daemons.entryOf(peer.daemonId)?.error ??
                    (payload.status === 'revoked' ? 'Workspace access was revoked' : 'This machine is offline');
                if (!resumable) this.activity.dropPeer(peer.daemonId);
            });
        } else if (payload.status === 'connected') {
            if (this.#resumePeer(peer)) return;
            clearTimeout(peer.offlineStaleTimer);
            peer.offlineStaleTimer = undefined;
            peer.offlineStale = false;
            if (peer.phase !== 'ready') {
                void this.#resyncPeer(peer);
            }
        }
    }

    /** Ends the feed and the timers: for a replaced store (hot reload) and for tests. */
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.#resyncSeq++;
        this.#pendingReadUpdates.clear();
        this.#draftSyncProjects.clear();
        this.#uiOrderSync.clear();
        this.#uiOrderPushScheduled.clear();
        this.ui.dispose();
        for (const callback of this.#disposeCallbacks) callback();
        this.#disposeCallbacks.clear();
        this.memory.dispose();
        this.#activityRefreshId++;
        clearTimeout(this.#activityRetryTimer);
        this.activity.dispose();
        this.#states.forEach(state => state.source?.dispose());
        this.#enrolledUiStates.forEach(state => state.source?.dispose());
        for (const peer of this.enrolled.values()) {
            peer.dispose?.();
            peer.states.forEach(state => state.source?.dispose());
        }
        this.primarySession?.dispose();
        this.daemons.dispose();
        this.transport.close?.();
        this.history.dispose();
        if (!this.primarySession) this.streams.dispose();
        this.#unsubscribe?.();
        this.#unsubscribeCommunication?.();
        clearTimeout(this.#communicationTimer);
        clearTimeout(this.#bannerTimer);
        clearTimeout(this.#resyncTimer);
        clearTimeout(this.#feedRecoveryTimer);
        clearTimeout(this.#refreshTimer);
        this.#refreshTimer = undefined;
        clearTimeout(this.#wakeTimer);
        this.#wakeTimer = undefined;
    }

    /** What the feed reports. Public for tests and for the dev console. */
    handleFeedStatus(status: FeedStatus): void {
        if (status !== this.#lastFeedStatus) connectionLog(`The change feed is ${status}`);
        this.#lastFeedStatus = status;
        this.#feedLive = status === 'connected';
        if (status === 'connected') {
            clearTimeout(this.#feedRecoveryTimer);
            this.#feedRecoveryTimer = undefined;
            if (this.syncStatus === 'reconnecting' && !this.activity.resyncing) void this.#refreshActivity();
            void branchPrefix.flush();
            if (this.memory.supported) void this.memory.deliver();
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

        this.#armFeedRecovery();
        if (status === 'resync') void this.#resync();
    }

    /** Starts the `FEED_RECOVERY_MS` clock unless it runs already: only the feed's `connected` stops it. */
    #armFeedRecovery(): void {
        if (this.disposed || !this.primarySession || this.#feedRecoveryTimer !== undefined) return;
        this.#feedRecoveryTimer = setTimeout(() => this.#recoverFeed(), FEED_RECOVERY_MS);
    }

    #recoverFeed(): void {
        this.#feedRecoveryTimer = undefined;
        if (this.disposed || this.#feedLive) return;
        const running = this.#resyncStartedAt !== undefined && Date.now() - this.#resyncStartedAt < RESYNC_STALL_MS;
        if (this.phase === 'ready' && !running) {
            connectionLog(`The change feed has been down for ${FEED_RECOVERY_MS / 1000} s; taking everything again`);
            // The daemon answers reads but the feed stays down: the sockets are probed at once. While reads fail too, their own backoff goes on.
            if (!this.#resyncFailing) this.transport.wake?.();
            void this.#resync();
        }
        this.#armFeedRecovery();
    }

    handleEvent(event: ClowdyEvent): void {
        if (this.primarySession) this.#handleSessionEvent(this.primarySession, event);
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
        this.#feedCursor = cursor;
        this.primarySession?.follow(
            cursor,
            event => this.handleEvent(event),
            status => this.handleFeedStatus(status)
        );
        this.#unsubscribe = this.primarySession?.unsubscribe;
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
        const seq = ++this.#resyncSeq;
        const active = () => !this.disposed && this.#resyncSeq === seq;
        this.#feedLive = false;
        clearTimeout(this.#resyncTimer);
        this.activity.resyncing = true;
        this.#resyncStartedAt = Date.now();

        try {
            const prefixRevision = branchPrefix.revision;
            const worktreeRevision = this.worktreeStartRevision;
            const profilesRevision = this.autopilotProfilesRevision;
            const snapshot = await this.primarySession?.resync(
                active,
                current => {
                    this.#connectBranchPrefix(current.branchPrefix, prefixRevision);
                    this.memory.connect(current.memory, this.transport);
                    homeFolder.set(current.home);
                    homeFolder.setFor(this.transport, current.home);
                    runInAction(() => {
                        for (const id of [...this.#states.keys()]) {
                            if (
                                !this.#states.get(id)?.backendOnly &&
                                !current.projects.some(project => project.id === id)
                            )
                                this.#dropProject(id);
                        }
                    });
                },
                state => !state.backendOnly
            );
            if (!snapshot) return;
            runInAction(() => {
                this.projects = sortProjects(snapshot.projects);
                this.setWorktreeStart(snapshot.worktreeStart ?? 'base', worktreeRevision);
                this.setAutopilotProfiles(snapshot.autopilotProfiles ?? {}, profilesRevision);
                this.activity.applySnapshot(snapshot.activity, this.projects, snapshot.cursor);
                this.activity.resyncing = false;
            });
            this.#resyncFailing = false;
            connectionLog(`Resynced at cursor ${snapshot.cursor}; following the change feed`);
            this.#follow(snapshot.cursor);
            void this.refreshAgents();
            // A `models.changed` or `agents.changed` may have been lost in the gap, and the lists that were opened follow it.
            void this.models.reloadOpened(undefined, { background: true });
            // So may a `github.changed` and a `gitlab.changed`.
            this.github.changed();
            this.gitlab.changed();
        } catch (error) {
            if (!active()) return;
            // Once per outage: the retry runs every couple of seconds while the daemon is away.
            if (!this.#resyncFailing)
                connectionLog(
                    `The resync failed and is tried again: ${error instanceof Error ? error.message : String(error)}`
                );
            this.#resyncFailing = true;
            clearTimeout(this.#resyncTimer);
            this.#resyncTimer = setTimeout(() => void this.#resync(), RESYNC_RETRY_MS);
        } finally {
            if (this.#resyncSeq === seq) this.#resyncStartedAt = undefined;
        }
    }

    /** The project is gone from the daemon: its state, streams and remembered window go, and a window that was on it moves to the first project. */
    #dropProject(projectId: ProjectId): void {
        const state = this.#states.get(projectId);

        if (state) this.streams.forget([...state.runs.keys()]);
        this.#clearProjectIndexes(projectId, this.daemons.primaryId, state);
        this.#uiOrderSync.delete(`${this.daemons.primaryId}\0${projectId}`);

        this.#states.delete(projectId);
        this.projects = this.projects.filter(project => project.id !== projectId);
        this.ui.forgetProject(projectId);

        if (this.selectedProjectId !== projectId) return;

        this.selectedProjectId = null;

        const next = this.projects[0];

        if (next) this.selectProject(next.id);
    }
}

/**
 * A line about the window's link to its daemon, prefixed `[connection]`: a development run copies these from the window's console into its own log
 * (`apps/desktop/src/main`), so a window that stayed disconnected leaves a trace. It never names the token.
 */
function connectionLog(message: string): void {
    console.info(`[connection] ${message}`);
}

function hostOf(url: string): string {
    try {
        return new URL(url).host;
    } catch {
        return 'an address that does not parse';
    }
}
