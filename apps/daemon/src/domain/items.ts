import { chatsListingImagesOf } from '../db/chatOutputs';
import {
    canReusePendingSession,
    deleteItemsFrom,
    forgetItemRefs,
    getItem,
    insertItem,
    itemSeqOf,
    lastStorySeq,
    listItemPage,
    listItems,
    nextSeq,
    setItemRef,
    updateItemBody,
} from '../db/items';
import { deleteRuns, getStreamOwner, runsStartedAfter, setRunWork } from '../db/runs';
import { copyToolImages } from '../db/toolImages';
import { notFound, unavailable } from '../errors';
import { newId } from '../ids';

import type { StreamItem, StreamItemBody } from '@clowdy/protocol';
import type { StreamOwner } from '../db/runs';
import type { Store } from '../store';

/**
 * What the log keeps one event of per item (`Store.emit`): an item's event carries the whole item, so the newest says all that the ones before it said, and a streaming message that is
 * written out a hundred times leaves one event in the log. The stream of items stays in `stream_items`, which is what a client reads when it opens a run.
 */
const itemKey = (itemId: string) => `item:${itemId}`;

/**
 * Whether the items of `run` say what the app may offer on them (`canFork`, `canEdit`): only a chat's own orchestrator has messages of the person's to
 * edit and answers to fork (a sub-agent's stream is read-only), and only when its agent can fork at rewind points (`Store.forkable`).
 */
function offersRewind(store: Store, run: Omit<StreamOwner, 'id' | 'projectId'>): boolean {
    return run.role === 'orchestrator' && run.chatId !== undefined && store.forkable(run.engine);
}

/** The items of a run's stream after `after`, as a client reads them: with the flags of what the agent behind the run can do with them. */
export function streamItems(store: Store, runId: string, after: number): StreamItem[] {
    const run = getStreamOwner(store.db, runId);

    return listItems(store.db, runId, after, run !== undefined && offersRewind(store, run));
}

function historyHead(store: Store, runId: string) {
    store.db.query('INSERT OR IGNORE INTO history_state (run_id, epoch) VALUES (?, ?)').run(runId, crypto.randomUUID());
    const head = store.db.query('SELECT epoch, revision FROM history_state WHERE run_id = ?').get(runId) as {
        epoch: string;
        revision: number;
    };
    const run = getStreamOwner(store.db, runId);
    return { ...head, epoch: `${head.epoch}.${run && offersRewind(store, run) ? 'fork' : 'read'}` };
}

export function streamItemPage(store: Store, runId: string, before: number) {
    return store.read(() => {
        const run = getStreamOwner(store.db, runId);
        const head = historyHead(store, runId);
        return {
            ...listItemPage(store.db, runId, before, run !== undefined && offersRewind(store, run)),
            eventCursor: store.headCursor(),
            cursor: `${head.epoch}:${head.revision}`,
        };
    });
}

export function streamHistoryChanges(
    store: Store,
    runId: string,
    cursor: string | null
): import('@clowdy/protocol').HistoryChanges {
    return store.read(() => {
        const head = historyHead(store, runId);
        const [epoch, number, extra] = (cursor ?? '').split(':');
        const revision = Number(number);
        if (
            extra !== undefined ||
            epoch !== head.epoch ||
            !/^(0|[1-9][0-9]*)$/.test(number ?? '') ||
            !Number.isSafeInteger(revision) ||
            revision > head.revision ||
            revision < head.revision - 10000
        ) {
            return {
                changes: [],
                eventCursor: store.headCursor(),
                cursor: `${head.epoch}:${head.revision}`,
                more: false,
                reset: streamItems(store, runId, 0),
            };
        }
        const rows = store.db
            .query(
                'SELECT revision, data FROM history_changes WHERE run_id = ? AND revision > ? ORDER BY revision LIMIT 10000'
            )
            .all(runId, revision) as { revision: number; data: string }[];
        const through = rows.at(-1)?.revision ?? revision;
        const newest = new Map<string, number>();
        for (const row of rows) {
            const change = JSON.parse(row.data) as { itemId?: string };
            if (change.itemId) newest.set(change.itemId, row.revision);
        }
        const run = getStreamOwner(store.db, runId);
        let bytes = 0;
        const result = {
            changes: rows.flatMap<{ item: StreamItem } | { fromSeq: number }>(row => {
                const change = JSON.parse(row.data) as { itemId: string } | { fromSeq: number };
                if ('fromSeq' in change) return [change];
                if (newest.get(change.itemId) !== row.revision) return [];
                const item = run && streamItem(store, run, change.itemId);
                if (!item) return [];
                bytes += Buffer.byteLength(JSON.stringify(item));
                if (bytes > 8 * 1024 * 1024) throw unavailable('History recovery exceeds its memory limit');
                return [{ item }];
            }),
            eventCursor: through === head.revision ? store.headCursor() : undefined,
            cursor: `${head.epoch}:${through}`,
            more: through < head.revision,
        };
        if (Buffer.byteLength(JSON.stringify(result)) > 8 * 1024 * 1024)
            throw unavailable('History recovery exceeds its memory limit');
        return result;
    });
}

