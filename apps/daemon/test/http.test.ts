import { Database } from 'bun:sqlite';
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { SSE_EVENT } from '@clowdy/protocol';

import { upsertRun } from '../src/db/runs';
import { appendItem, cutStream, updateItem } from '../src/domain/items';
import { isAllowedOrigin, isLoopbackHost, tokenMatches } from '../src/http/guard';
import { cleanTempDirs, command, Harness, restartHarness, startHarness, waitFor } from './helpers';

import type { ClowdyEvent, ProjectSnapshot, StreamItemBody } from '@clowdy/protocol';

afterAll(cleanTempDirs);

let h: Harness;

beforeEach(async () => {
    h = await startHarness();
});

afterEach(() => h.stop());

const bearer = { authorization: 'Bearer test-token' };

/**
 * Sends a chat's first message and waits for its turn to end, answering the question the fake agent asks before it plans, so the agent writes
 * nothing more to the stream while a test does and leaves no open question behind for a restart to cancel.
 */
async function settledRun(chatId: string, text: string): Promise<string> {
    const { runId } = h.ok('chat.send', { chatId, text });
    const status = await waitFor(
        () => ['waiting_user', 'succeeded'].includes(h.run(runId).status) && h.run(runId).status,
        'the first turn to ask or end'
    );
    if (status === 'waiting_user') {
        const question = (await (await h.fetch(`/v1/runs/${runId}/items`)).json()).find(
            (item: { body: StreamItemBody }) => item.body.kind === 'question'
        );
        h.ok('run.answer', { runId, questionId: question.body.questionId, answer: 'small' });
        await waitFor(() => h.run(runId).status === 'succeeded', 'the answered turn to end');
    }
    return runId;
}

/** Sends hand-written HTTP, so the Host header can be anything. */
function rawRequest(port: number, host: string, path = '/v1/health'): Promise<string> {
    return new Promise((resolve, reject) => {
        let received = '';

        Bun.connect({
            hostname: '127.0.0.1',
            port,
            socket: {
                open(socket) {
                    socket.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
                },
                data(_socket, chunk) {
                    received += chunk.toString();
                },
                close() {
                    resolve(received);
                },
                error(_socket, error) {
                    reject(error);
                },
            },
        }).catch(reject);
    });
}

