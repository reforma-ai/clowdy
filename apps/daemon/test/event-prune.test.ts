import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { SSE_EVENT, SSE_RESYNC_EVENT } from '@clowdy/protocol';

import { openDatabase } from '../src/db/connection';
import { eventStream } from '../src/http/sse';
import { EVENT_RETENTION_MS, EventLogPruner } from '../src/maintenance/eventLog';
import { Store } from '../src/store';
import { cleanTempDirs, type Harness, startHarness, waitFor } from './helpers';

import type { EventLogPrunerOptions } from '../src/maintenance/eventLog';

afterAll(cleanTempDirs);

// A sweep says what it did in one line; the tests read the results instead.
beforeAll(() => {
    spyOn(console, 'info').mockImplementation(() => undefined);
});

const NOW = 10_000_000_000_000;
const DAY = 24 * 60 * 60_000;

/** An in-memory store whose log holds `count` events, one per `stepMs`, the last at `lastAt`. */
function logOf(count: number, lastAt: number, stepMs = 1000): Store {
    const store = new Store(openDatabase(':memory:'));

    insertEvents(store, count, lastAt, stepMs);

    return store;
}

function insertEvents(store: Store, count: number, lastAt: number, stepMs = 1000): void {
    const insert = store.db.query('INSERT INTO events (at, project_id, type, data) VALUES (?, ?, ?, ?)');

    store.db.transaction(() => {
        for (let index = 0; index < count; index++) {
            insert.run(lastAt - (count - 1 - index) * stepMs, 'prj_a', 'notice', '{"type":"notice"}');
        }
    })();
}

const pruner = (store: Store, options: EventLogPrunerOptions = {}) =>
    new EventLogPruner(store, { now: () => NOW, pauseMs: 0, ...options });

const cursors = (store: Store): number[] =>
    (store.db.query('SELECT cursor FROM events ORDER BY cursor').all() as { cursor: number }[]).map(row => row.cursor);

describe('the retention', () => {
    test('is three days', () => {
        expect(EVENT_RETENTION_MS).toBe(3 * DAY);
    });

    test('an event just outside it goes and one just inside it stays', async () => {
        const store = new Store(openDatabase(':memory:'));
        const cutoff = NOW - 3 * DAY;
        const insert = store.db.query('INSERT INTO events (at, project_id, type, data) VALUES (?, ?, ?, ?)');

        for (const at of [cutoff - 2, cutoff - 1, cutoff, cutoff + 1, NOW - 1000, NOW]) {
            insert.run(at, 'prj_a', 'notice', '{"type":"notice"}');
        }

        const result = await pruner(store, { retentionMs: 3 * DAY }).sweep();

        // The cutoff itself is kept: only events older than the retention go.
        expect(cursors(store)).toEqual([3, 4, 5, 6]);
        expect(result).toEqual({ deleted: 2, chunks: 1, reclaimedPages: 0, failed: false });
    });

    test('a log with nothing old is left alone', async () => {
        const store = logOf(50, NOW);
        const result = await pruner(store).sweep();

        expect(result).toEqual({ deleted: 0, chunks: 0, reclaimedPages: 0, failed: false });
        expect(cursors(store)).toHaveLength(50);
    });

    test('an empty log is left alone', async () => {
        const store = new Store(openDatabase(':memory:'));

        expect(await pruner(store).sweep()).toEqual({ deleted: 0, chunks: 0, reclaimedPages: 0, failed: false });
        expect(store.headCursor()).toBe(0);
        expect(store.floorCursor()).toBe(0);
    });
});

