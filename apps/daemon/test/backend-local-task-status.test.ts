import { afterAll, afterEach, expect, test } from 'bun:test';

import { WorkerChats } from '../src/backend/worker/chats';
import { WorkerStore } from '../src/backend/worker/store';
import { cleanTempDirs, startHarness, tempDir } from './helpers';

import type { Run, StreamItem } from '@clowdy/protocol';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
});
afterAll(cleanTempDirs);

test('a local chat on a backend task sends its run status only, under its local channel ID', async () => {
    const h = await startHarness();
    cleanup.push(() => h.stop());
    const worker = new WorkerStore(tempDir('local-task-status'));
    cleanup.push(() => worker.close());
    worker.saveMembership({
        backendId: 'backend',
        machineId: 'machine',
        url: 'http://127.0.0.1:1',
        token: 't',
        ca: null,
    });
    const chats = new WorkerChats(h.daemon.services, worker, tempDir('local-task-managed'));
    chats.start();
    cleanup.push(() => chats.stop());
    const { store } = h.daemon.services;
    const run = (chatId: string, status: Run['status']) =>
        ({ id: `run_${chatId}`, rootRunId: `run_${chatId}`, chatId, role: 'orchestrator', status }) as Run;
    const emit = (data: Parameters<typeof store.emit>[1]) => store.tx(() => store.emit('prj_x', data));

    // Before any record, nothing leaves the machine.
    emit({ type: 'run.upserted', run: run('cht_local', 'running') });
    expect(worker.transcriptOutbox('backend')).toEqual([]);

    worker.recordLocalTask('backend', 'space', 'cht_local', 'tsk_1');
    expect(worker.localTasks('backend', 'cht_local')).toEqual(['tsk_1']);
    emit({ type: 'run.upserted', run: run('cht_local', 'waiting_user') });
    emit({
        type: 'stream.item',
        item: {
            id: 'itm_1',
            runId: 'run_cht_local',
            seq: 1,
            body: { kind: 'user', text: 'secret local words' },
        } as StreamItem,
    });
    // Another local chat without a record stays silent too.
    emit({ type: 'run.upserted', run: run('cht_other', 'running') });

    const outbox = worker.transcriptOutbox('backend');
    expect(outbox.map(row => ({ chatId: row.chatId, key: row.key, entry: JSON.parse(row.entry) }))).toEqual([
        { chatId: 'local:cht_local', key: 'status', entry: { kind: 'status', runStatus: 'waiting_user' } },
    ]);
    expect(JSON.stringify(outbox)).not.toContain('secret local words');

    // Leaving the backend drops the records with the membership.
    worker.removeMembership('backend');
    expect(worker.hasLocalTaskChats()).toBe(false);
});