describe('auth', () => {
    test('history cursor replays updates and truncation with reused sequence numbers', async () => {
        const project = h.openRepo();
        const { chat } = h.ok('chat.create', { projectId: project.id });
        const runId = await settledRun(chat.id, 'Start');
        const first = appendItem(h.store, runId, { kind: 'note', text: 'before' });
        const removed = appendItem(h.store, runId, { kind: 'note', text: 'removed' });
        const page = await (await h.fetch(`/v1/runs/${runId}/items?history=page`)).json();
        updateItem(h.store, runId, first.seq, { kind: 'note', text: 'updated' });
        cutStream(h.store, h.run(runId), removed.seq);
        const replacement = appendItem(h.store, runId, { kind: 'note', text: 'replacement' });
        const delta = await (await h.fetch(`/v1/runs/${runId}/items?history=changes&cursor=${page.cursor}`)).json();
        expect(delta.changes).toEqual([
            { item: { ...first, body: { kind: 'note', text: 'updated' } } },
            { fromSeq: removed.seq },
            { item: replacement },
        ]);
        expect(delta.reset).toBeUndefined();
        expect(delta.more).toBe(false);
        await h.stop();
        h = await restartHarness(h);
        const resumed = await (await h.fetch(`/v1/runs/${runId}/items?history=changes&cursor=${delta.cursor}`)).json();
        expect(resumed).toMatchObject({ changes: [], cursor: delta.cursor, more: false });
        const foreign = await (await h.fetch(`/v1/runs/${runId}/items?history=changes&cursor=foreign:0`)).json();
        expect(foreign.reset.map((row: { id: string }) => row.id)).toContain(replacement.id);
    });

    test('history recovery coalesces retained changes into one finite snapshot and resets beyond the retained horizon', async () => {
        const { id } = h.openRepo();
        const { chat } = h.ok('chat.create', { projectId: id });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Start' });
        await Bun.sleep(150);
        const row = appendItem(h.store, runId, { kind: 'note', text: 'before' });
        const page = await (await h.fetch(`/v1/runs/${runId}/items?history=page`)).json();
        h.store.tx(() => {
            for (let i = 0; i < 201; i++) updateItem(h.store, runId, row.seq, { kind: 'note', text: 'changed' });
        });
        const batch = await (await h.fetch(`/v1/runs/${runId}/items?history=changes&cursor=${page.cursor}`)).json();
        expect(batch.changes).toHaveLength(1);
        expect(batch.more).toBe(false);
        expect(batch.reset).toBeUndefined();
        updateItem(h.store, runId, row.seq, { kind: 'note', text: 'concurrent' });
        const next = await (await h.fetch(`/v1/runs/${runId}/items?history=changes&cursor=${batch.cursor}`)).json();
        expect(next.changes[0].item.body.text).toBe('concurrent');
        expect(batch.changes[0].item.body.text).toBe('changed');
        h.store.tx(() => {
            for (let i = 0; i < 9800; i++) updateItem(h.store, runId, row.seq, { kind: 'note', text: 'final' });
        });
        const expired = await (await h.fetch(`/v1/runs/${runId}/items?history=changes&cursor=${page.cursor}`)).json();
        expect(expired.reset.find((entry: { id: string }) => entry.id === row.id).body.text).toBe('final');
    });

    test('oversized incremental recovery fails explicitly without a full snapshot reset', async () => {
        const { id } = h.openRepo();
        const { chat } = h.ok('chat.create', { projectId: id });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Start' });
        await Bun.sleep(150);
        const page = await (await h.fetch(`/v1/runs/${runId}/items?history=page`)).json();
        for (let i = 0; i < 9; i++) appendItem(h.store, runId, { kind: 'note', text: 'x'.repeat(1024 * 1024) });
        const response = await h.fetch(`/v1/runs/${runId}/items?history=changes&cursor=${page.cursor}`);
        expect(response.status).toBe(503);
        expect((await response.json()).reset).toBeUndefined();
    });

    test('migration preserves existing history and starts its first cursor without replaying old data', async () => {
        const { id } = h.openRepo();
        const { chat } = h.ok('chat.create', { projectId: id });
        const runId = await settledRun(chat.id, 'Keep this history');
        const before = await (await h.fetch(`/v1/runs/${runId}/items`)).json();
        await h.stop();
        const db = new Database(join(h.config.dataDir, 'clowdy.db'));
        db.run(`
            DROP TABLE removed_trees;
            ALTER TABLE chats DROP COLUMN work_pending;
            ALTER TABLE chats DROP COLUMN run_timing;
            ALTER TABLE runs DROP COLUMN work_plan;
            ALTER TABLE runs DROP COLUMN told_policy;
            DROP TABLE task_events;
            DROP TABLE history_changes;
            DROP TABLE history_state;
            ALTER TABLE chats DROP COLUMN fast;
            ALTER TABLE runs DROP COLUMN fast;
            DROP TABLE worktree_removal_journal;
            DROP INDEX chats_owner;
            ALTER TABLE chats DROP COLUMN owner_backend_id;
            ALTER TABLE chats DROP COLUMN owner_user_id;
            ALTER TABLE events DROP COLUMN owner_scoped;
            ALTER TABLE events DROP COLUMN owner_backend_id;
            ALTER TABLE events DROP COLUMN owner_user_id;
            ALTER TABLE chats DROP COLUMN owner_space_id;
            ALTER TABLE events DROP COLUMN owner_space_id;
            ALTER TABLE workspaces DROP COLUMN owner_space_id;
            ALTER TABLE attachments DROP COLUMN owner_space_id;
            ALTER TABLE workspaces DROP COLUMN owner_backend_id;
            ALTER TABLE workspaces DROP COLUMN owner_user_id;
            ALTER TABLE attachments DROP COLUMN owner_backend_id;
            ALTER TABLE attachments DROP COLUMN owner_user_id;
            ALTER TABLE annotation_draft_bindings DROP COLUMN owner_backend_id;
            ALTER TABLE annotation_draft_bindings DROP COLUMN owner_user_id;
            ALTER TABLE annotation_capture_pins DROP COLUMN owner_backend_id;
            ALTER TABLE annotation_capture_pins DROP COLUMN owner_user_id;
            ALTER TABLE annotation_draft_state DROP COLUMN owner_backend_id;
            ALTER TABLE annotation_draft_state DROP COLUMN owner_user_id;
            DROP TABLE viewed_files;
            CREATE TABLE viewed_files (
                project_id TEXT NOT NULL,
                folder_id TEXT NOT NULL,
                workspace_id TEXT NOT NULL,
                scope_key TEXT NOT NULL,
                path TEXT NOT NULL,
                revision TEXT NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (project_id, folder_id, workspace_id, scope_key, path)
            );
            CREATE INDEX viewed_files_workspace ON viewed_files(workspace_id) WHERE workspace_id <> '';
            ALTER TABLE chats DROP COLUMN autopilot_policy;
            ALTER TABLE runs DROP COLUMN auto_answer;
            DROP TABLE chat_pull_requests;
            DROP TABLE chat_outputs;
            DROP TABLE chat_image_outputs;
            DROP TABLE tool_image_sources;
            DROP TABLE chat_ci_runs;
            DROP TABLE usage_totals;
            DROP TABLE usage_source;
            DROP TABLE chat_read_meta;
            DROP TABLE chat_read_state;
            DROP TABLE composer_drafts;
            DROP TABLE new_chat_drafts;
            DROP TABLE project_ui_order;
            DROP TABLE agent_models_cache;
            DROP TABLE project_worktree_names;
            DROP TABLE member_profiles;
            DROP TABLE automation_cloud_runs;
            DROP INDEX chats_automation_run;
            ALTER TABLE chats DROP COLUMN automation_run_id;
            ALTER TABLE chats DROP COLUMN automation_step_id;
            DROP TABLE automation_run_events;
            DROP TABLE automation_steps;
            DROP TABLE automation_runs;
            PRAGMA user_version = 59
        `);
        db.close();
        h = await restartHarness(h);
        expect(await (await h.fetch(`/v1/runs/${runId}/items`)).json()).toEqual(before);
        const page = await (await h.fetch(`/v1/runs/${runId}/items?history=page`)).json();
        const delta = await (await h.fetch(`/v1/runs/${runId}/items?history=changes&cursor=${page.cursor}`)).json();
        expect(delta).toMatchObject({ changes: [], more: false, cursor: page.cursor });
    });

    test('health is open and describes the daemon', async () => {
        const response = await fetch(`${h.url}/v1/health`);

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual(
            expect.objectContaining({
                ok: true,
                protocol: 2,
                version: '0.0.1',
                pid: process.pid,
                startedAt: h.daemon.info.startedAt,
                activeRuns: 0,
            })
        );
    });

    test('health reports a bounded host CPU sample after the sampling interval', async () => {
        await fetch(`${h.url}/v1/health`);
        await new Promise(resolve => setTimeout(resolve, 2100));
        const health = (await (await fetch(`${h.url}/v1/health`)).json()) as { cpuLoad?: number };
        expect(health.cpuLoad).toBeGreaterThanOrEqual(0);
        expect(health.cpuLoad).toBeLessThanOrEqual(1);
    });

    test('everything else needs the bearer token', async () => {
        const paths = [
            '/v1/snapshot',
            '/v1/projects/p/snapshot',
            '/v1/events',
            '/v1/runs/r/items',
            '/v1/chats/c/items',
            '/v1/projects/p/docs',
        ];

        for (const path of paths) {
            for (const headers of [
                {},
                { authorization: 'Bearer wrong' },
                { authorization: 'test-token' },
                { authorization: 'Basic dGVzdC10b2tlbg==' },
            ] as Record<string, string>[]) {
                const response = await fetch(`${h.url}${path}`, { headers });

                expect(response.status).toBe(401);
                expect(response.headers.get('www-authenticate')).toBe('Bearer');
            }
        }

        expect((await fetch(`${h.url}/v1/snapshot`, { headers: bearer })).status).toBe(200);
    });

    test('the root snapshot says the home folder of the person the daemon runs as, which the app shows as ~', async () => {
        const snapshot = (await (await fetch(`${h.url}/v1/snapshot`, { headers: bearer })).json()) as {
            cursor: number;
            projects: unknown[];
            home?: string;
        };

        expect(snapshot.home).toBe(homedir());
        expect(snapshot.cursor).toBe(h.store.headCursor());
    });

    test('an unauthorized command gets a CommandResult-shaped error and does nothing', async () => {
        const body = JSON.stringify(command('project.add', { name: 'Nope' }));
        const before = h.store.headCursor();
        const response = await fetch(`${h.url}/v1/commands`, {
            method: 'POST',
            body,
            headers: { authorization: 'Bearer wrong' },
        });

        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({
            ok: false,
            requestId: '',
            error: { code: 'unauthorized', message: expect.any(String) },
        });
        expect(h.store.headCursor()).toBe(before);
    });

    test('the token comparison is exact', () => {
        expect(tokenMatches('Bearer abc', 'abc')).toBe(true);
        expect(tokenMatches('bearer abc', 'abc')).toBe(true);
        expect(tokenMatches('Bearer abcd', 'abc')).toBe(false);
        expect(tokenMatches('Bearer ab', 'abc')).toBe(false);
        expect(tokenMatches('Bearer ', 'abc')).toBe(false);
        expect(tokenMatches(null, 'abc')).toBe(false);
    });
});

