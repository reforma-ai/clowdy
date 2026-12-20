import { afterAll, afterEach, describe, expect, test } from 'bun:test';

import { BackendMemoryClient, workerStoreFor } from '../src/backend/client';
import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { memoryTargets, readMemoryIndex } from '../src/backend/worker/memory';
import { getChat } from '../src/db/chats';
import { createChat } from '../src/domain/chats';
import { rootSnapshot } from '../src/domain/snapshots';
import { saveWorkflowRun } from '../src/domain/workflowRuns';
import { ToolBridge } from '../src/engine/acp/bridge';
import { memoryRoleOf } from '../src/runs/memory-tools';
import { MEMORY_INDEX_LINES, memoryPrompt } from '../src/runs/prompts';
import { toolsFor } from '../src/runs/tools';
import {
    cleanTempDirs,
    type Harness,
    messageOf,
    ScriptEngine,
    scriptEngines,
    startHarness,
    tempDir,
    toolDeps,
    waitFor,
} from './helpers';

import type { Chat, MemoryNoteSummary } from '@clowdy/protocol';
import type { ToolDefinition } from '../src/engine/types';

afterAll(cleanTempDirs);

const harnesses: Harness[] = [];
const servers: Array<{ stop: (force?: boolean) => unknown }> = [];

afterEach(async () => {
    for (const server of servers.splice(0)) await server.stop(true);
    for (const h of harnesses.splice(0)) await h.stop();
});

/** A real collaboration backend on SQLite: Alice owns a paired machine granted her Space, which the daemon reaches as its worker membership. */
async function realBackend() {
    const directory = tempDir();
    const store = await BackendStore.openSqlite(directory);
    const { admin, client: alice, user } = (await store.db.write(async tx => store.bootstrap(tx)))!;
    const server = startBackend(store);
    servers.push({
        stop: async () => {
            await server.stop(true);
            await store.close();
        },
    });
    const url = `http://127.0.0.1:${server.port}`;
    const team = await store.db.write(async tx => store.createTeam(tx, admin.principal, 'Engineering'));
    await store.db.write(async tx => store.setMembership(tx, admin.principal, team.id, user.id, 'admin'));
    const space = await store.db.write(async tx => store.createSpace(tx, alice.principal, team.id, 'Clowdy'));
    const machines = new BackendMachines(store);
    const pairing = await store.db.write(async tx => machines.createPairing(tx, admin.principal, user.id));
    const machine = await store.db.write(async tx =>
        machines.pair(tx, {
            code: pairing.code,
            machineKey: 'laptop-key',
            name: 'Laptop',
            platform: 'linux',
            arch: 'x64',
        })
    );
    await store.db.write(async tx => machines.setSpaceGrant(tx, admin.principal, machine.machine.id, space.id, true));
    /** The names of a scope's notes as Alice sees them in the app. */
    const names = async (scope: 'personal' | 'space') => {
        const response = await fetch(`${url}/v1/${scope === 'space' ? `spaces/${space.id}/` : ''}memory`, {
            headers: { authorization: `Bearer ${alice.token}`, 'x-clowdy-backend-protocol': '1' },
        });
        return ((await response.json()) as { notes: MemoryNoteSummary[] }).notes.map(note => note.name);
    };
    return { server, url, token: machine.credential.token, machineId: machine.machine.id, spaceId: space.id, names };
}

