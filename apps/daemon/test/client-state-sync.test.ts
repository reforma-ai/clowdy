import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { ROUTES } from '@clowdy/protocol';

import { type ActorContext, LOCAL_OWNER_ACTOR, memberActor } from '../src/actor';
import { STALE_AFTER_MS } from '../src/attachments/service';
import { executeCommandAsync } from '../src/commands';
import { projectSnapshot, rootSnapshot } from '../src/domain/snapshots';
import { admitInteractive, describeInteractiveRoute } from '../src/http/interactive-socket';
import { startServer } from '../src/http/server';
import { cleanTempDirs, makeRepo, restartHarness, startHarness, tempDir } from './helpers';

import type {
    ChatReadState,
    ProjectUiOrder,
    SyncedComposerDoc,
    SyncedComposerDraft,
    SyncedNewChatDraft,
    WorktreeNamesDocument,
    WorktreeNamesUpdate,
} from '@clowdy/protocol';
import type { Harness } from './helpers';

afterAll(cleanTempDirs);

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
    for (const stop of cleanup.splice(0).reverse()) {
        await stop();
    }
});

const docOf = (text: string): SyncedComposerDoc => ({
    type: 'doc',
    content: [{ type: 'paragraph', content: text ? [{ type: 'text', text }] : [] }],
});

const servers = new WeakMap<Harness, ReturnType<typeof startServer>>();

function serverFor(h: Harness): ReturnType<typeof startServer> {
    let server = servers.get(h);
    if (!server) {
        server = startServer({
            services: h.daemon.services,
            version: '0.0.0-test',
            startedAt: Date.now(),
            shutdown() {},
        });
        servers.set(h, server);
        cleanup.push(() => {
            server?.stop(true);
        });
    }
    return server;
}

async function sendJson(
    h: Harness,
    method: 'PUT' | 'DELETE',
    path: string,
    actor: ActorContext = LOCAL_OWNER_ACTOR,
    body?: unknown
): Promise<{ status: number; data: unknown }> {
    const request = new Request(`http://127.0.0.1${path}`, {
        method,
        ...(body !== undefined && {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
        }),
    });
    const response = await serverFor(h).dispatch(request, actor);
    return { status: response.status, data: await response.json() };
}

async function createChatFor(h: Harness, projectId: string, title: string, actor: ActorContext = LOCAL_OWNER_ACTOR) {
    const result = await executeCommandAsync(
        h.daemon.services,
        {
            requestId: crypto.randomUUID(),
            type: 'chat.create',
            projectId,
            title,
        },
        actor
    );
    if (!result.ok) throw new Error(`chat.create failed: ${result.error.message}`);
    return (result.data as { chat: { id: string } }).chat.id;
}

