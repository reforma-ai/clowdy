import { decodeUtf8 } from '@clowdy/file-manager/paths';
import { FileSystemError } from '@clowdy/file-manager/provider';
import { FS_VERSION_HEADER, terminalTokenProtocol } from '@clowdy/protocol';

import { ReconnectingSocket } from './reconnectingSocket';
import { readSse } from './sse';

import type {
    FileContent,
    FileEntry,
    FileSystemErrorCode,
    FileSystemProvider,
    MoveOperation,
    OverwriteOptions,
    SearchQuery,
    SearchResult,
    WatchEvent,
    WriteOptions,
} from '@clowdy/file-manager/provider';
import type { FolderId, WorkspaceId } from '@clowdy/protocol';
import type { FetchRequest } from './requestScheduler';

export interface HttpFileSystemOptions {
    /** The daemon's address and the headers that go with every request, asked for each request: the daemon may be replaced while the app runs. */
    target: () => { base: string; headers: Record<string, string> };
    fetch: FetchRequest;
    rpc?: <T>(method: string, path: string, body?: unknown, signal?: AbortSignal) => Promise<T>;
    diagnose?: () => Promise<number | undefined>;
    refreshToken?: () => Promise<boolean>;
    /** `/v1/projects/:id/fs`. */
    route: string;
    folderId: FolderId;
    /** The worktree of the folder to read and write, in place of the folder's own checkout: sent with every request beside the folder. */
    workspaceId?: WorkspaceId;
    /** For tests: how long a reconnect of the watch waits. */
    sleep?: (ms: number) => Promise<void>;
    /** For tests: the WebSocket implementation used for watches. */
    WebSocket?: typeof WebSocket;
    watchStatus?: (id: symbol, status: 'connected' | 'unavailable' | 'stopped') => void;
    observeResponse?: (response: Response) => Response;
}

const WATCH_RECONNECT_MIN_MS = 500;
const WATCH_RECONNECT_MAX_MS = 10_000;
/** A connection that drops straight away has not recovered the watch. */
const WATCH_STABLE_MS = 3_000;
/** Twice the daemon's heartbeat (15 s): a watch silent for this long is taken as hung and opened again. */
const WATCH_IDLE_MS = 30_000;

/** File watches use WebSockets so they cannot occupy Chromium's HTTP request pool. */
function openWatchSocket(
    url: string,
    token: string,
    signal: AbortSignal,
    Socket: typeof WebSocket
): Promise<ReadableStream<Uint8Array>> {
    return new Promise((resolve, reject) => {
        const socket = new Socket(url, ['clowdy.fs-watch.v1', terminalTokenProtocol(token)]);
        const encoder = new TextEncoder();
        let opened = false;
        let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
        const abort = () => socket.close();
        const timer = setTimeout(abort, WATCH_IDLE_MS);
        const cleanup = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', abort);
        };
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();

        socket.onopen = () => {
            clearTimeout(timer);
            opened = true;
            resolve(
                new ReadableStream<Uint8Array>({
                    start(value) {
                        controller = value;
                    },
                    cancel() {
                        controller = undefined;
                        cleanup();
                        socket.close();
                    },
                })
            );
        };
        socket.onmessage = event => {
            if (typeof event.data === 'string') controller?.enqueue(encoder.encode(event.data));
        };
        socket.onerror = () => {
            /* close follows */
        };
        socket.onclose = () => {
            cleanup();
            if (opened) {
                controller?.close();
                controller = undefined;
            } else reject(new Error('The file watch connection could not be opened'));
        };
    });
}

interface ErrorBody {
    error?: {
        code?: unknown;
        message?: unknown;
        details?: { reason?: unknown; path?: unknown; currentVersion?: unknown };
    };
}

/** What a refused request is to the file manager: the code it acts on, with the daemon's own words. */
function refusal(status: number, body: ErrorBody | undefined, path: string): FileSystemError {
    const { code, message, details } = body?.error ?? {};
    const text = typeof message === 'string' ? message : `The daemon answered ${status}`;
    const failed = (
        fileSystemCode: FileSystemErrorCode,
        options: { path?: string; currentVersion?: string | null } = { path }
    ) => new FileSystemError(fileSystemCode, text, options);

    if (status === 404 || code === 'not_found') return failed('NotFound');

    if (details?.reason === 'exists')
        return failed('Exists', { path: typeof details.path === 'string' ? details.path : path });

    if (details?.reason === 'version')
        return failed('Conflict', {
            path,
            currentVersion: typeof details.currentVersion === 'string' ? details.currentVersion : null,
        });

    if (details?.reason === 'outside' || details?.reason === 'permission' || status === 403)
        return failed('NoPermission');

    return failed('Unavailable');
}

