import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { failureReadId, MAX_PUSH_TITLE_LENGTH, questionReadId } from '@clowdy/protocol';

import { WorkerPushEvents } from '../src/backend/worker/pushEvents';
import { deleteChatAndRuns, getChat, upsertChat } from '../src/db/chats';
import { upsertChatReadState } from '../src/db/clientState';
import { openDatabase } from '../src/db/connection';
import { insertItem } from '../src/db/items';
import { upsertProject } from '../src/db/projects';
import { getRun, upsertRun } from '../src/db/runs';
import { setChatArchived } from '../src/domain/chats';
import { Store } from '../src/store';
import { cleanTempDirs, tempDir } from './helpers';

import type { BackendPushEvent, BackendPushRemoval, BackendPushSync, Chat, Project, Run } from '@clowdy/protocol';
import type { ChatOwner } from '../src/actor';

afterAll(cleanTempDirs);

const DELAY = 30;
const wait = () => Bun.sleep(DELAY * 3);

let store: Store;
let events: WorkerPushEvents;
let sent: BackendPushEvent[];
let removed: BackendPushRemoval[];
let snapshots: BackendPushSync[];

const watchPushes = () =>
    new WorkerPushEvents(store, event => sent.push(event), DELAY, {
        remove: event => removed.push(event),
        sync: event => snapshots.push(event),
    });

beforeEach(() => {
    store = new Store(openDatabase(join(tempDir('push-events'), 'db.sqlite')));
    sent = [];
    removed = [];
    snapshots = [];
    events = watchPushes();
    store.tx(() =>
        upsertProject(store.db, {
            id: 'prj_1',
            name: 'Site',
            taskPrefix: 'SIT',
            folders: [],
            settings: {},
            position: 1,
            createdAt: 1,
            updatedAt: 1,
        } as unknown as Project)
    );
});
afterEach(() => {
    events.stop();
    store.db.close();
});

function run(chatId: string, fields: Partial<Run> = {}): void {
    store.tx(() => {
        const value = {
            id: `run_${chatId}`,
            projectId: 'prj_1',
            rootRunId: `run_${chatId}`,
            chatId,
            role: 'orchestrator',
            origin: 'runtime',
            name: 'Run',
            summary: '',
            engine: 'fake',
            status: 'running',
            createdAt: 1,
            ...fields,
        } as Run;
        upsertRun(store.db, value);
        store.emit('prj_1', { type: 'run.upserted', run: value });
    });
}

function chat(id: string, fields: Partial<Chat> = {}, owner?: ChatOwner): void {
    store.tx(() => {
        upsertChat(
            store.db,
            {
                id,
                projectId: 'prj_1',
                title: `Title of ${id}`,
                mode: 'agent',
                orchestratorRunId: `run_${id}`,
                createdAt: 1,
                updatedAt: 1,
                ...fields,
            } as Chat,
            owner
        );
        store.emit('prj_1', { type: 'chat.upserted', chat: getChat(store.db, id)! });
    });
    run(id);
}

function notice(
    chatId: string,
    column: 'completion' | 'intermediate_reply',
    id: string,
    fields: Partial<Chat['completion']> = {}
): void {
    store.tx(() => {
        store.db.run(`UPDATE chats SET ${column} = ? WHERE id = ?`, [
            JSON.stringify({ id, at: Date.now(), runId: `run_${chatId}`, ...fields }),
            chatId,
        ]);
        store.emit('prj_1', { type: 'chat.upserted', chat: getChat(store.db, chatId)! });
    });
}

function finish(chatId: string, id = 'done_1'): void {
    run(chatId, { status: 'succeeded' });
    notice(chatId, 'completion', id);
}

function question(chatId: string, seq: number): void {
    store.tx(() => {
        insertItem(store.db, {
            id: `question_${chatId}_${seq}`,
            runId: `run_${chatId}`,
            seq,
            at: Date.now(),
            body: { kind: 'question', questionId: `q_${seq}`, title: 'Continue?', options: [] },
        });
        run(chatId, { status: 'waiting_user', attentionSeq: seq });
    });
}

