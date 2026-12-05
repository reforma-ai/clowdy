import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';

import { openDatabase } from '../src/db/connection';
import { upsertRun } from '../src/db/runs';
import { appendItem, cutStream, markRewindPoint, streamItems, updateItem } from '../src/domain/items';
import { eventStream, resumeRefusal } from '../src/http/sse';
import { TurnWriter } from '../src/runs/writer';
import { Store } from '../src/store';
import { cleanTempDirs, type Harness, startHarness, tempDir } from './helpers';

import type { ClowdyEvent, StreamItem } from '@clowdy/protocol';

afterAll(cleanTempDirs);

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

/** What a client keeps of a run's stream, the way `RunStream` of the app does: an item by its id, a cut from a number on. */
class Client {
    items = new Map<string, StreamItem>();

    apply({ data }: ClowdyEvent): void {
        if (data.type === 'stream.item') {
            this.items.set(data.item.id, data.item);
        } else if (data.type === 'stream.truncated') {
            for (const [id, item] of this.items)
                if (item.runId === data.runId && item.seq >= data.fromSeq) this.items.delete(id);
        }
    }

    /** The items as the stream shows them, in `seq` order. */
    get shown(): StreamItem[] {
        return [...this.items.values()].sort((a, b) => a.seq - b.seq);
    }

    clone(): Client {
        const copy = new Client();

        copy.items = new Map(this.items);

        return copy;
    }
}

async function setup() {
    const h = await startHarness();

    harnesses.push(h);

    const project = h.openRepo();
    const { chat } = h.ok('chat.create', { projectId: project.id });
    const run = {
        id: 'run_supersede',
        projectId: project.id,
        rootRunId: 'run_supersede',
        chatId: chat.id,
        role: 'orchestrator' as const,
        name: 'Orchestrator 01',
        summary: '',
        status: 'running' as const,
        engine: 'fake',
        createdAt: Date.now(),
    };

    upsertRun(h.store.db, run);
    // The agent can fork, so the items carry the flags a rewind point sets: they travel in the newest event too.
    h.store.forkable = () => true;

    return { h, run, store: h.store };
}

/** A small generator that gives the same text every run. */
function words(seed: number): () => string {
    let state = seed;

    return () => {
        state = (state * 1103515245 + 12345) % 2147483648;

        return `${'w'.repeat(1 + (state % 7))} `;
    };
}

const logged = (store: Store, type: string) =>
    (store.db.query('SELECT COUNT(*) AS n FROM events WHERE type = ?').get(type) as { n: number }).n;

