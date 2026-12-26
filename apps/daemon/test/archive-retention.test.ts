import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultAutopilotPolicy, preferencesFromAutopilotPolicy } from '@clowdy/protocol';

import { workerStoreFor } from '../src/backend/client';
import { eventsNeedPurge, setEventsNeedPurge, writeArchiveRetention } from '../src/db/appSettings';
import { insertAttachment } from '../src/db/attachments';
import { getChat } from '../src/db/chats';
import { upsertRun } from '../src/db/runs';
import { DAY_MS, purgeOrphanEvents } from '../src/domain/archiveRetention';
import { createChat } from '../src/domain/chats';
import { appendItem } from '../src/domain/items';
import { saveWorkflowCall, saveWorkflowRun } from '../src/domain/workflowRuns';
import { reserveRemoval } from '../src/domain/workspaces';
import { type ArchiveRetentionOptions, ArchiveRetentionService, type RetentionClock } from '../src/retention';
import { cleanTempDirs, git, type Harness, restartHarness, startHarness, waitFor } from './helpers';

import type { ArchiveRetention, Chat, Run, WorkflowRun } from '@clowdy/protocol';

afterAll(cleanTempDirs);

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

/** Time and timers that move only when the test says so. */
class FakeClock implements RetentionClock {
    time: number;
    readonly #timers = new Map<number, { at: number; run: () => void }>();
    #next = 1;

    constructor(start = Date.now()) {
        this.time = start;
    }

    now(): number {
        return this.time;
    }

    setTimeout(run: () => void, ms: number): unknown {
        const id = this.#next++;

        this.#timers.set(id, { at: this.time + ms, run });

        return id;
    }

    clearTimeout(handle: unknown): void {
        this.#timers.delete(handle as number);
    }

    /** How long until each timer that waits, nearest first. */
    get waiting(): number[] {
        return [...this.#timers.values()].map(timer => timer.at - this.time).sort((a, b) => a - b);
    }

    /** Moves time on, running each timer in its turn and waiting for what it started. */
    async advance(ms: number, settle: () => Promise<void>): Promise<void> {
        const target = this.time + ms;

        for (;;) {
            const next = [...this.#timers]
                .filter(([, timer]) => timer.at <= target)
                .sort((a, b) => a[1].at - b[1].at)[0];

            if (!next) break;

            this.#timers.delete(next[0]);
            this.time = Math.max(this.time, next[1].at);
            next[1].run();
            await settle();
        }

        this.time = target;
    }
}

async function setup(options: ArchiveRetentionOptions = {}) {
    const h = await startHarness({}, { archiveRetention: false });

    harnesses.push(h);

    h.ok('settings.setAutopilotProfiles', {
        profiles: { safe: { ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')), grill: false } },
    });

    const project = h.openRepo();
    const clock = new FakeClock();
    const lines: string[] = [];
    const retention = new ArchiveRetentionService(h.store, () => h.daemon.services, {
        clock,
        yieldToLoop: async () => undefined,
        log: line => lines.push(line),
        ...options,
    });
    const settle = async () => {
        await retention.idle();
        await new Promise(resolve => setImmediate(resolve));
    };
    const advance = (ms: number) => clock.advance(ms, settle);
    /** A chat archived `ago` before the clock's now (the whole thing, or a thread of `parent`). */
    const archived = (ago: number, extra: { parent?: Chat; title?: string; archivedAt?: number } = {}): Chat => {
        const chat = createChat(h.store, {
            projectId: project.id,
            title: extra.title ?? 'Old chat',
            mode: 'autopilot',
            parentChatId: extra.parent?.id,
        });

        h.store.db
            .query('UPDATE chats SET archived_at = ? WHERE id = ?')
            .run(extra.archivedAt ?? clock.time - ago, chat.id);

        return getChat(h.store.db, chat.id) as Chat;
    };
    const exists = (chat: Chat) => getChat(h.store.db, chat.id) !== undefined;
    const chatCount = () => (h.store.db.query('SELECT COUNT(*) AS n FROM chats').get() as { n: number }).n;

    return { h, project, clock, lines, retention, settle, advance, archived, exists, chatCount };
}

/** Gives an archived chat a run that has finished, as a turn leaves it: the archive flag only is set again afterwards. */
async function finishedRunOf(h: Harness, chat: Chat): Promise<Run> {
    const archivedAt = getChat(h.store.db, chat.id)?.archivedAt as number;

    h.store.db.query('UPDATE chats SET archived_at = NULL WHERE id = ?').run(chat.id);
    h.ok('chat.send', { chatId: chat.id, text: 'Work on it' });

    const run = await waitFor(() => {
        const orchestrator = getChat(h.store.db, chat.id)?.orchestratorRunId;

        return orchestrator && h.run(orchestrator).status === 'succeeded' ? h.run(orchestrator) : undefined;
    }, 'the turn to end');

    h.store.db.query('UPDATE chats SET archived_at = ? WHERE id = ?').run(archivedAt, chat.id);

    return run;
}

describe('the setting', () => {
    test('is 7 days while nothing is stored, and never is a stored choice of its own', async () => {
        const { h, retention } = await setup();
        const stored = () => h.store.db.query("SELECT value FROM app_settings WHERE key = 'archiveRetention'").get();

        expect(stored()).toBeNull();
        expect(retention.value()).toBe(7);

        expect(retention.set('never')).toBe('never');
        expect(stored()).toEqual({ value: 'never' });
        expect(retention.value()).toBe('never');

        expect(retention.set(7)).toBe(7);
        expect(stored()).toEqual({ value: '7' });
        expect(retention.value()).toBe(7);
    });

    test.each([0, 1, 5, 15, 31, 365, -7, 7.5, '7', 'Never', 'always', '', null, undefined, true, {}])(
        'refuses %p and keeps what was stored',
        async bad => {
            const { retention } = await setup();

            retention.set(14);

            expect(() => retention.set(bad)).toThrow();
            expect(retention.value()).toBe(14);
        }
    );

    test.each(['never', 3, 7, 10, 14, 30] as const)('accepts %p', async choice => {
        const { retention } = await setup();

        expect(retention.set(choice)).toBe(choice);
        expect(retention.value()).toBe(choice);
    });

    test('a stored text nobody could have written is not read as a choice, and the sweep deletes nothing', async () => {
        const { h, retention, archived, exists, lines } = await setup();
        const old = archived(400 * DAY_MS);

        h.store.db.query("INSERT INTO app_settings (key, value) VALUES ('archiveRetention', 'soon')").run();

        expect(() => retention.value()).toThrow();
        expect(await retention.sweep()).toEqual({ chats: 0, failed: 0, more: false });
        expect(exists(old)).toBe(true);
        expect(lines.some(line => line.includes('could not be read'))).toBe(true);
    });

    test('the routes answer a stored text nobody could have written as Never and say it is unreadable, and a new choice overwrites it', async () => {
        const { h, retention, archived, exists } = await setup();
        const old = archived(400 * DAY_MS);
        const get = async () => {
            const answer = await h.fetch('/v1/archive-retention');

            return { status: answer.status, body: await answer.json() };
        };
        const post = (body: unknown) =>
            h.fetch('/v1/archive-retention', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body),
            });

        h.store.db.query("INSERT INTO app_settings (key, value) VALUES ('archiveRetention', 'soon')").run();

        // What the sweep uses, which is nothing deleted.
        expect(await get()).toEqual({ status: 200, body: { value: 'never', unreadable: true } });
        expect((await retention.sweep()).chats).toBe(0);
        expect(exists(old)).toBe(true);

        expect(await (await post({ value: 14 })).json()).toEqual({ value: 14 });
        expect(await get()).toEqual({ status: 200, body: { value: 14 } });
        expect((await retention.sweep()).chats).toBe(1);
        expect(exists(old)).toBe(false);

        // Never overwrites it as well, and stays a stored choice of its own.
        h.store.db.query("UPDATE app_settings SET value = '' WHERE key = 'archiveRetention'").run();

        expect((await get()).body).toEqual({ value: 'never', unreadable: true });

        await post({ value: 'never' });

        expect(await get()).toEqual({ status: 200, body: { value: 'never' } });
    });

    test('the routes read, store and refuse it, and the preview deletes nothing', async () => {
        const { h, archived, exists } = await setup();
        const old = archived(40 * DAY_MS);
        const post = (body: unknown) =>
            h.fetch('/v1/archive-retention', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body),
            });

        expect(await (await h.fetch('/v1/archive-retention')).json()).toEqual({ value: 7 });

        for (const bad of [{ value: 5 }, { value: '7' }, { value: 'Never' }, {}, { value: null }]) {
            expect((await post(bad)).status).toBe(400);
        }

        expect(await (await h.fetch('/v1/archive-retention')).json()).toEqual({ value: 7 });
        expect(await (await post({ value: 'never' })).json()).toEqual({ value: 'never' });
        expect(await (await h.fetch('/v1/archive-retention')).json()).toEqual({ value: 'never' });

        expect(await (await h.fetch('/v1/archive-retention/preview?value=30')).json()).toEqual({ value: 30, chats: 1 });
        expect(await (await h.fetch('/v1/archive-retention/preview?value=never')).json()).toEqual({
            value: 'never',
            chats: 0,
        });

        for (const bad of ['', '?value=', '?value=5', '?value=Never', '?value=7d']) {
            expect((await h.fetch(`/v1/archive-retention/preview${bad}`)).status).toBe(400);
        }

        expect(exists(old)).toBe(true);
    });
});

