import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifyBackendWorkspaceHttpRoute, turnScope } from '@clowdy/protocol';

import { memberActor } from '../src/actor';
import { guardAutomationRequest } from '../src/backend/worker/automationAccess';
import { executeCommandAsync } from '../src/commands';
import { getProject } from '../src/db/projects';
import { automationDevice, repository } from './automation-devices-fixture';
import { cleanup, closeFixtures, frames } from './backend-workspace-fixture';
import { cleanTempDirs, command, git, tempDir, waitFor } from './helpers';
import { json } from './shared-device-fixture';

import type { AutomationDeviceFixture } from './automation-devices-fixture';
import type { Script } from './helpers';

afterEach(closeFixtures);
afterAll(cleanTempDirs);

const idle = (d: AutomationDeviceFixture, chatId: string) =>
    waitFor(() => {
        const { last } = d.h.store.db
            .query('SELECT (SELECT status FROM runs WHERE chat_id=?1 ORDER BY rowid DESC LIMIT 1) AS last')
            .get(chatId) as { last: string | null };
        return last && !['queued', 'running'].includes(last) ? last : undefined;
    }, 'the run to end');
/** The scope of what the last turn of a chat changed, as the app asks for it. */
const turnOf = async (d: AutomationDeviceFixture, chatId: string): Promise<string> => {
    const { startTree, endTree } = await waitFor(() => {
        const { last } = d.h.store.db.query('SELECT last_run AS last FROM chats WHERE id=?').get(chatId) as {
            last: string | null;
        };
        const run = last ? (JSON.parse(last) as { startTree?: string; endTree?: string }) : {};
        return run.startTree && run.endTree ? { startTree: run.startTree, endTree: run.endTree } : undefined;
    }, 'the trees of the turn');
    return turnScope(startTree, endTree);
};
const chatIds = async (response: Response) =>
    ((await response.json()) as { chats: { id: string }[] }).chats.map(({ id }) => id);

