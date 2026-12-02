import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { getChat } from '../src/db/chats';
import { openDatabase } from '../src/db/connection';
import { MIGRATIONS } from '../src/db/migrations';
import { cleanTempDirs, latch, ScriptEngine, scriptEngines, startHarness, tempDir, waitFor } from './helpers';

import type { RootSnapshot } from '@clowdy/protocol';

afterAll(cleanTempDirs);
const FINISHED_AT = 1_796_180_000_000;

function oldData(withChild = false, unrelatedRunning = false, childStatus: 'queued' | 'running' = 'queued') {
    const root = tempDir();
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(join(root, 'repo'));
    const db = openDatabase(
        join(dataDir, 'clowdy.db'),
        MIGRATIONS.filter(migration => migration.version <= 42)
    );
    db.query('INSERT INTO projects (id, name, task_prefix, created_at) VALUES (?, ?, ?, ?)').run(
        'prj_old',
        'Old',
        'OLD',
        1
    );
    db.query('INSERT INTO project_folders (id, project_id, path, position) VALUES (?, ?, ?, ?)').run(
        'fld_old',
        'prj_old',
        join(root, 'repo'),
        0
    );
    db.query(
        `INSERT INTO chats (id, project_id, title, mode, engine, orchestrator_run_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('cht_old', 'prj_old', 'Already done', 'default', 'fake', 'run_old', 1, FINISHED_AT);
    db.query(
        `INSERT INTO runs (id, project_id, root_run_id, chat_id, role, name, summary, status, engine, created_at, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
        'run_old',
        'prj_old',
        'run_old',
        'cht_old',
        'orchestrator',
        'Orchestrator',
        '',
        'succeeded',
        'fake',
        1,
        1,
        FINISHED_AT
    );
    if (withChild) {
        db.query(
            `INSERT INTO chats (id, project_id, title, mode, engine, orchestrator_run_id, parent_chat_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run('cht_child', 'prj_old', 'Child', 'autopilot', 'fake', 'run_child', 'cht_old', 2, 2);
        db.query(
            `INSERT INTO runs (id, project_id, root_run_id, chat_id, role, name, summary, status, status_reason, engine, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
            'run_child',
            'prj_old',
            'run_child',
            'cht_child',
            'orchestrator',
            'Child',
            '',
            childStatus,
            'Queued',
            'fake',
            2
        );
    }
    if (unrelatedRunning) {
        db.query(
            `INSERT INTO chats (id, project_id, title, mode, engine, orchestrator_run_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).run('cht_other', 'prj_old', 'Other', 'default', 'fake', 'run_other', 3, 3);
        db.query(
            `INSERT INTO runs (id, project_id, root_run_id, chat_id, role, name, summary, status, engine, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run('run_other', 'prj_old', 'run_other', 'cht_other', 'orchestrator', 'Other', '', 'running', 'fake', 3);
    }
    db.close();
    return { dataDir, projectsDir: join(root, 'projects') };
}

describe('historical completion upgrade', () => {
    test('publishes a stable historical generation in the startup snapshot', async () => {
        const h = await startHarness(oldData());
        try {
            const snapshot = (await (await h.fetch('/v1/snapshot')).json()) as RootSnapshot;
            const completion = snapshot.activity!.chats.find(chat => chat.id === 'cht_old')?.completion;
            expect(completion?.runId).toBe('run_old');
            expect(completion?.legacyFinishedAt).toBe(FINISHED_AT);
            expect(completion?.id).toBeTruthy();
            expect(getChat(h.store.db, 'cht_old')?.completion).toEqual(completion);
            expect(
                h.store
                    .eventsAfter(snapshot.cursor, 'prj_old', 100)
                    .filter(event => event.data.type === 'chat.upserted')
            ).toEqual([]);
        } finally {
            await h.stop();
        }
    });

    test('restoring an archived historical chat keeps its legacy completion', async () => {
        const data = oldData();
        const db = openDatabase(
            join(data.dataDir, 'clowdy.db'),
            MIGRATIONS.filter(migration => migration.version <= 42)
        );
        db.query('UPDATE chats SET archived_at = ? WHERE id = ?').run(FINISHED_AT + 100, 'cht_old');
        db.close();
        const h = await startHarness(data);
        try {
            expect(getChat(h.store.db, 'cht_old')?.completion).toBeUndefined();
            h.ok('chat.setArchived', { chatId: 'cht_old', archived: false });
            const completion = await waitFor(
                () => getChat(h.store.db, 'cht_old')?.completion,
                'legacy completion on restore'
            );
            expect(completion.legacyFinishedAt).toBe(FINISHED_AT);
            const events = h.store
                .eventsAfter(0, 'prj_old', 100)
                .filter(
                    event => event.data.type === 'chat.upserted' && event.data.chat.completion?.id === completion.id
                );
            expect(events).toHaveLength(1);
        } finally {
            await h.stop();
        }
    });

    test('retains historical read state while unrelated runs recover', async () => {
        const h = await startHarness(oldData(false, true));
        try {
            expect(h.run('run_other').status).toBe('interrupted');
            const snapshot = (await (await h.fetch('/v1/snapshot')).json()) as RootSnapshot;
            expect(snapshot.activity!.chats.find(chat => chat.id === 'cht_old')?.completion?.legacyFinishedAt).toBe(
                FINISHED_AT
            );
        } finally {
            await h.stop();
        }
    });

    test('does not label an interrupted descendant as a historical completion', async () => {
        const engine = new ScriptEngine(async function* () {
            yield { type: 'done', result: 'Reviewed' };
        });
        const h = await startHarness(oldData(true, false, 'running'), { engines: scriptEngines(engine) });
        try {
            expect(h.run('run_child').status).toBe('interrupted');
            const completion = await waitFor(
                () => getChat(h.store.db, 'cht_old')?.completion,
                'completion after recovery'
            );
            expect(completion.legacyFinishedAt).toBeUndefined();
            expect(completion.at).toBeGreaterThanOrEqual(h.run('run_child').finishedAt!);
        } finally {
            await h.stop();
        }
    });

    test('does not bootstrap a historical completion while a report is pending', async () => {
        const data = oldData();
        const db = openDatabase(
            join(data.dataDir, 'clowdy.db'),
            MIGRATIONS.filter(migration => migration.version <= 42)
        );
        db.query('INSERT INTO thread_notices (parent_chat_id, thread_id, notice, created_at) VALUES (?, ?, ?, ?)').run(
            'cht_old',
            'cht_child',
            JSON.stringify({ chatId: 'cht_child', title: 'Child', outcome: 'finished', text: 'Report' }),
            2
        );
        db.close();
        const gate = latch();
        const engine = new ScriptEngine(async function* ({ signal }) {
            yield { type: 'session', sessionId: 'parent' };
            await gate.wait(signal);
            yield { type: 'done', result: 'Reviewed' };
        });
        const h = await startHarness(data, { engines: scriptEngines(engine) });
        try {
            await waitFor(() => h.run('run_old').status === 'running', 'parent to handle the report');
            expect(getChat(h.store.db, 'cht_old')?.completion).toBeUndefined();
            gate.release();
            const completion = await waitFor(
                () => getChat(h.store.db, 'cht_old')?.completion,
                'completion after report'
            );
            expect(completion.legacyFinishedAt).toBeUndefined();
        } finally {
            await h.stop();
        }
    });

    test('waits for active descendants and creates a fresh generation after they stop', async () => {
        const gate = latch();
        const engine = new ScriptEngine(async function* ({ signal }) {
            yield { type: 'session', sessionId: 'child' };
            await gate.wait(signal);
            yield { type: 'done' };
        });
        const h = await startHarness(oldData(true), { engines: scriptEngines(engine) });
        try {
            await waitFor(() => h.run('run_child').status === 'running', 'the child to run');
            expect(getChat(h.store.db, 'cht_old')?.completion).toBeUndefined();
            h.ok('run.cancel', { runId: 'run_child' });
            const completion = await waitFor(
                () => getChat(h.store.db, 'cht_old')?.completion,
                'completion after the child stops'
            );
            expect(completion.runId).toBe('run_old');
            expect(completion.legacyFinishedAt).toBeUndefined();
            expect(completion.at).toBeGreaterThanOrEqual(h.run('run_child').finishedAt!);
        } finally {
            await h.stop();
        }
    });
});
