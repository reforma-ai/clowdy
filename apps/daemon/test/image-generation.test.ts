import { afterEach, describe, expect, test } from 'bun:test';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { antigravityImages } from '../src/providers/antigravity-image';
import { codexImages } from '../src/providers/codex/image';
import { cursorImages } from '../src/providers/cursor/image';
import { ImageFailure } from '../src/providers/image-run';
import { ImageGeneration } from '../src/providers/images';

import type { ImageGenerationChoice, ToolImageData } from '@clowdy/protocol';
import type { ImageFailureReason, ImageRequest } from '../src/providers/image-run';
import type { Provider } from '../src/providers/types';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aNsAAAAASUVORK5CYII=';
const image: ToolImageData = { mimeType: 'image/png', data: PNG };
const dirs: string[] = [];

afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function program(script: (dir: string) => string) {
    const dir = mkdtempSync(join(tmpdir(), 'image-generation-test-'));
    const path = join(dir, 'agent');

    dirs.push(dir);
    writeFileSync(join(dir, 'image.png'), Buffer.from(PNG, 'base64'));
    writeFileSync(path, script(dir));
    chmodSync(path, 0o755);

    return { dir, target: { program: path, env: { PATH: process.env.PATH!, HOME: dir } } };
}

const request = (extra: Partial<ImageRequest> = {}): ImageRequest => ({ prompt: 'a leaf', references: [], ...extra });
const never = () => new AbortController().signal;

