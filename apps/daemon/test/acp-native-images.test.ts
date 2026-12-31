import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { antigravityNativeImages } from '../src/providers/antigravity-image';
import { collect, rig } from './acp-helpers';

import type { EngineEvent } from '../src/engine/types';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aNsAAAAASUVORK5CYII=';
const peer = new URL('./fake-image-agent.ts', import.meta.url).pathname;
let runtime: ReturnType<typeof rig> | undefined;
let home = '';

afterEach(() => {
    runtime?.stop();
    rmSync(home, { recursive: true, force: true });
});

async function turn(env: (home: string) => Record<string, string>) {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'native-images-')));
    const work = join(home, 'app');
    mkdirSync(work);
    writeFileSync(join(home, 'image.png'), Buffer.from(PNG, 'base64'));
    runtime = rig({
        args: [peer],
        agentEnv: { HOME: home, FAKE_IMAGE: join(home, 'image.png'), ...env(home) },
        nativeImages: antigravityNativeImages,
    });
    const { session } = runtime.start('draw', { cwd: work });
    const events = await collect(session);
    await session.close();

    return events;
}

const calls = (events: EngineEvent[], id = 'call') =>
    events.flatMap(event => (event.type === 'tool' && event.toolCallId === id ? [event] : []));

test('Antigravity: the image of its sub-agent is found in the folder of the session', async () => {
    const id = '16625476-a8d9-45cb-98e2-67c027f7dd97';
    const brain = (home: string) => join(home, '.gemini', 'antigravity-cli', 'brain', id);
    const events = await turn(at => ({ FAKE_FOLDER: brain(at), FAKE_SESSION: id }));

    expect(calls(events)[0]).toMatchObject({ name: 'image_generation', input: { prompt: 'A leaf' }, state: 'running' });
    expect(calls(events).at(-1)).toMatchObject({ state: 'done', images: [{ mimeType: 'image/png', data: PNG }] });
    expect(calls(events, 'other').at(-1)).toMatchObject({ name: 'invoke_subagent', state: 'done' });
});

test('Antigravity: a call whose image never came says so', async () => {
    const events = await turn(() => ({
        FAKE_IMAGE: '',
        FAKE_SESSION: '16625476-a8d9-45cb-98e2-67c027f7dd97',
    }));

    expect(calls(events).at(-1)).toMatchObject({ state: 'error', error: 'No image came back' });
    expect(events.at(-1)?.type).toBe('done');
});
