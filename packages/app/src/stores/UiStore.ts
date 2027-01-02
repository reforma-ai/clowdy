import { isCompactScreen } from '@clowdy/lib/compactScreen';
import { failureReadId, MAX_UI_ORDER_ITEMS, questionReadId } from '@clowdy/protocol';
import {
    type IObservableValue,
    makeAutoObservable,
    type ObservableMap,
    observable,
    observableRef,
    reaction,
} from 'mobx';

import { LOCAL_DAEMON_ID } from '../bridge/daemons';
import { isDraftSending, pendingDraftSend } from '../features/chats/draftSending';
import { fallbackNewChatWorkspace } from '../features/chats/newChatDefaults';
import { panelMemory, type SidePanelMemoryMode } from '../features/sidePanel/panelMemoryPreference';
import { hasAnnotationDraftContent, type NewChatDraftSync, NewChatDrafts } from './NewChatDrafts';
import { type KeyValueStorage, readStored, removeStored, writeStored } from './storage';
import { TaskComposerDraft } from './TaskComposerDraft';
import { type RevealTasks, revealTask } from './taskReveal';
import { WorktreeNames } from './WorktreeNames';

import type { ComposerDoc } from '@clowdy/components/RichInput';
import type {
    ActivityChat,
    ChatId,
    ChatReadState,
    ChatReadUpdate,
    ChatWorkspace,
    ChatWorkspaceChoice,
    FolderId,
    ProjectId,
    ProjectUiOrder,
    ProjectUiOrderInput,
    Run,
    RunId,
    SyncedNewChatDraft,
    Task,
    TaskId,
} from '@clowdy/protocol';
import type { AutomationsPlace } from '../features/automations/place';
import type { CheckoutSelection, Place } from '../features/sidePanel/currentPlace';

/** The pages of the desktop Settings window, in the order they appear in its sidebar. */
export const SETTINGS_PAGES = [
    'appearance',
    'chat',
    'dictation',
    'notifications',
    'files',
    'browser',
    'computer-use',
    'source-control',
    'developer-tools',
    'shortcuts',
    'projects',
    'worktrees',
    'machines',
    'providers',
    'delegation',
    'skills',
    'memory',
    'mcp',
    'security',
    'usage',
    'about',
] as const;

export const WEB_ADMIN_SETTINGS_PAGES = ['account', 'organization'] as const;

export type SettingsPage = (typeof SETTINGS_PAGES)[number] | (typeof WEB_ADMIN_SETTINGS_PAGES)[number];
export type TasksView = 'board' | 'list';

/** The tabs of the side panel's header, in the order they appear there. */
export const SIDE_PANEL_TABS = ['info', 'files', 'changes', 'terminal', 'tasks', 'browser', 'sideChats'] as const;

export type SidePanelTab = (typeof SIDE_PANEL_TABS)[number];

/** The sizes of the side panel the corner button offers: not shown, beside the chat, and in the chat's place. */
export type SidePanelSize = 'hide' | 'half' | 'wide';

/** Why the panel cannot be beside the chat: the tab is always in the chat's place, or the window is too narrow for the tab beside it (Files, Changes, Tasks). */
export type NoHalfReason = 'tab' | 'window';

/** The tabs whose view is always the size of the chat's place, whatever the project chose for the others (`ProjectUi.sidePanelIsFull`). */
const FULL_TABS: readonly SidePanelTab[] = [];

/** The tabs that are a list beside a view (Files: the tree and the editor; Changes: the sidebar and the diffs; Tasks: the board or list and the detail): they need more room beside the chat than the others, and where the window has none they are in the chat's place (`ProjectUi.sidePanelTabIsFull`). */
const TREE_TABS: readonly SidePanelTab[] = ['files', 'changes', 'tasks'];

/** Where a project's window is: the chat or run open in it. Tasks navigation is recorded separately; display options are not places. */
export interface ProjectView {
    deviceIdsVersion?: 1;
    chatId: ChatId | null;
    runId: RunId | null;
    /** Agents: the new-chat row is selected, and no chat exists yet. */
    draft: boolean;
    checkout?: CheckoutSelection | null;
    draftId?: string | null;
    /** Agents: the daemon owning the new chat draft (`null` when no device has been chosen). Meaningful only with `draft`. */
    draftDaemonId?: string | null;
    /** Agents: the folder the new chat is for, `null` for the main folder. Meaningful only with `draft`. */
    draftFolderId: FolderId | null;
    /** Agents: where the new chat works in its folder, `null` for the folder's own checkout. Meaningful only with `draft`. */
    draftWorkspace: ChatWorkspaceChoice | null;
    /** Agents: the agent the new chat starts on when the page was opened for one (a hand-off to another agent), `null` for the one the project and the last pick say. Meaningful only with `draft`. */
    draftEngine: string | null;
    /** The Automations section in place of the chat, which stays selected under it. */
    automations?: AutomationsPlace;
}

function migrateDeviceView<T extends Partial<ProjectView>>(view: T, computerId?: string): T {
    if (view.deviceIdsVersion === 1 || !computerId) return view;
    return {
        ...view,
        deviceIdsVersion: 1,
        ...(view.checkout && { checkout: { ...view.checkout, daemonId: view.checkout.daemonId ?? computerId } }),
        ...(view.draft &&
            !view.draftDaemonId &&
            (view.draftFolderId || view.draftWorkspace) && { draftDaemonId: computerId }),
    };
}

export interface SidePanelState {
    open: boolean;
    tab: SidePanelTab;
    expandedTabs: Partial<Record<SidePanelTab, boolean>>;
}

interface StoredSidePanelState {
    open?: boolean;
    tab?: SidePanelTab;
    expandedTabs?: Partial<Record<SidePanelTab, boolean>>;
}

export interface PanelScopeResolvers {
    mode?: () => SidePanelMemoryMode;
    placeKey?: (projectId: ProjectId, ui: ProjectUi) => string | null;
    chatKey?: (projectId: ProjectId, ui: ProjectUi) => string | null;
}

export interface MarkChatReadPayload {
    uiProjectId: ProjectId;
    projectId?: ProjectId;
    targetKey: string;
    generationId: string;
}

export type OnMarkChatRead = (payload: MarkChatReadPayload) => void;

export type OnUiOrderChange = (uiProjectId: ProjectId) => void;

export interface UiOrderPreserveScope {
    folderIds: ReadonlySet<FolderId>;
    chatIds: ReadonlySet<ChatId>;
    worktreeKeys: ReadonlySet<string>;
}

const SAFE_ORDER_ID = /^[A-Za-z0-9_-]{1,200}$/;
const MAX_ORDER_KEY_LENGTH = 4096;
const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isValidOrderKey(key: string): boolean {
    return key.length > 0 && key.length <= MAX_ORDER_KEY_LENGTH;
}

/** Extracts `folderId` from a `@worktree:<encodedFolderId>:<encodedPath>` key, or `undefined` if not in that form. */
export function folderIdFromWorktreeKey(key: string): string | undefined {
    if (!key.startsWith('@worktree:')) return undefined;
    const rest = key.slice('@worktree:'.length);
    const separator = rest.indexOf(':');
    if (separator <= 0) return undefined;
    try {
        return decodeURIComponent(rest.slice(0, separator));
    } catch {
        return undefined;
    }
}

/** Returns whether `key` belongs to a preserved/other-daemon worktree scope. */
export function isWorktreeKeyInScope(key: string, scope: UiOrderPreserveScope): boolean {
    const folderId = folderIdFromWorktreeKey(key);
    if (folderId !== undefined && scope.folderIds.has(folderId)) return true;
    return scope.worktreeKeys.has(key);
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
    return a.length === b.length && a.every((item, index) => item === b[index]);
}

function sameWorktreeCreations(
    a: Readonly<Record<string, { time: number; chatId: ChatId }>>,
    b: Readonly<Record<string, { time: number; chatId: ChatId }>>
): boolean {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
        const aEntry = a[key];
        const bEntry = Object.hasOwn(b, key) ? b[key] : undefined;
        if (!aEntry || !bEntry || aEntry.time !== bEntry.time || aEntry.chatId !== bEntry.chatId) return false;
    }
    return true;
}

/** Normalizes and bounds a `ProjectUiOrderInput` so it strictly matches `projectUiOrderInputSchema`. */
export function sanitizeProjectUiOrderInput(order: {
    worktreeOrder: readonly string[];
    worktreeCreations: Readonly<Record<string, { time: number; chatId: ChatId }>>;
    worktreeMoves: readonly string[];
    chatOrder: readonly ChatId[];
}): ProjectUiOrderInput {
    const worktreeOrder: string[] = [];
    const seenWorktreeOrder = new Set<string>();
    for (const key of order.worktreeOrder) {
        if (worktreeOrder.length >= MAX_UI_ORDER_ITEMS) break;
        if (typeof key !== 'string' || !isValidOrderKey(key) || seenWorktreeOrder.has(key)) continue;
        seenWorktreeOrder.add(key);
        worktreeOrder.push(key);
    }

    const worktreeMoves: string[] = [];
    const seenWorktreeMoves = new Set<string>();
    for (const key of order.worktreeMoves) {
        if (worktreeMoves.length >= MAX_UI_ORDER_ITEMS) break;
        if (typeof key !== 'string' || !isValidOrderKey(key) || seenWorktreeMoves.has(key)) continue;
        seenWorktreeMoves.add(key);
        worktreeMoves.push(key);
    }

    const worktreeCreations: Record<string, { time: number; chatId: ChatId }> = {};
    let creationsCount = 0;
    for (const [key, entry] of Object.entries(order.worktreeCreations)) {
        if (creationsCount >= MAX_UI_ORDER_ITEMS) break;
        if (
            !isValidOrderKey(key) ||
            FORBIDDEN_RECORD_KEYS.has(key) ||
            !entry ||
            typeof entry.time !== 'number' ||
            !Number.isFinite(entry.time) ||
            entry.time < 0 ||
            typeof entry.chatId !== 'string' ||
            !SAFE_ORDER_ID.test(entry.chatId)
        ) {
            continue;
        }
        worktreeCreations[key] = {
            time: Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.trunc(entry.time))),
            chatId: entry.chatId,
        };
        creationsCount++;
    }

    const chatOrder: ChatId[] = [];
    const seenChats = new Set<ChatId>();
    for (const id of order.chatOrder) {
        if (chatOrder.length >= MAX_UI_ORDER_ITEMS) break;
        if (typeof id !== 'string' || !SAFE_ORDER_ID.test(id) || seenChats.has(id)) continue;
        seenChats.add(id);
        chatOrder.push(id);
    }

    return { worktreeOrder, worktreeCreations, worktreeMoves, chatOrder };
}

export function isEmptyProjectUiOrder(order: ProjectUiOrderInput): boolean {
    return (
        order.worktreeOrder.length === 0 &&
        Object.keys(order.worktreeCreations).length === 0 &&
        order.worktreeMoves.length === 0 &&
        order.chatOrder.length === 0
    );
}

export function sameProjectUiOrder(a: ProjectUiOrderInput | undefined, b: ProjectUiOrderInput | undefined): boolean {
    if (!a || !b) return a === b;
    return (
        sameStringList(a.worktreeOrder, b.worktreeOrder) &&
        sameStringList(a.worktreeMoves, b.worktreeMoves) &&
        sameStringList(a.chatOrder, b.chatOrder) &&
        sameWorktreeCreations(a.worktreeCreations, b.worktreeCreations)
    );
}

interface StoredProjectUi {
    chatId: ChatId | null;
    taskId: TaskId | null;
    runId: RunId | null;
    expandedChats: ChatId[];
    chatOrder: ChatId[];
    groupByFolder: boolean;
    collapsedFolders: FolderId[];
    groupByWorktree: boolean;
    worktreeOrder: string[];
    worktreeCreations?: Record<string, { time: number; chatId: ChatId }>;
    worktreeMoves?: string[];
    collapsedWorktrees: string[];
    collapsedDevices?: string[];
    agentsFoldedByChat: Record<ChatId, boolean>;
    sidePanelOpen: boolean;
    sidePanelTab: SidePanelTab;
    sidePanelExpandedTabs?: Partial<Record<SidePanelTab, boolean>>;
    sidePanelByPlace?: Record<string, StoredSidePanelState>;
    sidePanelByChat?: Record<string, StoredSidePanelState>;
    tasksView: TasksView;
    tasksScope: TaskId | null;
    tasksSubtasks: boolean;
    taskPageView: TasksView;
    tasksCollapsed: TaskId[];
}

interface StoredChatCompletions {
    since: number;
    seen: Record<RunId, number>;
    generations?: Record<string, string>;
    arrivals?: Record<string, string>;
    known?: Record<string, string>;
    migratedProjects?: ProjectId[];
}

/** The most folded tasks a project keeps: the newest folds stay, so a project that folded tasks for months does not carry them all. */
export const COLLAPSED_TASKS_LIMIT = 200;

/** The most tasks a project holds an unsent comment for: past it, the draft written longest ago goes. */
export const COMMENT_DRAFTS_LIMIT = 20;

/** The most folder/worktree and chat side-panel entries a project keeps in storage. */
export const SIDE_PANEL_PLACES_LIMIT = 100;
export const SIDE_PANEL_CHATS_LIMIT = 200;

