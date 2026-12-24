import * as m from '@clowdy/i18n/messages';
import { errorMessage } from '@clowdy/lib';
import { makeAutoObservable, runInAction } from 'mobx';

import type { SearchResult } from '@clowdy/file-manager/provider';
import type { Chat, ChatId, Run, Task, TaskStatus } from '@clowdy/protocol';
import type { ServerRow } from '../servers/serversStore';

export type QuickSearchTab = 'all' | 'commands' | 'chats' | 'files' | 'docs' | 'text';

export const QUICK_SEARCH_TABS: ReadonlyArray<{ value: QuickSearchTab; label: string }> = [
    {
        value: 'all',
        get label() {
            return m.desktop_workspace_all();
        },
    },
    {
        value: 'commands',
        get label() {
            return m.desktop_workspace_commands();
        },
    },
    {
        value: 'chats',
        get label() {
            return m.desktop_workspace_chats();
        },
    },
    {
        value: 'docs',
        get label() {
            return m.desktop_workspace_docs();
        },
    },
    {
        value: 'files',
        get label() {
            return m.desktop_workspace_files();
        },
    },
    {
        value: 'text',
        get label() {
            return m.desktop_workspace_text();
        },
    },
];

/** A command, server, or link of the active place (`launch.json`). */
export interface FoundCommand {
    kind: 'command';
    id: string;
    row: ServerRow;
    /** Primary action triggered on Enter/click, or `undefined` when nothing can be started, opened, or inspected right now. */
    primaryAction: 'open' | 'start' | 'output' | undefined;
    /** Secondary text shown at the row's end (address or status note). */
    note?: string;
    open: () => void;
    start: () => void;
    stop: () => void;
    showOutput: () => void;
}

/** A chat of the project whose title has the words typed, or, with nothing typed, one of the latest. */
export interface FoundChat {
    kind: 'chat';
    id: string;
    chatId: ChatId;
    chat: Chat;
    /** The run that answers the chat, for the icon of its row. */
    run: Run | undefined;
    unread?: boolean;
    /** What the row says at its right: the folder of the chat, when the project has several. */
    note?: string;
}

/** A file whose name matches. */
export interface FoundFile {
    kind: 'file';
    id: string;
    path: string;
}

/** A document whose path matches: `path` is its own in the project folder, below the root of a source (`.briefback`, `.clowdy/docs`), which the files tab does not look in. */
export interface FoundDoc {
    kind: 'doc';
    id: string;
    path: string;
}

/** A line of a file's content that matches: `line` and `column` are 1-based, `ranges` are offsets into `preview`. */
export interface FoundLine {
    kind: 'line';
    id: string;
    path: string;
    line: number;
    column: number;
    preview: string;
    ranges: ReadonlyArray<{ start: number; end: number }>;
}

export interface FoundTask {
    kind: 'task';
    id: string;
    task: Task;
    status: TaskStatus | undefined;
}

export type Found = FoundCommand | FoundChat | FoundFile | FoundDoc | FoundLine | FoundTask;

export interface FoundSection {
    id: 'commands' | 'chats' | 'archived' | 'files' | 'docs' | 'text' | 'tasks';
    title: string;
    items: Found[];
}

/** Where the search looks and what choosing a result does. A source fails with an `Error` whose message the palette shows. */
export interface QuickSearchSource {
    /**
     * The commands, servers, and links of the place that answer `query`, best first. Read synchronously from the shared `ServersStore`
     * so changes (starting, running, stopped) reflect immediately while the palette is open.
     */
    commands?: (query: string) => FoundCommand[];
    /** Whether the initial read of commands for this place is still in flight. */
    commandsPending?: () => boolean;
    /** Error message when reading commands failed and no cached list is available. */
    commandsError?: () => string | undefined;
    /**
     * The chats that answer `query`, best first, all of them: the model takes as many as its tab shows. Read at once and not waited for, from what the app holds, so the
     * list follows the chats as they change; a blank query is the chats of the person's latest work.
     */
    chats: (query: string) => FoundChat[];
    tasks?: (query: string) => FoundTask[];
    tasksPending?: () => boolean;
    tasksError?: () => string | undefined;
    /** The paths of the files whose name or folder matches `query`, the best match first. */
    files: (query: string) => Promise<string[]>;
    /** The paths, from the project folder, of the documents whose path has `query`, the best match first. */
    docs: (query: string) => Promise<string[]>;
    /** The lines of the files' content that have `query`. */
    text: (query: string) => Promise<SearchResult>;
    /** Runs the primary action on `found`. Returning `false` keeps the palette open. */
    open: (found: Found) => boolean | void;
    /** Whatever the source holds while the palette is open. */
    dispose?: () => void;
}

