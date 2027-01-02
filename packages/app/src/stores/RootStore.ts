import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import {
    chatIdFromReadTargetKey,
    isTerminalRunStatus,
    MAX_CHAT_READ_ENTRIES,
    mainFolder,
    NO_PROJECT_ICON,
    placeInOrder,
    resolveSpaceAutopilotProfiles,
} from '@clowdy/protocol';
import { makeAutoObservable, observable, observableRef, reaction, runInAction, toJS, when } from 'mobx';

import { CLOUD_BACKEND_CONNECTION_ID } from '../bridge/backends';
import {
    enrolledDaemonId,
    isValidDaemonId,
    LOCAL_DAEMON_ID,
    parseEnrolledDaemonId,
    parseSshDaemonId,
    sshDaemonId,
} from '../bridge/daemons';
import { createUnavailableTransport } from '../daemon/config';
import { DaemonRegistry, moveTransport } from '../daemon/registry';
import {
    type CommandInput,
    type CommunicationStatus,
    type FeedStatus,
    isUnsupportedRefusal,
    type Transport,
    TransportError,
} from '../daemon/transport';
import { chatOfRun, isActiveThread, resolveSelection, visibleChats } from '../features/agents/agentTree';
import { samePath } from '../features/agents/workspaceChoice';
import { worktreeNameScope } from '../features/agents/worktreeCards';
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
import { followSpaceNames } from '../features/backends/spaceNames';
import { goneFolderIds, portableGitUrl, syncLocalSpaceFolders } from '../features/backends/spaceSync';
import { BackendTaskSource, isTaskCommand } from '../features/backends/taskSource';
import { gitAutoSyncOf } from '../features/changes/gitAutoSync';
import { gitSmartModeOf } from '../features/changes/gitSmartMode';
import { currentPullRequestAttribution } from '../features/changes/sourceControlPreferences';
import { branchPrefix } from '../features/chats/branchPrefix';
import { readAutopilotProfiles } from '../features/chats/chatModeMemory';
import { composerDraftSync } from '../features/chats/draftSync';
import { MemorySettingsStore } from '../features/memory/memoryDelivery';
import { reasonOf } from '../features/remote/remoteActions';
import { remoteEnvironments } from '../features/remote/remoteStore';
import { sshDistroOf, thisComputerName } from '../features/remote/remoteView';
import { blobToBinary, dataUrlToBinary } from '../features/settings/projects/spaceIconCodec';
import {
    isSideChat,
    loadedOrStoredSideChatsOf,
    revealSideChat,
    sideChatsOf,
} from '../features/sideChats/sideChatsStore';
import { panelPlace, placeKey } from '../features/sidePanel/currentPlace';
import { panelOrder } from '../features/sidePanel/panelOrder';
import { hasFolderFiles } from '../features/spaceFolders/folderPresence';
import { SudoApprovalsStore } from '../features/sudo/SudoApprovalsStore';
import { worktreeCache } from '../features/worktrees/worktreeCache';
import { homeFolder } from '../shared/homeFolder';
import { displayError } from '../shared/i18nDaemon';
import { ActivityStore } from './ActivityStore';
import { BrowserSettingsStore } from './BrowserSettingsStore';
import {
    createSessionEventBatchEffects,
    DaemonSession,
    type SessionCatchUpResult,
    type SessionEventBatchEffects,
    sortProjects,
} from './DaemonSession';
import { devicePreferences } from './devicePreferences';
import { GitHubStore } from './GitHubStore';
import { GitLabStore } from './GitLabStore';
import { HiddenDevicesStore } from './hiddenDevices';
import { HiddenFoldersStore, toKeyList } from './hiddenFolders';
import { LastChatPlacesStore, lastChatWorkspaceOf } from './lastChatPlaces';
import { LastDevicesStore } from './lastDevices';
import { ModelsStore } from './ModelsStore';
import { NavHistory } from './NavHistory';
import { OrganizationIconsStore } from './OrganizationIconsStore';
import { OwnerIndex } from './OwnerIndex';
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
    type ProjectView,
    sameProjectUiOrder,
    sanitizeProjectUiOrderInput,
    type UiOrderPreserveScope,
    UiStore,
} from './UiStore';
import { workspaceBinding } from './WorkspaceBinding';

import type {
    ActivityChat,
    AgentInfo,
    AutopilotLevel,
    AutopilotLevelProfiles,
    AutopilotPreferences,
    BackendBrowserDirectory,
    BackendBrowserOrganization,
    BackendInvitation,
    BackendMachinePlatform,
    BackendMachineView,
    BackendScope,
    BackendSpace,
    BackendSpaceEnsureResult,
    BackendSpaceOrderInput,
    ChatId,
    ChatReadState,
    ChatReadUpdate,
    ChatWorkspaceChoice,
    ClowdyEvent,
    CommandResult,
    FolderId,
    Project,
    ProjectId,
    ProjectSnapshot,
    ProjectUiOrder,
    ProjectUiOrderInput,
    RootSnapshot,
    RunId,
    WorkerBackendLink,
    WorkerSpaceFolderAttachRequest,
    WorkerSpaceFolderPlaceRequest,
    WorkerSpaceFolderPlaceResult,
    WorkerSpaceFolderResetRequest,
    WorkspaceId,
    WorktreeNamesDocument,
    WorktreeStart,
} from '@clowdy/protocol';
import type { BackendConnection, BackendWorkspaceBinding, BackendWorkspaceStatus } from '../bridge/backends';
import type { RemoteDaemonBinding, RemoteEnvironment } from '../bridge/remote';
import type { WebAuthBridge } from '../bridge/webAuth';
import type { DaemonEntryStatus } from '../daemon/registry';
import type { PlaceTransportTarget } from '../daemon/usePlaceTransport';
import type { Backends } from '../features/backends/backendsStore';

/** Drops earlier upserts superseded within the same catch-up batch so transient drafts and UI orders do not churn storage. */
function compactMissedEvents(events: readonly ClowdyEvent[]): ClowdyEvent[] {
    if (events.length <= 1) return [...events];
    const lastComposerDraft = new Map<string, number>();
    const lastNewChatDraft = new Map<string, number>();
    const lastProjectOrder = new Map<string, number>();
    const lastWorktreeNames = new Map<string, number>();

    events.forEach((event, index) => {
        const { data } = event;
        if (data.type === 'composerDraft.upserted') lastComposerDraft.set(data.draft.key, index);
        else if (data.type === 'composerDraft.deleted') lastComposerDraft.set(data.key, index);
        else if (data.type === 'newChatDraft.upserted') lastNewChatDraft.set(data.draft.id, index);
        else if (data.type === 'newChatDraft.deleted') lastNewChatDraft.set(data.draftId, index);
        else if (data.type === 'projectOrder.upserted') lastProjectOrder.set(event.projectId, index);
        else if (data.type === 'worktreeNames.upserted') lastWorktreeNames.set(event.projectId, index);
    });

    return events.filter((event, index) => {
        const { data } = event;
        if (data.type === 'composerDraft.upserted') return lastComposerDraft.get(data.draft.key) === index;
        if (data.type === 'newChatDraft.upserted') return lastNewChatDraft.get(data.draft.id) === index;
        if (data.type === 'projectOrder.upserted') return lastProjectOrder.get(event.projectId) === index;
        if (data.type === 'worktreeNames.upserted') return lastWorktreeNames.get(event.projectId) === index;
        return true;
    });
}

export const UNRESOLVED_DAEMON_ID = '__unresolved__';

/** How long the feed must stay down, with the page on screen, before the person is told. A reconnect inside this time is invisible. */
export const BANNER_DELAY_MS = 8000;
/** How long the window says that slow requests are answered again. */
const COMMUNICATION_RECOVERED_MS = 3000;
/** How long an enrolled machine may stay offline before its frozen chat list clears until reconnect. */
export const ENROLLED_OFFLINE_STALE_MS = 30_000;
const RESYNC_RETRY_MS = 2000;
/**
 * The feed has been down this long: whatever the sockets are doing, the window follows anew, and does so again each time this passes until the feed
 * is back. A loaded window goes on from its cursor; one whose last read did not end takes everything again. A reconnect that works never waits for it.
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
const CONTINUE_WITHOUT_ACCOUNT_KEY = 'clowdy:continue-without-account';
const SELECTED_ORG_PREFIX = 'clowdy:selected-organization:';
const HIDDEN_SPACES_KEY = 'clowdy:hidden-spaces';
const SPACE_ORDER_KEY = 'clowdy:space-order';

export type RootPhase = 'loading' | 'ready' | 'unreachable';
export type SyncStatus = 'connected' | 'reconnecting';

interface SelectedProjectRecord {
    projectId: ProjectId;
    daemonId: string;
    handoff?: boolean;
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

/** Under what the folders of a project were last sent to its Space, and what they were. */
function syncedFolders(
    daemonId: string,
    { id, folders }: Pick<Project, 'id' | 'folders'>,
    link: WorkerBackendLink | undefined
): { key: string; signature: string } {
    return {
        key: `${daemonId}\0${id}`,
        signature: `${link?.backendId}:${link?.spaceId}:${folders.map(folder => `${folder.id}:${folder.path}`).join('|')}`,
    };
}

const ACTIVE_ENROLLED_CONNECTION_STATUSES = new Set<BackendConnection['status']>([
    'connected',
    'unreachable',
    'starting',
]);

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
    spaceLinksKnown?: boolean;
    agents: AgentInfo[];
    agentsStatus: 'loading' | 'ready' | 'failed';
    agentsError: string;
    home?: string;
    cursor: number;
    offlineStale?: boolean;
    /** Was lost at least once in this window: until its chats are here again, the sidebar keeps its place. */
    wentOffline?: boolean;
    syncStatus?: SyncStatus;
    resumeCursor?: number;
    resuming?: { done: Promise<void>; finish: () => void };
    retryAt?: number;
    finishResume?: DaemonSession['finishResume'];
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
    /** Missing until the chats are loaded, and again once the device has been offline for a while. */
    state?: ProjectState;
    /** The device was lost in this window, so a missing `state` is not its first load. */
    wentOffline?: true;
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

/** What `project.add` answers: the project added, or the one that already had the same folders (`existing`). */
export interface AddedProject {
    project: Project;
    existing: boolean;
}

/** `began` is the chat of the event when it began while its device was out of reach, so the store does not have it yet. */
export type ActivityEventSink = (event: ClowdyEvent, root: RootStore, daemonId?: string, began?: ActivityChat) => void;

export interface RootStoreOptions {
    storage?: KeyValueStorage;
    /** Shows a daemon notice to the person. */
    notify?: (notice: Notice) => void;
    activityEvent?: ActivityEventSink;
    /** Selections every project's window starts with (fixtures mode reads them from the page URL). */
    initialUi?: InitialProjectUi;
    /** The collaboration backends: a project of this computer linked to a backend Space shows that Space's tasks. */
    backends?: Backends;
    primaryDaemonId?: string;
    ensureSshDaemon?: (environmentId: string) => Promise<RemoteDaemonBinding>;
    ensureWorkspace?: (input: { connectionId: string; machineId: string }) => Promise<BackendWorkspaceBinding>;
    wrapEnrolledTransport?: (transport: Transport) => Transport;
    createEnrolledTransport?: (binding: BackendWorkspaceBinding) => Transport;
    remoteDevicesPaused?: boolean;
    /** This computer is no device of the app: it uses only cloud backends and enrolled machines. So does the web app, and the desktop app while work on this computer is off. */
    cloudOnly?: boolean;
    /** With `cloudOnly`, the daemon of the computer the desktop app runs on, for what belongs to the app itself. A web page has none. */
    computer?: Transport;
    /** The app signs in itself, behind its own gate. On by default except on a web page, whose server signs in; a mobile app is one that does it too. */
    ownsSignIn?: boolean;
    /** Work without an account is possible. On by default where the app has a computer to work on. */
    canContinueLocally?: boolean;
    /** Browser session bridge (`/auth/*`) used by Settings > Account, Organization, and People in the web app. */
    webAuth?: WebAuthBridge;
}

/** Whether a loaded `ProjectState` currently has any non-archived running or working chat. */
export function hasWorkingChatsInProjectState(state: ProjectState | undefined): boolean {
    if (!state) return false;
    for (const chat of state.chats.values()) {
        if (chat.archivedAt !== undefined) continue;
        if (chat.workPending === true || isActiveThread(chat, state.runs)) return true;
    }
    for (const run of state.runs.values()) {
        if (run.archivedAt !== undefined || isTerminalRunStatus(run.status)) continue;
        const chat = run.chatId ? state.chats.get(run.chatId) : undefined;
        if (chat && chat.archivedAt !== undefined) continue;
        return true;
    }
    return false;
}

/** The app's state: the daemon connection, the project list, and the loaded projects. */
export class RootStore {
    remoteDevicesPaused: boolean;
    #remoteDevicesRevision = 0;
    /** `unreachable` when the first snapshot could not be fetched. */
    private webPhase: RootPhase = 'loading';
    private webBootSettled = false;
    private watchLinksActive = false;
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
    get autopilotProfiles(): Partial<AutopilotLevelProfiles> {
        return this.primarySession?.autopilotProfiles ?? {};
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
    readonly #hiddenDevices: HiddenDevicesStore;
    readonly #hiddenFolders: HiddenFoldersStore;
    readonly #lastChatPlaces: LastChatPlacesStore;
    readonly #lastDevices: LastDevicesStore;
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

    /** The connection to the account an organization is in, to tell apart those of two accounts. */
    connectionOfOrganization(id: string): BackendConnection | undefined {
        void this.organizations;
        for (const { connection, organizations } of this.#sharedReads.values()) {
            if (organizations.some(org => org.id === id)) return connection;
        }
        return undefined;
    }

    /** The connection ID used to fetch an organization's uploaded icon. */
    organizationIconConnectionId(teamId: string): string | undefined {
        const fromShared = this.connectionOfOrganization(teamId);
        if (fromShared) return fromShared.id;
        if (this.webAuth) {
            const webConn = this.#backends?.connectionOfBackend(this.webAuth.session.backendId);
            if (webConn) return webConn.id;
        }
        return this.#backends?.activeRemote?.id ?? this.#backends?.connected[0]?.id;
    }

    /** Spaces held directly by connected SSH devices without an account Space link (including after pairing). */
    get directSshProjects(): Project[] {
        const seen = new Set(this.projects.map(project => project.id));
        const sharedLinks = new Set(
            this.allSharedSpaces.map(choice => `${choice.connection.backendId}:${choice.space.id}`)
        );
        const projects: Project[] = [];
        for (const peer of this.enrolled.values()) {
            const isDirectSsh = Boolean(parseSshDaemonId(peer.daemonId));
            const isPairedSsh = Boolean(
                !isDirectSsh &&
                    peer.backendId &&
                    peer.machineId &&
                    this.#pairedSshEnvironment(peer.backendId, peer.machineId)
            );
            if (
                (!isDirectSsh && !isPairedSsh) ||
                peer.phase !== 'ready' ||
                this.daemons.entryOf(peer.daemonId)?.status !== 'connected'
            )
                continue;
            for (const project of peer.projects) {
                if (seen.has(project.id)) continue;
                if (
                    project.personal &&
                    this.projects.some(candidate => candidate.personal) &&
                    project.id !== this.selectedProjectId
                )
                    continue;
                if (
                    peer.spaceLinks.some(
                        link =>
                            link.projectId === project.id &&
                            (isPairedSsh || sharedLinks.has(`${link.backendId}:${link.spaceId}`))
                    )
                )
                    continue;
                seen.add(project.id);
                projects.push(project);
            }
        }
        return projects;
    }

    /** Every accessible Space, including those outside the active organization. */
    get allNavigationProjects(): Project[] {
        return [
            ...this.projects,
            ...this.directSshProjects,
            ...this.allSharedSpaces.map(choice => this.sharedProject(choice)),
        ];
    }

    /** Activity follows all accessible Spaces in saved order, including those hidden from the switcher. */
    get activityProjects(): Project[] {
        return this.inSpaceOrder(this.allNavigationProjects);
    }

    /** The Spaces used by actions and defaults scoped to the active organization. */
    get navigationProjects(): Project[] {
        const shared = this.sharedSpaces.map(choice => this.sharedProject(choice));
        if (this.organizations.length < 2 || !this.activeOrganizationId) {
            return this.inSpaceOrder([...this.projects, ...this.directSshProjects, ...shared]);
        }
        const activeOrg = this.activeOrganization;
        const scopedLocal = this.projects.filter(project => {
            const teamId = this.#teamIdOf(project.id);
            if (teamId !== undefined) return teamId === this.activeOrganizationId;
            return Boolean(activeOrg?.personal) || !this.organizations.some(org => org.personal);
        });
        return this.inSpaceOrder([...scopedLocal, ...(activeOrg?.personal ? this.directSshProjects : []), ...shared]);
    }

    /** The organization the Space belongs to in the account. Absent for a Space that is only on this device, and before its account was read. */
    #teamIdOf(projectId: ProjectId): string | undefined {
        const shared = this.allSharedSpaces.find(choice => keyOf(choice) === projectId);
        if (shared) return shared.space.teamId;
        const link = this.#ownLink(projectId);
        return link && this.allBackendSpaces.get(`${link.backendId}:${link.spaceId}`)?.teamId;
    }

    /** The organization of a Space of an account, whether or not this device works in it. Absent before the account was read. */
    organizationIdOfSpace({ backendId, spaceId }: BackendScope): string | undefined {
        return this.allBackendSpaces.get(`${backendId}:${spaceId}`)?.teamId;
    }

    /** The other Spaces of the organization that the user can open. */
    spacesBeside({ backendId, spaceId }: BackendScope): BackendSpace[] {
        const teamId = this.organizationIdOfSpace({ backendId, spaceId });
        if (teamId === undefined) return [];
        return [...this.allBackendSpaces]
            .filter(
                ([key, space]) => key === `${backendId}:${space.id}` && space.id !== spaceId && space.teamId === teamId
            )
            .map(([, space]) => space);
    }

    /** The organization a Space is listed under: its own, or the personal one for a Space that is in none. */
    organizationOf(projectId: ProjectId): BackendBrowserOrganization | undefined {
        const teamId = this.#teamIdOf(projectId);
        return this.organizations.find(org => (teamId === undefined ? org.personal : org.id === teamId));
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

    /** The same organization groups and saved Space order are used by every switcher. */
    get shownProjectGroups(): { organization?: BackendBrowserOrganization; projects: Project[] }[] {
        const projects = this.#visibleProjects(this.inSpaceOrder(this.allNavigationProjects));
        if (projects.length === 0) return [];
        if (this.organizations.length < 2) return [{ projects }];

        const projectsByOrganization = new Map<string | undefined, Project[]>();
        for (const project of projects) {
            const id = this.organizationOf(project.id)?.id;
            const group = projectsByOrganization.get(id);
            if (group) group.push(project);
            else projectsByOrganization.set(id, [project]);
        }

        const organizations = [
            ...this.organizations.filter(organization => organization.personal),
            ...this.organizations.filter(organization => !organization.personal),
        ];
        const groups = organizations.flatMap(organization => {
            const projects = projectsByOrganization.get(organization.id);
            return projects ? [{ organization, projects }] : [];
        });
        const unassigned = projectsByOrganization.get(undefined);
        if (!unassigned) return groups;
        return unassigned.some(project => project.personal)
            ? [{ projects: unassigned }, ...groups]
            : [...groups, { projects: unassigned }];
    }

    get shownProjects(): Project[] {
        return this.shownProjectGroups.flatMap(group => group.projects);
    }

    get shownOrganizationProjects(): Project[] {
        return this.#visibleProjects(this.navigationProjects);
    }

    #visibleProjects(projects: Project[]): Project[] {
        const shown = projects.filter(project => project.id === this.selectedProjectId || !this.isSpaceHidden(project));
        return shown.length > 0 ? shown : projects;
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
            this.projects.find(other => other.personal) ??
            this.shownProjects.find(other => other.id !== project.id && !this.isSpaceHidden(other));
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

    /** What a device is known by in the settings this client keeps per device. */
    #deviceKeysOf(daemonId: string): string[] {
        if (!daemonId || daemonId === this.daemons.primaryId) {
            return toKeyList([LOCAL_DAEMON_ID, this.daemons.primaryId]);
        }
        return toKeyList(this.deviceOrderKeys({ daemonId }));
    }

    isDeviceHidden(projectId: ProjectId, daemonId: string): boolean {
        return this.#hiddenDevices.isHidden(this.#spaceKeysOf(projectId), this.#deviceKeysOf(daemonId));
    }

    setDeviceHidden(projectId: ProjectId, daemonId: string, hidden: boolean): void {
        this.#hiddenDevices.setHidden(this.#spaceKeysOf(projectId), this.#deviceKeysOf(daemonId), hidden);
    }