const GLOBAL_PANEL_KEY = 'clowdy:side-panel:global';

const uiKey = (projectId: ProjectId) => `clowdy:ui:${projectId}`;
const completionsKey = (projectId: ProjectId) => `${uiKey(projectId)}:chat-completions`;

const idOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

function normalizeExpandedTabs(raw: unknown): Partial<Record<SidePanelTab, boolean>> {
    const result: Partial<Record<SidePanelTab, boolean>> = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const [tab, expanded] of Object.entries(raw)) {
            const knownTab = SIDE_PANEL_TABS.find(candidate => candidate === tab);
            if (knownTab && typeof expanded === 'boolean') result[knownTab] = expanded;
        }
    }
    return result;
}

function normalizeSidePanelState(
    raw: unknown,
    fallbackOpen = false,
    fallbackTab: SidePanelTab = 'files'
): SidePanelState {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { open: fallbackOpen, tab: fallbackTab, expandedTabs: {} };
    }
    const candidate = raw as StoredSidePanelState;
    return {
        open: typeof candidate.open === 'boolean' ? candidate.open : fallbackOpen,
        tab: SIDE_PANEL_TABS.find(tab => tab === candidate.tab) ?? fallbackTab,
        expandedTabs: normalizeExpandedTabs(candidate.expandedTabs),
    };
}

function readSidePanelMap(raw: unknown, limit: number): ObservableMap<string, SidePanelState> {
    const map = observable.map<string, SidePanelState>();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return map;
    for (const [key, value] of Object.entries(raw).slice(-limit)) {
        map.set(key, observable(normalizeSidePanelState(value)));
    }
    return map;
}

function serializeSidePanelMap(map: ReadonlyMap<string, SidePanelState>): Record<string, StoredSidePanelState> {
    return Object.fromEntries(
        [...map.entries()].map(([key, value]) => [
            key,
            { open: value.open, tab: value.tab, expandedTabs: { ...value.expandedTabs } },
        ])
    );
}

/** What a page URL may preselect in fixtures mode, for screenshots and demos: `?panel=open&panelTab=tasks&task=t-24&view=list`. */
export type InitialProjectUi = Partial<
    Pick<
        StoredProjectUi,
        | 'chatId'
        | 'taskId'
        | 'runId'
        | 'expandedChats'
        | 'groupByFolder'
        | 'groupByWorktree'
        | 'collapsedFolders'
        | 'sidePanelOpen'
        | 'sidePanelTab'
        | 'tasksView'
    > & { agentsFolded: boolean }
>;

export function initialUiFromSearch(search: string): InitialProjectUi {
    const params = new URLSearchParams(search);
    const view = params.get('view');
    const initial: InitialProjectUi = {};

    if (params.has('chat')) initial.chatId = params.get('chat');

    if (params.has('task')) initial.taskId = params.get('task');

    if (params.has('run')) initial.runId = params.get('run');

    if (params.get('expand')) initial.expandedChats = params.get('expand')!.split(',').filter(Boolean);

    if (params.has('group')) initial.groupByFolder = params.get('group') !== '0';

    if (params.has('groupWorktrees')) initial.groupByWorktree = params.get('groupWorktrees') !== '0';

    if (params.get('collapsed')) initial.collapsedFolders = params.get('collapsed')!.split(',').filter(Boolean);

    if (params.has('agents')) initial.agentsFolded = params.get('agents') === 'folded';

    if (params.has('panel')) initial.sidePanelOpen = params.get('panel') === 'open';

    const panelTab = SIDE_PANEL_TABS.find(candidate => candidate === params.get('panelTab'));

    if (panelTab) initial.sidePanelTab = panelTab;

    if (view === 'board' || view === 'list') initial.tasksView = view;

    return initial;
}

type PanelPlace = Place & { daemonId?: string };

/** What a project's screen asks the window it is in (`UiStore`). */
export interface ProjectWindow {
    readonly windowFitsHalf: boolean;
    readonly compact: boolean;
    readonly mobileInfoBesideChat: boolean;
    /** The tool on show on a phone, one for the window. It is not kept, so a phone starts on the chat and leaves the panels remembered for a wide window alone. */
    readonly compactPanel: SidePanelState;
    hasPanelTab: (tab: SidePanelTab) => boolean;
    setChatListOpen: (open: boolean) => void;
    renameSavedDevices: (ui: ProjectUi) => void;
}

const WIDE_WINDOW: ProjectWindow = {
    windowFitsHalf: true,
    compact: false,
    mobileInfoBesideChat: false,
    compactPanel: { open: false, tab: 'info', expandedTabs: {} },
    hasPanelTab: () => true,
    setChatListOpen: () => {},
    renameSavedDevices: () => {},
};

/** What a project's window shows, remembered per project. The `open*` actions are how one place links to another. */
export class ProjectUi {
    readonly newChatDrafts: NewChatDrafts;
    /** The draft of the New task window, kept with the window state. */
    readonly taskDraft: TaskComposerDraft;
    draftId: string | null = null;
    navigationVersion = 0;
    checkout: CheckoutSelection | null = null;
    /** The place opened in the panel of a wide window, and the one opened in the tools of a phone: a window that changes width finds its own as it was left (`sidePanelPlace`). */
    widePanelPlace: PanelPlace | null = null;
    compactPanelPlace: PanelPlace | null = null;
    sidePanelPlaceVersion = 0;
    chatId: ChatId | null = null;
    /** The Automations section over the chat and the side panel. Not kept between sessions. */
    automations: AutomationsPlace | null = null;
    /** The chat that was last opened beside each automation, while the window lives. */
    readonly #automationChats = new Map<string, { draftId: string } | { chatId: ChatId }>();
    taskId: TaskId | null = null;
    runId: RunId | null = null;
    /** Agents: the new-chat row is selected, and the chat it starts does not exist until its first message is sent. Not kept between sessions. */
    draft = false;
    /** Agents: the daemon owning the new-chat page (`null` when no device has been chosen). Not kept between sessions. */
    draftDaemonId: string | null = null;
    readonly #computerId?: string;
    readonly #defaultDaemonId: () => string | undefined;
    /** Agents: the folder the new-chat page is for, `null` for the main folder. Not kept between sessions. */
    draftFolderId: FolderId | null = null;
    /** The page the Browser tab shows now, not its new tab page or a blank one, for a message to carry; none while the tab is not mounted. Not kept between sessions. */
    browserPage: { url: string; title: string } | null = null;
    /**
     * Agents: where the new-chat page's chat works in that folder: `null` is Project checkout, the folder itself; `{ mode: 'new' }` a worktree the chat's first turn makes (from `base`,
     * the folder's default branch when it has none), `{ mode: 'existing' }` one of the folder's worktrees. It is a choice about one folder, so switching devices or folders resets it to
     * `fallbackNewChatWorkspace()`. Not kept between sessions.
     */
    draftWorkspace: ChatWorkspaceChoice | null = null;
    /** Whether the current `draftWorkspace` was picked automatically as a fallback, so non-git/commitless folders can degrade cleanly without weakening explicit user picks. */
    draftWorkspaceAutomatic = false;
    /**
     * Agents: the daemon's row of the worktree `draftWorkspace` names, when it names an existing one (`workspace.open`): what makes the worktree the place of the new-chat page, so
     * its files, shells and `@` list are the worktree's before the chat exists, and the chat's first message finds the same row. Set by the page once the daemon has answered, and
     * gone whenever the choice, the folder or the page changes. Not kept between sessions.
     */
    draftWorkspaceRow: ChatWorkspace | null = null;
    /**
     * Agents: the agent the new-chat page's chat starts on, when the page was opened for one (a hand-off to another agent): the message box starts its picker there, on that
     * agent's default model, as long as the agent can be used and until the person picks something else. `null` leaves the choice to the app-wide settings and the last pick.
     * Not kept between sessions.
     */
    draftEngine: string | null = null;
    /** Agents: the chats whose threads the person opened in the list. A chat that is not here is folded, which is how every chat starts. */
    expandedChats: readonly ChatId[] = [];
    /** Agents: the most recent manual order of the project's root chats. New chats go above these. */
    chatOrder: readonly ChatId[] = [];
    /**
     * Agents: the list has a group for each folder of the project, each with a new-chat button that starts a chat in that folder. On until the person turns
     * it off (a project that kept no choice groups); off, the list is flat and a new chat starts in the main folder.
     */
    groupByFolder = true;
    /** Agents: the folders whose group is folded in the list. A folder that is not here is open, which is how every group starts. */
    collapsedFolders: readonly FolderId[] = [];
    groupByWorktree = true;
    worktreeOrder: readonly string[] = [];
    worktreeCreations: Readonly<Record<string, { time: number; chatId: ChatId }>> = {};
    worktreeMoves: readonly string[] = [];
    collapsedWorktrees: readonly string[] = [];
    collapsedDevices: readonly string[] = [];

    /** The place explicitly opened in the panel on show, `null` while the panel follows the window's own. */
    get sidePanelPlace(): PanelPlace | null {
        return this.#window.compact ? this.compactPanelPlace : this.widePanelPlace;
    }

    /** The side panel is open for the current scope (`global`, `space`, `place`, or `chat`). */
    get sidePanelOpen(): boolean {
        return this.#activePanel().open;
    }

