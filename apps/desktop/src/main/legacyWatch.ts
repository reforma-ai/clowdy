import type { DesktopBridge } from '../shared/bridge';

interface WatchInput {
    id: string;
    route: string;
    folderId: string;
    workspaceId?: string;
}

interface WatchSender {
    id: number;
    isDestroyed(): boolean;
    on(event: 'destroyed' | 'did-start-navigation', listener: (...args: any[]) => void): unknown;
    removeListener(event: 'destroyed' | 'did-start-navigation', listener: (...args: any[]) => void): unknown;
}

interface Watch {
    controller: AbortController;
    reader?: ReadableStreamDefaultReader<Uint8Array>;
    decoder: TextDecoder;
    reading: boolean;
    cleanup: () => void;
}

/** SSE is opened by Node, independently of Chromium's per-origin request pool. Reads are pulled over IPC. */
export class LegacyWatches {
    readonly #watches = new Map<number, Map<string, Watch>>();

    constructor(
        readonly daemon: () => Promise<DesktopBridge['daemon']>,
        readonly fetchImpl: typeof fetch = fetch
    ) {}

    async open(sender: WatchSender, raw: unknown): Promise<void> {
        const input = parseInput(raw);
        const watches = this.#watches.get(sender.id) ?? new Map<string, Watch>();
        if (watches.has(input.id)) throw new Error('Watch already exists');
        this.#watches.set(sender.id, watches);
        const controller = new AbortController();
        const stop = () => this.close(sender, input.id);
        const navigate = (_event: unknown, _url: string, _inPlace: boolean, isMainFrame: boolean) => {
            if (isMainFrame) stop();
        };
        const watch: Watch = {
            controller,
            decoder: new TextDecoder(),
            reading: false,
            cleanup: () => {
                sender.removeListener('destroyed', stop);
                sender.removeListener('did-start-navigation', navigate);
                watches.delete(input.id);
                if (watches.size === 0) this.#watches.delete(sender.id);
            },
        };
        watches.set(input.id, watch);
        sender.on('destroyed', stop);
        sender.on('did-start-navigation', navigate);
        const timer = setTimeout(() => controller.abort(), 30_000);
        try {
            const daemon = await this.daemon();
            if (!daemon || controller.signal.aborted || sender.isDestroyed()) throw new Error('Daemon unavailable');
            const base = new URL(daemon.url);
            if (
                !['http:', 'https:'].includes(base.protocol) ||
                base.username ||
                base.password ||
                base.search ||
                base.hash
            )
                throw new Error('Invalid daemon address');
            const url = new URL(input.route, base);
            if (url.origin !== base.origin) throw new Error('Invalid watch address');
            url.search = new URLSearchParams({
                folderId: input.folderId,
                ...(input.workspaceId !== undefined && { workspaceId: input.workspaceId }),
            }).toString();
            const response = await this.fetchImpl(url, {
                headers: { authorization: `Bearer ${daemon.token}`, accept: 'text/event-stream' },
                redirect: 'error',
                signal: controller.signal,
            });
            if (
                !response.ok ||
                !response.body ||
                !/^text\/event-stream(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? '')
            ) {
                await response.body?.cancel().catch(() => undefined);
                throw new Error('File watch unavailable');
            }
            if (controller.signal.aborted) {
                await response.body.cancel().catch(() => undefined);
                throw new Error('File watch cancelled');
            }
            watch.reader = response.body.getReader();
        } catch (error) {
            if (watches.get(input.id) === watch) this.close(sender, input.id);
            throw error;
        } finally {
            clearTimeout(timer);
        }
    }

