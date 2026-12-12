import { makeAutoObservable } from 'mobx';

import { type PlaceRef, type Transport, TransportError } from '../../daemon/transport';
import { Fact } from '../changes/gitFacts';
import { remoteEnvironments } from '../remote/remoteStore';

import type { FolderId, ProjectId, ServerFileProblem, ServerInfo, ServerList, WorkspaceId } from '@clowdy/protocol';

/** How long after a read of a place's servers ended the next one starts, while a surface that shows them is drawn and the window is visible. */
export const SERVERS_POLL_MS = 2_000;

/**
 * What every surface says in place of rows and buttons when the daemon is on another machine: a server runs where the daemon is, and its address would be this computer's `localhost`.
 * One phrase, so the empty browser tab, the toolbar's popover and the Info tab read the same.
 */
export const SERVERS_REMOTE_NOTE = 'Preview servers aren’t available on remote hosts yet';

/** What a surface says of a server whose port answers while the daemon names no holder of it (`ServerInfo.problem` is `null`): something other than Clowdy runs it. */
export const SERVERS_EXTERNAL_NOTE = 'Running outside Clowdy';

/** What every surface says, quietly, when the last read of the list failed and its rows are from an earlier one. */
export const SERVERS_STALE_NOTE = 'Couldn’t refresh the list';

/**
 * Whether legacy whole-window SSH mode blocks local preview servers.
 * Enrolled daemons (`transport.isLocal === false`) run native `/v1/servers*` and only guard loopback links via `whyNotOpenRemoteServer`.
 */
export const serversAreRemote = (_transport?: Pick<Transport, 'isLocal'>): boolean => remoteEnvironments.remote;

/** The place a server belongs to: a folder's own checkout, or the worktree of it. A server belongs to its place, never to a chat, so every chat of a worktree shares it. */
export interface ServerPlaceKey {
    projectId: ProjectId;
    folderId: FolderId;
    workspaceId?: WorkspaceId;
}

const keyText = ({ projectId, folderId, workspaceId }: ServerPlaceKey) =>
    `${projectId}/${folderId}/${workspaceId ?? ''}`;

/** The place of a key as the transport takes it. */
export const serverPlaceRef = ({ folderId, workspaceId }: ServerPlaceKey): PlaceRef =>
    workspaceId === undefined ? { folderId } : { folderId, workspaceId };

/**
 * What tells a row of a place's list from the others: where it came from, its name and its place in the list. The name alone is not enough, since an entry that cannot run may repeat the
 * name of an earlier entry of its own file.
 */
export const serverRowKey = ({ file, name }: Pick<ServerInfo, 'file' | 'name'>, index: number): string =>
    `${file}:${name}:${index}`;

/** What is being asked of a server now, from the press until the next read of the list has answered. */
export type ServerPending = 'start' | 'stop';

/** A server of a place as a surface draws it: the daemon's row, and what can be done with it now. */
export interface ServerRow {
    /** Unique among the rows of the place (`serverRowKey`); the place's own key is `PlaceServers.key`. */
    key: string;
    server: ServerInfo;
    /** A start or a stop of this server is on its way: the buttons are off and the row says it is working. Never set for an entry that cannot run. */
    pending: ServerPending | undefined;
    /** Play: the server is not running, or ended on its own. A server that `external` holds the port of is refused a start. */
    canStart: boolean;
    /** Stop: the daemon's process is alive, whether or not the port answers yet. */
    canStop: boolean;
    /** Open: the port answers and there is an address to open. A server of `external` can be opened and not stopped. */
    canOpen: boolean;
    /** Show output: the server has a terminal, while it runs and after it failed. */
    canShowOutput: boolean;
}

/**
 * The servers of one place: the last good list the daemon gave (kept, marked `stale`, when a later read fails), and the starts and stops that are on their way. Read through the store,
 * which keeps one of these for each place and reads it only while something draws it.
 */
export class PlaceServers {
    /** The place's list and what became of the reads of it: `value` is the newest answer, `stale` when a later read failed (`error` says why). */
    readonly list: Fact<ServerList>;
    /** The servers that are being started or stopped, by name. */
    readonly pending = new Map<string, ServerPending>();

    constructor(
        readonly key: ServerPlaceKey,
        transport: Pick<Transport, 'listServers'>,
        private readonly permits: (action: 'start' | 'stop' | 'open') => boolean = () => true
    ) {
        this.list = new Fact(() => transport.listServers(key.projectId, serverPlaceRef(key)));
        makeAutoObservable(this, { key: false, list: false });
    }