/** One item of a run's stream by its id, as a client reads it (with its flags); `undefined` when the run has no such item. */
export function streamItem(store: Store, run: StreamOwner, itemId: string): StreamItem | undefined {
    const seq = itemSeqOf(store.db, run.id, itemId);

    return seq === undefined ? undefined : getItem(store.db, run.id, seq, offersRewind(store, run));
}

/** Republishes the capabilities of an existing item when a pending message becomes editable or stops being so. */
export function publishItemFlags(store: Store, run: StreamOwner, itemId: string): void {
    const item = streamItem(store, run, itemId);
    if (item) store.emit(run.projectId, { type: 'stream.item', item }, itemKey(itemId));
}

/** Disconnects earlier messages from the old provider session without changing the conversation itself. */
export function forgetRewindPoints(store: Store, run: StreamOwner): void {
    const affected = forgetItemRefs(store.db, run.id, offersRewind(store, run));
    setRunWork(store.db, run.id, { pendingEditItemId: null });
    for (const id of affected) {
        publishItemFlags(store, run, id);
    }
}

/**
 * Copies stored items (`listItemsWithRefs`) into another run's stream as new rows: new ids, the same `seq`, time and rewind point, and `rewrite` says what
 * each body becomes. Answers the id of each item's copy. The copies are not published: the run is new, and a client reads its stream when it opens it. Call it inside a transaction.
 */
export function copyItems(
    store: Store,
    items: readonly { item: StreamItem; ref?: string }[],
    toRunId: string,
    rewrite: (body: StreamItemBody) => StreamItemBody
): Map<string, string> {
    const copies = new Map<string, string>();

    for (const { item, ref } of items) {
        const copy = { ...item, id: newId('itm'), runId: toRunId, body: rewrite(item.body) };
        insertItem(store.db, copy, ref);
        copyToolImages(store.db, item.id, copy.id);
        copies.set(item.id, copy.id);
    }

    return copies;
}

/**
 * Drops the items of a run's stream from `fromSeq` on, and the sub-agent runs they started (the runs whose call is one of the dropped tool items, and the
 * ones no call is recorded for that began after the first dropped item, each with its own sub-agents and streams), and announces it as one event
 * (`stream.truncated`) in the same transaction. The next item of the stream takes `fromSeq` again. Returns the items as they were stored, so the caller can
 * see what went (the files of the messages among them). Call it inside a transaction.
 */
export function cutStream(store: Store, run: StreamOwner, fromSeq: number): StreamItem[] {
    return store.tx(() => {
        const items = listItems(store.db, run.id, fromSeq - 1);
        const calls = items.flatMap(item => (item.body.kind === 'tool' ? [item.body.toolCallId] : []));
        const removedRunIds = items.length > 0 ? runsStartedAfter(store.db, run.id, calls, items[0].at) : [];
        const listing = chatsListingImagesOf(store.db, removedRunIds, { runId: run.id, seq: fromSeq });

        deleteItemsFrom(store.db, run.id, fromSeq);
        deleteRuns(store.db, removedRunIds);
        store.emit(run.projectId, { type: 'stream.truncated', runId: run.id, fromSeq, removedRunIds });
        for (const { projectId, chatId } of listing) store.emit(projectId, { type: 'chat.outputs.changed', chatId });

        return items;
    });
}