describe('what a sweep deletes', () => {
    test('with nothing stored it uses 7 days: older goes, newer stays', async () => {
        const { retention, archived, exists } = await setup();
        const old = archived(8 * DAY_MS);
        const fresh = archived(6 * DAY_MS);

        await retention.sweep();

        expect(exists(old)).toBe(false);
        expect(exists(fresh)).toBe(true);
    });

    test('a project whose Space was deleted keeps its chats for as long as the Space did, or longer when the person says so', async () => {
        const { h, project, retention, archived, exists } = await setup();
        let least: ArchiveRetention = 30;
        retention.usePolicies({
            of: () => undefined,
            atLeast: id => (id === project.id ? least : undefined),
            all: () => [],
        });
        const [recent, old] = [archived(20 * DAY_MS), archived(31 * DAY_MS)];

        await retention.sweep();
        expect([exists(recent), exists(old)]).toEqual([true, false]);

        const older = archived(100 * DAY_MS);
        least = 'never';
        await retention.sweep();
        expect(exists(older)).toBe(true);

        least = 3;
        writeArchiveRetention(h.store.db, 'never');
        await retention.sweep();
        expect([exists(recent), exists(older)]).toEqual([true, true]);
    });

    test('never deletes nothing, however old', async () => {
        const { retention, archived, exists } = await setup();
        const old = archived(900 * DAY_MS);

        retention.set('never');

        expect(await retention.sweep()).toEqual({ chats: 0, failed: 0, more: false });
        expect(exists(old)).toBe(true);
    });

    test.each([3, 7, 10, 14, 30] as const)('%p days: one second either side of the cutoff', async days => {
        const { retention, archived, exists, clock } = await setup();
        const before = archived(days * DAY_MS + 1000);
        const exactly = archived(days * DAY_MS);
        const after = archived(days * DAY_MS - 1000);

        retention.set(days);
        await retention.sweep();

        expect(exists(before)).toBe(false);
        // Archived exactly `days` ago is not yet longer than that.
        expect(exists(exactly)).toBe(true);
        expect(exists(after)).toBe(true);

        // A second later the one that sat on the line is over it, and the one a second short of it is not.
        clock.time += 1;
        await retention.sweep();

        expect(exists(exactly)).toBe(false);
        expect(exists(after)).toBe(true);

        clock.time += 1000;
        await retention.sweep();

        expect(exists(after)).toBe(false);
    });

    test('a chat that was not archived is never touched, whatever its age', async () => {
        const { h, project, retention, archived, exists } = await setup();
        const live = createChat(h.store, { projectId: project.id, title: 'Live' });

        h.store.db.query('UPDATE chats SET created_at = 1, updated_at = 1 WHERE id = ?').run(live.id);
        archived(60 * DAY_MS);
        retention.set(3);
        await retention.sweep();

        expect(getChat(h.store.db, live.id)).toBeDefined();
        expect(exists(live)).toBe(true);
    });

    test('bringing a chat back, or writing to it, saves it', async () => {
        const { h, retention, archived, exists } = await setup();
        const restored = archived(90 * DAY_MS);
        const written = archived(90 * DAY_MS);
        const gone = archived(90 * DAY_MS);

        h.ok('chat.setArchived', { chatId: restored.id, archived: false });
        h.ok('chat.send', { chatId: written.id, text: 'Hello again' });

        expect(getChat(h.store.db, restored.id)?.archivedAt).toBeUndefined();
        expect(getChat(h.store.db, written.id)?.archivedAt).toBeUndefined();

        await retention.sweep();

        expect(exists(restored)).toBe(true);
        expect(exists(written)).toBe(true);
        expect(exists(gone)).toBe(false);
    });

    test('a chat brought back while the sweep waits between two deletes is not deleted', async () => {
        let bring: (() => void) | undefined;
        const { h, retention, archived, exists } = await setup({ yieldToLoop: async () => bring?.() });
        const first = archived(90 * DAY_MS, { archivedAt: Date.now() - 100 * DAY_MS });
        const second = archived(90 * DAY_MS);

        bring = () => {
            bring = undefined;
            h.ok('chat.setArchived', { chatId: second.id, archived: false });
        };

        await retention.sweep();

        expect(exists(first)).toBe(false);
        expect(exists(second)).toBe(true);
    });

    test('an archived chat takes its threads along, deepest first, each announced', async () => {
        const { h, retention, archived, exists } = await setup();
        const root = archived(40 * DAY_MS, { title: 'Root' });
        const thread = archived(40 * DAY_MS, { parent: root, title: 'Thread' });
        const deeper = archived(40 * DAY_MS, { parent: thread, title: 'Deeper' });
        const cursor = h.store.headCursor();

        await retention.sweep();

        expect([root, thread, deeper].map(exists)).toEqual([false, false, false]);
        expect(
            h
                .events(cursor)
                .map(event => event.data)
                .filter(data => data.type === 'chat.deleted')
                .map(data => (data as { chatId: string }).chatId)
        ).toEqual([deeper.id, thread.id, root.id]);
    });

    test('a tree with a thread that was brought back, or archived later, stays whole', async () => {
        const { h, retention, archived, exists } = await setup();
        const root = archived(40 * DAY_MS);
        const broughtBack = archived(40 * DAY_MS, { parent: root });
        const other = archived(40 * DAY_MS);
        const recent = archived(2 * DAY_MS, { parent: other });

        h.ok('chat.setArchived', { chatId: broughtBack.id, archived: false });

        await retention.sweep();

        expect([root, broughtBack, other, recent].map(exists)).toEqual([true, true, true, true]);

        // Once the recent thread has been archived as long as the rest, the whole tree goes.
        h.store.db.query('UPDATE chats SET archived_at = ? WHERE id = ?').run(Date.now() - 40 * DAY_MS, recent.id);
        await retention.sweep();

        expect([other, recent].map(exists)).toEqual([false, false]);
        expect([root, broughtBack].map(exists)).toEqual([true, true]);
    });

    test('a thread archived by itself under a chat that is not archived goes alone', async () => {
        const { h, project, retention, archived, exists } = await setup();
        const parent = createChat(h.store, { projectId: project.id, title: 'Parent' });
        const thread = archived(40 * DAY_MS, { parent });

        await retention.sweep();

        expect(exists(thread)).toBe(false);
        expect(getChat(h.store.db, parent.id)).toBeDefined();
    });

    test('a run at work anywhere in the tree keeps it, and a later sweep takes it once the run is over', async () => {
        const { h, retention, archived, exists, clock } = await setup();
        const root = archived(40 * DAY_MS);
        const thread = archived(40 * DAY_MS, { parent: root });
        const quiet = archived(40 * DAY_MS);

        await finishedRunOf(h, thread);
        h.store.db.query("UPDATE runs SET status = 'running' WHERE chat_id = ?").run(thread.id);

        const result = await retention.sweep();

        expect([root, thread, quiet].map(exists)).toEqual([true, true, false]);
        // Left out by the choice of what to delete, not refused by the delete: nothing failed, and the number the person was told leaves it out.
        expect(result.failed).toBe(0);
        expect(retention.preview(30)).toBe(0);

        h.store.db.query("UPDATE runs SET status = 'succeeded' WHERE chat_id = ?").run(thread.id);
        expect(retention.preview(30)).toBe(2);
        await retention.sweep();

        expect([root, thread].map(exists)).toEqual([false, false]);
    });

    test('a sub-agent of a finished chat that still works keeps the chat', async () => {
        const { h, retention, archived, exists } = await setup();
        const root = archived(40 * DAY_MS);
        const head = await finishedRunOf(h, root);

        upsertRun(h.store.db, {
            ...head,
            id: 'run_sub',
            parentRunId: head.id,
            rootRunId: head.rootRunId,
            chatId: undefined,
            status: 'running',
        });

        await retention.sweep();
        expect(exists(root)).toBe(true);

        h.store.db.query("UPDATE runs SET status = 'cancelled' WHERE id = 'run_sub'").run();
        await retention.sweep();
        expect(exists(root)).toBe(false);
    });

    test('a refusal or a failure for one chat is logged by its id and goes on with the others', async () => {
        const { h, project, retention, archived, exists, lines } = await setup();
        const first = archived(50 * DAY_MS, { title: 'Private title of the first chat' });
        const stuck = archived(45 * DAY_MS, { title: 'Private title of the stuck chat' });
        const last = archived(40 * DAY_MS);
        const release = reserveRemoval(h.store, project.id, '/nowhere/at/all', new Set([stuck.id]));

        const result = await retention.sweep();

        expect([first, stuck, last].map(exists)).toEqual([false, true, false]);
        expect(result).toMatchObject({ chats: 2, failed: 1, more: false });
        expect(lines.filter(line => line.includes(stuck.id))).toHaveLength(1);
        expect(lines.join('\n')).not.toContain('Private title');
        expect(lines.join('\n')).toContain('conflict');

        // The next sweep tries it again.
        release();
        await retention.sweep();

        expect(exists(stuck)).toBe(false);
    });
});