describe('host guard', () => {
    test('only loopback host names are served', async () => {
        for (const host of ['127.0.0.1', `127.0.0.1:${h.daemon.info.port}`, 'localhost:3000', '[::1]:80']) {
            expect(isLoopbackHost(host)).toBe(true);
        }

        for (const host of [
            'evil.example',
            'evil.example:80',
            '127.0.0.1.evil.example',
            '192.168.1.5',
            '0.0.0.0',
            'localhost.evil.example',
            '',
        ]) {
            expect(isLoopbackHost(host)).toBe(false);
        }

        expect(isLoopbackHost(null)).toBe(false);
    });

    test('a request addressed to another name is refused, even the health check (DNS rebinding)', async () => {
        const rebound = await rawRequest(h.daemon.info.port, 'evil.example');

        expect(rebound).toStartWith('HTTP/1.1 403');
        expect(rebound).not.toContain('"protocol"');
        expect(await rawRequest(h.daemon.info.port, `localhost:${h.daemon.info.port}`)).toStartWith('HTTP/1.1 200');
    });
});

describe('CORS', () => {
    test('allowed origins', () => {
        expect(isAllowedOrigin('app://clowdy')).toBe(true);

        // No loopback page is trusted by default, only what is listed.
        for (const origin of [
            'http://127.0.0.1:5273',
            'http://localhost:5173',
            'http://localhost',
            'https://evil.example',
            'http://evil.example',
            'app://evil',
            'http://127.0.0.1.evil.example',
            'http://localhost.evil.example:80',
            'https://localhost:3000',
            'null',
            'file://',
        ]) {
            expect(isAllowedOrigin(origin)).toBe(false);
        }

        const extra = ['http://127.0.0.1:5300'];

        expect(isAllowedOrigin('http://127.0.0.1:5300', extra)).toBe(true);
        expect(isAllowedOrigin('http://127.0.0.1:5301', extra)).toBe(false);
        expect(isAllowedOrigin('app://clowdy', extra)).toBe(true);
    });

    test('a loopback page is refused unless the daemon was started with its origin, and then only that one', async () => {
        const tool = 'http://127.0.0.1:5300';

        expect((await fetch(`${h.url}/v1/snapshot`, { headers: { origin: tool, ...bearer } })).status).toBe(403);

        const listed = await startHarness({ corsOrigins: [tool] });

        try {
            const allowed = await fetch(`${listed.url}/v1/snapshot`, {
                headers: { origin: tool, authorization: 'Bearer test-token' },
            });
            const other = await fetch(`${listed.url}/v1/snapshot`, {
                headers: { origin: 'http://127.0.0.1:5301', authorization: 'Bearer test-token' },
            });

            expect(allowed.status).toBe(200);
            expect(allowed.headers.get('access-control-allow-origin')).toBe(tool);
            expect(other.status).toBe(403);
        } finally {
            await listed.stop();
        }
    });

    test('an allowed origin is echoed back; a foreign one is refused before any work', async () => {
        const allowed = await h.fetch('/v1/snapshot', { headers: { origin: 'app://clowdy' } });

        expect(allowed.status).toBe(200);
        expect(allowed.headers.get('access-control-allow-origin')).toBe('app://clowdy');
        expect(allowed.headers.get('vary')).toBe('Origin');

        const foreign = await h.fetch('/v1/snapshot', { headers: { origin: 'https://evil.example' } });

        expect(foreign.status).toBe(403);
        expect(foreign.headers.get('access-control-allow-origin')).toBeNull();
        expect(
            (await fetch(`${h.url}/v1/snapshot`, { headers: bearer })).headers.get('access-control-allow-origin')
        ).toBeNull();
    });

    test('preflight answers without a token and lists the headers the client needs', async () => {
        const response = await fetch(`${h.url}/v1/commands`, {
            method: 'OPTIONS',
            headers: {
                origin: 'app://clowdy',
                'access-control-request-method': 'POST',
                'access-control-request-headers': 'authorization,content-type,x-clowdy-protocol',
            },
        });

        expect(response.status).toBe(204);
        expect(response.headers.get('access-control-allow-origin')).toBe('app://clowdy');
        expect(response.headers.get('access-control-allow-methods')).toBe('GET, POST, PUT, DELETE, OPTIONS');

        const allowed = response.headers.get('access-control-allow-headers')!.toLowerCase();

        for (const header of [
            'authorization',
            'content-type',
            'x-clowdy-protocol',
            'last-event-id',
            'if-match',
            'if-none-match',
        ]) {
            expect(allowed).toContain(header);
        }

        const foreign = await fetch(`${h.url}/v1/commands`, {
            method: 'OPTIONS',
            headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' },
        });

        expect(foreign.status).toBe(403);
        expect(foreign.headers.get('access-control-allow-origin')).toBeNull();
    });
});