async function setup(options: { link?: boolean; personal?: boolean } = {}) {
    const backend = await realBackend();
    const engine = new ScriptEngine(async function* (turn) {
        if (messageOf(turn.options.prompt).endsWith('Spawn a thread')) {
            await turn.options.tools
                .find(tool => tool.name === 'thread_spawn')
                ?.execute({ prompt: 'Look around', title: 'Look' }, new AbortController().signal);
        }
        yield { type: 'session', sessionId: `s-${turn.number}` };
        yield { type: 'done', result: 'Done' };
    });
    const h = await startHarness({}, { engines: scriptEngines(engine) });
    harnesses.push(h);
    const project = h.openRepo();
    const worker = workerStoreFor(h.config.dataDir);
    worker.saveMembership({
        backendId: 'home',
        url: backend.url,
        machineId: backend.machineId,
        token: backend.token,
        ca: null,
    });
    if (options.link !== false) worker.link(project.id, 'home', backend.spaceId);
    if (options.personal !== false) h.ok('settings.setMemory', { personalBackendId: 'home' });
    const { chat } = h.ok('chat.create', { projectId: project.id }) as { chat: Chat };
    const toolOf = (turn: number, name: string) => engine.turns[turn]?.tools.find(tool => tool.name === name);
    const call = (tool: ToolDefinition | undefined, input: Record<string, unknown>) => {
        if (!tool) throw new Error('No such tool');
        return tool.execute(input, new AbortController().signal) as Promise<Record<string, unknown>>;
    };
    const turn = async (text: string, chatId = chat.id) => {
        const count = engine.turns.length;
        h.ok('chat.send', { chatId, text });
        await waitFor(() => engine.turns.length === count + 1, text);
        const runId = (getChat(h.store.db, chatId) as Chat).orchestratorRunId as string;
        await waitFor(() => h.run(runId).status === 'succeeded', `${text} to end`);
        return count;
    };
    return { h, engine, backend, project, chat, toolOf, call, turn };
}

const names = (tools: readonly ToolDefinition[]) =>
    tools.map(tool => tool.name).filter(name => name.startsWith('memory_'));

