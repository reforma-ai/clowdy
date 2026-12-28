import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_CHAT_OUTPUTS } from '@clowdy/protocol';

import { memberActor } from '../src/actor';
import { listChatPullRequestLinks } from '../src/db/chatPullRequests';
import { getProject } from '../src/db/projects';
import { addChatOutput, chatOutputs, removeChatOutput, spellChatOutput } from '../src/domain/chatOutputs';
import { createChat } from '../src/domain/chats';
import { admitInteractive } from '../src/http/interactive-socket';
import { startServer } from '../src/http/server';
import { cleanTempDirs, Harness, ScriptEngine, scriptEngines, startHarness, waitFor } from './helpers';

afterAll(cleanTempDirs);

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

async function start(options?: Parameters<typeof startHarness>[1]) {
    const h = await startHarness({}, options);
    harnesses.push(h);
    const repo = h.openRepo();
    const root = createChat(h.store, { projectId: repo.id, title: 'Coordinator' });
    const thread = createChat(h.store, { projectId: repo.id, title: 'Research thread', parentChatId: root.id });

    return { h, repo, root, thread, folderId: getProject(h.store.db, repo.id)!.folders[0]!.id };
}

describe('chat outputs', () => {
    test('keeps an output of a thread on the top-level chat, under the name of the thread', async () => {
        const { h, repo, root, thread, folderId } = await start();

        addChatOutput(h.store, thread.id, join(repo.path, 'docs', 'plan.md'));
        addChatOutput(h.store, root.id, 'https://example.com/report');

        expect(chatOutputs(h.store, root.id)).toEqual([
            expect.objectContaining({
                chatId: root.id,
                output: { folderId, path: 'docs/plan.md' },
                sourceChatId: thread.id,
                sourceTitle: 'Research thread',
            }),
            expect.objectContaining({ output: { kind: 'url', url: 'https://example.com/report' } }),
        ]);
        expect(chatOutputs(h.store, thread.id)).toEqual(chatOutputs(h.store, root.id));
        expect(h.events().some(e => e.data.type === 'chat.outputs.changed' && e.data.chatId === root.id)).toBe(true);
    });

    test('holds one row for one address and keeps the title it has', async () => {
        const { h, root } = await start();

        addChatOutput(h.store, root.id, 'https://example.com/report');
        addChatOutput(h.store, root.id, '[Report](https://example.com/report)');
        addChatOutput(h.store, root.id, 'https://example.com/report');

        expect(chatOutputs(h.store, root.id).map(entry => entry.output)).toEqual([
            { kind: 'url', url: 'https://example.com/report', title: 'Report' },
        ]);
    });

    test('links a pull request to the chat in place of an output', async () => {
        const { h, root } = await start();
        const url = 'https://github.com/acme/app/pull/7';

        expect(addChatOutput(h.store, root.id, `[Fix](${url})`)).toMatchObject({ link: { url } });
        expect(chatOutputs(h.store, root.id)).toEqual([]);
        expect(listChatPullRequestLinks(h.store.db, root.id)).toHaveLength(1);

        for (const written of [url, `[Fix](${url})`]) {
            addChatOutput(h.store, root.id, url);
            expect(removeChatOutput(h.store, root.id, written)).toBe(true);
            expect(listChatPullRequestLinks(h.store.db, root.id)).toHaveLength(0);
        }
    });

    test('reads a relative path inside the folder the chat works in, and writes it back the same', async () => {
        const { h, repo } = await start();
        const second = join(repo.path, '..', 'second');
        mkdirSync(second, { recursive: true });
        h.ok('project.update', { projectId: repo.id, folders: [{ path: repo.path }, { path: second }] });
        const folderId = getProject(h.store.db, repo.id)!.folders[1]!.id;
        const chat = createChat(h.store, { projectId: repo.id, title: 'Second', folderId });

        addChatOutput(h.store, chat.id, 'notes/result.md');

        const [entry] = chatOutputs(h.store, chat.id);
        expect(entry!.output).toEqual({ folderId, path: 'notes/result.md' });
        expect(spellChatOutput(h.store, chat.id, entry!.output)).toBe('notes/result.md');
        expect(removeChatOutput(h.store, chat.id, 'notes/result.md')).toBe(true);
        expect(removeChatOutput(h.store, chat.id, 'notes/result.md')).toBe(false);
    });

    test('refuses a file outside the space, an unsafe link and one output too many', async () => {
        const { h, root } = await start();

        expect(() => addChatOutput(h.store, root.id, '/etc/hosts')).toThrow('not in a folder of this space');
        expect(() => addChatOutput(h.store, root.id, 'https://user:secret@example.com')).toThrow('without credentials');

        for (let index = 0; index < MAX_CHAT_OUTPUTS; index++) addChatOutput(h.store, root.id, `file-${index}.md`);

        expect(() => addChatOutput(h.store, root.id, 'one-more.md')).toThrow(`at most ${MAX_CHAT_OUTPUTS}`);
        addChatOutput(h.store, root.id, 'file-0.md');
        expect(chatOutputs(h.store, root.id)).toHaveLength(MAX_CHAT_OUTPUTS);
    });

    test('an agent of a thread adds and lists outputs with its tools', async () => {
        const engine = new ScriptEngine(async function* (turn) {
            yield* turn.call('chat_output_add', { output: 'docs/plan.md' });
            yield* turn.call('chat_output_list', {});
            yield { type: 'done', result: 'added' };
        });
        const { h, root, thread, folderId } = await start({ engines: scriptEngines(engine) });

        const { runId } = h.ok('chat.send', { chatId: thread.id, text: 'Add the plan' });
        await waitFor(() => h.run(runId).status === 'succeeded', 'the thread finishes');

        expect(chatOutputs(h.store, root.id)).toEqual([
            expect.objectContaining({ output: { folderId, path: 'docs/plan.md' }, sourceChatId: thread.id }),
        ]);
    });

    test('reads and removes over HTTP and the interactive socket, for a chat of that space only', async () => {
        const { h, repo, root } = await start();
        const path = `/v1/projects/${repo.id}/chats/${root.id}/outputs`;
        addChatOutput(h.store, root.id, 'docs/plan.md');
        const [entry] = chatOutputs(h.store, root.id);

        expect(await (await h.fetch(path)).json()).toEqual({ outputs: [entry], images: [] });
        expect((await h.fetch(`/v1/projects/prj_other/chats/${root.id}/outputs`)).status).toBe(404);

        const removed = await h.fetch(`${path}?id=${entry!.id}`, { method: 'DELETE' });
        expect(await removed.json()).toEqual({ removed: true });
        expect(chatOutputs(h.store, root.id)).toEqual([]);

        expect(admitInteractive('GET', path)).toBeTruthy();
        expect(admitInteractive('DELETE', path)).toBeTruthy();
    });

    test("keeps a member's private outputs from another member", async () => {
        const { h, repo } = await start();
        const chat = createChat(h.store, {
            projectId: repo.id,
            title: 'Private',
            owner: { backendId: 'bnd_1', userId: 'usr_alice' },
        });
        addChatOutput(h.store, chat.id, 'docs/secret.md');
        const alice = memberActor('bnd_1', 'usr_alice', new Set([repo.id]));
        const bob = memberActor('bnd_1', 'usr_bob', new Set([repo.id]));
        const server = startServer({
            services: h.daemon.services,
            startedAt: Date.now(),
            version: '1.0.0',
            shutdown() {},
        });
        const status = async (method: string, actor: typeof alice, query = '') => {
            const url = `http://127.0.0.1:${server.port}/v1/projects/${repo.id}/chats/${chat.id}/outputs${query}`;

            return (await server.dispatch(new Request(url, { method }), actor)).status;
        };

        try {
            const [entry] = chatOutputs(h.store, chat.id);
            expect(await status('GET', alice)).toBe(200);
            expect(await status('GET', bob)).toBe(404);
            expect(await status('DELETE', bob, `?id=${entry!.id}`)).toBe(404);
            expect(chatOutputs(h.store, chat.id)).toHaveLength(1);
        } finally {
            server.stop(true);
        }

        const changed = (actor: typeof alice) =>
            h.store.eventsAfter(0, repo.id, 100, actor).some(e => e.data.type === 'chat.outputs.changed');
        expect(changed(alice)).toBe(true);
        expect(changed(bob)).toBe(false);
    });
});
