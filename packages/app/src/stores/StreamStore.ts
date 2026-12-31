import { makeAutoObservable, observable, runInAction } from 'mobx';

import { displayError } from '../shared/i18nDaemon';

import type { RunId, StreamItem } from '@clowdy/protocol';
import type { Transport } from '../daemon/transport';

type PendingChange = ({ item: StreamItem } | { fromSeq: number }) & { cursor?: number };

export type StreamStatus = 'idle' | 'loading' | 'ready' | 'failed';

/** How many streams nobody shows are kept loaded, the latest let go kept: a chat opened again shortly is drawn at once. */
export const RELEASED_STREAMS_KEPT = 20;

/**
 * The items of one run, from an initial fetch and live `stream.item` upserts, merged by item id and
 * shown in `seq` order. A `stream.truncated` event cuts the stream from a number on (an edit of a message
 * rewrote the chat there). A chat reads the stream of its orchestrator run.
 *
 * An upsert costs the item, not the run: an update replaces its item, a new item goes in at its place in `seq` order. A view of the
 * whole list reads `items`; a view that draws each message on its own reads `ids` (a new list only when an item comes or goes) and
 * `item(id)` (one item), so a message that streams re-renders alone.
 */
export class RunStream {
    status: StreamStatus = 'idle';
    errorData: unknown = '';
    get error(): string {
        return displayError(this.errorData);
    }
    set error(value: unknown) {
        this.errorData = value;
    }
    olderBefore: number | undefined;
    loadingOlder = false;
    /** Counts live user-authored messages arriving after load, without waking readers on assistant chunks. */
    liveUserMessageCount = 0;
    /** The item ids in `seq` order. */
    readonly #ids = observable.array<string>([], { deep: false });
    readonly #byId = observable.map<string, StreamItem>({}, { deep: false });
    /** Live items and cuts that arrived while the fetch was in flight, in arrival order; they are newer than, or equal to, what it returns. */
    #pending: Array<({ item: StreamItem } | { fromSeq: number }) & { cursor?: number }> = [];
    /** Counts the fetches: only the latest one's answer is taken, so an earlier fetch that answers late does not bring back what it saw. */
    #fetches = 0;
    #cursor: string | undefined;
    #eventCursor = 0;
    #overflow = false;
    /** Spent by `retryFailed` until a fetch succeeds: a history whose fetch itself drops the connection must not drop it again on every reconnect. */
    #retried = false;
    #read: AbortController | undefined;
    #olderRead: AbortController | undefined;
    #olderPending: Array<({ item: StreamItem } | { fromSeq: number }) & { cursor?: number }> | undefined;
    readonly #entrances = observable.set<string>([], { deep: false });
    #rewrittenSeq: number | undefined;
    #firstEntrance = false;
    #entranceWatchers = 0;