    async read(sender: WatchSender, id: unknown): Promise<string | null> {
        const watch = this.#find(sender, id);
        if (!watch.reader || watch.reading) throw new Error('Watch is not ready');
        watch.reading = true;
        try {
            const chunk = await watch.reader.read();
            if (chunk.done) {
                if (this.#watches.get(sender.id)?.get(id as string) === watch) this.close(sender, id);
                return null;
            }
            if (chunk.value.byteLength > 1024 * 1024) throw new Error('File watch frame too large');
            return watch.decoder.decode(chunk.value, { stream: true });
        } catch (error) {
            if (this.#watches.get(sender.id)?.get(id as string) === watch) this.close(sender, id);
            throw error;
        } finally {
            watch.reading = false;
        }
    }

    close(sender: WatchSender, id: unknown): void {
        if (typeof id !== 'string') return;
        const watch = this.#watches.get(sender.id)?.get(id);
        if (!watch) return;
        watch.cleanup();
        watch.controller.abort();
        void watch.reader?.cancel().catch(() => undefined);
    }

    #find(sender: WatchSender, id: unknown): Watch {
        const watch = typeof id === 'string' ? this.#watches.get(sender.id)?.get(id) : undefined;
        if (!watch) throw new Error('Watch not found');
        return watch;
    }
}

function parseInput(value: unknown): WatchInput {
    if (!value || typeof value !== 'object') throw new Error('Invalid watch');
    const { id, route, folderId, workspaceId } = value as Record<string, unknown>;
    if (
        typeof id !== 'string' ||
        !/^[A-Za-z0-9-]{1,100}$/.test(id) ||
        typeof route !== 'string' ||
        typeof folderId !== 'string' ||
        !folderId ||
        folderId.length > 512 ||
        (workspaceId !== undefined && (typeof workspaceId !== 'string' || !workspaceId || workspaceId.length > 512))
    )
        throw new Error('Invalid watch');
    const match = /^\/v1\/projects\/([^/?#]+)\/fs\/watch$/.exec(route);
    if (!match) throw new Error('Invalid watch route');
    let project: string;
    try {
        project = decodeURIComponent(match[1]!);
    } catch {
        throw new Error('Invalid watch route');
    }
    if (!project || project === '.' || project === '..' || /[/\\]/.test(project))
        throw new Error('Invalid watch route');
    return { id, route, folderId, ...(workspaceId !== undefined && { workspaceId }) };
}

interface PendingRead {
    controller: AbortController;
    cleanup: () => void;
}

/** Fallback refresh reads are kept outside Chromium's pool and share a bounded worker queue. */
export class LegacyReads {
    readonly #reads = new Map<number, Map<string, PendingRead>>();
    readonly #queue: Array<() => void> = [];
    #active = 0;

    constructor(
        readonly daemon: () => Promise<DesktopBridge['daemon']>,
        readonly fetchImpl: typeof fetch = fetch
    ) {}

    async request(
        sender: WatchSender,
        raw: unknown,
        onProgress?: (id: string) => void
    ): Promise<{ status: number; version: string | null; body: Uint8Array }> {
        if (!raw || typeof raw !== 'object') throw new Error('Invalid file read');
        const value = raw as Record<string, unknown>;
        const route = typeof value.route === 'string' ? value.route : '';
        const action = /\/fs\/(list|file)$/.exec(route)?.[1];
        if (!action) throw new Error('Invalid file read');
        const input = parseInput({ ...value, route: route.replace(/\/(?:list|file)$/, '/watch') });
        const query = value.query;
        if (!query || typeof query !== 'object' || Array.isArray(query)) throw new Error('Invalid file read');
        const entries = Object.entries(query);
        if (
            entries.some(
                ([key, val]) =>
                    !['path', ...(action === 'list' ? ['depth'] : [])].includes(key) ||
                    typeof val !== 'string' ||
                    val.length > 4096
            )
        )
            throw new Error('Invalid file read');
        const reads = this.#reads.get(sender.id) ?? new Map<string, PendingRead>();
        if (reads.has(input.id)) throw new Error('File read already exists');
        this.#reads.set(sender.id, reads);
        const controller = new AbortController();
        const stop = () => this.close(sender, input.id);
        const navigate = (_event: unknown, _url: string, _inPlace: boolean, isMainFrame: boolean) => {
            if (isMainFrame) stop();
        };
        let progressTimer: ReturnType<typeof setTimeout> | undefined;
        const pending: PendingRead = {
            controller,
            cleanup: () => {
                clearTimeout(progressTimer);
                sender.removeListener('destroyed', stop);
                sender.removeListener('did-start-navigation', navigate);
                reads.delete(input.id);
                if (reads.size === 0) this.#reads.delete(sender.id);
            },
        };
        reads.set(input.id, pending);
        sender.on('destroyed', stop);
        sender.on('did-start-navigation', navigate);
        let timer: ReturnType<typeof setTimeout> | undefined;
        let lastNotification = Number.NEGATIVE_INFINITY;
        const arm = () => {
            clearTimeout(timer);
            timer = setTimeout(() => controller.abort(), 30_000);
        };
        const notify = () => {
            progressTimer = undefined;
            if (controller.signal.aborted || sender.isDestroyed()) return;
            lastNotification = Date.now();
            try {
                onProgress?.(input.id);
            } catch {
                // A closing renderer cannot receive progress; the read's result is unchanged.
            }
        };
        const progressed = () => {
            if (controller.signal.aborted) throw new Error('File read cancelled');
            arm();
            const remaining = 1000 - (Date.now() - lastNotification);
            if (remaining <= 0) {
                clearTimeout(progressTimer);
                notify();
            } else if (progressTimer === undefined) progressTimer = setTimeout(notify, remaining);
        };
        // Waiting in the shared queue has its own deadline; once running, the
        // deadline tracks network inactivity rather than total transfer time.
        arm();
        let release: (() => void) | undefined;
        try {
            release = await this.#acquire(controller.signal);
            arm();
            const daemon = await abortable(this.daemon(), controller.signal);
            if (!daemon || sender.isDestroyed()) throw new Error('Daemon unavailable');
            const base = new URL(daemon.url);
            if (
                !['http:', 'https:'].includes(base.protocol) ||
                base.username ||
                base.password ||
                base.search ||
                base.hash
            )
                throw new Error('Invalid daemon address');
            const url = new URL(route, base);
            if (url.origin !== base.origin) throw new Error('Invalid file read');
            url.search = new URLSearchParams({
                ...(Object.fromEntries(entries) as Record<string, string>),
                folderId: input.folderId,
                ...(input.workspaceId !== undefined && { workspaceId: input.workspaceId }),
            }).toString();
            const response = await this.fetchImpl(url, {
                headers: { authorization: `Bearer ${daemon.token}` },
                redirect: 'error',
                signal: controller.signal,
            });
            progressed();
            const reader = response.body?.getReader();
            const chunks: Uint8Array[] = [];
            let length = 0;
            try {
                if (reader) {
                    for (;;) {
                        const chunk = await reader.read();
                        if (chunk.done) break;
                        if (chunk.value.byteLength > 0) progressed();
                        length += chunk.value.byteLength;
                        if (length > 64 * 1024 * 1024) throw new Error('File read too large');
                        chunks.push(chunk.value);
                    }
                }
            } finally {
                await reader?.cancel().catch(() => undefined);
            }
            if (controller.signal.aborted) throw new Error('File read cancelled');
            const body = new Uint8Array(length);
            let offset = 0;
            for (const chunk of chunks) {
                body.set(chunk, offset);
                offset += chunk.byteLength;
            }
            return { status: response.status, version: response.headers.get('x-clowdy-version'), body };
        } finally {
            clearTimeout(timer);
            release?.();
            if (reads.get(input.id) === pending) pending.cleanup();
        }
    }

    close(sender: WatchSender, id: unknown): void {
        if (typeof id !== 'string') return;
        const pending = this.#reads.get(sender.id)?.get(id);
        if (!pending) return;
        pending.cleanup();
        pending.controller.abort();
    }

    async #acquire(signal: AbortSignal): Promise<() => void> {
        if (signal.aborted) throw new Error('File read cancelled');
        if (this.#active >= 4) {
            if (this.#queue.length >= 1024) throw new Error('Too many file reads');
            await new Promise<void>((resolve, reject) => {
                const ready = () => {
                    signal.removeEventListener('abort', cancel);
                    resolve();
                };
                const cancel = () => {
                    const index = this.#queue.indexOf(ready);
                    if (index >= 0) this.#queue.splice(index, 1);
                    reject(new Error('File read cancelled'));
                };
                this.#queue.push(ready);
                signal.addEventListener('abort', cancel, { once: true });
            });
        } else this.#active++;
        return () => {
            const next = this.#queue.shift();
            if (next) next();
            else this.#active--;
        };
    }
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
        if (signal.aborted) return reject(new Error('File read cancelled'));
        const cancel = () => reject(new Error('File read cancelled'));
        signal.addEventListener('abort', cancel, { once: true });
        promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
    });
}
