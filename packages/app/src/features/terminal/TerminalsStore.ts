import { errorMessage } from '@clowdy/lib';
import { makeAutoObservable, reaction, runInAction } from 'mobx';

import { type TypeCommandResult, typeCommand } from './typeCommand';

import type { FolderId, ProjectId, TerminalInfo, WorkspaceId } from '@clowdy/protocol';
import type { TerminalStreamStatus } from '../../daemon/terminalStream';
import type { Transport } from '../../daemon/transport';

/** The size a terminal is made at, before the window has measured the place it is shown in; the view fits it right after. */
export const FIRST_SIZE = { cols: 80, rows: 24 };

/** What the window holds for a terminal while it lives here: ended with the session, when the terminal is closed or gone. */
export interface TerminalViewHandle {
    dispose: () => void;
    /** Takes the keyboard, when the terminal is on screen. */
    focus?: () => void;
}

/** The daemon cannot tell whether these run a command (`TerminalInfo.busy` is never set on Windows), so a command could be typed into a program that still runs. */
const UNKNOWN_BUSY_SHELL = /^(pwsh|powershell|cmd)$/i;

/** A shell of the daemon as this window knows it. */
export class TerminalSession {
    info: TerminalInfo;
    status: TerminalStreamStatus = 'connecting';
    /** Set by the view that draws the terminal (the one with the xterm, which is not loaded until the tab is first shown). */
    view: TerminalViewHandle | undefined;

    constructor(info: TerminalInfo) {
        this.info = info;
        makeAutoObservable(this, { view: false }, { autoBind: true });
    }

    get id(): string {
        return this.info.id;
    }

    get isRunning(): boolean {
        return this.info.state === 'running';
    }

    get isBusy(): boolean {
        return this.isRunning && Boolean(this.info.busy);
    }

    update(info: Partial<Pick<TerminalInfo, 'cols' | 'rows' | 'state' | 'exitCode' | 'busy'>>): void {
        Object.assign(this.info, info);
    }

    setStatus(status: TerminalStreamStatus): void {
        this.status = status;
    }
}

/** What a place's shells are kept under: the worktree's id, else the folder's (they never meet), so a worktree has shells of its own and none of the folder's. */
const keyOf = (projectId: ProjectId, folderId: FolderId, workspaceId?: WorkspaceId) =>
    `${projectId}/${workspaceId ?? folderId}`;

/**
 * The terminals the window shows: every shell the daemon runs for the projects it has been asked about, grouped by the place each runs in: a folder's own checkout, or a
 * worktree of it (`workspaceId`, which every method that names a folder takes last). A worktree's shells are its own, shared by the chats that work in it, and are none
 * of the folder's. The daemon owns the shells, so a reloaded window asks (`load`) and finds the same ones with their screens. The store knows nothing of xterm; the view that
 * draws a session is kept with it.
 */
export class TerminalsStore {
    #disposed = false;
    sessions: TerminalSession[] = [];
    /** The terminal each place shows, by `projectId/folderId` or `projectId/workspaceId`; the last one made when a place has not chosen. */
    chosen = new Map<string, string>();
    /** The terminal each agent's sign-in runs in on this host (`startSignIn`), by agent id: the Providers page shows it in the agent's card, and finds it again when it comes back. */
    signIns = new Map<string, TerminalSession>();
    error = '';
    readonly #loaded = new Map<ProjectId, { promise: Promise<void>; pending: boolean }>();
    /** Per-project mutation counter so stale `listTerminals` reads never clobber concurrent `start` or `close` calls. */
    readonly #generation = new Map<ProjectId, number>();
    /** List requests can finish out of order, including a background poll racing a panel open. */
    readonly #appliedRead = new Map<ProjectId, number>();
    #nextRead = 0;
    /** Terminals whose `closeTerminal` request is still in flight so a concurrent read does not resurrect them. */
    readonly #closing = new Set<string>();
    /** The shells being made for a place with none, keyed as `chosen` is, so two asks at once make one. */
    readonly #starting = new Map<string, Promise<TerminalSession | undefined>>();
    /** The shells `runCommand` made: the next command runs in one of them that is free. */
    readonly #commandShells = new Set<string>();
    /** Those a command is being typed into right now. */
    readonly #typing = new Set<string>();
    /** Ref-counted project observers that keep `TerminalsStore` loaded and poll unstreamed running shells. */
    readonly #observers = new Map<ProjectId, { count: number; release: () => void }>();