describe('protocol header', () => {
    test('the same major passes, another major is refused, none is fine', async () => {
        expect((await h.fetch('/v1/snapshot', { headers: { 'x-clowdy-protocol': '2' } })).status).toBe(200);
        expect((await h.fetch('/v1/snapshot', { headers: { 'x-clowdy-protocol': '2.4' } })).status).toBe(200);

        const refused = await h.fetch('/v1/snapshot', { headers: { 'x-clowdy-protocol': '1' } });

        expect(refused.status).toBe(400);
        expect(await refused.json()).toMatchObject({
            ok: false,
            error: { code: 'invalid', details: { supported: 2 } },
        });
        expect((await h.fetch('/v1/snapshot', { headers: { 'x-clowdy-protocol': 'abc' } })).status).toBe(400);
    });
});

describe('commands endpoint', () => {
    const post = (body: string) =>
        h.fetch('/v1/commands', { method: 'POST', body, headers: { 'content-type': 'application/json' } });

    test('replays a lost first-message response without making another chat or message', async () => {
        const project = h.openRepo();
        const create = JSON.stringify({ type: 'chat.create', requestId: 'lost-create-1', projectId: project.id });
        await post(create); // The client did not receive the response.
        const created = (await (await post(create)).json()) as { ok: boolean; data: { chat: { id: string } } };
        expect(created.ok).toBe(true);
        const send = JSON.stringify({
            type: 'chat.send',
            requestId: 'lost-send-1',
            chatId: created.data.chat.id,
            text: 'Only once',
        });
        const first = await (await post(send)).json();
        const replay = await (await post(send)).json();
        expect(replay).toEqual(first);
        expect(
            (h.store.db.query('SELECT COUNT(*) AS n FROM chats WHERE project_id = ?').get(project.id) as { n: number })
                .n
        ).toBe(1);
        // The person's messages only: the fake agent quotes the prompt in its answer, which may be in the stream by now.
        const messages = (h.store.db.query('SELECT body FROM stream_items').all() as { body: string }[])
            .map(item => JSON.parse(item.body) as StreamItemBody)
            .filter(body => body.kind === 'user' && body.text === 'Only once');
        expect(messages).toHaveLength(1);
    });

    test('answers a CommandResult for success and for caller errors, with matching statuses', async () => {
        const { path } = { path: h.openRepo().path };
        const ok = await post(JSON.stringify({ requestId: 'req-http-open-1', type: 'project.add', folders: [path] }));

        expect(ok.status).toBe(200);
        expect(await ok.json()).toMatchObject({
            ok: true,
            requestId: 'req-http-open-1',
            data: { project: { folders: [{ path }] }, existing: true },
        });

        const missing = await post(
            JSON.stringify({ requestId: 'req-http-chat-1', type: 'chat.create', projectId: 'prj_nope' })
        );

        expect(missing.status).toBe(404);
        expect(await missing.json()).toMatchObject({
            ok: false,
            requestId: 'req-http-chat-1',
            error: { code: 'not_found' },
        });
    });

    test('malformed bodies and unknown commands are invalid, carrying the request id when there is one', async () => {
        const notJson = await post('{nope');

        expect(notJson.status).toBe(400);
        expect(await notJson.json()).toMatchObject({
            ok: false,
            requestId: '',
            error: { code: 'invalid', messageDescriptor: { key: 'daemon_494771d6611d' } },
        });

        const unknown = await post(JSON.stringify({ requestId: 'req-http-bad-1', type: 'nope' }));

        expect(unknown.status).toBe(400);
        expect(await unknown.json()).toMatchObject({
            ok: false,
            requestId: 'req-http-bad-1',
            error: { code: 'invalid' },
        });

        const shortId = await post(JSON.stringify({ requestId: 'x', type: 'chat.rename', chatId: 'c', title: 't' }));

        expect(shortId.status).toBe(400);
    });

    test('unknown routes are 404, wrong methods 405, malformed escapes 400', async () => {
        expect((await h.fetch('/v1/nope')).status).toBe(404);
        expect((await h.fetch('/v1/runs/%E0%A4%A/items')).status).toBe(400);
        expect((await h.fetch('/v1/commands')).status).toBe(405);
        expect((await h.fetch('/v1/snapshot', { method: 'POST' })).status).toBe(405);
    });
});