describe('agent memory', () => {
    test("a root chat writes a note that the next turn's prompt lists, in the Space by default", async () => {
        const { engine, backend, toolOf, call, turn } = await setup();

        const first = await turn('Remember things');
        expect(names(engine.turns[first]!.tools).sort()).toEqual([
            'memory_delete',
            'memory_list',
            'memory_read',
            'memory_write',
        ]);
        // Both scopes are listed, empty, with the pointer to the skill and the write commands.
        expect(engine.turns[first]!.systemPrompt).toContain('clowdy:memory');
        expect(engine.turns[first]!.systemPrompt).toContain(
            'About the user (personal, every project):\n(no notes yet)'
        );
        expect(engine.turns[first]!.systemPrompt).toContain(
            'This Space (shared by everything that works in it):\n(no notes yet)'
        );
        expect(engine.turns[first]!.systemPrompt).toContain('clowdy memory write');

        expect(
            await call(toolOf(first, 'memory_write'), {
                name: 'payments-freeze',
                type: 'project',
                description: 'No deploys under services/payments until the audit ends',
                body: 'Frozen until the audit ends.',
            })
        ).toMatchObject({ created: { scope: 'space', name: 'payments-freeze', type: 'project' } });
        await call(toolOf(first, 'memory_write'), {
            name: 'prefers-focused-tests',
            scope: 'personal',
            type: 'feedback',
            description: 'Run the focused test for one-line fixes',
            body: 'Why: speed.',
        });
        expect(await backend.names('space')).toEqual(['payments-freeze']);
        expect(await backend.names('personal')).toEqual(['prefers-focused-tests']);

        // An update by name keeps the fields left out.
        expect(
            await call(toolOf(first, 'memory_write'), {
                name: 'payments-freeze',
                description: 'The freeze ends 2027-02-01',
            })
        ).toMatchObject({ updated: { scope: 'space', revision: 2, type: 'project' } });
        // A new note needs all of its fields.
        await expect(call(toolOf(first, 'memory_write'), { name: 'half', body: 'x' })).rejects.toThrow(
            'a new note needs type, description and body'
        );
        expect(await call(toolOf(first, 'memory_read'), { name: 'payments-freeze' })).toMatchObject({
            note: { scope: 'space', body: 'Frozen until the audit ends.', description: 'The freeze ends 2027-02-01' },
        });
        // Names that are route segments are refused before any request; a missing name is not_found in every scope.
        for (const name of ['summary', 'import']) {
            await expect(
                call(toolOf(first, 'memory_write'), {
                    name,
                    scope: 'personal',
                    type: 'user',
                    description: 'x',
                    body: 'x',
                })
            ).rejects.toThrow(`A note cannot be named summary or import`);
            await expect(call(toolOf(first, 'memory_read'), { name })).rejects.toThrow('cannot be named');
        }
        await expect(call(toolOf(first, 'memory_read'), { name: 'missing-note' })).rejects.toThrow(
            'No memory note named missing-note'
        );

        const second = await turn('And now?');
        const prompt = engine.turns[second]!.systemPrompt ?? '';
        expect(prompt).toContain('- payments-freeze [project]: The freeze ends 2027-02-01');
        expect(prompt).toContain('- prefers-focused-tests [feedback]: Run the focused test for one-line fixes');
        // The block sits after the Space facts and before the skills catalog.
        expect(prompt.indexOf('Memory:')).toBeGreaterThan(prompt.indexOf('Space:'));

        expect(await call(toolOf(second, 'memory_delete'), { name: 'payments-freeze' })).toEqual({
            deleted: { scope: 'space', name: 'payments-freeze' },
        });
        expect(await backend.names('space')).toEqual([]);
    });

    test('a thread reads the index and notes but gets "Unknown tool" on write; a workflow worker gets no memory', async () => {
        const { h, engine, chat, toolOf, call, turn } = await setup();
        const first = await turn('Save one');
        await call(toolOf(first, 'memory_write'), {
            name: 'deploy-window',
            type: 'project',
            description: 'Deploys only on Tuesdays',
            body: 'Tuesdays.',
        });

        const root = h.run((getChat(h.store.db, chat.id) as Chat).orchestratorRunId as string);
        const count = await turn('Spawn a thread');
        await waitFor(() => engine.turns.length === count + 2, 'the thread');
        const thread = engine.turns[count + 1]!;
        expect(thread.systemPrompt).toContain('clowdy:thread');
        expect(names(thread.tools).sort()).toEqual(['memory_list', 'memory_read']);
        expect(thread.systemPrompt).toContain('- deploy-window [project]: Deploys only on Tuesdays');
        expect(thread.systemPrompt).not.toContain('clowdy memory write');
        expect(
            await call(
                thread.tools.find(tool => tool.name === 'memory_read'),
                { name: 'deploy-window' }
            )
        ).toMatchObject({
            note: { body: 'Tuesdays.' },
        });

        // Through the session's bridge, as the `clowdy` command calls it.
        const bridge = new ToolBridge();
        const controller = new AbortController();
        const access = bridge.register(thread.tools, controller.signal);
        try {
            const answer = await fetch(`${access.cli?.url}/call`, {
                method: 'POST',
                headers: { authorization: `Bearer ${access.cli?.auth}`, 'content-type': 'application/json' },
                body: JSON.stringify({ name: 'memory_write', arguments: { name: 'x', body: 'y' } }),
            });
            expect(await answer.json()).toEqual({ isError: true, text: 'Unknown tool memory_write' });
        } finally {
            controller.abort();
            access.dispose();
            bridge.stop();
        }

        // A workflow worker's chat: no tools and no block.
        const project = h.run(root.id).projectId;
        h.store.tx(() =>
            saveWorkflowRun(
                h.store,
                {
                    id: 'wfr_1',
                    projectId: project,
                    originChatId: chat.id,
                    name: 'review',
                    description: 'Review',
                    phases: [],
                    sourceHash: 'ab'.repeat(32),
                    state: 'queued',
                    limits: {
                        maxConcurrentAgents: 1,
                        maxAgentCalls: 1,
                        runTimeoutMs: 60_000,
                        callTimeoutMs: 60_000,
                        maxRecoveries: 0,
                    },
                    folder: '/work',
                    recoveries: 0,
                    notice: 'pending',
                    createdAt: 1,
                },
                "export const meta = { name: 'review' };\nreturn 1;\n"
            )
        );
        const worker = createChat(h.store, {
            projectId: project,
            parentChatId: chat.id,
            workflowRunId: 'wfr_1',
            workflowCall: 0,
        });
        expect(memoryRoleOf(worker)).toBeUndefined();
        const workerRun = h.daemon.services.runs.createRun({
            project: h.daemon.services.runs.projectOf(root),
            role: 'orchestrator',
            chatId: worker.id,
            summary: 'Work',
        });
        expect(names(toolsFor(toolDeps(h.daemon.services), workerRun, 'autopilot'))).toEqual([]);
    });

    test('the switch off removes the tools and the block, and the setting reaches the snapshot', async () => {
        const { h, engine, turn } = await setup();
        expect(rootSnapshot(h.store).memory).toEqual({ enabled: true, personalBackendId: 'home' });

        expect(h.ok('settings.setMemory', { enabled: false })).toEqual({
            settings: { enabled: false, personalBackendId: 'home' },
        });
        const off = await turn('Hello');
        expect(names(engine.turns[off]!.tools)).toEqual([]);
        expect(engine.turns[off]!.systemPrompt).not.toContain('Memory:');

        h.ok('settings.setMemory', { enabled: true, personalBackendId: null });
        expect(rootSnapshot(h.store).memory).toEqual({ enabled: true, personalBackendId: null });
        const on = await turn('Again');
        // Without a named home the machine owner's personal notes are read on the Space's backend.
        expect(engine.turns[on]!.systemPrompt).toContain('This Space');
        expect(engine.turns[on]!.systemPrompt).toContain('About the user');
    });

    test('a project without a link has only personal memory, and writes go there by default', async () => {
        const { engine, backend, toolOf, call, turn } = await setup({ link: false });
        const first = await turn('Hi');
        expect(engine.turns[first]!.systemPrompt).toContain('About the user');
        expect(engine.turns[first]!.systemPrompt).not.toContain('This Space');
        expect(
            await call(toolOf(first, 'memory_write'), {
                name: 'likes-short-answers',
                type: 'user',
                description: 'Answers short',
                body: 'Short.',
            })
        ).toMatchObject({ created: { scope: 'personal' } });
        await expect(call(toolOf(first, 'memory_list'), { scope: 'space' })).rejects.toThrow('no Space memory');
        expect(await backend.names('personal')).toEqual(['likes-short-answers']);
    });

    test("personal notes follow the chat's owner, and the machine owner's fall back to the Space's backend", async () => {
        const h = await startHarness();
        harnesses.push(h);
        const project = h.openRepo();
        const worker = workerStoreFor(h.config.dataDir);
        const membership = { url: 'https://cloud.example', machineId: 'm', token: 't', ca: null };
        worker.saveMembership({ backendId: 'cloud', ...membership });
        worker.saveMembership({ backendId: 'other', ...membership });
        worker.link(project.id, 'cloud', 'space-1');
        const scopes = (execution = {}) =>
            memoryTargets(h.store.db, h.config.dataDir, project.id, execution).map(target => target.key);
        const member = { ownerUserId: 'u1', ownerBackendId: 'cloud' };

        // A remote or enrolled machine, which no app tells the home: the machine owner's chat reads on the Space's backend.
        expect(scopes()).toEqual(['space:cloud:space-1', 'personal:cloud:']);
        // A home this machine is not paired with falls back the same way.
        h.ok('settings.setMemory', { personalBackendId: 'missing' });
        expect(scopes()).toEqual(['space:cloud:space-1', 'personal:cloud:']);
        // The app's home wins for the machine owner's chat.
        h.ok('settings.setMemory', { personalBackendId: 'other' });
        expect(scopes()).toEqual(['space:cloud:space-1', 'personal:other:']);
        // A member's chat reads on the member's own backend, whatever the home.
        expect(scopes(member)).toEqual(['space:cloud:space-1', 'personal:cloud:u1']);
        // A member of a backend this machine is not paired with gets no personal notes.
        expect(scopes({ ownerUserId: 'u2', ownerBackendId: 'elsewhere' })).toEqual(['space:cloud:space-1']);
    });

    test('with no scope reachable there are no tools and no block', async () => {
        const { engine, turn } = await setup({ link: false, personal: false });
        const first = await turn('Hi');
        expect(names(engine.turns[first]!.tools)).toEqual([]);
        expect(engine.turns[first]!.systemPrompt).not.toContain('Memory:');
    });

    test('a backend outage keeps the last index and the turn runs', async () => {
        const { engine, backend, toolOf, call, turn } = await setup();
        const first = await turn('Save');
        await call(toolOf(first, 'memory_write'), {
            name: 'deploy-window',
            type: 'project',
            description: 'Deploys only on Tuesdays',
            body: 'Tuesdays.',
        });
        await turn('Read the index');

        await backend.server.stop(true);
        const started = Date.now();
        const third = await turn('Backend is down');
        expect(Date.now() - started).toBeLessThan(3000);
        expect(engine.turns[third]!.systemPrompt).toContain('- deploy-window [project]: Deploys only on Tuesdays');
    });

    test('a slow backend does not hold the turn past the index timeout, and a failed scope rests before it is asked again', async () => {
        let requests = 0;
        const slow = Bun.serve({
            port: 0,
            hostname: '127.0.0.1',
            fetch: () => {
                requests++;
                return new Promise<Response>(() => undefined);
            },
        });
        servers.push(slow);
        const targets = [
            {
                scope: 'space' as const,
                key: 'space:slow',
                client: BackendMemoryClient.space({
                    projectId: 'p',
                    url: `http://127.0.0.1:${slow.port}`,
                    token: 't',
                    spaceId: 's',
                }),
            },
        ];
        const dataDir = tempDir();
        const started = Date.now();
        expect(await readMemoryIndex(dataDir, targets, 200)).toEqual({});
        expect(Date.now() - started).toBeLessThan(1500);
        expect(requests).toBe(1);

        // Within the rest window: no request and no wait.
        const again = Date.now();
        expect(await readMemoryIndex(dataDir, targets, 200, 60_000)).toEqual({});
        expect(Date.now() - again).toBeLessThan(100);
        expect(requests).toBe(1);

        // After it: asked again.
        expect(await readMemoryIndex(dataDir, targets, 200, 0)).toEqual({});
        expect(requests).toBe(2);
    });
});

