import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';

import { type ActorContext, getChatOwner, getRunOwner, LOCAL_OWNER_ACTOR, memberActor } from '../src/actor';
import { executeCommand, executeCommandAsync } from '../src/commands';
import { openDatabase } from '../src/db/connection';
import { listItems } from '../src/db/items';
import { MIGRATIONS } from '../src/db/migrations';
import { createChat, deleteChat } from '../src/domain/chats';
import { projectsInfo } from '../src/domain/projects';
import { projectSnapshot, rootSnapshot } from '../src/domain/snapshots';
import { projectWorktrees } from '../src/domain/worktrees';
import { fsRoutes } from '../src/http/fs-routes';
import { storeFeed } from '../src/http/interactive-socket';
import { createRoutes } from '../src/http/routes';
import { serverRoutes } from '../src/http/servers';
import { eventStream } from '../src/http/sse';
import { terminalRoutes } from '../src/http/terminals';
import { coordinationTools } from '../src/runs/coordination-tools';
import { prepareFork } from '../src/runs/fork';
import { ServerService } from '../src/servers/service';
import { Store } from '../src/store';
import { TerminalService } from '../src/terminals/service';
import {
    cleanTempDirs,
    command,
    git,
    latch,
    makeRepo,
    ScriptEngine,
    scriptEngines,
    startHarness,
    tempDir,
    waitFor,
} from './helpers';

import type { Chat } from '@clowdy/protocol';
import type { Pty } from '../src/terminals/pty';

afterAll(cleanTempDirs);

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
    for (const stop of cleanup.splice(0).reverse()) {
        await stop();
    }
});

function routeActorMap(defaultActor: ActorContext = LOCAL_OWNER_ACTOR) {
    const map = new WeakMap<Request, ActorContext>();
    return {
        bind: (request: Request, actor: ActorContext) => {
            map.set(request, actor);
            return request;
        },
        actorOf: (request: Request) => map.get(request) ?? defaultActor,
    };
}

function fakePty(): Pty {
    return {
        pid: 4242,
        write() {},
        resize() {},
        kill() {},
    };
}