describe('project snapshot', () => {
    test('snapshots keep machine execution data and leave task board data to the backend', async () => {
        const project = h.openRepo();
        const { chat } = h.ok('chat.create', { projectId: project.id, title: 'Snapshot chat' });
        await settledRun(chat.id, 'Hello snapshot');

        const full = (await (await h.fetch(`/v1/projects/${project.id}/snapshot`)).json()) as ProjectSnapshot;
        expect(full.project.id).toBe(project.id);
        expect(full.statuses).toEqual([]);
        expect(full.labels).toEqual([]);
        expect(full.tasks).toEqual([]);
        expect(full.chats.map(entry => entry.id)).toContain(chat.id);
        expect(full.runs.length).toBeGreaterThan(0);

        // An app that asks for its tasks to be left out gets the same: there are none.
        expect(await (await h.fetch(`/v1/projects/${project.id}/snapshot?omitTasks=1`)).json()).toEqual(full);
    });

    test('leaves results out on request, says which sub-agents have one and reads those by their parent', async () => {
        const project = h.openRepo();
        const { chat } = h.ok('chat.create', { projectId: project.id });
        const root = { ...h.run(await settledRun(chat.id, 'Look around')), result: 'All done' };
        const child = { ...root, id: 'run_found', chatId: undefined, parentRunId: root.id, result: 'It is in a.ts' };
        const silent = { ...child, id: 'run_silent', result: undefined };
        for (const run of [root, child, silent]) upsertRun(h.store.db, run);

        const { runs } = (await (
            await h.fetch(`/v1/projects/${project.id}/snapshot?omitResults=1`)
        ).json()) as ProjectSnapshot;
        expect(runs.some(run => 'result' in run)).toBe(false);
        expect(runs.filter(run => run.hasResult).map(run => run.id)).toEqual(['run_found']);
        expect(await (await h.fetch(`/v1/runs/${root.id}/child-results`)).json()).toEqual({
            run_found: 'It is in a.ts',
        });
        expect((await h.fetch('/v1/runs/run_nope/child-results')).status).toBe(404);
    });
});