describe('the head of the log', () => {
    test('the newest event is never deleted, so the head holds when every event is older than the cutoff', async () => {
        const store = logOf(2500, NOW - 10 * DAY);
        const head = store.headCursor();

        const result = await pruner(store).sweep();

        expect(result.deleted).toBe(2499);
        expect(cursors(store)).toEqual([head]);
        expect(store.headCursor()).toBe(head);
        expect(store.floorCursor()).toBe(head - 1);

        // The next event goes on from the head: no cursor is used twice.
        const event = store.tx(() => store.emit('prj_a', { type: 'notice', level: 'info', text: 'after' }));

        expect(event.cursor).toBe(head + 1);
        expect(store.headCursor()).toBe(head + 1);
    });

    test('a log with no row left still reports the head it had', () => {
        const store = logOf(40, NOW);
        const head = store.headCursor();

        store.db.run('DELETE FROM events');

        expect(store.headCursor()).toBe(head);
        // Nothing can be resumed from before the head: there is nothing to replay.
        expect(store.floorCursor()).toBe(head);
    });

    test('the floor is the cursor before the oldest event kept', async () => {
        const store = logOf(100, NOW - 4 * DAY, 10);

        expect(store.floorCursor()).toBe(0);

        insertEvents(store, 10, NOW);
        await pruner(store).sweep();

        expect(store.floorCursor()).toBe(100);
        expect(store.headCursor()).toBe(110);
    });
});

describe('a backlog', () => {
    test('is worked off in chunks, and the event loop is served in between', async () => {
        const store = logOf(5500, NOW - 5 * DAY, 1);

        insertEvents(store, 10, NOW);

        const chunks: { deleted: number; checkpoint?: boolean }[] = [];
        let ticks = 0;
        const timer = setInterval(() => ticks++, 1);
        const result = await new EventLogPruner(store, {
            now: () => NOW,
            chunkRows: 1000,
            pauseMs: 2,
            onChunk: chunk => chunks.push(chunk),
        }).sweep();

        clearInterval(timer);

        expect(result).toEqual({ deleted: 5500, chunks: 6, reclaimedPages: 0, failed: false });
        expect(chunks.filter(chunk => !chunk.checkpoint).map(chunk => chunk.deleted)).toEqual([
            1000, 1000, 1000, 1000, 1000, 500,
        ]);
        // A checkpoint of its own follows each chunk, never inside one.
        expect(chunks.map(chunk => chunk.checkpoint === true)).toEqual(chunks.map((_, index) => index % 2 === 1));
        expect(ticks).toBeGreaterThan(0);
        expect(cursors(store)).toHaveLength(10);
    });

    test('a log with holes in it (another pass deleted rows from the middle, the oldest ones too) is no obstacle', async () => {
        const store = logOf(3000, NOW - 5 * DAY, 1);

        insertEvents(store, 5, NOW);
        // The way the purge of the events of deleted chats leaves it: the oldest rows gone, and every third row after them.
        store.db.run('DELETE FROM events WHERE cursor <= 40 OR cursor % 3 = 0');

        const before = cursors(store).length;
        const result = await pruner(store, { chunkRows: 500 }).sweep();

        // What is left is what is recent: the five events of now, less the one the pass took (cursor 3003).
        expect(result.failed).toBe(false);
        expect(cursors(store)).toEqual([3001, 3002, 3004, 3005]);
        expect(result.deleted).toBe(before - 4);
        expect(store.headCursor()).toBe(3005);
        expect(store.floorCursor()).toBe(3000);
    });

    test('puts back the checkpoint setting it took over', async () => {
        const store = logOf(3000, NOW - 5 * DAY, 1);
        const read = () =>
            (store.db.query('PRAGMA wal_autocheckpoint').get() as { wal_autocheckpoint: number }).wal_autocheckpoint;
        const before = read();

        insertEvents(store, 5, NOW);
        await pruner(store, { chunkRows: 1000 }).sweep();

        expect(read()).toBe(before);
    });

    test('one failing chunk ends that sweep, and the next sweep goes on', async () => {
        const store = logOf(3500, NOW - 5 * DAY, 1);
        const error = spyOn(console, 'error').mockImplementation(() => undefined);

        insertEvents(store, 10, NOW);
        // The second chunk holds cursor 1500: its DELETE fails as a whole, and the first one stays done.
        store.db.run(
            `CREATE TRIGGER block BEFORE DELETE ON events WHEN OLD.cursor = 1500 BEGIN SELECT RAISE(ABORT, 'blocked'); END`
        );

        const failing = pruner(store, { chunkRows: 1000 });
        const first = await failing.sweep();

        expect(first).toEqual({ deleted: 1000, chunks: 1, reclaimedPages: 0, failed: true });
        expect(cursors(store)[0]).toBe(1001);
        expect(error).toHaveBeenCalledTimes(1);
        // The log says what failed, never what an event held.
        expect(String(error.mock.calls[0][0])).toContain('blocked');

        // The same pruner, a later sweep, the cause gone.
        store.db.run('DROP TRIGGER block');

        expect(await failing.sweep()).toEqual({ deleted: 2500, chunks: 3, reclaimedPages: 0, failed: false });
        expect(cursors(store)).toHaveLength(10);

        error.mockRestore();
    });

    test('a sweep on a database that was closed reports a failure and does not throw', async () => {
        const store = logOf(10, NOW - 5 * DAY, 1);
        const error = spyOn(console, 'error').mockImplementation(() => undefined);

        store.db.close();

        expect(await pruner(store).sweep()).toEqual({ deleted: 0, chunks: 0, reclaimedPages: 0, failed: true });
        error.mockRestore();
    });

    test('a sweep that is asked for while one runs shares it', async () => {
        const store = logOf(3000, NOW - 5 * DAY, 1);

        insertEvents(store, 5, NOW);

        const sweeper = pruner(store, { chunkRows: 1000, pauseMs: 1 });
        const [one, two] = await Promise.all([sweeper.sweep(), sweeper.sweep()]);

        expect(one).toBe(two);
        expect(one.deleted).toBe(3000);
    });
});