describe('who opens an automation chat', () => {
    test('a member of the Space reads, writes and gets its events, and sees no other chat of the device', async () => {
        const d = await automationDevice(async function* () {
            yield { type: 'text', delta: 'Looked at it', done: true };
            yield { type: 'done' };
        });
        const ordinary = await d.worktree(d.actors.member, 'bobs-own');
        const owners = await d.worktree(d.actors.owner, 'owners-own');
        const { chatId, actor } = await d.start({ title: 'Nightly check' });
        expect(actor).toMatchObject({ kind: 'account', userId: d.account, teamId: d.org.id });
        const bob = d.bob.credential.token;

        const snapshot = await d.open(bob, `${d.P}/snapshot`);
        expect(snapshot.status).toBe(200);
        expect(await chatIds(snapshot)).toEqual([chatId]);
        for (const other of [ordinary.chatId, owners.chatId])
            expect((await d.open(bob, `chats/${other}/items`)).status).toBe(404);

        const sent = await d.run(bob, { type: 'chat.send', chatId, text: 'Look again' });
        expect(sent.status).toBe(200);
        await waitFor(
            () => (d.engine.prompts.some(prompt => prompt.includes('Look again')) ? true : undefined),
            'the agent to start'
        );
        const items = await (await d.open(bob, `chats/${chatId}/items`)).text();
        expect(items).toContain('Look again');
        expect(items).toContain('Looked at it');

        // The ordinary way into the device stays as private as it was, for a member and for the device's owner.
        for (const asker of [d.ask.member, d.ask.owner]) {
            const ordinaryView = await asker(`${d.P}/snapshot`);
            expect(ordinaryView.body.chats.map((chat: { id: string }) => chat.id)).not.toContain(chatId);
            expect((await asker(`chats/${chatId}/items`)).status).toBe(404);
        }
    });

    test('an outsider, a member without the Space, a worker and a chat of another Space are refused', async () => {
        const d = await automationDevice();
        const { chatId } = await d.start();
        const { store } = d.f;
        const items = `chats/${chatId}/items`;

        expect((await d.open(d.dan.credential.token, items)).status).toBe(404);

        const second = await store.db.write(tx => store.createSpace(tx, d.f.client.principal, d.org.id, 'Second'));
        // Carol keeps the second Space only.
        await store.db.write(tx =>
            store.setMembership(tx, d.f.admin.principal, d.org.id, d.carol.user.id, {
                role: 'member',
                spaceAccess: 'selected',
                spaceIds: [second.id],
            })
        );
        expect((await d.open(d.carol.credential.token, items)).status).toBe(404);
        // Bob reaches both Spaces, and a connection to one never shows the chats of the other.
        const through = await d.open(d.bob.credential.token, items, {}, second.id);
        expect(through.status).toBe(404);
        expect((await d.run(d.bob.credential.token, { type: 'chat.send', chatId, text: 'x' }, second.id)).status).toBe(
            404
        );
        const other = await store.db.write(tx =>
            store.createSpace(tx, d.f.client.principal, d.f.team.id, 'Of another Organization')
        );
        expect((await d.open(d.f.client.token, items, {}, other.id)).status).toBe(404);
        expect((await d.open(d.f.admin.token, items)).status).toBe(403);
    });

    test('a thread under an automation chat opens with it', async () => {
        const spawning: Script = async function* (turn) {
            if (turn.options.prompt.includes('Do the work'))
                yield* turn.call('thread_spawn', { title: 'Part one', prompt: 'Only a part' });
            yield { type: 'done' };
        };
        const d = await automationDevice(spawning);
        const { chatId } = await d.start();
        const thread = await waitFor(
            () =>
                (d.h.store.db.query('SELECT id FROM chats WHERE parent_chat_id=?').get(chatId) as { id: string } | null)
                    ?.id,
            'the thread'
        );
        const bob = d.bob.credential.token;
        expect((await d.open(bob, `chats/${thread}/items`)).status).toBe(200);
        expect((await chatIds(await d.open(bob, `${d.P}/snapshot`))).sort()).toEqual([chatId, thread].sort());
        expect((await d.open(d.dan.credential.token, `chats/${thread}/items`)).status).toBe(404);
    });
});

describe('a Space that takes over the project of a deleted one', () => {
    test('gets none of its automation chats, their threads, files or events', async () => {
        const spawning: Script = async function* (turn) {
            if (turn.options.prompt.includes('Do the work'))
                yield* turn.call('thread_spawn', { title: 'Part one', prompt: 'Only a part' });
            yield { type: 'done' };
        };
        const d = await automationDevice(spawning);
        const bob = d.bob.credential.token;
        const { chatId } = await d.start();
        const { db } = d.h.store;
        const thread = await waitFor(
            () => (db.query('SELECT id FROM chats WHERE parent_chat_id=?').get(chatId) as { id: string } | null)?.id,
            'the thread'
        );
        const upload = await d.open(bob, `${d.P}/attachments?name=secret.txt`, {
            method: 'POST',
            headers: { 'content-type': 'text/plain' },
            body: 'of the first Space',
        });
        expect(upload.status).toBeLessThan(300);
        const file = ((await upload.json()) as { id: string }).id;
        expect((await d.open(bob, `${d.P}/attachments/${file}`)).status).toBe(200);

        const second = await d.f.store.db.write(tx =>
            d.f.store.createSpace(tx, d.f.client.principal, d.org.id, 'Second')
        );
        d.worker.releaseSpace(d.f.backendId, d.space.id);
        expect(d.worker.assignProject(d.projectId, d.f.backendId, second.id)).toBe(true);
        const open = (target: string) => d.open(bob, target, {}, second.id);

        const own = await d.start({ spaceId: second.id });
        expect(own.projectId).toBe(d.projectId);
        expect((await open(`chats/${own.chatId}/items`)).status).toBe(200);
        const ownThread = (
            await waitFor(
                () => db.query('SELECT id FROM chats WHERE parent_chat_id=?').get(own.chatId) as { id: string } | null,
                'the thread of the second Space'
            )
        ).id;
        expect((await open(`chats/${ownThread}/items`)).status).toBe(200);
        for (const id of [chatId, thread]) {
            expect((await open(`chats/${id}/items`)).status).toBe(404);
            expect((await d.run(bob, { type: 'chat.send', chatId: id, text: 'Hello' }, second.id)).status).toBe(404);
        }
        expect((await open(`${d.P}/attachments/${file}`)).status).toBe(404);
        expect((await chatIds(await open(`${d.P}/snapshot`))).sort()).toEqual([own.chatId, ownThread].sort());

        const reading = frames((await open('events?cursor=0')).body!);
        cleanup.push(() => reading.cancel());
        await reading.until(frame => frame.includes(ownThread));
        expect(reading.seen.join('\n')).not.toContain(chatId);
        expect(reading.seen.join('\n')).not.toContain(thread);

        // A chat from before chats said their Space is nobody's to open.
        db.query('UPDATE chats SET owner_space_id=NULL WHERE id=?').run(own.chatId);
        expect((await open(`chats/${own.chatId}/items`)).status).toBe(404);
    });
});