    set sidePanelOpen(open: boolean) {
        this.#updateActivePanel(panel => {
            panel.open = open;
        });
    }

    /**
     * The tab the side panel shows, kept for the active scope (`global`, `space`, `place`, or `chat`).
     * A tab the window does not have (`UiStore.hasPanelTab`) reads as Info, and the stored choice is kept.
     */
    get sidePanelTab(): SidePanelTab {
        const chosen = this.#activePanel().tab;
        return this.#window.hasPanelTab(chosen) ? chosen : 'info';
    }

    set sidePanelTab(tab: SidePanelTab) {
        this.#updateActivePanel(panel => {
            panel.tab = tab;
        });
    }

    /**
     * Each tab can take the place of the chat, leaving only the list of chats beside it. Kept with the active scope's side panel state.
     */
    get sidePanelExpandedTabs(): Partial<Record<SidePanelTab, boolean>> {
        return this.#activePanel().expandedTabs;
    }

    set sidePanelExpandedTabs(tabs: Partial<Record<SidePanelTab, boolean>>) {
        this.#updateActivePanel(panel => {
            panel.expandedTabs = { ...tabs };
        });
    }

    get sidePanelExpanded(): boolean {
        return this.sidePanelExpandedTabs[this.sidePanelTab] === true;
    }

    set sidePanelExpanded(expanded: boolean) {
        const tab = this.sidePanelTab;
        this.#updateActivePanel(panel => {
            panel.expandedTabs = { ...panel.expandedTabs, [tab]: expanded };
        });
    }
    tasksView: TasksView = 'board';
    /**
     * Tasks: the task whose insides the screen shows, `null` for the project's roots. It names a task the project may no longer hold, which is why the screen
     * reads it through `resolveTasksScope` and not as it is.
     */
    tasksScope: TaskId | null = null;
    /** Tasks: the board shows every task of the scope at any depth, flattened onto it, and not only the tasks directly inside it. */
    tasksSubtasks = false;
    /** Tasks: the view a task's own scope is drawn in, whatever the project's `tasksView` is. */
    taskPageView: TasksView = 'board';
    /** Tasks: the tasks whose insides are folded in the tree list, the newest folds last. A task that is not here is open, which is how every task starts. */
    tasksCollapsed: readonly TaskId[] = [];
    /**
     * Tasks: the screen shows the project's archive in place of the scope (the scope and the view stay as they were, and come back when it is left). Not kept between
     * sessions, and not a place in the history: it is an option of the screen, as the view is.
     */
    tasksArchive = false;
    /** Agents: files that a hand-off from another chat left for the new-chat page, which takes them once it is open. Not kept between sessions. */
    private pendingByDraft = new Map<string, readonly File[]>();

    get pendingFiles(): readonly File[] {
        return this.draftId ? this.pendingFilesFor(this.draftId) : [];
    }

    pendingFilesFor(id: string): readonly File[] {
        return this.pendingByDraft.get(id) ?? [];
    }

    /** The tasks the project holds, for `openTask` to reveal a task in. Read when a task is opened, not kept. */
    readonly #tasks: (() => RevealTasks | undefined) | undefined;
    /** What the project's screen asks its window: how much room it has and which tools. Read when asked for, not kept. */
    readonly #window: ProjectWindow;
    readonly #globalPanel: SidePanelState;
    readonly #spacePanel: SidePanelState;
    readonly #placePanels: ObservableMap<string, SidePanelState>;
    readonly #chatPanels: ObservableMap<string, SidePanelState>;
    readonly #panelMemoryMode: () => SidePanelMemoryMode;
    readonly #placeKey: () => string | null;
    readonly #chatKey: () => string | null;
    readonly #initialPanelOpen: boolean | undefined;
    readonly #initialPanelTab: SidePanelTab | undefined;
    /** Tasks: the comment each task's composer holds and has not sent, the one written last at the end. Not kept between sessions, and no place of the history. */
    readonly #commentDrafts = new Map<TaskId, string>();
    /** Chats: the running-agents strip starts folded and remembers only that chat's choice. */
    readonly #agentsFoldedByChat = observable.map<ChatId, boolean>();
    readonly #agentsFoldedByDefault: boolean;
    readonly #hadStoredCompletions: boolean;
    readonly #initialLocalSince: number;
    readonly #chatCompletionsSince: IObservableValue<number>;
    readonly #remoteSinceByProject = observable.map<ProjectId, number>();
    readonly #migratedReadProjects = observable.set<ProjectId>();
    readonly #pendingReadPushes = new Map<string, string>();
    readonly #syncedGenerations = new Map<string, string>();
    readonly #onMarkChatRead: OnMarkChatRead | undefined;
    readonly #onUiOrderChange: OnUiOrderChange | undefined;
    readonly #uiOrderRevisions = new Map<string, number>();
    #applyingRemoteOrder = false;
    readonly #seenChatCompletions = observable.map<RunId, number>();
    readonly #seenGenerations = observable.map<string, string>();
    readonly #arrivedGenerations = observable.map<string, string>();
    readonly #knownGenerations = observable.map<string, string>();

    constructor(
        readonly projectId: ProjectId,
        storage?: KeyValueStorage,
        initial: InitialProjectUi = {},
        tasks?: () => RevealTasks | undefined,
        projectWindow: ProjectWindow = WIDE_WINDOW,
        globalPanel: SidePanelState = observable({ open: false, tab: 'files', expandedTabs: {} }),
        panelScope: PanelScopeResolvers = {},
        onMarkChatRead?: OnMarkChatRead,
        newChatDraftSync?: NewChatDraftSync,
        onUiOrderChange?: OnUiOrderChange
    ) {
        this.#computerId = newChatDraftSync?.localDaemonId;
        this.#defaultDaemonId = () =>
            newChatDraftSync?.deviceForProject?.(projectId) ?? newChatDraftSync?.resolveTarget(projectId)?.daemonId;
        this.newChatDrafts = new NewChatDrafts(projectId, storage, newChatDraftSync);
        this.newChatDrafts.setLifecycleHooks({
            onRekeyed: (oldId, newId) => this.#handleDraftRekeyed(oldId, newId),
            onRemoteDeleted: draftId => {
                if (this.draft && this.draftId === draftId) {
                    this.settleOnDraft(this.draftFolderId, this.draftWorkspace, this.draftDaemonId, {
                        automaticWorkspace: this.draftWorkspaceAutomatic,
                    });
                }
            },
        });
        this.taskDraft = new TaskComposerDraft(projectId, storage);
        const key = uiKey(projectId);
        const completionKey = completionsKey(projectId);
        const completions = readStored(storage, completionKey) as Partial<StoredChatCompletions> | undefined;
        const since = completions?.since;
        const tracksCompletions = typeof since === 'number' && Number.isFinite(since);

        const {
            agentsFolded,
            sidePanelOpen: initialSidePanelOpen,
            sidePanelTab: initialSidePanelTab,
            ...initialView
        } = initial;
        this.#agentsFoldedByDefault = agentsFolded !== false;
        this.#tasks = tasks;
        this.#window = projectWindow;
        this.#globalPanel = globalPanel;
        this.#panelMemoryMode = panelScope.mode ?? (() => panelMemory.mode);
        this.#placeKey = panelScope.placeKey ? () => panelScope.placeKey!(projectId, this) : () => null;
        this.#chatKey = panelScope.chatKey
            ? () => panelScope.chatKey!(projectId, this)
            : () =>
                  this.draft
                      ? this.draftId
                          ? `draft:${this.draftId}`
                          : 'draft'
                      : this.chatId
                        ? `chat:${this.chatId}`
                        : null;
        this.#initialPanelOpen = initialSidePanelOpen;
        this.#initialPanelTab = initialSidePanelTab;
        this.#onMarkChatRead = onMarkChatRead;
        this.#onUiOrderChange = onUiOrderChange;
        this.#spacePanel = observable({
            open: initialSidePanelOpen ?? false,
            tab: initialSidePanelTab ?? 'files',
            expandedTabs: {},
        });
        // On upgrade there is no read history. Start with the old completions already seen.
        this.#hadStoredCompletions = tracksCompletions;
        this.#initialLocalSince = tracksCompletions ? since : Date.now();
        this.#chatCompletionsSince = observable.box(this.#initialLocalSince);
        if (tracksCompletions && completions?.seen && typeof completions.seen === 'object') {
            this.#seenChatCompletions.merge(
                Object.entries(completions.seen).filter(([, finishedAt]) => Number.isFinite(finishedAt))
            );
        }
        if (completions?.generations && typeof completions.generations === 'object') {
            this.#seenGenerations.merge(
                Object.entries(completions.generations).filter(([, id]) => typeof id === 'string')
            );
        }
        if (completions?.arrivals && typeof completions.arrivals === 'object') {
            this.#arrivedGenerations.merge(
                Object.entries(completions.arrivals).filter(([, id]) => typeof id === 'string')
            );
        }
        if (completions?.known && typeof completions.known === 'object') {
            this.#knownGenerations.merge(Object.entries(completions.known).filter(([, id]) => typeof id === 'string'));
        }
        if (Array.isArray(completions?.migratedProjects)) {
            for (const migratedId of completions.migratedProjects) {
                if (typeof migratedId === 'string') this.#migratedReadProjects.add(migratedId);
            }
        }
        const stored = readStored(storage, key) as Partial<Record<keyof StoredProjectUi, unknown>> | undefined;

        if (stored && typeof stored === 'object') {
            this.chatId = idOrNull(stored.chatId);
            this.taskId = idOrNull(stored.taskId);
            this.runId = idOrNull(stored.runId);
            this.expandedChats = Array.isArray(stored.expandedChats)
                ? stored.expandedChats.filter(id => typeof id === 'string')
                : [];
            this.chatOrder = Array.isArray(stored.chatOrder)
                ? [...new Set(stored.chatOrder.filter(id => typeof id === 'string'))]
                : [];
            if (
                typeof stored.groupByFolder === 'boolean' &&
                typeof stored.groupByWorktree === 'boolean' &&
                (stored.groupByFolder || !stored.groupByWorktree)
            ) {
                this.groupByFolder = stored.groupByFolder;
                this.groupByWorktree = stored.groupByWorktree;
            }
            this.collapsedFolders = Array.isArray(stored.collapsedFolders)
                ? stored.collapsedFolders.filter(id => typeof id === 'string')
                : [];
            const strings = (value: unknown): string[] =>
                Array.isArray(value) ? [...new Set(value.filter(id => typeof id === 'string'))] : [];
            this.worktreeOrder = strings(stored.worktreeOrder);
            this.worktreeMoves = strings(stored.worktreeMoves);
            if (
                stored.worktreeCreations &&
                typeof stored.worktreeCreations === 'object' &&
                !Array.isArray(stored.worktreeCreations)
            )
                this.worktreeCreations = Object.fromEntries(
                    Object.entries(stored.worktreeCreations).filter(
                        ([, value]) =>
                            value &&
                            typeof value === 'object' &&
                            typeof value.time === 'number' &&
                            Number.isFinite(value.time) &&
                            typeof value.chatId === 'string'
                    )
                );
            this.collapsedWorktrees = strings(stored.collapsedWorktrees);
            this.collapsedDevices = strings(stored.collapsedDevices);
            if (
                agentsFolded === undefined &&
                stored.agentsFoldedByChat &&
                typeof stored.agentsFoldedByChat === 'object' &&
                !Array.isArray(stored.agentsFoldedByChat)
            ) {
                for (const [chatId, folded] of Object.entries(stored.agentsFoldedByChat)) {
                    if (typeof folded === 'boolean') this.#agentsFoldedByChat.set(chatId, folded);
                }
            }
            this.#spacePanel.open = initialSidePanelOpen ?? stored.sidePanelOpen === true;
            this.#spacePanel.tab =
                initialSidePanelTab ?? SIDE_PANEL_TABS.find(tab => tab === stored.sidePanelTab) ?? this.#spacePanel.tab;
            this.#spacePanel.expandedTabs = normalizeExpandedTabs(stored.sidePanelExpandedTabs);
            this.#placePanels = readSidePanelMap(stored.sidePanelByPlace, SIDE_PANEL_PLACES_LIMIT);
            this.#chatPanels = readSidePanelMap(stored.sidePanelByChat, SIDE_PANEL_CHATS_LIMIT);
            this.tasksView = stored.tasksView === 'list' ? 'list' : 'board';
            this.tasksScope = idOrNull(stored.tasksScope);
            this.tasksSubtasks = stored.tasksSubtasks === true;
            this.taskPageView = stored.taskPageView === 'list' ? 'list' : 'board';
            this.tasksCollapsed = Array.isArray(stored.tasksCollapsed)
                ? [...new Set(stored.tasksCollapsed.filter(id => typeof id === 'string'))].slice(-COLLAPSED_TASKS_LIMIT)
                : [];
        } else {
            this.#placePanels = observable.map<string, SidePanelState>();
            this.#chatPanels = observable.map<string, SidePanelState>();
        }

        const migratedInitial = migrateDeviceView<Partial<ProjectView>>(initialView, this.#computerId);
        const { deviceIdsVersion: _deviceIdsVersion, ...initialState } = migratedInitial;
        Object.assign(this, initialState);
        if (initialView.groupByFolder === false && initialView.groupByWorktree === undefined)
            this.groupByWorktree = false;
        if (this.groupByWorktree) this.groupByFolder = true;
        makeAutoObservable(this, {
            projectId: false,
            taskDraft: false,
            draftWorkspace: observableRef,
            draftWorkspaceRow: observableRef,
            checkout: observableRef,
            widePanelPlace: observableRef,
            compactPanelPlace: observableRef,
            expandedChats: observableRef,
            chatOrder: observableRef,
            collapsedFolders: observableRef,
            worktreeOrder: observableRef,
            worktreeCreations: observableRef,
            worktreeMoves: observableRef,
            collapsedWorktrees: observableRef,
            collapsedDevices: observableRef,
            tasksCollapsed: observableRef,
        });
        reaction(
            (): StoredProjectUi => ({
                chatId: this.chatId,
                taskId: this.taskId,
                runId: this.runId,
                expandedChats: [...this.expandedChats],
                chatOrder: [...this.chatOrder],
                groupByFolder: this.groupByFolder,
                collapsedFolders: [...this.collapsedFolders],
                groupByWorktree: this.groupByWorktree,
                worktreeOrder: [...this.worktreeOrder],
                worktreeCreations: { ...this.worktreeCreations },
                worktreeMoves: [...this.worktreeMoves],
                collapsedWorktrees: [...this.collapsedWorktrees],
                collapsedDevices: [...this.collapsedDevices],
                agentsFoldedByChat: Object.fromEntries(this.#agentsFoldedByChat),
                sidePanelOpen: this.#spacePanel.open,
                sidePanelTab: this.#spacePanel.tab,
                sidePanelExpandedTabs: { ...this.#spacePanel.expandedTabs },
                sidePanelByPlace: serializeSidePanelMap(this.#placePanels),
                sidePanelByChat: serializeSidePanelMap(this.#chatPanels),
                tasksView: this.tasksView,
                tasksScope: this.tasksScope,
                tasksSubtasks: this.tasksSubtasks,
                taskPageView: this.taskPageView,
                tasksCollapsed: [...this.tasksCollapsed],
            }),
            value => writeStored(storage, key, value)
        );
        reaction(
            (): StoredChatCompletions => ({
                since: this.#chatCompletionsSince.get(),
                seen: Object.fromEntries(this.#seenChatCompletions),
                generations: Object.fromEntries(this.#seenGenerations),
                arrivals: Object.fromEntries(this.#arrivedGenerations),
                known: Object.fromEntries(this.#knownGenerations),
                ...(this.#migratedReadProjects.size > 0 && { migratedProjects: [...this.#migratedReadProjects] }),
            }),
            value => writeStored(storage, completionKey, value),
            { fireImmediately: !tracksCompletions }
        );
    }

    hasRemoteReadSince(daemonProjectId: ProjectId): boolean {
        return this.#remoteSinceByProject.has(daemonProjectId);
    }

    /** Hydrates a remote `SyncedNewChatDraft` and keeps open draft header fields (`folderId`/`workspace`/`engine`) in sync. */
    applyRemoteNewChatDraft(draft: SyncedNewChatDraft, stampedDaemonId: string | undefined, daemonId: string): boolean {
        const applied = this.newChatDrafts.applyRemoteDraft(draft, stampedDaemonId, daemonId);
        if (applied && this.draft && this.draftId === draft.id) {
            this.#syncOpenDraftHeader(draft.id);
        }
        return applied;
    }

    /** Reconciles `ProjectSnapshot.newChatDrafts` for one daemon project and refreshes the active draft header if updated. */
    reconcileRemoteNewChatDrafts(
        daemonId: string,
        daemonProjectId: ProjectId,
        remoteDrafts: readonly SyncedNewChatDraft[]
    ): void {
        const openIdBefore = this.draft ? this.draftId : null;
        this.newChatDrafts.reconcileRemoteSnapshot(daemonId, daemonProjectId, remoteDrafts);
        if (openIdBefore && !this.newChatDrafts.get(openIdBefore)) {
            this.settleOnDraft(this.draftFolderId, this.draftWorkspace, this.draftDaemonId, {
                automaticWorkspace: this.draftWorkspaceAutomatic,
            });
            return;
        }
        if (this.draft && this.draftId) this.#syncOpenDraftHeader(this.draftId);
    }

    /** Applies a remote `newChatDraft.deleted` event and replaces the open draft ID if the active draft was deleted. */
    applyRemoteNewChatDraftDelete(draftId: string, daemonId?: string, daemonProjectId?: ProjectId): boolean {
        const deleted = this.newChatDrafts.applyRemoteDelete(draftId, daemonId, daemonProjectId);
        if (deleted && this.draft && this.draftId === draftId) {
            this.settleOnDraft(this.draftFolderId, this.draftWorkspace, this.draftDaemonId, {
                automaticWorkspace: this.draftWorkspaceAutomatic,
            });
        }
        return deleted;
    }

    #syncOpenDraftHeader(draftId: string): void {
        const saved = this.newChatDrafts.get(draftId);
        if (!saved) return;
        if (this.draftFolderId !== saved.folderId) {
            this.draftFolderId = saved.folderId;
            this.draftWorkspaceRow = null;
        }
        if (JSON.stringify(this.draftWorkspace) !== JSON.stringify(saved.workspace)) {
            this.draftWorkspace = saved.workspace;
            this.draftWorkspaceAutomatic = false;
            this.draftWorkspaceRow = null;
        }
        this.draftEngine = saved.engine ?? null;
    }

    dispose(): void {
        this.newChatDrafts.dispose();
    }

    hasMigratedReadState(daemonProjectId: ProjectId): boolean {
        return this.#migratedReadProjects.has(daemonProjectId);
    }

    markReadStateMigrated(daemonProjectId: ProjectId): void {
        this.#migratedReadProjects.add(daemonProjectId);
    }

    notePendingReadPush(targetKey: string, generationId: string): void {
        this.#pendingReadPushes.set(targetKey, generationId);
    }

    clearPendingReadPush(targetKey: string, generationId: string, synced = true, keepPendingGuard = false): void {
        if (!keepPendingGuard && this.#pendingReadPushes.get(targetKey) === generationId) {
            this.#pendingReadPushes.delete(targetKey);
        }
        if (!synced && this.#syncedGenerations.get(targetKey) === generationId) {
            this.#syncedGenerations.delete(targetKey);
        }
    }

    /** Applies synced per-actor read state from a daemon snapshot or `chatRead.upserted` event. */
    applyRemoteReadState(daemonProjectId: ProjectId, readState: ChatReadState): void {
        if (typeof readState.since === 'number' && Number.isFinite(readState.since)) {
            this.#remoteSinceByProject.set(daemonProjectId, readState.since);
            if (daemonProjectId === this.projectId || this.#remoteSinceByProject.size === 1) {
                this.#chatCompletionsSince.set(readState.since);
            }
        }
        for (const [targetKey, generationId] of Object.entries(readState.seen)) {
            const pending = this.#pendingReadPushes.get(targetKey);
            if (pending !== undefined && pending !== generationId) continue;
            if (pending === generationId) this.#pendingReadPushes.delete(targetKey);
            this.#syncedGenerations.set(targetKey, generationId);
            this.#seenGenerations.set(targetKey, generationId);
            if (this.#arrivedGenerations.get(targetKey) === generationId) {
                this.#arrivedGenerations.delete(targetKey);
            }
        }
    }

    /**
     * Hydrates remote daemon read state for one daemon project and computes any one-time migration or unsynced
     * seen-generation merge to push back to the daemon. Remote/Web clients never seed or lower `since` from browser
     * `localStorage`; local Desktop clients migrate their prior `since` + `seen` history once.
     */
    reconcileRemoteReadState(
        daemonProjectId: ProjectId,
        remote: ChatReadState | undefined,
        chats: readonly Pick<ActivityChat, 'id' | 'completion' | 'intermediateReply'>[],
        {
            isLocal,
            includeReplies = false,
            now = Date.now(),
        }: { isLocal: boolean; includeReplies?: boolean; now?: number }
    ): ChatReadUpdate | undefined {
        const alreadyMigrated = this.#migratedReadProjects.has(daemonProjectId);
        const remoteSeen = remote?.seen ?? {};
        const seenToPush: Record<string, string> = {};
        const localBaseline = Math.max(0, Math.trunc(this.#initialLocalSince));

        let seedSince: number | undefined;
        let since: number | undefined;

        if (isLocal) {
            if (remote?.since === undefined) {
                seedSince = localBaseline;
            } else if (!alreadyMigrated && this.#hadStoredCompletions && localBaseline < remote.since) {
                since = localBaseline;
            }
        } else if (remote?.since === undefined) {
            seedSince = Math.max(0, Math.trunc(now));
        }

        const effectiveSince = since ?? remote?.since ?? seedSince;

        for (const chat of chats) {
            const completion = chat.completion;
            if (completion) {
                const remoteGen = remoteSeen[chat.id];
                const localGen = this.#seenGenerations.get(chat.id);
                if (remoteGen !== completion.id) {
                    if (localGen === completion.id) {
                        seenToPush[chat.id] = completion.id;
                    } else if (!alreadyMigrated && isLocal) {
                        const seenRunAt = this.#seenChatCompletions.get(completion.runId);
                        const finishedAt = completion.legacyFinishedAt ?? completion.at;
                        if (seenRunAt !== undefined && finishedAt <= seenRunAt && finishedAt > localBaseline) {
                            seenToPush[chat.id] = completion.id;
                        } else if (localGen !== undefined && remoteGen === undefined) {
                            seenToPush[chat.id] = localGen;
                        }
                    } else if (
                        !isLocal &&
                        remoteGen === undefined &&
                        localGen !== undefined &&
                        effectiveSince !== undefined &&
                        (completion.legacyFinishedAt ?? completion.at) <= effectiveSince
                    ) {
                        this.#seenGenerations.delete(chat.id);
                        if (this.#arrivedGenerations.get(chat.id) === completion.id) {
                            this.#arrivedGenerations.delete(chat.id);
                        }
                    }
                }
            }

            const reply = chat.intermediateReply;
            if (reply) {
                const replyKey = `reply:${chat.id}`;
                const remoteReplyGen = remoteSeen[replyKey];
                const localReplyGen = this.#seenGenerations.get(replyKey);
                if (remoteReplyGen !== reply.id) {
                    if (includeReplies && localReplyGen === reply.id) {
                        seenToPush[replyKey] = reply.id;
                    } else if (
                        !alreadyMigrated &&
                        isLocal &&
                        includeReplies &&
                        localReplyGen !== undefined &&
                        remoteReplyGen === undefined
                    ) {
                        seenToPush[replyKey] = localReplyGen;
                    } else if (
                        !isLocal &&
                        remoteReplyGen === undefined &&
                        localReplyGen !== undefined &&
                        localReplyGen !== reply.id &&
                        effectiveSince !== undefined &&
                        reply.at <= effectiveSince
                    ) {
                        this.#seenGenerations.delete(replyKey);
                        if (this.#arrivedGenerations.get(replyKey) === reply.id) {
                            this.#arrivedGenerations.delete(replyKey);
                        }
                    }
                }
            }
        }

        for (const [targetKey, generationId] of Object.entries(seenToPush)) {
            this.notePendingReadPush(targetKey, generationId);
        }

        this.applyRemoteReadState(daemonProjectId, {
            ...(effectiveSince !== undefined && { since: effectiveSince }),
            seen: remoteSeen,
        });

        const hasSeen = Object.keys(seenToPush).length > 0;
        if (seedSince === undefined && since === undefined && !hasSeen) {
            if (!alreadyMigrated && remote?.since !== undefined) {
                this.#migratedReadProjects.add(daemonProjectId);
            }
            return undefined;
        }

        return {
            ...(seedSince !== undefined && { seedSince }),
            ...(since !== undefined && { since }),
            ...(hasSeen && { seen: seenToPush }),
        };
    }

    hasUnreadChatCompletion(
        chat: {
            id: string;
            projectId?: ProjectId;
            completion?: { id: string; at: number; runId: string; legacyFinishedAt?: number };
        },
        run: Pick<Run, 'id' | 'status' | 'finishedAt'> | undefined,
        supported: boolean
    ): boolean {
        if (!supported) return this.hasUnreadCompletion(run);
        const completion = chat.completion;
        if (!completion) return false;
        const seen = this.#seenGenerations.get(chat.id);
        if (seen === completion.id) return false;
        if (this.#arrivedGenerations.get(chat.id) === completion.id) return true;
        if (seen !== undefined) return true;
        const finishedAt = completion.legacyFinishedAt ?? completion.at;
        const baseline =
            (chat.projectId !== undefined ? this.#remoteSinceByProject.get(chat.projectId) : undefined) ??
            this.#chatCompletionsSince.get();
        return finishedAt > Math.max(baseline, this.#seenChatCompletions.get(completion.runId) ?? 0);
    }

    /** Compare a snapshot against the last generation observed on this device, even across restarts. */
    observeChatCompletion(chat: { id: string; completion?: { id: string; legacyFinishedAt?: number } }): void {
        const id = chat.completion?.id ?? '';
        const previous = this.#knownGenerations.get(chat.id);
        if (previous !== undefined && id && previous !== id && chat.completion?.legacyFinishedAt === undefined) {
            this.noteChatCompletion(chat.id, id);
        }
        this.#knownGenerations.set(chat.id, id);
    }

    /** Keep the snapshot baseline current when a new turn clears an earlier generation. */
    clearKnownChatCompletion(chatId: string): void {
        this.#knownGenerations.set(chatId, '');
    }

    /** A generation received on the feed is new regardless of the daemon's clock. */
    noteChatCompletion(chatId: string, generationId: string): void {
        this.#knownGenerations.set(chatId, generationId);
        if (this.#seenGenerations.get(chatId) !== generationId) this.#arrivedGenerations.set(chatId, generationId);
    }

    /** System notification reads do not alter waiting or unread activity. */
    hasSeenSystemNotification(targetKey: string, generationId: string): boolean {
        return (
            this.#seenGenerations.get(targetKey) === generationId ||
            this.#syncedGenerations.get(targetKey) === generationId
        );
    }

    markChatCompletionSeen(
        chat: {
            id: string;
            projectId?: ProjectId;
            completion?: { id: string; at: number; runId: string; legacyFinishedAt?: number };
        },
        run: Pick<Run, 'id' | 'status' | 'finishedAt' | 'awaitingUser' | 'attentionSeq'> | undefined,
        supported: boolean,
        options?: { sync?: boolean }
    ): void {
        if (!supported) {
            if (run) this.markCompletionSeen(run);
            return;
        }
        if (chat.completion) {
            const alreadySynced = this.#syncedGenerations.get(chat.id) === chat.completion.id;
            this.#seenGenerations.set(chat.id, chat.completion.id);
            this.#arrivedGenerations.delete(chat.id);
            if (options?.sync !== false && !alreadySynced) {
                this.#syncedGenerations.set(chat.id, chat.completion.id);
                this.#onMarkChatRead?.({
                    uiProjectId: this.projectId,
                    projectId: chat.projectId,
                    targetKey: chat.id,
                    generationId: chat.completion.id,
                });
            }
        }
        // These marks suppress system pushes only. Waiting badges, attention and sounds keep their existing state.
        const question = run && questionReadId(run);
        const questionKey = `question:${chat.id}`;
        if (question && options?.sync !== false && this.#syncedGenerations.get(questionKey) !== question) {
            this.#syncedGenerations.set(questionKey, question);
            this.#onMarkChatRead?.({
                uiProjectId: this.projectId,
                projectId: chat.projectId,
                targetKey: questionKey,
                generationId: question,
            });
        }
        // Read by the daemon alone, for pushes: a failed chat has no unread mark here.
        const failure = run && failureReadId(run);
        const targetKey = `failure:${chat.id}`;
        if (failure && options?.sync !== false && this.#syncedGenerations.get(targetKey) !== failure) {
            this.#syncedGenerations.set(targetKey, failure);
            this.#onMarkChatRead?.({
                uiProjectId: this.projectId,
                projectId: chat.projectId,
                targetKey,
                generationId: failure,
            });
        }
    }

    hasUnreadCompletion(run: Pick<Run, 'id' | 'status' | 'finishedAt'> | undefined): boolean {
        return (
            run?.status === 'succeeded' &&
            run.finishedAt !== undefined &&
            run.finishedAt > (this.#seenChatCompletions.get(run.id) ?? this.#chatCompletionsSince.get())
        );
    }

    markCompletionSeen(run: Pick<Run, 'id' | 'status' | 'finishedAt'>): void {
        if (run.finishedAt !== undefined && this.hasUnreadCompletion(run)) {
            this.#seenChatCompletions.set(run.id, run.finishedAt);
        }
    }

    /** The place the window shows, as a value that can be kept and shown again with `show`. */
    get view(): ProjectView {
        return {
            deviceIdsVersion: 1,
            chatId: this.chatId,
            runId: this.runId,
            draft: this.draft,
            checkout: this.checkout,
            draftId: this.draftId,
            ...(this.draftDaemonId !== null && { draftDaemonId: this.draftDaemonId }),
            draftFolderId: this.draftFolderId,
            draftWorkspace: this.draftWorkspace,
            draftEngine: this.draftEngine,
            ...(this.automations && { automations: this.automations }),
        };
    }

    /** Shows a place kept from `view`, as one change. */
    show(view: ProjectView): void {
        const { chatId, runId, draft, checkout, draftId, draftDaemonId, draftFolderId, draftWorkspace, draftEngine } =
            migrateDeviceView(view, this.#computerId);
        this.navigationVersion++;
        this.#clearSidePanelPlace();
        const changed =
            chatId !== this.chatId ||
            runId !== this.runId ||
            draft !== this.draft ||
            (checkout ?? null) !== this.checkout ||
            (view.automations ?? null) !== this.automations;

        this.chatId = chatId;
        this.runId = runId;
        this.draft = draft;
        this.checkout = checkout ?? null;
        const saved = draftId ? this.newChatDrafts.get(draftId) : undefined;
        this.draftId = saved?.id ?? null;
        this.draft = draft && !!saved;
        if (saved && !saved.daemonId && draftDaemonId)
            this.newChatDrafts.updatePlace(
                saved.id,
                saved.folderId,
                saved.workspace,
                draftDaemonId,
                saved.automaticWorkspace
            );
        this.draftDaemonId = saved ? (saved.daemonId ?? draftDaemonId ?? null) : (draftDaemonId ?? null);
        this.draftFolderId = saved ? saved.folderId : draftFolderId;
        this.draftWorkspace = saved ? saved.workspace : draftWorkspace;
        this.draftWorkspaceAutomatic = Boolean(saved?.automaticWorkspace && saved.workspace?.mode === 'new');
        this.draftEngine = saved ? (saved.engine ?? null) : draftEngine;
        // The row was the answer for the choice that was on show; the page asks again for the one it is given.
        this.draftWorkspaceRow = null;
        this.#window.renameSavedDevices(this);
        if (changed) this.showChat();
        this.automations = view.automations ?? null;
    }

    /** Opens the Automations section, or another page of it, over the chat. `null` goes back to the chat. */
    openAutomations(place: AutomationsPlace | null): void {
        this.navigationVersion++;
        this.showChat();
        this.automations = place;
    }

    /** Opens a chat beside an automation to change it there: the one that did so before, or a new one that starts with `doc`. */
    openAutomationChat(automationId: string, doc: ComposerDoc, hasChat: (chatId: ChatId) => boolean): void {
        const known = this.#automationChats.get(automationId);
        if (known && 'draftId' in known && this.newChatDrafts.get(known.draftId)) this.openDraftId(known.draftId);
        else if (known && 'chatId' in known && hasChat(known.chatId)) this.openChat(known.chatId);
        else {
            this.openNewDraftWithDoc(doc);
            if (this.draftId) this.#automationChats.set(automationId, { draftId: this.draftId });
        }
        this.automations = { page: 'automation', automationId, withChat: true };
    }

    /** The chat a new-chat page has made takes the place of the page, also beside an automation. */
    openMadeChat(chatId: ChatId): void {
        const beside = this.automations?.page === 'automation' && this.automations.withChat ? this.automations : null;
        this.openChat(chatId);
        if (!beside) return;
        this.#automationChats.set(beside.automationId, { chatId });
        this.automations = beside;
    }

    /** Shows the chat; `null` leaves none selected. */
    openChat(chatId: ChatId | null): void {
        this.#setChatOrCheckout(chatId, null);
        this.showChat();
    }

    /**
     * Moves the selection to another chat when the open one goes away (for instance, when it or its sub-agent is archived).
     * Nobody asked to bring that chat forward, so what is on screen (a phone's list of chats, a panel over the chat) stays.
     */
    settleOnChat(chatId: ChatId | null): void {
        this.#setChatOrCheckout(chatId, null);
    }

    openCheckout(checkout: CheckoutSelection): void {
        this.#setChatOrCheckout(null, checkout);
        this.showChat();
    }

    #setChatOrCheckout(chatId: ChatId | null, checkout: CheckoutSelection | null): void {
        this.navigationVersion++;
        this.checkout = checkout;
        this.#clearSidePanelPlace();
        this.chatId = chatId;
        this.runId = null;
        this.draft = false;
        this.draftId = null;
        this.draftDaemonId = null;
        this.draftFolderId = null;
        this.draftWorkspace = null;
        this.draftWorkspaceAutomatic = false;
        this.draftWorkspaceRow = null;
        this.draftEngine = null;
    }

    /**
     * Shows the new-chat row: a chat that is only made when its first message is sent. `attach` are files for
     * its message box (a hand-off brings the old conversation this way): the page picks them up with `takePendingFiles`. `folderId` is the folder
     * of the project the chat is made for, `null` for the main folder, and `workspace` where it works in that folder (a hand-off from a chat in a worktree keeps working in it),
     * `null` for the folder's own checkout. `engine` is the agent the chat starts on (a hand-off to another agent names one), `null` for the one the project and the last pick say.
     */
    openDraft(
        attach: readonly File[] = [],
        folderId: FolderId | null = null,
        workspace: ChatWorkspaceChoice | null = null,
        engine: string | null = null,
        daemonId: string | null = this.#defaultDaemonId() ?? null,
        options?: { automaticWorkspace?: boolean }
    ): void {
        const draft = this.newChatDrafts.createOrOpen(
            folderId,
            workspace,
            daemonId ?? undefined,
            options?.automaticWorkspace === true
        );
        this.#setDraft(draft.id, folderId, workspace, engine, attach, daemonId, Boolean(draft.automaticWorkspace));
        this.showChat();
    }

    /**
     * Puts a new-chat draft in the chat's place when there is nothing else to have there: a Space that is shown for the first time, or an open draft that was removed elsewhere.
     * Nobody asked for the chat, so what is on screen (a phone's list of chats, a panel over the chat) stays.
     */
    settleOnDraft(
        folderId: FolderId | null,
        workspace: ChatWorkspaceChoice | null,
        daemonId: string | null = this.#defaultDaemonId() ?? null,
        options?: { automaticWorkspace?: boolean }
    ): void {
        const draft = this.newChatDrafts.createOrOpen(
            folderId,
            workspace,
            daemonId ?? undefined,
            options?.automaticWorkspace === true
        );
        this.#setDraft(draft.id, folderId, workspace, null, [], daemonId, Boolean(draft.automaticWorkspace));
    }

    /**
     * Shows the new-chat row of a task's Start: a draft for a chat that is made for the task and starts on nothing until the person sends its first message. The draft that is
     * open for the task already is shown as it was left; otherwise a new one starts with `doc` and `workspace` (where the chat works: a new worktree, say).
     */
    openTaskDraft(
        taskId: string,
        doc: ComposerDoc,
        workspace: ChatWorkspaceChoice | null,
        daemonId: string | null = this.#defaultDaemonId() ?? null
    ): void {
        this.openDraftId(this.newChatDrafts.forTask(taskId, doc, workspace, daemonId).id);
    }

    openNewDraftWithDoc(
        doc: ComposerDoc,
        folderId: FolderId | null = null,
        workspace: ChatWorkspaceChoice | null = null,
        daemonId: string | null = this.#defaultDaemonId() ?? null
    ): void {
        const draft = this.newChatDrafts.createWithDoc(folderId, workspace, doc, daemonId ?? undefined);
        this.openDraftId(draft.id);
    }

    openDraftId(id: string): void {
        const item = this.newChatDrafts.get(id);
        if (!item) return;
        this.#setDraft(
            id,
            item.folderId,
            item.workspace,
            null,
            [],
            item.daemonId ?? null,
            Boolean(item.automaticWorkspace)
        );
        this.showChat();
    }

    #setDraft(
        id: string,
        folderId: FolderId | null,
        workspace: ChatWorkspaceChoice | null,
        engine: string | null,
        attach: readonly File[],
        daemonId: string | null = null,
        automaticWorkspace = false
    ): void {
        this.navigationVersion++;
        this.checkout = null;
        this.#clearSidePanelPlace();
        this.runId = null;
        this.draft = true;
        this.draftId = id;
        this.draftDaemonId = daemonId;
        if (engine) this.newChatDrafts.updateEngine(id, engine);
        this.draftFolderId = folderId;
        this.draftWorkspace = workspace;
        this.draftWorkspaceAutomatic = automaticWorkspace && workspace?.mode === 'new';
        this.draftWorkspaceRow = null;
        this.draftEngine = engine ?? this.newChatDrafts.get(id)?.engine ?? null;

        if (attach.length > 0) this.pendingByDraft.set(id, [...this.pendingFiles, ...attach]);
    }

    /** Marks an automatic `New worktree` choice confirmed once the repository supports it, so a later repo failure will not silently degrade to main. */
    confirmAutomaticDraftWorkspace(): void {
        this.draftWorkspaceAutomatic = false;
        if (this.draftId) this.newChatDrafts.clearAutomaticWorkspace(this.draftId);
    }

    /** Changes the daemon owning the current new-chat draft, resetting folder and applying the default fallback workspace because paths differ across machines. */
    setDraftDaemon(daemonId: string | null, workspace?: ChatWorkspaceChoice | null): void {
        if (daemonId === this.draftDaemonId || this.draftPlaceLocked() || this.draftHasAnnotations) return;
        if (!this.draft) {
            if (this.chatId !== null || this.runId !== null) return;
            this.draftDaemonId = daemonId;
            return;
        }
        const nextWorkspace = workspace === undefined ? fallbackNewChatWorkspace() : workspace;
        const automatic = workspace === undefined && nextWorkspace?.mode === 'new';
        this.sidePanelPlaceVersion++;
        this.#clearSidePanelPlace();
        this.draftFolderId = null;
        this.draftWorkspace = nextWorkspace;
        this.draftWorkspaceAutomatic = automatic;
        this.draftWorkspaceRow = null;
        this.draftDaemonId = daemonId;
        if (this.draftId) this.newChatDrafts.updatePlace(this.draftId, null, nextWorkspace, daemonId, automatic);
    }

    get draftHasAnnotations(): boolean {
        return Boolean(this.draftId && hasAnnotationDraftContent(this.newChatDrafts.get(this.draftId)));
    }

    /**
     * Changes the folder the new-chat page is for, `null` for the main folder. Only with that page open: the folder is no part of any other place. Another folder is another
     * repository, so what was chosen for the first (its base branch, its worktree) resets to the default fallback workspace.
     */
    setDraftFolder(folderId: FolderId | null, workspace?: ChatWorkspaceChoice | null): void {
        if (!this.draft || this.draftPlaceLocked()) return;

        if (folderId !== this.draftFolderId) {
            const nextWorkspace = workspace === undefined ? fallbackNewChatWorkspace() : workspace;
            const automatic = workspace === undefined && nextWorkspace?.mode === 'new';
            this.sidePanelPlaceVersion++;
            this.#clearSidePanelPlace();
            this.draftWorkspace = nextWorkspace;
            this.draftWorkspaceAutomatic = automatic;
            this.draftWorkspaceRow = null;
        }

        this.draftFolderId = folderId;
        if (this.draftId)
            this.newChatDrafts.updatePlace(
                this.draftId,
                folderId,
                this.draftWorkspace,
                undefined,
                this.draftWorkspaceAutomatic
            );
    }

    /** Changes where the new chat works in its folder, `null` for the folder's own checkout. Only with the new-chat page open. */
    setDraftWorkspace(choice: ChatWorkspaceChoice | null): void {
        if (!this.draft || this.draftPlaceLocked()) return;
        if (JSON.stringify(choice) !== JSON.stringify(this.draftWorkspace)) {
            this.sidePanelPlaceVersion++;
            this.#clearSidePanelPlace();
        }

        // The row answers for one worktree: it stays only while the choice is that same worktree again.
        const same =
            choice?.mode === 'existing' &&
            this.draftWorkspace?.mode === 'existing' &&
            choice.path === this.draftWorkspace.path;

        if (!same) this.draftWorkspaceRow = null;

        this.draftWorkspace = choice;
        this.draftWorkspaceAutomatic = false;
        if (this.draftId) this.newChatDrafts.updatePlace(this.draftId, this.draftFolderId, choice);
    }

    private draftPlaceLocked(): boolean {
        if (!this.draftId) return false;
        const draft = this.newChatDrafts.get(this.draftId);
        return Boolean(
            pendingDraftSend(draft) ||
                draft?.createdChat ||
                draft?.deleting ||
                isDraftSending(`@new-chat:${this.projectId}:${this.draftId}`)
        );
    }

    /** Keeps the daemon's row of the worktree the new-chat page chose (`draftWorkspaceRow`), or drops it with `null`. Only with the new-chat page open. */
    setDraftWorkspaceRow(row: ChatWorkspace | null): void {
        if (!this.draft) return;

        this.draftWorkspaceRow = row;
    }

    /** The files `openDraft` was given, handed over once: the next call finds none. */
    takePendingFiles(): readonly File[] {
        const files = this.pendingFiles;

        if (this.draftId) this.pendingByDraft.delete(this.draftId);

        return files;
    }

    /**
     * Opens a task over the current scope. External links leave the archive; clicks within Tasks keep it.
     * A newly created task may reveal its creation scope before its event arrives.
     */
    openTask(
        taskId: TaskId | null,
        { reveal = true, madeIn }: { reveal?: boolean; madeIn?: TaskId | null } = {}
    ): void {
        this.taskId = taskId;

        if (taskId !== null) this.openSidePanelTab('tasks');

        // An archived task is shown from the archive, so opening one keeps the archive view.
        const held = taskId === null ? undefined : this.#tasks?.()?.get(taskId);
        if (held && reveal && held.archivedAt === undefined) this.tasksArchive = false;
        if (taskId !== null && madeIn !== undefined) this.#reveal(taskId, madeIn);
    }

    /** Puts the screen where the task shows: its scope, and its folds. Nothing changes without the project's tasks, or for a task they do not hold. */
    #reveal(taskId: TaskId, madeIn: TaskId | null | undefined): void {
        const tasks = this.#tasks?.();

        if (!tasks) return;

        const scope = this.resolveTasksScope(tasks);
        const view = scope === null ? this.tasksView : this.taskPageView;
        const reveal = revealTask(tasks, scope, taskId, { oneLevel: view === 'board' && !this.tasksSubtasks, madeIn });

        if (!reveal) return;

        // A task of the board, opened from elsewhere, is not in the archive: the screen goes where it shows.
        this.tasksArchive = false;
        this.tasksScope = reveal.scope;
        this.expandTasks(reveal.unfold);
    }

    /** Shows the run, below its chat; a root run is its chat. */
    openRun(runId: RunId | null): void {
        this.navigationVersion++;
        this.checkout = null;
        this.#clearSidePanelPlace();
        this.runId = runId;
        this.draft = false;
        this.draftId = null;
        this.draftDaemonId = null;
        this.draftFolderId = null;
        this.draftWorkspace = null;
        this.draftWorkspaceAutomatic = false;
        this.draftWorkspaceRow = null;
        this.draftEngine = null;
        this.showChat();
    }

    /** Opens or folds the threads of a chat in the list. */
    toggleChatExpanded(chatId: ChatId): void {
        this.expandedChats = this.expandedChats.includes(chatId)
            ? this.expandedChats.filter(id => id !== chatId)
            : [...this.expandedChats, chatId];
    }

    /** Opens the threads of these chats, for a chat below them that was opened from elsewhere. Nothing changes when all are open already. */
    expandChats(chatIds: readonly ChatId[]): void {
        const closed = chatIds.filter(id => !this.expandedChats.includes(id));

        if (closed.length > 0) this.expandedChats = [...this.expandedChats, ...closed];
    }

    setGroupByFolder(group: boolean): void {
        this.groupByFolder = group;
    }

    setGroupByWorktree(group: boolean): void {
        this.groupByWorktree = group;
    }

    setChatListLayout(layout: 'simple' | 'folder' | 'worktree'): void {
        this.groupByFolder = layout !== 'simple';
        this.groupByWorktree = layout === 'worktree';
    }

    setWorktreeOrder(order: readonly string[]): void {
        if (sameStringList(this.worktreeOrder, order)) return;
        this.worktreeOrder = order;
        this.#notifyUiOrderChanged();
    }

    markWorktreesMoved(keys: readonly string[]): void {
        const next = [...new Set([...this.worktreeMoves, ...keys])];
        if (sameStringList(this.worktreeMoves, next)) return;
        this.worktreeMoves = next;
        this.#notifyUiOrderChanged();
    }

    placeNewWorktree(folderId: FolderId, keys: readonly string[], createdAt: number, chatId: ChatId): void {
        const unique = [...new Set(keys)];
        const order = [...this.worktreeOrder];
        const existing = order.findIndex(key => unique.includes(key));
        const preserve = unique.some(key => this.worktreeMoves.includes(key) || this.worktreeCreations[key]);
        if (existing >= 0 && preserve) {
            order.splice(existing + 1, 0, ...unique.filter(key => !order.includes(key)));
        } else {
            for (const key of unique) {
                const index = order.indexOf(key);
                if (index >= 0) order.splice(index, 1);
            }
            const prefix = `@worktree:${encodeURIComponent(folderId)}:`;
            let insertAt = 0;
            order.forEach((key, index) => {
                const prior = this.worktreeCreations[key];
                if (
                    key.startsWith(prefix) &&
                    prior &&
                    (prior.time > createdAt || (prior.time === createdAt && prior.chatId > chatId))
                )
                    insertAt = index + 1;
            });
            order.splice(insertAt, 0, ...unique);
        }
        const nextCreations = {
            ...this.worktreeCreations,
            ...Object.fromEntries(unique.map(key => [key, { time: createdAt, chatId }])),
        };
        const nextMoves = this.worktreeMoves.filter(key => !unique.includes(key));
        const changed =
            !sameStringList(this.worktreeOrder, order) ||
            !sameStringList(this.worktreeMoves, nextMoves) ||
            !sameWorktreeCreations(this.worktreeCreations, nextCreations);
        this.worktreeCreations = nextCreations;
        this.worktreeMoves = nextMoves;
        this.worktreeOrder = order;
        if (changed) this.#notifyUiOrderChanged();
    }

    toggleWorktreeCollapsed(key: string): void {
        this.collapsedWorktrees = this.collapsedWorktrees.includes(key)
            ? this.collapsedWorktrees.filter(id => id !== key)
            : [...this.collapsedWorktrees, key];
    }

    expandWorktree(key: string): void {
        if (this.collapsedWorktrees.includes(key))
            this.collapsedWorktrees = this.collapsedWorktrees.filter(id => id !== key);
    }

    setChatOrder(order: readonly ChatId[], visibleChatId?: ChatId): void {
        const changed = !sameStringList(this.chatOrder, order);
        if (changed) this.chatOrder = order;
        // The first listed chat can be on screen without a remembered selection.
        if (!this.draft && !this.checkout && visibleChatId !== undefined) this.chatId = visibleChatId;
        if (changed) this.#notifyUiOrderChanged();
    }

    /** Returns the sanitized synced order payload (`worktreeOrder`, `worktreeCreations`, `worktreeMoves`, `chatOrder`). */
    uiOrderInput(): ProjectUiOrderInput {
        return sanitizeProjectUiOrderInput({
            worktreeOrder: this.worktreeOrder,
            worktreeCreations: this.worktreeCreations,
            worktreeMoves: this.worktreeMoves,
            chatOrder: this.chatOrder,
        });
    }

    /** Last synced or applied daemon UI-order revision for `daemonKey`. */
    uiOrderRevision(daemonKey: string): number {
        return this.#uiOrderRevisions.get(daemonKey) ?? 0;
    }

    /** Records a confirmed daemon UI-order revision from a local push response to suppress its echo event. */
    recordSyncedUiOrderRevision(daemonKey: string, revision: number): void {
        const current = this.#uiOrderRevisions.get(daemonKey) ?? 0;
        if (revision > current) this.#uiOrderRevisions.set(daemonKey, revision);
    }

    /**
     * Hydrates `worktreeOrder`, `worktreeCreations`, `worktreeMoves`, and `chatOrder` from a daemon snapshot or
     * `projectOrder.upserted` event without triggering an outbound push or modifying per-device layout/collapse state.
     */
    applyRemoteUiOrder(daemonKey: string, uiOrder: ProjectUiOrder, preserve?: UiOrderPreserveScope): boolean {
        const currentRevision = this.#uiOrderRevisions.get(daemonKey) ?? 0;
        if (uiOrder.revision <= currentRevision) return false;
        this.#uiOrderRevisions.set(daemonKey, uiOrder.revision);

        const remote = sanitizeProjectUiOrderInput(uiOrder);
        let next: ProjectUiOrderInput = remote;

        if (preserve) {
            const belongsToPreservedWorktree = (key: string) => isWorktreeKeyInScope(key, preserve);
            const remoteWorktrees = new Set(remote.worktreeOrder);
            const remoteMoves = new Set(remote.worktreeMoves);
            const remoteChats = new Set(remote.chatOrder);
            const preservedCreations: Record<string, { time: number; chatId: ChatId }> = {};
            for (const [key, entry] of Object.entries(this.worktreeCreations)) {
                if (!Object.hasOwn(remote.worktreeCreations, key) && belongsToPreservedWorktree(key)) {
                    preservedCreations[key] = entry;
                }
            }
            next = sanitizeProjectUiOrderInput({
                worktreeOrder: [
                    ...remote.worktreeOrder,
                    ...this.worktreeOrder.filter(key => !remoteWorktrees.has(key) && belongsToPreservedWorktree(key)),
                ],
                worktreeCreations: { ...preservedCreations, ...remote.worktreeCreations },
                worktreeMoves: [
                    ...remote.worktreeMoves,
                    ...this.worktreeMoves.filter(key => !remoteMoves.has(key) && belongsToPreservedWorktree(key)),
                ],
                chatOrder: [
                    ...remote.chatOrder,
                    ...this.chatOrder.filter(id => !remoteChats.has(id) && preserve.chatIds.has(id)),
                ],
            });
        }

        this.#applyingRemoteOrder = true;
        try {
            if (!sameStringList(this.worktreeOrder, next.worktreeOrder)) this.worktreeOrder = next.worktreeOrder;
            if (!sameWorktreeCreations(this.worktreeCreations, next.worktreeCreations))
                this.worktreeCreations = next.worktreeCreations;
            if (!sameStringList(this.worktreeMoves, next.worktreeMoves)) this.worktreeMoves = next.worktreeMoves;
            if (!sameStringList(this.chatOrder, next.chatOrder)) this.chatOrder = next.chatOrder;
        } finally {
            this.#applyingRemoteOrder = false;
        }
        return true;
    }

    #notifyUiOrderChanged(): void {
        if (!this.#applyingRemoteOrder) this.#onUiOrderChange?.(this.projectId);
    }

    /** Folds the group of a folder in the list, or opens it again. */
    toggleFolderCollapsed(folderId: FolderId): void {
        this.collapsedFolders = this.collapsedFolders.includes(folderId)
            ? this.collapsedFolders.filter(id => id !== folderId)
            : [...this.collapsedFolders, folderId];
    }

    /** Opens the group of a folder, for a chat in it that was opened from elsewhere. Nothing changes when it is open already. */
    expandFolder(folderId: FolderId): void {
        if (this.collapsedFolders.includes(folderId))
            this.collapsedFolders = this.collapsedFolders.filter(id => id !== folderId);
    }

    /** Folds a device section in the multi-device sidebar, or opens it again. */
    toggleDeviceCollapsed(daemonId: string): void {
        this.collapsedDevices = this.collapsedDevices.includes(daemonId)
            ? this.collapsedDevices.filter(id => id !== daemonId)
            : [...this.collapsedDevices, daemonId];
    }

    /** Opens a device section when a chat or draft inside it becomes active. */
    expandDevice(daemonId: string): void {
        if (this.collapsedDevices.includes(daemonId))
            this.collapsedDevices = this.collapsedDevices.filter(id => id !== daemonId);
    }

    /** Whether a chat's running-agents strip is folded. Other chats do not share its choice. */
    agentsFolded(chatId: ChatId): boolean {
        return this.#agentsFoldedByChat.get(chatId) ?? this.#agentsFoldedByDefault;
    }

    /** Folds the rows of this chat's running-agents strip under its line, or shows them again. */
    toggleAgentsFolded(chatId: ChatId): void {
        const folded = !this.agentsFolded(chatId);

        if (folded === this.#agentsFoldedByDefault) this.#agentsFoldedByChat.delete(chatId);
        else this.#agentsFoldedByChat.set(chatId, folded);
    }

    /** Replaces a bound new-chat draft's ID with a fresh UUID while keeping its content and open selection. */
    rekeyNewChatDraft(draftId: string) {
        return this.newChatDrafts.rekey(draftId);
    }

    #handleDraftRekeyed(oldId: string, newId: string): void {
        if (this.draftId === oldId) {
            this.draftId = newId;
        }
        const pending = this.pendingByDraft.get(oldId);
        if (pending) {
            this.pendingByDraft.delete(oldId);
            this.pendingByDraft.set(newId, pending);
        }
        const fromKey = `draft:${oldId}`;
        const toKey = `draft:${newId}`;
        const saved = this.#chatPanels.get(fromKey);
        if (saved) {
            this.#chatPanels.delete(fromKey);
            if (!this.#chatPanels.has(toKey)) {
                this.#setBoundedPanel(
                    this.#chatPanels,
                    toKey,
                    { open: saved.open, tab: saved.tab, expandedTabs: { ...saved.expandedTabs } },
                    SIDE_PANEL_CHATS_LIMIT
                );
            }
        }
    }

    /** Moves a draft's remembered per-chat side panel state onto the real chat once its first message starts it. */
    promoteDraftSidePanel(draftId: string, chatId: ChatId): void {
        const fromKey = `draft:${draftId}`;
        const toKey = `chat:${chatId}`;
        const saved = this.#chatPanels.get(fromKey);
        if (!saved) return;
        this.#chatPanels.delete(fromKey);
        if (!this.#chatPanels.has(toKey)) {
            this.#setBoundedPanel(
                this.#chatPanels,
                toKey,
                { open: saved.open, tab: saved.tab, expandedTabs: { ...saved.expandedTabs } },
                SIDE_PANEL_CHATS_LIMIT
            );
        }
    }

    #defaultPanelState(): SidePanelState {
        return {
            open: this.#initialPanelOpen ?? false,
            tab: this.#initialPanelTab ?? 'files',
            expandedTabs: {},
        };
    }

    #activePanel(): SidePanelState {
        if (this.#window.compact) return this.#window.compactPanel;

        switch (this.#panelMemoryMode()) {
            case 'global':
                return this.#globalPanel;
            case 'space':
                return this.#spacePanel;
            case 'place': {
                const key = this.#placeKey();
                return key ? (this.#placePanels.get(key) ?? this.#defaultPanelState()) : this.#spacePanel;
            }
            case 'chat': {
                const key = this.#chatKey();
                return key ? (this.#chatPanels.get(key) ?? this.#defaultPanelState()) : this.#spacePanel;
            }
        }
    }

    #updateActivePanel(update: (panel: SidePanelState) => void): void {
        if (this.#window.compact) {
            update(this.#window.compactPanel);
            return;
        }

        switch (this.#panelMemoryMode()) {
            case 'global':
                update(this.#globalPanel);
                return;
            case 'space':
                update(this.#spacePanel);
                return;
            case 'place': {
                const key = this.#placeKey();
                if (!key) update(this.#spacePanel);
                else this.#mutateBoundedPanel(this.#placePanels, key, SIDE_PANEL_PLACES_LIMIT, update);
                return;
            }
            case 'chat': {
                const key = this.#chatKey();
                if (!key) update(this.#spacePanel);
                else this.#mutateBoundedPanel(this.#chatPanels, key, SIDE_PANEL_CHATS_LIMIT, update);
                return;
            }
        }
    }

    #setBoundedPanel(
        map: ObservableMap<string, SidePanelState>,
        key: string,
        state: SidePanelState,
        limit: number
    ): void {
        map.delete(key);
        map.set(key, observable(state));
        this.#trimPanelMap(map, limit);
    }

    #mutateBoundedPanel(
        map: ObservableMap<string, SidePanelState>,
        key: string,
        limit: number,
        update: (panel: SidePanelState) => void
    ): void {
        let entry = map.get(key);
        if (!entry) {
            entry = observable(this.#defaultPanelState());
            map.set(key, entry);
        } else {
            let lastKey: string | undefined;
            for (const candidate of map.keys()) lastKey = candidate;
            if (lastKey !== key) {
                map.delete(key);
                map.set(key, entry);
            }
        }
        update(entry);
        this.#trimPanelMap(map, limit);
    }

    #trimPanelMap(map: ObservableMap<string, SidePanelState>, limit: number): void {
        while (map.size > limit) {
            const oldest = map.keys().next().value;
            if (oldest === undefined) break;
            map.delete(oldest);
        }
    }

    /** Opens the side panel at the right of the window, or shuts it. */
    toggleSidePanel(): void {
        this.sidePanelOpen = !this.sidePanelOpen;
    }

    /** Makes the open side panel take the place of the chat, or gives the place back. */
    toggleSidePanelExpanded(): void {
        if (this.sidePanelTab !== 'info') this.sidePanelExpanded = !this.sidePanelExpanded;
    }

    /**
     * Sets the panel to one of the three sizes the corner button's menu offers: hidden, beside the chat (`half`), or in the chat's place (`wide`). Hiding keeps the choice of
     * the expanded size, so the panel comes back in it by the keys. Each tab keeps its own size choice.
     */
    setSidePanelSize(size: SidePanelSize): void {
        this.sidePanelOpen = size !== 'hide';

        if (size !== 'hide' && this.sidePanelTab !== 'info' && !this.sidePanelTabIsFull)
            this.sidePanelExpanded = size === 'wide';
    }

    /**
     * A content-heavy tab covers the chat where the window is too narrow for half width.
     * In a wider window the project's own choice is back.
     */
    get sidePanelTabIsFull(): boolean {
        return this.sidePanelNoHalf !== null;
    }

    /** Why the tab the panel shows cannot be beside the chat, or `null` when it can: the window is too narrow for its content beside the chat. */
    get sidePanelNoHalf(): NoHalfReason | null {
        if (FULL_TABS.includes(this.sidePanelTab)) return 'tab';

        return TREE_TABS.includes(this.sidePanelTab) && !this.#window.windowFitsHalf ? 'window' : null;
    }

    /** The tab the panel shows is a list beside a view (Files, Docs, Changes), which needs more room than the other tabs do while it is beside the chat. */
    get sidePanelTabHasTree(): boolean {
        return TREE_TABS.includes(this.sidePanelTab);
    }

    /** The panel is, or comes back, in the place of the chat. Info can sit beside the chat on a wide phone. */
    get sidePanelIsFull(): boolean {
        if (this.#window.compact) return this.sidePanelTab !== 'info' || !this.#window.mobileInfoBesideChat;

        return this.sidePanelTab !== 'info' && (this.sidePanelExpanded || this.sidePanelTabIsFull);
    }

    /** The panel is drawn in the place of the chat: it is open, and full. */
    get sidePanelCoversChat(): boolean {
        return this.sidePanelOpen && this.sidePanelIsFull;
    }

    /**
     * The chat is wanted on screen: a panel that covers it is shut, and the choice of the expanded size stays as the person made it, so the panel comes back in it. A panel
     * beside the chat, or a shut one, is left as it is. Every way of choosing a chat does this; so does a press on the row of the chat that is open already, which the list
     * does not report as a selection.
     */
    showChat(): void {
        this.#window.setChatListOpen(false);
        this.automations = null;
        if (this.sidePanelCoversChat) this.sidePanelOpen = false;
    }

    /** Shuts the side panel; nothing when it is shut. */
    closeSidePanel(): void {
        this.beginSidePanelNavigation();
        this.sidePanelOpen = false;
    }

    beginSidePanelNavigation(): number {
        return ++this.sidePanelPlaceVersion;
    }

    /** Selects a place for Files, Docs and Terminal without changing the open chat. */
    setBrowserPage(page: { url: string; title: string } | null): void {
        this.browserPage = page;
    }

    setSidePanelPlace(place: Place | null, daemonId?: string): void {
        const next = place && daemonId ? { ...place, daemonId } : place;

        if (this.#window.compact) this.compactPanelPlace = next;
        else this.widePanelPlace = next;
    }

    /** The window went to another chat or place, which the panel follows at either width. */
    #clearSidePanelPlace(): void {
        this.widePanelPlace = null;
        this.compactPanelPlace = null;
    }

    /** Shows a tab of the side panel. A tab that was remembered and is not there any more (Browser, while the built-in browser is off) gives Info. */
    showSidePanelTab(tab: SidePanelTab): void {
        this.beginSidePanelNavigation();
        this.sidePanelTab = this.#window.hasPanelTab(tab) ? tab : 'info';
    }

    /** Opens the side panel on a tab, whether it is shut or shows another tab: what a click on the tab's item in the rail does, and the key of the tab. It never shuts the panel. */
    openSidePanelTab(tab: SidePanelTab): void {
        if (!this.#window.hasPanelTab(tab)) return;

        this.beginSidePanelNavigation();
        this.#window.setChatListOpen(false);
        // The section stands over the panel, so the tab would open unseen.
        this.automations = null;
        this.sidePanelOpen = true;
        this.sidePanelTab = tab;
    }

    /** Opens the side panel on a tab, or shuts the panel when it already shows that tab: one key to get a tool and to get rid of it (the terminal's). */
    toggleSidePanelTab(tab: SidePanelTab): void {
        if (!this.#window.hasPanelTab(tab)) return;

        this.beginSidePanelNavigation();
        if (!this.automations && this.sidePanelOpen && this.sidePanelTab === tab) {
            this.sidePanelOpen = false;
        } else {
            this.automations = null;
            this.sidePanelOpen = true;
            this.sidePanelTab = tab;
        }
    }

    setTasksView(view: TasksView): void {
        this.tasksView = view;
    }

    /**
     * Shows the insides of a task on the Tasks screen, or the project's roots with `null`. The panel stays open; the task detail and archive close in the same navigation step.
     */
    setTasksScope(scope: TaskId | null): void {
        this.tasksScope = scope;
        this.taskId = null;
        this.tasksArchive = false;
    }

    /**
     * The scope the screen shows, given the tasks the project holds: the remembered one while that task is on the board, the roots when it is gone, deleted
     * or archived. Nothing is written, so the remembered scope comes back with a task that is restored, and no history entry is made by the screen finding it gone.
     */
    resolveTasksScope(tasks: ReadonlyMap<TaskId, Pick<Task, 'archivedAt'>>): TaskId | null {
        const task = this.tasksScope === null ? undefined : tasks.get(this.tasksScope);

        return task && task.archivedAt === undefined ? this.tasksScope : null;
    }

    /** Shows the project's archive in place of the scope, or the scope again. */
    setTasksArchive(show: boolean): void {
        this.tasksArchive = show;
        this.taskId = null;
    }

    /** Shows the sub-tasks of the scope flattened onto the board, or only the tasks directly inside it. */
    setTasksSubtasks(show: boolean): void {
        this.tasksSubtasks = show;
    }

    /** Sets the view a task's own scope is drawn in. */
    setTaskPageView(view: TasksView): void {
        this.taskPageView = view;
    }

    /** Folds the insides of a task in the tree list, or opens them again. */
    toggleTaskCollapsed(taskId: TaskId): void {
        this.tasksCollapsed = this.tasksCollapsed.includes(taskId)
            ? this.tasksCollapsed.filter(id => id !== taskId)
            : [...this.tasksCollapsed, taskId].slice(-COLLAPSED_TASKS_LIMIT);
    }

    /** The comment the person started on the task and has not sent, `''` when there is none. */
    commentDraft(taskId: TaskId): string {
        return this.#commentDrafts.get(taskId) ?? '';
    }

    /**
     * Keeps the unsent text of a task's composer, so it is in the composer again when the task's panel opens again. Text with nothing in it (a comment that was sent, or a
     * draft the person emptied) forgets the draft, and past `COMMENT_DRAFTS_LIMIT` the draft written longest ago goes.
     */
    setCommentDraft(taskId: TaskId, text: string): void {
        this.#commentDrafts.delete(taskId);

        if (text.trim() === '') return;

        this.#commentDrafts.set(taskId, text);

        for (const oldest of this.#commentDrafts.keys()) {
            if (this.#commentDrafts.size <= COMMENT_DRAFTS_LIMIT) break;

            this.#commentDrafts.delete(oldest);
        }
    }

    /** A task this window made got its id from the backend: what is remembered of it goes on under that one. */
    /** Clears an open selection (chat, run, checkout, draft, or side panel place) that belonged to a device that is gone. */
    clearDaemonSelection(
        matchesDaemon: (daemonId: string) => boolean,
        ownsSelection: (chatId: ChatId | null, runId: RunId | null) => boolean
    ): void {
        if (this.checkout) {
            if (this.checkout.daemonId && matchesDaemon(this.checkout.daemonId)) {
                this.openChat(null);
                return;
            }
            if (ownsSelection(this.chatId, this.runId)) {
                this.chatId = null;
                this.runId = null;
            }
        } else if (this.draft) {
            if (this.draftDaemonId && matchesDaemon(this.draftDaemonId)) {
                this.openChat(null);
                return;
            }
            if (ownsSelection(this.chatId, this.runId)) {
                this.chatId = null;
                this.runId = null;
            }
        } else {
            if (this.draftDaemonId && matchesDaemon(this.draftDaemonId)) this.draftDaemonId = null;
            if (ownsSelection(this.chatId, this.runId)) {
                this.openChat(null);
                return;
            }
        }
        let panelCleared = false;
        if (this.widePanelPlace?.daemonId && matchesDaemon(this.widePanelPlace.daemonId)) {
            this.widePanelPlace = null;
            panelCleared = true;
        }
        if (this.compactPanelPlace?.daemonId && matchesDaemon(this.compactPanelPlace.daemonId)) {
            this.compactPanelPlace = null;
            panelCleared = true;
        }
        if (panelCleared) this.sidePanelPlaceVersion++;
    }

    /** Two IDs were one device: what is open on it stays open. */
    renameDevice(from: string, to: string): void {
        if (this.draftDaemonId === from) this.draftDaemonId = to;
        if (this.checkout?.daemonId === from) this.checkout = { ...this.checkout, daemonId: to };
        if (this.widePanelPlace?.daemonId === from) this.widePanelPlace = { ...this.widePanelPlace, daemonId: to };
        if (this.compactPanelPlace?.daemonId === from)
            this.compactPanelPlace = { ...this.compactPanelPlace, daemonId: to };
        this.newChatDrafts.renameDevice(from, to);
    }

    renameTask(from: TaskId, to: TaskId): void {
        if (this.taskId === from) this.taskId = to;
        if (this.tasksScope === from) this.tasksScope = to;
        if (this.tasksCollapsed.includes(from))
            this.tasksCollapsed = this.tasksCollapsed.map(id => (id === from ? to : id));

        const draft = this.#commentDrafts.get(from);

        if (draft !== undefined) {
            this.#commentDrafts.delete(from);
            this.#commentDrafts.set(to, draft);
        }
    }

    /** Opens the insides of these tasks, for a task below them that was opened from elsewhere. Nothing changes when all are open already. */
    expandTasks(taskIds: readonly TaskId[]): void {
        const opened = new Set(taskIds);

        if (this.tasksCollapsed.some(id => opened.has(id)))
            this.tasksCollapsed = this.tasksCollapsed.filter(id => !opened.has(id));
    }

    /** Folds the insides of these tasks in the tree list. Nothing changes when all are folded already. */
    collapseTasks(taskIds: readonly TaskId[]): void {
        const folded = new Set(this.tasksCollapsed);
        const added = taskIds.filter(id => !folded.has(id));

        if (added.length > 0) this.tasksCollapsed = [...this.tasksCollapsed, ...added].slice(-COLLAPSED_TASKS_LIMIT);
    }

    /** Lets go of the folds of tasks the project no longer holds (deleted ones, archived ones), so what is kept stays as small as the folds that matter. */
    forgetCollapsedTasks(tasks: ReadonlyMap<TaskId, unknown>): void {
        if (this.tasksCollapsed.some(id => !tasks.has(id)))
            this.tasksCollapsed = this.tasksCollapsed.filter(id => tasks.has(id));
    }
}

/** Window state: one `ProjectUi` per project, and the global Settings window that opens over the window. */
export class UiStore {
    settingsOpen = false;
    settingsPage: SettingsPage = 'appearance';
    /**
     * On a phone Settings shows its list of pages or one page. This says it is on a page: opening Settings on a page goes to that page, and opening it with none goes to the
     * list. Where the list and the page are side by side nothing reads it.
     */
    settingsPageShown = false;
    /** Daemon targeted by machine-scoped Settings pages (`local` or `enrolled:<connectionId>:<machineId>`). */
    settingsDaemonId: string = LOCAL_DAEMON_ID;
    /** The project whose own page is open inside Settings > Projects; `null` shows the list of projects. */
    settingsProjectId: ProjectId | null = null;
    settingsProjectLabel: string | null = null;
    /** Organization id or short ID whose detail pane is open in Settings. Null shows the list. */
    settingsOrganizationId: string | null = null;
    /** Cloud Space ID requested from a deep link to Settings > Spaces. */
    settingsOrganizationSpaceId: string | null = null;
    /** Sub-pane open inside Settings > Account (e.g. `'sessions'`). */
    settingsAccountSection: 'sessions' | null = null;
    settingsWorktreeTarget?: { projectId: ProjectId; folderId?: FolderId };
    settingsJumpRequest: { pageId: SettingsPage; targetId: string; token: number } | null = null;
    readonly worktreeNames: WorktreeNames;
    readonly #projects = new Map<ProjectId, ProjectUi>();
    readonly #renamedDevices = new Map<string, string>();
    #settingsJumpSeq = 0;
    readonly #globalPanel: SidePanelState;
    /** The window is wide enough for the side panel with a tree (Files, Docs, Changes) beside the chat, and for Info to stand there by itself (`isInfoPinned`), which the shell reads from the window's width. Wide enough until it says it is not. */
    windowFitsHalf = true;
    /** The mobile shell supplies navigation. It follows the screen (`shell/AppShell.tsx`). */
    compact = isCompactScreen();
    /** A phone (`COMPACT_SCREEN_QUERY`: under 768px, or a short touch screen). Wider touch tablets use `MobileShell` without being phones. */
    phone = isCompactScreen();
    mobileInfoBesideChat = false;
    readonly compactPanel: SidePanelState;
    /** On a phone: the list of chats is on show, over whatever of the project was. */
    chatListOpen = false;

    /** `tasksOf` gives the tasks a project holds, which `ProjectUi.openTask` needs to reveal a task: the root store hands them over, a test of the window state alone has none. */
    constructor(
        private readonly storage?: KeyValueStorage,
        private readonly initial?: InitialProjectUi,
        private readonly tasksOf?: (projectId: ProjectId) => RevealTasks | undefined,
        /** Whether the built-in browser is on: the root store hands over its setting, a test of the window state alone has the browser on. */
        private readonly browserEnabled: () => boolean = () => true,
        private readonly panelScope: PanelScopeResolvers = {},
        private readonly onMarkChatRead?: OnMarkChatRead,
        private readonly newChatDraftSync?: NewChatDraftSync,
        private readonly onUiOrderChange?: OnUiOrderChange
    ) {
        this.worktreeNames = new WorktreeNames(storage);
        this.#globalPanel = observable(
            normalizeSidePanelState(
                readStored(storage, GLOBAL_PANEL_KEY),
                initial?.sidePanelOpen ?? false,
                initial?.sidePanelTab ?? 'files'
            )
        );
        if (initial?.sidePanelOpen !== undefined) this.#globalPanel.open = initial.sidePanelOpen;
        if (initial?.sidePanelTab !== undefined) this.#globalPanel.tab = initial.sidePanelTab;
        this.compactPanel = {
            open: initial?.sidePanelOpen ?? false,
            tab: initial?.sidePanelTab ?? 'info',
            expandedTabs: {},
        };
        makeAutoObservable<
            UiStore,
            | 'storage'
            | 'initial'
            | 'tasksOf'
            | 'browserEnabled'
            | 'panelScope'
            | 'onMarkChatRead'
            | 'newChatDraftSync'
            | 'onUiOrderChange'
        >(this, {
            storage: false,
            initial: false,
            tasksOf: false,
            browserEnabled: false,
            panelScope: false,
            onMarkChatRead: false,
            newChatDraftSync: false,
            onUiOrderChange: false,
            worktreeNames: false,
        });
        reaction(
            (): StoredSidePanelState => ({
                open: this.#globalPanel.open,
                tab: this.#globalPanel.tab,
                expandedTabs: { ...this.#globalPanel.expandedTabs },
            }),
            value => writeStored(storage, GLOBAL_PANEL_KEY, value)
        );
    }

    forProject(projectId: ProjectId): ProjectUi {
        let ui = this.#projects.get(projectId);

        if (!ui) {
            ui = new ProjectUi(
                projectId,
                this.storage,
                this.initial,
                () => this.tasksOf?.(projectId),
                this,
                this.#globalPanel,
                this.panelScope,
                this.onMarkChatRead,
                this.newChatDraftSync,
                this.onUiOrderChange
            );
            this.#projects.set(projectId, ui);
            this.renameSavedDevices(ui);
        }

        return ui;
    }

    renameDevice(from: string, to: string): void {
        this.#renamedDevices.set(from, to);
        for (const ui of this.#projects.values()) ui.renameDevice(from, to);
    }

    /** Clears open chat, checkout, draft, and side-panel selections targeting devices that are no longer available. */
    clearDaemonSelections(
        matchesDaemon: (daemonId: string) => boolean,
        ownsSelection: (chatId: ChatId | null, runId: RunId | null) => boolean
    ): void {
        for (const ui of this.#projects.values()) ui.clearDaemonSelection(matchesDaemon, ownsSelection);
    }

    /** Gives devices the IDs they have now in a window state that was saved before `renameDevice`. */
    renameSavedDevices(ui: ProjectUi): void {
        for (const [from, to] of this.#renamedDevices) ui.renameDevice(from, to);
    }

    renameTask(from: TaskId, to: TaskId): void {
        for (const ui of this.#projects.values()) ui.renameTask(from, to);
    }

    /** Shows a place of the project, as back and forward do. Settings is a window over a place, not one: going to a place shuts it. */
    restore(ui: ProjectUi, view: ProjectView): void {
        ui.show(view);
        this.settingsOpen = false;
    }

    /** Tells whether the window is wide enough for the side panel with a tree beside the chat; the panels of Files, Docs and Changes are in the chat's place while it is not. */
    setWindowFitsHalf(fits: boolean): void {
        this.windowFitsHalf = fits;
    }

    setCompact(compact: boolean, phone = compact): void {
        this.compact = compact;
        this.phone = compact && phone;
        if (!compact) {
            this.mobileInfoBesideChat = false;
            this.chatListOpen = false;
        }
    }

    setMobileInfoBesideChat(fits: boolean): void {
        this.mobileInfoBesideChat = fits;
    }

    setChatListOpen(open: boolean): void {
        this.chatListOpen = open;
    }

    /** Whether the window has a tool at all: Browser needs the built-in browser turned on and a screen wider than a phone, and Ask has no place beside the chat in the mobile shell. Whatever offers a tool asks this first. */
    hasPanelTab(tab: SidePanelTab): boolean {
        if (this.compact && tab === 'sideChats') return false;
        if (this.phone && tab === 'browser') return false;

        return tab !== 'browser' || this.browserEnabled();
    }

    /** Shuts the Settings window, which shows the page that is under it again. */
    closeSettings(): void {
        this.settingsOpen = false;
        this.settingsJumpRequest = null;
    }

    /** Opens Settings, on `page` when given and else on the page last shown. */
    openSettings(page?: SettingsPage, targetId?: string): void {
        if (!this.settingsOpen || page === 'organization') this.settingsOrganizationId = null;
        this.settingsOpen = true;
        this.settingsPageShown = page !== undefined;

        if (page) this.settingsPage = page;
        if (page && targetId) {
            this.settingsJumpRequest = { pageId: page, targetId, token: ++this.#settingsJumpSeq };
        }
    }

    /** Opens Settings > Organization (or Spaces when a Space deep link is targeted) for a specific Organization. */
    openOrganizationSettings(
        organizationId: string | null = null,
        page: 'organization' | 'projects' = 'organization',
        spaceId: string | null = null
    ): void {
        this.settingsOpen = true;
        this.settingsPageShown = true;
        this.settingsPage = page;
        this.settingsOrganizationId = page === 'organization' ? organizationId : null;
        this.settingsOrganizationSpaceId = spaceId;
        if (spaceId === null) {
            this.settingsProjectId = null;
            this.settingsProjectLabel = null;
        }
    }

    /** Goes to the page of Settings, or back to the list of pages, where only one of them is on show. */
    setSettingsPageShown(shown: boolean): void {
        this.settingsPageShown = shown;
    }

    setSettingsOrganization(organizationId: string | null): void {
        this.settingsOrganizationId = organizationId;
    }

    setSettingsOrganizationSpace(spaceId: string | null): void {
        this.settingsOrganizationSpaceId = spaceId;
    }

    setSettingsAccountSection(section: 'sessions' | null): void {
        this.settingsAccountSection = section;
    }

    /** Opens Settings > Projects, on the page of `projectId` or, without one, on the list. */
    openProjectSettings(projectId: ProjectId | null = null, label: string | null = null): void {
        this.settingsOpen = true;
        this.settingsPageShown = true;
        this.settingsPage = 'projects';
        this.settingsProjectId = projectId;
        this.settingsProjectLabel = label;
    }

    openWorktreeSettings(projectId: ProjectId, folderId?: FolderId): void {
        this.setSettingsWorktreeTarget(projectId, folderId);
        this.openSettings('worktrees');
    }

    /** Opens Settings > Cloud & Devices and jumps to a specific device section or card when provided. */
    openDeviceSettings(targetId?: string): void {
        this.openSettings('machines');
        this.settingsJumpRequest = targetId ? { pageId: 'machines', targetId, token: ++this.#settingsJumpSeq } : null;
    }

    clearSettingsJumpRequest(token: number): void {
        if (this.settingsJumpRequest?.token === token) this.settingsJumpRequest = null;
    }

    setSettingsWorktreeTarget(projectId: ProjectId, folderId?: FolderId): void {
        this.settingsWorktreeTarget = { projectId, folderId };
    }

    /** Selects the daemon managed in Settings > Providers, Source Control, Skills, and MCPs. */
    setSettingsDaemonId(daemonId: string): void {
        this.settingsDaemonId = daemonId;
    }

    /** Shows the page of a project over Settings > Projects, or the list again with `null`: the Settings window's stack of nested pages, which the window asks to change. */
    setSettingsProject(projectId: ProjectId | null, label: string | null = null): void {
        this.settingsProjectId = projectId;
        this.settingsProjectLabel = projectId ? label : null;
    }

    /** Another page of Settings always starts from its top: Projects shows its list again. */
    showSettingsPage(page: SettingsPage): void {
        this.settingsPage = page;
        this.settingsPageShown = true;
        this.settingsProjectId = null;
        this.settingsProjectLabel = null;
        this.settingsOrganizationId = null;
        this.settingsOrganizationSpaceId = null;
    }

    /** The project was removed: its window state goes with it, kept or not. */
    forgetProject(projectId: ProjectId): void {
        this.#projects.get(projectId)?.dispose();
        this.#projects.delete(projectId);

        if (this.settingsProjectId === projectId) {
            this.settingsProjectId = null;
            this.settingsProjectLabel = null;
        }
        if (this.settingsWorktreeTarget?.projectId === projectId) this.settingsWorktreeTarget = undefined;

        removeStored(this.storage, uiKey(projectId));
        removeStored(this.storage, completionsKey(projectId));
        TaskComposerDraft.forget(projectId, this.storage);
    }

    /** Clears active timers across all project UI instances. */
    dispose(): void {
        for (const ui of this.#projects.values()) ui.dispose();
    }
}