describe('daemon actor isolation (Stage B1)', () => {
    test('migration v66 adds chat/event owner columns and composite command idempotency PK', () => {
        const path = join(tempDir('actor-v66'), 'clowdy.db');
        const before = openDatabase(
            path,
            MIGRATIONS.filter(m => m.version < 66)
        );
        before.run("INSERT INTO projects (id, name, task_prefix, created_at) VALUES ('prj_1', 'Space', 'SP', 1)");
        before.run(
            "INSERT INTO task_statuses (id, project_id, name, category, position) VALUES ('sts_1', 'prj_1', 'To do', 'todo', 0)"
        );
        before.run(
            "INSERT INTO chats (id, project_id, title, mode, created_at, updated_at) VALUES ('cht_1', 'prj_1', 'Local', 'autopilot', 1, 1)"
        );
        before.run(
            `INSERT INTO events (at, project_id, type, data) VALUES
            (1, 'prj_1', 'chat.upserted', '{"type":"chat.upserted","chat":{"id":"cht_1"}}'),
            (2, 'prj_1', 'task.upserted', '{"type":"task.upserted","task":{"id":"tsk_1"}}'),
            (3, 'prj_1', 'artifact.added', '{"type":"artifact.added","artifact":{"id":"art_1","runId":"run_1"}}'),
            (4, 'prj_1', 'artifact.added', '{"type":"artifact.added","artifact":{"id":"art_2"}}')`
        );
        before.run(
            'INSERT INTO commands (request_id, result, at) VALUES (\'req_1\', \'{"ok":true,"requestId":"req_1","data":1}\', 1)'
        );
        before.close();

        const upgraded = openDatabase(path);
        expect(getChatOwner(upgraded, 'cht_1')).toBeUndefined();

        const eventFlags = upgraded
            .query('SELECT type, owner_scoped, owner_backend_id, owner_user_id FROM events ORDER BY cursor')
            .all() as Array<{
            type: string;
            owner_scoped: number;
            owner_backend_id: string | null;
            owner_user_id: string | null;
        }>;
        expect(eventFlags).toEqual([
            { type: 'chat.upserted', owner_scoped: 1, owner_backend_id: null, owner_user_id: null },
            { type: 'task.upserted', owner_scoped: 0, owner_backend_id: null, owner_user_id: null },
            { type: 'artifact.added', owner_scoped: 1, owner_backend_id: null, owner_user_id: null },
            { type: 'artifact.added', owner_scoped: 0, owner_backend_id: null, owner_user_id: null },
        ]);

        const store = new Store(upgraded);
        expect(store.commandResult('req_1', 'owner')).toEqual({ ok: true, requestId: 'req_1', data: 1 });
        expect(store.commandResult('req_1', 'bnd_1\0usr_bob')).toBeUndefined();
        store.tx(() => store.saveCommandResult({ ok: true, requestId: 'req_1', data: 2 }, 'bnd_1\0usr_bob'));
        expect(store.commandResult('req_1', 'owner')).toEqual({ ok: true, requestId: 'req_1', data: 1 });
        expect(store.commandResult('req_1', 'bnd_1\0usr_bob')).toEqual({ ok: true, requestId: 'req_1', data: 2 });
        upgraded.close();
    });

    test('ownership persists and inherits across chats, messages, threads, forks, and deletes', async () => {
        const engine = new ScriptEngine(async function* ({ number }) {
            yield { type: 'session', sessionId: `s-${number}` };
            yield { type: 'text', delta: 'Done.', done: true, messageId: `msg-${number}` };
            yield { type: 'done', result: 'Done.' };
        });
        engine.canFork = true;
        engine.forkAnswer = async ({ sessionId }) => ({ sessionId: `${sessionId}-fork` });

        const h = await startHarness({}, { engines: new Map([['fake', engine]]) });
        cleanup.push(() => h.stop());

        const sharedRepo = makeRepo(tempDir('shared'), 'shared-repo');
        const privateRepo = makeRepo(tempDir('priv'), 'private-repo');
        const { project: shared } = h.ok('project.add', { name: 'Shared Space', folders: [sharedRepo] });
        const { project: priv } = h.ok('project.add', { name: 'Private Space', folders: [privateRepo] });

        const bob = memberActor('bnd_1', 'usr_bob', new Set([shared.id]));
        const carol = memberActor('bnd_1', 'usr_carol', new Set([shared.id]));

        // Same requestId per actor produces isolated command cache entries.
        const reqId = 'shared-request-id';
        const aliceCreated = await executeCommandAsync(h.daemon.services, {
            requestId: reqId,
            type: 'chat.create',
            projectId: shared.id,
            title: 'Alice chat',
        });
        const bobCreated = await executeCommandAsync(
            h.daemon.services,
            { requestId: reqId, type: 'chat.create', projectId: shared.id, title: 'Bob chat' },
            bob
        );
        const carolCreated = await executeCommandAsync(
            h.daemon.services,
            { requestId: reqId, type: 'chat.create', projectId: shared.id, title: 'Carol chat' },
            carol
        );

        expect(aliceCreated.ok && bobCreated.ok && carolCreated.ok).toBe(true);
        const aliceChatId = (aliceCreated as { ok: true; data: { chat: { id: string } } }).data.chat.id;
        const bobChatId = (bobCreated as { ok: true; data: { chat: { id: string } } }).data.chat.id;
        const carolChatId = (carolCreated as { ok: true; data: { chat: { id: string } } }).data.chat.id;

        expect(aliceChatId).not.toBe(bobChatId);
        expect(bobChatId).not.toBe(carolChatId);
        expect(getChatOwner(h.store.db, aliceChatId)).toBeUndefined();
        expect(getChatOwner(h.store.db, bobChatId)).toEqual({ backendId: 'bnd_1', userId: 'usr_bob' });
        expect(getChatOwner(h.store.db, carolChatId)).toEqual({ backendId: 'bnd_1', userId: 'usr_carol' });

        // An ordinary chat and its first run preserve actor ownership.
        const bobStarted = await executeCommandAsync(
            h.daemon.services,
            command('chat.create', { projectId: shared.id, title: 'Team work', engine: 'fake' }),
            bob
        );
        expect(bobStarted.ok).toBe(true);
        const bobStartedChatId = (bobStarted as { ok: true; data: { chat: Chat } }).data.chat.id;
        const sent = executeCommand(
            h.daemon.services,
            command('chat.send', { chatId: bobStartedChatId, text: 'Team work' }),
            bob
        );
        expect(sent.ok).toBe(true);
        const bobStartedRunId = (sent as { ok: true; data: { runId: string } }).data.runId;
        expect(getChatOwner(h.store.db, bobStartedChatId)).toEqual({ backendId: 'bnd_1', userId: 'usr_bob' });
        expect(getRunOwner(h.store.db, bobStartedRunId)).toEqual({ backendId: 'bnd_1', userId: 'usr_bob' });
        await waitFor(() => {
            const run = h.daemon.services.runs.require(bobStartedRunId);
            return run.status === 'succeeded';
        }, 'Bob started run succeeds');

        // Thread creation inherits parent's owner even when invoked internally by the agent runtime.
        const parentBobChat = h.daemon.services.store.read(() =>
            h.store.db.query('SELECT id FROM chats WHERE id = ?').get(bobStartedChatId)
        );
        expect(parentBobChat).toBeTruthy();
        const childThread = h.daemon.services.threads.createThreadChat(
            projectSnapshot(h.store, shared.id, bob).chats.find(c => c.id === bobStartedChatId)!,
            shared,
            false,
            {
                projectId: shared.id,
                parentChatId: bobStartedChatId,
                title: 'Bob child thread',
            }
        );
        expect(getChatOwner(h.store.db, childThread.id)).toEqual({ backendId: 'bnd_1', userId: 'usr_bob' });

        // Fork inherits source chat's owner.
        const bobStream = projectSnapshot(h.store, shared.id, bob);
        const bobRun = bobStream.runs.find(r => r.id === bobStartedRunId)!;
        expect(bobRun).toBeDefined();
        const items = h.store.db
            .query('SELECT id, seq, body FROM stream_items WHERE run_id = ? ORDER BY seq')
            .all(bobRun.id) as Array<{ id: string; seq: number; body: string }>;
        const assistantItem = items.find(i => JSON.parse(i.body).kind === 'assistant')!;
        const { apply: commitFork } = await prepareFork(h.daemon.services, bobStartedChatId, assistantItem.id);
        const forked = h.store.tx(() => commitFork()) as { chat: { id: string } };
        expect(getChatOwner(h.store.db, forked.chat.id)).toEqual({ backendId: 'bnd_1', userId: 'usr_bob' });

        // Cross-actor mutations are refused cleanly; local owner also cannot touch teammates' chats.
        expect(
            executeCommand(h.daemon.services, command('chat.rename', { chatId: aliceChatId, title: 'Hijack' }), bob)
        ).toMatchObject({ ok: false, error: { code: 'not_found' } });
        expect(
            executeCommand(
                h.daemon.services,
                command('chat.rename', { chatId: bobChatId, title: 'Leak' }),
                LOCAL_OWNER_ACTOR
            )
        ).toMatchObject({ ok: false, error: { code: 'not_found' } });
        expect(
            executeCommand(h.daemon.services, command('project.update', { projectId: shared.id, name: 'No' }), bob)
        ).toMatchObject({ ok: false, error: { code: 'unauthorized' } });
        expect(
            executeCommand(
                h.daemon.services,
                command('run.decide', { runId: bobStartedRunId, approvalId: 'app_1', decision: 'allow_always' }),
                bob
            )
        ).toMatchObject({ ok: false, error: { code: 'unauthorized' } });
        expect(
            executeCommand(
                h.daemon.services,
                command('workspace.open', {
                    projectId: shared.id,
                    folderId: shared.folders[0]!.id,
                    path: tempDir('outside-wt'),
                }),
                bob
            )
        ).toMatchObject({ ok: false, error: { code: 'invalid' } });

        // Snapshots and task details hide teammates' chats & private projects; non-owners get no home path.
        const aliceRoot = rootSnapshot(h.store, LOCAL_OWNER_ACTOR);
        const bobRoot = rootSnapshot(h.store, bob);
        expect(aliceRoot.home).toBeString();
        expect(bobRoot.home).toBeUndefined();
        expect(aliceRoot.projects.some(p => p.id === priv.id)).toBe(true);
        expect(bobRoot.projects.map(p => p.id)).toEqual([shared.id]);
        expect(aliceRoot.activity?.chats.map(c => c.id)).toContain(aliceChatId);
        expect(aliceRoot.activity?.chats.map(c => c.id)).not.toContain(bobChatId);
        expect(aliceRoot.activity?.chats.map(c => c.id)).not.toContain(bobStartedChatId);
        expect(bobRoot.activity?.chats.map(c => c.id)).toContain(bobChatId);
        expect(bobRoot.activity?.chats.map(c => c.id)).not.toContain(aliceChatId);
        expect(bobRoot.activity?.chats.map(c => c.id)).not.toContain(carolChatId);

        expect(() => projectSnapshot(h.store, priv.id, bob)).toThrow();

        // Worktrees view hides other members' chat titles on shared worktrees.
        const wtPath = join(h.config.workspacesDir, 'shared-wt');
        mkdirSync(h.config.workspacesDir, { recursive: true });
        git(sharedRepo, 'worktree', 'add', '-b', 'shared-wt', wtPath);
        const bobWtChat = (await executeCommandAsync(
            h.daemon.services,
            {
                requestId: 'bob-wt',
                type: 'chat.create',
                projectId: shared.id,
                title: 'Bob Secret Branch Chat',
                workspace: { mode: 'existing', path: realpathSync(wtPath) },
            },
            bob
        )) as { ok: true; data: { chat: { id: string } } };
        expect(bobWtChat).toMatchObject({ ok: true });
        const aliceWts = await projectWorktrees(h.store, shared, undefined, LOCAL_OWNER_ACTOR);
        expect(aliceWts[0]!.worktrees.flatMap(w => w.chats).map(c => c.title)).not.toContain('Bob Secret Branch Chat');
        const bobWts = await projectWorktrees(h.store, shared, undefined, bob);
        expect(bobWts[0]!.worktrees.flatMap(w => w.chats).map(c => c.title)).toContain('Bob Secret Branch Chat');

        // ProjectsInfo counts are scoped per actor.
        const aliceInfo = await projectsInfo(h.store, shared.id, LOCAL_OWNER_ACTOR);
        const bobInfo = await projectsInfo(h.store, shared.id, bob);
        expect(aliceInfo[0]!.chats).toBe(1);
        expect(bobInfo[0]!.chats).toBe(5); // bobChat + bobStarted + childThread + forked + bobWtChat

        // chat.deleted captures owner before delete and publishes only to that owner.
        const cursorBeforeDelete = h.store.headCursor();
        deleteChat(h.store, bobChatId, h.daemon.services.attachments);
        expect(h.store.eventsAfter(cursorBeforeDelete, shared.id, 50, LOCAL_OWNER_ACTOR)).toEqual([]);
        expect(h.store.eventsAfter(cursorBeforeDelete, shared.id, 50, bob).map(e => e.data.type)).toEqual([
            'chat.deleted',
        ]);
    });

    test('eventBatchAfter, SSE, and interactive feed advance cursor across hidden event bursts without skipping or stalling', async () => {
        const h = await startHarness();
        cleanup.push(() => h.stop());
        const repo = makeRepo(tempDir('feed'), 'feed-repo');
        const { project } = h.ok('project.add', { name: 'Feed Space', folders: [repo] });
        const bob = memberActor('bnd_1', 'usr_bob', new Set([project.id]));

        const aliceChat = h.store.tx(() => createChat(h.store, { projectId: project.id, title: 'Alice' }));
        const startCursor = h.store.headCursor();

        // Emit >50 consecutive Bob-only events followed by 1 Alice event.
        h.store.tx(() => {
            const bobChat = createChat(h.store, {
                projectId: project.id,
                title: 'Bob',
                owner: { backendId: 'bnd_1', userId: 'usr_bob' },
            });
            for (let i = 0; i < 60; i++) {
                h.store.emit(project.id, { type: 'chat.upserted', chat: { ...bobChat, title: `Bob ${i}` } });
            }
            h.store.emit(project.id, { type: 'chat.upserted', chat: { ...aliceChat, title: 'Alice Next' } });
        });

        const feed = storeFeed(h.store, LOCAL_OWNER_ACTOR);
        const batch = feed.batch!(startCursor, project.id, 10);
        expect(batch.rows.length).toBe(1);
        expect(JSON.parse(batch.rows[0]!.json).data.chat.title).toBe('Alice Next');
        expect(batch.nextCursor).toBe(h.store.headCursor());

        // Emit trailing Bob events at the tip; empty batch still advances nextCursor to head.
        h.store.tx(() => {
            const bobChat = h.store.db.query('SELECT id FROM chats WHERE owner_user_id = ?').get('usr_bob') as {
                id: string;
            };
            h.store.emit(
                project.id,
                {
                    type: 'chat.deleted',
                    chatId: bobChat.id,
                    runIds: [],
                },
                undefined,
                { backendId: 'bnd_1', userId: 'usr_bob' }
            );
        });
        const tailBatch = feed.batch!(batch.nextCursor, project.id, 10);
        expect(tailBatch.rows).toEqual([]);
        expect(tailBatch.nextCursor).toBe(h.store.headCursor());

        // Verify SSE delivers only Alice's event and not Bob's 60 events.
        const stream = eventStream(h.store, startCursor, project.id, 50, LOCAL_OWNER_ACTOR);
        const reader = stream.getReader();
        const chunks: string[] = [];
        const retryChunk = await reader.read();
        chunks.push(new TextDecoder().decode(retryChunk.value));
        const aliceChunk = await reader.read();
        chunks.push(new TextDecoder().decode(aliceChunk.value));
        await reader.cancel();
        expect(chunks.join('')).toContain('Alice Next');
        expect(chunks.join('')).not.toContain('Bob ');
    });

    test('HTTP routes, terminals, and servers enforce actor project visibility and owner-only restrictions', async () => {
        const h = await startHarness();
        cleanup.push(() => h.stop());
        const sharedRepo = makeRepo(tempDir('http-s'), 'http-shared');
        const privRepo = makeRepo(tempDir('http-p'), 'http-priv');
        const { project: shared } = h.ok('project.add', { name: 'Shared', folders: [sharedRepo] });
        const { project: priv } = h.ok('project.add', { name: 'Private', folders: [privRepo] });
        const aliceChat = h.store.tx(() => createChat(h.store, { projectId: shared.id, title: 'Alice HTTP' }));
        const actors = routeActorMap(LOCAL_OWNER_ACTOR);
        const bob = memberActor('bnd_1', 'usr_bob', new Set([shared.id]));

        const ctx = {
            services: h.daemon.services,
            startedAt: Date.now(),
            version: '1.0.0',
            actorOf: actors.actorOf,
            shutdown() {},
            keepOpen() {},
        };
        const routes = [...createRoutes(ctx), ...fsRoutes(ctx), ...terminalRoutes(ctx), ...serverRoutes(ctx)];
        const call = async (method: string, path: string, actor: ActorContext, body?: unknown) => {
            const url = new URL(`http://127.0.0.1${path}`);
            const request = actors.bind(
                new Request(url, {
                    method,
                    ...(body !== undefined && {
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify(body),
                    }),
                }),
                actor
            );
            const match = routes.find(r => r.method === method && r.pattern.test(url.pathname));
            if (!match) throw new Error(`No route matched ${method} ${path}`);
            const params = (match.pattern.exec(url.pathname) ?? []).slice(1).map(decodeURIComponent);
            try {
                return await match.handle(request, url, params);
            } catch (error) {
                return error;
            }
        };
        expect(await call('GET', '/v1/server-update', bob)).toMatchObject({ code: 'unauthorized' });
        expect(await call('POST', '/v1/server-update', bob, { version: 42 })).toMatchObject({ code: 'unauthorized' });

        // Owner-only endpoints refuse non-owners with unauthorized.
        expect(await call('GET', '/v1/power', bob)).toMatchObject({ code: 'unauthorized' });
        expect(await call('GET', '/v1/agent-isolation', bob)).toMatchObject({ code: 'unauthorized' });
        expect(
            await call('POST', '/v1/agent-isolation', bob, {
                enabled: false,
                paths: [],
                network: 'device',
                modelPorts: [],
            })
        ).toMatchObject({ code: 'unauthorized' });
        for (const path of [
            '/v1/archive-retention',
            '/v1/archive-retention/preview?value=30',
            '/v1/database',
            '/v1/usage/counts',
        ])
            expect(await call('GET', path, bob), path).toMatchObject({ code: 'unauthorized' });
        expect(await call('POST', '/v1/database/compact', bob, {})).toMatchObject({ code: 'unauthorized' });
        expect(await call('GET', '/v1/backend-worker', bob)).toMatchObject({ code: 'unauthorized' });
        expect(
            await call('POST', `/v1/projects/${shared.id}/git/publish`, bob, {
                folderId: shared.folders[0]!.id,
                name: 'mine',
                private: true,
            })
        ).toMatchObject({ code: 'unauthorized' });
        // A push is open to the member: what refuses it is the repository, which has nowhere to push to.
        expect(
            await call('POST', `/v1/projects/${shared.id}/git/push`, bob, { folderId: shared.folders[0]!.id })
        ).toMatchObject({ code: 'invalid', message: 'The repository has no origin' });
        expect(
            await call('POST', `/v1/projects/${shared.id}/git/branch-delete`, bob, {
                action: 'delete',
                folderId: shared.folders[0]!.id,
                branch: 'feature',
                originCommit: 'a'.repeat(40),
            })
        ).toMatchObject({ code: 'unauthorized' });

        // Invisible project and peer chat routes fail closed with not_found.
        expect(await call('GET', `/v1/projects/${priv.id}/fs/list?folderId=${priv.folders[0]!.id}`, bob)).toMatchObject(
            {
                code: 'not_found',
            }
        );
        expect(await call('GET', `/v1/chats/${aliceChat.id}/items`, bob)).toMatchObject({ code: 'not_found' });

        // A member learns nothing of the files beside the folder, also not through a link in it.
        symlinkSync(privRepo, join(sharedRepo, 'beside'));
        const resolvePath = (path: string) =>
            call(
                'GET',
                `/v1/projects/${shared.id}/path/resolve?${new URLSearchParams({ folderId: shared.folders[0]!.id, path })}`,
                bob
            );
        expect(await resolvePath('beside')).toMatchObject({ code: 'invalid' });
        expect(await resolvePath(privRepo)).toMatchObject({ code: 'invalid' });
        expect(await resolvePath('README.md')).toBeInstanceOf(Response);
        expect(
            await call(
                'GET',
                `/v1/projects/${shared.id}/path/file?${new URLSearchParams({ folderId: shared.folders[0]!.id, path: 'README.md' })}`,
                bob
            )
        ).toMatchObject({ code: 'unauthorized' });

        const previewFile = (projectId: string, folderId: string, path: string) =>
            call('POST', `/v1/projects/${projectId}/fs/preview`, bob, { folderId, path });
        const preview = await previewFile(shared.id, shared.folders[0]!.id, 'README.md');
        expect(preview).toBeInstanceOf(Response);
        if (!(preview instanceof Response)) throw new Error('Expected a preview response');
        expect((await fetch((await preview.json()).url)).status).toBe(200);
        expect(await previewFile(shared.id, shared.folders[0]!.id, 'beside/README.md')).toMatchObject({
            code: 'invalid',
        });
        expect(await previewFile(priv.id, priv.folders[0]!.id, 'README.md')).toMatchObject({ code: 'not_found' });
        expect(await previewFile(shared.id, priv.folders[0]!.id, 'README.md')).toMatchObject({ code: 'not_found' });

        // Terminals and servers isolate state per actor.
        const terminals = new TerminalService({ spawn: fakePty });
        cleanup.push(() => terminals.stop());
        const servers = new ServerService({ store: h.store, terminals });
        cleanup.push(() => servers.stopAll());

        const place = { folder: shared.folders[0]!, path: shared.folders[0]!.path };
        const aliceTrm = terminals.create(
            shared,
            { projectId: shared.id, folderId: shared.folders[0]!.id, cols: 80, rows: 24 },
            place,
            undefined,
            undefined,
            LOCAL_OWNER_ACTOR
        );
        const bobTrm = terminals.create(
            shared,
            { projectId: shared.id, folderId: shared.folders[0]!.id, cols: 80, rows: 24 },
            place,
            undefined,
            undefined,
            bob
        );

        expect(terminals.list(shared.id, LOCAL_OWNER_ACTOR).map(t => t.id)).toEqual([aliceTrm.id]);
        expect(terminals.list(shared.id, bob).map(t => t.id)).toEqual([bobTrm.id]);
        expect(terminals.find(aliceTrm.id, bob)).toBeUndefined();
        expect(() => terminals.remove(aliceTrm.id, bob)).toThrow();
        terminals.remove(bobTrm.id, bob);
        expect(terminals.find(aliceTrm.id, LOCAL_OWNER_ACTOR)).toBeDefined();
        expect(await servers.list(shared, place, bob)).toEqual({ servers: [], problems: [] });
    });

    test('isolates workspaces, chat_tell, attachments, annotation drafts, workflows, viewed marks, board notes, and recovery notices', async () => {
        const engine = new ScriptEngine(async function* ({ number }) {
            yield { type: 'session', sessionId: `s-${number}` };
            yield { type: 'text', delta: 'ok', done: false };
            yield { type: 'text', delta: '', done: true, messageId: `m-${number}` };
            yield { type: 'done', result: 'ok' };
        });
        engine.canFork = true;
        const h = await startHarness({}, { engines: scriptEngines(engine) });
        cleanup.push(() => h.stop());
        const repo = makeRepo(tempDir('iso-deep'), 'iso-repo');
        git(repo, 'branch', 'other-base');
        const { project } = h.ok('project.add', { name: 'Iso Space', folders: [repo] });
        const folderId = project.folders[0]!.id;
        const bob = memberActor('bnd_1', 'usr_bob', new Set([project.id]));

        // Alice creates a managed worktree chat; Bob creates a chat too.
        const aliceCreated = (await executeCommandAsync(
            h.daemon.services,
            {
                requestId: 'iso-alice-wt',
                type: 'chat.create',
                projectId: project.id,
                title: 'Alice Workspace Chat',
                workspace: { mode: 'new', branchName: 'alice-iso' },
            },
            LOCAL_OWNER_ACTOR
        )) as { ok: true; data: { chat: { id: string; workspace: { id: string; path: string } } } };
        expect(aliceCreated.ok).toBe(true);
        const aliceChatId = aliceCreated.data.chat.id;
        const aliceWs = aliceCreated.data.chat.workspace;
        const aliceSent = executeCommand(
            h.daemon.services,
            command('chat.send', { chatId: aliceChatId, text: 'make tree' }),
            LOCAL_OWNER_ACTOR
        ) as { ok: true; data: { runId: string } };
        await waitFor(
            () => h.daemon.services.runs.require(aliceSent.data.runId).status === 'succeeded',
            'Alice run done'
        );

        const bobChat = executeCommand(
            h.daemon.services,
            command('chat.create', { projectId: project.id, title: 'Bob Workspace Chat' }),
            bob
        ) as { ok: true; data: { chat: { id: string } } };
        const bobChatId = bobChat.data.chat.id;
        const bobSent = executeCommand(
            h.daemon.services,
            command('chat.send', { chatId: bobChatId, text: 'hello' }),
            bob
        ) as { ok: true; data: { runId: string } };
        await waitFor(() => h.daemon.services.runs.require(bobSent.data.runId).status === 'succeeded', 'Bob run done');

        // 1. Cross-actor workspaceId discovery & access isolation
        const bobInfo = await projectsInfo(h.store, project.id, bob);
        expect(bobInfo[0]!.workspaces ?? []).toEqual([]);
        const bobWts = await projectWorktrees(h.store, project, undefined, bob);
        const aliceEntryInBobWts = bobWts[0]!.worktrees.find(w => w.path === realpathSync(aliceWs.path));
        expect(aliceEntryInBobWts).toBeDefined();
        expect(aliceEntryInBobWts!.workspaceId).toBeUndefined();
        expect(aliceEntryInBobWts!.blocked).toBe('chats');
        expect(aliceEntryInBobWts!.chats).toEqual([]);

        const actors = routeActorMap(LOCAL_OWNER_ACTOR);
        const routes = [
            ...createRoutes({
                services: h.daemon.services,
                startedAt: Date.now(),
                version: '0.0.1',
                actorOf: actors.actorOf,
                shutdown: () => {},
                keepOpen: () => {},
            }),
            ...fsRoutes({
                services: h.daemon.services,
                startedAt: Date.now(),
                version: '0.0.1',
                actorOf: actors.actorOf,
                shutdown: () => {},
                keepOpen: () => {},
            }),
        ];
        const call = async (
            method: 'GET' | 'POST' | 'PUT' | 'DELETE',
            path: string,
            actor: ActorContext,
            body?: unknown,
            rawBytes?: Uint8Array
        ) => {
            const url = new URL(`http://127.0.0.1${path}`);
            const init: RequestInit = { method };
            if (rawBytes) {
                init.body = Buffer.from(rawBytes);
                init.headers = { 'content-type': 'image/png' };
            } else if (body !== undefined) {
                init.body = JSON.stringify(body);
                init.headers = { 'content-type': 'application/json' };
            }
            const req = actors.bind(new Request(url, init), actor);
            for (const r of routes) {
                if (r.method !== method) continue;
                const match = r.pattern.exec(url.pathname);
                if (!match) continue;
                try {
                    return await r.handle(req, url, match.slice(1).map(decodeURIComponent));
                } catch (error) {
                    const code = (error as { code?: string })?.code;
                    const status =
                        code === 'not_found' ? 404 : code === 'unauthorized' ? 403 : code === 'conflict' ? 409 : 400;
                    return Response.json({ error: code ?? 'error' }, { status });
                }
            }
            throw new Error(`No route matched ${method} ${path}`);
        };

        const fsRes = await call(
            'GET',
            `/v1/projects/${project.id}/fs/list?folderId=${folderId}&workspaceId=${aliceWs.id}`,
            bob
        );
        expect(fsRes.status).toBe(404);
        const docsRes = await call('GET', `/v1/projects/${project.id}/docs?workspaceId=${aliceWs.id}`, bob);
        expect(docsRes.status).toBe(404);

        expect(
            executeCommand(
                h.daemon.services,
                command('workspace.setComparisonBase', {
                    projectId: project.id,
                    workspaceId: aliceWs.id,
                    baseBranch: 'other-base',
                }),
                bob
            )
        ).toMatchObject({ ok: false, error: { code: 'not_found' } });
        expect(
            executeCommand(
                h.daemon.services,
                command('workspace.open', {
                    projectId: project.id,
                    folderId,
                    path: aliceWs.path,
                }),
                bob
            )
        ).toMatchObject({ ok: false, error: { code: 'conflict' } });

        // 2. chat_tell cannot cross actors
        const bobRunRecord = h.store.tx(() =>
            h.daemon.services.runs.createRun({
                project,
                role: 'orchestrator',
                chatId: bobChatId,
                summary: 'tell test',
                engine: 'fake',
            })
        );
        h.store.db.query("UPDATE runs SET status = 'running' WHERE id = ?").run(bobRunRecord.id);
        const liveBobRun = h.daemon.services.runs.require(bobRunRecord.id);
        expect(() => h.daemon.services.threads.tellChat(liveBobRun, { chat: aliceChatId, message: 'pwn' })).toThrow();

        // 3. Attachments and annotation drafts isolation
        const att = await h.daemon.services.attachments.upload(
            project,
            {
                name: 'secret.txt',
                contentType: 'text/plain',
                body: new ReadableStream({
                    start(controller) {
                        controller.enqueue(new TextEncoder().encode('alice-secret'));
                        controller.close();
                    },
                }),
                declaredLength: 12,
            },
            undefined,
            undefined,
            undefined,
            LOCAL_OWNER_ACTOR
        );
        expect((await call('GET', `/v1/projects/${project.id}/attachments/${att.id}`, bob)).status).toBe(404);
        expect((await call('DELETE', `/v1/projects/${project.id}/attachments/${att.id}`, bob)).status).toBe(404);
        expect((await call('GET', `/v1/projects/${project.id}/attachments/${att.id}`, LOCAL_OWNER_ACTOR)).status).toBe(
            200
        );
        expect(() => h.daemon.services.attachments.claim(project.id, [att.id], undefined, bob)).toThrow();

        const newDraftId = `@new-chat:${project.id}:${crypto.randomUUID()}`;
        const pinId = crypto.randomUUID();
        expect(
            (
                await call(
                    'PUT',
                    `/v1/projects/${project.id}/annotation-capture-pins/${pinId}?draftId=${encodeURIComponent(newDraftId)}`,
                    bob
                )
            ).status
        ).toBe(200);
        expect(
            (
                await call(
                    'GET',
                    `/v1/projects/${project.id}/annotation-draft-state?draftId=${encodeURIComponent(newDraftId)}`,
                    LOCAL_OWNER_ACTOR
                )
            ).status
        ).toBe(404);
        expect(
            (
                await call(
                    'GET',
                    `/v1/projects/${project.id}/annotation-draft-state?draftId=${encodeURIComponent(aliceChatId)}`,
                    bob
                )
            ).status
        ).toBe(404);

        // 4. Workflow list & resume isolation
        const wfScript =
            "export const meta = { name: 'alice-wf', description: 'Alice workflow' };\nreturn { ok: true };";
        const aliceWf = await h.daemon.services.workflows.start({
            originChatId: aliceChatId,
            script: wfScript,
        });
        const bobList = h.daemon.services.workflows.list({ projectId: project.id, actor: bob });
        expect(bobList.runs.map(r => r.runId)).not.toContain(aliceWf.runId);
        await waitFor(
            () => h.daemon.services.workflows.status(aliceWf.runId).state !== 'running',
            'Alice workflow settled'
        );
        await expect(
            h.daemon.services.workflows.start({
                originChatId: bobChatId,
                resume: aliceWf.runId,
            })
        ).rejects.toMatchObject({ code: 'not_found' });

        // 5. Coordination board_list & viewed marks isolation
        const aliceRunRecord = h.daemon.services.runs.require(aliceSent.data.runId);
        const aliceTools = coordinationTools(h.store, aliceRunRecord);
        const bobTools = coordinationTools(h.store, liveBobRun);
        const signal = new AbortController().signal;
        await aliceTools.find(t => t.name === 'board_post')!.execute({ text: 'Alice private note', cwd: repo }, signal);
        const bobBoard = (await bobTools.find(t => t.name === 'board_list')!.execute({}, signal)) as {
            notes: Array<{ text: string }>;
        };
        expect(bobBoard.notes).toEqual([]);

        await call('POST', `/v1/projects/${project.id}/git/viewed`, LOCAL_OWNER_ACTOR, {
            folderId,
            scope: 'all',
            path: 'README.md',
            revision: 'worktree',
        });
        const aliceViewed = await (
            await call('GET', `/v1/projects/${project.id}/git/viewed?folderId=${folderId}&scope=all`, LOCAL_OWNER_ACTOR)
        ).json();
        const bobViewed = await (
            await call('GET', `/v1/projects/${project.id}/git/viewed?folderId=${folderId}&scope=all`, bob)
        ).json();
        expect(aliceViewed.length).toBe(1);
        expect(bobViewed).toEqual([]);

        // 6. RunService.recover() restart notice isolation per actor
        const cursorBeforeRecover = h.store.headCursor();
        await h.daemon.services.runs.recover();
        const aliceEvents = h.store.eventsAfter(cursorBeforeRecover, project.id, 50, LOCAL_OWNER_ACTOR);
        const bobEvents = h.store.eventsAfter(cursorBeforeRecover, project.id, 50, bob);
        expect(bobEvents.some(e => e.data.type === 'notice')).toBe(true);
        expect(aliceEvents.some(e => e.data.type === 'notice')).toBe(false);

        // 7. Chatless workspace removal, deleted bound draft owner, run.answer attachment claim, and per-actor board cap
        const aliceStandalone = (await executeCommandAsync(
            h.daemon.services,
            {
                requestId: 'iso-alice-standalone',
                type: 'workspace.create',
                projectId: project.id,
                folderId,
                branchName: 'alice-standalone',
            },
            LOCAL_OWNER_ACTOR
        )) as { ok: true; data: { path: string } };
        expect(aliceStandalone.ok).toBe(true);
        const openedStandalone = executeCommand(
            h.daemon.services,
            {
                requestId: 'iso-alice-open-standalone',
                type: 'workspace.open',
                projectId: project.id,
                folderId,
                path: aliceStandalone.data.path,
            },
            LOCAL_OWNER_ACTOR
        ) as { ok: true; data: { workspace: { id: string; path: string } } };
        expect(openedStandalone.ok).toBe(true);

        const bobWtsWithStandalone = await projectWorktrees(h.store, project, undefined, bob);
        const standaloneRow = bobWtsWithStandalone[0]!.worktrees.find(
            w => w.path === realpathSync(openedStandalone.data.workspace.path)
        );
        expect(standaloneRow).toBeDefined();
        expect(standaloneRow!.workspaceId).toBeUndefined();
        expect(standaloneRow!.blocked).toBe('chats');

        const removeAttempt = await executeCommandAsync(
            h.daemon.services,
            {
                requestId: 'iso-bob-remove-standalone',
                type: 'workspace.remove',
                projectId: project.id,
                folderId,
                path: openedStandalone.data.workspace.path,
                deleteBranch: true,
            },
            bob
        );
        expect(removeAttempt).toMatchObject({ ok: false, error: { code: 'conflict' } });

        // Bound draft retains member ownership even after its chat is deleted; other members get 404.
        const bobBoundDraftId = `@new-chat:${project.id}:${crypto.randomUUID()}`;
        const charlie = memberActor('bnd_1', 'usr_charlie', new Set([project.id]));
        const bobTempChat = executeCommand(
            h.daemon.services,
            command('chat.create', { projectId: project.id, title: 'Bob temp bound chat' }),
            bob
        ) as { ok: true; data: { chat: { id: string } } };
        h.store.tx(() =>
            h.daemon.services.attachments.bindAnnotationDraft(
                project.id,
                bobTempChat.data.chat.id,
                bobBoundDraftId,
                [],
                bob
            )
        );
        deleteChat(h.store, bobTempChat.data.chat.id, h.daemon.services.attachments);
        expect(h.daemon.services.attachments.annotationDraftBinding(project.id, bobBoundDraftId, bob)).toEqual({
            state: 'bound',
            chatId: bobTempChat.data.chat.id,
        });
        expect(() =>
            h.daemon.services.attachments.annotationDraftBinding(project.id, bobBoundDraftId, charlie)
        ).toThrow();
        expect(() =>
            h.daemon.services.attachments.discardAnnotationDraft(project.id, bobBoundDraftId, charlie)
        ).toThrow();

        // run.answer uses the run's actor so member uploads claim cleanly and cannot hijack owner files.
        const bobAtt = await h.daemon.services.attachments.upload(
            project,
            {
                name: 'bob-ans.txt',
                contentType: 'text/plain',
                body: new ReadableStream({
                    start(controller) {
                        controller.enqueue(new TextEncoder().encode('bob-answer'));
                        controller.close();
                    },
                }),
                declaredLength: 10,
            },
            undefined,
            undefined,
            undefined,
            bob
        );
        const bobAskRun = h.store.tx(() =>
            h.daemon.services.runs.createRun({
                project,
                role: 'orchestrator',
                chatId: bobChatId,
                summary: 'ask test',
                engine: 'fake',
            })
        );
        h.store.db.query("UPDATE runs SET status = 'running' WHERE id = ?").run(bobAskRun.id);
        const liveAskRun = h.daemon.services.runs.require(bobAskRun.id);
        const answerAbort = new AbortController();
        const askPromise = h.daemon.services.runs.ask(
            liveAskRun.id,
            { title: 'Upload', options: [{ id: 'o1', label: 'Ok' }] },
            answerAbort.signal
        );
        const questionItem = h.store.db
            .query(
                "SELECT body FROM stream_items WHERE run_id = ? AND json_extract(body, '$.kind') = 'question' ORDER BY seq DESC LIMIT 1"
            )
            .get(liveAskRun.id) as { body: string };
        const questionId = (JSON.parse(questionItem.body) as { questionId: string }).questionId;
        const hijackAnswer = executeCommand(
            h.daemon.services,
            command('run.answer', {
                runId: liveAskRun.id,
                questionId,
                answer: 'steal',
                attachmentIds: [att.id],
            }),
            bob
        );
        expect(hijackAnswer).toMatchObject({ ok: false, error: { code: 'not_found' } });
        // Bob answering with Bob's own attachment succeeds.
        const goodAnswer = executeCommand(
            h.daemon.services,
            command('run.answer', {
                runId: liveAskRun.id,
                questionId,
                answer: 'here',
                attachmentIds: [bobAtt.id],
            }),
            bob
        );
        expect(goodAnswer).toMatchObject({ ok: true });
        const answered = await askPromise;
        expect(answered.files.length).toBe(1);

        // chat.edit claims Bob's attachment using the chat/actor ownership.
        const bobEditAtt = await h.daemon.services.attachments.upload(
            project,
            {
                name: 'bob-edit.txt',
                contentType: 'text/plain',
                body: new ReadableStream({
                    start(controller) {
                        controller.enqueue(new TextEncoder().encode('bob-edit'));
                        controller.close();
                    },
                }),
                declaredLength: 8,
            },
            undefined,
            undefined,
            undefined,
            bob
        );
        const bobFirstMsg = h.store.db
            .query(
                "SELECT id FROM stream_items WHERE run_id = ? AND json_extract(body, '$.kind') = 'user' ORDER BY seq ASC LIMIT 1"
            )
            .get(bobSent.data.runId) as { id: string };
        const editRes = await executeCommandAsync(
            h.daemon.services,
            {
                requestId: 'iso-bob-edit-att',
                type: 'chat.edit',
                chatId: bobChatId,
                itemId: bobFirstMsg.id,
                text: 'edited with file',
                attachmentIds: [bobEditAtt.id],
            },
            bob
        );
        expect(editRes).toMatchObject({ ok: true });

        // v67 migration backfills pre-v67 bound @new-chat pins so sweep() never 404s or stalls.
        const boundPinDraftId = `@new-chat:${project.id}:${crypto.randomUUID()}`;
        const stalePinId = crypto.randomUUID();
        h.store.db
            .query(
                'INSERT INTO annotation_draft_bindings (project_id, draft_id, chat_id, owner_backend_id, owner_user_id) VALUES (?, ?, ?, ?, ?)'
            )
            .run(project.id, boundPinDraftId, bobChatId, 'bnd_1', 'usr_bob');
        h.store.db
            .query(
                'INSERT INTO annotation_capture_pins (project_id, pin_id, draft_id, active, touched_at, owner_backend_id, owner_user_id) VALUES (?, ?, ?, 1, ?, NULL, NULL)'
            )
            .run(project.id, stalePinId, boundPinDraftId, Date.now() - 2 * 24 * 60 * 60 * 1000);
        // Re-run v67's pin backfill query behavior cleanly if null rows exist; then verify sweep() deactivates stale pin without throwing.
        h.store.db
            .query(`
                UPDATE annotation_capture_pins
                SET
                    owner_backend_id = (SELECT COALESCE(c.owner_backend_id, b.owner_backend_id) FROM annotation_draft_bindings b LEFT JOIN chats c ON c.id = b.chat_id WHERE b.project_id = annotation_capture_pins.project_id AND b.draft_id = annotation_capture_pins.draft_id),
                    owner_user_id = (SELECT COALESCE(c.owner_user_id, b.owner_user_id) FROM annotation_draft_bindings b LEFT JOIN chats c ON c.id = b.chat_id WHERE b.project_id = annotation_capture_pins.project_id AND b.draft_id = annotation_capture_pins.draft_id)
                WHERE project_id = ? AND pin_id = ?
            `)
            .run(project.id, stalePinId);
        h.daemon.services.attachments.sweep();
        const sweptPin = h.store.db
            .query('SELECT active, owner_user_id FROM annotation_capture_pins WHERE project_id = ? AND pin_id = ?')
            .get(project.id, stalePinId) as { active: number; owner_user_id: string | null };
        expect(sweptPin).toEqual({ active: 0, owner_user_id: 'usr_bob' });

        // Per-actor board_post eviction cap: 101 Bob notes do not evict Alice's note.
        for (let i = 0; i < 101; i++) {
            await bobTools.find(t => t.name === 'board_post')!.execute({ text: `Bob note ${i}`, cwd: repo }, signal);
        }
        const aliceBoardAfter = (await aliceTools.find(t => t.name === 'board_list')!.execute({}, signal)) as {
            notes: Array<{ text: string }>;
        };
        expect(aliceBoardAfter.notes.some(n => n.text === 'Alice private note')).toBe(true);
    });

    test('isolates worktree broadcasts across actors with live steerable peers', async () => {
        const hold = latch();
        const engine = new ScriptEngine(async function* ({ options, number }) {
            yield { type: 'session', sessionId: `s-${number}` };
            await hold.wait(options.signal);
            yield { type: 'done', result: 'ok' };
        });
        engine.steerAnswer = () => true;
        const h = await startHarness({}, { engines: scriptEngines(engine) });
        cleanup.push(() => {
            hold.release();
            return h.stop();
        });

        const repo = makeRepo(tempDir('iso-broadcast'), 'iso-broadcast-repo');
        const { project } = h.ok('project.add', { name: 'Broadcast Space', folders: [repo] });
        const bob = memberActor('bnd_1', 'usr_bob', new Set([project.id]));

        // Alice has two live steerable chats in `repo`: sender and peer.
        const aliceSender = executeCommand(
            h.daemon.services,
            command('chat.create', { projectId: project.id, title: 'Alice Sender' }),
            LOCAL_OWNER_ACTOR
        ) as { ok: true; data: { chat: { id: string } } };
        const alicePeer = executeCommand(
            h.daemon.services,
            command('chat.create', { projectId: project.id, title: 'Alice Peer' }),
            LOCAL_OWNER_ACTOR
        ) as { ok: true; data: { chat: { id: string } } };
        const bobPeer = executeCommand(
            h.daemon.services,
            command('chat.create', { projectId: project.id, title: 'Bob Live Peer' }),
            bob
        ) as { ok: true; data: { chat: { id: string } } };

        const aliceSenderSent = executeCommand(
            h.daemon.services,
            command('chat.send', { chatId: aliceSender.data.chat.id, text: 'Alice sender work' }),
            LOCAL_OWNER_ACTOR
        ) as { ok: true; data: { runId: string } };
        const alicePeerSent = executeCommand(
            h.daemon.services,
            command('chat.send', { chatId: alicePeer.data.chat.id, text: 'Alice peer work' }),
            LOCAL_OWNER_ACTOR
        ) as { ok: true; data: { runId: string } };
        const bobPeerSent = executeCommand(
            h.daemon.services,
            command('chat.send', { chatId: bobPeer.data.chat.id, text: 'Bob peer work' }),
            bob
        ) as { ok: true; data: { runId: string } };

        await waitFor(
            () =>
                h.daemon.services.runs.require(aliceSenderSent.data.runId).status === 'running' &&
                h.daemon.services.runs.require(alicePeerSent.data.runId).status === 'running' &&
                h.daemon.services.runs.require(bobPeerSent.data.runId).status === 'running',
            'all three chats running'
        );

        const aliceTools = coordinationTools(
            h.store,
            h.daemon.services.runs.require(aliceSenderSent.data.runId),
            h.daemon.services.threads
        );
        const result = (await aliceTools
            .find(t => t.name === 'board_post')!
            .execute(
                { text: 'Alice-only schema change', cwd: repo, broadcast: true },
                new AbortController().signal
            )) as {
            broadcast: { delivered: Array<{ chatId: string; title: string; delivery: string }> };
        };

        // Delivered only to Alice's live peer, never to Bob's live peer in the same worktree.
        expect(result.broadcast.delivered).toEqual([
            { chatId: alicePeer.data.chat.id, title: 'Alice Peer', delivery: 'steered' },
        ]);
        expect(engine.steered).toHaveLength(1);
        expect(listItems(h.store.db, bobPeerSent.data.runId, 0)).toHaveLength(1);
    });
});