    /** The first read has ended, one way or the other. */
    get settled(): boolean {
        return this.list.settled;
    }

    /** The last read failed, so the rows are from an earlier one (`error` says why). */
    get stale(): boolean {
        return this.list.stale;
    }

    get error(): string | undefined {
        return this.list.error;
    }

    /** The place's servers in the order of the launch files, with what each can do now. */
    get rows(): ServerRow[] {
        return (this.list.value?.servers ?? []).map((server, index) => {
            // An entry that cannot run takes no action, so a name it shares with the entry that can is not what it is waiting for.
            const pending = server.status === 'invalid' ? undefined : this.pending.get(server.name);
            // A link is an address the list keeps: nothing starts or stops, and it opens whether or not its port answers.
            const link = server.kind === 'link';
            const idle = pending === undefined && !link;

            return {
                key: serverRowKey(server, index),
                server,
                pending,
                canStart:
                    this.permits('start') &&
                    idle &&
                    (server.status === 'stopped' || server.status === 'failed' || server.status === 'finished'),
                canStop: this.permits('stop') && idle && (server.status === 'starting' || server.status === 'running'),
                canOpen:
                    this.permits('open') &&
                    server.url !== null &&
                    (link ? server.status !== 'invalid' : server.status === 'running' || server.status === 'external'),
                canShowOutput: server.terminalId !== null,
            };
        });
    }

    /** The launch files the daemon could not read or whose entries it could not name. */
    get problems(): ServerFileProblem[] {
        return this.list.value?.problems ?? [];
    }

    /** A read has answered, and the place lists nothing and has nothing wrong: the surfaces say how to add a server, or say nothing. A place that could not be read is not empty, it is unknown. */
    get isEmpty(): boolean {
        return this.list.value !== undefined && this.rows.length === 0 && this.problems.length === 0;
    }

    begin(name: string, kind: ServerPending): void {
        this.pending.set(name, kind);
    }

    end(name: string): void {
        this.pending.delete(name);
    }
}

interface Slot {
    servers: PlaceServers;
    /** How many components draw this place now. */
    observers: number;
    /** The wait for the next read, while there is one. */
    timer: ReturnType<typeof setTimeout> | undefined;
    /** A loop of reads is under way (a read, or the wait for the next). */
    running: boolean;
    /** Tells a loop that ended (the last observer left, a read was asked for now) from the one that runs: a late callback of an old loop does nothing. */
    loop: number;
}

const isHidden = () => typeof document !== 'undefined' && document.hidden;

/**
 * The preview servers of the places the window shows, shared by everything that draws them: one list and one poll for each place, however many surfaces show it (the empty browser tab, the
 * toolbar's popover, the Info tab). Nothing is read while nothing draws a place:
 *
 * - a place is read when its first observer comes (`observe`, counted) and then `SERVERS_POLL_MS` after each read ended, a plain wait and not a timer, so a slow daemon is never asked twice at once;
 * - nothing is read while the window is hidden: the loop stops, and the window's coming back starts it with a read at once;
 * - a start or a stop reads the place again at once (`refresh`), so the row says what became of it;
 * - a failed read keeps the last good list, marked `stale`.
 *
 * On a remote host (`isRemote`) there are no servers to show and nothing is asked of the daemon, by any method.
 */
export class ServersStore {
    readonly #slots = new Map<string, Slot>();
    #listening = false;

    constructor(
        private readonly transport: Pick<Transport, 'listServers' | 'startServer' | 'stopServer' | 'isLocal'>,
        private readonly isRemote: () => boolean = () => serversAreRemote(transport),
        private readonly permits: (action: 'start' | 'stop' | 'open') => boolean = () => true
    ) {}

    /** The servers of a place, made when it is first asked for. Asking reads nothing: `observe` does. */
    of(key: ServerPlaceKey): PlaceServers {
        return this.#slot(key).servers;
    }

    /** Reads the place while the caller draws it, and gives back what ends that. Idempotent: the same release twice counts once. */
    observe(key: ServerPlaceKey): () => void {
        const slot = this.#slot(key);

        slot.observers++;

        if (slot.observers === 1) {
            this.#listen();
            this.#begin(slot);
        }

        let released = false;

        return () => {
            if (released) return;

            released = true;
            this.#release(slot);
        };
    }

