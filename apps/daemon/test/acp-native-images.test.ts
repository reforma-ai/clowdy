import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { antigravityNativeImages } from '../src/providers/antigravity-image';
import { cursorNativeImages } from '../src/providers/cursor/native-images';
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

async function turn(
    kind: 'cursor' | 'antigravity',
    env: (at: { home: string; work: string }) => Record<string, string>
) {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'native-images-')));
    const work = join(home, 'My', '@me', 'app');
    mkdirSync(work, { recursive: true });
    writeFileSync(join(home, 'image.png'), Buffer.from(PNG, 'base64'));
    runtime = rig({
        args: [peer, kind],
        agentEnv: { HOME: home, FAKE_IMAGE: join(home, 'image.png'), ...env({ home, work }) },
        nativeImages: kind === 'cursor' ? cursorNativeImages : antigravityNativeImages,
    });
    const { session } = runtime.start('draw', { cwd: work });
    const events = await collect(session);
    await session.close();

    return events;
}

const calls = (events: EngineEvent[], id = 'call') =>
    events.flatMap(event => (event.type === 'tool' && event.toolCallId === id ? [event] : []));

/** `/a/My/@me/app` as Cursor names it: every run of other characters is one dash. */
const assets = (
    { home: at, work }: { home: string; work: string },
    name = work.replace(/[^A-Za-z0-9]+/g, '-').slice(1)
) => join(at, '.cursor', 'projects', name, 'assets');

test('Cursor: the call runs until the file it names is read, and its request is answered', async () => {
    const events = await turn('cursor', at => ({ FAKE_FOLDER: assets(at) }));

    expect(new Set(calls(events).map(event => event.name))).toEqual(new Set(['image_generation']));
    expect(
        calls(events)
            .slice(0, -1)
            .every(event => event.state === 'running')
    ).toBe(true);
    expect(calls(events).at(-1)).toMatchObject({
        input: { prompt: 'A leaf' },
        state: 'done',
        images: [{ mimeType: 'image/png', data: PNG }],
    });
    expect(events.some(event => event.type === 'text' && event.delta.includes('{}'))).toBe(true);
    expect(events.at(-1)?.type).toBe('done');
});

test.each<[string, (at: { home: string; work: string }) => Record<string, string>]>([
    ['a path outside Cursor’s folders', at => ({ FAKE_FOLDER: assets(at), FAKE_REPORT: join(at.home, 'image.png') })],
    ['the folder of another project', at => ({ FAKE_FOLDER: assets(at, 'Users-somebody-else') })],
])('Cursor: %s is not read', async (_, env) => {
    const last = calls(await turn('cursor', env)).at(-1);

    expect(last).toMatchObject({ state: 'error', error: 'The image could not be read' });
    expect(last?.images).toBeUndefined();
});

test('Antigravity: the image of its sub-agent is found in the folder of the session', async () => {
    const id = '16625476-a8d9-45cb-98e2-67c027f7dd97';
    const brain = (home: string) => join(home, '.gemini', 'antigravity-cli', 'brain', id);
    const events = await turn('antigravity', at => ({ FAKE_FOLDER: brain(at.home), FAKE_SESSION: id }));

    expect(calls(events)[0]).toMatchObject({ name: 'image_generation', input: { prompt: 'A leaf' }, state: 'running' });
    expect(calls(events).at(-1)).toMatchObject({ state: 'done', images: [{ mimeType: 'image/png', data: PNG }] });
    expect(calls(events, 'other').at(-1)).toMatchObject({ name: 'invoke_subagent', state: 'done' });
});

test('Antigravity: a call whose image never came says so', async () => {
    const events = await turn('antigravity', () => ({
        FAKE_IMAGE: '',
        FAKE_SESSION: '16625476-a8d9-45cb-98e2-67c027f7dd97',
    }));

    expect(calls(events).at(-1)).toMatchObject({ state: 'error', error: 'No image came back' });
    expect(events.at(-1)?.type).toBe('done');
});