/**
 * Appends an item to a run's stream and publishes it. A new item holds no rewind point, so only a message of the person's can say more than its body: it
 * may open a turn (`canEdit`), which is read back as a client reads it.
 */
export function appendItem(store: Store, runId: string, body: StreamItemBody): StreamItem {
    return store.tx(() => {
        const run = getStreamOwner(store.db, runId);

        if (!run) {
            throw notFound('Run', runId);
        }

        const item: StreamItem = { id: newId('itm'), runId, seq: nextSeq(store.db, runId), at: Date.now(), body };

        const previousPending = run.stoppedPendingEditItemId;
        const invalidatesPending = previousPending && canReusePendingSession(store.db, runId, previousPending);

        insertItem(store.db, item);

        // Late stream activity makes the exceptional pending edit unavailable. Update the earlier row
        // as well as publishing the new one, even if the run has not started another turn.
        if (previousPending && invalidatesPending) {
            setRunWork(store.db, runId, { pendingEditItemId: null });
            publishItemFlags(store, run, previousPending);
        }

        const published =
            body.kind === 'user' && body.from === undefined && offersRewind(store, run)
                ? (getItem(store.db, runId, item.seq, true) as StreamItem)
                : item;

        store.emit(run.projectId, { type: 'stream.item', item: published }, itemKey(item.id));

        return published;
    });
}

/** Replaces the body of an existing item in place (streaming text, a tool changing state, an answered question). Its flags do not depend on its body. */
export function updateItem(store: Store, runId: string, seq: number, body: StreamItemBody): StreamItem {
    return store.tx(() => {
        const run = getStreamOwner(store.db, runId);
        const existing = run && getItem(store.db, runId, seq, offersRewind(store, run));

        if (!run || !existing) {
            throw notFound('Stream item', `${runId}#${seq}`);
        }

        return rewriteItem(store, run.projectId, existing, body);
    });
}

/**
 * `updateItem` for an item the caller holds as it was published (`appendItem`), with nothing read again: what a turn's writer does at every flush of
 * streaming text. The flags it holds stay right, since they do not depend on the body, and an item gets its rewind point only once it is written out whole.
 */
export function rewriteItem(store: Store, projectId: string, item: StreamItem, body: StreamItemBody): StreamItem {
    return store.tx(() => {
        if (!updateItemBody(store.db, item.runId, item.seq, body)) {
            throw notFound('Stream item', `${item.runId}#${item.seq}`);
        }

        const next = { ...item, body };

        store.emit(projectId, { type: 'stream.item', item: next }, itemKey(item.id));

        return next;
    });
}

/**
 * Keeps `ref`, the agent's own id of the message an `assistant` item says, as the rewind point of the turn that item ends, and publishes the item again
 * so a client sees what it can now offer. Only an item that ends the turn holds a point: it has to be the last of the stream's story (a note does not
 * count), since a point cuts the session after the message, and an item with a tool call or a steer after it would be cut in the middle of the turn.
 * Nothing happens for an item that holds no point after all.
 */
export function markRewindPoint(store: Store, runId: string, seq: number, ref: string): void {
    store.tx(() => {
        const run = getStreamOwner(store.db, runId);
        const existing = getItem(store.db, runId, seq);

        if (!run || existing?.body.kind !== 'assistant' || lastStorySeq(store.db, runId) !== seq) {
            return;
        }

        setItemRef(store.db, runId, seq, ref);

        // The point is not part of what a client reads; it changes what the item says only where the agent can fork.
        if (offersRewind(store, run)) {
            const item = getItem(store.db, runId, seq, true) as StreamItem;

            store.emit(run.projectId, { type: 'stream.item', item }, itemKey(item.id));
        }
    });
}