    constructor(
        readonly transport: Pick<
            Transport,
            'listTerminals' | 'createTerminal' | 'createSignInTerminal' | 'closeTerminal' | 'openTerminal'
        >
    ) {
        makeAutoObservable<TerminalsStore, 'transport'>(this, { transport: false });
    }

    /** The shells of a place: those that run in the worktree `workspaceId` names, or, without it, those that run in the folder's own checkout. */
    sessionsOf(projectId: ProjectId, folderId: FolderId, workspaceId?: WorkspaceId): TerminalSession[] {
        return this.sessions.filter(
            session =>
                session.info.projectId === projectId &&
                session.info.folderId === folderId &&
                session.info.workspaceId === workspaceId
        );
    }

    activeOf(projectId: ProjectId, folderId: FolderId, workspaceId?: WorkspaceId): TerminalSession | undefined {
        const sessions = this.sessionsOf(projectId, folderId, workspaceId);
        const chosen = this.chosen.get(keyOf(projectId, folderId, workspaceId));

        return sessions.find(session => session.id === chosen) ?? sessions[sessions.length - 1];
    }

    select(session: TerminalSession): void {
        this.chosen.set(keyOf(session.info.projectId, session.info.folderId, session.info.workspaceId), session.id);
    }

    /** Whether the project's terminals were read from the daemon yet. */
    isLoaded(projectId: ProjectId): boolean {
        return this.#loaded.has(projectId);
    }

    /** Whether the project has any running shells whose stream is not open in this window. */
    hasUnstreamedRunning(projectId: ProjectId): boolean {
        return this.sessions.some(
            session => session.info.projectId === projectId && session.isRunning && session.status !== 'open'
        );
    }

    /** Busy command count for `place` (`workspaceId` undefined for a folder checkout). */
    busyCountOf(projectId: ProjectId, folderId: FolderId, workspaceId?: WorkspaceId): number {
        let count = 0;

        for (const session of this.sessionsOf(projectId, folderId, workspaceId)) {
            if (session.isBusy) count++;
        }

        return count;
    }