describe('client state sync (Stage 1)', () => {
    test('merges per-actor chat read state with seedSince, since, and seen generations and coalesces events', async () => {
        const h = await startHarness();
        cleanup.push(() => h.stop());

        const repoA = makeRepo(tempDir('read-a'), 'repo-a');
        const repoB = makeRepo(tempDir('read-b'), 'repo-b');
        const { project: projectA } = h.ok('project.add', { name: 'Space A', folders: [repoA] });
        const { project: projectB } = h.ok('project.add', { name: 'Space B', folders: [repoB] });

        const chatA1 = await createChatFor(h, projectA.id, 'Chat A1');
        const chatA2 = await createChatFor(h, projectA.id, 'Chat A2');
        const chatB1 = await createChatFor(h, projectB.id, 'Chat B1');

        const startCursor = h.store.headCursor();
        expect(rootSnapshot(h.store).activity?.readStates).toEqual({});

        // First seedSince establishes baseline; second seedSince does not overwrite it.
        const first = await sendJson(h, 'PUT', ROUTES.projectChatRead(projectA.id), LOCAL_OWNER_ACTOR, {
            seedSince: 1000,
            seen: { [chatA1]: 'gen_1', [`reply:${chatA1}`]: 'reply_gen_1' },
        });
        expect(first.status).toBe(200);
        expect(first.data).toEqual({
            since: 1000,
            seen: { [chatA1]: 'gen_1', [`reply:${chatA1}`]: 'reply_gen_1' },
        });

        const second = await sendJson(h, 'PUT', ROUTES.projectChatRead(projectA.id), LOCAL_OWNER_ACTOR, {
            seedSince: 9999,
            seen: { [chatA2]: 'gen_2' },
        });
        expect(second.status).toBe(200);
        expect(second.data).toEqual({
            since: 1000,
            seen: {
                [chatA1]: 'gen_1',
                [`reply:${chatA1}`]: 'reply_gen_1',
                [chatA2]: 'gen_2',
            },
        });

        // Explicit `since` updates baseline.
        const third = await sendJson(h, 'PUT', ROUTES.projectChatRead(projectA.id), LOCAL_OWNER_ACTOR, {
            since: 2500,
        });
        expect(third.status).toBe(200);
        expect((third.data as ChatReadState).since).toBe(2500);

        // RootSnapshot.activity carries full readStates per project.
        expect(rootSnapshot(h.store).activity?.readStates).toEqual({
            [projectA.id]: {
                since: 2500,
                seen: {
                    [chatA1]: 'gen_1',
                    [`reply:${chatA1}`]: 'reply_gen_1',
                    [chatA2]: 'gen_2',
                },
            },
        });

        // Multiple updates coalesce to a single lossless full-state `chatRead.upserted` event in the log.
        const events = h.store
            .eventsAfter(startCursor, projectA.id, 100, LOCAL_OWNER_ACTOR)
            .filter(event => event.data.type === 'chatRead.upserted');
        expect(events).toHaveLength(1);
        expect(events[0]?.data).toEqual({
            type: 'chatRead.upserted',
            readState: {
                since: 2500,
                seen: {
                    [chatA1]: 'gen_1',
                    [`reply:${chatA1}`]: 'reply_gen_1',
                    [chatA2]: 'gen_2',
                },
            },
        });

        // Rejects a chat belonging to a different project and malformed empty updates.
        const wrongProject = await sendJson(h, 'PUT', ROUTES.projectChatRead(projectA.id), LOCAL_OWNER_ACTOR, {
            seen: { [chatB1]: 'gen_b' },
        });
        expect(wrongProject.status).toBe(404);
        expect((await sendJson(h, 'PUT', ROUTES.projectChatRead(projectA.id), LOCAL_OWNER_ACTOR, {})).status).toBe(400);

        // No-op seedSince when baseline already exists does not emit a redundant event.
        const afterThirdCursor = h.store.headCursor();
        expect(
            (await sendJson(h, 'PUT', ROUTES.projectChatRead(projectA.id), LOCAL_OWNER_ACTOR, { seedSince: 5000 }))
                .status
        ).toBe(200);
        expect(h.store.eventsAfter(afterThirdCursor, projectA.id, 100, LOCAL_OWNER_ACTOR)).toEqual([]);
    });

    test('persists composer and ask_user question drafts with monotonic revisions, snapshots, events, and delete', async () => {
        const h = await startHarness();
        cleanup.push(() => h.stop());

        const repo = makeRepo(tempDir('drafts'), 'repo');
        const { project } = h.ok('project.add', { name: 'Space', folders: [repo] });
        const chatId = await createChatFor(h, project.id, 'Draft chat');
        const archivedChatId = await createChatFor(h, project.id, 'Archived chat');

        const startCursor = h.store.headCursor();
        const questionKey = `question:${chatId}:qst_1:sub_1`;
        const noteKey = `question:${chatId}:qst_1:`;

        const saved1 = await sendJson(h, 'PUT', ROUTES.projectComposerDraft(project.id, chatId), LOCAL_OWNER_ACTOR, {
            chatId,
            doc: docOf('First draft'),
            files: [],
            reply: { role: 'assistant', text: 'Prior answer', itemId: 'itm_1', chatId },
        });
        expect(saved1.status).toBe(200);
        expect(saved1.data).toMatchObject({
            key: chatId,
            projectId: project.id,
            chatId,
            doc: docOf('First draft'),
            files: [],
            reply: { role: 'assistant', text: 'Prior answer', itemId: 'itm_1', chatId },
            revision: 1,
        });

        // Updating increments revision monotonically.
        const saved2 = await sendJson(h, 'PUT', ROUTES.projectComposerDraft(project.id, chatId), LOCAL_OWNER_ACTOR, {
            chatId,
            doc: docOf('Updated draft'),
            files: [],
        });
        expect(saved2.status).toBe(200);
        expect((saved2.data as SyncedComposerDraft).revision).toBe(2);
        expect((saved2.data as SyncedComposerDraft).reply).toBeUndefined();

        // Save ask_user question and note drafts.
        const qDraft = await sendJson(
            h,
            'PUT',
            ROUTES.projectComposerDraft(project.id, questionKey),
            LOCAL_OWNER_ACTOR,
            {
                chatId,
                doc: docOf('Option B details'),
                files: [],
            }
        );
        expect(qDraft.status).toBe(200);
        expect((qDraft.data as SyncedComposerDraft).key).toBe(questionKey);

        const nDraft = await sendJson(h, 'PUT', ROUTES.projectComposerDraft(project.id, noteKey), LOCAL_OWNER_ACTOR, {
            chatId,
            doc: docOf('Extra round note'),
            files: [],
        });
        expect(nDraft.status).toBe(200);
        expect((nDraft.data as SyncedComposerDraft).key).toBe(noteKey);

        // Save a draft on an archived chat: visible in ProjectSnapshot, omitted from RootSnapshot.activity.drafts.
        h.ok('chat.setArchived', { chatId: archivedChatId, archived: true });
        const archDraft = await sendJson(
            h,
            'PUT',
            ROUTES.projectComposerDraft(project.id, archivedChatId),
            LOCAL_OWNER_ACTOR,
            {
                chatId: archivedChatId,
                doc: docOf('Old text'),
                files: [],
            }
        );
        expect(archDraft.status).toBe(200);

        const snap = projectSnapshot(h.store, project.id);
        expect(snap.composerDrafts?.map(d => d.key).sort()).toEqual(
            [archivedChatId, chatId, noteKey, questionKey].sort()
        );

        const activityDrafts = rootSnapshot(h.store).activity?.drafts ?? [];
        expect(activityDrafts.map(d => d.key).sort()).toEqual([chatId, noteKey, questionKey].sort());

        // Reject mismatched draftKey vs chatId and disallowed edit: key.
        const mismatched = await sendJson(
            h,
            'PUT',
            ROUTES.projectComposerDraft(project.id, `question:${archivedChatId}:qst_1`),
            LOCAL_OWNER_ACTOR,
            {
                chatId,
                doc: docOf('Nope'),
                files: [],
            }
        );
        expect(mismatched.status).toBe(400);

        const editKey = await sendJson(
            h,
            'PUT',
            ROUTES.projectComposerDraft(project.id, `edit:${chatId}:itm_1`),
            LOCAL_OWNER_ACTOR,
            {
                chatId,
                doc: docOf('Nope'),
                files: [],
            }
        );
        expect(editKey.status).toBe(400);

        // Delete emits composerDraft.deleted and removes from snapshots; repeated delete is idempotent.
        const del1 = await sendJson(h, 'DELETE', ROUTES.projectComposerDraft(project.id, questionKey));
        expect(del1).toEqual({ status: 200, data: { ok: true, deleted: true } });
        const del2 = await sendJson(h, 'DELETE', ROUTES.projectComposerDraft(project.id, questionKey));
        expect(del2).toEqual({ status: 200, data: { ok: true, deleted: false } });

        const events = h.store.eventsAfter(startCursor, project.id, 100, LOCAL_OWNER_ACTOR);
        // The two upserts for `chatId` coalesced into one row at revision 2.
        const chatUpserts = events.filter(e => e.data.type === 'composerDraft.upserted' && e.data.draft.key === chatId);
        expect(chatUpserts).toHaveLength(1);
        expect(chatUpserts[0]?.data.type === 'composerDraft.upserted' && chatUpserts[0].data.draft.revision).toBe(2);
        expect(events.filter(e => e.data.type === 'composerDraft.deleted' && e.data.key === questionKey)).toHaveLength(
            1
        );
    });

    test('persists new-chat drafts and project UI order in snapshots and events', async () => {
        const h = await startHarness();
        cleanup.push(() => h.stop());

        const repo = makeRepo(tempDir('new-draft-order'), 'repo');
        const { project } = h.ok('project.add', { name: 'Space', folders: [repo] });
        const chatId = await createChatFor(h, project.id, 'Main chat');
        const folderId = project.folders[0]!.id;

        expect(projectSnapshot(h.store, project.id).uiOrder).toBeUndefined();
        expect(projectSnapshot(h.store, project.id).newChatDrafts).toEqual([]);

        const draftId = crypto.randomUUID();
        const cursor = h.store.headCursor();
        const created = await sendJson(h, 'PUT', ROUTES.projectNewChatDraft(project.id, draftId), LOCAL_OWNER_ACTOR, {
            folderId,
            workspace: { mode: 'new', base: 'main', branchName: 'sync-ui' },
            doc: docOf('Plan the migration\nMore details'),
            files: [],
            attachments: [],
            engine: 'codex',
            model: 'o3',
            effort: 'medium',
            fast: false,
            taskId: 'tsk_123',
        });
        expect(created.status).toBe(200);
        expect(created.data).toMatchObject({
            id: draftId,
            projectId: project.id,
            folderId,
            workspace: { mode: 'new', base: 'main', branchName: 'sync-ui' },
            engine: 'codex',
            model: 'o3',
            effort: 'medium',
            fast: false,
            taskId: 'tsk_123',
            revision: 1,
        });

        const updated = await sendJson(h, 'PUT', ROUTES.projectNewChatDraft(project.id, draftId), LOCAL_OWNER_ACTOR, {
            folderId: null,
            workspace: null,
            doc: docOf(''),
            files: [],
            attachments: [],
        });
        expect(updated.status).toBe(200);
        expect((updated.data as SyncedNewChatDraft).revision).toBe(2);

        expect(rootSnapshot(h.store).activity?.newDrafts).toEqual([
            expect.objectContaining({
                id: draftId,
                projectId: project.id,
                title: '',
                hasContent: false,
            }),
        ]);

        // Save with a composerMention so activity extracts the @mention title and hasContent: true.
        await sendJson(h, 'PUT', ROUTES.projectNewChatDraft(project.id, draftId), LOCAL_OWNER_ACTOR, {
            folderId,
            workspace: null,
            doc: {
                type: 'doc',
                content: [
                    {
                        type: 'paragraph',
                        content: [
                            {
                                type: 'composerMention',
                                attrs: { id: 'plan.md', label: 'plan.md', mentionSuggestionChar: '@' },
                            },
                            { type: 'text', text: ' build sync layer' },
                        ],
                    },
                    { type: 'paragraph', content: [{ type: 'text', text: 'Second line' }] },
                ],
            },
            files: [],
            attachments: [],
        });
        expect(rootSnapshot(h.store).activity?.newDrafts).toEqual([
            expect.objectContaining({
                id: draftId,
                projectId: project.id,
                title: '@plan.md build sync layer',
                hasContent: true,
            }),
        ]);

        const order1 = await sendJson(h, 'PUT', ROUTES.projectUiOrder(project.id), LOCAL_OWNER_ACTOR, {
            worktreeOrder: ['@worktree:fld_1:%2Ftmp%2Fa'],
            worktreeCreations: { '@worktree:fld_1:%2Ftmp%2Fa': { time: 1700000000000, chatId } },
            worktreeMoves: ['@worktree:fld_1:%2Ftmp%2Fa'],
            chatOrder: [chatId],
        });
        expect(order1.status).toBe(200);
        expect((order1.data as ProjectUiOrder).revision).toBe(1);

        const order2 = await sendJson(h, 'PUT', ROUTES.projectUiOrder(project.id), LOCAL_OWNER_ACTOR, {
            worktreeOrder: ['@worktree:fld_1:%2Ftmp%2Fb', '@worktree:fld_1:%2Ftmp%2Fa'],
            worktreeCreations: { '@worktree:fld_1:%2Ftmp%2Fa': { time: 1700000000000, chatId } },
            worktreeMoves: ['@worktree:fld_1:%2Ftmp%2Fb'],
            chatOrder: [chatId],
        });
        expect(order2.status).toBe(200);
        expect((order2.data as ProjectUiOrder).revision).toBe(2);
        expect(projectSnapshot(h.store, project.id).uiOrder).toMatchObject({
            worktreeOrder: ['@worktree:fld_1:%2Ftmp%2Fb', '@worktree:fld_1:%2Ftmp%2Fa'],
            revision: 2,
        });

        const delDraft = await sendJson(h, 'DELETE', ROUTES.projectNewChatDraft(project.id, draftId));
        expect(delDraft).toEqual({ status: 200, data: { ok: true, deleted: true } });
        expect(await sendJson(h, 'DELETE', ROUTES.projectNewChatDraft(project.id, draftId))).toEqual({
            status: 200,
            data: { ok: true, deleted: false },
        });
        expect((await sendJson(h, 'DELETE', ROUTES.projectNewChatDraft(project.id, 'bad id'))).status).toBe(400);
        expect(projectSnapshot(h.store, project.id).newChatDrafts).toEqual([]);

        const events = h.store.eventsAfter(cursor, project.id, 100, LOCAL_OWNER_ACTOR);
        expect(events.filter(e => e.data.type === 'projectOrder.upserted')).toHaveLength(1);
        expect(events.filter(e => e.data.type === 'newChatDraft.deleted')).toHaveLength(1);
    });

    test('merges worktree path aliases and keeps renames and clears through a restart and stale import', async () => {
        const h = await startHarness();
        cleanup.push(() => h.stop());

        const repo = makeRepo(tempDir('worktree-names-sync'), 'repo');
        const { project } = h.ok('project.add', { name: 'Worktree Names', folders: [repo] });
        const path = ROUTES.projectWorktreeNames(project.id);
        const save = (harness: Harness, body: WorktreeNamesUpdate) =>
            sendJson(harness, 'PUT', path, LOCAL_OWNER_ACTOR, body);
        const cursor = h.store.headCursor();

        expect(projectSnapshot(h.store, project.id).worktreeNames).toEqual({ names: [], revision: 0 });
        expect(await save(h, { names: [{ keys: ['/worktrees/unknown'] }] })).toEqual({
            status: 200,
            data: { names: [], revision: 0 },
        });
        expect(await save(h, { names: [{ keys: [], name: 'Invalid' }] })).toMatchObject({ status: 400 });

        const renamed = { keys: ['/worktrees/one'], name: 'First name' };
        const cleared = { keys: ['/worktrees/two'], name: '' };
        const other = { keys: ['/worktrees/three'], name: 'Other window' };
        expect(await save(h, { names: [renamed, cleared] })).toEqual({
            status: 200,
            data: {
                names: [
                    { ...renamed, editedRevision: 1 },
                    { ...cleared, editedRevision: 1 },
                ],
                revision: 1,
            },
        });

        const alias = { keys: ['/worktrees/one', '/alias/one'] };
        const writes = await Promise.all([save(h, { names: [alias] }), save(h, { names: [other] })]);
        expect(writes.map(write => write.status)).toEqual([200, 200]);
        const rename = await save(h, { names: [{ keys: ['/alias/one'], name: ' Renamed on device ' }] });
        expect(rename).toEqual({
            status: 200,
            data: {
                names: expect.arrayContaining([
                    { ...other, editedRevision: expect.any(Number) },
                    { ...cleared, editedRevision: 1 },
                    { keys: ['/alias/one', '/worktrees/one'], name: 'Renamed on device', editedRevision: 4 },
                ]),
                revision: 4,
            },
        });
        const renamedDocument = rename.data as WorktreeNamesDocument;
        expect(h.store.eventsAfter(cursor, project.id, 100).map(event => event.data)).toEqual([
            { type: 'worktreeNames.upserted', worktreeNames: renamedDocument },
        ]);

        await h.stop();
        const restarted = await restartHarness(h);
        cleanup.push(() => restarted.stop());
        expect(projectSnapshot(restarted.store, project.id).worktreeNames).toEqual(renamedDocument);

        const imported = { keys: ['/worktrees/four'], name: 'From storage' };
        const migration = {
            import: true,
            names: [
                { keys: ['/worktrees/one', '/worktrees/two'], name: 'Stale shared alias' },
                { keys: ['/worktrees/one'], name: 'Stale name' },
                { keys: ['/worktrees/two', '/alias/two'], name: 'Cleared on device' },
                imported,
            ],
        };
        const result = await save(restarted, migration);
        expect(result).toEqual({
            status: 200,
            data: {
                names: expect.arrayContaining([
                    { ...cleared, keys: ['/worktrees/two', '/alias/two'], editedRevision: 1 },
                    { keys: ['/alias/one', '/worktrees/one'], name: 'Renamed on device', editedRevision: 4 },
                    { ...other, editedRevision: expect.any(Number) },
                    imported,
                ]),
                revision: 5,
            },
        });
        expect(await save(restarted, migration)).toEqual(result);
        expect(projectSnapshot(restarted.store, project.id).worktreeNames).toEqual(
            result.data as WorktreeNamesDocument
        );

        const lateAlias = '/late/two';
        const newAlias = '/new/two';
        const learnAlias = (alias: string) => save(restarted, { names: [{ keys: ['/worktrees/two', alias] }] });
        await save(restarted, { import: true, names: [{ keys: [lateAlias], name: 'Stale legacy name' }] });
        expect(await learnAlias(lateAlias)).toMatchObject({
            data: {
                names: expect.arrayContaining([
                    { keys: ['/worktrees/two', lateAlias, '/alias/two'], name: '', editedRevision: 1 },
                ]),
            },
        });

        await save(restarted, { names: [{ keys: [newAlias], name: 'Latest rename' }] });
        expect(await learnAlias(newAlias)).toMatchObject({
            data: {
                names: expect.arrayContaining([
                    {
                        keys: ['/worktrees/two', newAlias, lateAlias, '/alias/two'],
                        name: 'Latest rename',
                        editedRevision: 8,
                    },
                ]),
            },
        });
    });

    test('isolates read state, drafts, UI order, worktree names, snapshots, and events per actor in a shared space', async () => {
        const h = await startHarness();
        cleanup.push(() => h.stop());

        const sharedRepo = makeRepo(tempDir('shared-sync'), 'shared');
        const privateRepo = makeRepo(tempDir('priv-sync'), 'priv');
        const { project: shared } = h.ok('project.add', { name: 'Shared', folders: [sharedRepo] });
        const { project: priv } = h.ok('project.add', { name: 'Private', folders: [privateRepo] });

        const bob = memberActor('bnd_1', 'usr_bob', new Set([shared.id]));
        const carol = memberActor('bnd_1', 'usr_carol', new Set([shared.id]));

        const ownerChat = await createChatFor(h, shared.id, 'Owner chat', LOCAL_OWNER_ACTOR);
        const bobChat = await createChatFor(h, shared.id, 'Bob chat', bob);

        const startCursor = h.store.headCursor();

        // Owner and Bob each write read state, composer draft, new-chat draft, and UI order.
        await sendJson(h, 'PUT', ROUTES.projectChatRead(shared.id), LOCAL_OWNER_ACTOR, {
            since: 100,
            seen: { [ownerChat]: 'owner_gen' },
        });
        await sendJson(h, 'PUT', ROUTES.projectComposerDraft(shared.id, ownerChat), LOCAL_OWNER_ACTOR, {
            chatId: ownerChat,
            doc: docOf('Owner secret draft'),
            files: [],
        });
        await sendJson(h, 'PUT', ROUTES.projectNewChatDraft(shared.id, 'shared-draft-id'), LOCAL_OWNER_ACTOR, {
            folderId: null,
            workspace: null,
            doc: docOf('Owner new draft'),
            files: [],
            attachments: [],
        });
        await sendJson(h, 'PUT', ROUTES.projectUiOrder(shared.id), LOCAL_OWNER_ACTOR, {
            worktreeOrder: ['@worktree:owner'],
            worktreeCreations: {},
            worktreeMoves: [],
            chatOrder: [ownerChat],
        });

        await sendJson(h, 'PUT', ROUTES.projectChatRead(shared.id), bob, {
            since: 200,
            seen: { [bobChat]: 'bob_gen' },
        });
        await sendJson(h, 'PUT', ROUTES.projectComposerDraft(shared.id, bobChat), bob, {
            chatId: bobChat,
            doc: docOf('Bob private draft'),
            files: [],
        });
        await sendJson(h, 'PUT', ROUTES.projectNewChatDraft(shared.id, 'shared-draft-id'), bob, {
            folderId: null,
            workspace: null,
            doc: docOf('Bob new draft'),
            files: [],
            attachments: [],
        });
        await sendJson(h, 'PUT', ROUTES.projectUiOrder(shared.id), bob, {
            worktreeOrder: ['@worktree:bob'],
            worktreeCreations: {},
            worktreeMoves: [],
            chatOrder: [bobChat],
        });
        const ownerNames = { names: [{ keys: ['/same/path'], name: 'Owner name' }] };
        const bobNames = { names: [{ keys: ['/same/path'], name: 'Bob name' }] };
        const ownerDocument = { names: [{ ...ownerNames.names[0]!, editedRevision: 1 }], revision: 1 };
        const bobDocument = { names: [{ ...bobNames.names[0]!, editedRevision: 1 }], revision: 1 };
        const namesPath = ROUTES.projectWorktreeNames(shared.id);
        expect(await sendJson(h, 'PUT', namesPath, LOCAL_OWNER_ACTOR, ownerNames)).toMatchObject({ status: 200 });
        expect(await sendJson(h, 'PUT', namesPath, bob, bobNames)).toMatchObject({ status: 200 });

        // Cross-actor mutations on another actor's chat or unauthorized project are rejected with 404.
        expect(
            (
                await sendJson(h, 'PUT', ROUTES.projectChatRead(shared.id), bob, {
                    seen: { [ownerChat]: 'stolen' },
                })
            ).status
        ).toBe(404);
        expect(await sendJson(h, 'PUT', ROUTES.projectWorktreeNames(priv.id), bob, bobNames)).toMatchObject({
            status: 404,
        });
        expect(
            (
                await sendJson(h, 'PUT', ROUTES.projectComposerDraft(shared.id, ownerChat), bob, {
                    chatId: ownerChat,
                    doc: docOf('Overwrite'),
                    files: [],
                })
            ).status
        ).toBe(404);
        expect((await sendJson(h, 'DELETE', ROUTES.projectComposerDraft(shared.id, ownerChat), bob)).status).toBe(404);
        expect(
            (
                await sendJson(h, 'PUT', ROUTES.projectUiOrder(priv.id), bob, {
                    worktreeOrder: [],
                    worktreeCreations: {},
                    worktreeMoves: [],
                    chatOrder: [],
                })
            ).status
        ).toBe(404);

        // Snapshots isolate every field by actor.
        expect(rootSnapshot(h.store, LOCAL_OWNER_ACTOR).activity?.readStates).toEqual({
            [shared.id]: { since: 100, seen: { [ownerChat]: 'owner_gen' } },
        });
        expect(rootSnapshot(h.store, bob).activity?.readStates).toEqual({
            [shared.id]: { since: 200, seen: { [bobChat]: 'bob_gen' } },
        });
        expect(rootSnapshot(h.store, carol).activity?.readStates).toEqual({});

        expect(projectSnapshot(h.store, shared.id, LOCAL_OWNER_ACTOR).composerDrafts?.map(d => d.chatId)).toEqual([
            ownerChat,
        ]);
        expect(projectSnapshot(h.store, shared.id, bob).composerDrafts?.map(d => d.chatId)).toEqual([bobChat]);
        expect(projectSnapshot(h.store, shared.id, carol).composerDrafts).toEqual([]);

        expect(projectSnapshot(h.store, shared.id, LOCAL_OWNER_ACTOR).newChatDrafts?.map(d => d.doc)).toEqual([
            docOf('Owner new draft'),
        ]);
        expect(projectSnapshot(h.store, shared.id, bob).newChatDrafts?.map(d => d.doc)).toEqual([
            docOf('Bob new draft'),
        ]);
        expect(projectSnapshot(h.store, shared.id, carol).newChatDrafts).toEqual([]);

        expect(projectSnapshot(h.store, shared.id, LOCAL_OWNER_ACTOR).uiOrder?.worktreeOrder).toEqual([
            '@worktree:owner',
        ]);
        expect(projectSnapshot(h.store, shared.id, bob).uiOrder?.worktreeOrder).toEqual(['@worktree:bob']);
        expect(projectSnapshot(h.store, shared.id, carol).uiOrder).toBeUndefined();
        expect(projectSnapshot(h.store, shared.id, LOCAL_OWNER_ACTOR).worktreeNames).toEqual(ownerDocument);
        expect(projectSnapshot(h.store, shared.id, bob).worktreeNames).toEqual(bobDocument);
        expect(projectSnapshot(h.store, shared.id, carol).worktreeNames).toEqual({ names: [], revision: 0 });
        expect(projectSnapshot(h.store, priv.id).worktreeNames).toEqual({ names: [], revision: 0 });

        // Owner-scoped event feed delivers each actor's events only to that actor and advances Carol's cursor past them.
        const ownerEvents = h.store.eventsAfter(startCursor, shared.id, 100, LOCAL_OWNER_ACTOR);
        const bobEvents = h.store.eventsAfter(startCursor, shared.id, 100, bob);
        const carolBatch = h.store.eventBatchAfter(startCursor, shared.id, 100, carol);

        expect(ownerEvents.map(e => e.data.type)).toEqual([
            'chatRead.upserted',
            'composerDraft.upserted',
            'newChatDraft.upserted',
            'projectOrder.upserted',
            'worktreeNames.upserted',
        ]);
        expect(bobEvents.map(e => e.data.type)).toEqual([
            'chatRead.upserted',
            'composerDraft.upserted',
            'newChatDraft.upserted',
            'projectOrder.upserted',
            'worktreeNames.upserted',
        ]);
        expect(ownerEvents.at(-1)?.data).toEqual({
            type: 'worktreeNames.upserted',
            worktreeNames: ownerDocument,
        });
        expect(bobEvents.at(-1)?.data).toEqual({
            type: 'worktreeNames.upserted',
            worktreeNames: bobDocument,
        });
        expect(carolBatch.rows).toEqual([]);
        expect(carolBatch.nextCursor).toBe(h.store.headCursor());
    });

    test('cascades deletes when a chat or project is removed', async () => {
        const h = await startHarness();
        cleanup.push(() => h.stop());

        const repo = makeRepo(tempDir('cascade'), 'repo');
        const { project } = h.ok('project.add', { name: 'Cascade Space', folders: [repo] });
        const chat1 = await createChatFor(h, project.id, 'Chat 1');
        const chat2 = await createChatFor(h, project.id, 'Chat 2');

        await sendJson(h, 'PUT', ROUTES.projectChatRead(project.id), LOCAL_OWNER_ACTOR, {
            since: 500,
            seen: { [chat1]: 'g1', [`reply:${chat1}`]: 'rg1', [chat2]: 'g2' },
        });
        await sendJson(h, 'PUT', ROUTES.projectComposerDraft(project.id, chat1), LOCAL_OWNER_ACTOR, {
            chatId: chat1,
            doc: docOf('Draft 1'),
            files: [],
        });
        await sendJson(h, 'PUT', ROUTES.projectComposerDraft(project.id, `question:${chat1}:q1`), LOCAL_OWNER_ACTOR, {
            chatId: chat1,
            doc: docOf('Answer 1'),
            files: [],
        });
        await sendJson(h, 'PUT', ROUTES.projectNewChatDraft(project.id, 'drf_1'), LOCAL_OWNER_ACTOR, {
            folderId: null,
            workspace: null,
            doc: docOf('New draft'),
            files: [],
            attachments: [],
        });
        await sendJson(h, 'PUT', ROUTES.projectUiOrder(project.id), LOCAL_OWNER_ACTOR, {
            worktreeOrder: ['@worktree:a'],
            worktreeCreations: {},
            worktreeMoves: [],
            chatOrder: [chat1, chat2],
        });
        expect(
            await sendJson(h, 'PUT', ROUTES.projectWorktreeNames(project.id), LOCAL_OWNER_ACTOR, {
                names: [{ keys: ['/worktrees/one'], name: 'Name' }],
            })
        ).toMatchObject({ status: 200 });

        // Deleting chat1 removes its read state and composer/question drafts while keeping chat2.
        h.ok('chat.delete', { chatId: chat1 });
        expect(rootSnapshot(h.store).activity?.readStates?.[project.id]).toEqual({
            since: 500,
            seen: { [chat2]: 'g2' },
        });
        expect(projectSnapshot(h.store, project.id).composerDrafts).toEqual([]);

        // Removing the project cascades all remaining rows.
        h.ok('project.delete', { projectId: project.id });
        for (const table of [
            'chat_read_meta',
            'chat_read_state',
            'composer_drafts',
            'new_chat_drafts',
            'project_ui_order',
            'project_worktree_names',
        ]) {
            const count = (
                h.store.db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE project_id = ?`).get(project.id) as {
                    n: number;
                }
            ).n;
            expect(count).toBe(0);
        }
    });

    test('protects attachments referenced by synced drafts from stale sweep while refusing cross-actor pinning', async () => {
        const h = await startHarness();
        cleanup.push(() => h.stop());

        const repo = makeRepo(tempDir('sweep-drafts'), 'repo');
        const otherRepo = makeRepo(tempDir('sweep-drafts-other'), 'other');
        const { project } = h.ok('project.add', { name: 'Sweep Space', folders: [repo] });
        const { project: otherProject } = h.ok('project.add', { name: 'Other Space', folders: [otherRepo] });
        const chatId = await createChatFor(h, project.id, 'Draft files chat');
        const bob = memberActor('bnd_1', 'usr_bob', new Set([project.id]));

        const uploadFile = async (name: string) =>
            h.daemon.services.attachments.upload(
                project,
                {
                    name,
                    contentType: 'text/plain',
                    body: (async function* () {
                        yield new TextEncoder().encode(`content of ${name}`);
                    })(),
                    declaredLength: 20,
                },
                undefined,
                undefined,
                undefined,
                LOCAL_OWNER_ACTOR
            );

        const attComposer = await uploadFile('composer.txt');
        const attNewFile = await uploadFile('new-file.txt');
        const attNewDirect = await uploadFile('new-direct.txt');
        const attUnreferenced = await uploadFile('stale.txt');
        const attCrossActor = await uploadFile('cross-actor.txt');
        const attCrossProject = await uploadFile('cross-project.txt');

        const draftFileOf = (key: string, att: typeof attComposer) => ({
            key,
            name: att.name,
            mediaType: att.mediaType,
            size: att.size,
            attachment: att,
        });

        // Reference owner's attachments in owner's composer draft and new-chat draft.
        expect(
            (
                await sendJson(h, 'PUT', ROUTES.projectComposerDraft(project.id, chatId), LOCAL_OWNER_ACTOR, {
                    chatId,
                    doc: docOf('With file'),
                    files: [draftFileOf('k1', attComposer)],
                })
            ).status
        ).toBe(200);
        expect(
            (
                await sendJson(h, 'PUT', ROUTES.projectNewChatDraft(project.id, 'drf_keep'), LOCAL_OWNER_ACTOR, {
                    folderId: null,
                    workspace: null,
                    doc: docOf('New with files'),
                    files: [draftFileOf('k2', attNewFile)],
                    attachments: [attNewDirect],
                })
            ).status
        ).toBe(200);
        // Hostile cross-actor attempt: Bob tries to pin owner's attachment by ID in Bob's draft.
        expect(
            (
                await sendJson(h, 'PUT', ROUTES.projectNewChatDraft(project.id, 'drf_bob'), bob, {
                    folderId: null,
                    workspace: null,
                    doc: docOf('Pin attempt'),
                    files: [draftFileOf('k3', attCrossActor)],
                    attachments: [],
                })
            ).status
        ).toBe(200);
        // Hostile cross-project attempt: owner references Project A's attachment in Project B's draft.
        expect(
            (
                await sendJson(h, 'PUT', ROUTES.projectNewChatDraft(otherProject.id, 'drf_other'), LOCAL_OWNER_ACTOR, {
                    folderId: null,
                    workspace: null,
                    doc: docOf('Cross project pin'),
                    files: [],
                    attachments: [attCrossProject],
                })
            ).status
        ).toBe(200);

        const now = Date.now();
        const oldTime = now - STALE_AFTER_MS - 60_000;
        h.store.db.query('UPDATE attachments SET created_at = ?').run(oldTime);

        h.daemon.services.attachments.sweep(now);

        // Draft-referenced attachments owned by the same actor survive with bytes intact.
        for (const kept of [attComposer, attNewFile, attNewDirect]) {
            const read = h.daemon.services.attachments.read(project.id, kept.id, LOCAL_OWNER_ACTOR);
            expect(existsSync(read.path)).toBe(true);
        }
        // Unreferenced, cross-actor, and cross-project pinned attachments are swept.
        expect(() => h.daemon.services.attachments.read(project.id, attUnreferenced.id, LOCAL_OWNER_ACTOR)).toThrow();
        expect(() => h.daemon.services.attachments.read(project.id, attCrossActor.id, LOCAL_OWNER_ACTOR)).toThrow();
        expect(() => h.daemon.services.attachments.read(project.id, attCrossProject.id, LOCAL_OWNER_ACTOR)).toThrow();

        // Once the composer draft is deleted, its old attachment becomes eligible for sweep.
        await sendJson(h, 'DELETE', ROUTES.projectComposerDraft(project.id, chatId), LOCAL_OWNER_ACTOR);
        h.daemon.services.attachments.sweep(now);
        expect(() => h.daemon.services.attachments.read(project.id, attComposer.id, LOCAL_OWNER_ACTOR)).toThrow();
    });

    test('admits client state sync routes on interactive socket foreground lanes', () => {
        expect(admitInteractive('PUT', '/v1/projects/prj_1/chat-read')).toEqual(['control', 'interactive']);
        expect(admitInteractive('PUT', '/v1/projects/prj_1/composer-drafts')).toEqual(['control', 'interactive']);
        expect(admitInteractive('DELETE', '/v1/projects/prj_1/composer-drafts')).toEqual(['control', 'interactive']);
        expect(admitInteractive('PUT', '/v1/projects/prj_1/new-chat-drafts/drf_1')).toEqual(['control', 'interactive']);
        expect(admitInteractive('DELETE', '/v1/projects/prj_1/new-chat-drafts/drf_1')).toEqual([
            'control',
            'interactive',
        ]);
        expect(admitInteractive('PUT', '/v1/projects/prj_1/ui-order')).toEqual(['control', 'interactive']);
        expect(admitInteractive('PUT', '/v1/projects/prj_1/worktree-names')).toEqual(['control', 'interactive']);
        expect(admitInteractive('GET', '/v1/projects/prj_1/chat-read')).toBeUndefined();
        expect(describeInteractiveRoute('PUT', '/v1/projects/prj_1/new-chat-drafts/drf_1')).toBe(
            '/v1/projects/:id/new-chat-drafts/:id'
        );
    });
});