/** Typing searches once it pauses this long. */
export const TYPING_DELAY = 150;
const QUERY_HISTORY_LIMIT = 50;
/** The rows of each list: the tab of one kind lists up to its own, the All tab a few of each. Documents come before files: they are what the project's work is written down in. */
export const COMMAND_ROWS = 100;
export const CHAT_ROWS = 50;
export const FILE_ROWS = 50;
export const DOC_ROWS = 50;
export const LINE_ROWS = 200;
export const ALL_RECENT_COMMAND_ROWS = 8;
export const ALL_COMMAND_ROWS = 6;
export const ALL_CHAT_ROWS = 4;
export const ALL_ARCHIVED_ROWS = 3;
/** With nothing typed the All tab lists the latest chats and nothing else, so it has room for more of them. */
export const ALL_RECENT_CHAT_ROWS = 8;
export const ALL_FILE_ROWS = 6;
export const ALL_DOC_ROWS = 4;
export const ALL_LINE_ROWS = 12;
const ALL_TASK_ROWS = 6;

interface Done<T> {
    query: string;
    value: T;
}

/**
 * What the quick search palette shows and does, apart from how it is drawn: the query and the tab, the files and the lines found for the query (each kind
 * is searched on its own and shows up as it arrives, and only as the tab needs it), and the row the keys are on. A search that is not the latest is dropped.
 */
export class QuickSearchModel {
    query = '';
    tab: QuickSearchTab;
    /** Distinct searches in most recently used order. */
    history: readonly string[];
    /** The text to return to when browsing history from a new or cleared field. */
    historyDraft: string | null = null;
    /** What the latest finished searches found, with the query each was for. */
    files: Done<string[]> | null = null;
    docs: Done<string[]> | null = null;
    lines: Done<SearchResult> | null = null;
    filesError: string | null = null;
    docsError: string | null = null;
    linesError: string | null = null;
    filesPending = false;
    docsPending = false;
    linesPending = false;
    /** The id of the row the keys moved to; `null` while they have not. */
    activeId: string | null = null;
    #typing: ReturnType<typeof setTimeout> | undefined;
    #filesRun = 0;
    #docsRun = 0;
    #linesRun = 0;

    constructor(
        private readonly source: QuickSearchSource,
        tab: QuickSearchTab = 'all',
        query = '',
        history: readonly string[] = []
    ) {
        this.tab = tab;
        this.query = query;
        this.history = history;
        makeAutoObservable<QuickSearchModel, 'source'>(this, { source: false });

        if (query.trim() !== '') this.#search();
    }

    get blank(): boolean {
        return this.query.trim() === '';
    }