    /**
     * Watches the daemon's list even if this window already streams every known shell.
     * Polls sooner while a running shell's busy state is not streamed.
     * Ref-counted per project so the rail, sidebar rows, and terminal tab share one reader.
     */
    observeProject(projectId: ProjectId): () => void {
        if (this.#disposed) return () => undefined;

        let entry = this.#observers.get(projectId);

        if (!entry) {
            void this.load(projectId);

            const page = typeof document === 'undefined' ? undefined : document;
            let timer: ReturnType<typeof setInterval> | undefined;
            let polling = false;
            const poll = async () => {
                if (polling || (page && page.visibilityState !== 'visible')) return;
                polling = true;
                try {
                    await this.reload(projectId, true);
                } finally {
                    polling = false;
                }
            };
            const stopReaction = reaction(
                () => this.hasUnstreamedRunning(projectId),
                unstreamed => {
                    clearInterval(timer);
                    timer = setInterval(poll, unstreamed ? 2000 : 10000);
                },
                { fireImmediately: true }
            );
            page?.addEventListener('visibilitychange', poll);

            entry = {
                count: 0,
                release: () => {
                    stopReaction();
                    clearInterval(timer);
                    page?.removeEventListener('visibilitychange', poll);
                },
            };
            this.#observers.set(projectId, entry);
        }

        entry.count++;

        let active = true;

        return () => {
            if (!active) return;
            active = false;

            const current = this.#observers.get(projectId);

            if (!current || --current.count > 0) return;

            this.#observers.delete(projectId);
            current.release();
        };
    }

    /** Reads the project's shells once, or refreshes them when opening the panel. Concurrent loads share the same request. */
    load(projectId: ProjectId, refresh = false): Promise<void> {
        if (this.#disposed) return Promise.resolve();
        const loaded = this.#loaded.get(projectId);

        if (loaded && (!refresh || loaded.pending)) return loaded.promise;

        const promise = this.#read(projectId, { retryIfMutated: true, keepViews: refresh })
            .catch((error: unknown) => {
                this.#loaded.delete(projectId);
                runInAction(() => {
                    this.error = errorMessage(error);
                });
            })
            .finally(() => {
                const current = this.#loaded.get(projectId);
                if (current?.promise === promise) current.pending = false;
            });
        this.#loaded.set(projectId, { promise, pending: true });

        return promise;
    }

    /**
     * Reads the project's shells from the daemon again, whether or not they were read before: for a shell the daemon made on its own (a preview server's, started from another window or since
     * the last read), which a store that read once does not have. A failure is kept in `error`.
     */
    async reload(projectId: ProjectId, keepViews = false): Promise<void> {
        try {
            await this.#read(projectId, { keepViews });
        } catch (error) {
            runInAction(() => {
                this.error = errorMessage(error);
            });
        }
    }

    /**
     * The place's shell, made when it has none, however it came to have none (the last one was closed, say): opening the tab always gives a prompt, so a tab is
     * never shown without a shell. Two asks at once make one. Resolves `undefined` when none could be made (`error` says why).
     */
    ensureOne(
        projectId: ProjectId,
        folderId: FolderId,
        workspaceId?: WorkspaceId
    ): Promise<TerminalSession | undefined> {
        const held = this.activeOf(projectId, folderId, workspaceId);

        if (held) return Promise.resolve(held);

        const key = keyOf(projectId, folderId, workspaceId);
        let starting = this.#starting.get(key);

        if (!starting) {
            starting = this.start(projectId, folderId, undefined, workspaceId).finally(() =>
                this.#starting.delete(key)
            );
            this.#starting.set(key, starting);
        }

        return starting;
    }

    /** Starts a shell in the folder (or in its worktree `workspaceId`), or in a folder below it, and chooses it. */
    async start(
        projectId: ProjectId,
        folderId: FolderId,
        path?: string,
        workspaceId?: WorkspaceId
    ): Promise<TerminalSession | undefined> {
        if (this.#disposed) return undefined;
        try {
            const info = await this.transport.createTerminal({
                projectId,
                folderId,
                ...(workspaceId !== undefined && { workspaceId }),
                ...(path ? { path } : {}),
                ...FIRST_SIZE,
            });

            if (this.#disposed) return undefined;
            return runInAction(() => {
                this.error = '';

                const session = this.#adopt(info);

                this.#bumpGeneration(projectId);
                this.select(session);

                return session;
            });
        } catch (error) {
            runInAction(() => {
                this.error = errorMessage(error);
            });

            return undefined;
        }
    }

    /**
     * Runs a command in the place: in a shell an earlier command was run in, when one is at its prompt, else in a new one, which stays open for the next. `onShell` is told which, before the
     * command is typed, so it can be shown. Resolves whether the command was sent (`error` says why not, when it is known).
     */
    async runCommand(
        projectId: ProjectId,
        folderId: FolderId,
        workspaceId: WorkspaceId | undefined,
        command: string,
        onShell: (session: TerminalSession) => void
    ): Promise<boolean> {
        const ours = () =>
            this.sessionsOf(projectId, folderId, workspaceId).filter(session => this.#commandShells.has(session.id));

        await this.load(projectId);

        // Whether a shell is free changes without the window being told, unless it is on screen.
        if (ours().length > 0) await this.reload(projectId);

        const free = ours().findLast(session => session.isRunning && !session.isBusy && !this.#typing.has(session.id));

        if (free) {
            const result = await this.#type(free, command, false, onShell);

            // What was read of the shell was old: it runs something, so the command gets a shell of its own.
            if (result !== 'busy') return result === 'sent';

            free.update({ busy: true });
        }

        const made = await this.start(projectId, folderId, undefined, workspaceId);

        if (!made) return false;
        if (!UNKNOWN_BUSY_SHELL.test(made.info.shell)) this.#commandShells.add(made.id);

        return (await this.#type(made, command, true, onShell)) === 'sent';
    }

    async #type(
        session: TerminalSession,
        command: string,
        fresh: boolean,
        onShell: (session: TerminalSession) => void
    ): Promise<TypeCommandResult> {
        this.#typing.add(session.id);
        this.select(session);
        onShell(session);

        try {
            return await typeCommand(this.transport, session.id, command, fresh);
        } finally {
            this.#typing.delete(session.id);
            session.view?.focus?.();
        }
    }

    /**
     * Opens the terminal of an agent's sign-in on this host (`Transport.createSignInTerminal`): the daemon types the login command and runs it, and the terminal ends with it.
     * One at a time for an agent: the one it has is returned while it still runs. Resolves `undefined` when none could be made (`error` says why).
     */
    async startSignIn(agentId: string): Promise<TerminalSession | undefined> {
        const held = this.signIns.get(agentId);

        if (held?.isRunning) return held;

        try {
            const info = await this.transport.createSignInTerminal(agentId, FIRST_SIZE);

            if (this.#disposed) return undefined;
            return runInAction(() => {
                this.error = '';

                const session = this.#adopt(info);

                this.#bumpGeneration(session.info.projectId);
                this.signIns.set(agentId, session);

                return session;
            });
        } catch (error) {
            runInAction(() => {
                this.error = errorMessage(error);
            });

            return undefined;
        }
    }

    /** Ends the shell and forgets it. */
    async close(session: TerminalSession): Promise<void> {
        this.#closing.add(session.id);
        this.forget(session);

        try {
            await this.transport.closeTerminal(session.id);
        } catch (error) {
            runInAction(() => {
                this.error = errorMessage(error);
            });
        } finally {
            this.#closing.delete(session.id);
            this.#bumpGeneration(session.info.projectId);
        }
    }

    /** Drops a terminal the daemon no longer has, or that was closed here. */
    forget(session: TerminalSession): void {
        if (!this.sessions.includes(session)) return;
        this.#bumpGeneration(session.info.projectId);
        session.view?.dispose();
        session.view = undefined;
        this.#commandShells.delete(session.id);
        this.sessions = this.sessions.filter(candidate => candidate !== session);

        for (const [agentId, held] of this.signIns) if (held === session) this.signIns.delete(agentId);
    }

    /** Ends every view and forgets everything. */
    dispose(): void {
        this.#disposed = true;
        for (const observer of this.#observers.values()) observer.release();
        this.#observers.clear();
        for (const session of this.sessions) session.view?.dispose();

        this.sessions = [];
        this.signIns.clear();
        this.chosen.clear();
        this.#loaded.clear();
        this.#generation.clear();
        this.#appliedRead.clear();
        this.#closing.clear();
        this.#starting.clear();
        this.#commandShells.clear();
        this.#typing.clear();
    }

    #bumpGeneration(projectId: ProjectId): void {
        this.#generation.set(projectId, (this.#generation.get(projectId) ?? 0) + 1);
    }

    async #read(projectId: ProjectId, { retryIfMutated = false, keepViews = false } = {}): Promise<void> {
        for (let attempt = 0; attempt < 3; attempt++) {
            if (this.#disposed) return;

            const startGen = this.#generation.get(projectId) ?? 0;
            const readId = ++this.#nextRead;
            const infos = await this.transport.listTerminals(projectId);

            if (this.#disposed) return;

            if ((this.#generation.get(projectId) ?? 0) !== startGen) {
                if (retryIfMutated && attempt < 2) continue;
                return;
            }

            if (readId < (this.#appliedRead.get(projectId) ?? 0)) return;
            this.#appliedRead.set(projectId, readId);

            runInAction(() => {
                this.error = '';

                const visible = infos.filter(info => !this.#closing.has(info.id));
                const present = new Set(visible.map(info => info.id));

                for (const gone of this.sessions.filter(
                    // An attached view handles removal through its stream, including closing the last tab.
                    session =>
                        session.info.projectId === projectId && !present.has(session.id) && !(keepViews && session.view)
                ))
                    this.forget(gone);

                for (const info of visible) this.#adopt(info, keepViews);
            });

            return;
        }
    }

    /** The session of a terminal: the one already held, brought up to date, or a new one. */
    #adopt(info: TerminalInfo, keepViews = false): TerminalSession {
        const normalized: TerminalInfo = { ...info, busy: Boolean(info.busy) };
        const held = this.sessions.find(session => session.id === normalized.id);

        if (held) {
            // The stream may already have delivered a newer state than the list response.
            if (!(keepViews && held.status === 'open')) held.update(normalized);

            return held;
        }

        const session = new TerminalSession(normalized);

        this.sessions.push(session);

        return session;
    }
}