describe('what goes with a chat, and what never does', () => {
    test('attachments go (row and folder), a neighbour keeps its own, and the project folder is untouched', async () => {
        const { h, project, retention, archived, exists } = await setup();
        const doomed = archived(40 * DAY_MS);
        const kept = createChat(h.store, { projectId: project.id, title: 'Kept' });
        const root = h.daemon.services.attachments.root;
        const make = (id: string, chat: Chat) => {
            mkdirSync(join(root, id), { recursive: true });
            writeFileSync(join(root, id, 'notes.txt'), 'hello');
            insertAttachment(h.store.db, {
                id,
                name: 'notes.txt',
                mediaType: 'text/plain',
                size: 5,
                projectId: project.id,
                chatId: chat.id,
                createdAt: 1,
            });
        };
        const folder = h.store.db.query('SELECT path FROM project_folders WHERE project_id = ?').get(project.id) as {
            path: string;
        };
        const tracked = git(folder.path, 'ls-files');

        make('att_doomed', doomed);
        make('att_kept', kept);
        await retention.sweep();

        expect(exists(doomed)).toBe(false);
        expect(h.store.db.query("SELECT id FROM attachments WHERE id = 'att_doomed'").get()).toBeNull();
        expect(existsSync(join(root, 'att_doomed'))).toBe(false);
        expect(h.store.db.query("SELECT id FROM attachments WHERE id = 'att_kept'").get()).not.toBeNull();
        expect(existsSync(join(root, 'att_kept', 'notes.txt'))).toBe(true);
        expect(git(folder.path, 'ls-files')).toBe(tracked);
        expect(existsSync(join(folder.path, 'README.md'))).toBe(true);
    });

    test('a worktree, its branch and its files stay when the chat that worked in it goes', async () => {
        const { h, project, retention, exists } = await setup();
        const { chat } = (await h.okAsync('chat.create', {
            projectId: project.id,
            mode: 'autopilot',
            workspace: { mode: 'new' },
        })) as {
            chat: Chat;
        };

        h.ok('chat.send', { chatId: chat.id, text: 'Work in the worktree' });
        await waitFor(
            () => h.run(getChat(h.store.db, chat.id)?.orchestratorRunId as string).status === 'succeeded',
            'the turn'
        );

        const workspace = getChat(h.store.db, chat.id)?.workspace as { path: string; branch: string };
        const folder = h.store.db.query('SELECT path FROM project_folders WHERE project_id = ?').get(project.id) as {
            path: string;
        };

        writeFileSync(join(workspace.path, 'work.txt'), 'unsaved work');
        h.ok('chat.setArchived', { chatId: chat.id, archived: true });
        h.store.db.query('UPDATE chats SET archived_at = ? WHERE id = ?').run(Date.now() - 90 * DAY_MS, chat.id);

        await retention.sweep();

        expect(exists(chat)).toBe(false);
        expect(existsSync(join(workspace.path, 'work.txt'))).toBe(true);
        expect(git(folder.path, 'branch', '--list', workspace.branch)).toContain(workspace.branch);
        expect(git(folder.path, 'worktree', 'list')).toContain(workspace.path);
    });

    test('everything stored for a chat is gone: runs, streams, links, workflow runs, notices, images', async () => {
        const { h, project, retention, archived } = await setup();
        const backend = await h.useTaskBackend(project.id);
        const chat = createChat(h.store, { projectId: project.id, title: 'Busy', mode: 'autopilot' });
        const thread = createChat(h.store, { projectId: project.id, title: 'Thread', parentChatId: chat.id });

        h.ok('chat.send', { chatId: chat.id, text: 'Simplify the booking flow so users book in two steps' });
        await waitFor(
            () => h.run(getChat(h.store.db, chat.id)?.orchestratorRunId as string).status === 'succeeded',
            'the turn',
            8000
        );

        const run: WorkflowRun = {
            id: 'wfr_audit',
            projectId: project.id,
            originChatId: chat.id,
            name: 'review',
            description: 'Review',
            phases: [],
            sourceHash: 'ab'.repeat(32),
            state: 'succeeded',
            limits: {
                maxConcurrentAgents: 8,
                maxAgentCalls: 100,
                runTimeoutMs: 1000,
                callTimeoutMs: 1000,
                maxRecoveries: 3,
            },
            folder: '/work',
            recoveries: 0,
            notice: 'delivered',
            createdAt: Date.now(),
        };

        h.store.tx(() => {
            saveWorkflowRun(h.store, run, 'return null;');
            saveWorkflowCall(h.store, run.id, {
                index: 0,
                key: 'k',
                prompt: 'p',
                options: { onRestart: 'rerun' },
                state: 'succeeded',
                attempts: 1,
                chats: [],
                createdAt: Date.now(),
            });
        });
        h.store.db.query("INSERT INTO workflow_logs (run_id, seq, message, at) VALUES ('wfr_audit', 1, 'x', 1)").run();
        h.store.db
            .query("INSERT INTO thread_notices (parent_chat_id, thread_id, notice, created_at) VALUES (?, ?, 'n', 1)")
            .run(chat.id, thread.id);
        h.store.db
            .query("INSERT INTO workflow_notice_receipts (origin_chat_id, workflow_run_id) VALUES (?, 'wfr_audit')")
            .run(chat.id);

        const item = h.store.db
            .query('SELECT id FROM stream_items WHERE run_id = ? LIMIT 1')
            .get(getChat(h.store.db, chat.id)?.orchestratorRunId as string) as { id: string };

        h.store.db
            .query("INSERT INTO tool_images (item_id, image_id, mime_type, data) VALUES (?, 'img', 'image/png', x'00')")
            .run(item.id);

        const before = (sql: string) => (h.store.db.query(sql).get() as { n: number }).n;
        const runIds = (h.store.db.query('SELECT id FROM runs WHERE chat_id = ?').all(chat.id) as { id: string }[]).map(
            row => row.id
        );

        expect(before('SELECT COUNT(*) AS n FROM stream_items')).toBeGreaterThan(0);
        expect(before('SELECT COUNT(*) AS n FROM chat_task_links')).toBe(0);
        expect(workerStoreFor(h.config.dataDir).projectTaskLinks(project.id).length).toBeGreaterThan(0);
        const tasks = (await backend.board()).tasks.map(task => task.id);
        expect(tasks.length).toBeGreaterThan(0);

        h.ok('chat.setArchived', { chatId: chat.id, archived: true });
        h.store.db.query('UPDATE chats SET archived_at = ?').run(Date.now() - 90 * DAY_MS);
        await retention.sweep();

        const left = (table: string, column: string, ids: string[]) =>
            (
                h.store.db
                    .query(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} IN (SELECT value FROM json_each(?))`)
                    .get(JSON.stringify(ids)) as { n: number }
            ).n;
        const chats = [chat.id, thread.id];

        expect(before('SELECT COUNT(*) AS n FROM chats')).toBe(0);
        expect(left('runs', 'id', runIds)).toBe(0);
        expect(before('SELECT COUNT(*) AS n FROM runs')).toBe(0);
        expect(before('SELECT COUNT(*) AS n FROM stream_items')).toBe(0);
        expect(before('SELECT COUNT(*) AS n FROM tool_images')).toBe(0);
        expect(before('SELECT COUNT(*) AS n FROM run_task_links')).toBe(0);
        expect(left('chat_task_links', 'chat_id', chats)).toBe(0);
        expect(before('SELECT COUNT(*) AS n FROM workflow_runs')).toBe(0);
        expect(before('SELECT COUNT(*) AS n FROM workflow_calls')).toBe(0);
        expect(before('SELECT COUNT(*) AS n FROM workflow_logs')).toBe(0);
        expect(before('SELECT COUNT(*) AS n FROM thread_notices')).toBe(0);
        expect(before('SELECT COUNT(*) AS n FROM workflow_notice_receipts')).toBe(0);
        expect(before('SELECT COUNT(*) AS n FROM attachments')).toBe(0);
        // Canonical tasks remain on the backend; the daemon has no second task board
        expect(before('SELECT COUNT(*) AS n FROM tasks')).toBe(0);
        expect((await backend.board()).tasks.map(task => task.id)).toEqual(tasks);
    });
});

describe('when it runs', () => {
    test('the first sweep comes a minute after start, then one every hour', async () => {
        const { retention, archived, exists, advance } = await setup();
        const first = archived(40 * DAY_MS);

        retention.start();
        await advance(59_000);
        expect(exists(first)).toBe(true);

        await advance(1000);
        expect(exists(first)).toBe(false);

        const second = archived(40 * DAY_MS);

        await advance(59 * 60_000);
        expect(exists(second)).toBe(true);

        await advance(60_000);
        expect(exists(second)).toBe(false);
    });

    test('a value picked now starts a sweep soon, and Never does not', async () => {
        const { retention, clock, archived, exists, advance } = await setup();
        const old = archived(20 * DAY_MS);

        retention.set('never');
        expect(clock.waiting).toEqual([]);

        retention.set(14);
        expect(clock.waiting).toEqual([1000]);
        expect(exists(old)).toBe(true);

        await advance(1000);
        expect(exists(old)).toBe(false);
    });

    test('Never picked in the middle of a sweep ends it at the next delete', async () => {
        let retentionRef: ArchiveRetentionService | undefined;
        const { retention, archived, exists } = await setup({
            yieldToLoop: async () => void retentionRef?.set('never'),
        });
        const chats = [archived(60 * DAY_MS), archived(50 * DAY_MS), archived(40 * DAY_MS)];

        retentionRef = retention;
        await retention.sweep();

        expect(chats.map(exists)).toEqual([false, true, true]);
    });

    test('a backlog is worked off in batches seconds apart, not one batch an hour', async () => {
        const { retention, clock, archived, chatCount, advance, lines } = await setup({
            batchChats: 3,
            backlogDelayMs: 20_000,
        });

        for (let index = 0; index < 8; index++) archived((40 + index) * DAY_MS);

        retention.start();
        await advance(60_000);
        expect(chatCount()).toBe(5);
        expect(clock.waiting).toEqual([20_000]);

        await advance(19_999);
        expect(chatCount()).toBe(5);

        await advance(1);
        expect(chatCount()).toBe(2);

        await advance(20_000);
        expect(chatCount()).toBe(0);
        // The batch that found nothing more is the last one; the next sweep is an interval away.
        expect(clock.waiting).toEqual([3_600_000]);
        expect(lines.filter(line => line.includes('archived chats'))).toHaveLength(3);
    });

    test('a tree bigger than the cap is finished, and a chat that cannot be deleted does not hold the backlog', async () => {
        const { h, project, retention, archived, chatCount, exists } = await setup({ batchChats: 2 });
        const big = archived(90 * DAY_MS);

        for (let index = 0; index < 3; index++) archived(80 * DAY_MS, { parent: big });

        const stuck = archived(70 * DAY_MS);
        const rest = [archived(60 * DAY_MS), archived(50 * DAY_MS), archived(45 * DAY_MS)];

        reserveRemoval(h.store, project.id, '/nowhere/at/all', new Set([stuck.id]));

        const results = [];

        for (let batch = 0; batch < 6; batch++) {
            results.push(await retention.sweep());
            if (!results.at(-1)?.more) break;
        }

        expect(exists(big)).toBe(false);
        expect(rest.map(exists)).toEqual([false, false, false]);
        expect(exists(stuck)).toBe(true);
        expect(chatCount()).toBe(1);
        expect(results.at(-1)?.more).toBe(false);
        expect(results.length).toBeLessThan(6);
    });

    test('stop clears the timers and waits for a sweep that is running', async () => {
        const { retention, clock, archived } = await setup();

        archived(40 * DAY_MS);
        retention.start();
        expect(clock.waiting).toEqual([60_000]);

        await retention.stop();
        expect(clock.waiting).toEqual([]);

        retention.set(7);
        expect(clock.waiting).toEqual([]);
    });
});

describe('the preview', () => {
    test('counts what a sweep with the same choice then deletes, threads included, and deletes nothing itself', async () => {
        const { h, project, retention, archived, chatCount } = await setup();
        const root = archived(40 * DAY_MS);

        archived(40 * DAY_MS, { parent: root });
        archived(40 * DAY_MS, { parent: root });
        archived(12 * DAY_MS);
        archived(4 * DAY_MS);
        archived(400 * DAY_MS);
        createChat(h.store, { projectId: project.id, title: 'Live' });
        archived(40 * DAY_MS, { parent: archived(2 * DAY_MS) });

        const total = chatCount();

        for (const [choice, expected] of [
            ['never', 0],
            [30, 4],
            [14, 4],
            [10, 5],
            [7, 5],
            [3, 6],
        ] as const) {
            expect(retention.preview(choice)).toBe(expected);
        }

        expect(chatCount()).toBe(total);

        retention.set(10);
        await retention.sweep();

        expect(total - chatCount()).toBe(5);
    });
});

describe('a tree with a very large stream', () => {
    test('is emptied in pieces with the loop let in between, and then deleted like any other', async () => {
        const yields: number[] = [];
        const { h, retention, archived, exists } = await setup({
            heavyRows: 5,
            chunkRows: 4,
            yieldToLoop: async busy => void yields.push(busy),
        });
        const chat = archived(40 * DAY_MS);
        const small = archived(41 * DAY_MS);
        const run = await finishedRunOf(h, chat);

        for (let index = 0; index < 20; index++) appendItem(h.store, run.id, { kind: 'note', text: `line ${index}` });

        const rows = () =>
            (h.store.db.query('SELECT COUNT(*) AS n FROM stream_items WHERE run_id = ?').get(run.id) as { n: number })
                .n;

        expect(rows()).toBeGreaterThan(20);

        const result = await retention.sweep();

        expect(result.chats).toBe(2);
        expect(exists(chat)).toBe(false);
        expect(exists(small)).toBe(false);
        expect(rows()).toBe(0);
        // The pieces: more than one, each a pause for the loop.
        expect(yields.length).toBeGreaterThan(4);
    });

    test('is reserved while it is emptied: bringing it back or writing to it is refused, and it is not left half empty', async () => {
        const refusals: string[] = [];
        let attempt: (() => void) | undefined;
        const { h, retention, archived, exists } = await setup({
            heavyRows: 5,
            chunkRows: 4,
            yieldToLoop: async () => attempt?.(),
        });
        const chat = archived(40 * DAY_MS);
        const run = await finishedRunOf(h, chat);

        for (let index = 0; index < 20; index++) appendItem(h.store, run.id, { kind: 'note', text: `line ${index}` });

        attempt = () => {
            for (const [type, fields] of [
                ['chat.setArchived', { chatId: chat.id, archived: false }],
                ['chat.send', { chatId: chat.id, text: 'Come back' }],
            ] as const) {
                const answer = h.send(type, fields);

                refusals.push(answer.ok ? 'accepted' : answer.error.code);
            }
        };

        await retention.sweep();

        expect(refusals.length).toBeGreaterThan(0);
        expect(new Set(refusals)).toEqual(new Set(['conflict']));
        expect(exists(chat)).toBe(false);
    });
});

describe('a choice of Never while a tree is being emptied', () => {
    test('does not stop it half way: what was begun is ended', async () => {
        let choose: (() => void) | undefined;
        const { h, retention, archived, exists } = await setup({
            heavyRows: 5,
            chunkRows: 4,
            yieldToLoop: async () => choose?.(),
        });
        const chat = archived(40 * DAY_MS);
        const run = await finishedRunOf(h, chat);

        for (let index = 0; index < 20; index++) appendItem(h.store, run.id, { kind: 'note', text: `line ${index}` });

        choose = () => {
            choose = undefined;
            retention.set('never');
        };

        const result = await retention.sweep();

        expect(result.chats).toBe(1);
        expect(exists(chat)).toBe(false);
        expect(retention.value()).toBe('never');
    });
});

describe('a tree that was being emptied when the daemon stopped', () => {
    /** A heavy archived chat whose emptying is cut after its first piece: the sweep fails there, as a crash would leave it. */
    async function halfEmptied() {
        let crash = false;
        const first = await setup({
            heavyRows: 5,
            chunkRows: 4,
            yieldToLoop: async () => {
                if (crash) throw new Error('The daemon stopped');
            },
        });
        const chat = first.archived(40 * DAY_MS);
        const run = await finishedRunOf(first.h, chat);

        for (let index = 0; index < 20; index++) {
            appendItem(first.h.store, run.id, { kind: 'note', text: `line ${index}` });
        }

        const rows = (h: Harness) =>
            (h.store.db.query('SELECT COUNT(*) AS n FROM stream_items WHERE run_id = ?').get(run.id) as { n: number })
                .n;
        const before = rows(first.h);

        crash = true;
        await first.retention.sweep();

        expect(rows(first.h)).toBeGreaterThan(0);
        expect(rows(first.h)).toBeLessThan(before);

        await first.h.stop();

        const h = await restartHarness(first.h, { archiveRetention: false });

        harnesses.push(h);

        const retention = new ArchiveRetentionService(h.store, () => h.daemon.services, {
            clock: first.clock,
            yieldToLoop: async () => undefined,
            log: line => first.lines.push(line),
        });

        return { h, chat, run, rows, before, retention, lines: first.lines };
    }

    test('is refused to restore, to write to, to fork and to edit after the restart, until it is deleted', async () => {
        const { h, chat, retention } = await halfEmptied();
        const code = (result: { ok: boolean; error?: { code: string } }) =>
            result.ok ? 'accepted' : result.error?.code;

        expect(code(h.send('chat.setArchived', { chatId: chat.id, archived: false }))).toBe('conflict');
        expect(code(h.send('chat.send', { chatId: chat.id, text: 'Come back' }))).toBe('conflict');
        expect(code(await h.sendAsync('chat.fork', { chatId: chat.id, itemId: 'itm_none' }))).toBe('conflict');
        expect(code(await h.sendAsync('chat.edit', { chatId: chat.id, itemId: 'itm_none', text: 'Again' }))).toBe(
            'conflict'
        );
        expect(getChat(h.store.db, chat.id)?.archivedAt).toBeDefined();

        await retention.sweep();

        expect(getChat(h.store.db, chat.id)).toBeUndefined();
    });

    test('is finished at the next sweep whatever the choice is by then, Never included', async () => {
        const { h, chat, rows, retention } = await halfEmptied();

        retention.set('never');

        const result = await retention.sweep();

        expect(result.chats).toBe(1);
        expect(getChat(h.store.db, chat.id)).toBeUndefined();
        expect(rows(h)).toBe(0);
        // The marker went with the tree: a chat that is not there is not refused for it.
        expect(
            h.store.db.query("SELECT 1 FROM app_settings WHERE key LIKE 'archiveRetentionEmptying%'").get()
        ).toBeNull();
        expect(eventsNeedPurge(h.store.db)).toBe(true);
    });

    test('is refused to restore as long as the delete fails, and the next sweep tries again', async () => {
        const { h, chat, retention, lines } = await halfEmptied();
        const run = h.store.db.query('SELECT id FROM runs WHERE chat_id = ?').get(chat.id) as { id: string };

        // A run that is at work cannot be deleted, which `deleteChat` says.
        h.store.db.query("UPDATE runs SET status = 'running' WHERE id = ?").run(run.id);

        expect((await retention.sweep()).failed).toBe(1);
        expect(h.send('chat.setArchived', { chatId: chat.id, archived: false }).ok).toBe(false);
        expect(lines.some(line => line.includes(chat.id))).toBe(true);

        h.store.db.query("UPDATE runs SET status = 'succeeded' WHERE id = ?").run(run.id);

        expect((await retention.sweep()).chats).toBe(1);
        expect(getChat(h.store.db, chat.id)).toBeUndefined();
    });
});

describe('a clock that has jumped forward', () => {
    /** Everything the daemon wrote is as old as `ago`: it has been off or idle that long. */
    const age = (h: Harness, clock: FakeClock, ago: number) =>
        h.store.db.query('UPDATE events SET at = ?').run(clock.time - ago);
    /** One event written now, by the clock the daemon runs on: somebody used it. */
    const activity = (h: Harness, projectId: string, clock: FakeClock) =>
        h.store.db
            .query('INSERT INTO events (at, project_id, type, data) VALUES (?, ?, ?, ?)')
            .run(clock.time, projectId, 'notice', JSON.stringify({ type: 'notice', level: 'info', text: 'hello' }));
    const sweptAt = (h: Harness) =>
        h.store.db.query("SELECT value FROM app_settings WHERE key = 'archiveRetentionSweptAt'").get() as {
            value: string;
        } | null;

    test('deletes nothing when it is more than 3 days ahead of the newest event, says so in one line, and ends the wait with the next event', async () => {
        const { h, project, clock, lines, retention, archived, exists } = await setup();
        const chat = archived(40 * DAY_MS, { title: 'Secret plans' });

        clock.time += 4 * DAY_MS;

        const result = await retention.sweep();

        expect(result).toEqual({ chats: 0, failed: 0, more: false });
        expect(exists(chat)).toBe(true);
        expect(lines).toHaveLength(1);
        expect(lines[0]).not.toContain('Secret plans');
        expect(lines[0]).not.toContain(chat.id);
        // The next hour's sweep says it again, one line each.
        await retention.sweep();
        expect(lines).toHaveLength(2);

        activity(h, project.id, clock);

        expect((await retention.sweep()).chats).toBe(1);
        expect(exists(chat)).toBe(false);
    });

    test('deletes when the clock is within 3 days of the newest event, as a daemon that runs does', async () => {
        const { h, clock, lines, retention, archived, exists } = await setup();
        const chat = archived(40 * DAY_MS);

        age(h, clock, 0);
        clock.time += 2.9 * DAY_MS;

        expect((await retention.sweep()).chats).toBe(1);
        expect(exists(chat)).toBe(false);
        expect(lines.every(line => !line.includes('clock'))).toBe(true);
    });

    test('a daemon that was off for a week sweeps again after its first event', async () => {
        const { h, project, clock, retention, archived, exists } = await setup();
        const chat = archived(40 * DAY_MS);

        age(h, clock, 7 * DAY_MS);
        h.store.db
            .query("INSERT INTO app_settings (key, value) VALUES ('archiveRetentionSweptAt', ?)")
            .run(String(clock.time - 7 * DAY_MS));

        expect((await retention.sweep()).chats).toBe(0);
        expect(exists(chat)).toBe(true);

        activity(h, project.id, clock);

        expect((await retention.sweep()).chats).toBe(1);
        expect(exists(chat)).toBe(false);
    });

    test('a daemon that sweeps through a quiet stretch with no event is not mistaken for one that was off', async () => {
        const { h, clock, retention, archived, exists } = await setup();
        const first = archived(40 * DAY_MS);

        // Its newest event is ten days old, its last sweep a day.
        age(h, clock, 10 * DAY_MS);
        h.store.db
            .query("INSERT INTO app_settings (key, value) VALUES ('archiveRetentionSweptAt', ?)")
            .run(String(clock.time - DAY_MS));

        expect((await retention.sweep()).chats).toBe(1);
        expect(exists(first)).toBe(false);
        expect(Number(sweptAt(h)?.value)).toBe(clock.time);

        // Each sweep that completes is the reference of the next, so days with no event do not add up to a jump.
        for (let round = 0; round < 5; round++) {
            clock.time += 2 * DAY_MS;

            const chat = archived(40 * DAY_MS);

            age(h, clock, 10 * DAY_MS);

            expect((await retention.sweep()).chats).toBe(1);
            expect(exists(chat)).toBe(false);
            expect(Number(sweptAt(h)?.value)).toBe(clock.time);
        }
    });

    test('is judged under Never too: a sweep stores its time only when the clock is believed', async () => {
        const { h, clock, retention } = await setup();

        retention.set('never');
        await retention.sweep();

        const stored = clock.time;

        expect(Number(sweptAt(h)?.value)).toBe(stored);

        clock.time += 5 * DAY_MS;
        age(h, clock, 5 * DAY_MS);
        await retention.sweep();

        expect(Number(sweptAt(h)?.value)).toBe(stored);
    });
});

describe('the event log', () => {
    /** A row of the log as it is, past the hooks that read the shape of a real event: some of what is made up here has none. */
    const emit = (h: Harness, projectId: string, data: { type: string } & Record<string, unknown>) =>
        h.store.db
            .query('INSERT INTO events (at, project_id, type, data) VALUES (?, ?, ?, ?)')
            .run(Date.now(), projectId, data.type, JSON.stringify(data));
    const eventTypes = (h: Harness) =>
        (h.store.db.query('SELECT type FROM events ORDER BY cursor').all() as { type: string }[]).map(row => row.type);

    test('a pass removes the events of what is gone, whole windows or not, and nothing else', async () => {
        const { h, project, archived } = await setup();
        const live = archived(0);
        const run = await finishedRunOf(h, live);
        const kept = {
            chat: live.id,
            run: run.id,
        };
        const gone = 'cht_gone';
        const goneRun = 'run_gone';
        const before = (h.store.db.query('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n;

        for (const data of [
            { type: 'stream.item', item: { runId: goneRun, seq: 1 } },
            { type: 'stream.item', item: { runId: kept.run, seq: 99 } },
            { type: 'stream.item', item: { seq: 1 } },
            { type: 'run.upserted', run: { id: goneRun } },
            { type: 'run.upserted', run: { id: kept.run } },
            { type: 'chat.upserted', chat: { id: gone } },
            { type: 'chat.upserted', chat: { id: kept.chat } },
            { type: 'chat.upserted', chat: {} },
            { type: 'chat.deleted', chatId: gone, runIds: [goneRun] },
            { type: 'link.chatTask', link: { chatId: gone, taskId: 't' }, present: true },
            { type: 'link.runTask', link: { runId: goneRun, taskId: 't', relation: 'created' }, present: true },
            { type: 'stream.truncated', runId: goneRun, fromSeq: 1, removedRunIds: [] },
            { type: 'workflow.call.upserted', runId: 'wfr_gone', call: {} },
            { type: 'notice', level: 'info', text: 'hello' },
        ]) {
            emit(h, project.id, data);
        }

        let from = 0;
        let removed = 0;

        for (let guard = 0; guard < 500; guard++) {
            const window = purgeOrphanEvents(h.store.db, from, 3);

            removed += window.deleted;
            from = window.next;

            if (window.done) break;
        }

        expect(removed).toBe(7);

        const after = (h.store.db.query('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n;

        expect(after).toBe(before + 14 - 7);
        expect(eventTypes(h).filter(type => type === 'chat.deleted')).toHaveLength(1);
        expect(eventTypes(h)).toContain('notice');
        // A second pass finds nothing.
        expect(purgeOrphanEvents(h.store.db, 0, 100000).deleted).toBe(0);
    });

    test('a sweep that deleted chats removes their events, keeps the announcement of the delete, and leaves the others alone', async () => {
        const { h, retention, archived } = await setup();
        const doomed = archived(40 * DAY_MS);
        const neighbour = archived(5 * DAY_MS);
        const doomedRun = await finishedRunOf(h, doomed);
        const neighbourRun = await finishedRunOf(h, neighbour);
        const countFor = (runId: string) =>
            (
                h.store.db
                    .query(
                        "SELECT COUNT(*) AS n FROM events WHERE type = 'stream.item' AND json_extract(data, '$.item.runId') = ?"
                    )
                    .get(runId) as { n: number }
            ).n;

        expect(countFor(doomedRun.id)).toBeGreaterThan(0);

        await retention.sweep();

        expect(countFor(doomedRun.id)).toBe(0);
        expect(countFor(neighbourRun.id)).toBeGreaterThan(0);
        expect(
            h.store.db
                .query(
                    "SELECT COUNT(*) AS n FROM events WHERE type = 'chat.deleted' AND json_extract(data, '$.chatId') = ?"
                )
                .get(doomed.id)
        ).toEqual({ n: 1 });
        expect(
            h.store.db
                .query(
                    "SELECT COUNT(*) AS n FROM events WHERE type IN ('chat.upserted', 'run.upserted', 'link.chatTask') AND data LIKE ?"
                )
                .get(`%${doomed.id}%`)
        ).toEqual({ n: 0 });
        expect(eventsNeedPurge(h.store.db)).toBe(false);
    });

    test('a pass that was marked and never finished is done by the next sweep, even when it deletes nothing', async () => {
        const { h, project, retention } = await setup();

        emit(h, project.id, { type: 'run.upserted', run: { id: 'run_left_behind' } });
        emit(h, project.id, { type: 'notice', level: 'info', text: 'after' });
        setEventsNeedPurge(h.store.db, true);

        await retention.sweep();

        expect(eventTypes(h)).not.toContain('run.upserted');
        expect(eventsNeedPurge(h.store.db)).toBe(false);
    });

    test('Never touches nothing: no chat, no event, and the mark stays', async () => {
        const { h, project, retention } = await setup();

        retention.set('never');
        emit(h, project.id, { type: 'run.upserted', run: { id: 'run_left_behind' } });
        setEventsNeedPurge(h.store.db, true);

        await retention.sweep();

        expect(eventTypes(h)).toContain('run.upserted');
        expect(eventsNeedPurge(h.store.db)).toBe(true);
    });
});

describe('a time that cannot be trusted deletes nothing', () => {
    test.each([-1, 0, 1, 1_700_000_000, 999_999_999_999])(
        'a chat archived at %p is kept, and not counted',
        async at => {
            const { h, retention, archived, exists } = await setup();
            const odd = archived(0, { archivedAt: at });

            expect(retention.preview(3)).toBe(0);
            expect(await retention.sweep()).toEqual({ chats: 0, failed: 0, more: false });
            expect(exists(odd)).toBe(true);
            expect(getChat(h.store.db, odd.id)?.archivedAt).toBe(at);
        }
    );

    test('text where a time should be keeps the chat', async () => {
        const { h, retention, archived, exists } = await setup();
        const odd = archived(40 * DAY_MS);

        h.store.db.query("UPDATE chats SET archived_at = 'last week' WHERE id = ?").run(odd.id);

        expect(retention.preview(3)).toBe(0);
        expect(await retention.sweep()).toEqual({ chats: 0, failed: 0, more: false });
        expect(exists(odd)).toBe(true);
    });

    test('a thread with such a time keeps its whole tree, and a time in the future keeps it too', async () => {
        const { h, retention, archived, exists } = await setup();
        const root = archived(40 * DAY_MS);
        const thread = archived(40 * DAY_MS, { parent: root });
        const other = archived(40 * DAY_MS);
        const later = archived(40 * DAY_MS, { parent: other });

        h.store.db.query('UPDATE chats SET archived_at = 0 WHERE id = ?').run(thread.id);
        h.store.db.query('UPDATE chats SET archived_at = ? WHERE id = ?').run(Date.now() + 400 * DAY_MS, later.id);

        expect(retention.preview(3)).toBe(0);
        expect(await retention.sweep()).toEqual({ chats: 0, failed: 0, more: false });
        expect([root, thread, other, later].map(exists)).toEqual([true, true, true, true]);
    });
});

describe('a tree that changes while a very large one waits its turn', () => {
    test('a thread moved out and brought back is not emptied with the tree it left', async () => {
        let change: (() => void) | undefined;
        const { h, retention, archived, exists } = await setup({
            heavyRows: 5,
            chunkRows: 4,
            yieldToLoop: async () => change?.(),
        });
        // The first tree is smaller and older, so the sweep deletes it first and lets the loop in before the tree of `root`.
        const first = archived(90 * DAY_MS, { archivedAt: Date.now() - 100 * DAY_MS });
        const root = archived(40 * DAY_MS);
        const thread = archived(40 * DAY_MS, { parent: root });
        const run = await finishedRunOf(h, thread);

        for (let index = 0; index < 20; index++) appendItem(h.store, run.id, { kind: 'note', text: `line ${index}` });

        const rows = () =>
            (h.store.db.query('SELECT COUNT(*) AS n FROM stream_items WHERE run_id = ?').get(run.id) as { n: number })
                .n;
        const before = rows();

        change = () => {
            change = undefined;
            h.ok('chat.promote', { chatId: thread.id });
            h.ok('chat.setArchived', { chatId: thread.id, archived: false });
        };

        await retention.sweep();

        expect(exists(first)).toBe(false);
        expect(exists(root)).toBe(false);
        expect(exists(thread)).toBe(true);
        expect(getChat(h.store.db, thread.id)?.archivedAt).toBeUndefined();
        expect(rows()).toBe(before);
    });
});

describe('the head of the event log', () => {
    test('a pass never deletes the newest event, so the head cursor does not go back', async () => {
        const { h, project, retention } = await setup();
        const emit = (data: { type: string } & Record<string, unknown>) =>
            h.store.db
                .query('INSERT INTO events (at, project_id, type, data) VALUES (?, ?, ?, ?)')
                .run(Date.now(), project.id, data.type, JSON.stringify(data));

        emit({ type: 'run.upserted', run: { id: 'run_gone_early' } });
        emit({ type: 'run.upserted', run: { id: 'run_gone_last' } });
        setEventsNeedPurge(h.store.db, true);

        const head = h.store.headCursor();

        await retention.sweep();

        expect(h.store.headCursor()).toBe(head);
        expect(
            h.store.db
                .query("SELECT COUNT(*) AS n FROM events WHERE type = 'run.upserted' AND data LIKE '%run_gone%'")
                .get()
        ).toEqual({ n: 1 });
        expect(eventsNeedPurge(h.store.db)).toBe(false);
    });
});

describe('the schema a delete walks', () => {
    test('every key that points at a chat or a run is indexed on its own column, so a delete never scans a table for it', async () => {
        const { h } = await setup();
        const { db } = h.store;
        const tables = (
            db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as {
                name: string;
            }[]
        ).map(row => row.name);
        const unindexed: string[] = [];

        for (const table of tables) {
            const keys = db.query(`PRAGMA foreign_key_list(${table})`).all() as { from: string; table: string }[];
            const indexes = (db.query(`PRAGMA index_list(${table})`).all() as { name: string }[]).map(
                index => (db.query(`PRAGMA index_info(${index.name})`).all() as { name: string }[])[0]?.name
            );
            const primary = (db.query(`PRAGMA table_info(${table})`).all() as { name: string; pk: number }[]).find(
                column => column.pk === 1
            )?.name;

            for (const key of keys) {
                if (!['chats', 'runs', 'stream_items', 'workflow_runs'].includes(key.table)) continue;
                if (!indexes.includes(key.from) && primary !== key.from) unindexed.push(`${table}.${key.from}`);
            }
        }

        expect(unindexed).toEqual([]);
    });
});