describe('the schedule', () => {
    test('sweeps after the start delay and then on its interval, and stops when told to', async () => {
        const store = logOf(20, NOW - 5 * DAY, 1);
        let now = NOW;

        insertEvents(store, 3, NOW);

        const sweeper = pruner(store, { startDelayMs: 20, intervalMs: 30, now: () => now });

        sweeper.start();

        // Nothing happens before the delay.
        expect(cursors(store)).toHaveLength(23);

        await waitFor(() => cursors(store).length === 3, 'the first sweep');

        // Time passes: the three are old by the next sweep, which keeps the newest event.
        now = NOW + 4 * DAY;
        insertEvents(store, 2, now);
        await waitFor(() => cursors(store).length === 2, 'the second sweep');

        await sweeper.stop();
        now = NOW + 8 * DAY;
        insertEvents(store, 2, now);
        await Bun.sleep(100);

        expect(cursors(store)).toHaveLength(4);
    });

    test('stop ends a sweep between two chunks', async () => {
        const store = logOf(5000, NOW - 5 * DAY, 1);

        insertEvents(store, 5, NOW);

        let sweeper: EventLogPruner;
        const seen: number[] = [];

        sweeper = new EventLogPruner(store, {
            now: () => NOW,
            chunkRows: 100,
            pauseMs: 50,
            onChunk: chunk => {
                if (!chunk.checkpoint) seen.push(chunk.deleted);
                if (seen.length === 2) void sweeper.stop();
            },
        });

        const result = await sweeper.sweep();

        expect(result.deleted).toBe(200);
        expect(cursors(store)).toHaveLength(4805);
    });
});