describe('what an automation chat gives', () => {
    test('a member answers its question, stops its run, attaches a file and reads an Output and nothing beside it', async () => {
        const d = await automationDevice(async function* (turn) {
            yield* turn.call('chat_output_add', { output: 'README.md' });
            const answer = yield* turn.call('ask_user', {
                title: 'Which one?',
                questions: [{ id: 'which', prompt: 'Which one?', options: [{ id: 'b', label: 'Second' }] }],
            });
            yield { type: 'text', delta: `Heard ${JSON.stringify(answer)}`, done: true };
            await new Promise((_, reject) => turn.signal.addEventListener('abort', () => reject(turn.signal.reason)));
            yield { type: 'done' };
        });
        const { chatId, runId } = await d.start();
        const bob = d.bob.credential.token;
        const question = await waitFor(async () => {
            const text = await (await d.open(bob, `chats/${chatId}/items`)).text();
            return /"questionId":"([^"]+)"/.exec(text)?.[1] ?? /"kind":"question","id":"([^"]+)"/.exec(text)?.[1];
        }, 'the question');
        const answered = await d.run(bob, {
            type: 'run.answer',
            runId,
            questionId: question,
            answers: { which: { answer: 'Second' } },
        });
        expect(answered.status).toBe(200);
        await waitFor(
            async () => /Heard .*Second/.test(await (await d.open(bob, `chats/${chatId}/items`)).text()),
            'the answer to arrive'
        );

        const outputs = (await (await d.open(bob, `${d.P}/chats/${chatId}/outputs`)).json()) as {
            outputs: { id: string }[];
        };
        const output = outputs.outputs[0]!.id;
        expect((await d.open(bob, `${d.P}/chats/${chatId}/outputs/${output}/file`)).status).toBe(200);
        expect((await d.open(bob, `${d.P}/chats/${chatId}/outputs/other/file`)).status).toBe(404);
        expect((await d.open(d.dan.credential.token, `${d.P}/chats/${chatId}/outputs/${output}/file`)).status).toBe(
            404
        );

        const upload = await d.open(bob, `${d.P}/attachments?name=note.txt`, { method: 'POST', body: 'a note' });
        expect(upload.status).toBe(200);

        const active = () =>
            d.h.store.db
                .query("SELECT id FROM runs WHERE chat_id=? AND status='running' ORDER BY rowid DESC LIMIT 1")
                .get(chatId) as { id: string } | undefined;
        const running = await waitFor(() => active()?.id, 'the next turn to run');
        expect((await d.run(bob, { type: 'run.cancel', runId: running })).status).toBe(200);
        await waitFor(() => (active() ? undefined : true), 'the run to stop');
    });

    test('no route and no command reaches an ordinary chat, its runs or its files', async () => {
        const d = await automationDevice(async function* () {
            yield { type: 'text', delta: 'Private work', done: true };
            yield { type: 'done' };
        });
        await d.start();
        const upload = await d.f.remote(d.f.client.token, `${d.P}/attachments?name=private.txt`, 'POST', {
            body: 'private',
        });
        const attachment = ((await upload.json()) as { id: string }).id;
        const chatId = d.h.ok('chat.create', { projectId: d.projectId, engine: 'fake' }).chat.id as string;
        const runId = d.h.ok('chat.send', { chatId, text: 'Mine', attachmentIds: [attachment] }).runId as string;
        await idle(d, chatId);
        const item = (
            d.h.store.db.query('SELECT id FROM stream_items WHERE run_id=? LIMIT 1').get(runId) as { id: string }
        ).id;
        const bob = d.bob.credential.token;

        for (const target of [
            `chats/${chatId}/items`,
            `runs/${runId}/items`,
            `runs/${runId}/items/${item}/images/0`,
            `runs/${runId}/child-results`,
            `${d.P}/chats/${chatId}/outputs`,
            `${d.P}/chats/${chatId}/outputs/one/file`,
            `${d.P}/chats/${chatId}/pull-requests`,
            `${d.P}/chats/${chatId}/ci`,
            `${d.P}/attachments/${attachment}`,
        ]) {
            const status = (await d.open(bob, target)).status;
            expect([target, status]).toEqual([target, 404]);
            // The same request is one the owner of the chat may make, so a refusal is not a mistake in the address.
            expect([target, [400, 403].includes((await d.f.remote(d.f.client.token, target)).status)]).toEqual([
                target,
                false,
            ]);
        }
        expect((await d.open(bob, `${d.P}/attachments/${attachment}`, { method: 'DELETE' })).status).toBe(404);
        for (const body of [
            { type: 'chat.send', chatId, text: 'x' },
            { type: 'chat.sendQueued', chatId, itemId: item },
            { type: 'chat.removeQueued', chatId, itemId: item },
            { type: 'run.answer', runId, questionId: 'q', answer: 'x' },
            { type: 'run.answerWithNote', runId, questionId: 'q', answer: 'x', note: { text: 'y' } },
            { type: 'run.decide', runId, approvalId: 'a', decision: 'reject' },
            { type: 'run.cancelQuestion', runId, questionId: 'q' },
            { type: 'run.cancelQuestionTimeout', runId, questionId: 'q' },
            { type: 'run.cancel', runId },
        ])
            expect([body.type, (await d.run(bob, body)).status]).toEqual([body.type, 404]);
        // An attachment of somebody else cannot be pulled into an automation chat either.
        const own = await d.start();
        expect(
            (await d.run(bob, { type: 'chat.send', chatId: own.chatId, text: 'x', attachmentIds: [attachment] })).status
        ).toBeGreaterThanOrEqual(400);

        const stream = await d.open(bob, 'events');
        expect(stream.status).toBe(200);
        const events = frames(stream.body!);
        cleanup.push(() => events.cancel());
        d.h.ok('chat.send', { chatId, text: 'Mine again' });
        await idle(d, chatId);
        expect((await d.run(bob, { type: 'chat.send', chatId: own.chatId, text: 'Go on' })).status).toBe(200);
        await events.until(frame => frame.includes(own.chatId));
        expect(events.seen.join('\n')).not.toContain(chatId);
    });

    test('headers a person adds do not change who the request is from', async () => {
        const d = await automationDevice();
        const { chatId } = await d.start();
        const forged = {
            headers: {
                'x-clowdy-chat-owner': d.account,
                'x-clowdy-actor': JSON.stringify({ userId: d.account, owner: true }),
            },
        };
        expect((await d.f.remote(d.bob.credential.token, `chats/${chatId}/items`, 'GET', forged)).status).toBe(404);
        expect((await d.open(d.dan.credential.token, `chats/${chatId}/items`, forged)).status).toBe(404);
        expect((await d.open(d.workerToken, `chats/${chatId}/items`, forged)).status).toBe(403);
    });

    test('the device refuses by itself what Cloud should not have let through', async () => {
        const d = await automationDevice();
        const { chatId } = await d.start();
        const actor = {
            ...memberActor(d.f.backendId, d.account, new Set([d.projectId])),
            spaceId: d.space.id,
            chatsOnly: true as const,
        };
        const guard = (method: string, target: string, body?: unknown, caller: 'member' | 'cloud' = 'member') =>
            guardAutomationRequest(
                d.h.store,
                caller,
                actor,
                classifyBackendWorkspaceHttpRoute(method, target)!,
                body && JSON.stringify(body)
            );
        expect(guard('GET', `/v1/chats/${chatId}/items`)).toBe(`/v1/chats/${chatId}/items`);
        expect(() => guard('GET', `/v1/projects/${d.projectId}/terminals`)).toThrow();
        expect(() => guard('GET', '/v1/projects/another/snapshot')).toThrow();
        expect(() => guard('POST', '/v1/commands', { type: 'chat.delete', chatId })).toThrow();
        expect(() => guard('GET', `/v1/chats/${chatId}/items`, undefined, 'cloud')).toThrow();
    });

    test('no terminal, no files, no settings and no other command, for a member and even for the owner of the device', async () => {
        const d = await automationDevice();
        const { chatId } = await d.start();
        const refusedRoutes: [string, RequestInit?][] = [
            [`${d.P}/fs/list?folderId=${d.folderId}&path=.`],
            [`${d.P}/fs/read?folderId=${d.folderId}&path=README.md`],
            [`${d.P}/terminals`],
            [`${d.P}/terminals`, json({ cwd: '/' })],
            [`${d.P}/git/push`, json({ folderId: d.folderId })],
            ['settings'],
            ['automations/readiness', json({})],
        ];
        const refusedCommands = [
            { type: 'chat.create', projectId: d.projectId },
            { type: 'chat.delete', chatId },
            { type: 'chat.setMode', chatId, mode: 'autopilot' },
            { type: 'chat.send', chatId, text: 'x', mode: 'interrupt' },
            { type: 'chat.send', chatId, text: 'x', references: [{ path: '/etc/passwd' }] },
            { type: 'project.update', projectId: d.projectId, name: 'Mine' },
            { type: 'project.delete', projectId: d.projectId },
        ];
        for (const token of [d.bob.credential.token, d.f.client.token]) {
            for (const [target, init] of refusedRoutes)
                expect([target, [400, 403].includes((await d.open(token, target, init)).status)]).toEqual([
                    target,
                    true,
                ]);
            for (const body of refusedCommands)
                expect([body.type, [400, 403].includes((await d.run(token, body)).status)]).toEqual([body.type, true]);
        }
        const upgrade = await d.open(d.bob.credential.token, 'interactive', { headers: { upgrade: 'websocket' } });
        expect(upgrade.status).toBeGreaterThanOrEqual(400);
    });

    test('changes of its own worktree, and never of a folder or worktree of somebody else', async () => {
        const d = await automationDevice(async function* (turn) {
            yield { type: 'session', sessionId: 's1' };
            await Bun.sleep(300);
            writeFileSync(join(turn.options.cwd, 'made.txt'), 'made by the automation\n');
            yield { type: 'done' };
        });
        await repository(d);
        const { chatId } = await d.start();
        await idle(d, chatId);
        // A folder with a repository gets a new worktree when nothing else is asked for.
        const workspace = d.h.store.db
            .query('SELECT w.id, w.path FROM chats c JOIN workspaces w ON w.id=c.workspace_id WHERE c.id=?')
            .get(chatId) as { id: string; path: string };
        const head = git(workspace.path, 'rev-parse', 'HEAD').trim();
        writeFileSync(join(d.path, 'private.txt'), 'of the owner\n');
        const owners = await d.worktree(d.actors.owner, 'owners-own');
        const bob = d.bob.credential.token;
        const at = (workspaceId: string | undefined, route: string, extra = '') =>
            `${d.P}/git/${route}?folderId=${d.folderId}${workspaceId ? `&workspaceId=${workspaceId}` : ''}${extra}`;

        const changes = await d.open(bob, at(workspace.id, 'changes'));
        expect(changes.status).toBe(200);
        expect(await changes.text()).toContain('made.txt');
        const file = await d.open(bob, at(workspace.id, 'file', '&path=made.txt'));
        expect(await file.text()).toContain('made by the automation');

        const refusals: [string, number][] = [
            [at(undefined, 'changes'), 409],
            [at(undefined, 'file', '&path=private.txt'), 409],
            [at(owners.workspaceId, 'changes'), 404],
            [at(owners.workspaceId, 'file', '&path=owners-own.txt'), 404],
            // Any commit and any two trees of the repository could be named, so these are refused in its own worktree too.
            [at(workspace.id, 'changes', `&scope=commit:${head}`), 404],
            [at(workspace.id, 'changes', `&scope=${await turnOf(d, chatId)}`), 404],
        ];
        for (const [target, status] of refusals)
            expect([target, (await d.open(bob, target)).status]).toEqual([target, status]);

        // The start of the list is the worktree's own, whatever commit the request names.
        const actor = {
            ...memberActor(d.f.backendId, d.account, new Set([d.projectId])),
            spaceId: d.space.id,
            chatsOnly: true as const,
        };
        const route = classifyBackendWorkspaceHttpRoute(
            'GET',
            `/v1/${at(workspace.id, 'file', `&path=a&from=${head}`)}`
        )!;
        expect(guardAutomationRequest(d.h.store, 'member', actor, route, undefined)).not.toContain('from=');

        // Somebody else came to work in the same worktree, or Clowdy did not make it: what changed there is not only the automation's.
        const { db } = d.h.store;
        db.query('UPDATE chats SET workspace_id=? WHERE id=?').run(workspace.id, owners.chatId);
        expect((await d.open(bob, at(workspace.id, 'changes'))).status).toBe(409);
        db.query('UPDATE chats SET workspace_id=? WHERE id=?').run(owners.workspaceId, owners.chatId);
        expect((await d.open(bob, at(workspace.id, 'changes'))).status).toBe(200);
        db.query('UPDATE workspaces SET managed=0 WHERE id=?').run(workspace.id);
        expect((await d.open(bob, at(workspace.id, 'changes'))).status).toBe(409);
        db.query('UPDATE workspaces SET managed=1, owner_user_id=NULL, owner_backend_id=NULL WHERE id=?').run(
            workspace.id
        );
        expect((await d.open(bob, at(workspace.id, 'changes'))).status).toBe(409);
    });

    test('work of somebody else in the same worktree hides it, whichever project they work from', async () => {
        const d = await automationDevice();
        await repository(d);
        const { chatId } = await d.start();
        await idle(d, chatId);
        const { id, path } = d.h.store.db
            .query('SELECT w.id, w.path FROM chats c JOIN workspaces w ON w.id=c.workspace_id WHERE c.id=?')
            .get(chatId) as { id: string; path: string };
        const see = async () =>
            (await d.open(d.bob.credential.token, `${d.P}/git/changes?folderId=${d.folderId}&workspaceId=${id}`))
                .status;
        expect(await see()).toBe(200);

        // Another project of the owner with the same repository has a row of its own for the same folder.
        const { project } = d.h.ok('project.add', { name: 'Also mine', folders: [d.path, tempDir('beside')] });
        const made = await executeCommandAsync(
            d.h.daemon.services,
            command('chat.create', {
                projectId: project.id,
                folderId: project.folders[0].id,
                workspace: { mode: 'existing', path },
            })
        );
        const { chat } = (made as { data: { chat: { id: string; workspace: { id: string } } } }).data;
        expect(chat.workspace.id).not.toBe(id);
        expect(await see()).toBe(409);
        d.h.store.db.query('UPDATE chats SET workspace_id=NULL WHERE id=?').run(chat.id);
        expect(await see()).toBe(200);
        // And a project can have the worktree itself as its folder, which has no row at all.
        d.h.ok('project.add', { name: 'The worktree', folders: [path] });
        expect(await see()).toBe(409);
    });

    test('a repository without a commit is worked on in its folder, and its changes stay hidden', async () => {
        const d = await automationDevice();
        const folderId = await repository(d, undefined, false);
        const empty = realpathSync(tempDir('empty-repo'));
        git(empty, 'init', '-q');
        git(empty, 'remote', 'add', 'origin', 'https://github.com/acme/app.git');
        d.worker.mapFolder(d.f.backendId, d.space.id, folderId, empty);
        const { chatId } = await d.start();
        const chat = d.h.store.db
            .query('SELECT folder_id AS folder, workspace_id AS workspace FROM chats WHERE id=?')
            .get(chatId) as {
            folder: string;
            workspace: string | null;
        };
        expect(chat.workspace).toBeNull();
        expect(getProject(d.h.store.db, d.projectId)!.folders.find(({ id }) => id === chat.folder)!.path).toBe(empty);
        const changes = await d.open(d.bob.credential.token, `${d.P}/git/changes?folderId=${chat.folder}`);
        expect(changes.status).toBe(409);
        expect(await changes.json()).toMatchObject({ error: { details: { reason: 'shared_folder' } } });
    });

    test('a turn in a folder people share shows nothing of what changed there, and says why', async () => {
        const d = await automationDevice(async function* () {
            yield { type: 'session', sessionId: 's1' };
            await Bun.sleep(300);
            writeFileSync(join(d.path, 'owner-notes.txt'), 'of the owner, during the turn\n');
            yield { type: 'done' };
        });
        const { chatId } = await d.start();
        await idle(d, chatId);
        const scope = await turnOf(d, chatId);
        for (const route of ['changes', 'file']) {
            const answer = await d.open(
                d.bob.credential.token,
                `${d.P}/git/${route}?folderId=${d.folderId}&path=owner-notes.txt&scope=${scope}`.replace(
                    route === 'changes' ? '&path=owner-notes.txt' : '\0',
                    ''
                )
            );
            expect(answer.status).toBe(409);
            expect(await answer.json()).toMatchObject({ error: { details: { reason: 'shared_folder' } } });
        }
    });

    test('the project of the Space comes without its settings, and no setting of the device', async () => {
        const d = await automationDevice();
        await d.start();
        d.h.ok('project.update', { projectId: d.projectId, settings: { worktreeSetup: 'TOKEN=secret ./setup' } });
        const bob = d.bob.credential.token;
        const root = await (await d.open(bob, 'snapshot')).json();
        expect(root.projects.map(({ id }: { id: string }) => id)).toEqual([d.projectId]);
        expect(Object.keys(root).sort()).toEqual(['activity', 'cursor', 'projects', 'spaceLinks']);
        const project = await (await d.open(bob, `${d.P}/snapshot`)).json();
        expect(Object.keys(project).sort()).toEqual(
            [
                'chatTaskLinks',
                'chats',
                'cursor',
                'labels',
                'project',
                'runTaskLinks',
                'runs',
                'statuses',
                'tasks',
            ].sort()
        );
        expect(JSON.stringify([root, project])).not.toContain('secret');
    });
});