    /** Live user messages waiting to be shown once. Fetched history never enters this set. */
    get entranceIds(): readonly string[] {
        return [...this.#entrances];
    }

    consumeEntrances(ids: readonly string[]): void {
        for (const id of ids) this.#entrances.delete(id);
    }

    /** A first send creates its run before a stream can observe the event. */
    markFirstEntrance(): void {
        this.#firstEntrance = true;
        this.#markFirstEntrance();
    }

    clearEntrances(): void {
        this.#entrances.clear();
        this.#firstEntrance = false;
    }

    /** Only a visible conversation receives live entrance markers. */
    watchEntrances(): () => void {
        this.#entranceWatchers++;
        return () => {
            this.#entranceWatchers--;
            if (this.#entranceWatchers === 0) {
                this.clearEntrances();
            }
        };
    }

    #markFirstEntrance(): void {
        if (!this.#firstEntrance || this.status !== 'ready') return;
        const first = this.items.find(item => item.body.kind === 'user');
        if (!first) return;
        this.#entrances.add(first.id);
        this.#firstEntrance = false;
    }

    constructor(
        readonly runId: RunId,
        private readonly transport: Transport
    ) {
        makeAutoObservable<RunStream, 'transport'>(this, { runId: false, transport: false, item: false });
    }

    /** The ids of the items in `seq` order: a new list when an item comes or goes, the same one while items only change. */
    get ids(): readonly string[] {
        return this.#ids.slice();
    }

    /** The items in `seq` order: a new list on every change. */
    get items(): StreamItem[] {
        return this.#ids.map(id => this.#byId.get(id)!);
    }

    /** One item, by id: a reader of it re-renders when that item changes, not when another does. */
    item(id: string): StreamItem | undefined {
        return this.#byId.get(id);
    }

    /** Fetches the items once; later calls do nothing unless the fetch failed. */
    async load(): Promise<void> {
        if (this.status === 'loading' || this.status === 'ready') return;

        await this.reload(true);
    }

    /** Fetches every item again, replacing what is shown, for a stream that may have missed events. */
    async reload(initial = false, recover = false): Promise<void> {
        this.#read?.abort();
        this.#olderRead?.abort();
        const read = new AbortController();
        this.#read = read;
        const fetchId = ++this.#fetches;

        this.status = 'loading';
        this.#overflow = false;
        this.#pending = [];

        try {
            let page: import('@clowdy/protocol').HistoryPage;
            let changes: import('@clowdy/protocol').HistoryChanges['changes'] | undefined;
            if (!initial && this.transport.getHistoryChanges) {
                let cursor = recover ? this.#cursor : undefined;
                changes = [];
                let reset: StreamItem[] | undefined;
                let eventCursor: number | undefined;
                const delta = await this.transport.getHistoryChanges(this.runId, cursor, read.signal);
                if (fetchId !== this.#fetches) return;
                if (delta.more) throw new Error('History recovery did not reach a finite snapshot');
                if (delta.reset) reset = delta.reset;
                changes = delta.changes;
                cursor = delta.cursor;
                eventCursor = delta.eventCursor;
                page = {
                    items: reset ?? this.items,
                    cursor,
                    eventCursor,
                    ...(reset === undefined && { before: this.olderBefore }),
                };
            } else {
                page =
                    initial && this.transport.getHistory
                        ? await this.transport.getHistory(this.runId, undefined, read.signal)
                        : { items: await this.transport.getItems({ runId: this.runId }, 0, read.signal) };
            }
            if (this.#overflow) throw new Error('History recovery queue exceeded its limit');
            const fetched = page.items;

            if (fetchId !== this.#fetches) return;

            runInAction(() => {
                this.#cursor = page.cursor;
                this.#eventCursor = page.eventCursor ?? 0;
                this.olderBefore = page.before;
                const sorted = [...fetched].sort((a, b) => a.seq - b.seq);

                this.#byId.replace(sorted.map(item => [item.id, item]));
                this.#ids.replace(sorted.map(item => item.id));
                changes?.forEach(change => ('item' in change ? this.#put(change.item) : this.#cut(change.fromSeq)));
                // Replayed in arrival order over the fetched state, so the newest version of an item wins and a cut takes what was cut after it.
                this.#pending
                    .splice(0)
                    .filter(change => change.cursor === undefined || change.cursor > this.#eventCursor)
                    .forEach(change => ('item' in change ? this.#put(change.item) : this.#cut(change.fromSeq)));
                this.status = 'ready';
                this.#retried = false;
                this.#markFirstEntrance();
                this.error = '';
            });
        } catch (error) {
            if (fetchId !== this.#fetches) return;

            runInAction(() => {
                this.status = 'failed';
                this.error = this.#overflow
                    ? 'History recovery queue exceeded its limit'
                    : error instanceof Error
                      ? error.message
                      : String(error);
            });
        }
    }

    /** After a reconnect: fetches again what failed, once until a fetch succeeds. */
    async retryFailed(): Promise<void> {
        if (this.status !== 'failed' || this.#retried) return;

        this.#retried = true;
        await this.reload(this.#cursor === undefined, true);
    }

    /** Older pages cannot override changes observed while the request was in flight. */
    async loadOlder(): Promise<void> {
        if (this.loadingOlder || this.olderBefore === undefined || !this.transport.getHistory) return;
        const generation = this.#fetches;
        const pending: Array<({ item: StreamItem } | { fromSeq: number }) & { cursor?: number }> = [];
        this.#olderPending = pending;
        const before = this.olderBefore;
        const read = new AbortController();
        this.#olderRead = read;
        this.#overflow = false;
        this.loadingOlder = true;
        this.error = '';
        try {
            const page = await this.transport.getHistory(this.runId, before, read.signal);
            if (this.#overflow) throw new Error('History recovery queue exceeded its limit');
            if (generation !== this.#fetches || this.status !== 'ready') return;
            runInAction(() => {
                for (const item of page.items) if (!this.#byId.has(item.id)) this.#put(item);
                pending.forEach(change => ('item' in change ? this.#put(change.item) : this.#cut(change.fromSeq)));
                this.olderBefore = page.before;
            });
        } catch (error) {
            if (generation !== this.#fetches || (read.signal.aborted && !this.#overflow)) return;
            runInAction(() => {
                this.error = this.#overflow
                    ? 'History recovery queue exceeded its limit'
                    : error instanceof Error
                      ? error.message
                      : String(error);
            });
        } finally {
            runInAction(() => {
                this.#olderPending = undefined;
                this.loadingOlder = false;
            });
        }
    }

    dispose(): void {
        this.status = 'idle';
        this.liveUserMessageCount = 0;
        this.#fetches++;
        this.#read?.abort();
        this.#olderRead?.abort();
    }

    /** A live item: inserted at its place, or replacing the earlier version of the same item. */
    upsert(item: StreamItem, cursor?: number): void {
        if (cursor !== undefined && cursor <= this.#eventCursor) return;
        if (this.#olderPending) this.#queue(this.#olderPending, { item, cursor });
        if ((this.status === 'loading' || this.status === 'ready') && item.body.kind === 'user') {
            if (item.seq === this.#rewrittenSeq) {
                this.#rewrittenSeq = undefined;
            } else if (!this.#byId.has(item.id)) {
                if (!item.body.from) this.liveUserMessageCount++;
                if (this.#entranceWatchers > 0) this.#entrances.add(item.id);
            }
        }
        if (this.status === 'loading') this.#queue(this.#pending, { item, cursor });
        else if (this.status === 'ready') this.#put(item);
    }

    /** The daemon dropped every item from `fromSeq` on: they go, the rest stays. The next item may take `fromSeq` under a new id. */
    truncate(fromSeq: number, cursor?: number): void {
        if (cursor !== undefined && cursor <= this.#eventCursor) return;
        if (this.#olderPending) this.#queue(this.#olderPending, { fromSeq, cursor });
        this.#rewrittenSeq = fromSeq;
        for (const id of this.#entrances) {
            const item = this.#byId.get(id);
            if (item && item.seq >= fromSeq) this.#entrances.delete(id);
        }
        if (this.status === 'loading') this.#queue(this.#pending, { fromSeq, cursor });
        else if (this.status === 'ready') this.#cut(fromSeq);
    }

    #queue(queue: PendingChange[], change: PendingChange): void {
        if (this.#overflow) return;
        if ('item' in change) {
            const previous = queue.findIndex(entry => 'item' in entry && entry.item.id === change.item.id);
            if (previous >= 0) queue.splice(previous, 1);
        }
        queue.push(change);
        if (queue.length > 1024 || new TextEncoder().encode(JSON.stringify(queue)).byteLength > 8 * 1024 * 1024) {
            queue.length = 0;
            this.#overflow = true;
            this.#read?.abort();
            this.#olderRead?.abort();
        }
    }

    #put(item: StreamItem): void {
        const known = this.#byId.get(item.id);

        if (known?.seq !== item.seq) {
            if (known) this.#ids.splice(this.#indexOf(known.seq), 1);

            this.#ids.splice(this.#indexOf(item.seq), 0, item.id);
        }

        this.#byId.set(item.id, item);
    }

    #cut(fromSeq: number): void {
        this.#ids.splice(this.#indexOf(fromSeq)).forEach(id => this.#byId.delete(id));
    }

    /** Where `seq` is, or goes, in `#ids`: the first place whose item's `seq` is not below it. */
    #indexOf(seq: number): number {
        let low = 0;
        let high = this.#ids.length;

        while (low < high) {
            const middle = (low + high) >>> 1;

            if (this.#byId.get(this.#ids[middle])!.seq < seq) low = middle + 1;
            else high = middle;
        }

        return low;
    }
}

/**
 * The streams the UI has opened, by run id. A view holds the stream it shows (`hold`, which `useRunStream` does); a stream nobody holds is kept
 * among the `RELEASED_STREAMS_KEPT` let go last and dropped after that, and a resync drops it at once instead of fetching it again. A dropped
 * stream is fetched again when it is shown again.
 */
export class StreamStore {
    readonly #streams = observable.map<RunId, RunStream>([], { deep: false });
    readonly #holds = new Map<RunStream, number>();
    /** The streams nobody holds, the one let go first first. */
    readonly #released = new Set<RunId>();

    constructor(private readonly transport: Transport) {}

    /** Returns an existing stream without creating or tracking a new entry (safe inside computed derivations). */
    peek(runId: RunId): RunStream | undefined {
        return this.#streams.get(runId);
    }

    /** The stream of a run. Creating it does not fetch: call `load()` (the `useRunStream` hook does). */
    of(runId: RunId): RunStream {
        const existing = this.#streams.get(runId);
        if (existing) return existing;

        const created = new RunStream(runId, this.transport);
        runInAction(() => {
            // Counted among the released until a view holds it, but nothing is dropped here: a render that asks for many new streams would drop one it asked
            // for first, and a view of the same run later in that render would get a second stream, while the first view held one the feed no longer updates.
            this.#streams.set(runId, created);
            this.#released.add(runId);
        });

        return created;
    }

    /** Keeps a stream loaded and current while it is shown. Call the function it returns when it is not shown any more. */
    hold(stream: RunStream): () => void {
        const { runId } = stream;

        // A stream let go between the render that asked for it and this hold comes back.
        if (!this.#streams.has(runId)) {
            runInAction(() => {
                this.#streams.set(runId, stream);
            });
        }

        this.#holds.set(stream, (this.#holds.get(stream) ?? 0) + 1);
        this.#released.delete(runId);

        let held = true;

        return () => {
            if (!held) return;

            held = false;

            const count = this.#holds.get(stream)! - 1;

            if (count > 0) return void this.#holds.set(stream, count);

            this.#holds.delete(stream);

            if (this.#streams.get(runId) === stream) this.#release(runId);
        };
    }

    applyItem(item: StreamItem, cursor?: number): void {
        this.#streams.get(item.runId)?.upsert(item, cursor);
    }

    applyTruncation(runId: RunId, fromSeq: number, cursor?: number): void {
        this.#streams.get(runId)?.truncate(fromSeq, cursor);
    }

    /** Drops the streams of runs that no longer exist. */
    forget(runIds: readonly RunId[]): void {
        if (runIds.length === 0) return;
        runInAction(() => {
            for (const runId of runIds) {
                this.#streams.get(runId)?.dispose();
                this.#streams.delete(runId);
                this.#released.delete(runId);
            }
        });
    }

    /** After a reconnect that needs no resync: a stream whose fetch the drop took would otherwise stay failed until the person retries. */
    retryFailed(): void {
        for (const stream of this.#streams.values()) void stream.retryFailed();
    }

    /** After a resync: every held stream may have missed items and is fetched again; the rest are dropped. */
    async reloadAll(): Promise<void> {
        this.forget([...this.#released]);
        await Promise.all(
            [...this.#streams.values()]
                .filter(stream => stream.status !== 'idle')
                .map(stream => stream.reload(false, true))
        );
        if ([...this.#streams.values()].some(stream => stream.status === 'failed'))
            throw new Error('History recovery failed');
    }

    dispose(): void {
        this.forget([...this.#streams.keys()]);
        this.#holds.clear();
    }

    #release(runId: RunId): void {
        this.#released.delete(runId);
        this.#released.add(runId);

        for (const oldest of this.#released) {
            if (this.#released.size <= RELEASED_STREAMS_KEPT) break;

            this.forget([oldest]);
        }
    }
}