describe('with a phone', () => {
    beforeEach(() => {
        chat('cht_1');
        events.setActive(true);
    });

    test('tells about a chat that finished, once and only after the wait', async () => {
        finish('cht_1');
        const revision = store.headCursor();
        expect(sent).toEqual([]);
        await wait();
        expect(sent).toEqual([
            {
                projectId: 'prj_1',
                chatId: 'cht_1',
                kind: 'completion',
                thread: false,
                title: 'Title of cht_1',
                spaceName: 'Site',
                revision,
            },
        ]);
        // An ordinary save carries the same completion again.
        notice('cht_1', 'completion', 'done_1');
        await wait();
        expect(sent).toHaveLength(1);
    });

    test('tells about a reply, a failure and a question', async () => {
        run('cht_1', { status: 'waiting_background' });
        notice('cht_1', 'intermediate_reply', 'reply_1');
        chat('cht_2', { parentChatId: 'cht_1' });
        run('cht_2', { status: 'failed' });
        chat('cht_3');
        run('cht_3', { status: 'waiting_background', awaitingUser: true });
        await wait();
        expect(sent.map(({ chatId, kind, thread }) => [chatId, kind, thread])).toEqual([
            ['cht_1', 'reply', false],
            ['cht_2', 'failure', true],
            ['cht_3', 'attention', false],
        ]);
    });

    test('a read during the delay cancels the timer without sending a pointless removal', async () => {
        finish('cht_1');
        upsertChatReadState(store, 'prj_1', { seen: { cht_1: 'done_1' } });
        await wait();
        expect({ sent, removed }).toEqual({ sent: [], removed: [] });
    });

    test('an owner read after delivery removes the push using the same durable clock', async () => {
        finish('cht_1');
        await wait();
        const shown = sent[0]!.revision!;
        upsertChatReadState(
            store,
            'prj_1',
            { seen: { cht_1: 'done_1' } },
            {
                owner: true,
                backendId: 'backend',
                userId: 'ada',
            }
        );
        const read = store.headCursor();
        await Promise.resolve();
        expect(removed).toEqual([{ chatIds: ['cht_1'], revision: read }]);
        expect(read).toBeGreaterThan(shown);
    });

    test('a question seen before its timer is suppressed without changing its waiting state', async () => {
        notice('cht_1', 'intermediate_reply', 'older_reply');
        question('cht_1', 1);
        const id = questionReadId(getRun(store.db, 'run_cht_1')!)!;
        upsertChatReadState(store, 'prj_1', { seen: { 'question:cht_1': id } });
        await wait();
        expect({ sent, removed, status: getRun(store.db, 'run_cht_1')!.status }).toEqual({
            sent: [],
            removed: [],
            status: 'waiting_user',
        });
        events.setActive(true);
        expect(snapshots.at(-1)).toMatchObject({ complete: true, keepChatIds: [] });
    });

    test('a delivered question read by the owner is removed and the next question in the same run is new', async () => {
        question('cht_1', 1);
        await wait();
        const first = questionReadId(getRun(store.db, 'run_cht_1')!)!;
        upsertChatReadState(store, 'prj_1', { seen: { 'question:cht_1': first } });
        const readRevision = store.headCursor();
        await Promise.resolve();
        expect(removed).toEqual([{ chatIds: ['cht_1'], revision: readRevision }]);
        question('cht_1', 2);
        const second = questionReadId(getRun(store.db, 'run_cht_1')!)!;
        await wait();
        expect(second).not.toBe(first);
        expect(sent.map(({ kind }) => kind)).toEqual(['attention', 'attention']);
        expect(sent[1]!.revision).toBeGreaterThan(readRevision);
        events.stop();
        events = watchPushes();
        events.setActive(true);
        upsertChatReadState(store, 'prj_1', { seen: { 'question:cht_1': second } });
        await Promise.resolve();
        expect(removed.at(-1)).toEqual({ chatIds: ['cht_1'], revision: store.headCursor() });
        expect(sent).toHaveLength(2);
    });

    test('a different member reading their own chat does not remove the owner push', async () => {
        finish('cht_1');
        await wait();
        chat('cht_bob', {}, { backendId: 'backend', userId: 'bob' });
        finish('cht_bob');
        upsertChatReadState(
            store,
            'prj_1',
            { seen: { cht_bob: 'done_1' } },
            {
                owner: false,
                backendId: 'backend',
                userId: 'bob',
                visibleProjectIds: new Set(['prj_1']),
            }
        );
        await wait();
        expect(removed).toEqual([]);
        expect(sent.map(({ chatId }) => chatId)).toEqual(['cht_1']);
    });

    test('a new unread completion survives removal of the previous generation', async () => {
        finish('cht_1');
        await wait();
        notice('cht_1', 'completion', 'done_2');
        const next = store.headCursor();
        await wait();
        expect(sent.map(({ revision }) => revision)).toEqual([expect.any(Number), next]);
        expect(removed).toEqual([{ chatIds: ['cht_1'], revision: next - 1 }]);
        expect(removed[0]!.revision).toBeGreaterThanOrEqual(sent[0]!.revision!);
    });

    test('a pending question uses its own event cursor rather than a later event in the same transaction', async () => {
        let questionCursor = 0;
        store.tx(() => {
            run('cht_1', { status: 'waiting_user' });
            questionCursor = store.headCursor();
            store.emit('prj_1', { type: 'chat.upserted', chat: getChat(store.db, 'cht_1')! });
        });
        expect(store.headCursor()).toBeGreaterThan(questionCursor);
        await wait();
        expect(sent.map(({ kind, revision }) => ({ kind, revision }))).toEqual([
            { kind: 'attention', revision: questionCursor },
        ]);
    });

    test('answering a delivered question or starting work again removes the notification', async () => {
        run('cht_1', { status: 'waiting_user' });
        await wait();
        run('cht_1', { status: 'running' });
        const revision = store.headCursor();
        await Promise.resolve();
        expect(removed).toEqual([{ chatIds: ['cht_1'], revision }]);
    });

    test('after restart it reconciles unread state without showing an old question again', async () => {
        run('cht_1', { status: 'waiting_user' });
        await wait();
        events.stop();
        events = watchPushes();
        events.setActive(true);
        await wait();
        expect(sent).toHaveLength(1);
        expect(snapshots.at(-1)).toMatchObject({ complete: true, keepChatIds: ['cht_1'] });
        run('cht_1', { status: 'running' });
        await Promise.resolve();
        expect(removed).toEqual([{ chatIds: ['cht_1'], revision: store.headCursor() }]);
    });

    test('an archived delivered chat is removed and a repeat active state requests fresh reconciliation', async () => {
        finish('cht_1');
        await wait();
        setChatArchived(store, 'cht_1', true);
        await Promise.resolve();
        expect(removed).toEqual([{ chatIds: ['cht_1'], revision: store.headCursor() }]);
        events.setActive(true);
        expect(snapshots.at(-1)).toMatchObject({ complete: true, keepChatIds: [], revision: store.headCursor() });
    });

    test('says nothing of what was read within the wait', async () => {
        finish('cht_1');
        upsertChatReadState(store, 'prj_1', { seen: { cht_1: 'done_1' } });
        chat('cht_2');
        run('cht_2', { status: 'waiting_background' });
        notice('cht_2', 'intermediate_reply', 'reply_1');
        upsertChatReadState(store, 'prj_1', { seen: { 'reply:cht_2': 'reply_1' } });
        await wait();
        expect(sent).toEqual([]);
    });

    test('says nothing of a failure that was seen, and tells about the next one of the same run', async () => {
        const failed = { id: 'run_cht_1', status: 'failed', finishedAt: 100 } as const;
        run('cht_1', failed);
        upsertChatReadState(store, 'prj_1', { seen: { 'failure:cht_1': failureReadId(failed)! } });
        await wait();
        expect(sent).toEqual([]);

        run('cht_1', { status: 'running' });
        run('cht_1', { ...failed, finishedAt: 200 });
        await wait();
        expect(sent.map(({ kind }) => kind)).toEqual(['failure']);
    });

    test('a read by the owner through the tunnel counts, an earlier read does not', async () => {
        finish('cht_1');
        upsertChatReadState(
            store,
            'prj_1',
            { seen: { cht_1: 'done_1' } },
            { owner: true, backendId: 'backend', userId: 'ada' }
        );
        await wait();
        expect(sent).toEqual([]);

        run('cht_1');
        finish('cht_1', 'done_2');
        await wait();
        expect(sent).toHaveLength(1);
    });

    test('says nothing of what needs nobody any more', async () => {
        run('cht_1', { status: 'waiting_user' });
        run('cht_1', { status: 'running' });
        chat('cht_2');
        finish('cht_2');
        run('cht_2', { status: 'queued' });
        chat('cht_3');
        finish('cht_3');
        setChatArchived(store, 'cht_3', true);
        chat('cht_4');
        run('cht_4', { status: 'failed' });
        store.tx(() => {
            deleteChatAndRuns(store.db, 'cht_4');
            store.emit('prj_1', { type: 'chat.deleted', chatId: 'cht_4', runIds: ['run_cht_4'] });
        });
        chat('cht_5');
        run('cht_5', { status: 'failed' });
        run('cht_5', { status: 'running' });
        await wait();
        expect(sent).toEqual([]);
    });

    test('the newest event of a chat replaces the one that waits', async () => {
        run('cht_1', { status: 'waiting_user' });
        finish('cht_1');
        await wait();
        expect(sent.map(({ kind }) => kind)).toEqual(['completion']);
    });

    test('a restored or legacy completion is not news', async () => {
        chat('cht_2', { archivedAt: 5 });
        notice('cht_2', 'completion', 'old');
        setChatArchived(store, 'cht_2', false);
        run('cht_1', { status: 'succeeded' });
        notice('cht_1', 'completion', 'legacy', { legacyFinishedAt: 5 });
        await wait();
        expect(sent).toEqual([]);
    });

    test('never tells about the chat of another member', async () => {
        chat('cht_bob', {}, { backendId: 'backend', userId: 'bob' });
        finish('cht_bob');
        await wait();
        expect(sent).toEqual([]);
    });

    test('cuts a long title between two characters', async () => {
        store.db.run('UPDATE projects SET name = ? WHERE id = ?', [
            `\n${'s'.repeat(MAX_PUSH_TITLE_LENGTH - 2)}🙂`,
            'prj_1',
        ]);
        chat('cht_2', { title: `${'a'.repeat(MAX_PUSH_TITLE_LENGTH - 1)}🙂` });
        finish('cht_2');
        await wait();
        expect(sent[0]!.title).toBe('a'.repeat(MAX_PUSH_TITLE_LENGTH - 1));
        expect(sent[0]!.spaceName).toBe('s'.repeat(MAX_PUSH_TITLE_LENGTH - 2));
    });

    test('omits a Space name when it has no visible text', async () => {
        store.db.run("UPDATE projects SET name = '\n' WHERE id = 'prj_1'");
        finish('cht_1');
        await wait();
        expect(sent[0]).not.toHaveProperty('spaceName');
    });

    test('forgets what waits when the last phone is gone', async () => {
        finish('cht_1');
        events.setActive(false);
        await wait();
        expect(sent).toEqual([]);
    });
});