describe('the memory block', () => {
    const note = (name: string, type: MemoryNoteSummary['type'], description = name): MemoryNoteSummary => ({
        id: name,
        name,
        type,
        description,
        revision: 1,
        author: { kind: 'agent' } as MemoryNoteSummary['author'],
        createdAt: 1,
        updatedAt: 1,
    });

    test('is sorted by type then name, keeps descriptions on one line, and is the same for the same notes', () => {
        const a = memoryPrompt(
            { space: [note('b', 'user'), note('a', 'user'), note('z', 'feedback', 'two\nlines')] },
            true
        );
        const b = memoryPrompt(
            { space: [note('z', 'feedback', 'two\nlines'), note('a', 'user'), note('b', 'user')] },
            true
        );
        expect(a).toBe(b);
        expect(a).toContain('- z [feedback]: two lines\n- a [user]: a\n- b [user]: b');
    });

    test('cuts a scope at the line cap and says how to list the rest', () => {
        const many = Array.from({ length: MEMORY_INDEX_LINES + 7 }, (_, i) =>
            note(`n-${String(i).padStart(3, '0')}`, 'project')
        );
        const text = memoryPrompt({ personal: many }, false);
        expect(text.split('\n').filter(line => line.startsWith('- n-'))).toHaveLength(MEMORY_INDEX_LINES);
        expect(text).toContain('7 more not shown: `clowdy memory list --scope personal`');
        expect(text).toContain('Only the main chat saves notes');
    });

    test('is empty when no scope could be read', () => {
        expect(memoryPrompt({}, true)).toBe('');
    });
});
