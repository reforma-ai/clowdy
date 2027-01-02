import { compareStructural, makeAutoObservable, observableShallow, reaction, when } from 'mobx';

import { ancestorRuns, chatOfRun, resolveSelection, visibleChats } from '../features/agents/agentTree';
import { samePath } from '../features/agents/workspaceChoice';

import type { ChatId, FolderId, Project, ProjectId, TaskId, WorkspaceId } from '@clowdy/protocol';
import type { CheckoutSelection } from '../features/sidePanel/currentPlace';
import type { ProjectState } from './ProjectState';
import type { ProjectView, SidePanelTab, UiStore } from './UiStore';

/** The oldest entries fall off past this many. */
export const HISTORY_LIMIT = 100;

/**
 * Everything the window shows, as one history entry: the selected project and its place (section and the chat or run open in it). Settings is a window over a
 * place, not a place, so it is not part of it. Tasks contributes its scope, archive and open task while visible; other side panel tabs and display options do not. On a phone a
 * tool takes the whole screen, so there every one of them is a place.
 */
interface NavSnapshot extends ProjectView {
    projectId: ProjectId;
    tasks: { scope: TaskId | null; archive: boolean; taskId: TaskId | null } | null;
    /** On a phone, the tool on show. */
    tool: SidePanelTab | null;
}

/** The place without what is open in the tools. */
const withoutTools = ({ tasks: _tasks, tool: _tool, ...place }: NavSnapshot) => place;

/** A chat or new-chat draft that Ctrl+Tab can switch back to. */
type RecentChatTarget = { kind: 'chat'; id: ChatId } | { kind: 'draft'; id: string };

const sameRecentTarget = (a: RecentChatTarget, b: RecentChatTarget): boolean => a.kind === b.kind && a.id === b.id;

/** Whether the project's tasks are in: a Space's from its backend, a local project's with its snapshot. */
const tasksLoaded = (state: ProjectState) => (state.source ? state.source.loaded : state.status === 'ready');

/** What the history needs of the root store. */
interface NavHost {
    readonly projects: readonly Project[];
    readonly allNavigationProjects?: readonly Project[];
    readonly selectedProjectId: ProjectId | null;
    readonly ui: UiStore;
    selectProject: (projectId: ProjectId) => void;
    /** A project's state once it was selected; the history looks into projects that are not showing. */
    projectState: (projectId: ProjectId) => ProjectState | undefined;
    activePlaceBinding: (projectId: ProjectId, place: ProjectView) => { state?: ProjectState } | undefined;
}

/**
 * Back and forward through what the window showed, in memory only.
 *
 * One reaction watches the navigation state, so every action that changes what the window shows is an entry without its call site knowing:
 * a new one drops the entries ahead of the current one. Going back or forward applies the entry and moves the position, in one action. When the reaction
 * then looks, the state equals the current entry and records nothing, so applying needs no flag of its own. That holds as long as nothing else changes
 * the state in response: a screen that picks another selection when it mounts would make a new entry and drop the way forward.
 * Recording starts at the first selected project, so loading the app does not leave a pile of entries.
 */
export class NavHistory {
    private entries: NavSnapshot[] = [];
    /** The entry the window is on; `-1` before recording starts. */
    private index = -1;
    /** The entries are told for a phone's screen. */
    private compact = false;
    private recentChats = new Map<ProjectId, RecentChatTarget[]>();
    #disposers: Array<() => void> = [];