test('watches nothing without a phone, and what is there when one comes is not news', async () => {
    chat('cht_1');
    finish('cht_1');
    chat('cht_2');
    run('cht_2', { status: 'waiting_user' });
    events.setActive(true);
    // Both are saved again as they were.
    notice('cht_1', 'completion', 'done_1');
    run('cht_2', { status: 'waiting_user' });
    await wait();
    expect(sent).toEqual([]);
});

test('startup sends an ordered complete snapshot in bounded chunks without re-showing unread chats', () => {
    store.tx(() => {
        for (let i = 0; i < 1001; i++) {
            const id = `cht_${i}`;
            chat(id);
            finish(id);
        }
    });
    events.setActive(true);
    expect(snapshots.map(({ part, complete, keepChatIds }) => ({ part, complete, count: keepChatIds.length }))).toEqual(
        [
            { part: 0, complete: false, count: 1000 },
            { part: 1, complete: true, count: 1 },
        ]
    );
    expect(new Set(snapshots.flatMap(({ keepChatIds }) => keepChatIds)).size).toBe(1001);
    expect(snapshots[0]!.snapshotId).toBe(snapshots[1]!.snapshotId);
    expect(snapshots.map(({ revision }) => revision)).toEqual([store.headCursor(), store.headCursor()]);
    expect({ sent, removed }).toEqual({ sent: [], removed: [] });
});