describe('access that is lost', () => {
    const losses: Record<string, (d: AutomationDeviceFixture) => Promise<unknown>> = {
        'the person left the Organization': d =>
            d.f.store.db.write(tx => d.f.store.setMembership(tx, d.f.admin.principal, d.org.id, d.bob.user.id, null)),
        'the device is open to chosen people only': d =>
            d.f.store.db.write(tx =>
                d.f.store.resourceAccess.setAccess(tx, d.f.client.principal, d.org.id, 'machine', d.machineId, {
                    mode: 'selected',
                    userIds: [d.bob.user.id],
                })
            ),
        'the device left the Organization': d =>
            d.f.store.db.write(tx =>
                d.f.store.resourceAccess.removeAccess(tx, d.f.client.principal, d.org.id, 'machine', d.machineId)
            ),
        'the device is revoked': d => d.f.call(d.f.client.token, `/v1/machines/${d.machineId}`, 'DELETE'),
        'the owner of the device is disabled': d =>
            d.f.store.db.write(async tx => {
                for (const team of [d.org.id, d.f.team.id])
                    await d.f.store.setMembership(tx, d.f.admin.principal, team, d.carol.user.id, 'admin');
                await d.f.store.setUserDisabled(tx, d.f.admin.principal, d.f.user.id, true);
            }),
        'the account lost the Space': d =>
            d.f.store.db.write(tx =>
                tx.execute('UPDATE memberships SET "spaceAccess"=\'selected\' WHERE "userId"=$1', [d.account])
            ),
        'the account is gone': d =>
            d.f.store.db.write(tx =>
                tx.execute('DELETE FROM organization_service_users WHERE "userId"=$1', [d.account])
            ),
        'remote access is off': d =>
            d.f.store.db.write(tx =>
                d.f.machines.update(tx, d.f.client.principal, d.machineId, { controllerRequired: false }, true)
            ),
    };
    for (const [name, lose] of Object.entries(losses))
        test(`${name}: an open stream ends, and nothing opens or starts again`, async () => {
            const d = await automationDevice();
            const { chatId } = await d.start();
            const bob = d.bob.credential.token;
            const stream = await d.open(bob, 'events');
            expect(stream.status).toBe(200);
            const reading = frames(stream.body!);
            cleanup.push(() => reading.cancel());

            await lose(d);
            expect(await reading.closedWithin(5000)).toBe(true);
            expect((await d.open(bob, `chats/${chatId}/items`)).status).toBeGreaterThanOrEqual(401);
            expect(
                (await d.run(bob, { type: 'chat.send', chatId, text: 'Still here?' })).status
            ).toBeGreaterThanOrEqual(401);
            if (!name.startsWith('the person')) await expect(d.start()).rejects.toThrow();
        });
});