describe('items endpoints', () => {
    test('latest history is bounded, retains old decisions and exposes every older row', async () => {
        const { id } = h.openRepo();
        const { chat } = h.ok('chat.create', { projectId: id });
        const runId = await settledRun(chat.id, 'Start');
        const question = appendItem(h.store, runId, {
            kind: 'question',
            questionId: 'old-question',
            title: 'Choose',
            options: [],
        });
        for (let index = 0; index < 450; index++) {
            appendItem(h.store, runId, { kind: 'note', text: String(index) + 'x'.repeat(4096) });
        }
        appendItem(h.store, runId, { kind: 'user', text: 'Latest request' });
        for (let index = 0; index < 10; index++) {
            appendItem(h.store, runId, { kind: 'note', text: `tail-${index}` });
        }
        const all = await (await h.fetch(`/v1/runs/${runId}/items`)).json();
        const latest = await (await h.fetch(`/v1/runs/${runId}/items?history=page`)).json();
        expect(latest.items).toEqual([question, ...all.slice(-200)]);
        expect(latest.before).toBe(all.at(-200).seq);
        const fullBytes = Buffer.byteLength(JSON.stringify(all));
        const latestBytes = Buffer.byteLength(JSON.stringify(latest));
        expect(latestBytes).toBeLessThan(fullBytes / 2);
        console.info('Isolated history bytes', { fullBytes, latestBytes });
        const older = await (await h.fetch(`/v1/runs/${runId}/items?history=page&before=${latest.before}`)).json();
        const oldest = await (await h.fetch(`/v1/runs/${runId}/items?history=page&before=${older.before}`)).json();
        expect([
            ...oldest.items,
            ...older.items,
            ...latest.items.filter((i: { id: string }) => i.id !== question.id),
        ]).toEqual(all);
        expect(oldest.before).toBeUndefined();
    });

    test('latest history expands past 200 items to include the latest user message while paging earlier turns', async () => {
        const { id } = h.openRepo();
        const { chat } = h.ok('chat.create', { projectId: id });
        const runId = await settledRun(chat.id, 'First turn');
        for (let index = 0; index < 5; index++) {
            appendItem(h.store, runId, { kind: 'note', text: `older-${index}` });
        }
        const latestUser = appendItem(h.store, runId, { kind: 'user', text: 'Latest turn' });
        appendItem(h.store, runId, { kind: 'user', text: '', from: { kind: 'threadNotice', threads: [] } });
        for (let index = 0; index < 260; index++) {
            appendItem(h.store, runId, { kind: 'note', text: `step-${index}` });
        }

        const all = await (await h.fetch(`/v1/runs/${runId}/items`)).json();
        const latest = await (await h.fetch(`/v1/runs/${runId}/items?history=page`)).json();
        expect(latest.items[0]).toEqual(latestUser);
        expect(latest.items).toEqual(all.slice(all.findIndex((i: { id: string }) => i.id === latestUser.id)));
        expect(latest.before).toBe(latestUser.seq);

        const older = await (await h.fetch(`/v1/runs/${runId}/items?history=page&before=${latest.before}`)).json();
        expect([...older.items, ...latest.items]).toEqual(all);
        expect(older.before).toBeUndefined();
    });

    test('run and chat items come in seq order and honour ?after', async () => {
        const { id } = h.openRepo();
        const { chat } = h.ok('chat.create', { projectId: id });

        expect(await (await h.fetch(`/v1/chats/${chat.id}/items`)).json()).toEqual([]);

        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Build a thing' });

        await Bun.sleep(150);

        const items = (await (await h.fetch(`/v1/runs/${runId}/items`)).json()) as { seq: number; body: unknown }[];

        expect(items.map(item => item.seq)).toEqual(items.map((_, index) => index + 1));
        expect(items[0].body).toEqual({ kind: 'user', text: 'Build a thing' });
        expect(await (await h.fetch(`/v1/chats/${chat.id}/items`)).json()).toEqual(items);
        expect(await (await h.fetch(`/v1/runs/${runId}/items?after=${items.length - 1}`)).json()).toEqual(
            items.slice(-1)
        );
        expect((await h.fetch(`/v1/runs/${runId}/items?after=-1`)).status).toBe(400);
        expect((await h.fetch('/v1/runs/run_nope/items')).status).toBe(404);
        expect((await h.fetch('/v1/chats/cht_nope/items')).status).toBe(404);
    });
});