    /** Some search for the tab is still running. */
    get pending(): boolean {
        return (
            (this.#wantsCommands && (this.source.commandsPending?.() ?? false)) ||
            (this.#wantsTasks && (this.source.tasksPending?.() ?? false)) ||
            (this.#wantsFiles && this.filesPending) ||
            (this.#wantsDocs && this.docsPending) ||
            (this.#wantsLines && this.linesPending)
        );
    }

    /** Every search the tab needs has answered for the query as it is now: an empty list is then an empty answer, and not one still to come. */
    get answered(): boolean {
        return (
            (!this.#wantsCommands || (!(this.source.commandsPending?.() ?? false) && !this.source.commandsError?.())) &&
            (!this.#wantsTasks || (!(this.source.tasksPending?.() ?? false) && !this.source.tasksError?.())) &&
            (!this.#wantsFiles || this.files?.query === this.query) &&
            (!this.#wantsDocs || this.docs?.query === this.query) &&
            (!this.#wantsLines || this.lines?.query === this.query)
        );
    }

    /** The reason the tab has nothing to list, when a search it needs failed: a list that came is shown, and the failure of the other kind is not in its way. */
    get error(): string | null {
        if (this.rows.length > 0) return null;

        return (
            (this.#wantsCommands && (this.source.commandsError?.() ?? null)) ||
            (this.#wantsTasks && (this.source.tasksError?.() ?? null)) ||
            (this.#wantsFiles && this.filesError) ||
            (this.#wantsDocs && this.docsError) ||
            (this.#wantsLines && this.linesError) ||
            null
        );
    }

    /** The lists the tab shows, with what each found. */
    get sections(): FoundSection[] {
        const all = this.tab === 'all';
        const sections: FoundSection[] = [];

        if (this.#wantsTasks) {
            const items = this.source.tasks?.(this.query).slice(0, ALL_TASK_ROWS);
            if (items?.length) sections.push({ id: 'tasks', title: m.desktop_workspace_tasks(), items });
        }

        if (this.#wantsCommands && this.source.commands) {
            const commands = this.source
                .commands(this.query)
                .slice(0, all ? (this.blank ? ALL_RECENT_COMMAND_ROWS : ALL_COMMAND_ROWS) : COMMAND_ROWS);

            if (commands.length > 0)
                sections.push({
                    id: 'commands',
                    get title() {
                        return m.desktop_conversation_commands_and_links();
                    },
                    items: commands,
                });
        }

        if (this.#wantsChats) {
            // The archive is a list of its own, after the chats in use.
            const found = this.source.chats(this.query);
            const chats = found
                .filter(({ chat }) => chat.archivedAt === undefined)
                .slice(0, all ? (this.blank ? ALL_RECENT_CHAT_ROWS : ALL_CHAT_ROWS) : CHAT_ROWS);
            const archived = found
                .filter(({ chat }) => chat.archivedAt !== undefined)
                .slice(0, all ? ALL_ARCHIVED_ROWS : CHAT_ROWS);

            if (chats.length > 0)
                sections.push({
                    id: 'chats',
                    title: this.blank ? m.desktop_workspace_recent_chats() : m.desktop_workspace_chats(),
                    items: chats,
                });

            if (archived.length > 0)
                sections.push({
                    id: 'archived',
                    get title() {
                        return m.desktop_workspace_archived_chats();
                    },
                    items: archived,
                });
        }

        if (this.#wantsDocs && this.docs) {
            const paths = this.docs.value.slice(0, all ? ALL_DOC_ROWS : DOC_ROWS);

            if (paths.length > 0)
                sections.push({
                    id: 'docs',
                    get title() {
                        return m.desktop_workspace_docs();
                    },
                    items: paths.map((path): Found => ({ kind: 'doc', id: `doc:${path}`, path })),
                });
        }

        if (this.#wantsFiles && this.files) {
            const paths = this.files.value.slice(0, all ? ALL_FILE_ROWS : FILE_ROWS);

            if (paths.length > 0)
                sections.push({
                    id: 'files',
                    get title() {
                        return m.desktop_workspace_files();
                    },
                    items: paths.map((path): Found => ({ kind: 'file', id: `file:${path}`, path })),
                });
        }

        if (this.#wantsLines && this.lines) {
            const items: Found[] = [];

            for (const { path, matches } of this.lines.value.files) {
                for (const { line, column, preview, ranges } of matches) {
                    if (items.length >= (all ? ALL_LINE_ROWS : LINE_ROWS)) break;

                    items.push({ kind: 'line', id: `line:${path}:${line}`, path, line, column, preview, ranges });
                }
            }

            if (items.length > 0)
                sections.push({
                    id: 'text',
                    get title() {
                        return m.desktop_workspace_text();
                    },
                    items,
                });
        }

        return sections;
    }

    /** Every row the keys can reach, in the order they are drawn. */
    get rows(): Found[] {
        return this.sections.flatMap(section => section.items);
    }

    /** The row the keys are on: the first, until one is moved to. */
    get active(): Found | undefined {
        return this.rows.find(row => row.id === this.activeId) ?? this.rows[0];
    }

    setQuery(query: string): void {
        this.historyDraft = null;
        this.#replaceQuery(query);

        if (this.blank) {
            this.#clear();
        } else {
            this.#typing = setTimeout(() => {
                this.#rememberTypedQuery();
                this.#search();
            }, TYPING_DELAY);
        }
    }

    get #previousQuery(): string | undefined {
        return this.history[this.history.indexOf(this.query) + 1];
    }

    get #nextQuery(): string | undefined {
        const index = this.history.indexOf(this.query);

        if (index < 0) return undefined;

        if (index > 0) return this.history[index - 1];

        const draft = this.historyDraft;

        return draft !== null && !this.history.includes(draft) ? draft : undefined;
    }

    moveHistory(step: -1 | 1): boolean {
        // Retyping an old search makes it the latest, even if the debounce has not fired yet.
        if (this.#typing !== undefined && this.history.includes(this.query)) {
            if (step === 1 || this.history.length === 1) return false;

            this.#rememberTypedQuery();
        }

        const query = step === -1 ? this.#previousQuery : this.#nextQuery;

        if (query === undefined) return false;

        this.historyDraft ??= this.query;
        if (query === this.historyDraft) this.historyDraft = null;

        this.#replaceQuery(query);
        this.#clear();
        if (!this.blank) this.#search();

        return true;
    }

    #replaceQuery(query: string): void {
        this.query = query;
        this.activeId = null;
        clearTimeout(this.#typing);
        this.#typing = undefined;
    }

    #rememberTypedQuery(): void {
        if (this.#typing === undefined) return;

        clearTimeout(this.#typing);
        this.#typing = undefined;
        const { query } = this;

        runInAction(() => {
            this.history = [query, ...this.history.filter(entry => entry !== query)].slice(0, QUERY_HISTORY_LIMIT);
        });
    }

    setTab(tab: QuickSearchTab): void {
        this.tab = tab;
        this.activeId = null;

        // Right away: the person asked for this list, and the pause of typing is not theirs to wait out.
        if (!this.blank) {
            this.#rememberTypedQuery();
            this.#search();
        }
    }

    /** The tab after (or, with a negative `step`, before) this one. */
    stepTab(step: number): void {
        const index = QUICK_SEARCH_TABS.findIndex(({ value }) => value === this.tab);

        this.setTab(QUICK_SEARCH_TABS[(index + step + QUICK_SEARCH_TABS.length) % QUICK_SEARCH_TABS.length]!.value);
    }

    /** Moves to the row `step` rows on, round to the other end. */
    move(step: number): void {
        const { rows } = this;

        if (rows.length === 0) return;

        const index = this.active ? rows.indexOf(this.active) : 0;

        this.activeId = rows[(index + step + rows.length) % rows.length]!.id;
    }

    activate(found: Found): void {
        this.activeId = found.id;
    }

    /** Opens a row (the one the keys are on, without one). Returns whether the palette should close. */
    open(found: Found | undefined = this.active): boolean {
        if (!found) return false;

        return this.source.open(found) !== false;
    }

    dispose(): void {
        this.#rememberTypedQuery();
        this.#filesRun++;
        this.#docsRun++;
        this.#linesRun++;
        this.source.dispose?.();
    }

    get #wantsCommands(): boolean {
        return this.tab === 'all' || this.tab === 'commands';
    }

    get #wantsChats(): boolean {
        return this.tab === 'all' || this.tab === 'chats';
    }

    get #wantsTasks(): boolean {
        return this.tab === 'all' && !this.blank;
    }

    get #wantsFiles(): boolean {
        return this.tab === 'all' || this.tab === 'files';
    }

    get #wantsDocs(): boolean {
        return this.tab === 'all' || this.tab === 'docs';
    }

    get #wantsLines(): boolean {
        return this.tab === 'all' || this.tab === 'text';
    }

    #clear(): void {
        this.#filesRun++;
        this.#docsRun++;
        this.#linesRun++;
        this.files = null;
        this.docs = null;
        this.lines = null;
        this.filesError = null;
        this.docsError = null;
        this.linesError = null;
        this.filesPending = false;
        this.docsPending = false;
        this.linesPending = false;
        this.activeId = null;
    }

    /** Searches what the tab shows and has no answer for yet. */
    #search(): void {
        const { query } = this;

        if (this.#wantsFiles && this.files?.query !== query) void this.#searchFiles(query);

        if (this.#wantsDocs && this.docs?.query !== query) void this.#searchDocs(query);

        if (this.#wantsLines && this.lines?.query !== query) void this.#searchLines(query);
    }

    async #searchFiles(query: string): Promise<void> {
        const run = ++this.#filesRun;

        runInAction(() => {
            this.filesPending = true;
        });

        await this.source.files(query).then(
            value =>
                run === this.#filesRun &&
                runInAction(() => {
                    this.files = { query, value };
                    this.filesError = null;
                    this.filesPending = false;
                    this.activeId = null;
                }),
            (error: unknown) =>
                run === this.#filesRun &&
                runInAction(() => {
                    this.files = null;
                    this.filesError = errorMessage(error);
                    this.filesPending = false;
                })
        );
    }

    async #searchDocs(query: string): Promise<void> {
        const run = ++this.#docsRun;

        runInAction(() => {
            this.docsPending = true;
        });

        await this.source.docs(query).then(
            value =>
                run === this.#docsRun &&
                runInAction(() => {
                    this.docs = { query, value };
                    this.docsError = null;
                    this.docsPending = false;
                    this.activeId = null;
                }),
            (error: unknown) =>
                run === this.#docsRun &&
                runInAction(() => {
                    this.docs = null;
                    this.docsError = errorMessage(error);
                    this.docsPending = false;
                })
        );
    }

    async #searchLines(query: string): Promise<void> {
        const run = ++this.#linesRun;

        runInAction(() => {
            this.linesPending = true;
        });

        await this.source.text(query).then(
            value =>
                run === this.#linesRun &&
                runInAction(() => {
                    this.lines = { query, value };
                    this.linesError = null;
                    this.linesPending = false;
                    this.activeId = null;
                }),
            (error: unknown) =>
                run === this.#linesRun &&
                runInAction(() => {
                    this.lines = null;
                    this.linesError = errorMessage(error);
                    this.linesPending = false;
                })
        );
    }
}
