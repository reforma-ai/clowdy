import { afterAll, afterEach, describe, expect, test } from 'bun:test';

import { readLocalWork } from '../src/db/appSettings';
import { getProject } from '../src/db/projects';
import { TerminalService } from '../src/terminals/service';
import { cleanTempDirs, ScriptEngine, scriptEngines, startHarness, waitFor } from './helpers';

import type { Chat } from '@clowdy/protocol';
import type { Harness } from './helpers';

afterAll(cleanTempDirs);

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

/** A daemon whose agent works until `finish` is called. */
async function setup() {
    let finish: () => void = () => undefined;
    const turns: string[] = [];
    const engine = new ScriptEngine(async function* (turn) {
        turns.push('turn');
        yield { type: 'session', sessionId: `s-${turn.number}` };
        await new Promise<void>(resolve => (finish = resolve));
        yield { type: 'done', result: 'Done' };
    });
    const killed: string[] = [];
    const terminals = new TerminalService({
        spawn: spec => ({
            pid: 1,
            write: () => undefined,
            resize: () => undefined,
            kill: () => void killed.push(spec.cwd),
        }),
    });
    const h = await startHarness({}, { engines: scriptEngines(engine), terminals });
    harnesses.push(h);
    const project = h.openRepo();
    const { chat } = h.ok('chat.create', { projectId: project.id }) as { chat: Chat };
    const works = () => {
        const id = h.store.db
            .query<{ id: string | null }, [string]>('SELECT orchestrator_run_id AS id FROM chats WHERE id = ?')
            .get(chat.id)?.id;
        return id ? h.run(id).status : undefined;
    };
    return { h, project, chat, terminals, killed, turns, works, finish: () => finish() };
}

describe('work on this computer', () => {
    test('is not switched off while an agent works, and starts nothing once it is off', async () => {
        const { h, chat, turns, works, finish } = await setup();
        h.ok('chat.send', { chatId: chat.id, text: 'Go' });
        await waitFor(() => turns.length === 1, 'the agent works');

        expect(h.send('settings.setLocalWork', { enabled: false })).toMatchObject({
            ok: false,
            error: { code: 'conflict', message: 'An agent is still working on this computer' },
        });
        expect(readLocalWork(h.store.db)).toBe(true);

        finish();
        await waitFor(() => works() === 'succeeded', 'the agent is done');
        expect(h.ok('settings.setLocalWork', { enabled: false })).toEqual({ enabled: false });

        expect(h.send('chat.send', { chatId: chat.id, text: 'Again' })).toMatchObject({
            ok: false,
            error: { code: 'unavailable' },
        });
        expect(turns).toHaveLength(1);

        h.ok('settings.setLocalWork', { enabled: true });
        h.ok('chat.send', { chatId: chat.id, text: 'Again' });
        await waitFor(() => turns.length === 2, 'the agent works again');
        finish();
        await waitFor(() => works() === 'succeeded', 'the agent is done again');
    });

    test('ends the terminals when it is switched off, and leaves them when it is switched on', async () => {
        const { h, project, terminals, killed } = await setup();
        const open = () => {
            const opened = getProject(h.store.db, project.id)!;
            return terminals.create(opened, {
                projectId: project.id,
                folderId: opened.folders[0]!.id,
                cols: 80,
                rows: 24,
            });
        };
        open();
        h.ok('settings.setLocalWork', { enabled: true });
        expect(terminals.list()).toHaveLength(1);

        h.ok('settings.setLocalWork', { enabled: false });
        await waitFor(() => terminals.list().length === 0, 'the terminals are gone');
        expect(killed).toHaveLength(1);
    });
});
