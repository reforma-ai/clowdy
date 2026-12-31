import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { failureReadId, MAX_PUSH_TITLE_LENGTH } from '@clowdy/protocol';

import { WorkerPushEvents } from '../src/backend/worker/pushEvents';
import { deleteChatAndRuns, getChat, upsertChat } from '../src/db/chats';
import { upsertChatReadState } from '../src/db/clientState';
import { openDatabase } from '../src/db/connection';
import { upsertProject } from '../src/db/projects';
import { upsertRun } from '../src/db/runs';
import { setChatArchived } from '../src/domain/chats';
import { Store } from '../src/store';
import { cleanTempDirs, tempDir } from './helpers';

import type { BackendPushEvent, Chat, Project, Run } from '@clowdy/protocol';
import type { ChatOwner } from '../src/actor';

afterAll(cleanTempDirs);

const DELAY = 30;
const wait = () => Bun.sleep(DELAY * 3);

let store: Store;
let events: WorkerPushEvents;
let sent: BackendPushEvent[];

beforeEach(() => {
    store = new Store(openDatabase(join(tempDir('push-events'), 'db.sqlite')));
    sent = [];
    events = new WorkerPushEvents(store, event => sent.push(event), DELAY);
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

describe('with a phone', () => {
    beforeEach(() => {
        chat('cht_1');
        events.setActive(true);
    });

    test('tells about a chat that finished, once and only after the wait', async () => {
        finish('cht_1');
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