interface Frame {
    id: string;
    event: string;
    data: ClowdyEvent;
}

/** Reads SSE frames from a response until `count` events arrived (or the stream ends). */
async function readFrames(
    response: Response,
    count: number,
    timeoutMs = 3000
): Promise<{ frames: Frame[]; raw: string }> {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const frames: Frame[] = [];
    let raw = '';
    const deadline = Date.now() + timeoutMs;

    while (frames.length < count && Date.now() < deadline) {
        const chunk = await Promise.race([reader.read(), Bun.sleep(deadline - Date.now()).then(() => undefined)]);

        if (!chunk || chunk.done) {
            break;
        }

        raw += decoder.decode(chunk.value, { stream: true });

        frames.length = 0;

        for (const block of raw.split('\n\n')) {
            const id = /^id: (.*)$/m.exec(block)?.[1];
            const event = /^event: (.*)$/m.exec(block)?.[1];
            const data = /^data: (.*)$/m.exec(block)?.[1];

            if (id && event && data) {
                frames.push({ id, event, data: JSON.parse(data) });
            }
        }
    }

    await reader.cancel();

    return { frames, raw };
}

describe('event stream', () => {
    // The log is not empty at start: the daemon made the personal space, and that event has the first cursor.
    const seed = () => {
        const { id } = h.openRepo();

        h.ok('chat.create', { projectId: id, title: 'one' });
        h.ok('chat.create', { projectId: id, title: 'two' });

        return id;
    };

    test('replays from a cursor, then goes live; ids are cursors and the frame name is clowdy', async () => {
        const start = h.store.headCursor();
        const projectId = seed();

        // After the event of opening the project: the two chats come first, the live one after them.
        const abort = new AbortController();
        const response = await h.fetch(`/v1/events?cursor=${start + 1}`, { signal: abort.signal });

        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toContain('text/event-stream');

        const pending = readFrames(response, 3);

        await Bun.sleep(30);
        h.ok('chat.create', { projectId, title: 'live' });

        const { frames, raw } = await pending;

        expect(frames.map(frame => frame.id)).toEqual([start + 2, start + 3, start + 4].map(String));
        expect(frames.every(frame => frame.event === SSE_EVENT)).toBe(true);
        expect(frames.map(frame => frame.data.cursor)).toEqual([start + 2, start + 3, start + 4]);
        expect(frames[2].data.data).toMatchObject({ type: 'chat.upserted', chat: { title: 'live' } });
        // The frame is built around the stored text of the event, and says exactly what the event as JSON says.
        expect(
            raw
                .match(/^data: .*$/gm)
                ?.slice(0, 3)
                .map(line => line.slice('data: '.length))
        ).toEqual(h.store.eventsAfter(start + 1, undefined, 3).map(event => JSON.stringify(event)));
    });

    test('the stream carries CORS headers for an allowed origin', async () => {
        const response = await h.fetch('/v1/events', { headers: { origin: 'app://clowdy' } });

        expect(response.headers.get('access-control-allow-origin')).toBe('app://clowdy');
        await response.body!.cancel();
    });

    test('Last-Event-ID resumes without gaps or repeats', async () => {
        const start = h.store.headCursor();
        const projectId = seed();

        const first = await readFrames(await h.fetch(`/v1/events?cursor=${start}`), 2);
        const lastId = first.frames[1].id;

        h.ok('chat.create', { projectId, title: 'after the drop' });

        const resumed = await readFrames(await h.fetch('/v1/events', { headers: { 'last-event-id': lastId } }), 2);

        expect(lastId).toBe(String(start + 2));
        expect(resumed.frames.map(frame => frame.id)).toEqual([start + 3, start + 4].map(String));
    });

    test('without a cursor only new events arrive', async () => {
        const projectId = seed();
        const head = h.store.headCursor();

        const pending = readFrames(await h.fetch('/v1/events'), 1);

        await Bun.sleep(30);
        h.ok('chat.create', { projectId, title: 'new' });

        expect((await pending).frames.map(frame => frame.id)).toEqual([String(head + 1)]);
    });

    test('a cursor ahead of the log is 410 with a JSON body; a bad one is 400', async () => {
        seed();

        const gone = await h.fetch('/v1/events?cursor=999');

        expect(gone.status).toBe(410);
        expect(await gone.json()).toMatchObject({
            ok: false,
            error: { code: 'invalid', details: { cursor: 999, head: h.store.headCursor() } },
        });
        expect((await h.fetch('/v1/events', { headers: { 'last-event-id': '999' } })).status).toBe(410);
        expect((await h.fetch('/v1/events?cursor=abc')).status).toBe(400);
        expect((await h.fetch('/v1/events?cursor=-1')).status).toBe(400);
    });

    test('the projectId filter hides other projects', async () => {
        const mine = seed();
        const other = h.openRepo('other');

        h.ok('chat.create', { projectId: other.id });
        h.ok('chat.create', { projectId: mine, title: 'three' });

        const { frames } = await readFrames(await h.fetch(`/v1/events?cursor=0&projectId=${other.id}`), 2, 600);

        expect(frames.map(frame => frame.data.projectId)).toEqual([other.id, other.id]);
    });

    test('an idle stream gets heartbeat comments', async () => {
        await h.stop();
        h = await startHarness({}, { heartbeatMs: 40 });

        const response = await h.fetch('/v1/events');
        const reader = response.body!.getReader();
        const decoder = new TextDecoder();
        let raw = '';

        while (!raw.includes(': heartbeat\n\n')) {
            const chunk = await reader.read();

            raw += decoder.decode(chunk.value);
        }

        await reader.cancel();
        expect(raw).toContain('retry: 2000');
    });

    test('a closed connection stops the stream and releases its subscription', async () => {
        const subscribers = () => (h.store as unknown as { listeners: Set<unknown> }).listeners.size;
        const before = subscribers();
        const response = await h.fetch('/v1/events');
        const reader = response.body!.getReader();

        await reader.read();
        await Bun.sleep(30);
        expect(subscribers()).toBe(before + 1);
        await reader.cancel();
        await Bun.sleep(50);
        expect(subscribers()).toBe(before);
    });
});