    /** Whether a daemon currently has any non-archived running or working chat (optionally scoped to one Space). */
    hasWorkingChatsOnDevice(daemonId: string, projectId?: ProjectId): boolean {
        const entry = this.daemons.entryOf(daemonId);
        if (entry && entry.status !== 'connected') return false;
        const session = this.daemons.sessions.get(daemonId) ?? this.enrolled.get(daemonId);
        if (session && session.syncStatus !== 'connected') return false;
        if (this.activity.hasWorkingChatsOnDevice(daemonId, projectId)) return true;
        if (!session || session.phase !== 'ready') return false;
        if (projectId !== undefined) {
            const direct = session.states.get(projectId);
            if (hasWorkingChatsInProjectState(direct)) return true;
            const binding = this.projectBindings(projectId).find(item => item.daemonId === daemonId);
            return hasWorkingChatsInProjectState(binding?.state);
        }
        for (const state of session.states.values()) {
            if (hasWorkingChatsInProjectState(state)) return true;
        }
        return false;
    }

    isFolderHidden(
        projectId: ProjectId,
        daemonId: string,
        folderKeys: string | readonly (string | undefined)[]
    ): boolean {
        return this.#hiddenFolders.isHidden(
            this.#spaceKeysOf(projectId),
            this.#deviceKeysOf(daemonId),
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
            this.#deviceKeysOf(daemonId),
            toKeyList(folderKeys),
            hidden
        );
    }

    /** Notes the device, folder, and worktree choice the user created a chat with in the Space (`lastSpaceChatPlace`). */
    rememberSpaceChatPlace(
        projectId: ProjectId,
        daemonId: string,
        folderId: FolderId | null,
        workspace: ChatWorkspaceChoice | null | undefined
    ): void {
        if (daemonId === UNRESOLVED_DAEMON_ID) return;
        this.#lastChatPlaces.remember(
            this.#spaceKeysOf(projectId),
            this.#deviceKeysOf(daemonId),
            folderId,
            lastChatWorkspaceOf(workspace)
        );
    }

    /**
     * The device, folder, and worktree choice the user last created a chat with in the Space.
     * Falls back to a new worktree when the remembered device is offline/removed, the folder is gone,
     * or the remembered worktree was deleted in a repository (and to folder checkout when not a repository).
     */
    lastSpaceChatPlace(projectId: ProjectId):
        | {
              binding: DaemonProjectBinding | undefined;
              daemonId: string | undefined;
              folderId: FolderId | null;
              workspace: ChatWorkspaceChoice | null;
          }
        | undefined {
        const entry = this.#lastChatPlaces.get(this.#spaceKeysOf(projectId));
        if (!entry) return undefined;

        const binding = this.projectBindings(projectId).find(
            ({ daemonId, status, state }) =>
                status === 'connected' &&
                state !== undefined &&
                !this.isRemovedDevice(daemonId) &&
                this.#lastChatPlaces.matchesDevice(entry, this.#deviceKeysOf(daemonId))
        );
        if (!binding) {
            return {
                binding: undefined,
                daemonId: undefined,
                folderId: null,
                workspace: { mode: 'new' },
            };
        }

        const { folders } = binding.project;
        if (folders.length === 0) {
            return {
                binding,
                daemonId: binding.daemonId,
                folderId: null,
                workspace: entry.workspace.mode === 'main' ? null : { mode: 'new' },
            };
        }

        const main = mainFolder(binding.project).id;
        const folderExists = entry.folderId === null || folders.some(folder => folder.id === entry.folderId);
        if (!folderExists) {
            return {
                binding,
                daemonId: binding.daemonId,
                folderId: null,
                workspace: { mode: 'new' },
            };
        }

        const resolvedFolderId = entry.folderId ?? main;
        const draftFolderId = resolvedFolderId === main ? null : resolvedFolderId;
        if (entry.workspace.mode === 'new') {
            return { binding, daemonId: binding.daemonId, folderId: draftFolderId, workspace: { mode: 'new' } };
        }
        if (entry.workspace.mode === 'main') {
            return { binding, daemonId: binding.daemonId, folderId: draftFolderId, workspace: null };
        }

        const { path } = entry.workspace;
        const cache = worktreeCache(binding.transport);
        const repo = cache.repositories.entry(JSON.stringify([binding.project.id, resolvedFolderId])).value;
        if (repo.status === 'ready') {
            const exists = repo.git.isRepository && repo.git.worktrees.some(wt => !wt.main && samePath(wt.path, path));
            return {
                binding,
                daemonId: binding.daemonId,
                folderId: draftFolderId,
                workspace: exists
                    ? { mode: 'existing', path }
                    : repo.git.isRepository && repo.git.defaultBranch !== undefined
                      ? { mode: 'new' }
                      : null,
            };
        }
        const projectFolders = cache.projects.entry(binding.project.id).value.folders;
        if (projectFolders !== undefined) {
            const group = projectFolders.find(item => item.folderId === resolvedFolderId);
            if (group) {
                if (!group.isRepository) {
                    return { binding, daemonId: binding.daemonId, folderId: draftFolderId, workspace: null };
                }
                if (!group.worktrees.some(wt => !wt.main && !wt.missing && samePath(wt.path, path))) {
                    return { binding, daemonId: binding.daemonId, folderId: draftFolderId, workspace: { mode: 'new' } };
                }
            }
        }
        return {
            binding,
            daemonId: binding.daemonId,
            folderId: draftFolderId,
            workspace: { mode: 'existing', path },
        };
    }

    /** Notes the device the user picked or started a chat on in the Space (`lastSpaceDevice`). */
    rememberSpaceDevice(projectId: ProjectId, daemonId: string): void {
        if (daemonId === UNRESOLVED_DAEMON_ID) return;
        this.#lastDevices.remember(this.#spaceKeysOf(projectId), this.#deviceKeysOf(daemonId));
    }

    /** The device the user last worked on in the Space, while it can be used. */
    lastSpaceDevice(projectId: ProjectId): DaemonProjectBinding | undefined {
        const spaceKeys = this.#spaceKeysOf(projectId);
        return this.projectBindings(projectId).find(
            ({ daemonId, status, state }) =>
                status === 'connected' &&
                state !== undefined &&
                !this.isRemovedDevice(daemonId) &&
                this.#lastDevices.isLast(spaceKeys, this.#deviceKeysOf(daemonId))
        );
    }

    async saveAutopilotProfiles(
        profiles: Partial<AutopilotLevelProfiles>,
        { silent = false, transport = this.transport }: { silent?: boolean; transport?: Transport } = {}
    ): Promise<boolean> {
        const session = this.sessionForTransport(transport);
        if (!session) return false;
        const plain = toJS(profiles);
        const previous = session.autopilotProfiles;
        session.setAutopilotProfiles(plain);
        const result = await this.#commandOn(
            transport,
            { type: 'settings.setAutopilotProfiles', profiles: plain },
            session.daemonId
        );
        if (result.ok) {
            const saved = (result.data as { profiles?: Partial<AutopilotLevelProfiles> } | undefined)?.profiles;
            if (saved) session.setAutopilotProfiles(saved);
            if (!silent) devicePreferences.choose('autopilotProfiles', session.autopilotProfiles, session);
            return true;
        }
        session.setAutopilotProfiles(previous);
        if (!silent) toast.error({ message: displayError(result.error) });
        return false;
    }

    /** Profiles of the device that runs this project, layered with that device's project override. */
    profilesForProject(projectId?: ProjectId, transport?: Transport): Partial<AutopilotLevelProfiles> {
        const binding = projectId ? this.activePlaceBinding(this.uiProjectIdFor(projectId)) : undefined;
        const target = transport ?? binding?.transport ?? this.transportFor(projectId ? { projectId } : undefined);
        const session = this.sessionForTransport(target);
        const nativeId = transport ? projectId : (binding?.project.id ?? projectId);
        const project = session?.projects.find(project => project.id === nativeId);
        return resolveSpaceAutopilotProfiles(session?.autopilotProfiles ?? {}, project?.settings.autopilotProfiles);
    }

    #applyUpdatedProject(session: DaemonSession, updated: Project): void {
        runInAction(() => {
            session.projects = sortProjects(
                session.projects.map(candidate => (candidate.id === updated.id ? updated : candidate))
            );
            const loaded = session.states.get(updated.id);
            if (loaded) loaded.project = updated;
        });
    }

    async saveSpaceAutopilotProfiles(
        projectId: ProjectId,
        profiles: Partial<AutopilotLevelProfiles>,
        transport = this.transportFor({ projectId })
    ): Promise<boolean> {
        const session = this.sessionForTransport(transport) ?? this.#unavailableSession;
        const project = session.projects.find(({ id }) => id === projectId);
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
            this.#applyUpdatedProject(session, { ...project, settings: nextSettings });
        }
        const result = await this.commandFor(transport, {
            type: 'project.update',
            projectId,
            settings: { autopilotProfiles: clean },
        });
        if (result.ok) {
            const updated = (result.data as { project?: Project } | undefined)?.project;
            if (updated) this.#applyUpdatedProject(session, updated);
            return true;
        }
        if (project) {
            const restoredSettings = previous
                ? { ...project.settings, autopilotProfiles: previous }
                : (() => {
                      const { autopilotProfiles: _, ...rest } = project.settings;
                      return rest;
                  })();
            this.#applyUpdatedProject(session, { ...project, settings: restoredSettings });
        }
        toast.error({ message: displayError(result.error) });
        return false;
    }

    async applyAutopilotProfileToAll(level: AutopilotLevel, preferences: AutopilotPreferences): Promise<boolean> {
        const plainPrefs = toJS(preferences);
        const sessions = [...this.daemons.sessions.values()].filter(
            session => this.daemons.entryOf(session.daemonId)?.status === 'connected'
        );
        const globalResults = await Promise.all(
            sessions.map(session =>
                this.saveAutopilotProfiles(
                    {
                        ...toJS(session.autopilotProfiles),
                        [level]: plainPrefs,
                    },
                    { transport: session.gatedTransport }
                )
            )
        );
        if (!globalResults.every(Boolean)) return false;

        const spaceResults = await Promise.all(
            sessions.flatMap(session =>
                session.projects.map(project =>
                    this.saveSpaceAutopilotProfiles(
                        project.id,
                        { ...toJS(project.settings.autopilotProfiles), [level]: plainPrefs },
                        session.gatedTransport
                    )
                )
            )
        );

        return sessions.length > 0 && spaceResults.every(Boolean);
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
            this.#settleSelection();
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
                    void followSpaceNames(this, allSpaces);
                    this.#keepHidden();
                    this.#checkMissingSpaces(reads);
                    this.#offerSpaceOrder(reads);
                    this.retryOfflineEnrolledDaemons(false);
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
                this.retryOfflineEnrolledDaemons(false);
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
        if (backends?.isWorkerUnread) void backends.refreshWorker();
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
        return !this.isWebPage && Boolean(this.#backends?.isWorkerUnread);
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
        if (organizationsChanged) {
            const nextById = new Map(organizations.map(org => [org.id, org]));
            for (const before of this.organizations) {
                if (before.iconUpdatedAt == null) continue;
                const after = nextById.get(before.id);
                if (!after || after.iconUpdatedAt == null) {
                    const connId = this.organizationIconConnectionId(before.id);
                    if (connId) this.organizationIcons.clear(connId, before.id);
                }
            }
            this.organizations = organizations;
        }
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

        for (const state of spacesChanged ? this.#allProjectStates() : []) {
            if (state.backendOnly && !this.allSharedSpaces.some(choice => keyOf(choice) === state.id)) {
                state.forgetBackendData();
                this.#spaceStates.delete(state.id);
                this.ui.forgetProject(state.id);
            }
        }
        if (this.pendingSelection || !this.selectedProjectId) {
            this.#settleSelection();
        } else if (!this.navigationProjects.some(project => project.id === this.selectedProjectId)) {
            if (materialized) {
                if (!this.projects.some(project => project.id === materialized.projectId)) return;
                this.selectProject(materialized.projectId, { instant: true });
                return;
            }
            this.selectedProjectId = null;
            const first = this.shownOrganizationProjects[0];
            if (first) this.selectProject(first.id, { instant: true });
        }
    }

    /** What the first answer of a start brings, once, whichever read got it: the Space of the last time, then what older versions kept in this window. */
    #finishStart(): void {
        if (this.#start) return;
        this.#start = Promise.resolve();
        const stored = this.selectedProjectId ? undefined : readSelectedProject(this.#storage);
        if (stored) {
            const isRemote =
                !this.remoteDevicesPaused &&
                Boolean(parseEnrolledDaemonId(stored.daemonId) || parseSshDaemonId(stored.daemonId));
            const pending = isRemote ? stored : { ...stored, daemonId: UNRESOLVED_DAEMON_ID };
            this.pendingSelection = pending;
            this.selectedProjectId = pending.projectId;
            if (isRemote) void this.#restorePendingEnrolledSelection(pending);
        }
        this.#settleSelection();
        if (this.pendingSelection?.daemonId === UNRESOLVED_DAEMON_ID)
            void this.#readAccountSpaces().then(() => this.#settleSelection());
        const session = this.primarySession;
        if (session) {
            // A failed import is tried again by the pull request controls.
            this.#start = currentPullRequestAttribution(session.transport).catch(() => undefined);
            const legacyProfiles = readAutopilotProfiles(this.#storage);
            if (Object.keys(session.autopilotProfiles).length === 0 && Object.keys(legacyProfiles).length > 0)
                void this.saveAutopilotProfiles(legacyProfiles, { silent: true });
        }
    }

    /** Reads which Spaces the accounts have, unless it is known: until then a Space that is not on a device cannot be told from one that is gone. */
    async #readAccountSpaces(): Promise<void> {
        const backends = this.#backends;
        if (this.#accountSpacesAsked) return;
        if (backends) {
            await when(() => backends.loaded || backends.readFailed || this.disposed);
            if (this.disposed) return;
            if (this.#waitingForWorkerLinks()) await backends.refreshWorker();
            if (backends.connected.length > 0 && (this.#sharedRead === 0 || this.#sharedReading))
                await this.refreshSharedSpaces().catch(() => undefined);
            if (this.disposed) return;
            if (this.#sharedReads.size > 0)
                runInAction(() => this.#applySharedReadResult(flattenSharedReads(backends, this.#sharedReads)));
        }
        this.#accountSpacesAsked = true;
    }

    /** Whether every account said which Spaces it has: one that is out of reach, or whose answer failed, leaves that open. */
    get #accountSpacesKnown(): boolean {
        const backends = this.#backends;
        if (!backends) return true;
        const read = new Set([...this.#sharedReads.values()].map(({ connection }) => connection.backendId));
        return (
            backends.loaded &&
            backends.connections.every(
                connection => sharedConnectionGone(backends, connection) || read.has(connection.backendId)
            )
        );
    }

    /** Shows the Space that is waited for as soon as it is there, or the first one when none is chosen. Every read that can bring one ends here. */
    #migrateProjectUi(fromId: ProjectId, toId: ProjectId, daemonId: string): void {
        if (fromId === toId) return;
        const previous = this.ui.forProject(fromId);
        const next = this.ui.forProject(toId);
        const view = previous.view;
        const draft = view.draftId && previous.newChatDrafts.get(view.draftId);
        if (draft && !next.newChatDrafts.get(draft.id)) {
            next.newChatDrafts.drafts = [...next.newChatDrafts.drafts, { ...draft, daemonId }];
            next.newChatDrafts.updateDoc(draft.id, draft.doc);
        }
        next.show(view);
        if (this.ui.settingsProjectId === fromId) this.ui.setSettingsProject(toId, this.ui.settingsProjectLabel);
    }

    #settleSelection(): void {
        if (!this.#start || this.disposed) return;
        runInAction(() => {
            const pending = this.pendingSelection;
            if (pending) {
                if (this.selectedProjectId !== pending.projectId) return;
                const isRemote = pending.daemonId !== UNRESOLVED_DAEMON_ID;
                const wanted = this.#pendingProjectId(pending);
                if (wanted) {
                    if (pending.handoff && wanted !== pending.projectId) {
                        this.#migrateProjectUi(pending.projectId, wanted, pending.daemonId);
                    }
                    this.selectProject(wanted, { instant: true, ...(isRemote && { daemonId: pending.daemonId }) });
                    return;
                }
                if (isRemote || !this.#accountSpacesAsked) return;
                const isGone = this.#accountSpacesKnown;
                const first = this.phase === 'ready' ? this.#firstProject() : undefined;
                if (!isGone && !first) return;
                this.pendingSelection = null;
                this.selectedProjectId = null;
                // The next start looks for the Space again unless it is known to be gone.
                if (first) this.selectProject(first.id, { instant: true, remember: isGone });
                return;
            }
            if (this.selectedProjectId && !this.allNavigationProjects.some(p => p.id === this.selectedProjectId)) {
                for (const peer of this.enrolled.values()) {
                    if (peer.phase !== 'ready' || !peer.projects.some(p => p.id === this.selectedProjectId)) continue;
                    if (!this.#linkOfSession(peer, this.selectedProjectId)) continue;
                    const linkedId = this.uiProjectIdFor(this.selectedProjectId, [peer]);
                    if (
                        linkedId !== this.selectedProjectId &&
                        this.allNavigationProjects.some(p => p.id === linkedId)
                    ) {
                        this.#migrateProjectUi(this.selectedProjectId, linkedId, peer.daemonId);
                        this.selectProject(linkedId, { instant: true, daemonId: peer.daemonId });
                        return;
                    }
                }
            }
            if (!this.selectedProjectId && this.phase === 'ready') {
                const first = this.#firstProject();
                if (first) this.selectProject(first.id, { instant: true });
            }
        });
    }

    #pendingProjectId({ projectId, daemonId, handoff }: SelectedProjectRecord): ProjectId | undefined {
        const inAccount = this.allSharedSpaces.some(choice => keyOf(choice) === projectId);
        if (daemonId === UNRESOLVED_DAEMON_ID)
            return inAccount || this.projects.some(project => project.id === projectId) ? projectId : undefined;
        const session = this.daemons.sessions.get(daemonId);
        if (session?.phase === 'ready') {
            if (inAccount) return projectId;
            if (
                session.projects.some(project => project.id === projectId) &&
                (parseSshDaemonId(daemonId) ||
                    (!this.#linkOfSession(session, projectId) &&
                        this.directSshProjects.some(project => project.id === projectId)))
            )
                return projectId;
            if (!this.#linkOfSession(session, projectId)) return undefined;
            const id = this.uiProjectIdFor(projectId, [session]);
            if (handoff && !this.allNavigationProjects.some(project => project.id === id)) return undefined;
            return this.projectById(id) && id;
        }
        // The device is out of reach: a Space of the account shows its tasks all the same.
        const isOpening = this.#restoringPendingTokens.has(daemonId) || this.isEnrolledDaemonConnecting(daemonId);
        return inAccount && !isOpening ? projectId : undefined;
    }

    /** The first project of the person's own in the active organization, and the personal space when there is none. */
    #firstProject(): Project | undefined {
        const inOrganization = new Set(this.navigationProjects.map(({ id }) => id));
        return (
            this.projects.find(
                project => inOrganization.has(project.id) && !project.personal && !this.isSpaceHidden(project)
            ) ?? this.shownOrganizationProjects[0]
        );
    }

    setActiveOrganization(organizationId: string | null): void {
        if (organizationId && !this.organizations.some(org => org.id === organizationId)) return;
        this.activeOrganizationId = organizationId;
        const backendId = this.#backends?.activeRemote?.backendId ?? this.webAuth?.session.backendId;
        if (backendId && organizationId) {
            writeStored(this.#storage, `${SELECTED_ORG_PREFIX}${backendId}`, organizationId);
        }
        if (
            !this.selectedProjectId ||
            !this.navigationProjects.some(project => project.id === this.selectedProjectId)
        ) {
            this.#selectionVersion++;
            this.selectedProjectId = null;
            this.pendingSelection = null;
            const first = this.shownOrganizationProjects[0];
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

    /** Records directory organizations so updated names and icon versions reflect across the app right away. */
    recordDirectoryOrganizations(backendId: string, organizations: readonly BackendBrowserOrganization[]): void {
        if (!backendId || organizations.length === 0) return;
        const byId = new Map(organizations.map(org => [org.id, org]));
        const connectionId = this.#backends?.connectionOfBackend(backendId)?.id;
        const mergeOrganization = (
            org: BackendBrowserOrganization,
            fresh: BackendBrowserOrganization
        ): BackendBrowserOrganization => {
            const merged: BackendBrowserOrganization = { ...org, ...fresh };
            if (fresh.iconUpdatedAt == null) delete merged.iconUpdatedAt;
            return merged;
        };
        let changed = false;
        const next = this.organizations.map(org => {
            const fresh = byId.get(org.id);
            if (!fresh) return org;
            if (org.iconUpdatedAt != null && fresh.iconUpdatedAt == null && connectionId) {
                this.organizationIcons.clear(connectionId, org.id);
            }
            const merged = mergeOrganization(org, fresh);
            if (!sameJson(org, merged)) changed = true;
            return merged;
        });
        if (changed) this.organizations = next;
        for (const read of this.#sharedReads.values()) {
            if (read.connection.backendId !== backendId) continue;
            read.organizations = read.organizations.map(org => {
                const fresh = byId.get(org.id);
                if (!fresh) return org;
                if (org.iconUpdatedAt != null && fresh.iconUpdatedAt == null) {
                    this.organizationIcons.clear(read.connection.id, org.id);
                }
                return mergeOrganization(org, fresh);
            });
        }
    }

    /** Patches a single organization locally after rename or icon update/reset before the background refresh finishes. */
    patchOrganization(updated: Partial<BackendBrowserOrganization> & { id: string }): void {
        if (updated.iconUpdatedAt === null) {
            const connId = this.organizationIconConnectionId(updated.id);
            if (connId) this.organizationIcons.clear(connId, updated.id);
        }
        let changed = false;
        const next = this.organizations.map(org => {
            if (org.id !== updated.id) return org;
            const merged = { ...org, ...updated };
            if (!sameJson(org, merged)) changed = true;
            return merged;
        });
        if (changed) this.organizations = next;
        for (const read of this.#sharedReads.values()) {
            if (!read.organizations.some(org => org.id === updated.id)) continue;
            read.organizations = read.organizations.map(org => (org.id === updated.id ? { ...org, ...updated } : org));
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
        const binding = this.activePlaceBinding();
        return this.daemons.sessions.get(binding?.daemonId ?? this.resolveDaemonId())?.syncStatus ?? 'connected';
    }
    set syncStatus(value: SyncStatus) {
        if (this.primarySession) this.primarySession.syncStatus = value;
    }
    /** True once the feed has been down for `BANNER_DELAY_MS`. */
    get bannerVisible(): boolean {
        const binding = this.activePlaceBinding();
        return this.daemons.sessions.get(binding?.daemonId ?? this.resolveDaemonId())?.bannerVisible ?? false;
    }
    communication: CommunicationStatus = { requests: [], unavailableWatches: 0 };
    communicationRecovered = false;
    readonly sudoApprovals = new SudoApprovalsStore();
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
    readonly #unavailableSession: DaemonSession;
    get streams(): StreamStore {
        return this.primarySession?.streams ?? this.#unavailableSession.streams;
    }
    /** The models each agent offers on the primary daemon, read when a model picker first asks. */
    get models(): ModelsStore {
        return this.primarySession?.models ?? this.#unavailableSession.models;
    }
    /** The pictures the projects show in place of the folder icon. */
    readonly projectIcons: ProjectIconsStore;
    /** The uploaded favicons organizations show across Settings and the Space switcher. */
    readonly organizationIcons: OrganizationIconsStore;
    /** `git` and `gh` on the machine the daemon runs on, and the sign-in to GitHub, for Settings > Source control. Read when the page first asks. */
    get github(): GitHubStore {
        return this.primarySession?.github ?? this.#unavailableSession.github;
    }
    /** What Settings > Source control > GitLab shows: `glab`, the GitLab hosts and the sign-ins (`GET /v1/gitlab`). */
    get gitlab(): GitLabStore {
        return this.primarySession?.gitlab ?? this.#unavailableSession.gitlab;
    }
    /** The daemon's browser settings, with the switch that turns the built-in browser off. The one reader of them: a second one would fence the first one's writes. */
    readonly browserSettings: BrowserSettingsStore;
    /** Agent memory on the daemon: the switch, and the home of the user's personal notes that the window keeps it told of. */
    readonly memory: MemorySettingsStore;
    /** Back and forward through what the window showed. */
    readonly history: NavHistory;
    readonly #spaceStates = observable.map<ProjectId, ProjectState>({}, { deep: false });
    readonly #chatDaemons = new OwnerIndex();
    readonly #runDaemons = new OwnerIndex();
    readonly #workspaceDaemons = new OwnerIndex();
    readonly #openingEnrolledTokens = observable.map<string, symbol>({}, { deep: false });
    readonly #restoringPendingTokens = observable.map<string, symbol>({}, { deep: false });
    readonly #enrolledEnsuring = new Map<string, Promise<EnsuredSpace>>();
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
    /** Pre-connect directory snapshots that still showed a newly connected peer offline; ignored until a newer directory read arrives. */
    readonly #ignoredOfflineDirectory = new Map<string, unknown>();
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
    /** The Space to show that is not there yet. `UNRESOLVED_DAEMON_ID` when it belongs to no device: it waits for the Spaces of the accounts. */
    private pendingSelection: SelectedProjectRecord | null = null;
    /** What follows the first answer of a start; it runs once. */
    #start: Promise<unknown> | undefined;
    #accountSpacesAsked = false;
    readonly #storage: KeyValueStorage | undefined;
    readonly #notify: ((notice: Notice) => void) | undefined;
    readonly #activityEvent: ActivityEventSink | undefined;
    #communicationTimer: ReturnType<typeof setTimeout> | undefined;
    #unsubscribeCommunication: (() => void) | undefined;
    disposed = false;
    readonly cloudOnly: boolean;
    /** The app runs in a browser: no windows, browser tabs, SSH or sign-in of its own. */
    readonly isWebPage: boolean;
    readonly ownsSignIn: boolean;
    readonly canContinueLocally: boolean;
    /** The daemon of this computer for what belongs to the app and not to work on the computer: its version, the built-in browser. */
    readonly computer: Transport;
    private allowLocalWorkspace: boolean;
    readonly #explicitWebAuth: WebAuthBridge | undefined;
    #desktopCloudAuth: { key: string; bridge: WebAuthBridge } | undefined;
    readonly #disposeCallbacks = new Set<() => void>();
    readonly #backends: Backends | undefined;
    readonly #hasEnrolledFactory: boolean;
    readonly #ensureSshDaemon: RootStoreOptions['ensureSshDaemon'];
    readonly #openingSsh = new Map<string, Promise<EnrolledDaemonSession>>();
    #spaceSwitch: ((apply: () => void) => void) | undefined;
    #stopPendingOpen: (() => void) | undefined;
    #openVersion = 0;
    #selectionVersion = 0;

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
            ensureSshDaemon,
            wrapEnrolledTransport,
            createEnrolledTransport,
            remoteDevicesPaused = false,
            cloudOnly = false,
            computer,
            ownsSignIn,
            canContinueLocally,
            webAuth,
        }: RootStoreOptions = {}
    ) {
        this.cloudOnly = cloudOnly;
        this.isWebPage = cloudOnly && !computer;
        this.ownsSignIn = ownsSignIn ?? !this.isWebPage;
        this.canContinueLocally = canContinueLocally ?? (!cloudOnly || Boolean(computer));
        this.computer = computer ?? transport;
        this.allowLocalWorkspace =
            !cloudOnly && this.canContinueLocally && readStored(storage, CONTINUE_WITHOUT_ACCOUNT_KEY) === true;
        this.remoteDevicesPaused = !cloudOnly && remoteDevicesPaused;
        this.#explicitWebAuth = webAuth;
        this.#backends = backends;
        this.#hasEnrolledFactory = Boolean(createEnrolledTransport);
        this.#ensureSshDaemon = ensureSshDaemon;
        this.#storage = storage;
        this.#readHiddenSpaces();
        this.#hiddenDevices = new HiddenDevicesStore(storage);
        this.#hiddenFolders = new HiddenFoldersStore(storage);
        this.#lastChatPlaces = new LastChatPlacesStore(storage);
        this.#lastDevices = new LastDevicesStore(storage);
        this.#spaceOrder = new DeviceOrder(storage, SPACE_ORDER_KEY);
        this.#notify = notify;
        this.#activityEvent = activityEvent;
        this.daemons = new DaemonRegistry(transport, {
            primaryId: primaryDaemonId,
            registerPrimary: !cloudOnly,
            ensureWorkspace,
            ensureSshDaemon,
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
        if (this.primarySession) this.#registerSession(this.primarySession);
        this.#unavailableSession = new DaemonSession(
            UNRESOLVED_DAEMON_ID,
            'enrolled',
            createUnavailableTransport(m.desktop_the_daemon_cannot_be_reached(), false)
        );
        this.#unavailableSession.agentsStatus = 'failed';
        this.#unavailableSession.agentsError = m.desktop_the_daemon_cannot_be_reached();
        this.daemons.setEnrolledPaused(this.remoteDevicesPaused);
        this.browserSettings = new BrowserSettingsStore(this.computer, storage, { forcedDisabled: this.isWebPage });
        // Web opens the selected device's preview without a primary daemon or its browser settings.
        const browserTabEnabled = () => this.isWebPage || this.browserSettings.enabled;
        this.memory = new MemorySettingsStore(backends);
        this.ui = new UiStore(
            storage,
            initialUi,
            projectId => this.projectState(projectId)?.tasks,
            browserTabEnabled,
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
                localDaemonId: this.cloudOnly ? undefined : this.daemons.primaryId,
                deviceForProject: projectId => this.activePlaceBinding(projectId)?.daemonId,
                resolveTarget: (uiProjectId, draftDaemonId) =>
                    this.#resolveNewChatDraftTarget(uiProjectId, draftDaemonId),
                onSynced: (daemonId, draft) => {
                    this.activity.recordRemoteNewChatDraft(daemonId, draft);
                },
                onDeleted: (_daemonId, _projectId, draftId) => {
                    this.activity.clearRemoteNewChatDraft(draftId);
                },
            },
            uiProjectId => this.#scheduleUiOrderPush(uiProjectId)
        );
        this.activity = new ActivityStore(
            {
                projects: () => this.activityProjects,
                projectUi: projectId => this.projectUi(projectId),
                projectState: projectId => this.projectState(projectId),
                uiProjectId: projectId => this.uiProjectIdFor(projectId),
                connected: (daemonId = this.daemons.primaryId) =>
                    this.daemons.entryOf(daemonId)?.status === 'connected' &&
                    this.daemons.sessions.get(daemonId)?.syncStatus === 'connected',
                loading: () =>
                    this.cloudOnly &&
                    (this.phase === 'loading' ||
                        this.isWebInitialLoading ||
                        (this.selectedProjectId ? this.isSpaceDevicesLoading(this.selectedProjectId) : false)),
                isRemovedDevice: daemonId => this.isRemovedDevice(daemonId),
                isLocalDaemon: daemonId => {
                    if (!this.primarySession) return false;
                    if (daemonId && daemonId !== this.daemons.primaryId) return false;
                    return (
                        this.primarySession.transport.capabilities?.localFilesystem ?? this.transport.isLocal !== false
                    );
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
                    this.#stopPendingOpen?.();
                    this.#stopPendingOpen = undefined;
                    const openVersion = ++this.#openVersion;
                    const uiProjectId = this.uiProjectIdFor(projectId);
                    this.selectProject(uiProjectId, {
                        after: () => {
                            if (this.disposed || openVersion !== this.#openVersion) return;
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
                            const isStale = () =>
                                this.disposed ||
                                openVersion !== this.#openVersion ||
                                this.selectedProjectId !== uiProjectId ||
                                ui.navigationVersion !== navigationVersion ||
                                ui.sidePanelPlaceVersion !== panelVersion ||
                                side.selected !== sideSelection;
                            const resolveChat = () => resolveState()?.chats.get(chatId);
                            const reveal = () => {
                                if (isStale()) return;
                                const chat = resolveChat();
                                if (!chat || chat.archivedAt !== undefined) return;
                                if (chat.sideChat) {
                                    revealSideChat(ui, chatId);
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
                            if (resolveChat()) {
                                reveal();
                            } else {
                                this.#stopPendingOpen = when(
                                    () => isStale() || Boolean(resolveChat()),
                                    () => {
                                        this.#stopPendingOpen = undefined;
                                        runInAction(reveal);
                                    },
                                    {
                                        timeout: 30_000,
                                        onError: () => {
                                            this.#stopPendingOpen = undefined;
                                        },
                                    }
                                );
                            }
                        },
                    });
                },
            },
            this.daemons.primaryId
        );
        this.projectIcons = new ProjectIconsStore(
            projectId => this.transportFor({ projectId }),
            projectId => this.#externalProjectIcon(projectId)
        );
        this.organizationIcons = new OrganizationIconsStore((connectionId, teamId) =>
            this.#readOrganizationIcon(connectionId, teamId)
        );
        makeAutoObservable<RootStore, 'transport' | 'webProjects' | 'webAgents' | 'pendingSelection'>(this, {
            pendingSelection: observableRef,
            transport: false,
            ui: false,
            activity: false,
            daemons: false,
            primarySession: false,
            projectIcons: false,
            organizationIcons: false,
            browserSettings: false,
            memory: false,
            sudoApprovals: false,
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
                    this.activity.recordRemoteComposerDraft(daemonId, draft);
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
            reaction(browserTabEnabled, enabled => panelOrder.setHidden(enabled ? [] : ['browser']), {
                fireImmediately: true,
            })
        );
        this.#disposeCallbacks.add(
            reaction(
                () =>
                    [...(this.#backends?.directories.entries() ?? [])].flatMap(([connectionId, directory]) =>
                        directory.machines
                            .filter(machine => machine.accountEnabled === false)
                            .map(machine => [connectionId, machine.id] as const)
                    ),
                machines => {
                    for (const [connectionId, machineId] of machines)
                        this.#closeAccountMachine(connectionId, machineId);
                },
                { fireImmediately: true, equals: sameStructure }
            )
        );
        let previousConnectionAccounts = new Map<string, string>();
        let previousActiveConnections = new Set<string>();
        this.#disposeCallbacks.add(
            reaction(
                () => {
                    const backends = this.#backends;
                    if (!backends) return null;
                    return [
                        backends.loaded,
                        backends.connections.map(
                            connection =>
                                [
                                    connection.id,
                                    connection.status,
                                    connection.backendId && connection.user?.id
                                        ? `${connection.backendId}:${connection.user.id}`
                                        : '',
                                ] as const
                        ),
                    ] as const;
                },
                snapshot => {
                    if (!snapshot) return;
                    const [loaded, connections] = snapshot;
                    const activeConnections = new Set<string>();
                    const nextAccounts = new Map<string, string>();
                    const dropped = new Set<string>();
                    for (const [id, status, account] of connections) {
                        if (!ACTIVE_ENROLLED_CONNECTION_STATUSES.has(status)) {
                            dropped.add(id);
                            continue;
                        }
                        activeConnections.add(id);
                        const before = previousConnectionAccounts.get(id);
                        if (before && account && before !== account) dropped.add(id);
                        if (account) nextAccounts.set(id, account);
                        else if (before) nextAccounts.set(id, before);
                    }
                    if (loaded) {
                        for (const id of previousActiveConnections) {
                            if (!activeConnections.has(id)) dropped.add(id);
                        }
                        for (const peer of this.enrolled.values()) {
                            if (peer.connectionId && !activeConnections.has(peer.connectionId))
                                dropped.add(peer.connectionId);
                        }
                        for (const entry of this.daemons.entries.values()) {
                            if (
                                entry.kind === 'enrolled' &&
                                entry.connectionId &&
                                !activeConnections.has(entry.connectionId)
                            ) {
                                dropped.add(entry.connectionId);
                            }
                        }
                    }
                    previousActiveConnections = activeConnections;
                    previousConnectionAccounts = nextAccounts;
                    for (const connectionId of dropped) this.#dropConnectionPeers(connectionId);
                },
                { fireImmediately: true, equals: sameStructure }
            )
        );
        // The model starts the selected conversation before secondary reads, including when no ChatView is mounted yet.
        this.#disposeCallbacks.add(
            reaction(
                () => (this.selectedProjectId ? this.#openChatStreamTarget(this.selectedProjectId) : undefined),
                target => {
                    if (target) void target.streams.of(target.runId).load();
                },
                { fireImmediately: true, equals: (a, b) => a?.streams === b?.streams && a?.runId === b?.runId }
            )
        );
        if (this.cloudOnly) {
            this.#disposeCallbacks.add(
                reaction(
                    () => this.#isWebBootPending,
                    pending => {
                        if (!pending && this.phase === 'ready') this.webBootSettled = true;
                    },
                    { fireImmediately: true }
                )
            );
        }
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
                        COMMUNICATION_RECOVERED_MS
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
        return this.selectedProjectId ? this.projectState(this.selectedProjectId) : undefined;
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
        if (!this.#backends) return false;
        if (!this.#hasEnrolledFactory && !(typeof window !== 'undefined' && window.desktop?.backends)) return false;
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
        if (this.#waitingForWorkerLinks()) return true;
        for (const machine of this.#otherMachines(conn, { teamId: this.#teamIdOfSpace(space) })) {
            if (machine.online && this.isEnrolledDaemonConnecting(enrolledDaemonId(conn.id, machine.id))) return true;
        }
        return false;
    }

    #hasUnstartedOnlineSpaceMachine(uiProjectId: ProjectId): boolean {
        const canAutoOpen =
            this.#hasEnrolledFactory || (typeof window !== 'undefined' && Boolean(window.desktop?.backends));
        if (!this.watchLinksActive || this.remoteDevicesPaused || !canAutoOpen) return false;
        const space = this.spaceForUiProject(uiProjectId);
        const conn = space && this.#backends?.connected.find(candidate => candidate.backendId === space.backendId);
        if (!conn || !this.#backends?.directories.get(conn.id)) return false;
        return this.#otherMachines(conn, { teamId: this.#teamIdOfSpace(space) }).some(machine => {
            if (!machine.online) return false;
            const daemonId = enrolledDaemonId(conn.id, machine.id);
            return !this.enrolled.has(daemonId) && !this.daemons.entryOf(daemonId);
        });
    }

    get #isWebBootPending(): boolean {
        if (!this.cloudOnly) return false;
        if (this.phase === 'loading') return true;
        if (this.phase !== 'ready') return false;
        if (this.needsWebClientConfirmation || this.remoteDevicesPaused) return false;
        const project = this.selectedProject;
        if (!project) {
            if (this.pendingRemoteSelection?.status === 'connecting') return true;
            const conn = this.#backends?.activeRemote;
            if (conn && isConnected(conn) && !this.#backends?.directories.get(conn.id)) return true;
            return false;
        }
        const bindings = this.projectBindings(project.id);
        if (
            bindings.some(
                binding =>
                    !this.isRemovedDevice(binding.daemonId) &&
                    binding.status === 'connected' &&
                    binding.state?.status === 'ready'
            )
        ) {
            return false;
        }
        if (this.isSpaceDevicesLoading(project.id) || this.#hasUnstartedOnlineSpaceMachine(project.id)) return true;
        if (
            bindings.some(
                binding =>
                    !this.isRemovedDevice(binding.daemonId) &&
                    (binding.status === 'connecting' ||
                        (binding.status === 'connected' && (!binding.state || binding.state.status === 'loading')))
            )
        ) {
            return true;
        }
        if (
            this.spaceMachineChoices(project.id).some(
                choice =>
                    choice.status === 'connecting' ||
                    (choice.online && this.isEnrolledDaemonConnecting(choice.daemonId))
            )
        ) {
            return true;
        }
        return false;
    }

    /** True on initial Web load/reload until the first device in the Space becomes ready or devices settle. */
    get isWebInitialLoading(): boolean {
        return this.cloudOnly && !this.webBootSettled && this.#isWebBootPending;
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
            if (
                this.spaceMachineChoices(projectId).some(
                    choice => choice.linked && (choice.online || choice.status === 'connecting')
                )
            )
                return false;
            return state.status === 'ready';
        }
        const activeProject = binding ? binding.state : state;
        if (!activeProject || activeProject.status !== 'ready') return false;
        const target = this.#openChatStreamTarget(projectId);
        if (!target) return true;
        const stream = target.streams.peek(target.runId);
        return stream?.status === 'ready' || stream?.status === 'failed';
    }

    #openChatStreamTarget(projectId: ProjectId) {
        const binding = this.activePlaceBinding(projectId);
        const activeProject = binding?.state ?? this.projectState(projectId);
        if (!activeProject || activeProject.backendOnly || activeProject.status !== 'ready') return undefined;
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
        if (!streamRunId) return undefined;
        const streams = this.streamsFor({
            projectId: activeProject.id,
            ...(chat && { chatId: chat.id }),
            ...(binding && { transport: binding.transport }),
        });
        return { streams, runId: streamRunId };
    }

    /**
     * True once secondary worktree, Git, and side-panel reads can run without competing with the active Space's
     * chat list or open chat messages on any daemon.
     */
    get secondaryDataReady(): boolean {
        if (!this.projectScreenReady || !this.hasActivePlace || !this.selectedProjectId) return false;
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

        const machines = this.machinesExceptThis(connection).filter(machine => machine.accountEnabled !== false);
        return (
            machines.some(
                machine =>
                    (machine.ownerUserId === connection.user?.id || Boolean(machine.usableTeamIds?.length)) &&
                    machine.controllerRequired &&
                    machine.workspace?.access === 'none'
            ) &&
            !machines.some(machine => machine.workspace?.access === 'owner' || machine.workspace?.access === 'member')
        );
    }

    /** The device that has it; of several, the one of the open place. */
    #ownerIn(index: OwnerIndex, id: string | null | undefined): string | undefined {
        const owners = index.of(id);
        if (owners.length < 2) return owners[0];
        const open = this.activePlaceBinding()?.daemonId;
        return open && owners.includes(open) ? open : owners[0];
    }

    /** The device that has a project of this ID. Of several, the one whose place is open wins, then this computer. */
    #projectOwner(projectId: ProjectId): DaemonSession | EnrolledDaemonSession | undefined {
        const owners = this.#sessions().filter(
            session => session.projects.some(({ id }) => id === projectId) || session.states.has(projectId)
        );
        if (owners.length < 2) return owners[0];
        const open = [this.activePlaceBinding(), this.activePlaceBinding(this.uiProjectIdFor(projectId))].find(
            binding => binding?.project.id === projectId
        );
        return owners.find(({ daemonId }) => daemonId === open?.daemonId) ?? owners[0];
    }

    /** Which daemon owns a project/chat/workspace place (`local`, `enrolled:<conn>:<mach>`), for a caller that has no device: one that has it names it. */
    resolveDaemonId(target?: PlaceTransportTarget): string {
        if (target?.daemonId) return target.daemonId;
        const owner =
            this.#ownerIn(this.#chatDaemons, target?.chatId) ??
            this.#ownerIn(this.#runDaemons, target?.runId) ??
            this.#ownerIn(this.#workspaceDaemons, target?.workspaceId);
        if (owner) return owner;
        const projectId =
            target?.projectId ??
            (target?.chatId || target?.runId || target?.workspaceId ? undefined : this.selectedProjectId);
        if (projectId) {
            const pending = this.pendingSelection;
            if (pending?.projectId === projectId && pending.daemonId !== UNRESOLVED_DAEMON_ID) return pending.daemonId;
            const projectOwner = this.#projectOwner(projectId);
            if (projectOwner) return projectOwner.daemonId;
            const state = this.projectState(projectId);
            const isBackendOnly = projectId.startsWith('[') || state?.backendOnly === true;
            if (
                !isBackendOnly &&
                !this.cloudOnly &&
                (this.projects.some(local => local.id === projectId) || state !== undefined)
            ) {
                return this.daemons.primaryId;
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

    #reconcileSideChats(projectId: ProjectId): void {
        const uiProjectId = this.uiProjectIdFor(projectId);
        const store = loadedOrStoredSideChatsOf(uiProjectId);
        if (!store || store.tabs.length === 0) return;

        const bindings = this.projectBindings(uiProjectId);
        const readyStates = bindings.flatMap(binding =>
            binding.status === 'connected' && binding.state?.status === 'ready' ? [binding.state] : []
        );
        if (readyStates.length === 0) return;

        const space = this.spaceForUiProject(uiProjectId);
        let hasUnavailableDevice =
            this.remoteDevicesPaused ||
            bindings.some(binding => binding.status !== 'connected' || binding.state?.status !== 'ready');
        if (!hasUnavailableDevice && space) {
            const conn = this.#backends?.connected.find(candidate => candidate.backendId === space.backendId);
            const dir = conn && this.#backends?.directories.get(conn.id);
            if (!conn || !dir) {
                hasUnavailableDevice = true;
            } else {
                const others = this.#otherMachines(conn, { teamId: this.#teamIdOfSpace(space) });
                if (
                    others.some(machine => {
                        const daemonId = `enrolled:${conn.id}:${machine.id}`;
                        const peer = this.enrolled.get(daemonId);
                        if (!peer) return true;
                        const entry = this.daemons.entryOf(daemonId);
                        if (entry?.status !== 'connected' || peer.offlineStale) return true;
                        const link = this.spaceLinksOf(peer).find(
                            candidate => candidate.backendId === space.backendId && candidate.spaceId === space.spaceId
                        );
                        return link !== undefined && peer.states.get(link.projectId)?.status !== 'ready';
                    })
                ) {
                    hasUnavailableDevice = true;
                }
            }
        }

        for (const tabId of [...store.tabs]) {
            const found = readyStates.find(state => state.chats.has(tabId))?.chats.get(tabId);
            if (found) {
                if (found.archivedAt !== undefined || !isSideChat(found)) store.close(tabId);
            } else if (!hasUnavailableDevice && store.pending === 0) {
                store.close(tabId);
            }
        }
    }

    /** Records which daemon owns a newly created chat synchronously before SSE `chat.upserted` arrives. */
    rememberChatDaemon(chatId: ChatId, daemonId: string): void {
        if (chatId && daemonId) this.#chatDaemons.prefer(chatId, daemonId);
    }

    /** Records which daemon owns an opened/created worktree synchronously. */
    rememberWorkspaceDaemon(workspaceId: WorkspaceId, daemonId: string): void {
        if (workspaceId && daemonId) this.#workspaceDaemons.prefer(workspaceId, daemonId);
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
        const owner = this.#projectOwner(projectId);
        const owned =
            owner?.projects.find(candidate => candidate.id === projectId) ?? owner?.states.get(projectId)?.project;
        if (owned) return owned;
        const sharedChoice = this.allSharedSpaces.find(choice => keyOf(choice) === projectId);
        return sharedChoice ? this.sharedProject(sharedChoice) : this.projectState(projectId)?.project;
    }

    /** The registered session behind a raw, gated, or unavailable daemon transport. */
    /** The devices of the person that are connected and have been read: this computer, and the machines their accounts say they own. */
    get ownSessions(): DaemonSession[] {
        return [...this.daemons.sessions.values()].filter(session => {
            if (session.phase !== 'ready' || this.daemons.entryOf(session.daemonId)?.status !== 'connected')
                return false;
            if (session === this.primarySession || parseSshDaemonId(session.daemonId)) return true;
            const enrolled = parseEnrolledDaemonId(session.daemonId);
            const machines = enrolled && this.#backends?.directories.get(enrolled.connectionId)?.machines;
            return machines?.find(({ id }) => id === enrolled?.machineId)?.workspace?.access === 'owner';
        });
    }

    sessionForTransport(transport: Transport | undefined): DaemonSession | undefined {
        return this.daemons.sessionForTransport(transport);
    }

    /** Returns the device behind a transport, including an enrolled peer's gated transport. */
    daemonIdForTransport(transport: Transport): string | undefined {
        return this.daemons.daemonIdOf(transport);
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

    #sessionForTarget(target?: PlaceTransportTarget & { transport?: Transport }): DaemonSession {
        const transport = target?.transport ?? this.daemons.transportOf(this.resolveDaemonId(target));
        return this.daemons.sessionForTransport(transport) ?? this.#unavailableSession;
    }

    streamsFor(target?: PlaceTransportTarget & { transport?: Transport }): StreamStore {
        return this.#sessionForTarget(target).streams;
    }

    modelsFor(target?: PlaceTransportTarget & { transport?: Transport }): ModelsStore {
        return this.#sessionForTarget(target).models;
    }

    agentsFor(target?: { transport?: Transport }): {
        agents: AgentInfo[];
        status: 'loading' | 'ready' | 'failed';
        error: string;
        refresh: () => Promise<void>;
    } {
        const session = this.sessionForTransport(target?.transport) ?? this.#unavailableSession;
        return {
            agents: session.agents,
            status: session.agentsStatus,
            error: session.agentsError,
            refresh: () => this.refreshAgentsFor(target?.transport),
        };
    }

    commandFor(transport: Transport, input: CommandInput): Promise<CommandResult> {
        const session = this.sessionForTransport(transport) ?? this.#unavailableSession;
        return this.#commandOn(session.gatedTransport, input, session.daemonId);
    }

    refreshAgentsFor(transport?: Transport): Promise<void> {
        const session = this.sessionForTransport(transport);
        return session ? session.refreshAgents(() => !this.disposed) : Promise.resolve();
    }

    projectsFor(transport?: Transport): Project[] {
        return this.sessionForTransport(transport)?.projects ?? [];
    }

    githubFor(transport?: Transport): GitHubStore {
        return (this.sessionForTransport(transport) ?? this.#unavailableSession).github;
    }

    toolsFor(transport?: Transport) {
        return (this.sessionForTransport(transport) ?? this.#unavailableSession).tools;
    }

    gitlabFor(transport?: Transport): GitLabStore {
        return (this.sessionForTransport(transport) ?? this.#unavailableSession).gitlab;
    }

    /** Retries connecting to a remembered remote/enrolled selection. */
    async retryPendingSelection(): Promise<void> {
        if (this.remoteDevicesPaused) return;
        const pending = this.pendingSelection;
        if (!pending) return;
        const parsed = parseEnrolledDaemonId(pending.daemonId);
        if (parsed && this.#isConnectionGone(parsed.connectionId)) {
            if (!this.cloudOnly) this.clearPendingSelection();
            return;
        }
        this.applyWorkspaceStatus({ daemonId: pending.daemonId, status: 'connecting' });
        await this.#restorePendingEnrolledSelection(pending);
    }

    /** Clears an unavailable remembered remote selection and moves to the first available local project. */
    clearPendingSelection(): void {
        this.pendingSelection = null;
        this.selectedProjectId = null;
        const first = this.#firstProject() ?? this.projects[0];
        if (first) this.selectProject(first.id, { instant: true });
    }

    /** Returns the status of a remembered remote/enrolled selection when unavailable, offline, revoked, or connecting. */
    get pendingRemoteSelection():
        | { projectId: ProjectId; daemonId: string; status: DaemonEntryStatus; error?: string }
        | undefined {
        const pending = this.pendingSelection;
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

    get isUsingLocalWorkspace(): boolean {
        return this.allowLocalWorkspace && !this.#backends?.hasSignedInAccount;
    }

    continueWithoutAccount(): void {
        if (!this.canContinueLocally) return;
        // A window without this computer has nothing to open: the choice is for the one that loads next.
        this.allowLocalWorkspace = !this.cloudOnly;
        writeStored(this.#storage, CONTINUE_WITHOUT_ACCOUNT_KEY, true);
        const gone = new Set<string>();
        for (const peer of this.enrolled.values()) {
            if (peer.connectionId && this.#isConnectionGone(peer.connectionId)) gone.add(peer.connectionId);
        }
        for (const entry of this.daemons.entries.values()) {
            if (entry.kind === 'enrolled' && entry.connectionId && this.#isConnectionGone(entry.connectionId)) {
                gone.add(entry.connectionId);
            }
        }
        for (const connectionId of gone) this.#dropConnectionPeers(connectionId);
    }

    /** Maps a daemon-local project ID to its Space/sidebar UI project ID when represented inside a Space. `peers` are the devices that may have it. */
    uiProjectIdFor(projectId: ProjectId, peers?: Iterable<DaemonSession | EnrolledDaemonSession>): ProjectId {
        if (this.#spaceStates.has(projectId) || (!peers && this.projects.some(candidate => candidate.id === projectId)))
            return projectId;
        for (const peer of peers ?? this.enrolled.values()) {
            const link = this.#linkOfSession(peer, projectId);
            if (!link) continue;
            const id = this.uiProjectIdOfSpace(link);
            if (id) return id;
        }
        return projectId;
    }

    /** What the sidebar shows for a Space of an account: the project of this computer that is linked to it, or the Space itself. */
    uiProjectIdOfSpace({
        backendId,
        spaceId,
    }: Pick<WorkerBackendLink, 'backendId' | 'spaceId'>): ProjectId | undefined {
        const local = this.projects.find(candidate => {
            const own = this.#ownLink(candidate.id);
            return own?.backendId === backendId && own?.spaceId === spaceId;
        });
        if (local) return local.id;
        const shared = this.allSharedSpaces.find(
            choice => choice.connection.backendId === backendId && choice.space.id === spaceId
        );
        return shared && keyOf(shared);
    }

    /** The `ProjectUi` owning a sidebar Space or project ID. */
    projectUi(projectId: ProjectId): ProjectUi {
        return this.ui.forProject(this.uiProjectIdFor(projectId));
    }

    #daemonProjectIdForChat(chatId: ChatId | undefined, fallbackProjectId: ProjectId): ProjectId {
        if (!chatId) return fallbackProjectId;
        const fromActivity = this.activity.chats.get(chatId)?.projectId;
        if (fromActivity) return fromActivity;
        for (const state of this.#allProjectStates()) {
            const chat = state.chats.get(chatId);
            if (chat) return chat.projectId;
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
            this.activity.draftSyncSupportedForDaemon(daemonId)
        );
    }

    #resolveNewChatDraftTarget(uiProjectId: ProjectId, draftDaemonId?: string) {
        if (this.disposed) return undefined;
        const bindings = this.projectBindings(uiProjectId);
        const binding = draftDaemonId
            ? bindings.find(candidate => candidate.daemonId === draftDaemonId)
            : (bindings.find(candidate => candidate.daemonId === this.primarySession?.daemonId) ??
              this.defaultPlaceBinding(uiProjectId));
        const daemonId = binding?.daemonId ?? draftDaemonId ?? this.resolveDaemonId({ projectId: uiProjectId });
        const resolved = workspaceBinding(this, uiProjectId, binding, daemonId);
        if (!this.#isDraftSyncSupported(resolved.daemonId, resolved.nativeProjectId)) return undefined;
        return {
            daemonId: resolved.daemonId,
            projectId: resolved.nativeProjectId,
            transport: resolved.transport,
        };
    }

    #onProjectSnapshot(daemonId: string, snapshot: ProjectSnapshot, requestedAt: number | undefined): void {
        if (this.disposed || (this.remoteDevicesPaused && !this.#isLocalDaemon(daemonId))) return;
        const projectId = snapshot.project.id;
        for (const chat of snapshot.chats) {
            this.#chatDaemons.add(chat.id, daemonId);
            if (chat.workspace?.id) this.#workspaceDaemons.add(chat.workspace.id, daemonId);
        }
        for (const run of snapshot.runs) this.#runDaemons.add(run.id, daemonId);
        if (snapshot.composerDrafts !== undefined || snapshot.newChatDrafts !== undefined) {
            this.#draftSyncProjects.add(`${daemonId}\0${projectId}`);
        }
        if (snapshot.composerDrafts !== undefined) {
            const chatIds = new Set(snapshot.chats.map(chat => chat.id));
            composerDraftSync.reconcileProjectSnapshot(
                daemonId,
                projectId,
                snapshot.composerDrafts,
                chatIds,
                requestedAt
            );
        }
        if (snapshot.newChatDrafts !== undefined) {
            this.projectUi(projectId).reconcileRemoteNewChatDrafts(daemonId, projectId, snapshot.newChatDrafts);
        }
        this.#reconcileProjectUiOrder(daemonId, snapshot);
        if (snapshot.worktreeNames) this.#syncWorktreeNames(daemonId, projectId, snapshot.worktreeNames);
        this.#reconcileSideChats(projectId);
    }

    worktreeNamesScope(projectId: ProjectId, daemonId: string): string {
        const space = this.#isLocalDaemon(daemonId)
            ? undefined
            : this.spaceForUiProject(this.uiProjectIdFor(projectId));
        return worktreeNameScope(projectId, daemonId, space);
    }

    #syncWorktreeNames(daemonId: string, projectId: ProjectId, document: WorktreeNamesDocument): void {
        const transport = this.daemons.transportOf(daemonId);
        const write = transport.saveProjectWorktreeNames;
        if (!write) return;

        this.ui.worktreeNames.sync(this.worktreeNamesScope(projectId, daemonId), document, update =>
            write.call(transport, projectId, update)
        );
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
        return this.projectBindings(uiProjectId);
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
        if (payload.targetKey.startsWith('failure:') || payload.targetKey.startsWith('question:')) {
            void this.#pushSystemNotificationRead(daemonId, daemonProjectId, payload);
            return;
        }
        const ui = this.projectUi(daemonProjectId);
        ui.notePendingReadPush(payload.targetKey, payload.generationId);
        void this.#syncChatReadUpdate(
            daemonId,
            daemonProjectId,
            { seen: { [payload.targetKey]: payload.generationId } },
            { pendingSeen: { [payload.targetKey]: payload.generationId } }
        );
    }

    /** Sent by itself: a daemon, or an older server before it, that refuses the key must not refuse other reads with it. */
    async #pushSystemNotificationRead(
        daemonId: string,
        daemonProjectId: ProjectId,
        { targetKey, generationId }: MarkChatReadPayload
    ): Promise<void> {
        const transport = this.daemons.transportOf(daemonId);
        const supported = targetKey.startsWith('question:')
            ? this.activity.questionReadsForDaemon(daemonId)
            : this.activity.failureReadsForDaemon(daemonId);
        if (!transport.updateChatReadState || !supported) return;
        try {
            await transport.updateChatReadState(daemonProjectId, { seen: { [targetKey]: generationId } });
        } catch {
            // Sent again when the chat is looked at again.
            if (!this.disposed) this.projectUi(daemonProjectId).clearPendingReadPush(targetKey, generationId, false);
        }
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
        const ssh = parseSshDaemonId(daemonId);
        if (ssh)
            return (
                remoteEnvironments.environments.find(env => env.id === ssh.environmentId)?.name ??
                m.desktop_connections_remote_device()
            );
        const parsed = parseEnrolledDaemonId(daemonId);
        if (parsed) {
            const machine = this.#backends?.directories
                .get(parsed.connectionId)
                ?.machines.find(m => m.id === parsed.machineId);
            if (machine) return machine.name;
        }
        return m.desktop_connections_remote_device();
    }

    /** A remembered device that is no longer in its backend's successfully read machine list, or whose backend connection is signed out or gone. */
    isRemovedDevice(daemonId: string): boolean {
        const ssh = parseSshDaemonId(daemonId);
        if (ssh) return !remoteEnvironments.environments.some(env => env.id === ssh.environmentId);
        const status = this.daemons.entryOf(daemonId)?.status;
        if (status === 'connected' || status === 'connecting') return false;
        const parsed = parseEnrolledDaemonId(daemonId);
        if (!parsed) return false;
        if (this.#isConnectionGone(parsed.connectionId)) return true;
        const directory = this.#backends?.directories.get(parsed.connectionId);
        // A failed read leaves an empty or old list: only a list the cloud did give can say the device is gone.
        return Boolean(
            directory && !directory.machinesError && !directory.machines.some(m => m.id === parsed.machineId)
        );
    }

    #isConnectionGone(connectionId: string): boolean {
        const backends = this.#backends;
        if (!backends) return false;
        const connection = backends.connectionOf(connectionId);
        if (!connection) return backends.loaded;
        return !ACTIVE_ENROLLED_CONNECTION_STATUSES.has(connection.status);
    }

    #dropConnectionPeers(connectionId: string): void {
        const matchesDaemon = (daemonId: string | null | undefined): boolean =>
            Boolean(daemonId && parseEnrolledDaemonId(daemonId)?.connectionId === connectionId);
        const peers = [...this.enrolled.values()].filter(peer => peer.connectionId === connectionId);
        const hasEntries = [...this.daemons.entries.values()].some(
            entry => entry.kind === 'enrolled' && entry.connectionId === connectionId
        );
        const hasPending =
            matchesDaemon(this.pendingSelection?.daemonId) ||
            matchesDaemon(this.ui.settingsDaemonId) ||
            [...this.#openingEnrolledTokens.keys()].some(matchesDaemon) ||
            [...this.#restoringPendingTokens.keys()].some(matchesDaemon) ||
            [...this.#enrolledEnsuring.keys()].some(matchesDaemon) ||
            [...this.#pendingSpaceEnsure.keys()].some(matchesDaemon);

        runInAction(() => {
            const ownsSelection = (chatId: ChatId | null, runId: RunId | null): boolean => {
                if (chatId !== null) {
                    if (this.#chatDaemons.of(chatId).some(matchesDaemon)) return true;
                    if (peers.some(peer => [...peer.states.values()].some(state => state.chats.has(chatId))))
                        return true;
                }
                if (runId !== null) {
                    if (this.#runDaemons.of(runId).some(matchesDaemon)) return true;
                    if (peers.some(peer => [...peer.states.values()].some(state => state.runs.has(runId)))) return true;
                }
                return false;
            };
            this.ui.clearDaemonSelections(matchesDaemon, ownsSelection);
            if (matchesDaemon(this.ui.settingsDaemonId)) {
                this.ui.setSettingsDaemonId(this.daemons.primaryId);
            }
            if (matchesDaemon(this.pendingSelection?.daemonId)) {
                this.clearPendingSelection();
            }

            if (peers.length === 0 && !hasEntries && !hasPending) return;

            for (const peer of peers) {
                this.#disposePeer(peer);
                this.enrolled.delete(peer.daemonId);
            }
            this.daemons.dropConnection(connectionId);
            for (const key of [...this.#openingEnrolledTokens.keys()]) {
                if (matchesDaemon(key)) this.#openingEnrolledTokens.delete(key);
            }
            for (const key of [...this.#restoringPendingTokens.keys()]) {
                if (matchesDaemon(key)) this.#restoringPendingTokens.delete(key);
            }
            for (const key of [...this.#enrolledEnsuring.keys()]) {
                if (matchesDaemon(key)) this.#enrolledEnsuring.delete(key);
            }
            for (const key of [...this.#pendingSpaceEnsure.keys()]) {
                if (matchesDaemon(key)) this.#pendingSpaceEnsure.delete(key);
            }
        });
    }

    /** The operating system of a daemon's device, and its Linux distribution, as far as they are known. */
    daemonSystem(daemonId: string): DeviceSystem {
        const direct = parseSshDaemonId(daemonId);
        if (direct) {
            const env = remoteEnvironments.environments.find(env => env.id === direct.environmentId);
            const distro = env && sshDistroOf(env, remoteEnvironments.statusOf(env.id));
            return { platform: 'linux', ...(distro && { distro }) };
        }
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
        const local = this.#ownLink(uiProjectId);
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
        const space = this.spaceForUiProject(uiProjectId);
        const sessions = [...(this.primarySession ? [this.primarySession] : []), ...this.enrolled.values()];
        return sessions.flatMap(session => {
            const link = space
                ? this.spaceLinksOf(session).find(
                      link => link.backendId === space.backendId && link.spaceId === space.spaceId
                  )
                : undefined;
            const project = session.projects.find(project => project.id === (link?.projectId ?? uiProjectId));
            if (!project) return [];
            const entry = this.daemons.entryOf(session.daemonId);
            const machineId = session.machineId ?? this.#ownMachineId(space?.backendId);
            return [
                {
                    daemonId: session.daemonId,
                    ...(machineId && { machineId }),
                    ...(space && { backendId: space.backendId, spaceId: space.spaceId }),
                    isLocal: session.transport.capabilities?.localFilesystem ?? session === this.primarySession,
                    status: entry?.status ?? 'connecting',
                    ...(entry?.error && { error: entry.error }),
                    transport: entry ? this.daemons.transportOf(session.daemonId) : session.transport,
                    project,
                    state: session.offlineStale ? undefined : session.states.get(project.id),
                    ...(session.wentOffline && { wentOffline: true as const }),
                },
            ];
        });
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
        const binding = this.projectBindings(target.projectId).find(candidate => candidate.daemonId === daemonId);
        if (!binding?.machineId) return undefined;
        return { ...space, machineId: binding.machineId, transport: binding.transport };
    }

    #pairedSshIndexByKey(backendId?: string | null, machineId?: string): number {
        if (this.isWebPage || !machineId) return -1;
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

    /** The machine this computer is on a backend, as its own daemon says. */
    #ownMachineId(backendId: string | null | undefined): string | undefined {
        return this.#backends?.worker.memberships.find(membership => membership.backendId === backendId)?.machineId;
    }

    /** The user's machines of an account without this computer, and none until its daemon has said which of them it is: it must never be taken for another device. */
    #otherMachines(
        connection: BackendConnection,
        options?: { ownerOnly?: boolean; teamId?: string }
    ): BackendMachineView[] {
        if (this.#waitingForWorkerLinks()) return [];
        return this.machinesExceptThis(connection).filter(machine => {
            if (machine.accountEnabled === false) return false;
            if (machine.workspace?.access === 'owner') return true;
            return (
                !options?.ownerOnly &&
                machine.workspace?.access === 'member' &&
                Boolean(options?.teamId && machine.usableTeamIds?.includes(options.teamId))
            );
        });
    }

    /** The account directory includes Spaces already linked to a daemon, unlike the sidebar-only shared list. */
    #teamIdOfSpace(space: { backendId: string; spaceId: string } | undefined): string | undefined {
        if (!space) return undefined;
        return (
            this.organizationIdOfSpace(space) ??
            this.allSharedSpaces.find(
                choice => choice.connection.backendId === space.backendId && choice.space.id === space.spaceId
            )?.space.teamId
        );
    }

    /** Updates an account preference and immediately closes the device when it is turned off. */
    setMachineAccountEnabled(
        connection: BackendConnection,
        machine: Pick<BackendMachineView, 'id'>,
        enabled: boolean
    ): void {
        this.#backends?.setMachineAccountEnabled(connection, machine.id, enabled);
        if (!enabled) this.#closeAccountMachine(connection.id, machine.id);
    }

    #closeAccountMachine(connectionId: string, machineId: string): void {
        const daemonId = enrolledDaemonId(connectionId, machineId);
        const peer = this.enrolled.get(daemonId);
        if (peer) this.#disposePeer(peer);
        else this.daemons.entryOf(daemonId)?.transport.close?.();
        this.enrolled.delete(daemonId);
        this.daemons.entries.delete(daemonId);
        this.#openingEnrolledTokens.delete(daemonId);
        this.#pendingSpaceEnsure.delete(daemonId);
    }

    /** The machines of an account without this computer, whatever the user may do with them. */
    machinesExceptThis(connection: Pick<BackendConnection, 'id' | 'backendId'>): BackendMachineView[] {
        const ownId = this.#ownMachineId(connection.backendId);
        return (this.#backends?.directories.get(connection.id)?.machines ?? []).filter(({ id }) => id !== ownId);
    }

    /** Keeps this computer from being open as another device too, which shows its chats twice. It can be open already: its daemon may have said late which machine it is. */
    #excludeOwnMachine(): void {
        for (const { id, backendId } of this.#backends?.connections ?? []) {
            const machineId = this.#ownMachineId(backendId);
            if (!machineId) continue;
            const daemonId = enrolledDaemonId(id, machineId);
            const peer = this.enrolled.get(daemonId);
            runInAction(() => {
                if (!this.cloudOnly) this.ui.renameDevice(daemonId, this.daemons.primaryId);
                if (peer) this.#disposePeer(peer);
                this.enrolled.delete(daemonId);
                this.#openingEnrolledTokens.delete(daemonId);
                this.#pendingSpaceEnsure.delete(daemonId);
                this.daemons.exclude(daemonId);
                if (this.pendingSelection?.daemonId !== daemonId) return;
                this.pendingSelection = { ...this.pendingSelection, daemonId: UNRESOLVED_DAEMON_ID };
                void this.#readAccountSpaces().then(() => this.#settleSelection());
            });
        }
    }

    #remoteConnections() {
        const connected = this.#backends?.connected ?? [];
        const cloud = connected.find(conn => conn.id === CLOUD_BACKEND_CONNECTION_ID);
        return [...(cloud ? [cloud] : []), ...connected.filter(conn => conn.id !== CLOUD_BACKEND_CONNECTION_ID)];
    }

    /** Orders unordered remote choices like Settings > Devices (Cloud first, then paired SSH), then applies saved `deviceOrder`. */
    #sortRemoteChoices<T extends { daemonId: string; machineId?: string; backendId?: string }>(
        choices: readonly T[]
    ): T[] {
        const defaultOrdered = choices
            .map((choice, index) => {
                const direct = parseSshDaemonId(choice.daemonId);
                if (direct)
                    return {
                        choice,
                        index,
                        sshIndex: remoteEnvironments.environments.findIndex(env => env.id === direct.environmentId),
                    };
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
        if (machineId && parseSshDaemonId(machineId)) return machineId;
        const ssh = this.#pairedSshEnvironment(backendId, machineId);
        return ssh ? `ssh:${ssh.id}` : machineId;
    }

    /** Keys used to match a device against `deviceOrder`, spanning paired SSH and Cloud registrations. */
    deviceOrderKeys(choice: { daemonId: string; machineId?: string; backendId?: string }): string | readonly string[] {
        if (parseSshDaemonId(choice.daemonId)) return choice.daemonId;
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
    availableCreateMachines(options?: { ownerOnly?: boolean; preferredDaemonId?: string; backendId?: string }): Array<{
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
        if (this.remoteDevicesPaused) return localChoices;
        const byKey = new Map<string, CreateMachineChoice>();
        for (const conn of this.#remoteConnections()) {
            if (options?.backendId && conn.backendId !== options.backendId) continue;
            for (const machine of this.#otherMachines(conn, { ownerOnly: options?.ownerOnly })) {
                if (!machine.online) continue;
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
        if (!this.isWebPage && !options?.backendId && this.#ensureSshDaemon) {
            for (const env of remoteEnvironments.environments) {
                const daemonId = sshDaemonId(env.id);
                if (
                    remoteEnvironments.statusOf(env.id).state !== 'connected' ||
                    this.#activeSshPair(env) ||
                    byKey.has(daemonId)
                )
                    continue;
                byKey.set(daemonId, { daemonId, name: env.name, isLocal: false });
            }
        }
        const remoteChoices = this.#sortRemoteChoices([...byKey.values()]);
        return [...localChoices, ...remoteChoices];
    }

    /** All online/known machines available for starting chats in a sidebar project/Space: this computer first, then the others in the order of the devices. */
    spaceMachineChoices(uiProjectId: ProjectId): DaemonMachineChoice[] {
        const bindings = this.projectBindings(uiProjectId);
        const space = this.spaceForUiProject(uiProjectId);
        const candidates: DaemonMachineChoice[] = [];
        const add = (
            daemonId: string,
            known: { name: string; answers: boolean; connectionId?: string; machineId?: string; backendId?: string }
        ) => {
            const binding = bindings.find(candidate => candidate.daemonId === daemonId);
            const entry = this.daemons.entryOf(daemonId);
            const status = binding?.status ?? entry?.status ?? (known.answers ? 'connected' : 'offline');
            const error = binding?.error ?? entry?.error;
            const machineId = binding?.machineId ?? known.machineId;
            const backendId = space?.backendId ?? known.backendId;
            candidates.push({
                daemonId,
                isLocal: binding?.isLocal ?? daemonId === this.primarySession?.daemonId,
                name: known.name,
                ...(machineId && { machineId }),
                ...(known.connectionId && { connectionId: known.connectionId }),
                ...(backendId && { backendId }),
                ...(space && { spaceId: space.spaceId }),
                online: known.answers && (status === 'connected' || status === 'connecting'),
                linked: Boolean(binding),
                status,
                ...(error && { error }),
                ...(binding && { binding }),
            });
        };
        const own = this.primarySession;
        if (own && (space || bindings.some(({ daemonId }) => daemonId === own.daemonId)))
            add(own.daemonId, { name: thisComputerName(), answers: own.phase === 'ready' });
        if (!this.remoteDevicesPaused) {
            const spaceConn = space && this.#backends?.connectionOfBackend(space.backendId);
            for (const conn of space ? (spaceConn ? [spaceConn] : []) : this.#remoteConnections()) {
                for (const machine of this.#otherMachines(conn, { teamId: this.#teamIdOfSpace(space) })) {
                    const binding = bindings.find(candidate => candidate.machineId === machine.id);
                    add(binding?.daemonId ?? enrolledDaemonId(conn.id, machine.id), {
                        name: machine.name,
                        answers: machine.online,
                        connectionId: conn.id,
                        machineId: machine.id,
                        ...(conn.backendId && { backendId: conn.backendId }),
                    });
                }
            }
            for (const { daemonId, status } of bindings) {
                if (candidates.some(choice => choice.daemonId === daemonId) || this.isRemovedDevice(daemonId)) continue;
                const entry = this.daemons.entryOf(daemonId);
                const connection = entry?.connectionId && this.#backends?.connectionOf(entry.connectionId);
                const machine =
                    connection &&
                    this.#backends?.directories
                        .get(connection.id)
                        ?.machines.find(machine => machine.id === entry?.machineId);
                if (
                    entry?.kind === 'enrolled' &&
                    connection &&
                    this.#backends?.directories.has(connection.id) &&
                    !this.#backends?.directories.get(connection.id)?.machinesError &&
                    !this.#backends?.directories.get(connection.id)?.error &&
                    !this.#backends?.directories.get(connection.id)?.cached &&
                    !machine
                )
                    continue;
                if (
                    machine &&
                    connection &&
                    !this.#otherMachines(connection, { teamId: this.#teamIdOfSpace(space) }).some(
                        candidate => candidate.id === machine.id
                    )
                )
                    continue;
                add(daemonId, { name: this.daemonLabel(daemonId), answers: status === 'connected' });
            }
        }
        // One device can be connected in several ways: the one that answers wins, then the one that has the Space.
        const byDevice = new Map<string, DaemonMachineChoice>();
        for (const choice of candidates) {
            const key = this.#deviceKeyOf(choice);
            const kept = byDevice.get(key);
            const wins =
                !kept ||
                (kept.daemonId !== own?.daemonId &&
                    (choice.online === kept.online ? choice.linked && !kept.linked : choice.online));
            if (wins) byDevice.set(key, choice);
        }
        const choices = [...byDevice.values()];
        return [
            ...choices.filter(choice => choice.daemonId === own?.daemonId),
            ...this.#sortRemoteChoices(choices.filter(choice => choice.daemonId !== own?.daemonId)),
        ];
    }

    #deviceKeyOf({ daemonId, machineId, connectionId, backendId }: DaemonMachineChoice): string {
        if (!machineId) return daemonId;
        const connection = connectionId ?? parseEnrolledDaemonId(daemonId)?.connectionId;
        const via = connection ? this.#backends?.connectionOf(connection)?.backendId : undefined;
        return this.deviceIdentityKey(via ?? backendId, machineId) ?? machineId;
    }

    /**
     * The device to work on in the Space. `keptId` is the one that was chosen: it is that device, or none while it cannot be used, never another. Without it, a device that has the Space
     * loaded comes first, then one that has it, then one that can get it.
     */
    preferredSpaceMachine(uiProjectId: ProjectId, keptId?: string | null): DaemonMachineChoice | undefined {
        const usable = this.spaceMachineChoices(uiProjectId).filter(
            // The status too: a directory may still count a device whose connection was lost.
            ({ online, status }) => online && (status === 'connected' || status === 'connecting')
        );
        if (keptId) return usable.find(choice => choice.daemonId === keptId);
        return (
            usable.find(choice => choice.binding?.state?.status === 'ready') ??
            usable.find(choice => choice.binding?.state) ??
            usable.find(choice => choice.linked || Boolean(choice.connectionId && choice.machineId)) ??
            usable[0]
        );
    }

    /** Where the Space is shown when nothing says on which device, such as a draft without one: a visible device that has it loaded, then the first that has it, also while that is offline. */
    defaultPlaceBinding(uiProjectId: ProjectId): DaemonProjectBinding | undefined {
        const bindings = this.projectBindings(uiProjectId).filter(({ daemonId }) => !this.isRemovedDevice(daemonId));
        const visible = bindings.filter(({ daemonId }) => !this.isDeviceHidden(uiProjectId, daemonId));
        const pool = visible.length > 0 ? visible : bindings;
        return pool.find(({ state }) => state?.status === 'ready') ?? pool[0];
    }

    /** Where a new chat starts when no place is open and there is no chat to show: the device used last (unless hidden), then one that has files of the Space, then the default one. */
    newChatBinding(uiProjectId: ProjectId): DaemonProjectBinding | undefined {
        const last = this.lastSpaceDevice(uiProjectId);
        const preferredLast = last && !this.isDeviceHidden(uiProjectId, last.daemonId) ? last : undefined;
        return (
            preferredLast ??
            this.projectBindings(uiProjectId).find(
                binding =>
                    binding.status === 'connected' &&
                    binding.state?.status === 'ready' &&
                    !this.isRemovedDevice(binding.daemonId) &&
                    !this.isDeviceHidden(uiProjectId, binding.daemonId) &&
                    hasFolderFiles(binding)
            ) ??
            this.defaultPlaceBinding(uiProjectId)
        );
    }

    /** The device the window asks for in the Space: of the open checkout or draft, else the owner of the open run or chat. Nothing when no device was chosen. */
    requestedDaemonId(uiProjectId: ProjectId | undefined = this.selectedProjectId ?? undefined): string | undefined {
        if (!uiProjectId) return undefined;
        const ui = this.ui.forProject(uiProjectId);
        if (ui.checkout || ui.draft) return ui.checkout?.daemonId ?? ui.draftDaemonId ?? undefined;
        if (!ui.chatId && !ui.runId) return undefined;
        const resolved = this.resolveDaemonId({ projectId: uiProjectId, chatId: ui.chatId, runId: ui.runId });
        return resolved === UNRESOLVED_DAEMON_ID ? undefined : resolved;
    }

    /** Finds and prepares the daemon project for a Space, keeping one machine selection rule for chats and tasks. */
    async ensureSpaceMachine(
        uiProjectId: ProjectId,
        preferredDaemonId?: string,
        folderIds?: readonly string[]
    ): Promise<(DaemonProjectBinding & { ensuredFolders?: BackendSpaceEnsureResult['folders'] }) | undefined> {
        const choice = this.preferredSpaceMachine(uiProjectId, preferredDaemonId);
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

    /** Resolves which daemon project binding shows the given place, or the current selection if none was supplied. */
    activePlaceBinding(
        uiProjectId: ProjectId | undefined = this.selectedProjectId ?? undefined,
        place?: Pick<ProjectView, 'chatId' | 'runId' | 'checkout' | 'draft' | 'draftDaemonId'>
    ): DaemonProjectBinding | undefined {
        if (!uiProjectId) return undefined;
        const bindings = this.projectBindings(uiProjectId);
        if (bindings.length === 0) return undefined;
        const ui = place ?? this.ui.forProject(uiProjectId);
        const availableBindings = bindings.filter(binding => !this.isRemovedDevice(binding.daemonId));
        if (ui.checkout || ui.draft) {
            const daemonId = ui.checkout?.daemonId ?? ui.draftDaemonId;
            return daemonId
                ? bindings.find(binding => binding.daemonId === daemonId)
                : this.defaultPlaceBinding(uiProjectId);
        }
        const bindingOf = (owners: readonly string[]) =>
            owners.flatMap(owner => bindings.find(binding => binding.daemonId === owner) ?? [])[0];
        if (ui.runId !== null) {
            const known = this.#runDaemons.of(ui.runId);
            if (known.length > 0) return bindingOf(known);
            const owner = bindings.find(binding => binding.state?.runs.has(ui.runId!));
            if (owner || place) return owner;
        }
        if (ui.chatId !== null) {
            const known = this.#chatDaemons.of(ui.chatId);
            if (known.length > 0) return bindingOf(known);
            const owner = bindings.find(binding => binding.state?.chats.has(ui.chatId!));
            if (owner || place) return owner;
        }

        const { chatOrder } = this.ui.forProject(uiProjectId);
        for (const binding of availableBindings) {
            if (binding.state && visibleChats([...binding.state.chats.values()], chatOrder).length > 0) {
                return binding;
            }
        }
        return this.newChatBinding(uiProjectId);
    }

    /** Resolves the daemon binding shown in the SidePanel (`ui.sidePanelPlace` if explicitly opened, else the active chat/draft). */
    panelPlaceBinding(
        uiProjectId: ProjectId | undefined = this.selectedProjectId ?? undefined
    ): DaemonProjectBinding | undefined {
        if (!uiProjectId) return undefined;
        const bindings = this.projectBindings(uiProjectId);
        const ui = this.ui.forProject(uiProjectId);
        const selectedDaemonId = ui.sidePanelPlace?.daemonId;
        if (selectedDaemonId) return bindings.find(binding => binding.daemonId === selectedDaemonId);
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
        const shell = this.#spaceStates.get(projectId);
        if (shell) return shell;
        for (const session of this.#sessions()) {
            const state = session.states.get(projectId);
            if (state) return state;
        }
        return undefined;
    }

    #sessions(): Array<DaemonSession | EnrolledDaemonSession> {
        return [...(this.primarySession ? [this.primarySession] : []), ...this.enrolled.values()];
    }

    #allProjectStates(): ProjectState[] {
        return [...this.#spaceStates.values(), ...this.#sessions().flatMap(session => [...session.states.values()])];
    }

    /** Fetches the project list and follows the event feed. Called at start and by the retry button. */
    async load(): Promise<void> {
        if (!this.primarySession) {
            runInAction(() => {
                this.phase = 'loading';
                this.webBootSettled = false;
                this.projects = [];
                this.activity.applySnapshot({ chatCompletions: true, chats: [], runs: [] }, [], 0);
                this.loadError = '';
                this.agentsStatus = 'ready';
                this.agents = [];
            });
            void this.browserSettings.load();
            this.#finishStart();
            await this.#readAccountSpaces();
            if (this.disposed) return;
            runInAction(() => {
                this.phase = 'ready';
                this.#settleSelection();
            });
            return;
        }

        this.phase = 'loading';
        // In step with the snapshot: the Browser tab shows or not by the time the screen is drawn.
        void this.browserSettings.load();
        await this.#reloadSession(this.primarySession);
        await this.#start;
    }

    spaceFolderDeviceProject(
        space: Pick<WorkerSpaceFolderAttachRequest, 'backendId' | 'spaceId'>,
        daemonId: string
    ): Project | undefined {
        const session = this.daemons.sessions.get(daemonId);
        if (!session) return undefined;
        return session.projects.find(project => {
            const link = this.#linkOfSession(session, project.id);
            return link?.backendId === space.backendId && link.spaceId === space.spaceId;
        });
    }

    /** An attachment consumes cloud identities; its local projection must not be published as a new catalog. */
    async attachSpaceFolders(input: WorkerSpaceFolderAttachRequest, daemonId: string): Promise<void> {
        await this.#changeSpaceFolders(input, daemonId, transport => transport.attachSpaceFolders(input));
    }

    async resetSpaceFolder(input: WorkerSpaceFolderResetRequest, daemonId: string): Promise<string> {
        const { path } = await this.#changeSpaceFolders(input, daemonId, transport => {
            if (!transport.resetSpaceFolder || transport.capabilities?.spaceFolderReset === false)
                throw new Error(m.desktop_space_folders_update_device({ device: this.daemonLabel(daemonId) }));
            return transport.resetSpaceFolder(input);
        });
        return path;
    }

    /** Gives every folder of the Space a place on the device. The window and the Space that opens behind it ask for the same thing at once: one search answers both. */
    placeSpaceFolders(input: WorkerSpaceFolderPlaceRequest, daemonId: string): Promise<WorkerSpaceFolderPlaceResult> {
        const key = JSON.stringify([daemonId, input]);
        let running = this.#placingSpaceFolders.get(key);
        if (!running) {
            running = this.#changeSpaceFolders(input, daemonId, transport =>
                transport.placeSpaceFolders(input).then(result => {
                    this.#tellSwitchedFolders(input, result);
                    return result;
                })
            ).finally(() => this.#placingSpaceFolders.delete(key));
            this.#placingSpaceFolders.set(key, running);
        }
        return running;
    }

    /** Says which clones got a new `origin`: it was changed for the user, and git goes elsewhere from now on. Also which ones could not get it and still go to the former address. */
    #tellSwitchedFolders({ folders }: WorkerSpaceFolderPlaceRequest, result: WorkerSpaceFolderPlaceResult): void {
        const namesOf = (key: 'switched' | 'switchFailed') =>
            result.folders
                .filter(place => place[key])
                .map(place => folders.find(({ id }) => id === place.folderId)?.name ?? place.folderId)
                .join(', ');
        const switched = namesOf('switched');
        const failed = namesOf('switchFailed');
        if (switched)
            this.#notify?.({ level: 'info', text: m.desktop_space_folders_repository_switched({ names: switched }) });
        if (failed)
            this.#notify?.({
                level: 'warn',
                text: m.desktop_space_folders_repository_switch_failed({ names: failed }),
            });
    }

    async #changeSpaceFolders<T extends { projectId?: string }>(
        input: Pick<WorkerSpaceFolderAttachRequest, 'backendId' | 'spaceId'>,
        daemonId: string,
        change: (transport: Transport) => Promise<T>
    ): Promise<T> {
        const session = this.daemons.sessions.get(daemonId);
        if (!session || this.daemons.entryOf(daemonId)?.status !== 'connected') {
            throw new Error(m.desktop_settings_space_remote_unavailable());
        }
        const key = JSON.stringify([input.backendId, input.spaceId]);
        this.#attachingSpaceFolders.set(key, (this.#attachingSpaceFolders.get(key) ?? 0) + 1);
        try {
            const changed = await change(session.gatedTransport);
            await this.refreshAttachedSpace(daemonId);
            const project = session.projects.find(project => project.id === changed.projectId);
            if (project) await this.#ensureSessionProjectLoaded(session, project);
            return changed;
        } finally {
            for (const project of session.projects) {
                const link = this.#linkOfSession(session, project.id);
                if (link?.backendId === input.backendId && link.spaceId === input.spaceId) {
                    const synced = syncedFolders(session.daemonId, project, link);
                    this.#syncedSpaceFolders.set(synced.key, synced.signature);
                }
            }
            const remaining = (this.#attachingSpaceFolders.get(key) ?? 1) - 1;
            if (remaining) this.#attachingSpaceFolders.set(key, remaining);
            else this.#attachingSpaceFolders.delete(key);
        }
    }

    /** Refreshes device materialization without publishing the folder catalog or changing the selected Space. */
    async refreshAttachedSpace(daemonId: string): Promise<void> {
        const session = this.daemons.sessions.get(daemonId);
        if (!session || this.daemons.entryOf(daemonId)?.status !== 'connected') return;
        const snapshot = await session.refreshProjects(
            () => !this.disposed && this.daemons.sessions.get(daemonId) === session
        );
        if (!snapshot) return;
        if (session === this.primarySession) await this.#backends?.refreshWorker();
        await this.refreshSharedSpaces();
    }

    prepareProject(projectId: ProjectId): ProjectState | undefined {
        const project = this.projectById(projectId);
        if (!project) return undefined;
        let state = this.projectState(projectId);
        if (!state) {
            const uiProjectId = this.uiProjectIdFor(projectId);
            if (
                !this.allNavigationProjects.some(candidate => candidate.id === uiProjectId) &&
                (this.organizations.length >= 2 || projectId.startsWith('['))
            )
                return undefined;
            const choice = this.allSharedSpaces.find(choice => keyOf(choice) === projectId);
            if (choice && this.#backends) {
                state = new ProjectState(this.#unavailableSession.gatedTransport, project);
                state.backendOnly = true;
                state.useSource(
                    new BackendTaskSource(
                        {
                            backendId: choice.connection.backendId!,
                            spaceId: choice.space.id,
                            uiProjectId: projectId,
                            connectionId: choice.connection.id,
                            userId: choice.connection.user?.id,
                        },
                        this.#backends
                    ),
                    { deferInitialRefresh: true }
                );
                state.status = 'ready';
                this.#spaceStates.set(projectId, state);
            } else {
                const session = this.daemons.sessions.get(this.resolveDaemonId({ projectId }));
                if (!session) return undefined;
                state = this.#prepareSessionProject(session, project);
                void this.#loadSessionProject(session, state);
            }
        }
        this.#connectSpaceEnrolledPeers(projectId);
        return state;
    }

    #prepareSessionProject(session: DaemonSession, project: Project): ProjectState {
        let state = session.states.get(project.id);
        if (!state) {
            state = new ProjectState(
                session.gatedTransport,
                project,
                (snapshot, requestedAt) => this.#onProjectSnapshot(session.daemonId, snapshot, requestedAt),
                error => {
                    if (
                        this.disposed ||
                        this.enrolled.get(session.daemonId) !== session ||
                        !isMachineConnectivityError(error)
                    )
                        return;
                    if (this.daemons.entryOf(session.daemonId)?.status === 'connected') {
                        this.applyWorkspaceStatus({
                            daemonId: session.daemonId,
                            status: 'offline',
                            error: displayError(error),
                        });
                    }
                }
            );
            this.#syncSessionSource(session, state);
            session.states.set(project.id, state);
        }
        return state;
    }

    async #loadSessionProject(session: DaemonSession, state: ProjectState): Promise<void> {
        const loaded = await state.load();
        if (loaded) this.#indexSessionState(session, state);
    }

    #connectSpaceEnrolledPeers(projectId: ProjectId | null | undefined): void {
        if (!projectId || this.remoteDevicesPaused) return;
        const space = this.spaceForUiProject(projectId);
        if (!space) return;
        for (const peer of this.enrolled.values()) {
            if (peer.offlineStale || this.daemons.entryOf(peer.daemonId)?.status !== 'connected') continue;
            const link = peer.spaceLinks.find(
                candidate => candidate.backendId === space.backendId && candidate.spaceId === space.spaceId
            );
            const remoteProject = link && peer.projects.find(candidate => candidate.id === link.projectId);
            if (remoteProject && Boolean(this.projectState(projectId)))
                void this.#ensureSessionProjectLoaded(peer, remoteProject);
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
        for (const machine of this.#otherMachines(conn, { teamId: this.#teamIdOfSpace(space) })) {
            if (!machine.online) continue;
            const daemonId = `enrolled:${conn.id}:${machine.id}`;
            if (!this.enrolled.has(daemonId) && !this.#openingEnrolledTokens.has(daemonId)) {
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
        {
            instant = false,
            after,
            daemonId,
            remember = true,
        }: {
            instant?: boolean;
            after?: () => void;
            daemonId?: string;
            /** Whether the next start opens it. */
            remember?: boolean;
        } = {}
    ): void {
        if (this.organizations.length >= 2 && !this.navigationProjects.some(project => project.id === projectId)) {
            const prevOrgId = this.activeOrganizationId;
            const targetShared = this.allSharedSpaces.find(choice => keyOf(choice) === projectId);
            if (targetShared) {
                this.activeOrganizationId = targetShared.space.teamId;
            } else {
                const targetLocal = this.projects.find(project => project.id === projectId);
                if (targetLocal) {
                    const link = this.#ownLink(targetLocal.id);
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

        // A Space that is only in the account has no device.
        const selectionVersion = ++this.#selectionVersion;
        const resolvedDaemon = daemonId ?? this.#projectOwner(projectId)?.daemonId ?? LOCAL_DAEMON_ID;
        const apply = () => {
            if (this.disposed || selectionVersion !== this.#selectionVersion) return;
            if (this.projectState(projectId) !== state) return;
            runInAction(() => {
                this.pendingSelection = null;
                if (this.selectedProjectId && this.selectedProjectId !== projectId)
                    this.ui.forProject(this.selectedProjectId).beginSidePanelNavigation();
                this.selectedProjectId = projectId;
            });
            if (remember) writeSelectedProject(this.#storage, projectId, resolvedDaemon);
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

    /** The Space of an account that the project of this device is. */
    spaceLinkFor(transport: Transport, projectId: ProjectId): WorkerBackendLink | undefined {
        const session = this.sessionForTransport(transport);
        return session && this.#linkOfSession(session, projectId);
    }

    /** What the projects of a device are linked to. A daemon that does not say it in its snapshot says it through the worker, which only this computer has. */
    spaceLinksOf(session: DaemonSession | EnrolledDaemonSession): readonly WorkerBackendLink[] {
        const worker = session === this.primarySession && !session.spaceLinksKnown ? this.#backends?.worker : undefined;
        return worker ? [...session.spaceLinks, ...worker.links] : session.spaceLinks;
    }

    #linkOfSession(
        session: DaemonSession | EnrolledDaemonSession,
        projectId: ProjectId
    ): WorkerBackendLink | undefined {
        return this.spaceLinksOf(session).find(link => link.projectId === projectId);
    }

    #ownLink(projectId: ProjectId): WorkerBackendLink | undefined {
        return this.primarySession && this.#linkOfSession(this.primarySession, projectId);
    }

    #syncSessionSource(session: DaemonSession, state: ProjectState): void {
        if (state.backendOnly || !this.#backends) return;
        const link = this.#linkOfSession(session, state.id);
        const current = state.source;
        if (link && current?.target.backendId === link.backendId && current.target.spaceId === link.spaceId) return;
        if (!link && !current) return;
        state.useSource(
            link
                ? new BackendTaskSource(
                      { backendId: link.backendId, spaceId: link.spaceId, uiProjectId: this.uiProjectIdFor(state.id) },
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
                void this.syncProjectFolders(this.transport, project);
                this.scheduleSharedRefresh();
            },
            onFailure: error =>
                this.#notify?.({
                    level: 'error',
                    text: `${m.desktop_connections_personal_setup_failed()}: ${reasonOf(error)}`,
                }),
        });
    }

    get #folderPublishingReady(): boolean {
        if (!this.secondaryDataReady) return false;
        const ui = this.selectedProjectUi;
        const state = this.activePlaceBinding()?.state ?? this.selectedProject;
        return !(
            ui &&
            !ui.draft &&
            !ui.checkout &&
            ui.chatId === null &&
            ui.runId === null &&
            state &&
            visibleChats([...state.chats.values()], ui.chatOrder).length > 0
        );
    }

    /** Follows the links of the projects to backend Spaces: they arrive after the window starts, and change when the person links or unlinks a Space. */
    watchLinks(): () => void {
        const backends = this.#backends;

        if (!backends) return () => undefined;
        this.watchLinksActive = true;
        let sharedSignature: unknown;
        let sharedLive: unknown;

        const stop = reaction(
            () => [
                this.#folderPublishingReady,
                this.#sessions().map(session => [
                    session.daemonId,
                    session.spaceLinks.map(link => [link.projectId, link.backendId, link.spaceId]),
                ]),
                backends.worker.links.map(link => [link.projectId, link.backendId, link.spaceId]),
                backends.worker.memberships.map(membership => [membership.backendId, membership.machineId]),
                this.#waitingForWorkerLinks(),
                backends.connected.map(c => [c.id, c.backendId, c.user?.id]),
                [...backends.directories.entries()].map(([id, dir]) => [
                    id,
                    dir.machines.map(m => [m.id, m.online, m.workspace?.access, m.accountEnabled, m.usableTeamIds]),
                ]),
                [...this.#allProjectStates()].map(state => [
                    state.id,
                    state.project.folders.map(folder => [folder.id, folder.path]),
                ]),
            ],
            () => {
                this.#excludeOwnMachine();
                this.#allProjectStates().forEach(state => {
                    const session = this.sessionForTransport(state.transport);
                    if (!session || state.backendOnly) return;
                    this.#syncSessionSource(session, state);
                    const link = this.#linkOfSession(session, state.id);
                    const { key, signature } = syncedFolders(session.daemonId, state.project, link);
                    if (!link) {
                        this.#syncedSpaceFolders.delete(key);
                        return;
                    }
                    if (
                        this.#folderPublishingReady &&
                        this.#syncedSpaceFolders.get(key) !== signature &&
                        !this.#attachingSpaceFolders.has(JSON.stringify([link.backendId, link.spaceId]))
                    ) {
                        this.#syncedSpaceFolders.set(key, signature);
                        void this.syncProjectFolders(session.gatedTransport, state.project).then(synced => {
                            if (!synced && this.#syncedSpaceFolders.get(key) === signature)
                                this.#syncedSpaceFolders.delete(key);
                        });
                    }
                    if (!state.project.personal) void this.#syncLinkedSpaceIcon(backends, session, state.project, link);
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
        const stopOffline = reaction(
            () => [...backends.directories.values()],
            () => this.#reconcileOfflineEnrolledPeers(),
            { fireImmediately: true }
        );
        return () => {
            this.watchLinksActive = false;
            stop();
            stopOffline();
        };
    }

    /** The project that holds the task or the label a task command names, when it has a backend source. */
    #sourceStateOf(input: CommandInput): ProjectState | undefined {
        const fields = input as { projectId?: string; taskId?: string; labelId?: string };
        const byProject = fields.projectId ? this.projectState(fields.projectId) : undefined;

        if (byProject) return byProject.source ? byProject : undefined;

        for (const state of this.#allProjectStates()) {
            if (!state.source || state.backendOnly) continue;

            if (fields.taskId && state.taskById(fields.taskId)) return state;

            if (fields.labelId && state.labels.some(label => label.id === fields.labelId)) return state;
        }

        return undefined;
    }

    /** Sends a command. A daemon that cannot be reached comes back as an `unavailable` result, like any refusal. A task command of a backend Space goes to the backend, never to the daemon. */
    async commandForProject(project: ProjectState, input: CommandInput): Promise<CommandResult> {
        if (!this.#allProjectStates().includes(project))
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
        return this.commandFor(project.transport, input);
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
        const session = this.sessionForTransport(transport) ?? this.#unavailableSession;
        return session.command(input, data => this.#recordCommandOwnership(input, data, daemonId));
    }

    #recordCommandOwnership(input: CommandInput, data: unknown, daemonId: string): void {
        if (!data || typeof data !== 'object') return;
        if (input.type === 'chat.create') {
            const { chat } = data as { chat?: { id?: string; workspace?: { id?: string } } };
            if (chat?.id) this.#chatDaemons.prefer(chat.id, daemonId);
            if (chat?.workspace?.id) this.#workspaceDaemons.prefer(chat.workspace.id, daemonId);
        } else if (input.type === 'workspace.open' || input.type === 'workspace.create') {
            const { workspace } = data as { workspace?: { id?: string } };
            if (workspace?.id) this.#workspaceDaemons.prefer(workspace.id, daemonId);
        }
    }

    /**
     * Adds a project of `folders` (the first is the main one; none makes a new folder named after `name`) and switches to it. The daemon
     * answers a project that already has exactly these folders instead of adding one, and the window switches to that: `existing` says so.
     * With `select: false` the window stays where it is, for a project that is added long after the person asked for it (the end of a clone).
     */
    async addProject(
        input: { name?: string; folders: string[]; teamId?: string },
        {
            select = true,
            daemonId,
            localOnly = this.isUsingLocalWorkspace,
        }: { select?: boolean; daemonId?: string; localOnly?: boolean } = {}
    ): Promise<CommandResult<AddedProject>> {
        let backend: { backendId: string; spaceId: string } | undefined;
        let session: DaemonSession | undefined;
        let known: Project | undefined;
        try {
            let target = daemonId ?? this.daemons.primaryId;
            const enrolled = parseEnrolledDaemonId(target);
            if (enrolled) await this.openEnrolledDaemon(enrolled);
            const ssh = parseSshDaemonId(target);
            if (ssh) target = (await this.openSshDaemon(ssh.environmentId)).daemonId;
            session = this.sessionForTransport(this.daemons.transportOf(target));
            if (!session || session.phase !== 'ready' || this.daemons.entryOf(target)?.status !== 'connected') {
                throw new Error(m.desktop_settings_space_remote_unavailable());
            }
            known =
                input.folders.length > 0
                    ? session.projects.find(
                          project =>
                              project.folders.length === input.folders.length &&
                              project.folders.every(folder => input.folders.includes(folder.path))
                      )
                    : undefined;
            const backends = this.#backends;
            const directWithoutAccount =
                parseSshDaemonId(session.daemonId) &&
                !session.connectionId &&
                (!backends?.activeRemote || !isConnected(backends.activeRemote));
            const createOnBackend = Boolean(session.connectionId) || (!localOnly && !directWithoutAccount);
            if (backends?.available && createOnBackend && !known) {
                const name = input.name || input.folders[0]?.split(/[\\/]/).filter(Boolean).at(-1);
                if (!name) throw new Error('Enter a Space name');
                const connection = session.connectionId
                    ? backends.connectionOf(session.connectionId)
                    : backends.activeRemote;
                if (!connection || !isConnected(connection))
                    throw new Error(m.desktop_connections_backend_unavailable());
                backend =
                    session === this.primarySession
                        ? await prepareRemoteSpace(backends, connection, name, input.teamId, session.gatedTransport)
                        : await prepareSpaceForMachine(
                              backends,
                              connection.id,
                              name,
                              input.teamId,
                              session.gatedTransport
                          );
            }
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
        const result: CommandResult<AddedProject> = known
            ? { ok: true, requestId: 'existing', data: { project: known, existing: true } }
            : ((await this.#commandOn(
                  session.gatedTransport,
                  {
                      type: 'project.add',
                      ...(backend && { backend }),
                      ...(input.name && { name: input.name }),
                      ...(input.folders.length > 0 && { folders: input.folders }),
                  },
                  session.daemonId
              )) as CommandResult<AddedProject>);
        if (!known) await this.#discardUnusedSpace(backend, result, session.gatedTransport);
        if (!result.ok) return result;
        const { project, existing } = result.data;
        if (existing) backend = undefined;
        if (session === this.primarySession && backend) await this.#backends?.refreshWorker();
        try {
            await session.refreshProjects(() => !this.disposed);
        } catch {
            // The command succeeded; its event can still arrive after the answer.
        }
        // A successful command is newer evidence than a stale or incomplete snapshot of the device.
        runInAction(() => {
            if (!session.projects.some(candidate => candidate.id === project.id)) {
                session.projects = sortProjects([...session.projects, project]);
            }
        });
        // Keep a confirmed link even when an older daemon omits links from its snapshot.
        if (backend)
            runInAction(() => {
                session.spaceLinks = [
                    ...session.spaceLinks.filter(link => link.projectId !== project.id),
                    { projectId: project.id, ...backend },
                ];
            });
        const refreshed = session.projects.find(candidate => candidate.id === project.id) ?? project;
        await this.#ensureSessionProjectLoaded(session, refreshed).catch(() => undefined);
        if (this.#backends) await this.refreshSharedSpaces(true);
        if (select) {
            const uiId = this.uiProjectIdFor(project.id, [session]);
            if (this.navigationProjects.some(candidate => candidate.id === uiId)) {
                this.selectProject(uiId, { daemonId: session.daemonId });
                this.ui.forProject(uiId).setDraftDaemon(session.daemonId);
            }
        }
        if (backend || session.spaceLinks.some(link => link.projectId === project.id)) {
            await this.syncProjectFolders(session.gatedTransport, refreshed);
        }
        return { ...result, data: { project: refreshed, existing: existing === true } };
    }

    /** Takes away the cloud Space made for a project the daemon then did not add, or already had. */
    async #discardUnusedSpace(
        space: { backendId: string; spaceId: string } | undefined,
        result: CommandResult,
        transport: Transport
    ): Promise<void> {
        if (!space || !this.#backends) return;
        if (result.ok) {
            if ((result.data as { existing?: boolean }).existing) await discardSpace(this.#backends, space, transport);
            return;
        }
        const answered = result.error.code === 'unavailable' ? 'maybe' : undefined;
        await discardSpace(this.#backends, space, transport, isUnsupportedRefusal(result.error) ? 'no' : answered);
    }

    /** Reconciles the device Space's folder names and portable `origin` git URLs with its linked backend. */
    async syncProjectFolders(
        transport: Transport,
        target: ProjectId | Pick<Project, 'id' | 'folders' | 'personal'>
    ): Promise<boolean> {
        if (!this.#backends || this.disposed) return false;
        const session = this.sessionForTransport(transport);
        if (!session || this.daemons.entryOf(session.daemonId)?.status !== 'connected') return false;
        const project =
            typeof target === 'string' ? session.projects.find(candidate => candidate.id === target) : target;
        if (!project) return false;
        const linkOf = (id: ProjectId) => this.#linkOfSession(session, id);
        const isAttaching = () => {
            const link = linkOf(project.id);
            return link && this.#attachingSpaceFolders.has(JSON.stringify([link.backendId, link.spaceId]));
        };
        if (isAttaching()) return false;
        const infos = await transport.getProjectsInfo?.(project.id).catch(() => undefined);
        if (this.disposed || isAttaching()) return false;
        const info = infos?.find(candidate => candidate.projectId === project.id) ?? infos?.[0];
        const folderRemoteUrls = new Map(
            (info?.folders ?? []).map(folder => [folder.folderId, portableGitUrl(folder.remoteUrl)])
        );
        return syncLocalSpaceFolders({
            backends: this.#backends,
            transport,
            linkOf,
            project,
            folderRemoteUrls,
            goneFolderIds: goneFolderIds(info),
            refreshSource: () => {
                const source = session.states.get(project.id)?.source;
                if (source?.loaded) void source.poll();
            },
        });
    }

    async #syncLinkedSpaceIcon(
        backends: Backends,
        session: DaemonSession,
        project: Project,
        link: WorkerBackendLink
    ): Promise<void> {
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
                const blob = await session.gatedTransport.getProjectIcon(project.id).catch(() => undefined);
                if (blob) binary = await blobToBinary(blob);
            }
            if (!binary || this.disposed) return;
            const currentLink = this.#linkOfSession(session, project.id);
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

    async #readOrganizationIcon(connectionId: string, teamId: string): Promise<Blob | undefined> {
        const backends = this.#backends;
        if (!backends) return undefined;
        try {
            const res = await backends.readBinary(connectionId, `/v1/organizations/${encodeURIComponent(teamId)}/icon`);
            return new Blob([res.bytes], { type: res.mediaType });
        } catch (error) {
            if (error instanceof BackendRequestError && error.status === 404) return undefined;
            throw error;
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
        if (this.#isConnectionGone(connectionId)) return Promise.reject(new Error('Connection is signed out'));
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
                if (
                    normalizedFolderIds ||
                    !peer.projects.some(candidate => candidate.id === ensured.projectId) ||
                    !peer.spaceLinks.some(link => link.projectId === ensured.projectId && link.spaceId === spaceId)
                ) {
                    await this.#reloadSession(peer as DaemonSession);
                }
                const project = peer.projects.find(candidate => candidate.id === ensured.projectId);
                if (!project) throw new Error('The provisioned Space project was not reported by the machine');
                const state = await this.#ensureSessionProjectLoaded(peer, project);
                if (revision !== this.#remoteDevicesRevision)
                    throw new Error(m.desktop_connections_remote_devices_paused());
                return { peer, project, state, folders: ensured.folders ?? [] };
            } catch (error) {
                if (revision !== this.#remoteDevicesRevision || this.#isConnectionGone(connectionId)) throw error;
                const message = error instanceof Error ? error.message : 'This remote machine is unavailable';
                if (ensureSucceeded || isMachineConnectivityError(error)) {
                    const status = this.daemons.entryOf(daemonId)?.status;
                    if (status !== 'revoked' && status !== 'failed') {
                        this.applyWorkspaceStatus({ daemonId, status: 'offline', error: message });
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
        const ssh = parseSshDaemonId(daemonId);
        if (ssh) {
            try {
                await this.openSshDaemon(ssh.environmentId);
            } catch (error) {
                this.applyWorkspaceStatus({ daemonId, status: 'offline', error: displayError(error) });
            }
            return;
        }
        const revision = this.#remoteDevicesRevision;
        const session = this.enrolled.get(daemonId);
        const parsed = parseEnrolledDaemonId(daemonId);
        const connectionId = session?.connectionId ?? parsed?.connectionId;
        const machineId = session?.machineId ?? parsed?.machineId;
        if (!connectionId || !machineId || this.#isConnectionGone(connectionId)) return;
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
        // A device that answers stays open: only what it lacks is made.
        const isOpen = session?.phase === 'ready' && this.daemons.entryOf(daemonId)?.status === 'connected';
        if (!isOpen) this.applyWorkspaceStatus({ daemonId, status: 'connecting' });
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
            if (status !== 'revoked' && status !== 'failed' && !(isOpen && status === 'connected')) {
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
                await this.#ensureSessionProjectLoaded(peer, project);
            } else if (this.#backends) {
                await this.ensureEnrolledSpace(item);
            }
        }
    }

    /** The paired route replaces a standalone tunnel only while that account can actually reach the device. */
    #activeSshPair(
        env: RemoteEnvironment
    ): { connectionId: string; machineId: string; backendId?: string } | undefined {
        for (const conn of this.#backends?.connected ?? []) {
            const machineId = conn.backendId && env.remoteMachineIds?.[conn.backendId];
            if (
                machineId &&
                this.#backends?.directories.get(conn.id)?.machines.some(machine => machine.id === machineId)
            ) {
                return { connectionId: conn.id, machineId, ...(conn.backendId && { backendId: conn.backendId }) };
            }
        }
        return undefined;
    }

    #dropSshPeer(environmentId: string, replacement = this.daemons.primaryId): void {
        const daemonId = sshDaemonId(environmentId);
        const peer = this.enrolled.get(daemonId);
        if (replacement !== this.daemons.primaryId) {
            if (
                this.selectedProjectId &&
                peer?.projects.some(project => project.id === this.selectedProjectId) &&
                !this.projects.some(project => project.id === this.selectedProjectId)
            ) {
                this.pendingSelection = { projectId: this.selectedProjectId, daemonId: replacement, handoff: true };
                writeSelectedProject(this.#storage, this.selectedProjectId, replacement);
            }
            this.ui.renameDevice(daemonId, replacement);
            if (this.pendingSelection?.daemonId === daemonId)
                this.pendingSelection = { ...this.pendingSelection, daemonId: replacement };
        }
        if (this.ui.settingsDaemonId === daemonId) this.ui.setSettingsDaemonId(replacement);
        if (peer) this.#disposePeer(peer);
        this.enrolled.delete(daemonId);
        this.#openingSsh.delete(daemonId);
        this.#openingEnrolledTokens.delete(daemonId);
        this.daemons.dropSsh(environmentId);
    }

    /** Keeps standalone SSH sessions in step with tunnels and hands them to an account when pairing becomes available. */
    watchDirectSshDaemons(): () => void {
        if (this.isWebPage || !this.#ensureSshDaemon) return () => undefined;
        const stop = reaction(
            () => ({
                paused: this.remoteDevicesPaused,
                environments: remoteEnvironments.environments.map(env => ({
                    env,
                    status: remoteEnvironments.statusOf(env.id),
                    paired: this.#activeSshPair(env),
                })),
            }),
            ({ paused, environments }) => {
                if (this.disposed) return;
                const known = new Set(environments.map(({ env }) => env.id));
                const standalone = new Set([
                    ...this.enrolled.keys(),
                    ...this.#openingSsh.keys(),
                    ...this.daemons.entries.keys(),
                ]);
                for (const daemonId of standalone) {
                    const ssh = parseSshDaemonId(daemonId);
                    if (ssh && !known.has(ssh.environmentId)) this.#dropSshPeer(ssh.environmentId);
                }
                for (const { env, status, paired } of environments) {
                    const daemonId = sshDaemonId(env.id);
                    if (paired) {
                        const replacement = enrolledDaemonId(paired.connectionId, paired.machineId);
                        const hadPeer = this.enrolled.has(daemonId) || this.#openingSsh.has(daemonId);
                        this.#dropSshPeer(env.id, replacement);
                        if (hadPeer && !paused) void this.openEnrolledDaemon(paired).catch(() => undefined);
                    } else if (!paused && status.state === 'connected') {
                        void this.openSshDaemon(env.id).catch(() => undefined);
                    } else if (!paused && this.enrolled.has(daemonId)) {
                        this.applyWorkspaceStatus({
                            daemonId,
                            status:
                                status.state === 'reconnecting' || status.state === 'connecting'
                                    ? 'connecting'
                                    : 'offline',
                            ...(status.state === 'failed' && { error: status.message }),
                        });
                    }
                }
            },
            { fireImmediately: true }
        );
        this.#disposeCallbacks.add(stop);
        return () => {
            stop();
            this.#disposeCallbacks.delete(stop);
        };
    }

    /** Opens a saved SSH host directly, including its snapshot, active Spaces and feed, without an account. */
    openSshDaemon(environmentId: string): Promise<EnrolledDaemonSession> {
        if (this.disposed || this.isWebPage || this.remoteDevicesPaused)
            return Promise.reject(new Error(m.desktop_connections_remote_devices_paused()));
        const daemonId = sshDaemonId(environmentId);
        const pending = this.#openingSsh.get(daemonId);
        if (pending) return pending;
        const env = remoteEnvironments.environments.find(env => env.id === environmentId);
        if (!env) return Promise.reject(new Error(m.desktop_settings_device_unavailable()));
        const paired = this.#activeSshPair(env);
        if (paired) return this.openEnrolledDaemon(paired);
        const existing = this.enrolled.get(daemonId);
        if (existing?.phase === 'ready' && this.daemons.entryOf(daemonId)?.status === 'connected')
            return Promise.resolve(existing);
        const token = Symbol('opening-ssh');
        this.#openingEnrolledTokens.set(daemonId, token);
        const opening = (async () => {
            const entry = await this.daemons.openSsh(environmentId);
            if (
                this.disposed ||
                this.remoteDevicesPaused ||
                this.#openingEnrolledTokens.get(daemonId) !== token ||
                !remoteEnvironments.environments.some(env => env.id === environmentId)
            )
                throw new Error('The remote device connection changed');
            const currentEnv = remoteEnvironments.environments.find(env => env.id === environmentId)!;
            const pair = this.#activeSshPair(currentEnv);
            if (pair) {
                this.#dropSshPeer(environmentId, enrolledDaemonId(pair.connectionId, pair.machineId));
                return this.openEnrolledDaemon(pair);
            }
            let peer = this.enrolled.get(daemonId);
            if (peer && peer.transport !== entry.transport) {
                this.#disposePeer(peer);
                peer = undefined;
            }
            if (!peer) {
                peer = new DaemonSession(
                    daemonId,
                    'ssh',
                    entry.transport,
                    this.#gatedTransport(daemonId),
                    undefined,
                    undefined,
                    undefined,
                    this.#storage
                ) as EnrolledDaemonSession;
                runInAction(() => {
                    this.enrolled.set(daemonId, peer!);
                    this.#registerSession(peer as DaemonSession);
                });
            }
            if (entry.status !== 'connected') {
                this.applyWorkspaceStatus({
                    daemonId,
                    status: entry.status === 'connecting' ? 'connecting' : 'offline',
                    error: entry.error,
                });
                return peer;
            }
            await this.#reloadSession(peer as DaemonSession);
            if (this.enrolled.get(daemonId) !== peer || this.daemons.entryOf(daemonId)?.transport !== peer.transport)
                throw new Error('The remote device connection changed');
            return peer;
        })().finally(() => {
            runInAction(() => {
                if (this.#openingSsh.get(daemonId) === opening) this.#openingSsh.delete(daemonId);
                if (this.#openingEnrolledTokens.get(daemonId) === token) this.#openingEnrolledTokens.delete(daemonId);
            });
        });
        this.#openingSsh.set(daemonId, opening);
        return opening;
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
        if (this.#isConnectionGone(connectionId)) throw new Error('Connection is signed out');
        const assertEnabled = () => {
            if (
                this.#backends?.directories.get(connectionId)?.machines.find(machine => machine.id === machineId)
                    ?.accountEnabled === false
            )
                throw new Error(m.desktop_settings_device_account_disabled());
        };
        assertEnabled();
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
            try {
                assertEnabled();
            } catch (error) {
                this.#closeAccountMachine(connectionId, machineId);
                throw error;
            }
            if (revision !== this.#remoteDevicesRevision)
                throw new Error(m.desktop_connections_remote_devices_paused());
            if (this.#isConnectionGone(connectionId)) {
                this.#dropConnectionPeers(connectionId);
                throw new Error('Connection is signed out');
            }
            if (!this.daemons.entries.has(entry.daemonId)) throw new Error('This device was closed');
            const existing = this.enrolled.get(entry.daemonId);
            if (existing && existing.phase === 'ready' && existing.transport === entry.transport) return existing;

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
                if (
                    this.enrolled.get(existing.daemonId) !== existing ||
                    this.daemons.entryOf(existing.daemonId)?.transport !== existing.transport
                )
                    throw new Error('The remote device connection changed');
                return existing;
            }
            if (existing instanceof DaemonSession && !replaced && existing.reloadPromise) {
                await existing.reloadPromise;
                if (
                    this.enrolled.get(existing.daemonId) !== existing ||
                    this.daemons.entryOf(existing.daemonId)?.transport !== existing.transport
                )
                    throw new Error('The remote device connection changed');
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
                    if (peer instanceof DaemonSession) this.#registerSession(peer);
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

            await this.#reloadSession(peer as DaemonSession);
            const ready = peer;
            if (revision !== this.#remoteDevicesRevision)
                throw new Error(m.desktop_connections_remote_devices_paused());
            if (this.#isConnectionGone(connectionId)) {
                this.#dropConnectionPeers(connectionId);
                throw new Error('Connection is signed out');
            }
            if (
                this.enrolled.get(peer.daemonId) !== peer ||
                this.daemons.entryOf(peer.daemonId)?.transport !== peer.transport
            )
                throw new Error('The remote device connection changed');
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
        const ssh = parseSshDaemonId(pending.daemonId);
        if (ssh) {
            try {
                await this.openSshDaemon(ssh.environmentId);
                this.#settleSelection();
            } catch (error) {
                this.applyWorkspaceStatus({
                    daemonId: pending.daemonId,
                    status: 'offline',
                    error: displayError(error),
                });
            }
            return;
        }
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
            if (!this.disposed && backends && this.#waitingForWorkerLinks()) await backends.refreshWorker();
            this.#excludeOwnMachine();
            if (this.disposed || this.pendingSelection?.daemonId !== pending.daemonId) return;
            const connection = backends?.connectionOf(parsed.connectionId);
            if (this.#isConnectionGone(parsed.connectionId) && !this.cloudOnly) {
                this.clearPendingSelection();
                return;
            }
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
                await this.#readAccountSpaces();
                this.#settleSelection();
                if (this.disposed || this.pendingSelection?.daemonId !== pending.daemonId) return;
                if (peer.phase === 'ready' && this.daemons.entryOf(pending.daemonId)?.status !== 'failed') {
                    this.daemons.applyWorkspaceStatus({
                        daemonId: pending.daemonId,
                        status: 'offline',
                        error: 'This remote Space is no longer available on this machine',
                    });
                }
            } catch (error) {
                if (this.disposed || this.pendingSelection?.daemonId !== pending.daemonId) return;
                if (this.#isConnectionGone(parsed.connectionId)) {
                    if (!this.cloudOnly) this.clearPendingSelection();
                    return;
                }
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
        this.#settleSelection();
    }

    async #ensureSessionProjectLoaded(
        peer: DaemonSession | EnrolledDaemonSession,
        project: Project
    ): Promise<ProjectState> {
        const existing = peer.states.get(project.id);
        const state = this.#prepareSessionProject(peer as DaemonSession, project);
        if (!existing || state.status === 'failed') await this.#loadSessionProject(peer as DaemonSession, state);
        return state;
    }

    #clearProjectIndexes(projectId: ProjectId, daemonId: string, state?: ProjectState): void {
        for (const chat of this.activity.chats.values()) {
            if (chat.projectId === projectId) this.#chatDaemons.delete(chat.id, daemonId);
        }
        for (const run of this.activity.runs.values()) {
            if (run.projectId === projectId) this.#runDaemons.delete(run.id, daemonId);
        }
        if (!state) return;
        for (const chat of state.chats.values()) {
            this.#chatDaemons.delete(chat.id, daemonId);
            if (chat.workspace?.id) this.#workspaceDaemons.delete(chat.workspace.id, daemonId);
        }
        for (const runId of state.runs.keys()) {
            this.#runDaemons.delete(runId, daemonId);
        }
    }

    #indexSessionState(peer: DaemonSession | EnrolledDaemonSession, state: ProjectState): void {
        if (this.daemons.sessions.get(peer.daemonId) !== peer) return;
        for (const chat of state.chats.values()) {
            this.#chatDaemons.add(chat.id, peer.daemonId);
            if (chat.workspace?.id) this.#workspaceDaemons.add(chat.workspace.id, peer.daemonId);
        }
        for (const runId of state.runs.keys()) {
            this.#runDaemons.add(runId, peer.daemonId);
        }
    }

    #followSession(session: DaemonSession, cursor: number): void {
        const peer = session === this.primarySession ? undefined : (session as EnrolledDaemonSession);
        session.armFeedRecovery(() => this.#recoverSessionFeed(session), FEED_RECOVERY_MS);
        session.follow(
            cursor,
            event => {
                // An event is an answer too, and the state it changes has to be there for it, except while replaying a catch-up batch.
                if (peer && !session.catchingUp) this.#showResumedPeer(peer);
                this.#handleSessionEvent(session, event);
            },
            status => this.#handleSessionFeedStatus(session, status)
        );
    }

    #announceActivity(session: DaemonSession, event: ClowdyEvent, began?: ActivityChat): void {
        if (
            session.phase === 'ready' &&
            session.syncStatus === 'connected' &&
            this.activity.peerAcceptsEvent(session.daemonId, event.cursor)
        )
            this.#activityEvent?.(event, this, session.daemonId, ...(began ? [began] : []));
    }

    /** Applies a completed catch-up atomically in one action so the sidebar, activity, and UI never replay stale intermediate states. */
    #catchUpSession(session: DaemonSession, { snapshot, missed, later, caughtUpCursor }: SessionCatchUpResult): void {
        const peer = this.enrolled.get(session.daemonId);
        const resumedNow = Boolean(peer?.resuming);
        if (peer && resumedNow) this.#showResumedPeer(peer);
        if (snapshot) {
            for (const { event, began } of this.activity.missed(snapshot.activity, snapshot.cursor, session.daemonId))
                this.#announceActivity(session, event, began);
            this.activity.applySnapshot(snapshot.activity, snapshot.projects, snapshot.cursor, session.daemonId);
            for (const event of later) {
                this.#announceActivity(session, event);
                this.activity.applyEvent(event, session.daemonId);
            }
        }
        const batchEffects = createSessionEventBatchEffects();
        const compacted = compactMissedEvents(missed);
        for (const event of compacted) {
            if (!snapshot) {
                this.#announceActivity(session, event);
                if (event.data.type === 'project.deleted') this.#dropSessionProject(session, event.projectId);
                this.activity.applyEvent(event, session.daemonId);
                this.#applySessionEvent(session, event, batchEffects, true);
            } else {
                this.#applySessionEvent(session, event, batchEffects, false);
            }
        }
        const lastMissedCursor = missed.at(-1)?.cursor ?? 0;
        session.cursor = Math.max(session.cursor, lastMissedCursor, caughtUpCursor);
        const isActive = () => !this.disposed && (!peer || this.enrolled.get(peer.daemonId) === peer);
        session.flushBatchEffects(batchEffects, isActive);
        if (batchEffects.skillsChanged) this.skillsRevision++;
        if (batchEffects.mcpChanged) this.mcpRevision++;
        if (batchEffects.sharedRefresh) this.scheduleSharedRefresh();
        if (batchEffects.legacyLinkReload) {
            queueMicrotask(() => {
                if (!this.disposed) void this.#reloadSession(session);
            });
        }
        if (resumedNow) this.#settleSelection();
        if (!snapshot && !resumedNow) this.activity.flushPendingReadState(session.daemonId);
    }

    #handleSessionEvent(session: DaemonSession, event: ClowdyEvent): void {
        if (session.keepMissed(event)) return;
        runInAction(() => {
            this.#announceActivity(session, event);
            if (event.data.type === 'project.deleted') this.#dropSessionProject(session, event.projectId);
            this.activity.applyEvent(event, session.daemonId);
            this.#applySessionEvent(session, event, undefined, true);
        });
    }

    #applySessionEvent(
        session: DaemonSession,
        event: ClowdyEvent,
        batchEffects?: SessionEventBatchEffects,
        projectDeletedHandled = false
    ): void {
        const { data } = event;
        const peer = session === this.primarySession ? undefined : (session as EnrolledDaemonSession);
        if (!projectDeletedHandled && data.type === 'project.deleted') {
            this.#dropSessionProject(session, event.projectId);
        }
        const isNewProject = !session.projects.some(project => project.id === event.projectId);
        if (data.type === 'project.upserted') {
            session.projects = sortProjects([
                ...session.projects.filter(project => project.id !== data.project.id),
                data.project,
            ]);
            if (!peer && isNewProject && !this.selectedProjectId) this.selectProject(data.project.id);
        } else if (data.type === 'stream.truncated') {
            for (const runId of data.removedRunIds) {
                this.#runDaemons.delete(runId, session.daemonId);
            }
        } else if (data.type === 'chat.deleted') {
            this.#chatDaemons.delete(data.chatId, session.daemonId);
            for (const runId of data.runIds) this.#runDaemons.delete(runId, session.daemonId);
            if (this.#chatDaemons.of(data.chatId).length === 0) composerDraftSync.forgetChat(data.chatId);
            loadedOrStoredSideChatsOf(this.uiProjectIdFor(event.projectId))?.close(data.chatId);
        } else if (data.type === 'composerDraft.upserted') {
            this.#draftSyncProjects.add(`${session.daemonId}\0${event.projectId}`);
            composerDraftSync.applyRemoteDraft(data.draft, session.daemonId);
        } else if (data.type === 'composerDraft.deleted') {
            composerDraftSync.applyRemoteDelete(data.key, session.daemonId, event.projectId);
        } else if (data.type === 'newChatDraft.upserted') {
            const stampedDaemonId = session.daemonId;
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
        } else if (data.type === 'worktreeNames.upserted') {
            this.#syncWorktreeNames(session.daemonId, event.projectId, data.worktreeNames);
        } else if (data.type === 'chat.upserted') {
            this.#chatDaemons.add(data.chat.id, session.daemonId);
            if (data.chat.workspace?.id) this.#workspaceDaemons.add(data.chat.workspace.id, session.daemonId);
            const prev = session.states.get(event.projectId)?.chats.get(data.chat.id);
            if ((prev?.sideChat || !prev) && !data.chat.sideChat) {
                loadedOrStoredSideChatsOf(this.uiProjectIdFor(event.projectId))?.close(data.chat.id);
            }
        } else if (data.type === 'run.upserted') {
            this.#runDaemons.add(data.run.id, session.daemonId);
        } else if (data.type === 'notice') {
            if (event.cursor > session.cursor) {
                this.#notify?.({
                    level: data.level,
                    text: peer ? `${this.daemonLabel(session.daemonId)}: ${data.text}` : data.text,
                });
            }
        } else if (data.type === 'skills.changed') {
            if (batchEffects) batchEffects.skillsChanged = true;
            else this.skillsRevision++;
        } else if (data.type === 'mcp.changed') {
            if (batchEffects) batchEffects.mcpChanged = true;
            else this.mcpRevision++;
        } else if (data.type === 'backend.taskUpdate' && peer && event.cursor > peer.cursor) {
            // The board of the Space can be open separately from the project on the enrolled device.
            for (const state of this.#allProjectStates()) {
                const source = state.source;
                if (source?.connection?.id === peer.connectionId) source.applyAgentTaskUpdate(data);
            }
        }
        session.applyEvent(
            event,
            () => !this.disposed && (!peer || this.enrolled.get(peer.daemonId) === peer),
            batchEffects
        );
        if (data.type === 'project.spaceLink.changed') {
            this.#settleSelection();
            const state = session.states.get(event.projectId);
            if (state) this.#syncSessionSource(session, state);
            if (batchEffects) batchEffects.sharedRefresh = true;
            else this.scheduleSharedRefresh();
        } else if (
            data.type === 'project.upserted' &&
            isNewProject &&
            !session.spaceLinkEvents &&
            !session.spaceLinks.some(link => link.projectId === event.projectId)
        ) {
            // Older devices cannot announce links: ask the full snapshot, coalesced with any other reload.
            if (batchEffects) {
                batchEffects.legacyLinkReload = true;
            } else {
                queueMicrotask(() => {
                    if (!this.disposed) void this.#reloadSession(session);
                });
            }
        }
    }

    #reloadSession(session: DaemonSession, supersede = false): Promise<RootSnapshot | undefined> {
        const primary = session === this.primarySession;
        const peer = primary ? undefined : (session as EnrolledDaemonSession);
        const prefixRevision = branchPrefix.revision;
        const active = () =>
            !this.disposed &&
            this.daemons.sessions.get(session.daemonId) === session &&
            this.daemons.entryOf(session.daemonId)?.status === 'connected';
        if (!active()) return Promise.resolve(undefined);
        if (peer) peer.resumeCursor = undefined;
        session.armFeedRecovery(() => this.#recoverSessionFeed(session), FEED_RECOVERY_MS);
        return session.reload(
            {
                active,
                beforeReload: snapshot => {
                    for (const [id, state] of session.states) {
                        if (!state.backendOnly && !snapshot.projects.some(project => project.id === id)) {
                            this.#dropSessionProject(session, id);
                        }
                    }
                },
                publish: snapshot => {
                    clearTimeout(session.offlineStaleTimer);
                    session.offlineStaleTimer = undefined;
                    homeFolder.setFor(session.transport, snapshot.home);
                    homeFolder.setFor(session.gatedTransport, snapshot.home);
                    void gitAutoSyncOf(session.gatedTransport, session).read();
                    void gitSmartModeOf(session.gatedTransport, session).read();
                    for (const chat of snapshot.activity?.chats ?? []) this.#chatDaemons.add(chat.id, session.daemonId);
                    for (const run of snapshot.activity?.runs ?? []) this.#runDaemons.add(run.id, session.daemonId);
                    for (const state of session.states.values()) this.#indexSessionState(session, state);
                    if (primary) {
                        homeFolder.set(snapshot.home);
                        this.#connectBranchPrefix(snapshot.branchPrefix, prefixRevision);
                        this.memory.connect(snapshot.memory, session.transport);
                    }
                    this.activity.applySnapshot(snapshot.activity, session.projects, snapshot.cursor, session.daemonId);
                    if (!primary) {
                        this.#rememberLiveDirectory(session);
                        for (const state of session.states.values()) {
                            this.#syncSessionSource(session, state);
                            this.#indexSessionState(peer!, state);
                        }
                        this.#syncLoadedPeerProjects(peer!);
                        void this.#flushPendingSpaceEnsure(peer!).catch(() => undefined);
                    }
                    this.#followSession(session, snapshot.cursor);
                    if (primary) this.#finishStart();
                    this.#settleSelection();
                },
                failed: error => {
                    if (session.phase !== 'ready' || !primary) {
                        session.phase = 'unreachable';
                        session.loadError = displayError(error);
                    }
                    if (peer && isMachineConnectivityError(error)) {
                        this.applyWorkspaceStatus({
                            daemonId: session.daemonId,
                            status: 'offline',
                            error: displayError(error),
                        });
                    }
                },
                retry: () => {
                    if (this.disposed) return;
                    const status = this.daemons.entryOf(session.daemonId)?.status;
                    if (status === 'revoked' || status === 'failed') return;
                    if (status === 'connected') void this.#reloadSession(session);
                    else if (peer) void this.retryEnrolledDaemon(session.daemonId);
                },
            },
            RESYNC_RETRY_MS,
            supersede
        );
    }

    /** Updates an active daemon's loopback address without reloading the Electron window. */
    applyDaemonChange(payload: { daemonId?: string; url: string; token: string }): void {
        this.daemons.applyDaemonChange(payload);
        const daemonId = payload.daemonId ?? this.daemons.primaryId;
        if (this.cloudOnly && daemonId === this.daemons.primaryId) {
            moveTransport(this.computer, payload);
            void this.#backends?.refreshWorker();
            return;
        }
        if (daemonId === this.daemons.primaryId) {
            connectionLog(
                `The daemon moved to ${hostOf(payload.url)}; ${this.phase === 'unreachable' ? 'loading' : 'resyncing'}`
            );
            if (this.phase === 'unreachable') void this.load();
            else {
                const session = this.primarySession;
                if (session) void this.#reloadSession(session, true);
            }
            return;
        }
        const peer = this.enrolled.get(daemonId);
        // A new address is a new connection: what was read over the old one is superseded, not joined.
        if (peer) void this.#reloadSession(peer as DaemonSession, true);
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
        if (this.computer !== this.transport) this.computer.wake?.();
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

    #syncLoadedPeerProjects(peer: EnrolledDaemonSession): void {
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
            if (remoteProject && Boolean(this.projectState(uiProject.id))) {
                void this.#ensureSessionProjectLoaded(peer, remoteProject);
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
            if (machine?.accountEnabled === false) continue;
            const teamId = this.#teamIdOfSpace(uiProjectId ? this.spaceForUiProject(uiProjectId) : undefined);
            if (machine && !this.#otherMachines(conn, { teamId }).some(candidate => candidate.id === machine.id))
                continue;
            if (machine && !machine.online && !force) continue;
            if (!force && now - (peer?.retryAt ?? entry.retryAt ?? 0) < ENROLLED_RETRY_COOLDOWN_MS) continue;
            if (peer) peer.retryAt = now;
            else entry.retryAt = now;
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
                this.#ownerIn(this.#chatDaemons, ui.chatId) ??
                this.#ownerIn(this.#runDaemons, ui.runId);
            if (target && !this.#isLocalDaemon(target)) ui.openChat(null);
        } else if (selected) {
            this.clearPendingSelection();
        }

        for (const peer of this.enrolled.values()) this.#disposePeer(peer);
        this.enrolled.clear();
        this.#openingSsh.clear();
        this.#openingEnrolledTokens.clear();
        this.#restoringPendingTokens.clear();
        this.#enrolledEnsuring.clear();
        this.#pendingSpaceEnsure.clear();
    }

    #registerSession(session: DaemonSession): void {
        session.showSudoRequestsIn(this.sudoApprovals, () => this.daemonLabel(session.daemonId));
        this.daemons.registerSession(session);
    }

    #disposePeer(peer: EnrolledDaemonSession): void {
        peer.resumeCursor = undefined;
        this.#ignoredOfflineDirectory.delete(peer.daemonId);
        this.#finishResume(peer.daemonId);
        if (peer instanceof DaemonSession) peer.cancelReload();
        peer.dispose?.();
        if (peer instanceof DaemonSession) this.daemons.unregisterSession(peer);
        peer.offlineStaleTimer = undefined;
        peer.transport.close?.();
        this.activity.dropPeer(peer.daemonId);
        for (const state of peer.states.values()) {
            state.source?.dispose();
        }
        for (const index of [this.#chatDaemons, this.#runDaemons, this.#workspaceDaemons]) index.drop(peer.daemonId);
        for (const project of peer.projects) {
            this.#uiOrderSync.delete(`${peer.daemonId}\0${project.id}`);
            this.ui.worktreeNames.disconnect(this.worktreeNamesScope(project.id, peer.daemonId));
        }
    }

    #expireOfflinePeer(peer: EnrolledDaemonSession): void {
        peer.resumeCursor = undefined;
        runInAction(() => {
            peer.offlineStale = true;
            this.activity.dropPeer(peer.daemonId);
            for (const [id, state] of [...peer.states.entries()]) {
                peer.streams.forget([...state.runs.keys()]);
                state.source?.dispose();
                peer.states.delete(id);
            }
        });
    }

    /**
     * Follows the feed again from where it stopped; `undefined` when there is nothing to go on from. The last known state stays hidden until the device answers: a discarded cursor answers
     * `resync` and never shows it, and what was missed comes right behind any other answer, so a chat deleted meanwhile is not shown for a round trip.
     */
    #resumePeer(peer: EnrolledDaemonSession): Promise<void> | undefined {
        const running = peer.resuming;
        if (running) return running.done;
        const cursor = peer.resumeCursor;
        if (cursor === undefined || peer.offlineStale || this.daemons.entryOf(peer.daemonId)?.status !== 'connected')
            return undefined;
        const { promise: done, resolve: finish } = Promise.withResolvers<void>();
        peer.resuming = { done, finish };
        (peer as DaemonSession).startCatchUp();
        this.#followSession(peer as DaemonSession, cursor);
        return done;
    }

    #showResumedPeer(peer: EnrolledDaemonSession): void {
        if (!peer.resuming || peer.resumeCursor === undefined) return;
        peer.resumeCursor = undefined;
        this.#rememberLiveDirectory(peer as DaemonSession);
        runInAction(() => {
            this.activity.resumePeer(peer.daemonId);
            clearTimeout(peer.offlineStaleTimer);
            peer.offlineStaleTimer = undefined;
            peer.phase = 'ready';
            peer.loadError = '';
        });
        this.#finishResume(peer.daemonId);
        this.#syncLoadedPeerProjects(peer);
        this.#settleSelection();
        if (peer.agentsStatus !== 'ready') void this.refreshPeerAgents(peer);
        void this.#flushPendingSpaceEnsure(peer).catch(() => undefined);
    }

    #finishResume(daemonId: string): void {
        const session = this.daemons.sessions.get(daemonId);
        session?.finishResume();
    }

    /** Updates an enrolled workspace connection status (`open` | `connecting` | `revoked` | `closed`) without falling back to local. */
    applyWorkspaceStatus(payload: { daemonId: string; status: BackendWorkspaceStatus; error?: string }): void {
        if (this.remoteDevicesPaused) return;
        const parsed = parseEnrolledDaemonId(payload.daemonId);
        if (parsed && this.#isConnectionGone(parsed.connectionId)) return;
        const disabled = [...(this.#backends?.directories.entries() ?? [])].some(([connectionId, directory]) =>
            directory.machines.some(
                machine =>
                    machine.accountEnabled === false && enrolledDaemonId(connectionId, machine.id) === payload.daemonId
            )
        );
        if (disabled) return;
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
                (peer.resumeCursor !== undefined ||
                    (peer.phase === 'ready' &&
                        !(peer instanceof DaemonSession && peer.reloadPromise) &&
                        !this.#openingEnrolledTokens.has(peer.daemonId)));
            if (resumable) {
                peer.resumeCursor = peer.cursor;
                this.activity.pausePeer(peer.daemonId);
            } else {
                peer.resumeCursor = undefined;
            }
            this.#finishResume(peer.daemonId);
            if (peer instanceof DaemonSession) peer.cancelReload();
            (peer as DaemonSession).stopFeed();
            (peer as DaemonSession).dropSudoRequests();
            clearTimeout(peer.resyncTimer);
            if (payload.status === 'offline' && !peer.offlineStale && !peer.offlineStaleTimer) {
                const expire = () => {
                    peer.offlineStaleTimer = undefined;
                    if (this.disposed || this.enrolled.get(peer.daemonId) !== peer) return;
                    const status = this.daemons.entryOf(peer.daemonId)?.status;
                    if (status === 'connected') return;
                    // A device that is reconnecting right now keeps its Spaces for another spell: a flap does not drop them.
                    if (status === 'connecting' || this.isEnrolledDaemonConnecting(peer.daemonId) || peer.resuming) {
                        peer.offlineStaleTimer = setTimeout(expire, ENROLLED_OFFLINE_STALE_MS);
                        return;
                    }
                    this.#expireOfflinePeer(peer);
                };
                peer.offlineStaleTimer = setTimeout(expire, ENROLLED_OFFLINE_STALE_MS);
            }
            runInAction(() => {
                if (payload.status === 'offline') peer.wentOffline = true;
                peer.phase = 'unreachable';
                peer.loadError =
                    payload.error ??
                    this.daemons.entryOf(peer.daemonId)?.error ??
                    (payload.status === 'revoked' ? 'Workspace access was revoked' : 'This machine is offline');
                if (!resumable) this.activity.dropPeer(peer.daemonId);
            });
        } else if (payload.status === 'connected') {
            this.#rememberLiveDirectory(peer as DaemonSession);
            clearTimeout(peer.offlineStaleTimer);
            peer.offlineStaleTimer = undefined;
            if (this.#resumePeer(peer)) return;
            peer.offlineStale = false;
            if (peer.phase !== 'ready') {
                void this.#reloadSession(peer as DaemonSession);
            }
        }
    }

    /** Ends the feed and the timers: for a replaced store (hot reload) and for tests. */
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.#stopPendingOpen?.();
        this.#stopPendingOpen = undefined;
        this.primarySession?.cancelReload();
        this.#pendingReadUpdates.clear();
        this.#draftSyncProjects.clear();
        this.#uiOrderSync.clear();
        this.#uiOrderPushScheduled.clear();
        this.#ignoredOfflineDirectory.clear();
        this.ui.dispose();
        for (const callback of this.#disposeCallbacks) callback();
        this.#disposeCallbacks.clear();
        this.memory.dispose();
        this.activity.dispose();
        this.#allProjectStates().forEach(state => state.source?.dispose());
        for (const peer of this.enrolled.values()) {
            peer.dispose?.();
            peer.states.forEach(state => state.source?.dispose());
        }
        this.primarySession?.dispose();
        this.daemons.dispose();
        this.transport.close?.();
        if (this.computer !== this.transport) this.computer.close?.();
        this.history.dispose();
        this.organizationIcons.dispose();
        this.#unavailableSession.dispose();
        this.#unsubscribeCommunication?.();
        clearTimeout(this.#communicationTimer);
        clearTimeout(this.#refreshTimer);
        this.#refreshTimer = undefined;
        clearTimeout(this.#wakeTimer);
        this.#wakeTimer = undefined;
    }

    /** Public adapter for this computer's feed; every session uses the same handler. */
    handleFeedStatus(status: FeedStatus): void {
        if (this.primarySession) this.#handleSessionFeedStatus(this.primarySession, status);
    }

    /** Ignores a pre-connect directory snapshot that still shows this peer offline until a newer directory read arrives. */
    #rememberLiveDirectory(session: DaemonSession): void {
        if (session.kind !== 'enrolled' || !session.connectionId || !session.machineId || !this.#backends) return;
        const dir = this.#backends.directories.get(session.connectionId);
        const machine =
            dir && !dir.cached && !dir.machinesError
                ? dir.machines.find(candidate => candidate.id === session.machineId)
                : undefined;
        if (dir && machine && !machine.online) this.#ignoredOfflineDirectory.set(session.daemonId, dir);
        else this.#ignoredOfflineDirectory.delete(session.daemonId);
    }

    #isDirectoryMachineOffline(session: DaemonSession): boolean {
        if (session.kind !== 'enrolled' || !session.connectionId || !session.machineId || !this.#backends) return false;
        const conn = this.#backends.connectionOf(session.connectionId);
        if (!conn || !isConnected(conn)) return false;
        const dir = this.#backends.directories.get(conn.id);
        if (!dir || dir.cached || dir.machinesError) return false;
        if (dir === this.#ignoredOfflineDirectory.get(session.daemonId)) return false;
        const machine = dir.machines.find(candidate => candidate.id === session.machineId);
        if (!machine || machine.online) {
            this.#ignoredOfflineDirectory.delete(session.daemonId);
            return false;
        }
        return true;
    }

    /** Marks connected enrolled peers offline once a fresh directory confirms the machine went offline and its feed is not live. */
    #reconcileOfflineEnrolledPeers(): void {
        for (const peer of this.enrolled.values()) {
            const entry = this.daemons.entryOf(peer.daemonId);
            if (entry?.status !== 'connected') continue;
            if (!this.#isDirectoryMachineOffline(peer as DaemonSession)) continue;
            if (peer.syncStatus !== 'connected') {
                this.applyWorkspaceStatus({
                    daemonId: peer.daemonId,
                    status: 'offline',
                    error: 'The machine is offline',
                });
            } else if (entry.backendTunnel) {
                peer.transport.wake?.();
            }
        }
    }

    #handleSessionFeedStatus(session: DaemonSession, status: FeedStatus): void {
        const primary = session === this.primarySession;
        if (!primary && status === 'reconnecting' && this.#isDirectoryMachineOffline(session)) {
            if (this.daemons.entryOf(session.daemonId)?.status === 'connected') {
                this.applyWorkspaceStatus({
                    daemonId: session.daemonId,
                    status: 'offline',
                    error: 'The machine is offline',
                });
                return;
            }
        }
        session.handleFeedStatus(
            status,
            {
                connected: () => {
                    if (primary) {
                        void branchPrefix.flush();
                        if (this.memory.supported) void this.memory.deliver();
                    } else if (!session.catchingUp) {
                        this.#showResumedPeer(session as EnrolledDaemonSession);
                    }
                    if (!session.catchingUp) this.activity.flushPendingReadState(session.daemonId);
                },
                caughtUp: result => this.#catchUpSession(session, result),
                resync: () => {
                    void this.#reloadSession(session).finally(() => this.#finishResume(session.daemonId));
                },
                recover: () => this.#recoverSessionFeed(session),
            },
            BANNER_DELAY_MS,
            FEED_RECOVERY_MS,
            RESYNC_RETRY_MS
        );
    }

    #recoverSessionFeed(session: DaemonSession): void {
        const entry = this.daemons.entryOf(session.daemonId);
        if (this.disposed || entry?.status !== 'connected') return;
        const startedAt = session.reloadStartedAt;
        if (startedAt !== undefined && Date.now() - startedAt < RESYNC_STALL_MS) return;
        if (this.#isDirectoryMachineOffline(session)) {
            this.applyWorkspaceStatus({
                daemonId: session.daemonId,
                status: 'offline',
                error: 'The machine is offline',
            });
            return;
        }
        if (session.phase === 'ready' && !session.reloadFailing) {
            session.transport.wake?.();
            // Without a network for a while the cursor is as good as it was, and the daemon answers `resync` when it is not. Everything again would be
            // megabytes from a device with a long history. A refused feed never comes back this way: the reload fails, and the device is opened again.
            // A direct backend tunnel has no main-process health monitor, so after a full recovery period reload to prove the machine is still reachable.
            if (startedAt === undefined && !session.transport.feedStopped && !entry.backendTunnel)
                return this.#followSession(session, session.cursor);
        }
        void this.#reloadSession(session, true);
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

    #dropSessionProject(session: DaemonSession, projectId: ProjectId): void {
        const state = session.states.get(projectId);
        if (state) session.streams.forget([...state.runs.keys()]);
        state?.source?.dispose();
        this.#clearProjectIndexes(projectId, session.daemonId, state);
        this.#uiOrderSync.delete(`${session.daemonId}\0${projectId}`);
        this.ui.worktreeNames.disconnect(this.worktreeNamesScope(projectId, session.daemonId));
        session.states.delete(projectId);
        session.projects = session.projects.filter(project => project.id !== projectId);
        // Another device may have a project of the same ID, whose place stays as it is.
        if (this.#projectOwner(projectId)) return;
        this.ui.forgetProject(projectId);
        if (this.selectedProjectId !== projectId) return;
        this.selectedProjectId = null;
        const next = this.navigationProjects[0];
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