    constructor(private readonly host: NavHost) {
        makeAutoObservable<NavHistory, 'host' | 'entries'>(this, { host: false, entries: observableShallow });
        this.#disposers.push(
            when(
                () => host.selectedProjectId !== null,
                () => this.#start()
            )
        );
    }

    get canGoBack(): boolean {
        return this.#find(-1) !== undefined;
    }

    get canGoForward(): boolean {
        return this.#find(1) !== undefined;
    }

    /** How many times `back` can be called until there is nowhere to go. */
    get backSteps(): number {
        let steps = 0;

        for (let at = this.#find(-1); at !== undefined; at = this.#find(-1, undefined, at)) steps++;

        return steps;
    }

    back(): void {
        this.#go(-1);
    }

    forward(): void {
        this.#go(1);
    }

    /** Removes a deleted worktree's overview from both directions of history. */
    forgetWorktree(
        projectId: ProjectId,
        daemonId: string | null,
        folderId: FolderId,
        path: string,
        workspaceId?: WorkspaceId
    ): void {
        const matches = (checkout: CheckoutSelection | null | undefined) => {
            const workspace = checkout?.workspace;
            return (
                checkout?.daemonId === daemonId &&
                workspace?.folderId === folderId &&
                (workspaceId === undefined ? samePath(workspace.path, path) : workspace.id === workspaceId)
            );
        };
        const ui = this.host.ui.forProject(projectId);
        if (matches(ui.checkout)) {
            ui.openChat(null);
            // Keep later destinations when the removed overview is the current history entry.
            if (this.host.selectedProjectId === projectId && matches(this.entries[this.index]?.checkout)) {
                const current = this.#observe();
                if (current) this.entries[this.index] = current;
            }
        }
        const index = this.index;
        this.entries = this.entries.filter((entry, at) => {
            if (entry.projectId !== projectId || !matches(entry.checkout)) return true;
            if (at <= index) this.index--;
            return false;
        });
    }

    /** Returns to the last available place in this project after its current draft is closed. */
    backInProject(): boolean {
        const projectId = this.host.selectedProjectId;
        if (!projectId) return false;
        const target = this.#find(-1, projectId);
        if (target === undefined) return false;
        this.#goTo(target);
        return true;
    }

    get canSwitchChat(): boolean {
        return this.#previousChat() !== undefined;
    }

    switchChat(): void {
        const previous = this.#previousChat();
        const projectId = this.host.selectedProjectId;

        if (!previous || !projectId) return;

        const ui = this.host.ui.forProject(projectId);
        if (previous.kind === 'draft') ui.openDraftId(previous.id);
        else ui.openChat(previous.id);
    }

    /** Cursor movement replaces the current task without creating a navigation step. */
    followTask(taskId: TaskId): void {
        const projectId = this.host.selectedProjectId;
        if (!projectId) return;
        this.host.ui.forProject(projectId).openTask(taskId, { reveal: false });
        const snapshot = this.#observe();
        if (snapshot) this.entries[this.index] = snapshot;
    }

    /** A task this window made got its id from the backend. */
    renameTask(from: TaskId, to: TaskId): void {
        const renamed = (id: TaskId | null) => (id === from ? to : id);

        this.entries = this.entries.map(entry =>
            entry.tasks && (entry.tasks.scope === from || entry.tasks.taskId === from)
                ? {
                      ...entry,
                      tasks: {
                          ...entry.tasks,
                          scope: renamed(entry.tasks.scope),
                          taskId: renamed(entry.tasks.taskId),
                      },
                  }
                : entry
        );
    }

    dispose(): void {
        this.#disposers.forEach(dispose => dispose());
        this.#disposers = [];
    }

    #start(): void {
        const first = this.#observe();

        this.compact = this.host.ui.compact;
        if (first) this.#push(first);

        this.#disposers.push(
            reaction(
                () => this.host.ui.compact,
                () => this.#retell()
            ),
            reaction(
                () => this.#observe(),
                snapshot => snapshot && this.#record(snapshot),
                { equals: compareStructural }
            ),
            reaction(
                () => this.#visibleChat(),
                visible => visible && this.#rememberChat(visible.projectId, visible.target),
                { equals: compareStructural, fireImmediately: true }
            )
        );
    }

    #observe(): NavSnapshot | undefined {
        const { selectedProjectId, ui } = this.host;

        if (selectedProjectId === null) return undefined;

        const projectUi = ui.forProject(selectedProjectId);
        const state = this.host.projectState(selectedProjectId);
        return {
            projectId: selectedProjectId,
            ...projectUi.view,
            tool: ui.compact && projectUi.sidePanelOpen ? projectUi.sidePanelTab : null,
            tasks:
                projectUi.sidePanelOpen && projectUi.sidePanelTab === 'tasks'
                    ? {
                          // Until the project's tasks are in, the stored scope: resolved against an empty board it would read as the roots.
                          scope:
                              state && tasksLoaded(state)
                                  ? projectUi.resolveTasksScope(state.tasks)
                                  : projectUi.tasksScope,
                          archive: projectUi.tasksArchive && state?.source?.supports('archive') !== false,
                          taskId: projectUi.taskId,
                      }
                    : null,
        };
    }

    /**
     * The window became a phone's or stopped being one. Only a phone has the tool in its places, so every entry is told again the way the window sees it now, and the ones that
     * differed only by a tool are one.
     */
    #retell(): void {
        const { compact } = this.host.ui;
        if (compact === this.compact) return;

        this.compact = compact;
        const now = this.#observe();
        const entries: NavSnapshot[] = [];
        let index = -1;

        this.entries.forEach((entry, at) => {
            const told =
                at === this.index && now ? now : { ...entry, tool: compact && entry.tasks ? ('tasks' as const) : null };

            if (!compareStructural(entries.at(-1), told)) entries.push(told);
            if (at === this.index) index = entries.length - 1;
        });
        this.entries = entries;
        this.index = index;
    }

    #record(snapshot: NavSnapshot): void {
        this.#retell();
        const current = this.entries[this.index];

        // Going back or forward just made this the current entry.
        if (current && compareStructural(current, snapshot)) return;

        // The archive of a Space that cannot archive is not a place: leaving it replaces the entry, as long as nothing else of the place changed.
        if (
            current?.tasks?.archive &&
            snapshot.tasks &&
            !snapshot.tasks.archive &&
            compareStructural({ ...current, tasks: { ...current.tasks, archive: false } }, snapshot) &&
            this.host.projectState(snapshot.projectId)?.source?.supports('archive') === false
        ) {
            this.entries[this.index] = snapshot;
            return;
        }

        if (current && this.compact && this.#isClosing(current, snapshot)) {
            const opened = this.#openedFrom(snapshot);

            if (opened === undefined) this.entries[this.index] = snapshot;
            else this.index = opened;
            return;
        }
        this.entries.splice(this.index + 1);
        this.#push(snapshot);
    }

    /** On a phone, closing the open task or the tools is a way back and not a step: Back would open again what was just closed. */
    #isClosing(from: NavSnapshot, to: NavSnapshot): boolean {
        const closesTools = from.tool !== null && to.tool === null;
        const closesTask = Boolean(from.tasks?.taskId && to.tasks && to.tasks.taskId === null);

        return (
            (closesTools || (closesTask && compareStructural({ ...from.tasks, taskId: null }, to.tasks))) &&
            compareStructural(withoutTools(from), withoutTools(to))
        );
    }

    /** The entry the closed one was opened from: the same place, with only steps in its tools between them. */
    #openedFrom(snapshot: NavSnapshot): number | undefined {
        for (let at = this.index - 1; at >= 0; at--) {
            const entry = this.entries[at]!;

            if (compareStructural(entry, snapshot)) return at;
            if (!compareStructural(withoutTools(entry), withoutTools(snapshot))) return undefined;
        }

        return undefined;
    }

    #rememberChat(projectId: ProjectId, target: RecentChatTarget): void {
        const ui = this.host.ui.forProject(projectId);
        const recent = (this.recentChats.get(projectId) ?? []).filter(entry => {
            if (entry.kind !== 'draft') return true;
            const draft = ui.newChatDrafts.get(entry.id);
            return Boolean(draft && !draft.deleting);
        });

        if (!recent[0] || !sameRecentTarget(recent[0], target))
            this.recentChats.set(
                projectId,
                [target, ...recent.filter(entry => !sameRecentTarget(entry, target))].slice(0, 2)
            );
    }

    /** Match the chat or new-chat draft the screen actually shows, including its fallback when nothing is selected. */
    #visibleChat(): { projectId: ProjectId; target: RecentChatTarget } | undefined {
        const projectId = this.host.selectedProjectId;

        if (!projectId) return undefined;

        const state = this.host.projectState(projectId);
        if (state?.status !== 'ready') return undefined;

        const ui = this.host.ui.forProject(projectId);
        const list = visibleChats([...state.chats.values()], ui.chatOrder);
        const selection = resolveSelection(state.chats, list, state.runs, ui.chatId, ui.runId, ui.draft, !!ui.checkout);

        if (selection.draft) {
            const draft = ui.draftId ? ui.newChatDrafts.get(ui.draftId) : undefined;
            return draft && !draft.deleting ? { projectId, target: { kind: 'draft', id: draft.id } } : undefined;
        }

        return selection.chat && !selection.run
            ? { projectId, target: { kind: 'chat', id: selection.chat.id } }
            : undefined;
    }

    #previousChat(): RecentChatTarget | undefined {
        const projectId = this.host.selectedProjectId;

        if (!projectId) return undefined;

        const recent = this.recentChats.get(projectId) ?? [];
        if (recent.length < 2) return undefined;

        const state = this.host.projectState(projectId);
        const ui = this.host.ui.forProject(projectId);
        const current = this.#visibleChat()?.target;
        const target = recent.find(entry => !current || !sameRecentTarget(entry, current));
        if (!target) return undefined;

        if (target.kind === 'draft') {
            const draft = ui.newChatDrafts.get(target.id);
            return draft && !draft.deleting ? target : undefined;
        }

        const chat = state?.chats.get(target.id);
        return chat && chat.archivedAt === undefined ? target : undefined;
    }

    #push(snapshot: NavSnapshot): void {
        this.entries.push(snapshot);

        if (this.entries.length > HISTORY_LIMIT) this.entries.splice(0, this.entries.length - HISTORY_LIMIT);

        this.index = this.entries.length - 1;
    }

    /** The nearest entry in the direction that can still be shown, and that shows something else than the window does now (a button that does nothing is worse than none). */
    #find(direction: -1 | 1, projectId?: ProjectId, from = this.index): number | undefined {
        const current = this.entries[from];

        for (let at = from + direction; at >= 0 && at < this.entries.length; at += direction) {
            const entry = this.entries[at];

            if (
                (!projectId || entry.projectId === projectId) &&
                (projectId ? this.#availableInProject(entry) : this.#exists(entry)) &&
                !compareStructural(entry, current)
            )
                return at;
        }

        return undefined;
    }

    /** A closed draft returns only to a place still visible in the current project. */
    #availableInProject(entry: NavSnapshot): boolean {
        if (!(this.host.allNavigationProjects ?? this.host.projects).some(project => project.id === entry.projectId))
            return false;
        if (entry.draft)
            return Boolean(entry.draftId && this.host.ui.forProject(entry.projectId).newChatDrafts.get(entry.draftId));

        const state = this.#stateForPlace(entry);
        if (!this.#tasksExist(entry)) return false;
        if (state?.status !== 'ready') return false;
        if (entry.runId !== null) {
            const run = state.runs.get(entry.runId);
            const owner = run && chatOfRun(state.chats.values(), run);
            return Boolean(
                run &&
                    run.archivedAt === undefined &&
                    owner &&
                    owner.archivedAt === undefined &&
                    ancestorRuns(state.runs, run).every(parent => parent.archivedAt === undefined)
            );
        }
        if (entry.chatId === null) return true;
        const chat = state.chats.get(entry.chatId);
        return chat !== undefined && chat.archivedAt === undefined;
    }

    /** The chat or run can belong to a different project on the device that hosts it. */
    #stateForPlace(entry: NavSnapshot): ProjectState | undefined {
        if (entry.chatId !== null || entry.runId !== null) {
            const binding = this.host.activePlaceBinding(entry.projectId, entry);
            if (binding) return binding.state;
        }
        return this.host.projectState(entry.projectId);
    }

    /** Whether what the entry shows is still there: its project, and the chat or run it had open. */
    #tasksExist(entry: NavSnapshot): boolean {
        const state = this.host.projectState(entry.projectId);
        if (!entry.tasks || !state || !tasksLoaded(state)) return true;
        const { scope, taskId, archive } = entry.tasks;
        if (archive && state.source?.supports('archive') === false) return false;
        if (scope && (!state.tasks.has(scope) || state.tasks.get(scope)?.archivedAt !== undefined)) return false;
        return !taskId || archive || state.tasks.has(taskId) || state.archivedKnown.has(taskId);
    }

    #exists(entry: NavSnapshot): boolean {
        const { projectId, chatId, runId, draft, draftId } = entry;
        if (!this.#tasksExist(entry)) return false;
        if (!(this.host.allNavigationProjects ?? this.host.projects).some(project => project.id === projectId))
            return false;

        if (draft && draftId) return this.host.ui.forProject(projectId).newChatDrafts.get(draftId) !== undefined;

        const state = this.#stateForPlace(entry);

        // A project that has not delivered its snapshot yet cannot say what it holds.
        if (state?.status !== 'ready') return true;

        return runId !== null ? state.runs.has(runId) : chatId === null || state.chats.has(chatId);
    }

    #go(direction: -1 | 1): void {
        const target = this.#find(direction);

        if (target === undefined) return;

        this.#goTo(target);
    }

    #goTo(target: number): void {
        const entry = this.entries[target];
        const { host } = this;

        this.index = target;

        if (host.selectedProjectId !== entry.projectId) host.selectProject(entry.projectId);

        const ui = host.ui.forProject(entry.projectId);
        host.ui.restore(ui, entry);
        if (entry.tasks) {
            ui.openSidePanelTab('tasks');
            ui.tasksScope = entry.tasks.scope;
            ui.tasksArchive = entry.tasks.archive;
            ui.taskId = entry.tasks.taskId;
        } else if (entry.tool) ui.openSidePanelTab(entry.tool);
        else if (ui.sidePanelTab === 'tasks' || host.ui.compact) ui.closeSidePanel();

        // The task was over everything and went away: it is not open under the tools for the next time they are.
        if (host.ui.compact && !entry.tasks) ui.taskId = null;

        // A draft can change while another chat is open. Restoring its current values still lands on this entry.
        if (entry.draft) this.entries[target] = this.#observe() ?? entry;
    }
}