describe('Cloud starting a chat', () => {
    test('a start repeated with its ID makes one chat and sends one message', async () => {
        const d = await automationDevice();
        const first = await d.start({ startId: 'run-1' });
        await idle(d, first.chatId);
        const again = await d.start({ startId: 'run-1' });
        expect(again.chatId).toBe(first.chatId);
        expect(d.engine.prompts.filter(prompt => prompt.includes('Do the work'))).toHaveLength(1);
    });

    test('commits carry the name Automations', async () => {
        const d = await automationDevice();
        await d.start();
        await waitFor(() => (d.engine.turns.length > 0 ? true : undefined), 'the agent to start');
        const env = JSON.stringify(d.engine.turns[0]!.env ?? {});
        expect(env).toContain('Automations');
    });

    test('the only member of a Personal organization is who it acts as, and their ordinary access opens the chat', async () => {
        const d = await automationDevice();
        const { store } = d.f;
        const personal = await store.db.write(async tx => {
            const teamId = await store.ensurePersonalOrganization(tx, d.f.user.id);
            return store.createSpace(tx, d.f.client.principal, teamId, 'Mine');
        });
        const started = await d.start({ spaceId: personal.id });
        expect(started.actor).toMatchObject({ kind: 'member', userId: d.f.user.id });
        expect((await d.ask.owner(`chats/${started.chatId}/items`)).status).toBe(200);
        expect((await d.open(d.f.client.token, `chats/${started.chatId}/items`, {}, personal.id)).status).toBe(404);
    });
});