describe('the log keeps the newest event of an item', () => {
    test('a streamed turn leaves one event per item, and a client that resumes from any point ends where one that stayed connected ends', async () => {
        const { run, store } = await setup();
        const next = words(7);
        // Every commit as a client that stays connected gets it: with every event, the superseded ones too.
        const connected = new Client();
        const afterCommits: { cursor: number; seen: Client }[] = [];
        const written = new Set<string>();
        let emitted = 0;

        store.subscribe(events => {
            for (const event of events) {
                connected.apply(event);

                if (event.data.type === 'stream.item') {
                    emitted++;
                    written.add(event.data.item.id);
                }
            }

            afterCommits.push({ cursor: events.at(-1)!.cursor, seen: connected.clone() });
        });

        const turn = (label: string) => {
            // No throttle: each piece is its own write, as a message that streams fast is.
            const writer = new TurnWriter(store, run, 0);

            for (let piece = 0; piece < 6; piece++) writer.reasoning(next().repeat(20), false);
            writer.reasoning('', true);

            for (let piece = 0; piece < 8; piece++) {
                writer.text(next().repeat(15), false);
                // A tool call in the middle ends the open message: the next text is another item.
                if (piece === 3) {
                    writer.tool({
                        type: 'tool',
                        toolCallId: `${label}-a`,
                        name: 'Read',
                        input: { path: 'a' },
                        state: 'running',
                    });
                    writer.tool({
                        type: 'tool',
                        toolCallId: `${label}-b`,
                        name: 'Bash',
                        input: { command: 'b' },
                        state: 'running',
                    });
                    writer.tool({
                        type: 'tool',
                        toolCallId: `${label}-a`,
                        name: 'Read',
                        input: { path: 'a' },
                        state: 'done',
                        output: next().repeat(30),
                    });
                }
            }

            writer.text('', true, `msg-${label}`);
            // The second call never reported: the turn's end fails it.
            writer.finish();

            const point = writer.takePoint();

            if (point) markRewindPoint(store, run.id, point.seq, point.ref);
        };

        turn('one');
        // A steer of the person, and an answer to a question: events of items that are not streamed.
        const steer = appendItem(store, run.id, { kind: 'user', text: next().repeat(3) });
        updateItem(store, run.id, steer.seq, { kind: 'user', text: next().repeat(4) });
        turn('two');
        // An edit cuts the stream from the steer on; the turn that follows takes its numbers again.
        cutStream(
            store,
            { id: run.id, projectId: run.projectId, role: run.role, engine: run.engine, chatId: run.chatId },
            steer.seq
        );
        turn('three');

        const everything = store.eventsAfter(0, undefined, 1_000_000);
        const final = connected.shown;
        const fromDatabase = streamItems(store, run.id, 0);

        // The source of truth says what the connected client shows, flags included.
        expect(fromDatabase).toEqual(final);
        expect(final.length).toBeGreaterThan(6);
        expect(final.some(item => item.canFork)).toBe(true);

        // One event per item is left, the ones of the items the edit cut included, and the log holds a fraction of what was written.
        expect(logged(store, 'stream.item')).toBe(written.size);
        expect(written.size).toBeGreaterThan(final.length);
        expect(logged(store, 'stream.item')).toBeLessThan(emitted / 3);

        // A client that left after any commit, resumed from the cursor it had: it ends in the same state.
        expect(afterCommits.length).toBeGreaterThan(40);

        for (const { cursor, seen } of afterCommits) {
            const resumed = seen.clone();

            for (const event of store.eventsAfter(cursor, undefined, 1_000_000)) resumed.apply(event);

            expect(resumed.shown).toEqual(final);
        }

        // And one that never had anything, from the oldest cursor the log holds.
        const fresh = new Client();

        for (const event of everything) fresh.apply(event);

        expect(fresh.shown).toEqual(final);
    });

    test('the stream of events a client reads carries the newest event only, and a slow reader loses nothing it needed', async () => {
        const { run, store } = await setup();
        const writer = new TurnWriter(store, run, 0);
        const head = store.headCursor();

        for (let piece = 0; piece < 30; piece++) writer.text(`piece ${piece} `, false);

        writer.text('', true);

        const reader = eventStream(store, head, undefined).getReader();
        const decoder = new TextDecoder();
        const seen: ClowdyEvent[] = [];

        // The retry line, then the frames the log holds after the cursor the client had, up to the head.
        for (let chunk = 0; seen.at(-1)?.cursor !== store.headCursor(); chunk++) {
            const { value } = await reader.read();

            for (const line of decoder.decode(value).split('\n')) {
                if (line.startsWith('data: ')) seen.push(JSON.parse(line.slice(6)) as ClowdyEvent);
            }

            if (chunk > 50) throw new Error('the stream did not reach the head');
        }

        await reader.cancel();

        expect(seen).toHaveLength(1);
        expect(seen[0].data.type === 'stream.item' && seen[0].data.item.body).toMatchObject({
            kind: 'assistant',
            done: true,
        });
        expect(seen[0].cursor).toBe(store.headCursor());
    });

    test('a write that is refused before the commit leaves the log as it was, and the next write replaces the event that was committed', async () => {
        const { run, store } = await setup();
        const first = appendItem(store, run.id, { kind: 'assistant', text: 'one', done: false });
        const head = store.headCursor();

        store.beforeCommit = () => {
            throw new Error('refused');
        };

        expect(() => updateItem(store, run.id, first.seq, { kind: 'assistant', text: 'two', done: false })).toThrow(
            'refused'
        );

        store.beforeCommit = () => undefined;

        // The refused write rolled back with the row it had deleted: the first event is still there and the head did not move.
        expect(store.headCursor()).toBe(head);
        expect(logged(store, 'stream.item')).toBe(1);

        updateItem(store, run.id, first.seq, { kind: 'assistant', text: 'three', done: true });

        const items = store
            .eventsAfter(0, undefined, 100)
            .flatMap(event => (event.data.type === 'stream.item' ? [event.data.item] : []));

        expect(items).toHaveLength(1);
        expect(items[0].body).toEqual({ kind: 'assistant', text: 'three', done: true });
        expect(streamItems(store, run.id, 0)).toEqual(items);
    });

    test('after a restart, when the store has forgotten its keys, a client still ends where the one that stayed connected ends', async () => {
        const { run, store } = await setup();
        // The daemon starts again on the same database: a new store with no memory of the keys.
        const restarted = new Store(store.db);

        restarted.forkable = store.forkable;

        const connected = new Client();
        const seen: { cursor: number; client: Client }[] = [];
        const watch = (events: ClowdyEvent[]) => {
            for (const event of events) connected.apply(event);
            seen.push({ cursor: events.at(-1)!.cursor, client: connected.clone() });
        };

        store.subscribe(watch);
        restarted.subscribe(watch);

        const item = appendItem(store, run.id, { kind: 'assistant', text: 'a', done: false });

        updateItem(store, run.id, item.seq, { kind: 'assistant', text: 'ab', done: false });
        // The first write of the restarted store leaves the event before it: the log holds two events for the item for now.
        updateItem(restarted, run.id, item.seq, { kind: 'assistant', text: 'abc', done: false });
        expect(logged(store, 'stream.item')).toBe(2);
        updateItem(restarted, run.id, item.seq, { kind: 'assistant', text: 'abcd', done: true });
        expect(logged(store, 'stream.item')).toBe(2);

        const final = connected.shown;

        expect(streamItems(store, run.id, 0)).toEqual(final);
        expect(final[0].body).toEqual({ kind: 'assistant', text: 'abcd', done: true });

        for (const { cursor, client } of seen) {
            const resumed = client.clone();

            for (const event of store.eventsAfter(cursor, undefined, 100)) resumed.apply(event);

            expect(resumed.shown).toEqual(final);
        }
    });

    test('a rolled back transaction takes nothing from the log, and its cursor, which another event gets, is never mistaken for the item', async () => {
        const store = new Store(openDatabase(join(tempDir('supersede-rollback'), 'log.db')));
        const notice = (text: string) => ({ type: 'notice' as const, level: 'info' as const, text });
        const cursors = () =>
            (store.db.query('SELECT cursor FROM events ORDER BY cursor').all() as { cursor: number }[]).map(
                row => row.cursor
            );

        const first = store.tx(() => store.emit('prj_a', notice('first'), 'k'));

        expect(() =>
            store.tx(() => {
                const second = store.emit('prj_a', notice('second'), 'k');

                // The first event is gone inside the transaction, and comes back with the rollback.
                expect(cursors()).toEqual([second.cursor]);

                throw new Error('rolled back');
            })
        ).toThrow('rolled back');

        expect(cursors()).toEqual([first.cursor]);

        // The cursor the rolled back event had goes to an event with no key.
        const other = store.tx(() => store.emit('prj_a', notice('other')));

        expect(other.cursor).toBe(first.cursor + 1);

        const third = store.tx(() => store.emit('prj_a', notice('third'), 'k'));

        // The event of the key before it is gone, the other event stays: the number the rolled back event had was not remembered.
        expect(cursors()).toEqual([other.cursor, third.cursor]);
        store.db.close();
    });

    test('two events of a key in one transaction leave the second, and a key the store forgot leaves the event before it', async () => {
        const store = new Store(openDatabase(join(tempDir('supersede-keys'), 'log.db')));
        const notice = (text: string) => ({ type: 'notice' as const, level: 'info' as const, text });
        const count = () => (store.db.query('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n;

        store.tx(() => {
            store.emit('prj_a', notice('a'), 'k');
            store.emit('prj_a', notice('b'), 'k');
        });

        expect(count()).toBe(1);

        store.tx(() => store.emit('prj_a', notice('c'), 'k'));

        expect(count()).toBe(1);

        // More keys than the store remembers: the oldest are forgotten, and their next event only adds to the log.
        store.tx(() => {
            for (let index = 0; index < 4_200; index++) store.emit('prj_a', notice('x'), `other-${index}`);
        });
        store.tx(() => store.emit('prj_a', notice('d'), 'k'));

        expect(count()).toBe(4_200 + 2);
        // The ones it remembers are replaced as before.
        store.tx(() => store.emit('prj_a', notice('e'), 'other-4199'));

        expect(count()).toBe(4_200 + 2);
        store.db.close();
    });

    test('when the oldest event is the one replaced, a client from before it is told to resync, and the head never goes back', async () => {
        const store = new Store(openDatabase(join(tempDir('supersede-floor'), 'log.db')));
        const notice = (text: string) => ({ type: 'notice' as const, level: 'info' as const, text });
        const oldest = store.tx(() => store.emit('prj_a', notice('old'), 'k'));

        store.tx(() => store.emit('prj_a', notice('between')));

        const newest = store.tx(() => store.emit('prj_a', notice('new'), 'k'));

        expect(resumeRefusal(store, oldest.cursor - 1)).toMatchObject({ reason: 'pruned' });
        expect(resumeRefusal(store, oldest.cursor)).toBeUndefined();
        expect(store.headCursor()).toBe(newest.cursor);
        store.db.close();
    });
});