describe('a client that resumes from a pruned cursor', () => {
    let h: Harness;

    beforeEach(async () => {
        h = await startHarness();
    });

    afterEach(() => h.stop());

    /** Every event the harness holds is older than the cutoff but the newest. */
    const pruneAll = () =>
        new EventLogPruner(h.store, { retentionMs: 0, now: () => Date.now() + 60_000, pauseMs: 0 }).sweep();

    test('gets 410 that says the cursor is older than the log, and one just at the floor does not', async () => {
        const { id } = h.openRepo();

        h.ok('chat.create', { projectId: id, title: 'one' });
        h.ok('chat.create', { projectId: id, title: 'two' });

        const head = h.store.headCursor();
        const result = await pruneAll();

        expect(result.deleted).toBe(head - 1);

        const gone = await h.fetch('/v1/events?cursor=0');

        expect(gone.status).toBe(410);
        expect(await gone.json()).toMatchObject({
            ok: false,
            error: { code: 'invalid', details: { reason: 'pruned', cursor: 0, oldest: head, head } },
        });
        expect((await h.fetch('/v1/events', { headers: { 'last-event-id': String(head - 2) } })).status).toBe(410);

        // The cursor before the oldest event is still a place the log can be followed from.
        const resumed = await h.fetch(`/v1/events?cursor=${head - 1}`);

        expect(resumed.status).toBe(200);
        await resumed.body?.cancel();
    });

    test('a cursor ahead of the head says so', async () => {
        h.openRepo();

        const gone = await h.fetch('/v1/events?cursor=999999');

        expect(gone.status).toBe(410);
        expect(await gone.json()).toMatchObject({
            error: { details: { reason: 'ahead', cursor: 999999, head: h.store.headCursor() } },
        });
    });

    test('a snapshot after the prune still hands out a cursor that can be followed', async () => {
        const { id } = h.openRepo();

        h.ok('chat.create', { projectId: id, title: 'one' });
        await pruneAll();

        const snapshot = (await (await h.fetch('/v1/snapshot')).json()) as { cursor: number };

        expect(snapshot.cursor).toBe(h.store.headCursor());

        const resumed = await h.fetch(`/v1/events?cursor=${snapshot.cursor}`);

        expect(resumed.status).toBe(200);
        await resumed.body?.cancel();
    });
});

describe('a stream that is replaying when the pruner passes it', () => {
    const decoder = new TextDecoder();

    /** Reads `count` chunks of the stream as text. */
    async function read(reader: ReadableStreamDefaultReader<Uint8Array>, count: number): Promise<string[]> {
        const chunks: string[] = [];

        for (let index = 0; index < count; index++) {
            const { value, done } = await reader.read();

            if (done) break;

            chunks.push(decoder.decode(value));
        }

        return chunks;
    }

    test('ends with the resync frame instead of skipping events', async () => {
        const store = logOf(500, NOW, 1);
        const reader = eventStream(store, 0, undefined, 50).getReader();

        // The retry line and the first 100 events of the first batch (200): the stream is replaying, and its position is the end of that batch.
        const first = await read(reader, 101);

        expect(first[0]).toBe('retry: 2000\n\n');
        expect(first.at(-1)).toContain('id: 100\n');

        // The pruner takes the first 300 events while the consumer is slow.
        await pruner(store, { now: () => NOW + 4 * DAY }).sweep();
        expect(store.floorCursor()).toBeGreaterThan(200);

        const rest = await read(reader, 1000);
        const ids = rest.flatMap(chunk => [...chunk.matchAll(/^id: (\d+)$/gm)].map(match => Number(match[1])));
        const last = rest.at(-1) as string;

        // What was already read for the batch goes out; nothing after it does, and the end says why.
        expect(ids).toEqual(Array.from({ length: 100 }, (_, index) => 101 + index));
        expect(last.startsWith(`event: ${SSE_RESYNC_EVENT}\n`)).toBe(true);
        expect(last).not.toContain(`event: ${SSE_EVENT}`);

        const details = JSON.parse(/^data: (.*)$/m.exec(last)?.[1] as string);

        expect(details).toMatchObject({ reason: 'pruned', cursor: 200, head: 500 });
        expect(details.oldest).toBeGreaterThan(201);
        expect((await reader.read()).done).toBe(true);
    });

    test('a stream that keeps up is not touched, and a live one goes on after a sweep', async () => {
        const store = logOf(10, NOW - 5 * DAY, 1);

        insertEvents(store, 5, NOW);

        const reader = eventStream(store, store.headCursor(), undefined, 50).getReader();

        expect((await read(reader, 1))[0]).toBe('retry: 2000\n\n');

        await pruner(store).sweep();

        const next = read(reader, 1);

        store.tx(() => store.emit('prj_a', { type: 'notice', level: 'info', text: 'live' }));

        expect((await next)[0]).toContain(`id: ${store.headCursor()}\n`);
        await reader.cancel();
    });
});