    /** Reads an observed place now, and goes on reading it from this read: for after a start or a stop. Resolves when that read has ended. */
    refresh(key: ServerPlaceKey): Promise<void> {
        const slot = this.#slots.get(keyText(key));

        if (!slot || slot.observers === 0 || this.isRemote() || isHidden()) return Promise.resolve();

        clearTimeout(slot.timer);
        slot.timer = undefined;
        slot.running = true;

        return this.#tick(slot, ++slot.loop, true);
    }

    /**
     * Starts the server called `name` and reads the place again at once. Resolves with the daemon's row of it (`starting`, or as it is when it runs already) and rejects with the
     * `TransportError` of a refusal (a port that something else holds, the terminals' limit, an entry that cannot run). The server is `pending` until that read has ended.
     */
    start(key: ServerPlaceKey, name: string): Promise<ServerInfo> {
        return this.#ask('start', key, name, () =>
            this.transport.startServer(key.projectId, serverPlaceRef(key), name)
        );
    }

    /** Ends the server called `name` and reads the place again at once. Rejects as `start` does. */
    stop(key: ServerPlaceKey, name: string): Promise<ServerInfo> {
        return this.#ask('stop', key, name, () => this.transport.stopServer(key.projectId, serverPlaceRef(key), name));
    }

    /** Ends every wait and listener, and forgets every place. */
    dispose(): void {
        for (const slot of this.#slots.values()) {
            clearTimeout(slot.timer);
            slot.loop++;
        }

        this.#slots.clear();
        this.#unlisten();
    }

    async #ask(
        kind: ServerPending,
        key: ServerPlaceKey,
        name: string,
        send: () => Promise<ServerInfo>
    ): Promise<ServerInfo> {
        if (this.isRemote()) throw new TransportError(SERVERS_REMOTE_NOTE);

        const { servers } = this.#slot(key);

        servers.begin(name, kind);

        try {
            const info = await send();

            await this.refresh(key);

            return info;
        } finally {
            servers.end(name);
        }
    }

    #slot(key: ServerPlaceKey): Slot {
        const text = keyText(key);
        let slot = this.#slots.get(text);

        if (!slot) {
            slot = {
                servers: new PlaceServers({ ...key }, this.transport, this.permits),
                observers: 0,
                timer: undefined,
                running: false,
                loop: 0,
            };
            this.#slots.set(text, slot);
        }

        return slot;
    }

    #release(slot: Slot): void {
        slot.observers--;

        if (slot.observers > 0) return;

        clearTimeout(slot.timer);
        slot.timer = undefined;
        slot.running = false;
        // A read that is on its way still ends and keeps its answer, and starts no wait after it.
        slot.loop++;

        if (![...this.#slots.values()].some(candidate => candidate.observers > 0)) this.#unlisten();
    }

    /** Starts the loop of reads of a place, unless one runs or there is nothing to read. */
    #begin(slot: Slot): void {
        if (slot.running || slot.observers === 0 || this.isRemote() || isHidden()) return;

        slot.running = true;
        void this.#tick(slot, ++slot.loop);
    }

    /** One read of the place, and the wait for the next, for as long as the loop `loop` is the place's own. */
    async #tick(slot: Slot, loop: number, force = false): Promise<void> {
        await slot.servers.list.refresh(true, force);

        if (loop !== slot.loop) return;

        slot.timer = setTimeout(() => {
            slot.timer = undefined;

            if (loop !== slot.loop) return;

            // A window that went hidden meanwhile reads nothing; its coming back starts the loop again.
            if (isHidden() || this.isRemote()) {
                slot.running = false;

                return;
            }

            void this.#tick(slot, loop);
        }, SERVERS_POLL_MS);
    }

    readonly #onVisible = (): void => {
        if (isHidden()) return;

        for (const slot of this.#slots.values()) this.#begin(slot);
    };

    #listen(): void {
        if (this.#listening || typeof document === 'undefined') return;

        this.#listening = true;
        document.addEventListener('visibilitychange', this.#onVisible);
    }

    #unlisten(): void {
        if (!this.#listening) return;

        this.#listening = false;
        document.removeEventListener('visibilitychange', this.#onVisible);
    }
}

const stores = new WeakMap<object, ServersStore>();

/** The servers store of a transport: made on first use and kept while the app runs, so every surface of a place reads the same list. */
export function serversOf(
    transport: Pick<Transport, 'listServers' | 'startServer' | 'stopServer' | 'isLocal'>,
    isRemote?: () => boolean,
    permits?: (action: 'start' | 'stop' | 'open') => boolean
): ServersStore {
    let store = stores.get(transport);

    if (!store) {
        store = new ServersStore(transport, isRemote, permits);
        stores.set(transport, store);
    }

    return store;
}
