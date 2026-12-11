import { decodeUtf8 } from '@clowdy/file-manager/paths';
import { FileSystemError } from '@clowdy/file-manager/provider';
import { FS_VERSION_HEADER, terminalTokenProtocol } from '@clowdy/protocol';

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

export interface HttpFileSystemOptions {
    watchTransport?: 'socket' | 'sse';
    /** The daemon's address and the headers that go with every request, asked for each request: the daemon may be replaced while the app runs. */
    target: () => { base: string; headers: Record<string, string> };
    fetch: typeof fetch;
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
    observeRead?: <T>(run: (progress: () => void) => Promise<T>) => Promise<T>;
}

const WATCH_RECONNECT_MIN_MS = 500;
const WATCH_RECONNECT_MAX_MS = 10_000;
/** A connection that drops straight away has not recovered the watch. */
const WATCH_STABLE_MS = 3_000;
/** Twice the daemon's heartbeat (15 s): a watch silent for this long is taken as hung and opened again. */
const WATCH_IDLE_MS = 30_000;

const sleepFor = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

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

/** The shell reads legacy SSE outside Chromium's shared HTTP connection pool. */
async function openLegacyWatch(
    bridge: NonNullable<NonNullable<Window['desktop']>['legacyWatch']>,
    route: string,
    place: { folderId: string; workspaceId?: string },
    signal: AbortSignal
): Promise<ReadableStream<Uint8Array>> {
    const id = crypto.randomUUID();
    let closed = false;
    const close = () => {
        if (closed) return;
        closed = true;
        signal.removeEventListener('abort', close);
        void bridge.close(id).catch(() => undefined);
    };
    signal.addEventListener('abort', close, { once: true });
    if (signal.aborted) {
        close();
        throw new Error('File watch cancelled');
    }
    try {
        await bridge.open({ id, route, ...place });
        if (closed) {
            await bridge.close(id).catch(() => undefined);
            throw new Error('File watch cancelled');
        }
        const encoder = new TextEncoder();
        return new ReadableStream<Uint8Array>({
            async pull(controller) {
                try {
                    const chunk = await bridge.read(id);
                    if (chunk === null) {
                        close();
                        controller.close();
                    } else controller.enqueue(encoder.encode(chunk));
                } catch (error) {
                    close();
                    controller.error(error);
                }
            },
            cancel: close,
        });
    } catch (error) {
        close();
        throw error;
    }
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
    readonly #legacyWatches = new Set<symbol>();
    readonly #legacyReads = new Set<string>();
    readonly #resyncId = Symbol('file resync');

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
        const response = await this.#request(
            'list',
            { path, ...(Number.isFinite(depth) ? { depth: String(depth) } : {}) },
            path
        );

        return (await (this.#options.observeResponse?.(response) ?? response).json()) as FileEntry[];
    }

    async findFiles(query: string): Promise<readonly string[]> {
        const response = await this.#request('find', { query }, '');

        return (await (this.#options.observeResponse?.(response) ?? response).json()) as string[];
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
        const response = await this.#post('search', { query, matchCase, wholeWord, exclude }, '', signal);

        return (await (this.#options.observeResponse?.(response) ?? response).json()) as SearchResult;
    };

    watch(listener: (event: WatchEvent) => void): () => void {
        const controller = new AbortController();
        const id = Symbol('file watch');

        void this.#follow(listener, controller.signal, id);

        return () => {
            controller.abort();
            this.#endLegacy(id);
            this.#options.watchStatus?.(id, 'stopped');
        };
    }

    #endLegacy(id: symbol): void {
        this.#legacyWatches.delete(id);
        if (this.#legacyWatches.size !== 0) return;
        const bridge = typeof window === 'undefined' ? undefined : window.desktop?.legacyWatch;
        if (bridge) for (const request of this.#legacyReads) void bridge.close(request).catch(() => undefined);
    }

    #post(action: string, body: Record<string, unknown>, path: string, signal?: AbortSignal): Promise<Response> {
        return this.#request(action, undefined, path, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ...this.#place(), ...body }),
            signal,
        });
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
            const bridge = typeof window === 'undefined' ? undefined : window.desktop?.legacyWatch;
            if (bridge?.request && query && (action === 'list' || action === 'file') && !init.method) {
                const id = crypto.randomUUID();
                const signal = init.signal;
                if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
                const cancel = () => void bridge.close(id).catch(() => undefined);
                signal?.addEventListener('abort', cancel, { once: true });
                this.#legacyReads.add(id);
                try {
                    const run = (progress: () => void) =>
                        bridge.request(
                            {
                                id,
                                route: `${this.#options.route}/${action}`,
                                ...this.#place(),
                                folderId: this.#options.folderId,
                                query,
                            },
                            progress
                        );
                    const result = await (this.#options.observeRead?.(run) ?? run(() => undefined));
                    response = new Response(new Uint8Array(result.body), {
                        status: result.status,
                        headers: result.version === null ? {} : { [FS_VERSION_HEADER]: result.version },
                    });
                } finally {
                    signal?.removeEventListener('abort', cancel);
                    this.#legacyReads.delete(id);
                }
            } else {
                response = await this.#options.fetch(`${base}${this.#options.route}/${action}${search}`, {
                    ...init,
                    headers: { ...headers, ...init.headers },
                });
            }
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
    async #follow(listener: (event: WatchEvent) => void, signal: AbortSignal, id: symbol): Promise<void> {
        const sleep = this.#options.sleep ?? sleepFor;
        let backoff = WATCH_RECONNECT_MIN_MS;

        while (!signal.aborted) {
            let stableTimer: ReturnType<typeof setTimeout> | undefined;
            try {
                const { base, headers } = this.#options.target();
                const token = /^Bearer (.*)$/i.exec(headers.authorization ?? '')?.[1] ?? '';
                const address = `${base.replace(/^http/, 'ws')}${this.#options.route}/watch-socket?${new URLSearchParams(this.#place())}`;
                let body: ReadableStream<Uint8Array>;
                if (this.#options.watchTransport === 'sse') {
                    const response = await this.#options.fetch(
                        `${base}${this.#options.route}/watch?${new URLSearchParams(this.#place())}`,
                        { headers: { ...headers, accept: 'text/event-stream' }, signal, redirect: 'error' }
                    );
                    if (!response.ok || !response.body) {
                        await response.body?.cancel();
                        throw new Error('File watch unavailable');
                    }
                    body = response.body;
                } else
                    try {
                        body = await openWatchSocket(address, token, signal, this.#options.WebSocket ?? WebSocket);
                    } catch (error) {
                        const bridge = typeof window === 'undefined' ? undefined : window.desktop?.legacyWatch;
                        if (!bridge || signal.aborted) throw error;
                        this.#options.watchStatus?.(id, 'unavailable');
                        body = await openLegacyWatch(
                            bridge,
                            `${this.#options.route}/watch`,
                            { folderId: this.#options.folderId, workspaceId: this.#options.workspaceId },
                            signal
                        );
                        this.#legacyWatches.add(id);
                    }
                if (signal.aborted) {
                    await body.cancel();
                    return;
                }
                stableTimer = setTimeout(() => this.#options.watchStatus?.(id, 'connected'), WATCH_STABLE_MS);

                try {
                    listener({ type: 'resync' });
                } catch (error) {
                    void body.cancel().catch(() => undefined);

                    throw error;
                }

                backoff = WATCH_RECONNECT_MIN_MS;

                for await (const frame of readSse(body, WATCH_IDLE_MS, signal)) {
                    if (signal.aborted) break;
                    const event = watchEvent(frame.data);

                    if (event) listener(event);
                }
            } catch {
                // Dropped or refused: the retry below.
            } finally {
                clearTimeout(stableTimer);
            }

            if (signal.aborted) return;

            this.#options.watchStatus?.(id, 'unavailable');
            await sleep(backoff);
            backoff = Math.min(backoff * 2, WATCH_RECONNECT_MAX_MS);
        }
    }
}