describe.skipIf(process.platform === 'win32')('the image runs of the providers', () => {
    const codex = (dir: string, thread: string, more = '') =>
        `#!/bin/sh\nprintf '%s\\n' "$@" > '${dir}/args'\ncat > '${dir}/prompt'\nmkdir -p '${dir}/.codex/generated_images/${thread}'\n${more}\necho '{"type":"thread.started","thread_id":"${thread}"}'\n`;

    test('codex reads the image of its own thread, passes the references and leaves nothing behind', async () => {
        const { dir, target } = program(at =>
            codex(at, 'thread-0001', `cp '${at}/image.png' '${at}/.codex/generated_images/thread-0001/ig.png'`)
        );
        const other = join(dir, '.codex/generated_images/thread-other');

        mkdirSync(other, { recursive: true });
        writeFileSync(join(other, 'theirs.png'), Buffer.from(PNG, 'base64'));

        expect(
            await codexImages.run(request({ references: [image], aspect: 'square' }), target, never(), 10_000)
        ).toEqual(image);

        const args = readFileSync(join(dir, 'args'), 'utf8');
        expect(args).toMatch(/^exec\n-i\n.*reference-1\.png\n/);
        expect(args).toContain('-s\nread-only\n');
        expect(args).not.toContain('dangerously');
        expect(readFileSync(join(dir, 'prompt'), 'utf8')).toContain('a leaf');
        expect(readdirSync(join(dir, '.codex/generated_images'))).toEqual(['thread-other']);
    });

    test('codex does not take a link to a file outside the folder of the run', async () => {
        const { target } = program(at =>
            codex(at, 'thread-0002', `ln -s '${at}/image.png' '${at}/.codex/generated_images/thread-0002/ig.png'`)
        );

        await expect(codexImages.run(request(), target, never(), 10_000)).rejects.toMatchObject({ reason: 'failed' });
    });

    test('codex leaves the images of a conversation that was there before the run', async () => {
        const { dir, target } = program(at => codex(at, 'thread-0009'));
        const theirs = join(dir, '.codex/generated_images/thread-0009/theirs.png');

        mkdirSync(join(theirs, '..'), { recursive: true });
        writeFileSync(theirs, Buffer.from(PNG, 'base64'));

        await expect(codexImages.run(request(), target, never(), 10_000)).rejects.toMatchObject({ reason: 'failed' });
        expect(existsSync(theirs)).toBe(true);
    });

    test.each<[string, ImageFailureReason]>([
        ['IMAGE_REFUSED', 'refused'],
        ["You've hit your usage limit. Try again later.", 'limit'],
        ['Not logged in. Please run codex login', 'signed_out'],
        ['something odd', 'failed'],
    ])('codex saying "%s" is %s', async (said, reason) => {
        const line = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: said } });
        const { target } = program(at => `${codex(at, 'thread-0003')}cat <<'EOF'\n${line}\nEOF\n`);

        await expect(codexImages.run(request(), target, never(), 10_000)).rejects.toMatchObject({ reason });
    });

    test('a run that hangs times out, and one that is stopped ends its program', async () => {
        const { dir, target } = program(at => `#!/bin/sh\necho $$ > '${at}/pid'\nexec sleep 30\n`);

        await expect(codexImages.run(request(), target, never(), 500)).rejects.toMatchObject({ reason: 'timed_out' });

        rmSync(join(dir, 'pid'));
        const stop = new AbortController();
        const run = codexImages.run(request(), target, stop.signal, 20_000).then(
            () => 'made',
            () => 'stopped'
        );
        while (!existsSync(join(dir, 'pid'))) await Bun.sleep(10);
        await Bun.sleep(30);
        stop.abort();
        expect(await run).toBe('stopped');
        expect(() => process.kill(Number(readFileSync(join(dir, 'pid'), 'utf8')), 0)).toThrow();
    });

    test('cursor takes the file it names only from the data folder of the run', async () => {
        const script = (at: string, path: string) =>
            `#!/bin/sh\nprintf '%s\\n' "$@" > '${at}/args'\ncat "$CURSOR_CONFIG_DIR/cli-config.json" > '${at}/config'\ncat > /dev/null\nmkdir -p "$CURSOR_DATA_DIR/projects/p/assets"\ncp '${at}/image.png' "$CURSOR_DATA_DIR/projects/p/assets/leaf.png"\necho "{\\"type\\":\\"tool_call\\",\\"tool_call\\":{\\"generateImageToolCall\\":{\\"result\\":{\\"success\\":{\\"filePath\\":\\"${path}\\"}}}}}"\n`;
        const good = program(at => script(at, '$CURSOR_DATA_DIR/projects/p/assets/leaf.png'));

        expect(await cursorImages.run(request(), good.target, never(), 10_000)).toEqual(image);

        const args = readFileSync(join(good.dir, 'args'), 'utf8');
        expect(args).toContain('--sandbox\nenabled\n');
        expect(args).not.toMatch(/--force|--yolo/);
        expect(JSON.parse(readFileSync(join(good.dir, 'config'), 'utf8')).permissions.deny).toContain('Shell(*)');

        const bad = program(at => script(at, `${at}/image.png`));
        await expect(cursorImages.run(request(), bad.target, never(), 10_000)).rejects.toMatchObject({
            reason: 'failed',
        });
    });

    test('antigravity finds the image in the folder of its session and removes only that', async () => {
        const id = '16625476-a8d9-45cb-98e2-67c027f7dd97';
        const { dir, target } = program(
            at => `#!${process.execPath}
import { copyFileSync, mkdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
if (process.argv[2] === 'conversations') process.exit(0);
const say = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
for await (const line of createInterface({ input: process.stdin })) {
    const { id, method } = JSON.parse(line);
    if (method === 'initialize') say(id, { protocolVersion: 1 });
    if (method === 'session/new') say(id, { sessionId: '${id}' });
    if (method === 'session/prompt') {
        const brain = '${at}/.gemini/antigravity-cli/brain/${id}';
        mkdirSync(brain, { recursive: true });
        copyFileSync('${at}/image.png', brain + '/leaf.png');
        say(id, { stopReason: 'end_turn' });
    }
}
`
        );
        const brain = join(dir, '.gemini/antigravity-cli/brain');
        mkdirSync(join(brain, 'another'), { recursive: true });

        expect(await antigravityImages.run(request(), { ...target, args: [] }, never(), 10_000)).toEqual(image);
        expect(readdirSync(brain)).toEqual(['another']);
    });
});