/** The event a frame of the change stream carries, or nothing when the frame is not one: a frame that is not JSON, or has another shape, says nothing about the files. */
function watchEvent(data: string): WatchEvent | undefined {
    try {
        const event = JSON.parse(data) as { type?: unknown; changes?: unknown } | null;

        if (event?.type === 'resync') return { type: 'resync' };

        if (event?.type === 'changes' && Array.isArray(event.changes)) return event as WatchEvent;
    } catch {
        // Not JSON.
    }

    return undefined;
}

/** One folder of a project, through the daemon's `fs` routes (see `packages/protocol/src/fs.ts`). */
export class HttpFileSystem implements FileSystemProvider {
    readonly capabilities = {};

    readonly #options: HttpFileSystemOptions;
    readonly #resyncId = Symbol('file resync');
    readonly #watches = new Set<ReconnectingSocket>();

    constructor(options: HttpFileSystemOptions) {
        this.#options = options;
    }

    reportResyncStatus(status: 'pending' | 'complete' | 'stopped'): void {
        this.#options.watchStatus?.(
            this.#resyncId,
            status === 'pending' ? 'unavailable' : status === 'complete' ? 'connected' : 'stopped'
        );
    }

    async list(path = '', depth = Number.POSITIVE_INFINITY): Promise<FileEntry[]> {
        return this.#json('list', { path, ...(Number.isFinite(depth) ? { depth: String(depth) } : {}) }, path);
    }

    async findFiles(query: string): Promise<readonly string[]> {
        return this.#json('find', { query }, '');
    }

    async read(path: string, signal?: AbortSignal): Promise<FileContent> {
        const response = await this.#request('file', { path }, path, { signal });
        const version = response.headers.get(FS_VERSION_HEADER) ?? '';
        const bytes = new Uint8Array(await (this.#options.observeResponse?.(response) ?? response).arrayBuffer());
        const text = decodeUtf8(bytes);

        return text === null ? { kind: 'binary', blob: new Blob([bytes]), version } : { kind: 'text', text, version };
    }

    async write(path: string, content: string | Blob, { expectedVersion }: WriteOptions = {}): Promise<string> {
        const headers: Record<string, string> = { 'content-type': 'application/octet-stream' };

        if (expectedVersion === null) headers['if-none-match'] = '*';
        else if (expectedVersion !== undefined) headers['if-match'] = expectedVersion;

        const response = await this.#request('file', { path }, path, { method: 'PUT', headers, body: content });

        return ((await (this.#options.observeResponse?.(response) ?? response).json()) as { version: string }).version;
    }

    async createDirectory(path: string): Promise<void> {
        await this.#post('folder', { path }, path);
    }

    async move(moves: readonly MoveOperation[], { overwrite }: OverwriteOptions = {}): Promise<void> {
        await this.#post('move', { moves, ...(overwrite ? { overwrite } : {}) }, moves[0]?.from ?? '');
    }

    async copy(copies: readonly MoveOperation[], { overwrite }: OverwriteOptions = {}): Promise<void> {
        await this.#post('copy', { copies, ...(overwrite ? { overwrite } : {}) }, copies[0]?.from ?? '');
    }

    async delete(paths: readonly string[]): Promise<void> {
        await this.#post('delete', { paths }, paths[0] ?? '');
    }

    /** Searches the contents of the folder's files on the daemon, which stops when `signal` aborts the request. A rejection's message is what the Search tab shows. */
    search = async (
        { query, matchCase, wholeWord, exclude }: SearchQuery,
        signal: AbortSignal
    ): Promise<SearchResult> => {
        return this.#json('search', undefined, '', { query, matchCase, wholeWord, exclude }, signal);
    };

    watch(listener: (event: WatchEvent) => void): () => void {
        const id = Symbol('file watch');
        const lifecycle = new ReconnectingSocket({
            connect: signal => this.#follow(listener, signal, id),
            disconnected: () => this.#options.watchStatus?.(id, 'unavailable'),
            diagnose: this.#options.diagnose,
            refreshToken: this.#options.refreshToken,
            minDelay: WATCH_RECONNECT_MIN_MS,
            maxDelay: WATCH_RECONNECT_MAX_MS,
            sleep: this.#options.sleep,
        });
        this.#watches.add(lifecycle);
        void lifecycle.run();
        return () => {
            lifecycle.close();
            this.#watches.delete(lifecycle);
            this.#options.watchStatus?.(id, 'stopped');
        };
    }

    wake(): void {
        for (const watch of this.#watches) watch.wake();
    }

    setToken(): void {
        for (const watch of this.#watches) watch.setToken();
    }

    close(): void {
        for (const watch of this.#watches) watch.close();
        this.#watches.clear();
    }

    #post(action: string, body: Record<string, unknown>, path: string, signal?: AbortSignal): Promise<unknown> {
        if (this.#options.rpc) return this.#json(action, undefined, path, body, signal);
        return this.#request(action, undefined, path, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ...this.#place(), ...body }),
            signal,
        });
    }

    async #json<T>(
        action: string,
        query: Record<string, string> | undefined,
        path: string,
        body?: Record<string, unknown>,
        signal?: AbortSignal
    ): Promise<T> {
        if (this.#options.rpc) {
            const search = query ? `?${new URLSearchParams({ ...this.#place(), ...query })}` : '';
            try {
                return await this.#options.rpc<T>(
                    body ? 'POST' : 'GET',
                    `${this.#options.route}/${action}${search}`,
                    body ? { ...this.#place(), ...body } : undefined,
                    signal
                );
            } catch (error) {
                if (signal?.aborted) throw error;
                const failure = error as {
                    status?: number;
                    code?: string;
                    message?: string;
                    details?: { reason?: unknown; path?: unknown; currentVersion?: unknown };
                };
                throw refusal(
                    failure.status ?? 503,
                    { error: { code: failure.code, message: failure.message, details: failure.details } },
                    path
                );
            }
        }
        const response = await this.#request(
            action,
            query,
            path,
            body
                ? {
                      method: 'POST',
                      headers: { 'content-type': 'application/json' },
                      body: JSON.stringify({ ...this.#place(), ...body }),
                      signal,
                  }
                : { signal }
        );
        if (response.status === 204) return undefined as T;
        return (await (this.#options.observeResponse?.(response) ?? response).json()) as T;
    }

    /** What names the folder, and the worktree of it when there is one: in the address of a read, a write, a list or the watch, in the body of the other writes. */
    #place(): Record<string, string> {
        const { folderId, workspaceId } = this.#options;

        return { folderId, ...(workspaceId !== undefined && { workspaceId }) };
    }

    /** A request to one route: `query` goes in the address with the place (a read, a write, the lists), without it the body names the place. */
    async #request(
        action: string,
        query: Record<string, string> | undefined,
        path: string,
        init: RequestInit = {}
    ): Promise<Response> {
        const { base, headers } = this.#options.target();
        const search = query ? `?${new URLSearchParams({ ...this.#place(), ...query })}` : '';
        let response: Response;

        try {
            response = await this.#options.fetch(`${base}${this.#options.route}/${action}${search}`, {
                ...init,
                headers: { ...headers, ...init.headers },
            });
        } catch (error) {
            // A request the caller gave up is not a failure of the daemon.
            if (init.signal?.aborted) throw error;

            throw new FileSystemError('Unavailable', 'The daemon cannot be reached', { path, cause: error });
        }

        if (!response.ok)
            throw refusal(
                response.status,
                (await (this.#options.observeResponse?.(response) ?? response).json().catch(() => undefined)) as
                    | ErrorBody
                    | undefined,
                path
            );

        return response;
    }

    /**
     * Follows the change stream, and again after it drops. Every stream starts with a `resync`: the daemon reads the folder's state when a stream opens, so
     * what changed between the manager's listing (made as the stream was being opened) and that moment, or while an earlier stream was down, is told by no change.
     */
    async #follow(listener: (event: WatchEvent) => void, signal: AbortSignal, id: symbol): Promise<boolean> {
        let stableTimer: ReturnType<typeof setTimeout> | undefined;
        let opened = false;
        let body: ReadableStream<Uint8Array> | undefined;
        try {
            const { base, headers } = this.#options.target();
            const token = /^Bearer (.*)$/i.exec(headers.authorization ?? '')?.[1] ?? '';
            const address = `${base.replace(/^http/, 'ws')}${this.#options.route}/watch-socket?${new URLSearchParams(this.#place())}`;
            body = await openWatchSocket(address, token, signal, this.#options.WebSocket ?? WebSocket);
            opened = true;
            if (signal.aborted) return opened;
            stableTimer = setTimeout(() => this.#options.watchStatus?.(id, 'connected'), WATCH_STABLE_MS);
            listener({ type: 'resync' });
            for await (const frame of readSse(body, WATCH_IDLE_MS, signal)) {
                if (signal.aborted) break;
                const event = watchEvent(frame.data);
                if (event) listener(event);
            }
        } catch {
            // The lifecycle decides whether to retry or wait for new credentials.
        } finally {
            clearTimeout(stableTimer);
            await body?.cancel().catch(() => undefined);
        }
        return opened;
    }
}