describe('ImageGeneration', () => {
    type Run = () => Promise<ToolImageData>;

    function setup(runs: Record<string, Run>, choice: ImageGenerationChoice, signedIn = Object.keys(runs)) {
        const asked: string[] = [];
        const read: string[] = [];
        const imageProviders = () =>
            Object.entries(runs).map(
                ([id, run], priority) =>
                    ({
                        spec: { id, name: id.toUpperCase() },
                        images: {
                            priority,
                            edits: true,
                            run: () => {
                                asked.push(id);
                                return run();
                            },
                        },
                    }) as unknown as Provider
            );
        const generation = new ImageGeneration({
            agents: {
                imageProviders,
                imageGeneration: () => choice,
                probeTarget: async () => ({ program: 'x', env: {} }),
            },
            providers: { signedIn: async id => signedIn.includes(id), readNow: async id => void read.push(id) },
        });
        const heard: unknown[] = [];
        const generate = (count = 1, signal = never()) =>
            generation.generate({ ...request(), count }, signal, provider => heard.push(provider));

        return { asked, read, heard, generate, generation };
    }

    const good: Run = async () => image;
    const fails =
        (reason: ImageFailureReason): Run =>
        async () => {
            throw new ImageFailure(reason);
        };
    const automatic = (fallback: string | null = null): ImageGenerationChoice => ({ mode: 'automatic', fallback });

    test('automatic asks the first provider that is signed in', async () => {
        const { generate, asked, heard } = setup({ a: good, b: good }, automatic(), ['b']);

        expect(await generate()).toEqual({ provider: { id: 'b', name: 'B' }, images: [image] });
        expect([asked, heard]).toEqual([['b'], [{ id: 'b', name: 'B' }]]);
    });

    test('a failure goes to the fallback, which says whom it stands in for', async () => {
        for (const reason of ['limit', 'failed', 'timed_out', 'signed_out'] as const) {
            const { generate, heard } = setup({ a: fails(reason), b: good }, automatic('b'));

            expect((await generate()).provider).toEqual({ id: 'b', name: 'B', fallbackFrom: 'A' });
            expect(heard).toEqual([
                { id: 'a', name: 'A' },
                { id: 'b', name: 'B', fallbackFrom: 'A' },
            ]);
        }
    });

    test('automatic keeps the fallback for the second try, and asks it first only when no other is ready', async () => {
        const both = setup({ a: good, b: fails('limit') }, automatic('a'));

        expect((await both.generate()).provider).toEqual({ id: 'a', name: 'A', fallbackFrom: 'B' });
        expect(both.asked).toEqual(['b', 'a']);

        const alone = setup({ a: good, b: good }, automatic('a'), ['a']);

        expect((await alone.generate()).provider).toEqual({ id: 'a', name: 'A' });
        expect(alone.asked).toEqual(['a']);
    });

    test('a chosen provider that is signed out is read again and then gives way to the fallback', async () => {
        const { generate, asked, read } = setup(
            { a: good, b: good },
            { mode: 'provider', provider: 'a', fallback: 'b' },
            ['b']
        );

        expect((await generate()).provider).toEqual({ id: 'b', name: 'B', fallbackFrom: 'A' });
        expect([asked, read]).toEqual([['b'], ['a']]);
    });

    test('a chosen provider that is gone gives way to the chosen fallback alone', async () => {
        const choice = { mode: 'provider', provider: 'gone', fallback: 'b' } as const;
        const { generate, asked } = setup({ a: good, b: good }, choice);

        expect((await generate()).provider).toEqual({ id: 'b', name: 'B', fallbackFrom: 'gone' });
        expect(asked).toEqual(['b']);

        const alone = setup({ a: good, b: good }, { ...choice, fallback: null });

        await expect(alone.generate()).rejects.toThrow(/^gone is not installed or is turned off$/);
        expect(alone.asked).toEqual([]);
    });

    test('a refusal of the content goes to nobody else', async () => {
        const { generate, asked } = setup({ a: fails('refused'), b: good }, automatic('b'));

        await expect(generate()).rejects.toThrow('A declined the image because of its content policy');
        expect(asked).toEqual(['a']);
    });

    test('says why in one sentence when nobody can', async () => {
        await expect(setup({ a: fails('limit'), b: fails('failed') }, automatic('b')).generate()).rejects.toThrow(
            /^A has reached its usage limit, and B could not make the image$/
        );
        await expect(setup({ a: good, b: good }, automatic(), []).generate()).rejects.toThrow(
            /^No agent that can generate images is signed in: sign in to A or B$/
        );
        await expect(setup({ a: good }, { mode: 'off' }).generate()).rejects.toThrow('Image generation is turned off');
    });

    test('keeps the variants that came when another failed', async () => {
        let calls = 0;
        const { generate } = setup({ a: async () => (++calls === 2 ? fails('failed')() : image) }, automatic());

        expect((await generate(3)).images).toHaveLength(2);
    });

    test('a stop ends the call without asking the fallback', async () => {
        const stop = new AbortController();
        const { generate, asked } = setup(
            {
                a: async () => {
                    stop.abort();
                    throw new ImageFailure('failed');
                },
                b: good,
            },
            automatic('b')
        );

        await expect(generate(1, stop.signal)).rejects.toThrow();
        expect(asked).toEqual(['a']);
    });
});
